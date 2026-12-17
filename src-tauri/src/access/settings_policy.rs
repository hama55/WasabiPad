use std::path::PathBuf;
use wasabipad_core::{parse_authorized_settings, AuthorizedSettingsSnapshot};

use crate::{
    command_security,
    external_preview_runner::{
        ExternalPreviewFormat, ExternalPreviewOutputMode, ExternalPreviewRequest,
    },
    ipc_error::IpcError,
};

pub(crate) fn parse_external_preview_arguments(value: &str) -> Result<Vec<String>, IpcError> {
    command_security::parse_external_preview_arguments(value).map_err(IpcError::from)
}

fn format_name(format: ExternalPreviewFormat) -> &'static str {
    match format {
        ExternalPreviewFormat::Html => "html",
        ExternalPreviewFormat::Svg => "svg",
    }
}

fn output_mode_name(mode: ExternalPreviewOutputMode) -> &'static str {
    match mode {
        ExternalPreviewOutputMode::File => "file",
        ExternalPreviewOutputMode::Memory => "memory",
    }
}

pub(crate) fn validate_external_preview_adapter_against_settings(
    settings_json: &str,
    adapter_id: &str,
    executable: &str,
    args: &[String],
    output_format: ExternalPreviewFormat,
    output_mode: ExternalPreviewOutputMode,
    require_trusted: bool,
) -> Result<(), IpcError> {
    let settings = parse_authorized_settings(settings_json)?;
    validate_external_preview_adapter(
        &settings,
        adapter_id,
        executable,
        args,
        output_format,
        output_mode,
        require_trusted,
    )
}

fn validate_external_preview_adapter(
    settings: &AuthorizedSettingsSnapshot,
    adapter_id: &str,
    executable: &str,
    args: &[String],
    output_format: ExternalPreviewFormat,
    output_mode: ExternalPreviewOutputMode,
    require_trusted: bool,
) -> Result<(), IpcError> {
    let adapter_id = adapter_id.trim();
    if adapter_id.is_empty() {
        return Err("外部プレビューのアダプタIDが指定されていません".into());
    }
    if require_trusted
        && !settings
            .trusted_external_preview_adapter_ids
            .iter()
            .any(|id| id == adapter_id)
    {
        return Err("信頼済みとして許可されていない外部プレビューは実行できません".into());
    }

    let adapter = settings
        .external_preview_adapters
        .iter()
        .find(|entry| entry.id.as_deref().map(str::trim) == Some(adapter_id))
        .ok_or_else(|| IpcError::from("登録されていない外部プレビューは実行できません"))?;

    let expected_command = adapter
        .command
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| IpcError::from("外部プレビューの実行ファイル設定が不正です"))?;
    let expected_args_raw = adapter
        .args
        .as_deref()
        .ok_or_else(|| IpcError::from("外部プレビューの引数設定が不正です"))?;
    let expected_args = parse_external_preview_arguments(expected_args_raw)?;
    let expected_format = adapter
        .output_format
        .as_deref()
        .ok_or_else(|| IpcError::from("外部プレビューの出力形式設定が不正です"))?;
    let expected_mode = adapter.output_mode.as_deref().unwrap_or("file");

    if executable.trim() != expected_command
        || args != expected_args.as_slice()
        || format_name(output_format) != expected_format
        || output_mode_name(output_mode) != expected_mode
    {
        return Err("外部プレビューの実行内容が設定と一致しません".into());
    }

    Ok(())
}

pub(crate) fn validate_external_preview_request_against_settings(
    settings_json: &str,
    request: &ExternalPreviewRequest,
) -> Result<(), IpcError> {
    let settings = parse_authorized_settings(settings_json)?;
    validate_external_preview_adapter(
        &settings,
        &request.adapter_id,
        &request.executable,
        &request.args,
        request.output_format,
        request.output_mode,
        true,
    )?;

    if let Some(requested_work_root) = request.work_root.as_deref() {
        if settings.external_preview_temporary_directory.as_deref()
            != Some(requested_work_root.trim())
        {
            return Err("外部プレビューの一時保存先が設定と一致しません".into());
        }
    }

    Ok(())
}

pub(crate) fn validate_external_preview_cleanup_roots_against_settings(
    settings_json: &str,
    work_roots: &[String],
) -> Result<Vec<PathBuf>, IpcError> {
    let settings = parse_authorized_settings(settings_json)?;
    let mut allowed = Vec::new();
    if let Some(dir) = settings.external_preview_temporary_directory {
        allowed.push(dir);
    }
    for dir in settings
        .external_preview_temporary_directories
        .iter()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        if !allowed.iter().any(|existing| existing == dir) {
            allowed.push(dir.to_owned());
        }
    }
    let mut validated = Vec::new();
    for root in work_roots {
        let trimmed = root.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !allowed.iter().any(|candidate| candidate == trimmed) {
            return Err("外部プレビューのクリーンアップ先が設定と一致しません".into());
        }
        validated.push(PathBuf::from(trimmed));
    }
    Ok(validated)
}

