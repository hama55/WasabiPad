use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex, MutexGuard,
};
use wasabipad_core::Doc;

use crate::ipc_error::IpcError;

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
    context: &'static str,
) -> Result<MutexGuard<'a, T>, IpcError> {
    mutex.lock().map_err(|_| IpcError::LockPoisoned(context))
}

/// クリーンアップやベストエフォート参照向けに poison 状態から復旧してロックを取得する。
pub(crate) fn lock_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_doc(state: &Mutex<DocState>) -> Result<MutexGuard<'_, DocState>, IpcError> {
    lock_or_err(state, "文書状態")
}

pub(crate) fn with_doc<R>(
    state: &State<'_>,
    operation: impl FnOnce(&mut Doc) -> R,
) -> Result<R, IpcError> {
    let mut guard = lock_doc(state)?;
    Ok(operation(&mut guard.0))
}

#[derive(Default)]
pub(crate) struct AllowedDiffTargets(Mutex<HashMap<String, PathBuf>>);

impl AllowedDiffTargets {
    pub(crate) fn set(&self, owner: &str, path: PathBuf) -> Result<(), IpcError> {
        lock_or_err(&self.0, "差分比較対象")?.insert(owner.to_owned(), path);
        Ok(())
    }

    pub(crate) fn get(&self, owner: &str) -> Option<PathBuf> {
        self.0
            .lock()
            .ok()
            .and_then(|guard| guard.get(owner).cloned())
    }

    pub(crate) fn remove_for_owner(&self, owner: &str) {
        lock_recover(&self.0).remove(owner);
    }
}

type BinaryArchiveCacheEntry = (PathBuf, String, Arc<Vec<u8>>);

#[derive(Default)]
pub(crate) struct BinaryArchiveCache(Mutex<Option<BinaryArchiveCacheEntry>>);

impl BinaryArchiveCache {
    pub(crate) fn get(&self, archive: &Path, entry: &str) -> Option<Arc<Vec<u8>>> {
        let guard = lock_recover(&self.0);
        guard
            .as_ref()
            .and_then(|(cached_archive, cached_entry, bytes)| {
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

#[cfg(test)]
mod tests {
    use super::{lock_doc, DocState};
    use std::sync::Mutex;
    use wasabipad_core::Doc;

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
}
