use super::*;

pub fn default_work_root() -> PathBuf {
    std::env::temp_dir()
        .join("WasabiPad")
        .join("external-preview")
}

pub fn cleanup_stale_jobs(work_root: &Path) -> Result<(), String> {
    let root = absolute_path(work_root)
        .map_err(|error| format!("Could not resolve external preview work root: {error}"))?;
    if !root.exists() {
        return Ok(());
    }
    let root = canonical_directory(&root, "external preview work root")?;
    for entry in fs::read_dir(&root)
        .map_err(|error| format!("Could not inspect external preview work root: {error}"))?
    {
        let entry =
            entry.map_err(|error| format!("Could not inspect external preview job: {error}"))?;
        let path = entry.path();
        let entry_meta = fs::symlink_metadata(&path)
            .map_err(|error| format!("Could not inspect external preview job: {error}"))?;
        if is_symlink_or_reparse_point(&entry_meta) || !entry_meta.file_type().is_dir() {
            continue;
        }
        let Some(owner_pid) = job_owner_pid(&path) else {
            continue;
        };
        let marker_meta = match fs::symlink_metadata(path.join(JOB_MARKER)) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if is_symlink_or_reparse_point(&marker_meta) || !marker_meta.file_type().is_file() {
            continue;
        }
        if process_is_running(owner_pid) {
            // PID reuse can retain an orphan until that unrelated process exits; never risk a live viewer.
            continue;
        }
        fs::remove_dir_all(path)
            .map_err(|error| format!("Could not clean stale external preview job: {error}"))?;
    }
    Ok(())
}

pub(super) fn job_owner_pid(path: &Path) -> Option<u32> {
    let mut parts = path
        .file_name()?
        .to_str()?
        .strip_prefix(JOB_PREFIX)?
        .split('-');
    let pid = parts.next()?.parse().ok()?;
    parts.next()?.parse::<u128>().ok()?;
    parts.next()?.parse::<u64>().ok()?;
    parts.next().is_none().then_some(pid)
}

pub(super) fn process_is_running(pid: u32) -> bool {
    crate::os_util::is_process_running_conservative(pid)
}

pub const DEFAULT_EXECUTION_TIMEOUT: Duration = Duration::from_secs(120);

struct ChildPidGuard<'a> {
    runtime: Option<&'a Arc<Mutex<ActiveRuntime>>>,
}

impl<'a> ChildPidGuard<'a> {
    fn new(runtime: Option<&'a Arc<Mutex<ActiveRuntime>>>, pid: u32) -> Self {
        if let Some(rt) = runtime {
            if let Ok(mut guard) = rt.lock() {
                guard.pid = Some(pid);
            }
        }
        Self { runtime }
    }
}

impl Drop for ChildPidGuard<'_> {
    fn drop(&mut self) {
        if let Some(rt) = self.runtime {
            if let Ok(mut guard) = rt.lock() {
                guard.pid = None;
            }
        }
    }
}

#[allow(dead_code)]
pub fn run_external_preview(
    executable: &Path,
    args: &[String],
    input_path: &Path,
    output_format: ExternalPreviewFormat,
    work_root: &Path,
    cancelled: &AtomicBool,
) -> Result<ExternalPreviewResult, String> {
    run_external_preview_internal(
        executable,
        args,
        input_path,
        output_format,
        work_root,
        cancelled,
        DEFAULT_EXECUTION_TIMEOUT,
        None,
    )
}

#[allow(dead_code)]
pub fn run_external_preview_with_timeout(
    executable: &Path,
    args: &[String],
    input_path: &Path,
    output_format: ExternalPreviewFormat,
    work_root: &Path,
    cancelled: &AtomicBool,
    timeout: Duration,
) -> Result<ExternalPreviewResult, String> {
    run_external_preview_internal(
        executable,
        args,
        input_path,
        output_format,
        work_root,
        cancelled,
        timeout,
        None,
    )
}

