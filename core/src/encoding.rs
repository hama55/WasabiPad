//! エンコーディング・改行コード・ファイルスタンプの基礎型。

use crate::protocol;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io;
use std::path::Path;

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
