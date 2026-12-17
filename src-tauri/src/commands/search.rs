use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use tauri::{Emitter, Manager};
use wasabipad_core::{SearchOptions, WorkspaceSearchOutcome, EVENT_WORKSPACE_SEARCH_BATCH};

use crate::access;
use crate::state::{with_doc, State};

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[ts(export)]
pub struct WorkspaceSearchBatch {
    pub search_id: u32,
    pub results: Vec<wasabipad_core::WorkspaceSearchResult>,
}

#[derive(Default)]
pub(crate) struct SearchSlot(pub(crate) Mutex<Option<(u32, Arc<AtomicBool>)>>);

impl SearchSlot {
    pub(crate) fn take_over(&self, search_id: u32) -> Result<Arc<AtomicBool>, String> {
        let flag = Arc::new(AtomicBool::new(false));
        let mut slot = self
            .0
            .lock()
            .map_err(|_| "検索を開始できません".to_string())?;
        if let Some((_, previous)) = slot.replace((search_id, flag.clone())) {
            previous.store(true, Ordering::Relaxed);
        }
        Ok(flag)
    }

    pub(crate) fn cancel(&self, search_id: u32) -> Result<(), String> {
        let slot = self
            .0
            .lock()
            .map_err(|_| "検索を中止できません".to_string())?;
        if let Some((active_id, flag)) = slot.as_ref() {
            if *active_id == search_id {
                flag.store(true, Ordering::Relaxed);
            }
        }
        Ok(())
    }

    pub(crate) fn cancel_active(&self) {
        let Ok(slot) = self.0.lock() else {
            return;
        };
        if let Some((_, flag)) = slot.as_ref() {
            flag.store(true, Ordering::Relaxed);
        }
    }

    pub(crate) fn clear(&self, search_id: u32) {
        let Ok(mut slot) = self.0.lock() else {
            return;
        };
        if slot
            .as_ref()
            .is_some_and(|(active_id, _)| *active_id == search_id)
        {
            *slot = None;
        }
    }
}

#[derive(Default)]
pub(crate) struct SearchCancel(pub(crate) SearchSlot);

#[derive(Default)]
pub(crate) struct DocFindCancel(pub(crate) SearchSlot);

#[derive(Default)]
pub(crate) struct DocSearchAllCancel(pub(crate) SearchSlot);

pub(crate) fn cancel_active_doc_searches(app: &tauri::AppHandle) {
    if let Some(slot) = app.try_state::<DocFindCancel>() {
        slot.0.cancel_active();
    }
    if let Some(slot) = app.try_state::<DocSearchAllCancel>() {
        slot.0.cancel_active();
    }
}

#[tauri::command]
pub(crate) async fn workspace_search(
    pat: String,
    options: SearchOptions,
    search_id: u32,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: State<'_>,
    cancel: tauri::State<'_, SearchCancel>,
) -> Result<WorkspaceSearchOutcome, String> {
    access::require_main_window(&window)?;
    let root = with_doc(&state, |doc| doc.workspace_root())?
        .ok_or_else(|| "folder is not open".to_string())?;
    let flag = cancel.0.take_over(search_id)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let emit_flag = Arc::clone(&flag);
        let emit = |results| {
            if app
                .emit(
                    EVENT_WORKSPACE_SEARCH_BATCH,
                    WorkspaceSearchBatch { search_id, results },
                )
                .is_err()
            {
                // WebViewが閉じた後も走査を続けると、結果を誰にも届けられない。
                emit_flag.store(true, Ordering::Relaxed);
            }
        };
        wasabipad_core::search_workspace(&root, &pat, &options, &flag, &emit)
    })
    .await
    .map_err(|error| error.to_string());
    cancel.0.clear(search_id);
    result
}

#[tauri::command]
pub(crate) fn workspace_search_cancel(
    search_id: u32,
    window: tauri::WebviewWindow,
    cancel: tauri::State<'_, SearchCancel>,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    cancel.0.cancel(search_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 検索世代交代と文書操作による自動キャンセル
    // Scenario: 後続の検索開始や文書操作で進行中の検索キャンセルフラグが即座に立ち、古いIDのキャンセルは無視される
    // Given: search_id=1 で登録された SearchSlot
    // When: search_id=2 で上書きし、古い search_id=1 の cancel と cancel_active を呼び出す
    // Then: search_id=1 のフラグは即 true になり、search_id=2 は古い cancel では影響を受けず cancel_active で true になる
    #[test]
    fn search_slot_generation_takeover_and_active_cancel() {
        let slot = SearchSlot::default();
        let flag1 = slot.take_over(1).unwrap();
        assert!(!flag1.load(Ordering::Relaxed));

        let flag2 = slot.take_over(2).unwrap();
        assert!(flag1.load(Ordering::Relaxed));
        assert!(!flag2.load(Ordering::Relaxed));

        // 古い search_id のキャンセルや clear は現行検索に影響しない
        slot.cancel(1).unwrap();
        slot.clear(1);
        assert!(!flag2.load(Ordering::Relaxed));

        // 文書切替・編集時の cancel_active で現行検索が中断される
        slot.cancel_active();
        assert!(flag2.load(Ordering::Relaxed));
    }
}
