use serde::Serialize;

/// Tauri IPC コマンドの統一エラー型。
/// 既存フロントエンドのエラー文字列判定（`=== "document_not_found"` 等）および
/// 汎用ダイアログ表示との後方互換を保つため、ワイヤ表現は文字列としてシリアライズする。
#[derive(Debug)]
pub(crate) enum IpcError {
    Code(&'static str),
    LockPoisoned(&'static str),
    Io(std::io::Error),
    Message(String),
}

impl IpcError {
    pub(crate) fn to_wire_string(&self) -> String {
        match self {
            Self::Code(code) => (*code).to_owned(),
            Self::LockPoisoned(context) => {
                format!("{context}のロックが壊れているため操作できません")
            }
            Self::Io(error) => error.to_string(),
            Self::Message(message) => message.clone(),
        }
    }

    pub(crate) fn from_load_io(error: std::io::Error) -> Self {
        if wasabipad_core::is_load_cancelled(&error) {
            Self::Code(wasabipad_core::ERR_DOCUMENT_OPEN_CANCELLED)
        } else if error.kind() == std::io::ErrorKind::NotFound {
            Self::Code(wasabipad_core::ERR_DOCUMENT_NOT_FOUND)
        } else {
            Self::Io(error)
        }
    }
}

impl std::fmt::Display for IpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.to_wire_string())
    }
}

impl Serialize for IpcError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_wire_string())
    }
}

impl From<std::io::Error> for IpcError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<String> for IpcError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl From<&'static str> for IpcError {
    fn from(message: &'static str) -> Self {
        Self::Message(message.to_owned())
    }
}

impl From<tauri::Error> for IpcError {
    fn from(error: tauri::Error) -> Self {
        Self::Message(error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::IpcError;

    // Feature: IPCエラー型の文字列シリアライズ互換
    // Scenario: 文書読込IOエラーを既存のIPCエラーコードへ変換し文字列としてシリアライズする
    // Given: NotFound と読み込み中断の std::io::Error
    // When: IpcError::from_load_io で変換し JSON シリアライズする
    // Then: 従来と同一のエラーコード文字列になる
    #[test]
    fn from_load_io_serializes_as_compatible_error_code_string() {
        let not_found =
            IpcError::from_load_io(std::io::Error::new(std::io::ErrorKind::NotFound, "missing"));
        assert_eq!(
            serde_json::to_value(&not_found).unwrap(),
            serde_json::json!(wasabipad_core::ERR_DOCUMENT_NOT_FOUND)
        );

        let cancelled = IpcError::from_load_io(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            wasabipad_core::LOAD_CANCELLED_ERROR,
        ));
        assert_eq!(
            serde_json::to_value(&cancelled).unwrap(),
            serde_json::json!(wasabipad_core::ERR_DOCUMENT_OPEN_CANCELLED)
        );
    }

    // Feature: IPCエラー型の全バリアント文字列互換
    // Scenario: Code・LockPoisoned・Io・Message の各バリアントが既存の文字列形式でJSONシリアライズされる
    // Given: 各バリアントで構築された IpcError
    // When: serde_json::to_value と Display を評価する
    // Then: 従来の文字列契約と完全一致する JSON 文字列になる
    #[test]
    fn all_variants_serialize_as_expected_wire_strings() {
        let code = IpcError::Code(wasabipad_core::ERR_EXTERNAL_MERGE_RETRY);
        assert_eq!(
            serde_json::to_value(&code).unwrap(),
            serde_json::json!(wasabipad_core::ERR_EXTERNAL_MERGE_RETRY)
        );
        assert_eq!(code.to_string(), wasabipad_core::ERR_EXTERNAL_MERGE_RETRY);

        let poisoned = IpcError::LockPoisoned("文書状態");
        assert_eq!(
            serde_json::to_value(&poisoned).unwrap(),
            serde_json::json!("文書状態のロックが壊れているため操作できません")
        );

        let io_err = IpcError::from(std::io::Error::other("disk full"));
        assert_eq!(
            serde_json::to_value(&io_err).unwrap(),
            serde_json::json!("disk full")
        );

        let msg = IpcError::from("custom error");
        assert_eq!(
            serde_json::to_value(&msg).unwrap(),
            serde_json::json!("custom error")
        );
    }
}
