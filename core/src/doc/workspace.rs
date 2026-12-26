use super::*;

impl Doc {
    fn require_folder_root(&self) -> io::Result<PathBuf> {
        self.source
            .folder_root()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))
    }

    pub fn current_workspace_info(&self) -> io::Result<DocInfo> {
        let root = self.require_folder_root()?;
        self.workspace_info(&root)
    }

    fn workspace_info(&self, root: &Path) -> io::Result<DocInfo> {
        let path = self
            .source
            .display_path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        self.info(path)
    }

    fn reset_after_delete_detach(&mut self, released_mapping: bool) {
        if released_mapping {
            self.buf = TextBuffer::new();
            self.undo = UndoStack::new();
            self.byte_len = 0;
            self.is_binary = false;
        }
        self.source.target = Target::None;
        self.merge_base = None;
        self.pending_merge = None;
        self.archives.clear_cached_asset();
        self.replace_progress = None;
    }

    pub fn prepare_folder_entries(&self, rel_dir: &str) -> Option<FolderEntriesPlan> {
        let archive_open_as = self.open_as.filter(|open_as| open_as.is_archive());
        FolderEntriesPlan::prepare(
            self.source.folder_root(),
            archive_open_as,
            &self.source.target,
            rel_dir,
        )
    }

    pub fn list_folder_entries(&self, rel_dir: &str) -> io::Result<Option<Vec<FolderEntry>>> {
        let Some(plan) = self.prepare_folder_entries(rel_dir) else {
            return Ok(None);
        };
        plan.read().map(Some)
    }

    pub fn set_archive_password(&mut self, rel_path: &str, password: &str) -> io::Result<()> {
        let path = if rel_path.is_empty() {
            match &self.source.target {
                Target::Archive { path, .. } => path.clone(),
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "アーカイブを開いていません",
                    ))
                }
            }
        } else {
            let root = self.source.folder_root().ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidInput, "フォルダを開いていません")
            })?;
            workspace_ops::resolve_workspace_entry(root, rel_path)?
        };
        self.archives.set_password(path, password);
        Ok(())
    }

    pub fn prepare_list_archive_entries(
        &self,
        rel_path: &str,
    ) -> io::Result<Option<ArchiveListPlan>> {
        let resolved_rel = if rel_path.is_empty() {
            None
        } else {
            let Some(root) = self.source.folder_root() else {
                return Ok(None);
            };
            Some(workspace_ops::resolve_workspace_entry(root, rel_path)?)
        };
        self.archives
            .prepare_list_for_target(&self.source, self.open_as, rel_path, resolved_rel)
    }

    // ツリーの展開ボタン用。zip/xlsx/xls の中身 (エントリ名一覧) だけを安価に取得する
    // (本文は展開しない)。rel_path が空文字なら「直接開いているアーカイブ自身」、
    // それ以外はフォルダ内の実ファイル (zip/xlsx/xls) の相対パス。
    pub fn list_archive_entries(&self, rel_path: &str) -> io::Result<Option<Vec<String>>> {
        let Some(plan) = self.prepare_list_archive_entries(rel_path)? else {
            return Ok(None);
        };
        plan.read().map(Some)
    }

    // フォルダ内に空の新規ファイルを作り、その場で開く (サイドバーの「新規メモ作成」)。
    // rel_dir はフォルダルートからの相対パス(サブフォルダ見出しを右クリックした場合)。
    pub fn create_note(
        &mut self,
        rel_dir: Option<&str>,
        name: &str,
        enc: Encoding,
        eol: Eol,
    ) -> io::Result<DocInfo> {
        let root = self.require_folder_root()?;
        let path = workspace_ops::create_note_file(&root, rel_dir, name)?;
        let mut d = match Doc::open_file(&path, Arc::clone(self.archives.port())) {
            Ok(doc) => doc,
            Err(error) => {
                let _ = std::fs::remove_file(&path);
                return Err(error);
            }
        };
        d.source.root = Some(root);
        d.enc = enc;
        d.eol = eol;
        let path_str = path.to_string_lossy().into_owned();
        let info = match d.info(path_str) {
            Ok(info) => info,
            Err(error) => {
                let _ = std::fs::remove_file(&path);
                return Err(error);
            }
        };
        d.archives.take_passwords_from(&mut self.archives);
        d.delete_backups = std::mem::take(&mut self.delete_backups);
        *self = d;
        Ok(info)
    }

    pub fn prepare_create_folder_root(&self) -> io::Result<PathBuf> {
        self.require_folder_root()
    }

    // ファイルツリーの作成ボタン/右クリック用。指定ディレクトリ直下へ空フォルダを1つ作る。
    pub fn create_folder(&self, rel_dir: &str, name: &str) -> io::Result<String> {
        let root = self.require_folder_root()?;
        workspace_ops::create_folder(&root, rel_dir, name)
    }

    fn prepare_destination(
        &mut self,
        destination: &Path,
        destination_rel_path: &str,
        overwrite: bool,
        collision_message: &str,
    ) -> io::Result<Option<String>> {
        let exists = match std::fs::symlink_metadata(destination) {
            Ok(_) => true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error),
        };
        if !exists {
            return Ok(None);
        }
        if !overwrite {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                collision_message,
            ));
        }
        self.delete_entry(destination_rel_path)?;
        Ok(Some(destination_rel_path.to_string()))
    }

    fn restore_replaced_destination(&mut self, destination_rel_path: Option<&str>) {
        if let Some(rel_path) = destination_rel_path {
            let _ = self.restore_deleted_entry(rel_path);
        }
    }

    // サイドバー上のファイル/フォルダ見出しをリネームする。開いている文書自身または
    // その配下がリネーム対象なら、パス表記だけを追従させる (バッファは開き直さない)。
    pub fn rename_entry(&mut self, rel_path: &str, new_name: &str) -> io::Result<DocInfo> {
        let root = self.require_folder_root()?;
        workspace_ops::rename_entry(
            WorkspaceTarget {
                root: &root,
                target: &mut self.source.target,
                buf: &mut self.buf,
            },
            rel_path,
            new_name,
        )?;
        self.workspace_info(&root)
    }

    // ファイルツリーからのコピー。コピー元・コピー先とも現在のフォルダ配下に限定し、
    // 既存項目の上書きとシンボリックリンクのコピーは拒否する。
    pub fn copy_entry(
        &mut self,
        source_rel_path: &str,
        target_rel_dir: &str,
    ) -> io::Result<DocInfo> {
        self.copy_entry_as(source_rel_path, target_rel_dir, "", false)
    }

    pub fn copy_entry_as(
        &mut self,
        source_rel_path: &str,
        target_rel_dir: &str,
        target_name: &str,
        overwrite: bool,
    ) -> io::Result<DocInfo> {
        let root = self.require_folder_root()?;
        let plan = workspace_ops::plan_entry_transfer(
            &root,
            source_rel_path,
            target_rel_dir,
            target_name,
            "コピー",
        )?;
        if plan.is_same_location() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "コピー先に同名のファイルまたはフォルダがあります",
            ));
        }
        let replaced = self.prepare_destination(
            &plan.destination,
            &plan.destination_rel_path,
            overwrite,
            "コピー先に同名のファイルまたはフォルダがあります",
        )?;
        if let Err(error) = workspace_ops::copy_entry_recursive(&plan.source, &plan.destination) {
            if std::fs::symlink_metadata(&plan.destination).is_ok() {
                let _ = self.delete_entry_without_backup(&plan.destination_rel_path);
            }
            self.restore_replaced_destination(replaced.as_deref());
            return Err(error);
        }
        self.workspace_info(&root)
    }

    // フォルダビューからのD&D移動。移動元・移動先とも現在のフォルダ配下に限定し、
    // 開いている文書のパスだけを追従させる (本文とdirty状態は保持する)。
    pub fn move_entry(
        &mut self,
        source_rel_path: &str,
        target_rel_dir: &str,
    ) -> io::Result<DocInfo> {
        self.move_entry_as(source_rel_path, target_rel_dir, "", false)
    }

    pub fn move_entry_as(
        &mut self,
        source_rel_path: &str,
        target_rel_dir: &str,
        target_name: &str,
        overwrite: bool,
    ) -> io::Result<DocInfo> {
        let root = self.require_folder_root()?;
        let plan = workspace_ops::plan_entry_transfer(
            &root,
            source_rel_path,
            target_rel_dir,
            target_name,
            "移動",
        )?;
        if plan.is_same_location() {
            return self.workspace_info(&root);
        }
        let affected = workspace_ops::compute_move_affected(&self.source.target, &plan)?;
        let replaced = self.prepare_destination(
            &plan.destination,
            &plan.destination_rel_path,
            overwrite,
            "移動先に同名のファイルまたはフォルダがあります",
        )?;
        let move_result = workspace_ops::execute_move(
            WorkspaceTarget {
                root: &root,
                target: &mut self.source.target,
                buf: &mut self.buf,
            },
            &plan,
            affected,
        );
        if let Err(error) = move_result {
            self.restore_replaced_destination(replaced.as_deref());
            return Err(error);
        }
        self.workspace_info(&root)
    }

    // フォルダビューからの削除は、開いているフォルダの配下だけに限定する。
    // 巨大ファイルを選択中でも削除できるよう、削除対象なら保持中のハンドルを先に解放する。
    pub fn delete_entry(&mut self, rel_path: &str) -> io::Result<DocInfo> {
        self.delete_entry_internal(rel_path, true)
    }

    pub fn delete_entry_without_backup(&mut self, rel_path: &str) -> io::Result<DocInfo> {
        self.delete_entry_internal(rel_path, false)
    }

    fn delete_entry_internal(
        &mut self,
        rel_path: &str,
        record_backup: bool,
    ) -> io::Result<DocInfo> {
        let root = self.require_folder_root()?;
        let outcome = workspace_ops::delete_entry(
            WorkspaceTarget {
                root: &root,
                target: &mut self.source.target,
                buf: &mut self.buf,
            },
            &mut self.delete_backups,
            rel_path,
            record_backup,
        )?;
        if let DeleteOutcome::Detached { released_mapping } = outcome {
            self.reset_after_delete_detach(released_mapping);
            return self.info(root.to_string_lossy().into_owned());
        }
        self.workspace_info(&root)
    }

    // セッション内の直近の削除を元の場所へ戻す。バックアップはアプリ終了まで保持し、
    // 再度削除した場合は新しい履歴として積み直す。
    pub fn restore_deleted_entry(&mut self, rel_path: &str) -> io::Result<DocInfo> {
        let root = self.require_folder_root()?;
        self.delete_backups.restore(&root, rel_path)?;
        self.workspace_info(&root)
    }

    // 同じフォルダを再オープンしたときだけ、セッション内削除の復元履歴を引き継ぐ。
    // 別フォルダへ移る場合は相対パスが別の対象を指すため引き継がない。
    pub fn take_deleted_entries_from(&mut self, previous: &mut Doc) {
        self.archives.take_passwords_from(&mut previous.archives);
        self.delete_backups.take_from_if_same_root(
            self.source.folder_root(),
            previous.source.folder_root(),
            &mut previous.delete_backups,
        );
    }

    pub fn confidential_archive_paths(&self) -> Vec<PathBuf> {
        self.archives.password_paths()
    }

    pub fn is_confidential_archive(&self, archive: &Path) -> bool {
        self.archives.has_password(archive)
    }

    pub fn clear_confidential_archives(
        &mut self,
        targets: Option<&[PathBuf]>,
    ) -> ClosedConfidentialArchives {
        let removed_paths: Vec<PathBuf> = match targets {
            None => self.archives.clear_all_passwords(),
            Some(list) => {
                let matched: Vec<PathBuf> = self
                    .archives
                    .password_paths()
                    .into_iter()
                    .filter(|held| {
                        list.iter()
                            .any(|target| equivalent_existing_path(held, target))
                    })
                    .collect();
                for path in &matched {
                    self.archives.clear_password(path);
                }
                matched
            }
        };

        for path in &removed_paths {
            self.archives.clear_cached_asset_for(path);
        }

        let workspace_rel_paths: Vec<String> = self
            .source
            .folder_root()
            .map(|root| {
                removed_paths
                    .iter()
                    .filter_map(|path| {
                        path.strip_prefix(root)
                            .ok()
                            .map(|rel| rel.to_string_lossy().replace('\\', "/"))
                    })
                    .collect()
            })
            .unwrap_or_default();

        let cleared_active_doc = matches!(
            &self.source.target,
            Target::Archive { path, .. }
                if removed_paths.iter().any(|removed| equivalent_existing_path(path, removed))
        );
        if cleared_active_doc {
            self.reset_after_delete_detach(true);
            self.open_as = None;
            self.entry_open_as = None;
            self.diagram_assets.clear_pending();
            self.bump_edit_seq();
        }

        ClosedConfidentialArchives {
            archive_paths: removed_paths
                .into_iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
            workspace_rel_paths,
            cleared_active_doc,
        }
    }
}

