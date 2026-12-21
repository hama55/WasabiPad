use std::path::PathBuf;

use crate::ipc_error::IpcError;
use wasabipad_core::{explorer_raw_arg, open_external_url_with};
#[cfg(target_os = "windows")]
use wasabipad_core::{prepare_browser_launch, BrowserLaunchPlan};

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

// サイドバーの「エクスプローラで開く」用。状態を持たないので Doc へは委譲しない。
#[tauri::command]
pub(crate) fn reveal_in_explorer(
    path: String,
    is_dir: bool,
    window: tauri::WebviewWindow,
) -> Result<(), IpcError> {
    crate::access::require_main_window(&window)?;
    let raw_arg = explorer_raw_arg(&path, is_dir)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;

        let program = crate::external_preview_runner::system_root_executable("explorer.exe");
        let mut cmd = std::process::Command::new(program);
        cmd.raw_arg(raw_arg);
        // explorer は既存ウィンドウへ委譲した場合など正常時でも非0を返すことがあるため終了コードは見ない
        cmd.spawn()?;
    }
    #[cfg(not(windows))]
    {
        let mut cmd = std::process::Command::new("explorer");
        cmd.arg(raw_arg);
        cmd.spawn()?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn open_in_other_app(
    path: String,
    window: tauri::WebviewWindow,
) -> Result<(), IpcError> {
    crate::access::require_main_window(&window)?;
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;

        let target = PathBuf::from(path);
        if !target.is_file() {
            return Err("対象ファイルが見つかりません".into());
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
            Err(format!("アプリ選択画面を開けませんでした (HRESULT: 0x{result:08X})").into())
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Err("この機能はWindowsでのみ使用できます".into())
    }
}

#[tauri::command]
pub(crate) fn open_in_default_browser(
    path: String,
    effective_extension: Option<String>,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<(), IpcError> {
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
            BrowserLaunchPlan::ShellOpen(target_arg) => {
                shell_execute_open(&target_arg).map_err(Into::into)
            }
            BrowserLaunchPlan::DirectBrowser { target_uri } => {
                let browser_exe = resolve_default_browser_executable()?;
                std::process::Command::new(browser_exe)
                    .arg(&target_uri)
                    .spawn()
                    .map(|_| ())
                    .map_err(|error| {
                        format!("既定のブラウザを起動できませんでした: {error}").into()
                    })
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (path, effective_extension);
        Err("この機能はWindowsでのみ使用できます".into())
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
pub(crate) fn open_external_url(url: String, window: tauri::WebviewWindow) -> Result<(), IpcError> {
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
    .map_err(Into::into)
}
