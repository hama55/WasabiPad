mod excel;
mod powerpoint;
mod search;
mod word;
mod xml_util;
mod zip_package;

use std::collections::HashMap;
use std::path::Path;

use crate::protocol;
use xml_util::ParseDeadline;
use zip_package::OfficeZipPackage;

pub const MAX_OFFICE_FILE_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_OFFICE_XML_ENTRY_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_OFFICE_SHEET_XML_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_OFFICE_TOTAL_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;
pub const MAX_OFFICE_MEDIA_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_OFFICE_MEDIA_COUNT: usize = 200;
pub const EXCEL_DEFAULT_CHUNK_ROWS: usize = 200;
pub const EXCEL_MAX_CHUNK_ROWS: usize = 500;
pub const EXCEL_DEFAULT_CHUNK_COLS: usize = 100;
pub const EXCEL_MAX_CHUNK_COLS: usize = 100;
pub const PPT_DEFAULT_SLIDE_WIDTH_EMU: u64 = 12_192_000;
pub const PPT_DEFAULT_SLIDE_HEIGHT_EMU: u64 = 6_858_000;
pub const MAX_OFFICE_SEARCH_MATCHES: usize = 5_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OfficeError {
    Encrypted,
    TooLarge,
    InvalidPackage,
    InvalidPath,
    EntryNotFound,
    Timeout,
    UnsupportedFormat(String),
}

