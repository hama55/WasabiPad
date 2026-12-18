use quick_xml::events::Event;
use quick_xml::Reader;
use std::collections::HashMap;
use std::path::Path;

use super::xml_util::{
    attr_value, decode_xml_bytes, local_name, ParseDeadline, MAX_OFFICE_XML_DEPTH,
};
use super::{
    OfficeError, MAX_OFFICE_FILE_BYTES, MAX_OFFICE_TOTAL_DECOMPRESSED_BYTES,
    MAX_OFFICE_XML_ENTRY_BYTES,
};
use crate::ziptext::{
    extract_raw_entry_with_limit, parse_central_dir, ZipEntryMeta, ZipExtractError,
};

const CFB_SIGNATURE: &[u8; 8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RelTarget {
    pub(crate) target: String,
    pub(crate) rel_type: String,
    pub(crate) external: bool,
}

pub(crate) struct OfficeZipPackage {
    bytes: Vec<u8>,
    entries: HashMap<String, ZipEntryMeta>,
    decompressed_total: usize,
}

impl OfficeZipPackage {
    pub(crate) fn open(bytes: &[u8]) -> Result<Self, OfficeError> {
        if bytes.len() as u64 > MAX_OFFICE_FILE_BYTES {
            return Err(OfficeError::TooLarge);
        }
        if bytes.starts_with(CFB_SIGNATURE) {
            return Err(OfficeError::Encrypted);
        }
        let cd = parse_central_dir(bytes).ok_or(OfficeError::InvalidPackage)?;
        let mut entries = HashMap::with_capacity(cd.len());
        for entry in cd {
            if entry.flags & 1 != 0 {
                return Err(OfficeError::Encrypted);
            }
            if let Some(norm) = normalize_zip_path(&entry.name) {
                entries.insert(norm.to_ascii_lowercase(), entry);
            }
        }
        if entries.is_empty() {
            return Err(OfficeError::InvalidPackage);
        }
        Ok(Self {
            bytes: bytes.to_vec(),
            entries,
            decompressed_total: 0,
        })
    }

    pub(crate) fn decompressed_total(&self) -> usize {
        self.decompressed_total
    }

    pub(crate) fn read_entry_with_budget(
        &self,
        path: &str,
        max_entry_bytes: usize,
        budget: &mut usize,
    ) -> Result<Vec<u8>, OfficeError> {
        let norm = normalize_zip_path(path).ok_or(OfficeError::InvalidPath)?;
        let key = norm.to_ascii_lowercase();
        let meta = self.entries.get(&key).ok_or(OfficeError::EntryNotFound)?;
        let remaining = MAX_OFFICE_TOTAL_DECOMPRESSED_BYTES.saturating_sub(*budget);
        let limit = max_entry_bytes.min(remaining);
        if limit == 0 {
            return Err(OfficeError::TooLarge);
        }
        let data =
            extract_raw_entry_with_limit(&self.bytes, meta, limit).map_err(|err| match err {
                ZipExtractError::Encrypted => OfficeError::Encrypted,
                ZipExtractError::TooLarge { .. } => OfficeError::TooLarge,
                ZipExtractError::NotFound => OfficeError::EntryNotFound,
                ZipExtractError::UnsupportedMethod(_) | ZipExtractError::Corrupt => {
                    OfficeError::InvalidPackage
                }
            })?;
        *budget = budget.saturating_add(data.len());
        Ok(data)
    }

    pub(crate) fn read_entry(
        &mut self,
        path: &str,
        max_entry_bytes: usize,
    ) -> Result<Vec<u8>, OfficeError> {
        let mut budget = self.decompressed_total;
        let data = self.read_entry_with_budget(path, max_entry_bytes, &mut budget)?;
        self.decompressed_total = budget;
        Ok(data)
    }

    pub(crate) fn read_entry_optional(
        &mut self,
        path: &str,
        max_entry_bytes: usize,
    ) -> Result<Option<Vec<u8>>, OfficeError> {
        match self.read_entry(path, max_entry_bytes) {
            Ok(data) => Ok(Some(data)),
            Err(OfficeError::EntryNotFound) => Ok(None),
            Err(err) => Err(err),
        }
    }

    pub(crate) fn read_rels(
        &mut self,
        part_path: &str,
        deadline: &ParseDeadline,
    ) -> Result<HashMap<String, RelTarget>, OfficeError> {
        let rels_path = rels_path_for_part(part_path);
        let Some(raw) = self.read_entry_optional(&rels_path, MAX_OFFICE_XML_ENTRY_BYTES)? else {
            return Ok(HashMap::new());
        };
        let xml = decode_xml_bytes(&raw);
        let mut reader = Reader::from_str(xml.as_ref());
        reader.config_mut().trim_text(false);
        let mut buf = Vec::new();
        let mut depth = 0usize;
        let mut map = HashMap::new();
        let base_dir = parent_dir(part_path);
        loop {
            deadline.check()?;
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(ref e)) => {
                    depth += 1;
                    if depth > MAX_OFFICE_XML_DEPTH {
                        return Err(OfficeError::InvalidPackage);
                    }
                    if local_name(e.name().as_ref()) == b"Relationship" {
                        insert_relationship(e, &reader, base_dir, &mut map);
                    }
                }
                Ok(Event::Empty(ref e)) => {
                    if local_name(e.name().as_ref()) == b"Relationship" {
                        insert_relationship(e, &reader, base_dir, &mut map);
                    }
                }
                Ok(Event::End(_)) => {
                    depth = depth.saturating_sub(1);
                }
                Ok(Event::Eof) => break,
                Err(_) => return Err(OfficeError::InvalidPackage),
                _ => {}
            }
            buf.clear();
        }
        Ok(map)
    }
}

