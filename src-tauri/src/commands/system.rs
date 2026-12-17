use std::path::PathBuf;

use wasabipad_core::BookmarkNode;

#[cfg(target_os = "windows")]
#[repr(C)]
struct OpenAsInfo {
    file: *const u16,
    class: *const u16,
    flags: u32,
}

#[cfg(target_os = "windows")]
#[link(name = "shell32")]
extern "system" {
    #[link_name = "SHOpenWithDialog"]
    fn sh_open_with_dialog(parent: *mut std::ffi::c_void, info: *const OpenAsInfo) -> i32;
    #[link_name = "ShellExecuteW"]
    fn shell_execute_w(
        hwnd: *mut std::ffi::c_void,
        operation: *const u16,
        file: *const u16,
        parameters: *const u16,
        directory: *const u16,
        show_command: i32,
    ) -> isize;
}

#[cfg(target_os = "windows")]
#[link(name = "shlwapi")]
extern "system" {
    #[link_name = "AssocQueryStringW"]
    fn assoc_query_string_w(
        flags: u32,
        str_kind: i32,
        assoc: *const u16,
        extra: *const u16,
        out_str: *mut u16,
        out_cch: *mut u32,
    ) -> i32;
}

fn explorer_args(path: &str, is_dir: bool) -> Result<Vec<String>, String> {
    let target = PathBuf::from(path);
    if is_dir {
        if !target.is_dir() {
            return Err("対象フォルダが見つかりません".to_string());
        }
        return Ok(vec![path.to_string()]);
    }
    if !target.is_file() {
        return Err("対象ファイルが見つかりません".to_string());
    }
    Ok(vec![format!("/select,{path}")])
}

// サイドバーの「エクスプローラで開く」用。状態を持たないので Doc へは委譲しない。
#[tauri::command]
pub(crate) fn reveal_in_explorer(
    path: String,
    is_dir: bool,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_main_window(&window)?;
    let args = explorer_args(&path, is_dir)?;
    #[cfg(windows)]
    let program = crate::external_preview_runner::system_root_executable("explorer.exe");
    #[cfg(not(windows))]
    let program = PathBuf::from("explorer");
    let mut cmd = std::process::Command::new(program);
    cmd.args(args);
    // explorer は既存ウィンドウへ委譲した場合など正常時でも非0を返すことがあるため終了コードは見ない
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn open_in_other_app(
    path: String,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_main_window(&window)?;
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;

        let target = PathBuf::from(path);
        if !target.is_file() {
            return Err("対象ファイルが見つかりません".to_string());
        }
        let wide: Vec<u16> = target
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let info = OpenAsInfo {
            file: wide.as_ptr(),
            class: std::ptr::null(),
            // 選択したアプリで対象ファイルを開く。既定アプリの変更は要求しない。
            flags: 0x0000_0004,
        };
        let result = unsafe { sh_open_with_dialog(std::ptr::null_mut(), &info) };
        if result >= 0 {
            Ok(())
        } else {
            Err(format!(
                "アプリ選択画面を開けませんでした (HRESULT: 0x{result:08X})"
            ))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Err("この機能はWindowsでのみ使用できます".to_string())
    }
}

#[cfg(target_os = "windows")]
#[derive(Debug, PartialEq, Eq)]
enum BrowserLaunchPlan {
    ShellOpen(String),
    DirectBrowser { target_uri: String },
}

#[cfg(target_os = "windows")]
fn prepare_browser_launch(
    path: &std::path::Path,
    effective_extension: Option<&str>,
) -> Result<BrowserLaunchPlan, String> {
    use std::os::windows::fs::MetadataExt;

    let physical_extension = path.extension().and_then(|value| value.to_str());
    let extension = effective_extension.or(physical_extension);
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return Err("HTMLファイルが見つかりません".to_string());
    };
    let is_reparse = metadata.file_type().is_symlink() || (metadata.file_attributes() & 0x400 != 0);
    if !metadata.is_file() || is_reparse || !is_html_extension(extension) {
        return Err("HTMLファイルが見つかりません".to_string());
    }
    let target_arg = browser_target(path, effective_extension);
    if is_html_extension(physical_extension) {
        Ok(BrowserLaunchPlan::ShellOpen(target_arg))
    } else {
        Ok(BrowserLaunchPlan::DirectBrowser {
            target_uri: target_arg,
        })
    }
}

