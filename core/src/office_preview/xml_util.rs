use quick_xml::events::BytesStart;
use quick_xml::Reader;
use std::borrow::Cow;
use std::time::{Duration, Instant};

use super::OfficeError;

pub(crate) const MAX_OFFICE_XML_DEPTH: usize = 256;
pub(crate) const OFFICE_PARSE_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) fn check_xml_depth(depth: usize) -> Result<(), OfficeError> {
    if depth > MAX_OFFICE_XML_DEPTH {
        return Err(OfficeError::InvalidPackage);
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(crate) struct ParseDeadline {
    started: Instant,
    limit: Duration,
}

impl ParseDeadline {
    pub(crate) fn start() -> Self {
        Self {
            started: Instant::now(),
            limit: OFFICE_PARSE_TIMEOUT,
        }
    }

    pub(crate) fn check(&self) -> Result<(), OfficeError> {
        if self.started.elapsed() > self.limit {
            return Err(OfficeError::Timeout);
        }
        Ok(())
    }
}

pub(crate) fn local_name(name: &[u8]) -> &[u8] {
    match name.iter().rposition(|&b| b == b':') {
        Some(idx) => &name[idx + 1..],
        None => name,
    }
}

pub(crate) fn decode_xml_bytes(bytes: &[u8]) -> Cow<'_, str> {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(rest);
        return Cow::Owned(cow.into_owned());
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(rest);
        return Cow::Owned(cow.into_owned());
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => Cow::Borrowed(text),
        Err(_) => {
            let (cow, _, _) = encoding_rs::SHIFT_JIS.decode(bytes);
            Cow::Owned(cow.into_owned())
        }
    }
}

pub(crate) fn attr_value(
    e: &BytesStart<'_>,
    _reader: &Reader<&[u8]>,
    target_local: &[u8],
) -> Option<String> {
    for attr in e.attributes().flatten() {
        if local_name(attr.key.as_ref()) == target_local {
            let raw = std::str::from_utf8(attr.value.as_ref()).ok()?;
            return quick_xml::escape::unescape(raw)
                .ok()
                .map(|v| v.into_owned());
        }
    }
    None
}

pub(crate) fn attr_rel_id(e: &BytesStart<'_>, _reader: &Reader<&[u8]>) -> Option<String> {
    let mut fallback = None;
    for attr in e.attributes().flatten() {
        let key = attr.key.as_ref();
        if key == b"r:id" || key.ends_with(b":id") {
            let raw = std::str::from_utf8(attr.value.as_ref()).ok()?;
            return quick_xml::escape::unescape(raw)
                .ok()
                .map(|v| v.into_owned());
        }
        if key == b"id" && fallback.is_none() {
            if let Ok(raw) = std::str::from_utf8(attr.value.as_ref()) {
                fallback = quick_xml::escape::unescape(raw)
                    .ok()
                    .map(|v| v.into_owned());
            }
        }
    }
    fallback
}

pub(crate) fn resolve_general_ref(e: &quick_xml::events::BytesRef<'_>) -> Option<String> {
    let name = e.decode().ok()?;
    if let Some(ch) = e.resolve_char_ref().ok().flatten() {
        return Some(ch.to_string());
    }
    quick_xml::escape::resolve_xml_entity(name.as_ref()).map(str::to_string)
}

pub(crate) fn text_content(e: &quick_xml::events::BytesText<'_>) -> Option<String> {
    let raw = e.decode().ok()?;
    quick_xml::escape::unescape(raw.as_ref())
        .ok()
        .map(|v| v.into_owned())
}

pub(crate) fn sanitize_external_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: Office プレビューの外部リンク安全化
    // Scenario: HTTP/HTTPS のみを許可し危険スキームを拒否する
    // Given: https / http / javascript / file / data スキームの URL 文字列
    // When: sanitize_external_url で検証する
    // Then: http と https のみ許可され、それ以外は None になる
    #[test]
    fn sanitize_external_url_allows_only_http_and_https() {
        assert_eq!(
            sanitize_external_url(" https://example.com/path?a=1 "),
            Some("https://example.com/path?a=1".to_string())
        );
        assert_eq!(
            sanitize_external_url("HTTP://example.com"),
            Some("HTTP://example.com".to_string())
        );
        assert_eq!(sanitize_external_url("javascript:alert(1)"), None);
        assert_eq!(sanitize_external_url("file:///C:/Windows/win.ini"), None);
        assert_eq!(sanitize_external_url("mailto:user@example.com"), None);
        assert_eq!(sanitize_external_url("https://example.com/\nfoo"), None);
    }
}
