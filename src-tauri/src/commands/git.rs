use tauri::AppHandle;

use crate::access::{self, resolve_authorized_source_path};
use crate::ipc_error::IpcError;

async fn spawn_git_preview<T, F>(
    path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
    operation: F,
) -> Result<T, IpcError>
where
    T: Send + 'static,
    F: FnOnce(&str) -> Result<T, String> + Send + 'static,
{
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let authorized = resolve_authorized_source_path(
            &app,
            &label,
            &path,
            true,
            "Git preview path is not authorized for this viewer.",
        )?;
        operation(&authorized.to_string_lossy()).map_err(IpcError::from)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn read_git_history(
    path: String,
    head: Option<String>,
    offset: usize,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::GitHistory, IpcError> {
    spawn_git_preview(path, window, app, move |authorized| {
        wasabipad_core::read_git_history(authorized, head.as_deref(), offset)
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_git_branches(
    path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<wasabipad_core::GitBranch>, IpcError> {
    spawn_git_preview(path, window, app, wasabipad_core::read_git_branches).await
}

#[tauri::command]
pub(crate) async fn resolve_git_worktree_file(
    path: String,
    commit: String,
    file: String,
    window: tauri::WebviewWindow,
) -> Result<String, IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        wasabipad_core::resolve_git_worktree_file(&path, &commit, &file).map_err(IpcError::from)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn read_git_worktree_files(
    path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<wasabipad_core::GitChangedFile>, IpcError> {
    spawn_git_preview(path, window, app, wasabipad_core::read_git_worktree_files).await
}

#[tauri::command]
pub(crate) async fn read_git_worktree_diff(
    path: String,
    file: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::GitFileDiff, IpcError> {
    spawn_git_preview(path, window, app, move |authorized| {
        wasabipad_core::read_git_worktree_diff(authorized, &file)
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_git_worktree_text_diff(
    path: String,
    file: String,
    full_context: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::TextDiffResult, IpcError> {
    spawn_git_preview(path, window, app, move |authorized| {
        wasabipad_core::read_git_worktree_text_diff(authorized, &file, full_context)
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_git_text_diff(
    path: String,
    commit: String,
    file: String,
    full_context: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::TextDiffResult, IpcError> {
    spawn_git_preview(path, window, app, move |authorized| {
        wasabipad_core::read_git_text_diff(authorized, &commit, &file, full_context)
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_git_files(
    path: String,
    commit: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Vec<wasabipad_core::GitChangedFile>, IpcError> {
    spawn_git_preview(path, window, app, move |authorized| {
        wasabipad_core::read_git_files(authorized, &commit)
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_git_diff(
    path: String,
    commit: String,
    file: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<wasabipad_core::GitFileDiff, IpcError> {
    spawn_git_preview(path, window, app, move |authorized| {
        wasabipad_core::read_git_diff(authorized, &commit, &file)
    })
    .await
}