#[tauri::command]
pub(crate) fn open_in_default_browser(
    path: String,
    effective_extension: Option<String>,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<(), String> {
    crate::access::require_viewer_or_main(&window)?;
    let authorized = crate::access::resolve_authorized_source_path(
        &app,
        window.label(),
        &path,
        false,
        "既定のブラウザで開く権限がありません",
    )?;
    let path = crate::access::strip_windows_verbatim_prefix(&authorized);
    #[cfg(target_os = "windows")]
    {
        let target = PathBuf::from(path);
        match prepare_browser_launch(&target, effective_extension.as_deref())? {
            BrowserLaunchPlan::ShellOpen(target_arg) => shell_execute_open(&target_arg),
            BrowserLaunchPlan::DirectBrowser { target_uri } => {
                let browser_exe = resolve_default_browser_executable()?;
                std::process::Command::new(browser_exe)
                    .arg(&target_uri)
                    .spawn()
                    .map(|_| ())
                    .map_err(|error| format!("既定のブラウザを起動できませんでした: {error}"))
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (path, effective_extension);
        Err("この機能はWindowsでのみ使用できます".to_string())
    }
}

#[cfg(target_os = "windows")]
fn query_associated_executable(assoc: &str) -> Option<PathBuf> {
    const ASSOCF_NONE: u32 = 0;
    const ASSOCSTR_EXECUTABLE: i32 = 2;

    let assoc_wide: Vec<u16> = assoc.encode_utf16().chain(std::iter::once(0)).collect();
    let open_wide: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
    let mut cch: u32 = 0;
    let _ = unsafe {
        assoc_query_string_w(
            ASSOCF_NONE,
            ASSOCSTR_EXECUTABLE,
            assoc_wide.as_ptr(),
            open_wide.as_ptr(),
            std::ptr::null_mut(),
            &mut cch,
        )
    };
    if cch <= 1 || cch > 32768 {
        return None;
    }
    let mut buf = vec![0u16; cch as usize];
    let hr = unsafe {
        assoc_query_string_w(
            ASSOCF_NONE,
            ASSOCSTR_EXECUTABLE,
            assoc_wide.as_ptr(),
            open_wide.as_ptr(),
            buf.as_mut_ptr(),
            &mut cch,
        )
    };
    if hr < 0 {
        return None;
    }
    let end = buf.iter().position(|&ch| ch == 0).unwrap_or(buf.len());
    let path = PathBuf::from(String::from_utf16_lossy(&buf[..end]));
    path.is_file().then_some(path)
}

#[cfg(target_os = "windows")]
fn resolve_default_browser_executable() -> Result<PathBuf, String> {
    query_associated_executable("https")
        .or_else(|| query_associated_executable("http"))
        .or_else(|| query_associated_executable(".htm"))
        .or_else(|| query_associated_executable(".html"))
        .ok_or_else(|| "既定のブラウザが見つかりません".to_string())
}

#[cfg(target_os = "windows")]
fn is_html_extension(extension: Option<&str>) -> bool {
    matches!(
        extension.map(str::to_ascii_lowercase).as_deref(),
        Some("html" | "htm")
    )
}

#[cfg(target_os = "windows")]
fn browser_target(path: &std::path::Path, effective_extension: Option<&str>) -> String {
    let physical_extension = path
        .extension()
        .and_then(|value| value.to_str());
    if is_html_extension(effective_extension) && !is_html_extension(physical_extension) {
        file_uri_for_path(path)
    } else {
        path.to_string_lossy().into_owned()
    }
}

#[cfg(target_os = "windows")]
fn file_uri_for_path(path: &std::path::Path) -> String {
    use std::fmt::Write as _;

    let path = path.to_string_lossy().replace('\\', "/");
    let (prefix, uri_path) = if path.starts_with("//") {
        ("file://", path.trim_start_matches('/').to_string())
    } else if path.starts_with('/') {
        ("file://", path)
    } else {
        ("file://", format!("/{path}"))
    };
    let mut encoded = String::with_capacity(uri_path.len());
    for byte in uri_path.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/' | b':') {
            encoded.push(*byte as char);
        } else {
            let _ = write!(&mut encoded, "%{byte:02X}");
        }
    }
    format!("{prefix}{encoded}")
}

pub(crate) fn is_external_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        && !rest.is_empty()
}

