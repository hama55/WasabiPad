use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{AppHandle, Emitter, Manager};

use wasabipad_core::{
    find_all_in_range_snapshot, find_in_snapshot, search_all_in_snapshot, Doc, DocFindOutcome,
    DocFindProgress, DocInfo, DocSearchAllOutcome, EditManyItem, EditManyResult, EditResult,
    EncodingId, Eol, ExternalCheck, ExternalMergePreview, FindCursor, FindOutcome, FindResult,
    FolderEntry, OpenAs, PosC, ReplaceChunkResult, SaveOutcome, EVENT_DOCUMENT_SAVE_PROGRESS,
    EVENT_DOC_FIND_PROGRESS, EVENT_DOC_SEARCH_ALL_BATCH,
};

use crate::commands::search::{DocFindCancel, DocSearchAllCancel};
use crate::state::{with_doc, State};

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
                crate::EVENT_DOCUMENT_LOAD_PROGRESS,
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
            if let Err(error) = app.emit(crate::EVENT_DOCUMENT_INDEX_PROGRESS, progress) {
                eprintln!("文書インデックス進捗の通知に失敗しました: {error}");
            }
            true
        });
    });
}

pub(crate) fn open_path(
    path: String,
    open_as: Option<OpenAs>,
    state: State,
    app: &AppHandle,
    generation: u64,
) -> Result<DocInfo, String> {
    let latest = app.state::<crate::state::DocumentOpenGeneration>();
    let mut report = make_progress_reporter(app, &latest, generation);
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
    spawn_background_indexer(indexer, app, generation);
    Ok(info)
}

pub(crate) fn new_doc(state: State) -> Result<(), String> {
    with_doc(&state, |doc| *doc = Doc::empty())
}

pub(crate) fn close_doc(state: State) -> Result<(), String> {
    with_doc(&state, |doc| *doc = Doc::empty()) // mmap解放 (ファイルロック解除)
}

pub(crate) fn lines(start: usize, count: usize, state: State) -> Result<Vec<String>, String> {
    with_doc(&state, |doc| doc.lines(start, count))
}

pub(crate) fn line_char_len(line: usize, state: State) -> Result<usize, String> {
    with_doc(&state, |doc| doc.line_char_len(line))
}

pub(crate) fn markdown_fence_state_before(
    line: usize,
    state: State,
) -> Result<Option<wasabipad_core::MarkdownFenceState>, String> {
    with_doc(&state, |doc| doc.markdown_fence_state_before(line))
}

pub(crate) fn select_entry(
    rel_path: String,
    open_as: Option<OpenAs>,
    cache_directory: Option<String>,
    state: State,
    app: &AppHandle,
    generation: u64,
) -> Result<DocInfo, String> {
    let latest = app.state::<crate::state::DocumentOpenGeneration>();
    let cache = crate::access::validated_preview_cache_optional(cache_directory.as_deref())?;
    let require_current = || {
        latest
            .is_current(generation)
            .then_some(())
            .ok_or_else(|| wasabipad_core::LOAD_CANCELLED_ERROR.to_owned())
    };
    require_current()?;
    let selection = with_doc(&state, |doc| doc.folder_file_selection(&rel_path, open_as))?;
    if let Some(mut selection) = selection {
        let mut report = make_progress_reporter(app, &latest, generation);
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
        spawn_background_indexer(indexer, app, generation);
        return Ok(info);
    }
    with_doc(&state, |doc| {
        require_current()?;
        match open_as {
            Some(open_as) => doc.select_entry_as_with_cache(&rel_path, open_as, cache.as_ref()),
            None => doc.select_entry_with_cache(&rel_path, cache.as_ref()),
        }
        .map_err(load_error)?
        .ok_or_else(|| "no entry".to_owned())
    })?
}

pub(crate) fn list_archive_entries(rel_path: String, state: State) -> Result<Vec<String>, String> {
    let result = with_doc(&state, |doc| doc.list_archive_entries(&rel_path))?;
    result
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "no entries".into())
}

pub(crate) fn set_archive_password(
    rel_path: String,
    password: String,
    state: State,
) -> Result<(), String> {
    with_doc(&state, |doc| doc.set_archive_password(&rel_path, &password))?
        .map_err(|error| error.to_string())
}

