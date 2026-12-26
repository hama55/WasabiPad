mod assets;
mod edit_search;
mod io;
mod workspace;

use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Emitter, Manager};

use wasabipad_core::{
    find_all_in_range_snapshot, find_in_snapshot, search_all_in_snapshot, Doc, DocFindOutcome,
    DocFindProgress, DocInfo, DocSearchAllOutcome, DocSearchOptions, EditManyItem, EditManyResult,
    EditResult, EncodingId, Eol, ExternalCheck, ExternalMergePreview, FindCursor, FindOutcome,
    FindResult, FolderEntry, MarkdownFenceState, OpenAs, PosC, PreviewCache, ReplaceChunkResult,
    SaveOutcome, EVENT_DOCUMENT_INDEX_PROGRESS, EVENT_DOCUMENT_LOAD_PROGRESS,
    EVENT_DOCUMENT_SAVE_PROGRESS, EVENT_DOC_FIND_PROGRESS, EVENT_DOC_SEARCH_ALL_BATCH,
};

use crate::access::{self, resolve_authorized_source_path};
use crate::commands::search::{cancel_active_doc_searches, DocFindCancel, DocSearchAllCancel};
use crate::ipc_error::IpcError;
use crate::state::{with_doc, DocState, DocumentOpenGeneration, State};
use crate::viewer::ViewerFormat;

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[ts(export)]
pub(crate) struct PreviewCacheInfo {
    directory: String,
    bytes: u64,
}

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[ts(export)]
struct DocumentLoadProgress {
    loaded: u64,
    total: u64,
    percent: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ProgressAction {
    Cancel,
    Skip,
    Emit(u8),
}

pub(super) fn next_progress_action(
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

pub(super) fn make_progress_reporter<'a>(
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
            if let Err(error) = app.emit_to(
                crate::access::MAIN_WINDOW_LABEL,
                EVENT_DOCUMENT_LOAD_PROGRESS,
                DocumentLoadProgress {
                    loaded,
                    total,
                    percent,
                },
            ) {
                eprintln!("文書読み込み進捗の通知に失敗しました: {error}");
            }
            true
        }
    }
}

pub(super) fn spawn_background_indexer(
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
            if let Err(error) = app.emit_to(
                crate::access::MAIN_WINDOW_LABEL,
                EVENT_DOCUMENT_INDEX_PROGRESS,
                progress,
            ) {
                eprintln!("文書インデックス進捗の通知に失敗しました: {error}");
            }
            true
        });
    });
}

pub(crate) use assets::*;
pub(crate) use edit_search::*;
pub(crate) use io::*;
pub(crate) use workspace::*;

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 文書読み込み中断時のエラーコード正規化
    // Scenario: 実 IO 中断によるキャンセルエラーを document_open_cancelled に変換する
    // Given: キャンセルされた読み込みの io::Error と NotFound エラー
    // When: IpcError::from_load_io で IPC 返却値へ変換する
    // Then: キャンセルは "document_open_cancelled"、NotFound は "document_not_found" になる
    #[test]
    fn maps_cancelled_load_error_to_ipc_code() {
        let cancelled = std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            wasabipad_core::LOAD_CANCELLED_ERROR,
        );
        assert_eq!(
            IpcError::from_load_io(cancelled).to_wire_string(),
            "document_open_cancelled"
        );
        let not_found = std::io::Error::new(std::io::ErrorKind::NotFound, "missing");
        assert_eq!(
            IpcError::from_load_io(not_found).to_wire_string(),
            "document_not_found"
        );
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
        let text = (0..20_000)
            .map(|i| format!("line {i} needle\n"))
            .collect::<String>();
        let _ = initial.edit(
            PosC { line: 0, col: 0 },
            PosC { line: 0, col: 0 },
            PosC { line: 0, col: 0 },
            &text,
            false,
        );
        let doc = std::sync::Arc::new(std::sync::Mutex::new(initial));
        let snap = {
            let guard = doc.lock().unwrap();
            guard.search_snapshot()
        };
        let cancel = AtomicBool::new(false);
        let handle = std::thread::spawn(move || {
            search_all_in_snapshot(
                &snap,
                "needle",
                DocSearchOptions::case_sensitive(true),
                100,
                1,
                &cancel,
                &|_| {},
            )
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
