use super::*;

impl Doc {
    pub fn empty() -> Doc {
        Self::empty_with_archive_port(archive_port::system())
    }

    pub(super) fn empty_with_archive_port(archive_port: Arc<dyn ArchivePort>) -> Doc {
        Doc {
            buf: TextBuffer::new(),
            undo: UndoStack::new(),
            enc: Encoding::Utf8 { bom: false },
            eol: Eol::Crlf,
            source: DocumentSource::untitled(),
            open_as: None,
            entry_open_as: None,
            replace_progress: None,
            byte_len: 0,
            is_binary: false,
            merge_base: None,
            pending_merge: None,
            edit_seq: 0,
            archives: ArchiveSession::new(archive_port),
            delete_backups: DeleteBackupHistory::default(),
            diagram_assets: DiagramAssets::default(),
        }
    }

    // フォルダを開いてもこの時点では子ファイルを一切読まない (直下一覧すら取得しない)。
    // ツリーの展開ボタン (list_folder_entries) を押して初めてそのディレクトリの直下だけを
    // 見る。ファイルを選択する (select_entry) までメモビューには何も表示しない。
    // ZIP/.xls/単一ファイルは open_file へ委譲。
    pub fn open(path: &Path) -> io::Result<Doc> {
        Self::open_with_progress(path, None)
    }

    pub fn open_as(path: &Path, open_as: OpenAs) -> io::Result<Doc> {
        Self::open_with_progress_as(path, Some(open_as), None)
    }

    pub fn open_with_progress(
        path: &Path,
        progress: Option<&mut fileio::LoadProgress<'_>>,
    ) -> io::Result<Doc> {
        Self::open_with_progress_as(path, None, progress)
    }

    pub fn open_with_progress_as(
        path: &Path,
        open_as: Option<OpenAs>,
        progress: Option<&mut fileio::LoadProgress<'_>>,
    ) -> io::Result<Doc> {
        let resolved_path = crate::link::resolve_direct_open_path(path)?;
        let path = resolved_path.as_path();
        let archive_port = archive_port::system();
        if path.is_dir() {
            if let Err(error) = archive_port.cleanup_stale_workspaces(path) {
                eprintln!("古いアーカイブ作業領域を回収できませんでした: {error}");
            }
            let mut doc = Doc::empty_with_archive_port(archive_port);
            doc.source = DocumentSource {
                root: Some(path.to_path_buf()),
                ..DocumentSource::untitled()
            };
            return Ok(doc);
        }
        Doc::open_file_with_progress(path, archive_port, open_as, progress)
    }

    // 指定ディレクトリ (rel_dir が空文字ならルート) の直下だけを列挙する。
    // サブフォルダの中身は再帰しない (ツリーの展開ボタンで都度呼ばれる想定)。
    // ツリーの展開ボタン用の公開API。

    pub fn folder_file_selection(&self, rel_path: &str, open_as: Option<OpenAs>) -> Option<Self> {
        if let Some(root) = self.workspace_root() {
            if let Some((archive_rel, _)) = crate::folder::split_archive_entry_path(rel_path) {
                let mut selection = Self::empty_with_archive_port(Arc::clone(self.archives.port()));
                selection.source.root = Some(root.clone());
                selection.archives = self.archives.clone_for_selection();
                if let Ok(archive_real) = crate::link::resolve_workspace_target(&root, archive_rel)
                {
                    if self.source.path() == Some(archive_real.as_path()) {
                        selection.open_as = self.open_as;
                        selection.source.target = Target::Archive {
                            path: archive_real,
                            source_file: None,
                            entries: None,
                            editable_entry: None,
                        };
                    }
                }
                return Some(selection);
            }
            let resolved = crate::link::resolve_workspace_target(&root, rel_path).ok();
            if resolved
                .as_deref()
                .is_some_and(|target| self.source.path() == Some(target))
                && self.open_as == open_as
            {
                return None;
            }
            let mut selection = Self::empty_with_archive_port(Arc::clone(self.archives.port()));
            selection.source.root = Some(root);
            selection.archives = self.archives.clone_for_selection();
            return Some(selection);
        }
        if let Target::Archive {
            path,
            entries: None,
            ..
        } = &self.source.target
        {
            let mut selection = Self::empty_with_archive_port(Arc::clone(self.archives.port()));
            selection.open_as = self.open_as;
            selection.archives = self.archives.clone_for_selection();
            selection.source.target = Target::Archive {
                path: path.clone(),
                source_file: fileio::open_exclusive(path).ok(),
                entries: None,
                editable_entry: None,
            };
            return Some(selection);
        }
        None
    }

