use super::*;

#[tauri::command]
pub(crate) async fn list_archive_entries(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<String>, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let result = with_doc(&state, |doc| doc.list_archive_entries(&rel_path))?;
        result
            .map_err(|error| error.to_string())?
            .ok_or_else(|| "no entries".into())
    })
    .await
    .map_err(|error| error.to_string())?
}

// パスワード付き 7z/zip 用。入力されたパスワードを記憶させ、UI が失敗した操作を再試行する。
#[tauri::command]
pub(crate) fn set_archive_password(
    rel_path: String,
    password: String,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    with_doc(&state, |doc| doc.set_archive_password(&rel_path, &password))?
        .map_err(|error| error.to_string())
}

// フォルダの展開時に、その直下だけを取得する。
#[tauri::command]
pub(crate) async fn list_folder_entries(
    rel_dir: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<FolderEntry>, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let plan = with_doc(&state, |doc| doc.prepare_folder_entries(&rel_dir))?
            .ok_or_else(|| "no entries".to_owned())?;
        plan.read().map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn folder_metadata(
    paths: Vec<String>,
    include_counts: bool,
    window: tauri::WebviewWindow,
    state: State<'_>,
) -> Result<Vec<wasabipad_core::TreeMetadata>, String> {
    access::require_main_window(&window)?;
    let root = with_doc(&state, |doc| doc.workspace_root())?
        .ok_or_else(|| "no folder".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|path| {
                let entry_path = wasabipad_core::resolve_workspace_entry_path(&root, &path)
                    .map_err(|e| e.to_string())?;
                Ok(wasabipad_core::tree_metadata(&entry_path, include_counts))
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn resolve_address_bar_path(
    raw_path: String,
    base_dir: Option<String>,
    window: tauri::WebviewWindow,
) -> Result<String, String> {
    access::require_main_window(&window)?;
    let base = base_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    Ok(wasabipad_core::resolve_address_bar_path(
        &raw_path,
        base.as_deref(),
    ))
}

#[tauri::command]
pub(crate) async fn resolve_workspace_path(
    rel_path: String,
    window: tauri::WebviewWindow,
    state: State<'_>,
) -> Result<String, String> {
    access::require_main_window(&window)?;
    let root = with_doc(&state, |doc| doc.workspace_root())?
        .ok_or_else(|| "no folder".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        wasabipad_core::resolve_workspace_path_string(&root, &rel_path)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn create_note(
    dir: Option<String>,
    name: String,
    enc: EncodingId,
    eol: Eol,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.create_note(dir.as_deref(), &name, enc.into(), eol))?
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn create_folder(
    rel_dir: String,
    name: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<String, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let root = with_doc(&state, |doc| doc.prepare_create_folder_root())?
            .map_err(|e| e.to_string())?;
        wasabipad_core::create_folder_in_root(&root, &rel_dir, &name)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn rename_entry(
    rel_path: String,
    new_name: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.rename_entry(&rel_path, &new_name))?
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn move_entry(
    source_rel_path: String,
    target_rel_dir: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.move_entry(&source_rel_path, &target_rel_dir))?
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn copy_entry(
    source_rel_path: String,
    target_rel_dir: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.copy_entry(&source_rel_path, &target_rel_dir))?
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn copy_entry_as(
    source_rel_path: String,
    target_rel_dir: String,
    target_name: String,
    overwrite: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| {
            doc.copy_entry_as(&source_rel_path, &target_rel_dir, &target_name, overwrite)
        })?
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn move_entry_as(
    source_rel_path: String,
    target_rel_dir: String,
    target_name: String,
    overwrite: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| {
            doc.move_entry_as(&source_rel_path, &target_rel_dir, &target_name, overwrite)
        })?
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn delete_entry(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.delete_entry(&rel_path))?
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn delete_entry_without_backup(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.delete_entry_without_backup(&rel_path))?
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn restore_deleted_entry(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.restore_deleted_entry(&rel_path))?
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}


pub(super) fn preview_cache_info_for_cache(cache: &PreviewCache) -> Result<PreviewCacheInfo, String> {
    std::fs::create_dir_all(cache.directory()).map_err(|error| error.to_string())?;
    let bytes = cache.total_bytes().map_err(|error| error.to_string())?;
    Ok(PreviewCacheInfo {
        directory: cache.directory().to_string_lossy().into_owned(),
        bytes,
    })
}

#[tauri::command]
pub(crate) async fn preview_cache_info(
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
) -> Result<PreviewCacheInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let cache = access::validated_preview_cache(cache_directory.as_deref())?;
        preview_cache_info_for_cache(&cache)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn clear_preview_cache(
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        access::validated_preview_cache(cache_directory.as_deref())?
            .clear()
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

