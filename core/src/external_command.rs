use std::path::PathBuf;

use crate::command_security::{is_disallowed_shell_executable_with_env, split_template_tokens};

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

fn trim_trailing_newlines(value: &str) -> &str {
    value.trim_end_matches(['\r', '\n'])
}

pub fn expand_registered_template(template: &str, value: &str, value_kind: &str) -> String {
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
                result.push_str(trim_trailing_newlines(value));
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

pub(crate) fn is_shell_executable_with_env(
    executable: &str,
    path_env: Option<&std::ffi::OsStr>,
    pathext_env: Option<&std::ffi::OsStr>,
) -> bool {
    is_disallowed_shell_executable_with_env(executable, true, path_env, pathext_env)
}

fn is_shell_executable(executable: &str) -> bool {
    is_shell_executable_with_env(
        executable,
        std::env::var_os("PATH").as_deref(),
        std::env::var_os("PATHEXT").as_deref(),
    )
}

fn is_shell_metachar(ch: char) -> bool {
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
}

#[cfg(test)]
pub(crate) fn contains_shell_metachar(value: &str) -> bool {
    value.chars().any(is_shell_metachar)
}

fn shell_metachar_error(subject: &str, value: &str) -> Option<String> {
    if value.chars().any(|ch| ch == '\r' || ch == '\n') {
        return Some(format!(
            "シェル実行コマンドには改行を含む{subject}を渡せません"
        ));
    }
    let mut found: Vec<char> = Vec::new();
    for ch in value.chars() {
        if is_shell_metachar(ch) && !found.contains(&ch) {
            found.push(ch);
        }
    }
    if found.is_empty() {
        return None;
    }
    let symbols: String = found
        .into_iter()
        .map(|ch| {
            if ch == '\0' {
                "\\0".to_string()
            } else {
                ch.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!(
        "シェル実行コマンドには安全でない記号（{symbols}）を含む{subject}を渡せません"
    ))
}

fn validate_shell_template_value(
    command: &str,
    value_kind: &str,
    effective_value: &str,
) -> Result<(), String> {
    if value_kind == "string" {
        if command.contains("{string}") {
            if let Some(err) =
                shell_metachar_error("文字列", trim_trailing_newlines(effective_value))
            {
                return Err(err);
            }
        }
        if command.contains("{string_one_line}") {
            if let Some(err) = shell_metachar_error("文字列", &one_line_value(effective_value)) {
                return Err(err);
            }
        }
        if command.contains("{string_in_url}") {
            if let Some(err) = shell_metachar_error("URL文字列", effective_value) {
                return Err(err);
            }
        }
    } else if command.contains("{file}") {
        if let Some(err) = shell_metachar_error("ファイルパス", effective_value) {
            return Err(err);
        }
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub enum PreparedExternalCommand {
    Direct {
        executable: String,
        args: Vec<String>,
    },
    ShellCommandLine(String),
}

pub fn prepare_external_command(
    request: &ExternalCommandRequest,
) -> Result<PreparedExternalCommand, String> {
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
    let expanded =
        expand_registered_template(&combined_template, effective_value, &request.value_kind);
    let trimmed = expanded.trim();
    if trimmed.is_empty() {
        return Err("コマンドが空です".to_string());
    }
    Ok(PreparedExternalCommand::ShellCommandLine(
        trimmed.to_string(),
    ))
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    use std::fs;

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

        let prepared = prepare_external_command(&ExternalCommandRequest {
            prefix: String::new(),
            command: r#""C:\Program Files\App\tool.exe" --open {file}"#.into(),
            value: file.to_string_lossy().into_owned(),
            value_kind: "file".into(),
            path: file.to_string_lossy().into_owned(),
        })
        .unwrap();
        assert_eq!(
            prepared,
            PreparedExternalCommand::Direct {
                executable: r"C:\Program Files\App\tool.exe".into(),
                args: vec!["--open".into(), file.to_string_lossy().into_owned()],
            }
        );

        let expanded =
            expand_registered_template("open {string_one_line} {string}", "a\n{string}", "string");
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
        let root =
            std::env::temp_dir().join(format!("wasabipad_shell_guard_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let safe_file = root.join("safe-note.txt");
        let unsafe_file = root.join("bad & calc.txt");
        fs::write(&safe_file, "ok").unwrap();
        fs::write(&unsafe_file, "bad").unwrap();

        let safe_path = safe_file.to_string_lossy().into_owned();
        let unsafe_path = unsafe_file.to_string_lossy().into_owned();

        assert!(prepare_external_command(&ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "echo {file}".into(),
            value: safe_path.clone(),
            value_kind: "file".into(),
            path: safe_path.clone(),
        })
        .is_ok());

        assert!(prepare_external_command(&ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "echo {file}".into(),
            value: unsafe_path.clone(),
            value_kind: "file".into(),
            path: unsafe_path,
        })
        .is_err());

        assert!(prepare_external_command(&ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "echo {string}".into(),
            value: "hello & calc.exe".into(),
            value_kind: "string".into(),
            path: safe_path.clone(),
        })
        .is_err());

        assert!(prepare_external_command(&ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "echo {string_one_line}".into(),
            value: "line1\nline2 | whoami".into(),
            value_kind: "string".into(),
            path: safe_path.clone(),
        })
        .is_err());

        assert!(prepare_external_command(&ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "start \"\" https://example.com/?q={string_in_url}".into(),
            value: "hello world".into(),
            value_kind: "string".into(),
            path: safe_path.clone(),
        })
        .is_ok());

        assert!(prepare_external_command(&ExternalCommandRequest {
            prefix: "cmd.exe /D /C".into(),
            command: "start \"\" https://example.com/?q={string_in_url}".into(),
            value: "hello & (calc)".into(),
            value_kind: "string".into(),
            path: safe_path.clone(),
        })
        .is_err());

        assert!(prepare_external_command(&ExternalCommandRequest {
            prefix: String::new(),
            command: r#""unclosed {file}"#.into(),
            value: safe_path.clone(),
            value_kind: "file".into(),
            path: safe_path,
        })
        .is_err());

        let _ = fs::remove_dir_all(&root);
    }

    // Feature: 登録コマンドのシェル判定・PATHEXT解決・拡張メタ文字検証
    // Scenario: PATHEXT で .cmd に解決される拡張子なしコマンドをシェル扱いし、.exe 優先時は非シェル扱いする
    // Given: 一時ディレクトリに wrap.cmd と dual.exe + dual.cmd を配置し PATH と PATHEXT を指定する
    // When: is_shell_executable_with_env をそれぞれ呼ぶ
    // Then: wrap は true、dual は .exe が先に一致するため false になる
    #[test]
    fn detects_pathext_batch_wrappers_and_interpreters_as_shell() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_pathext_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("wrap.cmd"), "@echo off\r\n").unwrap();
        fs::write(root.join("dual.exe"), b"MZ").unwrap();
        fs::write(root.join("dual.cmd"), "@echo off\r\n").unwrap();

        let path_env = root.as_os_str();
        let pathext = std::ffi::OsStr::new(".EXE;.CMD;.BAT");
        assert!(is_shell_executable_with_env(
            "wrap",
            Some(path_env),
            Some(pathext)
        ));
        assert!(!is_shell_executable_with_env(
            "dual",
            Some(path_env),
            Some(pathext)
        ));
        assert!(is_shell_executable_with_env("wscript.exe", None, None));
        assert!(is_shell_executable_with_env("python.exe", None, None));
        assert!(is_shell_executable_with_env("run.ps1", None, None));
        assert!(is_shell_executable_with_env("cmd.exe.", None, None));
        assert!(is_shell_executable_with_env("python.exe. ", None, None));
        assert!(is_shell_executable_with_env("run.bat..", None, None));
        assert!(is_shell_executable_with_env(
            "wrap.",
            Some(path_env),
            Some(pathext)
        ));

        for meta in ["(foo)", "{bar}", "#comment", "@var"] {
            assert!(
                contains_shell_metachar(meta),
                "expected metachar detection for {meta}"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    // Feature: 登録コマンドの{string}末尾改行除去とシェル拒否エラーの原因明示
    // Scenario: 末尾改行付きパスは許可して除去し、途中改行や禁止記号は原因別にエラーを返す
    // Given: powershell "{string}" および powershell {string} のテンプレート
    // When: 末尾改行付きパス・途中改行付き文字列・禁止記号付き文字列で prepare_external_command を呼ぶ
    // Then: 末尾改行付きは除去されて通過し、途中改行は「改行」、禁止記号は該当記号を含むエラーを返す
    #[test]
    fn trims_trailing_newlines_for_string_and_reports_specific_shell_error() {
        let prepared = prepare_external_command(&ExternalCommandRequest {
            prefix: String::new(),
            command: r#"powershell "{string}""#.into(),
            value: "C:\\Work\\scripts\\release.ps1\r\n".into(),
            value_kind: "string".into(),
            path: String::new(),
        })
        .unwrap();
        assert_eq!(
            prepared,
            PreparedExternalCommand::ShellCommandLine(
                r#"powershell "C:\Work\scripts\release.ps1""#.into()
            )
        );

        let nl_err = prepare_external_command(&ExternalCommandRequest {
            prefix: String::new(),
            command: "powershell {string}".into(),
            value: "line1\nline2".into(),
            value_kind: "string".into(),
            path: String::new(),
        })
        .unwrap_err();
        assert_eq!(nl_err, "シェル実行コマンドには改行を含む文字列を渡せません");

        let sym_err = prepare_external_command(&ExternalCommandRequest {
            prefix: String::new(),
            command: "powershell {string}".into(),
            value: "a & b; & c".into(),
            value_kind: "string".into(),
            path: String::new(),
        })
        .unwrap_err();
        assert!(
            sym_err.contains('&') && sym_err.contains(';') && sym_err.contains("安全でない記号"),
            "unexpected error message: {sym_err}"
        );
    }

    // Feature: ShellCommandLine 経路での prefix プレースホルダ展開
    // Scenario: prefix に {file} または {string} を含むシェル実行コマンドで prefix 側も展開される
    // Given: prefix に {string} や {file} を含む cmd.exe コマンドテンプレート
    // When: prepare_external_command を呼ぶ
    // Then: prefix と command の両方のプレースホルダが展開された ShellCommandLine が返る
    #[test]
    fn expands_placeholders_in_prefix_for_shell_command_line() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_prefix_expand_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let file = root.join("target.txt");
        fs::write(&file, "ok").unwrap();
        let file_path = file.to_string_lossy().into_owned();

        let prepared_str = prepare_external_command(&ExternalCommandRequest {
            prefix: "cmd.exe /D /C title {string} &&".into(),
            command: "echo {string}".into(),
            value: "hello".into(),
            value_kind: "string".into(),
            path: String::new(),
        })
        .unwrap();
        assert_eq!(
            prepared_str,
            PreparedExternalCommand::ShellCommandLine(
                "cmd.exe /D /C title hello && echo hello".into()
            )
        );

        let prepared_file = prepare_external_command(&ExternalCommandRequest {
            prefix: "cmd.exe /D /C rem {file} &&".into(),
            command: "type {file}".into(),
            value: file_path.clone(),
            value_kind: "file".into(),
            path: file_path.clone(),
        })
        .unwrap();
        assert_eq!(
            prepared_file,
            PreparedExternalCommand::ShellCommandLine(format!(
                "cmd.exe /D /C rem {file_path} && type {file_path}"
            ))
        );

        let _ = fs::remove_dir_all(&root);
    }
}
