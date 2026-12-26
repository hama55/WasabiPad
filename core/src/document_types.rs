use crate::encoding::{EncodingId, Eol};
use crate::folder::FolderEntry;
use serde::Serialize;

#[derive(Serialize, serde::Deserialize, Clone, Copy, PartialEq, Eq, Debug, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum OpenAs {
    Txt,
    Md,
    Csv,
    Html,
    Pdf,
    Svg,
    Png,
    Jpg,
    Gif,
    Webp,
    Bmp,
    Ico,
    Avif,
    Apng,
    Zip,
    #[serde(rename = "7z")]
    SevenZip,
    Docx,
    Xlsx,
    Pptx,
    Xls,
    #[serde(rename = "image-auto")]
    ImageAuto,
}

impl OpenAs {
    pub(crate) fn extension(self) -> Option<&'static str> {
        match self {
            Self::Txt => Some("txt"),
            Self::Md => Some("md"),
            Self::Csv => Some("csv"),
            Self::Html => Some("html"),
            Self::Pdf => Some("pdf"),
            Self::Svg => Some("svg"),
            Self::Png => Some("png"),
            Self::Jpg => Some("jpg"),
            Self::Gif => Some("gif"),
            Self::Webp => Some("webp"),
            Self::Bmp => Some("bmp"),
            Self::Ico => Some("ico"),
            Self::Avif => Some("avif"),
            Self::Apng => Some("apng"),
            Self::Zip => Some("zip"),
            Self::SevenZip => Some("7z"),
            Self::Docx => Some("docx"),
            Self::Xlsx => Some("xlsx"),
            Self::Pptx => Some("pptx"),
            Self::Xls => Some("xls"),
            Self::ImageAuto => None,
        }
    }

    pub(crate) fn is_archive(self) -> bool {
        self.extension()
            .is_some_and(crate::protocol::is_archive_extension)
    }
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum DocKind {
    Text,
    Archive,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase", export)]
pub struct ClosedConfidentialArchives {
    pub archive_paths: Vec<String>,
    pub workspace_rel_paths: Vec<String>,
    pub cleared_active_doc: bool,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct DocInfo {
    pub kind: DocKind,
    pub line_count: usize,
    pub indexed_line_count: usize,
    pub line_count_estimated: bool,
    pub index_id: u64,
    pub enc: EncodingId,
    pub eol: Eol,
    pub path: String,
    pub entries: Option<Vec<String>>,
    pub folder_entries: Option<Vec<FolderEntry>>,
    pub folder_root: Option<String>,
    pub view_only: bool,
    pub is_binary: bool,
    pub byte_len: u64,
    pub is_huge: bool,
    pub modified_at: Option<u64>,
    pub effective_extension: Option<String>,
}

#[derive(Serialize, Clone, Debug, ts_rs::TS)]
#[ts(export)]
pub struct DocumentIndexProgress {
    pub index_id: u64,
    pub line_count: usize,
    pub indexed_line_count: usize,
    pub indexed_bytes: u64,
    pub total_bytes: u64,
    pub estimated: bool,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum SaveProgressPhase {
    Writing,
    Syncing,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, ts_rs::TS)]
#[ts(export)]
pub struct DocumentSaveProgress {
    pub written: u64,
    pub total: u64,
    pub percent: u8,
    pub phase: SaveProgressPhase,
}

#[derive(Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq, ts_rs::TS)]
#[ts(export, rename = "Pos")]
pub struct PosC {
    pub line: usize,
    pub col: usize,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct EditResult {
    pub caret: PosC,
    pub line_count: usize,
}

#[derive(serde::Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct EditManyItem {
    pub start: PosC,
    pub end: PosC,
    pub text: String,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct EditManyResult {
    pub carets: Vec<PosC>,
    pub line_count: usize,
}

pub struct Entry {
    pub name: String, // 相対パス ("sub/a.txt") またはシート名
    pub text: String,
    pub is_binary: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DocSearchOptions {
    pub match_case: bool,
    pub use_regex: bool,
    pub whole_word: bool,
}

impl DocSearchOptions {
    pub const fn case_sensitive(match_case: bool) -> Self {
        Self {
            match_case,
            use_regex: false,
            whole_word: false,
        }
    }
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct FindResult {
    pub start: PosC,
    pub end: PosC,
}

#[derive(Clone, Serialize, Debug, PartialEq, Eq, ts_rs::TS)]
#[ts(export)]
pub struct DocSearchHit {
    pub start: PosC,
    pub end: PosC,
    pub preview: String,
    pub highlight: [usize; 2],
}

#[derive(Clone, Serialize, Debug, PartialEq, Eq, ts_rs::TS)]
#[serde(tag = "kind")]
#[ts(export)]
pub enum DocFindOutcome {
    Found { start: PosC, end: PosC },
    NotFound,
    Cancelled,
}

#[derive(Clone, Serialize, Debug, ts_rs::TS)]
#[ts(export)]
pub struct DocFindProgress {
    pub search_id: u32,
    pub scanned_bytes: u64,
    pub total_bytes: u64,
    pub scanned_lines: usize,
    pub total_lines: usize,
}

#[derive(Clone, Serialize, Debug, ts_rs::TS)]
#[ts(export)]
pub struct DocSearchAllBatch {
    pub search_id: u32,
    pub hits: Vec<DocSearchHit>,
    pub total_found: usize,
    pub scanned_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Clone, Serialize, Debug, ts_rs::TS)]
#[ts(export)]
pub struct DocSearchAllOutcome {
    pub search_id: u32,
    pub hits: Vec<DocSearchHit>,
    pub total_found: usize,
    pub truncated: bool,
    pub cancelled: bool,
    pub pattern_error: Option<String>,
    pub scanned_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Serialize, Clone, ts_rs::TS)]
#[ts(export)]
pub struct WorkspaceSearchResult {
    pub rel_path: String,
    pub line: usize,
    pub col: usize,
    pub preview: String,
    pub highlights: Vec<[usize; 2]>,
    pub is_filename: bool,
    pub score: i32,
}

#[derive(Serialize, serde::Deserialize, Clone, Copy, ts_rs::TS)]
#[ts(export)]
pub struct FindCursor {
    pub wrapped: bool,
    pub line: usize,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(tag = "kind")]
#[ts(export)]
pub enum FindOutcome {
    Found { start: PosC, end: PosC },
    More { cursor: FindCursor },
    NotFound,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[ts(export)]
pub enum ExternalCheck {
    Unchanged,
    Reloaded { info: DocInfo },
    Missing { path: String },
    Conflict,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug, ts_rs::TS)]
#[ts(export)]
pub struct ExternalMergeContextLine {
    pub text: String,
    pub mine_line: usize,
    pub theirs_line: usize,
}

#[derive(Serialize, Clone, ts_rs::TS)]
#[ts(export)]
pub struct ExternalMergeChange {
    pub start_line: usize,
    pub mine_start_line: usize,
    pub theirs_start_line: usize,
    pub before: Vec<ExternalMergeContextLine>,
    pub mine: Vec<String>,
    pub theirs: Vec<String>,
    pub after: Vec<ExternalMergeContextLine>,
    pub conflict: bool,
}

#[derive(Serialize, Clone, ts_rs::TS)]
#[ts(export)]
pub struct ExternalMergePreview {
    pub changes: Vec<ExternalMergeChange>,
    pub conflict_count: usize,
}

#[derive(Serialize, Debug, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[ts(export)]
pub enum SaveOutcome {
    Saved {
        modified_at: Option<u64>,
    },
    SavedWithWarning {
        warning: String,
        modified_at: Option<u64>,
    },
    Conflict {
        saved_to: String,
    },
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct ReplaceChunkResult {
    pub done: bool,
    pub count: usize,
    pub caret: PosC,
    pub line_count: usize,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug, ts_rs::TS)]
#[ts(export)]
pub enum MarkdownFenceChar {
    #[serde(rename = "`")]
    Backtick,
    #[serde(rename = "~")]
    Tilde,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug, ts_rs::TS)]
#[ts(export)]
pub struct MarkdownFenceState {
    pub char: MarkdownFenceChar,
    pub length: usize,
}
