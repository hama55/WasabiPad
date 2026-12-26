use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use wasabipad_core::{
    OfficeExcelSheetChunk, OfficePreview, OfficeSearchOutcome, OfficeSearchQuery,
    ParsedOfficeDocument, MAX_OFFICE_FILE_BYTES,
};

use crate::{access, ipc_error::IpcError, state::lock_recover};

const MAX_OFFICE_SESSIONS: usize = 4;
const MAX_OFFICE_STORE_BYTES: usize = 128 * 1024 * 1024;

struct OfficeSession {
    id: String,
    owner_label: String,
    archive_path: Option<PathBuf>,
    doc: Arc<ParsedOfficeDocument>,
}

#[derive(Default)]
pub(crate) struct OfficeSessionStore {
    sessions: Mutex<Vec<OfficeSession>>,
    next_id: AtomicU64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct OfficeSheetRangeRequest {
    pub(crate) sheet_index: usize,
    pub(crate) row_start: usize,
    pub(crate) row_count: usize,
    pub(crate) col_start: usize,
    pub(crate) col_count: usize,
}

impl OfficeSessionStore {
    fn push_locked(
        &self,
        guard: &mut Vec<OfficeSession>,
        owner_label: String,
        archive_path: Option<PathBuf>,
        doc: ParsedOfficeDocument,
    ) -> OfficePreview {
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let session_id = format!("office-{}-{seq}-{nanos}", std::process::id());
        let preview = doc.into_preview(session_id.clone());

        guard.push(OfficeSession {
            id: session_id,
            owner_label,
            archive_path,
            doc: Arc::new(doc),
        });
        Self::evict_if_needed(guard);
        preview
    }

    pub(crate) fn insert(
        &self,
        owner_label: String,
        archive_path: Option<PathBuf>,
        doc: ParsedOfficeDocument,
    ) -> OfficePreview {
        let mut guard = lock_recover(&self.sessions);
        self.push_locked(&mut guard, owner_label, archive_path, doc)
    }

    pub(crate) fn insert_if_generation(
        &self,
        generation: &crate::state::ConfidentialArchiveGeneration,
        expected_generation: u64,
        owner_label: String,
        archive_path: Option<PathBuf>,
        doc: ParsedOfficeDocument,
    ) -> Result<OfficePreview, IpcError> {
        let mut guard = lock_recover(&self.sessions);
        if !generation.is_current(expected_generation) {
            return Err(IpcError::from(
                "機密アーカイブが閉じられたためOfficeプレビューを中断しました",
            ));
        }
        Ok(self.push_locked(&mut guard, owner_label, archive_path, doc))
    }

    pub(crate) fn remove_for_archives(&self, archives: &[PathBuf]) {
        let mut guard = lock_recover(&self.sessions);
        guard.retain(|session| {
            !session.archive_path.as_ref().is_some_and(|cached| {
                archives
                    .iter()
                    .any(|target| wasabipad_core::equivalent_existing_path(cached, target))
            })
        });
    }

    fn evict_if_needed(sessions: &mut Vec<OfficeSession>) {
        while sessions.len() > MAX_OFFICE_SESSIONS {
            sessions.remove(0);
        }
        while sessions.len() > 1 {
            let total: usize = sessions.iter().map(|s| s.doc.estimated_bytes).sum();
            if total <= MAX_OFFICE_STORE_BYTES {
                break;
            }
            sessions.remove(0);
        }
    }

    fn with_session<T>(
        &self,
        caller_label: &str,
        session_id: &str,
        missing_msg: &'static str,
        f: impl FnOnce(&ParsedOfficeDocument) -> Result<T, IpcError>,
    ) -> Result<T, IpcError> {
        let doc = {
            let mut guard = lock_recover(&self.sessions);
            let idx = guard
                .iter()
                .position(|s| s.id == session_id)
                .ok_or_else(|| IpcError::from(missing_msg))?;
            access::require_matching_viewer_label_str(caller_label, &guard[idx].owner_label)?;
            let session = guard.remove(idx);
            let doc = Arc::clone(&session.doc);
            guard.push(session);
            doc
        };
        f(&doc)
    }

    pub(crate) fn read_sheet_range(
        &self,
        caller_label: &str,
        session_id: &str,
        range: OfficeSheetRangeRequest,
    ) -> Result<OfficeExcelSheetChunk, IpcError> {
        self.with_session(
            caller_label,
            session_id,
            "Officeプレビューセッションが見つかりません。再読み込みしてください",
            |doc| {
                doc.read_sheet_range(
                    range.sheet_index,
                    range.row_start,
                    range.row_count,
                    range.col_start,
                    range.col_count,
                )
                .map_err(|e| IpcError::from(e.to_string()))
            },
        )
    }

