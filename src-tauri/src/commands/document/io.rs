use super::*;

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

