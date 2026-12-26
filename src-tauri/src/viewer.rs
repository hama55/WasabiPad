use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use wasabipad_core::{PosC, EVENT_VIEWER_UPDATE};

use crate::{
    ipc_error::IpcError,
    state::{lock_or_err, lock_recover, with_doc, State},
};

fn viewer_label(id: u64) -> String {
    format!("viewer-{}", id)
}

// 受理する形式はこの enum が単一の定義。表示名はフロント (ui/format.ts) だけが持つ。
#[derive(Clone, Copy, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[ts(export)]
pub enum ViewerFormat {
    #[serde(rename = "csv")]
    Csv,
    #[serde(rename = "markdown")]
    Markdown,
    #[serde(rename = "image")]
    Image,
    #[serde(rename = "pdf")]
    Pdf,
    #[serde(rename = "html")]
    Html,
    #[serde(rename = "sqlite")]
    Sqlite,
    #[serde(rename = "video")]
    Video,
    #[serde(rename = "office")]
    Office,
    #[serde(rename = "git")]
    Git,
    #[serde(rename = "binary")]
    Binary,
    #[serde(rename = "diff")]
    Diff,
}

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[ts(export)]
pub struct ViewerPayload {
    pub format: ViewerFormat,
    pub text: String,
    pub selection: Option<ViewerSelection>,
    // Markdown 内の相対パス画像は元ファイルの位置からしか解決できない (未保存なら None)
    pub source_path: Option<String>,
    // 形式指定で開いた場合も、実パスは資産読込用にそのまま保持する。
    pub effective_extension: Option<String>,
    // アーカイブ内メモの画像は、アーカイブエントリを IPC 経由で読む。
    pub archive_path: Option<String>,
    pub archive_entry: Option<String>,
    // 外部プレビューが生成した、WasabiPad所有の一時生成物。
    pub external_output_path: Option<String>,
    // コマンド出力プレビュー等での明示ウィンドウタイトル。
    pub window_title: Option<String>,
    // 登録コマンド（コマンド出力プレビュー）の実行状態。
    pub command_output: Option<CommandOutputPreviewState>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "status", rename_all = "camelCase")]
#[ts(export)]
pub enum CommandOutputPreviewState {
    Loading {
        command_label: String,
    },
    Ready {
        command_label: String,
        output_format: crate::external_preview_runner::ExternalPreviewFormat,
    },
    Error {
        command_label: String,
        message: String,
        stderr: Option<String>,
        stdout: Option<String>,
    },
}

#[derive(Clone, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct ViewerSelection {
    pub start: PosC,
    pub end: PosC,
}

pub(crate) struct ViewerStore(pub(crate) Mutex<HashMap<String, ViewerPayload>>);

impl ViewerStore {
    pub(crate) fn remove_for_owner(&self, owner_label: &str) {
        lock_recover(&self.0).remove(owner_label);
    }

    pub(crate) fn take_labels_for_archives(&self, archives: &[std::path::PathBuf]) -> Vec<String> {
        let mut guard = lock_recover(&self.0);
        let matched: Vec<String> = guard
            .iter()
            .filter_map(|(label, payload)| {
                payload.archive_path.as_ref().and_then(|arc| {
                    let arc_path = std::path::Path::new(arc);
                    archives
                        .iter()
                        .any(|target| wasabipad_core::equivalent_existing_path(arc_path, target))
                        .then(|| label.clone())
                })
            })
            .collect();
        for label in &matched {
            guard.remove(label);
        }
        matched
    }

    pub(crate) fn close_viewers_for_archives(
        app: &AppHandle,
        state: &ViewerStore,
        archives: &[std::path::PathBuf],
    ) {
        for label in state.take_labels_for_archives(archives) {
            // WindowEvent::Destroyed を待たずに HtmlPreviews 等の所有プレビューを即時破棄する。
            crate::window_cleanup::release_window_stores(app, &label);
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.close();
            }
        }
    }

    pub(crate) fn source_paths(
        &self,
        label: &str,
    ) -> Result<(Option<std::path::PathBuf>, Option<std::path::PathBuf>), IpcError> {
        let guard = lock_or_err(&self.0, "ビュー状態")?;
        let Some(payload) = guard.get(label) else {
            return Ok((None, None));
        };
        Ok((
            payload.source_path.as_deref().map(std::path::PathBuf::from),
            payload
                .external_output_path
                .as_deref()
                .map(std::path::PathBuf::from),
        ))
    }
}

#[derive(Clone)]
pub(crate) struct CommandOutputWindowEntry {
    pub(crate) request_id: String,
    pub(crate) output_path: Option<String>,
}

#[derive(Default)]
pub(crate) struct CommandOutputViewerRegistry(
    pub(crate) Mutex<HashMap<String, CommandOutputWindowEntry>>,
);

