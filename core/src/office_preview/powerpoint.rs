use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use std::collections::HashMap;

use super::xml_util::{
    attr_rel_id, attr_value, decode_xml_bytes, local_name, resolve_general_ref,
    sanitize_external_url, text_content, ParseDeadline, MAX_OFFICE_XML_DEPTH,
};
use super::zip_package::{find_rel_target, load_media_block, OfficeZipPackage, RelTarget};
use super::{
    OfficeBlock, OfficeError, OfficePowerPointPresentation, OfficeSlide, OfficeSlideBounds,
    OfficeSlideElement, OfficeTableCell, OfficeTableRow, OfficeTextRun, MAX_OFFICE_XML_ENTRY_BYTES,
    PPT_DEFAULT_SLIDE_HEIGHT_EMU, PPT_DEFAULT_SLIDE_WIDTH_EMU,
};

#[derive(Clone, Copy, Debug)]
struct RawXfrm {
    x: i64,
    y: i64,
    cx: i64,
    cy: i64,
}

#[derive(Clone, Copy, Debug)]
struct SlideTransform {
    offset_x: f64,
    offset_y: f64,
    scale_x: f64,
    scale_y: f64,
}

impl SlideTransform {
    fn identity() -> Self {
        Self {
            offset_x: 0.0,
            offset_y: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
        }
    }

    fn compose_group(self, grp: RawXfrm, ch: RawXfrm) -> Option<Self> {
        if grp.cx <= 0 || grp.cy <= 0 || ch.cx <= 0 || ch.cy <= 0 {
            return None;
        }
        let next_sx = self.scale_x * (grp.cx as f64 / ch.cx as f64);
        let next_sy = self.scale_y * (grp.cy as f64 / ch.cy as f64);
        let next_ox = self.offset_x + (grp.x as f64) * self.scale_x - (ch.x as f64) * next_sx;
        let next_oy = self.offset_y + (grp.y as f64) * self.scale_y - (ch.y as f64) * next_sy;
        Some(Self {
            offset_x: next_ox,
            offset_y: next_oy,
            scale_x: next_sx,
            scale_y: next_sy,
        })
    }

    fn apply(self, raw: RawXfrm) -> Option<OfficeSlideBounds> {
        if raw.cx <= 0 || raw.cy <= 0 {
            return None;
        }
        let width_emu = (raw.cx as f64 * self.scale_x).round() as i64;
        let height_emu = (raw.cy as f64 * self.scale_y).round() as i64;
        if width_emu <= 0 || height_emu <= 0 {
            return None;
        }
        Some(OfficeSlideBounds {
            x_emu: (self.offset_x + raw.x as f64 * self.scale_x).round() as i64,
            y_emu: (self.offset_y + raw.y as f64 * self.scale_y).round() as i64,
            width_emu,
            height_emu,
        })
    }
}

#[derive(Clone, Default)]
struct PlaceholderBoundsMap {
    by_idx: HashMap<String, RawXfrm>,
    by_type: HashMap<String, RawXfrm>,
    master_path: Option<String>,
}

impl PlaceholderBoundsMap {
    fn lookup(&self, ph_type: Option<&str>, ph_idx: Option<&str>) -> Option<RawXfrm> {
        if let Some(idx) = ph_idx {
            if let Some(xfrm) = self.by_idx.get(idx) {
                return Some(*xfrm);
            }
        }
        if let Some(ty) = ph_type {
            if let Some(xfrm) = self.by_type.get(ty) {
                return Some(*xfrm);
            }
        }
        None
    }
}

struct PptContext<'a> {
    pkg: &'a mut OfficeZipPackage,
    deadline: &'a ParseDeadline,
    media: HashMap<String, Vec<u8>>,
    media_id_by_path: HashMap<String, String>,
    layout_cache: HashMap<String, PlaceholderBoundsMap>,
    master_cache: HashMap<String, PlaceholderBoundsMap>,
}

