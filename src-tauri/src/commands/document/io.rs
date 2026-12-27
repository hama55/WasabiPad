use super::*;

#[tauri::command]
pub(crate) async fn open_path(
    path: String,
    open_as: Option<OpenAs>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    let generation = app.state::<DocumentOpenGeneration>().advance();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let latest = app.state::<DocumentOpenGeneration>();
        let mut report = make_progress_reporter(&app, &latest, generation);
        let mut d = Doc::open_with_progress_as(&PathBuf::from(&path), open_as, Some(&mut report))
            .map_err(IpcError::from_load_io)?;
        // フォルダを開いた場合 d.path は先頭の実ファイルを指す (フォルダ自体は保存先を持たない)
        let info_path = d
            .path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or(path);
        let info = d.info(info_path)?;
        let indexer = with_doc(&state, |doc| {
            if !latest.is_current(generation) {
                return Err(IpcError::Code(wasabipad_core::ERR_DOCUMENT_OPEN_CANCELLED));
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
    .await?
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
) -> Result<(), IpcError> {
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
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(window.app_handle());
    generation.advance();
    with_doc(&state, |doc| *doc = Doc::empty()) // 保持ハンドル解放
}

#[tauri::command]
pub(crate) async fn lines(
    start: usize,
    count: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<String>, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        with_doc(&app.state::<Mutex<DocState>>(), |doc| {
            doc.lines(start, count)
        })
    })
    .await?
}

#[tauri::command]
pub(crate) async fn line_char_len(
    line: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<usize, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        with_doc(&app.state::<Mutex<DocState>>(), |doc| {
            doc.line_char_len(line)
        })
    })
    .await?
}

#[tauri::command]
pub(crate) async fn markdown_fence_state_before(
    line: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Option<MarkdownFenceState>, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        with_doc(&app.state::<Mutex<DocState>>(), |doc| {
            doc.markdown_fence_state_before(line)
        })
    })
    .await?
}

#[tauri::command]
pub(crate) async fn select_entry(
    rel_path: String,
    open_as: Option<OpenAs>,
    cache_directory: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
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
                .ok_or(IpcError::Code(wasabipad_core::ERR_DOCUMENT_OPEN_CANCELLED))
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
            .map_err(IpcError::from_load_io)?
            .ok_or_else(|| IpcError::from("no entry"))?;
            let indexer = with_doc(&state, |doc| {
                require_current()?;
                selection.take_deleted_entries_from(doc);
                let indexer = selection.take_background_indexer();
                *doc = selection;
                Ok::<_, IpcError>(indexer)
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
                .map_err(IpcError::from_load_io)?
                .ok_or_else(|| IpcError::from("no entry"))
            })??
        };
        access::allow_asset_scope_for_path(&app, std::path::Path::new(&info.path));
        Ok(info)
    })
    .await?
}

// ツリーの展開ボタン用。アーカイブの中身一覧だけを安価に取得する (本文は読まない)。
// rel_path が空文字なら直接開いているアーカイブ自身、それ以外はフォルダ内の相対パス。

#[tauri::command]
pub(crate) async fn save_file(
    path: String,
    enc: EncodingId,
    eol: Eol,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<SaveOutcome, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let (outcome, indexer) = with_doc(&state, |doc| {
            let outcome =
                doc.save_with_progress(&PathBuf::from(path), enc.into(), eol, |progress| {
                    let _ = app.emit_to(
                        crate::access::MAIN_WINDOW_LABEL,
                        EVENT_DOCUMENT_SAVE_PROGRESS,
                        progress,
                    );
                })?;
            Ok::<_, std::io::Error>((outcome, doc.take_background_indexer()))
        })??;
        if indexer.is_some() {
            let generation = app.state::<DocumentOpenGeneration>().advance();
            spawn_background_indexer(indexer, &app, generation);
        }
        Ok(outcome)
    })
    .await?
}

// 外部変更ポーリング (フロントの定期タイマーから呼ぶ)。dirty はフロントが管理する
// 未保存フラグ。小/巨大ファイルの区別も含め、判定はすべて core 側が持つ。
#[tauri::command]
pub(crate) async fn poll_external(
    dirty: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<ExternalCheck, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let Some(plan) = with_doc(&state, |doc| doc.prepare_poll_external(dirty))? else {
            return Ok(ExternalCheck::Unchanged);
        };
        let loaded = plan.check();
        let (check, indexer) = with_doc(&state, |doc| {
            let check = doc.apply_poll_external(loaded);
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
    .await?
}

#[tauri::command]
pub(crate) async fn reload_from_disk(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    let generation = app.state::<DocumentOpenGeneration>().advance();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let latest = app.state::<DocumentOpenGeneration>();
        let plan = with_doc(&state, |doc| doc.prepare_reload_from_disk())??;
        let loaded = plan.read()?;
        let (info, indexer) = with_doc(&state, |doc| {
            if !latest.is_current(generation) {
                return Err(IpcError::Code(wasabipad_core::ERR_DOCUMENT_OPEN_CANCELLED));
            }
            let info = doc.apply_reload(loaded)?;
            Ok((info, doc.take_background_indexer()))
        })??;
        if indexer.is_some() {
            spawn_background_indexer(indexer, &app, generation);
        }
        Ok(info)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn ack_external(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let plan = with_doc(&state, |doc| doc.prepare_ack_external())??;
        let loaded = plan.read()?;
        Ok(with_doc(&state, |doc| doc.apply_ack_external(loaded))??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn external_merge_preview(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<ExternalMergePreview, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let plan = with_doc(&state, |doc| doc.prepare_external_merge_preview())??;
        let prepared = plan.read_and_diff()?;
        Ok(with_doc(&state, |doc| {
            doc.apply_external_merge_preview(prepared)
        })??)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn merge_external(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        with_doc(&state, |doc| doc.merge_external())?.map_err(|error| {
            if error.kind() == std::io::ErrorKind::WouldBlock {
                IpcError::Code(wasabipad_core::ERR_EXTERNAL_MERGE_RETRY)
            } else {
                IpcError::Io(error)
            }
        })
    })
    .await?
}

#[tauri::command]
pub(crate) fn set_encoding(
    enc: EncodingId,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    with_doc(&state, |doc| doc.set_enc(enc.into()))
}

#[tauri::command]
pub(crate) fn set_eol(
    eol: Eol,
    window: tauri::WebviewWindow,
    state: State,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    with_doc(&state, |doc| doc.set_eol(eol))
}

#[tauri::command]
pub(crate) async fn reload_with_encoding(
    enc: EncodingId,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<DocInfo, IpcError> {
    access::require_main_window(&window)?;
    cancel_active_doc_searches(&app);
    let generation = app.state::<DocumentOpenGeneration>().advance();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<DocState>>();
        let latest = app.state::<DocumentOpenGeneration>();
        let plan = with_doc(&state, |doc| doc.prepare_reload_with_encoding())??;
        let loaded = plan.read_with_encoding(enc.into())?;
        let (info, indexer) = with_doc(&state, |doc| {
            if !latest.is_current(generation) {
                return Err(IpcError::Code(wasabipad_core::ERR_DOCUMENT_OPEN_CANCELLED));
            }
            let info = doc.apply_reload(loaded)?;
            Ok((info, doc.take_background_indexer()))
        })??;
        if indexer.is_some() {
            spawn_background_indexer(indexer, &app, generation);
        }
        Ok(info)
    })
    .await?
}
