use std::path::{Path, PathBuf};
use tauri::Manager;
use wasabipad_core::VIEWER_ALLOWED_SETTING_KEYS;

use crate::{ipc_error::IpcError, os_util, state::lock_or_err};

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";
const VIEWER_LABEL_PREFIX: &str = "viewer-";

pub(crate) fn is_main_window_label(label: &str) -> bool {
    label == MAIN_WINDOW_LABEL
}

pub(crate) fn is_viewer_window_label(label: &str) -> bool {
    label
        .strip_prefix(VIEWER_LABEL_PREFIX)
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

pub(crate) fn require_main_window(window: &tauri::WebviewWindow) -> Result<(), IpcError> {
    require_main_window_label(window.label())
}

pub(crate) fn require_main_window_label(label: &str) -> Result<(), IpcError> {
    if is_main_window_label(label) {
        Ok(())
    } else {
        Err("この操作はメインウィンドウからのみ実行できます".into())
    }
}

pub(crate) fn require_viewer_or_main(window: &tauri::WebviewWindow) -> Result<(), IpcError> {
    require_viewer_or_main_label(window.label())
}

pub(crate) fn require_viewer_or_main_label(label: &str) -> Result<(), IpcError> {
    if is_main_window_label(label) || is_viewer_window_label(label) {
        Ok(())
    } else {
        Err("許可されていないウィンドウからの呼び出しです".into())
    }
}

pub(crate) fn require_matching_viewer_label(
    window: &tauri::WebviewWindow,
    requested_label: &str,
) -> Result<(), IpcError> {
    require_matching_viewer_label_str(window.label(), requested_label)
}

pub(crate) fn require_matching_viewer_label_str(
    caller_label: &str,
    requested_label: &str,
) -> Result<(), IpcError> {
    if is_main_window_label(caller_label)
        || (is_viewer_window_label(caller_label) && caller_label == requested_label)
    {
        Ok(())
    } else {
        Err("他のビューアの表示内容は取得できません".into())
    }
}

pub(crate) fn require_setting_update_allowed(
    window: &tauri::WebviewWindow,
    key: &str,
) -> Result<(), IpcError> {
    require_setting_update_allowed_for_label(window.label(), key)
}

pub(crate) fn require_setting_update_allowed_for_label(
    caller_label: &str,
    key: &str,
) -> Result<(), IpcError> {
    if is_main_window_label(caller_label) {
        return Ok(());
    }
    if is_viewer_window_label(caller_label) && VIEWER_ALLOWED_SETTING_KEYS.contains(&key) {
        return Ok(());
    }
    Err("この設定はビューアウィンドウから変更できません".into())
}

pub(crate) fn is_unc_path_str(path: &str) -> bool {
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
    os_util::strip_windows_verbatim_prefix(path)
}

pub(crate) fn authorize_scoped_path(
    caller_label: &str,
    requested_path: &str,
    expected_path: Option<&Path>,
    allow_any_for_main: bool,
    denied_message: &str,
) -> Result<PathBuf, IpcError> {
    require_viewer_or_main_label(caller_label)?;
    if allow_any_for_main && is_main_window_label(caller_label) {
        return Ok(PathBuf::from(requested_path));
    }
    let Some(raw_expected) = expected_path else {
        return Err(denied_message.to_owned().into());
    };
    if is_unc_path_str(requested_path) && !is_unc_path_str(&raw_expected.to_string_lossy()) {
        return Err(denied_message.to_owned().into());
    }
    let Some(expected) = raw_expected.canonicalize().ok() else {
        return Err(denied_message.to_owned().into());
    };
    let Some(canonical) = PathBuf::from(requested_path).canonicalize().ok() else {
        return Err(denied_message.to_owned().into());
    };
    if canonical != expected {
        return Err(denied_message.to_owned().into());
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
) -> Result<(), IpcError> {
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
        return Err(denied_message.to_owned().into());
    };
    if !valid_viewer_archive_entry(requested_entry) {
        return Err(denied_message.to_owned().into());
    }
    if !allow_related_entries && requested_entry != expected_entry {
        return Err(denied_message.to_owned().into());
    }
    Ok(())
}

pub(crate) fn authorize_viewer_archive_for_window<F>(
    app: &tauri::AppHandle,
    caller_label: &str,
    requested_archive: &str,
    requested_entry: &str,
    allow_related_for_payload: F,
    denied_message: &str,
) -> Result<(), IpcError>
where
    F: FnOnce(&crate::viewer::ViewerPayload) -> bool,
{
    require_viewer_or_main_label(caller_label)?;
    if is_main_window_label(caller_label) {
        return Ok(());
    }
    let store = app.state::<crate::viewer::ViewerStore>();
    let guard = lock_or_err(&store.0, "ビュー状態")?;
    let payload = guard.get(caller_label);
    let expected_archive = payload
        .and_then(|p| p.archive_path.as_deref())
        .map(Path::new);
    let expected_entry = payload.and_then(|p| p.archive_entry.as_deref());
    let allow_related = payload.is_some_and(allow_related_for_payload);
    authorize_viewer_archive_asset(
        caller_label,
        requested_archive,
        requested_entry,
        expected_archive,
        expected_entry,
        allow_related,
        denied_message,
    )
}

pub(crate) fn asset_scope_needs_parent_dir(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("md" | "markdown" | "mkd" | "mdown" | "html" | "htm" | "svg")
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

pub(crate) fn resolve_authorized_source_path(
    app: &tauri::AppHandle,
    label: &str,
    requested_path: &str,
    allow_any_for_main: bool,
    denied_message: &str,
) -> Result<PathBuf, IpcError> {
    use std::sync::Mutex;
    let expected = if is_main_window_label(label) {
        if allow_any_for_main {
            None
        } else {
            let doc_state = app.state::<Mutex<crate::state::DocState>>();
            crate::state::with_doc(&doc_state, |doc| doc.path().map(PathBuf::from))?
        }
    } else {
        let viewer_store = app.state::<crate::viewer::ViewerStore>();
        viewer_store.source_paths(label)?.0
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
        assert!(
            require_setting_update_allowed_for_label("viewer-1", "registeredCommands").is_err()
        );
        assert!(
            require_setting_update_allowed_for_label("viewer-1", "externalPreviewAdapters")
                .is_err()
        );
        assert!(require_setting_update_allowed_for_label(
            "viewer-1",
            "trustedExternalPreviewAdapterIds"
        )
        .is_err());
        assert!(require_setting_update_allowed_for_label("main", "registeredCommands").is_ok());
    }

    // Feature: ビューア・メインのパス認可
    // Scenario: viewer-* は自身の表示対象パスのみ許可し、他ファイルや未存在パスを同一エラーで拒否する
    // Given: 実在する表示対象ファイルと別のファイル
    // When: authorize_scoped_path を viewer-1 / main / 不正ラベルで呼び出す
    // Then: 一致するパスのみ許可され、不一致・未存在・不正ラベルは拒否される
    #[test]
    fn authorizes_scoped_path_for_viewer_and_main() {
        let dir =
            std::env::temp_dir().join(format!("wasabipad_access_scope_{}", std::process::id()));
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

        assert!(
            authorize_scoped_path("viewer-1", &allowed_str, Some(&allowed), false, "denied")
                .is_ok()
        );
        assert_eq!(
            authorize_scoped_path("viewer-1", &other_str, Some(&allowed), false, "denied")
                .unwrap_err()
                .to_wire_string(),
            "denied"
        );
        assert_eq!(
            authorize_scoped_path("viewer-1", &missing_str, Some(&allowed), false, "denied")
                .unwrap_err()
                .to_wire_string(),
            "denied"
        );
        assert!(authorize_scoped_path("main", &other_str, None, true, "denied").is_ok());
        assert_eq!(
            authorize_scoped_path("main", &other_str, Some(&allowed), false, "denied")
                .unwrap_err()
                .to_wire_string(),
            "denied"
        );
        assert!(
            authorize_scoped_path("evil", &allowed_str, Some(&allowed), true, "denied").is_err()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: assetProtocol スコープの最小権限化
    // Scenario: 相対アセット参照を持つマークアップ文書のみ親ディレクトリ許可対象とし、テキスト・メディア・バイナリ等はファイル単体許可に限定する
    // Given: Markdown/HTML/SVG 文書と、プレーンテキスト・動画・画像・PDF・SQLite・アーカイブのファイルパス
    // When: asset_scope_needs_parent_dir を判定する
    // Then: Markdown/HTML/SVG のみ true、TXT・動画・画像・PDF・SQLite・7z 等は false を返す
    #[test]
    fn asset_scope_limits_parent_directory_grant_to_markup_documents() {
        assert!(asset_scope_needs_parent_dir(Path::new("notes.md")));
        assert!(asset_scope_needs_parent_dir(Path::new("index.HTML")));
        assert!(asset_scope_needs_parent_dir(Path::new("diagram.svg")));
        assert!(!asset_scope_needs_parent_dir(Path::new("notes.txt")));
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
            authorize_scoped_path(
                "viewer-1",
                r"\\attacker\share\evil.html",
                Some(&allowed),
                false,
                "denied"
            )
            .unwrap_err()
            .to_wire_string(),
            "denied"
        );
        assert_eq!(
            authorize_scoped_path(
                "viewer-1",
                r"\\attacker\share\evil.html",
                Some(&canonical_allowed),
                false,
                "denied"
            )
            .unwrap_err()
            .to_wire_string(),
            "denied"
        );
        assert_eq!(
            authorize_scoped_path(
                "viewer-1",
                "//attacker/share/evil.html",
                Some(&allowed),
                false,
                "denied"
            )
            .unwrap_err()
            .to_wire_string(),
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

        assert!(authorize_viewer_archive_asset(
            "main", &a_str, "x.png", None, None, false, "denied"
        )
        .is_ok());
        assert!(authorize_viewer_archive_asset(
            "viewer-1",
            &a_str,
            "doc.pdf",
            Some(&archive_a),
            Some("doc.pdf"),
            false,
            "denied"
        )
        .is_ok());
        assert!(authorize_viewer_archive_asset(
            "viewer-1",
            &b_str,
            "doc.pdf",
            Some(&archive_a),
            Some("doc.pdf"),
            false,
            "denied"
        )
        .is_err());
        assert!(authorize_viewer_archive_asset(
            "viewer-1",
            &a_str,
            "other.pdf",
            Some(&archive_a),
            Some("doc.pdf"),
            false,
            "denied"
        )
        .is_err());
        assert!(authorize_viewer_archive_asset(
            "viewer-1",
            &a_str,
            "img/bg.png",
            Some(&archive_a),
            Some("notes/a.md"),
            true,
            "denied"
        )
        .is_ok());
        assert!(authorize_viewer_archive_asset(
            "viewer-1",
            &a_str,
            "../secret.txt",
            Some(&archive_a),
            Some("notes/a.md"),
            true,
            "denied"
        )
        .is_err());
        assert!(authorize_viewer_archive_asset(
            "viewer-1",
            &a_str,
            "doc.pdf",
            Some(&archive_a),
            None,
            true,
            "denied"
        )
        .is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
