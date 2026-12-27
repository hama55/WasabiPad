use super::*;

pub struct ExternalPollPlan {
    path: PathBuf,
    stored: fileio::FileStamp,
    open_as: Option<OpenAs>,
    dirty: bool,
    edit_seq: u64,
}

pub enum ExternalPollLoaded {
    Unchanged,
    Missing {
        path: PathBuf,
    },
    Conflict {
        path: PathBuf,
    },
    Reloaded {
        path: PathBuf,
        edit_seq: u64,
        opened: fileio::Opened,
    },
}

impl ExternalPollPlan {
    pub fn check(self) -> ExternalPollLoaded {
        match fileio::stamp(&self.path) {
            Ok(stamp) if stamp == self.stored => return ExternalPollLoaded::Unchanged,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return if self.dirty {
                    ExternalPollLoaded::Conflict { path: self.path }
                } else {
                    ExternalPollLoaded::Missing { path: self.path }
                };
            }
            _ => {}
        }
        if self.dirty {
            return ExternalPollLoaded::Conflict { path: self.path };
        }
        let classified = classification_path(&self.path, self.open_as);
        match fileio::open_buffer_with_classification(&self.path, &classified, None) {
            Ok(opened) if opened.entries.is_none() => ExternalPollLoaded::Reloaded {
                path: self.path,
                edit_seq: self.edit_seq,
                opened,
            },
            // 削除・置換中・アーカイブ置換などで読めない場合もバナーで知らせる
            _ => ExternalPollLoaded::Conflict { path: self.path },
        }
    }
}

pub struct ReloadPlan {
    path: PathBuf,
    open_as: Option<OpenAs>,
}

pub struct LoadedReload {
    path: PathBuf,
    opened: fileio::Opened,
}

impl ReloadPlan {
    pub fn read(self) -> io::Result<LoadedReload> {
        let classified = classification_path(&self.path, self.open_as);
        let opened = fileio::open_buffer_with_classification(&self.path, &classified, None)?;
        if opened.entries.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "ファイルがアーカイブに置き換えられています",
            ));
        }
        Ok(LoadedReload {
            path: self.path,
            opened,
        })
    }

    pub fn read_with_encoding(self, enc: Encoding) -> io::Result<LoadedReload> {
        let classified = classification_path(&self.path, self.open_as);
        let opened =
            fileio::open_buffer_as_with_classification(&self.path, &classified, enc, None)?;
        Ok(LoadedReload {
            path: self.path,
            opened,
        })
    }
}

pub enum AckExternalPlan {
    Noop(DocInfo),
    Huge {
        path: PathBuf,
    },
    Small {
        path: PathBuf,
        open_as: Option<OpenAs>,
    },
}

pub enum LoadedAckExternal {
    Noop(DocInfo),
    Huge {
        path: PathBuf,
        stamp: fileio::FileStamp,
        byte_len: u64,
    },
    Small {
        path: PathBuf,
        opened: fileio::Opened,
        stamp: fileio::FileStamp,
    },
}

impl AckExternalPlan {
    pub fn read(self) -> io::Result<LoadedAckExternal> {
        match self {
            Self::Noop(info) => Ok(LoadedAckExternal::Noop(info)),
            Self::Huge { path } => {
                let meta = std::fs::metadata(&path)?;
                let stamp = fileio::stamp(&path)?;
                Ok(LoadedAckExternal::Huge {
                    path,
                    stamp,
                    byte_len: meta.len(),
                })
            }
            Self::Small { path, open_as } => {
                let classified = classification_path(&path, open_as);
                let opened = fileio::open_buffer_with_classification(&path, &classified, None)?;
                let stamp = opened.stamp.ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidInput, "外部変更を基準にできません")
                })?;
                Ok(LoadedAckExternal::Small {
                    path,
                    opened,
                    stamp,
                })
            }
        }
    }
}

pub struct ExternalMergePlan {
    path: PathBuf,
    open_as: Option<OpenAs>,
    base: Vec<String>,
    mine: Vec<String>,
    edit_seq: u64,
}

pub struct PreparedExternalMerge {
    path: PathBuf,
    edit_seq: u64,
    pending: PendingExternalMerge,
    preview: ExternalMergePreview,
}