    // zip/xlsx/xls は拡張子で判定し、中身は読まないまま「未展開」状態で開く。
    // ツリーの展開ボタン (list_archive_entries) が押されて初めてエントリ名を、
    // エントリ選択 (select_entry) で初めてその1エントリの本文を読む。
    pub(super) fn open_file(path: &Path, archive_port: Arc<dyn ArchivePort>) -> io::Result<Doc> {
        Self::open_file_with_progress(path, archive_port, None, None)
    }

    fn open_file_with_progress(
        path: &Path,
        archive_port: Arc<dyn ArchivePort>,
        mut open_as: Option<OpenAs>,
        progress: Option<&mut fileio::LoadProgress<'_>>,
    ) -> io::Result<Doc> {
        if open_as == Some(OpenAs::ImageAuto) {
            open_as = Some(detect_image_open_as(path)?);
        }
        let classified_path = classification_path(path, open_as);
        if archive_port.supports_path(&classified_path) {
            if let Some(parent) = path.parent() {
                if let Err(error) = archive_port.cleanup_stale_workspaces(parent) {
                    eprintln!("古いアーカイブ作業領域を回収できませんでした: {error}");
                }
            }
        }
        if crate::folder::is_lazy_archive_path(&classified_path) {
            let source_file = fileio::open_exclusive(path)?;
            if fileio::is_archive_handle(&source_file) {
                let byte_len = source_file.metadata()?.len();
                return Ok(Doc {
                    buf: TextBuffer::new(),
                    undo: UndoStack::new(),
                    enc: Encoding::Utf8 { bom: false },
                    eol: Eol::Lf,
                    source: DocumentSource {
                        root: None,
                        target: Target::Archive {
                            path: path.to_path_buf(),
                            source_file: Some(source_file),
                            entries: None,
                            editable_entry: None,
                        },
                    },
                    open_as,
                    entry_open_as: None,
                    replace_progress: None,
                    byte_len,
                    is_binary: false,
                    merge_base: None,
                    pending_merge: None,
                    edit_seq: 0,
                    archives: ArchiveSession::new(archive_port),
                    delete_backups: DeleteBackupHistory::default(),
                    diagram_assets: DiagramAssets::default(),
                });
            }
        }

        let o = fileio::open_buffer_with_classification(path, &classified_path, progress)?;
        let is_binary = opened_is_binary(&o, path, open_as);
        let source = if let Some(entries) = o.entries {
            DocumentSource {
                root: None,
                target: Target::Archive {
                    path: path.to_path_buf(),
                    source_file: o.source_file,
                    entries: Some(entries),
                    editable_entry: None,
                },
            }
        } else {
            DocumentSource::file(path.to_path_buf(), o.source_file, o.stamp)
        };
        let merge_base = if o.stamp.is_some() && !is_binary && !o.buf.is_huge() {
            Some(buffer_lines(&o.buf))
        } else {
            None
        };
        Ok(Doc {
            buf: o.buf,
            undo: UndoStack::new(),
            enc: o.enc,
            eol: o.eol,
            source,
            open_as,
            entry_open_as: None,
            replace_progress: None,
            byte_len: o.byte_len,
            is_binary,
            merge_base,
            pending_merge: None,
            edit_seq: 0,
            archives: ArchiveSession::new(archive_port),
            delete_backups: DeleteBackupHistory::default(),
            diagram_assets: DiagramAssets::default(),
        })
    }

    pub fn reload_with_encoding(&mut self, enc: Encoding) -> io::Result<DocInfo> {
        let plan = self.prepare_reload_with_encoding()?;
        let loaded = plan.read_with_encoding(enc)?;
        self.apply_reload(loaded)
    }

    // ディスクから読み直した Opened で文書全体を差し替える (undo/検索状態は破棄)。
    pub(super) fn adopt_opened(&mut self, path: PathBuf, o: fileio::Opened) -> io::Result<DocInfo> {
        let is_binary = opened_is_binary(&o, &path, self.open_as);
        let merge_base = if o.stamp.is_some() && !is_binary && !o.buf.is_huge() {
            Some(buffer_lines(&o.buf))
        } else {
            None
        };
        let source = DocumentSource {
            root: self.source.folder_root().map(Path::to_path_buf),
            ..DocumentSource::file(path.clone(), o.source_file, o.stamp)
        };
        let mut replacement = Doc {
            buf: o.buf,
            undo: UndoStack::new(),
            enc: o.enc,
            eol: o.eol,
            source,
            open_as: self.open_as,
            entry_open_as: None,
            replace_progress: None,
            byte_len: o.byte_len,
            is_binary,
            merge_base,
            pending_merge: None,
            edit_seq: self.edit_seq.wrapping_add(1),
            archives: ArchiveSession::new(Arc::clone(self.archives.port())),
            delete_backups: std::mem::take(&mut self.delete_backups),
            diagram_assets: DiagramAssets::default(),
        };
        replacement.archives.take_passwords_from(&mut self.archives);
        let info = replacement.info(path.to_string_lossy().into_owned())?;
        *self = replacement;
        Ok(info)
    }

