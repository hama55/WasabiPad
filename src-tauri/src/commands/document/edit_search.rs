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