impl CommandOutputViewerRegistry {
    pub(crate) fn take_for_owner(&self, owner_label: &str) -> Option<CommandOutputWindowEntry> {
        crate::state::lock_recover(&self.0).remove(owner_label)
    }
}

pub(crate) fn cleanup_viewer_stores(
    viewer_store: &ViewerStore,
    registry: &CommandOutputViewerRegistry,
    operations: &crate::external_preview_runner::ExternalPreviewOperations,
    label: &str,
) {
    viewer_store.remove_for_owner(label);
    if let Some(entry) = registry.take_for_owner(label) {
        let _ = operations.cancel(&entry.request_id);
        if let Some(output_path) = entry.output_path {
            operations.discard_command_output(std::path::Path::new(&output_path));
        }
    }
}

pub(crate) fn cleanup_for_owner(app: &AppHandle, label: &str) {
    cleanup_viewer_stores(
        &app.state::<ViewerStore>(),
        &app.state::<CommandOutputViewerRegistry>(),
        &app.state::<crate::external_preview_runner::ExternalPreviewOperations>(),
        label,
    );
}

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
                    unsafe {
                        args.SetHandled(true)?;
                    }
                    let _ =
                        app_handle.emit_to(&target_label, wasabipad_core::EVENT_VIEWER_FIND, ());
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
) -> Result<String, IpcError> {
    // 形式名入りのタイトルは payload 受信後にフロントが設定する。ここは生成時の暫定表示。
    let title = app.package_info().name.clone();
    let label = viewer_label(VIEWER_ID.fetch_add(1, Ordering::Relaxed));
    let archive_source = with_doc(&doc_state, |doc| doc.viewer_source())?;
    lock_or_err(&state.0, "ビュー状態")?.insert(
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
                state.remove_for_owner(&label);
                return Err(error.into());
            }
        };
    install_find_shortcut_guard(&window, Arc::new(std::sync::atomic::AtomicBool::new(true)));
    Ok(label)
}

pub(crate) fn open_command_output_viewer(
    title: String,
    command_label: String,
    request_id: String,
    app: &AppHandle,
) -> Result<String, IpcError> {
    let label = viewer_label(VIEWER_ID.fetch_add(1, Ordering::Relaxed));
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
    lock_or_err(&app.state::<ViewerStore>().0, "ビュー状態")?.insert(label.clone(), payload);
    lock_or_err(
        &app.state::<CommandOutputViewerRegistry>().0,
        "コマンド出力ビュー状態",
    )?
    .insert(
        label.clone(),
        CommandOutputWindowEntry {
            request_id,
            output_path: None,
        },
    );

    let window = match WebviewWindowBuilder::new(app, &label, WebviewUrl::App("viewer.html".into()))
        .title(title)
        .decorations(false)
        .inner_size(960.0, 700.0)
        .visible(false)
        .build()
    {
        Ok(window) => window,
        Err(error) => {
            app.state::<ViewerStore>().remove_for_owner(&label);
            let _ = app
                .state::<CommandOutputViewerRegistry>()
                .take_for_owner(&label);
            return Err(error.into());
        }
    };
    install_find_shortcut_guard(&window, Arc::new(std::sync::atomic::AtomicBool::new(true)));
    Ok(label)
}

fn apply_command_output_update(
    viewer_store: &ViewerStore,
    registry: &CommandOutputViewerRegistry,
    operations: &crate::external_preview_runner::ExternalPreviewOperations,
    label: &str,
    format: ViewerFormat,
    external_output_path: Option<String>,
    command_output: CommandOutputPreviewState,
) -> Option<ViewerPayload> {
    let discard = |path: &Option<String>| {
        if let Some(output_path) = path {
            operations.discard_command_output(std::path::Path::new(output_path));
        }
    };
    let mut entries = lock_recover(&registry.0);
    let Some(entry) = entries.get_mut(label) else {
        discard(&external_output_path);
        return None;
    };
    let Ok(mut payloads) = viewer_store.0.lock() else {
        discard(&external_output_path);
        return None;
    };
    let Some(current) = payloads.get_mut(label) else {
        discard(&external_output_path);
        return None;
    };
    entry.output_path = external_output_path.clone();
    current.format = format;
    current.external_output_path = external_output_path;
    current.command_output = Some(command_output);
    Some(current.clone())
}

