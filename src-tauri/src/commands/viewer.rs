use tauri::AppHandle;

use crate::access;
use crate::ipc_error::IpcError;
use crate::state::State;
use crate::viewer::{
    self, FindShortcutGuard, ViewerFormat, ViewerPayload, ViewerSelection, ViewerStore,
};

// Windowsでは同期command中のWebView生成がイベントループを塞ぐためasyncで実行する。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn open_viewer(
    format: ViewerFormat,
    text: String,
    selection: Option<ViewerSelection>,
    source_path: Option<String>,
    effective_extension: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
    doc_state: State<'_>,
    state: tauri::State<'_, ViewerStore>,
) -> Result<String, IpcError> {
    access::require_main_window(&window)?;
    if let Some(path) = source_path.as_deref() {
        access::allow_asset_scope_for_path(&app, std::path::Path::new(path));
    }
    viewer::open_viewer(
        format,
        text,
        selection,
        source_path,
        effective_extension,
        app,
        doc_state,
        state,
    )
    .await
}

#[tauri::command]
pub(crate) fn set_inline_preview_focus(
    focused: bool,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, FindShortcutGuard>,
) {
    if access::require_main_window(&window).is_err() {
        return;
    }
    state.set(focused);
}

#[tauri::command]
pub(crate) fn take_viewer_payload(
    label: String,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ViewerStore>,
) -> Result<ViewerPayload, IpcError> {
    access::require_matching_viewer_label(&window, &label)?;
    viewer::take_viewer_payload(label, state)
}

#[tauri::command]
pub(crate) fn update_viewer(
    label: String,
    text: String,
    selection: Option<ViewerSelection>,
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: tauri::State<'_, ViewerStore>,
) -> Result<bool, IpcError> {
    access::require_main_window(&window)?;
    viewer::update_viewer(label, text, selection, app, state)
}

#[tauri::command]
pub(crate) fn close_viewer(
    label: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: tauri::State<'_, ViewerStore>,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    viewer::close_viewer(label, app, state)
}
