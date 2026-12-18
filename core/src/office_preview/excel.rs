use quick_xml::events::Event;
use quick_xml::Reader;
use std::collections::HashMap;
use std::ops::ControlFlow;

const MAX_COL_WIDTH_RANGES: usize = 2048;

#[derive(Clone, Copy)]
struct ColWidthRange {
    min_col: usize,
    max_col: usize,
    width_px: Option<u32>,
}

fn excel_col_width_to_px(width: f64) -> Option<u32> {
    if !width.is_finite() || width <= 0.0 {
        return None;
    }
    Some(((width * 8.0 + 12.0).round() as i64).clamp(24, 600) as u32)
}

pub(crate) fn col_index_to_letters(mut col: usize) -> String {
    let mut chars = Vec::new();
    loop {
        chars.push((b'A' + (col % 26) as u8) as char);
        if col < 26 {
            break;
        }
        col = col / 26 - 1;
    }
    chars.into_iter().rev().collect()
}

use super::xml_util::{
    attr_rel_id, attr_value, decode_xml_bytes, local_name, resolve_general_ref, text_content,
    ParseDeadline, MAX_OFFICE_XML_DEPTH,
};
use super::zip_package::{find_rel_target, OfficeZipPackage, RelTarget};
use super::{
    ExcelCell, ExcelMergeRange, ExcelRow, ExcelSheetMeta, ExcelSheetVisibility, OfficeError,
    OfficeExcelSheetChunk, OfficeExcelWorkbook, EXCEL_DEFAULT_CHUNK_COLS, EXCEL_DEFAULT_CHUNK_ROWS,
    EXCEL_MAX_CHUNK_COLS, EXCEL_MAX_CHUNK_ROWS, MAX_OFFICE_SHEET_XML_BYTES,
    MAX_OFFICE_XML_ENTRY_BYTES,
};

#[derive(Clone, Default)]
struct CellStyleInfo {
    num_fmt_id: u32,
    bold: bool,
    wrap_text: bool,
    align: Option<String>,
}

#[derive(Clone, Default)]
struct ExcelStyles {
    custom_num_fmts: HashMap<u32, String>,
    cell_xfs: Vec<CellStyleInfo>,
}

pub(crate) const MAX_EXCEL_ROWS: usize = 1_048_576;
pub(crate) const MAX_EXCEL_COLS: usize = 16_384;

fn resolve_row_index(raw: Option<String>, fallback: usize) -> Result<usize, OfficeError> {
    if let Some(val) = raw {
        let n = val
            .parse::<usize>()
            .map_err(|_| OfficeError::InvalidPackage)?;
        if n == 0 || n > MAX_EXCEL_ROWS {
            return Err(OfficeError::InvalidPackage);
        }
        Ok(n - 1)
    } else if fallback >= MAX_EXCEL_ROWS {
        Err(OfficeError::InvalidPackage)
    } else {
        Ok(fallback)
    }
}

fn resolve_col_index(raw: Option<String>, fallback: usize) -> Result<usize, OfficeError> {
    if let Some(cell_ref) = raw {
        let (_, col) = parse_cell_ref(&cell_ref).ok_or(OfficeError::InvalidPackage)?;
        Ok(col)
    } else if fallback >= MAX_EXCEL_COLS {
        Err(OfficeError::InvalidPackage)
    } else {
        Ok(fallback)
    }
}

pub(crate) struct ExcelParsedState {
    sheets: Vec<ExcelSheetMeta>,
    sheet_paths: Vec<Option<String>>,
    shared_strings: Vec<String>,
    styles: ExcelStyles,
    date1904: bool,
    pkg: OfficeZipPackage,
}

impl ExcelParsedState {
    pub(crate) fn sheets(&self) -> &[ExcelSheetMeta] {
        &self.sheets
    }

    pub(crate) fn initial_decompressed_bytes(&self) -> usize {
        self.pkg.decompressed_total()
    }

