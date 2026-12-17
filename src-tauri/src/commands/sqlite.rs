use tauri::AppHandle;
use wasabipad_core::{read_sqlite_preview as read_sqlite_preview_core, SqlitePreview};

use crate::access::{self, resolve_authorized_source_path};
use crate::ipc_error::IpcError;

#[tauri::command]
pub(crate) async fn probe_sqlite_preview(
    path: String,
    window: tauri::WebviewWindow,
) -> Result<bool, IpcError> {
    access::require_main_window(&window)?;
    Ok(tauri::async_runtime::spawn_blocking(move || {
        wasabipad_core::is_sqlite_preview_eligible(std::path::Path::new(&path))
    })
    .await?)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn read_sqlite_preview(
    path: String,
    selected_name: Option<String>,
    offset: usize,
    limit: usize,
    include_metadata: bool,
    query_sql: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<SqlitePreview, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let authorized = resolve_authorized_source_path(
            &app,
            &label,
            &path,
            false,
            "SQLite preview path is not the active document.",
        )?;
        read_sqlite_preview_core(
            &authorized,
            selected_name.as_deref(),
            offset,
            limit,
            include_metadata,
            query_sql.as_deref(),
        )
        .map_err(IpcError::from)
    })
    .await?
}