#[allow(dead_code)]
pub fn run_external_preview_in_memory_with_limit(
    executable: &Path,
    args: &[String],
    input_path: &Path,
    cancelled: &AtomicBool,
    max_output_bytes: usize,
) -> Result<Arc<Vec<u8>>, String> {
    run_external_preview_in_memory_internal(
        executable,
        args,
        input_path,
        cancelled,
        DEFAULT_EXECUTION_TIMEOUT,
        None,
        max_output_bytes,
    )
}

#[allow(dead_code)]
pub fn run_external_preview_in_memory_with_runtime(
    executable: &Path,
    args: &[String],
    input_path: &Path,
    cancelled: &AtomicBool,
    runtime: Option<&Arc<Mutex<ActiveRuntime>>>,
) -> Result<Arc<Vec<u8>>, String> {
    run_external_preview_in_memory_internal(
        executable,
        args,
        input_path,
        cancelled,
        DEFAULT_EXECUTION_TIMEOUT,
        runtime,
        MAX_MEMORY_OUTPUT_BYTES,
    )
}

fn read_bounded_stderr<R: Read>(mut reader: R) -> CapturedStream {
    let mut ring = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 8192];
    let mut read_error = None;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                ring.extend_from_slice(&buf[..n]);
                if ring.len() > MAX_CAPTURED_STREAM_BYTES {
                    let excess = ring.len() - MAX_CAPTURED_STREAM_BYTES;
                    ring.drain(..excess);
                    truncated = true;
                }
            }
            Err(error) => {
                read_error = Some(error.to_string());
                break;
            }
        }
    }
    CapturedStream {
        bytes: ring,
        truncated,
        error: read_error,
    }
}

#[allow(dead_code)]
pub fn run_command_output_in_memory(
    executable: &Path,
    resolved_args: &[String],
    working_dir: &Path,
    cancelled: &AtomicBool,
    runtime: Option<&Arc<Mutex<ActiveRuntime>>>,
) -> Result<Arc<Vec<u8>>, CapturedFailure> {
    execute_command_in_memory(
        executable,
        resolved_args,
        working_dir,
        cancelled,
        DEFAULT_EXECUTION_TIMEOUT,
        runtime,
        MAX_MEMORY_OUTPUT_BYTES,
    )
}

#[allow(dead_code)]
pub fn run_command_output_to_file<F>(
    executable: &Path,
    build_args: F,
    output_format: ExternalPreviewFormat,
    work_root: &Path,
    cancelled: &AtomicBool,
    runtime: Option<&Arc<Mutex<ActiveRuntime>>>,
) -> Result<ExternalPreviewResult, CapturedFailure>
where
    F: FnOnce(&Path) -> Vec<String>,
{
    execute_command_to_file(
        executable,
        build_args,
        output_format,
        work_root,
        cancelled,
        DEFAULT_EXECUTION_TIMEOUT,
        runtime,
    )
}

fn run_external_preview_in_memory_internal(
    executable: &Path,
    args: &[String],
    input_path: &Path,
    cancelled: &AtomicBool,
    timeout: Duration,
    runtime: Option<&Arc<Mutex<ActiveRuntime>>>,
    max_output_bytes: usize,
) -> Result<Arc<Vec<u8>>, String> {
    if cancelled.load(Ordering::Acquire) {
        return Err("External preview cancelled".to_owned());
    }
    validate_executable(executable)?;
    if !args.iter().any(|arg| arg.contains("{file}")) {
        return Err("External preview arguments must include {file}".to_owned());
    }
    if args.iter().any(|arg| arg.contains("{output}")) {
        return Err("メモリ出力方式の外部プレビュー引数に {output} は指定できません".to_owned());
    }
    let input_path = validate_input_path(input_path)?;
    let working_dir = input_path
        .parent()
        .ok_or_else(|| "External preview input has no parent directory".to_owned())?;
    let empty_output = PathBuf::new();
    let resolved_args = args
        .iter()
        .map(|arg| replace_template(arg, &input_path, &empty_output))
        .collect::<Vec<_>>();
    execute_command_in_memory(
        executable,
        &resolved_args,
        working_dir,
        cancelled,
        timeout,
        runtime,
        max_output_bytes,
    )
    .map_err(CapturedFailure::into_error_string)
}