    // 外部変更ポーリング。ハンドル非保持 (=閾値未満の実ファイル) の文書のみ対象。
    // dirty (未保存の編集あり) なら自動再読込せず Conflict を返し、UI がバナーで確認する。

    pub fn select_entry(&mut self, rel_path: &str) -> io::Result<Option<DocInfo>> {
        self.select_entry_with_cache(rel_path, None)
    }

    pub fn select_entry_with_cache(
        &mut self,
        rel_path: &str,
        cache: Option<&PreviewCache>,
    ) -> io::Result<Option<DocInfo>> {
        self.select_entry_with_open_as(rel_path, None, cache, None)
    }

    pub fn select_entry_with_cache_and_progress(
        &mut self,
        rel_path: &str,
        cache: Option<&PreviewCache>,
        progress: Option<&mut fileio::LoadProgress<'_>>,
    ) -> io::Result<Option<DocInfo>> {
        self.select_entry_with_open_as(rel_path, None, cache, progress)
    }

    pub fn select_entry_as(
        &mut self,
        rel_path: &str,
        open_as: OpenAs,
    ) -> io::Result<Option<DocInfo>> {
        self.select_entry_as_with_cache(rel_path, open_as, None)
    }

    pub fn select_entry_as_with_cache(
        &mut self,
        rel_path: &str,
        open_as: OpenAs,
        cache: Option<&PreviewCache>,
    ) -> io::Result<Option<DocInfo>> {
        self.select_entry_with_open_as(rel_path, Some(open_as), cache, None)
    }

    pub fn select_entry_as_with_cache_and_progress(
        &mut self,
        rel_path: &str,
        open_as: OpenAs,
        cache: Option<&PreviewCache>,
        progress: Option<&mut fileio::LoadProgress<'_>>,
    ) -> io::Result<Option<DocInfo>> {
        self.select_entry_with_open_as(rel_path, Some(open_as), cache, progress)
    }

