use std::path::{Path, PathBuf};
use serde_json::Value;
use tauri::Manager;

use crate::external_preview_runner::{ExternalPreviewFormat, ExternalPreviewRequest};

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";
const VIEWER_LABEL_PREFIX: &str = "viewer-";

const VIEWER_ALLOWED_SETTING_KEYS: &[&str] = &[
    "fontFamily",
    "previewFontSize",
    "gitPreviewRatio",
];

pub(crate) fn is_main_window_label(label: &str) -> bool {
    label == MAIN_WINDOW_LABEL
}

pub(crate) fn is_viewer_window_label(label: &str) -> bool {
    label
        .strip_prefix(VIEWER_LABEL_PREFIX)
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

pub(crate) fn require_main_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    require_main_window_label(window.label())
}

pub(crate) fn require_main_window_label(label: &str) -> Result<(), String> {
    if is_main_window_label(label) {
        Ok(())
    } else {
        Err("この操作はメインウィンドウからのみ実行できます".to_string())
    }
}

pub(crate) fn require_viewer_or_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    require_viewer_or_main_label(window.label())
}

pub(crate) fn require_viewer_or_main_label(label: &str) -> Result<(), String> {
    if is_main_window_label(label) || is_viewer_window_label(label) {
        Ok(())
    } else {
        Err("許可されていないウィンドウからの呼び出しです".to_string())
    }
}

pub(crate) fn require_matching_viewer_label(
    window: &tauri::WebviewWindow,
    requested_label: &str,
) -> Result<(), String> {
    require_matching_viewer_label_str(window.label(), requested_label)
}

pub(crate) fn require_matching_viewer_label_str(
    caller_label: &str,
    requested_label: &str,
) -> Result<(), String> {
    if is_main_window_label(caller_label)
        || (is_viewer_window_label(caller_label) && caller_label == requested_label)
    {
        Ok(())
    } else {
        Err("他のビューアの表示内容は取得できません".to_string())
    }
}

pub(crate) fn require_setting_update_allowed(
    window: &tauri::WebviewWindow,
    key: &str,
) -> Result<(), String> {
    require_setting_update_allowed_for_label(window.label(), key)
}

pub(crate) fn require_setting_update_allowed_for_label(
    caller_label: &str,
    key: &str,
) -> Result<(), String> {
    if is_main_window_label(caller_label) {
        return Ok(());
    }
    if is_viewer_window_label(caller_label) && VIEWER_ALLOWED_SETTING_KEYS.contains(&key) {
        return Ok(());
    }
    Err("この設定はビューアウィンドウから変更できません".to_string())
}