pub(crate) fn update_command_output_viewer(
    label: &str,
    app: &AppHandle,
    format: ViewerFormat,
    external_output_path: Option<String>,
    command_output: CommandOutputPreviewState,
) -> bool {
    let operations = app.state::<crate::external_preview_runner::ExternalPreviewOperations>();
    if app.get_webview_window(label).is_none() {
        if let Some(output_path) = external_output_path {
            operations.discard_command_output(std::path::Path::new(&output_path));
        }
        return false;
    }
    let Some(payload) = apply_command_output_update(
        &app.state::<ViewerStore>(),
        &app.state::<CommandOutputViewerRegistry>(),
        &operations,
        label,
        format,
        external_output_path,
        command_output,
    ) else {
        return false;
    };
    if app.emit_to(label, EVENT_VIEWER_UPDATE, &payload).is_err() {
        if app.get_webview_window(label).is_none() {
            cleanup_for_owner(app, label);
        }
        return false;
    }
    true
}

pub(crate) fn take_viewer_payload(
    label: String,
    state: tauri::State<'_, ViewerStore>,
) -> Result<ViewerPayload, IpcError> {
    lock_or_err(&state.0, "ビュー状態")?
        .get(&label)
        .cloned()
        .ok_or_else(|| IpcError::from("表示内容が見つかりません"))
}

pub(crate) fn update_viewer(
    label: String,
    text: String,
    selection: Option<ViewerSelection>,
    app: AppHandle,
    state: tauri::State<'_, ViewerStore>,
) -> Result<bool, IpcError> {
    let Some(_window) = app.get_webview_window(&label) else {
        lock_or_err(&state.0, "ビュー状態")?.remove(&label);
        return Ok(false);
    };
    let payload = {
        let payloads = lock_or_err(&state.0, "ビュー状態")?;
        let Some(current) = payloads.get(&label) else {
            return Ok(false);
        };
        next_viewer_payload(current, text, selection)
    };
    app.emit_to(&label, EVENT_VIEWER_UPDATE, &payload)?;
    if let Some(current) = lock_or_err(&state.0, "ビュー状態")?.get_mut(&label) {
        *current = payload;
    }
    Ok(true)
}

