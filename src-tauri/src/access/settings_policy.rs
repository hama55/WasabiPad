use std::path::PathBuf;

use crate::{
    external_preview_runner::{
        ExternalPreviewFormat, ExternalPreviewOutputMode, ExternalPreviewRequest,
    },
    ipc_error::IpcError,
};

pub(crate) fn parse_external_preview_arguments(value: &str) -> Result<Vec<String>, IpcError> {
    wasabipad_core::parse_external_preview_arguments(value).map_err(IpcError::from)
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
    wasabipad_core::validate_external_preview_adapter_against_settings(
        settings_json,
        adapter_id,
        executable,
        args,
        format_name(output_format),
        output_mode_name(output_mode),
        require_trusted,
    )
    .map_err(IpcError::from)
}

pub(crate) fn validate_external_preview_request_against_settings(
    settings_json: &str,
    request: &ExternalPreviewRequest,
) -> Result<(), IpcError> {
    wasabipad_core::validate_external_preview_request_against_settings(
        settings_json,
        &request.adapter_id,
        &request.executable,
        &request.args,
        format_name(request.output_format),
        output_mode_name(request.output_mode),
        request.work_root.as_deref(),
    )
    .map_err(IpcError::from)
}

pub(crate) fn validate_external_preview_cleanup_roots_against_settings(
    settings_json: &str,
    work_roots: &[String],
) -> Result<Vec<PathBuf>, IpcError> {
    wasabipad_core::validate_external_preview_cleanup_roots_against_settings(
        settings_json,
        work_roots,
    )
    .map_err(IpcError::from)
}

pub(crate) fn validated_preview_cache_optional(
    cache_directory: Option<&str>,
) -> Result<Option<wasabipad_core::PreviewCache>, IpcError> {
    wasabipad_core::resolve_validated_preview_cache_optional(
        cache_directory,
        || wasabipad_core::load_settings().map_err(|e| e.to_string()),
        || wasabipad_core::PreviewCache::default_root().ok(),
    )
    .map_err(IpcError::from)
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
    wasabipad_core::validate_registered_command_against_settings(
        settings_json,
        prefix,
        command,
        value_kind,
    )
    .map_err(IpcError::from)
}

pub(crate) fn validate_registered_command_preview_against_settings(
    settings_json: &str,
    prefix: &str,
    command: &str,
    output_format: ExternalPreviewFormat,
    output_mode: ExternalPreviewOutputMode,
    work_root: Option<&str>,
) -> Result<(), IpcError> {
    wasabipad_core::validate_registered_command_preview_against_settings(
        settings_json,
        prefix,
        command,
        format_name(output_format),
        output_mode_name(output_mode),
        work_root,
    )
    .map_err(IpcError::from)
}

pub(crate) fn ensure_non_shell_preview_executable(executable: &str) -> Result<(), IpcError> {
    wasabipad_core::ensure_non_shell_preview_executable(executable).map_err(IpcError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: Tauri設定ポリシーアダプタの列挙型変換とエラー変換
    // Scenario: ExternalPreviewRequest の列挙型を core の設定照合へ正しく橋渡しする
    // Given: 信頼済みアダプタ1件を含む settings.json と一致/不一致の ExternalPreviewRequest
    // When: validate_external_preview_request_against_settings を呼ぶ
    // Then: 一致する要求は Ok(())、不一致は IpcError として拒否される
    #[test]
    fn bridges_external_preview_request_enums_to_core_policy() {
        let settings = r#"{
            "externalPreviewAdapters": [{
                "id": "adapter-1",
                "command": "C:\\tools\\render.exe",
                "args": "{file}",
                "outputFormat": "svg",
                "outputMode": "memory"
            }],
            "trustedExternalPreviewAdapterIds": ["adapter-1"]
        }"#;
        let valid = ExternalPreviewRequest {
            adapter_id: "adapter-1".into(),
            input_path: r"C:\work\a.abc".into(),
            executable: r"C:\tools\render.exe".into(),
            args: vec!["{file}".into()],
            output_format: ExternalPreviewFormat::Svg,
            output_mode: ExternalPreviewOutputMode::Memory,
            request_id: "req-1".into(),
            work_root: None,
        };
        assert!(validate_external_preview_request_against_settings(settings, &valid).is_ok());

        let wrong_mode = ExternalPreviewRequest {
            output_mode: ExternalPreviewOutputMode::File,
            ..valid
        };
        assert!(validate_external_preview_request_against_settings(settings, &wrong_mode).is_err());
    }
}