impl<'a> PptContext<'a> {
    fn load_media_block(
        &mut self,
        target_path: &str,
        alt: String,
    ) -> Result<OfficeBlock, OfficeError> {
        load_media_block(
            self.pkg,
            &mut self.media,
            &mut self.media_id_by_path,
            target_path,
            alt,
        )
    }

    fn resolve_placeholder_bounds(
        &mut self,
        slide_rels: &HashMap<String, RelTarget>,
        ph_type: Option<&str>,
        ph_idx: Option<&str>,
    ) -> Result<Option<RawXfrm>, OfficeError> {
        let Some(layout_rel) = slide_rels
            .values()
            .find(|r| !r.external && r.rel_type.ends_with("/slideLayout"))
        else {
            return Ok(None);
        };
        let layout_path = layout_rel.target.clone();
        if !self.layout_cache.contains_key(&layout_path) {
            let map = parse_placeholder_map(self.pkg, &layout_path, true, self.deadline)?;
            self.layout_cache.insert(layout_path.clone(), map);
        }
        let (hit, master_path) = {
            let map = &self.layout_cache[&layout_path];
            (map.lookup(ph_type, ph_idx), map.master_path.clone())
        };
        if hit.is_some() {
            return Ok(hit);
        }
        let Some(master_path) = master_path else {
            return Ok(None);
        };
        if !self.master_cache.contains_key(&master_path) {
            let map = parse_placeholder_map(self.pkg, &master_path, false, self.deadline)?;
            self.master_cache.insert(master_path.clone(), map);
        }
        Ok(self.master_cache[&master_path].lookup(ph_type, ph_idx))
    }
}

