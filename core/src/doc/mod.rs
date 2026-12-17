// 高レベル文書API: Tauri/GUI から叩く単一エントリポイント。
// 文書本体 (TextBuffer: Small=RAM / Huge=mmap+overlay) と Undo を所有し、
// 可視行取得・編集・検索・保存を提供する。通常は全文を外へ渡さず、
// 外部変更マージ時だけ差分行を確認画面へ渡す。
//
// 列の単位: IPC境界では Unicode スカラー(char)index、内部では UTF-8 バイト col。
// 変換は to_byte / to_char が担う (グラフェムは非対応 = ネイティブ版と同じ割り切り)。
use crate::archive_ops::{ArchiveCommandOutcome, ArchiveSession};
pub use crate::archive_ops::ArchiveAssetReadPlan;
use crate::archive_port::{self, ArchivePort};
use crate::buffer::{Pos, TextBuffer};
use crate::document_assets::{
    self, AssetStorage, DiagramAssets, valid_archive_entry_path,
};
use crate::document_source::{
    classification_path, detect_image_open_as, equivalent_existing_path,
    is_binary_image_with_extension, DocumentSource, SourceKind, Target,
};
use crate::editing::{self, ByteEdit};
pub use crate::document_types::{
    DocInfo, DocKind, EditManyItem, EditManyResult, EditResult, ExternalCheck,
    ExternalMergeChange, ExternalMergeContextLine, ExternalMergePreview, FindCursor, FindOutcome,
    FindResult, MarkdownFenceChar, MarkdownFenceState, OpenAs, PosC,
    ReplaceChunkResult, SaveOutcome, WorkspaceSearchResult,
};
use crate::fileio::{self, Encoding, Eol};
use crate::merge;
use crate::preview_cache::PreviewCache;
pub use crate::folder::FolderEntry;
use crate::search_replace::{self, FindStep};
use crate::undo::UndoStack;
pub use crate::workspace_ops::FolderEntriesPlan;
use crate::workspace_ops::{self, DeleteBackupHistory, DeleteOutcome, WorkspaceTarget};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use zeroize::Zeroizing;

fn normalize_newlines(text: &str) -> std::borrow::Cow<'_, str> {
    if text.contains('\r') {
        std::borrow::Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        std::borrow::Cow::Borrowed(text)
    }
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

struct PendingExternalMerge {
    base: Vec<String>,
    mine: Vec<String>,
    theirs: Vec<String>,
    stamp: fileio::FileStamp,
    byte_len: u64,
    enc: Encoding,
    eol: Eol,
}

pub struct Doc {
    buf: TextBuffer,
    undo: UndoStack,
    enc: Encoding,
    eol: Eol,
    source: DocumentSource,
    open_as: Option<OpenAs>,
    // アーカイブ内の現在の項目へ適用した形式。`open_as` は書庫そのものの形式を保持する。
    entry_open_as: Option<OpenAs>,
    replace_progress: Option<search_replace::ReplaceProgress>, // 全置換のチャンク間進行状態
    byte_len: u64,                                             // ステータスバー表示用。開いた実体のバイト数
    is_binary: bool,
    // 小ファイルの外部変更を3-wayマージするための、最後に採用した本文。
    merge_base: Option<Vec<String>>,
    // プレビューと適用で同じ外部スナップショットを使い、確認後の再変更を検知する。
    pending_merge: Option<PendingExternalMerge>,
    archives: ArchiveSession,
    delete_backups: DeleteBackupHistory,
    diagram_assets: DiagramAssets,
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