fn is_unc_path_str(path: &str) -> bool {
    if let Some(rest) = path
        .strip_prefix(r"\\?\")
        .or_else(|| path.strip_prefix(r"\\.\"))
    {
        return rest
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"UNC\"));
    }
    path.starts_with(r"\\") || path.starts_with("//")
}

pub(crate) fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if rest
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"UNC\"))
        {
            return format!(r"\\{}", &rest[4..]);
        }
        return rest.to_owned();
    }
    raw.into_owned()
}

pub(crate) fn authorize_scoped_path(
    caller_label: &str,
    requested_path: &str,
    expected_path: Option<&Path>,
    allow_any_for_main: bool,
    denied_message: &str,
) -> Result<PathBuf, String> {
    require_viewer_or_main_label(caller_label)?;
    if allow_any_for_main && is_main_window_label(caller_label) {
        return Ok(PathBuf::from(requested_path));
    }
    let Some(raw_expected) = expected_path else {
        return Err(denied_message.to_owned());
    };
    if is_unc_path_str(requested_path) && !is_unc_path_str(&raw_expected.to_string_lossy()) {
        return Err(denied_message.to_owned());
    }
    let Some(expected) = raw_expected.canonicalize().ok() else {
        return Err(denied_message.to_owned());
    };
    let Some(canonical) = PathBuf::from(requested_path).canonicalize().ok() else {
        return Err(denied_message.to_owned());
    };
    if canonical != expected {
        return Err(denied_message.to_owned());
    }
    Ok(canonical)
}

fn valid_viewer_archive_entry(entry: &str) -> bool {
    if entry.is_empty() || entry.starts_with('/') || entry.starts_with('\\') {
        return false;
    }
    !entry
        .split(['/', '\\'])
        .any(|part| part.is_empty() || part == "." || part == "..")
}

pub(crate) fn authorize_viewer_archive_asset(
    caller_label: &str,
    requested_archive: &str,
    requested_entry: &str,
    expected_archive: Option<&Path>,
    expected_entry: Option<&str>,
    allow_related_entries: bool,
    denied_message: &str,
) -> Result<(), String> {
    require_viewer_or_main_label(caller_label)?;
    if is_main_window_label(caller_label) {
        return Ok(());
    }
    let _ = authorize_scoped_path(
        caller_label,
        requested_archive,
        expected_archive,
        false,
        denied_message,
    )?;
    let Some(expected_entry) = expected_entry else {
        return Err(denied_message.to_owned());
    };
    if !valid_viewer_archive_entry(requested_entry) {
        return Err(denied_message.to_owned());
    }
    if !allow_related_entries && requested_entry != expected_entry {
        return Err(denied_message.to_owned());
    }
    Ok(())
}

pub(crate) fn asset_scope_needs_parent_dir(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("md" | "markdown" | "mkd" | "mdown" | "html" | "htm" | "svg" | "txt")
    )
}

pub(crate) fn allow_asset_scope_for_file(app: &tauri::AppHandle, path: &Path) {
    if path.as_os_str().is_empty() {
        return;
    }
    let scope = app.asset_protocol_scope();
    let target = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    if target.is_file() {
        let _ = scope.allow_file(&target);
    }
}

pub(crate) fn allow_asset_scope_for_path(app: &tauri::AppHandle, path: &Path) {
    if path.as_os_str().is_empty() {
        return;
    }
    let scope = app.asset_protocol_scope();
    let target = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    if target.is_dir() {
        let _ = scope.allow_directory(&target, true);
    } else {
        let _ = scope.allow_file(&target);
        if asset_scope_needs_parent_dir(&target) {
            if let Some(parent) = target.parent() {
                let _ = scope.allow_directory(parent, true);
            }
        }
    }
}

pub(crate) fn parse_external_preview_arguments(value: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    let chars: Vec<char> = value.chars().collect();
    let mut index = 0;

    while index < chars.len() {
        let character = chars[index];
        if quote == Some('"') && character == '\\' && chars.get(index + 1) == Some(&'"') {
            current.push('"');
            started = true;
            index += 2;
            continue;
        }
        if let Some(open_quote) = quote {
            if character == open_quote {
                quote = None;
            } else {
                current.push(character);
            }
            started = true;
            index += 1;
            continue;
        }
        if character == '"' || character == '\'' {
            quote = Some(character);
            started = true;
        } else if character.is_whitespace() {
            if started {
                args.push(std::mem::take(&mut current));
                started = false;
            }
        } else {
            current.push(character);
            started = true;
        }
        index += 1;
    }
    if quote.is_some() {
        return Err("外部プレビュー引数の引用符が閉じていません".to_string());
    }
    if started {
        args.push(current);
    }
    Ok(args)
}

fn format_name(format: ExternalPreviewFormat) -> &'static str {
    match format {
        ExternalPreviewFormat::Html => "html",
        ExternalPreviewFormat::Svg => "svg",
    }
}

fn output_mode_name(mode: crate::external_preview_runner::ExternalPreviewOutputMode) -> &'static str {
    match mode {
        crate::external_preview_runner::ExternalPreviewOutputMode::File => "file",
        crate::external_preview_runner::ExternalPreviewOutputMode::Memory => "memory",
    }
}