fn execute_command_in_memory(
    executable: &Path,
    resolved_args: &[String],
    working_dir: &Path,
    cancelled: &AtomicBool,
    timeout: Duration,
    runtime: Option<&Arc<Mutex<ActiveRuntime>>>,
    max_output_bytes: usize,
) -> Result<Arc<Vec<u8>>, CapturedFailure> {
    if cancelled.load(Ordering::Acquire) {
        return Err(CapturedFailure::message_only(
            "External preview cancelled".to_owned(),
        ));
    }
    validate_executable(executable).map_err(CapturedFailure::message_only)?;

    let mut command = Command::new(executable);
    command
        .args(resolved_args)
        .current_dir(working_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    if cancelled.load(Ordering::Acquire) {
        return Err(CapturedFailure::message_only(
            "External preview cancelled".to_owned(),
        ));
    }
    let mut child = command.spawn().map_err(|error| {
        CapturedFailure::message_only(format!("Could not start external preview: {error}"))
    })?;
    let _pid_guard = ChildPidGuard::new(runtime, child.id());

    let stdout_pipe = child.stdout.take().ok_or_else(|| {
        CapturedFailure::message_only("Could not capture external preview stdout pipe".to_owned())
    })?;
    let stderr_pipe = child.stderr.take().ok_or_else(|| {
        CapturedFailure::message_only("Could not capture external preview stderr pipe".to_owned())
    })?;

    let stdout_exceeded = Arc::new(AtomicBool::new(false));
    let stdout_exceeded_reader = stdout_exceeded.clone();
    let stdout_handle = thread::spawn(move || -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        let mut reader = stdout_pipe.take((max_output_bytes as u64).saturating_add(1));
        reader
            .read_to_end(&mut out)
            .map_err(|error| format!("Could not read external preview stdout: {error}"))?;
        if out.len() > max_output_bytes {
            stdout_exceeded_reader.store(true, Ordering::Release);
            out.clear();
        }
        Ok(out)
    });
    let stderr_handle = thread::spawn(move || read_bounded_stderr(stderr_pipe));

    let started_at = Instant::now();
    let status = loop {
        if cancelled.load(Ordering::Acquire) {
            let message = stop_child(&mut child, "External preview cancelled".to_owned());
            let _ = stdout_handle.join();
            let stderr = stderr_handle.join().ok();
            return Err(CapturedFailure::from_streams(message, None, stderr));
        }
        if stdout_exceeded.load(Ordering::Acquire) {
            let message = stop_child(
                &mut child,
                format!(
                    "外部プレビューの出力が上限 ({} MiB) を超えました",
                    (max_output_bytes / (1024 * 1024)).max(1)
                ),
            );
            let _ = stdout_handle.join();
            let stderr = stderr_handle.join().ok();
            return Err(CapturedFailure::from_streams(message, None, stderr));
        }
        if started_at.elapsed() >= timeout {
            let message = stop_child(
                &mut child,
                format!(
                    "External preview timed out after {} seconds",
                    timeout.as_secs().max(1)
                ),
            );
            let _ = stdout_handle.join();
            let stderr = stderr_handle.join().ok();
            return Err(CapturedFailure::from_streams(message, None, stderr));
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => thread::sleep(POLL_INTERVAL),
            Err(error) => {
                let message = stop_child(
                    &mut child,
                    format!("Could not wait for external preview: {error}"),
                );
                let _ = stdout_handle.join();
                let stderr = stderr_handle.join().ok();
                return Err(CapturedFailure::from_streams(message, None, stderr));
            }
        }
    };
    drop(_pid_guard);

    let stdout_result = stdout_handle.join().map_err(|_| {
        CapturedFailure::message_only("External preview stdout reader panicked".to_owned())
    })?;
    let stderr_captured = stderr_handle.join().ok();

    if cancelled.load(Ordering::Acquire) {
        return Err(CapturedFailure::message_only(
            "External preview cancelled".to_owned(),
        ));
    }
    if stdout_exceeded.load(Ordering::Acquire) {
        return Err(CapturedFailure::from_streams(
            format!(
                "外部プレビューの出力が上限 ({} MiB) を超えました",
                (max_output_bytes / (1024 * 1024)).max(1)
            ),
            None,
            stderr_captured,
        ));
    }
    if !status.success() {
        return Err(CapturedFailure::from_streams(
            format!("External preview exited with {status}"),
            None,
            stderr_captured,
        ));
    }
    let bytes = stdout_result.map_err(|error| {
        CapturedFailure::from_streams(
            error,
            None,
            stderr_captured.as_ref().map(|s| CapturedStream {
                bytes: s.bytes.clone(),
                truncated: s.truncated,
                error: s.error.clone(),
            }),
        )
    })?;
    if bytes.is_empty() {
        return Err(CapturedFailure::from_streams(
            "外部プレビューが標準出力へ結果を出力しませんでした。".to_owned(),
            None,
            stderr_captured,
        ));
    }
    Ok(Arc::new(bytes))
}

