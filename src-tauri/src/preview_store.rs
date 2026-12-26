use std::{
    collections::HashMap,
    io::Read,
    ops::Deref,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::http::{Request, Response};

use crate::{
    ipc_error::IpcError,
    state::{lock_or_err, lock_recover},
};

const MAX_PREVIEW_ENTRIES: usize = 64;
const MAX_PREVIEW_TOTAL_BYTES: usize = 256 * 1024 * 1024;

struct OwnedPreviewEntry<T> {
    owner_label: String,
    payload: T,
    estimated_bytes: usize,
    last_used: u64,
}

struct OwnedPreviewState<T> {
    entries: HashMap<String, Arc<OwnedPreviewEntry<T>>>,
    access_seq: u64,
    max_entries: usize,
    max_total_bytes: usize,
}

impl<T> OwnedPreviewState<T> {
    fn new(max_entries: usize, max_total_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            access_seq: 0,
            max_entries,
            max_total_bytes,
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.access_seq = self.access_seq.wrapping_add(1);
        self.access_seq
    }

    fn evict_if_needed(&mut self, protected_id: &str) {
        while self.entries.len() > self.max_entries {
            let Some(oldest_key) = self
                .entries
                .iter()
                .filter(|(id, _)| id.as_str() != protected_id)
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.entries.remove(&oldest_key);
        }
        while self.entries.len() > 1 {
            let total_bytes: usize = self
                .entries
                .values()
                .map(|entry| entry.estimated_bytes)
                .sum();
            if total_bytes <= self.max_total_bytes {
                break;
            }
            let Some(oldest_key) = self
                .entries
                .iter()
                .filter(|(id, _)| id.as_str() != protected_id)
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.entries.remove(&oldest_key);
        }
    }
}

pub(crate) struct OwnedPreviewStore<T>(Mutex<OwnedPreviewState<T>>);

impl<T> Default for OwnedPreviewStore<T> {
    fn default() -> Self {
        Self(Mutex::new(OwnedPreviewState::new(
            MAX_PREVIEW_ENTRIES,
            MAX_PREVIEW_TOTAL_BYTES,
        )))
    }
}

pub(crate) struct OwnedPreview<T>(Arc<OwnedPreviewEntry<T>>);

impl<T> Deref for OwnedPreview<T> {
    type Target = T;

    fn deref(&self) -> &Self::Target {
        &self.0.payload
    }
}

pub(crate) fn validate_preview_id(id: &str, invalid_message: &'static str) -> Result<(), IpcError> {
    if id.len() != 36
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Err(IpcError::from(invalid_message));
    }
    Ok(())
}

pub(crate) fn parse_preview_request_path(request: &Request<Vec<u8>>) -> Option<(&str, &str)> {
    request.uri().path().strip_prefix('/')?.split_once('/')
}

pub(crate) fn not_found_response() -> Response<Vec<u8>> {
    Response::builder().status(404).body(Vec::new()).unwrap()
}

pub(crate) fn scoped_preview_asset(root: &Path, relative: &str) -> Option<PathBuf> {
    if relative.is_empty() || relative.contains(['\\', ':', '\0']) {
        return None;
    }
    let relative_path = Path::new(relative);
    let mut current = root.to_path_buf();
    let mut has_component = false;
    for component in relative_path.components() {
        match component {
            Component::Normal(segment) => {
                if segment.to_str().is_some_and(|s| s.starts_with('.')) {
                    return None;
                }
                has_component = true;
                current.push(segment);
                let meta = std::fs::symlink_metadata(&current).ok()?;
                if crate::external_preview_runner::is_symlink_or_reparse_point(&meta) {
                    return None;
                }
            }
            _ => return None,
        }
    }
    if !has_component {
        return None;
    }
    let path = current.canonicalize().ok()?;
    (path.starts_with(root) && path.is_file()).then_some(path)
}

