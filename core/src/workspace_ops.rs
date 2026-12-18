use crate::buffer::TextBuffer;
use crate::document_assets::{is_symlink_or_reparse_point, markdown_asset_dir, remove_empty_dir};
use crate::document_source::{equivalent_existing_path, Target};
use crate::document_types::OpenAs;
use crate::fileio;
use crate::filename::next_available_path;
use crate::folder::FolderEntry;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_DELETE_BACKUP: AtomicU64 = AtomicU64::new(0);

const MAX_DELETE_BACKUP_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DELETE_BACKUP_ENTRIES: usize = 5_000;

struct CopyBudget {
    max_bytes: u64,
    max_entries: usize,
    bytes: u64,
    entries: usize,
}

struct DeletedEntry {
    relative_path: String,
    backup: PathBuf,
}

#[derive(Default)]
pub(crate) struct DeleteBackupHistory {
    entries: Vec<DeletedEntry>,
}

impl DeleteBackupHistory {
    pub(crate) fn push(&mut self, relative_path: String, backup: PathBuf) {
        self.entries.push(DeletedEntry {
            relative_path,
            backup,
        });
    }

    pub(crate) fn restore(&mut self, root: &Path, rel_path: &str) -> io::Result<()> {
        let rel_path = normalize_move_path(rel_path, false)?;
        let index = self
            .entries
            .iter()
            .rposition(|entry| entry.relative_path.eq_ignore_ascii_case(&rel_path))
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "元に戻す削除履歴がありません")
            })?;
        let entry = self.entries.remove(index);
        let loc = match crate::link::resolve_workspace_entry_itself(root, &rel_path) {
            Ok(loc) => loc,
            Err(error) => {
                self.entries.insert(index, entry);
                return Err(error);
            }
        };
        let target = loc.entry_path;
        if std::fs::symlink_metadata(&target).is_ok() {
            self.entries.insert(index, entry);
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "元の場所に同名のファイルまたはフォルダがあります",
            ));
        }
        if let Err(error) = copy_entry_recursive(&entry.backup, &target) {
            self.entries.insert(index, entry);
            return Err(error);
        }
        remove_delete_backup(&entry.backup);
        Ok(())
    }

    pub(crate) fn take_from_if_same_root(
        &mut self,
        root: Option<&Path>,
        previous_root: Option<&Path>,
        previous: &mut Self,
    ) {
        let (Some(root), Some(previous_root)) = (root, previous_root) else {
            return;
        };
        if equivalent_existing_path(root, previous_root) {
            self.entries = std::mem::take(&mut previous.entries);
        }
    }
}

impl Drop for DeleteBackupHistory {
    fn drop(&mut self) {
        for entry in &self.entries {
            remove_delete_backup(&entry.backup);
        }
    }
}

pub struct FolderEntriesPlan {
    root: PathBuf,
    rel_dir: String,
    archive_override: Option<PathBuf>,
}

impl FolderEntriesPlan {
    pub(crate) fn prepare(
        root: Option<&Path>,
        open_as: Option<OpenAs>,
        target: &Target,
        rel_dir: &str,
    ) -> Option<Self> {
        let root = root?.to_path_buf();
        let archive_override = match target {
            Target::Archive { path, .. } if open_as.is_some() => Some(path.clone()),
            _ => None,
        };
        Some(Self {
            root,
            rel_dir: rel_dir.to_string(),
            archive_override,
        })
    }

    pub fn read(self) -> io::Result<Vec<FolderEntry>> {
        let mut entries = crate::folder::list_children(&self.root, &self.rel_dir)?;
        if let Some(path) = self.archive_override {
            let listed_dir = crate::link::resolve_workspace_target(&self.root, &self.rel_dir)?;
            if path.parent() == Some(listed_dir.as_path()) {
                if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                    if let Some(entry) = entries.iter_mut().find(|entry| entry.name == name) {
                        entry.is_archive = true;
                    }
                }
            }
        }
        Ok(entries)
    }
}

