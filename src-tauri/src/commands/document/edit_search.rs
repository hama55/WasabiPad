use super::*;

#[tauri::command]
pub(crate) fn edit(
    start: PosC,
    end: PosC,
    caret_before: PosC,
    text: String,
    coalesce: bool,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<EditResult, IpcError> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    with_doc(&state, |doc| {
        doc.edit(start, end, caret_before, &text, coalesce)
    })?
    .ok_or_else(|| IpcError::from("閲覧専用の文書は編集できません"))
}

#[tauri::command]
pub(crate) fn edit_many(
    edits: Vec<EditManyItem>,
    caret_before: PosC,
    primary_index: usize,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<EditManyResult, IpcError> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    Ok(with_doc(&state, |doc| {
        doc.try_edit_many(edits, caret_before, primary_index)
    })??)
}

#[tauri::command]
pub(crate) fn undo(
    window: tauri::WebviewWindow,
    state: State,
) -> Result<Option<EditResult>, IpcError> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    with_doc(&state, Doc::undo)
}

#[tauri::command]
pub(crate) fn redo(
    window: tauri::WebviewWindow,
    state: State,
) -> Result<Option<EditResult>, IpcError> {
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
) -> Result<Option<FindResult>, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let snap = with_doc(&state, |doc| doc.search_snapshot())?;
        let cancel = AtomicBool::new(false);
        let options = DocSearchOptions {
            match_case,
            use_regex,
            whole_word,
        };
        match find_in_snapshot(
            &snap,
            &pat,
            from,
            forward,
            options,
            true,
            &cancel,
            &|_, _, _, _| {},
        )? {
            DocFindOutcome::Found { start, end } => Ok(Some(FindResult { start, end })),
            _ => Ok(None),
        }
    })
    .await?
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
) -> Result<Vec<FindResult>, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let snap = with_doc(&state, |doc| doc.search_snapshot())?;
        let cancel = AtomicBool::new(false);
        let options = DocSearchOptions {
            match_case,
            use_regex,
            whole_word,
        };
        find_all_in_range_snapshot(
            &snap,
            &pat,
            first_line,
            last_line,
            options,
            max_matches,
            &cancel,
        )
        .map(|matches| {
            matches
                .into_iter()
                .map(|(start, end)| FindResult { start, end })
                .collect()
        })
        .map_err(IpcError::from)
    })
    .await?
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
) -> Result<DocFindOutcome, IpcError> {
    access::require_main_window(&window)?;
    let snap = with_doc(&state, |doc| doc.search_snapshot())?;
    let flag = cancel.0.take_over(search_id)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let emit_flag = Arc::clone(&flag);
        let on_progress = |scanned_bytes, total_bytes, scanned_lines, total_lines| {
            if app
                .emit_to(
                    crate::access::MAIN_WINDOW_LABEL,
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
        let options = DocSearchOptions {
            match_case,
            use_regex,
            whole_word,
        };
        find_in_snapshot(
            &snap,
            &pat,
            from,
            forward,
            options,
            wrap_around,
            &flag,
            &on_progress,
        )
        .map_err(IpcError::from)
    })
    .await?;
    cancel.0.clear(search_id);
    result
}

#[tauri::command]
pub(crate) fn doc_find_cancel(
    search_id: u32,
    window: tauri::WebviewWindow,
    cancel: tauri::State<'_, DocFindCancel>,
) -> Result<(), IpcError> {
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
) -> Result<DocSearchAllOutcome, IpcError> {
    access::require_main_window(&window)?;
    let snap = with_doc(&state, |doc| doc.search_snapshot())?;
    let flag = cancel.0.take_over(search_id)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let emit_flag = Arc::clone(&flag);
        let on_batch = |batch| {
            if app
                .emit_to(
                    crate::access::MAIN_WINDOW_LABEL,
                    EVENT_DOC_SEARCH_ALL_BATCH,
                    batch,
                )
                .is_err()
            {
                emit_flag.store(true, Ordering::Relaxed);
            }
        };
        let options = DocSearchOptions {
            match_case,
            use_regex,
            whole_word,
        };
        search_all_in_snapshot(
            &snap,
            &pat,
            options,
            max_matches,
            search_id,
            &flag,
            &on_batch,
        )
    })
    .await
    .map_err(IpcError::from);
    cancel.0.clear(search_id);
    result
}

#[tauri::command]
pub(crate) fn doc_search_all_cancel(
    search_id: u32,
    window: tauri::WebviewWindow,
    cancel: tauri::State<'_, DocSearchAllCancel>,
) -> Result<(), IpcError> {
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
) -> Result<FindOutcome, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let options = DocSearchOptions {
            match_case,
            use_regex,
            whole_word,
        };
        Ok(with_doc(&state, |doc| {
            doc.find_step_with_options(&pat, from, options, cursor, budget)
        })??)
    })
    .await?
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
) -> Result<ReplaceChunkResult, IpcError> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let options = DocSearchOptions {
            match_case,
            use_regex,
            whole_word,
        };
        Ok(with_doc(&state, |doc| {
            doc.replace_all_chunk_with_options(&pat, &rep, options, budget)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn replace_all_cancel(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<EditResult, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, Doc::replace_all_cancel)
    })
    .await?
}
