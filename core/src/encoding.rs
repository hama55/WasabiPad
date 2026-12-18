//! エンコーディング・改行コード・ファイルスタンプの基礎型。

use crate::protocol;
use encoding_rs::SHIFT_JIS;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io;
use std::path::Path;

pub const LOAD_CANCELLED_ERROR: &str = crate::protocol::ERR_DOCUMENT_OPEN_CANCELLED;
pub type LoadProgress<'a> = dyn FnMut(u64, u64) -> bool + 'a;

pub fn load_cancelled_error() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, LOAD_CANCELLED_ERROR)
}

pub fn is_load_cancelled(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::Interrupted && error.to_string() == LOAD_CANCELLED_ERROR
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Encoding {
    Utf8 { bom: bool },
    ShiftJis,
    Utf16Le,
}

impl Encoding {
    pub fn label(&self) -> &'static str {
        match self {
            Encoding::Utf8 { bom: false } => protocol::encoding_label("utf8"),
            Encoding::Utf8 { bom: true } => protocol::encoding_label("utf8bom"),
            Encoding::ShiftJis => protocol::encoding_label("sjis"),
            Encoding::Utf16Le => protocol::encoding_label("utf16le"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize, ts_rs::TS)]
#[ts(export, rename = "Encoding")]
pub enum EncodingId {
    #[serde(rename = "utf8")]
    Utf8,
    #[serde(rename = "utf8bom")]
    Utf8Bom,
    #[serde(rename = "sjis")]
    ShiftJis,
    #[serde(rename = "utf16le")]
    Utf16Le,
}

impl From<Encoding> for EncodingId {
    fn from(value: Encoding) -> Self {
        match value {
            Encoding::Utf8 { bom: false } => Self::Utf8,
            Encoding::Utf8 { bom: true } => Self::Utf8Bom,
            Encoding::ShiftJis => Self::ShiftJis,
            Encoding::Utf16Le => Self::Utf16Le,
        }
    }
}

impl From<EncodingId> for Encoding {
    fn from(value: EncodingId) -> Self {
        match value {
            EncodingId::Utf8 => Self::Utf8 { bom: false },
            EncodingId::Utf8Bom => Self::Utf8 { bom: true },
            EncodingId::ShiftJis => Self::ShiftJis,
            EncodingId::Utf16Le => Self::Utf16Le,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Eol {
    Crlf,
    Lf,
}

impl Eol {
    pub fn label(&self) -> &'static str {
        match self {
            Eol::Crlf => protocol::eol_label("crlf"),
            Eol::Lf => protocol::eol_label("lf"),
        }
    }
    pub fn as_str(&self) -> &'static str {
        match self {
            Eol::Crlf => "\r\n",
            Eol::Lf => "\n",
        }
    }
}

// 外部変更検知用のスナップショット。ハンドルを保持しない文書は開いた時点で記録し、
// ポーリングや保存時に現在値と比較する。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct FileStamp {
    len: u64,
    mtime: std::time::SystemTime,
}

impl FileStamp {
    pub fn modified_at(self) -> Option<u64> {
        self.mtime
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|duration| duration.as_millis() as u64)
    }
}

pub fn stamp(path: &Path) -> io::Result<FileStamp> {
    stamp_of_metadata(std::fs::metadata(path)?)
}

pub(crate) fn stamp_of(file: &File) -> io::Result<FileStamp> {
    stamp_of_metadata(file.metadata()?)
}

fn stamp_of_metadata(meta: std::fs::Metadata) -> io::Result<FileStamp> {
    Ok(FileStamp {
        len: meta.len(),
        mtime: meta.modified()?,
    })
}

pub fn modified_at(path: &Path) -> Option<u64> {
    stamp(path).ok()?.modified_at()
}

pub fn modified_at_from_stamp_or_path(
    stamp: Option<FileStamp>,
    path: Option<&Path>,
) -> Option<u64> {
    stamp
        .and_then(FileStamp::modified_at)
        .or_else(|| path.and_then(modified_at))
}

pub(crate) fn is_binary_sample(sample: &[u8], file_len: u64, enc: Encoding) -> bool {
    let truncated = (sample.len() as u64) < file_len;
    match enc {
        Encoding::Utf8 { .. } => {
            let body = sample.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(sample);
            if body.contains(&0) {
                return true;
            }
            match std::str::from_utf8(body) {
                Ok(_) => false,
                Err(error) => !(truncated && error.error_len().is_none()),
            }
        }
        Encoding::ShiftJis => {
            if sample.contains(&0) {
                return true;
            }
            let check = if truncated && sample.len() > 2 {
                &sample[..sample.len() - 1]
            } else {
                sample
            };
            let (_, had_errors) = SHIFT_JIS.decode_without_bom_handling(check);
            had_errors
        }
        Encoding::Utf16Le => {
            let body = sample.strip_prefix(&[0xFF, 0xFE]).unwrap_or(sample);
            if !truncated && !body.len().is_multiple_of(2) {
                return true;
            }
            let mut even_len = body.len() & !1;
            if truncated && even_len >= 2 {
                let last_unit = u16::from_le_bytes([body[even_len - 2], body[even_len - 1]]);
                if (0xD800..=0xDBFF).contains(&last_unit) {
                    even_len -= 2;
                }
            }
            let check = &body[..even_len];
            if check.as_chunks::<2>().0.contains(&[0x00, 0x00]) {
                return true;
            }
            let (_, had_errors) = encoding_rs::UTF_16LE.decode_without_bom_handling(check);
            had_errors
        }
    }
}

pub(crate) fn decode(bytes: &[u8]) -> (String, Encoding) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (
            String::from_utf8_lossy(&bytes[3..]).into_owned(),
            Encoding::Utf8 { bom: true },
        );
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return (cow.into_owned(), Encoding::Utf16Le);
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => (s.to_string(), Encoding::Utf8 { bom: false }),
        Err(_) => {
            let (cow, _, _) = SHIFT_JIS.decode(bytes);
            (cow.into_owned(), Encoding::ShiftJis)
        }
    }
}

