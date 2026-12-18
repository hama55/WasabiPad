use super::*;

#[tauri::command]
pub(crate) async fn list_archive_entries(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<String>, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let plan = with_doc(&state, |doc| doc.prepare_list_archive_entries(&rel_path))??
            .ok_or_else(|| IpcError::from("no entries"))?;
        Ok(plan.read()?)
    })
    .await?
}

// パスワード付き 7z/zip 用。入力されたパスワードを記憶させ、UI が失敗した操作を再試行する。
#[tauri::command]
pub(crate) fn set_archive_password(
    rel_path: String,
    password: String,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    Ok(with_doc(&state, |doc| {
        doc.set_archive_password(&rel_path, &password)
    })??)
}

// フォルダの展開時に、その直下だけを取得する。
#[tauri::command]
pub(crate) async fn list_folder_entries(
    rel_dir: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<FolderEntry>, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let plan = with_doc(&state, |doc| doc.prepare_folder_entries(&rel_dir))?
            .ok_or_else(|| IpcError::from("no entries"))?;
        Ok(plan.read()?)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn folder_metadata(
    paths: Vec<String>,
    include_counts: bool,
    window: tauri::WebviewWindow,
    state: State<'_>,
) -> Result<Vec<wasabipad_core::TreeMetadata>, IpcError> {
    access::require_main_window(&window)?;
    let root =
        with_doc(&state, |doc| doc.workspace_root())?.ok_or_else(|| IpcError::from("no folder"))?;
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|path| {
                let entry_path = wasabipad_core::resolve_workspace_entry_path(&root, &path)?;
                Ok(wasabipad_core::tree_metadata(&entry_path, include_counts))
            })
            .collect()
    })
    .await?
}

#[tauri::command]
pub(crate) async fn resolve_address_bar_path(
    raw_path: String,
    base_dir: Option<String>,
    window: tauri::WebviewWindow,
) -> Result<String, IpcError> {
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
) -> Result<String, IpcError> {
    access::require_main_window(&window)?;
    let root =
        with_doc(&state, |doc| doc.workspace_root())?.ok_or_else(|| IpcError::from("no folder"))?;
    tauri::async_runtime::spawn_blocking(move || {
        Ok(wasabipad_core::resolve_workspace_path_string(
            &root, &rel_path,
        )?)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn create_note(
    dir: Option<String>,
    name: String,
    enc: EncodingId,
    eol: Eol,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.create_note(dir.as_deref(), &name, enc.into(), eol)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn create_folder(
    rel_dir: String,
    name: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<String, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let root = with_doc(&state, |doc| doc.prepare_create_folder_root())??;
        Ok(wasabipad_core::create_folder_in_root(
            &root, &rel_dir, &name,
        )?)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn rename_entry(
    rel_path: String,
    new_name: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.rename_entry(&rel_path, &new_name)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn move_entry(
    source_rel_path: String,
    target_rel_dir: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.move_entry(&source_rel_path, &target_rel_dir)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn copy_entry(
    source_rel_path: String,
    target_rel_dir: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let root = with_doc(&state, |doc| doc.prepare_create_folder_root())??;
        wasabipad_core::copy_workspace_entry_no_overwrite(
            &root,
            &source_rel_path,
            &target_rel_dir,
            "",
        )?;
        Ok(with_doc(&state, |doc| doc.current_workspace_info())??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn copy_entry_as(
    source_rel_path: String,
    target_rel_dir: String,
    target_name: String,
    overwrite: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        if !overwrite {
            let root = with_doc(&state, |doc| doc.prepare_create_folder_root())??;
            wasabipad_core::copy_workspace_entry_no_overwrite(
                &root,
                &source_rel_path,
                &target_rel_dir,
                &target_name,
            )?;
            return Ok(with_doc(&state, |doc| doc.current_workspace_info())??);
        }
        Ok(with_doc(&state, |doc| {
            doc.copy_entry_as(&source_rel_path, &target_rel_dir, &target_name, true)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn move_entry_as(
    source_rel_path: String,
    target_rel_dir: String,
    target_name: String,
    overwrite: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.move_entry_as(&source_rel_path, &target_rel_dir, &target_name, overwrite)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn delete_entry(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| doc.delete_entry(&rel_path))??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn delete_entry_without_backup(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.delete_entry_without_backup(&rel_path)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn restore_deleted_entry(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.restore_deleted_entry(&rel_path)
        })??)
    })
    .await?
}

pub(super) fn preview_cache_info_for_cache(
    cache: &PreviewCache,
) -> Result<PreviewCacheInfo, IpcError> {
    std::fs::create_dir_all(cache.directory())?;
    let bytes = cache.total_bytes()?;
    Ok(PreviewCacheInfo {
        directory: cache.directory().to_string_lossy().into_owned(),
        bytes,
    })
}

#[tauri::command]
pub(crate) async fn preview_cache_info(
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
) -> Result<PreviewCacheInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let cache = access::validated_preview_cache(cache_directory.as_deref())?;
        preview_cache_info_for_cache(&cache)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn clear_preview_cache(
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        Ok(access::validated_preview_cache(cache_directory.as_deref())?.clear()?)
    })
    .await?
}
