// アドレスバー入力のパス解決:
// 前後の引用符除去、Windows環境変数 (%VAR%) 展開、基準フォルダからの相対パス解決と ./.. 畳み込みを行う。
use std::path::{Component, Path, PathBuf};

use crate::link::{display_path_string, expand_env_vars};

/// 前後空白をトリムし、両端が `"` で囲われている場合のみ1組取り除いて再トリムする。
pub fn strip_surrounding_quotes(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].trim()
    } else {
        trimmed
    }
}

/// パスをファイルシステムへアクセスせず字句的に正規化する（`.` 除去、`..` 畳み込み）。
fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut prefix: Option<std::ffi::OsString> = None;
    let mut has_root = false;
    let mut parts: Vec<std::ffi::OsString> = Vec::new();

    for component in path.components() {
        match component {
            Component::Prefix(p) => {
                prefix = Some(p.as_os_str().to_os_string());
            }
            Component::RootDir => {
                has_root = true;
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if let Some(last) = parts.last() {
                    if last != ".." {
                        parts.pop();
                        continue;
                    }
                }
                if !has_root && prefix.is_none() {
                    parts.push(std::ffi::OsString::from(".."));
                }
            }
            Component::Normal(seg) => {
                parts.push(seg.to_os_string());
            }
        }
    }

    let mut out = PathBuf::new();
    if let Some(p) = prefix {
        out.push(p);
    }
    if has_root {
        out.push(std::path::MAIN_SEPARATOR_STR);
    }
    for part in parts {
        out.push(part);
    }
    out
}

/// アドレスバーの入力文字列を、引用符除去・環境変数展開・相対パス解決・正規化して返す。
pub fn resolve_address_bar_path(raw: &str, base_dir: Option<&Path>) -> String {
    let unquoted = strip_surrounding_quotes(raw);
    if unquoted.is_empty() {
        return String::new();
    }

    let expanded = expand_env_vars(unquoted);
    let expanded_trimmed = expanded.trim();
    if expanded_trimmed.is_empty() {
        return String::new();
    }

    let candidate = PathBuf::from(expanded_trimmed);
    let combined = combine_with_base(&candidate, base_dir);
    let normalized = normalize_lexical_path(&combined);
    display_path_string(&normalized)
}

fn combine_with_base(candidate: &Path, base_dir: Option<&Path>) -> PathBuf {
    let mut comps = candidate.components();
    match (comps.next(), base_dir) {
        // 先頭がルート相対 (\a\b.txt) の場合、基準フォルダのドライブ/プレフィックスを引き継ぐ
        (Some(Component::RootDir), Some(base)) => {
            if let Some(Component::Prefix(prefix)) = base.components().next() {
                let mut combined = PathBuf::from(prefix.as_os_str());
                combined.push(candidate);
                return combined;
            }
            candidate.to_path_buf()
        }
        // 絶対パス（ドライブ付き or UNC）はそのまま使う
        (Some(Component::Prefix(_)), _) => candidate.to_path_buf(),
        // 相対パスは基準フォルダに結合する
        (_, Some(base)) if !base.as_os_str().is_empty() => base.join(candidate),
        _ => candidate.to_path_buf(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: アドレスバーのパス解決
    // Scenario: 前後に二重引用符が付いたパスから両端の1組だけを取り除く
    // Given: 前後に空白や二重引用符を含むパス文字列
    // When: resolve_address_bar_path を呼ぶ
    // Then: 両端が対の二重引用符なら除去され、片側のみなら残る
    #[test]
    fn scenario_strips_matching_surrounding_quotes() {
        assert_eq!(
            resolve_address_bar_path(r#"  "C:\Work\note.md"  "#, None),
            r"C:\Work\note.md"
        );
        assert_eq!(resolve_address_bar_path(r#""""#, None), "");
        assert_eq!(
            resolve_address_bar_path(r#""C:\Work\note.md"#, None),
            r#""C:\Work\note.md"#
        );
    }

    // Feature: アドレスバーのパス解決
    // Scenario: 環境変数参照 (%VAR%) を展開して相対パスも畳み込む
    // Given: TEMP 環境変数が設定されている Windows 環境
    // When: %TEMP% や "%TEMP%\..\a\b.txt" を解決する
    // Then: 環境変数が展開され、.. が畳み込まれた実パスが返る
    #[cfg(windows)]
    #[test]
    fn scenario_expands_env_vars_and_collapses_relative_segments() {
        let temp = std::env::var("TEMP").expect("TEMP should be set on Windows");
        let expected_temp = display_path_string(&normalize_lexical_path(Path::new(&temp)));
        assert_eq!(resolve_address_bar_path("%TEMP%", None), expected_temp);

        let expected_parent = PathBuf::from(&expected_temp)
            .parent()
            .expect("TEMP has parent")
            .join("a")
            .join("b.txt");
        assert_eq!(
            resolve_address_bar_path(r#""%TEMP%\..\a\b.txt""#, None),
            display_path_string(&expected_parent)
        );
    }

    // Feature: アドレスバーのパス解決
    // Scenario: 未定義の環境変数は展開せずそのまま残す
    // Given: 存在しない環境変数名を含むパス
    // When: resolve_address_bar_path を呼ぶ
    // Then: 未定義変数文字列がそのまま保持される
    #[test]
    fn scenario_preserves_undefined_env_vars() {
        assert_eq!(
            resolve_address_bar_path(r"C:\%WASABIPAD_NONEXISTENT_ENV_9999%\a.txt", None),
            r"C:\%WASABIPAD_NONEXISTENT_ENV_9999%\a.txt"
        );
    }

    // Feature: アドレスバーのパス解決
    // Scenario: 先頭が相対パスのとき基準フォルダから解決する
    // Given: 基準フォルダ C:\Work\proj\docs
    // When: ..\a\b.txt や sub\c.txt や \root\d.txt を解決する
    // Then: 基準フォルダまたは同一ドライブ基準で正規化された絶対パスが返る
    #[cfg(windows)]
    #[test]
    fn scenario_resolves_relative_paths_against_base_dir() {
        let base = Path::new(r"C:\Work\proj\docs");
        assert_eq!(
            resolve_address_bar_path(r"..\a\b.txt", Some(base)),
            r"C:\Work\proj\a\b.txt"
        );
        assert_eq!(
            resolve_address_bar_path(r".\sub\c.txt", Some(base)),
            r"C:\Work\proj\docs\sub\c.txt"
        );
        assert_eq!(
            resolve_address_bar_path(r"\root\d.txt", Some(base)),
            r"C:\root\d.txt"
        );
        assert_eq!(
            resolve_address_bar_path(r"C:\a\..\..\..\b.txt", Some(base)),
            r"C:\b.txt"
        );
    }
}
