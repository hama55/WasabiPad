use std::sync::Mutex;

use tauri::{AppHandle, Manager};
use wasabipad_core::{OfficeExcelSheetChunk, OfficePreview};

use crate::access::{self, resolve_authorized_source_path};
use crate::office_preview;
use crate::state::DocState;
use crate::viewer::ViewerStore;

#[tauri::command]
pub(crate) async fn read_office_preview(
    path: Option<String>,
    archive_path: Option<String>,
    archive_entry: Option<String>,
    effective_extension: Option<String>,
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<OfficePreview, String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let (bytes, target_name) = match (archive_path, archive_entry) {
            (Some(arc_path), Some(arc_entry)) => {
                if !access::is_main_window_label(&label) {
                    let store = app.state::<ViewerStore>();
                    let guard = store.0.lock().unwrap_or_else(|e| e.into_inner());
                    let authorized = guard.get(&label).is_some_and(|payload| {
                        payload.archive_path.as_deref() == Some(arc_path.as_str())
                            && payload.archive_entry.as_deref() == Some(arc_entry.as_str())
                    });
                    if !authorized {
                        return Err("Office preview archive entry is not authorized.".to_string());
                    }
                }
                let plan = {
                    let state = app.state::<Mutex<DocState>>();
                    let mut guard = state.lock().map_err(|_| "文書ロックに失敗しました".to_string())?;
                    guard
                        .0
                        .prepare_archive_office_read(std::path::Path::new(&arc_path), &arc_entry)
                        .map_err(|e| e.to_string())?
                };
                let cache = access::validated_preview_cache_optional(cache_directory.as_deref())?;
                let bytes = plan
                    .read_with_cache(cache.as_ref())
                    .map_err(|e| e.to_string())?;
                (bytes, arc_entry)
            }
            _ => {
                let raw_path = path.ok_or_else(|| "Officeファイルパスが指定されていません".to_string())?;
                let authorized = resolve_authorized_source_path(
                    &app,
                    &label,
                    &raw_path,
                    false,
                    "Office preview path is not the active document.",
                )?;
                let bytes = office_preview::read_office_file_bytes(&authorized)?;
                (bytes, raw_path)
            }
        };
        let kind = wasabipad_core::office_kind_for_path(
            std::path::Path::new(&target_name),
            effective_extension.as_deref(),
        )
        .ok_or_else(|| "対応していないOfficeファイル形式です".to_string())?;
        let parsed = wasabipad_core::parse_office_document(&bytes, kind)
            .map_err(|e| e.to_string())?;
        Ok(app
            .state::<office_preview::OfficeSessionStore>()
            .insert(label, parsed))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn read_office_sheet_range(
    session_id: String,
    sheet_index: usize,
    row_start: usize,
    row_count: usize,
    col_start: usize,
    col_count: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<OfficeExcelSheetChunk, String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<office_preview::OfficeSessionStore>()
            .read_sheet_range(
                &label,
                &session_id,
                office_preview::OfficeSheetRangeRequest {
                    sheet_index,
                    row_start,
                    row_count,
                    col_start,
                    col_count,
                },
            )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn read_office_media(
    session_id: String,
    media_id: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        app.state::<office_preview::OfficeSessionStore>()
            .read_media(&label, &session_id, &media_id)
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub(crate) async fn search_office_preview(
    session_id: String,
    query: wasabipad_core::OfficeSearchQuery,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::OfficeSearchOutcome, String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<office_preview::OfficeSessionStore>()
            .search(&label, &session_id, &query)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn release_office_session(
    session_id: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_viewer_or_main(&window)?;
    app.state::<office_preview::OfficeSessionStore>()
        .release(window.label(), &session_id)
}