pub(crate) fn list_folder_entries(
    rel_dir: String,
    state: State,
) -> Result<Vec<FolderEntry>, String> {
    let plan = with_doc(&state, |doc| doc.prepare_folder_entries(&rel_dir))?
        .ok_or_else(|| "no entries".to_owned())?;
    plan.read().map_err(|error| error.to_string())
}

pub(crate) fn create_note(
    dir: Option<String>,
    name: String,
    enc: EncodingId,
    eol: Eol,
    state: State,
) -> Result<DocInfo, String> {
    with_doc(&state, |doc| doc.create_note(dir.as_deref(), &name, enc.into(), eol))?
        .map_err(|e| e.to_string())
}

pub(crate) fn create_folder(rel_dir: String, name: String, state: State) -> Result<String, String> {
    with_doc(&state, |doc| doc.create_folder(&rel_dir, &name))?
        .map_err(|e| e.to_string())
}

pub(crate) fn rename_entry(
    rel_path: String,
    new_name: String,
    state: State,
) -> Result<DocInfo, String> {
    with_doc(&state, |doc| doc.rename_entry(&rel_path, &new_name))?
        .map_err(|e| e.to_string())
}

pub(crate) fn move_entry(
    source_rel_path: String,
    target_rel_dir: String,
    state: State,
) -> Result<DocInfo, String> {
    with_doc(&state, |doc| doc.move_entry(&source_rel_path, &target_rel_dir))?
        .map_err(|e| e.to_string())
}

pub(crate) fn copy_entry(
    source_rel_path: String,
    target_rel_dir: String,
    state: State,
) -> Result<DocInfo, String> {
    with_doc(&state, |doc| doc.copy_entry(&source_rel_path, &target_rel_dir))?
        .map_err(|e| e.to_string())
}

pub(crate) fn copy_entry_as(
    source_rel_path: String,
    target_rel_dir: String,
    target_name: String,
    overwrite: bool,
    state: State,
) -> Result<DocInfo, String> {
    with_doc(&state, |doc| {
        doc.copy_entry_as(&source_rel_path, &target_rel_dir, &target_name, overwrite)
    })?
    .map_err(|e| e.to_string())
}

pub(crate) fn move_entry_as(
    source_rel_path: String,
    target_rel_dir: String,
    target_name: String,
    overwrite: bool,
    state: State,
) -> Result<DocInfo, String> {
    with_doc(&state, |doc| {
        doc.move_entry_as(&source_rel_path, &target_rel_dir, &target_name, overwrite)
    })?
    .map_err(|e| e.to_string())
}

pub(crate) fn delete_entry(rel_path: String, state: State) -> Result<DocInfo, String> {
    with_doc(&state, |doc| doc.delete_entry(&rel_path))?
        .map_err(|e| e.to_string())
}

pub(crate) fn delete_entry_without_backup(
    rel_path: String,
    state: State,
) -> Result<DocInfo, String> {
    with_doc(&state, |doc| doc.delete_entry_without_backup(&rel_path))?
        .map_err(|e| e.to_string())
}

pub(crate) fn restore_deleted_entry(rel_path: String, state: State) -> Result<DocInfo, String> {
    with_doc(&state, |doc| doc.restore_deleted_entry(&rel_path))?
        .map_err(|e| e.to_string())
}

pub(crate) fn save_pasted_image(
    bytes: Vec<u8>,
    mime_type: String,
    state: State,
) -> Result<String, String> {
    with_doc(&state, |doc| doc.save_pasted_image(&bytes, &mime_type))?
        .map_err(|e| e.to_string())
}

pub(crate) fn cleanup_unused_images(path: String, state: State) -> Result<(), String> {
    let requested = PathBuf::from(path);
    with_doc(&state, |doc| {
        if doc.display_path() != Some(requested.as_path()) {
            return Ok(());
        }
        doc.cleanup_unused_images()
    })
    ?
    .map_err(|e| e.to_string())
}

pub(crate) fn save_diagram_image(bytes: Vec<u8>, mime_type: String, shared: bool, source_path: String, archive_entry: Option<String>, state: State) -> Result<String, String> {
    with_doc(&state, |doc| {
        doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
        doc.save_diagram_image(&bytes, &mime_type, shared)
    })?.map_err(|error| error.to_string())
}

pub(crate) fn finish_diagram_assets(source_path: String, archive_entry: Option<String>, state: State) -> Result<(), String> {
    with_doc(&state, |doc| {
        doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
        doc.finish_diagram_assets()
    })?.map_err(|error| error.to_string())
}

