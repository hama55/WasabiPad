mod assets;
mod edit;
mod external_watch;
mod lifecycle;
mod save;
mod search;
mod workspace;

// 高レベル文書API: Tauri/GUI から叩く単一エントリポイント。
// 文書本体 (TextBuffer: Small=RAM / Huge=seek_read+overlay) と Undo を所有し、
// 可視行取得・編集・検索・保存を提供する。通常は全文を外へ渡さず、
// 外部変更マージ時だけ差分行を確認画面へ渡す。
//
// 列の単位: IPC境界では Unicode スカラー(char)index、内部では UTF-8 バイト col。
// 変換は to_byte / to_char が担う (グラフェムは非対応 = ネイティブ版と同じ割り切り)。
pub use crate::archive_ops::{ArchiveAssetReadPlan, ArchiveListPlan};
use crate::archive_ops::{ArchiveCommandOutcome, ArchiveSession};
use crate::archive_port::{self, ArchivePort};
use crate::buffer::{Pos, TextBuffer};
use crate::document_assets::{self, valid_archive_entry_path, AssetStorage, DiagramAssets};
use crate::document_source::{
    classification_path, detect_image_open_as, equivalent_existing_path,
    is_binary_image_with_extension, DocumentSource, SourceKind, Target,
};
pub use crate::document_types::{
    ClosedConfidentialArchives, DocInfo, DocKind, DocSearchOptions, EditManyItem, EditManyResult,
    EditResult, ExternalCheck, ExternalMergeChange, ExternalMergeContextLine, ExternalMergePreview,
    FindCursor, FindOutcome, FindResult, MarkdownFenceChar, MarkdownFenceState, OpenAs, PosC,
    ReplaceChunkResult, SaveOutcome, WorkspaceSearchResult,
};
use crate::editing::{self, ByteEdit};
use crate::fileio::{self, Encoding, Eol};
pub use crate::folder::FolderEntry;
use crate::merge;
use crate::preview_cache::PreviewCache;
use crate::search_replace::{self, FindStep};
use crate::undo::UndoStack;
pub use crate::workspace_ops::FolderEntriesPlan;
use crate::workspace_ops::{self, DeleteBackupHistory, DeleteOutcome, WorkspaceTarget};
pub use external_watch::{
    AckExternalPlan, ExternalMergePlan, ExternalPollLoaded, ExternalPollPlan, LoadedAckExternal,
    LoadedReload, PreparedExternalMerge, ReloadPlan,
};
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
    byte_len: u64, // ステータスバー表示用。開いた実体のバイト数
    is_binary: bool,
    // 小ファイルの外部変更を3-wayマージするための、最後に採用した本文。
    merge_base: Option<Vec<String>>,
    // プレビューと適用で同じ外部スナップショットを使い、確認後の再変更を検知する。
    pending_merge: Option<PendingExternalMerge>,
    // 本文を変更した操作ごとに単調増加するカウンタ。
    // ロック外での外部ファイル読み込み中に編集が割り込んだことを検知する。
    edit_seq: u64,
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
    pub(super) fn bump_edit_seq(&mut self) {
        self.edit_seq = self.edit_seq.wrapping_add(1);
    }

    fn open_as_for_path(&self, path: &Path) -> Option<OpenAs> {
        (self.source.display_path() == Some(path))
            .then_some(self.open_as)
            .flatten()
    }

    fn effective_open_as(&self) -> Option<OpenAs> {
        self.entry_open_as.or(self.open_as)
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

    pub fn workspace_root(&self) -> Option<PathBuf> {
        self.source.folder_root().map(Path::to_path_buf)
    }

    /// Prepare a separate document for a folder file so its I/O can run
    /// without holding the active document lock.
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
        let end = start
            .saturating_add(count)
            .min(self.buf.indexed_line_count());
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

    pub fn set_enc(&mut self, enc: Encoding) {
        self.enc = enc;
    }

    pub fn set_eol(&mut self, eol: Eol) {
        self.eol = eol;
    }

    // ---- char index <-> byte col 変換 ----
}

#[cfg(test)]
mod tests;
