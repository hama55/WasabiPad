use std::path::PathBuf;
use wasabipad_core::BookmarkNode;
#[tauri::command]
pub(crate) fn load_bookmarks(window: tauri::WebviewWindow) -> Result<Vec<BookmarkNode>, String> {
    crate::access::require_main_window(&window)?;
    wasabipad_core::load_bookmarks().map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn save_bookmarks(
    nodes: Vec<BookmarkNode>,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_main_window(&window)?;
    wasabipad_core::save_bookmarks(&nodes).map_err(|e| e.to_string())
}

// 設定値はJSONとして扱い、キー単位で更新して別プロセスの変更を巻き戻さない。
#[tauri::command]
pub(crate) fn load_settings(window: tauri::WebviewWindow) -> Result<String, String> {
    crate::access::require_viewer_or_main(&window)?;
    wasabipad_core::load_settings().map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn update_setting(
    key: String,
    value_json: String,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_setting_update_allowed(&window, &key)?;
    wasabipad_core::update_setting(&key, &value_json).map_err(|e| e.to_string())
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
) -> Result<String, String> {
    crate::access::require_main_window(&window)?;
    wasabipad_core::next_available_path(&PathBuf::from(directory), &stem, &extension)
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn launch_new_instance(
    request: crate::instance::WindowRequest,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_main_window(&window)?;
    crate::instance::launch_new_instance(request)
}

#[tauri::command]
pub(crate) fn initial_window_request(
    window: tauri::WebviewWindow,
) -> Result<crate::instance::WindowRequest, String> {
    crate::access::require_main_window(&window)?;
    crate::instance::initial_window_request()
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

