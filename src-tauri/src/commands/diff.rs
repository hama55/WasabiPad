use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Manager};

use crate::access;
use crate::state::{self, State};

#[derive(Default)]
pub(crate) struct AllowedDiffTargets(Mutex<HashMap<String, PathBuf>>);

impl AllowedDiffTargets {
    pub(crate) fn set(&self, owner: &str, path: PathBuf) {
        if let Ok(mut guard) = self.0.lock() {
            guard.insert(owner.to_owned(), path);
        }
    }

    pub(crate) fn get(&self, owner: &str) -> Option<PathBuf> {
        self.0.lock().ok().and_then(|guard| guard.get(owner).cloned())
    }

    pub(crate) fn remove_for_owner(&self, owner: &str) {
        if let Ok(mut guard) = self.0.lock() {
            guard.remove(owner);
        }
    }
}

#[tauri::command]
pub(crate) async fn pick_diff_target_file(
    default_dir: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    let app_handle = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app_handle.dialog().file();
        if let Some(dir) = default_dir.filter(|s| !s.trim().is_empty()) {
            let dir_path = PathBuf::from(&dir);
            if dir_path.is_dir() {
                builder = builder.set_directory(dir_path);
            } else if let Some(parent) = dir_path.parent().filter(|p| p.is_dir()) {
                builder = builder.set_directory(parent);
            }
        }
        builder.blocking_pick_file().and_then(|fp| fp.into_path().ok())
    })
    .await
    .map_err(|error| error.to_string())?;

    if let Some(path) = picked {
        let path_str = path.to_string_lossy().into_owned();
        app.state::<AllowedDiffTargets>().set(&label, path);
        Ok(Some(path_str))
    } else {
        Ok(None)
    }
}

fn resolve_diff_target_entry_path(root: &std::path::Path, rel_path: &str) -> Result<PathBuf, String> {
    if rel_path.trim().is_empty() || rel_path.contains("::") {
        return Err("比較先ファイルが無効です。".to_string());
    }
    let resolved =
        wasabipad_core::resolve_workspace_path_string(root, rel_path).map_err(|e| e.to_string())?;
    let path = PathBuf::from(resolved);
    if path.is_dir() {
        return Err("フォルダは比較先ファイルに指定できません。".to_string());
    }
    Ok(path)
}

#[tauri::command]
pub(crate) async fn set_diff_target_entry(
    rel_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: State<'_>,
) -> Result<String, String> {
    access::require_main_window(&window)?;
    let root = state::with_doc(&state, |doc| doc.workspace_root())?
        .ok_or_else(|| "no folder".to_string())?;
    let resolved = tauri::async_runtime::spawn_blocking(move || {
        resolve_diff_target_entry_path(&root, &rel_path)
    })
    .await
    .map_err(|error| error.to_string())??;
    let path_str = resolved.to_string_lossy().into_owned();
    let label = window.label().to_owned();
    app.state::<AllowedDiffTargets>().set(&label, resolved);
    Ok(path_str)
}

#[tauri::command]
pub(crate) async fn diff_text_with_file(
    doc_text: String,
    target_path: String,
    full_context: bool,
    swap_sides: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::TextDiffResult, String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    let expected = app.state::<AllowedDiffTargets>().get(&label);
    let authorized = access::authorize_scoped_path(
        &label,
        &target_path,
        expected.as_deref(),
        false,
        "比較先ファイルへのアクセスが許可されていません。",
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        wasabipad_core::diff_document_with_file(
            &doc_text,
            &authorized,
            full_context,
            swap_sides,
            wasabipad_core::MAX_DIFF_FILE_BYTES,
        )
    })
    .await
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 差分プレビュー比較先パスのウィンドウ単位認可
    // Scenario: ウィンドウごとに選択した比較先パスを独立保持し、終了時に解放する
    // Given: main と viewer-1 の2つのウィンドウラベルがある
    // When: 各ウィンドウに比較先パスを登録し、viewer-1 を解放する
    // Then: 互いに干渉せず、解放された viewer-1 のパスのみ取得不可になる
    #[test]
    fn allowed_diff_targets_are_scoped_per_window_and_removed_on_close() {
        let store = AllowedDiffTargets::default();
        store.set("main", PathBuf::from(r"C:\work\a.txt"));
        store.set("viewer-1", PathBuf::from(r"C:\work\b.txt"));

        assert_eq!(store.get("main"), Some(PathBuf::from(r"C:\work\a.txt")));
        assert_eq!(store.get("viewer-1"), Some(PathBuf::from(r"C:\work\b.txt")));

        store.remove_for_owner("viewer-1");
        assert_eq!(store.get("viewer-1"), None);
        assert_eq!(store.get("main"), Some(PathBuf::from(r"C:\work\a.txt")));
    }

    // Feature: ワークスペース内ファイルの比較先パス解決と認可境界
    // Scenario: 空パス・仮想項目・フォルダ・ワークスペース外パスを拒否し、実ファイルのみ許可する
    // Given: 一時ワークスペースに実ファイル sub/b.txt とフォルダ sub がある
    // When: resolve_diff_target_entry_path を各種パスで呼ぶ
    // Then: 空パス・アーカイブ仮想項目・フォルダ・親脱出パスはエラーになり、実ファイルのみ解決パスを返す
    #[test]
    fn resolve_diff_target_entry_path_accepts_only_workspace_files() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_diff_target_test_{}",
            std::process::id()
        ));
        let sub = dir.join("sub");
        std::fs::create_dir_all(&sub).expect("create temp workspace");
        let file = sub.join("b.txt");
        std::fs::write(&file, "hello").expect("write test file");

        assert!(resolve_diff_target_entry_path(&dir, "").is_err());
        assert!(resolve_diff_target_entry_path(&dir, "   ").is_err());
        assert!(resolve_diff_target_entry_path(&dir, "a.zip::inner.txt").is_err());
        assert!(resolve_diff_target_entry_path(&dir, "sub").is_err());
        assert!(resolve_diff_target_entry_path(&dir, "../outside.txt").is_err());

        let resolved =
            resolve_diff_target_entry_path(&dir, "sub/b.txt").expect("resolve workspace file");
        let store = AllowedDiffTargets::default();
        store.set("main", resolved.clone());
        let authorized = access::authorize_scoped_path(
            "main",
            &resolved.to_string_lossy(),
            store.get("main").as_deref(),
            false,
            "denied",
        );
        assert!(authorized.is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
