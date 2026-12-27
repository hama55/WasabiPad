use std::ops::ControlFlow;

use grep_matcher::Matcher;
use grep_regex::RegexMatcher;

use crate::search::build_matcher;
use crate::workspace_search::preview_around;

use super::excel::col_index_to_letters;
use super::xml_util::ParseDeadline;
use super::{
    ExcelSheetVisibility, OfficeBlock, OfficeContent, OfficeError, OfficeSearchMatch,
    OfficeSearchOutcome, OfficeSearchQuery, OfficeSearchScope, OfficeSearchTarget, OfficeTextRun,
    ParsedOfficeDocument, MAX_OFFICE_SEARCH_MATCHES,
};

pub(crate) fn search_parsed_document(
    doc: &ParsedOfficeDocument,
    query: &OfficeSearchQuery,
) -> Result<OfficeSearchOutcome, OfficeError> {
    if query.pattern.is_empty() {
        return Ok(OfficeSearchOutcome {
            matches: Vec::new(),
            total_matches: 0,
            truncated: false,
            pattern_error: None,
        });
    }

    let matcher = match build_matcher(
        &query.pattern,
        crate::document_types::DocSearchOptions {
            match_case: query.match_case,
            use_regex: query.use_regex,
            whole_word: query.whole_word,
        },
    ) {
        Ok(m) => m,
        Err(err) => {
            return Ok(OfficeSearchOutcome {
                matches: Vec::new(),
                total_matches: 0,
                truncated: false,
                pattern_error: Some(err),
            });
        }
    };

    let deadline = ParseDeadline::start();
    let mut collector = MatchCollector::new();

    match &doc.initial_content {
        OfficeContent::Word { document } => {
            for (idx, block) in document.blocks.iter().enumerate() {
                deadline.check()?;
                let target_id = format!("word:body:b{idx}");
                let location = format!("本文 ブロック {}", idx + 1);
                search_block(
                    &matcher,
                    block,
                    &target_id,
                    &location,
                    false,
                    &mut collector,
                );
                if collector.truncated {
                    break;
                }
            }
            if !collector.truncated {
                for (i, note) in document.footnotes.iter().enumerate() {
                    deadline.check()?;
                    for (bi, block) in note.blocks.iter().enumerate() {
                        let target_id = format!("word:footnote:{i}:b{bi}");
                        let location = format!("{} {}", note.label, note.id);
                        search_block(
                            &matcher,
                            block,
                            &target_id,
                            &location,
                            false,
                            &mut collector,
                        );
                        if collector.truncated {
                            break;
                        }
                    }
                    if collector.truncated {
                        break;
                    }
                }
            }
            if !collector.truncated {
                for (i, note) in document.endnotes.iter().enumerate() {
                    deadline.check()?;
                    for (bi, block) in note.blocks.iter().enumerate() {
                        let target_id = format!("word:endnote:{i}:b{bi}");
                        let location = format!("{} {}", note.label, note.id);
                        search_block(
                            &matcher,
                            block,
                            &target_id,
                            &location,
                            false,
                            &mut collector,
                        );
                        if collector.truncated {
                            break;
                        }
                    }
                    if collector.truncated {
                        break;
                    }
                }
            }
        }
        OfficeContent::PowerPoint { presentation } => {
            for (s_idx, slide) in presentation.slides.iter().enumerate() {
                deadline.check()?;
                let base_loc = if slide.title.is_empty() {
                    format!("スライド {}", slide.slide_number)
                } else {
                    format!("スライド {}: {}", slide.slide_number, slide.title)
                };
                for el in &slide.elements {
                    for (b_idx, block) in el.blocks.iter().enumerate() {
                        let target_id = format!("ppt:{s_idx}:e{}:b{b_idx}", el.element_index);
                        search_block(
                            &matcher,
                            block,
                            &target_id,
                            &base_loc,
                            slide.hidden,
                            &mut collector,
                        );
                        if collector.truncated {
                            break;
                        }
                    }
                    if collector.truncated {
                        break;
                    }
                }
                if collector.truncated {
                    break;
                }
                let note_loc = format!("スライド {} (ノート)", slide.slide_number);
                for (n_idx, note_line) in slide.notes.iter().enumerate() {
                    let target_id = format!("ppt:{s_idx}:n{n_idx}");
                    search_block_text(
                        &matcher,
                        note_line,
                        &target_id,
                        &note_loc,
                        slide.hidden,
                        &mut collector,
                    );
                    if collector.truncated {
                        break;
                    }
                }
                if collector.truncated {
                    break;
                }
            }
        }
        OfficeContent::Excel { .. } => {
            if let Some(excel_state) = doc.excel_state.as_ref() {
                let sheets = excel_state.sheets();
                let mut decompressed_budget = excel_state.initial_decompressed_bytes();
                for sheet in sheets {
                    deadline.check()?;
                    if query.scope == OfficeSearchScope::ActiveSheet
                        && query.active_sheet_index != Some(sheet.index)
                    {
                        continue;
                    }
                    let hidden = sheet.visibility != ExcelSheetVisibility::Visible;
                    excel_state.visit_sheet_cells(
                        sheet.index,
                        &deadline,
                        &mut decompressed_budget,
                        |row, col, cell| {
                            let cell_ref =
                                format!("{}{}", col_index_to_letters(col), row.saturating_add(1));
                            let location = format!("{}!{}", sheet.name, cell_ref);
                            search_excel_cell_text(
                                &matcher,
                                &cell.text,
                                sheet.index,
                                &sheet.name,
                                row as u32,
                                col as u32,
                                &cell_ref,
                                &location,
                                hidden,
                                &mut collector,
                            );
                            if collector.truncated {
                                ControlFlow::Break(())
                            } else {
                                ControlFlow::Continue(())
                            }
                        },
                    )?;
                    if collector.truncated {
                        break;
                    }
                }
            }
        }
    }

    let total_matches = collector.matches.len();
    Ok(OfficeSearchOutcome {
        matches: collector.matches,
        total_matches,
        truncated: collector.truncated,
        pattern_error: None,
    })
}

