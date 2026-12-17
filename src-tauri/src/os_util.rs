use std::path::{Path, PathBuf};

/// Windows verbatim プレフィックス (`\\?\` / `\\?\UNC\`) を除去して通常パス文字列へ正規化する。
pub(crate) fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if rest
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"UNC\"))
        {
            return format!(r"\\{}", &rest[4..]);
        }
        return rest.to_owned();
    }
    raw.into_owned()
}

/// Windows 上では verbatim プレフィックスを除去した `PathBuf` を返す。非 Windows ではそのまま返す。
pub(crate) fn strip_windows_verbatim_prefix_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if path.to_str().is_some() {
            return PathBuf::from(strip_windows_verbatim_prefix(path));
        }
    }
    path.to_path_buf()
}

/// プロセス生存確認（安全側: 権限不足等の不明エラー時は生存とみなす）。
/// 一時出力のクリーンアップ等、誤削除を避けたい用途で使用する。
pub(crate) fn is_process_running_conservative(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }

    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{
            CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
        };

        unsafe {
            let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if process.is_null() {
                return GetLastError() != ERROR_INVALID_PARAMETER;
            }
            let status = WaitForSingleObject(process, 0);
            CloseHandle(process);
            match status {
                WAIT_OBJECT_0 => false,
                WAIT_TIMEOUT => true,
                _ => true,
            }
        }
    }

    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        unsafe {
            libc::kill(pid, 0) == 0
                || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
        }
    }

    #[cfg(not(any(windows, unix)))]
    {
        true
    }
}

/// プロセス生存確認（厳格側: Windows では `STILL_ACTIVE` を確認）。
/// 単一インスタンスのエンドポイントファイル掃除など、終了済みプロセスを確実に判定したい用途で使用する。
#[cfg(target_os = "windows")]
pub(crate) fn is_process_alive_strict(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid == 0 {
        return false;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        let _ = CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE as u32
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn is_process_alive_strict(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: OSユーティリティの正規化とプロセス生存確認
    // Scenario: Windows verbatim プレフィックスと UNC プレフィックスを除去する
    //   Given `\\?\C:\foo` と `\\?\UNC\server\share` 形式のパスがある
    //   When strip_windows_verbatim_prefix を呼ぶ
    //   Then `C:\foo` と `\\server\share` に正規化される
    #[test]
    fn strips_windows_verbatim_and_unc_prefixes() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\C:\work\test.txt")),
            r"C:\work\test.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\a.md")),
            r"\\server\share\a.md"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\unc\server\share\b.md")),
            r"\\server\share\b.md"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"C:\plain\file.txt")),
            r"C:\plain\file.txt"
        );
    }

    // Scenario: PID 0 は両生存確認で false、自プロセス PID は true を返す
    //   Given PID 0 と現在のプロセス ID
    //   When is_process_running_conservative と is_process_alive_strict を呼ぶ
    //   Then PID 0 は false、自プロセス ID は true を返す
    #[test]
    fn checks_current_and_zero_pid_liveness() {
        assert!(!is_process_running_conservative(0));
        assert!(!is_process_alive_strict(0));
        let pid = std::process::id();
        assert!(is_process_running_conservative(pid));
        assert!(is_process_alive_strict(pid));
    }
}
