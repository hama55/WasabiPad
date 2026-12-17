use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Emitter, Manager};

use wasabipad_core::{
    find_all_in_range_snapshot, find_in_snapshot, search_all_in_snapshot, Doc, DocFindOutcome,
    DocFindProgress, DocInfo, DocSearchAllOutcome, EditManyItem, EditManyResult, EditResult,
    EncodingId, Eol, ExternalCheck, ExternalMergePreview, FindCursor, FindOutcome, FindResult,
    FolderEntry, MarkdownFenceState, OpenAs, PosC, PreviewCache, ReplaceChunkResult, SaveOutcome,
    EVENT_DOCUMENT_INDEX_PROGRESS, EVENT_DOCUMENT_LOAD_PROGRESS, EVENT_DOCUMENT_SAVE_PROGRESS,
    EVENT_DOC_FIND_PROGRESS, EVENT_DOC_SEARCH_ALL_BATCH,
};

use crate::access::{self, resolve_authorized_source_path};
use crate::commands::search::{cancel_active_doc_searches, DocFindCancel, DocSearchAllCancel};
use crate::state::{with_doc, DocState, DocumentOpenGeneration, State};
use crate::viewer::{ViewerFormat, ViewerStore};

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewCacheInfo {
    directory: String,
    bytes: u64,
}

const EXTERNAL_MERGE_RETRY_CODE: &str = "external_merge_retry";

fn load_error(error: std::io::Error) -> String {
    if wasabipad_core::is_load_cancelled(&error) {
        wasabipad_core::LOAD_CANCELLED_ERROR.into()
    } else if error.kind() == std::io::ErrorKind::NotFound {
        "document_not_found".into()
    } else {
        error.to_string()
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DocumentLoadProgress {
    loaded: u64,
    total: u64,
    percent: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProgressAction {
    Cancel,
    Skip,
    Emit(u8),
}

fn next_progress_action(
    latest: &crate::state::DocumentOpenGeneration,
    generation: u64,
    last_emitted: &mut Option<u8>,
    loaded: u64,
    total: u64,
) -> ProgressAction {
    if !latest.is_current(generation) {
        return ProgressAction::Cancel;
    }
    let percent = if total == 0 {
        100
    } else {
        loaded.saturating_mul(100).saturating_div(total).min(100) as u8
    };
    if *last_emitted == Some(percent) && loaded != 0 && loaded != total {
        return ProgressAction::Skip;
    }
    *last_emitted = Some(percent);
    ProgressAction::Emit(percent)
}

fn make_progress_reporter<'a>(
    app: &'a AppHandle,
    latest: &'a crate::state::DocumentOpenGeneration,
    generation: u64,
) -> impl FnMut(u64, u64) -> bool + 'a {
    let mut last_emitted: Option<u8> = None;
    move |loaded: u64, total: u64| match next_progress_action(
        latest,
        generation,
        &mut last_emitted,
        loaded,
        total,
    ) {
        ProgressAction::Cancel => false,
        ProgressAction::Skip => true,
        ProgressAction::Emit(percent) => {
            if let Err(error) = app.emit(
                EVENT_DOCUMENT_LOAD_PROGRESS,
                DocumentLoadProgress { loaded, total, percent },
            ) {
                eprintln!("文書読み込み進捗の通知に失敗しました: {error}");
            }
            true
        }
    }
}

fn spawn_background_indexer(
    indexer: Option<wasabipad_core::BackgroundIndexer>,
    app: &AppHandle,
    generation: u64,
) {
    let Some(indexer) = indexer else {
        return;
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let latest = app.state::<crate::state::DocumentOpenGeneration>();
        indexer.run(|progress| {
            if !latest.is_current(generation) {
                return false;
            }
            if let Err(error) = app.emit(EVENT_DOCUMENT_INDEX_PROGRESS, progress) {
                eprintln!("文書インデックス進捗の通知に失敗しました: {error}");
            }
            true
        });
    });
}