pub(crate) fn read_bounded_asset(
    path: &Path,
    max_bytes: u64,
    head_only: bool,
) -> Option<(u64, Vec<u8>)> {
    let file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let len = meta.len();
    if len > max_bytes {
        return None;
    }
    if head_only {
        return Some((len, Vec::new()));
    }
    let mut buf = Vec::with_capacity(len.min(1024 * 1024) as usize);
    file.take(max_bytes + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    Some((len, buf))
}

impl<T> OwnedPreviewStore<T> {
    #[cfg(test)]
    fn with_limits(max_entries: usize, max_total_bytes: usize) -> Self {
        Self(Mutex::new(OwnedPreviewState::new(
            max_entries,
            max_total_bytes,
        )))
    }

    pub(crate) fn insert(
        &self,
        id: String,
        owner_label: String,
        payload: T,
        invalid_id_message: &'static str,
    ) -> Result<(), IpcError> {
        self.insert_with_size(id, owner_label, payload, 0, invalid_id_message)
    }

    pub(crate) fn insert_with_size(
        &self,
        id: String,
        owner_label: String,
        payload: T,
        estimated_bytes: usize,
        invalid_id_message: &'static str,
    ) -> Result<(), IpcError> {
        validate_preview_id(&id, invalid_id_message)?;
        let mut state = lock_or_err(&self.0, "プレビュー登録状態")?;
        if let Some(existing) = state.entries.get(&id) {
            if existing.owner_label != owner_label {
                return Err(IpcError::from(
                    "他のウィンドウが登録済みのプレビューIDは上書きできません",
                ));
            }
        }
        let seq = state.next_seq();
        state.entries.insert(
            id.clone(),
            Arc::new(OwnedPreviewEntry {
                owner_label,
                payload,
                estimated_bytes,
                last_used: seq,
            }),
        );
        state.evict_if_needed(&id);
        Ok(())
    }

    pub(crate) fn get(&self, id: &str) -> Option<OwnedPreview<T>> {
        let mut state = self.0.lock().ok()?;
        let seq = state.next_seq();
        let entry = state.entries.get_mut(id)?;
        if let Some(mutable) = Arc::get_mut(entry) {
            mutable.last_used = seq;
        }
        Some(OwnedPreview(Arc::clone(entry)))
    }

    pub(crate) fn remove(&self, caller_label: &str, id: &str) -> Result<(), IpcError> {
        let mut state = lock_or_err(&self.0, "プレビュー登録状態")?;
        if let Some(entry) = state.entries.get(id) {
            crate::access::require_matching_viewer_label_str(caller_label, &entry.owner_label)?;
            state.entries.remove(id);
        }
        Ok(())
    }

    pub(crate) fn remove_for_owner(&self, owner_label: &str) {
        lock_recover(&self.0)
            .entries
            .retain(|_, entry| entry.owner_label != owner_label);
    }

    pub(crate) fn clear(&self) {
        lock_recover(&self.0).entries.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    // Feature: プレビュープロトコル共通ストア
    // Scenario: 不正IDを拒否し、所有者認可付きで解放でき、remove_for_ownerとclearで回収できる
    // Given: viewer-1 と viewer-2 がそれぞれエントリを登録した OwnedPreviewStore
    // When: 不正ID登録・他ウィンドウからのremove・remove_for_owner・clearを実行する
    // Then: 不正IDと他ウィンドウremoveは拒否され、所有分・全件が正しく解放される
    #[test]
    fn enforces_id_validation_owner_removal_and_cleanup() {
        let store = OwnedPreviewStore::<String>::default();
        let id1 = "725b41d8-d3a4-40af-979c-e9feb50e9ee1";
        let id2 = "725b41d8-d3a4-40af-979c-e9feb50e9ee2";

        assert!(store
            .insert("bad-id".into(), "viewer-1".into(), "x".into(), "Invalid id")
            .is_err());
        store
            .insert(id1.into(), "viewer-1".into(), "one".into(), "Invalid id")
            .unwrap();
        store
            .insert(id2.into(), "viewer-2".into(), "two".into(), "Invalid id")
            .unwrap();

        assert_eq!(store.get(id1).as_deref().map(String::as_str), Some("one"));
        assert!(store.remove("viewer-2", id1).is_err());
        assert!(store.get(id1).is_some());

        store.remove_for_owner("viewer-1");
        assert!(store.get(id1).is_none());
        assert!(store.get(id2).is_some());

        store.clear();
        assert!(store.get(id2).is_none());
    }

    // Feature: プレビュープロトコル共通ストアの所有者保護と容量上限 LRU 回収
    // Scenario: 別所有者からの既存ID上書きを拒否し、件数・バイト数上限超過時は LRU 順で回収する
    // Given: max_entries=2, max_total_bytes=10 の OwnedPreviewStore
    // When: viewer-1 が id1 を登録後に viewer-2 が同 ID 上書きを試み、続いて id2・id3 を登録する
    // Then: 別所有者の上書きは拒否され、上限超過時は最も古いエントリが LRU 回収される
    #[test]
    fn rejects_cross_owner_overwrite_and_evicts_lru_on_limits() {
        let store = OwnedPreviewStore::<String>::with_limits(2, 10);
        let id1 = "725b41d8-d3a4-40af-979c-e9feb50e9e11";
        let id2 = "725b41d8-d3a4-40af-979c-e9feb50e9e12";
        let id3 = "725b41d8-d3a4-40af-979c-e9feb50e9e13";

        store
            .insert_with_size(id1.into(), "viewer-1".into(), "a".into(), 6, "Invalid id")
            .unwrap();
        assert!(store
            .insert_with_size(
                id1.into(),
                "viewer-2".into(),
                "hijack".into(),
                6,
                "Invalid id"
            )
            .is_err());
        assert_eq!(store.get(id1).as_deref().map(String::as_str), Some("a"));

        // 同一所有者の上書きは許可
        store
            .insert_with_size(id1.into(), "viewer-1".into(), "a2".into(), 6, "Invalid id")
            .unwrap();
        // 総バイト数 6 + 6 = 12 > 10 なので id1 が LRU 回収される
        store
            .insert_with_size(id2.into(), "viewer-2".into(), "b".into(), 6, "Invalid id")
            .unwrap();
        assert!(store.get(id1).is_none());
        assert_eq!(store.get(id2).as_deref().map(String::as_str), Some("b"));

        // 件数上限テスト: id2(2B) + id3(2B) -> id2 参照で id2 が最新 -> id1(2B) 追加で id3 が回収
        store
            .insert_with_size(id2.into(), "viewer-2".into(), "b2".into(), 2, "Invalid id")
            .unwrap();
        store
            .insert_with_size(id3.into(), "viewer-2".into(), "c".into(), 2, "Invalid id")
            .unwrap();
        assert!(store.get(id2).is_some());
        store
            .insert_with_size(id1.into(), "viewer-1".into(), "a3".into(), 2, "Invalid id")
            .unwrap();
        assert!(store.get(id3).is_none());
        assert!(store.get(id2).is_some());
        assert!(store.get(id1).is_some());
    }

    // Feature: プレビュープロトコル共通ストアのpoison耐性
    // Scenario: Mutexがpoisonされても登録・削除はエラー、配信はNone(404)、解放はパニックせず継続する
    // Given: ロック保持中にpanicしてpoisonされた OwnedPreviewStore
    // When: insert・remove・get・remove_for_owner・clear を呼ぶ
    // Then: insert/removeはLockPoisonedエラー、getはNone、remove_for_owner/clearは安全に完了する
    #[test]
    fn handles_poisoned_mutex_with_fail_closed_and_recovery() {
        let store = OwnedPreviewStore::<String>::default();
        let id = "725b41d8-d3a4-40af-979c-e9feb50e9ee3";
        store
            .insert(id.into(), "viewer-1".into(), "payload".into(), "Invalid id")
            .unwrap();

        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = store.0.lock().unwrap();
            panic!("poison preview store");
        }));

        assert!(matches!(
            store.insert(id.into(), "viewer-1".into(), "next".into(), "Invalid id"),
            Err(IpcError::LockPoisoned(_))
        ));
        assert!(matches!(
            store.remove("viewer-1", id),
            Err(IpcError::LockPoisoned(_))
        ));
        assert!(store.get(id).is_none());

        store.remove_for_owner("viewer-1");
        store.clear();
    }

    // Feature: プレビューアセットの上限付き読み込み
    // Scenario: 上限内・HEADのみ・上限超過のファイルを正しく読み分ける
    // Given: 10バイトの一時ファイル
    // When: max_bytes=16(GET/HEAD) と max_bytes=4(GET) で read_bounded_asset を呼ぶ
    // Then: 上限内GETは本文を返し、HEADは空本文とサイズを返し、上限超過はNoneを返す
    #[test]
    fn read_bounded_asset_enforces_limit_and_head_mode() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "wasabipad-preview-store-asset-{}-{nanos}.txt",
            std::process::id()
        ));
        std::fs::write(&path, b"0123456789").unwrap();

        assert_eq!(
            read_bounded_asset(&path, 16, false),
            Some((10, b"0123456789".to_vec()))
        );
        assert_eq!(read_bounded_asset(&path, 16, true), Some((10, Vec::new())));
        assert_eq!(read_bounded_asset(&path, 4, false), None);

        let _ = std::fs::remove_file(path);
    }
}