    pub(crate) fn read_media(
        &self,
        caller_label: &str,
        session_id: &str,
        media_id: &str,
    ) -> Result<Vec<u8>, IpcError> {
        self.with_session(
            caller_label,
            session_id,
            "Officeプレビューセッションが見つかりません",
            |doc| {
                doc.media_bytes(media_id)
                    .map(|b| b.to_vec())
                    .ok_or_else(|| IpcError::from("画像データが見つかりません"))
            },
        )
    }

    pub(crate) fn search(
        &self,
        caller_label: &str,
        session_id: &str,
        query: &OfficeSearchQuery,
    ) -> Result<OfficeSearchOutcome, IpcError> {
        self.with_session(
            caller_label,
            session_id,
            "Officeプレビューセッションが見つかりません。再読み込みしてください",
            |doc| doc.search(query).map_err(|e| IpcError::from(e.to_string())),
        )
    }

    pub(crate) fn release(&self, caller_label: &str, session_id: &str) -> Result<(), IpcError> {
        let mut guard = lock_recover(&self.sessions);
        if let Some(idx) = guard.iter().position(|s| s.id == session_id) {
            access::require_matching_viewer_label_str(caller_label, &guard[idx].owner_label)?;
            guard.remove(idx);
        }
        Ok(())
    }

    pub(crate) fn remove_for_owner(&self, owner_label: &str) {
        let mut guard = lock_recover(&self.sessions);
        guard.retain(|s| s.owner_label != owner_label);
    }