#[tauri::command]
pub(crate) async fn open_path(
    path: String,
    open_as: Option<OpenAs>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    let generation = app.state::<DocumentOpenGeneration>().advance();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let latest = app.state::<DocumentOpenGeneration>();
        let mut report = make_progress_reporter(&app, &latest, generation);
        let mut d = Doc::open_with_progress_as(&PathBuf::from(&path), open_as, Some(&mut report))
            .map_err(load_error)?;
        // フォルダを開いた場合 d.path は先頭の実ファイルを指す (フォルダ自体は保存先を持たない)
        let info_path = d
            .path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or(path);
        let info = d.info(info_path).map_err(|error| error.to_string())?;
        let indexer = with_doc(&state, |doc| {
            if !latest.is_current(generation) {
                return Err(wasabipad_core::LOAD_CANCELLED_ERROR.to_owned());
            }
            d.take_deleted_entries_from(doc);
            let indexer = d.take_background_indexer();
            *doc = d;
            Ok(indexer)
        })??;
        spawn_background_indexer(indexer, &app, generation);
        access::allow_asset_scope_for_path(&app, std::path::Path::new(&info.path));
        Ok(info)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn cancel_document_open(
    window: tauri::WebviewWindow,
    generation: tauri::State<'_, DocumentOpenGeneration>,
) {
    if access::require_main_window(&window).is_err() {
        return;
    }
    generation.advance();
}

#[tauri::command]
pub(crate) fn new_doc(
    window: tauri::WebviewWindow,
    state: State,
    generation: tauri::State<'_, DocumentOpenGeneration>,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    generation.advance();
    with_doc(&state, |doc| *doc = Doc::empty())
}

#[tauri::command]
pub(crate) fn close_doc(
    window: tauri::WebviewWindow,
    state: State,
    generation: tauri::State<'_, DocumentOpenGeneration>,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    generation.advance();
    with_doc(&state, |doc| *doc = Doc::empty()) // mmap解放 (ファイルロック解除)
}

#[tauri::command]
pub(crate) async fn lines(
    start: usize,
    count: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<String>, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        with_doc(&app.state::<Mutex<DocState>>(), |doc| doc.lines(start, count))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn line_char_len(
    line: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<usize, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        with_doc(&app.state::<Mutex<DocState>>(), |doc| doc.line_char_len(line))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn markdown_fence_state_before(
    line: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Option<MarkdownFenceState>, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        with_doc(&app.state::<Mutex<DocState>>(), |doc| {
            doc.markdown_fence_state_before(line)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn select_entry(
    rel_path: String,
    open_as: Option<OpenAs>,
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    let generation = app.state::<DocumentOpenGeneration>().advance();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let latest = app.state::<DocumentOpenGeneration>();
        let cache = access::validated_preview_cache_optional(cache_directory.as_deref())?;
        let require_current = || {
            latest
                .is_current(generation)
                .then_some(())
                .ok_or_else(|| wasabipad_core::LOAD_CANCELLED_ERROR.to_owned())
        };
        require_current()?;
        let selection = with_doc(&state, |doc| doc.folder_file_selection(&rel_path, open_as))?;
        let info = if let Some(mut selection) = selection {
            let mut report = make_progress_reporter(&app, &latest, generation);
            let info = match open_as {
                Some(open_as) => selection.select_entry_as_with_cache_and_progress(
                    &rel_path,
                    open_as,
                    cache.as_ref(),
                    Some(&mut report),
                ),
                None => selection.select_entry_with_cache_and_progress(
                    &rel_path,
                    cache.as_ref(),
                    Some(&mut report),
                ),
            }
            .map_err(load_error)?
            .ok_or_else(|| "no entry".to_owned())?;
            let indexer = with_doc(&state, |doc| {
                require_current()?;
                selection.take_deleted_entries_from(doc);
                let indexer = selection.take_background_indexer();
                *doc = selection;
                Ok::<_, String>(indexer)
            })??;
            spawn_background_indexer(indexer, &app, generation);
            info
        } else {
            with_doc(&state, |doc| {
                require_current()?;
                match open_as {
                    Some(open_as) => {
                        doc.select_entry_as_with_cache(&rel_path, open_as, cache.as_ref())
                    }
                    None => doc.select_entry_with_cache(&rel_path, cache.as_ref()),
                }
                .map_err(load_error)?
                .ok_or_else(|| "no entry".to_owned())
            })??
        };
        access::allow_asset_scope_for_path(&app, std::path::Path::new(&info.path));
        Ok(info)
    })
    .await
    .map_err(|error| error.to_string())?
}

// ツリーの展開ボタン用。アーカイブの中身一覧だけを安価に取得する (本文は読まない)。
// rel_path が空文字なら直接開いているアーカイブ自身、それ以外はフォルダ内の相対パス。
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
        with_doc(&state, |doc| doc.create_folder(&rel_dir, &name))?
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

#[tauri::command]
pub(crate) async fn save_pasted_image(
    bytes: Vec<u8>,
    mime_type: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<String, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.save_pasted_image(&bytes, &mime_type))?
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn cleanup_unused_images(
    path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let requested = PathBuf::from(path);
        with_doc(&state, |doc| {
            if doc.display_path() != Some(requested.as_path()) {
                return Ok(());
            }
            doc.cleanup_unused_images()
        })?
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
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
) -> Result<String, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| {
            doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
            doc.save_diagram_image(&bytes, &mime_type, shared)
        })?
        .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn finish_diagram_assets(
    source_path: String,
    archive_entry: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| {
            doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
            doc.finish_diagram_assets()
        })?
        .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn read_diagram_asset(
    path: String,
    source_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, String> {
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
        with_doc(&state, |doc| {
            doc.check_diagram_source(&PathBuf::from(source_path), None)?;
            doc.read_diagram_asset(&PathBuf::from(path))
        })?
        .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())??;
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
) -> Result<EditResult, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| {
            doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
            doc.apply_diagram_edit(start, end, caret_before, &text, &expected, &expected_line)
        })?
        .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn edit(
    start: PosC,
    end: PosC,
    caret_before: PosC,
    text: String,
    coalesce: bool,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<EditResult, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    with_doc(&state, |doc| {
        doc.edit(start, end, caret_before, &text, coalesce)
    })?
    .ok_or_else(|| "閲覧専用の文書は編集できません".to_string())
}

#[tauri::command]
pub(crate) fn edit_many(
    edits: Vec<EditManyItem>,
    caret_before: PosC,
    primary_index: usize,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<EditManyResult, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    with_doc(&state, |doc| {
        doc.try_edit_many(edits, caret_before, primary_index)
    })?
    .map_err(|message| message.to_string())
}

#[tauri::command]
pub(crate) fn undo(window: tauri::WebviewWindow, state: State) -> Result<Option<EditResult>, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    with_doc(&state, Doc::undo)
}

#[tauri::command]
pub(crate) fn redo(window: tauri::WebviewWindow, state: State) -> Result<Option<EditResult>, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    with_doc(&state, Doc::redo)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn find(
    pat: String,
    from: PosC,
    forward: bool,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Option<FindResult>, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let snap = with_doc(&state, |doc| doc.search_snapshot())?;
        let cancel = AtomicBool::new(false);
        match find_in_snapshot(
            &snap,
            &pat,
            from,
            forward,
            match_case,
            use_regex,
            whole_word,
            true,
            &cancel,
            &|_, _, _, _| {},
        )? {
            DocFindOutcome::Found { start, end } => Ok(Some(FindResult { start, end })),
            _ => Ok(None),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn find_all_in_range(
    pat: String,
    first_line: usize,
    last_line: usize,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    max_matches: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<FindResult>, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let snap = with_doc(&state, |doc| doc.search_snapshot())?;
        let cancel = AtomicBool::new(false);
        find_all_in_range_snapshot(
            &snap,
            &pat,
            first_line,
            last_line,
            match_case,
            use_regex,
            whole_word,
            max_matches,
            &cancel,
        )
        .map(|matches| {
            matches
                .into_iter()
                .map(|(start, end)| FindResult { start, end })
                .collect()
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn doc_find(
    pat: String,
    from: PosC,
    forward: bool,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    wrap_around: bool,
    search_id: u32,
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: State<'_>,
    cancel: tauri::State<'_, DocFindCancel>,
) -> Result<DocFindOutcome, String> {
    access::require_main_window(&window)?;
    let snap = with_doc(&state, |doc| doc.search_snapshot())?;
    let flag = cancel.0.take_over(search_id)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let emit_flag = Arc::clone(&flag);
        let on_progress = |scanned_bytes, total_bytes, scanned_lines, total_lines| {
            if app
                .emit(
                    EVENT_DOC_FIND_PROGRESS,
                    DocFindProgress {
                        search_id,
                        scanned_bytes,
                        total_bytes,
                        scanned_lines,
                        total_lines,
                    },
                )
                .is_err()
            {
                emit_flag.store(true, Ordering::Relaxed);
            }
        };
        find_in_snapshot(
            &snap,
            &pat,
            from,
            forward,
            match_case,
            use_regex,
            whole_word,
            wrap_around,
            &flag,
            &on_progress,
        )
    })
    .await
    .map_err(|error| error.to_string())?;
    cancel.0.clear(search_id);
    result
}

#[tauri::command]
pub(crate) fn doc_find_cancel(
    search_id: u32,
    window: tauri::WebviewWindow,
    cancel: tauri::State<'_, DocFindCancel>,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    cancel.0.cancel(search_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn doc_search_all(
    pat: String,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    max_matches: usize,
    search_id: u32,
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: State<'_>,
    cancel: tauri::State<'_, DocSearchAllCancel>,
) -> Result<DocSearchAllOutcome, String> {
    access::require_main_window(&window)?;
    let snap = with_doc(&state, |doc| doc.search_snapshot())?;
    let flag = cancel.0.take_over(search_id)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let emit_flag = Arc::clone(&flag);
        let on_batch = |batch| {
            if app.emit(EVENT_DOC_SEARCH_ALL_BATCH, batch).is_err() {
                emit_flag.store(true, Ordering::Relaxed);
            }
        };
        search_all_in_snapshot(
            &snap,
            &pat,
            match_case,
            use_regex,
            whole_word,
            max_matches,
            search_id,
            &flag,
            &on_batch,
        )
    })
    .await
    .map_err(|error| error.to_string());
    cancel.0.clear(search_id);
    result
}

#[tauri::command]
pub(crate) fn doc_search_all_cancel(
    search_id: u32,
    window: tauri::WebviewWindow,
    cancel: tauri::State<'_, DocSearchAllCancel>,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    cancel.0.cancel(search_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn find_step(
    pat: String,
    from: PosC,
    match_case: bool,
    cursor: Option<FindCursor>,
    budget: usize,
    use_regex: bool,
    whole_word: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<FindOutcome, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| {
            doc.find_step_with_options(
                &pat,
                from,
                match_case,
                use_regex,
                whole_word,
                cursor,
                budget,
            )
        })?
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn replace_all_chunk(
    pat: String,
    rep: String,
    match_case: bool,
    budget: usize,
    use_regex: bool,
    whole_word: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<ReplaceChunkResult, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| {
            doc.replace_all_chunk_with_options(&pat, &rep, match_case, use_regex, whole_word, budget)
        })?
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn replace_all_cancel(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<EditResult, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, Doc::replace_all_cancel)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn save_file(
    path: String,
    enc: EncodingId,
    eol: Eol,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<SaveOutcome, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let (outcome, indexer) = with_doc(&state, |doc| {
            let outcome =
                doc.save_with_progress(&PathBuf::from(path), enc.into(), eol, |progress| {
                    let _ = app.emit(EVENT_DOCUMENT_SAVE_PROGRESS, progress);
                })?;
            Ok::<_, std::io::Error>((outcome, doc.take_background_indexer()))
        })?
        .map_err(|e| e.to_string())?;
        if indexer.is_some() {
            let generation = app.state::<DocumentOpenGeneration>().advance();
            spawn_background_indexer(indexer, &app, generation);
        }
        Ok(outcome)
    })
    .await
    .map_err(|error| error.to_string())?
}

