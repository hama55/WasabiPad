use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use std::collections::HashMap;

use super::xml_util::{
    attr_rel_id, attr_value, decode_xml_bytes, local_name, resolve_general_ref,
    sanitize_external_url, text_content, ParseDeadline, MAX_OFFICE_XML_DEPTH,
};
use super::zip_package::{find_rel_target, load_media_block, OfficeZipPackage, RelTarget};
use super::{
    OfficeBlock, OfficeError, OfficePowerPointPresentation, OfficeSlide, OfficeTableCell,
    OfficeTableRow, OfficeTextRun, MAX_OFFICE_XML_ENTRY_BYTES,
};

struct PptContext<'a> {
    pkg: &'a mut OfficeZipPackage,
    deadline: &'a ParseDeadline,
    media: HashMap<String, Vec<u8>>,
    media_id_by_path: HashMap<String, String>,
}

impl<'a> PptContext<'a> {
    fn load_media_block(&mut self, target_path: &str, alt: String) -> Result<OfficeBlock, OfficeError> {
        load_media_block(
            self.pkg,
            &mut self.media,
            &mut self.media_id_by_path,
            target_path,
            alt,
        )
    }
}

pub(crate) fn parse_powerpoint(
    pkg: &mut OfficeZipPackage,
    root_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<(OfficePowerPointPresentation, HashMap<String, Vec<u8>>, Vec<String>), OfficeError> {
    let pres_path = find_rel_target(root_rels, "/officeDocument", "ppt/presentation.xml");

    let pres_rels = pkg.read_rels(&pres_path, deadline)?;
    let pres_bytes = pkg.read_entry(&pres_path, MAX_OFFICE_XML_ENTRY_BYTES)?;
    let slide_paths = parse_slide_paths(&pres_bytes, &pres_rels, deadline)?;

    let mut ctx = PptContext {
        pkg,
        deadline,
        media: HashMap::new(),
        media_id_by_path: HashMap::new(),
    };
    let mut slides = Vec::with_capacity(slide_paths.len());
    for (idx, slide_path) in slide_paths.iter().enumerate() {
        deadline.check()?;
        let Some(slide_bytes) = ctx.pkg.read_entry_optional(slide_path, MAX_OFFICE_XML_ENTRY_BYTES)? else {
            continue;
        };
        let slide_rels = ctx.pkg.read_rels(slide_path, ctx.deadline)?;
        let mut slide = parse_slide(idx + 1, &slide_bytes, &slide_rels, &mut ctx)?;
        if let Some(notes_rel) = slide_rels
            .values()
            .find(|r| !r.external && r.rel_type.ends_with("/notesSlide"))
        {
            if let Some(notes_bytes) = ctx
                .pkg
                .read_entry_optional(&notes_rel.target, MAX_OFFICE_XML_ENTRY_BYTES)?
            {
                slide.notes = parse_notes_slide(&notes_bytes, ctx.deadline)?;
            }
        }
        slides.push(slide);
    }

    Ok((
        OfficePowerPointPresentation { slides },
        ctx.media,
        Vec::new(),
    ))
}

fn parse_slide_paths(
    bytes: &[u8],
    pres_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<Vec<String>, OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut out = Vec::new();
    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                if local_name(qname.as_ref()) == b"sldId" {
                    if let Some(rid) = attr_rel_id(e, &reader) {
                        if let Some(rel) = pres_rels.get(&rid) {
                            if !rel.external {
                                out.push(rel.target.clone());
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    Ok(out)
}

fn parse_slide(
    slide_number: usize,
    bytes: &[u8],
    rels: &HashMap<String, RelTarget>,
    ctx: &mut PptContext<'_>,
) -> Result<OfficeSlide, OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut hidden = false;
    let mut title = String::new();
    let mut blocks = Vec::new();
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                depth += 1;
                if depth > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"sld" => {
                        if attr_value(e, &reader, b"show").as_deref() == Some("0") {
                            hidden = true;
                        }
                    }
                    b"sp" => {
                        parse_shape(&mut reader, rels, ctx, depth, &mut title, &mut blocks)?;
                        depth = depth.saturating_sub(1);
                    }
                    b"pic" => {
                        if let Some(block) = parse_picture(&mut reader, rels, ctx, depth)? {
                            blocks.push(block);
                        }
                        depth = depth.saturating_sub(1);
                    }
                    b"graphicFrame" => {
                        parse_graphic_frame(&mut reader, rels, ctx, depth, &mut blocks)?;
                        depth = depth.saturating_sub(1);
                    }
                    b"oleObj" => {
                        blocks.push(OfficeBlock::Unsupported {
                            label: "[埋め込みオブジェクト (未対応要素)]".to_string(),
                        });
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                if local_name(qname.as_ref()) == b"oleObj" {
                    blocks.push(OfficeBlock::Unsupported {
                        label: "[埋め込みオブジェクト (未対応要素)]".to_string(),
                    });
                }
            }
            Ok(Event::End(_)) => depth = depth.saturating_sub(1),
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }

    Ok(OfficeSlide {
        slide_number,
        title,
        hidden,
        blocks,
        notes: Vec::new(),
    })
}

fn parse_shape(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut PptContext<'_>,
    base_depth: usize,
    slide_title: &mut String,
    out: &mut Vec<OfficeBlock>,
) -> Result<(), OfficeError> {
    let mut buf = Vec::new();
    let mut is_title = false;
    let mut is_slide_num = false;
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if base_depth + depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                if name == b"ph" {
                    match attr_value(e, reader, b"type").as_deref() {
                        Some("title") | Some("ctrTitle") => is_title = true,
                        Some("sldNum") | Some("ftr") | Some("dt") => is_slide_num = true,
                        _ => {}
                    }
                    depth += 1;
                } else if name == b"txBody" {
                    let parsed = parse_text_body(reader, rels, ctx.deadline, base_depth + depth + 1, is_title)?;
                    if !is_slide_num {
                        if is_title && slide_title.is_empty() {
                            if let Some(first_text) = extract_plain_text(&parsed) {
                                *slide_title = first_text;
                            }
                        }
                        out.extend(parsed);
                    }
                } else {
                    depth += 1;
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                if local_name(qname.as_ref()) == b"ph" {
                    match attr_value(e, reader, b"type").as_deref() {
                        Some("title") | Some("ctrTitle") => is_title = true,
                        Some("sldNum") | Some("ftr") | Some("dt") => is_slide_num = true,
                        _ => {}
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"sp" {
                    break;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    Ok(())
}

fn extract_plain_text(blocks: &[OfficeBlock]) -> Option<String> {
    for block in blocks {
        let runs = match block {
            OfficeBlock::Heading { runs, .. }
            | OfficeBlock::Paragraph { runs }
            | OfficeBlock::ListItem { runs, .. } => runs,
            _ => continue,
        };
        let text: String = runs.iter().map(|r| r.text.as_str()).collect();
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

fn parse_picture(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut PptContext<'_>,
    base_depth: usize,
) -> Result<Option<OfficeBlock>, OfficeError> {
    let mut buf = Vec::new();
    let mut alt = String::new();
    let mut blip_rid: Option<String> = None;
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                if base_depth + depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                depth += 1;
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"cNvPr" {
                    alt = attr_value(e, reader, b"descr")
                        .or_else(|| attr_value(e, reader, b"name"))
                        .unwrap_or_default();
                } else if name == b"blip" {
                    blip_rid = attr_value(e, reader, b"embed").or_else(|| attr_value(e, reader, b"link"));
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"cNvPr" {
                    alt = attr_value(e, reader, b"descr")
                        .or_else(|| attr_value(e, reader, b"name"))
                        .unwrap_or_default();
                } else if name == b"blip" {
                    blip_rid = attr_value(e, reader, b"embed").or_else(|| attr_value(e, reader, b"link"));
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"pic" {
                    break;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }

    if let Some(rid) = blip_rid {
        if let Some(rel) = rels.get(&rid) {
            if !rel.external {
                return Ok(Some(ctx.load_media_block(&rel.target, alt)?));
            }
            return Ok(Some(OfficeBlock::Unsupported {
                label: "[外部リンク画像 (オフライン非表示)]".to_string(),
            }));
        }
    }
    Ok(Some(OfficeBlock::Unsupported {
        label: if alt.is_empty() {
            "[画像 (未対応または参照欠落)]".to_string()
        } else {
            format!("[画像: {alt} (未対応または参照欠落)]")
        },
    }))
}

fn parse_graphic_frame(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut PptContext<'_>,
    base_depth: usize,
    out: &mut Vec<OfficeBlock>,
) -> Result<(), OfficeError> {
    let mut buf = Vec::new();
    let mut depth = 0usize;
    let mut has_chart = false;
    let mut smartart_dm_rid: Option<String> = None;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                if base_depth + depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"tbl" {
                    if let Some(tbl) = parse_drawing_table(reader, rels, ctx.deadline, base_depth + depth + 1)? {
                        out.push(tbl);
                    }
                } else {
                    if name == b"chart" {
                        has_chart = true;
                    } else if name == b"relIds" {
                        smartart_dm_rid = attr_value(e, reader, b"dm");
                    }
                    depth += 1;
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"chart" {
                    has_chart = true;
                } else if name == b"relIds" {
                    smartart_dm_rid = attr_value(e, reader, b"dm");
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"graphicFrame" {
                    break;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }

    if has_chart {
        out.push(OfficeBlock::Unsupported {
            label: "[グラフ (未対応要素)]".to_string(),
        });
    }
    if let Some(dm_rid) = smartart_dm_rid {
        if let Some(rel) = rels.get(&dm_rid) {
            if !rel.external {
                if let Some(data_bytes) = ctx
                    .pkg
                    .read_entry_optional(&rel.target, MAX_OFFICE_XML_ENTRY_BYTES)?
                {
                    let items = parse_smartart_texts(&data_bytes, ctx.deadline)?;
                    if items.is_empty() {
                        out.push(OfficeBlock::Unsupported {
                            label: "[SmartArt (未対応要素)]".to_string(),
                        });
                    } else {
                        out.extend(items);
                    }
                }
            }
        }
    }
    Ok(())
}

fn parse_smartart_texts(bytes: &[u8], deadline: &ParseDeadline) -> Result<Vec<OfficeBlock>, OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut items = Vec::new();
    let mut in_p = false;
    let mut in_t = false;
    let mut cur = String::new();

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"p" {
                    in_p = true;
                    cur.clear();
                } else if in_p && name == b"t" {
                    in_t = true;
                }
            }
            Ok(Event::Text(ref e)) if in_t => {
                if let Some(t) = text_content(e) {
                    cur.push_str(&t);
                }
            }
            Ok(Event::GeneralRef(ref e)) if in_t => {
                if let Some(t) = resolve_general_ref(e) {
                    cur.push_str(&t);
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"t" {
                    in_t = false;
                } else if name == b"p" && in_p {
                    in_p = false;
                    let trimmed = cur.trim();
                    if !trimmed.is_empty() {
                        items.push(OfficeBlock::ListItem {
                            ordered: false,
                            level: 0,
                            runs: vec![OfficeTextRun {
                                text: trimmed.to_string(),
                                bold: false,
                                italic: false,
                                underline: false,
                                strike: false,
                                link_url: None,
                                note_ref: None,
                            }],
                        });
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(items)
}

fn parse_drawing_table(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
    base_depth: usize,
) -> Result<Option<OfficeBlock>, OfficeError> {
    let mut buf = Vec::new();
    let mut rows = Vec::new();
    let mut depth = 0usize;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                if base_depth + depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"tr" {
                    let is_header = rows.is_empty();
                    let cells = parse_drawing_table_row(reader, rels, deadline, base_depth + 1, is_header)?;
                    rows.push(OfficeTableRow { cells, is_header });
                } else {
                    depth += 1;
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"tbl" {
                    break;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    if rows.is_empty() {
        Ok(None)
    } else {
        Ok(Some(OfficeBlock::Table { rows }))
    }
}

fn parse_drawing_table_row(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
    base_depth: usize,
    is_header: bool,
) -> Result<Vec<OfficeTableCell>, OfficeError> {
    let mut buf = Vec::new();
    let mut cells = Vec::new();
    let mut depth = 0usize;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"tc" {
                    let colspan = attr_value(e, reader, b"gridSpan")
                        .and_then(|v| v.parse::<u32>().ok())
                        .unwrap_or(1)
                        .max(1);
                    let rowspan = attr_value(e, reader, b"rowSpan")
                        .and_then(|v| v.parse::<u32>().ok())
                        .unwrap_or(1)
                        .max(1);
                    let covered = attr_value(e, reader, b"hMerge").as_deref() == Some("1")
                        || attr_value(e, reader, b"vMerge").as_deref() == Some("1");
                    let blocks = parse_drawing_table_cell(reader, rels, deadline, base_depth + 1)?;
                    if !covered {
                        cells.push(OfficeTableCell {
                            blocks,
                            colspan,
                            rowspan,
                            is_header,
                        });
                    }
                } else {
                    depth += 1;
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"tr" {
                    break;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    Ok(cells)
}

fn parse_drawing_table_cell(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
    base_depth: usize,
) -> Result<Vec<OfficeBlock>, OfficeError> {
    let mut buf = Vec::new();
    let mut blocks = Vec::new();
    let mut depth = 0usize;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"txBody" {
                    blocks.extend(parse_text_body(reader, rels, deadline, base_depth + 1, false)?);
                } else {
                    depth += 1;
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"tc" {
                    break;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    Ok(blocks)
}

fn parse_text_body(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
    base_depth: usize,
    as_heading: bool,
) -> Result<Vec<OfficeBlock>, OfficeError> {
    let mut buf = Vec::new();
    let mut blocks = Vec::new();
    let mut depth = 0usize;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                if base_depth + depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"p" {
                    if let Some(block) = parse_drawing_paragraph(reader, rels, deadline, as_heading)? {
                        blocks.push(block);
                    }
                } else {
                    depth += 1;
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                if depth == 0 && local_name(qname.as_ref()) == b"txBody" {
                    break;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    Ok(blocks)
}

#[derive(Default)]
struct DrawingRunStyle {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    link_url: Option<String>,
}

fn parse_drawing_paragraph(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
    as_heading: bool,
) -> Result<Option<OfficeBlock>, OfficeError> {
    let mut buf = Vec::new();
    let mut runs: Vec<OfficeTextRun> = Vec::new();
    let mut level = 0u8;
    let mut has_bullet = false;
    let mut ordered = false;
    let mut bu_none = false;
    let mut in_ppr = false;
    let mut in_r = false;
    let mut in_rpr = false;
    let mut in_t = false;
    let mut style = DrawingRunStyle::default();
    let mut depth = 0usize;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                depth += 1;
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"pPr" if depth == 1 => {
                        in_ppr = true;
                        if let Some(v) = attr_value(e, reader, b"lvl").and_then(|s| s.parse::<u8>().ok()) {
                            level = v;
                        }
                    }
                    b"buNone" if in_ppr => bu_none = true,
                    b"buChar" if in_ppr => has_bullet = true,
                    b"buAutoNum" if in_ppr => {
                        has_bullet = true;
                        ordered = true;
                    }
                    b"r" | b"fld" => {
                        in_r = true;
                        style = DrawingRunStyle::default();
                    }
                    b"rPr" if in_r => {
                        in_rpr = true;
                        apply_drawing_rpr(e, reader, &mut style);
                    }
                    b"hlinkClick" if in_rpr => {
                        style.link_url = attr_value(e, reader, b"id")
                            .and_then(|id| rels.get(&id))
                            .filter(|r| r.external)
                            .and_then(|r| sanitize_external_url(&r.target));
                    }
                    b"t" if in_r => in_t = true,
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"pPr" if depth == 0 => {
                        if let Some(v) = attr_value(e, reader, b"lvl").and_then(|s| s.parse::<u8>().ok()) {
                            level = v;
                        }
                    }
                    b"buNone" if in_ppr => bu_none = true,
                    b"buChar" if in_ppr => has_bullet = true,
                    b"buAutoNum" if in_ppr => {
                        has_bullet = true;
                        ordered = true;
                    }
                    b"rPr" if in_r => apply_drawing_rpr(e, reader, &mut style),
                    b"hlinkClick" if in_rpr => {
                        style.link_url = attr_value(e, reader, b"id")
                            .and_then(|id| rels.get(&id))
                            .filter(|r| r.external)
                            .and_then(|r| sanitize_external_url(&r.target));
                    }
                    b"br" => runs.push(OfficeTextRun {
                        text: "\n".to_string(),
                        bold: false,
                        italic: false,
                        underline: false,
                        strike: false,
                        link_url: None,
                        note_ref: None,
                    }),
                    _ => {}
                }
            }
            Ok(Event::Text(ref e)) if in_t => {
                if let Some(t) = text_content(e) {
                    if !t.is_empty() {
                        runs.push(OfficeTextRun {
                            text: t,
                            bold: style.bold,
                            italic: style.italic,
                            underline: style.underline,
                            strike: style.strike,
                            link_url: style.link_url.clone(),
                            note_ref: None,
                        });
                    }
                }
            }
            Ok(Event::GeneralRef(ref e)) if in_t => {
                if let Some(t) = resolve_general_ref(e) {
                    runs.push(OfficeTextRun {
                        text: t,
                        bold: style.bold,
                        italic: style.italic,
                        underline: style.underline,
                        strike: style.strike,
                        link_url: style.link_url.clone(),
                        note_ref: None,
                    });
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"p" {
                    break;
                }
                match name {
                    b"pPr" => in_ppr = false,
                    b"r" | b"fld" => {
                        in_r = false;
                        in_rpr = false;
                        in_t = false;
                    }
                    b"rPr" => in_rpr = false,
                    b"t" => in_t = false,
                    _ => {}
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }

    if !runs.iter().any(|r| !r.text.is_empty()) {
        return Ok(None);
    }
    if as_heading {
        Ok(Some(OfficeBlock::Heading { level: 2, runs }))
    } else if !bu_none && (has_bullet || level > 0) {
        Ok(Some(OfficeBlock::ListItem { ordered, level, runs }))
    } else {
        Ok(Some(OfficeBlock::Paragraph { runs }))
    }
}

fn apply_drawing_rpr(e: &BytesStart<'_>, reader: &Reader<&[u8]>, style: &mut DrawingRunStyle) {
    if let Some(v) = attr_value(e, reader, b"b") {
        style.bold = v == "1" || v.eq_ignore_ascii_case("true");
    }
    if let Some(v) = attr_value(e, reader, b"i") {
        style.italic = v == "1" || v.eq_ignore_ascii_case("true");
    }
    if let Some(v) = attr_value(e, reader, b"u") {
        style.underline = !v.eq_ignore_ascii_case("none");
    }
    if let Some(v) = attr_value(e, reader, b"strike") {
        style.strike = !v.eq_ignore_ascii_case("noStrike");
    }
}

fn parse_notes_slide(bytes: &[u8], deadline: &ParseDeadline) -> Result<Vec<String>, OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut notes = Vec::new();
    let mut in_sp = false;
    let mut is_body_shape = false;
    let mut in_p = false;
    let mut in_t = false;
    let mut cur = String::new();

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"sp" => {
                        in_sp = true;
                        is_body_shape = false;
                    }
                    b"ph" if in_sp => {
                        if attr_value(e, &reader, b"type").as_deref() == Some("body") {
                            is_body_shape = true;
                        }
                    }
                    b"p" if in_sp && is_body_shape => {
                        in_p = true;
                        cur.clear();
                    }
                    b"t" if in_p => in_t = true,
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                if in_sp && local_name(qname.as_ref()) == b"ph" {
                    if attr_value(e, &reader, b"type").as_deref() == Some("body") {
                        is_body_shape = true;
                    }
                }
            }
            Ok(Event::Text(ref e)) if in_t => {
                if let Some(t) = text_content(e) {
                    cur.push_str(&t);
                }
            }
            Ok(Event::GeneralRef(ref e)) if in_t => {
                if let Some(t) = resolve_general_ref(e) {
                    cur.push_str(&t);
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"t" => in_t = false,
                    b"p" if in_p => {
                        in_p = false;
                        let trimmed = cur.trim();
                        if !trimmed.is_empty() {
                            notes.push(trimmed.to_string());
                        }
                    }
                    b"sp" => {
                        in_sp = false;
                        is_body_shape = false;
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
    Ok(notes)
}

#[cfg(test)]
mod tests {
    use super::super::{parse_office_document, OfficeContent, OfficeKind};
    use super::*;
    use crate::ziptext::build_stored_zip;

    // Feature: PowerPoint プレゼンテーションの構造化パース
    // Scenario: スライド順・非表示スライド・タイトル・グループ図形・表・SmartArt・画像・発表者ノート・グラフを抽出する
    // Given: 2スライド（2枚目は非表示）、グループ図形、表、SmartArt、PNG画像、グラフ、発表者ノートを含む .pptx
    // When: parse_office_document(..., OfficeKind::PowerPoint) を実行する
    // Then: スライド順にタイトル・本文・表・SmartArt項目・画像・グラフプレースホルダ・ノートが抽出される
    #[test]
    fn powerpoint_extracts_slides_groups_tables_smartart_images_charts_and_notes() {
        let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"#;
        let pres_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rSlide1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rSlide2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>"#;
        let pres = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rSlide1"/>
    <p:sldId id="257" r:id="rSlide2"/>
  </p:sldIdLst>
</p:presentation>"#;
        let slide1_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/>
  <Relationship Id="rSmart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/>
  <Relationship Id="rNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>"#;
        let slide1 = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
       xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"
       xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>表紙タイトル</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:grpSp>
      <p:sp><p:txBody><a:p><a:r><a:t>グループ内テキスト</a:t></a:r></a:p></p:txBody></p:sp>
    </p:grpSp>
    <p:pic>
      <p:nvPicPr><p:cNvPr id="3" name="Logo"/></p:nvPicPr>
      <p:blipFill><a:blip r:embed="rImg"/></p:blipFill>
    </p:pic>
    <p:graphicFrame><a:graphic><a:graphicData>
      <a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>セル1</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl>
    </a:graphicData></a:graphic></p:graphicFrame>
    <p:graphicFrame><a:graphic><a:graphicData><dgm:relIds r:dm="rSmart"/></a:graphicData></a:graphic></p:graphicFrame>
    <p:graphicFrame><a:graphic><a:graphicData><c:chart r:id="rChart"/></a:graphicData></a:graphic></p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>"#.as_bytes();
        let slide2 = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld show="0" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>補足スライド</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>"#.as_bytes();
        let smartart = r#"<?xml version="1.0" encoding="UTF-8"?>
<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>工程A</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst>
</dgm:dataModel>"#.as_bytes();
        let notes1 = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>発表メモ1</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>"#.as_bytes();

        let zip = build_stored_zip(&[
            ("_rels/.rels", root_rels),
            ("ppt/_rels/presentation.xml.rels", pres_rels),
            ("ppt/presentation.xml", pres),
            ("ppt/slides/_rels/slide1.xml.rels", slide1_rels),
            ("ppt/slides/slide1.xml", slide1),
            ("ppt/slides/slide2.xml", slide2),
            ("ppt/diagrams/data1.xml", smartart),
            ("ppt/notesSlides/notesSlide1.xml", notes1),
            ("ppt/media/logo.png", b"\x89PNG\r\n\x1a\n"),
        ]);

        let parsed = parse_office_document(&zip, OfficeKind::PowerPoint).unwrap();
        let OfficeContent::PowerPoint { presentation } = &parsed.initial_content else {
            panic!("expected PowerPoint");
        };
        assert_eq!(presentation.slides.len(), 2);
        let s1 = &presentation.slides[0];
        assert_eq!(s1.title, "表紙タイトル");
        assert!(!s1.hidden);
        assert_eq!(s1.notes, vec!["発表メモ1".to_string()]);
        assert!(s1.blocks.iter().any(|b| matches!(b, OfficeBlock::Paragraph { runs } if runs[0].text == "グループ内テキスト")));
        assert!(s1.blocks.iter().any(|b| matches!(b, OfficeBlock::Image { mime_type, .. } if mime_type == "image/png")));
        assert!(s1.blocks.iter().any(|b| matches!(b, OfficeBlock::Table { rows } if rows.len() == 1)));
        assert!(s1.blocks.iter().any(|b| matches!(b, OfficeBlock::ListItem { runs, .. } if runs[0].text == "工程A")));
        assert!(s1.blocks.iter().any(|b| matches!(b, OfficeBlock::Unsupported { label } if label.contains("グラフ"))));

        let s2 = &presentation.slides[1];
        assert!(s2.hidden);
        assert_eq!(s2.slide_number, 2);
    }
}