    fn select_entry_with_open_as(
        &mut self,
        rel_path: &str,
        open_as: Option<OpenAs>,
        cache: Option<&PreviewCache>,
        progress: Option<&mut fileio::LoadProgress<'_>>,
    ) -> io::Result<Option<DocInfo>> {
        self.archives.clear_cached_asset();
        if let Some(root) = self.source.folder_root().map(Path::to_path_buf) {
            if let Some((archive_rel, entry_name)) =
                crate::folder::split_archive_entry_path(rel_path)
            {
                if !valid_archive_entry_path(entry_name) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "アーカイブ内パスが不正です",
                    ));
                }
                let archive_real = workspace_ops::resolve_workspace_entry(&root, archive_rel)?;
                let source_file = fileio::open_exclusive(&archive_real)?;
                // アーカイブ形式の指定は書庫へ、その他の形式は内部項目へ適用する。
                // これによりエディタから `.bin::memo.bin` を txt として開いても、
                // 書庫の実体形式と項目の表示形式を混同しない。
                let archive_open_as = open_as
                    .filter(|candidate| candidate.is_archive())
                    .or_else(|| self.open_as_for_path(&archive_real));
                let entry_open_as = open_as.filter(|candidate| !candidate.is_archive());
                let (text, meta, is_binary, resolved_entry_open_as) =
                    if self.archives.supports_path(&archive_real, archive_open_as) {
                        self.archives.decode_entry_with_open_as(
                            &archive_real,
                            entry_name,
                            archive_open_as,
                            entry_open_as,
                            cache,
                        )?
                    } else {
                        let bytes = fileio::read_locked_limit(
                            &source_file,
                            fileio::MAX_ARCHIVE_BYTES,
                            "256MBを超えるアーカイブは直接展開できません",
                        )?;
                        let entry = crate::archive::decode_one_entry(&bytes, entry_name)
                            .ok_or_else(|| {
                                io::Error::new(
                                    io::ErrorKind::InvalidData,
                                    "アーカイブのエントリが見つかりません",
                                )
                            })?;
                        (entry.text, None, entry.is_binary, entry_open_as)
                    };
                if let Some((enc, eol)) = meta {
                    self.enc = enc;
                    self.eol = eol;
                }
                self.byte_len = self.selected_entry_byte_len(&text);
                self.is_binary = is_binary;
                self.buf = TextBuffer::from_text(&text);
                self.merge_base = None;
                self.pending_merge = None;
                self.replace_progress = None;
                self.undo.clear();
                self.open_as = archive_open_as;
                self.entry_open_as = resolved_entry_open_as;
                self.source = DocumentSource {
                    root: Some(root),
                    target: Target::Archive {
                        path: archive_real.clone(),
                        source_file: Some(source_file),
                        entries: None,
                        editable_entry: meta.map(|_| entry_name.to_string()),
                    },
                };
                return Ok(Some(
                    self.info(archive_real.to_string_lossy().into_owned())?,
                ));
            }
            let path = workspace_ops::resolve_workspace_entry(&root, rel_path)?;
            if self.source.path() == Some(path.as_path()) && self.open_as == open_as {
                return Ok(Some(self.info(path.to_string_lossy().into_owned())?));
            }
            let mut d = Doc::open_file_with_progress(
                &path,
                Arc::clone(self.archives.port()),
                open_as,
                progress,
            )?;
            let path_str = path.to_string_lossy().into_owned();
            d.source.root = Some(root);
            d.archives.take_passwords_from(&mut self.archives);
            d.delete_backups = std::mem::take(&mut self.delete_backups);
            let info = d.info(path_str)?;
            *self = d;
            return Ok(Some(info));
        }
        if !valid_archive_entry_path(rel_path) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "アーカイブ内パスが不正です",
            ));
        }
        let (archive_path, archive_open_as, entry_open_as, text, meta, is_binary) = {
            let (path, source_file, entries) = match &self.source.target {
                Target::Archive {
                    path,
                    source_file,
                    entries,
                    ..
                } => (path.clone(), source_file.as_ref(), entries.as_ref()),
                _ => return Ok(None),
            };
            // 直接開いたアーカイブでは、archive_open_as は現在の書庫形式を保持し、
            // 非アーカイブ形式だけを内部項目の有効拡張子として扱う。
            let archive_open_as = open_as
                .filter(|candidate| candidate.is_archive())
                .or_else(|| self.open_as_for_path(&path));
            let entry_open_as = open_as.filter(|candidate| !candidate.is_archive());
            if self.archives.supports_path(&path, archive_open_as) {
                let (text, meta, is_binary, resolved_entry_open_as) =
                    self.archives.decode_entry_with_open_as(
                        &path,
                        rel_path,
                        archive_open_as,
                        entry_open_as,
                        cache,
                    )?;
                (
                    path.to_string_lossy().into_owned(),
                    archive_open_as,
                    resolved_entry_open_as,
                    text,
                    meta,
                    is_binary,
                )
            } else {
                let (text, is_binary) = if let Some(entries) = entries {
                    match entries.iter().find(|entry| entry.name == rel_path) {
                        Some(entry) => (entry.text.clone(), entry.is_binary),
                        None => return Ok(None),
                    }
                } else {
                    let Some(source_file) = source_file else {
                        return Err(io::Error::new(
                            io::ErrorKind::WouldBlock,
                            "アーカイブを読み込めません。再度開いてください",
                        ));
                    };
                    let bytes = fileio::read_locked_limit(
                        source_file,
                        fileio::MAX_ARCHIVE_BYTES,
                        "256MBを超えるアーカイブは直接展開できません",
                    )?;
                    let entry =
                        crate::archive::decode_one_entry(&bytes, rel_path).ok_or_else(|| {
                            io::Error::new(
                                io::ErrorKind::InvalidData,
                                "アーカイブのエントリが見つかりません",
                            )
                        })?;
                    (entry.text, entry.is_binary)
                };
                (
                    path.to_string_lossy().into_owned(),
                    archive_open_as,
                    entry_open_as,
                    text,
                    None,
                    is_binary,
                )
            }
        };
        if let Some((enc, eol)) = meta {
            self.enc = enc;
            self.eol = eol;
        }
        if let Target::Archive { editable_entry, .. } = &mut self.source.target {
            *editable_entry = meta.map(|_| rel_path.to_string());
        }
        self.byte_len = self.selected_entry_byte_len(&text);
        self.is_binary = is_binary;
        self.buf = TextBuffer::from_text(&text);
        self.merge_base = None;
        self.pending_merge = None;
        self.replace_progress = None;
        self.undo.clear();
        self.open_as = archive_open_as;
        self.entry_open_as = entry_open_as;
        Ok(Some(self.info(archive_path)?))
    }

    fn selected_entry_byte_len(&self, text: &str) -> u64 {
        self.archives
            .cached_asset_len()
            .unwrap_or(text.len() as u64)
    }

    // パスワード入力ダイアログの結果を保持する。rel_path はパスワードを要求した対象:
    // "" = 直接開いている書庫、それ以外 = フォルダルートからの相対パス。
}