// 外部変更ポーリング (フロントの定期タイマーから呼ぶ)。dirty はフロントが管理する
// 未保存フラグ。小/巨大ファイルの区別も含め、判定はすべて core 側が持つ。
#[tauri::command]
pub(crate) async fn poll_external(
    dirty: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<ExternalCheck, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let (check, indexer) = with_doc(&state, |doc| {
            let check = doc.poll_external(dirty);
            let indexer = matches!(check, ExternalCheck::Reloaded { .. })
                .then(|| doc.take_background_indexer())
                .flatten();
            (check, indexer)
        })?;
        if indexer.is_some() {
            let generation = app.state::<DocumentOpenGeneration>().advance();
            spawn_background_indexer(indexer, &app, generation);
        }
        Ok(check)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn reload_from_disk(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let (info, indexer) = with_doc(&state, |doc| {
            let info = doc.reload_from_disk()?;
            Ok::<_, std::io::Error>((info, doc.take_background_indexer()))
        })?
        .map_err(|e| e.to_string())?;
        if indexer.is_some() {
            let generation = app.state::<DocumentOpenGeneration>().advance();
            spawn_background_indexer(indexer, &app, generation);
        }
        Ok(info)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn ack_external(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, Doc::ack_external)?.map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn external_merge_preview(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<ExternalMergePreview, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.external_merge_preview())
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn merge_external(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.merge_external())
            .map_err(|error| error.to_string())?
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::WouldBlock {
                    EXTERNAL_MERGE_RETRY_CODE.to_string()
                } else {
                    error.to_string()
                }
            })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn set_encoding(
    enc: EncodingId,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    with_doc(&state, |doc| doc.set_enc(enc.into()))
}