pub(crate) fn validate_preview_cache_directory_against_settings(
    settings_json: &str,
    cache_directory: Option<&str>,
) -> Result<Option<PathBuf>, IpcError> {
    let requested = cache_directory.map(str::trim).filter(|value| !value.is_empty());
    let Some(requested) = requested else {
        return Ok(None);
    };
    let settings = parse_authorized_settings(settings_json)?;
    if settings.preview_cache_directory.as_deref() != Some(requested) {
        return Err("プレビューキャッシュ保存先が設定と一致しません".into());
    }
    Ok(Some(PathBuf::from(requested)))
}

pub(crate) fn resolve_validated_preview_cache_optional<F, D>(
    cache_directory: Option<&str>,
    load_settings: F,
    default_root: D,
) -> Result<Option<wasabipad_core::PreviewCache>, IpcError>
where
    F: FnOnce() -> Result<String, IpcError>,
    D: FnOnce() -> Option<PathBuf>,
{
    let requested = cache_directory.map(str::trim).filter(|value| !value.is_empty());
    let validated = match requested {
        Some(requested) => {
            let settings_json = load_settings()?;
            validate_preview_cache_directory_against_settings(&settings_json, Some(requested))?
        }
        None => None,
    };
    Ok(validated
        .or_else(default_root)
        .map(wasabipad_core::PreviewCache::new))
}

pub(crate) fn validated_preview_cache_optional(
    cache_directory: Option<&str>,
) -> Result<Option<wasabipad_core::PreviewCache>, IpcError> {
    resolve_validated_preview_cache_optional(
        cache_directory,
        || wasabipad_core::load_settings().map_err(IpcError::from),
        || wasabipad_core::PreviewCache::default_root().ok(),
    )
}

pub(crate) fn validated_preview_cache(
    cache_directory: Option<&str>,
) -> Result<wasabipad_core::PreviewCache, IpcError> {
    validated_preview_cache_optional(cache_directory)?
        .ok_or_else(|| IpcError::from("プレビューキャッシュの既定保存場所を取得できません"))
}

pub(crate) fn validate_registered_command_against_settings(
    settings_json: &str,
    prefix: &str,
    command: &str,
    value_kind: &str,
) -> Result<(), IpcError> {
    if value_kind != "file" && value_kind != "string" {
        return Err("登録コマンドの対象種別が不正です".into());
    }
    let prefix = prefix.trim();
    let command = command.trim();
    if command.is_empty() {
        return Err("コマンドが空です".into());
    }
    let settings = parse_authorized_settings(settings_json)?;
    let matched = settings.registered_commands.iter().any(|entry| {
        let entry_prefix = entry.prefix.as_deref().map(str::trim).unwrap_or("");
        let entry_command = entry.command.as_deref().map(str::trim).unwrap_or("");
        let entry_kind = entry.value_kind.as_deref().unwrap_or("file");
        let entry_preview = entry.output_preview.unwrap_or(false);
        !entry_preview
            && entry_prefix == prefix
            && entry_command == command
            && entry_kind == value_kind
    });

    if matched {
        Ok(())
    } else {
        Err("登録されていない外部コマンドは実行できません".into())
    }
}

pub(crate) fn validate_registered_command_preview_against_settings(
    settings_json: &str,
    prefix: &str,
    command: &str,
    output_format: ExternalPreviewFormat,
    output_mode: ExternalPreviewOutputMode,
    work_root: Option<&str>,
) -> Result<(), IpcError> {
    let prefix = prefix.trim();
    let command = command.trim();
    if command.is_empty() {
        return Err("コマンドが空です".into());
    }
    let settings = parse_authorized_settings(settings_json)?;
    let expected_format = format_name(output_format);
    let expected_mode = output_mode_name(output_mode);
    let matched = settings.registered_commands.iter().any(|entry| {
        let entry_prefix = entry.prefix.as_deref().map(str::trim).unwrap_or("");
        let entry_command = entry.command.as_deref().map(str::trim).unwrap_or("");
        let entry_kind = entry.value_kind.as_deref().unwrap_or("file");
        let entry_preview = entry.output_preview.unwrap_or(false);
        let entry_format = entry.output_format.as_deref().unwrap_or("html");
        let entry_mode = entry.output_mode.as_deref().unwrap_or("memory");
        entry_kind == "string"
            && entry_preview
            && entry_prefix == prefix
            && entry_command == command
            && entry_format == expected_format
            && entry_mode == expected_mode
    });
    if !matched {
        return Err("登録されていないコマンド出力プレビューは実行できません".into());
    }

    if let Some(requested_work_root) = work_root.map(str::trim).filter(|value| !value.is_empty()) {
        if settings.external_preview_temporary_directory.as_deref() != Some(requested_work_root) {
            return Err("外部プレビューの一時保存先が設定と一致しません".into());
        }
    }
    Ok(())
}

