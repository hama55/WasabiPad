use super::*;

#[derive(Clone, Default)]
pub struct ExternalPreviewOperations {
    jobs: Arc<Mutex<JobRegistry>>,
    cleaned_work_roots: Arc<Mutex<HashSet<PathBuf>>>,
}

impl ExternalPreviewOperations {
    pub fn register(
        &self,
        request_id: &str,
        input_path: &Path,
    ) -> Result<(Arc<AtomicBool>, PathBuf), String> {
        validate_request_id(request_id)?;
        let input_path = validate_input_path(input_path)?;
        let input_key = input_key(&input_path);
        let cancelled = {
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            jobs.prune_expired();
            if jobs.cancelled_before_start.remove(request_id).is_some() {
                return Err("External preview cancelled".to_owned());
            }
            if jobs.active.contains_key(request_id) || jobs.completed.contains_key(request_id) {
                return Err("An external preview with this request ID already exists.".to_owned());
            }
            if let Some(previous_id) = jobs.latest_by_input.get(&input_key).cloned() {
                if let Some(previous) = jobs.active.get(&previous_id) {
                    previous.cancelled.store(true, Ordering::Release);
                }
            }
            let cancelled = Arc::new(AtomicBool::new(false));
            jobs.active.insert(
                request_id.to_owned(),
                ActiveJob {
                    input_key: input_key.clone(),
                    cancelled: cancelled.clone(),
                    runtime: Arc::new(Mutex::new(ActiveRuntime::default())),
                },
            );
            jobs.latest_by_input
                .insert(input_key, request_id.to_owned());
            cancelled
        };
        Ok((cancelled, input_path))
    }

