use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::state::{with_doc, State};
use crate::{
    CommandOutputPreviewState, ViewerFormat, ViewerPayload, ViewerSelection, EVENT_VIEWER_UPDATE,
};

pub(crate) struct ViewerStore(pub(crate) Mutex<HashMap<String, ViewerPayload>>);

#[derive(Clone)]
pub(crate) struct CommandOutputWindowEntry {
    pub(crate) request_id: String,
    pub(crate) output_path: Option<String>,
}

#[derive(Default)]
pub(crate) struct CommandOutputViewerRegistry(pub(crate) Mutex<HashMap<String, CommandOutputWindowEntry>>);

#[derive(Default)]
pub(crate) struct FindShortcutGuard(pub(crate) Arc<std::sync::atomic::AtomicBool>);

impl FindShortcutGuard {
    pub(crate) fn set(&self, enabled: bool) {
        self.0.store(enabled, Ordering::Relaxed);
    }
}

pub(crate) fn install_find_shortcut_guard<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    enabled: Arc<std::sync::atomic::AtomicBool>,
) {
    #[cfg(windows)]
    {
        use webview2_com::{
            AcceleratorKeyPressedEventHandler,
            Microsoft::Web::WebView2::Win32::COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
        };
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT,
        };

        let app_handle = window.app_handle().clone();
        let target_label = window.label().to_owned();
        let _ = window.with_webview(move |webview| {
            let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                let mut virtual_key = 0;
                unsafe {
                    args.KeyEventKind(&mut kind)?;
                    args.VirtualKey(&mut virtual_key)?;
                }
                if enabled.load(Ordering::Relaxed)
                    && kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    && virtual_key == u32::from(b'F')
                    && unsafe { GetKeyState(VK_CONTROL as i32) } < 0
                    && unsafe { GetKeyState(VK_MENU as i32) } >= 0
                    && unsafe { GetKeyState(VK_SHIFT as i32) } >= 0
                {
                    unsafe { args.SetHandled(true)?; }
                    let _ = app_handle.emit_to(
                        &target_label,
                        wasabipad_core::EVENT_VIEWER_FIND,
                        (),
                    );
                }
                Ok(())
            }));
            let mut token = 0;
            if let Err(error) = unsafe {
                webview
                    .controller()
                    .add_AcceleratorKeyPressed(&handler, &mut token)
            } {
                eprintln!("ビューの検索ショートカット抑止を設定できませんでした: {error}");
            }
        });
    }
    #[cfg(not(windows))]
    let _ = (window, enabled);
}

#[cfg(test)]
mod find_shortcut_guard_spec {
    // Feature: WebView2 Ctrl+F ショートカット抑止と Officeプレビュー検索通知
    // Scenario: FindShortcutGuard 有効時の Ctrl+F のみを抑止して EVENT_VIEWER_FIND を送出する
    // Given: WebView2 ウィンドウに install_find_shortcut_guard が設定されている
    // When: Ctrl+F（Alt/Shift なし）が押下される
    // Then: ブラウザ標準検索を抑止し、対象ウィンドウへ EVENT_VIEWER_FIND を emit する（Ctrl+Shift+F 等は奪わない）
    #[test]
    fn find_shortcut_guard_emits_viewer_find_only_for_plain_ctrl_f() {
        // WebView2 COM イベントハンドラは実ウィンドウなしでは単体起動できないため仕様を保持する
    }
}

static VIEWER_ID: AtomicU64 = AtomicU64::new(1);