pub(crate) fn validate_external_preview_adapter_against_settings(
    settings_json: &str,
    adapter_id: &str,
    executable: &str,
    args: &[String],
    output_format: ExternalPreviewFormat,
    output_mode: crate::external_preview_runner::ExternalPreviewOutputMode,
    require_trusted: bool,
) -> Result<Value, String> {
    let root: Value = serde_json::from_str(settings_json)
        .map_err(|error| format!("設定を読み込めませんでした: {error}"))?;
    let object = root
        .as_object()
        .ok_or_else(|| "設定形式が不正です".to_string())?;

    let adapter_id = adapter_id.trim();
    if adapter_id.is_empty() {
        return Err("外部プレビューのアダプタIDが指定されていません".to_string());
    }
    if require_trusted {
        let trusted = object
            .get("trustedExternalPreviewAdapterIds")
            .and_then(Value::as_array)
            .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(adapter_id)));
        if !trusted {
            return Err("信頼済みとして許可されていない外部プレビューは実行できません".to_string());
        }
    }

    let adapter = object
        .get("externalPreviewAdapters")
        .and_then(Value::as_array)
        .and_then(|adapters| {
            adapters.iter().find(|entry| {
                entry
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    == Some(adapter_id)
            })
        })
        .ok_or_else(|| "登録されていない外部プレビューは実行できません".to_string())?;

    let expected_command = adapter
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "外部プレビューの実行ファイル設定が不正です".to_string())?;
    let expected_args_raw = adapter
        .get("args")
        .and_then(Value::as_str)
        .ok_or_else(|| "外部プレビューの引数設定が不正です".to_string())?;
    let expected_args = parse_external_preview_arguments(expected_args_raw)?;
    let expected_format = adapter
        .get("outputFormat")
        .and_then(Value::as_str)
        .ok_or_else(|| "外部プレビューの出力形式設定が不正です".to_string())?;
    let expected_mode = adapter
        .get("outputMode")
        .and_then(Value::as_str)
        .unwrap_or("file");

    if executable.trim() != expected_command
        || args != expected_args.as_slice()
        || format_name(output_format) != expected_format
        || output_mode_name(output_mode) != expected_mode
    {
        return Err("外部プレビューの実行内容が設定と一致しません".to_string());
    }

    Ok(root)
}

pub(crate) fn validate_external_preview_request_against_settings(
    settings_json: &str,
    request: &ExternalPreviewRequest,
) -> Result<(), String> {
    let root = validate_external_preview_adapter_against_settings(
        settings_json,
        &request.adapter_id,
        &request.executable,
        &request.args,
        request.output_format,
        request.output_mode,
        true,
    )?;
    let object = root
        .as_object()
        .ok_or_else(|| "設定形式が不正です".to_string())?;

    if let Some(requested_work_root) = request.work_root.as_deref() {
        let configured_work_root = object
            .get("externalPreviewTemporaryDirectory")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if configured_work_root != Some(requested_work_root.trim()) {
            return Err("外部プレビューの一時保存先が設定と一致しません".to_string());
        }
    }

    Ok(())
}

pub(crate) fn validate_external_preview_cleanup_roots_against_settings(
    settings_json: &str,
    work_roots: &[String],
) -> Result<Vec<PathBuf>, String> {
    let settings: Value = serde_json::from_str(settings_json)
        .map_err(|error| format!("設定を読み込めませんでした: {error}"))?;
    let object = settings
        .as_object()
        .ok_or_else(|| "設定形式が不正です".to_string())?;
    let mut allowed = Vec::new();
    if let Some(dir) = object
        .get("externalPreviewTemporaryDirectory")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        allowed.push(dir.to_owned());
    }
    if let Some(dirs) = object
        .get("externalPreviewTemporaryDirectories")
        .and_then(Value::as_array)
    {
        for dir in dirs
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            if !allowed.iter().any(|existing| existing == dir) {
                allowed.push(dir.to_owned());
            }
        }
    }
    let mut validated = Vec::new();
    for root in work_roots {
        let trimmed = root.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !allowed.iter().any(|candidate| candidate == trimmed) {
            return Err("外部プレビューのクリーンアップ先が設定と一致しません".to_string());
        }
        validated.push(PathBuf::from(trimmed));
    }
    Ok(validated)
}