    pub(crate) fn clear(&self) {
        let mut guard = lock_recover(&self.sessions);
        guard.clear();
    }
}

pub(crate) fn read_office_file_bytes(path: &Path) -> Result<Vec<u8>, IpcError> {
    let file = File::open(path).map_err(|e| format!("Officeファイルを開けません: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Officeファイル情報を取得できません: {e}"))?;
    if meta.len() > MAX_OFFICE_FILE_BYTES {
        return Err(wasabipad_core::OfficeError::TooLarge.to_string().into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_OFFICE_FILE_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Officeファイルを読み込めません: {e}"))?;
    if bytes.len() as u64 > MAX_OFFICE_FILE_BYTES {
        return Err(wasabipad_core::OfficeError::TooLarge.to_string().into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use wasabipad_core::{OfficeContent, OfficeKind, OfficeWordDocument, WordPageLayout};

    fn dummy_doc(media: HashMap<String, Vec<u8>>) -> ParsedOfficeDocument {
        ParsedOfficeDocument::new_for_test(
            OfficeKind::Word,
            OfficeContent::Word {
                document: OfficeWordDocument {
                    page_layout: WordPageLayout::default(),
                    blocks: Vec::new(),
                    footnotes: Vec::new(),
                    endnotes: Vec::new(),
                },
            },
            media,
        )
    }

    // Feature: Office セッション・メディア認可
    // Scenario: 別ビューアウィンドウからのメディア読取・解放を拒否する
    // Given: main が所有する Office セッションに画像 img1 が登録されている
    // When: viewer-2 から read_media または release を呼ぶ
    // Then: 認可エラーで拒否され、main からは正常に取得・解放できる
    #[test]
    fn session_rejects_other_viewer_window_and_allows_owner() {
        let store = OfficeSessionStore::default();
        let mut media = HashMap::new();
        media.insert("img1".to_string(), vec![1, 2, 3]);
        let preview = store.insert("main".to_string(), None, dummy_doc(media));

        assert!(store
            .read_media("viewer-2", &preview.session_id, "img1")
            .is_err());
        let q = OfficeSearchQuery {
            pattern: "test".to_string(),
            match_case: false,
            whole_word: false,
            use_regex: false,
            scope: wasabipad_core::OfficeSearchScope::All,
            active_sheet_index: None,
        };
        assert!(store.search("viewer-2", &preview.session_id, &q).is_err());
        assert!(store.search("main", &preview.session_id, &q).is_ok());
        assert!(store.release("viewer-2", &preview.session_id).is_err());
        assert_eq!(
            store
                .read_media("main", &preview.session_id, "img1")
                .unwrap(),
            vec![1, 2, 3]
        );
        store.release("main", &preview.session_id).unwrap();
        assert!(store
            .read_media("main", &preview.session_id, "img1")
            .is_err());
    }

    // Feature: Office セッションの LRU 上限管理
    // Scenario: 最大セッション数を超えると最古のセッションが解放される
    // Given: MAX_OFFICE_SESSIONS + 1 個のセッションを登録する
    // When: 最初のセッションを参照する
    // Then: 最初のセッションは破棄され、最新のセッションは保持される
    #[test]
    fn session_store_evicts_oldest_beyond_capacity() {
        let store = OfficeSessionStore::default();
        let mut ids = Vec::new();
        for _ in 0..=MAX_OFFICE_SESSIONS {
            let p = store.insert("main".to_string(), None, dummy_doc(HashMap::new()));
            ids.push(p.session_id);
        }
        assert!(store
            .read_media("main", &ids[0], "none")
            .unwrap_err()
            .to_wire_string()
            .contains("セッション"));
        assert!(store
            .read_media("main", ids.last().unwrap(), "none")
            .unwrap_err()
            .to_wire_string()
            .contains("画像"));
    }

    // Feature: Office シート範囲読取リクエストとウィンドウ認可
    // Scenario: 別ビューアウィンドウからのシート範囲読取を拒否し所有ウィンドウは委譲する
    // Given: main が所有する Office セッションと OfficeSheetRangeRequest
    // When: viewer-2 と main から read_sheet_range を呼ぶ
    // Then: viewer-2 は認可エラーで拒否され、main は認可を通過して文書読取へ委譲される
    #[test]
    fn read_sheet_range_enforces_owner_authorization_with_range_request() {
        let store = OfficeSessionStore::default();
        let preview = store.insert("main".to_string(), None, dummy_doc(HashMap::new()));
        let range = OfficeSheetRangeRequest {
            sheet_index: 0,
            row_start: 0,
            row_count: 10,
            col_start: 0,
            col_count: 5,
        };

        let other_err = store
            .read_sheet_range("viewer-2", &preview.session_id, range)
            .unwrap_err()
            .to_wire_string();
        assert!(other_err.contains("他のビューア"));

        let owner_err = store
            .read_sheet_range("main", &preview.session_id, range)
            .unwrap_err()
            .to_wire_string();
        assert!(!owner_err.contains("他のビューア"));
    }

    // Feature: 機密アーカイブ自動クローズ時の Office セッション破棄
    // Scenario: remove_for_archives で一致アーカイブ由来のセッションのみ解放し通常ファイル分は保持する
    // Given: 機密アーカイブ由来セッションと通常ファイル由来セッションが登録されている
    // When: 機密アーカイブのパスを指定して remove_for_archives を呼ぶ
    // Then: 機密アーカイブ由来セッションは参照不可になり、通常ファイル由来セッションは残る
    #[test]
    fn remove_for_archives_evicts_only_matching_archive_sessions() {
        let store = OfficeSessionStore::default();
        let secret_path = PathBuf::from(r"C:\vault\secret.7z");
        let secret_preview = store.insert(
            "main".to_string(),
            Some(secret_path.clone()),
            dummy_doc(HashMap::from([("img".to_string(), vec![9])])),
        );
        let normal_preview = store.insert(
            "main".to_string(),
            None,
            dummy_doc(HashMap::from([("img".to_string(), vec![1])])),
        );

        store.remove_for_archives(&[secret_path]);

        assert!(store
            .read_media("main", &secret_preview.session_id, "img")
            .is_err());
        assert_eq!(
            store
                .read_media("main", &normal_preview.session_id, "img")
                .unwrap(),
            vec![1]
        );
    }

    // Feature: 機密アーカイブ自動クローズとの非同期 Office セッション再格納防止
    // Scenario: 世代が一致するときのみ OfficeSessionStore へ登録し、世代更新後はエラーで拒否する
    // Given: ConfidentialArchiveGeneration と OfficeSessionStore がある
    // When: 一致世代で insert_if_generation を呼び、その後世代を進めて同じ旧世代で insert_if_generation を呼ぶ
    // Then: 一致時はセッション登録に成功し、世代更新後はエラーとなりセッションは増加しない
    #[test]
    fn insert_if_generation_rejects_stale_confidential_archive_generation() {
        let store = OfficeSessionStore::default();
        let generation = crate::state::ConfidentialArchiveGeneration::default();
        let secret_path = PathBuf::from(r"C:\vault\secret.7z");
        let g0 = generation.current();

        let ok_preview = store
            .insert_if_generation(
                &generation,
                g0,
                "main".to_string(),
                Some(secret_path.clone()),
                dummy_doc(HashMap::from([("img".to_string(), vec![7])])),
            )
            .unwrap();
        assert_eq!(
            store
                .read_media("main", &ok_preview.session_id, "img")
                .unwrap(),
            vec![7]
        );

        generation.advance();
        store.remove_for_archives(std::slice::from_ref(&secret_path));
        let err = store.insert_if_generation(
            &generation,
            g0,
            "main".to_string(),
            Some(secret_path),
            dummy_doc(HashMap::from([("img".to_string(), vec![8])])),
        );
        assert!(err.is_err());
        assert!(store.sessions.lock().unwrap().is_empty());
    }
}