pub(crate) struct WorkspaceTarget<'a> {
    pub(crate) root: &'a Path,
    pub(crate) target: &'a mut Target,
    pub(crate) buf: &'a mut TextBuffer,
}

pub(crate) enum DeleteOutcome {
    Preserved,
    Detached { released_mapping: bool },
}

pub(crate) struct EntryTransferPlan {
    pub(crate) source: PathBuf,
    pub(crate) canonical_source: PathBuf,
    pub(crate) destination: PathBuf,
    pub(crate) destination_rel_path: String,
    pub(crate) source_is_link: bool,
}

impl EntryTransferPlan {
    pub(crate) fn is_same_location(&self) -> bool {
        self.destination == self.source
            || std::fs::canonicalize(&self.destination)
                .ok()
                .is_some_and(|path| path == self.canonical_source)
    }
}

fn canonicalize_or_existing_ancestor(path: &Path) -> io::Result<Option<PathBuf>> {
    match path.canonicalize() {
        Ok(canonical) => Ok(Some(canonical)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut cursor = path.parent();
            while let Some(ancestor) = cursor {
                if ancestor.as_os_str().is_empty() {
                    return Ok(None);
                }
                match ancestor.canonicalize() {
                    Ok(canonical) => return Ok(Some(canonical)),
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        cursor = ancestor.parent();
                    }
                    Err(err) => return Err(err),
                }
            }
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

pub(crate) fn is_delete_target_affected(
    current_path: Option<&Path>,
    canonical_target: &Path,
) -> io::Result<bool> {
    let Some(path) = current_path else {
        return Ok(false);
    };
    let Some(current) = canonicalize_or_existing_ancestor(path)? else {
        return Ok(false);
    };
    Ok(current == canonical_target || current.starts_with(canonical_target))
}

pub(crate) fn create_empty_file(path: &Path) -> io::Result<()> {
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "同名のファイルが既にあります",
        )),
        Err(error) => Err(error),
    }
}

pub(crate) fn normalize_move_path(relative: &str, allow_empty: bool) -> io::Result<String> {
    if relative.is_empty() {
        if allow_empty {
            return Ok(String::new());
        }
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "移動元が空です",
        ));
    }
    let normalized = relative.replace('\\', "/");
    let path = Path::new(&normalized);
    if path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::CurDir
                    | Component::ParentDir
                    | Component::RootDir
                    | Component::Prefix(_)
            )
        })
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "不正な移動先です",
        ));
    }
    Ok(normalized)
}

pub(crate) fn resolve_workspace_entry(root: &Path, relative: &str) -> io::Result<PathBuf> {
    let normalized = normalize_move_path(relative, false)?;
    crate::link::resolve_workspace_target(root, &normalized)
}

pub(crate) fn resolve_workspace_dir(root: &Path, rel_dir: &str) -> io::Result<PathBuf> {
    let normalized = normalize_move_path(rel_dir, true)?;
    let dir = crate::link::resolve_workspace_target(root, &normalized)?;
    if !std::fs::metadata(&dir)?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "指定されたフォルダが見つかりません",
        ));
    }
    Ok(dir)
}

struct MarkdownAssetMovePlan {
    source: PathBuf,
    destination: PathBuf,
    destination_parent: PathBuf,
}

struct MarkdownAssetMove {
    source: PathBuf,
    destination: PathBuf,
    destination_parent: PathBuf,
    created_destination_parent: bool,
}

