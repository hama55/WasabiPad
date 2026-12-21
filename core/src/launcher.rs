use std::path::{Path, PathBuf};

fn normalize_explorer_path(path: &str) -> Result<String, String> {
    if path.contains('"') {
        return Err("対象パスに不正な文字が含まれています".to_string());
    }
    let stripped = if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    };
    Ok(stripped.replace('/', "\\"))
}

fn is_windows_drive_root(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
}

pub fn explorer_raw_arg(path: &str, is_dir: bool) -> Result<String, String> {
    let normalized = normalize_explorer_path(path)?;
    let target = PathBuf::from(&normalized);
    if is_dir {
        if !target.is_dir() {
            return Err("対象フォルダが見つかりません".to_string());
        }
        let trimmed = if is_windows_drive_root(&normalized) {
            normalized.as_str()
        } else {
            normalized.trim_end_matches('\\')
        };
        if is_windows_drive_root(trimmed) {
            return Ok(trimmed.to_string());
        }
        return Ok(format!("\"{trimmed}\""));
    }
    if !target.is_file() {
        return Err("対象ファイルが見つかりません".to_string());
    }
    Ok(format!("/select,\"{normalized}\""))
}

#[cfg(target_os = "windows")]
#[derive(Debug, PartialEq, Eq)]
pub enum BrowserLaunchPlan {
    ShellOpen(String),
    DirectBrowser { target_uri: String },
}

#[cfg(target_os = "windows")]
pub fn prepare_browser_launch(
    path: &Path,
    effective_extension: Option<&str>,
) -> Result<BrowserLaunchPlan, String> {
    let physical_extension = path.extension().and_then(|value| value.to_str());
    let extension = effective_extension.or(physical_extension);
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return Err("HTMLファイルが見つかりません".to_string());
    };
    let is_reparse = crate::document_assets::is_symlink_or_reparse_point(&metadata);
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

#[cfg(target_os = "windows")]
fn is_html_extension(extension: Option<&str>) -> bool {
    matches!(
        extension.map(str::to_ascii_lowercase).as_deref(),
        Some("html" | "htm")
    )
}

#[cfg(target_os = "windows")]
pub(crate) fn browser_target(path: &Path, effective_extension: Option<&str>) -> String {
    let physical_extension = path.extension().and_then(|value| value.to_str());
    if is_html_extension(effective_extension) && !is_html_extension(physical_extension) {
        file_uri_for_path(path)
    } else {
        path.to_string_lossy().into_owned()
    }
}