impl ExternalMergePlan {
    pub fn read_and_diff(self) -> io::Result<PreparedExternalMerge> {
        let classified = classification_path(&self.path, self.open_as);
        let opened = fileio::open_buffer_with_classification(&self.path, &classified, None)?;
        let Some(stamp) = opened.stamp else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "この文書はマージできません",
            ));
        };
        if opened.entries.is_some() || opened_is_binary(&opened, &self.path, self.open_as) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "この文書はマージできません",
            ));
        }
        let theirs = buffer_lines(&opened.buf);
        let preview = merge::three_way(&self.base, &self.mine, &theirs).preview;
        let pending = PendingExternalMerge {
            base: self.base,
            mine: self.mine,
            theirs,
            stamp,
            byte_len: opened.byte_len,
            enc: opened.enc,
            eol: opened.eol,
        };
        Ok(PreparedExternalMerge {
            path: self.path,
            edit_seq: self.edit_seq,
            pending,
            preview,
        })
    }
}

impl Doc {
    pub fn prepare_poll_external(&self, dirty: bool) -> Option<ExternalPollPlan> {
        let stored = self.source.stamp()?;
        let path = self.source.path()?.to_path_buf();
        Some(ExternalPollPlan {
            path,
            stored,
            open_as: self.open_as,
            dirty,
            edit_seq: self.edit_seq,
        })
    }

    pub fn apply_poll_external(&mut self, loaded: ExternalPollLoaded) -> ExternalCheck {
        match loaded {
            ExternalPollLoaded::Unchanged => ExternalCheck::Unchanged,
            ExternalPollLoaded::Missing { path } => {
                if self.source.path() != Some(path.as_path()) {
                    return ExternalCheck::Unchanged;
                }
                ExternalCheck::Missing {
                    path: path.to_string_lossy().into_owned(),
                }
            }
            ExternalPollLoaded::Conflict { path } => {
                if self.source.path() != Some(path.as_path()) {
                    return ExternalCheck::Unchanged;
                }
                ExternalCheck::Conflict
            }
            ExternalPollLoaded::Reloaded {
                path,
                edit_seq,
                opened,
            } => {
                if self.source.path() != Some(path.as_path()) {
                    return ExternalCheck::Unchanged;
                }
                // ロック外での再読込中にユーザーが編集していたら上書きせず競合通知へ倒す。
                if self.edit_seq != edit_seq {
                    return ExternalCheck::Conflict;
                }
                match self.adopt_opened(path, opened) {
                    Ok(info) => ExternalCheck::Reloaded { info },
                    Err(_) => ExternalCheck::Conflict,
                }
            }
        }
    }

    pub fn poll_external(&mut self, dirty: bool) -> ExternalCheck {
        let Some(plan) = self.prepare_poll_external(dirty) else {
            return ExternalCheck::Unchanged;
        };
        let loaded = plan.check();
        self.apply_poll_external(loaded)
    }

