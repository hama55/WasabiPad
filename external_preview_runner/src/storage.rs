use super::*;

pub fn saved_preview_dir(input_path: &Path) -> Option<PathBuf> {
    let parent = input_path.parent()?;
    let file_name = input_path.file_name()?.to_str()?;
    if file_name.is_empty() {
        return None;
    }
    Some(parent.join(format!("{file_name}.wasabi-preview")))
}

#[allow(dead_code)]
pub fn saved_output(
    input_path: &Path,
    format: ExternalPreviewFormat,
) -> Result<Option<PathBuf>, String> {
    let canonical_input = validate_input_path(input_path)?;
    let Some(saved_dir) = saved_preview_dir(input_path) else {
        return Ok(None);
    };
    let meta = match fs::symlink_metadata(&saved_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "Could not inspect saved external preview directory: {error}"
            ))
        }
    };
    if is_symlink_or_reparse_point(&meta) {
        return Err(
            "保存済み外部プレビューのフォルダにシンボリックリンクは使用できません".to_owned(),
        );
    }
    if !meta.is_dir() {
        return Ok(None);
    }
    let canonical_parent = canonical_input
        .parent()
        .ok_or_else(|| "External preview input has no parent directory".to_owned())?;
    let canonical_saved_dir = canonical_directory(&saved_dir, "saved external preview directory")?;
    if !canonical_saved_dir.starts_with(canonical_parent) {
        return Err("保存済み外部プレビューのフォルダが親フォルダ外を参照しています".to_owned());
    }
    let entry_path = saved_dir.join(format!("index.{}", format.extension()));
    let entry_meta = match fs::symlink_metadata(&entry_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "Could not inspect saved external preview entry: {error}"
            ))
        }
    };
    if is_symlink_or_reparse_point(&entry_meta) {
        return Err(
            "保存済み外部プレビューの入口ファイルにシンボリックリンクは使用できません".to_owned(),
        );
    }
    if !entry_meta.is_file() {
        return Ok(None);
    }
    validate_output_tree_with_marker(
        &saved_dir,
        &canonical_saved_dir,
        &AtomicBool::new(false),
        false,
    )?;
    let _ = verify_output(&entry_path, &canonical_saved_dir)?;
    Ok(Some(strip_windows_verbatim_prefix_local(&entry_path)))
}

pub fn existing_output(input_path: &Path, format: ExternalPreviewFormat) -> Option<PathBuf> {
    let output = input_path.with_extension(format.extension());
    let meta = fs::symlink_metadata(&output).ok()?;
    if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return None;
    }
    let canonical_input = input_path.canonicalize().ok()?;
    let canonical_parent = canonical_input.parent()?;
    let canonical_output = output.canonicalize().ok()?;
    if canonical_output == canonical_input || canonical_output.parent() != Some(canonical_parent) {
        return None;
    }
    Some(output)
}

pub fn cleanup_job(output_path: &Path, work_root: &Path) -> Result<(), String> {
    let root = canonical_directory(work_root, "external preview work root")?;
    let job_path = output_path
        .parent()
        .ok_or_else(|| "External preview output has no job directory".to_owned())?;
    if !job_path.exists() {
        return Ok(());
    }
    let job = canonical_directory(job_path, "external preview job directory")?;
    if job.parent() != Some(root.as_path())
        || job_owner_pid(&job).is_none()
        || !is_regular_file(&job.join(JOB_MARKER))
    {
        return Err("Refusing to delete a non-WasabiPad external preview directory".to_owned());
    }
    fs::remove_dir_all(job)
        .map_err(|error| format!("Could not clean external preview job: {error}"))
}

pub(super) fn validate_input_path(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("External preview input path must be absolute".to_owned());
    }
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("Could not resolve external preview input: {error}"))?;
    if !is_regular_file(&canonical) {
        return Err("External preview input is not a regular file".to_owned());
    }
    Ok(canonical)
}

pub(super) fn input_key(path: &Path) -> String {
    let value = path.to_string_lossy().into_owned();
    if cfg!(windows) {
        value.to_ascii_lowercase()
    } else {
        value
    }
}

pub(super) fn validate_executable(executable: &Path) -> Result<(), String> {
    if executable.as_os_str().is_empty()
        || executable.to_string_lossy().chars().any(char::is_control)
    {
        return Err(
            "External preview executable is empty or contains control characters".to_owned(),
        );
    }
    if executable.is_absolute()
        || executable
            .components()
            .eq([Component::Normal(executable.as_os_str())])
    {
        Ok(())
    } else {
        Err("External preview executable must be an absolute path or a PATH command".to_owned())
    }
}

