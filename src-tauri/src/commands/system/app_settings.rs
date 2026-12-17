use std::path::PathBuf;
use wasabipad_core::BookmarkNode;

use crate::ipc_error::IpcError;

#[tauri::command]
pub(crate) fn load_bookmarks(
    window: tauri::WebviewWindow,
) -> Result<Vec<BookmarkNode>, IpcError> {
    crate::access::require_main_window(&window)?;
    Ok(wasabipad_core::load_bookmarks()?)
}

#[tauri::command]
pub(crate) fn save_bookmarks(
    nodes: Vec<BookmarkNode>,
    window: tauri::WebviewWindow,
) -> Result<(), IpcError> {
    crate::access::require_main_window(&window)?;
    Ok(wasabipad_core::save_bookmarks(&nodes)?)
}

// 設定値はJSONとして扱い、キー単位で更新して別プロセスの変更を巻き戻さない。
#[tauri::command]
pub(crate) fn load_settings(window: tauri::WebviewWindow) -> Result<String, IpcError> {
    crate::access::require_viewer_or_main(&window)?;
    Ok(wasabipad_core::load_settings()?)
}

#[tauri::command]
pub(crate) fn update_setting(
    key: String,
    value_json: String,
    window: tauri::WebviewWindow,
) -> Result<(), IpcError> {
    crate::access::require_setting_update_allowed(&window, &key)?;
    Ok(wasabipad_core::update_setting(&key, &value_json)?)
}

#[tauri::command]
pub(crate) fn path_is_directory(path: String, window: tauri::WebviewWindow) -> bool {
    if crate::access::require_main_window(&window).is_err() {
        return false;
    }
    PathBuf::from(path).is_dir()
}

#[tauri::command]
pub(crate) fn next_memo_path(
    directory: String,
    stem: String,
    extension: String,
    window: tauri::WebviewWindow,
) -> Result<String, IpcError> {
    crate::access::require_main_window(&window)?;
    Ok(
        wasabipad_core::next_available_path(&PathBuf::from(directory), &stem, &extension)?
            .to_string_lossy()
            .into_owned(),
    )
}

#[tauri::command]
pub(crate) fn launch_new_instance(
    request: crate::instance::WindowRequest,
    window: tauri::WebviewWindow,
) -> Result<(), IpcError> {
    crate::access::require_main_window(&window)?;
    crate::instance::launch_new_instance(request).map_err(IpcError::from)
}

#[tauri::command]
pub(crate) fn initial_window_request(
    window: tauri::WebviewWindow,
) -> Result<crate::instance::WindowRequest, IpcError> {
    crate::access::require_main_window(&window)?;
    crate::instance::initial_window_request().map_err(IpcError::from)
}

#[tauri::command]
pub(crate) fn take_pending_window_requests(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::instance::InstanceServer>,
) -> Vec<crate::instance::WindowRequest> {
    if crate::access::require_main_window(&window).is_err() {
        return Vec::new();
    }
    crate::instance::take_pending_window_requests(&state)
}