fn insert_relationship(
    e: &quick_xml::events::BytesStart<'_>,
    reader: &Reader<&[u8]>,
    base_dir: &str,
    map: &mut HashMap<String, RelTarget>,
) {
    let Some(id) = attr_value(e, reader, b"Id") else {
        return;
    };
    let Some(raw_target) = attr_value(e, reader, b"Target") else {
        return;
    };
    let rel_type = attr_value(e, reader, b"Type").unwrap_or_default();
    let external = attr_value(e, reader, b"TargetMode")
        .map(|mode| mode.eq_ignore_ascii_case("External"))
        .unwrap_or(false);
    if external {
        map.insert(
            id,
            RelTarget {
                target: raw_target,
                rel_type,
                external: true,
            },
        );
    } else if let Some(resolved) = resolve_relative_zip_path(base_dir, &raw_target) {
        map.insert(
            id,
            RelTarget {
                target: resolved,
                rel_type,
                external: false,
            },
        );
    }
}

fn parent_dir(part_path: &str) -> &str {
    match part_path.rfind('/') {
        Some(idx) => &part_path[..idx],
        None => "",
    }
}

pub(crate) fn rels_path_for_part(part_path: &str) -> String {
    if part_path.is_empty() {
        return "_rels/.rels".to_string();
    }
    match part_path.rfind('/') {
        Some(idx) => format!("{}/_rels/{}.rels", &part_path[..idx], &part_path[idx + 1..]),
        None => format!("_rels/{part_path}.rels"),
    }
}

pub(crate) fn normalize_zip_path(raw: &str) -> Option<String> {
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return None;
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

pub(crate) fn resolve_relative_zip_path(base_dir: &str, target: &str) -> Option<String> {
    let normalized = target.replace('\\', "/");
    let without_fragment = normalized.split('#').next().unwrap_or("");
    if without_fragment.is_empty() {
        return None;
    }
    let mut stack: Vec<&str> = if without_fragment.starts_with('/') {
        Vec::new()
    } else {
        base_dir.split('/').filter(|s| !s.is_empty()).collect()
    };
    for seg in without_fragment.trim_start_matches('/').split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            stack.pop()?;
        } else {
            stack.push(seg);
        }
    }
    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

pub(crate) fn media_mime_for_path(path: &str) -> Option<&'static str> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        "apng" => Some("image/apng"),
        _ => None,
    }
}

pub(crate) fn find_rel_target(
    rels: &HashMap<String, RelTarget>,
    type_suffix: &str,
    fallback: &str,
) -> String {
    rels.values()
        .find(|r| !r.external && r.rel_type.ends_with(type_suffix))
        .map(|r| r.target.clone())
        .unwrap_or_else(|| fallback.to_string())
}