#[cfg(test)]
mod confidential_archive_tests {
    use super::*;

    // Feature: Doc の機密アーカイブ一括・選択破棄
    // Scenario: パスワード保持中のアーカイブを clear_confidential_archives で破棄するとパスワードと展開状態が消える
    // Given: Doc に2件の機密アーカイブのパスワードが登録されている
    // When: 1件だけ指定して clear_confidential_archives を呼び、次に None で全件破棄する
    // Then: 指定分だけが先に消え、残りは全件破棄で消去される
    #[test]
    fn clear_confidential_archives_removes_target_and_all_passwords() {
        let mut doc = Doc::empty();
        let a = PathBuf::from(r"C:\vault\secret-a.7z");
        let b = PathBuf::from(r"C:\vault\secret-b.7z");
        doc.archives.set_password(a.clone(), "pass-a");
        doc.archives.set_password(b.clone(), "pass-b");

        assert!(doc.is_confidential_archive(&a));
        assert_eq!(doc.confidential_archive_paths().len(), 2);

        let partial = doc.clear_confidential_archives(Some(std::slice::from_ref(&a)));
        assert_eq!(
            partial.archive_paths,
            vec![a.to_string_lossy().into_owned()]
        );
        assert!(!partial.cleared_active_doc);
        assert!(!doc.is_confidential_archive(&a));
        assert!(doc.is_confidential_archive(&b));

        let all = doc.clear_confidential_archives(None);
        assert_eq!(all.archive_paths, vec![b.to_string_lossy().into_owned()]);
        assert!(doc.confidential_archive_paths().is_empty());
    }
}