    pub(crate) fn visit_sheet_cells<F>(
        &self,
        sheet_index: usize,
        deadline: &ParseDeadline,
        decompressed_budget: &mut usize,
        mut on_cell: F,
    ) -> Result<(), OfficeError>
    where
        F: FnMut(usize, usize, &ExcelCell) -> ControlFlow<()>,
    {
        let Some(sheet_path) = self.sheet_paths.get(sheet_index).and_then(|p| p.as_deref()) else {
            return Ok(());
        };
        let raw = self.pkg.read_entry_with_budget(
            sheet_path,
            MAX_OFFICE_SHEET_XML_BYTES,
            decompressed_budget,
        )?;
        let xml = decode_xml_bytes(&raw);
        let mut reader = Reader::from_str(xml.as_ref());
        let mut buf = Vec::new();

        let mut current_row_idx: usize = 0;
        let mut in_row = false;
        let mut next_col_idx: usize = 0;
        let mut in_c = false;
        let mut c_col: usize = 0;
        let mut c_type = String::new();
        let mut c_style_idx: Option<usize> = None;
        let mut in_v = false;
        let mut in_f = false;
        let mut in_is = false;
        let mut in_is_t = false;
        let mut c_val = String::new();
        let mut c_formula: Option<String> = None;
        let mut depth = 0usize;

        loop {
            deadline.check()?;
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(ref e)) => {
                    depth += 1;
                    if depth > MAX_OFFICE_XML_DEPTH {
                        return Err(OfficeError::InvalidPackage);
                    }
                    let qname = e.name();
                    let name = local_name(qname.as_ref());
                    match name {
                        b"row" => {
                            in_row = true;
                            current_row_idx =
                                resolve_row_index(attr_value(e, &reader, b"r"), current_row_idx)?;
                            next_col_idx = 0;
                        }
                        b"c" if in_row => {
                            in_c = true;
                            c_col = resolve_col_index(attr_value(e, &reader, b"r"), next_col_idx)?;
                            next_col_idx = c_col.saturating_add(1);
                            c_type = attr_value(e, &reader, b"t").unwrap_or_default();
                            c_style_idx = attr_value(e, &reader, b"s").and_then(|v| v.parse().ok());
                            c_val.clear();
                            c_formula = None;
                        }
                        b"v" if in_c => in_v = true,
                        b"f" if in_c => {
                            in_f = true;
                            c_formula = Some(String::new());
                        }
                        b"is" if in_c => in_is = true,
                        b"t" if in_is => in_is_t = true,
                        _ => {}
                    }
                }
                Ok(Event::Empty(ref e)) => {
                    let qname = e.name();
                    let name = local_name(qname.as_ref());
                    match name {
                        b"row" => {
                            let r =
                                resolve_row_index(attr_value(e, &reader, b"r"), current_row_idx)?;
                            current_row_idx = r.saturating_add(1);
                        }
                        b"c" if in_row => {
                            let col =
                                resolve_col_index(attr_value(e, &reader, b"r"), next_col_idx)?;
                            next_col_idx = col.saturating_add(1);
                        }
                        _ => {}
                    }
                }
                Ok(Event::Text(ref e)) => {
                    if in_v || in_is_t {
                        if let Some(t) = text_content(e) {
                            c_val.push_str(&t);
                        }
                    } else if in_f {
                        if let Some(t) = text_content(e) {
                            if let Some(f) = c_formula.as_mut() {
                                f.push_str(&t);
                            }
                        }
                    }
                }
                Ok(Event::GeneralRef(ref e)) => {
                    if let Some(t) = resolve_general_ref(e) {
                        if in_v || in_is_t {
                            c_val.push_str(&t);
                        } else if in_f {
                            if let Some(f) = c_formula.as_mut() {
                                f.push_str(&t);
                            }
                        }
                    }
                }
                Ok(Event::End(ref e)) => {
                    depth = depth.saturating_sub(1);
                    let qname = e.name();
                    let name = local_name(qname.as_ref());
                    match name {
                        b"v" => in_v = false,
                        b"f" => in_f = false,
                        b"is" => {
                            in_is = false;
                            in_is_t = false;
                        }
                        b"t" if in_is => in_is_t = false,
                        b"c" if in_c => {
                            in_c = false;
                            if let Some(cell) = build_excel_cell(
                                c_col,
                                &c_type,
                                &c_val,
                                c_formula.take(),
                                c_style_idx,
                                &self.shared_strings,
                                &self.styles,
                                self.date1904,
                            ) {
                                if on_cell(current_row_idx, c_col, &cell).is_break() {
                                    break;
                                }
                            }
                        }
                        b"row" if in_row => {
                            in_row = false;
                            current_row_idx = current_row_idx.saturating_add(1);
                        }
                        _ => {}
                    }
                }
                Ok(Event::Eof) => break,
                Err(_) => return Err(OfficeError::InvalidPackage),
                _ => {}
            }
            buf.clear();
        }
        Ok(())
    }

    pub(crate) fn read_sheet_range(
        &self,
        sheet_index: usize,
        row_start: usize,
        row_count: usize,
        col_start: usize,
        col_count: usize,
    ) -> Result<OfficeExcelSheetChunk, OfficeError> {
        if sheet_index >= self.sheets.len() {
            return Err(OfficeError::EntryNotFound);
        }
        let clamped_rows = row_count.clamp(1, EXCEL_MAX_CHUNK_ROWS);
        let clamped_cols = col_count.clamp(1, EXCEL_MAX_CHUNK_COLS);
        let Some(sheet_path) = self.sheet_paths.get(sheet_index).and_then(|p| p.as_deref()) else {
            return Ok(OfficeExcelSheetChunk {
                sheet_index,
                row_start,
                row_count: 0,
                col_start,
                col_count: 0,
                total_rows: 0,
                total_cols: 0,
                default_col_width: None,
                col_widths: Vec::new(),
                rows: Vec::new(),
                merges: Vec::new(),
                warnings: vec![
                    "このシートはグラフシート等のため表データを表示できません".to_string()
                ],
                truncated: false,
            });
        };
        let deadline = ParseDeadline::start();
        let mut budget = self.pkg.decompressed_total();
        let raw =
            self.pkg
                .read_entry_with_budget(sheet_path, MAX_OFFICE_SHEET_XML_BYTES, &mut budget)?;
        parse_worksheet_chunk(
            &raw,
            sheet_index,
            row_start,
            clamped_rows,
            col_start,
            clamped_cols,
            &self.shared_strings,
            &self.styles,
            self.date1904,
            &deadline,
        )
    }
}

