use super::*;

impl Doc {
    pub fn save(&mut self, path: &Path, enc: Encoding, eol: Eol) -> io::Result<SaveOutcome> {
        self.save_with_progress(path, enc, eol, |_| {})
    }

    pub fn save_with_progress<F>(
        &mut self,
        path: &Path,
        enc: Encoding,
        eol: Eol,
        mut on_progress: F,
    ) -> io::Result<SaveOutcome>
    where
        F: FnMut(crate::document_types::DocumentSaveProgress),
    {
        self.save_with_reloader(
            path,
            enc,
            eol,
            &mut on_progress,
            |target, classified, encoding| {
                fileio::open_buffer_as_with_classification(target, classified, encoding, None)
                    .or_else(|_| fileio::open_buffer_with_classification(target, classified, None))
            },
        )
    }

    pub(super) fn save_with_reloader<F>(
        &mut self,
        path: &Path,
        enc: Encoding,
        eol: Eol,
        on_progress: &mut dyn FnMut(crate::document_types::DocumentSaveProgress),
        reload: F,
    ) -> io::Result<SaveOutcome>
    where
        F: FnOnce(&Path, &Path, Encoding) -> io::Result<fileio::Opened>,
    {
        self.clear_replace_progress();
        // 7z のエントリ表示中に書庫自身のパスへ保存 = エントリの書き戻し。
        // 別パスへの保存 (名前を付けて保存) は通常ファイルとして下へ流す。
        if let Target::Archive {
            path: archive_path,
            editable_entry: Some(entry),
            ..
        } = &self.source.target
        {
            if equivalent_existing_path(archive_path, path) {
                let (archive_path, entry) = (archive_path.clone(), entry.clone());
                return self.save_archive_entry(&archive_path, &entry, enc, eol);
            }
        }
        if self.is_view_only() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "閲覧専用文書は保存できません",
            ));
        }
        let same_target = self
            .source
            .path()
            .is_some_and(|current| equivalent_existing_path(current, path));
        if same_target {
            if let Some(stored) = self.source.stamp() {
                match fileio::stamp(path) {
                    Ok(current) if current != stored => {
                        let conflict = fileio::conflict_path(path);
                        let transaction = fileio::begin_save_with_progress(
                            &conflict,
                            &self.buf,
                            enc,
                            eol,
                            on_progress,
                        )?;
                        transaction
                            .commit(&conflict)
                            .map_err(fileio::SaveCommitError::into_error)?;
                        self.pending_merge = None;
                        return Ok(SaveOutcome::Conflict {
                            saved_to: conflict.to_string_lossy().into_owned(),
                        });
                    }
                    Ok(_) => {}
                    Err(error) => return Err(error),
                }
            }
        }
        if !self.buf.is_index_complete() {
            self.buf.wait_for_index()?;
        }
        let transaction = fileio::begin_save_with_progress(path, &self.buf, enc, eol, on_progress)?;
        let workspace_root = self.source.folder_root().map(Path::to_path_buf);
        // 差し替え中だけ旧mmap/ハンドルを解放する。失敗時は編集中の内容と監視状態を戻す。
        let mut old_buf = std::mem::take(&mut self.buf);
        let old_source_file = if same_target {
            self.source.take_source_file()
        } else {
            None
        };
        let released_old_source = old_source_file.is_some();
        let released_old_mapping = if same_target {
            drop(old_source_file);
            old_buf.release_backing_file()
        } else {
            drop(old_source_file);
            false
        };
        if let Err(failure) = transaction.commit(path) {
            if same_target {
                let reopened = if released_old_source {
                    fileio::open_exclusive(path).ok()
                } else {
                    fileio::open_shared(path).ok()
                };
                if released_old_mapping {
                    if let Some(file) = reopened
                        .as_ref()
                        .and_then(|f| f.try_clone().ok())
                        .or_else(|| fileio::open_shared(path).ok())
                    {
                        let _ = old_buf.restore_backing_file(file);
                    }
                }
                if released_old_source {
                    self.source.set_source_file(reopened);
                }
            }
            self.buf = old_buf;
            return Err(failure.into_error());
        }
        let next_open_as = if same_target { self.open_as } else { None };
        let classified = classification_path(path, next_open_as);
        let o = match reload(path, &classified, enc) {
            Ok(opened) => opened,
            Err(error) => {
                // commit は成功済みのため、更新後ファイルへ旧 old_buf を restore_mapping してはならない。
                // released_old_mapping == true の場合は未マップのまま保持し、!has_mapping() で閲覧専用化して
                // 誤編集・空上書きを防ぎつつ reload_from_disk による復帰を可能にする。
                self.buf = old_buf;
                self.enc = enc;
                self.eol = eol;
                self.open_as = next_open_as;
                self.entry_open_as = None;
                self.merge_base = (!self.buf.is_huge()
                    && !self.is_binary
                    && !is_binary_image_with_extension(
                        path,
                        next_open_as.and_then(OpenAs::extension),
                    ))
                .then(|| buffer_lines(&self.buf));
                let stamp = match fileio::stamp(path) {
                    Ok(stamp) => Some(stamp),
                    Err(stamp_error) => {
                        eprintln!("保存後の変更検知情報を取得できませんでした: {stamp_error}");
                        None
                    }
                };
                self.byte_len = std::fs::metadata(path)
                    .map(|metadata| metadata.len())
                    .unwrap_or(self.byte_len);
                self.source = DocumentSource {
                    root: workspace_root,
                    ..DocumentSource::file(path.to_path_buf(), None, stamp)
                };
                let modified_at =
                    fileio::modified_at_from_stamp_or_path(self.source.stamp(), Some(path));
                self.pending_merge = None;
                if released_old_mapping {
                    self.undo.clear();
                } else {
                    self.undo.break_coalescing();
                }
                let warning = if released_old_mapping {
                    format!("保存は完了しましたが、保存後の文書再読込に失敗しました。再度開き直してください: {error}")
                } else {
                    format!("保存後の文書再読込に失敗しました: {error}")
                };
                return Ok(SaveOutcome::SavedWithWarning {
                    warning,
                    modified_at,
                });
            }
        };
        let modified_at = fileio::modified_at_from_stamp_or_path(o.stamp, Some(path));
        let is_binary = opened_is_binary(&o, path, next_open_as);
        let merge_base = if o.stamp.is_some() && !is_binary && !o.buf.is_huge() {
            Some(buffer_lines(&o.buf))
        } else {
            None
        };
        self.buf = o.buf;
        self.enc = enc;
        self.eol = eol;
        self.byte_len = o.byte_len;
        self.is_binary = is_binary;
        self.source = DocumentSource {
            root: workspace_root,
            ..DocumentSource::file(path.to_path_buf(), o.source_file, o.stamp)
        };
        self.open_as = next_open_as;
        self.entry_open_as = None;
        self.merge_base = merge_base;
        self.pending_merge = None;
        self.undo.break_coalescing();
        Ok(SaveOutcome::Saved { modified_at })
    }

    // 7z/zip エントリの書き戻し。平文の一時ファイルを作らず標準入力経由で
    // 7z u -si により更新する。7z.exe が書庫本体を差し替えるため、排他ハンドルは実行中だけ手放す。
    fn save_archive_entry(
        &mut self,
        archive: &Path,
        entry: &str,
        enc: Encoding,
        eol: Eol,
    ) -> io::Result<SaveOutcome> {
        if !valid_archive_entry_path(entry) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "アーカイブ内パスが不正です",
            ));
        }
        let encoded = Zeroizing::new(fileio::encode_buffer_to_bytes(&self.buf, enc, eol)?);
        let archive_open_as = self.open_as_for_path(archive);
        let archive_result = self.archives.update_entry(
            &mut self.source.target,
            archive,
            entry,
            &encoded,
            archive_open_as,
        )?;
        self.enc = enc;
        self.eol = eol;
        self.undo.break_coalescing();
        let modified_at = fileio::modified_at(archive);
        self.pending_merge = None;
        self.replace_progress = None;
        match archive_result {
            ArchiveCommandOutcome::Reopened => Ok(SaveOutcome::Saved { modified_at }),
            ArchiveCommandOutcome::ReopenFailed(error) => Ok(SaveOutcome::SavedWithWarning {
                warning: format!("保存後のアーカイブ再取得に失敗しました: {error}"),
                modified_at,
            }),
        }
    }
}