#[allow(dead_code)]
pub fn run_external_preview_with_runtime(
    executable: &Path,
    args: &[String],
    input_path: &Path,
    output_format: ExternalPreviewFormat,
    work_root: &Path,
    cancelled: &AtomicBool,
    runtime: Option<&Arc<Mutex<ActiveRuntime>>>,
) -> Result<ExternalPreviewResult, String> {
    run_external_preview_internal(
        executable,
        args,
        input_path,
        output_format,
        work_root,
        cancelled,
        DEFAULT_EXECUTION_TIMEOUT,
        runtime,
    )
}

#[allow(clippy::too_many_arguments)]
fn run_external_preview_internal(
    executable: &Path,
    args: &[String],
    input_path: &Path,
    output_format: ExternalPreviewFormat,
    work_root: &Path,
    cancelled: &AtomicBool,
    timeout: Duration,
    runtime: Option<&Arc<Mutex<ActiveRuntime>>>,
) -> Result<ExternalPreviewResult, String> {
    if cancelled.load(Ordering::Acquire) {
        return Err("External preview cancelled".to_owned());
    }
    let input_path = validate_input_path(input_path)?;
    execute_command_to_file(
        executable,
        |output_path| {
            args.iter()
                .map(|arg| replace_template(arg, &input_path, output_path))
                .collect()
        },
        output_format,
        work_root,
        cancelled,
        timeout,
        runtime,
    )
    .map_err(CapturedFailure::into_error_string)
}