fn open_external_url_with<F>(url: String, open: F) -> Result<(), String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    let trimmed = url.trim();
    if !is_external_url(trimmed) {
        return Err("HTTPまたはHTTPSのURLではありません".to_string());
    }
    open(trimmed)
}

#[cfg(target_os = "windows")]
fn shell_execute_open(target: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;

    let operation: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
    let wide: Vec<u16> = std::ffi::OsStr::new(target)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let result = unsafe {
        shell_execute_w(
            std::ptr::null_mut(),
            operation.as_ptr(),
            wide.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if result > 32 {
        Ok(())
    } else {
        Err(format!(
            "既定のブラウザで開けませんでした (SE_ERR: {result})"
        ))
    }
}

#[tauri::command]
pub(crate) fn open_external_url(
    url: String,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_viewer_or_main(&window)?;
    open_external_url_with(url, |trimmed| {
        #[cfg(target_os = "windows")]
        {
            shell_execute_open(trimmed)
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = trimmed;
            Err("この機能はWindowsでのみ使用できます".to_string())
        }
    })
}

#[cfg(target_os = "windows")]
fn spawn_command_line(command: &str) -> Result<(), String> {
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

fn split_template_tokens(template: &str) -> Option<Vec<String>> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut started = false;
    let chars: Vec<char> = template.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if in_quotes {
            if ch == '"' {
                if chars.get(i + 1) == Some(&'"') {
                    current.push('"');
                    i += 2;
                    continue;
                }
                in_quotes = false;
            } else {
                current.push(ch);
            }
            started = true;
            i += 1;
            continue;
        }
        if ch == '"' {
            in_quotes = true;
            started = true;
        } else if ch.is_whitespace() {
            if started {
                tokens.push(std::mem::take(&mut current));
                started = false;
            }
        } else {
            current.push(ch);
            started = true;
        }
        i += 1;
    }
    if in_quotes {
        return None;
    }
    if started {
        tokens.push(current);
    }
    Some(tokens)
}

fn has_shell_or_script_extension(name_lower: &str) -> bool {
    [
        ".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".hta", ".sh",
    ]
    .iter()
    .any(|ext| name_lower.ends_with(ext))
}

fn is_known_shell_or_interpreter_name(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "cmd"
            | "cmd.exe"
            | "powershell"
            | "powershell.exe"
            | "pwsh"
            | "pwsh.exe"
            | "bash"
            | "bash.exe"
            | "sh"
            | "sh.exe"
            | "wsl"
            | "wsl.exe"
            | "wt"
            | "wt.exe"
            | "conhost"
            | "conhost.exe"
            | "wscript"
            | "wscript.exe"
            | "cscript"
            | "cscript.exe"
            | "mshta"
            | "mshta.exe"
            | "python"
            | "python.exe"
            | "python3"
            | "python3.exe"
            | "py"
            | "py.exe"
            | "node"
            | "node.exe"
            | "ruby"
            | "ruby.exe"
            | "perl"
            | "perl.exe"
            | "php"
            | "php.exe"
    )
}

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