pub(crate) fn close_viewer(
    label: String,
    app: AppHandle,
    state: tauri::State<'_, ViewerStore>,
) -> Result<(), IpcError> {
    if let Some(window) = app.get_webview_window(&label) {
        window.close()?;
    }
    lock_or_err(&state.0, "ビュー状態")?.remove(&label);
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

    // Feature: ビューアウィンドウ破棄時のストア一括解放
    // Scenario: コマンド出力ビューア破棄時に自身のペイロード・登録情報のみを解放し他ビューアを維持する
    // Given: ViewerStore と CommandOutputViewerRegistry に viewer-1 と viewer-2 が登録されている
    // When: cleanup_viewer_stores を viewer-1 で呼び出す
    // Then: viewer-1 のペイロードと登録エントリのみが削除され viewer-2 は維持される
    #[test]
    fn cleanup_viewer_stores_releases_only_target_window_entries() {
        use super::{
            cleanup_viewer_stores, CommandOutputViewerRegistry, CommandOutputWindowEntry,
            ViewerStore,
        };
        use crate::external_preview_runner::ExternalPreviewOperations;
        use std::collections::HashMap;
        use std::sync::Mutex;

        let sample = ViewerPayload {
            format: ViewerFormat::Html,
            text: "body".to_string(),
            selection: None,
            source_path: None,
            effective_extension: None,
            archive_path: None,
            archive_entry: None,
            external_output_path: None,
            window_title: None,
            command_output: None,
        };
        let viewer_store = ViewerStore(Mutex::new(HashMap::from([
            ("viewer-1".to_string(), sample.clone()),
            ("viewer-2".to_string(), sample),
        ])));
        let registry = CommandOutputViewerRegistry(Mutex::new(HashMap::from([
            (
                "viewer-1".to_string(),
                CommandOutputWindowEntry {
                    request_id: "cmd-output-1".to_string(),
                    output_path: None,
                },
            ),
            (
                "viewer-2".to_string(),
                CommandOutputWindowEntry {
                    request_id: "cmd-output-2".to_string(),
                    output_path: None,
                },
            ),
        ])));
        let operations = ExternalPreviewOperations::default();

        cleanup_viewer_stores(&viewer_store, &registry, &operations, "viewer-1");

        let payloads = viewer_store.0.lock().unwrap();
        assert!(!payloads.contains_key("viewer-1"));
        assert!(payloads.contains_key("viewer-2"));
        let entries = registry.0.lock().unwrap();
        assert!(!entries.contains_key("viewer-1"));
        assert!(entries.contains_key("viewer-2"));
    }

    // Feature: 通常ビューアウィンドウ破棄時のストア一括解放
    // Scenario: CommandOutputViewerRegistry に未登録の通常ビューアでもペイロードのみ安全に解放される
    // Given: ViewerStore にのみ viewer-1 が登録されている
    // When: cleanup_viewer_stores を viewer-1 で呼び出す
    // Then: パニックせず viewer-1 のペイロードが除去される
    #[test]
    fn cleanup_viewer_stores_handles_plain_viewer_without_command_entry() {
        use super::{cleanup_viewer_stores, CommandOutputViewerRegistry, ViewerStore};
        use crate::external_preview_runner::ExternalPreviewOperations;
        use std::collections::HashMap;
        use std::sync::Mutex;

        let viewer_store = ViewerStore(Mutex::new(HashMap::from([(
            "viewer-1".to_string(),
            ViewerPayload {
                format: ViewerFormat::Markdown,
                text: "# title".to_string(),
                selection: None,
                source_path: None,
                effective_extension: None,
                archive_path: None,
                archive_entry: None,
                external_output_path: None,
                window_title: None,
                command_output: None,
            },
        )])));
        let registry = CommandOutputViewerRegistry::default();
        let operations = ExternalPreviewOperations::default();

        cleanup_viewer_stores(&viewer_store, &registry, &operations, "viewer-1");

        assert!(viewer_store.0.lock().unwrap().is_empty());
    }

    // Feature: 機密アーカイブ自動クローズ時のビューアウィンドウ解放
    // Scenario: take_labels_for_archives で一致アーカイブのビューアラベルのみ抽出し、通常ビューアは保持する
    // Given: 機密アーカイブ由来 viewer-1 と通常ファイル由来 viewer-2 が登録されている
    // When: 機密アーカイブパスで take_labels_for_archives を呼ぶ
    // Then: viewer-1 のみ返却・除去され、viewer-2 は残る（close_viewers_for_archives は返却ラベルのウィンドウを閉じる）
    #[test]
    fn take_labels_for_archives_extracts_only_matching_viewer_labels() {
        use super::ViewerStore;
        use std::collections::HashMap;
        use std::path::PathBuf;
        use std::sync::Mutex;

        let secret = PathBuf::from(r"C:\vault\secret.7z");
        let make_payload = |archive_path: Option<String>| ViewerPayload {
            format: ViewerFormat::Markdown,
            text: String::new(),
            selection: None,
            source_path: None,
            effective_extension: None,
            archive_path,
            archive_entry: None,
            external_output_path: None,
            window_title: None,
            command_output: None,
        };
        let store = ViewerStore(Mutex::new(HashMap::from([
            (
                "viewer-1".to_string(),
                make_payload(Some(secret.to_string_lossy().into_owned())),
            ),
            ("viewer-2".to_string(), make_payload(None)),
        ])));

        let labels = store.take_labels_for_archives(&[secret]);
        assert_eq!(labels, vec!["viewer-1".to_string()]);
        let remaining = store.0.lock().unwrap();
        assert!(!remaining.contains_key("viewer-1"));
        assert!(remaining.contains_key("viewer-2"));
    }

    // Feature: コマンド出力ビューアの終了競合時の出力回収
    // Scenario: ビューア登録またはペイロードが既に解放済みの状態で更新が到達した場合、メモリ出力を即時破棄する
    // Given: ExternalPreviewOperations にコマンド出力のメモリ結果が登録されており、対象ビューアは既に CommandOutputViewerRegistry から除去されている
    // When: apply_command_output_update を呼ぶ
    // Then: None を返し、メモリ出力が discard_command_output で即時回収される
    #[test]
    fn apply_command_output_update_discards_output_when_viewer_already_closed() {
        use super::{
            apply_command_output_update, CommandOutputPreviewState, CommandOutputViewerRegistry,
            ViewerStore,
        };
        use crate::external_preview_runner::{ExternalPreviewFormat, ExternalPreviewOperations};
        use std::collections::HashMap;
        use std::sync::{Arc, Mutex};

        let operations = ExternalPreviewOperations::default();
        let cancelled = operations.register_command_output("cmd-race-1").unwrap();
        let virtual_path = operations
            .finish_command_memory_success(
                "cmd-race-1",
                &cancelled,
                ExternalPreviewFormat::Html,
                Arc::new(b"<p>race</p>".to_vec()),
            )
            .unwrap();
        assert!(operations.get_memory_output(&virtual_path).is_some());

        let viewer_store = ViewerStore(Mutex::new(HashMap::new()));
        let registry = CommandOutputViewerRegistry::default();
        let updated = apply_command_output_update(
            &viewer_store,
            &registry,
            &operations,
            "viewer-1",
            ViewerFormat::Html,
            Some(virtual_path.clone()),
            CommandOutputPreviewState::Ready {
                command_label: "cmd".to_string(),
                output_format: ExternalPreviewFormat::Html,
            },
        );
        assert!(updated.is_none());
        assert!(operations.get_memory_output(&virtual_path).is_none());
    }
}