    #[allow(dead_code)]
    pub fn register_command_output(&self, request_id: &str) -> Result<Arc<AtomicBool>, String> {
        validate_request_id(request_id)?;
        let input_key = format!("command-output://{request_id}");
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
        jobs.prune_expired();
        if jobs.cancelled_before_start.remove(request_id).is_some() {
            return Err("コマンド出力プレビューはキャンセルされました".to_owned());
        }
        if jobs.active.contains_key(request_id) || jobs.completed.contains_key(request_id) {
            return Err("同じリクエストIDのジョブが既に存在します".to_owned());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        jobs.active.insert(
            request_id.to_owned(),
            ActiveJob {
                input_key: input_key.clone(),
                cancelled: cancelled.clone(),
                runtime: Arc::new(Mutex::new(ActiveRuntime::default())),
            },
        );
        jobs.latest_by_input
            .insert(input_key, request_id.to_owned());
        Ok(cancelled)
    }

    #[allow(dead_code)]
    pub fn finish_command_memory_success(
        &self,
        request_id: &str,
        cancelled: &Arc<AtomicBool>,
        output_format: ExternalPreviewFormat,
        bytes: Arc<Vec<u8>>,
    ) -> Result<String, String> {
        self.finish_memory_session_success(request_id, cancelled, output_format, bytes, None, None)
    }

    #[allow(dead_code)]
    pub fn finish_command_file_success(
        &self,
        request_id: &str,
        cancelled: &Arc<AtomicBool>,
        output_path: &Path,
        work_root: &Path,
    ) -> Result<(), String> {
        self.finish_session_success(request_id, cancelled, output_path, work_root, None, None)
    }

    #[allow(dead_code)]
    pub fn discard_command_output(&self, output_path: &Path) {
        let raw = output_path.to_string_lossy();
        if is_memory_output_path(&raw) {
            if let Ok(mut jobs) = self.jobs.lock() {
                jobs.memory_outputs.remove(raw.as_ref());
            }
            return;
        }
        let _ = self.cleanup_output(output_path);
    }

    #[allow(dead_code)]
    pub fn active_runtime(&self, request_id: &str) -> Option<Arc<Mutex<ActiveRuntime>>> {
        let jobs = self.jobs.lock().ok()?;
        jobs.active
            .get(request_id)
            .map(|active| active.runtime.clone())
    }

    pub fn cancel(&self, request_id: &str) -> Result<(), String> {
        let completed_path = {
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            jobs.prune_expired();
            if let Some(active) = jobs.active.get(request_id) {
                let input_key = active.input_key.clone();
                active.cancelled.store(true, Ordering::Release);
                if jobs
                    .latest_by_input
                    .get(&input_key)
                    .is_some_and(|id| id == request_id)
                {
                    jobs.latest_by_input.remove(&input_key);
                }
                None
            } else if let Some(completed) = jobs.completed.get(request_id) {
                Some((completed.output_path.clone(), completed.work_root.clone()))
            } else {
                let command_key = format!("command-output://{request_id}");
                let before_len = jobs.memory_outputs.len();
                jobs.memory_outputs
                    .retain(|_, entry| entry.input_key != command_key);
                if jobs.memory_outputs.len() < before_len {
                    jobs.latest_by_input.remove(&command_key);
                    None
                } else {
                    validate_request_id(request_id)?;
                    if jobs.cancelled_before_start.len() >= MAX_CANCEL_TOMBSTONES {
                        return Err("Too many pending external preview cancellations.".to_owned());
                    }
                    jobs.cancelled_before_start
                        .insert(request_id.to_owned(), Instant::now() + CANCEL_TOMBSTONE_TTL);
                    None
                }
            }
        };
        if let Some((path, work_root)) = completed_path {
            cleanup_job(&path, &work_root)?;
            self.release_output(&path);
        }
        Ok(())
    }

    pub fn cleanup_output(&self, output_path: &Path) -> Result<(), String> {
        let target = {
            let jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            let canonical_target = fs::canonicalize(output_path).ok();
            jobs.completed
                .values()
                .find(|completed| {
                    completed.output_path == output_path
                        || canonical_target
                            .as_ref()
                            .is_some_and(|c| &completed.canonical_output_path == c)
                })
                .map(|completed| (completed.output_path.clone(), completed.work_root.clone()))
        };
        let Some((managed_output, work_root)) = target else {
            return Ok(());
        };
        cleanup_job(&managed_output, &work_root)?;
        self.release_output(&managed_output);
        Ok(())
    }

    #[allow(dead_code)]
    pub fn cleanup_retired_output(&self, output_path: &Path) -> Result<(), String> {
        let raw = output_path.to_string_lossy();
        if is_memory_output_path(&raw) {
            return Ok(());
        }
        let canonical_target = fs::canonicalize(output_path).ok();
        let is_session_retained = {
            let jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            jobs.session_outputs.values().any(|session| {
                session.output_path == output_path
                    || canonical_target
                        .as_ref()
                        .is_some_and(|c| &session.canonical_output_path == c)
            })
        };
        if is_session_retained {
            return Ok(());
        }
        self.cleanup_output(output_path)
    }

    #[allow(dead_code)]
    pub fn discard_output(&self, output_path: &Path) -> Result<(), String> {
        let raw = output_path.to_string_lossy();
        if is_memory_output_path(&raw) {
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            jobs.memory_outputs.remove(raw.as_ref());
            return Ok(());
        }
        let canonical_target = fs::canonicalize(output_path).ok();
        {
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            jobs.session_outputs.retain(|_, session| {
                !(session.output_path == output_path
                    || canonical_target
                        .as_ref()
                        .is_some_and(|c| &session.canonical_output_path == c))
            });
        }
        self.cleanup_output(output_path)
    }

    #[allow(dead_code)]
    pub fn cleanup_all(&self) -> Result<(), String> {
        let (active_runtimes, targets) = {
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            let mut runtimes = Vec::with_capacity(jobs.active.len());
            for active in jobs.active.values() {
                active.cancelled.store(true, Ordering::Release);
                runtimes.push(active.runtime.clone());
            }
            let mut seen = HashSet::new();
            let mut collected = Vec::new();
            for completed in jobs.completed.drain().map(|(_, v)| v) {
                if seen.insert(completed.canonical_output_path.clone()) {
                    collected.push((completed.output_path, completed.work_root));
                }
            }
            for session in jobs.session_outputs.drain().map(|(_, v)| v) {
                if seen.insert(session.canonical_output_path.clone()) {
                    collected.push((session.output_path, session.work_root));
                }
            }
            jobs.memory_outputs.clear();
            jobs.latest_by_input.clear();
            jobs.cancelled_before_start.clear();
            (runtimes, collected)
        };

        let mut errors = Vec::new();
        for runtime in active_runtimes {
            let (pid, job_dir) = {
                if let Ok(mut guard) = runtime.lock() {
                    (guard.pid.take(), guard.job_dir.take())
                } else {
                    (None, None)
                }
            };
            if let Some(pid) = pid {
                terminate_pid(pid);
            }
            if let Some(dir) = job_dir {
                if let Err(error) = cleanup_active_job_dir(&dir) {
                    errors.push(error);
                }
            }
        }
        for (output_path, work_root) in targets {
            if let Err(error) = cleanup_job(&output_path, &work_root) {
                errors.push(error);
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    #[allow(dead_code)]
    pub fn lookup_session_output(
        &self,
        input_path: &Path,
        executable: &str,
        args: &[String],
        output_format: ExternalPreviewFormat,
        output_mode: ExternalPreviewOutputMode,
    ) -> Result<Option<PathBuf>, String> {
        let canonical_input = validate_input_path(input_path)?;
        let key = input_key(&canonical_input);
        let requested_config =
            ExternalPreviewConfigKey::normalized(executable, args, output_format, output_mode);
        if output_mode == ExternalPreviewOutputMode::Memory {
            let current_sha256 = hash_input_file(&canonical_input)?;
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            jobs.memory_access_seq = jobs.memory_access_seq.wrapping_add(1);
            let seq = jobs.memory_access_seq;
            if let Some(entry) = jobs.memory_outputs.values_mut().find(|entry| {
                entry.input_key == key
                    && entry.config == requested_config
                    && entry.input_sha256 == current_sha256
            }) {
                entry.last_used = seq;
                return Ok(Some(PathBuf::from(&entry.output_path)));
            }
            return Ok(None);
        }
        let candidate = {
            let jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            jobs.session_outputs.get(&key).cloned()
        };
        let Some(entry) = candidate else {
            return Ok(None);
        };
        if entry.config != requested_config {
            return Ok(None);
        }
        let current_sha256 = hash_input_file(&canonical_input)?;
        if entry.input_sha256 != current_sha256 {
            return Ok(None);
        }
        let valid = entry
            .output_path
            .parent()
            .and_then(|job_dir| {
                let canonical_job =
                    canonical_directory(job_dir, "external preview job directory").ok()?;
                validate_output_tree(job_dir, &canonical_job, &AtomicBool::new(false)).ok()?;
                verify_output(&entry.output_path, &canonical_job).ok()
            })
            .is_some();
        if !valid {
            if let Ok(mut jobs) = self.jobs.lock() {
                if jobs
                    .session_outputs
                    .get(&key)
                    .is_some_and(|existing| existing.request_id == entry.request_id)
                {
                    jobs.session_outputs.remove(&key);
                }
                jobs.completed.remove(&entry.request_id);
            }
            return Ok(None);
        }
        Ok(Some(strip_windows_verbatim_prefix_local(
            &entry.output_path,
        )))
    }

    #[allow(dead_code)]
    pub fn resolve_reusable_output(
        &self,
        input_path: &Path,
        executable: &str,
        args: &[String],
        output_format: ExternalPreviewFormat,
        output_mode: ExternalPreviewOutputMode,
    ) -> Result<Option<ExternalPreviewResolved>, String> {
        if let Some(path) = saved_output(input_path, output_format)? {
            return Ok(Some(ExternalPreviewResolved {
                kind: ExternalPreviewSourceKind::Saved,
                output_path: path.to_string_lossy().into_owned(),
            }));
        }
        if let Some(path) = existing_output(input_path, output_format) {
            return Ok(Some(ExternalPreviewResolved {
                kind: ExternalPreviewSourceKind::Sibling,
                output_path: strip_windows_verbatim_prefix_local(&path)
                    .to_string_lossy()
                    .into_owned(),
            }));
        }
        if let Some(path) =
            self.lookup_session_output(input_path, executable, args, output_format, output_mode)?
        {
            return Ok(Some(ExternalPreviewResolved {
                kind: ExternalPreviewSourceKind::Temporary,
                output_path: path.to_string_lossy().into_owned(),
            }));
        }
        Ok(None)
    }

    #[allow(dead_code)]
    pub fn get_memory_output(
        &self,
        virtual_path: &str,
    ) -> Option<(ExternalPreviewFormat, Arc<Vec<u8>>)> {
        let mut jobs = self.jobs.lock().ok()?;
        jobs.memory_access_seq = jobs.memory_access_seq.wrapping_add(1);
        let seq = jobs.memory_access_seq;
        let entry = jobs.memory_outputs.get_mut(virtual_path)?;
        entry.last_used = seq;
        Some((entry.format, entry.bytes.clone()))
    }

    #[allow(dead_code)]
    pub fn save_external_preview(
        &self,
        input_path: &Path,
        source_output_path: &Path,
        output_format: ExternalPreviewFormat,
        overwrite: bool,
    ) -> Result<ExternalPreviewSaveOutcome, String> {
        let canonical_input = validate_input_path(input_path)?;
        let key = input_key(&canonical_input);
        let parent = input_path
            .parent()
            .ok_or_else(|| "External preview input has no parent directory".to_owned())?;
        let canonical_parent = canonical_directory(parent, "external preview parent directory")?;
        let expected_name = format!("index.{}", output_format.extension());
        let raw_source = source_output_path.to_string_lossy();
        let memory_bytes = if is_memory_output_path(&raw_source) {
            let jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            let entry = jobs
                .memory_outputs
                .get(raw_source.as_ref())
                .filter(|entry| entry.input_key == key)
                .ok_or_else(|| "保存対象の一時外部プレビューが見つかりません".to_owned())?;
            if entry.format != output_format {
                return Err("保存対象の出力形式が一致しません".to_owned());
            }
            Some(entry.bytes.clone())
        } else {
            None
        };

        let canonical_source_dir = if memory_bytes.is_none() {
            let canonical_source = fs::canonicalize(source_output_path)
                .map_err(|error| format!("保存元の外部プレビューが見つかりません: {error}"))?;
            let (managed_output, _work_root) = {
                let jobs = self
                    .jobs
                    .lock()
                    .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
                jobs.completed
                    .values()
                    .find(|completed| {
                        completed.input_key == key
                            && (completed.output_path == source_output_path
                                || completed.canonical_output_path == canonical_source)
                    })
                    .map(|completed| (completed.output_path.clone(), completed.work_root.clone()))
                    .ok_or_else(|| "保存対象の一時外部プレビューが見つかりません".to_owned())?
            };

            if managed_output.file_name().and_then(|n| n.to_str()) != Some(expected_name.as_str()) {
                return Err("保存対象の出力形式が一致しません".to_owned());
            }
            let source_job_dir = managed_output
                .parent()
                .ok_or_else(|| "保存元のジョブフォルダが見つかりません".to_owned())?;
            let dir = canonical_directory(source_job_dir, "external preview job directory")?;
            validate_output_tree(source_job_dir, &dir, &AtomicBool::new(false))?;
            let _ = verify_output(&managed_output, &dir)?;
            Some(dir)
        } else {
            None
        };

        let target_dir = saved_preview_dir(input_path)
            .ok_or_else(|| "保存先フォルダ名を決定できませんでした".to_owned())?;
        let target_exists = match fs::symlink_metadata(&target_dir) {
            Ok(meta) => {
                if is_symlink_or_reparse_point(&meta) {
                    return Err("保存先パスがシンボリックリンクのため保存できません".to_owned());
                }
                if !meta.is_dir() {
                    return Err(
                        "保存先と同じ名前のファイルが既に存在するため保存できません".to_owned()
                    );
                }
                true
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => {
                return Err(format!("保存先フォルダを確認できませんでした: {error}"));
            }
        };

        if target_exists && !overwrite {
            return Ok(ExternalPreviewSaveOutcome::OverwriteRequired {
                directory_path: strip_windows_verbatim_prefix_local(&target_dir)
                    .to_string_lossy()
                    .into_owned(),
            });
        }

        let staging_dir = create_staging_directory(&canonical_parent, ".wasabipad-preview-save-")?;
        let mut staging_guard = StagingDirGuard {
            path: staging_dir.clone(),
            keep: false,
        };
        if let Some(bytes) = memory_bytes {
            fs::write(staging_dir.join(&expected_name), bytes.as_ref()).map_err(|error| {
                format!("保存済み外部プレビューの書き出しに失敗しました: {error}")
            })?;
        } else if let Some(ref source_dir) = canonical_source_dir {
            copy_output_tree(source_dir, &staging_dir)?;
        }
        let canonical_staging =
            canonical_directory(&staging_dir, "external preview staging directory")?;
        validate_output_tree_with_marker(
            &staging_dir,
            &canonical_staging,
            &AtomicBool::new(false),
            false,
        )?;
        let _ = verify_output(&staging_dir.join(&expected_name), &canonical_staging)?;

        if target_exists {
            let backup_dir =
                reserve_unique_sibling_path(&canonical_parent, ".wasabipad-preview-backup-");
            rename_dir_with_retry(&target_dir, &backup_dir).map_err(|error| {
                format!("保存済みフォルダ内のファイルが使用中のため上書きできませんでした: {error}")
            })?;
            if let Err(error) = fs::rename(&staging_dir, &target_dir) {
                let _ = rename_dir_with_retry(&backup_dir, &target_dir);
                return Err(format!("保存済みフォルダの置き換えに失敗しました: {error}"));
            }
            staging_guard.keep = true;
            let _ = remove_dir_all_with_retry(&backup_dir);
        } else {
            fs::rename(&staging_dir, &target_dir)
                .map_err(|error| format!("保存済みフォルダの配置に失敗しました: {error}"))?;
            staging_guard.keep = true;
        }

        let saved_entry = strip_windows_verbatim_prefix_local(&target_dir.join(&expected_name));
        Ok(ExternalPreviewSaveOutcome::Saved {
            output_path: saved_entry.to_string_lossy().into_owned(),
        })
    }

    pub fn cleanup_stale_roots(&self, work_roots: &[PathBuf]) -> Result<(), String> {
        let mut cleaned = self
            .cleaned_work_roots
            .lock()
            .map_err(|_| "External preview cleanup state is unavailable.".to_owned())?;
        for work_root in work_roots {
            let root = absolute_path(work_root).map_err(|error| {
                format!("Could not resolve external preview work root: {error}")
            })?;
            let key = if root.exists() {
                fs::canonicalize(&root).unwrap_or_else(|_| root.clone())
            } else {
                root.clone()
            };
            if cleaned.contains(&key) {
                continue;
            }
            cleanup_stale_jobs(&root)?;
            cleaned.insert(key);
        }
        Ok(())
    }

    #[allow(dead_code)]
    pub fn finish_success(
        &self,
        request_id: &str,
        cancelled: &Arc<AtomicBool>,
        output_path: &Path,
        work_root: &Path,
    ) -> Result<(), String> {
        self.finish_session_success(request_id, cancelled, output_path, work_root, None, None)
    }

    pub fn finish_session_success(
        &self,
        request_id: &str,
        cancelled: &Arc<AtomicBool>,
        output_path: &Path,
        work_root: &Path,
        session_record: Option<([u8; 32], ExternalPreviewConfigKey)>,
        protected_displayed_output: Option<&Path>,
    ) -> Result<(), String> {
        let canonical_output =
            fs::canonicalize(output_path).unwrap_or_else(|_| output_path.to_path_buf());
        let protected_canonical = protected_displayed_output
            .map(|p| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));

        let (stale_reason, retired_previous) = {
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
            if !jobs
                .active
                .get(request_id)
                .is_some_and(|active| Arc::ptr_eq(&active.cancelled, cancelled))
            {
                (
                    Some("External preview generation was cancelled or superseded"),
                    None,
                )
            } else {
                let active = jobs
                    .active
                    .remove(request_id)
                    .expect("active job was checked");
                let current = jobs
                    .latest_by_input
                    .get(&active.input_key)
                    .is_some_and(|id| id == request_id);
                if cancelled.load(Ordering::Acquire) || !current {
                    if current {
                        jobs.latest_by_input.remove(&active.input_key);
                    }
                    (
                        Some(if cancelled.load(Ordering::Acquire) {
                            "External preview cancelled"
                        } else {
                            "External preview generation was superseded"
                        }),
                        None,
                    )
                } else {
                    let input_key = active.input_key;
                    jobs.completed.insert(
                        request_id.to_owned(),
                        CompletedJob {
                            input_key: input_key.clone(),
                            output_path: output_path.to_path_buf(),
                            canonical_output_path: canonical_output.clone(),
                            work_root: work_root.to_path_buf(),
                        },
                    );
                    let retired = if let Some((input_sha256, config)) = session_record {
                        let normalized_config = ExternalPreviewConfigKey::normalized(
                            &config.executable,
                            &config.args,
                            config.output_format,
                            config.output_mode,
                        );
                        jobs.session_outputs.insert(
                            input_key,
                            SessionOutput {
                                request_id: request_id.to_owned(),
                                input_sha256,
                                config: normalized_config,
                                output_path: output_path.to_path_buf(),
                                canonical_output_path: canonical_output.clone(),
                                work_root: work_root.to_path_buf(),
                            },
                        )
                    } else {
                        None
                    };
                    (None, retired)
                }
            }
        };
        if let Some(reason) = stale_reason {
            let _ = cleanup_job(output_path, work_root);
            return Err(reason.to_owned());
        }
        if let Some(previous) = retired_previous {
            let is_same = previous.canonical_output_path == canonical_output;
            let is_protected = protected_canonical
                .as_ref()
                .is_some_and(|p| p == &previous.canonical_output_path);
            if !is_same
                && !is_protected
                && cleanup_job(&previous.output_path, &previous.work_root).is_ok()
            {
                if let Ok(mut jobs) = self.jobs.lock() {
                    jobs.completed.remove(&previous.request_id);
                }
            }
        }
        Ok(())
    }

    pub fn finish_memory_session_success(
        &self,
        request_id: &str,
        cancelled: &Arc<AtomicBool>,
        output_format: ExternalPreviewFormat,
        bytes: Arc<Vec<u8>>,
        session_record: Option<([u8; 32], ExternalPreviewConfigKey)>,
        protected_displayed_output: Option<&str>,
    ) -> Result<String, String> {
        let virtual_path = memory_output_path(request_id, output_format);
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| "External preview job registry is unavailable.".to_owned())?;
        if !jobs
            .active
            .get(request_id)
            .is_some_and(|active| Arc::ptr_eq(&active.cancelled, cancelled))
        {
            return Err("External preview generation was cancelled or superseded".to_owned());
        }
        let active = jobs
            .active
            .remove(request_id)
            .expect("active job was checked");
        let current = jobs
            .latest_by_input
            .get(&active.input_key)
            .is_some_and(|id| id == request_id);
        if cancelled.load(Ordering::Acquire) || !current {
            if current {
                jobs.latest_by_input.remove(&active.input_key);
            }
            return Err(if cancelled.load(Ordering::Acquire) {
                "External preview cancelled".to_owned()
            } else {
                "External preview generation was superseded".to_owned()
            });
        }
        let input_key = active.input_key;
        // 同じ入力ファイルの古いメモリ生成物を削除（現在表示中のものは保護）
        jobs.memory_outputs.retain(|path, entry| {
            entry.input_key != input_key || protected_displayed_output.is_some_and(|p| p == path)
        });
        jobs.memory_access_seq = jobs.memory_access_seq.wrapping_add(1);
        let seq = jobs.memory_access_seq;
        let (input_sha256, config) = session_record.unwrap_or_else(|| {
            (
                [0u8; 32],
                ExternalPreviewConfigKey::normalized(
                    "",
                    &[],
                    output_format,
                    ExternalPreviewOutputMode::Memory,
                ),
            )
        });
        jobs.memory_outputs.insert(
            virtual_path.clone(),
            MemoryOutputEntry {
                input_key,
                input_sha256,
                config,
                format: output_format,
                output_path: virtual_path.clone(),
                bytes,
                last_used: seq,
            },
        );
        // 合計メモリ保持上限 (128 MiB) を超えた場合、現在表示中・新規生成以外を古い順に解放
        loop {
            let total_bytes: usize = jobs
                .memory_outputs
                .values()
                .map(|entry| entry.bytes.len())
                .sum();
            if total_bytes <= MAX_MEMORY_CACHE_TOTAL_BYTES {
                break;
            }
            let oldest_key = jobs
                .memory_outputs
                .iter()
                .filter(|(path, _)| {
                    path.as_str() != virtual_path.as_str()
                        && protected_displayed_output != Some(path.as_str())
                })
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(path, _)| path.clone());
            let Some(evict_key) = oldest_key else {
                break;
            };
            jobs.memory_outputs.remove(&evict_key);
        }
        Ok(virtual_path)
    }

    pub fn release_output(&self, output_path: &Path) {
        let canonical_target = fs::canonicalize(output_path).ok();
        if let Ok(mut jobs) = self.jobs.lock() {
            let request_id = jobs.completed.iter().find_map(|(id, completed)| {
                (completed.output_path == output_path
                    || canonical_target
                        .as_ref()
                        .is_some_and(|c| &completed.canonical_output_path == c))
                .then(|| id.clone())
            });
            if let Some(request_id) = request_id {
                if let Some(completed) = jobs.completed.remove(&request_id) {
                    if jobs
                        .latest_by_input
                        .get(&completed.input_key)
                        .is_some_and(|id| id == &request_id)
                    {
                        jobs.latest_by_input.remove(&completed.input_key);
                    }
                    if jobs
                        .session_outputs
                        .get(&completed.input_key)
                        .is_some_and(|s| s.request_id == request_id)
                    {
                        jobs.session_outputs.remove(&completed.input_key);
                    }
                }
            }
        }
    }

    #[allow(dead_code)]
    pub fn is_managed_output(&self, output_path: &Path) -> bool {
        let Ok(canonical_target) = fs::canonicalize(output_path) else {
            return false;
        };
        let Ok(jobs) = self.jobs.lock() else {
            return false;
        };
        jobs.completed.values().any(|completed| {
            completed.output_path == output_path
                || completed.canonical_output_path == canonical_target
        })
    }

    pub fn guard(&self, request_id: String, cancelled: Arc<AtomicBool>) -> ActiveJobGuard {
        ActiveJobGuard::new(self.jobs.clone(), request_id, cancelled)
    }
}

#[derive(Default)]
struct JobRegistry {
    active: HashMap<String, ActiveJob>,
    cancelled_before_start: HashMap<String, Instant>,
    latest_by_input: HashMap<String, String>,
    completed: HashMap<String, CompletedJob>,
    session_outputs: HashMap<String, SessionOutput>,
    memory_outputs: HashMap<String, MemoryOutputEntry>,
    memory_access_seq: u64,
}

#[derive(Clone)]
struct MemoryOutputEntry {
    input_key: String,
    input_sha256: [u8; 32],
    config: ExternalPreviewConfigKey,
    format: ExternalPreviewFormat,
    output_path: String,
    bytes: Arc<Vec<u8>>,
    last_used: u64,
}

#[derive(Default)]
pub struct ActiveRuntime {
    pub(super) pid: Option<u32>,
    pub(super) job_dir: Option<PathBuf>,
}

struct ActiveJob {
    input_key: String,
    cancelled: Arc<AtomicBool>,
    runtime: Arc<Mutex<ActiveRuntime>>,
}

struct CompletedJob {
    input_key: String,
    output_path: PathBuf,
    canonical_output_path: PathBuf,
    work_root: PathBuf,
}

#[derive(Clone)]
struct SessionOutput {
    request_id: String,
    input_sha256: [u8; 32],
    config: ExternalPreviewConfigKey,
    output_path: PathBuf,
    canonical_output_path: PathBuf,
    work_root: PathBuf,
}

impl JobRegistry {
    fn finish(&mut self, request_id: &str, cancelled: &Arc<AtomicBool>) {
        if self
            .active
            .get(request_id)
            .is_some_and(|active| Arc::ptr_eq(&active.cancelled, cancelled))
        {
            if let Some(active) = self.active.remove(request_id) {
                if self
                    .latest_by_input
                    .get(&active.input_key)
                    .is_some_and(|id| id == request_id)
                {
                    self.latest_by_input.remove(&active.input_key);
                }
            }
        }
        self.prune_expired();
    }

    fn prune_expired(&mut self) {
        let now = Instant::now();
        self.cancelled_before_start
            .retain(|_, expires_at| *expires_at > now);
    }
}

pub struct ActiveJobGuard {
    registry: Arc<Mutex<JobRegistry>>,
    request_id: String,
    cancelled: Arc<AtomicBool>,
}

impl ActiveJobGuard {
    fn new(
        registry: Arc<Mutex<JobRegistry>>,
        request_id: String,
        cancelled: Arc<AtomicBool>,
    ) -> Self {
        Self {
            registry,
            request_id,
            cancelled,
        }
    }
}

impl Drop for ActiveJobGuard {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.registry.lock() {
            registry.finish(&self.request_id, &self.cancelled);
        }
    }
}

#[allow(dead_code)]
pub(super) fn validate_request_id(request_id: &str) -> Result<(), String> {
    if request_id.is_empty() || request_id.len() > 128 || request_id.chars().any(char::is_control) {
        return Err(
            "External preview request ID must contain 1 to 128 printable characters.".into(),
        );
    }
    Ok(())
}
