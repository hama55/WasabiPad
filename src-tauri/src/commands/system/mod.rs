mod app_settings;
mod external_command;
mod launcher;

pub(crate) use app_settings::*;
pub(crate) use external_command::*;
pub(crate) use launcher::*;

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
