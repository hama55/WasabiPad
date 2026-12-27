pub(crate) use wasabipad_core::{
    prepare_external_command, ExternalCommandRequest, PreparedExternalCommand,
};

#[cfg(target_os = "windows")]
pub(super) fn spawn_command_line(command: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError};
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
    };

    let mut command_line: Vec<u16> = OsStr::new(command)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut startup_info = unsafe { std::mem::zeroed::<STARTUPINFOW>() };
    startup_info.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut process_info = unsafe { std::mem::zeroed::<PROCESS_INFORMATION>() };
    let created = unsafe {
        CreateProcessW(
            std::ptr::null(),
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            0,
            std::ptr::null(),
            std::ptr::null(),
            &startup_info,
            &mut process_info,
        )
    };
    if created == 0 {
        let error = unsafe { GetLastError() };
        return Err(std::io::Error::from_raw_os_error(error as i32).to_string());
    }

    unsafe {
        let _ = CloseHandle(process_info.hThread);
        let _ = CloseHandle(process_info.hProcess);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn run_external_command(
    request: ExternalCommandRequest,
    window: tauri::WebviewWindow,
) -> Result<(), crate::ipc_error::IpcError> {
    crate::access::require_main_window(&window)?;
    #[cfg(target_os = "windows")]
    {
        let settings = wasabipad_core::load_settings()?;
        crate::access::validate_registered_command_against_settings(
            &settings,
            &request.prefix,
            &request.command,
            &request.value_kind,
        )?;
        match prepare_external_command(&request)? {
            PreparedExternalCommand::Direct { executable, args } => {
                std::process::Command::new(executable).args(args).spawn()?;
                Ok(())
            }
            PreparedExternalCommand::ShellCommandLine(command_line) => {
                spawn_command_line(&command_line).map_err(Into::into)
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = request;
        Err("この機能はWindowsでのみ使用できます".into())
    }
}