pub(super) fn replace_template(template: &str, input_path: &Path, output_path: &Path) -> String {
    let input = input_path.to_string_lossy();
    let output = output_path.to_string_lossy();
    let mut result = String::with_capacity(template.len());
    let mut rest = template;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("{file}") {
            result.push_str(&input);
            rest = after;
        } else if let Some(after) = rest.strip_prefix("{output}") {
            result.push_str(&output);
            rest = after;
        } else {
            let step = rest.chars().next().map(char::len_utf8).unwrap_or(1);
            let next_brace = rest[step..].find('{').map(|offset| offset + step);
            let split_at = next_brace.unwrap_or(rest.len());
            result.push_str(&rest[..split_at]);
            rest = &rest[split_at..];
        }
    }
    result
}

pub(super) struct JobDirectory {
    pub(super) path: PathBuf,
    pub(super) canonical_path: PathBuf,
    pub(super) keep: bool,
}

impl Drop for JobDirectory {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

pub(super) fn create_job_directory(work_root: &Path) -> Result<JobDirectory, String> {
    let root = absolute_path(work_root)
        .map_err(|error| format!("Could not resolve external preview work root: {error}"))?;
    fs::create_dir_all(&root)
        .map_err(|error| format!("Could not create external preview work root: {error}"))?;
    let canonical_root = canonical_directory(&root, "external preview work root")?;
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = DirBuilder::new();
        builder.mode(0o700);
        builder
    };
    #[cfg(not(unix))]
    let builder = DirBuilder::new();

    for _ in 0..32 {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
        let path = root.join(format!(
            "{JOB_PREFIX}{}-{timestamp}-{id}",
            std::process::id()
        ));
        match builder.create(&path) {
            Ok(()) => {
                let canonical_path = fs::canonicalize(&path).map_err(|error| {
                    format!("Could not resolve external preview job directory: {error}")
                })?;
                if !canonical_path.starts_with(&canonical_root) {
                    let _ = fs::remove_dir_all(&path);
                    return Err("External preview job directory escaped its work root".to_owned());
                }
                if let Err(error) = create_job_marker(&path) {
                    let _ = fs::remove_dir_all(&path);
                    return Err(error);
                }
                return Ok(JobDirectory {
                    path,
                    canonical_path,
                    keep: false,
                });
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "Could not create external preview job directory: {error}"
                ));
            }
        }
    }
    Err("Could not reserve a unique external preview job directory".to_owned())
}

pub(super) fn create_job_marker(path: &Path) -> Result<(), String> {
    File::create_new(path.join(JOB_MARKER))
        .map(|_| ())
        .map_err(|error| format!("Could not mark external preview job directory: {error}"))
}

pub(super) fn verify_output(path: &Path, canonical_job: &Path) -> Result<PathBuf, String> {
    // This is the WasabiPad-side guarantee: the entry output exists as a regular file in this job.
    // HTML validity and application-specific meaning belong to the external adapter/browser.
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("External preview output is missing: {error}"))?;
    if !canonical.starts_with(canonical_job) || !is_regular_file(&canonical) {
        return Err("External preview output is outside its job directory".to_owned());
    }
    Ok(canonical)
}

pub(super) fn validate_output_tree(
    job_root: &Path,
    canonical_job_root: &Path,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    validate_output_tree_with_marker(job_root, canonical_job_root, cancelled, true)
}

pub(super) fn validate_output_tree_with_marker(
    job_root: &Path,
    canonical_job_root: &Path,
    cancelled: &AtomicBool,
    skip_job_marker: bool,
) -> Result<(), String> {
    let mut directories = vec![job_root.to_path_buf()];

    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(&directory)
            .map_err(|error| format!("Could not list external preview output: {error}"))?
        {
            if cancelled.load(Ordering::Acquire) {
                return Err("External preview cancelled".to_owned());
            }
            let entry = entry
                .map_err(|error| format!("Could not inspect external preview output: {error}"))?;
            let path = entry.path();
            if skip_job_marker && path == job_root.join(JOB_MARKER) {
                continue;
            }

            let metadata = fs::symlink_metadata(&path)
                .map_err(|error| format!("Could not inspect external preview output: {error}"))?;
            if is_symlink_or_reparse_point(&metadata) {
                return Err("External preview output contains a symbolic link".to_owned());
            }
            let canonical_path = fs::canonicalize(&path)
                .map_err(|error| format!("Could not resolve external preview output: {error}"))?;
            if !canonical_path.starts_with(canonical_job_root) {
                return Err("External preview output escaped its job directory".to_owned());
            }

            if metadata.is_dir() {
                directories.push(path);
            } else if !metadata.is_file() {
                return Err("External preview output contains a non-file entry".to_owned());
            }
        }
    }

    Ok(())
}