pub(crate) fn validate_preview_cache_directory_against_settings(
    settings_json: &str,
    cache_directory: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    let requested = cache_directory.map(str::trim).filter(|value| !value.is_empty());
    let Some(requested) = requested else {
        return Ok(None);
    };
    let settings: Value = serde_json::from_str(settings_json)
        .map_err(|error| format!("設定を読み込めませんでした: {error}"))?;
    let configured = settings
        .as_object()
        .and_then(|object| object.get("previewCacheDirectory"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if configured != Some(requested) {
        return Err("プレビューキャッシュ保存先が設定と一致しません".to_string());
    }
    Ok(Some(PathBuf::from(requested)))
}

pub(crate) fn resolve_validated_preview_cache_optional<F, D>(
    cache_directory: Option<&str>,
    load_settings: F,
    default_root: D,
) -> Result<Option<wasabipad_core::PreviewCache>, String>
where
    F: FnOnce() -> Result<String, String>,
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
) -> Result<Option<wasabipad_core::PreviewCache>, String> {
    resolve_validated_preview_cache_optional(
        cache_directory,
        || wasabipad_core::load_settings().map_err(|error| error.to_string()),
        || wasabipad_core::PreviewCache::default_root().ok(),
    )
}

pub(crate) fn validated_preview_cache(
    cache_directory: Option<&str>,
) -> Result<wasabipad_core::PreviewCache, String> {
    validated_preview_cache_optional(cache_directory)?
        .ok_or_else(|| "プレビューキャッシュの既定保存場所を取得できません".to_string())
}

pub(crate) fn validate_registered_command_against_settings(
    settings_json: &str,
    prefix: &str,
    command: &str,
    value_kind: &str,
) -> Result<(), String> {
    if value_kind != "file" && value_kind != "string" {
        return Err("登録コマンドの対象種別が不正です".to_string());
    }
    let prefix = prefix.trim();
    let command = command.trim();
    if command.is_empty() {
        return Err("コマンドが空です".to_string());
    }
    let root: Value = serde_json::from_str(settings_json)
        .map_err(|error| format!("設定を読み込めませんでした: {error}"))?;
    let commands = root
        .as_object()
        .and_then(|object| object.get("registeredCommands"))
        .and_then(Value::as_array)
        .ok_or_else(|| "登録されていない外部コマンドは実行できません".to_string())?;

    let matched = commands.iter().any(|entry| {
        let Some(entry) = entry.as_object() else {
            return false;
        };
        let entry_prefix = entry
            .get("prefix")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let entry_command = entry
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let entry_kind = entry
            .get("valueKind")
            .and_then(Value::as_str)
            .unwrap_or("file");
        let entry_preview = entry
            .get("outputPreview")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        !entry_preview && entry_prefix == prefix && entry_command == command && entry_kind == value_kind
    });

    if matched {
        Ok(())
    } else {
        Err("登録されていない外部コマンドは実行できません".to_string())
    }
}

pub(crate) fn validate_registered_command_preview_against_settings(
    settings_json: &str,
    prefix: &str,
    command: &str,
    output_format: ExternalPreviewFormat,
    output_mode: crate::external_preview_runner::ExternalPreviewOutputMode,
    work_root: Option<&str>,
) -> Result<(), String> {
    let prefix = prefix.trim();
    let command = command.trim();
    if command.is_empty() {
        return Err("コマンドが空です".to_string());
    }
    let root: Value = serde_json::from_str(settings_json)
        .map_err(|error| format!("設定を読み込めませんでした: {error}"))?;
    let object = root
        .as_object()
        .ok_or_else(|| "設定形式が不正です".to_string())?;
    let commands = object
        .get("registeredCommands")
        .and_then(Value::as_array)
        .ok_or_else(|| "登録されていないコマンド出力プレビューは実行できません".to_string())?;

    let expected_format = format_name(output_format);
    let expected_mode = output_mode_name(output_mode);
    let matched = commands.iter().any(|entry| {
        let Some(entry) = entry.as_object() else {
            return false;
        };
        let entry_prefix = entry
            .get("prefix")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let entry_command = entry
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let entry_kind = entry
            .get("valueKind")
            .and_then(Value::as_str)
            .unwrap_or("file");
        let entry_preview = entry
            .get("outputPreview")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let entry_format = entry
            .get("outputFormat")
            .and_then(Value::as_str)
            .unwrap_or("html");
        let entry_mode = entry
            .get("outputMode")
            .and_then(Value::as_str)
            .unwrap_or("memory");
        entry_kind == "string"
            && entry_preview
            && entry_prefix == prefix
            && entry_command == command
            && entry_format == expected_format
            && entry_mode == expected_mode
    });
    if !matched {
        return Err("登録されていないコマンド出力プレビューは実行できません".to_string());
    }

    if let Some(requested_work_root) = work_root.map(str::trim).filter(|value| !value.is_empty()) {
        let configured_work_root = object
            .get("externalPreviewTemporaryDirectory")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if configured_work_root != Some(requested_work_root) {
            return Err("外部プレビューの一時保存先が設定と一致しません".to_string());
        }
    }
    Ok(())
}

pub(crate) fn ensure_non_shell_preview_executable(executable: &str) -> Result<(), String> {
    let trimmed = executable.trim();
    if trimmed.is_empty() {
        return Err("実行ファイルが指定されていません".to_string());
    }
    let file_name = std::path::Path::new(trimmed)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    const DISALLOWED_EXES: &[&str] = &[
        "cmd",
        "cmd.exe",
        "powershell",
        "powershell.exe",
        "pwsh",
        "pwsh.exe",
        "bash",
        "bash.exe",
        "sh",
        "sh.exe",
        "wsl",
        "wsl.exe",
        "wt",
        "wt.exe",
        "conhost",
        "conhost.exe",
        "wscript",
        "wscript.exe",
        "cscript",
        "cscript.exe",
        "mshta",
        "mshta.exe",
    ];
    const DISALLOWED_EXTS: &[&str] = &[
        ".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".hta", ".sh",
    ];
    if DISALLOWED_EXES.contains(&file_name.as_str())
        || DISALLOWED_EXTS.iter().any(|ext| file_name.ends_with(ext))
    {
        return Err("コマンド出力プレビューではシェルやスクリプト実行ファイルを直接指定できません".to_string());
    }
    Ok(())
}

pub(crate) fn resolve_authorized_source_path(
    app: &tauri::AppHandle,
    label: &str,
    requested_path: &str,
    allow_any_for_main: bool,
    denied_message: &str,
) -> Result<std::path::PathBuf, String> {
    use std::sync::Mutex;
    use tauri::Manager;
    let expected = if is_main_window_label(label) {
        if allow_any_for_main {
            None
        } else {
            let doc_state = app.state::<Mutex<crate::state::DocState>>();
            crate::state::with_doc(&doc_state, |doc| doc.path().map(std::path::PathBuf::from))?
        }
    } else {
        let viewer_store = app.state::<crate::viewer::ViewerStore>();
        let path = viewer_store
            .0
            .lock()
            .map_err(|_| "ビュー状態の参照に失敗しました".to_owned())?
            .get(label)
            .and_then(|payload| payload.source_path.as_deref().map(std::path::PathBuf::from));
        path
    };
    authorize_scoped_path(
        label,
        requested_path,
        expected.as_deref(),
        allow_any_for_main,
        denied_message,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: main と viewer-* ウィンドウのバックエンド権限分離
    // Scenario: viewer-* ウィンドウから main 専用コマンド・他ビューア取得・危険な設定更新を試みる
    // Given: main と viewer-1 と viewer-2 のウィンドウラベル
    // When: 各認可ヘルパーで検証する
    // Then: main のみ全操作を許可し、viewer-1 は自身の payload と表示設定3キーのみ許可される
    #[test]
    fn enforces_window_label_authorization_and_viewer_setting_allowlist() {
        assert!(require_main_window_label("main").is_ok());
        assert!(require_main_window_label("viewer-1").is_err());
        assert!(require_main_window_label("unknown").is_err());

        assert!(require_viewer_or_main_label("main").is_ok());
        assert!(require_viewer_or_main_label("viewer-1").is_ok());
        assert!(require_viewer_or_main_label("viewer-abc").is_err());

        assert!(require_matching_viewer_label_str("viewer-1", "viewer-1").is_ok());
        assert!(require_matching_viewer_label_str("viewer-1", "viewer-2").is_err());
        assert!(require_matching_viewer_label_str("main", "viewer-2").is_ok());

        assert!(require_setting_update_allowed_for_label("viewer-1", "fontFamily").is_ok());
        assert!(require_setting_update_allowed_for_label("viewer-1", "previewFontSize").is_ok());
        assert!(require_setting_update_allowed_for_label("viewer-1", "gitPreviewRatio").is_ok());
        assert!(require_setting_update_allowed_for_label("viewer-1", "registeredCommands").is_err());
        assert!(
            require_setting_update_allowed_for_label("viewer-1", "externalPreviewAdapters")
                .is_err()
        );
        assert!(
            require_setting_update_allowed_for_label("viewer-1", "trustedExternalPreviewAdapterIds")
                .is_err()
        );
        assert!(require_setting_update_allowed_for_label("main", "registeredCommands").is_ok());
    }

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
            args: vec!["--in".into(), "{file}".into(), "--out".into(), "{output}".into()],
            output_format: ExternalPreviewFormat::Html,
            output_mode: crate::external_preview_runner::ExternalPreviewOutputMode::File,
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

        tampered_args.args = vec!["--in".into(), "{file}".into(), "--out".into(), "{output}".into()];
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
            output_mode: crate::external_preview_runner::ExternalPreviewOutputMode::File,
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

    // Feature: ビューア・メインのパス認可
    // Scenario: viewer-* は自身の表示対象パスのみ許可し、他ファイルや未存在パスを同一エラーで拒否する
    // Given: 実在する表示対象ファイルと別のファイル
    // When: authorize_scoped_path を viewer-1 / main / 不正ラベルで呼び出す
    // Then: 一致するパスのみ許可され、不一致・未存在・不正ラベルは拒否される
    #[test]
    fn authorizes_scoped_path_for_viewer_and_main() {
        let dir = std::env::temp_dir().join(format!("wasabipad_access_scope_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let allowed = dir.join("allowed.db");
        let other = dir.join("other.db");
        let missing = dir.join("missing.db");
        std::fs::write(&allowed, b"a").unwrap();
        std::fs::write(&other, b"b").unwrap();

        let allowed_str = allowed.to_string_lossy().into_owned();
        let other_str = other.to_string_lossy().into_owned();
        let missing_str = missing.to_string_lossy().into_owned();

        assert!(authorize_scoped_path("viewer-1", &allowed_str, Some(&allowed), false, "denied").is_ok());
        assert_eq!(
            authorize_scoped_path("viewer-1", &other_str, Some(&allowed), false, "denied").unwrap_err(),
            "denied"
        );
        assert_eq!(
            authorize_scoped_path("viewer-1", &missing_str, Some(&allowed), false, "denied").unwrap_err(),
            "denied"
        );
        assert!(authorize_scoped_path("main", &other_str, None, true, "denied").is_ok());
        assert_eq!(
            authorize_scoped_path("main", &other_str, Some(&allowed), false, "denied").unwrap_err(),
            "denied"
        );
        assert!(authorize_scoped_path("evil", &allowed_str, Some(&allowed), true, "denied").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: assetProtocol の動的スコープ許可
    // Scenario: 開いた文書・ビューア対象・外部プレビュー出力のファイルと親ディレクトリのみ assetProtocol へ許可する
    // Feature: assetProtocol スコープの最小権限化
    // Scenario: 相対アセット参照を持つマークアップ文書のみ親ディレクトリ許可対象とし、メディア・バイナリ等はファイル単体許可に限定する
    // Given: Markdown/HTML 文書と、動画・画像・PDF・SQLite・アーカイブのファイルパス
    // When: asset_scope_needs_parent_dir を判定する
    // Then: Markdown/HTML/SVG/TXT のみ true、動画・画像・PDF・SQLite・7z 等は false を返す
    #[test]
    fn asset_scope_limits_parent_directory_grant_to_markup_documents() {
        assert!(asset_scope_needs_parent_dir(Path::new("notes.md")));
        assert!(asset_scope_needs_parent_dir(Path::new("index.HTML")));
        assert!(asset_scope_needs_parent_dir(Path::new("diagram.svg")));
        assert!(!asset_scope_needs_parent_dir(Path::new("video.mp4")));
        assert!(!asset_scope_needs_parent_dir(Path::new("photo.png")));
        assert!(!asset_scope_needs_parent_dir(Path::new("manual.pdf")));
        assert!(!asset_scope_needs_parent_dir(Path::new("data.sqlite")));
        assert!(!asset_scope_needs_parent_dir(Path::new("archive.7z")));
    }

    // Feature: assetProtocol スコープの最小権限化
    // Scenario: allow_asset_scope_for_path / allow_asset_scope_for_file は AppHandle 経由で最小権限のスコープを付与する
    // Given: assetProtocol.scope が空配列で起動した Tauri AppHandle
    // When: allow_asset_scope_for_path / allow_asset_scope_for_file に実在パスを渡す
    // Then: マークアップ文書以外はファイル単体のみ許可する（AppHandle 実体が必要なため仕様記述のみ）
    #[test]
    fn allow_asset_scope_for_path_spec() {}

    // Feature: 未認可 UNC パスの事前拒否
    // Scenario: ローカル文書に対する UNC パス要求を canonicalize 前に拒否する
    // Given: ローカルファイルを expected_path とするビューアウィンドウ
    // When: authorize_scoped_path に UNC パスを渡す
    // Then: 拒否エラーを返す
    #[test]
    fn authorize_scoped_path_rejects_unc_when_expected_is_local() {
        let dir = std::env::temp_dir().join(format!("wasabipad_access_unc_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let allowed = dir.join("allowed.html");
        std::fs::write(&allowed, b"<p>ok</p>").unwrap();

        let canonical_allowed = allowed.canonicalize().unwrap();
        assert_eq!(
            authorize_scoped_path("viewer-1", r"\\attacker\share\evil.html", Some(&allowed), false, "denied")
                .unwrap_err(),
            "denied"
        );
        assert_eq!(
            authorize_scoped_path("viewer-1", r"\\attacker\share\evil.html", Some(&canonical_allowed), false, "denied")
                .unwrap_err(),
            "denied"
        );
        assert_eq!(
            authorize_scoped_path("viewer-1", "//attacker/share/evil.html", Some(&allowed), false, "denied")
                .unwrap_err(),
            "denied"
        );

        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\C:\work\index.html")),
            r"C:\work\index.html"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\index.html")),
            r"\\server\share\index.html"
        );

        let _ = std::fs::remove_dir_all(&dir);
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
            validate_preview_cache_directory_against_settings(settings, Some("C:/temp/cache")).unwrap(),
            Some(PathBuf::from("C:/temp/cache"))
        );
        assert!(
            validate_preview_cache_directory_against_settings(settings, Some("C:/Windows")).is_err()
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

        // None / 空白は load_settings を呼ばず既定ルートへフォールバックする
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

        // 設定一致パスは許可
        let configured_cache = resolve_validated_preview_cache_optional(
            Some("D:/cache"),
            || Ok(settings.to_string()),
            || Some(default_dir.clone()),
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            configured_cache.directory(),
            PathBuf::from("D:/cache").join(".wasabipad-preview-cache").as_path()
        );

        // 不一致・空設定・設定読込失敗はすべて Fail-Closed で拒否
        assert_eq!(
            resolve_validated_preview_cache_optional(
                Some("C:/Windows"),
                || Ok(settings.to_string()),
                || Some(default_dir.clone()),
            )
            .err()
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
            .as_deref(),
            Some("プレビューキャッシュ保存先が設定と一致しません")
        );
        assert_eq!(
            resolve_validated_preview_cache_optional(
                Some("D:/cache"),
                || Err("io error".to_string()),
                || Some(default_dir),
            )
            .err()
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
        // 引数不一致は未信頼でも拒否
        assert!(validate_external_preview_adapter_against_settings(
            settings,
            "abc-html",
            "C:/Tools/abc.exe",
            &args,
            ExternalPreviewFormat::Html,
            crate::external_preview_runner::ExternalPreviewOutputMode::File,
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
            crate::external_preview_runner::ExternalPreviewOutputMode::File,
            false,
        )
        .is_ok());
        assert!(validate_external_preview_adapter_against_settings(
            settings,
            "abc-html",
            "C:/Tools/abc.exe",
            &valid_args,
            ExternalPreviewFormat::Html,
            crate::external_preview_runner::ExternalPreviewOutputMode::File,
            true,
        )
        .is_err());
    }

    // Feature: viewer-* ウィンドウのアーカイブアセット読込認可
    // Scenario: viewer-* は自身のアーカイブと許可されたエントリのみ取得でき、別アーカイブ・別エントリ・トラバーサルは拒否される
    // Given: 実在する archive_a.zip と archive_b.zip
    // When: main と viewer-1 から authorize_viewer_archive_asset を呼ぶ
    // Then: main は許可され、viewer-1 は別アーカイブ・未設定・非関連形式の別エントリ・トラバーサルが拒否され、Markdown/Image の関連エントリのみ許可される
    #[test]
    fn authorizes_viewer_archive_asset_by_archive_and_entry_policy() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_access_archive_test_{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let archive_a = dir.join("a.zip");
        let archive_b = dir.join("b.zip");
        std::fs::write(&archive_a, b"a").unwrap();
        std::fs::write(&archive_b, b"b").unwrap();

        let a_str = archive_a.to_string_lossy().into_owned();
        let b_str = archive_b.to_string_lossy().into_owned();

        assert!(authorize_viewer_archive_asset("main", &a_str, "x.png", None, None, false, "denied").is_ok());
        assert!(authorize_viewer_archive_asset("viewer-1", &a_str, "doc.pdf", Some(&archive_a), Some("doc.pdf"), false, "denied").is_ok());
        assert!(authorize_viewer_archive_asset("viewer-1", &b_str, "doc.pdf", Some(&archive_a), Some("doc.pdf"), false, "denied").is_err());
        assert!(authorize_viewer_archive_asset("viewer-1", &a_str, "other.pdf", Some(&archive_a), Some("doc.pdf"), false, "denied").is_err());
        assert!(authorize_viewer_archive_asset("viewer-1", &a_str, "img/bg.png", Some(&archive_a), Some("notes/a.md"), true, "denied").is_ok());
        assert!(authorize_viewer_archive_asset("viewer-1", &a_str, "../secret.txt", Some(&archive_a), Some("notes/a.md"), true, "denied").is_err());
        assert!(authorize_viewer_archive_asset("viewer-1", &a_str, "doc.pdf", Some(&archive_a), None, true, "denied").is_err());

        let _ = std::fs::remove_dir_all(&dir);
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
            crate::external_preview_runner::ExternalPreviewOutputMode::Memory,
            None,
        )
        .is_ok());
        assert!(validate_registered_command_preview_against_settings(
            settings,
            "",
            "open {string}",
            ExternalPreviewFormat::Html,
            crate::external_preview_runner::ExternalPreviewOutputMode::Memory,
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
