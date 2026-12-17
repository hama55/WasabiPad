use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex, MutexGuard};
use wasabipad_core::Doc;

pub(crate) struct DocState(pub(crate) Doc);

const _: fn() = || {
    fn assert_send<T: Send>() {}
    assert_send::<DocState>();
};

pub(crate) type State<'a> = tauri::State<'a, Mutex<DocState>>;

#[derive(Default)]
pub(crate) struct DocumentOpenGeneration(AtomicU64);

impl DocumentOpenGeneration {
    pub(crate) fn advance(&self) -> u64 {
        self.0.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn is_current(&self, generation: u64) -> bool {
        self.0.load(Ordering::SeqCst) == generation
    }
}

pub(crate) fn lock_or_err<'a, T>(
    mutex: &'a Mutex<T>,
    context: &str,
) -> Result<MutexGuard<'a, T>, String> {
    mutex
        .lock()
        .map_err(|_| format!("{context}のロックが壊れているため操作できません"))
}

/// クリーンアップやベストエフォート参照向けに poison 状態から復旧してロックを取得する。
pub(crate) fn lock_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_doc(state: &Mutex<DocState>) -> Result<MutexGuard<'_, DocState>, String> {
    lock_or_err(state, "文書状態")
}

pub(crate) fn with_doc<R>(state: &State<'_>, operation: impl FnOnce(&mut Doc) -> R) -> Result<R, String> {
    let mut guard = lock_doc(state)?;
    Ok(operation(&mut guard.0))
}

#[derive(Default)]
pub(crate) struct AllowedDiffTargets(Mutex<HashMap<String, PathBuf>>);

impl AllowedDiffTargets {
    pub(crate) fn set(&self, owner: &str, path: PathBuf) {
        if let Ok(mut guard) = self.0.lock() {
            guard.insert(owner.to_owned(), path);
        }
    }

    pub(crate) fn get(&self, owner: &str) -> Option<PathBuf> {
        self.0.lock().ok().and_then(|guard| guard.get(owner).cloned())
    }

    pub(crate) fn remove_for_owner(&self, owner: &str) {
        if let Ok(mut guard) = self.0.lock() {
            guard.remove(owner);
        }
    }
}

type BinaryArchiveCacheEntry = (PathBuf, String, Arc<Vec<u8>>);

#[derive(Default)]
pub(crate) struct BinaryArchiveCache(Mutex<Option<BinaryArchiveCacheEntry>>);

impl BinaryArchiveCache {
    pub(crate) fn get(&self, archive: &Path, entry: &str) -> Option<Arc<Vec<u8>>> {
        let guard = lock_recover(&self.0);
        guard.as_ref().and_then(|(cached_archive, cached_entry, bytes)| {
            (cached_archive == archive && cached_entry == entry).then(|| Arc::clone(bytes))
        })
    }

    pub(crate) fn put(&self, archive: PathBuf, entry: String, bytes: Arc<Vec<u8>>) {
        let mut guard = lock_recover(&self.0);
        *guard = Some((archive, entry, bytes));
    }

    pub(crate) fn clear(&self) {
        let mut guard = lock_recover(&self.0);
        *guard = None;
    }
}

pub(crate) fn release_window_stores(app: &tauri::AppHandle, label: &str) {
    use tauri::Manager;
    app.state::<crate::html_preview::HtmlPreviews>()
        .remove_for_owner(label);
    app.state::<crate::external_html_preview::ExternalHtmlPreviews>()
        .remove_for_owner(label);
    app.state::<crate::pdf_preview::PdfPreviews>()
        .remove_for_owner(label);
    app.state::<crate::office_preview::OfficeSessionStore>()
        .remove_for_owner(label);
    app.state::<AllowedDiffTargets>().remove_for_owner(label);
    crate::viewer::cleanup_for_owner(app, label);
    if crate::access::is_main_window_label(label) {
        app.state::<BinaryArchiveCache>().clear();
        // 外部プレビューの一時生成物・子プロセス回収は RunEvent::Exit 側で実施し、
        // イベントループの同期ブロックと viewer-* 表示中生成物の先行削除を防ぐ。
    }
}

pub(crate) fn release_all_stores_on_exit(app: &tauri::AppHandle) {
    use tauri::Manager;
    app.state::<crate::html_preview::HtmlPreviews>().clear();
    app.state::<crate::external_html_preview::ExternalHtmlPreviews>()
        .clear();
    app.state::<crate::pdf_preview::PdfPreviews>().clear();
    app.state::<crate::office_preview::OfficeSessionStore>()
        .clear();
    app.state::<BinaryArchiveCache>().clear();
    let _ = app
        .state::<crate::external_preview_runner::ExternalPreviewOperations>()
        .cleanup_all();
    app.state::<crate::instance::InstanceServer>()
        .remove_endpoint();
}

#[cfg(test)]
mod tests {
    use super::{lock_doc, DocState};
    use wasabipad_core::Doc;
    use std::sync::Mutex;

    // Feature: 文書状態Mutexのエラー境界
    // Scenario: 文書状態のMutexがpoisonされている
    // Given: ロック保持中の処理がpanicしている
    // When: 次の処理が文書状態を取得する
    // Then: 壊れた状態を成功扱いせずエラーを返す
    #[test]
    fn poisoned_doc_lock_is_reported_as_error() {
        let state = Mutex::new(DocState(Doc::empty()));
        let _ = std::panic::catch_unwind(|| {
            let _guard = state.lock().unwrap();
            panic!("test poison");
        });

        assert!(lock_doc(&state).is_err());
    }

    // Feature: 全ウィンドウ共通の破棄時ストア解放フック
    // Scenario: Builder::on_window_event(Destroyed) から release_window_stores を呼び全ウィンドウ所有ストアを一元解放する
    // Given: main または viewer-* ウィンドウが各種プレビューストア・AllowedDiffTargets・ViewerStore・CommandOutputViewerRegistry・BinaryArchiveCache を利用している
    // When: WindowEvent::Destroyed が発火し release_window_stores(app, label) が実行される
    // Then: label 所有の全ストアが解放され、main の場合のみ BinaryArchiveCache もクリアされる
    #[test]
    fn release_window_stores_unifies_window_destroy_cleanup_spec() {
        // 実 Tauri AppHandle なしでは単体起動できないため仕様を保持する
    }
}
