pub(crate) use wasabipad_external_preview::os_util::strip_windows_verbatim_prefix;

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

    // Feature: 単一インスタンス向けプロセス生存確認
    // Scenario: PID 0 は false、自プロセス PID は true を返す
    //   Given PID 0 と現在のプロセス ID
    //   When is_process_alive_strict を呼ぶ
    //   Then PID 0 は false、自プロセス ID は true を返す
    #[test]
    fn checks_current_and_zero_pid_liveness() {
        assert!(!is_process_alive_strict(0));
        assert!(is_process_alive_strict(std::process::id()));
    }
}