    fn require_folder_root(&self) -> io::Result<PathBuf> {
        self.source
            .folder_root()
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("フォルダを開いていません"))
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
        let open_as = self.open_as_for_path(archive);
        self.archives.prepare_binary_read(
            &self.source.target,
            archive,
            entry,
            open_as,
            self.entry_open_as,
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
        let open_as = self.open_as_for_path(archive);
        let allow_fallback = self.archives.supports_legacy_zip_fallback(archive, open_as);
        self.archives.prepare_binary_read(
            &self.source.target,
            archive,
            entry,
            open_as,
            self.entry_open_as,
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
        let open_as = self.open_as_for_path(archive);
        let allow_fallback = self.archives.supports_legacy_zip_fallback(archive, open_as);
        self.archives.prepare_binary_read(
            &self.source.target,
            archive,
            entry,
            open_as,
            self.entry_open_as,
            crate::binary_preview::MAX_BINARY_ARCHIVE_BYTES,
            "バイナリプレビューのサイズ上限を超えています",
            allow_fallback,
        )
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

    pub fn prepare_file_asset_read(&self, path: &Path) -> io::Result<document_assets::FileAssetReadPlan> {
        document_assets::prepare_file_asset_read(&self.source.target, self.open_as, path)
    }

    pub fn read_file_asset(&self, path: &Path) -> io::Result<Vec<u8>> {
        self.read_file_asset_with_cache(path, None)
    }

    pub fn read_file_asset_with_cache(
        &self,
        path: &Path,
        cache: Option<&PreviewCache>,
    ) -> io::Result<Vec<u8>> {
        self.prepare_file_asset_read(path)?.read_with_cache(cache)
    }

    pub fn empty() -> Doc {
        Self::empty_with_archive_port(archive_port::system())
    }

    fn empty_with_archive_port(archive_port: Arc<dyn ArchivePort>) -> Doc {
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
                let mut selection = Self::empty_with_archive_port(Arc::clone(self.archives.port()));
                selection.source.root = Some(root.clone());
                selection.archives = self.archives.clone_for_selection();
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
            archives: ArchiveSession::new(archive_port),
            delete_backups: DeleteBackupHistory::default(),
            diagram_assets: DiagramAssets::default(),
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
        self.archives.clear_cached_asset();
        if let Some(root) = self.source.folder_root().map(Path::to_path_buf) {
            if let Some((archive_rel, entry_name)) = crate::folder::split_archive_entry_path(rel_path) {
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
                return Ok(Some(self.info(archive_real.to_string_lossy().into_owned())?));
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
        self.archives
            .cached_asset_len()
            .unwrap_or(text.len() as u64)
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
            workspace_ops::resolve_workspace_entry(root, rel_path)?
        };
        self.archives.set_password(path, password);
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
            Some(workspace_ops::resolve_workspace_entry(root, rel_path)?)
        };
        self.archives
            .list_for_target(&self.source, self.open_as, rel_path, resolved_rel)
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

    fn delete_entry_internal(&mut self, rel_path: &str, record_backup: bool) -> io::Result<DocInfo> {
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

    pub fn check_diagram_source(&self, path: &Path, archive_entry: Option<&str>) -> io::Result<()> {
        document_assets::check_diagram_source(
            self.display_path(),
            self.viewer_source(),
            path,
            archive_entry,
        )
    }

    pub fn read_diagram_asset(&self, requested: &Path) -> io::Result<Vec<u8>> {
        document_assets::read_diagram_asset(self.source.path(), &self.buf, requested)
    }

    pub fn save_diagram_image(
        &mut self,
        bytes: &[u8],
        mime_type: &str,
        shared: bool,
    ) -> io::Result<String> {
        let view_only = self.is_view_only();
        self.diagram_assets.save_diagram_image(
            view_only,
            AssetStorage {
                target: &mut self.source.target,
                open_as: self.open_as,
                archives: &mut self.archives,
            },
            bytes,
            mime_type,
            shared,
        )
    }

    pub fn finish_diagram_assets(&mut self) -> io::Result<()> {
        self.diagram_assets.clear_pending();
        self.cleanup_unused_images()
    }

    pub fn apply_diagram_edit(
        &mut self,
        start: PosC,
        end: PosC,
        caret_before: PosC,
        text: &str,
        expected: &str,
        expected_line: &str,
    ) -> io::Result<EditResult> {
        if start.line >= self.buf.line_count()
            || end.line >= self.buf.line_count()
            || start.line > end.line
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "図の挿入位置が変更されました",
            ));
        }
        let byte_start = self.to_byte(start);
        let byte_end = self.to_byte(end);
        if byte_start > byte_end
            || self.buf.line(start.line).as_ref() != expected_line
            || self.buf.range_text(byte_start, byte_end) != expected
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "編集対象の本文が変更されました",
            ));
        }
        self.edit(start, end, caret_before, text, false)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "閲覧専用の文書は編集できません",
                )
            })
    }

    // メモごとに画像を分けないと、同じフォルダ内のメモ同士で画像の持ち主が分からなくなる。
    pub fn save_pasted_image(&mut self, bytes: &[u8], mime_type: &str) -> io::Result<String> {
        let view_only = self.is_view_only();
        document_assets::save_pasted_image(
            view_only,
            AssetStorage {
                target: &mut self.source.target,
                open_as: self.open_as,
                archives: &mut self.archives,
            },
            bytes,
            mime_type,
        )
    }

    // 本文から参照が消えた画像を削除する。
    pub fn cleanup_unused_images(&mut self) -> io::Result<()> {
        let view_only = self.is_view_only();
        let undo_refs = self.undo.image_references();
        let replace_refs = self.replace_progress.as_ref().map(|p| &p.image_references);
        self.diagram_assets.cleanup_unused_images(
            view_only,
            &self.buf,
            undo_refs,
            replace_refs,
            AssetStorage {
                target: &mut self.source.target,
                open_as: self.open_as,
                archives: &mut self.archives,
            },
        )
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

// ---- 検索 ----
// 単一行に収まるパターンの1行内マッチ判定

#[cfg(test)]
mod tests;