pub(crate) fn parse_excel(
    mut pkg: OfficeZipPackage,
    root_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<(OfficeExcelWorkbook, ExcelParsedState, Vec<String>), OfficeError> {
    let wb_path = find_rel_target(root_rels, "/officeDocument", "xl/workbook.xml");

    let wb_rels = pkg.read_rels(&wb_path, deadline)?;
    let wb_bytes = pkg.read_entry(&wb_path, MAX_OFFICE_XML_ENTRY_BYTES)?;
    let WorkbookMeta {
        sheets,
        sheet_paths,
        date1904,
    } = parse_workbook_meta(&wb_bytes, &wb_rels, deadline)?;
    let shared_strings = parse_shared_strings(&mut pkg, &wb_rels, deadline)?;
    let styles = parse_styles(&mut pkg, &wb_rels, deadline)?;

    let state = ExcelParsedState {
        sheets: sheets.clone(),
        sheet_paths,
        shared_strings,
        styles,
        date1904,
        pkg,
    };

    let initial_sheet = if sheets.is_empty() {
        OfficeExcelSheetChunk {
            sheet_index: 0,
            row_start: 0,
            row_count: 0,
            col_start: 0,
            col_count: 0,
            total_rows: 0,
            total_cols: 0,
            default_col_width: None,
            col_widths: Vec::new(),
            rows: Vec::new(),
            merges: Vec::new(),
            warnings: Vec::new(),
            truncated: false,
        }
    } else {
        state.read_sheet_range(0, 0, EXCEL_DEFAULT_CHUNK_ROWS, 0, EXCEL_DEFAULT_CHUNK_COLS)?
    };

    Ok((
        OfficeExcelWorkbook {
            sheets,
            initial_sheet,
        },
        state,
        Vec::new(),
    ))
}

struct WorkbookMeta {
    sheets: Vec<ExcelSheetMeta>,
    sheet_paths: Vec<Option<String>>,
    date1904: bool,
}

fn parse_workbook_meta(
    bytes: &[u8],
    wb_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<WorkbookMeta, OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut sheets = Vec::new();
    let mut paths = Vec::new();
    let mut date1904 = false;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"workbookPr" {
                    if let Some(val) = attr_value(e, &reader, b"date1904") {
                        date1904 = val == "1" || val.eq_ignore_ascii_case("true");
                    }
                } else if name == b"sheet" {
                    let sheet_name = attr_value(e, &reader, b"name")
                        .unwrap_or_else(|| format!("Sheet{}", sheets.len() + 1));
                    let visibility = match attr_value(e, &reader, b"state").as_deref() {
                        Some("hidden") => ExcelSheetVisibility::Hidden,
                        Some("veryHidden") => ExcelSheetVisibility::VeryHidden,
                        _ => ExcelSheetVisibility::Visible,
                    };
                    let target = attr_rel_id(e, &reader)
                        .and_then(|rid| wb_rels.get(&rid))
                        .filter(|rel| !rel.external && !rel.rel_type.ends_with("/chartsheet"))
                        .map(|rel| rel.target.clone());
                    sheets.push(ExcelSheetMeta {
                        index: sheets.len(),
                        name: sheet_name,
                        visibility,
                    });
                    paths.push(target);
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    Ok(WorkbookMeta {
        sheets,
        sheet_paths: paths,
        date1904,
    })
}

fn parse_shared_strings(
    pkg: &mut OfficeZipPackage,
    wb_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<Vec<String>, OfficeError> {
    let path = find_rel_target(wb_rels, "/sharedStrings", "xl/sharedStrings.xml");
    let Some(bytes) = pkg.read_entry_optional(&path, MAX_OFFICE_XML_ENTRY_BYTES)? else {
        return Ok(Vec::new());
    };
    let xml = decode_xml_bytes(&bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut out = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut rph_depth = 0usize;
    let mut current = String::new();

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"si" {
                    in_si = true;
                    current.clear();
                } else if in_si && name == b"rPh" {
                    rph_depth += 1;
                } else if in_si && rph_depth == 0 && name == b"t" {
                    in_t = true;
                }
            }
            Ok(Event::Text(ref e)) if in_t && rph_depth == 0 => {
                if let Some(t) = text_content(e) {
                    current.push_str(&t);
                }
            }
            Ok(Event::GeneralRef(ref e)) if in_t && rph_depth == 0 => {
                if let Some(t) = resolve_general_ref(e) {
                    current.push_str(&t);
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"si" && in_si {
                    in_si = false;
                    out.push(std::mem::take(&mut current));
                } else if name == b"rPh" {
                    rph_depth = rph_depth.saturating_sub(1);
                } else if name == b"t" {
                    in_t = false;
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(out)
}

fn parse_styles(
    pkg: &mut OfficeZipPackage,
    wb_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<ExcelStyles, OfficeError> {
    let path = find_rel_target(wb_rels, "/styles", "xl/styles.xml");
    let Some(bytes) = pkg.read_entry_optional(&path, MAX_OFFICE_XML_ENTRY_BYTES)? else {
        return Ok(ExcelStyles::default());
    };
    let xml = decode_xml_bytes(&bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut styles = ExcelStyles::default();
    let mut fonts_bold: Vec<bool> = Vec::new();
    let mut in_fonts = false;
    let mut in_font = false;
    let mut font_bold = false;
    let mut in_cell_xfs = false;
    let mut current_xf: Option<CellStyleInfo> = None;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"numFmt" => {
                        if let (Some(id), Some(code)) = (
                            attr_value(e, &reader, b"numFmtId").and_then(|v| v.parse::<u32>().ok()),
                            attr_value(e, &reader, b"formatCode"),
                        ) {
                            styles.custom_num_fmts.insert(id, code);
                        }
                    }
                    b"fonts" => in_fonts = true,
                    b"font" if in_fonts => {
                        in_font = true;
                        font_bold = false;
                    }
                    b"b" if in_font => {
                        font_bold = !matches!(
                            attr_value(e, &reader, b"val").as_deref(),
                            Some("0") | Some("false")
                        );
                    }
                    b"cellXfs" => in_cell_xfs = true,
                    b"xf" if in_cell_xfs => {
                        let num_fmt_id = attr_value(e, &reader, b"numFmtId")
                            .and_then(|v| v.parse::<u32>().ok())
                            .unwrap_or(0);
                        let font_id = attr_value(e, &reader, b"fontId")
                            .and_then(|v| v.parse::<usize>().ok())
                            .unwrap_or(0);
                        let bold = fonts_bold.get(font_id).copied().unwrap_or(false);
                        current_xf = Some(CellStyleInfo {
                            num_fmt_id,
                            bold,
                            wrap_text: false,
                            align: None,
                        });
                    }
                    b"alignment" if current_xf.is_some() => {
                        if let Some(xf) = current_xf.as_mut() {
                            if let Some(wrap) = attr_value(e, &reader, b"wrapText") {
                                xf.wrap_text = wrap == "1" || wrap.eq_ignore_ascii_case("true");
                            }
                            if let Some(h) = attr_value(e, &reader, b"horizontal") {
                                xf.align = normalize_align(&h);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"numFmt" => {
                        if let (Some(id), Some(code)) = (
                            attr_value(e, &reader, b"numFmtId").and_then(|v| v.parse::<u32>().ok()),
                            attr_value(e, &reader, b"formatCode"),
                        ) {
                            styles.custom_num_fmts.insert(id, code);
                        }
                    }
                    b"font" if in_fonts => {
                        fonts_bold.push(false);
                    }
                    b"b" if in_font => {
                        font_bold = !matches!(
                            attr_value(e, &reader, b"val").as_deref(),
                            Some("0") | Some("false")
                        );
                    }
                    b"xf" if in_cell_xfs => {
                        let num_fmt_id = attr_value(e, &reader, b"numFmtId")
                            .and_then(|v| v.parse::<u32>().ok())
                            .unwrap_or(0);
                        let font_id = attr_value(e, &reader, b"fontId")
                            .and_then(|v| v.parse::<usize>().ok())
                            .unwrap_or(0);
                        let bold = fonts_bold.get(font_id).copied().unwrap_or(false);
                        styles.cell_xfs.push(CellStyleInfo {
                            num_fmt_id,
                            bold,
                            wrap_text: false,
                            align: None,
                        });
                    }
                    b"alignment" if current_xf.is_some() => {
                        if let Some(xf) = current_xf.as_mut() {
                            if let Some(wrap) = attr_value(e, &reader, b"wrapText") {
                                xf.wrap_text = wrap == "1" || wrap.eq_ignore_ascii_case("true");
                            }
                            if let Some(h) = attr_value(e, &reader, b"horizontal") {
                                xf.align = normalize_align(&h);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"fonts" => in_fonts = false,
                    b"font" if in_font => {
                        in_font = false;
                        fonts_bold.push(font_bold);
                    }
                    b"cellXfs" => in_cell_xfs = false,
                    b"xf" if in_cell_xfs => {
                        if let Some(xf) = current_xf.take() {
                            styles.cell_xfs.push(xf);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(styles)
}

fn normalize_align(raw: &str) -> Option<String> {
    match raw.to_ascii_lowercase().as_str() {
        "left" => Some("left".to_string()),
        "center" | "centercontinuous" => Some("center".to_string()),
        "right" => Some("right".to_string()),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn parse_worksheet_chunk(
    bytes: &[u8],
    sheet_index: usize,
    row_start: usize,
    row_count: usize,
    col_start: usize,
    col_count: usize,
    shared_strings: &[String],
    styles: &ExcelStyles,
    date1904: bool,
    deadline: &ParseDeadline,
) -> Result<OfficeExcelSheetChunk, OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let row_end = row_start.saturating_add(row_count);
    let col_end = col_start.saturating_add(col_count);

    let mut total_rows = 0usize;
    let mut total_cols = 0usize;
    let mut default_col_width: Option<u32> = None;
    let mut col_width_ranges: Vec<ColWidthRange> = Vec::new();
    let mut rows_out: Vec<ExcelRow> = Vec::new();
    let mut merges: Vec<ExcelMergeRange> = Vec::new();
    let mut has_drawing = false;

    let mut current_row_idx: usize = 0;
    let mut in_row = false;
    let mut row_in_window = false;
    let mut current_row_cells: Vec<ExcelCell> = Vec::new();
    let mut next_col_idx: usize = 0;

    let mut in_c = false;
    let mut c_col: usize = 0;
    let mut c_type = String::new();
    let mut c_style_idx: Option<usize> = None;
    let mut in_v = false;
    let mut in_f = false;
    let mut in_is = false;
    let mut in_is_t = false;
    let mut c_val = String::new();
    let mut c_formula: Option<String> = None;
    let mut depth = 0usize;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                depth += 1;
                if depth > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"row" => {
                        in_row = true;
                        let r = resolve_row_index(attr_value(e, &reader, b"r"), current_row_idx)?;
                        current_row_idx = r;
                        total_rows = total_rows.max(r.saturating_add(1));
                        row_in_window = r >= row_start && r < row_end;
                        current_row_cells.clear();
                        next_col_idx = 0;
                    }
                    b"c" if in_row => {
                        in_c = true;
                        c_col = resolve_col_index(attr_value(e, &reader, b"r"), next_col_idx)?;
                        next_col_idx = c_col.saturating_add(1);
                        total_cols = total_cols.max(c_col.saturating_add(1));
                        c_type = attr_value(e, &reader, b"t").unwrap_or_default();
                        c_style_idx = attr_value(e, &reader, b"s").and_then(|v| v.parse().ok());
                        c_val.clear();
                        c_formula = None;
                    }
                    b"v" if in_c && row_in_window && c_col >= col_start && c_col < col_end => {
                        in_v = true;
                    }
                    b"f" if in_c && row_in_window && c_col >= col_start && c_col < col_end => {
                        in_f = true;
                        c_formula = Some(String::new());
                    }
                    b"is" if in_c && row_in_window && c_col >= col_start && c_col < col_end => {
                        in_is = true;
                    }
                    b"t" if in_is => in_is_t = true,
                    b"drawing" | b"legacyDrawing" => has_drawing = true,
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"sheetFormatPr" => {
                        let raw_w = attr_value(e, &reader, b"defaultColWidth")
                            .or_else(|| attr_value(e, &reader, b"baseColWidth"))
                            .and_then(|v| v.parse::<f64>().ok());
                        if let Some(w) = raw_w.and_then(excel_col_width_to_px) {
                            default_col_width = Some(w);
                        }
                    }
                    b"col" => {
                        if col_width_ranges.len() < MAX_COL_WIDTH_RANGES {
                            if let (Some(min_1), Some(max_1)) = (
                                attr_value(e, &reader, b"min")
                                    .and_then(|v| v.parse::<usize>().ok()),
                                attr_value(e, &reader, b"max")
                                    .and_then(|v| v.parse::<usize>().ok()),
                            ) {
                                if min_1 >= 1 && max_1 >= min_1 {
                                    let hidden =
                                        attr_value(e, &reader, b"hidden").is_some_and(|v| {
                                            v == "1" || v.eq_ignore_ascii_case("true")
                                        });
                                    let raw_w = attr_value(e, &reader, b"width")
                                        .and_then(|v| v.parse::<f64>().ok());
                                    let width_px = if hidden && raw_w.is_none_or(|w| w <= 0.0) {
                                        None
                                    } else {
                                        raw_w.and_then(excel_col_width_to_px)
                                    };
                                    col_width_ranges.push(ColWidthRange {
                                        min_col: min_1 - 1,
                                        max_col: (max_1 - 1).min(MAX_EXCEL_COLS - 1),
                                        width_px,
                                    });
                                }
                            }
                        }
                    }
                    b"mergeCell" => {
                        if let Some(range) =
                            attr_value(e, &reader, b"ref").and_then(|r| parse_merge_range(&r))
                        {
                            total_rows = total_rows.max(range.end_row.saturating_add(1));
                            total_cols = total_cols.max(range.end_col.saturating_add(1));
                            merges.push(range);
                        }
                    }
                    b"drawing" | b"legacyDrawing" => has_drawing = true,
                    b"row" => {
                        let r = resolve_row_index(attr_value(e, &reader, b"r"), current_row_idx)?;
                        total_rows = total_rows.max(r.saturating_add(1));
                        current_row_idx = r.saturating_add(1);
                    }
                    b"c" if in_row => {
                        let col = resolve_col_index(attr_value(e, &reader, b"r"), next_col_idx)?;
                        next_col_idx = col.saturating_add(1);
                        total_cols = total_cols.max(col.saturating_add(1));
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(ref e)) => {
                if in_v {
                    if let Some(t) = text_content(e) {
                        c_val.push_str(&t);
                    }
                } else if in_f {
                    if let Some(t) = text_content(e) {
                        if let Some(f) = c_formula.as_mut() {
                            f.push_str(&t);
                        }
                    }
                } else if in_is_t {
                    if let Some(t) = text_content(e) {
                        c_val.push_str(&t);
                    }
                }
            }
            Ok(Event::GeneralRef(ref e)) => {
                if let Some(t) = resolve_general_ref(e) {
                    if in_v || in_is_t {
                        c_val.push_str(&t);
                    } else if in_f {
                        if let Some(f) = c_formula.as_mut() {
                            f.push_str(&t);
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                depth = depth.saturating_sub(1);
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"v" => in_v = false,
                    b"f" => in_f = false,
                    b"is" => {
                        in_is = false;
                        in_is_t = false;
                    }
                    b"t" if in_is => in_is_t = false,
                    b"c" if in_c => {
                        in_c = false;
                        if row_in_window && c_col >= col_start && c_col < col_end {
                            if let Some(cell) = build_excel_cell(
                                c_col,
                                &c_type,
                                &c_val,
                                c_formula.take(),
                                c_style_idx,
                                shared_strings,
                                styles,
                                date1904,
                            ) {
                                current_row_cells.push(cell);
                            }
                        }
                    }
                    b"row" if in_row => {
                        in_row = false;
                        if row_in_window && !current_row_cells.is_empty() {
                            rows_out.push(ExcelRow {
                                row_index: current_row_idx,
                                cells: std::mem::take(&mut current_row_cells),
                            });
                        }
                        current_row_idx = current_row_idx.saturating_add(1);
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }

    let mut warnings = Vec::new();
    if has_drawing {
        warnings.push(
            "このシートには図形またはグラフが含まれています（標準プレビューでは表データのみ表示）"
                .to_string(),
        );
    }
    let truncated = row_end < total_rows || col_end < total_cols;

    let out_col_count = col_count.min(total_cols.saturating_sub(col_start));
    let mut col_widths = Vec::with_capacity(out_col_count);
    for offset in 0..out_col_count {
        let abs_col = col_start.saturating_add(offset);
        let width_px = col_width_ranges
            .iter()
            .rev()
            .find(|r| abs_col >= r.min_col && abs_col <= r.max_col)
            .and_then(|r| r.width_px);
        col_widths.push(width_px);
    }

    Ok(OfficeExcelSheetChunk {
        sheet_index,
        row_start,
        row_count: row_count.min(total_rows.saturating_sub(row_start)),
        col_start,
        col_count: out_col_count,
        total_rows,
        total_cols,
        default_col_width,
        col_widths,
        rows: rows_out,
        merges,
        warnings,
        truncated,
    })
}

#[allow(clippy::too_many_arguments)]
fn build_excel_cell(
    col: usize,
    c_type: &str,
    c_val: &str,
    formula: Option<String>,
    style_idx: Option<usize>,
    shared_strings: &[String],
    styles: &ExcelStyles,
    date1904: bool,
) -> Option<ExcelCell> {
    let style = style_idx.and_then(|i| styles.cell_xfs.get(i));
    let mut is_uncached_formula = false;
    let text = if c_val.is_empty() {
        if let Some(ref f) = formula {
            if !f.is_empty() {
                is_uncached_formula = true;
                format!("={f}")
            } else {
                return None;
            }
        } else {
            return None;
        }
    } else {
        match c_type {
            "s" => c_val
                .trim()
                .parse::<usize>()
                .ok()
                .and_then(|idx| shared_strings.get(idx))
                .cloned()
                .unwrap_or_default(),
            "b" => if c_val.trim() == "1" { "TRUE" } else { "FALSE" }.to_string(),
            "inlineStr" | "str" | "e" => c_val.to_string(),
            _ => format_numeric_cell(c_val, style, styles, date1904),
        }
    };

    let wrap_text = style.map(|s| s.wrap_text).unwrap_or(false) || text.contains('\n');
    let bold = style.map(|s| s.bold).unwrap_or(false);
    let align = style.and_then(|s| s.align.clone()).or_else(|| {
        if matches!(c_type, "" | "n") && !is_uncached_formula {
            Some("right".to_string())
        } else {
            None
        }
    });

    Some(ExcelCell {
        col,
        text,
        formula: formula.filter(|f| !f.is_empty()),
        is_uncached_formula,
        wrap_text,
        bold,
        align,
    })
}

fn format_numeric_cell(
    raw: &str,
    style: Option<&CellStyleInfo>,
    styles: &ExcelStyles,
    date1904: bool,
) -> String {
    let Ok(num) = raw.trim().parse::<f64>() else {
        return raw.to_string();
    };
    let num_fmt_id = style.map(|s| s.num_fmt_id).unwrap_or(0);
    let custom_code = styles.custom_num_fmts.get(&num_fmt_id).map(String::as_str);

    if is_date_format(num_fmt_id, custom_code) {
        if let Some(formatted) =
            format_excel_serial_date(num, date1904, has_time_format(num_fmt_id, custom_code))
        {
            return formatted;
        }
    }
    if is_percent_format(num_fmt_id, custom_code) {
        let pct = num * 100.0;
        if (pct - pct.round()).abs() < 1e-9 && pct.abs() < 1e15 {
            return format!("{}%", pct.round() as i64);
        }
        return format!("{:.2}%", pct);
    }
    if (num - num.round()).abs() < 1e-9 && num.abs() < 1e15 {
        return format!("{}", num.round() as i64);
    }
    let s = format!("{num:.10}");
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

fn is_date_format(id: u32, custom: Option<&str>) -> bool {
    if matches!(id, 14..=22 | 27..=36 | 45..=47 | 50..=58) {
        return true;
    }
    let Some(code) = custom else {
        return false;
    };
    let cleaned = strip_format_literals(code).to_ascii_lowercase();
    cleaned.contains("yy") || cleaned.contains("mm") || cleaned.contains("dd")
}

fn has_time_format(id: u32, custom: Option<&str>) -> bool {
    if matches!(id, 18..=22 | 45..=47) {
        return true;
    }
    let Some(code) = custom else {
        return false;
    };
    let cleaned = strip_format_literals(code).to_ascii_lowercase();
    cleaned.contains('h') || cleaned.contains('s')
}

fn is_percent_format(id: u32, custom: Option<&str>) -> bool {
    if matches!(id, 9 | 10) {
        return true;
    }
    custom.is_some_and(|code| strip_format_literals(code).contains('%'))
}

fn strip_format_literals(code: &str) -> String {
    let mut out = String::new();
    let mut in_quote = false;
    let mut in_bracket = false;
    let mut escape = false;
    for ch in code.chars() {
        if escape {
            escape = false;
            continue;
        }
        if ch == '\\' {
            escape = true;
            continue;
        }
        if ch == '"' {
            in_quote = !in_quote;
            continue;
        }
        if !in_quote && ch == '[' {
            in_bracket = true;
            continue;
        }
        if in_bracket {
            if ch == ']' {
                in_bracket = false;
            }
            continue;
        }
        if !in_quote {
            out.push(ch);
        }
    }
    out
}

fn format_excel_serial_date(serial: f64, date1904: bool, include_time: bool) -> Option<String> {
    if !(0.0..=3_000_000.0).contains(&serial) {
        return None;
    }
    let mut days = serial.floor() as i64;
    let frac = serial - serial.floor();
    // 1900システムでは 1900-02-29 のバグのため 60 以上は 1日補正
    let epoch_days_from_unix = if date1904 {
        -24_107i64 // 1904-01-01
    } else {
        if days >= 60 {
            days -= 1;
        }
        -25_568i64 // 1899-12-31
    };
    let unix_days = epoch_days_from_unix + days;
    let (year, month, day) = civil_from_days(unix_days);
    if include_time || frac > 1e-6 {
        let total_secs = (frac * 86_400.0).round() as u32;
        let h = (total_secs / 3600) % 24;
        let m = (total_secs % 3600) / 60;
        let s = total_secs % 60;
        Some(format!(
            "{year:04}-{month:02}-{day:02} {h:02}:{m:02}:{s:02}"
        ))
    } else {
        Some(format!("{year:04}-{month:02}-{day:02}"))
    }
}

// Howard Hinnant's civil_from_days algorithm (days since 1970-01-01)
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m, d)
}

fn parse_cell_ref(cell_ref: &str) -> Option<(usize, usize)> {
    let mut col = 0usize;
    let mut row = 0usize;
    let mut saw_col = false;
    let mut saw_row = false;
    for b in cell_ref.bytes() {
        if b.is_ascii_alphabetic() {
            if saw_row {
                return None;
            }
            saw_col = true;
            col = col
                .checked_mul(26)?
                .checked_add((b.to_ascii_uppercase() - b'A' + 1) as usize)?;
        } else if b.is_ascii_digit() {
            saw_row = true;
            row = row.checked_mul(10)?.checked_add((b - b'0') as usize)?;
        }
    }
    if !saw_col || !saw_row || col == 0 || row == 0 || row > MAX_EXCEL_ROWS || col > MAX_EXCEL_COLS
    {
        return None;
    }
    Some((row - 1, col - 1))
}

fn parse_merge_range(range: &str) -> Option<ExcelMergeRange> {
    let (start, end) = range.split_once(':')?;
    let (sr, sc) = parse_cell_ref(start)?;
    let (er, ec) = parse_cell_ref(end)?;
    Some(ExcelMergeRange {
        start_row: sr.min(er),
        start_col: sc.min(ec),
        end_row: sr.max(er),
        end_col: sc.max(ec),
    })
}

#[cfg(test)]
mod tests {
    use super::super::{parse_office_document, OfficeContent, OfficeKind};
    use super::*;
    use crate::ziptext::build_stored_zip;

    // Feature: Excel ワークブックのシート切替とセル書式・数式・結合セル抽出
    // Scenario: 非表示シート、ふりがな除外、日付/%書式、キャッシュ優先/未キャッシュ数式、セル結合を解析する
    // Given: 2シート（うち1つ非表示）、<rPh>付きsharedStrings、日付/%スタイル、結合セルを含む .xlsx
    // When: parse_office_document(..., OfficeKind::Excel) と read_sheet_range を実行する
    // Then: すべての仕様通りに値が整形され、非表示シートも切替取得できる
    #[test]
    fn excel_parses_hidden_sheets_styles_formulas_ruby_and_merges() {
        let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;
        let wb_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rSheet1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rSheet2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>"#;
        let workbook = r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="売上" sheetId="1" r:id="rSheet1"/>
    <sheet name="内部計算" sheetId="2" state="hidden" r:id="rSheet2"/>
  </sheets>
</workbook>"#
            .as_bytes();
        let shared_strings = r#"<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si>
  <si><t>1行目
2行目</t></si>
</sst>"#
            .as_bytes();
        let styles = br#"<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts><font/><font><b/></font></fonts>
  <cellXfs>
    <xf numFmtId="0" fontId="0"/>
    <xf numFmtId="14" fontId="0"/>
    <xf numFmtId="9" fontId="1"/>
  </cellXfs>
</styleSheet>"#;
        let sheet1 = br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:XFD1048576"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" s="1"><v>45292</v></c>
      <c r="C1" s="2"><v>0.25</v></c>
    </row>
    <row r="2">
      <c r="A2"><f>SUM(1,2)</f><v>3</v></c>
      <c r="B2"><f>A1&amp;B1</f></c>
      <c r="C2" t="s"><v>1</v></c>
    </row>
  </sheetData>
  <mergeCells count="1"><mergeCell ref="A1:A2"/></mergeCells>
</worksheet>"#;
        let sheet2 = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>非表示シート値</t></is></c></row></sheetData>
</worksheet>"#
            .as_bytes();

        let zip = build_stored_zip(&[
            ("_rels/.rels", root_rels),
            ("xl/_rels/workbook.xml.rels", wb_rels),
            ("xl/workbook.xml", workbook),
            ("xl/sharedStrings.xml", shared_strings),
            ("xl/styles.xml", styles),
            ("xl/worksheets/sheet1.xml", sheet1),
            ("xl/worksheets/sheet2.xml", sheet2),
        ]);

        let parsed = parse_office_document(&zip, OfficeKind::Excel).unwrap();
        let OfficeContent::Excel { workbook } = &parsed.initial_content else {
            panic!("expected Excel");
        };
        assert_eq!(workbook.sheets.len(), 2);
        assert_eq!(workbook.sheets[0].visibility, ExcelSheetVisibility::Visible);
        assert_eq!(workbook.sheets[1].visibility, ExcelSheetVisibility::Hidden);
        // 極端な dimension に引っ張られず実セル範囲になる
        assert_eq!(workbook.initial_sheet.total_rows, 2);
        assert_eq!(workbook.initial_sheet.total_cols, 3);
        assert_eq!(workbook.initial_sheet.rows[0].cells[0].text, "東京");
        assert_eq!(workbook.initial_sheet.rows[0].cells[1].text, "2024-01-01");
        assert_eq!(workbook.initial_sheet.rows[0].cells[2].text, "25%");
        assert!(workbook.initial_sheet.rows[0].cells[2].bold);
        assert_eq!(workbook.initial_sheet.rows[1].cells[0].text, "3");
        assert!(!workbook.initial_sheet.rows[1].cells[0].is_uncached_formula);
        assert_eq!(workbook.initial_sheet.rows[1].cells[1].text, "=A1&B1");
        assert!(workbook.initial_sheet.rows[1].cells[1].is_uncached_formula);
        assert!(workbook.initial_sheet.rows[1].cells[2].wrap_text);
        assert_eq!(workbook.initial_sheet.merges.len(), 1);

        let hidden_chunk = parsed.read_sheet_range(1, 0, 200, 0, 100).unwrap();
        assert_eq!(hidden_chunk.rows[0].cells[0].text, "非表示シート値");
    }

    // Feature: Excel 大規模シートのチャンク段階読込
    // Scenario: 250行のシートを200行チャンクで分割取得する
    // Given: 250行のデータを持つワークシート
    // When: 初回 (0..200) と次チャンク (200..250) を読み込む
    // Then: それぞれ要求範囲の行のみ返却され total_rows=250 になる
    #[test]
    fn excel_reads_large_sheet_in_row_chunks() {
        let mut sheet_xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
        );
        for r in 1..=250 {
            sheet_xml.push_str(&format!(r#"<row r="{r}"><c r="A{r}"><v>{r}</v></c></row>"#));
        }
        sheet_xml.push_str("</sheetData></worksheet>");
        let wb_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"#;
        let wb = br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Data" sheetId="1" r:id="r1"/></sheets>
</workbook>"#;
        let zip = build_stored_zip(&[
            ("xl/_rels/workbook.xml.rels", wb_rels),
            ("xl/workbook.xml", wb),
            ("xl/worksheets/sheet1.xml", sheet_xml.as_bytes()),
        ]);

        let parsed = parse_office_document(&zip, OfficeKind::Excel).unwrap();
        let OfficeContent::Excel { workbook } = &parsed.initial_content else {
            panic!("expected Excel");
        };
        assert_eq!(workbook.initial_sheet.total_rows, 250);
        assert_eq!(workbook.initial_sheet.rows.len(), 200);
        assert!(workbook.initial_sheet.truncated);

        let page2 = parsed.read_sheet_range(0, 200, 200, 0, 100).unwrap();
        assert_eq!(page2.rows.len(), 50);
        assert_eq!(page2.rows[0].row_index, 200);
        assert_eq!(page2.rows[0].cells[0].text, "201");
        assert!(!page2.truncated);
    }

    // Feature: Excel 行・列座標の上限検証とオーバーフロー防御
    // Scenario: usize::MAX 付近や OOXML 上限超過の行・列を持つシートをパニックせず拒否し、上限境界 (XFD1048576) は受理する
    // Given: usize::MAX 行番号、16385 列目 (XFE1)、および OOXML 最大境界 (XFD1048576) を持つ各 .xlsx
    // When: parse_office_document(..., OfficeKind::Excel) と search を実行する
    // Then: オーバーフロー・上限超過シートは Err(OfficeError::InvalidPackage)、XFD1048576 は Ok で total_rows=1_048_576, total_cols=16_384 かつ検索ヒットする
    #[test]
    fn excel_rejects_out_of_bounds_or_overflowing_row_and_col_indices() {
        let wb_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"#;
        let wb = br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Data" sheetId="1" r:id="r1"/></sheets>
</workbook>"#;

        let make_xlsx = |sheet_xml: &[u8]| {
            build_stored_zip(&[
                ("xl/_rels/workbook.xml.rels", wb_rels),
                ("xl/workbook.xml", wb),
                ("xl/worksheets/sheet1.xml", sheet_xml),
            ])
        };

        let overflow_row = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="{}"/><row><c><v>1</v></c></row></sheetData></worksheet>"#,
            usize::MAX
        );
        assert!(matches!(
            parse_office_document(&make_xlsx(overflow_row.as_bytes()), OfficeKind::Excel).err(),
            Some(OfficeError::InvalidPackage)
        ));

        let col_too_large = br#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="XFE1"><v>1</v></c></row></sheetData></worksheet>"#;
        assert!(matches!(
            parse_office_document(&make_xlsx(col_too_large), OfficeKind::Excel).err(),
            Some(OfficeError::InvalidPackage)
        ));

        let max_valid = br#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1048576"><c r="XFD1048576"><v>98765</v></c></row></sheetData></worksheet>"#;
        let parsed = parse_office_document(&make_xlsx(max_valid), OfficeKind::Excel).unwrap();
        let OfficeContent::Excel { workbook } = &parsed.initial_content else {
            panic!("expected Excel");
        };
        assert_eq!(workbook.initial_sheet.total_rows, 1_048_576);
        assert_eq!(workbook.initial_sheet.total_cols, 16_384);
        let found = parsed
            .search(&super::super::OfficeSearchQuery {
                pattern: "98765".to_string(),
                match_case: false,
                whole_word: false,
                use_regex: false,
                scope: super::super::OfficeSearchScope::All,
                active_sheet_index: None,
            })
            .unwrap();
        assert_eq!(found.total_matches, 1);
    }

    // Feature: Excel パーセント書式の巨大数値飽和防止
    // Scenario: 1e20 のパーセント書式セルが i64::MAX に飽和しない
    // Given: num_fmt_id=9 (%) のスタイルと値 "1e20"
    // When: format_numeric_cell で書式化する
    // Then: "9223372036854775807%" にならず浮動小数点書式で返る
    #[test]
    fn excel_percent_format_avoids_i64_saturation_for_huge_numbers() {
        let styles = ExcelStyles::default();
        let style = CellStyleInfo {
            num_fmt_id: 9,
            ..CellStyleInfo::default()
        };
        let formatted = format_numeric_cell("1e20", Some(&style), &styles, false);
        assert!(!formatted.contains("9223372036854775807"));
        assert!(formatted.ends_with('%'));
    }
}