pub(crate) fn sanitize_binary_text(text: String) -> String {
    text.chars()
        .map(|ch| {
            if ch == '\u{FFFD}' || (ch.is_control() && !matches!(ch, '\n' | '\r' | '\t')) {
                ' '
            } else {
                ch
            }
        })
        .collect()
}

pub(crate) fn detect_huge_format(bytes: &[u8]) -> (Encoding, usize, Eol) {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return (Encoding::Utf16Le, 2, detect_eol_utf16le(&bytes[2..]));
    }
    let (enc, bom) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (Encoding::Utf8 { bom: true }, 3)
    } else if valid_utf8_prefix(bytes) {
        (Encoding::Utf8 { bom: false }, 0)
    } else {
        (Encoding::ShiftJis, 0)
    };
    (enc, bom, detect_eol_bytes(&bytes[bom..]))
}

pub(crate) fn detect_eol_utf16le(bytes: &[u8]) -> Eol {
    let even_len = bytes.len() & !1;
    for p in memchr::memchr_iter(b'\n', &bytes[..even_len]) {
        if (p & 1) == 0 && bytes[p + 1] == 0x00 {
            if p >= 2 && bytes[p - 2] == b'\r' && bytes[p - 1] == 0x00 {
                return Eol::Crlf;
            }
            return Eol::Lf;
        }
    }
    Eol::Crlf
}

fn valid_utf8_prefix(bytes: &[u8]) -> bool {
    match std::str::from_utf8(bytes) {
        Ok(_) => true,
        Err(error) => error.error_len().is_none() && bytes.len() - error.valid_up_to() < 4,
    }
}

pub(crate) fn detect_eol_bytes(bytes: &[u8]) -> Eol {
    match memchr::memchr(b'\n', bytes) {
        Some(i) if i > 0 && bytes[i - 1] == b'\r' => Eol::Crlf,
        Some(_) => Eol::Lf,
        None => Eol::Crlf,
    }
}

pub(crate) fn detect_eol(text: &str) -> Eol {
    detect_eol_bytes(text.as_bytes())
}
