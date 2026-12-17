use std::path::PathBuf;
#[cfg(target_os = "windows")]
pub(super) fn spawn_command_line(command: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError};
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
    };

    let mut command_line: Vec<u16> = OsStr::new(command)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut startup_info = unsafe { std::mem::zeroed::<STARTUPINFOW>() };
    startup_info.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut process_info = unsafe { std::mem::zeroed::<PROCESS_INFORMATION>() };
    let created = unsafe {
        CreateProcessW(
            std::ptr::null(),
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            0,
            std::ptr::null(),
            std::ptr::null(),
            &startup_info,
            &mut process_info,
        )
    };
    if created == 0 {
        let error = unsafe { GetLastError() };
        return Err(std::io::Error::from_raw_os_error(error as i32).to_string());
    }

    unsafe {
        let _ = CloseHandle(process_info.hThread);
        let _ = CloseHandle(process_info.hProcess);
    }
    Ok(())
}

#[derive(Debug, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[ts(export)]
pub struct ExternalCommandRequest {
    pub prefix: String,
    pub command: String,
    pub value: String,
    pub value_kind: String,
    pub path: String,
}

fn encode_uri_component_js(value: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(*byte as char);
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

fn one_line_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push(' ');
        } else if ch == '\n' {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

pub(crate) fn expand_registered_template(template: &str, value: &str, value_kind: &str) -> String {
    let mut result = String::with_capacity(template.len());
    let mut rest = template;
    while !rest.is_empty() {
        if value_kind == "string" {
            if let Some(after) = rest.strip_prefix("{string_in_url}") {
                result.push_str(&encode_uri_component_js(value));
                rest = after;
                continue;
            }
            if let Some(after) = rest.strip_prefix("{string_one_line}") {
                result.push_str(&one_line_value(value));
                rest = after;
                continue;
            }
            if let Some(after) = rest.strip_prefix("{copy_string_clipboard}") {
                rest = after;
                continue;
            }
            if let Some(after) = rest.strip_prefix("{string}") {
                result.push_str(value);
                rest = after;
                continue;
            }
        } else if let Some(after) = rest.strip_prefix("{file}") {
            result.push_str(value);
            rest = after;
            continue;
        }
        let step = rest.chars().next().map(char::len_utf8).unwrap_or(1);
        let next_brace = rest[step..].find('{').map(|offset| offset + step);
        let split_at = next_brace.unwrap_or(rest.len());
        result.push_str(&rest[..split_at]);
        rest = &rest[split_at..];
    }
    result
}

use crate::command_security::{
    has_shell_or_script_extension, is_known_shell_or_interpreter_name, split_template_tokens,
};

fn resolve_executable_via_pathext(
    executable: &str,
    path_env: Option<&std::ffi::OsStr>,
    pathext_env: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    let path = std::path::Path::new(executable);
    if path.extension().is_some() {
        return None;
    }
    let pathext_str = pathext_env
        .and_then(|v| v.to_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH");
    let exts: Vec<&str> = pathext_str
        .split(';')
        .map(str::trim)
        .filter(|ext| ext.starts_with('.') && ext.len() > 1)
        .collect();
    if executable.contains('\\') || executable.contains('/') || executable.contains(':') {
        for ext in &exts {
            let candidate = PathBuf::from(format!("{executable}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        return None;
    }
    let path_env = path_env?;
    for dir in std::env::split_paths(path_env) {
        for ext in &exts {
            let candidate = dir.join(format!("{executable}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub(super) fn is_shell_executable_with_env(
    executable: &str,
    path_env: Option<&std::ffi::OsStr>,
    pathext_env: Option<&std::ffi::OsStr>,
) -> bool {
    let normalized = executable.trim().trim_matches('"');
    let file_name = std::path::Path::new(normalized)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(normalized)
        .to_ascii_lowercase();
    if is_known_shell_or_interpreter_name(&file_name) || has_shell_or_script_extension(&file_name) {
        return true;
    }
    if let Some(resolved) = resolve_executable_via_pathext(normalized, path_env, pathext_env) {
        if let Some(resolved_name) = resolved.file_name().and_then(|name| name.to_str()) {
            let resolved_lower = resolved_name.to_ascii_lowercase();
            if is_known_shell_or_interpreter_name(&resolved_lower)
                || has_shell_or_script_extension(&resolved_lower)
            {
                return true;
            }
        }
    }
    false
}

fn is_shell_executable(executable: &str) -> bool {
    is_shell_executable_with_env(
        executable,
        std::env::var_os("PATH").as_deref(),
        std::env::var_os("PATHEXT").as_deref(),
    )
}

pub(super) fn contains_shell_metachar(value: &str) -> bool {
    value.chars().any(|ch| {
        matches!(
            ch,
            '&' | '|'
                | '<'
                | '>'
                | '^'
                | '%'
                | '!'
                | '"'
                | '\''
                | '`'
                | '$'
                | ';'
                | '('
                | ')'
                | '{'
                | '}'
                | '#'
                | '@'
                | '\r'
                | '\n'
                | '\0'
        )
    })
}

fn validate_shell_template_value(
    command: &str,
    value_kind: &str,
    effective_value: &str,
) -> Result<(), String> {
    if value_kind == "string" {
        if command.contains("{string}") && contains_shell_metachar(effective_value) {
            return Err("シェル実行コマンドには安全でない記号を含む文字列を渡せません".to_string());
        }
        if command.contains("{string_one_line}")
            && contains_shell_metachar(&one_line_value(effective_value))
        {
            return Err("シェル実行コマンドには安全でない記号を含む文字列を渡せません".to_string());
        }
        if command.contains("{string_in_url}") && contains_shell_metachar(effective_value) {
            return Err("シェル実行コマンドには安全でない記号を含むURL文字列を渡せません".to_string());
        }
    } else if command.contains("{file}") && contains_shell_metachar(effective_value) {
        return Err("シェル実行コマンドには安全でない記号を含むファイルパスを渡せません".to_string());
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PreparedExternalCommand {
    Direct { executable: String, args: Vec<String> },
    ShellCommandLine(String),
}

pub(super) fn prepare_external_command(request: &ExternalCommandRequest) -> Result<PreparedExternalCommand, String> {
    if request.path.contains('\0') || request.value.contains('\0') {
        return Err("不正な文字が含まれています".to_string());
    }
    let needs_file_path = request.value_kind == "file"
        || request.command.contains("{file}")
        || request.prefix.contains("{file}");
    if needs_file_path && !PathBuf::from(&request.path).is_file() {
        return Err("対象ファイルが見つかりません".to_string());
    }
    let effective_value = if request.value_kind == "file" {
        request.path.as_str()
    } else {
        request.value.as_str()
    };
    let prefix = request.prefix.trim();
    let command = request.command.trim();
    if command.is_empty() {
        return Err("コマンドが空です".to_string());
    }
    let combined_template = if prefix.is_empty() {
        command.to_string()
    } else {
        format!("{prefix} {command}")
    };
    let Some(tokens) = split_template_tokens(&combined_template) else {
        return Err("コマンドテンプレートの引用符が閉じていません".to_string());
    };
    if let Some((first, rest)) = tokens.split_first() {
        let executable = expand_registered_template(first, effective_value, &request.value_kind);
        if !executable.trim().is_empty() && !is_shell_executable(&executable) {
            let mut args = Vec::with_capacity(rest.len());
            for token in rest {
                if request.value_kind == "string" && token == "{copy_string_clipboard}" {
                    continue;
                }
                args.push(expand_registered_template(
                    token,
                    effective_value,
                    &request.value_kind,
                ));
            }
            return Ok(PreparedExternalCommand::Direct { executable, args });
        }
    }
    validate_shell_template_value(&combined_template, &request.value_kind, effective_value)?;
    let expanded_command = expand_registered_template(command, effective_value, &request.value_kind);
    let full = if prefix.is_empty() {
        expanded_command
    } else {
        format!("{prefix} {expanded_command}")
    };
    let trimmed = full.trim();
    if trimmed.is_empty() {
        return Err("コマンドが空です".to_string());
    }
    Ok(PreparedExternalCommand::ShellCommandLine(trimmed.to_string()))
}

#[tauri::command]
pub(crate) fn run_external_command(
    request: ExternalCommandRequest,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_main_window(&window)?;
    #[cfg(target_os = "windows")]
    {
        let settings = wasabipad_core::load_settings().map_err(|error| error.to_string())?;
        crate::access::validate_registered_command_against_settings(
            &settings,
            &request.prefix,
            &request.command,
            &request.value_kind,
        )?;
        match prepare_external_command(&request)? {
            PreparedExternalCommand::Direct { executable, args } => {
                std::process::Command::new(executable)
                    .args(args)
                    .spawn()
                    .map(|_| ())
                    .map_err(|error| error.to_string())
            }
            PreparedExternalCommand::ShellCommandLine(command_line) => {
                spawn_command_line(&command_line)
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = request;
        Err("この機能はWindowsでのみ使用できます".to_string())
    }
}
