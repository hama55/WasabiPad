use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use std::collections::HashMap;

use super::xml_util::{
    attr_rel_id, attr_value, decode_xml_bytes, local_name, resolve_general_ref,
    sanitize_external_url, text_content, ParseDeadline, MAX_OFFICE_XML_DEPTH,
};
use super::zip_package::{find_rel_target, load_media_block, OfficeZipPackage, RelTarget};
use super::{
    OfficeBlock, OfficeError, OfficeNoteItem, OfficeTableCell, OfficeTableRow, OfficeTextRun,
    OfficeWordDocument, WordPageLayout, MAX_OFFICE_XML_ENTRY_BYTES,
};

struct WordContext<'a> {
    pkg: &'a mut OfficeZipPackage,
    deadline: &'a ParseDeadline,
    heading_styles: HashMap<String, u8>,
    num_to_abstract: HashMap<String, String>,
    abstract_level_ordered: HashMap<(String, u8), bool>,
    media: HashMap<String, Vec<u8>>,
    media_id_by_path: HashMap<String, String>,
    warnings: Vec<String>,
}

impl<'a> WordContext<'a> {
    fn load_media_block(&mut self, target_path: &str, alt: String) -> Result<OfficeBlock, OfficeError> {
        load_media_block(
            self.pkg,
            &mut self.media,
            &mut self.media_id_by_path,
            target_path,
            alt,
        )
    }

    fn is_ordered_list(&self, num_id: &str, level: u8) -> bool {
        let Some(abs_id) = self.num_to_abstract.get(num_id) else {
            return false;
        };
        self.abstract_level_ordered
            .get(&(abs_id.clone(), level))
            .copied()
            .unwrap_or(false)
    }
}