struct MatchCollector {
    matches: Vec<OfficeSearchMatch>,
    truncated: bool,
}

impl MatchCollector {
    fn new() -> Self {
        Self {
            matches: Vec::new(),
            truncated: false,
        }
    }

    fn push(
        &mut self,
        location: &str,
        preview: String,
        match_start: usize,
        match_len: usize,
        hidden: bool,
        target: OfficeSearchTarget,
    ) -> bool {
        if self.matches.len() >= MAX_OFFICE_SEARCH_MATCHES {
            self.truncated = true;
            return false;
        }
        let index = self.matches.len();
        self.matches.push(OfficeSearchMatch {
            index,
            location: location.to_string(),
            preview,
            match_start,
            match_len,
            hidden,
            target,
        });
        true
    }
}

fn collect_runs_text(runs: &[OfficeTextRun]) -> String {
    let mut out = String::new();
    for run in runs {
        out.push_str(&run.text);
    }
    out
}

fn search_block(
    matcher: &RegexMatcher,
    block: &OfficeBlock,
    target_id: &str,
    location: &str,
    hidden: bool,
    collector: &mut MatchCollector,
) {
    match block {
        OfficeBlock::Heading { runs, .. }
        | OfficeBlock::Paragraph { runs }
        | OfficeBlock::ListItem { runs, .. } => {
            let text = collect_runs_text(runs);
            search_block_text(matcher, &text, target_id, location, hidden, collector);
        }
        OfficeBlock::Table { rows } => {
            for (r_idx, row) in rows.iter().enumerate() {
                for (c_idx, cell) in row.cells.iter().enumerate() {
                    for (cb_idx, cb) in cell.blocks.iter().enumerate() {
                        let cell_target = format!("{target_id}:r{r_idx}:c{c_idx}:b{cb_idx}");
                        search_block(matcher, cb, &cell_target, location, hidden, collector);
                        if collector.truncated {
                            return;
                        }
                    }
                }
            }
        }
        OfficeBlock::Image { .. } | OfficeBlock::Unsupported { .. } => {}
    }
}

fn flatten_for_preview(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\r' | '\n' | '\t' => ' ',
            _ => c,
        })
        .collect()
}

