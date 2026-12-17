use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Manager};

use crate::access::{self, resolve_authorized_source_path};
use crate::state::{self, DocState};
use crate::viewer::ViewerStore;

type BinaryArchiveCacheEntry = (PathBuf, String, std::sync::Arc<Vec<u8>>);

#[derive(Default)]
pub(crate) struct BinaryArchiveCache(Mutex<Option<BinaryArchiveCacheEntry>>);

impl BinaryArchiveCache {
    fn get(&self, archive: &std::path::Path, entry: &str) -> Option<std::sync::Arc<Vec<u8>>> {
        let guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().and_then(|(cached_archive, cached_entry, bytes)| {
            (cached_archive == archive && cached_entry == entry).then(|| std::sync::Arc::clone(bytes))
        })
    }

    fn put(&self, archive: PathBuf, entry: String, bytes: std::sync::Arc<Vec<u8>>) {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((archive, entry, bytes));
    }

    pub(crate) fn clear(&self) {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }
}

fn load_authorized_archive_binary(
    app: &AppHandle,
    label: &str,
    archive_path: &str,
    entry: &str,
) -> Result<std::sync::Arc<Vec<u8>>, String> {
    if !access::is_main_window_label(label) {
        let store = app.state::<ViewerStore>();
        let guard = store.0.lock().unwrap_or_else(|e| e.into_inner());
        let payload = guard.get(label);
        let expected_archive = payload
            .and_then(|p| p.archive_path.as_deref())
            .map(std::path::Path::new);
        let expected_entry = payload.and_then(|p| p.archive_entry.as_deref());
        access::authorize_viewer_archive_asset(
            label,
            archive_path,
            entry,
            expected_archive,
            expected_entry,
            false,
            "別のアーカイブまたはエントリのバイナリは読み込めません",
        )?;
    }
    let archive = std::path::Path::new(archive_path);
    let cache = app.state::<BinaryArchiveCache>();
    if let Some(bytes) = cache.get(archive, entry) {
        // メインウィンドウ時は現在開いているアーカイブとの一致だけ検証する
        if access::is_main_window_label(label) {
            let state = app.state::<Mutex<DocState>>();
            state::with_doc(&state, |doc| {
                doc.prepare_archive_binary_preview_read(archive, entry)
                    .map(|_| ())
            })?
            .map_err(|error| error.to_string())?;
        }
        return Ok(bytes);
    }
    let state = app.state::<Mutex<DocState>>();
    let plan = state::with_doc(&state, |doc| {
        doc.prepare_archive_binary_preview_read(archive, entry)
    })?
    .map_err(|error| error.to_string())?;
    let bytes = std::sync::Arc::new(plan.read_with_cache(None).map_err(|error| error.to_string())?);
    cache.put(archive.to_path_buf(), entry.to_string(), std::sync::Arc::clone(&bytes));
    Ok(bytes)
}

#[tauri::command]
pub(crate) async fn probe_binary_preview(
    path: Option<String>,
    archive_path: Option<String>,
    archive_entry: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::BinaryPreviewInfo, String> {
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
        let raw_path = path.ok_or_else(|| "バイナリプレビューの対象パスがありません".to_owned())?;
        let authorized = resolve_authorized_source_path(
            &app,
            &label,
            &raw_path,
            false,
            "バイナリプレビューのパスが表示中の文書と一致しません",
        )?;
        wasabipad_core::probe_file_binary(&authorized).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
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
) -> Result<tauri::ipc::Response, String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        if let (Some(archive), Some(entry)) = (archive_path, archive_entry) {
            let full = load_authorized_archive_binary(&app, &label, &archive, &entry)?;
            return Ok::<Vec<u8>, String>(wasabipad_core::slice_binary_chunk(&full, offset, length));
        }
        let raw_path = path.ok_or_else(|| "バイナリプレビューの対象パスがありません".to_owned())?;
        let authorized = resolve_authorized_source_path(
            &app,
            &label,
            &raw_path,
            false,
            "バイナリプレビューのパスが表示中の文書と一致しません",
        )?;
        wasabipad_core::read_file_binary_chunk(&authorized, offset, length)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())??;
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
) -> Result<Option<u64>, String> {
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
        let raw_path = path.ok_or_else(|| "バイナリプレビューの対象パスがありません".to_owned())?;
        let authorized = resolve_authorized_source_path(
            &app,
            &label,
            &raw_path,
            false,
            "バイナリプレビューのパスが表示中の文書と一致しません",
        )?;
        wasabipad_core::search_file_binary(&authorized, &needle, from_offset, forward)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}