pub(crate) fn read_diagram_asset(path: String, source_path: String, state: State) -> Result<Vec<u8>, String> {
    with_doc(&state, |doc| {
        doc.check_diagram_source(&PathBuf::from(source_path), None)?;
        doc.read_diagram_asset(&PathBuf::from(path))
    })?.map_err(|error| error.to_string())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_diagram_edit(start: PosC, end: PosC, caret_before: PosC, text: String, expected: String, expected_line: String, source_path: String, archive_entry: Option<String>, state: State) -> Result<EditResult, String> {
    with_doc(&state, |doc| {
        doc.check_diagram_source(&PathBuf::from(source_path), archive_entry.as_deref())?;
        doc.apply_diagram_edit(start, end, caret_before, &text, &expected, &expected_line)
    })?.map_err(|error| error.to_string())
}

pub(crate) fn edit(
    start: PosC,
    end: PosC,
    caret_before: PosC,
    text: String,
    coalesce: bool,
    state: State,
) -> Result<EditResult, String> {
    with_doc(&state, |doc| {
        doc.edit(start, end, caret_before, &text, coalesce)
    })
    ?
    .ok_or_else(|| "閲覧専用の文書は編集できません".to_string())
}

pub(crate) fn edit_many(
    edits: Vec<EditManyItem>,
    caret_before: PosC,
    primary_index: usize,
    state: State,
) -> Result<EditManyResult, String> {
    with_doc(&state, |doc| {
        doc.try_edit_many(edits, caret_before, primary_index)
    })?
    .map_err(|message| message.to_string())
}

pub(crate) fn undo(state: State) -> Result<Option<EditResult>, String> {
    with_doc(&state, Doc::undo)
}

pub(crate) fn redo(state: State) -> Result<Option<EditResult>, String> {
    with_doc(&state, Doc::redo)
}

pub(crate) fn find(
    pat: String,
    from: PosC,
    forward: bool,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    state: State,
) -> Result<Option<FindResult>, String> {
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
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn find_all_in_range(
    pat: String,
    first_line: usize,
    last_line: usize,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    max_matches: usize,
    state: State,
) -> Result<Vec<FindResult>, String> {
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
}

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
    app: AppHandle,
    state: State<'_>,
    cancel: tauri::State<'_, DocFindCancel>,
) -> Result<DocFindOutcome, String> {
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

pub(crate) fn doc_find_cancel(
    search_id: u32,
    cancel: tauri::State<'_, DocFindCancel>,
) -> Result<(), String> {
    cancel.0.cancel(search_id)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn doc_search_all(
    pat: String,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    max_matches: usize,
    search_id: u32,
    app: AppHandle,
    state: State<'_>,
    cancel: tauri::State<'_, DocSearchAllCancel>,
) -> Result<DocSearchAllOutcome, String> {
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

pub(crate) fn doc_search_all_cancel(
    search_id: u32,
    cancel: tauri::State<'_, DocSearchAllCancel>,
) -> Result<(), String> {
    cancel.0.cancel(search_id)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn find_step(
    pat: String,
    from: PosC,
    match_case: bool,
    cursor: Option<FindCursor>,
    budget: usize,
    use_regex: bool,
    whole_word: bool,
    state: State,
) -> Result<FindOutcome, String> {
    with_doc(&state, |doc| {
        doc.find_step_with_options(&pat, from, match_case, use_regex, whole_word, cursor, budget)
    })?
}

pub(crate) fn replace_all_chunk(
    pat: String,
    rep: String,
    match_case: bool,
    budget: usize,
    use_regex: bool,
    whole_word: bool,
    state: State,
) -> Result<ReplaceChunkResult, String> {
    with_doc(&state, |doc| {
        doc.replace_all_chunk_with_options(&pat, &rep, match_case, use_regex, whole_word, budget)
    })?
}

pub(crate) fn replace_all_cancel(state: State) -> Result<EditResult, String> {
    with_doc(&state, Doc::replace_all_cancel)
}

pub(crate) fn save_file(
    path: String,
    enc: EncodingId,
    eol: Eol,
    state: State,
    app: &AppHandle,
) -> Result<SaveOutcome, String> {
    let (outcome, indexer) = with_doc(&state, |doc| {
        let outcome = doc.save_with_progress(&PathBuf::from(path), enc.into(), eol, |progress| {
            let _ = app.emit(EVENT_DOCUMENT_SAVE_PROGRESS, progress);
        })?;
        Ok::<_, std::io::Error>((outcome, doc.take_background_indexer()))
    })?
    .map_err(|e| e.to_string())?;
    if indexer.is_some() {
        let generation = app.state::<crate::state::DocumentOpenGeneration>().advance();
        spawn_background_indexer(indexer, app, generation);
    }
    Ok(outcome)
}

pub(crate) fn poll_external(
    dirty: bool,
    state: State,
    app: &AppHandle,
) -> Result<ExternalCheck, String> {
    let (check, indexer) = with_doc(&state, |doc| {
        let check = doc.poll_external(dirty);
        let indexer = matches!(check, ExternalCheck::Reloaded { .. })
            .then(|| doc.take_background_indexer())
            .flatten();
        (check, indexer)
    })?;
    if indexer.is_some() {
        let generation = app.state::<crate::state::DocumentOpenGeneration>().advance();
        spawn_background_indexer(indexer, app, generation);
    }
    Ok(check)
}

pub(crate) fn reload_from_disk(state: State, app: &AppHandle) -> Result<DocInfo, String> {
    let (info, indexer) = with_doc(&state, |doc| {
        let info = doc.reload_from_disk()?;
        Ok::<_, std::io::Error>((info, doc.take_background_indexer()))
    })?
    .map_err(|e| e.to_string())?;
    if indexer.is_some() {
        let generation = app.state::<crate::state::DocumentOpenGeneration>().advance();
        spawn_background_indexer(indexer, app, generation);
    }
    Ok(info)
}

pub(crate) fn ack_external(state: State) -> Result<DocInfo, String> {
    with_doc(&state, Doc::ack_external)?
        .map_err(|error| error.to_string())
}

pub(crate) fn external_merge_preview(state: State) -> Result<ExternalMergePreview, String> {
    with_doc(&state, |doc| doc.external_merge_preview()).map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

pub(crate) fn merge_external(state: State) -> Result<DocInfo, String> {
    with_doc(&state, |doc| doc.merge_external()).map_err(|error| error.to_string())?
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::WouldBlock {
                EXTERNAL_MERGE_RETRY_CODE.to_string()
            } else {
                error.to_string()
            }
        })
}

pub(crate) fn set_encoding(enc: EncodingId, state: State) -> Result<(), String> {
    with_doc(&state, |doc| doc.set_enc(enc.into()))
}

pub(crate) fn set_eol(eol: Eol, state: State) -> Result<(), String> {
    with_doc(&state, |doc| doc.set_eol(eol))
}

pub(crate) fn reload_with_encoding(
    enc: EncodingId,
    state: State,
    app: &AppHandle,
) -> Result<DocInfo, String> {
    let (info, indexer) = with_doc(&state, |doc| {
        let info = doc.reload_with_encoding(enc.into())?;
        Ok::<_, std::io::Error>((info, doc.take_background_indexer()))
    })?
    .map_err(|e| e.to_string())?;
    if indexer.is_some() {
        let generation = app.state::<crate::state::DocumentOpenGeneration>().advance();
        spawn_background_indexer(indexer, app, generation);
    }
    Ok(info)
}

pub(crate) fn read_archive_asset(
    archive_path: String,
    entry: String,
    cache_directory: Option<String>,
    state: State,
) -> Result<Vec<u8>, String> {
    let archive = PathBuf::from(archive_path);
    let cache = crate::access::validated_preview_cache_optional(cache_directory.as_deref())?;
    let plan = with_doc(&state, |doc| doc.prepare_archive_asset_read(&archive, &entry))?
        .map_err(|error| error.to_string())?;
    plan.read_with_cache(cache.as_ref())
        .map_err(|error| error.to_string())
}

pub(crate) fn read_file_asset(
    path: String,
    cache_directory: Option<String>,
    state: State,
) -> Result<Vec<u8>, String> {
    let path = PathBuf::from(path);
    let cache = crate::access::validated_preview_cache_optional(cache_directory.as_deref())?;
    with_doc(&state, |doc| doc.read_file_asset_with_cache(&path, cache.as_ref()))?
        .map_err(|error| error.to_string())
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
}