fn execute_command_to_file<F>(
    executable: &Path,
    build_args: F,
    output_format: ExternalPreviewFormat,
    work_root: &Path,
    cancelled: &AtomicBool,
    timeout: Duration,
    runtime: Option<&Arc<Mutex<ActiveRuntime>>>,
) -> Result<ExternalPreviewResult, CapturedFailure>
where
    F: FnOnce(&Path) -> Vec<String>,
{
    if cancelled.load(Ordering::Acquire) {
        return Err(CapturedFailure::message_only(
            "External preview cancelled".to_owned(),
        ));
    }
    validate_executable(executable).map_err(CapturedFailure::message_only)?;
    let mut job = create_job_directory(work_root).map_err(CapturedFailure::message_only)?;
    if let Some(rt) = runtime {
        if let Ok(mut guard) = rt.lock() {
            guard.job_dir = Some(job.path.clone());
        }
    }
    let output_path = job
        .path
        .join(format!("index.{}", output_format.extension()));
    let resolved_args = build_args(&output_path);
    let stdout_path = job.path.join(STDOUT_CAPTURE_FILE);
    let stderr_path = job.path.join(STDERR_CAPTURE_FILE);
    let stdout = File::create(&stdout_path).map_err(|error| {
        CapturedFailure::message_only(format!(
            "Could not capture external preview stdout: {error}"
        ))
    })?;
    let stderr = File::create(&stderr_path).map_err(|error| {
        CapturedFailure::message_only(format!(
            "Could not capture external preview stderr: {error}"
        ))
    })?;

    let mut command = Command::new(executable);
    command
        .args(resolved_args)
        .current_dir(&job.path)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Keep console adapters invisible while their output is captured to files.
        command.creation_flags(CREATE_NO_WINDOW);
    }

    if cancelled.load(Ordering::Acquire) {
        return Err(CapturedFailure::message_only(
            "External preview cancelled".to_owned(),
        ));
    }
    let mut child = command.spawn().map_err(|error| {
        CapturedFailure::message_only(format!("Could not start external preview: {error}"))
    })?;
    let _pid_guard = ChildPidGuard::new(runtime, child.id());
    let started_at = Instant::now();
    let status = loop {
        if cancelled.load(Ordering::Acquire) {
            let message = stop_child(&mut child, "External preview cancelled".to_owned());
            return Err(CapturedFailure::from_streams(
                message,
                capture_stream(&stdout_path),
                capture_stream(&stderr_path),
            ));
        }
        if started_at.elapsed() >= timeout {
            let message = stop_child(
                &mut child,
                format!(
                    "External preview timed out after {} seconds",
                    timeout.as_secs().max(1)
                ),
            );
            return Err(CapturedFailure::from_streams(
                message,
                capture_stream(&stdout_path),
                capture_stream(&stderr_path),
            ));
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                thread::sleep(POLL_INTERVAL);
            }
            Err(error) => {
                let message = stop_child(
                    &mut child,
                    format!("Could not wait for external preview: {error}"),
                );
                return Err(CapturedFailure::from_streams(
                    message,
                    capture_stream(&stdout_path),
                    capture_stream(&stderr_path),
                ));
            }
        }
    };
    drop(_pid_guard);

    if cancelled.load(Ordering::Acquire) {
        return Err(CapturedFailure::message_only(
            "External preview cancelled".to_owned(),
        ));
    }
    if !status.success() {
        return Err(CapturedFailure::from_streams(
            format!("External preview exited with {status}"),
            capture_stream(&stdout_path),
            capture_stream(&stderr_path),
        ));
    }
    let captured_stdout = capture_stream(&stdout_path);
    let captured_stderr = capture_stream(&stderr_path);
    if let Err(error) = validate_output_tree(&job.path, &job.canonical_path, cancelled) {
        return Err(CapturedFailure::from_streams(
            error,
            captured_stdout,
            captured_stderr,
        ));
    }
    let output_path = match verify_output(&output_path, &job.canonical_path) {
        Ok(path) => path,
        Err(error) => {
            return Err(CapturedFailure::from_streams(
                error,
                captured_stdout,
                captured_stderr,
            ))
        }
    };
    for path in [&stdout_path, &stderr_path] {
        if let Err(error) = fs::remove_file(path) {
            return Err(CapturedFailure::from_streams(
                format!("Could not remove external preview log file: {error}"),
                captured_stdout,
                captured_stderr,
            ));
        }
    }
    if cancelled.load(Ordering::Acquire) {
        return Err(CapturedFailure::message_only(
            "External preview cancelled".to_owned(),
        ));
    }
    job.keep = true;
    Ok(ExternalPreviewResult { output_path })
}