pub(crate) fn parse_word(
    pkg: &mut OfficeZipPackage,
    root_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<(OfficeWordDocument, HashMap<String, Vec<u8>>, Vec<String>), OfficeError> {
    let doc_path = find_rel_target(root_rels, "/officeDocument", "word/document.xml");

    let doc_rels = pkg.read_rels(&doc_path, deadline)?;
    let heading_styles = parse_styles(pkg, &doc_rels, deadline)?;
    let (num_to_abstract, abstract_level_ordered) = parse_numbering(pkg, &doc_rels, deadline)?;

    let doc_bytes = pkg.read_entry(&doc_path, MAX_OFFICE_XML_ENTRY_BYTES)?;
    let mut ctx = WordContext {
        pkg,
        deadline,
        heading_styles,
        num_to_abstract,
        abstract_level_ordered,
        media: HashMap::new(),
        media_id_by_path: HashMap::new(),
        warnings: Vec::new(),
    };

    let page_layout = extract_word_page_layout(&doc_bytes, deadline)?;
    let blocks = parse_blocks_from_xml(&doc_bytes, b"body", &doc_rels, &mut ctx)?;
    let footnotes = parse_notes(
        &doc_rels,
        "/footnotes",
        "word/footnotes.xml",
        b"footnote",
        "脚注",
        &mut ctx,
    )?;
    let endnotes = parse_notes(
        &doc_rels,
        "/endnotes",
        "word/endnotes.xml",
        b"endnote",
        "文末脚注",
        &mut ctx,
    )?;

    Ok((
        OfficeWordDocument {
            page_layout,
            blocks,
            footnotes,
            endnotes,
        },
        ctx.media,
        ctx.warnings,
    ))
}

fn twips_to_px(raw: Option<String>, default_px: u32) -> u32 {
    let Some(val) = raw.and_then(|s| s.parse::<f64>().ok()) else {
        return default_px;
    };
    if !val.is_finite() || val < 0.0 {
        return default_px;
    }
    (val / 15.0).round() as u32
}

fn extract_word_page_layout(
    bytes: &[u8],
    deadline: &ParseDeadline,
) -> Result<WordPageLayout, OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut depth = 0usize;
    let mut body_depth: Option<usize> = None;
    let mut in_sect_pr = false;
    let mut sect_is_body_direct = false;

    let mut fallback_layout: Option<WordPageLayout> = None;
    let mut body_layout: Option<WordPageLayout> = None;
    let mut cur = WordPageLayout::default();
    let mut cur_has_data = false;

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
                if name == b"body" && body_depth.is_none() {
                    body_depth = Some(depth);
                } else if name == b"sectPr" && !in_sect_pr {
                    in_sect_pr = true;
                    sect_is_body_direct = body_depth.is_some_and(|bd| depth == bd + 1);
                    cur = WordPageLayout::default();
                    cur_has_data = false;
                } else if in_sect_pr {
                    apply_sect_pr_child(e, &reader, name, &mut cur, &mut cur_has_data);
                }
            }
            Ok(Event::Empty(ref e)) => {
                if in_sect_pr {
                    let qname = e.name();
                    let name = local_name(qname.as_ref());
                    apply_sect_pr_child(e, &reader, name, &mut cur, &mut cur_has_data);
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"sectPr" && in_sect_pr {
                    in_sect_pr = false;
                    if cur_has_data {
                        let clamped = clamp_word_page_layout(cur.clone());
                        if sect_is_body_direct {
                            body_layout = Some(clamped);
                        } else if fallback_layout.is_none() {
                            fallback_layout = Some(clamped);
                        }
                    }
                } else if name == b"body" && body_depth == Some(depth) {
                    body_depth = None;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    Ok(body_layout.or(fallback_layout).unwrap_or_default())
}

fn apply_sect_pr_child(
    e: &BytesStart<'_>,
    reader: &Reader<&[u8]>,
    name: &[u8],
    cur: &mut WordPageLayout,
    has_data: &mut bool,
) {
    if name == b"pgSz" {
        let mut w = twips_to_px(attr_value(e, reader, b"w"), cur.width_px);
        let mut h = twips_to_px(attr_value(e, reader, b"h"), cur.height_px);
        let orient_landscape = attr_value(e, reader, b"orient")
            .is_some_and(|v| v.eq_ignore_ascii_case("landscape"));
        if orient_landscape && w < h {
            std::mem::swap(&mut w, &mut h);
        }
        cur.width_px = w;
        cur.height_px = h;
        cur.landscape = orient_landscape || w > h;
        *has_data = true;
    } else if name == b"pgMar" {
        cur.margin_top_px = twips_to_px(attr_value(e, reader, b"top"), cur.margin_top_px);
        cur.margin_right_px = twips_to_px(attr_value(e, reader, b"right"), cur.margin_right_px);
        cur.margin_bottom_px = twips_to_px(attr_value(e, reader, b"bottom"), cur.margin_bottom_px);
        cur.margin_left_px = twips_to_px(attr_value(e, reader, b"left"), cur.margin_left_px);
        *has_data = true;
    }
}

fn clamp_word_page_layout(mut layout: WordPageLayout) -> WordPageLayout {
    layout.width_px = layout.width_px.clamp(320, 2400);
    layout.height_px = layout.height_px.clamp(320, 3200);
    let max_mx = layout.width_px / 3;
    let max_my = layout.height_px / 3;
    layout.margin_left_px = layout.margin_left_px.min(max_mx);
    layout.margin_right_px = layout.margin_right_px.min(max_mx);
    layout.margin_top_px = layout.margin_top_px.min(max_my);
    layout.margin_bottom_px = layout.margin_bottom_px.min(max_my);
    layout
}

fn parse_styles(
    pkg: &mut OfficeZipPackage,
    doc_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<HashMap<String, u8>, OfficeError> {
    let path = find_rel_target(doc_rels, "/styles", "word/styles.xml");
    let Some(bytes) = pkg.read_entry_optional(&path, MAX_OFFICE_XML_ENTRY_BYTES)? else {
        return Ok(HashMap::new());
    };
    let xml = decode_xml_bytes(&bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut map = HashMap::new();
    let mut current_id: Option<String> = None;
    let mut current_level: Option<u8> = None;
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
                if name == b"style" {
                    current_id = attr_value(e, &reader, b"styleId");
                    current_level = current_id.as_deref().and_then(heading_level_from_name);
                } else if current_id.is_some() {
                    check_style_hint(e, &reader, name, &mut current_level);
                }
            }
            Ok(Event::Empty(ref e)) => {
                if current_id.is_some() {
                    let qname = e.name();
                let name = local_name(qname.as_ref());
                    check_style_hint(e, &reader, name, &mut current_level);
                }
            }
            Ok(Event::End(ref e)) => {
                depth = depth.saturating_sub(1);
                if local_name(e.name().as_ref()) == b"style" {
                    if let (Some(id), Some(level)) = (current_id.take(), current_level.take()) {
                        map.insert(id, level);
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(map)
}

fn check_style_hint(
    e: &BytesStart<'_>,
    reader: &Reader<&[u8]>,
    name: &[u8],
    current_level: &mut Option<u8>,
) {
    if name == b"outlineLvl" {
        if let Some(val) = attr_value(e, reader, b"val").and_then(|v| v.parse::<u8>().ok()) {
            if val < 9 {
                *current_level = Some((val + 1).min(6));
            }
        }
    } else if name == b"name" && current_level.is_none() {
        if let Some(val) = attr_value(e, reader, b"val") {
            *current_level = heading_level_from_name(&val);
        }
    }
}

fn heading_level_from_name(name: &str) -> Option<u8> {
    let lower = name.trim().to_ascii_lowercase();
    if lower == "title" {
        return Some(1);
    }
    for prefix in ["heading ", "heading", "見出し ", "見出し"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if let Ok(n) = rest.trim().parse::<u8>() {
                if (1..=6).contains(&n) {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn parse_numbering(
    pkg: &mut OfficeZipPackage,
    doc_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<(HashMap<String, String>, HashMap<(String, u8), bool>), OfficeError> {
    let path = find_rel_target(doc_rels, "/numbering", "word/numbering.xml");
    let Some(bytes) = pkg.read_entry_optional(&path, MAX_OFFICE_XML_ENTRY_BYTES)? else {
        return Ok((HashMap::new(), HashMap::new()));
    };
    let xml = decode_xml_bytes(&bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut num_to_abstract = HashMap::new();
    let mut abstract_level_ordered = HashMap::new();
    let mut cur_abs: Option<String> = None;
    let mut cur_ilvl: Option<u8> = None;
    let mut cur_num: Option<String> = None;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"abstractNum" => cur_abs = attr_value(e, &reader, b"abstractNumId"),
                    b"lvl" => {
                        cur_ilvl = attr_value(e, &reader, b"ilvl").and_then(|v| v.parse().ok());
                    }
                    b"num" => cur_num = attr_value(e, &reader, b"numId"),
                    b"numFmt" => record_num_fmt(e, &reader, &cur_abs, cur_ilvl, &mut abstract_level_ordered),
                    b"abstractNumId" => record_num_link(e, &reader, &cur_num, &mut num_to_abstract),
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"numFmt" => record_num_fmt(e, &reader, &cur_abs, cur_ilvl, &mut abstract_level_ordered),
                    b"abstractNumId" => record_num_link(e, &reader, &cur_num, &mut num_to_abstract),
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => match local_name(e.name().as_ref()) {
                b"abstractNum" => {
                    cur_abs = None;
                    cur_ilvl = None;
                }
                b"lvl" => cur_ilvl = None,
                b"num" => cur_num = None,
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    Ok((num_to_abstract, abstract_level_ordered))
}

fn record_num_fmt(
    e: &BytesStart<'_>,
    reader: &Reader<&[u8]>,
    cur_abs: &Option<String>,
    cur_ilvl: Option<u8>,
    out: &mut HashMap<(String, u8), bool>,
) {
    if let (Some(abs), Some(ilvl), Some(val)) = (cur_abs, cur_ilvl, attr_value(e, reader, b"val")) {
        let ordered = !matches!(val.as_str(), "bullet" | "none");
        out.insert((abs.clone(), ilvl), ordered);
    }
}

fn record_num_link(
    e: &BytesStart<'_>,
    reader: &Reader<&[u8]>,
    cur_num: &Option<String>,
    out: &mut HashMap<String, String>,
) {
    if let (Some(num), Some(val)) = (cur_num, attr_value(e, reader, b"val")) {
        out.insert(num.clone(), val);
    }
}

fn parse_notes(
    doc_rels: &HashMap<String, RelTarget>,
    rel_suffix: &str,
    fallback_path: &str,
    item_tag: &[u8],
    label_prefix: &str,
    ctx: &mut WordContext<'_>,
) -> Result<Vec<OfficeNoteItem>, OfficeError> {
    let path = find_rel_target(doc_rels, rel_suffix, fallback_path);
    let Some(bytes) = ctx.pkg.read_entry_optional(&path, MAX_OFFICE_XML_ENTRY_BYTES)? else {
        return Ok(Vec::new());
    };
    let note_rels = ctx.pkg.read_rels(&path, ctx.deadline)?;
    let xml = decode_xml_bytes(&bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut notes = Vec::new();
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                depth += 1;
                if depth > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                if local_name(e.name().as_ref()) == item_tag {
                    let note_type = attr_value(e, &reader, b"type");
                    let id = attr_value(e, &reader, b"id").unwrap_or_default();
                    let is_separator = matches!(
                        note_type.as_deref(),
                        Some("separator") | Some("continuationSeparator") | Some("continuationNotice")
                    ) || id == "-1" || id == "0";
                    let blocks = parse_container_blocks(&mut reader, item_tag, &note_rels, ctx, depth)?;
                    depth = depth.saturating_sub(1);
                    if !is_separator && !blocks.is_empty() {
                        notes.push(OfficeNoteItem {
                            label: format!("{label_prefix} {id}"),
                            id,
                            blocks,
                        });
                    }
                }
            }
            Ok(Event::End(_)) => {
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(notes)
}

fn parse_blocks_from_xml(
    bytes: &[u8],
    container_tag: &[u8],
    rels: &HashMap<String, RelTarget>,
    ctx: &mut WordContext<'_>,
) -> Result<Vec<OfficeBlock>, OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut depth = 0usize;
    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                depth += 1;
                if depth > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                if local_name(e.name().as_ref()) == container_tag {
                    return parse_container_blocks(&mut reader, container_tag, rels, ctx, depth);
                }
            }
            Ok(Event::End(_)) => depth = depth.saturating_sub(1),
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    Ok(Vec::new())
}

fn parse_container_blocks(
    reader: &mut Reader<&[u8]>,
    end_tag: &[u8],
    rels: &HashMap<String, RelTarget>,
    ctx: &mut WordContext<'_>,
    base_depth: usize,
) -> Result<Vec<OfficeBlock>, OfficeError> {
    let mut blocks = Vec::new();
    let mut buf = Vec::new();
    let mut rel_depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = local_name(e.name().as_ref()).to_vec();
                if base_depth + rel_depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                if name == b"p" {
                    let parsed = parse_paragraph(reader, rels, ctx, base_depth + rel_depth + 1)?;
                    blocks.extend(parsed);
                } else if name == b"tbl" {
                    if let Some(tbl) = parse_table(reader, rels, ctx, base_depth + rel_depth + 1)? {
                        blocks.push(tbl);
                    }
                } else if name == b"del" || name == b"moveFrom" {
                    skip_element(reader, &name, ctx.deadline)?;
                } else {
                    rel_depth += 1;
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if rel_depth == 0 && name == end_tag {
                    break;
                }
                rel_depth = rel_depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }
    Ok(blocks)
}

fn skip_element(
    reader: &mut Reader<&[u8]>,
    tag: &[u8],
    deadline: &ParseDeadline,
) -> Result<(), OfficeError> {
    let mut buf = Vec::new();
    let mut depth = 1usize;
    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                if local_name(e.name().as_ref()) == tag {
                    depth += 1;
                }
            }
            Ok(Event::End(ref e)) => {
                if local_name(e.name().as_ref()) == tag {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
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

#[derive(Default, Clone)]
struct RunStyle {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
}

fn parse_paragraph(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut WordContext<'_>,
    base_depth: usize,
) -> Result<Vec<OfficeBlock>, OfficeError> {
    let mut buf = Vec::new();
    let mut heading_level: Option<u8> = None;
    let mut list_num_id: Option<String> = None;
    let mut list_level: u8 = 0;
    let mut runs: Vec<OfficeTextRun> = Vec::new();
    let mut extra_blocks: Vec<OfficeBlock> = Vec::new();

    let mut in_ppr = false;
    let mut in_numpr = false;
    let mut in_r = false;
    let mut in_rpr = false;
    let mut in_t = false;
    let mut cur_style = RunStyle::default();
    let mut active_link: Option<String> = None;
    let mut link_depth: Option<usize> = None;
    let mut drawing_depth: Option<usize> = None;
    let mut drawing_has_image = false;
    let mut drawing_has_chart = false;
    let mut drawing_alt = String::new();
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = local_name(e.name().as_ref()).to_vec();
                if base_depth + depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                if name == b"del" || name == b"moveFrom" || name == b"delText" {
                    skip_element(reader, &name, ctx.deadline)?;
                    buf.clear();
                    continue;
                }
                if name == b"object" {
                    skip_element(reader, b"object", ctx.deadline)?;
                    extra_blocks.push(OfficeBlock::Unsupported {
                        label: "[埋め込みオブジェクト (未対応要素)]".to_string(),
                    });
                    buf.clear();
                    continue;
                }
                depth += 1;
                match name.as_slice() {
                    b"pPr" if !in_r => in_ppr = true,
                    b"numPr" if in_ppr => in_numpr = true,
                    b"pStyle" if in_ppr => {
                        if let Some(style_id) = attr_value(e, reader, b"val") {
                            heading_level = ctx
                                .heading_styles
                                .get(&style_id)
                                .copied()
                                .or_else(|| heading_level_from_name(&style_id));
                        }
                    }
                    b"outlineLvl" if in_ppr && heading_level.is_none() => {
                        if let Some(val) = attr_value(e, reader, b"val").and_then(|v| v.parse::<u8>().ok()) {
                            if val < 9 {
                                heading_level = Some((val + 1).min(6));
                            }
                        }
                    }
                    b"numId" if in_numpr => list_num_id = attr_value(e, reader, b"val"),
                    b"ilvl" if in_numpr => {
                        if let Some(v) = attr_value(e, reader, b"val").and_then(|v| v.parse::<u8>().ok()) {
                            list_level = v;
                        }
                    }
                    b"hyperlink" => {
                        active_link = attr_rel_id(e, reader)
                            .and_then(|id| rels.get(&id))
                            .filter(|r| r.external)
                            .and_then(|r| sanitize_external_url(&r.target));
                        link_depth = Some(depth);
                    }
                    b"r" if drawing_depth.is_none() => {
                        in_r = true;
                        cur_style = RunStyle::default();
                    }
                    b"rPr" if in_r => in_rpr = true,
                    b"t" if in_r && drawing_depth.is_none() => in_t = true,
                    b"drawing" | b"pict" if drawing_depth.is_none() => {
                        drawing_depth = Some(depth);
                        drawing_has_image = false;
                        drawing_has_chart = false;
                        drawing_alt.clear();
                    }
                    b"docPr" if drawing_depth.is_some() => {
                        drawing_alt = attr_value(e, reader, b"descr")
                            .or_else(|| attr_value(e, reader, b"name"))
                            .unwrap_or_default();
                    }
                    b"chart" if drawing_depth.is_some() => drawing_has_chart = true,
                    b"blip" | b"imagedata" if drawing_depth.is_some() => {
                        if let Some(rid) = attr_value(e, reader, b"embed").or_else(|| attr_value(e, reader, b"id")) {
                            if let Some(rel) = rels.get(&rid) {
                                if !rel.external {
                                    drawing_has_image = true;
                                    let block = ctx.load_media_block(&rel.target, drawing_alt.clone())?;
                                    extra_blocks.push(block);
                                }
                            }
                        }
                    }
                    _ if in_rpr => apply_run_prop(e, reader, &name, &mut cur_style),
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"pStyle" if in_ppr => {
                        if let Some(style_id) = attr_value(e, reader, b"val") {
                            heading_level = ctx
                                .heading_styles
                                .get(&style_id)
                                .copied()
                                .or_else(|| heading_level_from_name(&style_id));
                        }
                    }
                    b"outlineLvl" if in_ppr && heading_level.is_none() => {
                        if let Some(val) = attr_value(e, reader, b"val").and_then(|v| v.parse::<u8>().ok()) {
                            if val < 9 {
                                heading_level = Some((val + 1).min(6));
                            }
                        }
                    }
                    b"numId" if in_numpr => list_num_id = attr_value(e, reader, b"val"),
                    b"ilvl" if in_numpr => {
                        if let Some(v) = attr_value(e, reader, b"val").and_then(|v| v.parse::<u8>().ok()) {
                            list_level = v;
                        }
                    }
                    b"br" | b"cr" if in_r && drawing_depth.is_none() => {
                        push_run(&mut runs, "\n".to_string(), &cur_style, &active_link, None);
                    }
                    b"tab" if in_r && drawing_depth.is_none() => {
                        push_run(&mut runs, "\t".to_string(), &cur_style, &active_link, None);
                    }
                    b"footnoteReference" if in_r => {
                        if let Some(id) = attr_value(e, reader, b"id") {
                            push_run(&mut runs, String::new(), &cur_style, &active_link, Some(format!("[{id}]")));
                        }
                    }
                    b"endnoteReference" if in_r => {
                        if let Some(id) = attr_value(e, reader, b"id") {
                            push_run(&mut runs, String::new(), &cur_style, &active_link, Some(format!("[*{id}]")));
                        }
                    }
                    b"docPr" if drawing_depth.is_some() => {
                        drawing_alt = attr_value(e, reader, b"descr")
                            .or_else(|| attr_value(e, reader, b"name"))
                            .unwrap_or_default();
                    }
                    b"chart" if drawing_depth.is_some() => drawing_has_chart = true,
                    b"blip" | b"imagedata" if drawing_depth.is_some() => {
                        if let Some(rid) = attr_value(e, reader, b"embed").or_else(|| attr_value(e, reader, b"id")) {
                            if let Some(rel) = rels.get(&rid) {
                                if !rel.external {
                                    drawing_has_image = true;
                                    let block = ctx.load_media_block(&rel.target, drawing_alt.clone())?;
                                    extra_blocks.push(block);
                                }
                            }
                        }
                    }
                    _ if in_rpr => apply_run_prop(e, reader, name, &mut cur_style),
                    _ => {}
                }
            }
            Ok(Event::Text(ref e)) if in_t && drawing_depth.is_none() => {
                if let Some(text) = text_content(e) {
                    if !text.is_empty() {
                        push_run(&mut runs, text, &cur_style, &active_link, None);
                    }
                }
            }
            Ok(Event::GeneralRef(ref e)) if in_t && drawing_depth.is_none() => {
                if let Some(text) = resolve_general_ref(e) {
                    push_run(&mut runs, text, &cur_style, &active_link, None);
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"p" {
                    break;
                }
                if drawing_depth == Some(depth) {
                    if drawing_has_chart {
                        extra_blocks.push(OfficeBlock::Unsupported {
                            label: "[グラフ (未対応要素)]".to_string(),
                        });
                    } else if !drawing_has_image {
                        let label = if drawing_alt.is_empty() {
                            "[図形 (未対応要素)]".to_string()
                        } else {
                            format!("[図形: {drawing_alt} (未対応要素)]")
                        };
                        extra_blocks.push(OfficeBlock::Unsupported { label });
                    }
                    drawing_depth = None;
                }
                if link_depth == Some(depth) {
                    active_link = None;
                    link_depth = None;
                }
                match name {
                    b"pPr" if !in_r => in_ppr = false,
                    b"numPr" => in_numpr = false,
                    b"r" if drawing_depth.is_none() => {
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

    let mut out = Vec::new();
    let has_text = runs.iter().any(|r| !r.text.is_empty() || r.note_ref.is_some());
    if has_text {
        if let Some(level) = heading_level {
            out.push(OfficeBlock::Heading { level, runs });
        } else if let Some(num_id) = list_num_id.filter(|id| id != "0") {
            let ordered = ctx.is_ordered_list(&num_id, list_level);
            out.push(OfficeBlock::ListItem {
                ordered,
                level: list_level,
                runs,
            });
        } else {
            out.push(OfficeBlock::Paragraph { runs });
        }
    }
    out.extend(extra_blocks);
    Ok(out)
}

fn apply_run_prop(
    e: &BytesStart<'_>,
    reader: &Reader<&[u8]>,
    name: &[u8],
    style: &mut RunStyle,
) {
    let enabled = || {
        !matches!(
            attr_value(e, reader, b"val").as_deref(),
            Some("0") | Some("false") | Some("none")
        )
    };
    match name {
        b"b" | b"bCs" => style.bold = enabled(),
        b"i" | b"iCs" => style.italic = enabled(),
        b"u" => style.underline = enabled(),
        b"strike" | b"dstrike" => style.strike = enabled(),
        _ => {}
    }
}

fn push_run(
    runs: &mut Vec<OfficeTextRun>,
    text: String,
    style: &RunStyle,
    link_url: &Option<String>,
    note_ref: Option<String>,
) {
    if note_ref.is_none() {
        if let Some(last) = runs.last_mut() {
            if last.bold == style.bold
                && last.italic == style.italic
                && last.underline == style.underline
                && last.strike == style.strike
                && last.link_url == *link_url
                && last.note_ref.is_none()
            {
                last.text.push_str(&text);
                return;
            }
        }
    }
    runs.push(OfficeTextRun {
        text,
        bold: style.bold,
        italic: style.italic,
        underline: style.underline,
        strike: style.strike,
        link_url: link_url.clone(),
        note_ref,
    });
}

enum VMerge {
    None,
    Restart,
    Continue,
}

struct RawCell {
    blocks: Vec<OfficeBlock>,
    colspan: u32,
    vmerge: VMerge,
}

fn parse_table(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut WordContext<'_>,
    base_depth: usize,
) -> Result<Option<OfficeBlock>, OfficeError> {
    let mut buf = Vec::new();
    let mut raw_rows: Vec<(bool, Vec<RawCell>)> = Vec::new();
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"tr" {
                    let row = parse_table_row(reader, rels, ctx, base_depth + 1)?;
                    raw_rows.push(row);
                } else {
                    depth += 1;
                }
            }
            Ok(Event::End(ref e)) => {
                if depth == 0 && local_name(e.name().as_ref()) == b"tbl" {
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

    if raw_rows.is_empty() {
        return Ok(None);
    }

    let mut rows: Vec<OfficeTableRow> = Vec::with_capacity(raw_rows.len());
    // col_index -> (row_idx, cell_idx_in_row)
    let mut active_vmerge: HashMap<usize, (usize, usize)> = HashMap::new();

    for (is_header, raw_cells) in raw_rows {
        let row_idx = rows.len();
        let mut cells = Vec::new();
        let mut col = 0usize;
        for raw in raw_cells {
            let span = raw.colspan.max(1) as usize;
            match raw.vmerge {
                VMerge::Continue => {
                    if let Some(&(origin_row, origin_cell)) = active_vmerge.get(&col) {
                        if let Some(cell) = rows
                            .get_mut(origin_row)
                            .and_then(|r| r.cells.get_mut(origin_cell))
                        {
                            cell.rowspan = cell.rowspan.saturating_add(1);
                        }
                    }
                }
                VMerge::Restart => {
                    let cell_idx = cells.len();
                    cells.push(OfficeTableCell {
                        blocks: raw.blocks,
                        colspan: raw.colspan.max(1),
                        rowspan: 1,
                        is_header,
                    });
                    for c in col..col + span {
                        active_vmerge.insert(c, (row_idx, cell_idx));
                    }
                }
                VMerge::None => {
                    for c in col..col + span {
                        active_vmerge.remove(&c);
                    }
                    cells.push(OfficeTableCell {
                        blocks: raw.blocks,
                        colspan: raw.colspan.max(1),
                        rowspan: 1,
                        is_header,
                    });
                }
            }
            col += span;
        }
        rows.push(OfficeTableRow { cells, is_header });
    }

    Ok(Some(OfficeBlock::Table { rows }))
}

fn parse_table_row(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut WordContext<'_>,
    base_depth: usize,
) -> Result<(bool, Vec<RawCell>), OfficeError> {
    let mut buf = Vec::new();
    let mut is_header = false;
    let mut cells = Vec::new();
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"tc" {
                    cells.push(parse_table_cell(reader, rels, ctx, base_depth + 1)?);
                } else {
                    if name == b"tblHeader" {
                        is_header = true;
                    }
                    depth += 1;
                }
            }
            Ok(Event::Empty(ref e)) => {
                if local_name(e.name().as_ref()) == b"tblHeader" {
                    is_header = true;
                }
            }
            Ok(Event::End(ref e)) => {
                if depth == 0 && local_name(e.name().as_ref()) == b"tr" {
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
    Ok((is_header, cells))
}

fn parse_table_cell(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut WordContext<'_>,
    base_depth: usize,
) -> Result<RawCell, OfficeError> {
    let mut buf = Vec::new();
    let mut colspan = 1u32;
    let mut vmerge = VMerge::None;
    let mut blocks = Vec::new();
    let mut in_tcpr = false;
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = local_name(e.name().as_ref()).to_vec();
                if depth == 0 && name == b"p" {
                    blocks.extend(parse_paragraph(reader, rels, ctx, base_depth + 1)?);
                } else if depth == 0 && name == b"tbl" {
                    if let Some(tbl) = parse_table(reader, rels, ctx, base_depth + 1)? {
                        blocks.push(tbl);
                    }
                } else {
                    if depth == 0 && name == b"tcPr" {
                        in_tcpr = true;
                    } else if in_tcpr {
                        apply_cell_prop(e, reader, &name, &mut colspan, &mut vmerge);
                    }
                    depth += 1;
                }
            }
            Ok(Event::Empty(ref e)) => {
                if in_tcpr {
                    let qname = e.name();
                let name = local_name(qname.as_ref());
                    apply_cell_prop(e, reader, name, &mut colspan, &mut vmerge);
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"tc" {
                    break;
                }
                if depth == 1 && name == b"tcPr" {
                    in_tcpr = false;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }

    Ok(RawCell {
        blocks,
        colspan,
        vmerge,
    })
}

fn apply_cell_prop(
    e: &BytesStart<'_>,
    reader: &Reader<&[u8]>,
    name: &[u8],
    colspan: &mut u32,
    vmerge: &mut VMerge,
) {
    if name == b"gridSpan" {
        if let Some(val) = attr_value(e, reader, b"val").and_then(|v| v.parse::<u32>().ok()) {
            *colspan = val.max(1);
        }
    } else if name == b"vMerge" {
        *vmerge = match attr_value(e, reader, b"val").as_deref() {
            Some("restart") => VMerge::Restart,
            _ => VMerge::Continue,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::super::{parse_office_document, OfficeContent, OfficeKind};
    use super::*;
    use crate::ziptext::build_stored_zip;

    // Feature: Word 文書の構造化パース
    // Scenario: 見出し・箇条書き・結合セル表・PNG画像・HTTPS/危険リンク・脚注を抽出する
    // Given: Heading1、箇条書き、gridSpan/vMerge表、PNG画像、HTTPSとjavascriptリンク、脚注を含む .docx
    // When: parse_office_document(..., OfficeKind::Word) を実行する
    // Then: 構造化ブロック・画像メディア・安全化されたリンク・脚注が正しく返る
    #[test]
    fn word_extracts_headings_lists_merged_tables_images_links_and_footnotes() {
        let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;
        let doc_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rLinkOk" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/ok" TargetMode="External"/>
  <Relationship Id="rLinkBad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
  <Relationship Id="rImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/photo.png"/>
</Relationships>"#;
        let styles = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
</w:styles>"#;
        let numbering = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
  <w:num w:numId="5"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>"#;
        let footnotes = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>
  <w:footnote w:id="1"><w:p><w:r><w:t>脚注テキスト</w:t></w:r></w:p></w:footnote>
</w:footnotes>"#.as_bytes();
        let document = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>概要</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>項目1</w:t></w:r></w:p>
    <w:p>
      <w:hyperlink r:id="rLinkOk"><w:r><w:t>安全リンク</w:t></w:r></w:hyperlink>
      <w:hyperlink r:id="rLinkBad"><w:r><w:t>危険リンク</w:t></w:r></w:hyperlink>
      <w:r><w:footnoteReference w:id="1"/></w:r>
    </w:p>
    <w:p><w:r><w:drawing><a:blip r:embed="rImg1"/></w:drawing></w:r></w:p>
    <w:tbl>
      <w:tr><w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>見出し</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>縦結合</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>右1</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>右2</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>"#.as_bytes();

        let zip = build_stored_zip(&[
            ("_rels/.rels", root_rels),
            ("word/_rels/document.xml.rels", doc_rels),
            ("word/styles.xml", styles),
            ("word/numbering.xml", numbering),
            ("word/footnotes.xml", footnotes),
            ("word/document.xml", document),
            ("word/media/photo.png", b"\x89PNG\r\n\x1a\n"),
        ]);

        let parsed = parse_office_document(&zip, OfficeKind::Word).unwrap();
        let OfficeContent::Word { document } = &parsed.initial_content else {
            panic!("expected Word content");
        };

        assert!(matches!(&document.blocks[0], OfficeBlock::Heading { level: 1, runs } if runs[0].text == "概要" && runs[0].bold));
        assert!(matches!(&document.blocks[1], OfficeBlock::ListItem { ordered: true, level: 0, runs } if runs[0].text == "項目1"));
        let OfficeBlock::Paragraph { runs } = &document.blocks[2] else { panic!("expected paragraph"); };
        assert_eq!(runs[0].link_url.as_deref(), Some("https://example.com/ok"));
        assert_eq!(runs[1].link_url, None);
        assert_eq!(runs[2].note_ref.as_deref(), Some("[1]"));
        assert!(matches!(&document.blocks[3], OfficeBlock::Image { media_id, mime_type, .. } if media_id == "img-1" && mime_type == "image/png"));
        assert_eq!(parsed.media_bytes("img-1"), Some(b"\x89PNG\r\n\x1a\n".as_slice()));

        let OfficeBlock::Table { rows } = &document.blocks[4] else { panic!("expected table"); };
        assert!(rows[0].is_header);
        assert_eq!(rows[0].cells[0].colspan, 2);
        assert_eq!(rows[1].cells[0].rowspan, 2);
        assert_eq!(rows[2].cells.len(), 1);
        assert_eq!(document.footnotes.len(), 1);
        assert_eq!(document.footnotes[0].label, "脚注 1");
    }

    // Feature: Word 変更履歴・未対応要素の扱い
    // Scenario: 削除履歴を除外し挿入履歴を採用、EMF画像とグラフをプレースホルダ化する
    // Given: w:del / w:ins、.emf 画像、c:chart を含む .docx
    // When: parse_office_document(..., OfficeKind::Word) を実行する
    // Then: 挿入後の最終テキストのみ残り、EMF画像とグラフに未対応プレースホルダが出力される
    #[test]
    fn word_accepts_tracked_insertions_drops_deletions_and_marks_unsupported_media() {
        let doc_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rEmf" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fig.emf"/>
</Relationships>"#;
        let document = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
  <w:body>
    <w:p>
      <w:r><w:t>本文</w:t></w:r>
      <w:del><w:r><w:delText>旧文言</w:delText></w:r></w:del>
      <w:ins><w:r><w:t>新文言</w:t></w:r></w:ins>
    </w:p>
    <w:p><w:r><w:drawing><a:blip r:embed="rEmf"/></w:drawing></w:r></w:p>
    <w:p><w:r><w:drawing><c:chart r:id="rChart1"/></w:drawing></w:r></w:p>
  </w:body>
</w:document>"#.as_bytes();

        let zip = build_stored_zip(&[
            ("word/_rels/document.xml.rels", doc_rels),
            ("word/document.xml", document),
            ("word/media/fig.emf", b"EMF"),
        ]);
        let parsed = parse_office_document(&zip, OfficeKind::Word).unwrap();
        let OfficeContent::Word { document } = &parsed.initial_content else {
            panic!("expected Word");
        };
        let OfficeBlock::Paragraph { runs } = &document.blocks[0] else { panic!("expected p"); };
        let combined: String = runs.iter().map(|r| r.text.as_str()).collect();
        assert_eq!(combined, "本文新文言");
        assert!(matches!(&document.blocks[1], OfficeBlock::Unsupported { label } if label.contains("fig.emf")));
        assert!(matches!(&document.blocks[2], OfficeBlock::Unsupported { label } if label.contains("グラフ")));
    }
}