fn markdown_asset_move_plan(
    source: &Path,
    destination: &Path,
) -> io::Result<Option<MarkdownAssetMovePlan>> {
    let source_doc_metadata = std::fs::symlink_metadata(source)?;
    if !source_doc_metadata.is_file() || is_symlink_or_reparse_point(&source_doc_metadata) {
        return Ok(None);
    }
    let (Some(source_asset), Some(destination_asset)) =
        (markdown_asset_dir(source), markdown_asset_dir(destination))
    else {
        return Ok(None);
    };
    let source_metadata = match std::fs::symlink_metadata(&source_asset) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !source_metadata.is_dir() || is_symlink_or_reparse_point(&source_metadata) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "文書画像フォルダの場所にフォルダ以外の項目があります",
        ));
    }
    match std::fs::symlink_metadata(&destination_asset) {
        Ok(metadata) if is_symlink_or_reparse_point(&metadata) => {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "移動先に同名の文書画像フォルダがあります",
            ));
        }
        Ok(_) if !equivalent_existing_path(&source_asset, &destination_asset) => {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "移動先に同名の文書画像フォルダがあります",
            ));
        }
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let destination_parent = destination_asset
        .parent()
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "文書画像フォルダの移動先が不正です",
            )
        })?
        .to_path_buf();
    Ok(Some(MarkdownAssetMovePlan {
        source: source_asset,
        destination: destination_asset,
        destination_parent,
    }))
}

fn execute_markdown_asset_move(plan: MarkdownAssetMovePlan) -> io::Result<MarkdownAssetMove> {
    let created_destination_parent = match std::fs::symlink_metadata(&plan.destination_parent) {
        Ok(_) => false,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            std::fs::create_dir_all(&plan.destination_parent)?;
            true
        }
        Err(error) => return Err(error),
    };
    if let Err(error) = std::fs::rename(&plan.source, &plan.destination) {
        if created_destination_parent {
            let _ = remove_empty_dir(&plan.destination_parent);
        }
        return Err(error);
    }
    Ok(MarkdownAssetMove {
        source: plan.source,
        destination: plan.destination,
        destination_parent: plan.destination_parent,
        created_destination_parent,
    })
}

fn rollback_markdown_asset_move(move_result: &MarkdownAssetMove) {
    let _ = std::fs::rename(&move_result.destination, &move_result.source);
    if move_result.created_destination_parent {
        let _ = remove_empty_dir(&move_result.destination_parent);
    }
}

fn cleanup_markdown_asset_source_parent(move_result: &MarkdownAssetMove) {
    if let Some(parent) = move_result.source.parent() {
        let _ = remove_empty_dir(parent);
    }
}

fn with_markdown_asset_move<T>(
    asset_plan: Option<MarkdownAssetMovePlan>,
    operation: impl FnOnce() -> io::Result<T>,
) -> io::Result<T> {
    let asset_move = asset_plan.map(execute_markdown_asset_move).transpose()?;
    let result = operation();
    match result {
        Ok(value) => {
            if let Some(asset_move) = asset_move.as_ref() {
                cleanup_markdown_asset_source_parent(asset_move);
            }
            Ok(value)
        }
        Err(error) => {
            if let Some(asset_move) = asset_move.as_ref() {
                rollback_markdown_asset_move(asset_move);
            }
            Err(error)
        }
    }
}

pub(crate) fn copy_entry_recursive(source: &Path, destination: &Path) -> io::Result<()> {
    let metadata = std::fs::symlink_metadata(source)?;
    if is_symlink_or_reparse_point(&metadata) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "シンボリックリンクはコピーできません",
        ));
    }
    if metadata.is_dir() {
        std::fs::create_dir(destination)?;
        for entry in std::fs::read_dir(source)? {
            let entry = entry?;
            copy_entry_recursive(&entry.path(), &destination.join(entry.file_name()))?;
        }
    } else {
        std::fs::copy(source, destination)?;
    }
    Ok(())
}

struct EntryPaths {
    source: PathBuf,
    target_dir: PathBuf,
    canonical_source: PathBuf,
    target_rel_dir: String,
    source_is_link: bool,
}

fn join_logical_rel_path(rel_dir: &str, name: &str) -> String {
    if rel_dir.is_empty() {
        name.to_string()
    } else {
        format!("{rel_dir}/{name}")
    }
}