    pub fn prepare_external_merge_preview(&self) -> io::Result<ExternalMergePlan> {
        let base = self.merge_base.clone().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "この文書はマージできません")
        })?;
        let path = self.source.path().map(Path::to_path_buf).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "マージ対象のファイルがありません",
            )
        })?;
        Ok(ExternalMergePlan {
            path,
            open_as: self.open_as,
            base,
            mine: buffer_lines(&self.buf),
            edit_seq: self.edit_seq,
        })
    }

    pub fn apply_external_merge_preview(
        &mut self,
        prepared: PreparedExternalMerge,
    ) -> io::Result<ExternalMergePreview> {
        if self.source.path() != Some(prepared.path.as_path()) || self.edit_seq != prepared.edit_seq
        {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "確認中に文書が変更されました。もう一度確認してください",
            ));
        }
        self.pending_merge = Some(prepared.pending);
        Ok(prepared.preview)
    }

    pub fn external_merge_preview(&mut self) -> io::Result<ExternalMergePreview> {
        let plan = self.prepare_external_merge_preview()?;
        let prepared = plan.read_and_diff()?;
        self.apply_external_merge_preview(prepared)
    }

    pub fn merge_external(&mut self) -> io::Result<DocInfo> {
        let pending = self.pending_merge.take().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "先に外部変更のプレビューが必要です",
            )
        })?;
        let path = self.source.path().map(Path::to_path_buf).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "マージ対象のファイルがありません",
            )
        })?;
        match fileio::stamp(&path) {
            Ok(stamp) if stamp == pending.stamp => {}
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "外部ファイルが再度変更されました。もう一度確認してください",
                ));
            }
            Err(error) => return Err(error),
        }
        let result = merge::three_way(&pending.base, &pending.mine, &pending.theirs);
        self.buf = TextBuffer::from_text(&result.merged.join("\n"));
        self.undo.clear();
        self.replace_progress = None;
        self.enc = pending.enc;
        self.eol = pending.eol;
        self.byte_len = pending.byte_len;
        self.merge_base = Some(pending.theirs);
        self.source.set_stamp(Some(pending.stamp));
        self.bump_edit_seq();
        self.info(path.to_string_lossy().into_owned())
    }

    pub fn prepare_reload_from_disk(&self) -> io::Result<ReloadPlan> {
        let path = self.source.path().map(Path::to_path_buf).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "この文書は再読込できません",
            )
        })?;
        Ok(ReloadPlan {
            path,
            open_as: self.open_as,
        })
    }

    pub fn prepare_reload_with_encoding(&self) -> io::Result<ReloadPlan> {
        let path = self.source.path().map(Path::to_path_buf).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "この文書は文字コードを指定して再読込できません",
            )
        })?;
        Ok(ReloadPlan {
            path,
            open_as: self.open_as,
        })
    }

    pub fn apply_reload(&mut self, loaded: LoadedReload) -> io::Result<DocInfo> {
        if self.source.path() != Some(loaded.path.as_path()) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "再読込中に別の文書へ切り替わりました",
            ));
        }
        self.adopt_opened(loaded.path, loaded.opened)
    }

    // 編集中の内容を捨てて現在のディスク内容を読み直す (バナーの「再読込」)。
    pub fn reload_from_disk(&mut self) -> io::Result<DocInfo> {
        let plan = self.prepare_reload_from_disk()?;
        let loaded = plan.read()?;
        self.apply_reload(loaded)
    }

    pub fn prepare_ack_external(&self) -> io::Result<AckExternalPlan> {
        let path = self.source.path().map(Path::to_path_buf);
        let display_path = path
            .as_deref()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default();
        if self.source.stamp().is_none() {
            return Ok(AckExternalPlan::Noop(self.info(display_path)?));
        }
        let Some(path) = path else {
            return Ok(AckExternalPlan::Noop(self.info(display_path)?));
        };
        if self.buf.is_huge() {
            return Ok(AckExternalPlan::Huge { path });
        }
        Ok(AckExternalPlan::Small {
            path,
            open_as: self.open_as,
        })
    }

    pub fn apply_ack_external(&mut self, loaded: LoadedAckExternal) -> io::Result<DocInfo> {
        match loaded {
            LoadedAckExternal::Noop(info) => Ok(info),
            LoadedAckExternal::Huge {
                path,
                stamp,
                byte_len,
            } => {
                if self.source.path() != Some(path.as_path()) {
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "処理中に別の文書へ切り替わりました",
                    ));
                }
                self.source.set_stamp(Some(stamp));
                self.byte_len = byte_len;
                self.pending_merge = None;
                self.info(path.to_string_lossy().into_owned())
            }
            LoadedAckExternal::Small {
                path,
                opened,
                stamp,
            } => {
                if self.source.path() != Some(path.as_path()) {
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "処理中に別の文書へ切り替わりました",
                    ));
                }
                self.source.set_stamp(Some(stamp));
                self.enc = opened.enc;
                self.eol = opened.eol;
                self.byte_len = opened.byte_len;
                self.is_binary = opened_is_binary(&opened, &path, self.open_as);
                self.merge_base = (!self.is_binary).then(|| buffer_lines(&opened.buf));
                self.pending_merge = None;
                self.info(path.to_string_lossy().into_owned())
            }
        }
    }

    // バナーの「無視」: 現在のディスク状態を新しい基準として記録し、以後の保存で上書きする。
    pub fn ack_external(&mut self) -> io::Result<DocInfo> {
        let plan = self.prepare_ack_external()?;
        let loaded = plan.read()?;
        self.apply_ack_external(loaded)
    }
}
