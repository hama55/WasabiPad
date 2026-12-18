use std::{
    collections::HashMap,
    io::Read,
    ops::Deref,
    path::Path,
    sync::{Arc, Mutex},
};
use tauri::http::{Request, Response};

use crate::{
    ipc_error::IpcError,
    state::{lock_or_err, lock_recover},
};

struct OwnedPreviewEntry<T> {
    owner_label: String,
    payload: T,
}

pub(crate) struct OwnedPreviewStore<T>(Mutex<HashMap<String, Arc<OwnedPreviewEntry<T>>>>);

impl<T> Default for OwnedPreviewStore<T> {
    fn default() -> Self {
        Self(Mutex::new(HashMap::new()))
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
    pub(crate) fn insert(
        &self,
        id: String,
        owner_label: String,
        payload: T,
        invalid_id_message: &'static str,
    ) -> Result<(), IpcError> {
        validate_preview_id(&id, invalid_id_message)?;
        lock_or_err(&self.0, "プレビュー登録状態")?.insert(
            id,
            Arc::new(OwnedPreviewEntry {
                owner_label,
                payload,
            }),
        );
        Ok(())
    }

    pub(crate) fn get(&self, id: &str) -> Option<OwnedPreview<T>> {
        self.0.lock().ok()?.get(id).cloned().map(OwnedPreview)
    }

    pub(crate) fn remove(&self, caller_label: &str, id: &str) -> Result<(), IpcError> {
        let mut map = lock_or_err(&self.0, "プレビュー登録状態")?;
        if let Some(entry) = map.get(id) {
            crate::access::require_matching_viewer_label_str(caller_label, &entry.owner_label)?;
            map.remove(id);
        }
        Ok(())
    }

    pub(crate) fn remove_for_owner(&self, owner_label: &str) {
        lock_recover(&self.0).retain(|_, entry| entry.owner_label != owner_label);
    }

    pub(crate) fn clear(&self) {
        lock_recover(&self.0).clear();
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