fn is_shell_executable_with_env(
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

fn contains_shell_metachar(value: &str) -> bool {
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
enum PreparedExternalCommand {
    Direct { executable: String, args: Vec<String> },
    ShellCommandLine(String),
}

fn prepare_external_command(request: &ExternalCommandRequest) -> Result<PreparedExternalCommand, String> {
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

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use std::fs;

    // Feature: Explorer引数の生成
    // Scenario: 空白を含むファイルを選択する
    // Given: 空白を含む実ファイルが存在する
    // When: ファイル用のExplorer引数を生成する
    // Then: /select,と実ファイルパスが1引数になる
    #[test]
    fn builds_one_select_argument_for_a_file_with_spaces() {
        let root = std::env::temp_dir().join(format!("wasabipad_explorer_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let file = root.join("memo with space.txt");
        fs::write(&file, "memo").unwrap();

        let args = super::explorer_args(&file.to_string_lossy(), false).unwrap();

        assert_eq!(args, vec![format!("/select,{}", file.to_string_lossy())]);
        fs::remove_dir_all(root).unwrap();
    }

    // Feature: Explorer引数の生成
    // Scenario: フォルダを開く
    // Given: 実フォルダが存在する
    // When: フォルダ用のExplorer引数を生成する
    // Then: フォルダパスだけを1引数として返す
    #[test]
    fn builds_a_directory_argument_for_a_folder() {
        let root = std::env::temp_dir().join(format!("wasabipad_explorer_dir_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let args = super::explorer_args(&root.to_string_lossy(), true).unwrap();

        assert_eq!(args, vec![root.to_string_lossy().to_string()]);
        fs::remove_dir_all(root).unwrap();
    }

    // Feature: Explorer引数の生成
    // Scenario: 存在しない対象を指定する
    // Given: ファイルもフォルダも存在しないパスがある
    // When: Explorer引数を生成する
    // Then: フォールバック起動せずエラーを返す
    #[test]
    fn rejects_a_missing_explorer_target() {
        let path = std::env::temp_dir()
            .join(format!("wasabipad_missing_explorer_{}", std::process::id()))
            .to_string_lossy()
            .to_string();

        assert!(super::explorer_args(&path, false).is_err());
        assert!(super::explorer_args(&path, true).is_err());
    }

    // Feature: 登録コマンドの外部実行
    // Scenario: 完成したコマンドラインをそのまま起動する
    // Given: すぐ終了するcmd.exeコマンドがある
    // When: 登録コマンドの実行処理を呼ぶ
    // Then: シェルを追加せずに起動できる
    #[test]
    fn runs_the_complete_command_line_without_adding_a_shell() {
        super::spawn_command_line("cmd.exe /D /C exit 0").unwrap();
    }

    // Feature: Markdown外部URLの既定ブラウザ起動
    // Scenario: HTTP/HTTPSだけを外部URLとして受け付ける
    // Given: HTTP、HTTPS、mailto、javascript、プロトコル相対URLがある
    // When: 外部URLの許可判定を行う
    // Then: HTTP/HTTPSだけがtrueになる
    #[test]
    fn accepts_only_http_and_https_external_urls() {
        assert!(super::is_external_url("https://zenn.dev/article?lang=ja#top"));
        assert!(super::is_external_url("HTTP://example.com/manual"));
        assert!(!super::is_external_url("mailto:user@example.com"));
        assert!(!super::is_external_url("javascript:alert(1)"));
        assert!(!super::is_external_url("//example.com/manual"));
    }

    // Feature: Markdown外部URLの既定ブラウザ起動
    // Scenario: HTTP/HTTPS以外を起動しない
    // Given: mailto URLが指定される
    // When: 外部URL起動を要求する
    // Then: ブラウザ起動前にエラーを返す
    #[test]
    fn rejects_non_web_urls_before_opening_browser() {
        assert_eq!(
            super::open_external_url_with("mailto:user@example.com".to_string(), |_| Ok(()))
                .unwrap_err(),
            "HTTPまたはHTTPSのURLではありません",
        );
    }

    // Feature: Markdown外部URLの既定ブラウザ起動
    // Scenario: 有効なURLを既定ブラウザ起動へ渡す
    // Given: 前後に空白のあるHTTPS URLが指定される
    // When: 外部URL起動を要求する
    // Then: 空白を除いた完全なURLがブラウザ起動処理へ渡される
    #[test]
    fn passes_a_valid_external_url_to_the_browser_opener() {
        let mut opened = None;
        super::open_external_url_with(
            "  https://example.com/manual?lang=ja#top  ".to_string(),
            |url| {
                opened = Some(url.to_string());
                Ok(())
            },
        )
        .unwrap();

        assert_eq!(opened.as_deref(), Some("https://example.com/manual?lang=ja#top"));
    }

    // Feature: 形式指定したHTMLの既定ブラウザ起動
    // Scenario: 実拡張子がHTMLでないファイルをHTMLとして開く
    // Given: 空白と`#`を含む実ファイルパスがある
    // When: 有効拡張子をhtmlにしてブラウザ起動先を作る
    // Then: 実パスをfile URIへ変換し、Windowsの拡張子関連付けに依存しない
    #[test]
    fn uses_a_file_uri_for_html_with_a_different_physical_extension() {
        let path = std::path::Path::new(r"C:\work\memo #1.bin");

        assert_eq!(
            super::browser_target(path, Some("html")),
            "file:///C:/work/memo%20%231.bin"
        );
    }

    // Feature: 形式指定したHTMLの既定ブラウザ起動
    // Scenario: UNC上の実ファイルをHTMLとして開く
    // Given: UNC共有上に空白と`#`を含む実ファイルパスがある
    // When: 有効拡張子をhtmlにしてブラウザ起動先を作る
    // Then: UNCホストをfile URIのauthorityとして保持する
    #[test]
    fn uses_a_unc_authority_for_html_with_a_different_physical_extension() {
        let path = std::path::Path::new(r"\\server\share\memo #1.bin");

        assert_eq!(
            super::browser_target(path, Some("html")),
            "file://server/share/memo%20%231.bin"
        );
    }

    // Feature: 通常HTMLの既定ブラウザ起動
    // Scenario: 実拡張子がHTMLのファイルを開く
    // Given: `.html`の実ファイルパスがある
    // When: ブラウザ起動先を作る
    // Then: 実パスをそのままWindowsへ渡す
    #[test]
    fn keeps_the_physical_path_for_a_genuine_html_file() {
        let path = std::path::Path::new(r"C:\work\index.html");

        assert_eq!(super::browser_target(path, None), r"C:\work\index.html");
    }

    // Feature: 登録コマンドの安全な引数展開と二重置換防止
    // Scenario: 非シェル実行ファイルへ空白と引用符を含むパスを渡す・二重置換候補を含む文字列を渡す
    // Given: 実在ファイルと非シェルコマンド・文字列コマンド
    // When: prepare_external_command / expand_registered_template を呼ぶ
    // Then: 非シェルは実行ファイルと引数配列へ安全分離し、文字列プレースホルダは単一パスで展開する
    #[test]
    fn prepares_direct_args_safely_and_avoids_double_expansion() {
        let root = std::env::temp_dir().join(format!("wasabipad_extcmd_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let file = root.join("note with space & test.txt");
        fs::write(&file, "hello").unwrap();

        let prepared = super::prepare_external_command(&super::ExternalCommandRequest {
            prefix: String::new(),
            command: r#""C:\Program Files\App\tool.exe" --open {file}"#.into(),
            value: file.to_string_lossy().into_owned(),
            value_kind: "file".into(),
            path: file.to_string_lossy().into_owned(),
        })
        .unwrap();
        assert_eq!(
            prepared,
            super::PreparedExternalCommand::Direct {
                executable: r"C:\Program Files\App\tool.exe".into(),
                args: vec!["--open".into(), file.to_string_lossy().into_owned()],
            }
        );

        let expanded = super::expand_registered_template(
            "open {string_one_line} {string}",
            "a\n{string}",
            "string",
        );
        assert_eq!(expanded, "open a {string} a\n{string}");
        let _ = fs::remove_dir_all(&root);
    }

    // Feature: シェル経由の外部コマンド実行インジェクション防御
    // Scenario: ShellCommandLine 経路でメタ文字を含むパス・文字列や未閉じ引用符を拒否する
    // Given: cmd.exe を経由するコマンドテンプレートと、メタ文字を含むファイル名・文字列
    // When: prepare_external_command を呼ぶ
    // Then: 安全な入力のみ ShellCommandLine を返し、メタ文字や未閉じ引用符はエラーになる
    #[test]
    fn rejects_shell_metacharacters_in_shell_command_line_and_allows_safe_values() {
        let root = std::env::temp_dir().join(format!("wasabipad_shell_guard_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let safe_file = root.join("safe-note.txt");
        let unsafe_file = root.join("bad & calc.txt");
        fs::write(&safe_file, "ok").unwrap();
        fs::write(&unsafe_file, "bad").unwrap();

        let safe_path = safe_file.to_string_lossy().into_owned();
        let unsafe_path = unsafe_file.to_string_lossy().into_owned();

        assert!(super::prepare_external_command(&super::ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "echo {file}".into(),
            value: safe_path.clone(),
            value_kind: "file".into(),
            path: safe_path.clone(),
        })
        .is_ok());

        assert!(super::prepare_external_command(&super::ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "echo {file}".into(),
            value: unsafe_path.clone(),
            value_kind: "file".into(),
            path: unsafe_path,
        })
        .is_err());

        assert!(super::prepare_external_command(&super::ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "echo {string}".into(),
            value: "hello & calc.exe".into(),
            value_kind: "string".into(),
            path: safe_path.clone(),
        })
        .is_err());

        assert!(super::prepare_external_command(&super::ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "echo {string_one_line}".into(),
            value: "line1\nline2 | whoami".into(),
            value_kind: "string".into(),
            path: safe_path.clone(),
        })
        .is_err());

        assert!(super::prepare_external_command(&super::ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "start \"\" https://example.com/?q={string_in_url}".into(),
            value: "hello world".into(),
            value_kind: "string".into(),
            path: safe_path.clone(),
        })
        .is_ok());

        assert!(super::prepare_external_command(&super::ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "start \"\" https://example.com/?q={string_in_url}".into(),
            value: "hello & (calc)".into(),
            value_kind: "string".into(),
            path: safe_path.clone(),
        })
        .is_err());

        assert!(super::prepare_external_command(&super::ExternalCommandRequest {
            prefix: String::new(),
            command: r#""unclosed {file}"#.into(),
            value: safe_path.clone(),
            value_kind: "file".into(),
            path: safe_path,
        })
        .is_err());

        let _ = fs::remove_dir_all(&root);
    }

    // Feature: 非HTML実拡張子ファイルの既定ブラウザ起動計画 (C-5)
    // Scenario: .bat ファイルを effective_extension="html" でブラウザ起動する
    // Given: 実在する .bat ファイルと .html ファイル
    // When: prepare_browser_launch を呼ぶ
    // Then: .bat は ShellExecuteW ではなく DirectBrowser (ブラウザ実行ファイル直接起動) になり、effective_extension 無しでは拒否される
    #[test]
    fn non_html_physical_extension_uses_direct_browser_launch_instead_of_shell_open() {
        let root = std::env::temp_dir().join(format!("wasabipad_browser_plan_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let bat = root.join("payload.bat");
        let html = root.join("index.html");
        fs::write(&bat, "@echo off\r\ncalc.exe\r\n").unwrap();
        fs::write(&html, "<h1>hi</h1>").unwrap();

        assert!(super::prepare_browser_launch(&bat, None).is_err());
        let bat_plan = super::prepare_browser_launch(&bat, Some("html")).unwrap();
        assert!(matches!(
            bat_plan,
            super::BrowserLaunchPlan::DirectBrowser { ref target_uri }
                if target_uri.starts_with("file:///") && target_uri.ends_with("/payload.bat")
        ));

        let html_plan = super::prepare_browser_launch(&html, None).unwrap();
        assert_eq!(
            html_plan,
            super::BrowserLaunchPlan::ShellOpen(html.to_string_lossy().into_owned())
        );
        let _ = fs::remove_dir_all(&root);
    }

    // Feature: 登録コマンドのシェル判定・PATHEXT解決・拡張メタ文字検証
    // Scenario: PATHEXT で .cmd に解決される拡張子なしコマンドをシェル扱いし、.exe 優先時は非シェル扱いする
    // Given: 一時ディレクトリに wrap.cmd と dual.exe + dual.cmd を配置し PATH と PATHEXT を指定する
    // When: is_shell_executable_with_env をそれぞれ呼ぶ
    // Then: wrap は true、dual は .exe が先に一致するため false になる
    #[test]
    fn detects_pathext_batch_wrappers_and_interpreters_as_shell() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_pathext_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("wrap.cmd"), "@echo off\r\n").unwrap();
        fs::write(root.join("dual.exe"), b"MZ").unwrap();
        fs::write(root.join("dual.cmd"), "@echo off\r\n").unwrap();

        let path_env = root.as_os_str();
        let pathext = std::ffi::OsStr::new(".EXE;.CMD;.BAT");
        assert!(super::is_shell_executable_with_env("wrap", Some(path_env), Some(pathext)));
        assert!(!super::is_shell_executable_with_env("dual", Some(path_env), Some(pathext)));
        assert!(super::is_shell_executable_with_env("wscript.exe", None, None));
        assert!(super::is_shell_executable_with_env("python.exe", None, None));
        assert!(super::is_shell_executable_with_env("run.ps1", None, None));

        for meta in ["(foo)", "{bar}", "#comment", "@var"] {
            assert!(
                super::contains_shell_metachar(meta),
                "expected metachar detection for {meta}"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }
}

#[tauri::command]
pub(crate) fn load_bookmarks(window: tauri::WebviewWindow) -> Result<Vec<BookmarkNode>, String> {
    crate::access::require_main_window(&window)?;
    wasabipad_core::load_bookmarks().map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn save_bookmarks(
    nodes: Vec<BookmarkNode>,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_main_window(&window)?;
    wasabipad_core::save_bookmarks(&nodes).map_err(|e| e.to_string())
}

// 設定値はJSONとして扱い、キー単位で更新して別プロセスの変更を巻き戻さない。
#[tauri::command]
pub(crate) fn load_settings(window: tauri::WebviewWindow) -> Result<String, String> {
    crate::access::require_viewer_or_main(&window)?;
    wasabipad_core::load_settings().map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn update_setting(
    key: String,
    value_json: String,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_setting_update_allowed(&window, &key)?;
    wasabipad_core::update_setting(&key, &value_json).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn path_is_directory(path: String, window: tauri::WebviewWindow) -> bool {
    if crate::access::require_main_window(&window).is_err() {
        return false;
    }
    PathBuf::from(path).is_dir()
}

#[tauri::command]
pub(crate) fn next_memo_path(
    directory: String,
    stem: String,
    extension: String,
    window: tauri::WebviewWindow,
) -> Result<String, String> {
    crate::access::require_main_window(&window)?;
    wasabipad_core::next_available_path(&PathBuf::from(directory), &stem, &extension)
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn launch_new_instance(
    request: crate::instance::WindowRequest,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::access::require_main_window(&window)?;
    crate::instance::launch_new_instance(request)
}

#[tauri::command]
pub(crate) fn initial_window_request(
    window: tauri::WebviewWindow,
) -> Result<crate::instance::WindowRequest, String> {
    crate::access::require_main_window(&window)?;
    crate::instance::initial_window_request()
}

#[tauri::command]
pub(crate) fn take_pending_window_requests(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::instance::InstanceServer>,
) -> Vec<crate::instance::WindowRequest> {
    if crate::access::require_main_window(&window).is_err() {
        return Vec::new();
    }
    crate::instance::take_pending_window_requests(&state)
}