pub fn is_symlink_or_reparse_point(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

pub(super) struct StagingDirGuard {
    pub(super) path: PathBuf,
    pub(super) keep: bool,
}

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

pub(super) fn reserve_unique_sibling_path(parent: &Path, prefix: &str) -> PathBuf {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
    parent.join(format!("{prefix}{}-{timestamp}-{id}", std::process::id()))
}

pub(super) fn create_staging_directory(parent: &Path, prefix: &str) -> Result<PathBuf, String> {
    let builder = DirBuilder::new();
    for _ in 0..32 {
        let path = reserve_unique_sibling_path(parent, prefix);
        match builder.create(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "保存用の一時フォルダを作成できませんでした: {error}"
                ));
            }
        }
    }
    Err("保存用の一時フォルダ名を確保できませんでした".to_owned())
}

pub(super) fn copy_output_tree(source_root: &Path, target_root: &Path) -> Result<(), String> {
    let mut stack = vec![(source_root.to_path_buf(), target_root.to_path_buf(), true)];
    while let Some((src_dir, dst_dir, is_root)) = stack.pop() {
        for entry in fs::read_dir(&src_dir)
            .map_err(|error| format!("保存元の外部プレビューを読み取れませんでした: {error}"))?
        {
            let entry = entry.map_err(|error| {
                format!("保存元の外部プレビューを読み取れませんでした: {error}")
            })?;
            let name = entry.file_name();
            if is_root {
                if let Some(name_str) = name.to_str() {
                    if name_str == JOB_MARKER
                        || name_str == STDOUT_CAPTURE_FILE
                        || name_str == STDERR_CAPTURE_FILE
                    {
                        continue;
                    }
                }
            }
            let src_path = entry.path();
            let dst_path = dst_dir.join(&name);
            let meta = fs::symlink_metadata(&src_path)
                .map_err(|error| format!("保存元の情報を読み取れませんでした: {error}"))?;
            if is_symlink_or_reparse_point(&meta) {
                return Err("保存元にシンボリックリンクが含まれるため保存できません".to_owned());
            }
            if meta.is_dir() {
                fs::create_dir(&dst_path).map_err(|error| {
                    format!("保存先サブフォルダを作成できませんでした: {error}")
                })?;
                stack.push((src_path, dst_path, false));
            } else if meta.is_file() {
                fs::copy(&src_path, &dst_path).map_err(|error| {
                    format!("保存先へファイルをコピーできませんでした: {error}")
                })?;
            } else {
                return Err("保存元に通常ファイル以外の項目が含まれるため保存できません".to_owned());
            }
        }
    }
    Ok(())
}

pub(super) fn rename_dir_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut last_error = None;
    for attempt in 0..3 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                if attempt < 2 {
                    thread::sleep(Duration::from_millis(30));
                }
            }
        }
    }
    Err(last_error.unwrap_or_else(|| io::Error::other("rename failed")))
}

pub(super) fn remove_dir_all_with_retry(path: &Path) -> io::Result<()> {
    let mut last_error = None;
    for attempt in 0..3 {
        match fs::remove_dir_all(path) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                if attempt < 2 {
                    thread::sleep(Duration::from_millis(30));
                }
            }
        }
    }
    Err(last_error.unwrap_or_else(|| io::Error::other("remove_dir_all failed")))
}

pub(super) fn canonical_directory(path: &Path, label: &str) -> Result<PathBuf, String> {
    let canonical =
        fs::canonicalize(path).map_err(|error| format!("Could not resolve {label}: {error}"))?;
    if !canonical.is_dir() {
        return Err(format!("{label} is not a directory"));
    }
    Ok(canonical)
}

pub(super) fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_file())
        .unwrap_or(false)
}

pub(super) fn strip_windows_verbatim_prefix_local(path: &Path) -> PathBuf {
    crate::os_util::strip_windows_verbatim_prefix_path(path)
}

pub(super) fn absolute_path(path: &Path) -> io::Result<PathBuf> {
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(std::env::current_dir()?.join(path))
    }
}

pub(super) fn cleanup_active_job_dir(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    let meta = match fs::symlink_metadata(dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "Could not inspect active external preview job: {error}"
            ))
        }
    };
    if is_symlink_or_reparse_point(&meta)
        || job_owner_pid(dir).is_none()
        || !is_regular_file(&dir.join(JOB_MARKER))
    {
        return Ok(());
    }
    remove_dir_all_with_retry(dir)
        .map_err(|error| format!("Could not clean active external preview job: {error}"))
}
