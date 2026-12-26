use std::sync::Mutex;

use tauri::{AppHandle, Manager};
use wasabipad_core::{OfficeExcelSheetChunk, OfficePreview};

use crate::access::{self, resolve_authorized_source_path};
use crate::ipc_error::IpcError;
use crate::office_preview;
use crate::state::{self, DocState};

#[tauri::command]
pub(crate) async fn read_office_preview(
    path: Option<String>,
    archive_path: Option<String>,
    archive_entry: Option<String>,
    effective_extension: Option<String>,
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<OfficePreview, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let (bytes, target_name, session_archive_path, archive_generation) =
            match (archive_path, archive_entry) {
                (Some(arc_path), Some(arc_entry)) => {
                    access::authorize_viewer_archive_for_window(
                        &app,
                        &label,
                        &arc_path,
                        &arc_entry,
                        |_| false,
                        "Office preview archive entry is not authorized.",
                    )?;
                    let generation = app
                        .state::<state::ConfidentialArchiveGeneration>()
                        .current();
                    let plan = {
                        let state = app.state::<Mutex<DocState>>();
                        state::with_doc(&state, |doc| {
                            doc.prepare_archive_office_read(
                                std::path::Path::new(&arc_path),
                                &arc_entry,
                            )
                        })??
                    };
                    let cache =
                        access::validated_preview_cache_optional(cache_directory.as_deref())?;
                    let bytes = plan.read_with_cache(cache.as_ref())?;
                    (
                        bytes,
                        arc_entry,
                        Some(std::path::PathBuf::from(&arc_path)),
                        Some(generation),
                    )
                }
                _ => {
                    let raw_path = path
                        .ok_or_else(|| IpcError::from("Officeファイルパスが指定されていません"))?;
                    let authorized = resolve_authorized_source_path(
                        &app,
                        &label,
                        &raw_path,
                        false,
                        "Office preview path is not the active document.",
                    )?;
                    let bytes = office_preview::read_office_file_bytes(&authorized)?;
                    (bytes, raw_path, None, None)
                }
            };
        let kind = wasabipad_core::office_kind_for_path(
            std::path::Path::new(&target_name),
            effective_extension.as_deref(),
        )
        .ok_or_else(|| IpcError::from("対応していないOfficeファイル形式です"))?;
        let parsed = wasabipad_core::parse_office_document(&bytes, kind)
            .map_err(|e| IpcError::from(e.to_string()))?;
        let store = app.state::<office_preview::OfficeSessionStore>();
        if let Some(expected_generation) = archive_generation {
            let confidential_gen = app.state::<state::ConfidentialArchiveGeneration>();
            store.insert_if_generation(
                &confidential_gen,
                expected_generation,
                label,
                session_archive_path,
                parsed,
            )
        } else {
            Ok(store.insert(label, session_archive_path, parsed))
        }
    })
    .await?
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
) -> Result<OfficeExcelSheetChunk, IpcError> {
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
    .await?
}

#[tauri::command]
pub(crate) async fn read_office_media(
    session_id: String,
    media_id: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        app.state::<office_preview::OfficeSessionStore>()
            .read_media(&label, &session_id, &media_id)
    })
    .await??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub(crate) async fn search_office_preview(
    session_id: String,
    query: wasabipad_core::OfficeSearchQuery,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::OfficeSearchOutcome, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<office_preview::OfficeSessionStore>()
            .search(&label, &session_id, &query)
    })
    .await?
}

#[tauri::command]
pub(crate) fn release_office_session(
    session_id: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), IpcError> {
    access::require_viewer_or_main(&window)?;
    app.state::<office_preview::OfficeSessionStore>()
        .release(window.label(), &session_id)
}