fn for_each_text_match<F>(
    matcher: &RegexMatcher,
    text: &str,
    location: &str,
    hidden: bool,
    collector: &mut MatchCollector,
    mut build_target: F,
) where
    F: FnMut(usize, usize) -> OfficeSearchTarget,
{
    if text.is_empty() {
        return;
    }
    let flat = flatten_for_preview(text);
    let _ = matcher.find_iter(text.as_bytes(), |m| {
        if m.start() == m.end()
            || !text.is_char_boundary(m.start())
            || !text.is_char_boundary(m.end())
        {
            return true;
        }
        let char_start = text[..m.start()].chars().count();
        let char_len = text[m.start()..m.end()].chars().count();
        let flat_byte = flat
            .char_indices()
            .nth(char_start)
            .map(|(i, _)| i)
            .unwrap_or(flat.len());
        let (preview, match_start) = preview_around(&flat, flat_byte);
        let match_len = char_len.min(preview.chars().count().saturating_sub(match_start));
        let target = build_target(char_start, char_len);
        collector.push(location, preview, match_start, match_len, hidden, target)
    });
}

fn search_block_text(
    matcher: &RegexMatcher,
    text: &str,
    target_id: &str,
    location: &str,
    hidden: bool,
    collector: &mut MatchCollector,
) {
    for_each_text_match(
        matcher,
        text,
        location,
        hidden,
        collector,
        |char_start, char_len| OfficeSearchTarget::Block {
            target_id: target_id.to_string(),
            char_start,
            char_len,
        },
    );
}