#[cfg(target_os = "windows")]
fn file_uri_for_path(path: &Path) -> String {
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

pub fn is_external_url(url: &str) -> bool {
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

pub fn open_external_url_with<F>(url: String, open: F) -> Result<(), String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    let trimmed = url.trim();
    if !is_external_url(trimmed) {
        return Err("HTTPまたはHTTPSのURLではありません".to_string());
    }
    open(trimmed)
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    use std::fs;

    // Feature: Explorer引数の生成
    // Scenario: 空白を含むファイルを選択する
    // Given: 空白を含む実ファイルが存在する
    // When: ファイル用のExplorer生引数を生成する
    // Then: /select, はクォート外に置き、パス部分だけをダブルクォートで囲む
    #[test]
    fn builds_quoted_select_raw_arg_for_a_file_with_spaces() {
        let root = std::env::temp_dir().join(format!("wasabipad_explorer_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let file = root.join("battery report.bat");
        fs::write(&file, "@echo off\r\n").unwrap();

        let raw = explorer_raw_arg(&file.to_string_lossy(), false).unwrap();

        assert_eq!(raw, format!("/select,\"{}\"", file.to_string_lossy()));
        fs::remove_dir_all(root).unwrap();
    }

    // Feature: Explorer引数の生成
    // Scenario: スラッシュ区切りとverbatimプレフィックスを正規化してファイルを選択する
    // Given: 空白を含む実ファイルを `/` 区切りおよび `\\?\` 付きで指定する
    // When: ファイル用のExplorer生引数を生成する
    // Then: バックスラッシュ正規化かつプレフィックス除去された `/select,"..."` を返す
    #[test]
    fn normalizes_slashes_and_verbatim_prefix_for_explorer_raw_arg() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_explorer_norm_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let file = root.join("memo with space.txt");
        fs::write(&file, "memo").unwrap();
        let expected = format!("/select,\"{}\"", file.to_string_lossy());

        let slash_path = file.to_string_lossy().replace('\\', "/");
        assert_eq!(explorer_raw_arg(&slash_path, false).unwrap(), expected);

        let verbatim_path = format!(r"\\?\{}", file.to_string_lossy());
        assert_eq!(explorer_raw_arg(&verbatim_path, false).unwrap(), expected);

        assert_eq!(
            normalize_explorer_path(r"\\?\UNC\server\share/dir/a.txt").unwrap(),
            r"\\server\share\dir\a.txt"
        );
        assert!(is_windows_drive_root(r"C:\"));
        assert!(!is_windows_drive_root(r"C:\Work"));

        fs::remove_dir_all(root).unwrap();
    }

    // Feature: Explorer引数の生成
    // Scenario: フォルダを開く
    // Given: 空白を含む実フォルダが存在する
    // When: フォルダ用のExplorer生引数を生成する
    // Then: 末尾バックスラッシュを除いてダブルクォートで囲んだパスを返す
    #[test]
    fn builds_a_quoted_directory_raw_arg_for_a_folder() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad explorer dir {}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let with_trailing = format!("{}\\", root.to_string_lossy());
        let raw = explorer_raw_arg(&with_trailing, true).unwrap();

        assert_eq!(raw, format!("\"{}\"", root.to_string_lossy()));
        fs::remove_dir_all(root).unwrap();
    }

    // Feature: Explorer引数の生成
    // Scenario: 存在しない対象や引用符を含む不正パスを指定する
    // Given: 存在しないパスとダブルクォートを含むパスがある
    // When: Explorer生引数を生成する
    // Then: フォールバック起動せずエラーを返す
    #[test]
    fn rejects_a_missing_or_quoted_explorer_target() {
        let path = std::env::temp_dir()
            .join(format!("wasabipad_missing_explorer_{}", std::process::id()))
            .to_string_lossy()
            .to_string();

        assert!(explorer_raw_arg(&path, false).is_err());
        assert!(explorer_raw_arg(&path, true).is_err());
        assert!(explorer_raw_arg(r#"C:\Work\"bad.txt"#, false).is_err());
    }

    // Feature: Markdown外部URLの既定ブラウザ起動
    // Scenario: HTTP/HTTPSだけを外部URLとして受け付ける
    // Given: HTTP、HTTPS、mailto、javascript、プロトコル相対URLがある
    // When: 外部URLの許可判定を行う
    // Then: HTTP/HTTPSだけがtrueになる
    #[test]
    fn accepts_only_http_and_https_external_urls() {
        assert!(is_external_url("https://zenn.dev/article?lang=ja#top"));
        assert!(is_external_url("HTTP://example.com/manual"));
        assert!(!is_external_url("mailto:user@example.com"));
        assert!(!is_external_url("javascript:alert(1)"));
        assert!(!is_external_url("//example.com/manual"));
    }

    // Feature: Markdown外部URLの既定ブラウザ起動
    // Scenario: HTTP/HTTPS以外を起動しない
    // Given: mailto URLが指定される
    // When: 外部URL起動を要求する
    // Then: ブラウザ起動前にエラーを返す
    #[test]
    fn rejects_non_web_urls_before_opening_browser() {
        assert_eq!(
            open_external_url_with("mailto:user@example.com".to_string(), |_| Ok(())).unwrap_err(),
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
        open_external_url_with(
            "  https://example.com/manual?lang=ja#top  ".to_string(),
            |url| {
                opened = Some(url.to_string());
                Ok(())
            },
        )
        .unwrap();

        assert_eq!(
            opened.as_deref(),
            Some("https://example.com/manual?lang=ja#top")
        );
    }

    // Feature: 形式指定したHTMLの既定ブラウザ起動
    // Scenario: 実拡張子がHTMLでないファイルをHTMLとして開く
    // Given: 空白と`#`を含む実ファイルパスがある
    // When: 有効拡張子をhtmlにしてブラウザ起動先を作る
    // Then: 実パスをfile URIへ変換し、Windowsの拡張子関連付けに依存しない
    #[test]
    fn uses_a_file_uri_for_html_with_a_different_physical_extension() {
        let path = Path::new(r"C:\work\memo #1.bin");

        assert_eq!(
            browser_target(path, Some("html")),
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
        let path = Path::new(r"\\server\share\memo #1.bin");

        assert_eq!(
            browser_target(path, Some("html")),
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
        let path = Path::new(r"C:\work\index.html");

        assert_eq!(browser_target(path, None), r"C:\work\index.html");
    }

    // Feature: 非HTML実拡張子ファイルの既定ブラウザ起動計画 (C-5)
    // Scenario: .bat ファイルを effective_extension="html" でブラウザ起動する
    // Given: 実在する .bat ファイルと .html ファイル
    // When: prepare_browser_launch を呼ぶ
    // Then: .bat は ShellExecuteW ではなく DirectBrowser (ブラウザ実行ファイル直接起動) になり、effective_extension 無しでは拒否される
    #[test]
    fn non_html_physical_extension_uses_direct_browser_launch_instead_of_shell_open() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_browser_plan_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let bat = root.join("payload.bat");
        let html = root.join("index.html");
        fs::write(&bat, "@echo off\r\ncalc.exe\r\n").unwrap();
        fs::write(&html, "<h1>hi</h1>").unwrap();

        assert!(prepare_browser_launch(&bat, None).is_err());
        let bat_plan = prepare_browser_launch(&bat, Some("html")).unwrap();
        assert!(matches!(
            bat_plan,
            BrowserLaunchPlan::DirectBrowser { ref target_uri }
                if target_uri.starts_with("file:///") && target_uri.ends_with("/payload.bat")
        ));

        let html_plan = prepare_browser_launch(&html, None).unwrap();
        assert_eq!(
            html_plan,
            BrowserLaunchPlan::ShellOpen(html.to_string_lossy().into_owned())
        );
        let _ = fs::remove_dir_all(&root);
    }
}