pub(crate) fn load_media_block(
    pkg: &mut OfficeZipPackage,
    media: &mut HashMap<String, Vec<u8>>,
    media_id_by_path: &mut HashMap<String, String>,
    target_path: &str,
    alt: String,
) -> Result<super::OfficeBlock, OfficeError> {
    let filename = Path::new(target_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(target_path);
    let Some(mime) = media_mime_for_path(target_path) else {
        return Ok(super::OfficeBlock::Unsupported {
            label: format!("[画像: {filename} (未対応形式)]"),
        });
    };
    if let Some(existing_id) = media_id_by_path.get(target_path) {
        return Ok(super::OfficeBlock::Image {
            media_id: existing_id.clone(),
            mime_type: mime.to_string(),
            alt,
        });
    }
    if media.len() >= super::MAX_OFFICE_MEDIA_COUNT {
        return Ok(super::OfficeBlock::Unsupported {
            label: format!("[画像: {filename} (表示上限超過)]"),
        });
    }
    match pkg.read_entry_optional(target_path, super::MAX_OFFICE_MEDIA_BYTES) {
        Ok(Some(bytes)) => {
            let id = format!("img-{}", media.len() + 1);
            media.insert(id.clone(), bytes);
            media_id_by_path.insert(target_path.to_string(), id.clone());
            Ok(super::OfficeBlock::Image {
                media_id: id,
                mime_type: mime.to_string(),
                alt,
            })
        }
        Ok(None) => Ok(super::OfficeBlock::Unsupported {
            label: format!("[画像: {filename} (見つかりません)]"),
        }),
        Err(OfficeError::TooLarge) => Ok(super::OfficeBlock::Unsupported {
            label: format!("[画像: {filename} (サイズ上限超過)]"),
        }),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ziptext::build_stored_zip;

    // Feature: Office ZIP パッケージ安全検証
    // Scenario: OLE2/CFB 暗号化 Office ファイルおよび ZIP フラグ暗号化エントリを拒否する
    // Given: CFB ヘッダを持つデータと flags & 1 が立った ZIP データ
    // When: OfficeZipPackage::open を呼ぶ
    // Then: どちらも OfficeError::Encrypted を返す
    #[test]
    fn encrypted_ole2_and_zip_entries_are_rejected() {
        let mut cfb = CFB_SIGNATURE.to_vec();
        cfb.extend_from_slice(&[0u8; 64]);
        assert!(matches!(
            OfficeZipPackage::open(&cfb),
            Err(OfficeError::Encrypted)
        ));

        let mut zip = build_stored_zip(&[("word/document.xml", b"<w:document/>")]);
        // Central Directory の flags (offset + 8) に暗号化ビット (1) を立てる
        let cd_pos = zip
            .windows(4)
            .position(|w| w == 0x0201_4B50u32.to_le_bytes())
            .unwrap();
        zip[cd_pos + 8] |= 0x01;
        assert!(matches!(
            OfficeZipPackage::open(&zip),
            Err(OfficeError::Encrypted)
        ));
    }

    // Feature: Office ZIP パッケージのパストラバーサル・上限検証
    // Scenario: 不正パスとサイズ上限超過を拒否する
    // Given: `../` を含む .rels ターゲットと 100 バイトのエントリを持つ ZIP
    // When: read_rels と max_entry_bytes=10 の read_entry を呼ぶ
    // Then: パストラバーサルは解決されず、サイズ超過は OfficeError::TooLarge になる
    #[test]
    fn path_traversal_and_oversized_entry_are_rejected() {
        let rels = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="t" Target="../../etc/passwd"/>
  <Relationship Id="rId2" Type="t" Target="https://example.com" TargetMode="External"/>
  <Relationship Id="rId3" Type="t" Target="media/image1.png"/>
</Relationships>"#;
        let zip = build_stored_zip(&[
            ("word/_rels/document.xml.rels", rels),
            ("word/document.xml", &[b'x'; 100]),
        ]);
        let mut pkg = OfficeZipPackage::open(&zip).unwrap();
        let deadline = ParseDeadline::start();
        let map = pkg.read_rels("word/document.xml", &deadline).unwrap();
        assert!(!map.contains_key("rId1"));
        assert!(map.get("rId2").unwrap().external);
        assert_eq!(map.get("rId3").unwrap().target, "word/media/image1.png");

        assert!(matches!(
            pkg.read_entry("word/document.xml", 10),
            Err(OfficeError::TooLarge)
        ));
    }
}