fn resolve_entry_paths(
    root: &Path,
    source_rel_path: &str,
    target_rel_dir: &str,
    operation: &str,
) -> io::Result<EntryPaths> {
    let source_rel_path = normalize_move_path(source_rel_path, false)?;
    let target_rel_dir = normalize_move_path(target_rel_dir, true)?;
    let source_loc = crate::link::resolve_workspace_entry_itself(root, &source_rel_path)?;
    let source_is_link = source_loc.is_link();
    let source_is_reparse = source_loc.is_reparse_link;
    let source = source_loc.entry_path;
    let target_dir = resolve_workspace_dir(root, &target_rel_dir)?;
    let source_metadata = std::fs::symlink_metadata(&source)?;
    if source_is_reparse && operation == "コピー" {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "シンボリックリンクはコピーできません",
        ));
    }
    let canonical_target_dir = target_dir.canonicalize()?;
    if !canonical_target_dir.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("{operation}先のフォルダが見つかりません"),
        ));
    }
    let canonical_source = if source_is_reparse {
        source.clone()
    } else {
        source.canonicalize()?
    };
    if !source_is_reparse
        && source_metadata.is_dir()
        && canonical_target_dir.starts_with(&canonical_source)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("フォルダ自身やその配下へは{operation}できません"),
        ));
    }
    Ok(EntryPaths {
        source,
        target_dir,
        canonical_source,
        target_rel_dir,
        source_is_link,
    })
}

fn copy_entry_recursive_limited(
    source: &Path,
    destination: &Path,
    budget: &mut CopyBudget,
) -> io::Result<()> {
    budget.entries = budget.entries.saturating_add(1);
    if budget.entries > budget.max_entries {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "削除バックアップのファイル数が上限を超えています",
        ));
    }
    let metadata = std::fs::symlink_metadata(source)?;
    if is_symlink_or_reparse_point(&metadata) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "シンボリックリンクはコピーできません",
        ));
    }
    if metadata.is_dir() {
        std::fs::create_dir(destination)?;
        for entry in std::fs::read_dir(source)? {
            let entry = entry?;
            copy_entry_recursive_limited(
                &entry.path(),
                &destination.join(entry.file_name()),
                budget,
            )?;
        }
    } else {
        budget.bytes = budget.bytes.saturating_add(metadata.len());
        if budget.bytes > budget.max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "削除バックアップの合計サイズが上限を超えています",
            ));
        }
        std::fs::copy(source, destination)?;
    }
    Ok(())
}

fn create_delete_backup(source: &Path) -> io::Result<PathBuf> {
    create_delete_backup_with_limit(source, MAX_DELETE_BACKUP_BYTES, MAX_DELETE_BACKUP_ENTRIES)
}