#[tauri::command]
pub(crate) fn set_eol(
    eol: Eol,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    with_doc(&state, |doc| doc.set_eol(eol))
}

#[tauri::command]
pub(crate) async fn reload_with_encoding(
    enc: EncodingId,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, String> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let (info, indexer) = with_doc(&state, |doc| {
            let info = doc.reload_with_encoding(enc.into())?;
            Ok::<_, std::io::Error>((info, doc.take_background_indexer()))
        })?
        .map_err(|e| e.to_string())?;
        if indexer.is_some() {
            let generation = app.state::<DocumentOpenGeneration>().advance();
            spawn_background_indexer(indexer, &app, generation);
        }
        Ok(info)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn read_archive_asset(
    archive_path: String,
    entry: String,
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_string();
    if !access::is_main_window_label(&label) {
        let store = app.state::<ViewerStore>();
        let guard = store.0.lock().unwrap_or_else(|e| e.into_inner());
        let payload = guard.get(&label);
        let expected_archive = payload
            .and_then(|p| p.archive_path.as_deref())
            .map(std::path::Path::new);
        let expected_entry = payload.and_then(|p| p.archive_entry.as_deref());
        let allow_related =
            payload.is_some_and(|p| matches!(p.format, ViewerFormat::Markdown | ViewerFormat::Image));
        access::authorize_viewer_archive_asset(
            &label,
            &archive_path,
            &entry,
            expected_archive,
            expected_entry,
            allow_related,
            "別のアーカイブまたはエントリのアセットは読み込めません",
        )?;
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let archive = PathBuf::from(archive_path);
        let cache = access::validated_preview_cache_optional(cache_directory.as_deref())?;
        let plan = with_doc(&state, |doc| doc.prepare_archive_asset_read(&archive, &entry))?
            .map_err(|error| error.to_string())?;
        plan.read_with_cache(cache.as_ref())
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub(crate) async fn read_file_asset(
    path: String,
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<tauri::ipc::Response, String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_string();
    let _ = resolve_authorized_source_path(
        &app,
        &label,
        &path,
        true,
        "別のファイルのアセットは読み込めません",
    )?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let path = PathBuf::from(path);
        let cache = access::validated_preview_cache_optional(cache_directory.as_deref())?;
        with_doc(&state, |doc| doc.read_file_asset_with_cache(&path, cache.as_ref()))?
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn preview_cache_info_for_cache(cache: &PreviewCache) -> Result<PreviewCacheInfo, String> {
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

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 文書読み込み中断時のエラーコード正規化
    // Scenario: 実 IO 中断によるキャンセルエラーを document_open_cancelled に変換する
    // Given: キャンセルされた読み込みの io::Error と NotFound エラー
    // When: load_error で IPC 返却文字列に変換する
    // Then: キャンセルは "document_open_cancelled"、NotFound は "document_not_found" になる
    #[test]
    fn maps_cancelled_load_error_to_ipc_code() {
        let cancelled = std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            wasabipad_core::LOAD_CANCELLED_ERROR,
        );
        assert_eq!(load_error(cancelled), "document_open_cancelled");
        let not_found = std::io::Error::new(std::io::ErrorKind::NotFound, "missing");
        assert_eq!(load_error(not_found), "document_not_found");
    }

    // Feature: 巨大ファイル読み込み進捗の間引きと世代中断判定
    // Scenario: 同一パーセントの中間通知は間引き、世代が進んだら即座に Cancel を返す
    // Given: DocumentOpenGeneration の現行世代 generation と last_emitted = None
    // When: 0%・同一50%連続・100%・世代更新後の順に next_progress_action を呼ぶ
    // Then: 0%はEmit(0)、1回目の50%はEmit(50)、2回目の50%はSkip、100%はEmit(100)、世代更新後はCancelになる
    #[test]
    fn throttles_duplicate_progress_percent_and_cancels_on_stale_generation() {
        let latest = crate::state::DocumentOpenGeneration::default();
        let generation = latest.advance();
        let mut last_emitted = None;

        assert_eq!(
            next_progress_action(&latest, generation, &mut last_emitted, 0, 1000),
            ProgressAction::Emit(0)
        );
        assert_eq!(
            next_progress_action(&latest, generation, &mut last_emitted, 500, 1000),
            ProgressAction::Emit(50)
        );
        assert_eq!(
            next_progress_action(&latest, generation, &mut last_emitted, 504, 1000),
            ProgressAction::Skip
        );
        assert_eq!(
            next_progress_action(&latest, generation, &mut last_emitted, 1000, 1000),
            ProgressAction::Emit(100)
        );

        let _newer = latest.advance();
        assert_eq!(
            next_progress_action(&latest, generation, &mut last_emitted, 1000, 1000),
            ProgressAction::Cancel
        );
    }

    // Feature: フォルダタブ内ファイル選択（select_entry）での進捗通知と実 IO 中断
    // Scenario: select_entry は open_path と共通の make_progress_reporter を使って進捗通知と中断を行う
    // Given: AppHandle を伴う Tauri ランタイム上でフォルダタブ内の巨大ファイルを select_entry で開く
    // When: 読み込み中に別操作で DocumentOpenGeneration が進む
    // Then: 進行中は EVENT_DOCUMENT_LOAD_PROGRESS を発行し、世代更新後は HugeBuf 走査を中断して document_open_cancelled を返す
    #[test]
    fn select_entry_progress_and_cancel_spec() {
        // AppHandle 依存のためユニットテスト単体では実行不可。仕様をコメントで記録する。
    }

    // Feature: 文書ロック非ブロック検索
    // Scenario: 検索用のスナップショット取得後は Mutex<DocState> を保持せず、検索中も他操作がロック取得できる
    // Given: 複数行の文書を保持する Mutex<Doc>
    // When: ロックから search_snapshot を取得してロックを解放し、別スレッドで検索中に再度ロックを取得する
    // Then: 検索完了を待たずにロック取得と読み取りが成功し、検索も正確な結果を返す
    #[test]
    fn search_snapshot_does_not_hold_doc_mutex() {
        let mut initial = Doc::empty();
        let text = (0..20_000).map(|i| format!("line {i} needle\n")).collect::<String>();
        let _ = initial.edit(PosC { line: 0, col: 0 }, PosC { line: 0, col: 0 }, PosC { line: 0, col: 0 }, &text, false);
        let doc = std::sync::Arc::new(std::sync::Mutex::new(initial));
        let snap = {
            let guard = doc.lock().unwrap();
            guard.search_snapshot()
        };
        let cancel = AtomicBool::new(false);
        let handle = std::thread::spawn(move || {
            search_all_in_snapshot(&snap, "needle", true, false, false, 100, 1, &cancel, &|_| {})
        });
        // 検索中でも即座にロック取得できる
        let line_count = doc.lock().unwrap().line_count();
        assert!(line_count >= 20_000);
        let outcome = handle.join().unwrap();
        assert_eq!(outcome.hits.len(), 100);
        assert!(outcome.truncated);
    }

    // Feature: 外部プレビューキャッシュ保存場所
    // Scenario: 保存場所の情報確認で未作成のキャッシュフォルダを用意する
    // Given: まだ存在しないプレビューキャッシュ保存場所が指定されている
    // When: 保存場所と使用量を取得する
    // Then: 表示対象のキャッシュフォルダが作成される
    #[test]
    fn preview_cache_info_creates_missing_storage_directory() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let root = std::env::temp_dir().join(format!(
            "wasabipad-preview-info-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        let info = preview_cache_info_for_cache(&PreviewCache::new(root.clone())).unwrap();

        assert!(std::path::Path::new(&info.directory).is_dir());
        let _ = std::fs::remove_dir_all(root);
    }
}
