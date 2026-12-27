// アプリ設定JSONの全体構造はフロント (ui/settings/settings.ts) が持つ。
// core はキー単位でJSON値を差し替え、複数プロセスが古い設定全体を上書きしないようにする。
// 認可・セキュリティ境界に関わる項目だけはここで SSoT スキーマとして定義し ts-rs で TS へ出力する。
use std::fs::OpenOptions;
use std::io;
use std::path::PathBuf;

use serde::Deserialize;
use serde_json::Value;
use ts_rs::TS;

pub const VIEWER_ALLOWED_SETTING_KEYS: &[&str] =
    &["fontFamily", "previewFontSize", "gitPreviewRatio"];

fn deserialize_lossy_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let value = Value::deserialize(deserializer)?;
    Ok(value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| serde_json::from_value::<T>(item.clone()).ok())
                .collect()
        })
        .unwrap_or_default())
}

fn deserialize_opt_trimmed_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned))
}

#[derive(Debug, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(rename_all = "camelCase", export)]
pub struct AuthorizedExternalPreviewAdapter {
    pub id: Option<String>,
    pub command: Option<String>,
    pub args: Option<String>,
    pub output_format: Option<String>,
    pub output_mode: Option<String>,
}

#[derive(Debug, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(rename_all = "camelCase", export)]
pub struct AuthorizedRegisteredCommand {
    pub prefix: Option<String>,
    pub command: Option<String>,
    pub value_kind: Option<String>,
    pub output_preview: Option<bool>,
    pub output_format: Option<String>,
    pub output_mode: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawAuthorizedSettingsSnapshot {
    #[serde(deserialize_with = "deserialize_lossy_vec")]
    trusted_external_preview_adapter_ids: Vec<String>,
    #[serde(deserialize_with = "deserialize_lossy_vec")]
    external_preview_adapters: Vec<AuthorizedExternalPreviewAdapter>,
    #[serde(deserialize_with = "deserialize_opt_trimmed_string")]
    external_preview_temporary_directory: Option<String>,
    #[serde(deserialize_with = "deserialize_lossy_vec")]
    external_preview_temporary_directories: Vec<String>,
    #[serde(deserialize_with = "deserialize_opt_trimmed_string")]
    preview_cache_directory: Option<String>,
    #[serde(deserialize_with = "deserialize_lossy_vec")]
    registered_commands: Vec<AuthorizedRegisteredCommand>,
}

#[derive(Debug, Default, TS)]
#[ts(rename_all = "camelCase", export)]
pub struct AuthorizedSettingsSnapshot {
    pub trusted_external_preview_adapter_ids: Vec<String>,
    pub external_preview_adapters: Vec<AuthorizedExternalPreviewAdapter>,
    pub external_preview_temporary_directory: Option<String>,
    pub external_preview_temporary_directories: Vec<String>,
    pub preview_cache_directory: Option<String>,
    pub registered_commands: Vec<AuthorizedRegisteredCommand>,
}

pub fn parse_authorized_settings(
    settings_json: &str,
) -> Result<AuthorizedSettingsSnapshot, String> {
    let root: Value = serde_json::from_str(settings_json)
        .map_err(|error| format!("設定を読み込めませんでした: {error}"))?;
    if !root.is_object() {
        return Err("設定形式が不正です".to_string());
    }
    let raw: RawAuthorizedSettingsSnapshot = serde_json::from_value(root)
        .map_err(|error| format!("設定を読み込めませんでした: {error}"))?;
    Ok(AuthorizedSettingsSnapshot {
        trusted_external_preview_adapter_ids: raw.trusted_external_preview_adapter_ids,
        external_preview_adapters: raw.external_preview_adapters,
        external_preview_temporary_directory: raw.external_preview_temporary_directory,
        external_preview_temporary_directories: raw.external_preview_temporary_directories,
        preview_cache_directory: raw.preview_cache_directory,
        registered_commands: raw.registered_commands,
    })
}

// ディレクトリ名は app-config.json から scripts/sync-app-config.mjs が同期する。
// インストーラは exe を %LOCALAPPDATA%\WasabiPad\ へ置く。設定もそこへ揃えると
// インストール版では従来の「exe 隣」と同じ場所になり、保存先が分かれない。
pub fn app_data_root() -> io::Result<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "LOCALAPPDATA が取得できません"))?;
    Ok(PathBuf::from(local).join("WasabiPad"))
}

pub(crate) fn config_path(file: &str) -> io::Result<PathBuf> {
    Ok(app_data_root()?.join(file))
}