pub(crate) fn ensure_non_shell_preview_executable(executable: &str) -> Result<(), IpcError> {
    command_security::ensure_non_shell_preview_executable(executable).map_err(IpcError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 外部プレビュー実行のバックエンド設定照合
    // Scenario: 信頼済みアダプタのみ許可し、未信頼・改ざん引数・未設定作業フォルダを拒否する
    // Given: 1件の登録済み外部プレビューアダプタを含む settings.json
    // When: 一致する要求・未信頼ID・引数改ざん・不正 work_root を検証する
    // Then: 完全一致する信頼済み要求のみ許可される
    #[test]
    fn validates_external_preview_request_against_trusted_settings() {
        let settings = r#"{
            "externalPreviewAdapters": [{
                "id": "adapter-1",
                "extensions": ["abc"],
                "command": "C:\\tools\\render.exe",
                "args": "--in \"{file}\" --out \"{output}\"",
                "outputFormat": "html",
                "preferExternal": true
            }],
            "trustedExternalPreviewAdapterIds": ["adapter-1"],
            "externalPreviewTemporaryDirectory": "C:\\temp\\preview"
        }"#;
        let valid = ExternalPreviewRequest {
            adapter_id: "adapter-1".into(),
            input_path: r"C:\work\song.abc".into(),
            executable: r"C:\tools\render.exe".into(),
            args: vec![
                "--in".into(),
                "{file}".into(),
                "--out".into(),
                "{output}".into(),
            ],
            output_format: ExternalPreviewFormat::Html,
            output_mode: ExternalPreviewOutputMode::File,
            request_id: "req-1".into(),
            work_root: Some(r"C:\temp\preview".into()),
        };
        assert!(validate_external_preview_request_against_settings(settings, &valid).is_ok());

        let mut tampered_args = ExternalPreviewRequest {
            args: vec!["--evil".into()],
            ..valid
        };
        assert!(
            validate_external_preview_request_against_settings(settings, &tampered_args).is_err()
        );

        tampered_args.args = vec![
            "--in".into(),
            "{file}".into(),
            "--out".into(),
            "{output}".into(),
        ];
        tampered_args.work_root = Some(r"C:\evil".into());
        assert!(
            validate_external_preview_request_against_settings(settings, &tampered_args).is_err()
        );

        let untrusted_settings = r#"{
            "externalPreviewAdapters": [{
                "id": "adapter-1",
                "extensions": ["abc"],
                "command": "C:\\tools\\render.exe",
                "args": "{file} {output}",
                "outputFormat": "html",
                "preferExternal": true
            }],
            "trustedExternalPreviewAdapterIds": []
        }"#;
        let untrusted_req = ExternalPreviewRequest {
            adapter_id: "adapter-1".into(),
            input_path: r"C:\work\song.abc".into(),
            executable: r"C:\tools\render.exe".into(),
            args: vec!["{file}".into(), "{output}".into()],
            output_format: ExternalPreviewFormat::Html,
            output_mode: ExternalPreviewOutputMode::File,
            request_id: "req-2".into(),
            work_root: None,
        };
        assert!(validate_external_preview_request_against_settings(
            untrusted_settings,
            &untrusted_req
        )
        .is_err());
    }

    // Feature: 登録コマンド実行のバックエンド設定照合
    // Scenario: settings.json に登録済みのコマンドテンプレートのみ許可する
    // Given: ファイル用・文字列用の登録コマンドを持つ settings.json
    // When: 登録済みと未登録のテンプレートを照合する
    // Then: 登録済みのみ許可し、未登録や種別不一致を拒否する
    #[test]
    fn validates_registered_command_against_settings() {
        let settings = r#"{
            "registeredCommands": [
                { "label": "Notepad", "prefix": "", "command": "notepad {file}" },
                { "label": "Search", "prefix": "cmd.exe /D /C", "command": "start \"\" https://example.com/?q={string_in_url}", "valueKind": "string" }
            ]
        }"#;
        assert!(
            validate_registered_command_against_settings(settings, "", "notepad {file}", "file")
                .is_ok()
        );
        assert!(validate_registered_command_against_settings(
            settings,
            "cmd.exe /D /C",
            "start \"\" https://example.com/?q={string_in_url}",
            "string"
        )
        .is_ok());
        assert!(
            validate_registered_command_against_settings(settings, "", "calc.exe", "file").is_err()
        );
        assert!(
            validate_registered_command_against_settings(settings, "", "notepad {file}", "string")
                .is_err()
        );
    }

    // Feature: 外部プレビュークリーンアップ先の設定照合
    // Scenario: settings.json に登録された一時ディレクトリのみ許可し未登録パスを拒否する
    // Given: externalPreviewTemporaryDirectory と externalPreviewTemporaryDirectories を持つ設定 JSON
    // When: 登録済みパスと未登録パスを validate_external_preview_cleanup_roots_against_settings へ渡す
    // Then: 登録済みパスのみ許可し未登録パスは拒否する
    #[test]
    fn validates_cleanup_roots_against_settings() {
        let settings = r#"{
            "externalPreviewTemporaryDirectory": "C:/temp/ext-current",
            "externalPreviewTemporaryDirectories": ["C:/temp/ext-old", "C:/temp/ext-current"]
        }"#;

        let ok_roots = validate_external_preview_cleanup_roots_against_settings(
            settings,
            &["C:/temp/ext-old".to_string(), "  ".to_string()],
        )
        .unwrap();
        assert_eq!(ok_roots, vec![PathBuf::from("C:/temp/ext-old")]);
        assert!(validate_external_preview_cleanup_roots_against_settings(
            settings,
            &["C:/Users/victim".to_string()],
        )
        .is_err());
    }

    // Feature: プレビューキャッシュ保存先の設定照合
    // Scenario: settings.json の previewCacheDirectory または None のみ許可し未登録パスを拒否する
    // Given: previewCacheDirectory を持つ設定 JSON
    // When: None、登録済みパス、未登録パスを validate_preview_cache_directory_against_settings へ渡す
    // Then: None と登録済みパスは許可し未登録パスは拒否する
    #[test]
    fn validates_preview_cache_directory_against_settings() {
        let settings = r#"{
            "previewCacheDirectory": "C:/temp/cache"
        }"#;

        assert_eq!(
            validate_preview_cache_directory_against_settings(settings, None).unwrap(),
            None
        );
        assert_eq!(
            validate_preview_cache_directory_against_settings(settings, Some("C:/temp/cache"))
                .unwrap(),
            Some(PathBuf::from("C:/temp/cache"))
        );
        assert!(
            validate_preview_cache_directory_against_settings(settings, Some("C:/Windows"))
                .is_err()
        );
    }

    // Feature: プレビューキャッシュ保存先の設定照合 SSoT
    // Scenario: 未指定時は設定読込なしで既定キャッシュを使い、指定時は settings.json 一致のみ許可し不一致・読込失敗は拒否する
    // Given: previewCacheDirectory を設定した JSON、空 JSON "{}"、および設定読込失敗
    // When: resolve_validated_preview_cache_optional を None / 空白 / 登録済み / 未登録パスで呼ぶ
    // Then: None・空白は既定キャッシュ（または None）、一致パスは該当キャッシュ、不一致や読込失敗は Err を返す
    #[test]
    fn resolve_validated_preview_cache_optional_enforces_settings_and_defaults() {
        let settings = r#"{"previewCacheDirectory":"D:/cache"}"#;
        let default_dir = PathBuf::from("C:/default-cache");

        let default_cache = resolve_validated_preview_cache_optional(
            None,
            || panic!("load_settings must not be called for None"),
            || Some(default_dir.clone()),
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            default_cache.directory(),
            default_dir.join(".wasabipad-preview-cache").as_path()
        );
        assert!(resolve_validated_preview_cache_optional(
            Some("   "),
            || panic!("load_settings must not be called for blank"),
            || None,
        )
        .unwrap()
        .is_none());

        let configured_cache = resolve_validated_preview_cache_optional(
            Some("D:/cache"),
            || Ok(settings.to_string()),
            || Some(default_dir.clone()),
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            configured_cache.directory(),
            PathBuf::from("D:/cache")
                .join(".wasabipad-preview-cache")
                .as_path()
        );

        assert_eq!(
            resolve_validated_preview_cache_optional(
                Some("C:/Windows"),
                || Ok(settings.to_string()),
                || Some(default_dir.clone()),
            )
            .err()
            .map(|e| e.to_wire_string())
            .as_deref(),
            Some("プレビューキャッシュ保存先が設定と一致しません")
        );
        assert_eq!(
            resolve_validated_preview_cache_optional(
                Some("D:/cache"),
                || Ok("{}".to_string()),
                || Some(default_dir.clone()),
            )
            .err()
            .map(|e| e.to_wire_string())
            .as_deref(),
            Some("プレビューキャッシュ保存先が設定と一致しません")
        );
        assert_eq!(
            resolve_validated_preview_cache_optional(
                Some("D:/cache"),
                || Err("io error".into()),
                || Some(default_dir),
            )
            .err()
            .map(|e| e.to_wire_string())
            .as_deref(),
            Some("io error")
        );
    }

    // Feature: 未信頼アダプタでの保存済み表示許可
    // Scenario: 信頼済み未登録でも解決照合を許可し、生成実行だけ拒否する
    // Given: trustedExternalPreviewAdapterIds に含まれない登録済みアダプタ
    // When: validate_external_preview_adapter_against_settings を require_trusted=false と true で呼ぶ
    // Then: 解決用照合(false)は成功し、生成実行照合(true)は拒否する
    #[test]
    fn allows_untrusted_adapter_for_resolve_but_rejects_for_execute() {
        let settings = r#"{
            "externalPreviewAdapters": [{
                "id": "abc-html",
                "command": "C:/Tools/abc.exe",
                "args": "--in \"{file}\" --out \"{output}\"",
                "outputFormat": "html"
            }],
            "trustedExternalPreviewAdapterIds": []
        }"#;
        let args = vec![
            "--in".to_string(),
            "{file}".to_string(),
            "{output}".to_string(),
        ];
        assert!(validate_external_preview_adapter_against_settings(
            settings,
            "abc-html",
            "C:/Tools/abc.exe",
            &args,
            ExternalPreviewFormat::Html,
            ExternalPreviewOutputMode::File,
            false,
        )
        .is_err());

        let valid_args = vec![
            "--in".to_string(),
            "{file}".to_string(),
            "--out".to_string(),
            "{output}".to_string(),
        ];
        assert!(validate_external_preview_adapter_against_settings(
            settings,
            "abc-html",
            "C:/Tools/abc.exe",
            &valid_args,
            ExternalPreviewFormat::Html,
            ExternalPreviewOutputMode::File,
            false,
        )
        .is_ok());
        assert!(validate_external_preview_adapter_against_settings(
            settings,
            "abc-html",
            "C:/Tools/abc.exe",
            &valid_args,
            ExternalPreviewFormat::Html,
            ExternalPreviewOutputMode::File,
            true,
        )
        .is_err());
    }

    // Feature: 文字列用登録コマンドのコマンド出力プレビュー認可検証
    // Scenario: 設定に登録済みのコマンド出力プレビューのみ許可し、通常実行と混同せずシェル実行を拒否する
    // Given: outputPreview=true の文字列コマンドと通常コマンドを含む settings.json
    // When: validate_registered_command_preview_against_settings / validate_registered_command_against_settings / ensure_non_shell_preview_executable を呼ぶ
    // Then: 一致するプレビューコマンドのみ許可され、通常実行用APIからはプレビューコマンドが拒否され、シェル実行ファイルも拒否される
    #[test]
    fn validates_command_output_preview_against_settings_and_rejects_shells() {
        let settings = r#"{
            "registeredCommands": [
                {
                    "label": "グラフ",
                    "prefix": "",
                    "command": "node cli.js --expr {string}",
                    "valueKind": "string",
                    "outputPreview": true,
                    "outputFormat": "html",
                    "outputMode": "memory"
                },
                {
                    "label": "通常",
                    "prefix": "",
                    "command": "open {string}",
                    "valueKind": "string"
                }
            ]
        }"#;
        assert!(validate_registered_command_preview_against_settings(
            settings,
            "",
            "node cli.js --expr {string}",
            ExternalPreviewFormat::Html,
            ExternalPreviewOutputMode::Memory,
            None,
        )
        .is_ok());
        assert!(validate_registered_command_preview_against_settings(
            settings,
            "",
            "open {string}",
            ExternalPreviewFormat::Html,
            ExternalPreviewOutputMode::Memory,
            None,
        )
        .is_err());
        assert!(validate_registered_command_against_settings(
            settings,
            "",
            "node cli.js --expr {string}",
            "string",
        )
        .is_err());
        assert!(ensure_non_shell_preview_executable("node").is_ok());
        assert!(ensure_non_shell_preview_executable("cmd.exe").is_err());
        assert!(ensure_non_shell_preview_executable("powershell").is_err());
    }
}
