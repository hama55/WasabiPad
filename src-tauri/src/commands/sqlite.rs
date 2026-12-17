use tauri::AppHandle;
use wasabipad_core::{read_sqlite_preview as read_sqlite_preview_core, SqlitePreview};

use crate::access::{self, resolve_authorized_source_path};

#[tauri::command]
pub(crate) async fn probe_sqlite_preview(
    path: String,
    window: tauri::WebviewWindow,
) -> Result<bool, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        wasabipad_core::is_sqlite_preview_eligible(std::path::Path::new(&path))
    })
    .await
    .map_err(|error| error.to_string())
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
) -> Result<SqlitePreview, String> {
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
    })
    .await
    .map_err(|error| error.to_string())?
}