fn stop_child(child: &mut Child, reason: String) -> String {
    terminate_child(child);
    let wait_error = child.wait().err();
    if let Some(error) = wait_error {
        format!("{reason}; could not reap external preview process: {error}")
    } else {
        reason
    }
}

#[cfg(windows)]
pub fn resolve_system_root_executable(
    system_root: Option<&std::ffi::OsStr>,
    relative: &str,
) -> PathBuf {
    let base = system_root
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    base.join(relative)
}

#[cfg(windows)]
pub fn system_root_executable(relative: &str) -> PathBuf {
    resolve_system_root_executable(std::env::var_os("SystemRoot").as_deref(), relative)
}

#[cfg(windows)]
pub(super) fn terminate_pid(pid: u32) {
    if pid == 0 {
        return;
    }
    let id = pid.to_string();
    let mut taskkill = Command::new(system_root_executable(r"System32\taskkill.exe"));
    use std::os::windows::process::CommandExt;
    taskkill.creation_flags(CREATE_NO_WINDOW);
    let _ = taskkill
        .args(["/PID", &id, "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !process.is_null() {
            WaitForSingleObject(process, 2000);
            CloseHandle(process);
        }
    }
}

#[cfg(unix)]
pub(super) fn terminate_pid(pid: u32) {
    if let Ok(pid) = libc::pid_t::try_from(pid) {
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
    }
}

#[cfg(not(any(windows, unix)))]
pub(super) fn terminate_pid(_pid: u32) {}

#[cfg(windows)]
pub(super) fn terminate_child(child: &mut Child) {
    terminate_pid(child.id());
    let _ = child.kill();
}

#[cfg(not(windows))]
pub(super) fn terminate_child(child: &mut Child) {
    let _ = child.kill();
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 終了済み外部プレビュージョブの安全な孤児ディレクトリ回収
    // Scenario: JOB_MARKER が実ファイルとして存在するジョブディレクトリのみ削除し、マーカー無しディレクトリは保護する
    // Given: 終了済み PID 名のディレクトリ2件（片方は JOB_MARKER あり、片方は JOB_MARKER なし）
    // When: cleanup_stale_jobs を実行する
    // Then: JOB_MARKER ありのディレクトリのみ削除され、マーカー無しディレクトリは残存する
    #[test]
    fn cleanup_stale_jobs_requires_regular_job_marker_file() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad-stale-marker-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let with_marker = root.join("external-preview-job-999999-1-1");
        let without_marker = root.join("external-preview-job-999999-1-2");
        fs::create_dir_all(&with_marker).unwrap();
        fs::create_dir_all(&without_marker).unwrap();
        fs::write(with_marker.join(JOB_MARKER), "marker").unwrap();

        cleanup_stale_jobs(&root).unwrap();

        assert!(!with_marker.exists());
        assert!(without_marker.exists());
        let _ = fs::remove_dir_all(&root);
    }

    // Feature: コマンド出力ビューアの終了競合時のメモリ出力回収
    // Scenario: finish_command_memory_success 完了直後に cancel(request_id) が呼ばれてもメモリ出力が解放される
    // Given: register_command_output と finish_command_memory_success でメモリ出力が登録済み
    // When: 同じ request_id で cancel を呼ぶ
    // Then: get_memory_output が None を返しメモリ出力が解放される
    #[test]
    fn cancel_releases_completed_command_memory_output() {
        let operations = ExternalPreviewOperations::default();
        let cancelled = operations
            .register_command_output("cmd-mem-cancel")
            .unwrap();
        let virtual_path = operations
            .finish_command_memory_success(
                "cmd-mem-cancel",
                &cancelled,
                ExternalPreviewFormat::Html,
                Arc::new(b"<p>done</p>".to_vec()),
            )
            .unwrap();
        assert!(operations.get_memory_output(&virtual_path).is_some());

        operations.cancel("cmd-mem-cancel").unwrap();
        assert!(operations.get_memory_output(&virtual_path).is_none());
    }
}
