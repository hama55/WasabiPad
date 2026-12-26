use std::ffi::OsStr;
use std::path::{Path, PathBuf};

pub(crate) const DISALLOWED_SHELL_EXECUTABLES: &[&str] = &[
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

pub(crate) const DISALLOWED_INTERPRETER_EXECUTABLES: &[&str] = &[
    "python",
    "python.exe",
    "python3",
    "python3.exe",
    "py",
    "py.exe",
    "node",
    "node.exe",
    "ruby",
    "ruby.exe",
    "perl",
    "perl.exe",
    "php",
    "php.exe",
];

pub(crate) const DISALLOWED_SCRIPT_EXTENSIONS: &[&str] = &[
    ".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".hta", ".sh",
];

pub(crate) fn has_shell_or_script_extension(name_lower: &str) -> bool {
    DISALLOWED_SCRIPT_EXTENSIONS
        .iter()
        .any(|ext| name_lower.ends_with(ext))
}

pub(crate) fn is_known_shell_name(name_lower: &str) -> bool {
    DISALLOWED_SHELL_EXECUTABLES.contains(&name_lower)
}

pub(crate) fn is_known_shell_or_interpreter_name(name_lower: &str) -> bool {
    is_known_shell_name(name_lower) || DISALLOWED_INTERPRETER_EXECUTABLES.contains(&name_lower)
}

fn normalized_file_name_lower(executable: &str) -> String {
    let normalized = executable.trim().trim_matches('"');
    Path::new(normalized)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(normalized)
        .trim_end_matches(['.', ' '])
        .to_ascii_lowercase()
}

fn matches_disallowed_name(name_lower: &str, include_interpreters: bool) -> bool {
    let known = if include_interpreters {
        is_known_shell_or_interpreter_name(name_lower)
    } else {
        is_known_shell_name(name_lower)
    };
    known || has_shell_or_script_extension(name_lower)
}

fn resolve_executable_via_pathext(
    executable: &str,
    path_env: Option<&OsStr>,
    pathext_env: Option<&OsStr>,
) -> Option<PathBuf> {
    let normalized = executable
        .trim()
        .trim_matches('"')
        .trim_end_matches(['.', ' ']);
    if normalized.is_empty() {
        return None;
    }
    let path = Path::new(normalized);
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
    if normalized.contains('\\') || normalized.contains('/') || normalized.contains(':') {
        for ext in &exts {
            let candidate = PathBuf::from(format!("{normalized}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        return None;
    }
    let path_env = path_env?;
    for dir in std::env::split_paths(path_env) {
        for ext in &exts {
            let candidate = dir.join(format!("{normalized}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub(crate) fn is_disallowed_shell_executable_with_env(
    executable: &str,
    include_interpreters: bool,
    path_env: Option<&OsStr>,
    pathext_env: Option<&OsStr>,
) -> bool {
    let file_name = normalized_file_name_lower(executable);
    if matches_disallowed_name(&file_name, include_interpreters) {
        return true;
    }
    if let Some(resolved) = resolve_executable_via_pathext(executable, path_env, pathext_env) {
        if let Some(resolved_name) = resolved.file_name().and_then(|name| name.to_str()) {
            let resolved_lower = resolved_name
                .trim_end_matches(['.', ' '])
                .to_ascii_lowercase();
            if matches_disallowed_name(&resolved_lower, include_interpreters) {
                return true;
            }
        }
    }
    false
}

pub(crate) fn ensure_non_shell_preview_executable_with_env(
    executable: &str,
    path_env: Option<&OsStr>,
    pathext_env: Option<&OsStr>,
) -> Result<(), String> {
    let trimmed = executable.trim();
    if trimmed.is_empty() {
        return Err("実行ファイルが指定されていません".to_string());
    }
    if is_disallowed_shell_executable_with_env(trimmed, false, path_env, pathext_env) {
        return Err(
            "コマンド出力プレビューではシェルやスクリプト実行ファイルを直接指定できません"
                .to_string(),
        );
    }
    Ok(())
}

pub fn ensure_non_shell_preview_executable(executable: &str) -> Result<(), String> {
    ensure_non_shell_preview_executable_with_env(
        executable,
        std::env::var_os("PATH").as_deref(),
        std::env::var_os("PATHEXT").as_deref(),
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum QuoteMode {
    /// 外部プレビュー引数向け: `'...'` / `"..."` と `\"` エスケープに対応。
    SingleAndBackslashDouble,
    /// 登録コマンドテンプレート向け: `"..."` と `""` エスケープに対応。
    DoubleDoubled,
}

pub(crate) fn split_quoted_tokens(input: &str, mode: QuoteMode) -> Result<Vec<String>, ()> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    let chars: Vec<char> = input.chars().collect();
    let mut index = 0;

    while index < chars.len() {
        let ch = chars[index];
        if let Some(open_quote) = quote {
            match mode {
                QuoteMode::SingleAndBackslashDouble => {
                    if open_quote == '"' && ch == '\\' && chars.get(index + 1) == Some(&'"') {
                        current.push('"');
                        started = true;
                        index += 2;
                        continue;
                    }
                    if ch == open_quote {
                        quote = None;
                    } else {
                        current.push(ch);
                    }
                }
                QuoteMode::DoubleDoubled => {
                    if ch == '"' {
                        if chars.get(index + 1) == Some(&'"') {
                            current.push('"');
                            started = true;
                            index += 2;
                            continue;
                        }
                        quote = None;
                    } else {
                        current.push(ch);
                    }
                }
            }
            started = true;
            index += 1;
            continue;
        }

        let is_open_quote = match mode {
            QuoteMode::SingleAndBackslashDouble => ch == '"' || ch == '\'',
            QuoteMode::DoubleDoubled => ch == '"',
        };
        if is_open_quote {
            quote = Some(ch);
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
        index += 1;
    }

    if quote.is_some() {
        return Err(());
    }
    if started {
        tokens.push(current);
    }
    Ok(tokens)
}

pub fn parse_external_preview_arguments(value: &str) -> Result<Vec<String>, String> {
    split_quoted_tokens(value, QuoteMode::SingleAndBackslashDouble)
        .map_err(|_| "外部プレビュー引数の引用符が閉じていません".to_string())
}

pub(crate) fn split_template_tokens(template: &str) -> Option<Vec<String>> {
    split_quoted_tokens(template, QuoteMode::DoubleDoubled).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 外部コマンドのセキュリティ検証と引数トークナイズ
    // Scenario: シェル・スクリプト拡張子・インタプリタを適切に識別する
    //   Given シェル名、スクリプト拡張子、インタプリタ名、通常バイナリ名がある
    //   When is_known_shell_name / is_known_shell_or_interpreter_name / has_shell_or_script_extension を呼ぶ
    //   Then それぞれの禁止区分に従って真偽値を返す
    #[test]
    fn classifies_shells_interpreters_and_script_extensions() {
        assert!(is_known_shell_name("powershell.exe"));
        assert!(!is_known_shell_name("python.exe"));
        assert!(is_known_shell_or_interpreter_name("python.exe"));
        assert!(!is_known_shell_or_interpreter_name("plantuml.exe"));
        assert!(has_shell_or_script_extension("run.bat"));
        assert!(!has_shell_or_script_extension("tool.exe"));
    }

    // Scenario: 外部プレビュー引数と登録コマンドテンプレートの引用符ルールを両方処理できる
    //   Given バックスラッシュエスケープ付き引数と二重引用符エスケープ付きテンプレートがある
    //   When parse_external_preview_arguments と split_template_tokens を呼ぶ
    //   Then 期待通りのトークン列に分割され、未閉じ引用符はエラーになる
    #[test]
    fn tokenizes_both_quote_modes_and_rejects_unclosed_quotes() {
        assert_eq!(
            parse_external_preview_arguments(r#"--title "a \"b\"" 'c d'"#).unwrap(),
            vec!["--title", r#"a "b""#, "c d"]
        );
        assert!(parse_external_preview_arguments("--unclosed \"abc").is_err());

        assert_eq!(
            split_template_tokens(r#"tool.exe "--arg=""v""" {path}"#).unwrap(),
            vec!["tool.exe", r#"--arg="v""#, "{path}"]
        );
        assert!(split_template_tokens("tool.exe \"unclosed").is_none());
    }

    // Feature: 外部プレビュー実行ファイルの Windows 末尾ドット・空白正規化と PATHEXT 解決検証
    // Scenario: 末尾ドット・空白付きのシェルやスクリプト実行ファイル名を拒否する
    //   Given 末尾ドットや空白が付与された cmd.exe. / powershell.exe.. / run.bat. / script.cmd. などの指定
    //   When ensure_non_shell_preview_executable_with_env を呼ぶ
    //   Then すべてシェル・スクリプト扱いとしてエラーを返す
    #[test]
    fn rejects_trailing_dots_and_spaces_on_shell_and_script_names() {
        for candidate in [
            "cmd.exe.",
            "C:\\Windows\\System32\\cmd.exe..",
            "powershell.exe. ",
            "run.bat.",
            "C:\\tools\\script.cmd. .",
        ] {
            assert!(
                ensure_non_shell_preview_executable_with_env(candidate, None, None).is_err(),
                "expected rejection for {candidate}"
            );
        }
        assert!(ensure_non_shell_preview_executable_with_env("plantuml.exe.", None, None).is_ok());
    }

    // Scenario: 拡張子なし実行ファイルが PATHEXT で .bat / .cmd に解決される場合は拒否し、.exe 優先時は許可する
    //   Given 一時ディレクトリに wrap.bat、cmdwrap.cmd、dual.exe + dual.cmd を配置し PATH と PATHEXT を指定する
    //   When ensure_non_shell_preview_executable_with_env をそれぞれ呼ぶ
    //   Then wrap と cmdwrap は拒否され、.exe が先に解決される dual は許可される
    #[test]
    fn rejects_pathext_resolved_batch_and_cmd_in_preview_executable() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_preview_pathext_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("wrap.bat"), "@echo off\r\n").unwrap();
        std::fs::write(root.join("cmdwrap.cmd"), "@echo off\r\n").unwrap();
        std::fs::write(root.join("dual.exe"), b"MZ").unwrap();
        std::fs::write(root.join("dual.cmd"), "@echo off\r\n").unwrap();

        let path_env = root.as_os_str();
        let pathext = OsStr::new(".EXE;.CMD;.BAT");
        assert!(ensure_non_shell_preview_executable_with_env(
            "wrap",
            Some(path_env),
            Some(pathext)
        )
        .is_err());
        assert!(ensure_non_shell_preview_executable_with_env(
            "wrap.",
            Some(path_env),
            Some(pathext)
        )
        .is_err());
        assert!(ensure_non_shell_preview_executable_with_env(
            "cmdwrap",
            Some(path_env),
            Some(pathext)
        )
        .is_err());
        assert!(ensure_non_shell_preview_executable_with_env(
            "dual",
            Some(path_env),
            Some(pathext)
        )
        .is_ok());

        let _ = std::fs::remove_dir_all(&root);
    }
}