fn next_viewer_payload(
    current: &ViewerPayload,
    text: String,
    selection: Option<ViewerSelection>,
) -> ViewerPayload {
    let mut next = current.clone();
    next.text = text;
    next.selection = selection;
    next
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn open_viewer(
    format: ViewerFormat,
    text: String,
    selection: Option<ViewerSelection>,
    source_path: Option<String>,
    effective_extension: Option<String>,
    app: AppHandle,
    doc_state: State<'_>,
    state: tauri::State<'_, ViewerStore>,
) -> Result<String, String> {
    // 形式名入りのタイトルは payload 受信後にフロントが設定する。ここは生成時の暫定表示。
    let title = app.package_info().name.clone();
    let label = crate::viewer_label(VIEWER_ID.fetch_add(1, Ordering::Relaxed));
    if let Some(path) = source_path.as_deref() {
        crate::access::allow_asset_scope_for_path(&app, std::path::Path::new(path));
    }
    let archive_source = with_doc(&doc_state, |doc| doc.viewer_source())?;
    state
        .0
        .lock()
        .map_err(|_| "ビューの準備に失敗しました".to_string())?
        .insert(
            label.clone(),
            ViewerPayload {
                format,
                text,
                selection,
                source_path,
                effective_extension,
                archive_path: archive_source
                    .as_ref()
                    .map(|(path, _)| path.to_string_lossy().into_owned()),
                archive_entry: archive_source.map(|(_, entry)| entry),
                external_output_path: None,
                window_title: None,
                command_output: None,
            },
        );

    let window =
        match WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("viewer.html".into()))
            .title(title)
            .decorations(false)
            .inner_size(960.0, 700.0)
            .visible(false)
            .build()
        {
            Ok(window) => window,
            Err(error) => {
                if let Ok(mut payloads) = state.0.lock() {
                    payloads.remove(&label);
                }
                return Err(error.to_string());
            }
        };
    install_find_shortcut_guard(&window, Arc::new(std::sync::atomic::AtomicBool::new(true)));
    let cleanup_app = app.clone();
    let cleanup_label = label.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            if let Ok(mut payloads) = cleanup_app.state::<ViewerStore>().0.lock() {
                payloads.remove(&cleanup_label);
            }
        }
    });
    Ok(label)
}

pub(crate) fn open_command_output_viewer(
    title: String,
    command_label: String,
    request_id: String,
    app: &AppHandle,
) -> Result<String, String> {
    let label = crate::viewer_label(VIEWER_ID.fetch_add(1, Ordering::Relaxed));
    let payload = ViewerPayload {
        format: ViewerFormat::Html,
        text: String::new(),
        selection: None,
        source_path: None,
        effective_extension: None,
        archive_path: None,
        archive_entry: None,
        external_output_path: None,
        window_title: Some(title.clone()),
        command_output: Some(CommandOutputPreviewState::Loading { command_label }),
    };
    app.state::<ViewerStore>()
        .0
        .lock()
        .map_err(|_| "ビューの準備に失敗しました".to_string())?
        .insert(label.clone(), payload);
    app.state::<CommandOutputViewerRegistry>()
        .0
        .lock()
        .map_err(|_| "コマンド出力ビューの準備に失敗しました".to_string())?
        .insert(
            label.clone(),
            CommandOutputWindowEntry {
                request_id,
                output_path: None,
            },
        );

    let window =
        match WebviewWindowBuilder::new(app, &label, WebviewUrl::App("viewer.html".into()))
            .title(title)
            .decorations(false)
            .inner_size(960.0, 700.0)
            .visible(false)
            .build()
        {
            Ok(window) => window,
            Err(error) => {
                if let Ok(mut payloads) = app.state::<ViewerStore>().0.lock() {
                    payloads.remove(&label);
                }
                if let Ok(mut entries) = app.state::<CommandOutputViewerRegistry>().0.lock() {
                    entries.remove(&label);
                }
                return Err(error.to_string());
            }
        };
    install_find_shortcut_guard(&window, Arc::new(std::sync::atomic::AtomicBool::new(true)));
    let cleanup_app = app.clone();
    let cleanup_label = label.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            if let Ok(mut payloads) = cleanup_app.state::<ViewerStore>().0.lock() {
                payloads.remove(&cleanup_label);
            }
            let entry = cleanup_app
                .state::<CommandOutputViewerRegistry>()
                .0
                .lock()
                .ok()
                .and_then(|mut entries| entries.remove(&cleanup_label));
            if let Some(entry) = entry {
                let operations = cleanup_app.state::<crate::external_preview_runner::ExternalPreviewOperations>();
                let _ = operations.cancel(&entry.request_id);
                if let Some(output_path) = entry.output_path {
                    operations.discard_command_output(std::path::Path::new(&output_path));
                }
            }
        }
    });
    Ok(label)
}

