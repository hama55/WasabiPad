use std::sync::Mutex;

use tauri::{AppHandle, Manager};

use crate::access::{self, resolve_authorized_source_path};
use crate::ipc_error::IpcError;
use crate::state::{self, BinaryArchiveCache, ConfidentialArchiveGeneration, DocState};

fn load_authorized_archive_binary(
    app: &AppHandle,
    label: &str,
    archive_path: &str,
    entry: &str,
) -> Result<std::sync::Arc<Vec<u8>>, IpcError> {
    access::authorize_viewer_archive_for_window(
        app,
        label,
        archive_path,
        entry,
        |_| false,
        "別のアーカイブまたはエントリのバイナリは読み込めません",
    )?;
    let archive = std::path::Path::new(archive_path);
    let cache = app.state::<BinaryArchiveCache>();
    if let Some(bytes) = cache.get(archive, entry) {
        // メインウィンドウ時は現在開いているアーカイブとの一致だけ検証する
        if access::is_main_window_label(label) {
            let state = app.state::<Mutex<DocState>>();
            state::with_doc(&state, |doc| {
                doc.prepare_archive_binary_preview_read(archive, entry)
                    .map(|_| ())
            })??;
        }
        return Ok(bytes);
    }
    let confidential_gen = app.state::<ConfidentialArchiveGeneration>();
    let generation = confidential_gen.current();
    let state = app.state::<Mutex<DocState>>();
    let plan = state::with_doc(&state, |doc| {
        doc.prepare_archive_binary_preview_read(archive, entry)
    })??;
    let bytes = std::sync::Arc::new(plan.read_with_cache(None)?);
    if !cache.put_if_generation(
        &confidential_gen,
        generation,
        archive.to_path_buf(),
        entry.to_string(),
        std::sync::Arc::clone(&bytes),
    ) {
        return Err(IpcError::from(
            "機密アーカイブが閉じられたためバイナリプレビューの読み込みを中断しました",
        ));
    }
    Ok(bytes)
}

#[tauri::command]
pub(crate) async fn probe_binary_preview(
    path: Option<String>,
    archive_path: Option<String>,
    archive_entry: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::BinaryPreviewInfo, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        if let (Some(archive), Some(entry)) = (archive_path, archive_entry) {
            let bytes = load_authorized_archive_binary(&app, &label, &archive, &entry)?;
            return Ok(wasabipad_core::BinaryPreviewInfo {
                total_bytes: bytes.len() as u64,
                source_kind: wasabipad_core::BinaryPreviewSourceKind::Archive,
            });
        }
        let raw_path =
            path.ok_or_else(|| IpcError::from("バイナリプレビューの対象パスがありません"))?;
        let authorized = resolve_authorized_source_path(
            &app,
            &label,
            &raw_path,
            false,
            "バイナリプレビューのパスが表示中の文書と一致しません",
        )?;
        Ok(wasabipad_core::probe_file_binary(&authorized)?)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn read_binary_chunk(
    path: Option<String>,
    archive_path: Option<String>,
    archive_entry: Option<String>,
    offset: u64,
    length: u64,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        if let (Some(archive), Some(entry)) = (archive_path, archive_entry) {
            let full = load_authorized_archive_binary(&app, &label, &archive, &entry)?;
            return Ok::<Vec<u8>, IpcError>(wasabipad_core::slice_binary_chunk(
                &full, offset, length,
            ));
        }
        let raw_path =
            path.ok_or_else(|| IpcError::from("バイナリプレビューの対象パスがありません"))?;
        let authorized = resolve_authorized_source_path(
            &app,
            &label,
            &raw_path,
            false,
            "バイナリプレビューのパスが表示中の文書と一致しません",
        )?;
        Ok(wasabipad_core::read_file_binary_chunk(
            &authorized,
            offset,
            length,
        )?)
    })
    .await??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn search_binary_preview(
    path: Option<String>,
    archive_path: Option<String>,
    archive_entry: Option<String>,
    needle: Vec<u8>,
    from_offset: u64,
    forward: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Option<u64>, IpcError> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        if let (Some(archive), Some(entry)) = (archive_path, archive_entry) {
            let full = load_authorized_archive_binary(&app, &label, &archive, &entry)?;
            return Ok(wasabipad_core::search_bytes_binary(
                &full,
                &needle,
                from_offset,
                forward,
            ));
        }
        let raw_path =
            path.ok_or_else(|| IpcError::from("バイナリプレビューの対象パスがありません"))?;
        let authorized = resolve_authorized_source_path(
            &app,
            &label,
            &raw_path,
            false,
            "バイナリプレビューのパスが表示中の文書と一致しません",
        )?;
        Ok(wasabipad_core::search_file_binary(
            &authorized,
            &needle,
            from_offset,
            forward,
        )?)
    })
    .await?
}