pub(crate) fn create_delete_backup_with_limit(
    source: &Path,
    max_bytes: u64,
    max_entries: usize,
) -> io::Result<PathBuf> {
    let id = NEXT_DELETE_BACKUP.fetch_add(1, Ordering::Relaxed);
    let root = std::env::temp_dir().join(format!("wasabipad-delete-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&root)?;
    let backup = root.join("entry");
    let mut budget = CopyBudget {
        max_bytes,
        max_entries,
        bytes: 0,
        entries: 0,
    };
    if let Err(error) = copy_entry_recursive_limited(source, &backup, &mut budget) {
        let _ = std::fs::remove_dir_all(&root);
        return Err(error);
    }
    Ok(backup)
}

pub(crate) fn remove_delete_backup(backup: &Path) {
    if let Some(root) = backup.parent() {
        let _ = std::fs::remove_dir_all(root);
    }
}

fn rebase_path(path: &mut PathBuf, old_root: &Path, new_root: &Path) {
    if let Ok(rest) = path.strip_prefix(old_root) {
        *path = if rest.as_os_str().is_empty() {
            new_root.to_path_buf()
        } else {
            new_root.join(rest)
        };
    }
}

fn release_target_file(target: &mut Target) -> bool {
    match target {
        Target::File { source_file, .. } | Target::Archive { source_file, .. } => {
            source_file.take().is_some()
        }
        Target::None => false,
    }
}

fn restore_target_file(target: &mut Target, released: bool) {
    if !released {
        return;
    }
    match target {
        Target::File {
            path, source_file, ..
        }
        | Target::Archive {
            path, source_file, ..
        } => {
            if source_file.is_none() {
                *source_file = fileio::open_exclusive(path).ok();
            }
        }
        Target::None => {}
    }
}

pub(crate) fn restore_target_and_mapping(
    target: &mut Target,
    buf: &mut TextBuffer,
    released_handle: bool,
    released_mapping: bool,
) -> io::Result<()> {
    restore_target_file(target, released_handle);
    if !released_mapping {
        return Ok(());
    }
    let path = match target {
        Target::File {
            path, source_file, ..
        } => {
            if let Some(file) = source_file.as_ref().and_then(|f| f.try_clone().ok()) {
                return buf.restore_backing_file(file);
            }
            Some((path.as_path(), false))
        }
        Target::Archive { path, .. } => Some((path.as_path(), true)),
        Target::None => None,
    };
    let Some((path, is_archive)) = path else {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "復元先のファイルパスが見つかりません",
        ));
    };
    let file = if is_archive {
        fileio::open_exclusive(path).or_else(|_| fileio::open_shared(path))?
    } else {
        fileio::open_shared(path)?
    };
    buf.restore_backing_file(file)
}

fn rename_or_move_preserving_target(
    target: &mut Target,
    buf: &mut TextBuffer,
    source: &Path,
    destination: &Path,
    affected: bool,
    asset_plan: Option<MarkdownAssetMovePlan>,
) -> io::Result<()> {
    with_markdown_asset_move(asset_plan, || {
        let mut held_target = affected.then(|| std::mem::replace(target, Target::None));
        let released_handle = held_target
            .as_mut()
            .map(release_target_file)
            .unwrap_or(false);
        let released_mapping = affected && buf.release_backing_file();
        let rename_result = std::fs::rename(source, destination);
        match rename_result {
            Ok(()) => {
                if let Some(mut held) = held_target {
                    match &mut held {
                        Target::File { path, .. } | Target::Archive { path, .. } => {
                            rebase_path(path, source, destination);
                        }
                        Target::None => {}
                    }
                    let restore_result = restore_target_and_mapping(
                        &mut held,
                        buf,
                        released_handle,
                        released_mapping,
                    );
                    *target = held;
                    restore_result?;
                }
                Ok(())
            }
            Err(error) => {
                if let Some(mut held) = held_target {
                    let _ = restore_target_and_mapping(
                        &mut held,
                        buf,
                        released_handle,
                        released_mapping,
                    );
                    *target = held;
                }
                Err(error)
            }
        }
    })
}

pub(crate) fn create_note_file(
    root: &Path,
    rel_dir: Option<&str>,
    name: &str,
) -> io::Result<PathBuf> {
    crate::validate_windows_file_name(name)?;
    let dir = resolve_workspace_dir(root, rel_dir.unwrap_or(""))?;
    let path = if dir.join(name).exists() {
        let requested = dir.join(name);
        let stem = requested
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or(name);
        let extension = requested
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("");
        next_available_path(&dir, stem, extension)?
    } else {
        dir.join(name)
    };
    create_empty_file(&path)?;
    Ok(path)
}

pub fn create_folder(root: &Path, rel_dir: &str, name: &str) -> io::Result<String> {
    crate::validate_windows_file_name(name)?;
    let dir = resolve_workspace_dir(root, rel_dir)?;
    let path = next_available_path(&dir, name, "")?;
    let actual_name = path
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "フォルダ名が不正です"))?;
    std::fs::create_dir(path)?;
    Ok(actual_name)
}

