use super::*;

#[tauri::command]
pub(crate) async fn save_pasted_image(
    bytes: Vec<u8>,
    mime_type: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<String, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.save_pasted_image(&bytes, &mime_type)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn cleanup_unused_images(
    path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let requested = PathBuf::from(path);
        Ok(with_doc(&state, |doc| {
            if doc.display_path() != Some(requested.as_path()) {
                return Ok(());
            }
            doc.cleanup_unused_images()
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn save_diagram_image(
    bytes: Vec<u8>,
    mime_type: String,
    shared: bool,
    source_path: String,
    archive_entry: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<String, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
            doc.save_diagram_image(&bytes, &mime_type, shared)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn finish_diagram_assets(
    source_path: String,
    archive_entry: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
            doc.finish_diagram_assets()
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn read_diagram_asset(
    path: String,
    source_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        if !access::is_main_window_label(&label) {
            let _ = resolve_authorized_source_path(
                &app,
                &label,
                &source_path,
                false,
                "このビューアの文書以外の図資産は読み込めません",
            )?;
        }
        let state = app.state::<Mutex<DocState>>();
        Ok::<Vec<u8>, IpcError>(with_doc(&state, |doc| {
            doc.check_diagram_source(&PathBuf::from(source_path), None)?;
            doc.read_diagram_asset(&PathBuf::from(path))
        })??)
    })
    .await??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn apply_diagram_edit(
    start: PosC,
    end: PosC,
    caret_before: PosC,
    text: String,
    expected: String,
    expected_line: String,
    source_path: String,
    archive_entry: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<EditResult, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        Ok(with_doc(&state, |doc| {
            doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
            doc.apply_diagram_edit(start, end, caret_before, &text, &expected, &expected_line)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn read_archive_asset(
    archive_path: String,
    entry: String,
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_string();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        access::authorize_viewer_archive_for_window(
            &app,
            &label,
            &archive_path,
            &entry,
            |p| matches!(p.format, ViewerFormat::Markdown | ViewerFormat::Image),
            "別のアーカイブまたはエントリのアセットは読み込めません",
        )?;
        let state = app.state::<Mutex<DocState>>();
        let archive = PathBuf::from(archive_path);
        let cache = access::validated_preview_cache_optional(cache_directory.as_deref())?;
        let plan = with_doc(&state, |doc| {
            doc.prepare_archive_asset_read(&archive, &entry)
        })??;
        Ok::<Vec<u8>, IpcError>(plan.read_with_cache(cache.as_ref())?)
    })
    .await??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub(crate) async fn read_file_asset(
    path: String,
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_string();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let _ = resolve_authorized_source_path(
            &app,
            &label,
            &path,
            true,
            "別のファイルのアセットは読み込めません",
        )?;
        let state = app.state::<Mutex<DocState>>();
        let path = PathBuf::from(path);
        let cache = access::validated_preview_cache_optional(cache_directory.as_deref())?;
        let plan = with_doc(&state, |doc| doc.prepare_file_asset_read(&path))??;
        Ok::<Vec<u8>, IpcError>(plan.read_with_cache(cache.as_ref())?)
    })
    .await??;
    Ok(tauri::ipc::Response::new(bytes))
}