pub(crate) fn parse_powerpoint(
    pkg: &mut OfficeZipPackage,
    root_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<super::ParsedMediaDoc<OfficePowerPointPresentation>, OfficeError> {
    let pres_path = find_rel_target(root_rels, "/officeDocument", "ppt/presentation.xml");

    let pres_rels = pkg.read_rels(&pres_path, deadline)?;
    let pres_bytes = pkg.read_entry(&pres_path, MAX_OFFICE_XML_ENTRY_BYTES)?;
    let (slide_paths, slide_width_emu, slide_height_emu) =
        parse_presentation_meta(&pres_bytes, &pres_rels, deadline)?;

    let mut ctx = PptContext {
        pkg,
        deadline,
        media: HashMap::new(),
        media_id_by_path: HashMap::new(),
        layout_cache: HashMap::new(),
        master_cache: HashMap::new(),
    };
    let mut slides = Vec::with_capacity(slide_paths.len());
    for (idx, slide_path) in slide_paths.iter().enumerate() {
        deadline.check()?;
        let Some(slide_bytes) = ctx
            .pkg
            .read_entry_optional(slide_path, MAX_OFFICE_XML_ENTRY_BYTES)?
        else {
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

    Ok(super::ParsedMediaDoc {
        content: OfficePowerPointPresentation {
            slide_width_emu,
            slide_height_emu,
            slides,
        },
        media: ctx.media,
        warnings: Vec::new(),
    })
}

fn parse_presentation_meta(
    bytes: &[u8],
    pres_rels: &HashMap<String, RelTarget>,
    deadline: &ParseDeadline,
) -> Result<(Vec<String>, u64, u64), OfficeError> {
    let xml = decode_xml_bytes(bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut out = Vec::new();
    let mut width_emu = PPT_DEFAULT_SLIDE_WIDTH_EMU;
    let mut height_emu = PPT_DEFAULT_SLIDE_HEIGHT_EMU;
    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"sldId" {
                    if let Some(rid) = attr_rel_id(e, &reader) {
                        if let Some(rel) = pres_rels.get(&rid) {
                            if !rel.external {
                                out.push(rel.target.clone());
                            }
                        }
                    }
                } else if name == b"sldSz" {
                    if let (Some(cx), Some(cy)) = (
                        attr_value(e, &reader, b"cx").and_then(|v| v.parse::<u64>().ok()),
                        attr_value(e, &reader, b"cy").and_then(|v| v.parse::<u64>().ok()),
                    ) {
                        if cx > 0 && cy > 0 {
                            width_emu = cx;
                            height_emu = cy;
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
    Ok((out, width_emu, height_emu))
}

fn parse_placeholder_map(
    pkg: &mut OfficeZipPackage,
    part_path: &str,
    read_master_rel: bool,
    deadline: &ParseDeadline,
) -> Result<PlaceholderBoundsMap, OfficeError> {
    let mut map = PlaceholderBoundsMap::default();
    if read_master_rel {
        let rels = pkg.read_rels(part_path, deadline)?;
        map.master_path = rels
            .values()
            .find(|r| !r.external && r.rel_type.ends_with("/slideMaster"))
            .map(|r| r.target.clone());
    }
    let Some(bytes) = pkg.read_entry_optional(part_path, MAX_OFFICE_XML_ENTRY_BYTES)? else {
        return Ok(map);
    };
    let xml = decode_xml_bytes(&bytes);
    let mut reader = Reader::from_str(xml.as_ref());
    let mut buf = Vec::new();
    let mut in_sp = false;
    let mut sp_depth = 0usize;
    let mut in_xfrm = false;
    let mut ph_type: Option<String> = None;
    let mut ph_idx: Option<String> = None;
    let mut off: Option<(i64, i64)> = None;
    let mut ext: Option<(i64, i64)> = None;

    loop {
        deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"sp" && !in_sp {
                    in_sp = true;
                    sp_depth = 0;
                    in_xfrm = false;
                    ph_type = None;
                    ph_idx = None;
                    off = None;
                    ext = None;
                } else if in_sp {
                    sp_depth += 1;
                    if name == b"ph" {
                        ph_type = attr_value(e, &reader, b"type");
                        ph_idx = attr_value(e, &reader, b"idx");
                    } else if name == b"xfrm" {
                        in_xfrm = true;
                    } else if in_xfrm && name == b"off" {
                        off = parse_xy(e, &reader);
                    } else if in_xfrm && name == b"ext" {
                        ext = parse_cxcy(e, &reader);
                    }
                }
            }
            Ok(Event::Empty(ref e)) if in_sp => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"ph" {
                    ph_type = attr_value(e, &reader, b"type");
                    ph_idx = attr_value(e, &reader, b"idx");
                } else if in_xfrm && name == b"off" {
                    off = parse_xy(e, &reader);
                } else if in_xfrm && name == b"ext" {
                    ext = parse_cxcy(e, &reader);
                }
            }
            Ok(Event::End(ref e)) if in_sp => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"xfrm" {
                    in_xfrm = false;
                }
                if sp_depth == 0 && name == b"sp" {
                    in_sp = false;
                    if let (Some((x, y)), Some((cx, cy))) = (off, ext) {
                        if cx > 0 && cy > 0 {
                            let xfrm = RawXfrm { x, y, cx, cy };
                            if let Some(idx) = ph_idx.take() {
                                map.by_idx.entry(idx).or_insert(xfrm);
                            }
                            if let Some(ty) = ph_type.take() {
                                map.by_type.entry(ty).or_insert(xfrm);
                            }
                        }
                    }
                } else {
                    sp_depth = sp_depth.saturating_sub(1);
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

fn parse_xy(e: &BytesStart<'_>, reader: &Reader<&[u8]>) -> Option<(i64, i64)> {
    Some((
        attr_value(e, reader, b"x")?.parse::<i64>().ok()?,
        attr_value(e, reader, b"y")?.parse::<i64>().ok()?,
    ))
}

fn parse_cxcy(e: &BytesStart<'_>, reader: &Reader<&[u8]>) -> Option<(i64, i64)> {
    Some((
        attr_value(e, reader, b"cx")?.parse::<i64>().ok()?,
        attr_value(e, reader, b"cy")?.parse::<i64>().ok()?,
    ))
}

fn push_slide_element(
    elements: &mut Vec<OfficeSlideElement>,
    bounds: Option<OfficeSlideBounds>,
    blocks: Vec<OfficeBlock>,
) {
    if blocks.is_empty() {
        return;
    }
    let element_index = elements.len();
    elements.push(OfficeSlideElement {
        element_index,
        bounds,
        blocks,
    });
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
    let mut elements = Vec::new();
    let mut depth = 0usize;
    let root_transform = Some(SlideTransform::identity());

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
                    b"grpSp" => {
                        parse_group_shape(
                            &mut reader,
                            rels,
                            ctx,
                            depth,
                            root_transform,
                            &mut title,
                            &mut elements,
                        )?;
                        depth = depth.saturating_sub(1);
                    }
                    b"sp" => {
                        let (bounds, blocks) =
                            parse_shape(&mut reader, rels, ctx, depth, root_transform, &mut title)?;
                        push_slide_element(&mut elements, bounds, blocks);
                        depth = depth.saturating_sub(1);
                    }
                    b"pic" => {
                        if let Some((bounds, block)) =
                            parse_picture(&mut reader, rels, ctx, depth, root_transform)?
                        {
                            push_slide_element(&mut elements, bounds, vec![block]);
                        }
                        depth = depth.saturating_sub(1);
                    }
                    b"graphicFrame" => {
                        let (bounds, blocks) =
                            parse_graphic_frame(&mut reader, rels, ctx, depth, root_transform)?;
                        push_slide_element(&mut elements, bounds, blocks);
                        depth = depth.saturating_sub(1);
                    }
                    b"oleObj" => {
                        push_slide_element(
                            &mut elements,
                            None,
                            vec![OfficeBlock::Unsupported {
                                label: "[埋め込みオブジェクト (未対応要素)]".to_string(),
                            }],
                        );
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                if local_name(qname.as_ref()) == b"oleObj" {
                    push_slide_element(
                        &mut elements,
                        None,
                        vec![OfficeBlock::Unsupported {
                            label: "[埋め込みオブジェクト (未対応要素)]".to_string(),
                        }],
                    );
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
        elements,
        notes: Vec::new(),
    })
}

fn parse_group_shape(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut PptContext<'_>,
    base_depth: usize,
    parent_transform: Option<SlideTransform>,
    slide_title: &mut String,
    elements: &mut Vec<OfficeSlideElement>,
) -> Result<(), OfficeError> {
    let mut buf = Vec::new();
    let mut depth = 0usize;
    let mut in_grp_sp_pr = false;
    let mut in_grp_xfrm = false;
    let mut grp_off: Option<(i64, i64)> = None;
    let mut grp_ext: Option<(i64, i64)> = None;
    let mut ch_off: Option<(i64, i64)> = None;
    let mut ch_ext: Option<(i64, i64)> = None;
    let mut child_transform = parent_transform;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                if base_depth + depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"grpSpPr" if depth == 0 => {
                        in_grp_sp_pr = true;
                        depth += 1;
                    }
                    b"xfrm" if in_grp_sp_pr => {
                        in_grp_xfrm = true;
                        depth += 1;
                    }
                    b"off" if in_grp_xfrm => {
                        grp_off = parse_xy(e, reader);
                        depth += 1;
                    }
                    b"ext" if in_grp_xfrm => {
                        grp_ext = parse_cxcy(e, reader);
                        depth += 1;
                    }
                    b"chOff" if in_grp_xfrm => {
                        ch_off = parse_xy(e, reader);
                        depth += 1;
                    }
                    b"chExt" if in_grp_xfrm => {
                        ch_ext = parse_cxcy(e, reader);
                        depth += 1;
                    }
                    b"grpSp" => {
                        parse_group_shape(
                            reader,
                            rels,
                            ctx,
                            base_depth + depth + 1,
                            child_transform,
                            slide_title,
                            elements,
                        )?;
                    }
                    b"sp" => {
                        let (bounds, blocks) = parse_shape(
                            reader,
                            rels,
                            ctx,
                            base_depth + depth + 1,
                            child_transform,
                            slide_title,
                        )?;
                        push_slide_element(elements, bounds, blocks);
                    }
                    b"pic" => {
                        if let Some((bounds, block)) = parse_picture(
                            reader,
                            rels,
                            ctx,
                            base_depth + depth + 1,
                            child_transform,
                        )? {
                            push_slide_element(elements, bounds, vec![block]);
                        }
                    }
                    b"graphicFrame" => {
                        let (bounds, blocks) = parse_graphic_frame(
                            reader,
                            rels,
                            ctx,
                            base_depth + depth + 1,
                            child_transform,
                        )?;
                        push_slide_element(elements, bounds, blocks);
                    }
                    _ => depth += 1,
                }
            }
            Ok(Event::Empty(ref e)) if in_grp_xfrm => {
                let qname = e.name();
                match local_name(qname.as_ref()) {
                    b"off" => grp_off = parse_xy(e, reader),
                    b"ext" => grp_ext = parse_cxcy(e, reader),
                    b"chOff" => ch_off = parse_xy(e, reader),
                    b"chExt" => ch_ext = parse_cxcy(e, reader),
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"grpSp" {
                    break;
                }
                if name == b"xfrm" && in_grp_xfrm {
                    in_grp_xfrm = false;
                    child_transform = match (parent_transform, grp_off, grp_ext, ch_off, ch_ext) {
                        (
                            Some(pt),
                            Some((gx, gy)),
                            Some((gcx, gcy)),
                            Some((cx, cy)),
                            Some((ccx, ccy)),
                        ) => pt.compose_group(
                            RawXfrm {
                                x: gx,
                                y: gy,
                                cx: gcx,
                                cy: gcy,
                            },
                            RawXfrm {
                                x: cx,
                                y: cy,
                                cx: ccx,
                                cy: ccy,
                            },
                        ),
                        _ => None,
                    };
                } else if name == b"grpSpPr" && in_grp_sp_pr {
                    in_grp_sp_pr = false;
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

fn parse_shape(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut PptContext<'_>,
    base_depth: usize,
    transform: Option<SlideTransform>,
    slide_title: &mut String,
) -> Result<(Option<OfficeSlideBounds>, Vec<OfficeBlock>), OfficeError> {
    let mut buf = Vec::new();
    let mut is_title = false;
    let mut is_slide_num = false;
    let mut ph_type: Option<String> = None;
    let mut ph_idx: Option<String> = None;
    let mut in_sp_pr = false;
    let mut in_xfrm = false;
    let mut off: Option<(i64, i64)> = None;
    let mut ext: Option<(i64, i64)> = None;
    let mut out = Vec::new();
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
                    ph_type = attr_value(e, reader, b"type");
                    ph_idx = attr_value(e, reader, b"idx");
                    match ph_type.as_deref() {
                        Some("title") | Some("ctrTitle") => is_title = true,
                        Some("sldNum") | Some("ftr") | Some("dt") | Some("hdr") => {
                            is_slide_num = true
                        }
                        _ => {}
                    }
                    depth += 1;
                } else if name == b"spPr" && depth == 0 {
                    in_sp_pr = true;
                    depth += 1;
                } else if name == b"xfrm" && in_sp_pr {
                    in_xfrm = true;
                    depth += 1;
                } else if name == b"off" && in_xfrm {
                    off = parse_xy(e, reader);
                    depth += 1;
                } else if name == b"ext" && in_xfrm {
                    ext = parse_cxcy(e, reader);
                    depth += 1;
                } else if name == b"txBody" {
                    let parsed = parse_text_body(
                        reader,
                        rels,
                        ctx.deadline,
                        base_depth + depth + 1,
                        is_title,
                    )?;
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
                let name = local_name(qname.as_ref());
                if name == b"ph" {
                    ph_type = attr_value(e, reader, b"type");
                    ph_idx = attr_value(e, reader, b"idx");
                    match ph_type.as_deref() {
                        Some("title") | Some("ctrTitle") => is_title = true,
                        Some("sldNum") | Some("ftr") | Some("dt") | Some("hdr") => {
                            is_slide_num = true
                        }
                        _ => {}
                    }
                } else if name == b"off" && in_xfrm {
                    off = parse_xy(e, reader);
                } else if name == b"ext" && in_xfrm {
                    ext = parse_cxcy(e, reader);
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"sp" {
                    break;
                }
                if name == b"xfrm" && in_xfrm {
                    in_xfrm = false;
                } else if name == b"spPr" && in_sp_pr {
                    in_sp_pr = false;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }

    if is_slide_num || out.is_empty() {
        return Ok((None, Vec::new()));
    }
    let raw_xfrm = match (off, ext) {
        (Some((x, y)), Some((cx, cy))) => Some(RawXfrm { x, y, cx, cy }),
        _ => {
            if ph_type.is_some() || ph_idx.is_some() {
                ctx.resolve_placeholder_bounds(rels, ph_type.as_deref(), ph_idx.as_deref())?
            } else {
                None
            }
        }
    };
    let bounds = match (transform, raw_xfrm) {
        (Some(t), Some(raw)) => t.apply(raw),
        _ => None,
    };
    Ok((bounds, out))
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
    transform: Option<SlideTransform>,
) -> Result<Option<(Option<OfficeSlideBounds>, OfficeBlock)>, OfficeError> {
    let mut buf = Vec::new();
    let mut alt = String::new();
    let mut blip_rid: Option<String> = None;
    let mut in_sp_pr = false;
    let mut in_xfrm = false;
    let mut off: Option<(i64, i64)> = None;
    let mut ext: Option<(i64, i64)> = None;
    let mut depth = 0usize;

    loop {
        ctx.deadline.check()?;
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                if base_depth + depth + 1 > MAX_OFFICE_XML_DEPTH {
                    return Err(OfficeError::InvalidPackage);
                }
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"spPr" && depth == 0 {
                    in_sp_pr = true;
                } else if name == b"xfrm" && in_sp_pr {
                    in_xfrm = true;
                } else if name == b"off" && in_xfrm {
                    off = parse_xy(e, reader);
                } else if name == b"ext" && in_xfrm {
                    ext = parse_cxcy(e, reader);
                } else if name == b"cNvPr" {
                    alt = attr_value(e, reader, b"descr")
                        .or_else(|| attr_value(e, reader, b"name"))
                        .unwrap_or_default();
                } else if name == b"blip" {
                    blip_rid =
                        attr_value(e, reader, b"embed").or_else(|| attr_value(e, reader, b"link"));
                }
                depth += 1;
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"off" && in_xfrm {
                    off = parse_xy(e, reader);
                } else if name == b"ext" && in_xfrm {
                    ext = parse_cxcy(e, reader);
                } else if name == b"cNvPr" {
                    alt = attr_value(e, reader, b"descr")
                        .or_else(|| attr_value(e, reader, b"name"))
                        .unwrap_or_default();
                } else if name == b"blip" {
                    blip_rid =
                        attr_value(e, reader, b"embed").or_else(|| attr_value(e, reader, b"link"));
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"pic" {
                    break;
                }
                if name == b"xfrm" && in_xfrm {
                    in_xfrm = false;
                } else if name == b"spPr" && in_sp_pr {
                    in_sp_pr = false;
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(OfficeError::InvalidPackage),
            _ => {}
        }
        buf.clear();
    }

    let bounds = match (transform, off, ext) {
        (Some(t), Some((x, y)), Some((cx, cy))) => t.apply(RawXfrm { x, y, cx, cy }),
        _ => None,
    };

    if let Some(rid) = blip_rid {
        if let Some(rel) = rels.get(&rid) {
            if !rel.external {
                return Ok(Some((bounds, ctx.load_media_block(&rel.target, alt)?)));
            }
            return Ok(Some((
                bounds,
                OfficeBlock::Unsupported {
                    label: "[外部リンク画像 (オフライン非表示)]".to_string(),
                },
            )));
        }
    }
    Ok(Some((
        bounds,
        OfficeBlock::Unsupported {
            label: if alt.is_empty() {
                "[画像 (未対応または参照欠落)]".to_string()
            } else {
                format!("[画像: {alt} (未対応または参照欠落)]")
            },
        },
    )))
}

fn parse_graphic_frame(
    reader: &mut Reader<&[u8]>,
    rels: &HashMap<String, RelTarget>,
    ctx: &mut PptContext<'_>,
    base_depth: usize,
    transform: Option<SlideTransform>,
) -> Result<(Option<OfficeSlideBounds>, Vec<OfficeBlock>), OfficeError> {
    let mut buf = Vec::new();
    let mut depth = 0usize;
    let mut has_chart = false;
    let mut smartart_dm_rid: Option<String> = None;
    let mut in_xfrm = false;
    let mut off: Option<(i64, i64)> = None;
    let mut ext: Option<(i64, i64)> = None;
    let mut out = Vec::new();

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
                    if let Some(tbl) =
                        parse_drawing_table(reader, rels, ctx.deadline, base_depth + depth + 1)?
                    {
                        out.push(tbl);
                    }
                } else {
                    if name == b"xfrm" && depth == 0 {
                        in_xfrm = true;
                    } else if name == b"off" && in_xfrm {
                        off = parse_xy(e, reader);
                    } else if name == b"ext" && in_xfrm {
                        ext = parse_cxcy(e, reader);
                    } else if name == b"chart" {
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
                if name == b"off" && in_xfrm {
                    off = parse_xy(e, reader);
                } else if name == b"ext" && in_xfrm {
                    ext = parse_cxcy(e, reader);
                } else if name == b"chart" {
                    has_chart = true;
                } else if name == b"relIds" {
                    smartart_dm_rid = attr_value(e, reader, b"dm");
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if depth == 0 && name == b"graphicFrame" {
                    break;
                }
                if name == b"xfrm" && in_xfrm {
                    in_xfrm = false;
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
    let bounds = match (transform, off, ext) {
        (Some(t), Some((x, y)), Some((cx, cy))) => t.apply(RawXfrm { x, y, cx, cy }),
        _ => None,
    };
    Ok((bounds, out))
}

fn parse_smartart_texts(
    bytes: &[u8],
    deadline: &ParseDeadline,
) -> Result<Vec<OfficeBlock>, OfficeError> {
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
                    let cells =
                        parse_drawing_table_row(reader, rels, deadline, base_depth + 1, is_header)?;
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
                    blocks.extend(parse_text_body(
                        reader,
                        rels,
                        deadline,
                        base_depth + 1,
                        false,
                    )?);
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
                    if let Some(block) =
                        parse_drawing_paragraph(reader, rels, deadline, as_heading)?
                    {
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
                        if let Some(v) =
                            attr_value(e, reader, b"lvl").and_then(|s| s.parse::<u8>().ok())
                        {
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
                        if let Some(v) =
                            attr_value(e, reader, b"lvl").and_then(|s| s.parse::<u8>().ok())
                        {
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
        Ok(Some(OfficeBlock::ListItem {
            ordered,
            level,
            runs,
        }))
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
                if in_sp
                    && local_name(qname.as_ref()) == b"ph"
                    && attr_value(e, &reader, b"type").as_deref() == Some("body")
                {
                    is_body_shape = true;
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
        let all_blocks: Vec<&OfficeBlock> =
            s1.elements.iter().flat_map(|e| e.blocks.iter()).collect();
        assert!(all_blocks.iter().any(
            |b| matches!(b, OfficeBlock::Paragraph { runs } if runs[0].text == "グループ内テキスト")
        ));
        assert!(all_blocks.iter().any(
            |b| matches!(b, OfficeBlock::Image { mime_type, .. } if mime_type == "image/png")
        ));
        assert!(all_blocks
            .iter()
            .any(|b| matches!(b, OfficeBlock::Table { rows } if rows.len() == 1)));
        assert!(all_blocks
            .iter()
            .any(|b| matches!(b, OfficeBlock::ListItem { runs, .. } if runs[0].text == "工程A")));
        assert!(all_blocks
            .iter()
            .any(|b| matches!(b, OfficeBlock::Unsupported { label } if label.contains("グラフ"))));

        let s2 = &presentation.slides[1];
        assert!(s2.hidden);
        assert_eq!(s2.slide_number, 2);
    }

    // Feature: PowerPoint スライドサイズ・要素座標・グループ座標変換・レイアウト継承
    // Scenario: p:sldSz、直接xfrm、grpSpアフィン変換、slideLayout継承座標を抽出する
    // Given: sldSz(9144000x6858000)、タイトル(レイアウト継承)、グループ内図形(2倍スケール)を含む .pptx
    // When: parse_office_document(..., OfficeKind::PowerPoint) を実行する
    // Then: スライドサイズと各要素の変換後 bounds が正しく設定される
    #[test]
    fn powerpoint_extracts_slide_size_group_transforms_and_layout_bounds() {
        let root_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"#;
        let pres_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rSlide1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>"#;
        let pres = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rSlide1"/></p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
</p:presentation>"#;
        let slide1_rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>"#;
        let layout1 = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr>
    </p:sp>
  </p:spTree></p:cSld>
</p:sldLayout>"#;
        let slide1 = br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Inherited Title</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:grpSp>
      <p:grpSpPr><a:xfrm>
        <a:off x="1000" y="2000"/><a:ext cx="2000" cy="4000"/>
        <a:chOff x="100" y="200"/><a:chExt cx="1000" cy="2000"/>
      </a:xfrm></p:grpSpPr>
      <p:sp>
        <p:spPr><a:xfrm><a:off x="150" y="300"/><a:ext cx="500" cy="500"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>Scaled Child</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:grpSp>
  </p:spTree></p:cSld>
</p:sld>"#;
        let zip = build_stored_zip(&[
            ("_rels/.rels", root_rels),
            ("ppt/_rels/presentation.xml.rels", pres_rels),
            ("ppt/presentation.xml", pres),
            ("ppt/slides/_rels/slide1.xml.rels", slide1_rels),
            ("ppt/slideLayouts/slideLayout1.xml", layout1),
            ("ppt/slides/slide1.xml", slide1),
        ]);
        let parsed = parse_office_document(&zip, OfficeKind::PowerPoint).unwrap();
        let OfficeContent::PowerPoint { presentation } = &parsed.initial_content else {
            panic!("expected PowerPoint");
        };
        assert_eq!(presentation.slide_width_emu, 9_144_000);
        assert_eq!(presentation.slide_height_emu, 6_858_000);
        let elems = &presentation.slides[0].elements;
        assert_eq!(elems.len(), 2);
        assert_eq!(
            elems[0].bounds,
            Some(OfficeSlideBounds {
                x_emu: 457_200,
                y_emu: 274_638,
                width_emu: 8_229_600,
                height_emu: 1_143_000,
            })
        );
        // scale = (2, 2); x = 1000 + (150 - 100)*2 = 1100, y = 2000 + (300 - 200)*2 = 2200
        assert_eq!(
            elems[1].bounds,
            Some(OfficeSlideBounds {
                x_emu: 1_100,
                y_emu: 2_200,
                width_emu: 1_000,
                height_emu: 1_000,
            })
        );
    }
}