pub(crate) fn rename_entry(
    ws: WorkspaceTarget<'_>,
    rel_path: &str,
    new_name: &str,
) -> io::Result<()> {
    crate::validate_windows_file_name(new_name)?;
    let rel_path = normalize_move_path(rel_path, false)?;
    let loc = crate::link::resolve_workspace_entry_itself(ws.root, &rel_path)?;
    let is_link_self = loc.is_link();
    let old_abs = loc.entry_path;
    let _metadata = std::fs::symlink_metadata(&old_abs)?;
    let parent = &loc.parent_real_dir;
    let new_abs = parent.join(new_name);
    if std::fs::symlink_metadata(&new_abs).is_ok() && !equivalent_existing_path(&old_abs, &new_abs)
    {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "同名のファイルまたはフォルダが既にあります",
        ));
    }
    let asset_plan = if is_link_self {
        None
    } else {
        markdown_asset_move_plan(&old_abs, &new_abs)?
    };
    let current_path = ws.target.display_path().map(Path::to_path_buf);
    let affected = if is_link_self {
        false
    } else {
        let canonical_old = old_abs.canonicalize()?;
        is_delete_target_affected(current_path.as_deref(), &canonical_old)?
    };
    rename_or_move_preserving_target(ws.target, ws.buf, &old_abs, &new_abs, affected, asset_plan)
}

pub(crate) fn plan_entry_transfer(
    root: &Path,
    source_rel_path: &str,
    target_rel_dir: &str,
    target_name: &str,
    operation: &str,
) -> io::Result<EntryTransferPlan> {
    let EntryPaths {
        source,
        target_dir,
        canonical_source,
        target_rel_dir,
        source_is_link,
    } = resolve_entry_paths(root, source_rel_path, target_rel_dir, operation)?;
    let source_name = source.file_name().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{operation}元の名前を取得できません"),
        )
    })?;
    let name = if target_name.is_empty() {
        source_name.to_os_string()
    } else {
        crate::validate_windows_file_name(target_name)?;
        std::ffi::OsString::from(target_name)
    };
    let name_str = name.to_string_lossy().into_owned();
    let destination_rel_path = join_logical_rel_path(&target_rel_dir, &name_str);
    let destination = target_dir.join(name);
    Ok(EntryTransferPlan {
        source,
        canonical_source,
        destination,
        destination_rel_path,
        source_is_link,
    })
}

pub(crate) fn execute_move(
    ws: WorkspaceTarget<'_>,
    plan: &EntryTransferPlan,
    affected: bool,
) -> io::Result<()> {
    let asset_plan = if plan.source_is_link {
        None
    } else {
        markdown_asset_move_plan(&plan.source, &plan.destination)?
    };
    rename_or_move_preserving_target(
        ws.target,
        ws.buf,
        &plan.source,
        &plan.destination,
        affected,
        asset_plan,
    )
}

pub(crate) fn compute_move_affected(target: &Target, plan: &EntryTransferPlan) -> io::Result<bool> {
    if plan.source_is_link {
        return Ok(false);
    }
    let current_path = target.display_path().map(Path::to_path_buf);
    is_delete_target_affected(current_path.as_deref(), &plan.canonical_source)
}