impl std::fmt::Display for OfficeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Encrypted => write!(
                f,
                "パスワードで保護されたOfficeファイルはプレビューできません"
            ),
            Self::TooLarge => write!(f, "Officeファイルのサイズ上限を超えています"),
            Self::InvalidPackage => write!(
                f,
                "Officeファイルを読み取れませんでした（破損または非対応形式）"
            ),
            Self::InvalidPath => write!(f, "Officeファイル内のパスが不正です"),
            Self::EntryNotFound => write!(f, "Officeファイル内の必要なデータが見つかりません"),
            Self::Timeout => write!(f, "Officeファイルの解析がタイムアウトしました"),
            Self::UnsupportedFormat(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for OfficeError {}

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum OfficeKind {
    Word,
    Excel,
    PowerPoint,
}

pub fn office_kind_for_extension(extension: &str) -> Option<OfficeKind> {
    let trimmed = extension.trim_start_matches('.');
    if protocol::is_word_extension(trimmed) {
        Some(OfficeKind::Word)
    } else if protocol::is_excel_extension(trimmed) {
        Some(OfficeKind::Excel)
    } else if protocol::is_powerpoint_extension(trimmed) {
        Some(OfficeKind::PowerPoint)
    } else {
        None
    }
}

pub fn office_kind_for_path(path: &Path, effective_extension: Option<&str>) -> Option<OfficeKind> {
    effective_extension
        .and_then(office_kind_for_extension)
        .or_else(|| {
            path.extension()
                .and_then(|ext| ext.to_str())
                .and_then(office_kind_for_extension)
        })
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeTextRun {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strike: bool,
    pub link_url: Option<String>,
    pub note_ref: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeTableCell {
    pub blocks: Vec<OfficeBlock>,
    pub colspan: u32,
    pub rowspan: u32,
    pub is_header: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeTableRow {
    pub cells: Vec<OfficeTableCell>,
    pub is_header: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export)]
pub enum OfficeBlock {
    Heading {
        level: u8,
        runs: Vec<OfficeTextRun>,
    },
    Paragraph {
        runs: Vec<OfficeTextRun>,
    },
    ListItem {
        ordered: bool,
        level: u8,
        runs: Vec<OfficeTextRun>,
    },
    Table {
        rows: Vec<OfficeTableRow>,
    },
    Image {
        #[serde(rename = "mediaId")]
        #[ts(rename = "mediaId")]
        media_id: String,
        #[serde(rename = "mimeType")]
        #[ts(rename = "mimeType")]
        mime_type: String,
        alt: String,
    },
    Unsupported {
        label: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeNoteItem {
    pub id: String,
    pub label: String,
    pub blocks: Vec<OfficeBlock>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct WordPageLayout {
    pub width_px: u32,
    pub height_px: u32,
    pub margin_top_px: u32,
    pub margin_right_px: u32,
    pub margin_bottom_px: u32,
    pub margin_left_px: u32,
    pub landscape: bool,
}

impl Default for WordPageLayout {
    fn default() -> Self {
        Self {
            width_px: 794,
            height_px: 1123,
            margin_top_px: 96,
            margin_right_px: 96,
            margin_bottom_px: 96,
            margin_left_px: 96,
            landscape: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeWordDocument {
    pub page_layout: WordPageLayout,
    pub blocks: Vec<OfficeBlock>,
    pub footnotes: Vec<OfficeNoteItem>,
    pub endnotes: Vec<OfficeNoteItem>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ExcelSheetVisibility {
    Visible,
    Hidden,
    VeryHidden,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ExcelSheetMeta {
    pub index: usize,
    pub name: String,
    pub visibility: ExcelSheetVisibility,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ExcelMergeRange {
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ExcelCell {
    pub col: usize,
    pub text: String,
    pub formula: Option<String>,
    pub is_uncached_formula: bool,
    pub wrap_text: bool,
    pub bold: bool,
    pub align: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ExcelRow {
    pub row_index: usize,
    pub cells: Vec<ExcelCell>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeExcelSheetChunk {
    pub sheet_index: usize,
    pub row_start: usize,
    pub row_count: usize,
    pub col_start: usize,
    pub col_count: usize,
    pub total_rows: usize,
    pub total_cols: usize,
    pub default_col_width: Option<u32>,
    pub col_widths: Vec<Option<u32>>,
    pub rows: Vec<ExcelRow>,
    pub merges: Vec<ExcelMergeRange>,
    pub warnings: Vec<String>,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeExcelWorkbook {
    pub sheets: Vec<ExcelSheetMeta>,
    pub initial_sheet: OfficeExcelSheetChunk,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeSlideBounds {
    pub x_emu: i64,
    pub y_emu: i64,
    pub width_emu: i64,
    pub height_emu: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeSlideElement {
    pub element_index: usize,
    pub bounds: Option<OfficeSlideBounds>,
    pub blocks: Vec<OfficeBlock>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeSlide {
    pub slide_number: usize,
    pub title: String,
    pub hidden: bool,
    pub elements: Vec<OfficeSlideElement>,
    pub notes: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficePowerPointPresentation {
    pub slide_width_emu: u64,
    pub slide_height_emu: u64,
    pub slides: Vec<OfficeSlide>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum OfficeSearchScope {
    All,
    ActiveSheet,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeSearchQuery {
    pub pattern: String,
    pub match_case: bool,
    pub whole_word: bool,
    pub use_regex: bool,
    pub scope: OfficeSearchScope,
    pub active_sheet_index: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export)]
pub enum OfficeSearchTarget {
    Block {
        #[serde(rename = "targetId")]
        #[ts(rename = "targetId")]
        target_id: String,
        #[serde(rename = "charStart")]
        #[ts(rename = "charStart")]
        char_start: usize,
        #[serde(rename = "charLen")]
        #[ts(rename = "charLen")]
        char_len: usize,
    },
    ExcelCell {
        #[serde(rename = "sheetIndex")]
        #[ts(rename = "sheetIndex")]
        sheet_index: usize,
        #[serde(rename = "sheetName")]
        #[ts(rename = "sheetName")]
        sheet_name: String,
        row: u32,
        col: u32,
        #[serde(rename = "cellRef")]
        #[ts(rename = "cellRef")]
        cell_ref: String,
        #[serde(rename = "charStart")]
        #[ts(rename = "charStart")]
        char_start: usize,
        #[serde(rename = "charLen")]
        #[ts(rename = "charLen")]
        char_len: usize,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeSearchMatch {
    pub index: usize,
    pub location: String,
    pub preview: String,
    pub match_start: usize,
    pub match_len: usize,
    pub hidden: bool,
    pub target: OfficeSearchTarget,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficeSearchOutcome {
    pub matches: Vec<OfficeSearchMatch>,
    pub total_matches: usize,
    pub truncated: bool,
    pub pattern_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export)]
pub enum OfficeContent {
    Word {
        document: OfficeWordDocument,
    },
    Excel {
        workbook: OfficeExcelWorkbook,
    },
    PowerPoint {
        presentation: OfficePowerPointPresentation,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OfficePreview {
    pub session_id: String,
    pub office_kind: OfficeKind,
    pub content: OfficeContent,
    pub warnings: Vec<String>,
}

pub struct ParsedOfficeDocument {
    pub office_kind: OfficeKind,
    pub initial_content: OfficeContent,
    pub warnings: Vec<String>,
    pub media: HashMap<String, Vec<u8>>,
    pub(crate) excel_state: Option<excel::ExcelParsedState>,
    pub estimated_bytes: usize,
}

impl ParsedOfficeDocument {
    pub fn new_for_test(
        office_kind: OfficeKind,
        initial_content: OfficeContent,
        media: HashMap<String, Vec<u8>>,
    ) -> Self {
        Self {
            office_kind,
            initial_content,
            warnings: Vec::new(),
            media,
            excel_state: None,
            estimated_bytes: 1024,
        }
    }

    pub fn into_preview(&self, session_id: String) -> OfficePreview {
        OfficePreview {
            session_id,
            office_kind: self.office_kind,
            content: self.initial_content.clone(),
            warnings: self.warnings.clone(),
        }
    }

    pub fn media_bytes(&self, media_id: &str) -> Option<&[u8]> {
        self.media.get(media_id).map(Vec::as_slice)
    }

    pub fn read_sheet_range(
        &self,
        sheet_index: usize,
        row_start: usize,
        row_count: usize,
        col_start: usize,
        col_count: usize,
    ) -> Result<OfficeExcelSheetChunk, OfficeError> {
        let Some(excel) = self.excel_state.as_ref() else {
            return Err(OfficeError::UnsupportedFormat(
                "Excel文書ではないためシート範囲を取得できません".to_string(),
            ));
        };
        excel.read_sheet_range(sheet_index, row_start, row_count, col_start, col_count)
    }

    pub fn search(&self, query: &OfficeSearchQuery) -> Result<OfficeSearchOutcome, OfficeError> {
        search::search_parsed_document(self, query)
    }
}

pub(crate) struct ParsedMediaDoc<T> {
    pub(crate) content: T,
    pub(crate) media: HashMap<String, Vec<u8>>,
    pub(crate) warnings: Vec<String>,
}

pub fn parse_office_document(
    bytes: &[u8],
    kind: OfficeKind,
) -> Result<ParsedOfficeDocument, OfficeError> {
    let deadline = ParseDeadline::start();
    let mut pkg = OfficeZipPackage::open(bytes)?;
    let root_rels = pkg.read_rels("", &deadline)?;
    deadline.check()?;
    let (initial_content, media, excel_state, warnings) = match kind {
        OfficeKind::Word => {
            let parsed = word::parse_word(&mut pkg, &root_rels, &deadline)?;
            (
                OfficeContent::Word {
                    document: parsed.content,
                },
                parsed.media,
                None,
                parsed.warnings,
            )
        }
        OfficeKind::Excel => {
            let (workbook, state, warnings) = excel::parse_excel(pkg, &root_rels, &deadline)?;
            (
                OfficeContent::Excel { workbook },
                HashMap::new(),
                Some(state),
                warnings,
            )
        }
        OfficeKind::PowerPoint => {
            let parsed = powerpoint::parse_powerpoint(&mut pkg, &root_rels, &deadline)?;
            (
                OfficeContent::PowerPoint {
                    presentation: parsed.content,
                },
                parsed.media,
                None,
                parsed.warnings,
            )
        }
    };
    let media_bytes: usize = media.values().map(Vec::len).sum();
    Ok(ParsedOfficeDocument {
        office_kind: kind,
        initial_content,
        warnings,
        media,
        excel_state,
        estimated_bytes: bytes.len().saturating_add(media_bytes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: Office拡張子・パスからの種別判定
    // Scenario: OOXML 6拡張子と有効拡張子指定を正しく判定し旧バイナリ形式を拒否する
    // Given: .docx/.docm/.xlsx/.xlsm/.pptx/.pptm と旧形式 .doc/.xls/.ppt
    // When: office_kind_for_extension と office_kind_for_path を呼ぶ
    // Then: OOXML のみ対応種別を返し、effective_extension が実拡張子より優先される
    #[test]
    fn resolves_office_kind_from_extension_and_effective_override() {
        assert_eq!(office_kind_for_extension("docx"), Some(OfficeKind::Word));
        assert_eq!(office_kind_for_extension(".DOCM"), Some(OfficeKind::Word));
        assert_eq!(office_kind_for_extension("xlsx"), Some(OfficeKind::Excel));
        assert_eq!(office_kind_for_extension("xlsm"), Some(OfficeKind::Excel));
        assert_eq!(
            office_kind_for_extension("pptx"),
            Some(OfficeKind::PowerPoint)
        );
        assert_eq!(
            office_kind_for_extension("pptm"),
            Some(OfficeKind::PowerPoint)
        );
        assert_eq!(office_kind_for_extension("doc"), None);
        assert_eq!(office_kind_for_extension("xls"), None);
        assert_eq!(office_kind_for_extension("ppt"), None);

        assert_eq!(
            office_kind_for_path(Path::new("book.bin"), Some("xlsx")),
            Some(OfficeKind::Excel)
        );
        assert_eq!(
            office_kind_for_path(Path::new("deck.pptx"), None),
            Some(OfficeKind::PowerPoint)
        );
    }

    // Feature: 非Excel文書でのシート範囲取得拒否
    // Scenario: Word文書に対して read_sheet_range を呼ぶ
    // Given: Word の ParsedOfficeDocument
    // When: read_sheet_range を実行する
    // Then: UnsupportedFormat エラーを返す
    #[test]
    fn read_sheet_range_rejects_non_excel_documents() {
        let doc = ParsedOfficeDocument::new_for_test(
            OfficeKind::Word,
            OfficeContent::Word {
                document: OfficeWordDocument {
                    page_layout: WordPageLayout::default(),
                    blocks: Vec::new(),
                    footnotes: Vec::new(),
                    endnotes: Vec::new(),
                },
            },
            HashMap::new(),
        );
        assert!(matches!(
            doc.read_sheet_range(0, 0, 10, 0, 10),
            Err(OfficeError::UnsupportedFormat(_))
        ));
    }
}
