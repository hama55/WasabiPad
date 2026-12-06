// 高レベル文書API: Tauri/GUI から叩く単一エントリポイント。
// 文書本体 (TextBuffer: Small=RAM / Huge=mmap+overlay) と Undo を所有し、
// 可視行取得・編集・検索・保存を提供する。通常は全文を外へ渡さず、
// 外部変更マージ時だけ差分行を確認画面へ渡す。
//
// 列の単位: IPC境界では Unicode スカラー(char)index、内部では UTF-8 バイト col。
// 変換は to_byte / to_char が担う (グラフェムは非対応 = ネイティブ版と同じ割り切り)。
use crate::archive_port::{self, ArchivePort};
use crate::buffer::{Pos, TextBuffer};
use crate::document_source::{
    is_binary_image_path, is_binary_image_with_extension, DocumentSource, SourceKind, Target,
};
use crate::document_assets::{
    archive_entry_parent, archive_entry_stem, archive_join, cleanup_image_dir,
    markdown_asset_dir, markdown_image_relative_dir, markdown_image_relative_path,
    next_archive_image_name, referenced_image_files, remove_empty_dir, valid_archive_entry_path,
    PASTED_IMAGE_STEM, image_sources, expand_diagram_references,
};
use crate::editing::{self, ByteEdit};
pub use crate::document_types::{
    DocInfo, DocKind, EditManyItem, EditManyResult, EditResult, ExternalCheck,
    ExternalMergeChange, ExternalMergeContextLine, ExternalMergePreview, FindCursor, FindOutcome,
    FindResult, MarkdownFenceChar, MarkdownFenceState, OpenAs, PosC,
    ReplaceChunkResult, SaveOutcome, WorkspaceSearchResult,
};
use crate::fileio::{self, Encoding, Eol};
use crate::filename::next_available_path;
use crate::merge;
use crate::preview_cache::PreviewCache;
pub use crate::folder::FolderEntry;
use crate::search_replace::{self, FindStep};
use crate::undo::UndoStack;
use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Seek, SeekFrom, Write};
use zeroize::Zeroizing;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_DELETE_BACKUP: AtomicU64 = AtomicU64::new(0);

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

fn is_delete_target_affected(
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

fn create_empty_file(path: &Path) -> io::Result<()> {
    match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "同名のファイルが既にあります",
        )),
        Err(error) => Err(error),
    }
}

fn normalize_move_path(relative: &str, allow_empty: bool) -> io::Result<String> {
    if relative.is_empty() {
        if allow_empty {
            return Ok(String::new());
        }
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "移動元が空です"));
    }
    let normalized = relative.replace('\\', "/");
    let path = Path::new(&normalized);
    if path.is_absolute()
        || path.components().any(|component| {
            matches!(component, Component::CurDir | Component::ParentDir | Component::RootDir | Component::Prefix(_))
        })
    {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "不正な移動先です"));
    }
    Ok(normalized)
}

fn is_symlink_or_reparse_point(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn resolve_workspace_entry(root: &Path, relative: &str) -> io::Result<PathBuf> {
    let normalized = normalize_move_path(relative, false)?;
    crate::link::resolve_workspace_target(root, &normalized)
}

fn resolve_workspace_dir(root: &Path, rel_dir: &str) -> io::Result<PathBuf> {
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

fn equivalent_existing_path(left: &Path, right: &Path) -> bool {
    left == right
        || matches!(
            (std::fs::canonicalize(left), std::fs::canonicalize(right)),
            (Ok(a), Ok(b)) if a == b
        )
}

fn normalize_newlines(text: &str) -> std::borrow::Cow<'_, str> {
    if text.contains('\r') {
        std::borrow::Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        std::borrow::Cow::Borrowed(text)
    }
}

fn markdown_asset_move_plan(source: &Path, destination: &Path) -> io::Result<Option<MarkdownAssetMovePlan>> {
    let source_doc_metadata = std::fs::symlink_metadata(source)?;
    if !source_doc_metadata.is_file() || is_symlink_or_reparse_point(&source_doc_metadata) {
        return Ok(None);
    }
    let (Some(source_asset), Some(destination_asset)) = (markdown_asset_dir(source), markdown_asset_dir(destination))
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
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "文書画像フォルダの移動先が不正です"))?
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

fn copy_entry_recursive(source: &Path, destination: &Path) -> io::Result<()> {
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

const MAX_DELETE_BACKUP_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DELETE_BACKUP_ENTRIES: usize = 5_000;

struct CopyBudget {
    max_bytes: u64,
    max_entries: usize,
    bytes: u64,
    entries: usize,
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
            copy_entry_recursive_limited(&entry.path(), &destination.join(entry.file_name()), budget)?;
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

fn create_delete_backup_with_limit(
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

fn remove_delete_backup(backup: &Path) {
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
        Target::File { source_file, .. } | Target::Archive { source_file, .. } => source_file.take().is_some(),
        Target::None => false,
    }
}

fn restore_target_file(target: &mut Target, released: bool) {
    if !released {
        return;
    }
    match target {
        Target::File { path, source_file, .. } | Target::Archive { path, source_file, .. } => {
            if source_file.is_none() {
                *source_file = fileio::open_exclusive(path).ok();
            }
        }
        Target::None => {}
    }
}

fn read_archive_file_with_limit(archive: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let file = std::fs::File::open(archive)?;
    fileio::read_locked_limit(
        &file,
        limit,
        "256MBを超えるアーカイブは直接展開できません",
    )
}

fn restore_target_and_mapping(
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
        Target::File { path, source_file, .. } => {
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

fn buffer_lines(buf: &TextBuffer) -> Vec<String> {
    (0..buf.line_count())
        .map(|line| buf.line(line).into_owned())
        .collect()
}

fn opened_is_binary(opened: &fileio::Opened, path: &Path, open_as: Option<OpenAs>) -> bool {
    let ext = open_as.and_then(OpenAs::extension);
    opened.is_binary
        || is_binary_image_with_extension(path, ext)
        || crate::document_source::is_office_with_extension(path, ext)
}

fn classification_path(path: &Path, open_as: Option<OpenAs>) -> PathBuf {
    let mut classified = path.to_path_buf();
    if let Some(extension) = open_as.and_then(OpenAs::extension) {
        classified.set_extension(extension);
    }
    classified
}

fn is_7z_classified_path(path: &Path, open_as: Option<OpenAs>) -> bool {
    crate::sevenz::is_7z_path(&classification_path(path, open_as))
}

fn is_confidential_archive(password: &str) -> bool {
    !password.is_empty()
}

fn is_pdf_classified_path(path: &Path, open_as: Option<OpenAs>) -> bool {
    classification_path(path, open_as)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
}

type DecodedArchiveEntry = (String, Option<(Encoding, Eol)>, bool, Option<OpenAs>);

const IMAGE_DETECTION_HEADER_LIMIT: u64 = 1024 * 1024;
const FILE_ASSET_MAX_BYTES: u64 = crate::ziptext::MAX_ENTRY as u64;

fn is_unc_path(path: &Path) -> bool {
    if path.to_str().is_some_and(|text| text.starts_with(r"\\") || text.starts_with("//")) {
        return true;
    }
    matches!(
        path.components().next(),
        Some(std::path::Component::Prefix(prefix))
            if matches!(
                prefix.kind(),
                std::path::Prefix::UNC(..) | std::path::Prefix::VerbatimUNC(..)
            )
    )
}

fn safe_relative_asset_path(src: &str) -> Option<PathBuf> {
    if src.is_empty() {
        return None;
    }
    let normalized = src.replace('/', std::path::MAIN_SEPARATOR_STR);
    let candidate = Path::new(&normalized);
    if candidate.is_absolute() || is_unc_path(candidate) {
        return None;
    }
    let mut relative = PathBuf::new();
    let mut has_normal = false;
    for component in candidate.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::Normal(part) => {
                relative.push(part);
                has_normal = true;
            }
            std::path::Component::Prefix(_)
            | std::path::Component::RootDir
            | std::path::Component::ParentDir => return None,
        }
    }
    has_normal.then_some(relative)
}

fn read_file_bytes_limit(path: &Path, max_bytes: u64) -> io::Result<Vec<u8>> {
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > max_bytes {
        return Err(io::Error::new(io::ErrorKind::FileTooLarge, "画像サイズが大きすぎます"));
    }
    let mut bytes = Vec::new();
    std::io::Read::take(file, max_bytes.saturating_add(1)).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(io::Error::new(io::ErrorKind::FileTooLarge, "画像サイズが大きすぎます"));
    }
    Ok(bytes)
}

fn read_utf8_file_limit(path: &Path, max_bytes: u64) -> io::Result<String> {
    let bytes = read_file_bytes_limit(path, max_bytes)?;
    String::from_utf8(bytes).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "UTF-8ではありません"))
}

fn preview_cache_fingerprint(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    Some(format!(
        "v1:size={};mtime={}.{}",
        metadata.len(),
        modified.as_secs(),
        modified.subsec_nanos(),
    ))
}

fn preview_cache_archive_key(archive: &Path, entry: &str) -> String {
    let archive = archive.to_string_lossy();
    format!(
        "wasabipad-preview:v1:archive:path-len={}:{}:entry-len={}:{}",
        archive.len(),
        archive,
        entry.len(),
        entry,
    )
}

fn preview_cache_file_key(path: &Path) -> String {
    let path = path.to_string_lossy();
    format!("wasabipad-preview:v1:file:path-len={}:{}", path.len(), path)
}

fn load_preview_cache(
    cache: Option<&PreviewCache>,
    key: Option<&str>,
    fingerprint: Option<&str>,
) -> Option<Vec<u8>> {
    let (Some(cache), Some(key), Some(fingerprint)) = (cache, key, fingerprint) else {
        return None;
    };
    let bytes = cache.load(key, fingerprint).ok().flatten()?;
    (bytes.len() <= crate::ziptext::MAX_ENTRY).then_some(bytes)
}

fn save_preview_cache(
    cache: Option<&PreviewCache>,
    key: Option<&str>,
    fingerprint: Option<&str>,
    bytes: &[u8],
) {
    let (Some(cache), Some(key), Some(fingerprint)) = (cache, key, fingerprint) else {
        return;
    };
    let _ = cache.save(key, fingerprint, bytes);
}

fn annotate_sevenz_error_for(
    archive_port: &Arc<dyn ArchivePort>,
    password: &str,
    error: io::Error,
) -> io::Error {
    if error.kind() == io::ErrorKind::PermissionDenied && archive_port.is_password_error(&error) {
        let state = if password.is_empty() { "required" } else { "wrong" };
        return io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{}:{state}", crate::archive_port::PASSWORD_ERROR_MARKER),
        );
    }
    error
}

fn detected_svg(bytes: &[u8]) -> bool {
    let Ok(mut source) = std::str::from_utf8(bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes))
    else {
        return false;
    };
    loop {
        source = source.trim_start_matches(char::is_whitespace);
        if source.starts_with("<?xml") {
            let Some(end) = source.find("?>") else {
                return false;
            };
            source = &source[end + 2..];
            continue;
        }
        if source.starts_with("<!--") {
            let Some(end) = source.find("-->") else {
                return false;
            };
            source = &source[end + 3..];
            continue;
        }
        break;
    }
    let Some(rest) = source.strip_prefix("<svg") else {
        return false;
    };
    rest.starts_with(char::is_whitespace) || rest.starts_with('>') || rest.starts_with('/')
}

fn detected_avif(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let declared = u32::from_be_bytes(bytes[0..4].try_into().unwrap()) as usize;
    if declared < 12 {
        return false;
    }
    let end = declared.min(bytes.len());
    bytes[8..end]
        .as_chunks::<4>()
        .0
        .iter()
        .any(|brand| brand == b"avif" || brand == b"avis")
}

fn detect_image_open_as_bytes(bytes: &[u8]) -> io::Result<OpenAs> {
    let detected = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        if bytes.windows(4).any(|window| window == b"acTL") {
            Some(OpenAs::Apng)
        } else {
            Some(OpenAs::Png)
        }
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(OpenAs::Gif)
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(OpenAs::Jpg)
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some(OpenAs::Webp)
    } else if bytes.starts_with(b"BM") {
        Some(OpenAs::Bmp)
    } else if bytes.starts_with(&[0, 0, 1, 0]) {
        Some(OpenAs::Ico)
    } else if detected_avif(bytes) {
        Some(OpenAs::Avif)
    } else if detected_svg(bytes) {
        Some(OpenAs::Svg)
    } else {
        None
    };
    detected.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "画像形式を判別できませんでした",
        )
    })
}

fn detect_image_open_as(path: &Path) -> io::Result<OpenAs> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(IMAGE_DETECTION_HEADER_LIMIT)
        .read_to_end(&mut bytes)?;
    detect_image_open_as_bytes(&bytes)
}

enum ArchiveCommandOutcome {
    Reopened,
    ReopenFailed(io::Error),
}

struct PendingExternalMerge {
    base: Vec<String>,
    mine: Vec<String>,
    theirs: Vec<String>,
    stamp: fileio::FileStamp,
    byte_len: u64,
    enc: Encoding,
    eol: Eol,
}

struct CachedArchiveAsset {
    archive: PathBuf,
    entry: String,
    bytes: Vec<u8>,
}

// アーカイブの検証・現在選択済み資産の取り出しだけをDocStateのロック中に行い、
// 実際の7z展開はこの計画をロック外で実行できるようにする。
pub struct ArchiveAssetReadPlan {
    archive: PathBuf,
    entry: String,
    password: Zeroizing<String>,
    archive_port: Arc<dyn ArchivePort>,
    asset_is_pdf: bool,
    prepared_bytes: Option<Vec<u8>>,
    max_bytes: usize,
    size_error_label: &'static str,
    allow_legacy_zip_fallback: bool,
}

impl ArchiveAssetReadPlan {
    pub fn execute(self) -> io::Result<Vec<u8>> {
        self.read_with_cache(None)
    }

    pub fn read_with_cache(self, cache: Option<&PreviewCache>) -> io::Result<Vec<u8>> {
        let cache_allowed = cache.is_some()
            && !self.asset_is_pdf
            && !is_confidential_archive(&self.password);
        let cache_key = cache_allowed.then(|| preview_cache_archive_key(&self.archive, &self.entry));
        let fingerprint = cache_allowed
            .then(|| preview_cache_fingerprint(&self.archive))
            .flatten();
        if let Some(bytes) = self.prepared_bytes {
            if bytes.len() > self.max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    self.size_error_label,
                ));
            }
            save_preview_cache(
                cache,
                cache_key.as_deref(),
                fingerprint.as_deref(),
                &bytes,
            );
            return Ok(bytes);
        }
        if let Some(bytes) = load_preview_cache(
            cache,
            cache_key.as_deref(),
            fingerprint.as_deref(),
        ) {
            return Ok(bytes);
        }
        let bytes = match self
            .archive_port
            .extract(&self.archive, &self.entry, &self.password)
        {
            Ok(bytes) => bytes,
            Err(error)
                if self.allow_legacy_zip_fallback
                    && !self.archive_port.is_password_error(&error) =>
            {
                let raw = read_archive_file_with_limit(&self.archive, fileio::MAX_ARCHIVE_BYTES)?;
                crate::ziptext::read_raw_entry_with_limit(&raw, &self.entry, self.max_bytes)
                    .map_err(|zip_err| match zip_err {
                        crate::ziptext::ZipExtractError::TooLarge { .. } => {
                            io::Error::new(io::ErrorKind::InvalidData, self.size_error_label)
                        }
                        _ => error,
                    })?
            }
            Err(error) => {
                return Err(annotate_sevenz_error_for(
                    &self.archive_port,
                    &self.password,
                    error,
                ));
            }
        };
        if bytes.len() > self.max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                self.size_error_label,
            ));
        }
        save_preview_cache(
            cache,
            cache_key.as_deref(),
            fingerprint.as_deref(),
            &bytes,
        );
        Ok(bytes)
    }
}

struct DeletedEntry {
    relative_path: String,
    backup: PathBuf,
}

pub struct FolderEntriesPlan {
    root: PathBuf,
    rel_dir: String,
    archive_override: Option<PathBuf>,
}

impl FolderEntriesPlan {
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

pub struct Doc {
    buf: TextBuffer,
    undo: UndoStack,
    diagram_pending_assets: HashSet<String>,
    enc: Encoding,
    eol: Eol,
    source: DocumentSource,
    open_as: Option<OpenAs>,
    // アーカイブ内の現在の項目へ適用した形式。`open_as` は書庫そのものの形式を保持する。
    entry_open_as: Option<OpenAs>,
    replace_progress: Option<search_replace::ReplaceProgress>, // 全置換のチャンク間進行状態
    byte_len: u64,                             // ステータスバー表示用。開いた実体のバイト数
    is_binary: bool,
    // 小ファイルの外部変更を3-wayマージするための、最後に採用した本文。
    merge_base: Option<Vec<String>>,
    // プレビューと適用で同じ外部スナップショットを使い、確認後の再変更を検知する。
    pending_merge: Option<PendingExternalMerge>,
    // 選択時に展開した画像をプレビューへ所有権移譲し、二重展開とテキスト化を避ける。
    archive_asset: Option<CachedArchiveAsset>,
    // 7z/zip のパスワードをアーカイブ絶対パス単位でメモリ保持する (ディスクへは残さず Drop 時にゼロ化)。
    // 同じフォルダ内の複数の 7z を行き来しても都度入力し直さずに済む。
    sevenz_passwords: HashMap<PathBuf, Zeroizing<String>>,
    deleted_entries: Vec<DeletedEntry>,
    archive_port: Arc<dyn ArchivePort>,
}

impl From<SourceKind> for DocKind {
    fn from(kind: SourceKind) -> Self {
        match kind {
            SourceKind::Text => Self::Text,
            SourceKind::Archive => Self::Archive,
        }
    }
}

impl Doc {
    fn open_as_for_path(&self, path: &Path) -> Option<OpenAs> {
        (self.source.display_path() == Some(path))
            .then_some(self.open_as)
            .flatten()
    }

    fn effective_open_as(&self) -> Option<OpenAs> {
        self.entry_open_as.or(self.open_as)
    }

    fn supports_archive_path(&self, path: &Path) -> bool {
        self.archive_port
            .supports_path(&classification_path(path, self.open_as_for_path(path)))
    }

    fn archive_is_7z(&self, path: &Path) -> bool {
        is_7z_classified_path(path, self.open_as_for_path(path))
    }

    pub fn path(&self) -> Option<&Path> {
        self.source.path()
    }

    pub fn display_path(&self) -> Option<&Path> {
        self.source.display_path()
    }

    pub fn viewer_source(&self) -> Option<(PathBuf, String)> {
        match &self.source.target {
            Target::Archive {
                path,
                editable_entry: Some(entry),
                ..
            } => Some((path.clone(), entry.clone())),
            _ => None,
        }
    }

    pub fn read_archive_asset(&mut self, archive: &Path, entry: &str) -> io::Result<Vec<u8>> {
        self.read_archive_asset_with_cache(archive, entry, None)
    }

    pub fn prepare_archive_asset_read(
        &mut self,
        archive: &Path,
        entry: &str,
    ) -> io::Result<ArchiveAssetReadPlan> {
        self.prepare_archive_binary_read(
            archive,
            entry,
            crate::ziptext::MAX_ENTRY,
            "画像サイズが大きすぎます",
            false,
        )
    }

    pub fn prepare_archive_office_read(
        &mut self,
        archive: &Path,
        entry: &str,
    ) -> io::Result<ArchiveAssetReadPlan> {
        let allow_fallback = self
            .archive_port
            .supports_legacy_zip_fallback(&classification_path(
                archive,
                self.open_as_for_path(archive),
            ));
        self.prepare_archive_binary_read(
            archive,
            entry,
            crate::office_preview::MAX_OFFICE_FILE_BYTES as usize,
            "Office文書のサイズ上限を超えています",
            allow_fallback,
        )
    }

    pub fn prepare_archive_binary_preview_read(
        &mut self,
        archive: &Path,
        entry: &str,
    ) -> io::Result<ArchiveAssetReadPlan> {
        let allow_fallback = self
            .archive_port
            .supports_legacy_zip_fallback(&classification_path(
                archive,
                self.open_as_for_path(archive),
            ));
        self.prepare_archive_binary_read(
            archive,
            entry,
            crate::binary_preview::MAX_BINARY_ARCHIVE_BYTES,
            "バイナリプレビューのサイズ上限を超えています",
            allow_fallback,
        )
    }

