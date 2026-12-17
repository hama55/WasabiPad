use serde::Serialize;

/// Tauri IPC コマンドの統一エラー型。
/// 既存フロントエンドのエラー文字列判定（`=== "document_not_found"` 等）および
/// 汎用ダイアログ表示との後方互換を保つため、ワイヤ表現は文字列としてシリアライズする。
#[derive(Debug)]
#[allow(dead_code)]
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
        let not_found = IpcError::from_load_io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "missing",
        ));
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
}