#[allow(clippy::too_many_arguments)]
fn search_excel_cell_text(
    matcher: &RegexMatcher,
    text: &str,
    sheet_index: usize,
    sheet_name: &str,
    row: u32,
    col: u32,
    cell_ref: &str,
    location: &str,
    hidden: bool,
    collector: &mut MatchCollector,
) {
    for_each_text_match(
        matcher,
        text,
        location,
        hidden,
        collector,
        |char_start, char_len| OfficeSearchTarget::ExcelCell {
            sheet_index,
            sheet_name: sheet_name.to_string(),
            row,
            col,
            cell_ref: cell_ref.to_string(),
            char_start,
            char_len,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::super::{
        parse_office_document, OfficeContent, OfficeKind, OfficeSearchQuery, OfficeSearchScope,
        OfficeSearchTarget,
    };
    use crate::ziptext::build_stored_zip;

    fn query(pattern: &str) -> OfficeSearchQuery {
        OfficeSearchQuery {
            pattern: pattern.to_string(),
            match_case: false,
            whole_word: false,
            use_regex: false,
            scope: OfficeSearchScope::All,
            active_sheet_index: Some(0),
        }
    }

    // Feature: Word 用紙サイズ抽出と Officeプレビュー検索
    // Scenario: Word のランドスケープ用紙サイズ抽出と本文・脚注の検索・不正正規表現エラーを検証する
    // Given: w:pgSz(orient=landscape) と本文・脚注を含む .docx
    // When: パースおよび通常検索・不正正規表現検索を実行する
    // Then: page_layout が横向きになり、本文と脚注の両方にヒットし、不正正規表現は pattern_error を返す
    #[test]
    fn word_page_layout_and_search_cover_body_footnotes_and_invalid_regex() {
        let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;
        let doc_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rFn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
</Relationships>"#;
        let doc_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Hello WasabiPad</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838" w:orient="landscape"/>
      <w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/>
    </w:sectPr>
  </w:body>
</w:document>"#;
        let footnotes = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1"><w:p><w:r><w:t>Note about wasabipad</w:t></w:r></w:p></w:footnote>
</w:footnotes>"#;
        let zip = build_stored_zip(&[
            ("_rels/.rels", root_rels),
            ("word/_rels/document.xml.rels", doc_rels),
            ("word/document.xml", doc_xml),
            ("word/footnotes.xml", footnotes),
        ]);

        let parsed = parse_office_document(&zip, OfficeKind::Word).unwrap();
        let OfficeContent::Word { document } = &parsed.initial_content else {
            panic!("expected Word");
        };
        assert!(document.page_layout.landscape);
        assert!(document.page_layout.width_px > document.page_layout.height_px);
        assert_eq!(document.page_layout.margin_left_px, 48);

        let res = parsed.search(&query("wasabipad")).unwrap();
        assert_eq!(res.total_matches, 2);
        assert!(matches!(
            &res.matches[0].target,
            OfficeSearchTarget::Block { target_id, char_start: 6, char_len: 9 } if target_id == "word:body:b0"
        ));
        assert!(matches!(
            &res.matches[1].target,
            OfficeSearchTarget::Block { target_id, .. } if target_id == "word:footnote:0:b0"
        ));

        let mut bad = query("[unclosed");
        bad.use_regex = true;
        let err_res = parsed.search(&bad).unwrap();
        assert!(err_res.pattern_error.is_some());
        assert_eq!(err_res.total_matches, 0);
    }

    // Feature: Excel 列幅抽出とチャンク横断・シート範囲切替・数式表示値・非表示シート検索
    // Scenario: 初期チャンク外の行・非表示シート・数式キャッシュ値と未キャッシュ数式・列幅を検証する
    // Given: 2シート(2枚目は非表示)、<col width="20">、行250のセル、キャッシュ済み数式と未キャッシュ数式を含む .xlsx
    // When: パースおよび ActiveSheet / All スコープで検索を実行する
    // Then: 列幅が抽出され、ActiveSheet はシート1の行250と表示値のみヒットし、All は非表示シートも hidden=true でヒットする
    #[test]
    fn excel_col_widths_and_cross_chunk_sheet_scope_search() {
        let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;
        let wb_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rS1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rS2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>"#;
        let wb = br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Main" sheetId="1" r:id="rS1"/>
    <sheet name="Secret" sheetId="2" state="hidden" r:id="rS2"/>
  </sheets>
</workbook>"#;
        let sheet1 = br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetFormatPr defaultColWidth="12"/>
  <cols>
    <col min="1" max="1" width="20"/>
    <col min="2" max="16384" width="15"/>
  </cols>
  <sheetData>
    <row r="1">
      <c r="A1" t="str"><f>SUM(B1:B2)</f><v>42</v></c>
      <c r="B1"><f>RAW_FORMULA(1)</f></c>
    </row>
    <row r="250">
      <c r="C250" t="inlineStr"><is><t>DeepTarget</t></is></c>
    </row>
  </sheetData>
</worksheet>"#;
        let sheet2 = br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>DeepTarget Hidden</t></is></c></row>
  </sheetData>
</worksheet>"#;
        let zip = build_stored_zip(&[
            ("_rels/.rels", root_rels),
            ("xl/_rels/workbook.xml.rels", wb_rels),
            ("xl/workbook.xml", wb),
            ("xl/worksheets/sheet1.xml", sheet1),
            ("xl/worksheets/sheet2.xml", sheet2),
        ]);

        let parsed = parse_office_document(&zip, OfficeKind::Excel).unwrap();
        let OfficeContent::Excel { workbook } = &parsed.initial_content else {
            panic!("expected Excel");
        };
        assert_eq!(workbook.initial_sheet.default_col_width, Some(108));
        assert_eq!(
            workbook.initial_sheet.col_widths.first().copied().flatten(),
            Some(172)
        );

        let mut active_q = query("DeepTarget");
        active_q.scope = OfficeSearchScope::ActiveSheet;
        active_q.active_sheet_index = Some(0);
        let active_res = parsed.search(&active_q).unwrap();
        assert_eq!(active_res.total_matches, 1);
        assert!(!active_res.matches[0].hidden);
        assert!(matches!(
            &active_res.matches[0].target,
            OfficeSearchTarget::ExcelCell { sheet_index: 0, row: 249, col: 2, cell_ref, .. } if cell_ref == "C250"
        ));

        let all_res = parsed.search(&query("DeepTarget")).unwrap();
        assert_eq!(all_res.total_matches, 2);
        assert!(all_res.matches[1].hidden);

        // キャッシュ済み数式は表示値 "42" でヒットし、数式文字列 "SUM" ではヒットしない
        assert_eq!(parsed.search(&query("42")).unwrap().total_matches, 1);
        assert_eq!(parsed.search(&query("SUM")).unwrap().total_matches, 0);
        // 未キャッシュ数式は "=RAW_FORMULA(1)" でヒットする
        assert_eq!(
            parsed.search(&query("RAW_FORMULA")).unwrap().total_matches,
            1
        );
    }

    // Feature: PowerPoint 本文・発表者ノート・非表示スライド検索
    // Scenario: スライド本文と発表者ノート・非表示スライドを横断検索する
    // Given: 通常スライド(ノート付き)と非表示スライドを含む .pptx
    // When: search を実行する
    // Then: 本文・ノート・非表示スライド(hidden=true)がいずれもヒットする
    #[test]
    fn powerpoint_search_covers_elements_notes_and_hidden_slides() {
        let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"#;
        let pres_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rS1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rS2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>"#;
        let pres = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rS1"/><p:sldId id="257" r:id="rS2"/></p:sldIdLst>
</p:presentation>"#;
        let s1_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>"#;
        let s1 = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Alpha body</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>"#;
        let n1 = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Alpha note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>"#;
        let s2 = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld show="0" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Alpha hidden</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>"#;
        let zip = build_stored_zip(&[
            ("_rels/.rels", root_rels),
            ("ppt/_rels/presentation.xml.rels", pres_rels),
            ("ppt/presentation.xml", pres),
            ("ppt/slides/_rels/slide1.xml.rels", s1_rels),
            ("ppt/slides/slide1.xml", s1),
            ("ppt/notesSlides/notesSlide1.xml", n1),
            ("ppt/slides/slide2.xml", s2),
        ]);
        let parsed = parse_office_document(&zip, OfficeKind::PowerPoint).unwrap();
        let res = parsed.search(&query("Alpha")).unwrap();
        assert_eq!(res.total_matches, 3);
        assert!(!res.matches[0].hidden);
        assert!(!res.matches[1].hidden);
        assert!(res.matches[2].hidden);
    }

    // Feature: Excel 複数シート検索の累積展開サイズ上限
    // Scenario: 複数シートの展開合計が MAX_OFFICE_TOTAL_DECOMPRESSED_BYTES (128 MiB) を超えたら検索を拒否する
    // Given: sheet1 は小サイズ ("ok")、sheet2 と sheet3 は各 64 MiB 弱 (DEFLATE 圧縮済み) の 3 シート .xlsx
    // When: parse_office_document で開いた後、All スコープと ActiveSheet(0) スコープで検索する
    // Then: All 検索は累積展開上限超過で Err(OfficeError::TooLarge) を返し、ActiveSheet(0) 検索は繰り返し成功する
    #[test]
    fn excel_multi_sheet_search_enforces_cumulative_decompression_limit() {
        use crate::ziptext::build_deflated_zip;

        let s1 = br#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ok-needle</t></is></c></row></sheetData></worksheet>"#;
        // 各 64 MiB 弱 (単一シート上限 64 MiB 未満、3 枚で ~192 MiB > 128 MiB)
        let prefix = b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><!--";
        let suffix = b"--><sheetData/></worksheet>";
        let pad_len = 64 * 1024 * 1024 - 1024 - prefix.len() - suffix.len();
        let mut big_sheet = Vec::with_capacity(64 * 1024 * 1024);
        big_sheet.extend_from_slice(prefix);
        big_sheet.resize(prefix.len() + pad_len, b'a');
        big_sheet.extend_from_slice(suffix);

        let wb_rels4 = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="r2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="r3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
  <Relationship Id="r4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/>
</Relationships>"#;
        let wb4 = br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="S1" sheetId="1" r:id="r1"/>
    <sheet name="S2" sheetId="2" r:id="r2"/>
    <sheet name="S3" sheetId="3" r:id="r3"/>
    <sheet name="S4" sheetId="4" r:id="r4"/>
  </sheets>
</workbook>"#;
        let zip = build_deflated_zip(&[
            ("xl/_rels/workbook.xml.rels", wb_rels4),
            ("xl/workbook.xml", wb4),
            ("xl/worksheets/sheet1.xml", s1),
            ("xl/worksheets/sheet2.xml", &big_sheet),
            ("xl/worksheets/sheet3.xml", &big_sheet),
            ("xl/worksheets/sheet4.xml", &big_sheet),
        ]);

        let parsed = parse_office_document(&zip, OfficeKind::Excel).unwrap();
        let all_err = parsed.search(&query("ok-needle")).err();
        assert!(matches!(all_err, Some(super::OfficeError::TooLarge)));

        let active_query = OfficeSearchQuery {
            pattern: "ok-needle".to_string(),
            match_case: false,
            whole_word: false,
            use_regex: false,
            scope: OfficeSearchScope::ActiveSheet,
            active_sheet_index: Some(0),
        };
        assert_eq!(parsed.search(&active_query).unwrap().total_matches, 1);
        assert_eq!(parsed.search(&active_query).unwrap().total_matches, 1);
    }
}