pub(crate) fn delete_entry(
    ws: WorkspaceTarget<'_>,
    history: &mut DeleteBackupHistory,
    rel_path: &str,
    record_backup: bool,
) -> io::Result<DeleteOutcome> {
    if rel_path.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "フォルダ自体は削除できません",
        ));
    }
    let rel_path = normalize_move_path(rel_path, false)?;
    let loc = crate::link::resolve_workspace_entry_itself(ws.root, &rel_path)?;
    let is_link_self = loc.is_link();
    let is_reparse_link = loc.is_reparse_link;
    let target_path = loc.entry_path;
    let _metadata = std::fs::symlink_metadata(&target_path)?;

    let current_path = ws.target.display_path().map(Path::to_path_buf);
    let affected = if is_link_self {
        false
    } else {
        let canonical_target = target_path.canonicalize()?;
        is_delete_target_affected(current_path.as_deref(), &canonical_target)?
    };
    let mut held_target = if affected {
        Some(std::mem::replace(ws.target, Target::None))
    } else {
        None
    };
    let released_handle = held_target
        .as_mut()
        .map(release_target_file)
        .unwrap_or(false);
    let released_mapping = affected && ws.buf.release_backing_file();
    let backup = if record_backup && !is_reparse_link {
        match create_delete_backup(&target_path) {
            Ok(backup) => Some(backup),
            Err(error) => {
                if let Some(mut held) = held_target.take() {
                    let _ = restore_target_and_mapping(
                        &mut held,
                        ws.buf,
                        released_handle,
                        released_mapping,
                    );
                    *ws.target = held;
                }
                return Err(error);
            }
        }
    } else {
        None
    };
    if let Err(error) = delete_entry_to_recycle_bin(&target_path) {
        if let Some(backup) = backup.as_deref() {
            remove_delete_backup(backup);
        }
        if let Some(mut held) = held_target.take() {
            let _ =
                restore_target_and_mapping(&mut held, ws.buf, released_handle, released_mapping);
            *ws.target = held;
        }
        return Err(error);
    }
    if let Some(backup) = backup {
        history.push(rel_path, backup);
    }

    if affected {
        drop(held_target);
        *ws.target = Target::None;
        return Ok(DeleteOutcome::Detached { released_mapping });
    }
    Ok(DeleteOutcome::Preserved)
}

fn delete_entry_to_recycle_bin(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::{
            SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
            FO_DELETE, SHFILEOPSTRUCTW,
        };

        // SHFileOperationW は複数パスを受け取る形式で、終端のNULが2つ必要。
        let mut from: Vec<u16> = path.as_os_str().encode_wide().collect();
        from.extend([0, 0]);
        let mut operation = SHFILEOPSTRUCTW {
            hwnd: std::ptr::null_mut(),
            wFunc: FO_DELETE,
            pFrom: from.as_ptr(),
            pTo: std::ptr::null(),
            fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT) as u16,
            fAnyOperationsAborted: 0,
            hNameMappings: std::ptr::null_mut(),
            lpszProgressTitle: std::ptr::null(),
        };
        let result = unsafe { SHFileOperationW(&mut operation) };
        if result != 0 {
            return Err(io::Error::from_raw_os_error(result));
        }
        if operation.fAnyOperationsAborted != 0 {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "削除が中止されました",
            ));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        if path.is_dir() {
            std::fs::remove_dir_all(path)
        } else {
            std::fs::remove_file(path)
        }
    }
}

