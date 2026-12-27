use std::path::{Path, PathBuf};

/// Windows verbatim プレフィックス (`\\?\` / `\\?\UNC\`) を除去して通常パス文字列へ正規化する。
pub fn strip_windows_verbatim_prefix(path: &Path) -> String {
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
pub fn strip_windows_verbatim_prefix_path(path: &Path) -> PathBuf {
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
pub fn is_process_running_conservative(pid: u32) -> bool {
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

    // Scenario: PID 0 は false、自プロセス PID は true を返す
    //   Given PID 0 と現在のプロセス ID
    //   When is_process_running_conservative を呼ぶ
    //   Then PID 0 は false、自プロセス ID は true を返す
    #[test]
    fn checks_current_and_zero_pid_liveness() {
        assert!(!is_process_running_conservative(0));
        assert!(is_process_running_conservative(std::process::id()));
    }
}