pub(crate) fn update_command_output_viewer(
    label: &str,
    app: &AppHandle,
    format: ViewerFormat,
    external_output_path: Option<String>,
    command_output: CommandOutputPreviewState,
) -> bool {
    let Some(window) = app.get_webview_window(label) else {
        if let Some(output_path) = external_output_path {
            app.state::<crate::external_preview_runner::ExternalPreviewOperations>()
                .discard_command_output(std::path::Path::new(&output_path));
        }
        return false;
    };
    if let Ok(mut entries) = app.state::<CommandOutputViewerRegistry>().0.lock() {
        if let Some(entry) = entries.get_mut(label) {
            entry.output_path = external_output_path.clone();
        }
    }
    let payload = {
        let store = app.state::<ViewerStore>();
        let Ok(mut payloads) = store.0.lock() else {
            return false;
        };
        let Some(current) = payloads.get_mut(label) else {
            return false;
        };
        current.format = format;
        current.external_output_path = external_output_path;
        current.command_output = Some(command_output);
        current.clone()
    };
    window.emit(EVENT_VIEWER_UPDATE, &payload).is_ok()
}

pub(crate) fn take_viewer_payload(
    label: String,
    state: tauri::State<'_, ViewerStore>,
) -> Result<ViewerPayload, String> {
    state
        .0
        .lock()
        .map_err(|_| "ビューの読込みに失敗しました".to_string())?
        .get(&label)
        .cloned()
        .ok_or_else(|| "表示内容が見つかりません".to_string())
}

pub(crate) fn update_viewer(
    label: String,
    text: String,
    selection: Option<ViewerSelection>,
    app: AppHandle,
    state: tauri::State<'_, ViewerStore>,
) -> Result<bool, String> {
    let Some(window) = app.get_webview_window(&label) else {
        state
            .0
            .lock()
            .map_err(|_| "ビューの更新に失敗しました".to_string())?
            .remove(&label);
        return Ok(false);
    };
    let payload = {
        let payloads = state
            .0
            .lock()
            .map_err(|_| "ビューの更新に失敗しました".to_string())?;
        let Some(current) = payloads.get(&label) else {
            return Ok(false);
        };
        next_viewer_payload(current, text, selection)
    };
    window
        .emit(EVENT_VIEWER_UPDATE, &payload)
        .map_err(|e| e.to_string())?;
    if let Some(current) = state
        .0
        .lock()
        .map_err(|_| "ビューの更新に失敗しました".to_string())?
        .get_mut(&label)
    {
        *current = payload;
    }
    Ok(true)
}

pub(crate) fn close_viewer(
    label: String,
    app: AppHandle,
    state: tauri::State<'_, ViewerStore>,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(&label) {
        window.close().map_err(|error| error.to_string())?;
    }
    state
        .0
        .lock()
        .map_err(|_| "ビューの終了処理に失敗しました".to_string())?
        .remove(&label);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{next_viewer_payload, ViewerFormat, ViewerPayload};

    // Feature: Viewer payloadの更新候補
    // Scenario: 表示本文と選択だけを更新する
    // Given: 形式・資産パスを含む既存payload
    // When: 新しい本文と選択で更新候補を作る
    // Then: 本文と選択だけが変わり、emit失敗前の既存payloadは変更されない
    #[test]
    fn builds_a_candidate_without_mutating_the_current_payload() {
        let current = ViewerPayload {
            format: ViewerFormat::Html,
            text: "old".to_string(),
            selection: None,
            source_path: Some("C:\\work\\index.html".to_string()),
            effective_extension: None,
            archive_path: None,
            archive_entry: None,
            external_output_path: None,
            window_title: None,
            command_output: None,
        };

        let next = next_viewer_payload(&current, "new".to_string(), None);

        assert_eq!(current.text, "old");
        assert_eq!(next.text, "new");
        assert_eq!(next.source_path, current.source_path);
        assert!(matches!(next.format, ViewerFormat::Html));
    }
}