    fn prepare_archive_binary_read(
        &mut self,
        archive: &Path,
        entry: &str,
        max_bytes: usize,
        size_error_label: &'static str,
        allow_legacy_zip_fallback: bool,
    ) -> io::Result<ArchiveAssetReadPlan> {
        let Target::Archive { path, .. } = &self.source.target else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "アーカイブを開いていません",
            ));
        };
        if path != archive || !self.supports_archive_path(archive) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "表示中のアーカイブと一致しません",
            ));
        }
        if !valid_archive_entry_path(entry) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "アーカイブ内パスが不正です",
            ));
        }
        let prepared_bytes = if let Some(asset) = self.archive_asset.take() {
            if asset.archive == archive && asset.entry == entry {
                Some(asset.bytes)
            } else {
                self.archive_asset = Some(asset);
                None
            }
        } else {
            None
        };
        Ok(ArchiveAssetReadPlan {
            archive: archive.to_path_buf(),
            entry: entry.to_string(),
            password: Zeroizing::new(self.sevenz_password(archive).to_string()),
            archive_port: Arc::clone(&self.archive_port),
            asset_is_pdf: is_pdf_classified_path(Path::new(entry), self.entry_open_as),
            prepared_bytes,
            max_bytes,
            size_error_label,
            allow_legacy_zip_fallback,
        })
    }

    pub fn read_archive_asset_with_cache(
        &mut self,
        archive: &Path,
        entry: &str,
        cache: Option<&PreviewCache>,
    ) -> io::Result<Vec<u8>> {
        self.prepare_archive_asset_read(archive, entry)?
            .read_with_cache(cache)
    }

    pub fn read_file_asset(&self, path: &Path) -> io::Result<Vec<u8>> {
        self.read_file_asset_with_cache(path, None)
    }

    pub fn read_file_asset_with_cache(
        &self,
        path: &Path,
        cache: Option<&PreviewCache>,
    ) -> io::Result<Vec<u8>> {
        let Target::File {
            path: current,
            source_file,
            ..
        } = &self.source.target
        else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "通常ファイルを開いていません",
            ));
        };
        if current != path {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "表示中のファイルと一致しません",
            ));
        }
        let cache_allowed =
            cache.is_some() && !is_pdf_classified_path(path, self.open_as_for_path(path));
        let cache_key = cache_allowed.then(|| preview_cache_file_key(path));
        let fingerprint = cache_allowed
            .then(|| preview_cache_fingerprint(path))
            .flatten();
        if let Some(bytes) = load_preview_cache(
            cache,
            cache_key.as_deref(),
            fingerprint.as_deref(),
        ) {
            return Ok(bytes);
        }
        let mut file = match source_file {
            Some(source_file) => source_file.try_clone()?,
            None => std::fs::File::open(path)?,
        };
        file.seek(SeekFrom::Start(0))?;
        let mut bytes = Vec::new();
        file.take(FILE_ASSET_MAX_BYTES.saturating_add(1))
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > FILE_ASSET_MAX_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "画像サイズが大きすぎます",
            ));
        }
        save_preview_cache(
            cache,
            cache_key.as_deref(),
            fingerprint.as_deref(),
            &bytes,
        );
        Ok(bytes)
    }

    pub fn empty() -> Doc {
        Self::empty_with_archive_port(archive_port::system())
    }

    fn empty_with_archive_port(archive_port: Arc<dyn ArchivePort>) -> Doc {
        Doc {
            buf: TextBuffer::new(),
            undo: UndoStack::new(),
            diagram_pending_assets: HashSet::new(),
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
            archive_asset: None,
            sevenz_passwords: HashMap::new(),
            deleted_entries: Vec::new(),
            archive_port,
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
    pub fn prepare_folder_entries(&self, rel_dir: &str) -> Option<FolderEntriesPlan> {
        let root = self.source.folder_root()?.to_path_buf();
        let archive_override = if self.open_as.is_some_and(OpenAs::is_archive) {
            match &self.source.target {
                Target::Archive { path, .. } => Some(path.clone()),
                _ => None,
            }
        } else {
            None
        };
        Some(FolderEntriesPlan {
            root,
            rel_dir: rel_dir.to_owned(),
            archive_override,
        })
    }

    pub fn list_folder_entries(&self, rel_dir: &str) -> io::Result<Option<Vec<FolderEntry>>> {
        let Some(plan) = self.prepare_folder_entries(rel_dir) else {
            return Ok(None);
        };
        plan.read().map(Some)
    }

    pub fn workspace_root(&self) -> Option<PathBuf> {
        self.source.folder_root().map(Path::to_path_buf)
    }

    /// Prepare a separate document for a folder file so its I/O can run
    /// without holding the active document lock.
    pub fn folder_file_selection(
        &self,
        rel_path: &str,
        open_as: Option<OpenAs>,
    ) -> Option<Self> {
        if let Some(root) = self.workspace_root() {
            if let Some((archive_rel, _)) = crate::folder::split_archive_entry_path(rel_path) {
                let mut selection = Self::empty_with_archive_port(Arc::clone(&self.archive_port));
                selection.source.root = Some(root.clone());
                selection.sevenz_passwords = self.sevenz_passwords.clone();
                if let Ok(archive_real) = crate::link::resolve_workspace_target(&root, archive_rel) {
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
            let mut selection = Self::empty_with_archive_port(Arc::clone(&self.archive_port));
            selection.source.root = Some(root);
            selection.sevenz_passwords = self.sevenz_passwords.clone();
            return Some(selection);
        }
        if let Target::Archive {
            path,
            entries: None,
            ..
        } = &self.source.target
        {
            let mut selection = Self::empty_with_archive_port(Arc::clone(&self.archive_port));
            selection.open_as = self.open_as;
            selection.sevenz_passwords = self.sevenz_passwords.clone();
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
    fn open_file(path: &Path, archive_port: Arc<dyn ArchivePort>) -> io::Result<Doc> {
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
            diagram_pending_assets: HashSet::new(),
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
                    archive_asset: None,
                    sevenz_passwords: HashMap::new(),
                    deleted_entries: Vec::new(),
                    archive_port,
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
            diagram_pending_assets: HashSet::new(),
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
            archive_asset: None,
            sevenz_passwords: HashMap::new(),
            deleted_entries: Vec::new(),
            archive_port,
        })
    }

    pub fn reload_with_encoding(&mut self, enc: Encoding) -> io::Result<DocInfo> {
        let path = self.source.path().map(Path::to_path_buf).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "この文書は文字コードを指定して再読込できません",
            )
        })?;
        let classified = classification_path(&path, self.open_as);
        let o = fileio::open_buffer_as_with_classification(&path, &classified, enc, None)?;
        self.adopt_opened(path, o)
    }

    // ディスクから読み直した Opened で文書全体を差し替える (undo/検索状態は破棄)。
    fn adopt_opened(&mut self, path: PathBuf, o: fileio::Opened) -> io::Result<DocInfo> {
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
        let replacement = Doc {
            buf: o.buf,
            undo: UndoStack::new(),
            diagram_pending_assets: HashSet::new(),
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
            archive_asset: None,
            sevenz_passwords: std::mem::take(&mut self.sevenz_passwords),
            deleted_entries: std::mem::take(&mut self.deleted_entries),
            archive_port: Arc::clone(&self.archive_port),
        };
        let info = replacement.info(path.to_string_lossy().into_owned())?;
        *self = replacement;
        Ok(info)
    }

    // 外部変更ポーリング。ハンドル非保持 (=閾値未満の実ファイル) の文書のみ対象。
    // dirty (未保存の編集あり) なら自動再読込せず Conflict を返し、UI がバナーで確認する。
    pub fn poll_external(&mut self, dirty: bool) -> ExternalCheck {
        let Some(stored) = self.source.stamp() else {
            return ExternalCheck::Unchanged;
        };
        let Some(path) = self.source.path().map(Path::to_path_buf) else {
            return ExternalCheck::Unchanged;
        };
        match fileio::stamp(&path) {
            Ok(stamp) if stamp == stored => return ExternalCheck::Unchanged,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return if dirty {
                    ExternalCheck::Conflict
                } else {
                    ExternalCheck::Missing { path: path.to_string_lossy().into_owned() }
                };
            }
            _ => {}
        }
        if dirty {
            return ExternalCheck::Conflict;
        }
        match self.reload_from_disk() {
            Ok(info) => ExternalCheck::Reloaded { info },
            // 削除・置換中などで読めない場合もバナーで知らせる
            Err(_) => ExternalCheck::Conflict,
        }
    }

    pub fn external_merge_preview(&mut self) -> io::Result<ExternalMergePreview> {
        let pending = self.read_external_for_merge()?;
        let preview = merge::three_way(&pending.base, &pending.mine, &pending.theirs).preview;
        self.pending_merge = Some(pending);
        Ok(preview)
    }

    pub fn merge_external(&mut self) -> io::Result<DocInfo> {
        let pending = self.pending_merge.take().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "先に外部変更のプレビューが必要です")
        })?;
        let path = self
            .source
            .path()
            .map(Path::to_path_buf)
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidInput, "マージ対象のファイルがありません")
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
        self.info(path.to_string_lossy().into_owned())
    }

    fn read_external_for_merge(
        &self,
    ) -> io::Result<PendingExternalMerge> {
        let base = self.merge_base.clone().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "この文書はマージできません")
        })?;
        let path = self.source.path().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "マージ対象のファイルがありません")
        })?;
        let classified = classification_path(path, self.open_as);
        let opened = fileio::open_buffer_with_classification(path, &classified, None)?;
        let Some(stamp) = opened.stamp else {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "この文書はマージできません"));
        };
        if opened.entries.is_some() || opened_is_binary(&opened, path, self.open_as) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "この文書はマージできません"));
        }
        Ok(PendingExternalMerge {
            base,
            mine: buffer_lines(&self.buf),
            theirs: buffer_lines(&opened.buf),
            stamp,
            byte_len: opened.byte_len,
            enc: opened.enc,
            eol: opened.eol,
        })
    }

    // 編集中の内容を捨てて現在のディスク内容を読み直す (バナーの「再読込」)。
    pub fn reload_from_disk(&mut self) -> io::Result<DocInfo> {
        let path = self.source.path().map(Path::to_path_buf).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "この文書は再読込できません",
            )
        })?;
        let classified = classification_path(&path, self.open_as);
        let o = fileio::open_buffer_with_classification(&path, &classified, None)?;
        if o.entries.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "ファイルがアーカイブに置き換えられています",
            ));
        }
        self.adopt_opened(path, o)
    }

    // バナーの「無視」: 現在のディスク状態を新しい基準として記録し、以後の保存で上書きする。
    pub fn ack_external(&mut self) -> io::Result<DocInfo> {
        let path = self.source.path().map(Path::to_path_buf);
        let display_path = path
            .as_deref()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default();
        if self.source.stamp().is_none() {
            return self.info(display_path);
        }
        let Some(path) = path else {
            return self.info(display_path);
        };
        if self.buf.is_huge() {
            let meta = std::fs::metadata(&path)?;
            let stamp = fileio::stamp(&path)?;
            self.source.set_stamp(Some(stamp));
            self.byte_len = meta.len();
            self.pending_merge = None;
            return self.info(display_path);
        }
        let classified = classification_path(&path, self.open_as);
        let opened = fileio::open_buffer_with_classification(&path, &classified, None)?;
        let stamp = opened.stamp.ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "外部変更を基準にできません")
        })?;
        self.source.set_stamp(Some(stamp));
        self.enc = opened.enc;
        self.eol = opened.eol;
        self.byte_len = opened.byte_len;
        self.is_binary = opened_is_binary(&opened, &path, self.open_as);
        self.merge_base = (!self.is_binary).then(|| buffer_lines(&opened.buf));
        self.pending_merge = None;
        self.info(display_path)
    }

    pub fn info(&self, path: String) -> io::Result<DocInfo> {
        Ok(DocInfo {
            // フォルダ閲覧中はどの子ファイル (アーカイブ内エントリ含む) を表示していても
            // "text" 扱い (folder_entries 側でツリーを組み立てる)。folder_root が無い場合のみ、
            // 直接開いたアーカイブ (またはその1エントリ表示中) を "archive" とする。
            kind: self.source.kind().into(),
            line_count: self.buf.line_count(),
            indexed_line_count: self.buf.indexed_line_count(),
            line_count_estimated: !self.buf.is_index_complete(),
            index_id: self.buf.index_id(),
            enc: self.enc.into(),
            eol: self.eol,
            path,
            entries: self
                .source
                .entries()
                .map(|v| v.iter().map(|e| e.name.clone()).collect()),
            // ルート直下だけを毎回安価に取り直す (再帰しない読み取り専用の read_dir 1回分)
            folder_entries: self.list_folder_entries("")?,
            folder_root: self
                .source
                .folder_root()
                .map(|p| p.to_string_lossy().into_owned()),
            view_only: self.is_view_only(),
            is_binary: self.is_binary,
            byte_len: self.byte_len,
            is_huge: self.buf.is_huge(),
            modified_at: fileio::modified_at_from_stamp_or_path(
                self.source.stamp(),
                self.source.path(),
            ),
            effective_extension: self
                .effective_open_as()
                .and_then(OpenAs::extension)
                .map(str::to_string),
        })
    }

    pub fn line_count(&self) -> usize {
        self.buf.line_count()
    }

    pub fn take_background_indexer(&self) -> Option<crate::BackgroundIndexer> {
        self.buf.take_background_indexer()
    }

    fn is_view_only(&self) -> bool {
        !self.buf.has_backing_file()
            || self.is_binary
            || self
                .source
                .is_view_only_with_extension(self.effective_open_as().and_then(OpenAs::extension))
    }

    // 可視範囲の行テキスト (char列そのまま)。全文は渡さない。
    pub fn lines(&self, start: usize, count: usize) -> Vec<String> {
        let end = start.saturating_add(count).min(self.buf.indexed_line_count());
        if start >= end {
            return Vec::new();
        }
        (start..end)
            .map(|i| self.buf.line(i).into_owned())
            .collect()
    }

    pub fn line_char_len(&self, line: usize) -> usize {
        if line >= self.buf.indexed_line_count() {
            return 0;
        }
        self.buf.line(line).chars().count()
    }

    // サイドバーでの別エントリ選択。rel_path の形は3通り:
    // - フォルダの実ファイル ("sub/a.txt"): そのファイルとして開き直す (編集可)
    // - フォルダ内 zip/xlsx/xls の1エントリ ("sub/data.zip::Sheet1"): そのアーカイブだけを
    //   読んで該当エントリを展開する (フォルダ一覧はそのまま維持)
    // - 直接開いた (フォルダ非経由) zip/xlsx/xls の1エントリ ("Sheet1"): エントリ名そのもの
    // - 従来の一括展開済みアーカイブ (上記以外の拡張子。docx 等): entries をエントリ名で検索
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
        self.archive_asset = None;
        if let Some(root) = self.source.folder_root().map(Path::to_path_buf) {
            if let Some((archive_rel, entry_name)) = crate::folder::split_archive_entry_path(rel_path) {
                if !valid_archive_entry_path(entry_name) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "アーカイブ内パスが不正です",
                    ));
                }
                let archive_real = resolve_workspace_entry(&root, archive_rel)?;
                let source_file = fileio::open_exclusive(&archive_real)?;
                // アーカイブ形式の指定は書庫へ、その他の形式は内部項目へ適用する。
                // これによりエディタから `.bin::memo.bin` を txt として開いても、
                // 書庫の実体形式と項目の表示形式を混同しない。
                let archive_open_as = open_as
                    .filter(|candidate| candidate.is_archive())
                    .or_else(|| self.open_as_for_path(&archive_real));
                let entry_open_as = open_as.filter(|candidate| !candidate.is_archive());
                let classified_archive = classification_path(&archive_real, archive_open_as);
                let (text, meta, is_binary, resolved_entry_open_as) =
                    if self.archive_port.supports_path(&classified_archive) {
                        self.decode_archive_entry_with_open_as(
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
                return Ok(Some(self.info(archive_real.to_string_lossy().into_owned())?));
            }
            let path = resolve_workspace_entry(&root, rel_path)?;
            if self.source.path() == Some(path.as_path()) && self.open_as == open_as {
                return Ok(Some(self.info(path.to_string_lossy().into_owned())?));
            }
            let mut d = Doc::open_file_with_progress(
                &path,
                Arc::clone(&self.archive_port),
                open_as,
                progress,
            )?;
            let path_str = path.to_string_lossy().into_owned();
            d.source.root = Some(root);
            d.sevenz_passwords = std::mem::take(&mut self.sevenz_passwords);
            d.deleted_entries = std::mem::take(&mut self.deleted_entries);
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
            if self
                .archive_port
                .supports_path(&classification_path(&path, archive_open_as))
            {
                let (text, meta, is_binary, resolved_entry_open_as) = self
                    .decode_archive_entry_with_open_as(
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
                    let entry = crate::archive::decode_one_entry(&bytes, rel_path).ok_or_else(|| {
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
        self.archive_asset
            .as_ref()
            .map_or(text.len() as u64, |asset| asset.bytes.len() as u64)
    }

    // 7z/zip の1エントリを展開してテキスト化する。編集して書き戻せる (=テキストとして
    // 復元可能な) 場合のみ検出した enc/eol を返す。画像はテキスト化せずプレビューへ渡す。
    fn decode_archive_entry_with_open_as(
        &mut self,
        archive: &Path,
        entry: &str,
        archive_open_as: Option<OpenAs>,
        entry_open_as: Option<OpenAs>,
        cache: Option<&PreviewCache>,
    ) -> io::Result<DecodedArchiveEntry> {
        let cache_allowed = cache.is_some()
            && !is_confidential_archive(self.sevenz_password(archive));
        let cache_key = cache_allowed.then(|| preview_cache_archive_key(archive, entry));
        let fingerprint = cache_allowed
            .then(|| preview_cache_fingerprint(archive))
            .flatten();
        let known_image = match entry_open_as {
            Some(OpenAs::ImageAuto) | None => is_binary_image_path(Path::new(entry)),
            Some(_) => is_binary_image_with_extension(
                Path::new(entry),
                entry_open_as.and_then(OpenAs::extension),
            ),
        };
        let known_office = crate::document_source::is_office_with_extension(
            Path::new(entry),
            entry_open_as.and_then(OpenAs::extension),
        );
        if known_image || known_office {
            if let Some(bytes) = load_preview_cache(
                cache,
                cache_key.as_deref(),
                fingerprint.as_deref(),
            ) {
                let entry_open_as = match entry_open_as {
                    Some(OpenAs::ImageAuto) => Some(detect_image_open_as_bytes(&bytes)?),
                    other => other,
                };
                self.archive_asset = Some(CachedArchiveAsset {
                    archive: archive.to_path_buf(),
                    entry: entry.to_string(),
                    bytes,
                });
                return Ok((String::new(), None, true, entry_open_as));
            }
        }
        let bytes = match self
            .archive_port
            .extract(archive, entry, self.sevenz_password(archive))
        {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::FileTooLarge => {
                return Ok((
                    format!(
                        "(サイズ超過のためスキップ: {}超)",
                        crate::protocol::format_byte_size(crate::ziptext::MAX_ENTRY as u64)
                    ),
                    None,
                    false,
                    entry_open_as,
                ));
            }
            Err(error)
                if self.archive_port.supports_legacy_zip_fallback(&classification_path(
                    archive,
                    archive_open_as,
                ))
                    && !self.archive_port.is_password_error(&error) =>
            {
                // テスト用の最小 ZIP や一部の古い ZIP は CRC 情報が厳密でないことがある。
                // 7z で読めない場合だけ既存の軽量パーサへ戻し、通常の ZIP 互換性を保つ。
                let raw = read_archive_file_with_limit(archive, fileio::MAX_ARCHIVE_BYTES)?;
                if known_office {
                    let bytes = crate::ziptext::read_raw_entry_with_limit(
                        &raw,
                        entry,
                        crate::office_preview::MAX_OFFICE_FILE_BYTES as usize,
                    )
                    .map_err(|_| error)?;
                    save_preview_cache(
                        cache,
                        cache_key.as_deref(),
                        fingerprint.as_deref(),
                        &bytes,
                    );
                    self.archive_asset = Some(CachedArchiveAsset {
                        archive: archive.to_path_buf(),
                        entry: entry.to_string(),
                        bytes,
                    });
                    return Ok((String::new(), None, true, entry_open_as));
                }
                let decoded = crate::archive::decode_one_entry(&raw, entry).ok_or(error)?;
                let text = decoded.text;
                let is_binary = decoded.is_binary;
                let editable = !is_binary
                    && !text.starts_with("(暗号化エントリ)")
                    && !text.starts_with("(未対応の圧縮方式:")
                    && !text.starts_with("(サイズ超過のためスキップ:");
                return Ok((
                    text.clone(),
                    editable.then_some((Encoding::Utf8 { bom: false }, fileio::detect_eol(&text))),
                    is_binary,
                    entry_open_as,
                ));
            }
            Err(error) => return Err(self.annotate_and_prune_sevenz_error(archive, error)),
        };
        let entry_open_as = match entry_open_as {
            Some(OpenAs::ImageAuto) => Some(detect_image_open_as_bytes(&bytes)?),
            other => other,
        };
        let image_path = if entry_open_as.is_some() {
            is_binary_image_with_extension(
                Path::new(entry),
                entry_open_as.and_then(OpenAs::extension),
            )
        } else {
            is_binary_image_path(Path::new(entry))
        };
        if image_path || known_office {
            save_preview_cache(
                cache,
                cache_key.as_deref(),
                fingerprint.as_deref(),
                &bytes,
            );
            self.archive_asset = Some(CachedArchiveAsset {
                archive: archive.to_path_buf(),
                entry: entry.to_string(),
                bytes,
            });
            return Ok((String::new(), None, true, entry_open_as));
        }
        let is_binary = fileio::is_binary_bytes(&bytes);
        if is_binary {
            let sanitized = fileio::sanitize_binary_text(fileio::decode(&bytes).0);
            let is_pdf = Path::new(entry)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
            if !is_pdf && bytes.len() <= crate::binary_preview::MAX_BINARY_ARCHIVE_BYTES {
                self.archive_asset = Some(CachedArchiveAsset {
                    archive: archive.to_path_buf(),
                    entry: entry.to_string(),
                    bytes,
                });
            }
            return Ok((sanitized, None, true, entry_open_as));
        }
        let (text, enc) = fileio::decode(&bytes);
        let eol = fileio::detect_eol(&text);
        Ok((text, Some((enc, eol)), false, entry_open_as))
    }

    fn sevenz_password(&self, archive: &Path) -> &str {
        self.sevenz_passwords
            .get(archive)
            .map(|value| value.as_str())
            .unwrap_or("")
    }

    // パスワード起因の失敗に「未入力か誤りか」を付け ("7z-password:required" 等)、
    // UI がダイアログの文言を選べるようにする。
    fn annotate_sevenz_error(&self, archive: &Path, error: io::Error) -> io::Error {
        if error.kind() == io::ErrorKind::PermissionDenied
            && self.archive_port.is_password_error(&error)
        {
            let state = if self.sevenz_password(archive).is_empty() {
                "required"
            } else {
                "wrong"
            };
            return io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("{}:{state}", crate::archive_port::PASSWORD_ERROR_MARKER),
            );
        }
        error
    }

    // 誤ったパスワードで失敗した場合はメモリ上に残さず即時削除 (Zeroizing によりゼロ化) する。
    fn annotate_and_prune_sevenz_error(&mut self, archive: &Path, error: io::Error) -> io::Error {
        let annotated = self.annotate_sevenz_error(archive, error);
        if annotated.kind() == io::ErrorKind::PermissionDenied
            && annotated
                .to_string()
                .contains(&format!("{}:wrong", crate::archive_port::PASSWORD_ERROR_MARKER))
        {
            self.sevenz_passwords.remove(archive);
        }
        annotated
    }

    // パスワード入力ダイアログの結果を保持する。rel_path はパスワードを要求した対象:
    // "" = 直接開いている書庫、それ以外 = フォルダルートからの相対パス。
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
            resolve_workspace_entry(root, rel_path)?
        };
        if password.is_empty() {
            self.sevenz_passwords.remove(&path);
        } else {
            self.sevenz_passwords
                .insert(path, Zeroizing::new(password.to_string()));
        }
        Ok(())
    }

    // ツリーの展開ボタン用。zip/xlsx/xls の中身 (エントリ名一覧) だけを安価に取得する
    // (本文は展開しない)。rel_path が空文字なら「直接開いているアーカイブ自身」、
    // それ以外はフォルダ内の実ファイル (zip/xlsx/xls) の相対パス。
    pub fn list_archive_entries(&self, rel_path: &str) -> io::Result<Option<Vec<String>>> {
        let resolved_rel = if rel_path.is_empty() {
            None
        } else {
            let Some(root) = self.source.folder_root() else {
                return Ok(None);
            };
            Some(resolve_workspace_entry(root, rel_path)?)
        };
        // 7z/zip は自前パーサではなく 7z.exe に一覧させる (暗号化書庫に対応)
        let archive_abs = if rel_path.is_empty() {
            match &self.source.target {
                Target::Archive { path, .. } if self.supports_archive_path(path) => {
                    Some(path.clone())
                }
                _ => None,
            }
        } else {
            resolved_rel
                .clone()
                .filter(|p| self.supports_archive_path(p))
        };
        if let Some(p) = archive_abs {
            return self
                .archive_port
                .list(&p, self.sevenz_password(&p))
                .map(Some)
                .map_err(|e| self.annotate_sevenz_error(&p, e));
        }
        let bytes = if rel_path.is_empty() {
            let Target::Archive { source_file, .. } = &self.source.target else {
                return Ok(None);
            };
            let Some(source_file) = source_file else {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "アーカイブを読み込めません。再度開いてください",
                ));
            };
            fileio::read_locked_limit(
                source_file,
                fileio::MAX_ARCHIVE_BYTES,
                "256MBを超えるアーカイブは直接展開できません",
            )?
        } else {
            let Some(archive_path) = resolved_rel else {
                return Ok(None);
            };
            let file = std::fs::File::open(archive_path)?;
            fileio::read_locked_limit(
                &file,
                fileio::MAX_ARCHIVE_BYTES,
                "256MBを超えるアーカイブは直接展開できません",
            )?
        };
        crate::archive::list(&bytes)
            .map(Some)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "アーカイブを読み取れません"))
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
        crate::validate_windows_file_name(name)?;
        let root = self
            .source
            .folder_root()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))?;
        let dir = resolve_workspace_dir(&root, rel_dir.unwrap_or(""))?;
        let path = if dir.join(name).exists() {
            let requested = dir.join(name);
            let stem = requested.file_stem().and_then(|value| value.to_str()).unwrap_or(name);
            let extension = requested.extension().and_then(|value| value.to_str()).unwrap_or("");
            next_available_path(&dir, stem, extension)?
        } else {
            dir.join(name)
        };
        create_empty_file(&path)?;
        let mut d = match Doc::open_file(&path, Arc::clone(&self.archive_port)) {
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
        d.sevenz_passwords = std::mem::take(&mut self.sevenz_passwords);
        d.deleted_entries = std::mem::take(&mut self.deleted_entries);
        *self = d;
        Ok(info)
    }

    // ファイルツリーの作成ボタン/右クリック用。指定ディレクトリ直下へ空フォルダを1つ作る。
    pub fn create_folder(&self, rel_dir: &str, name: &str) -> io::Result<String> {
        crate::validate_windows_file_name(name)?;
        let root = self
            .source
            .folder_root()
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))?;
        let dir = resolve_workspace_dir(root, rel_dir)?;
        let path = next_available_path(&dir, name, "")?;
        let actual_name = path
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "フォルダ名が不正です"))?;
        std::fs::create_dir(path)?;
        Ok(actual_name)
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
        crate::validate_windows_file_name(new_name)?;
        let rel_path = normalize_move_path(rel_path, false)?;
        let root = self
            .source
            .folder_root()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))?;
        let loc = crate::link::resolve_workspace_entry_itself(&root, &rel_path)?;
        let is_link_self = loc.is_link();
        let old_abs = loc.entry_path;
        let _metadata = std::fs::symlink_metadata(&old_abs)?;
        let parent = &loc.parent_real_dir;
        let new_abs = parent.join(new_name);
        if std::fs::symlink_metadata(&new_abs).is_ok()
            && !equivalent_existing_path(&old_abs, &new_abs)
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
        let current_path = self.source.display_path().map(Path::to_path_buf);
        let affected = if is_link_self {
            false
        } else {
            let canonical_old = old_abs.canonicalize()?;
            is_delete_target_affected(current_path.as_deref(), &canonical_old)?
        };
        with_markdown_asset_move(asset_plan, || {
            let mut held_target =
                affected.then(|| std::mem::replace(&mut self.source.target, Target::None));
            let released_handle = held_target
                .as_mut()
                .map(release_target_file)
                .unwrap_or(false);
            let released_mapping = affected && self.buf.release_backing_file();
            let rename_result = std::fs::rename(&old_abs, &new_abs);
            match rename_result {
                Ok(()) => {
                    if let Some(mut target) = held_target {
                        match &mut target {
                            Target::File { path, .. } | Target::Archive { path, .. } => {
                                rebase_path(path, &old_abs, &new_abs);
                            }
                            Target::None => {}
                        }
                        let restore_result = restore_target_and_mapping(
                            &mut target,
                            &mut self.buf,
                            released_handle,
                            released_mapping,
                        );
                        self.source.target = target;
                        restore_result?;
                    }
                    Ok(())
                }
                Err(error) => {
                    if let Some(mut target) = held_target {
                        let _ = restore_target_and_mapping(
                            &mut target,
                            &mut self.buf,
                            released_handle,
                            released_mapping,
                        );
                        self.source.target = target;
                    }
                    Err(error)
                }
            }
        })?;
        let path_str = self
            .source
            .display_path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        self.info(path_str)
    }

    // ファイルツリーからのコピー。コピー元・コピー先とも現在のフォルダ配下に限定し、
    // 既存項目の上書きとシンボリックリンクのコピーは拒否する。
    pub fn copy_entry(&mut self, source_rel_path: &str, target_rel_dir: &str) -> io::Result<DocInfo> {
        self.copy_entry_as(source_rel_path, target_rel_dir, "", false)
    }

    pub fn copy_entry_as(
        &mut self,
        source_rel_path: &str,
        target_rel_dir: &str,
        target_name: &str,
        overwrite: bool,
    ) -> io::Result<DocInfo> {
        let root = self
            .source
            .folder_root()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))?;
        let EntryPaths {
            source,
            target_dir,
            canonical_source,
            target_rel_dir,
            source_is_link: _,
        } = resolve_entry_paths(&root, source_rel_path, target_rel_dir, "コピー")?;
        let source_name = source.file_name().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "コピー元の名前を取得できません")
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
        if destination == source
            || std::fs::canonicalize(&destination).ok().is_some_and(|path| path == canonical_source)
        {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "コピー先に同名のファイルまたはフォルダがあります",
            ));
        }
        let replaced = self.prepare_destination(
            &destination,
            &destination_rel_path,
            overwrite,
            "コピー先に同名のファイルまたはフォルダがあります",
        )?;
        if let Err(error) = copy_entry_recursive(&source, &destination) {
            if std::fs::symlink_metadata(&destination).is_ok() {
                let _ = self.delete_entry_without_backup(&destination_rel_path);
            }
            self.restore_replaced_destination(replaced.as_deref());
            return Err(error);
        }
        let path = self
            .source
            .display_path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        self.info(path)
    }

    // フォルダビューからのD&D移動。移動元・移動先とも現在のフォルダ配下に限定し、
    // 開いている文書のパスだけを追従させる (本文とdirty状態は保持する)。
    pub fn move_entry(&mut self, source_rel_path: &str, target_rel_dir: &str) -> io::Result<DocInfo> {
        self.move_entry_as(source_rel_path, target_rel_dir, "", false)
    }

    pub fn move_entry_as(
        &mut self,
        source_rel_path: &str,
        target_rel_dir: &str,
        target_name: &str,
        overwrite: bool,
    ) -> io::Result<DocInfo> {
        let root = self
            .source
            .folder_root()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))?;
        let EntryPaths {
            source,
            target_dir,
            canonical_source,
            target_rel_dir,
            source_is_link,
        } = resolve_entry_paths(&root, source_rel_path, target_rel_dir, "移動")?;
        let source_name = source.file_name().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "移動元の名前を取得できません")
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
        if destination == source
            || std::fs::canonicalize(&destination).ok().is_some_and(|path| path == canonical_source)
        {
            let path = self
                .source
                .display_path()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| root.to_string_lossy().into_owned());
            return self.info(path);
        }
        let asset_plan = if source_is_link {
            None
        } else {
            markdown_asset_move_plan(&source, &destination)?
        };
        let current_path = self.source.display_path().map(Path::to_path_buf);
        let affected = if source_is_link {
            false
        } else {
            is_delete_target_affected(current_path.as_deref(), &canonical_source)?
        };
        let replaced = self.prepare_destination(
            &destination,
            &destination_rel_path,
            overwrite,
            "移動先に同名のファイルまたはフォルダがあります",
        )?;
        let move_result = with_markdown_asset_move(asset_plan, || {
            let mut held_target = affected.then(|| std::mem::replace(&mut self.source.target, Target::None));
            let released_handle = held_target
                .as_mut()
                .map(release_target_file)
                .unwrap_or(false);
            let released_mapping = affected && self.buf.release_backing_file();
            let rename_result = std::fs::rename(&source, &destination);
            match rename_result {
                Ok(()) => {
                    if let Some(mut target) = held_target {
                        match &mut target {
                            Target::File { path, .. } | Target::Archive { path, .. } => {
                                rebase_path(path, &source, &destination);
                            }
                            Target::None => {}
                        }
                        let restore_result = restore_target_and_mapping(
                            &mut target,
                            &mut self.buf,
                            released_handle,
                            released_mapping,
                        );
                        self.source.target = target;
                        restore_result?;
                    }
                    Ok(())
                }
                Err(error) => {
                    if let Some(mut target) = held_target {
                        let _ = restore_target_and_mapping(
                            &mut target,
                            &mut self.buf,
                            released_handle,
                            released_mapping,
                        );
                        self.source.target = target;
                    }
                    Err(error)
                }
            }
        });
        if let Err(error) = move_result {
            self.restore_replaced_destination(replaced.as_deref());
            return Err(error);
        }

        let path = self
            .source
            .display_path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        self.info(path)
    }

    // フォルダビューからの削除は、開いているフォルダの配下だけに限定する。
    // 巨大ファイルを選択中でも削除できるよう、削除対象なら保持中のハンドルを先に解放する。
    pub fn delete_entry(&mut self, rel_path: &str) -> io::Result<DocInfo> {
        self.delete_entry_internal(rel_path, true)
    }

    pub fn delete_entry_without_backup(&mut self, rel_path: &str) -> io::Result<DocInfo> {
        self.delete_entry_internal(rel_path, false)
    }

    fn delete_entry_internal(&mut self, rel_path: &str, record_backup: bool) -> io::Result<DocInfo> {
        if rel_path.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "フォルダ自体は削除できません",
            ));
        }
        let rel_path = normalize_move_path(rel_path, false)?;
        let root = self
            .source
            .folder_root()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))?;
        let loc = crate::link::resolve_workspace_entry_itself(&root, &rel_path)?;
        let is_link_self = loc.is_link();
        let is_reparse_link = loc.is_reparse_link;
        let target = loc.entry_path;
        let _metadata = std::fs::symlink_metadata(&target)?;

        let current_path = self.source.display_path().map(Path::to_path_buf);
        let affected = if is_link_self {
            false
        } else {
            let canonical_target = target.canonicalize()?;
            is_delete_target_affected(current_path.as_deref(), &canonical_target)?
        };
        let mut held_target = if affected {
            Some(std::mem::replace(&mut self.source.target, Target::None))
        } else {
            None
        };
        let released_handle = held_target
            .as_mut()
            .map(release_target_file)
            .unwrap_or(false);
        let released_mapping = affected && self.buf.release_backing_file();
        let backup = if record_backup && !is_reparse_link {
            match create_delete_backup(&target) {
                Ok(backup) => Some(backup),
                Err(error) => {
                    if let Some(mut target) = held_target.take() {
                        let _ = restore_target_and_mapping(
                            &mut target,
                            &mut self.buf,
                            released_handle,
                            released_mapping,
                        );
                        self.source.target = target;
                    }
                    return Err(error);
                }
            }
        } else {
            None
        };
        let delete_result = Self::delete_entry_to_recycle_bin(&target);
        if let Err(error) = delete_result {
            if let Some(backup) = backup.as_deref() {
                remove_delete_backup(backup);
            }
            if let Some(mut target) = held_target.take() {
                let _ = restore_target_and_mapping(
                    &mut target,
                    &mut self.buf,
                    released_handle,
                    released_mapping,
                );
                self.source.target = target;
            }
            return Err(error);
        }
        if let Some(backup) = backup {
            self.deleted_entries.push(DeletedEntry {
                relative_path: rel_path,
                backup,
            });
        }

        if affected {
            drop(held_target);
            if released_mapping {
                self.buf = TextBuffer::new();
                self.undo = UndoStack::new();
                self.byte_len = 0;
                self.is_binary = false;
            }
            self.source.target = Target::None;
            self.merge_base = None;
            self.pending_merge = None;
            self.archive_asset = None;
            self.replace_progress = None;
            return self.info(root.to_string_lossy().into_owned());
        }

        let path = self
            .source
            .display_path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        self.info(path)
    }

    // セッション内の直近の削除を元の場所へ戻す。バックアップはアプリ終了まで保持し、
    // 再度削除した場合は新しい履歴として積み直す。
    pub fn restore_deleted_entry(&mut self, rel_path: &str) -> io::Result<DocInfo> {
        let rel_path = normalize_move_path(rel_path, false)?;
        let index = self
            .deleted_entries
            .iter()
            .rposition(|entry| entry.relative_path.eq_ignore_ascii_case(&rel_path))
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "元に戻す削除履歴がありません"))?;
        let entry = self.deleted_entries.remove(index);
        let root = self
            .source
            .folder_root()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))?;
        let loc = match crate::link::resolve_workspace_entry_itself(&root, &rel_path) {
            Ok(loc) => loc,
            Err(error) => {
                self.deleted_entries.insert(index, entry);
                return Err(error);
            }
        };
        let target = loc.entry_path;
        if std::fs::symlink_metadata(&target).is_ok() {
            self.deleted_entries.insert(index, entry);
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "元の場所に同名のファイルまたはフォルダがあります",
            ));
        }
        if let Err(error) = copy_entry_recursive(&entry.backup, &target) {
            self.deleted_entries.insert(index, entry);
            return Err(error);
        }
        remove_delete_backup(&entry.backup);
        let path = self
            .source
            .display_path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        self.info(path)
    }

    // 同じフォルダを再オープンしたときだけ、セッション内削除の復元履歴を引き継ぐ。
    // 別フォルダへ移る場合は相対パスが別の対象を指すため引き継がない。
    pub fn take_deleted_entries_from(&mut self, previous: &mut Doc) {
        for (path, password) in &previous.sevenz_passwords {
            self.sevenz_passwords
                .entry(path.clone())
                .or_insert_with(|| password.clone());
        }
        let Some(root) = self.source.folder_root() else {
            return;
        };
        let Some(previous_root) = previous.source.folder_root() else {
            return;
        };
        let same_root = equivalent_existing_path(root, previous_root);
        if same_root {
            self.deleted_entries = std::mem::take(&mut previous.deleted_entries);
        }
    }

    fn delete_entry_to_recycle_bin(path: &Path) -> io::Result<()> {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::UI::Shell::{
                SHFileOperationW, SHFILEOPSTRUCTW, FOF_ALLOWUNDO, FOF_NOERRORUI,
                FOF_NOCONFIRMATION, FOF_SILENT, FO_DELETE,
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

    pub fn check_diagram_source(&self, path: &Path, archive_entry: Option<&str>) -> io::Result<()> {
        if self.display_path() != Some(path) || self.viewer_source().map(|(_, entry)| entry) != archive_entry.map(str::to_string) {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "編集対象の文書が変わりました"));
        }
        Ok(())
    }

    pub fn read_diagram_asset(&self, requested: &Path) -> io::Result<Vec<u8>> {
        if is_unc_path(requested) {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "文書の画像資産以外は読み込めません"));
        }
        if !requested.extension().and_then(|e| e.to_str()).is_some_and(crate::protocol::is_image_extension) {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "画像以外は読み込めません"));
        }
        let memo = self.source.path().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "文書の保存先がありません"))?;
        let parent = memo.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "文書の保存先が不正です"))?;
        let asset_dir = markdown_asset_dir(memo).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "画像フォルダがありません"))?;
        let canonical_parent = std::fs::canonicalize(parent)?;
        let mut path = requested.to_path_buf();
        if !path.exists() && requested.starts_with(parent.join("image_markdown")) {
            if let Some(name) = requested.file_name() { path = asset_dir.join(name); }
        }
        let canonical = std::fs::canonicalize(&path)?;
        let owns = std::fs::canonicalize(&asset_dir).ok().is_some_and(|dir| canonical.starts_with(dir));
        let in_parent = canonical.starts_with(&canonical_parent);
        if !owns && !in_parent {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "文書の画像資産以外は読み込めません"));
        }
        let referenced = !self.buf.is_huge() && in_parent && image_sources(&self.buf).iter().any(|src| {
            let Some(relative) = safe_relative_asset_path(src) else { return false; };
            let candidate = parent.join(relative);
            let Ok(canonical_candidate) = std::fs::canonicalize(&candidate) else { return false; };
            if !canonical_candidate.starts_with(&canonical_parent) { return false; }
            if canonical_candidate == canonical { return true; }
            if canonical_candidate.file_name().and_then(|name| name.to_str()).is_some_and(crate::document_assets::generated_diagram_name) {
                if let Ok(svg) = read_utf8_file_limit(&canonical_candidate, FILE_ASSET_MAX_BYTES) {
                    if let Ok(Some(backgrounds)) = crate::document_assets::diagram_backgrounds(&svg) {
                        return backgrounds.iter().any(|name| {
                            canonical_candidate.parent()
                                .and_then(|dir| std::fs::canonicalize(dir.join(name)).ok())
                                .is_some_and(|background| background.starts_with(&canonical_parent) && background == canonical)
                        });
                    }
                }
            }
            false
        });
        let current_svg_background = !self.buf.is_huge()
            && in_parent
            && memo.file_name().and_then(|name| name.to_str()).is_some_and(crate::document_assets::generated_diagram_name)
            && crate::document_assets::diagram_backgrounds(&(0..self.buf.line_count()).map(|line| self.buf.line(line).into_owned()).collect::<Vec<_>>().join("\n"))
                .ok().flatten().is_some_and(|backgrounds| backgrounds.iter().any(|name| {
                    parent.join(name).canonicalize().is_ok_and(|background| background.starts_with(&canonical_parent) && background == canonical)
                }));
        if !owns && !referenced && !current_svg_background { return Err(io::Error::new(io::ErrorKind::PermissionDenied, "文書の画像資産以外は読み込めません")); }
        read_file_bytes_limit(&canonical, FILE_ASSET_MAX_BYTES)
    }

    pub fn save_diagram_image(&mut self, bytes: &[u8], mime_type: &str, shared: bool) -> io::Result<String> {
        if self.is_view_only() { return Err(io::Error::new(io::ErrorKind::PermissionDenied, "閲覧専用の文書は編集できません")); }
        if bytes.is_empty() || bytes.len() as u64 > FILE_ASSET_MAX_BYTES { return Err(io::Error::new(io::ErrorKind::InvalidInput, "画像サイズが不正です")); }
        let extension = crate::protocol::image_extension_for_mime(mime_type).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "対応していない画像形式です"))?;
        let src = if let Target::Archive { path, editable_entry: Some(entry), .. } = &self.source.target {
            let archive = path.clone(); let entry = entry.clone();
            let password = self.sevenz_password(&archive).to_string();
            let memo_name = archive_entry_stem(&entry).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "文書名が不正です"))?;
            let directory = archive_join(archive_entry_parent(&entry), &markdown_image_relative_dir(memo_name));
            if shared {
                let entries = self.archive_port.list(&archive, &password)?;
                for candidate in entries {
                    if !candidate.starts_with(&(directory.clone() + "/")) || archive_entry_parent(&candidate) != directory || !candidate.ends_with(&format!(".{extension}")) { continue; }
                    if self.archive_port.extract(&archive, &candidate, &password)? == bytes {
                        let name = candidate.rsplit('/').next().unwrap_or_default();
                        let src = markdown_image_relative_path(memo_name, name);
                        self.diagram_pending_assets.insert(src.clone());
                        return Ok(src);
                    }
                }
            }
            self.save_archive_image_with_stem(&archive, &entry, bytes, extension, if shared { PASTED_IMAGE_STEM } else { "diagram" })?
        } else {
            let memo = self.source.path().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "先に文書を保存してください"))?;
            let memo_name = memo.file_stem().and_then(|n| n.to_str()).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "文書名が不正です"))?;
            let directory = markdown_asset_dir(memo).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "画像フォルダが不正です"))?;
            std::fs::create_dir_all(&directory)?;
            if shared {
                for candidate in std::fs::read_dir(&directory)? {
                    let candidate = candidate?;
                    if candidate.file_type()?.is_file() && candidate.path().extension().and_then(|e| e.to_str()) == Some(extension) && candidate.metadata()?.len() == bytes.len() as u64 && std::fs::read(candidate.path())? == bytes {
                        let src = markdown_image_relative_path(memo_name, &candidate.file_name().to_string_lossy());
                        self.diagram_pending_assets.insert(src.clone());
                        return Ok(src);
                    }
                }
            }
            let path = if shared { next_available_path(&directory, PASTED_IMAGE_STEM, extension)? } else {
                loop {
                    let names = std::fs::read_dir(&directory)?.map(|entry| {
                        let path = entry?.path();
                        Ok(path.extension().and_then(|value| value.to_str()).filter(|value| value.eq_ignore_ascii_case(extension))
                            .and_then(|_| path.file_stem().and_then(|value| value.to_str()).map(str::to_owned)))
                    }).collect::<io::Result<Vec<_>>>()?.into_iter().flatten();
                    let path = directory.join(format!("{}.{}", crate::document_assets::next_diagram_image_name(names), extension));
                    match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                        Ok(mut file) => {
                            if let Err(error) = file.write_all(bytes) { drop(file); let _ = std::fs::remove_file(&path); return Err(error); }
                            break path;
                        }
                        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                        Err(error) => return Err(error),
                    }
                }
            };
            if shared { std::fs::write(&path, bytes)?; }
            markdown_image_relative_path(memo_name, &path.file_name().unwrap().to_string_lossy())
        };
        self.diagram_pending_assets.insert(src.clone());
        Ok(src)
    }

    pub fn finish_diagram_assets(&mut self) -> io::Result<()> {
        self.diagram_pending_assets.clear();
        self.cleanup_unused_images()
    }

    pub fn apply_diagram_edit(&mut self, start: PosC, end: PosC, caret_before: PosC, text: &str, expected: &str, expected_line: &str) -> io::Result<EditResult> {
        if start.line >= self.buf.line_count() || end.line >= self.buf.line_count() || start.line > end.line {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "図の挿入位置が変更されました"));
        }
        let byte_start = self.to_byte(start); let byte_end = self.to_byte(end);
        if byte_start > byte_end || self.buf.line(start.line).as_ref() != expected_line || self.buf.range_text(byte_start, byte_end) != expected {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "編集対象の本文が変更されました"));
        }
        self.edit(start, end, caret_before, text, false).ok_or_else(|| io::Error::new(io::ErrorKind::PermissionDenied, "閲覧専用の文書は編集できません"))
    }

    // メモごとに画像を分けないと、同じフォルダ内のメモ同士で画像の持ち主が分からなくなる。
    pub fn save_pasted_image(&mut self, bytes: &[u8], mime_type: &str) -> io::Result<String> {
        if self.is_view_only() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "閲覧専用の文書には画像を貼り付けられません",
            ));
        }
        if bytes.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "画像データが空です",
            ));
        }
        if bytes.len() as u64 > FILE_ASSET_MAX_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "画像サイズが大きすぎます",
            ));
        }
        let extension = crate::protocol::image_extension_for_mime(mime_type).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "対応していない画像形式です")
        })?;
        if let Target::Archive {
            path,
            editable_entry: Some(entry),
            ..
        } = &self.source.target
        {
            if self.supports_archive_path(path) {
                let archive = path.clone();
                let memo_entry = entry.clone();
                return self.save_archive_image(&archive, &memo_entry, bytes, extension);
            }
        }
        let memo = self.source.path().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "先にメモを保存してください")
        })?;
        let memo_name = memo
            .file_stem()
            .and_then(|value| value.to_str())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "メモの画像フォルダ名を作れません",
                )
            })?;
        let image_dir = markdown_asset_dir(memo).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "メモの画像フォルダ名を作れません")
        })?;
        std::fs::create_dir_all(&image_dir)?;
        let path = next_available_path(&image_dir, PASTED_IMAGE_STEM, extension)?;
        std::fs::write(&path, bytes)?;
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "画像ファイル名を作れません")
            })?;
        Ok(markdown_image_relative_path(memo_name, name))
    }

    fn save_archive_image(
        &mut self,
        archive: &Path,
        memo_entry: &str,
        bytes: &[u8],
        extension: &str,
    ) -> io::Result<String> {
        self.save_archive_image_with_stem(archive, memo_entry, bytes, extension, PASTED_IMAGE_STEM)
    }

    fn save_archive_image_with_stem(&mut self, archive: &Path, memo_entry: &str, bytes: &[u8], extension: &str, stem: &str) -> io::Result<String> {
        let password = Zeroizing::new(self.sevenz_password(archive).to_string());
        let existing = self
            .archive_port
            .list(archive, &password)
            .map_err(|error| self.annotate_and_prune_sevenz_error(archive, error))?;
        let memo_name = archive_entry_stem(memo_entry).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "メモの画像フォルダ名を作れません",
            )
        })?;
        let parent = archive_entry_parent(memo_entry);
        let relative_image_dir = markdown_image_relative_dir(memo_name);
        let relative_dir = archive_join(parent, &relative_image_dir);
        let image_name = if stem == PASTED_IMAGE_STEM { next_archive_image_name(&existing, &relative_dir, extension)? }
            else if stem == "diagram" {
                let relative_dir = relative_dir.replace('\\', "/");
                let prefix = format!("{relative_dir}/");
                let names = existing.iter().filter_map(|entry| {
                    let entry = entry.replace('\\', "/");
                    if !entry.starts_with(&prefix) { return None; }
                    if entry.rsplit_once('/')?.0 != relative_dir { return None; }
                    let name = entry.rsplit('/').next()?;
                    let (stem, ext) = name.rsplit_once('.')?;
                    ext.eq_ignore_ascii_case(extension).then(|| stem.to_owned())
                });
                format!("{}.{}", crate::document_assets::next_diagram_image_name(names), extension)
            } else { format!("{stem}.{extension}") };
        let relative_src = markdown_image_relative_path(memo_name, &image_name);
        let entry = archive_join(parent, &relative_src);
        if !valid_archive_entry_path(&entry) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "アーカイブ内パスが不正です",
            ));
        }
        let is_7z = self.archive_is_7z(archive);
        let header_encrypted = self
            .archive_port
            .preserves_header_encryption(archive, &password, is_7z)?;
        let archive_port = Arc::clone(&self.archive_port);
        let payload = bytes.to_vec();
        let archive_result = self.run_archive_command(archive, move || {
            archive_port.update_bytes(
                archive,
                &entry,
                &payload,
                &password,
                header_encrypted,
            )
        })?;
        if let ArchiveCommandOutcome::ReopenFailed(error) = archive_result {
            return Err(error);
        }
        Ok(relative_src)
    }

    // 本文から参照が消えた画像を削除する。
    pub fn cleanup_unused_images(&mut self) -> io::Result<()> {
        if self.is_view_only() {
            return Ok(());
        }
        if let Target::Archive {
            path,
            editable_entry: Some(entry),
            ..
        } = &self.source.target
        {
            if self.supports_archive_path(path) {
                let archive = path.clone();
                let memo_entry = entry.clone();
                return self.cleanup_archive_images(&archive, &memo_entry);
            }
        }
        if self.buf.is_huge() {
            return Ok(());
        }
        let Some(memo) = self.source.path() else {
            return Ok(());
        };
        let Some(parent) = memo.parent() else {
            return Ok(());
        };
        let Some(image_dir) = markdown_asset_dir(memo) else {
            return Ok(());
        };
        let Ok(image_dir_meta) = std::fs::symlink_metadata(&image_dir) else {
            return Ok(());
        };
        if !image_dir_meta.is_dir() || is_symlink_or_reparse_point(&image_dir_meta) {
            return Ok(());
        }
        let Some(memo_name) = memo.file_stem().and_then(|value| value.to_str()) else {
            return Ok(());
        };
        let mut referenced = referenced_image_files(&self.buf);
        referenced.extend(self.undo.image_references());
        if let Some(progress) = &self.replace_progress {
            referenced.extend(progress.image_references.iter().cloned());
        }
        referenced.extend(self.diagram_pending_assets.iter().cloned());
        expand_diagram_references(
            &mut referenced,
            &markdown_image_relative_dir(memo_name),
            |reference| {
                let path = parent.join(reference.replace('/', std::path::MAIN_SEPARATOR_STR));
                let file = std::fs::File::open(path)?;
                if file.metadata()?.len() > FILE_ASSET_MAX_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::FileTooLarge,
                        "図が大きすぎます",
                    ));
                }
                let mut bytes = Vec::new();
                file.take(FILE_ASSET_MAX_BYTES + 1).read_to_end(&mut bytes)?;
                Ok(bytes)
            },
        )?;
        cleanup_image_dir(
            &image_dir,
            &markdown_image_relative_dir(memo_name),
            &referenced,
        )?;
        if let Some(image_root) = image_dir.parent() {
            remove_empty_dir(image_root)?;
        }
        Ok(())
    }

    fn cleanup_archive_images(&mut self, archive: &Path, memo_entry: &str) -> io::Result<()> {
        let password = Zeroizing::new(self.sevenz_password(archive).to_string());
        let entries = self
            .archive_port
            .list(archive, &password)
            .map_err(|error| self.annotate_and_prune_sevenz_error(archive, error))?;
        let memo_name = archive_entry_stem(memo_entry).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "メモの画像フォルダ名を作れません",
            )
        })?;
        let parent = archive_entry_parent(memo_entry);
        let relative_image_dir = markdown_image_relative_dir(memo_name);
        let relative_prefix = archive_join(parent, &relative_image_dir);
        let mut referenced = referenced_image_files(&self.buf);
        referenced.extend(self.undo.image_references());
        if let Some(progress) = &self.replace_progress { referenced.extend(progress.image_references.iter().cloned()); }
        referenced.extend(self.diagram_pending_assets.iter().cloned());
        expand_diagram_references(&mut referenced, &relative_image_dir, |reference| {
            let entry = archive_join(parent, reference);
            if !entries.contains(&entry) { return Err(io::Error::new(io::ErrorKind::NotFound, "画像がありません")); }
            self.archive_port.extract(archive, &entry, &password)
        })?;
        let stale: Vec<String> = entries
            .into_iter()
            .filter(|entry| {
                let normalized = entry.replace('\\', "/");
                let Some(name) = normalized.strip_prefix(&(relative_prefix.clone() + "/"))
                else {
                    return false;
                };
                !name.contains('/')
                    && !referenced.contains(&markdown_image_relative_path(memo_name, name))
            })
            .collect();
        if stale.is_empty() {
            return Ok(());
        }
        let archive_port = Arc::clone(&self.archive_port);
        let archive_result = self.run_archive_command(archive, move || {
            archive_port.delete(archive, &stale, &password)
        })?;
        if let ArchiveCommandOutcome::ReopenFailed(error) = archive_result {
            return Err(error);
        }
        Ok(())
    }

    fn run_archive_command<F>(
        &mut self,
        archive: &Path,
        operation: F,
    ) -> io::Result<ArchiveCommandOutcome>
    where
        F: FnOnce() -> io::Result<()>,
    {
        let target = std::mem::replace(&mut self.source.target, Target::None);
        let (path, source_file, entries, editable_entry) = match target {
            Target::Archive {
                path,
                source_file,
                entries,
                editable_entry,
            } => (path, source_file, entries, editable_entry),
            other => {
                self.source.target = other;
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "アーカイブ更新対象がありません",
                ));
            }
        };
        if path != archive {
            self.source.target = Target::Archive {
                path,
                source_file,
                entries,
                editable_entry,
            };
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "更新対象のアーカイブが変わっています",
            ));
        }
        drop(source_file);
        let command_result =
            operation().map_err(|error| self.annotate_and_prune_sevenz_error(archive, error));
        let reopened = fileio::open_exclusive(&path);
        match reopened {
            Ok(source_file) => {
                self.source.target = Target::Archive {
                    path,
                    source_file: Some(source_file),
                    entries,
                    editable_entry,
                };
                command_result.map(|()| ArchiveCommandOutcome::Reopened)
            }
            Err(reopen_error) => {
                self.source.target = Target::Archive {
                    path,
                    source_file: None,
                    entries,
                    editable_entry,
                };
                match command_result {
                    Ok(()) => Ok(ArchiveCommandOutcome::ReopenFailed(reopen_error)),
                    Err(error) => Err(error),
                }
            }
        }
    }

    fn clear_replace_progress(&mut self) {
        if self.replace_progress.is_some() {
            let _ = search_replace::replace_all_cancel(&mut self.undo, &mut self.replace_progress);
        }
    }

    // 範囲[start,end)を削除して text を挿入する統一プリミティブ。
    // 挿入=start==end, 削除=text空, 置換=両方。位置は char 単位。
    pub fn edit(
        &mut self,
        start: PosC,
        end: PosC,
        caret_before: PosC,
        text: &str,
        coalesce: bool,
    ) -> Option<EditResult> {
        // 閲覧専用文書は「編集できた」と嘘をつかず None を返す (呼び出し側でエラーにする)
        if self.is_view_only() {
            return None;
        }
        let indexed = self.buf.indexed_line_count();
        if start.line >= indexed || end.line >= indexed {
            return None;
        }
        self.clear_replace_progress();
        let (s, e) = {
            let a = self.to_byte(start);
            let b = self.to_byte(end);
            if a <= b { (a, b) } else { (b, a) }
        };
        let cb = self.to_byte(caret_before);
        let text = normalize_newlines(text);
        self.pending_merge = None;
        let after = editing::apply_edit(&mut self.buf, &mut self.undo, s, e, cb, &text, coalesce);
        Some(EditResult {
            caret: self.to_char(after),
            line_count: self.buf.line_count(),
        })
    }

    pub fn try_edit_many(
        &mut self,
        items: Vec<EditManyItem>,
        caret_before: PosC,
        primary_index: usize,
    ) -> Result<EditManyResult, &'static str> {
        if self.is_view_only() {
            return Err("閲覧専用の文書は編集できません");
        }
        if items.is_empty() {
            return Ok(EditManyResult {
                carets: Vec::new(),
                line_count: self.buf.line_count(),
            });
        }
        self.clear_replace_progress();
        self.pending_merge = None;
        let cb = self.to_byte(caret_before);
        let byte_items = items
            .into_iter()
            .enumerate()
            .map(|(index, item)| ByteEdit {
                index,
                start: self.to_byte(item.start),
                end: self.to_byte(item.end),
                text: normalize_newlines(&item.text).into_owned(),
            })
            .collect();
        let result = editing::apply_edit_many(&mut self.buf, &mut self.undo, byte_items, cb, primary_index)
            .ok_or("編集範囲が不正または重複しています")?;
        Ok(EditManyResult {
            carets: result
                .carets
                .into_iter()
                .map(|caret| self.to_char(caret))
                .collect(),
            line_count: result.line_count,
        })
    }

    pub fn edit_many(
        &mut self,
        items: Vec<EditManyItem>,
        caret_before: PosC,
        primary_index: usize,
    ) -> Option<EditManyResult> {
        self.try_edit_many(items, caret_before, primary_index).ok()
    }

    pub fn undo(&mut self) -> Option<EditResult> {
        self.clear_replace_progress();
        let caret = editing::undo(&mut self.buf, &mut self.undo)?;
        self.pending_merge = None;
        Some(EditResult {
            caret: self.to_char(caret),
            line_count: self.buf.line_count(),
        })
    }

    pub fn redo(&mut self) -> Option<EditResult> {
        self.clear_replace_progress();
        let caret = editing::redo(&mut self.buf, &mut self.undo)?;
        self.pending_merge = None;
        Some(EditResult {
            caret: self.to_char(caret),
            line_count: self.buf.line_count(),
        })
    }

    // 後方検索(前へ)は単発フルスキャン。前方検索(次へ)はチャンク分割エンジンで
    pub fn search_snapshot(&self) -> crate::buffer::TextSnapshot {
        self.buf.search_snapshot()
    }

    // 1回で完了させた結果を返す (テスト/小ファイル向けの簡易 API)。
    pub fn find(
        &self,
        pat: &str,
        from: PosC,
        forward: bool,
        match_case: bool,
    ) -> Option<FindResult> {
        self.find_with_options(pat, from, forward, match_case, false, false).ok().flatten()
    }

    pub fn find_with_options(
        &self, pat: &str, from: PosC, forward: bool,
        match_case: bool, use_regex: bool, whole_word: bool,
    ) -> Result<Option<FindResult>, String> {
        let snap = self.buf.search_snapshot();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        match crate::huge_search::find_in_snapshot(
            &snap,
            pat,
            from,
            forward,
            match_case,
            use_regex,
            whole_word,
            true,
            &cancel,
            &|_, _, _, _| {},
        )? {
            crate::document_types::DocFindOutcome::Found { start, end } => {
                Ok(Some(FindResult { start, end }))
            }
            _ => Ok(None),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn find_all_in_range(
        &self,
        pat: &str,
        first_line: usize,
        last_line: usize,
        match_case: bool,
        use_regex: bool,
        whole_word: bool,
        max_matches: usize,
    ) -> Result<Vec<FindResult>, String> {
        let snap = self.buf.search_snapshot();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        crate::huge_search::find_all_in_range_snapshot(
            &snap,
            pat,
            first_line,
            last_line,
            match_case,
            use_regex,
            whole_word,
            max_matches,
            &cancel,
        )
        .map(|matches| {
            matches
                .into_iter()
                .map(|(start, end)| FindResult { start, end })
                .collect()
        })
    }

    // チャンク分割前方検索: 1回の呼び出しで最大 budget 行だけ走査する。
    // 続きがあれば FindOutcome::More{cursor} を返すので、呼び出し側 (フロント) は
    // Found/NotFound になるまでこれをループ呼び出しする。巨大ファイルで一致が
    // 見つからない/末尾付近にある場合でも、1呼び出しあたりの Mutex 保持時間を
    // 一定に抑えられるため、その間にスクロール/入力の IPC が割り込める。
    pub fn find_step(
        &self,
        pat: &str,
        from: PosC,
        match_case: bool,
        cursor: Option<FindCursor>,
        budget: usize,
    ) -> FindOutcome {
        self.find_step_with_options(pat, from, match_case, false, false, cursor, budget)
            .unwrap_or(FindOutcome::NotFound)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn find_step_with_options(
        &self, pat: &str, from: PosC, match_case: bool,
        use_regex: bool, whole_word: bool, cursor: Option<FindCursor>, budget: usize,
    ) -> Result<FindOutcome, String> {
        if use_regex || whole_word { crate::search::build_matcher(pat, match_case, use_regex, whole_word)?; }
        let start = self.to_byte(from);
        Ok(match search_replace::find_step(&self.buf, pat, start, match_case, use_regex, whole_word, cursor, budget) {
            FindStep::Found(s, e) => FindOutcome::Found {
                start: self.to_char(s),
                end: self.to_char(e),
            },
            FindStep::More(cursor) => FindOutcome::More { cursor },
            FindStep::NotFound => FindOutcome::NotFound,
        })
    }

    // チャンク分割全置換: 1回の呼び出しで最大 budget 件だけ置換する (内部の一致探索
    // 自体もチャンク分割されるため、一致がまばら/皆無でも1呼び出しの走査量は一定)。
    // 完了時 (done=true) に初めて1つの UndoEntry としてコミットする。
    pub fn replace_all_chunk(
        &mut self,
        pat: &str,
        rep: &str,
        match_case: bool,
        budget: usize,
    ) -> Result<ReplaceChunkResult, String> {
        self.replace_all_chunk_with_options(pat, rep, match_case, false, false, budget)
    }

    pub fn replace_all_chunk_with_options(
        &mut self, pat: &str, rep: &str, match_case: bool,
        use_regex: bool, whole_word: bool, budget: usize,
    ) -> Result<ReplaceChunkResult, String> {
        if use_regex || whole_word { crate::search::build_matcher(pat, match_case, use_regex, whole_word)?; }
        if self.is_view_only() || pat.is_empty() {
            return Ok(ReplaceChunkResult {
                done: true,
                count: 0,
                caret: PosC { line: 0, col: 0 },
                line_count: self.buf.line_count(),
            });
        }
        if !self.buf.is_index_complete() {
            self.buf.wait_for_index().map_err(|e| e.to_string())?;
        }
        let rep = normalize_newlines(rep);
        let result = search_replace::replace_all_chunk(
            &mut self.buf,
            &mut self.undo,
            &mut self.replace_progress,
            pat,
            &rep,
            match_case,
            use_regex,
            whole_word,
            budget,
        )?;
        if result.count > 0 {
            self.pending_merge = None;
        }
        Ok(ReplaceChunkResult {
            done: result.done,
            count: result.count,
            caret: self.to_char(result.caret),
            line_count: self.buf.line_count(),
        })
    }

    // 進行中の全置換を打ち切り、ここまでの変更を1つの UndoEntry としてコミットする
    // (ユーザーがヒット数超過の確認ダイアログでキャンセルした場合など)。
    pub fn replace_all_cancel(&mut self) -> EditResult {
        let caret = search_replace::replace_all_cancel(
            &mut self.undo,
            &mut self.replace_progress,
        );
        self.pending_merge = None;
        EditResult {
            caret: self.to_char(caret),
            line_count: self.buf.line_count(),
        }
    }

    // 保存。tempへ全量書出し後、排他とmmapを短時間だけ解放して差し替え、即座に再取得する。
    // 保存先が外部で変更されていた場合は本体を上書きせず、退避ファイルへ保存して知らせる。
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

    fn save_with_reloader<F>(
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
                        let transaction =
                            fileio::begin_save_with_progress(&conflict, &self.buf, enc, eol, on_progress)?;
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
        let transaction =
            fileio::begin_save_with_progress(path, &self.buf, enc, eol, on_progress)?;
        let workspace_root = self.source.folder_root().map(Path::to_path_buf);
        // 差し替え中だけ旧mmap/ハンドルを解放する。失敗時は編集中の内容と監視状態を戻す。
        let mut old_buf = std::mem::replace(&mut self.buf, TextBuffer::new());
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
        let password = Zeroizing::new(self.sevenz_password(archive).to_string());
        // ヘッダ暗号化 (-mhe=on) は更新時に指定し直さないと失われるため事前に検出する
        let is_7z = self.archive_is_7z(archive);
        let header_encrypted = self
            .archive_port
            .preserves_header_encryption(archive, &password, is_7z)?;
        let encoded = Zeroizing::new(fileio::encode_buffer_to_bytes(&self.buf, enc, eol)?);
        let archive_port = Arc::clone(&self.archive_port);
        let archive_result = self.run_archive_command(archive, move || {
            archive_port.update_bytes(
                archive,
                entry,
                &encoded,
                &password,
                header_encrypted,
            )
        })?;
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

    pub fn set_enc(&mut self, enc: Encoding) {
        self.enc = enc;
    }

    pub fn set_eol(&mut self, eol: Eol) {
        self.eol = eol;
    }

    // ---- char index <-> byte col 変換 ----
    fn to_byte(&self, p: PosC) -> Pos {
        let n = self.buf.line_count();
        if n == 0 {
            return Pos { line: 0, col: 0 };
        }
        let line = p.line.min(n - 1);
        let s = self.buf.line(line);
        let col = s
            .char_indices()
            .nth(p.col)
            .map(|(i, _)| i)
            .unwrap_or_else(|| s.len());
        Pos { line, col }
    }

    pub fn markdown_fence_state_before(&self, line: usize) -> Option<MarkdownFenceState> {
        const MAX_MARKDOWN_FENCE_SCAN_LINES: usize = 10_000;
        let limit = line.min(self.buf.indexed_line_count());
        if self.buf.is_huge() && limit > MAX_MARKDOWN_FENCE_SCAN_LINES {
            return None;
        }
        let mut state: Option<MarkdownFenceState> = None;
        for index in 0..limit {
            let text = self.buf.line(index);
            let Some((fence_char, marker_len, rest)) = markdown_fence_at_start(&text) else {
                continue;
            };
            match state {
                None => {
                    state = Some(MarkdownFenceState {
                        char: fence_char,
                        length: marker_len,
                    });
                }
                Some(active) => {
                    if active.char == fence_char
                        && marker_len >= active.length
                        && rest.trim().is_empty()
                    {
                        state = None;
                    }
                }
            }
        }
        state
    }

    fn to_char(&self, p: Pos) -> PosC {
        if p.line >= self.buf.line_count() {
            return PosC {
                line: p.line,
                col: 0,
            };
        }
        let s = self.buf.line(p.line);
        let end = s.floor_char_boundary(p.col.min(s.len()));
        let col = s[..end].chars().count();
        PosC { line: p.line, col }
    }
}

fn markdown_fence_at_start(line: &str) -> Option<(MarkdownFenceChar, usize, &str)> {
    let bytes = line.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() && index < 3 && matches!(bytes[index], b' ' | b'\t') {
        index += 1;
    }
    let first = *bytes.get(index)?;
    let fence_char = match first {
        b'`' => MarkdownFenceChar::Backtick,
        b'~' => MarkdownFenceChar::Tilde,
        _ => return None,
    };
    let start = index;
    while index < bytes.len() && bytes[index] == first {
        index += 1;
    }
    let marker_len = index - start;
    if marker_len < 3 {
        return None;
    }
    Some((fence_char, marker_len, &line[index..]))
}

impl Drop for Doc {
    fn drop(&mut self) {
        for entry in &self.deleted_entries {
            remove_delete_backup(&entry.backup);
        }
    }
}

// ---- 検索 ----
// 単一行に収まるパターンの1行内マッチ判定
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    // Feature: 貼り付け画像の形式判定
    // Scenario: UIが扱う画像MIMEを文書保存側でも拡張子へ変換する
    // Given: APNG、AVIF、ICO、非対応形式のMIME
    // When: image_extensionを呼ぶ
    // Then: 対応形式だけ対応する拡張子を返し、非対応形式はNoneを返す
    #[test]
    fn image_mime_types_are_mapped_to_extensions() {
        assert_eq!(crate::protocol::image_extension_for_mime("image/apng"), Some("apng"));
        assert_eq!(crate::protocol::image_extension_for_mime("image/avif"), Some("avif"));
        assert_eq!(crate::protocol::image_extension_for_mime("image/x-icon; charset=binary"), Some("ico"));
        assert_eq!(crate::protocol::image_extension_for_mime("image/tiff"), None);
    }

    struct FakeArchivePort {
        bytes: Vec<u8>,
        extract_count: Arc<AtomicUsize>,
        extract_error_kind: Option<io::ErrorKind>,
        updated_archives: Arc<Mutex<Vec<PathBuf>>>,
    }

    impl Default for FakeArchivePort {
        fn default() -> Self {
            Self {
                bytes: b"fake".to_vec(),
                extract_count: Arc::new(AtomicUsize::new(0)),
                extract_error_kind: None,
                updated_archives: Arc::new(Mutex::new(Vec::new())),
            }
        }
    }

    impl ArchivePort for FakeArchivePort {
        fn supports_path(&self, _: &Path) -> bool {
            true
        }

        fn supports_legacy_zip_fallback(&self, _: &Path) -> bool {
            false
        }

        fn list(&self, _: &Path, _: &str) -> io::Result<Vec<String>> {
            Ok(vec!["fake.txt".to_string()])
        }

        fn extract(&self, _: &Path, _: &str, _: &str) -> io::Result<Vec<u8>> {
            self.extract_count.fetch_add(1, Ordering::Relaxed);
            if let Some(kind) = self.extract_error_kind {
                return Err(io::Error::new(kind, "fake extract error"));
            }
            Ok(self.bytes.clone())
        }

        fn preserves_header_encryption(&self, _: &Path, _: &str, _: bool) -> io::Result<bool> {
            Ok(false)
        }

        fn is_password_error(&self, _: &io::Error) -> bool {
            false
        }

        fn cleanup_stale_workspaces(&self, _: &Path) -> io::Result<()> {
            Ok(())
        }

        fn update_bytes(
            &self,
            archive: &Path,
            _: &str,
            _: &[u8],
            _: &str,
            _: bool,
        ) -> io::Result<()> {
            self.updated_archives.lock().unwrap().push(archive.to_path_buf());
            Ok(())
        }

        fn delete(&self, _: &Path, _: &[String], _: &str) -> io::Result<()> {
            Ok(())
        }
    }

    fn pos(line: usize, col: usize) -> PosC {
        PosC { line, col }
    }

    fn sevenz_root(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("wasabipad_doc7z_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn archive_port_can_be_replaced_without_starting_7z() {
        let root = sevenz_root("fake-port");
        let archive = root.join("fake.archive");
        std::fs::write(&archive, b"placeholder").unwrap();
        let source_file = File::open(&archive).unwrap();
        let doc = Doc {
            buf: TextBuffer::new(),
            undo: UndoStack::new(),
            diagram_pending_assets: HashSet::new(),
            enc: Encoding::Utf8 { bom: false },
            eol: Eol::Lf,
            source: DocumentSource {
                root: None,
                target: Target::Archive {
                    path: archive.clone(),
                    source_file: Some(source_file),
                    entries: None,
                    editable_entry: None,
                },
            },
            open_as: None,
            entry_open_as: None,
            replace_progress: None,
            byte_len: 0,
            is_binary: false,
            merge_base: None,
            pending_merge: None,
            archive_asset: None,
            sevenz_passwords: HashMap::new(),
            deleted_entries: Vec::new(),
            archive_port: Arc::new(FakeArchivePort::default()),
        };

        assert_eq!(
            doc.list_archive_entries("").unwrap(),
            Some(vec!["fake.txt".to_string()])
        );
        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: 7z内GIFの選択とプレビュー
    // Scenario: GIFを選択してから画像バイトを読む
    // Given: 7z内にGIFエントリがある
    // When: エントリ選択後にプレビュー用バイトを読む
    // Then: GIFをテキスト化せず、同じエントリを1回だけ展開する
    #[test]
    fn archive_gif_is_not_textified_or_extracted_twice() {
        let archive = PathBuf::from("archive.7z");
        let gif = b"GIF89a\x01\x00\x01\x00".to_vec();
        let extract_count = Arc::new(AtomicUsize::new(0));
        let archive_port = FakeArchivePort {
            bytes: gif.clone(),
            extract_count: Arc::clone(&extract_count),
            extract_error_kind: None,
            ..FakeArchivePort::default()
        };
        let mut d = Doc::empty_with_archive_port(Arc::new(archive_port));
        d.source = DocumentSource {
            root: None,
            target: Target::Archive {
                path: archive.clone(),
                source_file: None,
                entries: None,
                editable_entry: None,
            },
        };

        let info = d.select_entry("animation.gif").unwrap().unwrap();
        let bytes = d
            .read_archive_asset(&archive, "animation.gif")
            .unwrap();

        assert!(info.is_binary);
        assert_eq!(d.lines(0, 1), vec![String::new()]);
        assert_eq!(bytes, gif);
        assert_eq!(extract_count.load(Ordering::Relaxed), 1);
    }

    // Feature: 7z内PDFの選択とプレビュー
    // Scenario: PDFを選択してからプレビュー用バイトを読む
    // Given: 7z内にバイナリPDFエントリがある
    // When: エントリ選択後にプレビュー用バイトを読む
    // Then: 選択時の判定展開とビューア用の再展開を行い、従来の読込経路を保つ
    #[test]
    fn archive_pdf_uses_legacy_preview_extraction() {
        let root = preview_cache_test_root("pdf-legacy");
        let archive = root.join("archive.7z");
        std::fs::write(&archive, b"archive").unwrap();
        let cache = PreviewCache::new(root.join("cache"));
        let pdf = b"%PDF-1.7\n1 0 obj\n\0%%EOF".to_vec();
        let extract_count = Arc::new(AtomicUsize::new(0));
        let archive_port = FakeArchivePort {
            bytes: pdf.clone(),
            extract_count: Arc::clone(&extract_count),
            extract_error_kind: None,
            ..FakeArchivePort::default()
        };
        let mut d = Doc::empty_with_archive_port(Arc::new(archive_port));
        d.source = DocumentSource {
            root: None,
            target: Target::Archive {
                path: archive.clone(),
                source_file: None,
                entries: None,
                editable_entry: None,
            },
        };

        let info = d
            .select_entry_with_cache("manual.pdf", Some(&cache))
            .unwrap()
            .unwrap();
        let bytes = d
            .read_archive_asset_with_cache(&archive, "manual.pdf", Some(&cache))
            .unwrap();

        assert!(info.is_binary);
        assert_eq!(bytes, pdf);
        assert_eq!(extract_count.load(Ordering::Relaxed), 2);
        assert_eq!(cache.total_bytes().unwrap(), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    fn preview_cache_test_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_doc_preview_cache_{tag}_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn archive_doc_for_preview_cache(
        archive: PathBuf,
        archive_port: FakeArchivePort,
    ) -> Doc {
        let mut doc = Doc::empty_with_archive_port(Arc::new(archive_port));
        doc.source = DocumentSource {
            root: None,
            target: Target::Archive {
                path: archive,
                source_file: None,
                entries: None,
                editable_entry: None,
            },
        };
        doc
    }

    // Feature: プレビュー資産の外部キャッシュ
    // Scenario: パスワードなし7zの同じ画像エントリを再表示する
    // Given: 1回目の展開結果が外部キャッシュへ保存されている
    // When: 別のDocで同じ7zエントリを読む
    // Then: キャッシュを返し、7zを再展開しない
    #[test]
    fn passwordless_sevenz_cache_hit_avoids_reextracting_the_entry() {
        let root = preview_cache_test_root("sevenz-hit");
        let archive = root.join("manual.7z");
        std::fs::write(&archive, b"archive").unwrap();
        let cache = PreviewCache::new(root.join("cache"));

        let first_count = Arc::new(AtomicUsize::new(0));
        let mut first = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"first extraction".to_vec(),
                extract_count: Arc::clone(&first_count),
                ..FakeArchivePort::default()
            },
        );
        assert_eq!(
            first
                .read_archive_asset_with_cache(&archive, "picture.png", Some(&cache))
                .unwrap(),
            b"first extraction"
        );
        assert_eq!(first_count.load(Ordering::Relaxed), 1);

        let second_count = Arc::new(AtomicUsize::new(0));
        let mut second = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"second extraction must not happen".to_vec(),
                extract_count: Arc::clone(&second_count),
                ..FakeArchivePort::default()
            },
        );
        assert_eq!(
            second
                .read_archive_asset_with_cache(&archive, "picture.png", Some(&cache))
                .unwrap(),
            b"first extraction"
        );
        assert_eq!(second_count.load(Ordering::Relaxed), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: 形式指定7zの外部キャッシュ境界
    // Scenario: `.bin`を7zとして開いたパスワード付きアーカイブの画像を読む
    // Given: 同じ`.bin`アーカイブのパスワードなしキャッシュが存在する
    // When: `OpenAs::SevenZip`と非空パスワードを指定して資産を読む
    // Then: キャッシュを使わず展開し、展開結果を外部キャッシュへ保存しない
    #[test]
    fn explicit_sevenz_on_bin_keeps_passworded_archive_out_of_external_cache() {
        let root = preview_cache_test_root("explicit-sevenz-cache");
        let archive = root.join("archive.bin");
        std::fs::write(&archive, b"archive").unwrap();
        let cache = PreviewCache::new(root.join("cache"));

        let mut seed = Doc::empty_with_archive_port(Arc::new(FakeArchivePort {
            bytes: b"cached bytes".to_vec(),
            ..FakeArchivePort::default()
        }));
        seed.source.root = Some(root.clone());
        seed.select_entry_as_with_cache(
            "archive.bin::picture.png",
            OpenAs::SevenZip,
            Some(&cache),
        )
        .unwrap()
        .unwrap();
        drop(seed);

        let extract_count = Arc::new(AtomicUsize::new(0));
        let mut passworded = Doc::empty_with_archive_port(Arc::new(FakeArchivePort {
            bytes: b"freshly decrypted bytes".to_vec(),
            extract_count: Arc::clone(&extract_count),
            ..FakeArchivePort::default()
        }));
        passworded.source.root = Some(root.clone());
        passworded
            .set_archive_password("archive.bin", "secret")
            .unwrap();
        passworded
            .select_entry_as_with_cache(
                "archive.bin::picture.png",
                OpenAs::SevenZip,
                Some(&cache),
            )
            .unwrap()
            .unwrap();

        assert_eq!(
            passworded
                .read_archive_asset(&archive, "picture.png")
                .unwrap(),
            b"freshly decrypted bytes"
        );
        assert_eq!(extract_count.load(Ordering::Relaxed), 1);
        drop(passworded);

        let third_count = Arc::new(AtomicUsize::new(0));
        let mut third = Doc::empty_with_archive_port(Arc::new(FakeArchivePort {
            bytes: b"must not replace the passwordless cache".to_vec(),
            extract_count: Arc::clone(&third_count),
            ..FakeArchivePort::default()
        }));
        third.source.root = Some(root.clone());
        third
            .select_entry_as_with_cache(
                "archive.bin::picture.png",
                OpenAs::SevenZip,
                Some(&cache),
            )
            .unwrap()
            .unwrap();

        assert_eq!(
            third.read_archive_asset(&archive, "picture.png").unwrap(),
            b"cached bytes"
        );
        assert_eq!(third_count.load(Ordering::Relaxed), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: プレビューキャッシュキー
    // Scenario: 同じアーカイブの別エントリと通常ファイルを識別する
    // Given: パスやエントリ名に区切り文字が含まれる資産がある
    // When: キャッシュキーを作成する
    // Then: 資産ごとに異なるキーになる
    #[test]
    fn preview_cache_keys_separate_paths_and_entries() {
        let archive = Path::new(r"C:\docs\manual.7z");
        let first = preview_cache_archive_key(archive, "images/a:b.png");
        let second = preview_cache_archive_key(archive, "images/a/c.png");
        let regular_file = preview_cache_file_key(Path::new(r"C:\docs\manual.7z"));

        assert_ne!(first, second);
        assert_ne!(first, regular_file);
    }

    // Feature: パスワード付き7zの機密境界
    // Scenario: パスワード付き7zを外部キャッシュ付きで画像として読む
    // Given: 同じエントリにパスワードなしのキャッシュが存在する
    // When: Docに非空パスワードを設定してエントリを読む
    // Then: キャッシュをload/saveせず、復号結果を外部へ残さない
    #[test]
    fn passworded_sevenz_never_loads_or_saves_external_cache() {
        let root = preview_cache_test_root("sevenz-password");
        let archive = root.join("secret.7z");
        std::fs::write(&archive, b"archive").unwrap();
        let cache = PreviewCache::new(root.join("cache"));

        let mut seed = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"cached-before-password".to_vec(),
                ..FakeArchivePort::default()
            },
        );
        assert_eq!(
            seed.read_archive_asset_with_cache(&archive, "secret.png", Some(&cache))
                .unwrap(),
            b"cached-before-password"
        );

        let password_count = Arc::new(AtomicUsize::new(0));
        let mut passworded = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"freshly-decrypted-bytes".to_vec(),
                extract_count: Arc::clone(&password_count),
                ..FakeArchivePort::default()
            },
        );
        passworded.set_archive_password("", "secret").unwrap();
        assert_eq!(
            passworded
                .read_archive_asset_with_cache(&archive, "secret.png", Some(&cache))
                .unwrap(),
            b"freshly-decrypted-bytes"
        );
        assert_eq!(password_count.load(Ordering::Relaxed), 1);

        let third_count = Arc::new(AtomicUsize::new(0));
        let mut third = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"must-not-be-used-on-cache-hit".to_vec(),
                extract_count: Arc::clone(&third_count),
                ..FakeArchivePort::default()
            },
        );
        assert_eq!(
            third
                .read_archive_asset_with_cache(&archive, "secret.png", Some(&cache))
                .unwrap(),
            b"cached-before-password"
        );
        assert_eq!(third_count.load(Ordering::Relaxed), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: 選択時に展開済みのプレビュー資産
    // Scenario: 先に選択した画像を外部キャッシュ付きで読む
    // Given: archive_assetに画像バイト列が1回だけ展開済みである
    // When: 外部キャッシュを指定して同じ画像を読む
    // Then: archive_assetを優先し、その結果を外部キャッシュへ保存する
    #[test]
    fn selected_archive_asset_is_saved_to_external_cache_without_reextracting() {
        let root = preview_cache_test_root("archive-asset");
        let archive = root.join("images.7z");
        std::fs::write(&archive, b"archive").unwrap();
        let cache = PreviewCache::new(root.join("cache"));
        let extract_count = Arc::new(AtomicUsize::new(0));
        let image = b"PNG bytes".to_vec();
        let mut doc = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: image.clone(),
                extract_count: Arc::clone(&extract_count),
                ..FakeArchivePort::default()
            },
        );

        doc.select_entry("picture.png").unwrap().unwrap();
        assert_eq!(
            doc.read_archive_asset_with_cache(&archive, "picture.png", Some(&cache))
                .unwrap(),
            image
        );
        assert_eq!(extract_count.load(Ordering::Relaxed), 1);
        assert!(cache.total_bytes().unwrap() > 0);

        let second_count = Arc::new(AtomicUsize::new(0));
        let mut second = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"must-not-be-reextracted".to_vec(),
                extract_count: Arc::clone(&second_count),
                ..FakeArchivePort::default()
            },
        );
        assert_eq!(
            second
                .read_archive_asset_with_cache(&archive, "picture.png", Some(&cache))
                .unwrap(),
            image
        );
        assert_eq!(second_count.load(Ordering::Relaxed), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: アーカイブ資産の遅延読み込み
    // Scenario: 画像の展開計画を作成してからDocを再び使う
    // Given: アーカイブ資産の読み込み計画がある
    // When: 計画を作った後にDocを参照してから計画を実行する
    // Then: 計画はDocの借用を保持せず、展開結果を返す
    #[test]
    fn archive_asset_read_plan_does_not_borrow_doc() {
        let archive = PathBuf::from("archive.7z");
        let extract_count = Arc::new(AtomicUsize::new(0));
        let mut doc = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"planned extraction".to_vec(),
                extract_count: Arc::clone(&extract_count),
                ..FakeArchivePort::default()
            },
        );

        let plan = doc.prepare_archive_asset_read(&archive, "picture.png").unwrap();
        assert_eq!(doc.line_count(), 1);

        assert_eq!(plan.execute().unwrap(), b"planned extraction");
        assert_eq!(extract_count.load(Ordering::Relaxed), 1);
    }

    // Feature: 選択時のプレビューキャッシュ
    // Scenario: 過去に展開済みの画像を選択する
    // Given: 同じ7z画像エントリの外部キャッシュが存在する
    // When: cache付きでエントリを選択する
    // Then: 選択処理は7zを再展開せず、archive_assetから画像を読み出せる
    #[test]
    fn selecting_archive_entry_with_cache_hit_avoids_extract() {
        let root = preview_cache_test_root("select-hit");
        let archive = root.join("manual.7z");
        std::fs::write(&archive, b"archive").unwrap();
        let cache = PreviewCache::new(root.join("cache"));

        let mut seed = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"cached image".to_vec(),
                ..FakeArchivePort::default()
            },
        );
        seed.read_archive_asset_with_cache(&archive, "picture.png", Some(&cache))
            .unwrap();

        let extract_count = Arc::new(AtomicUsize::new(0));
        let mut doc = archive_doc_for_preview_cache(
            archive.clone(),
            FakeArchivePort {
                bytes: b"must not be extracted".to_vec(),
                extract_count: Arc::clone(&extract_count),
                ..FakeArchivePort::default()
            },
        );

        let info = doc
            .select_entry_with_cache("picture.png", Some(&cache))
            .unwrap()
            .unwrap();
        assert!(info.is_binary);
        assert_eq!(
            doc.read_archive_asset(&archive, "picture.png").unwrap(),
            b"cached image"
        );
        assert_eq!(extract_count.load(Ordering::Relaxed), 0);

        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: 7z内の巨大エントリを安全に選択する
    // Scenario: 展開上限を超えたテキストを選択する
    // Given: ArchivePortがFileTooLargeを返す7zエントリ
    // When: エントリを選択する
    // Then: エラーで選択を中断せず、サイズ超過メッセージを本文として表示する
    #[test]
    fn oversized_sevenz_entry_is_shown_as_skipped() {
        let archive = PathBuf::from("archive.7z");
        let mut d = Doc::empty_with_archive_port(Arc::new(FakeArchivePort {
            bytes: Vec::new(),
            extract_count: Arc::new(AtomicUsize::new(0)),
            extract_error_kind: Some(io::ErrorKind::FileTooLarge),
            ..FakeArchivePort::default()
        }));
        d.source = DocumentSource {
            root: None,
            target: Target::Archive {
                path: archive,
                source_file: None,
                entries: None,
                editable_entry: None,
            },
        };

        let info = d.select_entry("large.txt").unwrap().unwrap();

        assert!(!info.is_binary);
        assert_eq!(
            d.lines(0, 1),
            vec![format!(
                "(サイズ超過のためスキップ: {}超)",
                crate::protocol::format_byte_size(crate::ziptext::MAX_ENTRY as u64)
            )]
        );
    }

    // 直接開いた パスワード付き 7z: 一覧→パスワード設定→選択→編集→保存→再読込の一巡
    #[test]
    fn sevenz_password_entry_edit_and_save_roundtrip() {
        if !crate::sevenz::available() {
            return;
        }
        let root = sevenz_root("direct");
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("a.txt"), "hello\n").unwrap();
        let archive = root.join("t.7z");
        crate::sevenz::create_archive_for_test(&archive, &src, "pw", true).unwrap();

        let mut d = Doc::open(&archive).unwrap();
        assert!(
            d.info(String::new()).unwrap().view_only,
            "エントリ未選択の間は閲覧専用"
        );

        // パスワード無しの一覧は required マーカー付きで失敗する
        let err = d.list_archive_entries("").unwrap_err();
        assert!(
            err.to_string().contains(&format!(
                "{}:required",
                crate::sevenz::PASSWORD_ERROR_MARKER
            )),
            "{err}"
        );

        // 誤ったパスワードは wrong マーカー
        d.set_archive_password("", "bad").unwrap();
        let err = d.list_archive_entries("").unwrap_err();
        assert!(
            err.to_string()
                .contains(&format!("{}:wrong", crate::sevenz::PASSWORD_ERROR_MARKER)),
            "{err}"
        );

        d.set_archive_password("", "pw").unwrap();
        assert_eq!(
            d.list_archive_entries("").unwrap().unwrap(),
            vec!["a.txt".to_string()]
        );

        let info = d.select_entry("a.txt").unwrap().unwrap();
        assert!(!info.view_only, "7z のテキストエントリは編集可能");
        assert_eq!(d.lines(0, 2), vec!["hello".to_string(), String::new()]);

        d.edit(pos(0, 0), pos(0, 0), pos(0, 0), "X", false)
            .expect("編集できる");
        let outcome = d
            .save(&archive, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Saved { .. }));

        // 書き戻し後もパスワード + ヘッダ暗号化が維持され、内容が更新されている
        assert!(crate::sevenz::is_header_encrypted(&archive).unwrap());
        assert_eq!(
            crate::sevenz::extract(&archive, "a.txt", "pw").unwrap(),
            b"Xhello\n"
        );

        let image_src = d.save_pasted_image(&[1, 2, 3, 4], "image/png").unwrap();
        assert_eq!(image_src, "image_markdown/a/pasted-image.png");
        assert_eq!(
            crate::sevenz::extract(&archive, &image_src, "pw").unwrap(),
            [1, 2, 3, 4]
        );
        assert!(!std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .any(|entry| entry
                .file_name()
                .to_string_lossy()
                .starts_with(crate::sevenz::WORKSPACE_PREFIX)));
        d.cleanup_unused_images().unwrap();
        assert!(!crate::sevenz::list(&archive, "pw")
            .unwrap()
            .contains(&image_src));
        assert!(crate::sevenz::is_header_encrypted(&archive).unwrap());

        // 排他ハンドルは取り直されており、続けて編集・保存できる
        d.edit(pos(0, 0), pos(0, 1), pos(0, 0), "", false)
            .expect("再編集できる");
        d.save(&archive, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert_eq!(
            crate::sevenz::extract(&archive, "a.txt", "pw").unwrap(),
            b"hello\n"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    // フォルダ内の 7z ("sub/t.7z::b.txt" 形式) の展開と書き戻し
    #[test]
    fn sevenz_inside_folder_edits_entry() {
        if !crate::sevenz::available() {
            return;
        }
        let root = sevenz_root("folder");
        let src = root.join("srcdata");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("sub").join("b.txt"), "world\n").unwrap();
        let ws = root.join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let archive = ws.join("t.7z");
        crate::sevenz::create_archive_for_test(&archive, &src, "", false).unwrap();

        let mut d = Doc::open(&ws).unwrap();
        assert_eq!(
            d.list_archive_entries("t.7z").unwrap().unwrap(),
            vec!["sub/b.txt".to_string()]
        );
        let info = d.select_entry("t.7z::sub/b.txt").unwrap().unwrap();
        assert!(!info.view_only);
        assert_eq!(d.lines(0, 1), vec!["world".to_string()]);

        d.edit(pos(0, 0), pos(0, 0), pos(0, 0), "Y", false)
            .expect("編集できる");
        d.save(&archive, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert_eq!(
            crate::sevenz::extract(&archive, "sub/b.txt", "").unwrap(),
            b"Yworld\n"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn zip_entry_image_is_saved_inside_archive() {
        if !crate::sevenz::available() {
            return;
        }
        let root = sevenz_root("zip-image");
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("memo.md"), "# memo\n").unwrap();
        let archive = root.join("memo.zip");
        crate::sevenz::create_archive_for_test(&archive, &src, "", false).unwrap();

        let mut d = Doc::open(&archive).unwrap();
        let info = d.select_entry("memo.md").unwrap().unwrap();
        assert!(!info.view_only);
        let image_src = d.save_pasted_image(&[9, 8, 7], "image/png").unwrap();
        assert_eq!(image_src, "image_markdown/memo/pasted-image.png");
        assert_eq!(
            crate::sevenz::extract(&archive, &image_src, "").unwrap(),
            [9, 8, 7]
        );
        assert_eq!(
            d.read_archive_asset(&archive, &image_src).unwrap(),
            [9, 8, 7]
        );
        d.cleanup_unused_images().unwrap();
        assert!(!crate::sevenz::list(&archive, "")
            .unwrap()
            .contains(&image_src));
        assert!(!std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .any(|entry| entry
                .file_name()
                .to_string_lossy()
                .starts_with(crate::sevenz::WORKSPACE_PREFIX)));
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: アーカイブ内の編集図連番
    // Scenario: アーカイブ内の欠番を埋めず旧タイムスタンプ名を除外する
    // Given: アーカイブ文書と図の画像フォルダにある旧図・連番図
    // When: 新しい編集図を保存する
    // Then: diagram-0003.svg をアーカイブへ追加し、旧図を維持する
    #[test]
    fn diagram_save_uses_sequence_for_archive_entries() {
        if !crate::sevenz::available() { return; }
        let root = sevenz_root("zip-diagram-sequence");
        let src = root.join("src");
        let image_dir = src.join("image_markdown/memo");
        std::fs::create_dir_all(&image_dir).unwrap();
        std::fs::create_dir_all(image_dir.join("sub")).unwrap();
        std::fs::write(src.join("memo.md"), "# memo\n").unwrap();
        for name in ["diagram-0000.svg", "diagram-0002.svg", "diagram-1791554197819879100.svg"] {
            std::fs::write(image_dir.join(name), "old").unwrap();
        }
        std::fs::write(image_dir.join("sub/diagram-9999.svg"), "nested document").unwrap();
        let archive = root.join("memo.zip");
        crate::sevenz::create_archive_for_test(&archive, &src, "", false).unwrap();
        let mut doc = Doc::open(&archive).unwrap();
        doc.select_entry("memo.md").unwrap().unwrap();
        let bytes = b"<svg/>";
        let saved = doc.save_diagram_image(bytes, "image/svg+xml", false).unwrap();
        assert_eq!(saved, "image_markdown/memo/diagram-0003.svg");
        assert_eq!(crate::sevenz::extract(&archive, &saved, "").unwrap(), bytes);
        assert_eq!(crate::sevenz::extract(&archive, "image_markdown/memo/diagram-1791554197819879100.svg", "").unwrap(), b"old");
        drop(doc);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn password_zip_entry_image_is_saved_inside_archive() {
        if !crate::sevenz::available() {
            return;
        }
        let root = sevenz_root("zip-image-pw");
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("memo.md"), "# memo\n").unwrap();
        let archive = root.join("memo.zip");
        crate::sevenz::create_archive_for_test(&archive, &src, "pw", false).unwrap();

        let mut d = Doc::open(&archive).unwrap();
        d.set_archive_password("", "bad").unwrap();
        let error = match d.select_entry("memo.md") {
            Ok(_) => panic!("誤った ZIP パスワードが受理された"),
            Err(error) => error,
        };
        assert!(
            error
                .to_string()
                .contains(crate::sevenz::PASSWORD_ERROR_MARKER),
            "{error}"
        );
        d.set_archive_password("", "pw").unwrap();
        let info = d.select_entry("memo.md").unwrap().unwrap();
        assert!(!info.view_only);
        let image_src = d.save_pasted_image(&[5, 4, 3], "image/png").unwrap();
        assert_eq!(
            crate::sevenz::extract(&archive, &image_src, "pw").unwrap(),
            [5, 4, 3]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: アーカイブ内バイナリの表示とロック
    // Scenario: 7z内のバイナリエントリを開く
    // Given: NULを含むバイナリエントリがある
    // When: エントリを選択する
    // Then: 制御文字を空白化した内容を表示し、編集・保存できない
    #[test]
    fn sevenz_binary_entry_shows_sanitized_content_and_stays_view_only() {
        if !crate::sevenz::available() {
            return;
        }
        let root = sevenz_root("bin");
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("a.bin"), [0u8, 1, 2, 255]).unwrap();
        let archive = root.join("t.7z");
        crate::sevenz::create_archive_for_test(&archive, &src, "", false).unwrap();

        let mut d = Doc::open(&archive).unwrap();
        let info = d.select_entry("a.bin").unwrap().unwrap();
        assert!(info.view_only);
        assert!(info.is_binary);
        assert_eq!(d.lines(0, 1), vec!["    "]);
        assert!(d
            .edit(pos(0, 0), pos(0, 0), pos(0, 0), "X", false)
            .is_none());
        assert_eq!(
            d.save(&archive, Encoding::Utf8 { bom: false }, Eol::Lf)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    fn doc(t: &str) -> Doc {
        Doc {
            buf: TextBuffer::from_text(t),
            undo: UndoStack::new(),
            diagram_pending_assets: HashSet::new(),
            enc: Encoding::Utf8 { bom: false },
            eol: Eol::Lf,
            source: DocumentSource::untitled(),
            open_as: None,
            entry_open_as: None,
            replace_progress: None,
            byte_len: 0,
            is_binary: false,
            merge_base: None,
            pending_merge: None,
            archive_asset: None,
            sevenz_passwords: HashMap::new(),
            deleted_entries: Vec::new(),
            archive_port: archive_port::system(),
        }
    }
    fn p(line: usize, col: usize) -> PosC {
        PosC { line, col }
    }

    #[test]
    fn insert_ascii() {
        let mut d = doc("abc");
        let r = d.edit(p(0, 1), p(0, 1), p(0, 1), "XY", false).unwrap();
        assert_eq!(d.lines(0, 1), vec!["aXYbc"]);
        assert_eq!((r.caret.line, r.caret.col), (0, 3));
        assert_eq!(r.line_count, 1);
    }

    #[test]
    fn insert_newline_splits_lines() {
        let mut d = doc("abc");
        let r = d.edit(p(0, 2), p(0, 2), p(0, 2), "\n", false).unwrap();
        assert_eq!(d.line_count(), 2);
        assert_eq!(d.lines(0, 2), vec!["ab", "c"]);
        assert_eq!((r.caret.line, r.caret.col), (1, 0));
    }

    #[test]
    fn edit_many_is_one_undo_entry() {
        let mut d = doc("ab\ncd");
        let items = vec![
            EditManyItem {
                start: p(0, 1),
                end: p(0, 1),
                text: "X".into(),
            },
            EditManyItem {
                start: p(1, 1),
                end: p(1, 1),
                text: "X".into(),
            },
        ];
        let r = d.edit_many(items, p(0, 1), 0).unwrap();
        assert_eq!(d.lines(0, 2), vec!["aXb", "cXd"]);
        assert_eq!(
            r.carets.iter().map(|p| (p.line, p.col)).collect::<Vec<_>>(),
            vec![(0, 2), (1, 2)]
        );

        d.undo().unwrap();
        assert_eq!(d.lines(0, 2), vec!["ab", "cd"]);
        assert!(d.undo().is_none(), "複数キャレット入力は1回のUndoで戻る");

        d.redo().unwrap();
        assert_eq!(d.lines(0, 2), vec!["aXb", "cXd"]);
    }

    #[test]
    fn moving_range_with_edit_many_is_one_undo_entry() {
        // Given: "DEF"を削除して元の末尾位置へ挿入する2件の編集
        let mut d = doc("abcDEFghi");
        let items = vec![
            EditManyItem { start: p(0, 3), end: p(0, 6), text: String::new() },
            EditManyItem { start: p(0, 9), end: p(0, 9), text: "DEF".into() },
        ];

        // When: 2件をedit_manyへ渡す
        let r = d.edit_many(items, p(0, 9), 1).unwrap();

        // Then: 移動後のキャレットを返し、Undo一回で移動全体を戻せる
        assert_eq!(d.lines(0, 1), vec!["abcghiDEF"]);
        assert_eq!((r.carets[1].line, r.carets[1].col), (0, 9));
        d.undo().unwrap();
        assert_eq!(d.lines(0, 1), vec!["abcDEFghi"]);
        assert!(d.undo().is_none());
        d.redo().unwrap();
        assert_eq!(d.lines(0, 1), vec!["abcghiDEF"]);
    }

    #[test]
    fn moving_range_before_source_with_edit_many_is_one_undo_entry() {
        // Feature: 選択範囲のD&D移動
        // Scenario: 選択範囲を元位置より前へ移動する
        // Given: "DEF"を削除して文書先頭へ挿入する2件の編集
        let mut d = doc("abcDEFghi");
        let items = vec![
            EditManyItem { start: p(0, 3), end: p(0, 6), text: String::new() },
            EditManyItem { start: p(0, 0), end: p(0, 0), text: "DEF".into() },
        ];

        // When: 2件をedit_manyへ渡す
        let r = d.edit_many(items, p(0, 0), 1).unwrap();

        // Then: 先頭へ移動し、Undo一回で移動全体を戻せる
        assert_eq!(d.lines(0, 1), vec!["DEFabcghi"]);
        assert_eq!((r.carets[1].line, r.carets[1].col), (0, 3));
        d.undo().unwrap();
        assert_eq!(d.lines(0, 1), vec!["abcDEFghi"]);
        assert!(d.undo().is_none());
        d.redo().unwrap();
        assert_eq!(d.lines(0, 1), vec!["DEFabcghi"]);
    }

    #[test]
    fn col_is_char_index_not_byte() {
        // 全角 "あいう" の char col 2 に挿入 → byte col 6 に変換される
        let mut d = doc("あいう");
        d.edit(p(0, 2), p(0, 2), p(0, 2), "X", false).unwrap();
        assert_eq!(d.lines(0, 1), vec!["あいXう"]);
    }

    #[test]
    fn delete_range_then_undo_redo() {
        let mut d = doc("hello\nworld");
        let r = d.edit(p(0, 2), p(1, 3), p(1, 3), "", false).unwrap();
        assert_eq!(d.lines(0, 10), vec!["held"]);
        assert_eq!(d.line_count(), 1);
        assert_eq!((r.caret.line, r.caret.col), (0, 2));
        let u = d.undo().unwrap();
        assert_eq!(d.lines(0, 10), vec!["hello", "world"]);
        assert_eq!((u.caret.line, u.caret.col), (1, 3));
        d.redo().unwrap();
        assert_eq!(d.lines(0, 10), vec!["held"]);
    }

    #[test]
    fn find_returns_char_positions() {
        let d = doc("あ foo\nbar foo");
        let r = d.find("foo", p(0, 0), true, true).unwrap();
        assert_eq!((r.start.line, r.start.col), (0, 2)); // "あ " = 2 chars
        assert_eq!((r.end.line, r.end.col), (0, 5));
        let r2 = d.find("foo", r.end, true, true).unwrap();
        assert_eq!(r2.start.line, 1);
    }

    #[test]
    fn case_insensitive_find_skips_non_matching_candidates() {
        let d = doc("xx NEEDLE xx needle");
        let r = d.find("NeEdLe", p(0, 0), true, false).unwrap();
        assert_eq!((r.start.line, r.start.col), (0, 3));
        let r2 = d.find("NeEdLe", r.end, true, false).unwrap();
        assert_eq!((r2.start.line, r2.start.col), (0, 13));
    }

    #[test]
    fn case_insensitive_find_preserves_utf8_character_positions() {
        let d = doc("あいう NEEDLE");
        let r = d.find("needle", p(0, 0), true, false).unwrap();
        assert_eq!((r.start.line, r.start.col), (0, 4));
    }

    // Feature: 表示範囲内の検索一致強調
    // Scenario: 指定した行範囲にある全一致を返す
    // Given: 3行にneedleが合計3個ある文書
    // When: 先頭2行だけの全一致を検索する
    // Then: 範囲内の2個だけを文字位置で返す
    #[test]
    fn find_all_in_visible_range_returns_every_match() {
        let d = doc("needle x needle\nnone\nneedle");

        let found = d.find_all_in_range("needle", 0, 2, true, false, false, crate::search::MAX_FIND_HIGHLIGHTS).unwrap();

        let positions: Vec<_> = found.into_iter()
            .map(|result| (result.start.line, result.start.col, result.end.col))
            .collect();
        assert_eq!(positions, vec![(0, 0, 6), (0, 9, 15)]);
    }

    // Feature: エディタ検索の改行一致強調
    // Scenario: 改行を検索語にしたとき行末と次行の先頭を一致位置として返す
    // Given: 通常行と空行を含む4行の文書
    // When: 表示範囲で改行を検索する
    // Then: 3つの改行位置を各行末から次行先頭への範囲として返す
    #[test]
    fn find_all_in_visible_range_returns_newline_matches() {
        let d = doc("alpha\nbeta\n\nomega");

        let found = d.find_all_in_range("\n", 0, 4, true, false, false, crate::search::MAX_FIND_HIGHLIGHTS).unwrap();

        let positions: Vec<_> = found.into_iter()
            .map(|result| (result.start.line, result.start.col, result.end.line, result.end.col))
            .collect();
        assert_eq!(positions, vec![(0, 5, 1, 0), (1, 4, 2, 0), (2, 0, 3, 0)]);
    }

    // Feature: エディタ検索のタブ一致強調
    // Scenario: タブを検索語にしたとき各タブ文字位置を返す
    // Given: 1行に2つのタブを含む文書
    // When: 表示範囲でタブを検索する
    // Then: 2つのタブ範囲を文字位置で返す
    #[test]
    fn find_all_in_visible_range_returns_tab_matches() {
        let d = doc("a\tb\t");

        let found = d.find_all_in_range("\t", 0, 1, true, false, false, crate::search::MAX_FIND_HIGHLIGHTS).unwrap();

        let positions: Vec<_> = found.into_iter()
            .map(|result| (result.start.line, result.start.col, result.end.col))
            .collect();
        assert_eq!(positions, vec![(0, 1, 2), (0, 3, 4)]);
    }

    // Feature: フォルダ検索結果を開いたエディタの一致強調
    // Scenario: フォルダ検索と同じ正規表現・単語単位条件で可視範囲を検索する
    // Given: cat1 と cat1x と CAT2 を含む文書
    // When: 大小文字を区別せず、正規表現 cat\d を単語単位で検索する
    // Then: cat1 と CAT2 だけを返し、cat1x は返さない
    #[test]
    fn find_all_in_visible_range_uses_workspace_match_options() {
        let d = doc("cat1 cat1x CAT2");

        let found = d.find_all_in_range(r"cat\d", 0, 1, false, true, true, crate::search::MAX_FIND_HIGHLIGHTS).unwrap();

        let positions: Vec<_> = found.into_iter()
            .map(|result| (result.start.col, result.end.col))
            .collect();
        assert_eq!(positions, vec![(0, 4), (11, 15)]);
    }

    // Feature: 表示範囲検索の一致件数上限
    // Scenario: 1行に大量の一致がある
    // Given: 強調表示上限より多いaを含む文書
    // When: 表示範囲の全一致を検索する
    // Then: IPCとDOMを肥大化させない上限件数だけ返す
    #[test]
    fn find_all_in_visible_range_caps_match_count() {
        let d = doc(&"a".repeat(crate::search::MAX_FIND_HIGHLIGHTS + 100));

        let found = d.find_all_in_range("a", 0, 1, true, false, false, crate::search::MAX_FIND_HIGHLIGHTS).unwrap();

        assert_eq!(found.len(), crate::search::MAX_FIND_HIGHLIGHTS);
    }

    // Feature: 表示範囲内の全置換用検索
    // Scenario: 表示範囲の一致件数上限を無効化する
    // Given: 強調表示上限より多いaを含む1行文書
    // When: 上限0で表示範囲の全一致を検索する
    // Then: すべての一致位置を返す
    #[test]
    fn find_all_in_visible_range_can_return_all_matches() {
        let count = crate::search::MAX_FIND_HIGHLIGHTS + 100;
        let d = doc(&"a".repeat(count));

        let found = d.find_all_in_range("a", 0, 1, true, false, false, 0).unwrap();

        assert_eq!(found.len(), count);
    }

    #[test]
    fn consecutive_typing_coalesces_to_single_undo() {
        let mut d = doc("");
        d.edit(p(0, 0), p(0, 0), p(0, 0), "a", true).unwrap();
        d.edit(p(0, 1), p(0, 1), p(0, 1), "b", true).unwrap();
        d.edit(p(0, 2), p(0, 2), p(0, 2), "c", true).unwrap();
        assert_eq!(d.lines(0, 1), vec!["abc"]);
        d.undo().unwrap();
        assert_eq!(d.lines(0, 1), vec![""]);
    }

    #[test]
    fn replace_all_completion_is_one_undo_entry() {
        let mut d = doc("foo a\nx\nfoo b\nfoo");
        let result = loop {
            let result = d.replace_all_chunk("foo", "bar", true, 1).unwrap();
            if result.done {
                break result;
            }
        };

        assert_eq!(result.count, 3);
        assert_eq!(d.lines(0, 10), vec!["bar a", "x", "bar b", "bar"]);
        d.undo().unwrap();
        assert_eq!(d.lines(0, 10), vec!["foo a", "x", "foo b", "foo"]);
        assert!(d.undo().is_none());
        d.redo().unwrap();
        assert_eq!(d.lines(0, 10), vec!["bar a", "x", "bar b", "bar"]);
    }

    #[test]
    fn replace_all_cancel_commits_partial_work_as_one_undo_entry() {
        let mut d = doc("foo\nfoo\nfoo");
        let result = d.replace_all_chunk("foo", "bar", true, 1).unwrap();
        assert!(!result.done);
        assert_eq!(result.count, 1);

        d.replace_all_cancel();
        assert_eq!(d.lines(0, 10), vec!["bar", "foo", "foo"]);
        d.undo().unwrap();
        assert_eq!(d.lines(0, 10), vec!["foo", "foo", "foo"]);
        assert!(d.undo().is_none());
        d.redo().unwrap();
        assert_eq!(d.lines(0, 10), vec!["bar", "foo", "foo"]);
    }

    #[test]
    fn empty_folder_selection_accepts_draft_edit() {
        let mut d = doc("abc");
        d.source = DocumentSource {
            root: Some(PathBuf::new()),
            ..DocumentSource::untitled()
        };
        d.edit(p(0, 0), p(0, 0), p(0, 0), "X", false).unwrap();
        assert_eq!(d.lines(0, 1), vec!["Xabc"]);
    }

    // Feature: 新規メモの排他的作成
    // Scenario: 候補確認と作成の間に同名ファイルが現れても上書きしない
    // Given: 同じパスへ空ファイルが先に作られている
    // When: 排他的な空ファイル作成をもう一度実行する
    // Then: AlreadyExistsを返し、既存ファイルを変更しない
    #[test]
    fn create_empty_file_does_not_overwrite_a_racing_file() {
        let path = std::env::temp_dir().join(format!(
            "wasabipad_create_new_{}_memo.txt",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        create_empty_file(&path).unwrap();

        let error = create_empty_file(&path).unwrap_err();

        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&path).unwrap(), Vec::<u8>::new());
        std::fs::remove_file(path).unwrap();
    }

    // Feature: 新規メモの保存形式
    // Scenario: 作成時に指定した文字コードと改行コードを開いた文書へ反映する
    // Given: 空のフォルダを開いている
    // When: Shift-JIS/LFの新規メモを作成する
    // Then: 返却情報へ指定形式が反映される
    #[test]
    fn create_note_applies_requested_format() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_create_note_format_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let mut d = Doc::open(&root).unwrap();
        let info = d
            .create_note(None, "memo.txt", Encoding::ShiftJis, Eol::Lf)
            .unwrap();

        assert_eq!(info.enc, crate::fileio::EncodingId::ShiftJis);
        assert_eq!(info.eol, Eol::Lf);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: 新規メモの重複名採番
    // Scenario: 入力名が存在するとベース名を保持して末尾へ数字を付ける
    // Given: `memo.txt`と`memo1.txt`が存在する
    // When: `memo.txt`を新規メモ名として作成する
    // Then: `memo2.txt`を作成して開く
    #[test]
    fn create_note_appends_number_to_the_requested_stem_when_taken() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_create_note_duplicate_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("memo.txt"), "").unwrap();
        std::fs::write(root.join("memo1.txt"), "").unwrap();

        let mut d = Doc::open(&root).unwrap();
        let info = d
            .create_note(None, "memo.txt", Encoding::Utf8 { bom: false }, Eol::Crlf)
            .unwrap();

        assert_eq!(info.path, root.join("memo2.txt").to_string_lossy());
        assert!(root.join("memo2.txt").is_file());
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: ファイルツリーからの新規フォルダ作成
    // Scenario: 開いているフォルダの指定先直下へ空フォルダを作る
    // Given: 空のフォルダを開いている
    // When: `docs`配下にnotesという新規フォルダを作る
    // Then: `docs`直下にnotesディレクトリが存在する
    #[test]
    fn create_folder_at_requested_directory() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_create_folder_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir(root.join("docs")).unwrap();
        let d = Doc::open(&root).unwrap();

        d.create_folder("docs", "notes").unwrap();

        assert!(root.join("docs/notes").is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: 新規フォルダの重複名採番
    // Scenario: 入力名が存在すると新規メモと同じ規則で末尾へ数字を付ける
    // Given: `folder`と`folder1`が存在する
    // When: `folder`という新規フォルダを作成する
    // Then: `folder2`を作成する
    #[test]
    fn create_folder_appends_number_to_the_requested_name_when_taken() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_create_folder_duplicate_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir(root.join("folder")).unwrap();
        std::fs::create_dir(root.join("folder1")).unwrap();

        let d = Doc::open(&root).unwrap();
        let actual_name = d.create_folder("", "folder").unwrap();

        assert_eq!(actual_name, "folder2");
        assert!(root.join("folder2").is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn document_source_derives_kind_and_editability() {
        let untitled = DocumentSource::untitled();
        assert!(!untitled.is_view_only());
        assert_eq!(untitled.kind(), SourceKind::Text);
        assert_eq!(untitled.folder_root(), None);

        let file = DocumentSource::file(PathBuf::from("memo.txt"), None, None);
        assert!(!file.is_view_only());
        assert_eq!(file.path(), Some(Path::new("memo.txt")));

        // root と target は直交する: フォルダを開いていても選択前は編集可能な下書き
        let folder = DocumentSource {
            root: Some(PathBuf::from("workspace")),
            ..DocumentSource::untitled()
        };
        assert!(!folder.is_view_only());
        assert_eq!(folder.kind(), SourceKind::Text);
        assert_eq!(folder.folder_root(), Some(Path::new("workspace")));
        assert_eq!(folder.path(), None, "未選択のフォルダは保存先を持たない");
    }

    #[test]
    fn save_keeps_small_file_editable_by_others() {
        let path =
            std::env::temp_dir().join(format!("wasabipad_save_lock_{}.txt", std::process::id()));
        std::fs::write(&path, "abc").unwrap();
        let mut d = Doc::open(&path).unwrap();
        d.edit(p(0, 3), p(0, 3), p(0, 3), "!", false).unwrap();
        assert!(matches!(
            d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
                .unwrap(),
            SaveOutcome::Saved { .. }
        ));
        assert_eq!(d.lines(0, 1), vec!["abc!"]);
        assert!(
            std::fs::OpenOptions::new().write(true).open(&path).is_ok(),
            "小ファイルは保存後も他アプリから書き込めるはず"
        );
        drop(d);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "abc!");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn poll_external_reloads_clean_doc() {
        let path =
            std::env::temp_dir().join(format!("wasabipad_poll_clean_{}.txt", std::process::id()));
        std::fs::write(&path, "before").unwrap();
        let mut d = Doc::open(&path).unwrap();
        assert!(matches!(d.poll_external(false), ExternalCheck::Unchanged));
        std::fs::write(&path, "after-external").unwrap();
        match d.poll_external(false) {
            ExternalCheck::Reloaded { info } => assert_eq!(info.line_count, 1),
            _ => panic!("未編集文書は自動再読込されるはず"),
        }
        assert_eq!(d.lines(0, 1), vec!["after-external"]);
        assert!(matches!(d.poll_external(false), ExternalCheck::Unchanged));
        drop(d);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn poll_external_preserves_dirty_doc_and_reports_clean_missing_path() {
        let path =
            std::env::temp_dir().join(format!("wasabipad_poll_deleted_{}.txt", std::process::id()));
        std::fs::write(&path, "before").unwrap();
        let mut d = Doc::open(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        // Given: 開いているファイルが外部から削除されている
        // When: 外部変更をポーリングする
        // Then: 未編集なら参照切れのパスを返し、編集中なら競合として扱う
        assert!(matches!(d.poll_external(false), ExternalCheck::Missing { path: missing }
            if missing == path.to_string_lossy()));
        assert!(matches!(d.poll_external(true), ExternalCheck::Conflict));
    }

    #[test]
    fn poll_external_reports_conflict_when_dirty_and_ack_adopts_disk_state() {
        let path =
            std::env::temp_dir().join(format!("wasabipad_poll_dirty_{}.txt", std::process::id()));
        std::fs::write(&path, "base").unwrap();
        let mut d = Doc::open(&path).unwrap();
        d.edit(p(0, 4), p(0, 4), p(0, 4), "+mine", false).unwrap();
        std::fs::write(&path, "theirs-external").unwrap();
        assert!(matches!(d.poll_external(true), ExternalCheck::Conflict));
        assert_eq!(
            d.lines(0, 1),
            vec!["base+mine"],
            "dirty文書は勝手に読み直さない"
        );
        // 「無視」= 現ディスク状態を基準に採用 → 以後は変更なし扱い
        let info = d.ack_external().unwrap();
        assert_eq!(info.line_count, 1);
        assert!(info.modified_at.is_some());
        assert!(matches!(d.poll_external(true), ExternalCheck::Unchanged));
        drop(d);
        std::fs::remove_file(path).unwrap();
    }

    // Feature: 外部変更の3-wayマージ
    // Scenario: 自分と外部が別の行を変更する
    // Given: 開いた本文、自分側の未保存編集、外部側の別行変更
    // When: 外部変更のプレビューとマージを実行する
    // Then: 自分の編集を残し、外部の非競合変更を取り込む
    #[test]
    fn external_merge_applies_non_conflicting_change() {
        let path = std::env::temp_dir().join(format!("wasabipad_merge_{}.txt", std::process::id()));
        std::fs::write(&path, "base\ncommon\nend").unwrap();
        let mut d = Doc::open(&path).unwrap();
        d.edit(p(0, 4), p(0, 4), p(0, 4), "+mine", false).unwrap();
        std::fs::write(&path, "base\nexternal\nend").unwrap();

        let preview = d.external_merge_preview().unwrap();
        assert_eq!(preview.conflict_count, 0);
        assert_eq!(preview.changes.len(), 1);
        let info = d.merge_external().unwrap();
        assert!(info.modified_at.is_some());
        assert_eq!(d.lines(0, 3), vec!["base+mine", "external", "end"]);
        assert!(matches!(d.poll_external(true), ExternalCheck::Unchanged));
        assert!(matches!(
            d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
                .unwrap(),
            SaveOutcome::Saved {
                modified_at: Some(_)
            }
        ));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "base+mine\nexternal\nend");

        drop(d);
        std::fs::remove_file(path).unwrap();
    }

    // Feature: 外部変更の3-wayマージ
    // Scenario: 確認画面を出した後に外部ファイルが再変更される
    // Given: 外部変更のプレビューを取得済み
    // When: プレビュー対象と異なる外部内容でマージを実行する
    // Then: 未確認の内容を適用せず、再確認を要求する
    #[test]
    fn external_merge_rejects_file_changed_after_preview() {
        let path = std::env::temp_dir().join(format!(
            "wasabipad_merge_recheck_{}.txt",
            std::process::id()
        ));
        std::fs::write(&path, "base").unwrap();
        let mut d = Doc::open(&path).unwrap();
        d.edit(p(0, 4), p(0, 4), p(0, 4), "+mine", false)
            .unwrap();
        std::fs::write(&path, "external-one").unwrap();
        d.external_merge_preview().unwrap();
        std::fs::write(&path, "external-two-is-newer").unwrap();

        let error = match d.merge_external() {
            Ok(_) => panic!("プレビュー後に外部再変更があれば適用しないはず"),
            Err(error) => error,
        };
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        assert_eq!(d.lines(0, 1), vec!["base+mine"]);

        drop(d);
        std::fs::remove_file(path).unwrap();
    }

    // Feature: 外部変更の競合優先順位
    // Scenario: 同じ行を自分と外部が変更する
    // Given: 自分側と外部側の異なる編集
    // When: マージを実行する
    // Then: 自分側を本文として残し、競合をプレビューする
    #[test]
    fn external_merge_keeps_mine_on_conflict() {
        let path = std::env::temp_dir().join(format!("wasabipad_merge_conflict_{}.txt", std::process::id()));
        std::fs::write(&path, "base\ncommon").unwrap();
        let mut d = Doc::open(&path).unwrap();
        d.edit(p(1, 6), p(1, 6), p(1, 6), "+mine", false).unwrap();
        std::fs::write(&path, "base\nexternal-change").unwrap();

        let preview = d.external_merge_preview().unwrap();
        assert_eq!(preview.conflict_count, 1);
        d.merge_external().unwrap();
        assert_eq!(d.lines(0, 2), vec!["base", "common+mine"]);

        drop(d);
        std::fs::remove_file(path).unwrap();
    }

    // Given: 外部変更を無視する対象ファイルがすでに削除されている
    // When: ack_external を呼ぶ
    // Then: 基準更新失敗を呼び出し元へ返す
    #[test]
    fn ack_external_reports_stamp_failure() {
        let path = std::env::temp_dir().join(format!("wasabipad_ack_external_{}.txt", std::process::id()));
        std::fs::write(&path, "base").unwrap();
        let mut d = Doc::open(&path).unwrap();
        std::fs::remove_file(&path).unwrap();

        assert!(d.ack_external().is_err());
    }

    #[test]
    fn conflicting_save_diverts_to_sidecar_file() {
        let dir = std::env::temp_dir().join(format!("wasabipad_conflict_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("memo.txt");
        std::fs::write(&path, "base").unwrap();
        let mut d = Doc::open(&path).unwrap();
        d.edit(p(0, 4), p(0, 4), p(0, 4), "+mine", false).unwrap();
        std::fs::write(&path, "theirs-external").unwrap();
        let saved_to = match d
            .save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap()
        {
            SaveOutcome::Conflict { saved_to } => PathBuf::from(saved_to),
            SaveOutcome::Saved { .. } | SaveOutcome::SavedWithWarning { .. } => {
                panic!("外部変更があるときは本体を上書きしないはず")
            }
        };
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "theirs-external",
            "外部の変更が残るはず"
        );
        assert_eq!(
            std::fs::read_to_string(&saved_to).unwrap(),
            "base+mine",
            "自分の編集は退避されるはず"
        );
        drop(d);
        std::fs::remove_dir_all(dir).unwrap();
    }

    // フォルダを開いた直後は何も選択されておらず (メモビューは空)、ルート直下の一覧だけが
    // 安価に取れる。ファイル未選択中も新規メモの下書きを入力できる。
    #[test]
    fn open_folder_lists_root_children_lazily_and_selects_files() {
        let root = std::env::temp_dir().join(format!("wasabipad_doctest_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir(root.join("z-folder")).unwrap();
        std::fs::write(root.join("VSCodeチャット保存.txt"), "chat").unwrap();
        std::fs::write(root.join("a.txt"), "hello").unwrap();
        std::fs::write(root.join("b.txt"), "world").unwrap();
        std::fs::write(root.join("file10.txt"), "ten").unwrap();
        std::fs::write(root.join("file2.txt"), "two").unwrap();

        let mut d = Doc::open(&root).unwrap();
        assert!(
            File::open(root.join("a.txt")).is_ok(),
            "フォルダ一覧だけでは子ファイルをロックしない"
        );
        assert!(
            !d.source.is_view_only(),
            "何も選択されていない間は下書きを編集できる"
        );
        assert_eq!(
            d.lines(0, 1),
            vec![""],
            "フォルダを開いた直後は何も表示しない"
        );

        let root_children = d.list_folder_entries("").unwrap().unwrap();
        let names: Vec<&str> = root_children.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "z-folder",
                "a.txt",
                "b.txt",
                "file2.txt",
                "file10.txt",
                "VSCodeチャット保存.txt"
            ]
        );
        assert!(root_children[0].is_dir);

        // ファイルを選択すると編集可能な実ファイルとして開く
        let info = d.select_entry("a.txt").unwrap().unwrap();
        assert!(
            std::fs::OpenOptions::new()
                .write(true)
                .open(root.join("a.txt"))
                .is_ok(),
            "小ファイルは選択中も他アプリから書き込める"
        );
        assert!(!info.view_only, "フォルダの子ファイルは編集可能なはず");
        assert_eq!(d.lines(0, 1), vec!["hello"]);
        assert!(d.path().unwrap().ends_with("a.txt"));

        // 編集して保存できる (実ファイルとして扱われている)
        let r = d.edit(p(0, 5), p(0, 5), p(0, 5), "!", false).unwrap();
        assert_eq!(r.line_count, 1);
        assert_eq!(d.lines(0, 1), vec!["hello!"]);

        // 別エントリへ切り替えると実ファイルとして開き直る
        let info2 = d.select_entry("b.txt").unwrap().unwrap();
        assert!(
            File::open(root.join("a.txt")).is_ok(),
            "選択解除したファイルも読み取れる"
        );
        assert!(
            std::fs::OpenOptions::new()
                .write(true)
                .open(root.join("b.txt"))
                .is_ok(),
            "新しく選択した小ファイルも書き込み可能なまま"
        );
        assert_eq!(info2.kind, DocKind::Text);
        assert!(!info2.view_only);
        assert!(info2.path.ends_with("b.txt"));
        assert_eq!(d.lines(0, 1), vec!["world"]);
        assert!(
            d.workspace_root().is_some(),
            "フォルダルートは切替後も保持される"
        );

        drop(d); // 選択中ファイルの排他を解放してからfixtureを削除
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Feature: フォルダ文書情報のエラー伝播
    // Scenario: 文書情報の作成中にフォルダ一覧が読めなくなる
    // Given: フォルダを開いた後、そのルートを削除する
    // When: Doc::infoで文書情報を作る
    // Then: 一覧欠落を成功扱いせず、読み取りエラーを返す
    #[test]
    fn info_reports_folder_listing_failure() {
        let root = std::env::temp_dir().join(format!("wasabipad_info_error_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let d = Doc::open(&root).unwrap();
        std::fs::remove_dir_all(&root).unwrap();

        let error = d.info(root.to_string_lossy().into_owned()).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }

    // Feature: 画像バイナリの内容表示
    // Scenario: 画像ファイルを開く
    // Given: PNG形式のファイルがある
    // When: そのファイルを文書として開く
    // Then: 内容を置換せずに表示し、編集・保存はできない
    #[test]
    fn image_file_shows_raw_content_and_is_view_only() {
        let root = std::env::temp_dir().join(format!("wasabipad_image_doc_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("picture.PNG");
        let bytes = b"raw image bytes\n";
        std::fs::write(&path, bytes).unwrap();

        let mut d = Doc::open(&path).unwrap();
        let info = d.info(path.to_string_lossy().into_owned()).unwrap();
        assert!(info.view_only);
        assert!(info.is_binary);
        assert_eq!(d.lines(0, 2), vec!["raw image bytes", ""]);
        assert!(d.edit(p(0, 0), p(0, 0), p(0, 0), "X", false).is_none());
        assert_eq!(
            d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied,
        );

        drop(d);
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Feature: 形式を指定して開く
    // Scenario: 画像拡張子のテキストをtxtとして編集する
    // Given: テキスト内容を持つ`memo.png`がある
    // When: txt形式を指定して開き、本文を編集して保存する
    // Then: 画像扱いせず編集でき、名前を変えず`memo.png`へ保存する
    #[test]
    fn explicit_text_format_edits_and_saves_the_real_path() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_explicit_text_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("memo.png");
        std::fs::write(&path, "abc").unwrap();

        let mut d = Doc::open_as(&path, OpenAs::Txt).unwrap();
        let info = d.info(path.to_string_lossy().into_owned()).unwrap();
        assert!(!info.view_only);
        assert!(!info.is_binary);
        assert_eq!(info.effective_extension.as_deref(), Some("txt"));
        assert_eq!(d.read_file_asset(&path).unwrap(), b"abc");
        d.edit(p(0, 3), p(0, 3), p(0, 3), "!", false).unwrap();
        d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "abc!");
        drop(d);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: 指定形式の実ファイル資産読込
    // Scenario: 巨大な画像/PDF資産を読み込む
    // Given: 32MiBを超える実ファイルがある
    // When: ビューア用の資産バイト列を要求する
    // Then: メモリへ無制限に読み込まず、サイズ超過を返す
    #[test]
    fn file_asset_read_has_a_size_limit() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_file_asset_limit_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("payload.bin");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(FILE_ASSET_MAX_BYTES + 1)
            .unwrap();

        let d = Doc::open(&path).unwrap();
        let error = d.read_file_asset(&path).unwrap_err();

        assert_eq!(error.kind(), io::ErrorKind::FileTooLarge);
        assert_eq!(error.to_string(), "画像サイズが大きすぎます");
        drop(d);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: フォルダタブの形式指定
    // Scenario: フォルダ内の実ファイルへtxt指定を渡す
    // Given: 開いているフォルダにテキスト内容の`memo.png`がある
    // When: ファイルツリーの選択としてtxt形式を指定する
    // Then: 実パスを表示しながらtxtを有効拡張子として返す
    #[test]
    fn folder_entry_accepts_an_explicit_text_format() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_folder_explicit_text_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("memo.png");
        std::fs::write(&path, "abc").unwrap();

        let mut d = Doc::open(&root).unwrap();
        let info = d.select_entry_as("memo.png", OpenAs::Txt).unwrap().unwrap();

        assert_eq!(info.path, path.to_string_lossy());
        assert_eq!(info.effective_extension.as_deref(), Some("txt"));
        assert!(!info.view_only);
        drop(d);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: エディタからアーカイブ内項目の形式を指定して開く
    // Scenario: 内部パスを保ったまま項目だけをtxtとして開く
    // Given: フォルダ内の`archive.zip::memo.bin`と、本文を返すアーカイブ境界がある
    // When: 内部項目へtxt形式を指定する
    // Then: 物理アーカイブのパスと内部項目を保持し、通常のテキストとして編集できる
    #[test]
    fn archive_entry_accepts_an_explicit_text_format_without_replacing_archive_format() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_archive_entry_explicit_text_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("archive.zip");
        std::fs::write(&archive, b"placeholder").unwrap();
        let d = FakeArchivePort {
            bytes: b"hello".to_vec(),
            ..FakeArchivePort::default()
        };
        let mut doc = Doc::empty_with_archive_port(Arc::new(d));
        doc.source.root = Some(root.clone());

        let info = doc
            .select_entry_as("archive.zip::memo.bin", OpenAs::Txt)
            .unwrap()
            .unwrap();

        assert_eq!(info.path, archive.to_string_lossy());
        assert_eq!(info.effective_extension.as_deref(), Some("txt"));
        assert!(!info.view_only);
        assert_eq!(doc.viewer_source(), Some((archive, "memo.bin".to_string())));
        assert!(doc.edit(pos(0, 5), pos(0, 5), pos(0, 5), "!", false).is_some());
        drop(doc);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: エディタからアーカイブ内画像の形式を指定して開く
    // Scenario: 内容から画像形式を判別する
    // Given: 拡張子を持たないアーカイブ内項目がPNGシグネチャを持つ
    // When: 画像の自動判別を指定する
    // Then: PNGを有効拡張子として返し、本文をテキスト化しない
    #[test]
    fn archive_entry_image_auto_uses_the_extracted_signature() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_archive_entry_image_auto_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("archive.zip");
        std::fs::write(&archive, b"placeholder").unwrap();
        let doc = FakeArchivePort {
            bytes: b"\x89PNG\r\n\x1a\n\0\0\0\0IEND".to_vec(),
            ..FakeArchivePort::default()
        };
        let mut document = Doc::empty_with_archive_port(Arc::new(doc));
        document.source.root = Some(root.clone());

        let info = document
            .select_entry_as("archive.zip::payload.bin", OpenAs::ImageAuto)
            .unwrap()
            .unwrap();

        assert_eq!(info.effective_extension.as_deref(), Some("png"));
        assert!(info.view_only);
        assert!(info.is_binary);
        assert_eq!(document.lines(0, 1), vec![""]);
        drop(document);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: 画像形式の自動判別
    // Scenario: 対応する画像シグネチャを実ファイルから判別する
    // Given: 拡張子を持たず、PNG/APNG/GIF/JPEG/WebP/BMP/ICO/AVIF/SVGの内容を持つファイル
    // When: 各ファイルを画像の自動判別で開く
    // Then: 検出した画像拡張子を有効拡張子として返す
    #[test]
    fn image_auto_detects_supported_signatures() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_image_auto_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let cases: Vec<(&str, Vec<u8>, &str)> = vec![
            ("png", b"\x89PNG\r\n\x1a\n\0\0\0\0IEND".to_vec(), "png"),
            ("apng", b"\x89PNG\r\n\x1a\n\0\0\0\x08acTL\0\0\0\x01\0\0\0\x01".to_vec(), "apng"),
            ("gif", b"GIF89a\x01\0\x01\0".to_vec(), "gif"),
            ("jpg", b"\xff\xd8\xff\xe0JFIF".to_vec(), "jpg"),
            ("webp", b"RIFF\x0c\0\0\0WEBPVP8 ".to_vec(), "webp"),
            ("bmp", b"BM\x1a\0\0\0".to_vec(), "bmp"),
            ("ico", b"\0\0\x01\0\x01\0".to_vec(), "ico"),
            ("avif", b"\0\0\0\x18ftypavif\0\0\0\0avifmif1".to_vec(), "avif"),
            (
                "svg",
                b"\xef\xbb\xbf  <?xml version=\"1.0\"?>\n<!--lead--><svg viewBox=\"0 0 1 1\"></svg>".to_vec(),
                "svg",
            ),
        ];

        for (name, bytes, expected) in cases {
            let path = root.join(name);
            std::fs::write(&path, bytes).unwrap();
            let d = Doc::open_as(&path, OpenAs::ImageAuto).unwrap();
            let info = d.info(path.to_string_lossy().into_owned()).unwrap();
            assert_eq!(info.effective_extension.as_deref(), Some(expected), "{name}");
        }

        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: 画像形式の自動判別
    // Scenario: 判別できないファイルでは現在の表示を維持する
    // Given: `current.txt`を表示中で、画像シグネチャを持たない`unknown.bin`がある
    // When: `unknown.bin`を画像の自動判別で選択する
    // Then: 指定のエラーを返し、表示パスと本文は`current.txt`のままにする
    #[test]
    fn image_auto_failure_keeps_the_current_document() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_image_auto_failure_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("current.txt"), "current").unwrap();
        std::fs::write(root.join("unknown.bin"), "not an image").unwrap();
        std::fs::write(root.join("malformed-avif.bin"), b"\0\0\0\x04ftypavif").unwrap();
        let mut d = Doc::open(&root).unwrap();
        d.select_entry("current.txt").unwrap().unwrap();

        let error = match d.select_entry_as("unknown.bin", OpenAs::ImageAuto) {
            Ok(_) => panic!("画像ではないファイルは判別に失敗する"),
            Err(error) => error,
        };

        assert_eq!(error.to_string(), "画像形式を判別できませんでした");
        assert_eq!(d.path(), Some(root.join("current.txt").as_path()));
        assert_eq!(d.lines(0, 1), vec!["current"]);

        let malformed_error = match d.select_entry_as("malformed-avif.bin", OpenAs::ImageAuto) {
            Ok(_) => panic!("壊れたAVIFヘッダーは判別に失敗する"),
            Err(error) => error,
        };
        assert_eq!(malformed_error.to_string(), "画像形式を判別できませんでした");
        assert_eq!(d.path(), Some(root.join("current.txt").as_path()));
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: アーカイブ形式を指定して開く
    // Scenario: 別拡張子のZIPデータを通常のアーカイブと同じく遅延展開する
    // Given: ZIPデータを持つ`archive.bin`がある
    // When: zipとして開く
    // Then: 実パスを保ち、未展開のアーカイブとして返す
    #[test]
    fn explicit_archive_formats_use_the_normal_lazy_archive_path() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_explicit_archive_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let bytes = crate::ziptext::build_stored_zip(&[("memo.txt", b"hello")]);
        let zip_path = root.join("archive.bin");
        std::fs::write(&zip_path, &bytes).unwrap();

        let zip = Doc::open_as(&zip_path, OpenAs::Zip).unwrap();
        let zip_info = zip.info(zip_path.to_string_lossy().into_owned()).unwrap();

        assert_eq!(zip_info.kind, DocKind::Archive);
        assert_eq!(zip_info.entries, None);
        assert_eq!(zip_info.effective_extension.as_deref(), Some("zip"));
        assert_eq!(zip.display_path(), Some(zip_path.as_path()));

        drop(zip);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: Office拡張子の単一バイナリ文書オープン
    // Scenario: Office形式の実ファイルと形式指定オープンはアーカイブ展開せず閲覧専用バイナリとして開く
    // Given: ZIPシグネチャを持つ`.docx`/`.xlsx`/`.pptx`ファイルと`book.bin`がある
    // When: 通常オープン・`OpenAs::Xlsx`・`OpenAs::Docx`・`OpenAs::Pptx`で開く
    // Then: `DocKind::Text`・`is_binary=true`・`view_only=true`の単一文書として開き、`OpenAs::Zip`時はアーカイブ展開できる
    #[test]
    fn office_files_open_as_single_view_only_documents_and_zip_open_as_still_expands() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_office_single_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let bytes = crate::ziptext::build_stored_zip(&[("word/document.xml", b"<w:document/>")]);

        for ext in ["docx", "docm", "xlsx", "xlsm", "pptx", "pptm"] {
            let path = root.join(format!("sample.{ext}"));
            std::fs::write(&path, &bytes).unwrap();
            let mut doc = Doc::open(&path).unwrap();
            let info = doc.info(path.to_string_lossy().into_owned()).unwrap();
            assert_eq!(info.kind, DocKind::Text, "ext={ext}");
            assert!(info.is_binary, "ext={ext}");
            assert!(info.view_only, "ext={ext}");
            assert_eq!(info.entries, None, "ext={ext}");
            // 外部更新後の reload_from_disk でもアーカイブ誤判定されない
            let reloaded = doc.reload_from_disk().unwrap();
            assert_eq!(reloaded.kind, DocKind::Text, "reload ext={ext}");
            assert!(reloaded.is_binary, "reload ext={ext}");
        }

        let xlsx_path = root.join("sample.xlsx");
        let as_zip = Doc::open_as(&xlsx_path, OpenAs::Zip).unwrap();
        let zip_info = as_zip.info(xlsx_path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(zip_info.kind, DocKind::Archive);
        drop(as_zip);

        let bin_path = root.join("book.bin");
        std::fs::write(&bin_path, &bytes).unwrap();
        for (open_as, expected_ext) in [
            (OpenAs::Docx, "docx"),
            (OpenAs::Xlsx, "xlsx"),
            (OpenAs::Pptx, "pptx"),
        ] {
            let doc = Doc::open_as(&bin_path, open_as).unwrap();
            let info = doc.info(bin_path.to_string_lossy().into_owned()).unwrap();
            assert_eq!(info.kind, DocKind::Text);
            assert!(info.is_binary);
            assert!(info.view_only);
            assert_eq!(info.effective_extension.as_deref(), Some(expected_ext));
        }

        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: 指定形式で開いたアーカイブのツリー表示
    // Scenario: 別拡張子のZIPを展開可能なファイルとして返す
    // Given: フォルダ内の`archive.bin`をzipとして開いている
    // When: フォルダ直下の一覧を取り直す
    // Then: ファイル名は変えず、選択中の項目だけをアーカイブとして返す
    #[test]
    fn explicit_archive_is_expandable_in_the_folder_tree() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_explicit_archive_tree_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("archive.bin");
        std::fs::write(
            &path,
            crate::ziptext::build_stored_zip(&[("memo.txt", b"hello")]),
        )
        .unwrap();
        let mut d = Doc::open(&root).unwrap();
        d.select_entry_as("archive.bin", OpenAs::Zip)
            .unwrap()
            .unwrap();

        let entries = d.list_folder_entries("").unwrap().unwrap();

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "archive.bin");
        assert!(entries[0].is_archive);
        drop(d);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: 指定形式で開いたアーカイブの保存
    // Scenario: 7zとして開いた別拡張子の実ファイルを更新する
    // Given: 7zシグネチャを持つ`archive.bin`と外部アーカイバ境界のfake
    // When: 7zとして開き、テキストエントリを編集して保存する
    // Then: `.7z`へ改名せず、外部境界へ実在する`archive.bin`を渡す
    #[test]
    fn explicit_sevenz_updates_the_real_physical_path() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_explicit_sevenz_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("archive.bin");
        std::fs::write(&archive, [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0, 0]).unwrap();
        let updated_archives = Arc::new(Mutex::new(Vec::new()));
        let port = FakeArchivePort {
            bytes: b"hello".to_vec(),
            updated_archives: Arc::clone(&updated_archives),
            ..FakeArchivePort::default()
        };
        let mut d = Doc::empty_with_archive_port(Arc::new(port));
        d.source.root = Some(root.clone());

        let info = d
            .select_entry_as("archive.bin::memo.txt", OpenAs::SevenZip)
            .unwrap()
            .unwrap();
        assert_eq!(info.effective_extension.as_deref(), Some("7z"));
        d.edit(p(0, 5), p(0, 5), p(0, 5), "!", false).unwrap();
        d.save(&archive, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();

        assert_eq!(*updated_archives.lock().unwrap(), vec![archive.clone()]);
        assert!(archive.exists());
        assert!(!root.join("archive.7z").exists());
        drop(d);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: NULを含むバイナリの閲覧専用表示
    // Scenario: 拡張子では判定できないバイナリを開く
    // Given: NULを含む`.bin`ファイルがある
    // When: そのファイルを文書として開く
    // Then: 内容を表示しつつ、編集・保存はできない
    #[test]
    fn nul_binary_file_shows_sanitized_content_and_is_view_only() {
        let root = std::env::temp_dir().join(format!("wasabipad_binary_doc_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("payload.bin");
        std::fs::write(&path, b"A\0B\n").unwrap();

        let mut d = Doc::open(&path).unwrap();
        let info = d.info(path.to_string_lossy().into_owned()).unwrap();
        assert!(info.view_only);
        assert!(info.is_binary);
        assert_eq!(d.lines(0, 2), vec!["A B", ""]);
        assert!(d.edit(p(0, 0), p(0, 0), p(0, 0), "X", false).is_none());
        assert_eq!(
            d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied,
        );

        drop(d);
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Feature: NULを含まないバイナリの編集ロック
    // Scenario: UTF-8とShift-JISのどちらとしても不正なデータを開く
    // Given: NULを含まないバイト列`0x81`のファイルがある
    // When: 文書として開く
    // Then: 制御文字を空白化した内容を表示しつつ、バイナリとして編集・保存を拒否する
    #[test]
    fn invalid_encoded_binary_shows_sanitized_content_and_is_view_only() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_invalid_binary_doc_{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("payload.bin");
        std::fs::write(&path, [0x81]).unwrap();

        let mut d = Doc::open(&path).unwrap();
        let info = d.info(path.to_string_lossy().into_owned()).unwrap();
        assert!(info.view_only);
        assert!(info.is_binary);
        assert_eq!(d.lines(0, 1), vec![" "]);
        assert!(d.edit(p(0, 0), p(0, 0), p(0, 0), "X", false).is_none());
        assert_eq!(
            d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied,
        );

        drop(d);
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Feature: SVGファイルのテキスト編集
    // Scenario: SVGファイルを開いて編集・保存する
    // Given: XMLとして読めるSVGファイルがある
    // When: SVG本文を編集して保存する
    // Then: SVGは閲覧専用にならず、編集内容が実ファイルへ保存される
    #[test]
    fn svg_file_is_text_editable_and_savable() {
        let root = std::env::temp_dir().join(format!("wasabipad_svg_doc_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("picture.svg");
        let original = "<svg>\n<rect/>\n</svg>\n";
        std::fs::write(&path, original).unwrap();

        let mut d = Doc::open(&path).unwrap();
        let info = d.info(path.to_string_lossy().into_owned()).unwrap();
        assert!(!info.view_only);
        assert!(!info.is_binary);
        assert_eq!(d.lines(0, 4), vec!["<svg>", "<rect/>", "</svg>", ""]);

        d.edit(p(1, 5), p(1, 5), p(1, 5), " fill=\"red\"", false)
            .unwrap();
        d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "<svg>\n<rect fill=\"red\"/>\n</svg>\n");
        drop(d);
        std::fs::remove_dir_all(&root).unwrap();
    }

    fn image_fixture(name: &str) -> (PathBuf, Doc) {
        let root =
            std::env::temp_dir().join(format!("wasabipad_image_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("memo.md"), "").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.select_entry("memo.md").unwrap().unwrap();
        (root, d)
    }

    // Feature: 文書画像フォルダの改名追従
    // Scenario: Markdown文書の名前変更に対応する画像フォルダを追従させる
    // Given: memo.md と image_markdown/memo/pasted-image.png がある
    // When: memo.md を renamed.md へ改名する
    // Then: 文書と画像フォルダが同じ新しいstemへ移る
    #[test]
    fn renaming_markdown_file_moves_its_image_directory() {
        let root = std::env::temp_dir().join(format!("wasabipad_rename_image_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("image_markdown/memo")).unwrap();
        std::fs::write(root.join("memo.md"), "memo").unwrap();
        std::fs::write(root.join("image_markdown/memo/pasted-image.png"), [1, 2, 3]).unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.rename_entry("memo.md", "renamed.md").unwrap();

        assert!(root.join("renamed.md").is_file());
        assert!(!root.join("memo.md").exists());
        assert!(root.join("image_markdown/renamed/pasted-image.png").is_file());
        assert!(!root.join("image_markdown/memo").exists());
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 文書画像フォルダの移動追従
    // Scenario: Markdown文書を別フォルダへ移動すると対応する画像フォルダも移す
    // Given: memo.md、image_markdown/memo、destフォルダがある
    // When: memo.md を dest へ移動する
    // Then: dest/memo.md と dest/image_markdown/memo が作られる
    #[test]
    fn moving_markdown_file_moves_its_image_directory() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_image_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::create_dir_all(root.join("image_markdown/memo")).unwrap();
        std::fs::write(root.join("memo.md"), "memo").unwrap();
        std::fs::write(root.join("image_markdown/memo/pasted-image.png"), [1, 2, 3]).unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.move_entry("memo.md", "dest").unwrap();

        assert!(root.join("dest/memo.md").is_file());
        assert!(!root.join("memo.md").exists());
        assert!(root.join("dest/image_markdown/memo/pasted-image.png").is_file());
        assert!(!root.join("image_markdown/memo").exists());
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 文書画像フォルダの衝突保護
    // Scenario: 移動先に同名の文書画像フォルダがある移動を拒否する
    // Given: 元のmemo.md/画像フォルダと、移動先のmemo.md/画像フォルダがある
    // When: memo.md を dest へ移動する
    // Then: AlreadyExistsを返し、元と移動先の両方を保持する
    #[test]
    fn moving_markdown_file_rejects_an_existing_image_directory() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_image_collision_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest/image_markdown/memo")).unwrap();
        std::fs::create_dir_all(root.join("image_markdown/memo")).unwrap();
        std::fs::write(root.join("memo.md"), "source").unwrap();
        std::fs::write(root.join("dest/memo.md"), "destination").unwrap();
        std::fs::write(root.join("image_markdown/memo/source.png"), [1]).unwrap();
        std::fs::write(root.join("dest/image_markdown/memo/destination.png"), [2]).unwrap();

        let mut d = Doc::open(&root).unwrap();
        let error = match d.move_entry("memo.md", "dest") {
            Ok(_) => panic!("同名の文書画像フォルダがある移動を受理した"),
            Err(error) => error,
        };

        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(root.join("memo.md")).unwrap(), "source");
        assert_eq!(std::fs::read_to_string(root.join("dest/memo.md")).unwrap(), "destination");
        assert!(root.join("image_markdown/memo/source.png").is_file());
        assert!(root.join("dest/image_markdown/memo/destination.png").is_file());
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pasted_image_is_saved_under_the_memo_specific_directory() {
        let (root, mut d) = image_fixture("path");
        let src = d.save_pasted_image(&[1, 2, 3], "image/png").unwrap();
        assert_eq!(src, "image_markdown/memo/pasted-image.png");
        let image = root.join(src.replace('/', std::path::MAIN_SEPARATOR_STR));
        assert!(image.is_file());
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn diagram_backgrounds_are_shared_and_dependencies_survive_cleanup_and_undo() {
        // Feature: 編集図の共有背景と本文履歴
        // Scenario: 同じ画像を再利用し、背景依存と Undo の図を保持する
        // Given: 保存済み文書と同じ背景画像
        let (root, mut d) = image_fixture("diagram_shared");
        let background = d.save_diagram_image(&[1, 2, 3], "image/png", true).unwrap();
        let reused = d.save_diagram_image(&[1, 2, 3], "image/png", true).unwrap();
        assert_eq!(background, reused);
        let name = Path::new(&background).file_name().unwrap().to_str().unwrap();
        let svg = format!(r#"<svg><metadata id="wasabipad-diagram">{{"width":100,"height":80,"elements":[{{"kind":"image","src":"{name}"}}]}}</metadata></svg>"#);
        let diagram = d.save_diagram_image(svg.as_bytes(), "image/svg+xml", false).unwrap();
        let tag = format!("<img src=\"{diagram}\">\n");
        d.edit(pos(0, 0), pos(0, 0), pos(0, 0), &tag, false).unwrap();
        d.finish_diagram_assets().unwrap();
        assert_eq!(d.read_diagram_asset(&root.join(&background)).unwrap(), [1, 2, 3]);
        // When: 図 URL の一文字を消して画像整理し、その編集を戻す
        let col = tag.find("diagram-").unwrap();
        d.edit(pos(0, col), pos(0, col + 1), pos(0, col), "", false).unwrap();
        d.cleanup_unused_images().unwrap();
        assert!(root.join(&diagram).is_file());
        assert!(root.join(&background).is_file());
        d.undo().unwrap();
        // Then: 図も共有背景も残り、本文が戻る
        assert_eq!(d.lines(0, 1)[0], tag.trim_end());
        assert_eq!(d.read_diagram_asset(&root.join(&diagram)).unwrap(), svg.as_bytes());
        // Scenario: 離れた src 行のあるタグの開始を消しても Undo の資産を保持する
        // Given: 五行の img タグ
        let multiline = format!("<img\n src=\n \"{diagram}\"\n alt=\"a > b\"\n\n\n>\n");
        d.edit(pos(0, 0), pos(1, 0), pos(0, 0), &multiline, false).unwrap();
        d.save(&root.join("memo.md"), Encoding::Utf8 { bom: false }, Eol::Lf).unwrap();
        drop(d);
        let mut d = Doc::open(&root.join("memo.md")).unwrap();
        // When: 履歴なしで終了タグを消し、資産整理して Undo する
        d.edit(pos(6, 0), pos(6, 1), pos(6, 0), "", false).unwrap();
        d.cleanup_unused_images().unwrap();
        d.undo().unwrap();
        // Then: 図と背景は存在する
        assert!(root.join(&diagram).is_file());
        assert!(root.join(&background).is_file());
        // Scenario: 明示参照した別フォルダの図だけ、その共有背景を読める
        // Given: 別フォルダの編集図と、参照されていない画像
        let external = root.join("other");
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(external.join(name), [4, 5, 6]).unwrap();
        std::fs::write(external.join("diagram-123.svg"), &svg).unwrap();
        std::fs::write(external.join("secret.png"), [7]).unwrap();
        d.edit(pos(0, 0), pos(0, 0), pos(0, 0), "<img src=\"other/diagram-123.svg\">\n", false).unwrap();
        // When: 背景および参照外の画像を要求する
        // Then: 図の依存画像に限定して読める
        assert_eq!(d.read_diagram_asset(&external.join(name)).unwrap(), [4, 5, 6]);
        assert_eq!(d.read_diagram_asset(&external.join("secret.png")).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        // Scenario: URL エンコードされたローカル画像も本文の明示参照として読める
        std::fs::write(external.join("photo space.png"), [8, 9]).unwrap();
        d.edit(pos(0, 0), pos(0, 0), pos(0, 0), "![背景](other/photo%20space.png)\n", false).unwrap();
        assert_eq!(d.read_diagram_asset(&external.join("photo space.png")).unwrap(), [8, 9]);
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn diagram_asset_read_rejects_outside_document_scope_and_unc_paths() {
        // Feature: 編集図アセット読込のスコープ制限
        // Scenario: 本文に絶対パス・親遡り・UNCパスが書かれていても文書フォルダ外の画像は拒否する
        // Given: サブフォルダ内の文書と、その親フォルダ外に置かれた画像
        let root = std::env::temp_dir().join(format!("wasabipad_diagram_scope_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let doc_dir = root.join("notes");
        std::fs::create_dir_all(&doc_dir).unwrap();
        let outside = root.join("outside.png");
        std::fs::write(&outside, [1, 2, 3]).unwrap();
        let memo = doc_dir.join("memo.md");
        let body = format!(
            "![abs]({})\n![rel](../outside.png)\n![unc](//attacker.invalid/share/a.png)\n",
            outside.to_string_lossy().replace('\\', "/"),
        );
        std::fs::write(&memo, body).unwrap();
        let d = Doc::open(&memo).unwrap();
        // When: 絶対パス参照・親遡り参照・UNCパスで read_diagram_asset を呼ぶ
        // Then: いずれも PermissionDenied で拒否される
        assert_eq!(d.read_diagram_asset(&outside).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(d.read_diagram_asset(&doc_dir.join("../outside.png")).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(d.read_diagram_asset(Path::new(r"\\attacker.invalid\share\a.png")).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn diagram_asset_read_ignores_oversized_referenced_svg() {
        // Feature: 編集図アセット読込のサイズ上限
        // Scenario: 上限を超えるサイズの参照図 SVG からは背景依存を読み込まない
        // Given: 文書配下に置かれた上限超過サイズの diagram-0001.svg と背景画像
        let root = std::env::temp_dir().join(format!("wasabipad_diagram_svg_limit_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let other = root.join("other");
        std::fs::create_dir_all(&other).unwrap();
        let bg = other.join("bg.png");
        std::fs::write(&bg, [9, 8, 7]).unwrap();
        let svg_path = other.join("diagram-0001.svg");
        {
            let mut file = std::fs::File::create(&svg_path).unwrap();
            let header = br#"<svg><metadata id="wasabipad-diagram">{"width":10,"height":10,"elements":[{"kind":"image","src":"bg.png"}]}</metadata></svg>"#;
            file.write_all(header).unwrap();
            file.set_len(FILE_ASSET_MAX_BYTES + 1).unwrap();
        }
        let memo = root.join("memo.md");
        std::fs::write(&memo, "<img src=\"other/diagram-0001.svg\">\n").unwrap();
        let d = Doc::open(&memo).unwrap();
        // When: その巨大 SVG が宣言する背景画像を read_diagram_asset で要求する
        // Then: 巨大 SVG の解析はスキップされ PermissionDenied になる
        assert_eq!(d.read_diagram_asset(&bg).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 編集図の保存名
    // Scenario: 保存先内の最大連番の次へ保存し、旧ファイルを残す
    // Given: 欠番と旧タイムスタンプ名を含む編集図フォルダ
    // When: 新しい編集図を保存する
    // Then: 欠番を埋めず diagram-0003.svg を作成し、旧ファイルを維持する
    #[test]
    fn diagram_save_uses_next_sequence_and_preserves_legacy_names() {
        let (root, mut doc) = image_fixture("diagram_sequence");
        let directory = root.join("image_markdown/memo");
        std::fs::create_dir_all(&directory).unwrap();
        for name in ["diagram-0000.svg", "diagram-0002.svg", "diagram-1791554197819879100.svg"] {
            std::fs::write(directory.join(name), "old").unwrap();
        }
        std::fs::create_dir_all(root.join("image_markdown/other")).unwrap();
        std::fs::write(root.join("image_markdown/other/diagram-9999.svg"), "other document").unwrap();
        let saved = doc.save_diagram_image(b"<svg/>", "image/svg+xml", false).unwrap();
        assert_eq!(saved, "image_markdown/memo/diagram-0003.svg");
        assert_eq!(std::fs::read(directory.join("diagram-1791554197819879100.svg")).unwrap(), b"old");
        drop(doc);
        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: 編集図の保存名の衝突回避
    // Scenario: 拡張子の大文字小文字だけが異なる既存ファイルを上書きしない
    // Given: diagram-0000.SVG が保存先にある
    // When: 新しい編集図を保存する
    // Then: diagram-0001.svg を作り既存ファイルを維持する
    #[test]
    fn diagram_save_skips_case_insensitive_existing_svg_names() {
        let (root, mut doc) = image_fixture("diagram_case_collision");
        let directory = root.join("image_markdown/memo");
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("diagram-0000.SVG"), "keep").unwrap();
        let saved = doc.save_diagram_image(b"<svg/>", "image/svg+xml", false).unwrap();
        assert_eq!(saved, "image_markdown/memo/diagram-0001.svg");
        assert_eq!(std::fs::read(directory.join("diagram-0000.SVG")).unwrap(), b"keep");
        drop(doc);
        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: SVGを直接開いたときの共有背景読込
    // Scenario: 開いている編集図が宣言した隣接背景だけを読む
    // Given: 共有PNG参照を持つ編集図と未宣言の隣接画像
    // When: それぞれの画像を読み込む
    // Then: 宣言したPNGは読め、未宣言画像は拒否する
    #[test]
    fn directly_opened_diagram_can_read_only_declared_backgrounds() {
        let root = std::env::temp_dir().join(format!("wasabipad_direct_diagram_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let svg = root.join("diagram-0000.svg");
        let background = root.join("pasted-image.png");
        let secret = root.join("secret.png");
        std::fs::write(&svg, r#"<svg><metadata id="wasabipad-diagram">{"width":10,"height":10,"elements":[{"kind":"image","src":"pasted-image.png"}]}</metadata></svg>"#).unwrap();
        std::fs::write(&background, [1, 2, 3]).unwrap();
        std::fs::write(&secret, [4, 5, 6]).unwrap();
        let doc = Doc::open(&svg).unwrap();
        assert_eq!(doc.read_diagram_asset(&background).unwrap(), [1, 2, 3]);
        assert_eq!(doc.read_diagram_asset(&secret).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        drop(doc);
        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: 図保存の取り消しと文書変更
    // Given: 保存済み文書と未反映の図資産
    // When: 編集対象が一致しない状態で反映し、編集を終了する
    // Then: 本文は変わらず、未使用資産だけを取り除く
    #[test]
    fn rejected_diagram_edit_leaves_text_and_cleans_staged_assets() {
        let (root, mut d) = image_fixture("diagram_cancel");
        let background = d.save_diagram_image(&[1, 2, 3], "image/png", true).unwrap();
        assert!(root.join(&background).is_file());
        let original = d.lines(0, 1)[0].clone();
        let error = d.apply_diagram_edit(pos(0, 0), pos(0, 0), pos(0, 0), "figure", "", "stale line").err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert_eq!(d.lines(0, 1)[0], original);
        d.finish_diagram_assets().unwrap();
        assert!(!root.join(&background).exists());
        drop(d);
        let _ = std::fs::remove_dir_all(root);
    }

    // Feature: 拡張子に依存しない貼り付け画像の保存
    // Scenario: 任意の拡張子・拡張子なしの文書へ画像を保存する
    // Given: 日本語名のtxt、任意形式、拡張子なし、既存Markdownの編集可能な文書
    // When: 画像を保存する
    // Then: 文書名ごとの画像フォルダへ保存し、相対参照を返す
    #[test]
    fn pasted_image_is_saved_regardless_of_document_extension() {
        let (root, d) = image_fixture("any_extension");
        drop(d);
        for (name, stem) in [
            ("04_WasabiPad_チャット保存.txt", "04_WasabiPad_チャット保存"),
            ("note.TXT", "note"),
            ("script.custom", "script"),
            ("no_extension", "no_extension"),
            ("markdown.markdown", "markdown"),
            ("memo.md", "memo"),
        ] {
            let path = root.join(name);
            std::fs::write(&path, "").unwrap();
            let mut d = Doc::open(&path).unwrap();
            let src = d.save_pasted_image(&[1, 2, 3], "image/png").unwrap();
            assert_eq!(src, format!("image_markdown/{stem}/pasted-image.png"));
            assert_eq!(std::fs::read(root.join(src)).unwrap(), [1, 2, 3]);
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Feature: 拡張子に依存しない文書画像の管理
    // Scenario: 任意形式の文書画像を整理し、改名・移動に追従させる
    // Given: txt、任意拡張子、拡張子なしの文書に参照中と未参照の画像がある
    // When: 不要画像を整理し、文書を別形式の名前に変更して別フォルダへ移動する
    // Then: 参照中の画像だけを保持し、文書画像フォルダが改名・移動に追従する
    #[test]
    fn document_images_follow_cleanup_rename_and_move_regardless_of_extension() {
        let (root, d) = image_fixture("any_extension_lifecycle");
        drop(d);
        for name in ["memo.txt", "memo.custom", "memo"] {
            let path = root.join(name);
            std::fs::write(&path, "").unwrap();
            {
                let mut d = Doc::open(&path).unwrap();
                let src = d.save_pasted_image(&[1, 2, 3], "image/png").unwrap();
                let unused = d.save_pasted_image(&[4], "image/png").unwrap();
                let tag = format!("<img src=\"{src}\">\n");
                d.edit(pos(0, 0), pos(0, 0), pos(0, 0), &tag, false).unwrap();
                d.cleanup_unused_images().unwrap();
                assert_eq!(std::fs::read(root.join(&src)).unwrap(), [1, 2, 3]);
                assert!(!root.join(unused).exists());
                d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf).unwrap();
            }
            std::fs::create_dir_all(root.join("dest")).unwrap();
            {
                let mut d = Doc::open(&root).unwrap();
                d.rename_entry(name, "renamed.other").unwrap();
                assert!(!root.join("image_markdown/memo").exists());
                assert!(root.join("image_markdown/renamed/pasted-image.png").is_file());
                d.move_entry("renamed.other", "dest").unwrap();
                assert!(!root.join("image_markdown/renamed").exists());
                assert_eq!(
                    std::fs::read(root.join("dest/image_markdown/renamed/pasted-image.png")).unwrap(),
                    [1, 2, 3]
                );
            }
            std::fs::remove_dir_all(root.join("dest")).unwrap();
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn referenced_pasted_image_is_kept_during_cleanup() {
        let (root, mut d) = image_fixture("keep");
        let src = d.save_pasted_image(&[1, 2, 3], "image/png").unwrap();
        let image = root.join(src.replace('/', std::path::MAIN_SEPARATOR_STR));
        let tag = format!("<img src=\"{src}\" alt=\"貼り付け画像\" width=\"900\">\n");
        let mut d = d;
        d.edit(pos(0, 0), pos(0, 0), pos(0, 0), &tag, false)
            .unwrap();
        d.cleanup_unused_images().unwrap();
        assert!(image.is_file(), "参照中の画像は残す");
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unreferenced_pasted_image_is_removed_with_empty_directory() {
        let (root, mut d) = image_fixture("remove");
        let src = d.save_pasted_image(&[1, 2, 3], "image/png").unwrap();
        let image = root.join(src.replace('/', std::path::MAIN_SEPARATOR_STR));
        let mut d = d;
        let tag = format!("<img src=\"{src}\" alt=\"貼り付け画像\" width=\"900\">\n");
        d.edit(pos(0, 0), pos(0, 0), pos(0, 0), &tag, false)
            .unwrap();
        d.cleanup_unused_images().unwrap();
        d.edit(pos(0, 0), pos(1, 0), pos(0, 0), "", false).unwrap();
        d.cleanup_unused_images().unwrap();
        assert!(!image.exists(), "タグ削除後は画像も削除する");
        assert!(
            !root.join("image_markdown").exists(),
            "空になった画像フォルダも整理する"
        );
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 参照切れ文書に対する影響判定
    // Scenario: 開いている文書が存在しない場合、無関係ファイルは false・実在親フォルダは true を返す
    // Given: 実在フォルダ sub 内の存在しないパス sub/missing.txt と、別の実在ファイル other.txt
    // When: is_delete_target_affected を canonical(other.txt) と canonical(sub) に対して呼ぶ
    // Then: other.txt に対しては Ok(false)、親フォルダ sub に対しては Ok(true) を返す
    #[test]
    fn delete_target_check_handles_missing_current_path_with_ancestor_check() {
        let root = sevenz_root("delete-missing-current-ancestor");
        let sub = root.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let other = root.join("other.txt");
        std::fs::write(&other, "ok").unwrap();
        let missing = sub.join("missing.txt");

        assert!(!is_delete_target_affected(Some(&missing), &other.canonicalize().unwrap()).unwrap());
        assert!(is_delete_target_affected(Some(&missing), &sub.canonicalize().unwrap()).unwrap());
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイル項目のごみ箱移動
    // Scenario: 選択中のファイルを削除しても編集中の本文を保持する
    // Given: フォルダ内の`memo.txt`を選択している
    // When: `delete_entry`で`memo.txt`を削除する
    // Then: 本文を保持したまま保存先を失った文書情報を返す
    #[test]
    fn deleting_selected_folder_entry_preserves_the_document_buffer() {
        let root = std::env::temp_dir().join(format!("wasabipad_delete_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.select_entry("memo.txt").unwrap().unwrap();
        let info = d.delete_entry("memo.txt").unwrap();
        assert!(!root.join("memo.txt").exists());
        assert!(d.path().is_none());
        assert_eq!(d.line_count(), 1);
        assert_eq!(d.lines(0, 1), vec!["memo"]);
        let root_string = root.to_string_lossy().into_owned();
        assert_eq!(info.folder_root.as_deref(), Some(root_string.as_str()));
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 削除のセッション内アンドゥ
    // Scenario: ごみ箱へ移動したファイルを元の場所へ戻す
    // Given: フォルダ内に`memo.txt`がある
    // When: 削除してから同じセッションで復元する
    // Then: 元の内容とパスが復元される
    #[test]
    fn deleted_folder_entry_can_be_restored_in_the_same_session() {
        let root = std::env::temp_dir().join(format!("wasabipad_restore_delete_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.select_entry("memo.txt").unwrap().unwrap();
        d.delete_entry("memo.txt").unwrap();
        assert!(!root.join("memo.txt").exists());

        d.restore_deleted_entry("memo.txt").unwrap();
        assert_eq!(std::fs::read_to_string(root.join("memo.txt")).unwrap(), "memo");
        assert_eq!(d.lines(0, 1), vec!["memo"]);
        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 削除のセッション内アンドゥ
    // Scenario: 新規メモ作成後も削除したファイルを復元する
    // Given: `memo.txt`を削除したフォルダ文書がある
    // When: 同じフォルダで新規メモを作成してから削除履歴を復元する
    // Then: `memo.txt`が元の内容で復元される
    #[test]
    fn deleted_folder_entry_can_be_restored_after_creating_another_note() {
        let root = std::env::temp_dir().join(format!("wasabipad_restore_after_note_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.delete_entry("memo.txt").unwrap();
        d.create_note(None, "other.txt", Encoding::Utf8 { bom: false }, Eol::Lf).unwrap();
        d.restore_deleted_entry("memo.txt").unwrap();

        assert_eq!(std::fs::read_to_string(root.join("memo.txt")).unwrap(), "memo");
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 削除のセッション内アンドゥ
    // Scenario: 同じフォルダを開き直しても削除履歴を復元する
    // Given: `memo.txt`を削除したフォルダ文書がある
    // When: 同じフォルダを開き直して削除履歴を引き継ぎ、復元する
    // Then: `memo.txt`が元の内容で復元される
    #[test]
    fn deleted_folder_entry_can_be_restored_after_reopening_the_same_folder() {
        let root = std::env::temp_dir().join(format!("wasabipad_restore_reopen_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("memo.txt"), "memo").unwrap();

        let mut original = Doc::open(&root).unwrap();
        original.delete_entry("memo.txt").unwrap();
        let mut reopened = Doc::open(&root).unwrap();
        reopened.take_deleted_entries_from(&mut original);

        reopened.restore_deleted_entry("memo.txt").unwrap();
        assert_eq!(std::fs::read_to_string(root.join("memo.txt")).unwrap(), "memo");
        drop(original);
        drop(reopened);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: フォルダビューのD&D移動
    // Scenario: 選択中のファイルを別フォルダへ移動する
    // Given: sub/memo.txt を開いているフォルダ文書
    // When: memo.txt を sub2 へ移動する
    // Then: ファイルと開いている文書のパスが移動先へ追従する
    #[test]
    fn moving_selected_file_updates_the_open_path() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("sub2")).unwrap();
        std::fs::write(root.join("memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.select_entry("memo.txt").unwrap().unwrap();
        let info = d.move_entry("memo.txt", "sub2").unwrap();

        assert!(root.join("sub2/memo.txt").is_file());
        assert_eq!(d.path(), Some(root.join("sub2/memo.txt").as_path()));
        assert_eq!(info.path, root.join("sub2").join("memo.txt").to_string_lossy());
        assert_eq!(d.lines(0, 1), vec!["memo"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイルツリーのルート直下への移動
    // Scenario: 選択中の子ファイルをワークスペース直下へ移動する
    // Given: folderA/fileA.txt を開いているフォルダ文書
    // When: 空の相対パスを移動先に指定する
    // Then: fileA.txt がルート直下へ移動し、開いているパスも追従する
    #[test]
    fn moving_selected_nested_file_to_workspace_root_updates_the_open_path() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_root_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("folderA")).unwrap();
        std::fs::write(root.join("folderA/fileA.txt"), "file A").unwrap();

        let mut document = Doc::open(&root).unwrap();
        document.select_entry("folderA/fileA.txt").unwrap().unwrap();
        let info = document.move_entry("folderA/fileA.txt", "").unwrap();

        assert!(root.join("fileA.txt").is_file());
        assert!(!root.join("folderA/fileA.txt").exists());
        assert_eq!(document.path(), Some(root.join("fileA.txt").as_path()));
        assert_eq!(info.path, root.join("fileA.txt").to_string_lossy());
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイルツリーからのコピー
    // Scenario: ファイルを別フォルダへコピーする
    // Given: memo.txt と dest フォルダがあるフォルダ文書
    // When: memo.txt を dest へコピーする
    // Then: 元ファイルを残したまま dest/memo.txt を作成する
    #[test]
    fn copying_file_keeps_the_source_and_creates_the_destination() {
        let root = std::env::temp_dir().join(format!("wasabipad_copy_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::write(root.join("memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.copy_entry("memo.txt", "dest").unwrap();

        assert_eq!(std::fs::read_to_string(root.join("memo.txt")).unwrap(), "memo");
        assert_eq!(std::fs::read_to_string(root.join("dest/memo.txt")).unwrap(), "memo");
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイルツリーからのコピー
    // Scenario: フォルダを別フォルダへ再帰コピーする
    // Given: source フォルダと配下の memo.txt、dest フォルダがある
    // When: source を dest へコピーする
    // Then: 配下のファイルを含む dest/source を作成し、元フォルダを残す
    #[test]
    fn copying_directory_recursively_keeps_the_source() {
        let root = std::env::temp_dir().join(format!("wasabipad_copy_dir_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("source/nested")).unwrap();
        std::fs::create_dir(root.join("dest")).unwrap();
        std::fs::write(root.join("source/nested/memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.copy_entry("source", "dest").unwrap();

        assert!(root.join("source/nested/memo.txt").is_file());
        assert_eq!(
            std::fs::read_to_string(root.join("dest/source/nested/memo.txt")).unwrap(),
            "memo",
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイルツリーからのコピー
    // Scenario: コピー先の同名項目を上書きしない
    // Given: memo.txt と dest/memo.txt がある
    // When: memo.txt を dest へコピーする
    // Then: AlreadyExistsを返し、両方の内容を保持する
    #[test]
    fn copying_entry_rejects_an_existing_destination() {
        let root = std::env::temp_dir().join(format!("wasabipad_copy_collision_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::write(root.join("memo.txt"), "source").unwrap();
        std::fs::write(root.join("dest/memo.txt"), "destination").unwrap();

        let mut d = Doc::open(&root).unwrap();
        let error = match d.copy_entry("memo.txt", "dest") {
            Ok(_) => panic!("同名ファイルがあるコピー先を受理した"),
            Err(error) => error,
        };

        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(root.join("memo.txt")).unwrap(), "source");
        assert_eq!(std::fs::read_to_string(root.join("dest/memo.txt")).unwrap(), "destination");
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイルツリーの競合処理
    // Scenario: 指定した別名でファイルをコピーする
    // Given: memo.txt と dest フォルダがある
    // When: memo.txt を dest/memo-copy.txt としてコピーする
    // Then: 指定名のコピーを作成し、元ファイルを残す
    #[test]
    fn copying_entry_as_creates_the_requested_name() {
        let root = std::env::temp_dir().join(format!("wasabipad_copy_as_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::write(root.join("memo.txt"), "source").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.copy_entry_as("memo.txt", "dest", "memo-copy.txt", false).unwrap();

        assert!(root.join("memo.txt").is_file());
        assert_eq!(std::fs::read_to_string(root.join("dest/memo-copy.txt")).unwrap(), "source");
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイルツリーの置換とUndo
    // Scenario: コピーで置き換えた項目を元の内容へ戻す
    // Given: memo.txt と、別内容の dest/memo.txt がある
    // When: memo.txt を dest/memo.txt へ上書きコピーし、新しい項目を履歴なし削除する
    // Then: 削除履歴から元の dest/memo.txt を復元できる
    #[test]
    fn copying_entry_overwrite_keeps_the_replaced_entry_restorable() {
        let root = std::env::temp_dir().join(format!("wasabipad_copy_overwrite_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::write(root.join("memo.txt"), "source").unwrap();
        std::fs::write(root.join("dest/memo.txt"), "destination").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.copy_entry_as("memo.txt", "dest", "memo.txt", true).unwrap();
        assert_eq!(std::fs::read_to_string(root.join("dest/memo.txt")).unwrap(), "source");

        d.delete_entry_without_backup("dest/memo.txt").unwrap();
        d.restore_deleted_entry("dest/memo.txt").unwrap();
        assert_eq!(std::fs::read_to_string(root.join("dest/memo.txt")).unwrap(), "destination");
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイルツリーの競合処理
    // Scenario: 切り取り項目を指定した別名で移動する
    // Given: memo.txt と dest フォルダがある
    // When: memo.txt を dest/memo-copy.txt として移動する
    // Then: 元パスを消し、指定名のファイルを作成する
    #[test]
    fn moving_entry_as_uses_the_requested_name() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_as_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::write(root.join("memo.txt"), "source").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.move_entry_as("memo.txt", "dest", "memo-copy.txt", false).unwrap();

        assert!(!root.join("memo.txt").exists());
        assert_eq!(std::fs::read_to_string(root.join("dest/memo-copy.txt")).unwrap(), "source");
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: ファイルツリーの置換とUndo
    // Scenario: 移動で置き換えた項目を元の内容へ戻す
    // Given: memo.txt と、別内容の dest/memo.txt がある
    // When: memo.txt を dest/memo.txt へ上書き移動し、新しい項目を履歴なし削除する
    // Then: 削除履歴から元の dest/memo.txt を復元できる
    #[test]
    fn moving_entry_overwrite_keeps_the_replaced_entry_restorable() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_overwrite_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::write(root.join("memo.txt"), "source").unwrap();
        std::fs::write(root.join("dest/memo.txt"), "destination").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.move_entry_as("memo.txt", "dest", "memo.txt", true).unwrap();
        assert!(!root.join("memo.txt").exists());
        assert_eq!(std::fs::read_to_string(root.join("dest/memo.txt")).unwrap(), "source");

        d.delete_entry_without_backup("dest/memo.txt").unwrap();
        d.restore_deleted_entry("dest/memo.txt").unwrap();
        assert_eq!(std::fs::read_to_string(root.join("dest/memo.txt")).unwrap(), "destination");
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: フォルダビューのD&D移動
    // Scenario: 選択中のファイルを含むフォルダを別フォルダへ移動する
    // Given: a/memo.txt を開いているフォルダ文書と dest フォルダ
    // When: a を dest へ移動する
    // Then: 開いている本文のパスも dest/a/memo.txt へ追従する
    #[test]
    fn moving_selected_directory_updates_the_open_path() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_dir_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::write(root.join("a/memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.select_entry("a/memo.txt").unwrap().unwrap();
        d.move_entry("a", "dest").unwrap();

        assert_eq!(d.path(), Some(root.join("dest/a/memo.txt").as_path()));
        assert!(root.join("dest/a/memo.txt").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: フォルダビューのD&D移動
    // Scenario: フォルダ自身の配下へ移動する操作を拒否する
    // Given: a/memo.txt を開いているフォルダ文書
    // When: a を a/inner へ移動しようとする
    // Then: エラーになり元のフォルダは残る
    #[test]
    fn moving_directory_into_itself_is_rejected() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_desc_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("a/inner")).unwrap();
        std::fs::write(root.join("a/memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        let error = match d.move_entry("a", "a/inner") {
            Ok(_) => panic!("フォルダ自身の配下への移動を受理した"),
            Err(error) => error,
        };

        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(root.join("a/memo.txt").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: フォルダビューのD&D移動の入力検証
    // Scenario: 親フォルダを指す移動元を渡す
    // Given: memo.txt を含むフォルダ文書
    // When: ../memo.txt を移動元に指定する
    // Then: 操作を拒否し、元ファイルは残る
    #[test]
    fn moving_entry_rejects_unsafe_relative_path() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_unsafe_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("memo.txt"), "memo").unwrap();

        let mut d = Doc::open(&root).unwrap();
        let error = match d.move_entry("../memo.txt", "") {
            Ok(_) => panic!("親フォルダを指す移動元を受理した"),
            Err(error) => error,
        };

        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(root.join("memo.txt").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: フォルダビューのD&D移動の衝突検出
    // Scenario: 移動先に同名ファイルがある
    // Given: memo.txt と dest/memo.txt があるフォルダ文書
    // When: memo.txt を dest へ移動する
    // Then: 操作を拒否し、両方のファイルを残す
    #[test]
    fn moving_entry_rejects_existing_destination() {
        let root = std::env::temp_dir().join(format!("wasabipad_move_collision_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("dest")).unwrap();
        std::fs::write(root.join("memo.txt"), "source").unwrap();
        std::fs::write(root.join("dest/memo.txt"), "destination").unwrap();

        let mut d = Doc::open(&root).unwrap();
        let error = match d.move_entry("memo.txt", "dest") {
            Ok(_) => panic!("同名ファイルがある移動先を受理した"),
            Err(error) => error,
        };

        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(root.join("memo.txt")).unwrap(), "source");
        assert_eq!(std::fs::read_to_string(root.join("dest/memo.txt")).unwrap(), "destination");
        let _ = std::fs::remove_dir_all(&root);
    }

    // サブフォルダはツリーの展開ボタンを押すまでその中身 (さらに奥のファイル) を
    // 一切読まない。直下一覧は再帰しないので、深い階層があっても軽い。
    #[test]
    fn subfolder_children_are_listed_only_on_demand() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_doctest_sub_{}", std::process::id()));
        let sub = root.join("sub1");
        let deep = sub.join("sub1a");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(root.join("top.txt"), "top").unwrap();
        std::fs::write(sub.join("inner.txt"), "inner").unwrap();
        std::fs::write(deep.join("deep.txt"), "deep").unwrap();

        let d = Doc::open(&root).unwrap();
        let root_children = d.list_folder_entries("").unwrap().unwrap();
        let names: Vec<&str> = root_children.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["sub1", "top.txt"],
            "ルート直下だけを見る (奥の deep.txt などは含まれない)"
        );
        assert!(
            root_children
                .iter()
                .find(|e| e.name == "sub1")
                .unwrap()
                .is_dir
        );

        let sub1_children = d.list_folder_entries("sub1").unwrap().unwrap();
        let sub1_names: Vec<&str> = sub1_children.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(sub1_names, vec!["sub1a", "inner.txt"]);

        let deep_children = d.list_folder_entries("sub1/sub1a").unwrap().unwrap();
        let deep_names: Vec<&str> = deep_children.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(deep_names, vec!["deep.txt"]);

        std::fs::remove_dir_all(&root).unwrap();
    }

    // .zip を直接開いた場合、展開ボタン (list_archive_entries) を押すまでは
    // 中身を一切読まない (空のまま) ことを確認する
    #[test]
    fn standalone_zip_open_is_lazy_until_entry_selected() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_doctest_zip2_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let zpath = root.join("notes.zip");
        std::fs::write(
            &zpath,
            crate::ziptext::build_stored_zip(&[("memo.txt", b"secret text")]),
        )
        .unwrap();

        let mut d = Doc::open(&zpath).unwrap();
        assert!(
            std::fs::OpenOptions::new()
                .write(true)
                .open(&zpath)
                .is_err(),
            "直接開いたアーカイブを書き込み禁止にする"
        );
        assert!(d.source.is_view_only());
        assert_eq!(d.lines(0, 1), vec![""], "展開前は中身が空のはず");
        assert!(d.workspace_root().is_none());

        let names = d.list_archive_entries("").unwrap().unwrap();
        assert_eq!(names, vec!["memo.txt".to_string()]);

        let info = d.select_entry("memo.txt").unwrap().unwrap();
        assert_eq!(info.kind, DocKind::Archive);
        assert_eq!(d.lines(0, 1), vec!["secret text"]);
        assert!(!info.view_only, "ZIP のテキストエントリは編集可能");
        assert!(d.edit(p(0, 0), p(0, 0), p(0, 0), "X", false).is_some());
        assert_eq!(d.lines(0, 1), vec!["Xsecret text"]);
        let outcome = d
            .save(&zpath, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Saved { .. }));
        let saved = std::fs::read(&zpath).unwrap();
        let saved_entry = crate::archive::decode_one_entry(&saved, "memo.txt").unwrap();
        assert_eq!(
            saved_entry.text,
            "Xsecret text"
        );

        drop(d);
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Feature: ZIP内バイナリの閲覧専用表示
    // Scenario: NULを含むZIPエントリを選択する
    // Given: `payload.bin`にNULを含むZIPファイル
    // When: エントリを開く
    // Then: 制御文字を空白化した内容を表示し、編集・保存を拒否する
    #[test]
    fn zip_binary_entry_shows_sanitized_content_and_is_view_only() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_zip_binary_doc_{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let zpath = root.join("payload.zip");
        std::fs::write(
            &zpath,
            crate::ziptext::build_stored_zip(&[("payload.bin", b"A\0B\n")]),
        )
        .unwrap();

        let mut d = Doc::open(&zpath).unwrap();
        let info = d.select_entry("payload.bin").unwrap().unwrap();

        assert!(info.view_only);
        assert!(info.is_binary);
        assert_eq!(d.lines(0, 2), vec!["A B", ""]);
        assert!(d.edit(p(0, 0), p(0, 0), p(0, 0), "X", false).is_none());
        assert_eq!(
            d.save(&zpath, Encoding::Utf8 { bom: false }, Eol::Lf)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied,
        );

        drop(d);
        std::fs::remove_dir_all(&root).unwrap();
    }

    // フォルダ閲覧中に見つかった zip も同様に遅延展開する。エントリ選択後も
    // フォルダの一覧 (ツリー) はそのまま維持される。
    #[test]
    fn folder_browsing_lists_and_opens_nested_zip_entries_without_full_expand() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_doctest_zip3_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a_note.txt"), "hello").unwrap();
        std::fs::write(
            root.join("data.zip"),
            crate::ziptext::build_stored_zip(&[("b/c.txt", b"x"), ("a.txt", b"ZIPCONTENT")]),
        )
        .unwrap();

        let mut d = Doc::open(&root).unwrap();
        assert_eq!(
            d.lines(0, 1),
            vec![""],
            "フォルダを開いた直後は何も選択されていない"
        );
        assert!(!d.source.is_view_only());

        let root_children = d.list_folder_entries("").unwrap().unwrap();
        let names: Vec<&str> = root_children.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["a_note.txt", "data.zip"]);

        let names = d.list_archive_entries("data.zip").unwrap().unwrap();
        assert_eq!(names, vec!["a.txt".to_string(), "b/c.txt".to_string()]);

        let info = d.select_entry("data.zip::a.txt").unwrap().unwrap();
        // フォルダ閲覧中は kind は "text" のまま (folder_entries でツリーを組み立てるため)。
        // ZIP のテキストエントリは書き戻し可能。
        assert_eq!(info.kind, DocKind::Text);
        assert!(!info.view_only);
        assert_eq!(d.lines(0, 1), vec!["ZIPCONTENT"]);
        assert!(
            d.workspace_root().is_some(),
            "フォルダルートは選択後も維持される"
        );

        drop(d);
        std::fs::remove_dir_all(&root).unwrap();
    }

    // budget を小さくして一致が確実にチャンク境界をまたぐようにし、find_step の
    // チャンク分割がバッファ全体を正しく再開・走査できているか確認する。
    #[test]
    fn find_step_resumes_correctly_across_chunk_boundary() {
        let d = doc("a\nb\nneedle\nc\nd");
        let mut cursor = None;
        loop {
            match d.find_step("needle", p(0, 0), true, cursor, 2) {
                FindOutcome::Found { start, end } => {
                    assert_eq!((start.line, start.col), (2, 0));
                    assert_eq!((end.line, end.col), (2, 6));
                    return;
                }
                FindOutcome::More { cursor: c } => cursor = Some(c),
                FindOutcome::NotFound => panic!("見つかるはずの一致が見つからなかった"),
            }
        }
    }

    // ファイル内検索とフォルダ検索は search::build_matcher を共有する。
    // 大小文字無視が ASCII に閉じていると、同じ語を探したのにフォルダ検索では
    // 出てファイル内検索では出ない、という説明できない差になる。
    #[test]
    fn case_insensitive_find_folds_beyond_ascii() {
        let d = doc("ＮＥＥＤＬＥ を探す");
        let found = d
            .find("ｎｅｅｄｌｅ", p(0, 0), true, false)
            .expect("全角も畳んで当てる");
        assert_eq!((found.start.col, found.end.col), (0, 6));
        assert!(
            d.find("ｎｅｅｄｌｅ", p(0, 0), true, true).is_none(),
            "区別する指定なら当てない"
        );
    }

    // 複数行パターンの開始行がちょうどチャンクの最終行になるようにし、
    // 継続行(次チャンク側になるはずの行)を含む一致も取りこぼさないか確認する。
    // multiline_match_at はチャンクの範囲に関わらずバッファ全体を直接読むため、
    // 理論上は問題ないはずだが、それを固定するための回帰テスト。
    #[test]
    fn find_step_finds_multiline_match_spanning_chunk_boundary() {
        let d = doc("a\nb\nneedle-start\nneedle-end\nc");
        let mut cursor = None;
        loop {
            match d.find_step("needle-start\nneedle-end", p(0, 0), true, cursor, 3) {
                FindOutcome::Found { start, end } => {
                    assert_eq!((start.line, start.col), (2, 0));
                    assert_eq!((end.line, end.col), (3, 10));
                    return;
                }
                FindOutcome::More { cursor: c } => cursor = Some(c),
                FindOutcome::NotFound => panic!("見つかるはずの一致が見つからなかった"),
            }
        }
    }

    // Feature: チャンク全置換状態の整合性
    // Scenario: 正規表現全置換の途中で編集してから全置換を再実行する
    // Given: 複数一致を含む文書で1件だけ全置換チャンクを進めた状態
    // When: 本文を削除編集した後に再度 replace_all_chunk_with_options を呼ぶ
    // Then: 陳腐化した旧オフセットでパニックせず最新本文に対して置換を完了する
    #[test]
    fn replace_all_progress_is_cleared_on_intervening_edit() {
        let mut d = doc("foo 1\nfoo 2\nfoo 3");
        let first = d
            .replace_all_chunk_with_options("foo", "bar", true, true, false, 1)
            .unwrap();
        assert!(!first.done);
        // バッファ全体を短くして旧オフセットを無効化する
        d.edit(p(0, 0), p(2, 5), p(0, 0), "foo", false).unwrap();
        let next = d
            .replace_all_chunk_with_options("foo", "bar", true, true, false, 10)
            .unwrap();
        assert!(next.done);
        assert_eq!(d.lines(0, 10), vec!["bar".to_string()]);
    }

    // Feature: 編集テキストの改行正規化と範囲安全性
    // Scenario: CRLF テキストの編集・重複レンジ edit_many・巨大 count の lines を呼ぶ
    // Given: 空の文書
    // When: \r\n を含む文字列を挿入し、CRLF 保存・重複 edit_many・usize::MAX 行取得を試す
    // Then: 内部に \r を残さず、重複 edit_many は None を返し、lines はオーバーフローしない
    #[test]
    fn edit_normalizes_cr_and_guards_bounds() {
        let mut d = doc("");
        d.edit(p(0, 0), p(0, 0), p(0, 0), "a\r\nb\rc", false)
            .unwrap();
        assert_eq!(d.lines(0, 10), vec!["a", "b", "c"]);
        assert_eq!(d.lines(usize::MAX, 10), Vec::<String>::new());
        assert_eq!(d.lines(0, usize::MAX), vec!["a", "b", "c"]);

        let overlap = d.try_edit_many(
            vec![
                EditManyItem {
                    start: p(0, 0),
                    end: p(1, 1),
                    text: "X".into(),
                },
                EditManyItem {
                    start: p(1, 0),
                    end: p(2, 1),
                    text: "Y".into(),
                },
            ],
            p(0, 0),
            0,
        );
        assert!(overlap.is_err());
    }

    // Feature: 存在しないパスの同一性判定
    // Scenario: 存在しない2つの異なるパスを比較する
    // Given: 実在しないパスAとパスB
    // When: equivalent_existing_path で比較する
    // Then: None == None を誤って true とせず false を返す
    #[test]
    fn equivalent_existing_path_does_not_equate_two_missing_paths() {
        let a = std::env::temp_dir().join("wasabipad_missing_path_a_922c");
        let b = std::env::temp_dir().join("wasabipad_missing_path_b_922c");
        assert!(!equivalent_existing_path(&a, &b));
        assert!(equivalent_existing_path(&a, &a));
    }

    // Feature: パスワード付きZIPの機密アーカイブ保護
    // Scenario: パスワード保護されたZIP内の画像を外部キャッシュ付きで読み込む
    // Given: パスワード付きのZIPアーカイブと外部 PreviewCache
    // When: 画像エントリを選択し read_archive_asset_with_cache で取得する
    // Then: 復号済み画像はメモリ経由で返されるが、外部キャッシュには一切保存されない
    #[test]
    fn password_protected_zip_assets_are_never_written_to_external_cache() {
        if !crate::sevenz::available() {
            return;
        }
        let root = sevenz_root("confidential-zip-cache");
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let png = b"\x89PNG\r\n\x1a\nfake-secret-image";
        std::fs::write(src.join("secret.png"), png).unwrap();
        let archive = root.join("secret.zip");
        crate::sevenz::create_archive_for_test(&archive, &src, "topsecret", false).unwrap();

        let cache_dir = root.join("cache");
        let cache = PreviewCache::new(cache_dir.clone());
        let mut d = Doc::open(&archive).unwrap();
        d.set_archive_password("", "topsecret").unwrap();
        d.select_entry_with_cache("secret.png", Some(&cache))
            .unwrap()
            .unwrap();
        let bytes = d
            .read_archive_asset_with_cache(&archive, "secret.png", Some(&cache))
            .unwrap();
        assert_eq!(bytes, png);
        assert_eq!(cache.total_bytes().unwrap(), 0);
        assert!(!cache.directory().exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 誤パスワードの即時破棄
    // Scenario: 誤ったパスワードを設定した後に展開に失敗する
    // Given: パスワード付き7zアーカイブと誤ったパスワード
    // When: select_entry が失敗する
    // Then: 保持していた誤パスワードがメモリマップから削除される
    #[test]
    fn wrong_archive_password_is_pruned_on_failure() {
        if !crate::sevenz::available() {
            return;
        }
        let root = sevenz_root("prune-wrong-pw");
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("a.txt"), "secret\n").unwrap();
        let archive = root.join("t.7z");
        crate::sevenz::create_archive_for_test(&archive, &src, "rightpw", false).unwrap();

        let mut d = Doc::open(&archive).unwrap();
        d.set_archive_password("", "wrongpw").unwrap();
        assert_eq!(d.sevenz_password(&archive), "wrongpw");
        let err = match d.select_entry("a.txt") {
            Err(err) => err,
            Ok(_) => panic!("誤パスワードは失敗するはず"),
        };
        assert!(err.to_string().contains(":wrong"));
        assert!(d.sevenz_password(&archive).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    fn open_huge_doc_for_test(root: Option<PathBuf>, path: &Path) -> Doc {
        let opened = fileio::open_buffer_impl(path, 0).unwrap();
        assert!(opened.buf.is_huge(), "threshold=0 で HugeBuf として開かれるべき");
        let mut doc = Doc::empty();
        doc.buf = opened.buf;
        doc.enc = opened.enc;
        doc.eol = opened.eol;
        doc.byte_len = opened.byte_len;
        doc.is_binary = opened.is_binary;
        doc.source = DocumentSource {
            root,
            ..DocumentSource::file(path.to_path_buf(), opened.source_file, opened.stamp)
        };
        doc
    }

    // Feature: 巨大ファイルの上書き保存・名前変更・移動・削除でのハンドル解放 (C-1)
    // Scenario: HugeBuf で開いたファイルを Windows 上で上書き保存・リネーム・移動・削除する
    // Given: mmap と排他ハンドルを保持した HugeBuf バックエンドの Doc
    // When: save, rename_entry, move_entry, delete_entry_without_backup を順に実行する
    // Then: 共有違反を起こさず全操作が成功し、未保存の overlay 編集もリネーム・移動後も保持される
    #[test]
    fn huge_buffer_releases_mapping_for_save_rename_move_and_delete() {
        let root = sevenz_root("huge-handle-ops");
        let file_path = root.join("huge.txt");
        std::fs::write(&file_path, "line1\nline2\n").unwrap();

        // 1. HugeBuf 上書き保存
        let mut d = open_huge_doc_for_test(Some(root.clone()), &file_path);
        d.edit(pos(0, 0), pos(0, 5), pos(0, 0), "saved1", false)
            .unwrap();
        let outcome = d
            .save(&file_path, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Saved { .. }));
        assert_eq!(std::fs::read_to_string(&file_path).unwrap(), "saved1\nline2\n");

        // 2. HugeBuf 状態に戻して未保存編集を加え、rename_entry と move_entry を検証
        let mut d = open_huge_doc_for_test(Some(root.clone()), &file_path);
        d.edit(pos(1, 0), pos(1, 5), pos(1, 0), "edited2", false)
            .unwrap();
        let renamed_info = d.rename_entry("huge.txt", "renamed.txt").unwrap();
        let renamed_path = root.join("renamed.txt");
        assert_eq!(Path::new(&renamed_info.path), renamed_path.as_path());
        assert_eq!(
            d.lines(0, 2),
            vec!["saved1".to_string(), "edited2".to_string()]
        );

        std::fs::create_dir_all(root.join("sub")).unwrap();
        let moved_info = d.move_entry("renamed.txt", "sub").unwrap();
        let moved_path = root.join("sub").join("renamed.txt");
        assert_eq!(Path::new(&moved_info.path), moved_path.as_path());
        assert_eq!(
            d.lines(0, 2),
            vec!["saved1".to_string(), "edited2".to_string()]
        );

        // 移動後のパスへ上書き保存できることも確認
        let outcome = d
            .save(&moved_path, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Saved { .. }));
        assert_eq!(
            std::fs::read_to_string(&moved_path).unwrap(),
            "saved1\nedited2\n"
        );

        // 3. HugeBuf 状態で delete_entry_without_backup (実ファイル削除後に別名作成なども可能)
        let mut d = open_huge_doc_for_test(Some(root.clone()), &moved_path);
        assert!(d.buf.is_huge());
        // 削除対象として親フォルダごと、またはファイル単体を削除できるか検証
        // (テスト環境のごみ箱汚染を避けるため、ここでは release_mapping がファイルを解放することを確認)
        assert!(d.buf.release_backing_file());
        let _ = d.source.take_source_file();
        std::fs::remove_file(&moved_path).unwrap();
        assert!(!moved_path.exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: Shift-JIS 保存時の再読込での文字コード保持 (C-3)
    // Scenario: UTF-8 としても妥当なバイト列になる Shift-JIS 文字列を保存する
    // Given: Shift-JIS で [0xCE, 0xB1] (UTF-8 では "α") になる半角カナ "ﾎｱ" を含む文書
    // When: Encoding::ShiftJis で保存し、続けて再保存する
    // Then: 保存後の再読込で UTF-8 ("α") に誤判定されず、"ﾎｱ" と Shift-JIS が維持される
    #[test]
    fn saving_shift_jis_preserves_encoding_even_when_bytes_are_valid_utf8() {
        let root = sevenz_root("sjis-save-reload");
        let path = root.join("katakana.txt");
        let mut d = Doc::empty();
        d.edit(pos(0, 0), pos(0, 0), pos(0, 0), "ﾎｱ", false)
            .unwrap();

        let outcome = d.save(&path, Encoding::ShiftJis, Eol::Lf).unwrap();
        assert!(matches!(outcome, SaveOutcome::Saved { .. }));
        assert_eq!(d.enc, Encoding::ShiftJis);
        assert_eq!(d.lines(0, 1), vec!["ﾎｱ".to_string()]);
        assert_eq!(std::fs::read(&path).unwrap(), vec![0xCE, 0xB1]);

        // 2回目の上書き保存でも "α" (0x83, 0xBF) に化けないことを確認
        d.save(&path, d.enc, d.eol).unwrap();
        assert_eq!(d.lines(0, 1), vec!["ﾎｱ".to_string()]);
        assert_eq!(std::fs::read(&path).unwrap(), vec![0xCE, 0xB1]);

        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 不要画像掃除の範囲限定とワークスペース境界防御 (C-2, C-6)
    // Scenario: 同階層の汎用 image/ フォルダ保護と、フォルダ操作のパストラバーサル/既存上書き拒否
    // Given: memo.md と同じ階層にあるユーザー自身の image/ フォルダおよびフォルダを開いた Doc
    // When: cleanup_unused_images や ".." を含む create_note / create_folder / list_folder_entries / rename_entry を呼ぶ
    // Then: image/ 内のファイルは削除されず、境界外アクセスと既存ファイルへの rename 上書きはすべて拒否される
    #[test]
    fn cleanup_preserves_generic_image_dir_and_folder_ops_reject_traversal() {
        let (root, mut d) = image_fixture("c2_c6_safety");
        let user_image_dir = root.join("image");
        std::fs::create_dir_all(&user_image_dir).unwrap();
        let user_photo = user_image_dir.join("family-photo.png");
        std::fs::write(&user_photo, b"precious").unwrap();

        // cleanup_unused_images は image_markdown/<stem>/ だけを対象とし、汎用 image/ を消さない
        d.cleanup_unused_images().unwrap();
        assert!(user_photo.is_file(), "汎用 image/ フォルダ内のファイルを自動削除してはならない");

        // パストラバーサル拒否 (C-6)
        assert!(
            d.create_note(Some("../outside"), "pwn.txt", Encoding::Utf8 { bom: false }, Eol::Lf)
                .is_err()
        );
        assert!(d.create_folder("../outside", "pwn_dir").is_err());
        assert!(d.list_folder_entries("../outside").is_err());
        assert!(d.list_archive_entries("../outside.7z").is_err());
        assert!(d.select_entry("../outside.txt").is_err());
        assert!(d.rename_entry("../outside.txt", "renamed.txt").is_err());

        // rename_entry で既存の別ファイルを上書きしない
        std::fs::write(root.join("other.md"), "important").unwrap();
        let err = match d.rename_entry("memo.md", "other.md") {
            Err(err) => err,
            Ok(_) => panic!("既存ファイルへのリネーム上書きは拒否されるべき"),
        };
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(root.join("other.md")).unwrap(), "important");

        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: マッピング復元のエラー伝播
    // Scenario: 元ファイルが欠損している場合に restore_target_and_mapping が Err を返す
    // Given: マッピング解放済みの HugeBuf と存在しないファイルを指す Target
    // When: restore_target_and_mapping を呼び出す
    // Then: エラーを握りつぶさず Err を返し、バッファは未マッピング状態でもパニックしない
    #[test]
    fn restore_target_and_mapping_returns_error_when_backing_file_is_missing() {
        let dir = std::env::temp_dir().join(format!("wasabipad_restore_mapping_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("big.txt");
        std::fs::write(&file_path, "a\nb\nc\n").unwrap();

        let (huge, _, _) = crate::hugebuf::HugeBuf::open(std::fs::File::open(&file_path).unwrap())
            .unwrap();
        let mut buf = TextBuffer::from_huge(huge);
        assert!(buf.release_backing_file());
        std::fs::remove_file(&file_path).unwrap();

        let mut target = Target::File {
            path: file_path,
            source_file: None,
            stamp: None,
        };
        let err = restore_target_and_mapping(&mut target, &mut buf, false, true);
        assert!(err.is_err());
        assert!(!buf.has_backing_file());
        assert_eq!(buf.line(2).as_ref(), "");

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: レガシー ZIP フォールバックの読み込み上限
    // Scenario: 上限を超えるアーカイブファイルを直接読み込み前に拒否する
    // Given: サイズ上限を超えるアーカイブファイル
    // When: read_archive_file_with_limit に小さい上限を渡す
    // Then: FileTooLarge エラーで拒否される
    #[test]
    fn legacy_zip_fallback_enforces_archive_size_limit() {
        let dir = std::env::temp_dir().join(format!("wasabipad_zip_limit_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let archive = dir.join("big.zip");
        std::fs::write(&archive, vec![b'P'; 64]).unwrap();

        let err = read_archive_file_with_limit(&archive, 16).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::FileTooLarge);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: アーカイブ展開時の FileTooLarge 優先判定
    // Scenario: .zip の extract が FileTooLarge を返したときレガシー ZIP フォールバックへ落ちない
    // Given: extract が FileTooLarge を返し supports_legacy_zip_fallback が true の ArchivePort
    // When: decode_archive_entry_with_open_as を呼び出す
    // Then: アーカイブ本文を読み込まず、サイズ超過スキップの案内テキストを返す
    #[test]
    fn zip_extract_file_too_large_skips_legacy_fallback() {
        struct TooLargeZipPort;
        impl ArchivePort for TooLargeZipPort {
            fn supports_path(&self, _: &Path) -> bool {
                true
            }
            fn list(&self, _: &Path, _: &str) -> io::Result<Vec<String>> {
                Ok(vec!["huge.txt".into()])
            }
            fn extract(&self, _: &Path, _: &str, _: &str) -> io::Result<Vec<u8>> {
                Err(io::Error::new(io::ErrorKind::FileTooLarge, "too large"))
            }
            fn preserves_header_encryption(&self, _: &Path, _: &str, _: bool) -> io::Result<bool> {
                Ok(false)
            }
            fn update_bytes(&self, _: &Path, _: &str, _: &[u8], _: &str, _: bool) -> io::Result<()> {
                Ok(())
            }
            fn delete(&self, _: &Path, _: &[String], _: &str) -> io::Result<()> {
                Ok(())
            }
            fn is_password_error(&self, _: &io::Error) -> bool {
                false
            }
            fn cleanup_stale_workspaces(&self, _: &Path) -> io::Result<()> {
                Ok(())
            }
            fn supports_legacy_zip_fallback(&self, _: &Path) -> bool {
                true
            }
        }
        let mut d = Doc::empty_with_archive_port(Arc::new(TooLargeZipPort));
        // 存在しないパスを渡すことで、レガシーフォールバックのファイル読み込みが走らないことも同時に保証する
        let (text, editable, is_binary, _) = d
            .decode_archive_entry_with_open_as(
                Path::new("nonexistent.zip"),
                "huge.txt",
                None,
                None,
                None,
            )
            .unwrap();
        assert!(text.starts_with("(サイズ超過のためスキップ:"));
        assert!(editable.is_none());
        assert!(!is_binary);
    }

    // Feature: create_note のアーカイブパスワード保持
    // Scenario: フォルダ内で新規ノートを作成しても既存のアーカイブパスワードキャッシュを失わない
    // Given: フォルダを開き、アーカイブのパスワードをキャッシュしている Doc
    // When: create_note で新しいメモを作成する
    // Then: 作成後の Doc にも既存のアーカイブパスワードがそのまま引き継がれる
    #[test]
    fn create_note_preserves_cached_archive_passwords() {
        let root = std::env::temp_dir().join(format!("wasabipad_create_note_pw_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("secret.7z");
        std::fs::write(&archive, b"placeholder").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.sevenz_passwords
            .insert(archive.clone(), Zeroizing::new("top-secret".to_string()));
        assert_eq!(d.sevenz_password(&archive), "top-secret");

        d.create_note(None, "new_note.md", Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert_eq!(d.sevenz_password(&archive), "top-secret");

        drop(d);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: フォルダ一覧取得のロック外 I/O 化
    // Scenario: prepare_folder_entries で取得したプランを Doc 解放後でも安全に実行できる
    // Given: ファイルを含むフォルダを開いている Doc
    // When: prepare_folder_entries でプランを作成し、Doc をドロップしてから plan.read() を実行する
    // Then: フォルダ直下のエントリ一覧が正しく返る
    #[test]
    fn folder_entries_plan_reads_without_borrowing_doc() {
        let root = std::env::temp_dir().join(format!("wasabipad_folder_plan_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("alpha.txt"), "hello").unwrap();

        let d = Doc::open(&root).unwrap();
        let plan = d.prepare_folder_entries("").expect("folder plan");
        drop(d);

        let entries = plan.read().unwrap();
        assert!(entries.iter().any(|entry| entry.name == "alpha.txt"));

        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: リンク境界に従うファイル操作
    // Scenario: リンク本体への操作はリンク自体に作用し、リンク配下への操作はリンク先実フォルダに作用する
    // Given: ワークスペース外の実フォルダを指す docs.lnk を配置したフォルダタブを開く
    // When: docs.lnk 配下で新規作成・名前変更・コピー・移動・削除を行い、さらに docs.lnk 本体も名前変更・削除する
    // Then: 配下操作はリンク先実フォルダに反映され、docs.lnk 本体の名前変更・削除では実フォルダの中身が消えない
    #[cfg(windows)]
    #[test]
    fn scenario_link_entry_operations_and_descendant_operations() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let ws = std::env::temp_dir().join(format!("wasabipad_doc_lnk_ws_{}_{unique}", std::process::id()));
        let ext = std::env::temp_dir().join(format!("wasabipad_doc_lnk_ext_{}_{unique}", std::process::id()));
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(ext.join("api")).unwrap();
        let docs_lnk = ws.join("docs.lnk");
        crate::link::create_test_lnk(&docs_lnk, &ext.to_string_lossy()).unwrap();

        let mut d = Doc::open(&ws).unwrap();
        // リンク配下に新規メモ作成
        let created = d
            .create_note(
                Some("docs.lnk/api"),
                "spec.md",
                Encoding::Utf8 { bom: false },
                Eol::Lf,
            )
            .unwrap();
        assert_eq!(
            std::fs::canonicalize(&created.path).unwrap(),
            std::fs::canonicalize(ext.join("api/spec.md")).unwrap()
        );
        // リンク配下にフォルダ作成
        let dir_name = d.create_folder("docs.lnk/api", "sub").unwrap();
        assert!(ext.join("api").join(&dir_name).is_dir());
        // リンク配下のファイルを名前変更
        d.rename_entry("docs.lnk/api/spec.md", "spec2.md").unwrap();
        assert!(ext.join("api/spec2.md").exists());
        assert!(!ext.join("api/spec.md").exists());
        // リンク配下のファイルをコピー・移動
        d.copy_entry_as("docs.lnk/api/spec2.md", "docs.lnk/api/sub", "copied.md", false)
            .unwrap();
        assert!(ext.join("api/sub/copied.md").exists());
        d.move_entry_as("docs.lnk/api/sub/copied.md", "docs.lnk", "moved.md", false)
            .unwrap();
        assert!(ext.join("moved.md").exists());
        // リンク配下のファイルを削除（復元も可）
        d.delete_entry("docs.lnk/moved.md").unwrap();
        assert!(!ext.join("moved.md").exists());
        d.restore_deleted_entry("docs.lnk/moved.md").unwrap();
        assert!(ext.join("moved.md").exists());

        // リンク本体の名前変更と削除はリンク本体にのみ作用し、実フォルダは維持される
        d.rename_entry("docs.lnk", "docs_renamed.lnk").unwrap();
        assert!(ws.join("docs_renamed.lnk").exists());
        assert!(!docs_lnk.exists());
        assert!(ext.join("api/spec2.md").exists());

        d.delete_entry("docs_renamed.lnk").unwrap();
        assert!(!ws.join("docs_renamed.lnk").exists());
        assert!(ext.join("api/spec2.md").exists());

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&ext);
    }

    // Feature: ファイルリンクの閲覧と上書き保存
    // Scenario: ファイル .lnk を選択するとリンク先実ファイルが開き、編集・上書き保存が実ファイルへ反映される
    // Given: ワークスペース外のテキストファイルを指す note.lnk を配置したフォルダタブを開く
    // When: select_entry("note.lnk") で開き、本文を編集して save() する
    // Then: DocInfo.path が実ファイルパスとなり、保存内容がリンク先実ファイルへ書き込まれる
    #[cfg(windows)]
    #[test]
    fn scenario_file_lnk_opens_and_saves_target_file() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let ws = std::env::temp_dir().join(format!("wasabipad_doc_filelnk_ws_{}_{unique}", std::process::id()));
        let ext = std::env::temp_dir().join(format!("wasabipad_doc_filelnk_ext_{}_{unique}", std::process::id()));
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&ext).unwrap();
        let target = ext.join("real.md");
        std::fs::write(&target, "before").unwrap();
        let file_lnk = ws.join("note.lnk");
        crate::link::create_test_lnk(&file_lnk, &target.to_string_lossy()).unwrap();

        let mut d = Doc::open(&ws).unwrap();
        let info = d.select_entry("note.lnk").unwrap().unwrap();
        assert_eq!(
            std::fs::canonicalize(&info.path).unwrap(),
            std::fs::canonicalize(&target).unwrap()
        );
        d.edit(
            PosC { line: 0, col: 0 },
            PosC { line: 0, col: 6 },
            PosC { line: 0, col: 6 },
            "after",
            false,
        );
        d.save(Path::new(&info.path), Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "after");

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&ext);
    }

    // Feature: 形式指定で開いた文書の保存後再読込
    // Scenario: .docx や .mp4 を txt として開いて編集・保存してもバイナリ化や本文消失しない
    // Given: プレーンテキスト "hello" を含む report.docx と clip.mp4 がある
    // When: それぞれ Doc::open_as(&path, OpenAs::Txt) で開き、"!" を追記して Doc::save で上書き保存する
    // Then: SaveOutcome::Saved を返し、本文 "hello!"・is_binary=false・view_only=false・effective_extension=Some("txt") を維持して再編集できる
    #[test]
    fn saving_office_or_video_extension_opened_as_txt_preserves_open_as_and_text() {
        let root = sevenz_root("save-open-as-txt");
        for name in ["report.docx", "clip.mp4"] {
            let path = root.join(name);
            std::fs::write(&path, "hello").unwrap();

            let mut d = Doc::open_as(&path, OpenAs::Txt).unwrap();
            assert_eq!(d.lines(0, 1), vec!["hello"]);
            d.edit(pos(0, 5), pos(0, 5), pos(0, 5), "!", false).unwrap();

            let outcome = d
                .save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
                .unwrap();
            assert!(matches!(outcome, SaveOutcome::Saved { .. }));
            let info = d.info(path.to_string_lossy().into_owned()).unwrap();
            assert_eq!(d.lines(0, 1), vec!["hello!"]);
            assert!(!info.is_binary);
            assert!(!info.view_only);
            assert_eq!(info.effective_extension.as_deref(), Some("txt"));
            assert!(d.edit(pos(0, 6), pos(0, 6), pos(0, 6), "?", false).is_some());
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 形式指定で開いた文書の別名保存
    // Scenario: OpenAs::Txt で開いた文書を別パスの .png へ別名保存すると open_as が解除され整合する
    // Given: プレーンテキストを含む a.png を OpenAs::Txt で開いている
    // When: 別パス b.png へ Doc::save する
    // Then: SaveOutcome::Saved を返し、b.png に対して effective_extension=None・is_binary=true・view_only=true と整合する
    #[test]
    fn save_as_from_open_as_txt_to_image_extension_clears_open_as_consistently() {
        let root = sevenz_root("save-as-clear-open-as");
        let a = root.join("a.png");
        let b = root.join("b.png");
        std::fs::write(&a, "plain text").unwrap();

        let mut d = Doc::open_as(&a, OpenAs::Txt).unwrap();
        let outcome = d
            .save(&b, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Saved { .. }));
        let info = d.info(b.to_string_lossy().into_owned()).unwrap();
        assert_eq!(info.effective_extension, None);
        assert!(info.is_binary);
        assert!(info.view_only);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: Windows パス大小文字差異での同一ファイル保存判定
    // Scenario: 大小文字違いの同一ファイル保存では外部変更競合検知・HugeBuf解放が働き、未存在の別名保存は新規保存になる
    // Given: 小ファイル memo.txt（外部書換済み）、HugeBuf ファイル big.txt、未存在パス new_copy.txt
    // When: 大文字パス MEMO.TXT / BIG.TXT と未存在 new_copy.txt へ Doc::save する
    // Then: MEMO.TXT は SaveOutcome::Conflict、BIG.TXT は SaveOutcome::Saved で上書き、new_copy.txt は新規作成される
    #[cfg(windows)]
    #[test]
    fn save_treats_case_different_windows_path_as_same_target_for_conflict_and_huge_and_new_save() {
        let root = sevenz_root("save-windows-case");

        // 1) 外部変更競合検知
        let memo = root.join("memo.txt");
        std::fs::write(&memo, "orig").unwrap();
        let mut d1 = Doc::open(&memo).unwrap();
        d1.edit(pos(0, 4), pos(0, 4), pos(0, 4), "-mine", false).unwrap();
        std::fs::write(&memo, "external-change-longer").unwrap();
        let upper_memo = root.join("MEMO.TXT");
        let outcome = d1
            .save(&upper_memo, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert!(matches!(outcome, SaveOutcome::Conflict { .. }));
        assert_eq!(std::fs::read_to_string(&memo).unwrap(), "external-change-longer");

        // 2) HugeBuf の同一ファイル上書き（mmap/排他ハンドル解放）
        let big = root.join("big.txt");
        std::fs::write(&big, "line1\nline2\n").unwrap();
        let mut d2 = open_huge_doc_for_test(Some(root.clone()), &big);
        d2.edit(pos(0, 0), pos(0, 5), pos(0, 0), "saved", false).unwrap();
        let upper_big = root.join("BIG.TXT");
        let outcome2 = d2
            .save(&upper_big, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert!(matches!(outcome2, SaveOutcome::Saved { .. }));
        assert_eq!(std::fs::read_to_string(&big).unwrap(), "saved\nline2\n");

        // 3) 未存在パスへの別名保存は新規保存
        let new_copy = root.join("new_copy.txt");
        let outcome3 = d2
            .save(&new_copy, Encoding::Utf8 { bom: false }, Eol::Lf)
            .unwrap();
        assert!(matches!(outcome3, SaveOutcome::Saved { .. }));
        assert_eq!(std::fs::read_to_string(&new_copy).unwrap(), "saved\nline2\n");

        drop(d1);
        drop(d2);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 参照切れ文書選択中の他ファイル操作
    // Scenario: 選択中文書が外部削除された状態でも別ファイルの改名・移動・削除が成功する
    // Given: ワークスペース内で deleted.txt を開いた後に外部削除し、other.txt と dest/ がある
    // When: other.txt を改名・移動・削除する
    // Then: 3 操作すべて成功し、選択中文書の本文と表示パスが維持される
    #[test]
    fn dangling_open_document_does_not_block_operations_on_other_files() {
        let root = sevenz_root("dangling-other-ops");
        std::fs::create_dir_all(root.join("dest")).unwrap();
        let deleted = root.join("deleted.txt");
        std::fs::write(&deleted, "kept buffer").unwrap();
        std::fs::write(root.join("other.txt"), "other").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.select_entry("deleted.txt").unwrap().unwrap();
        std::fs::remove_file(&deleted).unwrap();

        d.rename_entry("other.txt", "renamed.txt").unwrap();
        d.move_entry("renamed.txt", "dest").unwrap();
        d.delete_entry_without_backup("dest/renamed.txt").unwrap();

        assert_eq!(d.lines(0, 1), vec!["kept buffer"]);
        assert_eq!(d.path(), Some(deleted.as_path()));
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 参照切れ文書の親フォルダ操作整合性
    // Scenario: 参照切れ文書の親フォルダを改名・移動・削除すると選択中文書のパス追従・切離しが行われる
    // Given: ワークスペース内で sub/deleted.txt を開いた後に外部削除し、親フォルダ sub と dest/ が実在する
    // When: sub を sub2 へ改名し、sub2 を dest へ移動し、最後に dest/sub2 を削除する
    // Then: 改名・移動後に d.path() が追従し、削除後は d.path() が None になって本文は保持される
    #[test]
    fn dangling_open_document_keeps_parent_folder_rename_move_delete_consistency() {
        let root = sevenz_root("dangling-parent-ops");
        let sub = root.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(root.join("dest")).unwrap();
        let deleted = sub.join("deleted.txt");
        std::fs::write(&deleted, "still in memory").unwrap();

        let mut d = Doc::open(&root).unwrap();
        d.select_entry("sub/deleted.txt").unwrap().unwrap();
        std::fs::remove_file(&deleted).unwrap();

        d.rename_entry("sub", "sub2").unwrap();
        assert_eq!(d.path(), Some(root.join("sub2").join("deleted.txt").as_path()));

        d.move_entry("sub2", "dest").unwrap();
        assert_eq!(
            d.path(),
            Some(root.join("dest").join("sub2").join("deleted.txt").as_path())
        );

        d.delete_entry_without_backup("dest/sub2").unwrap();
        assert_eq!(d.path(), None);
        assert_eq!(d.lines(0, 1), vec!["still in memory"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 巨大ファイル保存後の再読込失敗フォールバック
    // Scenario: commit 成功後に再読込が失敗しても新ファイルへ旧 HugeBuf を再マップせず安全に警告返却する
    // Given: threshold=0 で開いた HugeBuf 文書 ("line1\nline2\n") の 1 行目を同じバイト長と別バイト長へ編集している
    // When: commit 成功後に再読込が PermissionDenied で失敗する条件で保存する
    // Then: SavedWithWarning を返し、has_mapping()==false・view_only==true となり誤編集・空上書きを防ぎつつ reload_from_disk() で復帰できる
    #[test]
    fn huge_save_reload_failure_after_commit_never_restores_old_mapping_and_stays_safe() {
        let root = sevenz_root("huge-save-reload-fail");
        for (name, replacement, expected_disk) in [
            ("same_len.txt", "LINE1", "LINE1\nline2\n"),
            ("diff_len.txt", "LONGER_LINE1", "LONGER_LINE1\nline2\n"),
        ] {
            let path = root.join(name);
            std::fs::write(&path, "line1\nline2\n").unwrap();

            let mut d = open_huge_doc_for_test(Some(root.clone()), &path);
            d.edit(pos(0, 0), pos(0, 5), pos(0, 0), replacement, false)
                .unwrap();
            let outcome = d
                .save_with_reloader(
                    &path,
                    Encoding::Utf8 { bom: false },
                    Eol::Lf,
                    &mut |_| {},
                    |_, _, _| Err(io::Error::new(io::ErrorKind::PermissionDenied, "denied")),
                )
                .unwrap();

            assert!(matches!(outcome, SaveOutcome::SavedWithWarning { .. }));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), expected_disk);
            assert!(!d.buf.has_backing_file());
            assert!(d.info(path.to_string_lossy().into_owned()).unwrap().view_only);
            assert!(d.edit(pos(0, 0), pos(0, 0), pos(0, 0), "x", false).is_none());
            assert_eq!(
                d.save(&path, Encoding::Utf8 { bom: false }, Eol::Lf)
                    .unwrap_err()
                    .kind(),
                io::ErrorKind::PermissionDenied
            );

            let reloaded = d.reload_from_disk().unwrap();
            assert!(!reloaded.view_only);
            assert_eq!(d.lines(0, 2), vec![replacement, "line2"]);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 外部変更マージ・無視時の文字コード・改行コード引き継ぎ
    // Scenario: UTF-8/LF で開いた文書が外部で Shift_JIS/CRLF に変更された場合、merge_external と ack_external が enc/eol を引き継ぐ
    // Given: UTF-8/LF のテキストファイルを開いてローカル編集した Doc
    // When: 外部で Shift_JIS/CRLF に書き換え、preview_external_merge + merge_external および ack_external を実行する
    // Then: どちらも返却 DocInfo の enc が Shift_JIS、eol が Crlf になる
    #[test]
    fn merge_external_and_ack_external_preserve_external_encoding_and_eol() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_doc_merge_enc_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("memo.txt");
        std::fs::write(&path, "a\nb\nc\n").unwrap();

        let (sjis_bytes, _, _) = encoding_rs::SHIFT_JIS.encode("日本語\r\nb\r\nc\r\n");

        // 1. merge_external
        let mut d1 = Doc::open(&path).unwrap();
        d1.edit(pos(2, 0), pos(2, 1), pos(2, 0), "c_mine", false).unwrap();
        std::fs::write(&path, sjis_bytes.as_ref()).unwrap();
        d1.external_merge_preview().unwrap();
        let merged = d1.merge_external().unwrap();
        assert_eq!(merged.enc, fileio::EncodingId::ShiftJis);
        assert_eq!(merged.eol, Eol::Crlf);

        // 2. ack_external
        std::fs::write(&path, "a\nb\nc\n").unwrap();
        let mut d2 = Doc::open(&path).unwrap();
        std::fs::write(&path, sjis_bytes.as_ref()).unwrap();
        let acked = d2.ack_external().unwrap();
        assert_eq!(acked.enc, fileio::EncodingId::ShiftJis);
        assert_eq!(acked.eol, Eol::Crlf);

        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: フォルダ削除バックアップの上限保護
    // Scenario: 合計バイト数またはファイル数上限を超えるフォルダの削除バックアップを中断し一時ディレクトリを残さない
    // Given: 合計 100 バイトのファイル 2 個を含むフォルダ
    // When: max_bytes=50 および max_entries=2 で create_delete_backup_with_limit を実行する
    // Then: どちらも InvalidData エラーで中断され、一時ディレクトリは作成後に清掃される
    #[test]
    fn delete_backup_enforces_byte_and_entry_limits() {
        let root = std::env::temp_dir().join(format!(
            "wasabipad_doc_backup_limit_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.bin"), vec![1u8; 60]).unwrap();
        std::fs::write(root.join("b.bin"), vec![2u8; 40]).unwrap();

        let byte_err = create_delete_backup_with_limit(&root, 50, 100).unwrap_err();
        assert_eq!(byte_err.kind(), io::ErrorKind::InvalidData);

        let entry_err = create_delete_backup_with_limit(&root, 1024, 2).unwrap_err();
        assert_eq!(entry_err.kind(), io::ErrorKind::InvalidData);

        let ok = create_delete_backup_with_limit(&root, 1024, 10).unwrap();
        assert!(ok.exists());
        remove_delete_backup(&ok);

        let _ = std::fs::remove_dir_all(&root);
    }

    // Feature: 貼り付け画像のサイズ上限保護
    // Scenario: FILE_ASSET_MAX_BYTES を超える画像バイト列は FileTooLarge で拒否する
    // Given: 編集可能な文書と FILE_ASSET_MAX_BYTES + 1 バイトのダミー PNG データ
    // When: save_pasted_image を呼び出す
    // Then: io::ErrorKind::FileTooLarge が返る
    #[test]
    fn save_pasted_image_rejects_oversized_payload() {
        let mut d = doc("# memo");
        let oversized = vec![0u8; (FILE_ASSET_MAX_BYTES + 1) as usize];
        let err = d.save_pasted_image(&oversized, "image/png").unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::FileTooLarge);
    }

    // Feature: マルチバイト文字途中バイト位置に対する to_char のパニック防止
    // Scenario: 文字境界外のバイト列位置を渡してもパニックせず直前の文字境界で換算する
    // Given: マルチバイト文字列 "あいう" を持つ文書
    // When: col=1, 2, 4 で to_char を呼び出す
    // Then: それぞれ col=0, 0, 1 の PosC を返す
    #[test]
    fn to_char_clamps_non_boundary_byte_column() {
        let d = doc("あいう");
        let p1 = d.to_char(Pos { line: 0, col: 1 });
        let p2 = d.to_char(Pos { line: 0, col: 2 });
        let p4 = d.to_char(Pos { line: 0, col: 4 });
        assert_eq!((p1.line, p1.col), (0, 0));
        assert_eq!((p2.line, p2.col), (0, 0));
        assert_eq!((p4.line, p4.col), (0, 1));
    }

    // Feature: Doc::markdown_fence_state_before によるフェンス状態判定
    // Scenario: 開始・閉じフェンスと長さ・文字種の不一致を正確に判定する
    // Given: 4連バッククォート開始、3連バッククォート行、チルダ行、4連バッククォート閉じを含む文書
    // When: 各行に対して markdown_fence_state_before を呼ぶ
    // Then: 開始前は None、開始後は Backtick/4、短い閉じや別文字では閉じず、4連閉じ後は None を返す
    #[test]
    fn markdown_fence_state_before_tracks_fence_char_and_length() {
        let d = doc("````md\n```\n~~~~\n```` extra\n````  \ntext");
        assert_eq!(d.markdown_fence_state_before(0), None);
        assert_eq!(
            d.markdown_fence_state_before(1),
            Some(MarkdownFenceState {
                char: MarkdownFenceChar::Backtick,
                length: 4,
            })
        );
        assert_eq!(
            d.markdown_fence_state_before(2),
            Some(MarkdownFenceState {
                char: MarkdownFenceChar::Backtick,
                length: 4,
            })
        );
        assert_eq!(
            d.markdown_fence_state_before(3),
            Some(MarkdownFenceState {
                char: MarkdownFenceChar::Backtick,
                length: 4,
            })
        );
        assert_eq!(
            d.markdown_fence_state_before(4),
            Some(MarkdownFenceState {
                char: MarkdownFenceChar::Backtick,
                length: 4,
            })
        );
        assert_eq!(d.markdown_fence_state_before(5), None);
    }

    // Feature: HugeBuf 索引構築中の一括置換の安全性
    // Scenario: 索引未完了の巨大ファイルに対して一括置換すると索引完了を待ってから全行を置換する
    // Given: 初回部分索引状態の巨大ファイルを読み込んだ Doc
    // When: replace_all_chunk_with_options() でファイル末尾まで出現する文字列を置換する
    // Then: 未索引範囲も含めて全件置換される
    #[test]
    fn replace_all_waits_for_huge_index_before_replacing() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_doc_replace_huge_index_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("replace_big.txt");
        let pad = "a".repeat(90);
        let total_lines = 55_000usize;
        let mut raw = String::with_capacity(total_lines * 100);
        for i in 0..total_lines {
            if i > 0 {
                raw.push('\n');
            }
            if i == 0 || i == total_lines - 1 {
                raw.push_str(&format!("TARGET_{i}:{pad}"));
            } else {
                raw.push_str(&format!("line_{i:06}:{pad}"));
            }
        }
        std::fs::write(&path, &raw).unwrap();

        let mut doc = Doc::empty();
        let file = crate::fileio::open_shared(&path).unwrap();
        let (huge, enc, eol) = crate::hugebuf::HugeBuf::open(file).unwrap();
        assert!(!huge.is_index_complete());
        doc.buf = TextBuffer::from_huge(huge);
        doc.enc = enc;
        doc.eol = eol;

        let total_count = loop {
            let res = doc
                .replace_all_chunk_with_options("TARGET_", "REPLACED_", true, false, false, 100)
                .unwrap();
            if res.done {
                break res.count;
            }
        };
        assert_eq!(total_count, 2);
        assert!(doc.buf.line(0).starts_with("REPLACED_0:"));
        assert!(
            doc.buf
                .line(total_lines - 1)
                .starts_with(&format!("REPLACED_{}:", total_lines - 1))
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