pub fn copy_workspace_entry_no_overwrite(
    root: &Path,
    source_rel_path: &str,
    target_rel_dir: &str,
    target_name: &str,
) -> io::Result<()> {
    let plan = plan_entry_transfer(root, source_rel_path, target_rel_dir, target_name, "コピー")?;
    if plan.is_same_location() || std::fs::symlink_metadata(&plan.destination).is_ok() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "コピー先に同名のファイルまたはフォルダがあります",
        ));
    }
    if let Err(error) = copy_entry_recursive(&plan.source, &plan.destination) {
        if let Ok(meta) = std::fs::symlink_metadata(&plan.destination) {
            if meta.is_dir() && !is_symlink_or_reparse_point(&meta) {
                let _ = std::fs::remove_dir_all(&plan.destination);
            } else {
                let _ = std::fs::remove_file(&plan.destination);
            }
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_workspace(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad-ws-ops-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // Feature: 削除バックアップ履歴のライフサイクル管理
    // Scenario: DeleteBackupHistory の Drop 時および同一/別ルート比較引き継ぎ
    // Given: バックアップを持つ DeleteBackupHistory と同一・別フォルダのルートパス
    // When: 同一ルートで引き継いだ後に旧履歴をドロップし、別ルートでは引き継がずドロップする
    // Then: 引き継いだバックアップは維持され、未引き継ぎのバックアップディレクトリは Drop で自動削除される
    #[test]
    fn delete_backup_history_transfers_on_same_root_and_cleans_on_drop() {
        let root_a = temp_workspace("hist-a");
        let root_b = temp_workspace("hist-b");
        let src = root_a.join("a.txt");
        std::fs::write(&src, "hello").unwrap();

        let backup1 = create_delete_backup(&src).unwrap();
        let backup1_root = backup1.parent().unwrap().to_path_buf();
        let mut old_history = DeleteBackupHistory::default();
        old_history.push("a.txt".to_string(), backup1);

        let mut same_root_history = DeleteBackupHistory::default();
        same_root_history.take_from_if_same_root(Some(&root_a), Some(&root_a), &mut old_history);
        drop(old_history);
        assert!(backup1_root.exists());

        let mut other_root_history = DeleteBackupHistory::default();
        other_root_history.take_from_if_same_root(
            Some(&root_b),
            Some(&root_a),
            &mut same_root_history,
        );
        drop(same_root_history);
        assert!(!backup1_root.exists());

        let _ = std::fs::remove_dir_all(&root_a);
        let _ = std::fs::remove_dir_all(&root_b);
    }

    // Feature: エントリ移動・改名時の文書画像フォルダ原子性
    // Scenario: 本体操作失敗時に移動済み image_markdown/<stem> をロールバックする
    // Given: memo.md と image_markdown/memo/a.png がある
    // When: with_markdown_asset_move 内の本体操作が Err を返す
    // Then: image_markdown/memo/a.png が元の場所へ戻される
    #[test]
    fn rolls_back_markdown_asset_dir_when_rename_fails() {
        let root = temp_workspace("rollback");
        let old_doc = root.join("memo.md");
        let new_doc = root.join("sub").join("renamed.md");
        let asset_dir = root.join("image_markdown").join("memo");
        std::fs::create_dir_all(&asset_dir).unwrap();
        std::fs::write(&old_doc, "# memo").unwrap();
        std::fs::write(asset_dir.join("a.png"), b"png").unwrap();

        let plan = markdown_asset_move_plan(&old_doc, &new_doc).unwrap();
        assert!(plan.is_some());

        let err: io::Result<()> =
            with_markdown_asset_move(plan, || Err(io::Error::other("simulated rename failure")));
        assert!(err.is_err());
        assert!(asset_dir.join("a.png").is_file());
        assert!(!root
            .join("sub")
            .join("image_markdown")
            .join("renamed")
            .exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ロック外でのワークスペースエントリ非上書きコピー
    // Scenario: 新規コピーは成功し、同名既存エントリへの上書きは AlreadyExists で拒否される
    // Given: ワークスペースに source.txt と existing.txt がある
    // When: copy_workspace_entry_no_overwrite で copied.txt へコピーし、次に existing.txt へコピーする
    // Then: copied.txt は内容ごと複製され、existing.txt は AlreadyExists で保護される
    #[test]
    fn copies_workspace_entry_without_overwrite_and_protects_existing() {
        let root = temp_workspace("copy-no-overwrite");
        std::fs::write(root.join("source.txt"), "hello copy").unwrap();
        std::fs::write(root.join("existing.txt"), "keep me").unwrap();

        copy_workspace_entry_no_overwrite(&root, "source.txt", "", "copied.txt").unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("copied.txt")).unwrap(),
            "hello copy"
        );

        let err =
            copy_workspace_entry_no_overwrite(&root, "source.txt", "", "existing.txt").unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(
            std::fs::read_to_string(root.join("existing.txt")).unwrap(),
            "keep me"
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