pub(crate) fn write_config(path: PathBuf, contents: &str) -> io::Result<()> {
    crate::atomic_file::atomic_write(&path, &[contents.as_bytes()])
}

pub fn load() -> io::Result<String> {
    with_settings_lock(|| {
        let path = config_path("settings.json")?;
        match std::fs::read_to_string(path) {
            Ok(contents) => Ok(contents),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok("{}".to_string()),
            Err(error) => Err(error),
        }
    })
}

pub fn update(key: &str, value_json: &str) -> io::Result<()> {
    with_settings_lock(|| {
        let path = config_path("settings.json")?;
        let current = match std::fs::read_to_string(&path) {
            Ok(contents) => contents,
            Err(error) if error.kind() == io::ErrorKind::NotFound => "{}".to_string(),
            Err(error) => return Err(error),
        };
        let json = merge_setting(&current, key, value_json)?;
        write_config(path, &json)
    })
}

fn merge_setting(current: &str, key: &str, value_json: &str) -> io::Result<String> {
    let mut root = serde_json::from_str::<serde_json::Value>(current)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let object = root.as_object_mut().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidData, "設定JSONがobjectではありません")
    })?;
    let value = serde_json::from_str(value_json)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    object.insert(key.to_string(), value);
    serde_json::to_string_pretty(&root).map_err(io::Error::other)
}

#[cfg(target_os = "windows")]
fn with_settings_lock<T>(operation: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, UnlockFileEx, LOCKFILE_EXCLUSIVE_LOCK,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;

    let path = config_path("settings.lock")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(path)?;
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    let handle = file.as_raw_handle();
    let locked = unsafe {
        LockFileEx(
            handle,
            LOCKFILE_EXCLUSIVE_LOCK,
            0,
            u32::MAX,
            u32::MAX,
            &mut overlapped,
        )
    };
    if locked == 0 {
        return Err(io::Error::last_os_error());
    }
    let result = operation();
    let unlocked = unsafe { UnlockFileEx(handle, 0, u32::MAX, u32::MAX, &mut overlapped) };
    if unlocked == 0 && result.is_ok() {
        return Err(io::Error::last_os_error());
    }
    result
}

#[cfg(not(target_os = "windows"))]
fn with_settings_lock<T>(operation: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
    operation()
}

#[cfg(test)]
mod tests {
    use super::merge_setting;

    #[test]
    fn update_preserves_other_process_fields() {
        let merged = merge_setting(
            r#"{"openTabs":{"tabs":["new"]},"indentSize":8}"#,
            "indentSize",
            "4",
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(value["openTabs"]["tabs"][0], "new");
        assert_eq!(value["indentSize"], 4);
    }

    #[test]
    fn update_rejects_corrupt_settings_instead_of_erasing_them() {
        let error = merge_setting("{broken", "indentSize", "4").unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
    }

    // Feature: 認可対象設定スキーマのパース
    // Scenario: 不正要素を含む配列や空白文字列を安全に正規化して読み込む
    // Given: 有効要素と不正型要素が混在したsettings.json
    // When: parse_authorized_settings を呼ぶ
    // Then: 有効要素だけを保持し空白のみのパスはNoneになる
    #[test]
    fn parse_authorized_settings_skips_invalid_entries_and_trims_paths() {
        let parsed = super::parse_authorized_settings(
            r#"{
                "trustedExternalPreviewAdapterIds": ["ok", 123, "ok2"],
                "previewCacheDirectory": "   ",
                "externalPreviewTemporaryDirectory": " C:/tmp/out ",
                "registeredCommands": [{"prefix": "run", "command": "echo hi"}, "broken"]
            }"#,
        )
        .unwrap();
        assert_eq!(
            parsed.trusted_external_preview_adapter_ids,
            vec!["ok", "ok2"]
        );
        assert_eq!(parsed.preview_cache_directory, None);
        assert_eq!(
            parsed.external_preview_temporary_directory.as_deref(),
            Some("C:/tmp/out")
        );
        assert_eq!(parsed.registered_commands.len(), 1);
        assert_eq!(parsed.registered_commands[0].prefix.as_deref(), Some("run"));
    }

    // Feature: 認可対象設定スキーマのパース
    // Scenario: ルートがJSONオブジェクトでない場合はエラーにする
    // Given: 配列形式のJSON
    // When: parse_authorized_settings を呼ぶ
    // Then: 設定形式が不正であるエラーを返す
    #[test]
    fn parse_authorized_settings_rejects_non_object_root() {
        let error = super::parse_authorized_settings("[]").unwrap_err();
        assert!(error.contains("設定形式が不正"));
    }
}
