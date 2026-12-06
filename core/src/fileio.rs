// 読込/保存 + エンコーディング判定 (BOM → UTF-8厳密 → Shift-JIS)。
// MMAP_THRESHOLD 以上のプレーンテキストは seek_read ベース (hugebuf) で非ロック共有のまま開く。
// それ未満は RAM に読み込んでハンドルを即解放し、他アプリからの編集を許す
// (外部変更は FileStamp の比較で検知する)。保存はストリーム書き。
use crate::buffer::{Store, TextBuffer};
use crate::document_types::{DocumentSaveProgress, SaveProgressPhase};
use crate::hugebuf::HugeBuf;
use crate::protocol;
use encoding_rs::SHIFT_JIS;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::os::windows::fs::{FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
};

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

pub const MMAP_THRESHOLD: u64 = 100 * 1024 * 1024;
pub const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
pub const LOAD_CANCELLED_ERROR: &str = "document_open_cancelled";
pub type LoadProgress<'a> = dyn FnMut(u64, u64) -> bool + 'a;

pub fn load_cancelled_error() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, LOAD_CANCELLED_ERROR)
}

pub fn is_load_cancelled(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::Interrupted && error.to_string() == LOAD_CANCELLED_ERROR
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

fn stamp_of(file: &File) -> io::Result<FileStamp> {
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

pub struct Opened {
    pub buf: TextBuffer,
    pub enc: Encoding,
    pub eol: Eol,
    // ZIP/.xls のエントリ一覧 (閲覧専用のフォルダビュー用)。buf は先頭エントリ
    pub entries: Option<Vec<crate::ziptext::Entry>>,
    pub byte_len: u64,             // ステータスバー表示用。開いた実体のバイト数
    pub is_binary: bool,
    pub source_file: Option<File>, // mmap/アーカイブのみ排他保持。小ファイルは None
    pub stamp: Option<FileStamp>,  // ハンドル非保持 (=外部編集可) の場合のみ Some
}

pub(crate) fn is_binary_bytes(bytes: &[u8]) -> bool {
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return false;
    }
    if bytes.contains(&0) {
        return true;
    }
    if std::str::from_utf8(bytes).is_ok() {
        return false;
    }
    let (_, _, had_errors) = SHIFT_JIS.decode(bytes);
    had_errors
}

pub(crate) fn is_binary_for_encoding(bytes: &[u8], enc: Encoding) -> bool {
    match enc {
        Encoding::Utf16Le => {
            let body = bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes);
            if !body.len().is_multiple_of(2) {
                return true;
            }
            if body.chunks_exact(2).any(|unit| unit == [0x00, 0x00]) {
                return true;
            }
            let (_, _, had_errors) = encoding_rs::UTF_16LE.decode(body);
            had_errors
        }
        Encoding::Utf8 { .. } => {
            let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            body.contains(&0) || std::str::from_utf8(body).is_err()
        }
        Encoding::ShiftJis => {
            if bytes.contains(&0) {
                return true;
            }
            let (_, _, had_errors) = SHIFT_JIS.decode(bytes);
            had_errors
        }
    }
}

fn opened_from_entries(entries: Vec<crate::ziptext::Entry>, source_file: File) -> Opened {
    let byte_len = entries[0].text.len() as u64;
    Opened {
        buf: TextBuffer::from_text(&entries[0].text),
        enc: Encoding::Utf8 { bom: false },
        eol: Eol::Lf,
        entries: Some(entries),
        byte_len,
        is_binary: false,
        source_file: Some(source_file),
        stamp: None,
    }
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
            if check.chunks_exact(2).any(|unit| unit == [0x00, 0x00]) {
                return true;
            }
            let (_, had_errors) = encoding_rs::UTF_16LE.decode_without_bom_handling(check);
            had_errors
        }
    }
}

pub fn open_shared(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .open(path)
}

pub fn open_exclusive(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
}

pub fn read_locked(file: &File) -> io::Result<Vec<u8>> {
    let mut f = file.try_clone()?;
    f.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub fn read_locked_limit(file: &File, max_bytes: u64, message: &str) -> io::Result<Vec<u8>> {
    let mut f = file.try_clone()?;
    if f.metadata()?.len() > max_bytes {
        return Err(io::Error::new(io::ErrorKind::FileTooLarge, message));
    }
    f.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    f.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(io::Error::new(io::ErrorKind::FileTooLarge, message));
    }
    Ok(bytes)
}

pub fn is_archive_handle(file: &File) -> bool {
    let Ok(mut f) = file.try_clone() else {
        return false;
    };
    if f.seek(SeekFrom::Start(0)).is_err() {
        return false;
    }
    let mut head = Vec::with_capacity(8);
    if f.take(8).read_to_end(&mut head).is_err() {
        return false;
    }
    crate::archive::has_container_signature(&head)
}

// 実ファイル1つを開く。フォルダの展開は doc.rs (Doc::open) の責務。
#[cfg(test)]
pub fn open_buffer(path: &Path) -> io::Result<Opened> {
    open_buffer_impl(path, MMAP_THRESHOLD)
}

// threshold はテスト用に注入可能 (0 で非空ファイルを強制 mmap)。
#[cfg(test)]
pub(crate) fn open_buffer_impl(path: &Path, threshold: u64) -> io::Result<Opened> {
    open_buffer_impl_with_progress(path, path, threshold, None)
}

pub(crate) fn open_buffer_with_classification(
    path: &Path,
    classified_path: &Path,
    progress: Option<&mut LoadProgress<'_>>,
) -> io::Result<Opened> {
    open_buffer_impl_with_progress(path, classified_path, MMAP_THRESHOLD, progress)
}

fn open_buffer_impl_with_progress(
    path: &Path,
    classified_path: &Path,
    threshold: u64,
    progress: Option<&mut LoadProgress<'_>>,
) -> io::Result<Opened> {
    // 非ロック共有で開いて小ファイル・巨大テキストを処理する。アーカイブのみ排他ロック。
    let probe = open_shared(path)?;
    let len = probe.metadata()?.len();
    if let Some(opened) = open_binary_metadata(classified_path, &probe, len, threshold)? {
        return Ok(opened);
    }
    let archive = is_archive_handle(&probe);
    if !archive && (len == 0 || len < threshold) {
        return read_released(probe, len, None, |b| Ok(decode(b)));
    }
    if archive {
        drop(probe);
        let source_file = open_exclusive(path)?;
        let len = source_file.metadata()?.len();
        if is_archive_handle(&source_file) {
            // ZIP (xlsx/docx/zip) と CFB (.xls) はフォルダビューで開く
            let bytes = read_locked_limit(
                &source_file,
                MAX_ARCHIVE_BYTES,
                "256MBを超えるアーカイブは直接展開できません",
            )?;
            if let Some(v) = crate::archive::parse(&bytes) {
                return Ok(opened_from_entries(v, source_file));
            }
            // シグネチャはあるが解析不能 → 通常テキストとして扱う
            let (text, enc, is_binary) =
                decode_with_binary_state(&bytes, None, |bytes| Ok(decode(bytes)))?;
            let eol = detect_eol(&text);
            return Ok(Opened {
                buf: TextBuffer::from_text(&text),
                enc,
                eol,
                entries: None,
                byte_len: len,
                is_binary,
                source_file: Some(source_file),
                stamp: None,
            });
        }
        drop(source_file);
        return open_buffer_impl_with_progress(path, classified_path, threshold, progress);
    }

    // 巨大テキストファイル: 非ロック共有ハンドル (probe) のまま HugeBuf へ渡す (UTF-16LE も直接対応)
    let stamp = stamp_of(&probe)?;
    let (h, enc, eol) = if let Some(progress) = progress {
        HugeBuf::open_with_progress(probe, Some(progress))?
    } else {
        HugeBuf::open(probe)?
    };
    let is_binary = h.is_binary();
    Ok(Opened {
        buf: TextBuffer::from_huge(h),
        enc,
        eol,
        entries: None,
        byte_len: len,
        is_binary,
        source_file: None,
        stamp: Some(stamp),
    })
}

// 小ファイル経路: stamp を読取前に記録してから RAM へ読み切り、ハンドルを解放する
// (読取中に外部変更が起きても次のポーリングで検知される)。
fn read_released(
    probe: File,
    len: u64,
    forced_encoding: Option<Encoding>,
    decode_fn: impl FnOnce(&[u8]) -> io::Result<(String, Encoding)>,
) -> io::Result<Opened> {
    let stamp = stamp_of(&probe)?;
    let bytes = read_locked(&probe)?;
    drop(probe);
    let (text, enc, is_binary) = decode_with_binary_state(&bytes, forced_encoding, decode_fn)?;
    let eol = detect_eol(&text);
    Ok(Opened {
        buf: TextBuffer::from_text(&text),
        enc,
        eol,
        entries: None,
        byte_len: len,
        is_binary,
        source_file: None,
        stamp: Some(stamp),
    })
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

fn decode_with_binary_state(
    bytes: &[u8],
    forced_encoding: Option<Encoding>,
    decode_fn: impl FnOnce(&[u8]) -> io::Result<(String, Encoding)>,
) -> io::Result<(String, Encoding, bool)> {
    let is_binary = match forced_encoding {
        Some(enc) => is_binary_for_encoding(bytes, enc),
        None => is_binary_bytes(bytes),
    };
    let (text, enc) = decode_fn(bytes)?;
    let text = if is_binary { sanitize_binary_text(text) } else { text };
    Ok((text, enc, is_binary))
}

#[cfg(test)]
pub fn open_buffer_as(path: &Path, requested: Encoding) -> io::Result<Opened> {
    open_buffer_as_with_progress(path, requested, None)
}

#[cfg(test)]
pub fn open_buffer_as_with_progress(
    path: &Path,
    requested: Encoding,
    progress: Option<&mut LoadProgress<'_>>,
) -> io::Result<Opened> {
    open_buffer_as_impl_with_progress(path, path, requested, MMAP_THRESHOLD, progress)
}

pub(crate) fn open_buffer_as_with_classification(
    path: &Path,
    classified_path: &Path,
    requested: Encoding,
    progress: Option<&mut LoadProgress<'_>>,
) -> io::Result<Opened> {
    open_buffer_as_impl_with_progress(path, classified_path, requested, MMAP_THRESHOLD, progress)
}

fn is_sqlite_magic(classified_path: &Path, file: &File) -> bool {
    let is_sqlite_ext = classified_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("sqlite")
                || ext.eq_ignore_ascii_case("sqlite3")
                || ext.eq_ignore_ascii_case("db")
        });
    if !is_sqlite_ext {
        return false;
    }
    let mut header = [0u8; 16];
    let mut read = 0usize;
    while read < header.len() {
        let Ok(n) = file.seek_read(&mut header[read..], read as u64) else {
            return false;
        };
        if n == 0 {
            return false;
        }
        read += n;
    }
    &header == b"SQLite format 3\0"
}

fn open_binary_metadata(
    classified_path: &Path,
    file: &File,
    len: u64,
    threshold: u64,
) -> io::Result<Option<Opened>> {
    let is_binary_preview = classified_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            crate::protocol::is_video_extension(ext)
                || crate::protocol::is_office_extension(ext)
                || ext.eq_ignore_ascii_case("pdf")
        })
        || (len >= threshold
            && crate::document_source::is_binary_image_with_extension(classified_path, None))
        || is_sqlite_magic(classified_path, file);
    if !is_binary_preview {
        return Ok(None);
    }
    let stamp = stamp_of(file)?;
    Ok(Some(Opened {
        buf: TextBuffer::new(),
        enc: Encoding::Utf8 { bom: false },
        eol: Eol::Lf,
        entries: None,
        byte_len: len,
        is_binary: true,
        source_file: None,
        stamp: Some(stamp),
    }))
}

fn open_buffer_as_impl_with_progress(
    path: &Path,
    classified_path: &Path,
    requested: Encoding,
    threshold: u64,
    progress: Option<&mut LoadProgress<'_>>,
) -> io::Result<Opened> {
    let probe = open_shared(path)?;
    if classified_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(crate::protocol::is_office_extension)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Office文書は文字コードを指定して再読込できません",
        ));
    }
    let len = probe.metadata()?.len();
    if let Some(opened) = open_binary_metadata(classified_path, &probe, len, threshold)? {
        return Ok(opened);
    }
    if is_archive_handle(&probe) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "アーカイブは文字コードを指定して再読込できません",
        ));
    }
    if len == 0 || len < threshold {
        return read_released(probe, len, Some(requested), |b| decode_as(b, requested));
    }
    let stamp = stamp_of(&probe)?;
    let (h, enc, eol) = if let Some(progress) = progress {
        HugeBuf::open_with_encoding(probe, Some(requested), Some(progress))?
    } else {
        HugeBuf::open_as(probe, requested)?
    };
    let is_binary = h.is_binary();
    Ok(Opened {
        buf: TextBuffer::from_huge(h),
        enc,
        eol,
        entries: None,
        byte_len: len,
        is_binary,
        source_file: None,
        stamp: Some(stamp),
    })
}

fn decode_as(bytes: &[u8], requested: Encoding) -> io::Result<(String, Encoding)> {
    match requested {
        Encoding::Utf8 { .. } => {
            let (body, bom) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
                (&bytes[3..], true)
            } else {
                (bytes, false)
            };
            let text = String::from_utf8(body.to_vec()).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "UTF-8として読み込めません")
            })?;
            Ok((text, Encoding::Utf8 { bom }))
        }
        Encoding::ShiftJis => {
            let (text, _, had_errors) = SHIFT_JIS.decode(bytes);
            if had_errors {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Shift-JISとして読み込めません",
                ));
            }
            Ok((text.into_owned(), Encoding::ShiftJis))
        }
        Encoding::Utf16Le => {
            let body = bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes);
            let (text, _, had_errors) = encoding_rs::UTF_16LE.decode(body);
            if had_errors {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "UTF-16LEとして読み込めません",
                ));
            }
            Ok((text.into_owned(), Encoding::Utf16Le))
        }
    }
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

fn encode_str<'a>(enc: Encoding, s: &'a str) -> io::Result<Cow<'a, [u8]>> {
    Ok(match enc {
        Encoding::Utf8 { .. } => Cow::Borrowed(s.as_bytes()),
        Encoding::ShiftJis => match SHIFT_JIS.encode(s) {
            (_, _, true) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Shift-JISで表現できない文字が含まれています",
                ))
            }
            (Cow::Borrowed(b), _, false) => Cow::Borrowed(b),
            (Cow::Owned(v), _, false) => Cow::Owned(v),
        },
        Encoding::Utf16Le => {
            let mut v = Vec::with_capacity(s.len() * 2);
            for u in s.encode_utf16() {
                v.extend_from_slice(&u.to_le_bytes());
            }
            Cow::Owned(v)
        }
    })
}

static TEMP_SEQ: AtomicUsize = AtomicUsize::new(0);

pub struct SaveTransaction {
    temp: Option<PathBuf>,
}

pub struct SaveCommitError {
    error: Option<io::Error>,
    temp: Option<PathBuf>,
}

impl SaveTransaction {
    #[cfg(test)]
    pub fn path(&self) -> &Path {
        self.temp.as_deref().unwrap()
    }

    pub fn commit(mut self, target: &Path) -> Result<(), SaveCommitError> {
        let temp = self.temp.take().unwrap();
        match std::fs::rename(&temp, target) {
            Ok(()) => Ok(()),
            Err(error) => Err(SaveCommitError {
                error: Some(error),
                temp: Some(temp),
            }),
        }
    }
}

impl Drop for SaveTransaction {
    fn drop(&mut self) {
        if let Some(temp) = self.temp.take() {
            let _ = std::fs::remove_file(temp);
        }
    }
}

impl SaveCommitError {
    // temp はこの値の Drop に任せる。呼び出し側がエラーだけ必要な場合に残骸を出さない。
    pub fn into_error(mut self) -> io::Error {
        self.error.take().unwrap()
    }
}

impl Drop for SaveCommitError {
    fn drop(&mut self) {
        if let Some(temp) = self.temp.take() {
            let _ = std::fs::remove_file(temp);
        }
    }
}

// 保存時に外部変更と衝突した場合の退避先: name.conflict-YYYYMMDD-HHMMSS.ext
pub(crate) fn conflict_path(path: &Path) -> PathBuf {
    let now = unsafe {
        let mut st = std::mem::zeroed();
        windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut st);
        st
    };
    let ts = format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        now.wYear, now.wMonth, now.wDay, now.wHour, now.wMinute, now.wSecond
    );
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "無題".into());
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let dir = path.parent().unwrap_or(Path::new("."));
    for number in 1.. {
        let numbered = if number == 1 {
            String::new()
        } else {
            format!("-{number}")
        };
        let candidate = dir.join(format!("{stem}.conflict-{ts}{numbered}{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    unreachable!()
}

const SAVE_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const SAVE_SYNC_PROGRESS_THRESHOLD: u64 = 16 * 1024 * 1024;
const HUGE_SAVE_WRITER_CAPACITY: usize = 8 * 1024 * 1024;
const SMALL_SAVE_WRITER_CAPACITY: usize = 1024 * 1024;

struct SaveProgressTracker<'a> {
    written: u64,
    total: u64,
    last_emit: Instant,
    emitted_any: bool,
    on_progress: &'a mut dyn FnMut(DocumentSaveProgress),
}

impl<'a> SaveProgressTracker<'a> {
    fn new(total: u64, on_progress: &'a mut dyn FnMut(DocumentSaveProgress)) -> Self {
        Self {
            written: 0,
            total: total.max(1),
            last_emit: Instant::now(),
            emitted_any: false,
            on_progress,
        }
    }

    fn on_bytes(&mut self, delta: u64) {
        self.written = self.written.saturating_add(delta);
        if self.last_emit.elapsed() >= SAVE_PROGRESS_INTERVAL {
            self.last_emit = Instant::now();
            self.emitted_any = true;
            let percent = ((self.written.min(self.total) * 99) / self.total) as u8;
            (self.on_progress)(DocumentSaveProgress {
                written: self.written,
                total: self.total,
                percent,
                phase: SaveProgressPhase::Writing,
            });
        }
    }

    fn emit_syncing(&mut self) {
        if self.emitted_any || self.total >= SAVE_SYNC_PROGRESS_THRESHOLD {
            self.emitted_any = true;
            (self.on_progress)(DocumentSaveProgress {
                written: self.written.max(self.total),
                total: self.total,
                percent: 99,
                phase: SaveProgressPhase::Syncing,
            });
        }
    }
}

fn estimate_save_total_bytes(buf: &TextBuffer, eol: Eol) -> u64 {
    match &buf.store {
        Store::Huge(h) => h.expected_byte_len().max(1),
        Store::Small(lines) => {
            let sep_len = eol.as_str().len() as u64;
            let body: u64 = lines.iter().map(|l| l.len() as u64).sum();
            let seps = (lines.len().saturating_sub(1) as u64).saturating_mul(sep_len);
            body.saturating_add(seps).max(1)
        }
    }
}

// 排他ハンドルとmmapを呼び出し側で解放してからcommitできるよう、tempだけを先に作る。
#[cfg(test)]
pub fn begin_save(
    path: &Path,
    buf: &TextBuffer,
    enc: Encoding,
    eol: Eol,
) -> io::Result<SaveTransaction> {
    begin_save_with_progress(path, buf, enc, eol, &mut |_| {})
}

pub fn begin_save_with_progress(
    path: &Path,
    buf: &TextBuffer,
    enc: Encoding,
    eol: Eol,
    on_progress: &mut dyn FnMut(DocumentSaveProgress),
) -> io::Result<SaveTransaction> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(
        ".mptmp-{}-{}",
        std::process::id(),
        TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let tmp = PathBuf::from(tmp);
    let total = estimate_save_total_bytes(buf, eol);
    let writer_cap = if buf.is_huge() {
        HUGE_SAVE_WRITER_CAPACITY
    } else {
        SMALL_SAVE_WRITER_CAPACITY
    };
    let write_result = (|| -> io::Result<()> {
        let f = std::fs::File::create(&tmp)?;
        let mut w = BufWriter::with_capacity(writer_cap, f);
        let mut tracker = SaveProgressTracker::new(total, on_progress);
        write_stream_with_progress(&mut w, buf, enc, eol, &mut tracker)?;
        w.flush()?;
        tracker.emit_syncing();
        w.get_ref().sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    Ok(SaveTransaction { temp: Some(tmp) })
}

pub fn encode_buffer_to_bytes(
    buf: &TextBuffer,
    enc: Encoding,
    eol: Eol,
) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut noop = |_| {};
    let mut tracker = SaveProgressTracker::new(1, &mut noop);
    write_stream_with_progress(&mut out, buf, enc, eol, &mut tracker)?;
    Ok(out)
}

#[cfg(test)]
fn write_stream<W: Write>(w: &mut W, buf: &TextBuffer, enc: Encoding, eol: Eol) -> io::Result<()> {
    let mut noop = |_| {};
    let mut tracker = SaveProgressTracker::new(1, &mut noop);
    write_stream_with_progress(w, buf, enc, eol, &mut tracker)
}

fn write_stream_with_progress<W: Write>(
    w: &mut W,
    buf: &TextBuffer,
    enc: Encoding,
    eol: Eol,
    tracker: &mut SaveProgressTracker<'_>,
) -> io::Result<()> {
    match enc {
        Encoding::Utf8 { bom: true } => {
            w.write_all(&[0xEF, 0xBB, 0xBF])?;
            tracker.on_bytes(3);
        }
        Encoding::Utf16Le => {
            w.write_all(&[0xFF, 0xFE])?;
            tracker.on_bytes(2);
        }
        _ => {}
    }
    let sep = encode_str(enc, eol.as_str())?;
    match &buf.store {
        Store::Small(lines) => {
            for (i, l) in lines.iter().enumerate() {
                if i > 0 {
                    w.write_all(&sep)?;
                    tracker.on_bytes(sep.len() as u64);
                }
                let encoded = encode_str(enc, l)?;
                w.write_all(&encoded)?;
                tracker.on_bytes(encoded.len() as u64);
            }
        }
        Store::Huge(h) => {
            let same = h.matches_format(enc, eol);
            let mut first = true;
            let nchunks = h.nchunks();
            let mut copy_buf = Vec::new();
            let mut c = 0usize;
            while c < nchunks {
                if let Some(lines) = h.overlay_lines(c) {
                    for l in lines {
                        if !first {
                            w.write_all(&sep)?;
                            tracker.on_bytes(sep.len() as u64);
                        }
                        let encoded = encode_str(enc, l)?;
                        w.write_all(&encoded)?;
                        tracker.on_bytes(encoded.len() as u64);
                        first = false;
                    }
                    c += 1;
                } else if !h.has_backing_file() {
                    return Err(io::Error::other(
                        "元ファイルのハンドルが失われたため保存できません",
                    ));
                } else if same {
                    // 連続する未編集チャンクを1つのバイト範囲として一括ストリーミングコピー (最速パス)
                    let run_end = h.contiguous_unedited_run_end(c).max(c + 1);
                    if !first {
                        w.write_all(&sep)?;
                        tracker.on_bytes(sep.len() as u64);
                    }
                    h.write_raw_chunk_range_trimmed(c, run_end, w, &mut copy_buf, &mut |n| {
                        tracker.on_bytes(n);
                    })?;
                    first = false;
                    c = run_end;
                } else {
                    for l in h.try_decode_chunk(c)?.iter() {
                        if !first {
                            w.write_all(&sep)?;
                            tracker.on_bytes(sep.len() as u64);
                        }
                        let encoded = encode_str(enc, l)?;
                        w.write_all(&encoded)?;
                        tracker.on_bytes(encoded.len() as u64);
                        first = false;
                    }
                    c += 1;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_path(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "wasabipad_{label}_{}_{}.txt",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ))
    }

    fn assert_exclusive_until_drop(path: &Path, opened: Opened) {
        assert!(
            File::open(path).is_ok(),
            "読み取り専用アクセスは許可するはず"
        );
        assert!(
            OpenOptions::new().write(true).open(path).is_err(),
            "書き込みを拒否するはず"
        );
        let renamed = path.with_extension("locked-rename");
        assert!(
            std::fs::rename(path, &renamed).is_err(),
            "名前変更を拒否するはず"
        );
        assert!(std::fs::remove_file(path).is_err(), "削除を拒否するはず");
        drop(opened);
        assert!(File::open(path).is_ok(), "文書解放後は読み取れるはず");
        std::fs::remove_file(path).unwrap();
    }

    fn assert_released(path: &Path, opened: &Opened) {
        assert!(
            opened.source_file.is_none(),
            "小ファイルはハンドルを保持しないはず"
        );
        assert!(
            opened.stamp.is_some(),
            "小ファイルは外部変更検知用の stamp を持つはず"
        );
        assert!(
            OpenOptions::new().write(true).open(path).is_ok(),
            "開いている間も他アプリの書き込みを許可するはず"
        );
        let renamed = path.with_extension("free-rename");
        assert!(
            std::fs::rename(path, &renamed).is_ok(),
            "名前変更も許可するはず"
        );
        std::fs::rename(&renamed, path).unwrap();
    }

    #[test]
    fn detect_utf8_sjis() {
        let (_, e) = decode("あいう".as_bytes());
        assert_eq!(e, Encoding::Utf8 { bom: false });
        let (sjis, _, _) = SHIFT_JIS.encode("日本語テスト");
        let (s, e) = decode(&sjis);
        assert_eq!(e, Encoding::ShiftJis);
        assert_eq!(s, "日本語テスト");
    }

    #[test]
    fn eol_detection() {
        assert_eq!(detect_eol("a\r\nb"), Eol::Crlf);
        assert_eq!(detect_eol("a\nb"), Eol::Lf);
    }

    // Feature: ファイルサイズの可読表示
    // Scenario: バイト数を単位付きで表示する
    // Given: B/kB/MB/GBの境界にあるファイルサイズ
    // When: `format_byte_size`を呼ぶ
    // Then: 各サイズに対応した単位付き文字列を返す
    #[test]
    fn formats_byte_sizes_with_readable_units() {
        assert_eq!(crate::protocol::format_byte_size(1023), "1023 B");
        assert_eq!(crate::protocol::format_byte_size(1024), "1.0 kB");
        assert_eq!(crate::protocol::format_byte_size(1024 * 1024), "1.0 MB");
        assert_eq!(crate::protocol::format_byte_size(1024 * 1024 * 1024), "1.0 GB");
    }

    #[test]
    fn stream_save_small() {
        let buf = TextBuffer::from_text("あ\nb");
        let mut out = Vec::new();
        write_stream(&mut out, &buf, Encoding::Utf8 { bom: false }, Eol::Crlf).unwrap();
        assert_eq!(out, "あ\r\nb".as_bytes());
    }

    #[test]
    fn explicit_decoding_uses_requested_encoding() {
        let (sjis, _, _) = SHIFT_JIS.encode("日本語");
        assert_eq!(decode_as(&sjis, Encoding::ShiftJis).unwrap().0, "日本語");
        assert!(decode_as(&sjis, Encoding::Utf8 { bom: false }).is_err());
        assert_eq!(
            decode_as(b"\xEF\xBB\xBFhello", Encoding::Utf8 { bom: false })
                .unwrap()
                .1,
            Encoding::Utf8 { bom: true }
        );
    }

    #[test]
    fn shift_jis_save_rejects_unrepresentable_characters() {
        let buf = TextBuffer::from_text("日本語😀");
        let mut out = Vec::new();
        let error = write_stream(&mut out, &buf, Encoding::ShiftJis, Eol::Crlf).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn abandoned_save_transaction_removes_temp_file() {
        let path = unique_temp_path("abandoned_save");
        let transaction = begin_save(
            &path,
            &TextBuffer::from_text("draft"),
            Encoding::Utf8 { bom: false },
            Eol::Lf,
        )
        .unwrap();
        let temp = transaction.path().to_path_buf();
        assert!(temp.exists());
        drop(transaction);
        assert!(!temp.exists());
    }

    #[test]
    fn save_commit_error_removes_temp_file_when_only_error_is_needed() {
        let temp = unique_temp_path("failed_save");
        std::fs::write(&temp, "draft").unwrap();
        let failure = SaveCommitError {
            error: Some(io::Error::other("rename failed")),
            temp: Some(temp.clone()),
        };

        assert_eq!(failure.into_error().kind(), io::ErrorKind::Other);
        assert!(!temp.exists());
    }

    // 閾値未満はRAMに読み込み、ハンドルを解放して他アプリの編集を許す
    #[test]
    fn small_file_loads_in_ram_and_releases_lock() {
        let path = std::env::temp_dir().join("wasabipad_test_ram_small.txt");
        std::fs::write(&path, "line1\nline2\nあいう").unwrap();
        let o = open_buffer(&path).unwrap();
        assert!(!o.buf.is_huge(), "小ファイルは RAM 経路で開くはず");
        assert_eq!(o.buf.line_count(), 3);
        assert_eq!(o.buf.line(2), "あいう");
        assert_released(&path, &o);
        std::fs::remove_file(&path).unwrap();
    }

    fn assert_shared_non_locking(path: &Path, opened: Opened) {
        assert!(
            OpenOptions::new().write(true).open(path).is_ok(),
            "開いている間も他アプリの書き込みを許可するはず"
        );
        let renamed = path.with_extension("shared-rename");
        assert!(
            std::fs::rename(path, &renamed).is_ok(),
            "開いている間も他アプリの名前変更を許可するはず"
        );
        std::fs::rename(&renamed, path).unwrap();
        drop(opened);
        std::fs::remove_file(path).unwrap();
    }

    // Feature: アーカイブの排他ロック維持
    // Scenario: ZIPアーカイブを開いている間は従来どおり排他ロックを維持する
    // Given: 有効なテキストエントリを含む最小限のZIPファイル
    // When: open_buffer_impl で開く
    // Then: エントリ一覧付きで開かれ、解放まで外部からの書き込み・リネーム・削除を拒否する
    #[test]
    fn archive_file_keeps_exclusive_lock() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_archive_lock_{}_{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sample.zip");
        // 最小限の無圧縮 ZIP (エントリ "a.txt", 内容 "hello")
        let mut zip_bytes = Vec::new();
        let name = b"a.txt";
        let body = b"hello";
        let crc: u32 = 0x3610_A686;
        // Local file header
        zip_bytes.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        zip_bytes.extend_from_slice(&20u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&crc.to_le_bytes());
        zip_bytes.extend_from_slice(&(body.len() as u32).to_le_bytes());
        zip_bytes.extend_from_slice(&(body.len() as u32).to_le_bytes());
        zip_bytes.extend_from_slice(&(name.len() as u16).to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(name);
        zip_bytes.extend_from_slice(body);
        let cd_offset = zip_bytes.len() as u32;
        // Central directory header
        zip_bytes.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        zip_bytes.extend_from_slice(&20u16.to_le_bytes());
        zip_bytes.extend_from_slice(&20u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&crc.to_le_bytes());
        zip_bytes.extend_from_slice(&(body.len() as u32).to_le_bytes());
        zip_bytes.extend_from_slice(&(body.len() as u32).to_le_bytes());
        zip_bytes.extend_from_slice(&(name.len() as u16).to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u32.to_le_bytes());
        zip_bytes.extend_from_slice(&0u32.to_le_bytes());
        zip_bytes.extend_from_slice(name);
        let cd_size = zip_bytes.len() as u32 - cd_offset;
        // End of central directory
        zip_bytes.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        zip_bytes.extend_from_slice(&1u16.to_le_bytes());
        zip_bytes.extend_from_slice(&1u16.to_le_bytes());
        zip_bytes.extend_from_slice(&cd_size.to_le_bytes());
        zip_bytes.extend_from_slice(&cd_offset.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        std::fs::write(&path, &zip_bytes).unwrap();

        let opened = open_buffer_impl(&path, 0).unwrap();
        assert!(opened.entries.is_some());
        assert!(opened.source_file.is_some());
        assert_exclusive_until_drop(&path, opened);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: 大規模テキストファイルの非ロック共有オープン
    // Scenario: 閾値以上のテキストファイルを HugeBuf で開いても他アプリからの書換・リネームを阻害しない
    // Given: 閾値0で強制的に HugeBuf 経路を通るテキストファイル
    // When: open_buffer_impl で開く
    // Then: HugeBuf で開かれ、開いている間も外部からの書き込み・リネームが成功する
    #[test]
    fn huge_file_uses_seek_read_and_allows_external_write() {
        let path = std::env::temp_dir().join("wasabipad_test_mmap_forced.txt");
        std::fs::write(&path, "line1\nline2\nあいう").unwrap();
        let o = open_buffer_impl(&path, 0).unwrap();
        assert!(o.buf.is_huge(), "閾値以上は HugeBuf 経路で開くはず");
        assert!(o.source_file.is_none());
        assert_eq!(o.buf.line_count(), 3);
        assert_shared_non_locking(&path, o);
    }

    // Given: HugeBuf経路で開く非空ファイルと進捗コールバックがある
    // When: ファイルを開く
    // Then: 0%から100%までの読み込み進捗が通知される
    #[test]
    fn huge_file_reports_load_progress() {
        let path = unique_temp_path("load_progress");
        std::fs::write(&path, "line1\nline2\nあいう").unwrap();
        let total = std::fs::metadata(&path).unwrap().len();
        let mut reports = Vec::new();
        let mut report = |loaded, total| {
            reports.push((loaded, total));
            true
        };

        let opened = open_buffer_impl_with_progress(&path, &path, 0, Some(&mut report)).unwrap();

        assert!(!reports.is_empty());
        assert_eq!(reports.first(), Some(&(0, total)));
        assert_eq!(reports.last(), Some(&(total, total)));
        assert!(reports.windows(2).all(|pair| pair[0].0 <= pair[1].0));
        assert_shared_non_locking(&path, opened);
    }

    // Feature: SQLite / PDF / バイナリ画像のメタデータ短絡
    // Scenario: 有効な SQLite ヘッダを持つ .db ファイルはテキストスキャン経路を通らない
    // Given: "SQLite format 3\0" で始まる .db ファイル
    // When: open_buffer_with_classification で開く
    // Then: TextBuffer は空のまま is_binary=true で即座に返却される
    #[test]
    fn sqlite_and_pdf_bypass_text_scanning_via_binary_metadata() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_binary_meta_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("sample.db");
        let mut db_bytes = b"SQLite format 3\0".to_vec();
        db_bytes.extend_from_slice(&[0u8; 64]);
        std::fs::write(&db_path, &db_bytes).unwrap();

        let opened = open_buffer_impl_with_progress(&db_path, &db_path, 0, None).unwrap();
        assert!(!opened.buf.is_huge());
        assert!(opened.is_binary);
        assert_eq!(opened.buf.line_count(), 1);
        assert_eq!(opened.buf.line(0), "");
        assert_eq!(opened.byte_len, db_bytes.len() as u64);

        let pdf_path = dir.join("sample.pdf");
        std::fs::write(&pdf_path, b"%PDF-1.7\nbody").unwrap();
        let pdf_opened = open_buffer_impl_with_progress(&pdf_path, &pdf_path, 0, None).unwrap();
        assert!(!pdf_opened.buf.is_huge());
        assert!(pdf_opened.is_binary);
        assert_eq!(pdf_opened.buf.line(0), "");

        let _ = std::fs::remove_dir_all(&dir);
    }

    // 空ファイルは mmap 不可 → 閾値0でも in-RAM (解放) へフォールバック
    #[test]
    fn empty_file_falls_back_to_ram() {
        let path = std::env::temp_dir().join("wasabipad_test_mmap_empty.txt");
        std::fs::write(&path, "").unwrap();
        let o = open_buffer_impl(&path, 0).unwrap();
        assert!(!o.buf.is_huge());
        assert_eq!(o.buf.line_count(), 1);
        assert_released(&path, &o);
        std::fs::remove_file(&path).unwrap();
    }

    // Feature: 巨大バイナリの閲覧専用表示
    // Scenario: mmap経路でもバイナリ制御文字を空白化する
    // Given: 閾値0でmmap経路になる、NULを含むUTF-8バイト列
    // When: ファイルを開く
    // Then: バイナリとして判定し、表示時に制御文字を空白へ変換する
    #[test]
    fn mmap_binary_content_is_sanitized_and_view_only() {
        let path = unique_temp_path("mmap_binary");
        std::fs::write(&path, b"A\0B\n").unwrap();

        let opened = open_buffer_impl(&path, 0).unwrap();

        assert!(opened.buf.is_huge());
        assert!(opened.is_binary);
        assert_eq!(opened.buf.line(0), "A B");
        drop(opened);
        std::fs::remove_file(&path).unwrap();
    }

    // Feature: 強制文字コード再読込時のバイナリ表示
    // Scenario: mmap不可の強制指定でもバイナリを空白化する
    // Given: 閾値0で大ファイル経路になり、UTF-16LE指定ではmmapできないNUL含有バイト列
    // When: UTF-16LEを指定して再読込する
    // Then: バイナリとして判定し、表示時に制御文字を空白へ変換する
    #[test]
    fn forced_encoding_fallback_sanitizes_binary_content() {
        let path = unique_temp_path("forced_binary");
        std::fs::write(&path, [
            0x41, 0x00, // A
            0x00, 0x00, // NUL
            0x42, 0x00, // B
            0x0A, 0x00, // LF
        ])
        .unwrap();

        let opened = open_buffer_as_impl_with_progress(
            &path,
            &path,
            Encoding::Utf16Le,
            0,
            None,
        )
        .unwrap();

        assert!(opened.buf.is_huge());
        assert!(opened.is_binary);
        assert_eq!(opened.buf.line(0), "A B");
        drop(opened);
        std::fs::remove_file(&path).unwrap();
    }

    // Feature: UTF-16LE 大規模ファイルの HugeBuf 直接対応
    // Scenario: 閾値以上の UTF-16LE ファイルを HugeBuf で非ロックのまま開ける
    // Given: BOM付き UTF-16LE ファイル
    // When: open_buffer_impl(..., 0) で開く
    // Then: HugeBuf 経路で開かれ、外部からの書き込み・リネームを阻害しない
    #[test]
    fn huge_utf16_file_uses_hugebuf_and_is_non_locking() {
        let path = std::env::temp_dir().join("wasabipad_test_exclusive_utf16.txt");
        std::fs::write(&path, [0xFF, 0xFE, b'a', 0]).unwrap();
        let o = open_buffer_impl(&path, 0).unwrap();
        assert!(o.buf.is_huge());
        assert_eq!(o.enc, Encoding::Utf16Le);
        assert_eq!(o.buf.line(0), "a");
        assert_shared_non_locking(&path, o);
    }

    #[test]
    fn mmap_and_ram_buffers_apply_edits_identically() {
        let mut original = (0..4100)
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        original.replace_range(
            original.match_indices('\n').nth(4095).unwrap().0 + 1
                ..original.match_indices('\n').nth(4096).unwrap().0,
            "日本語",
        );
        let path = unique_temp_path("buffer_equivalence");
        std::fs::write(&path, &original).unwrap();
        let opened = open_buffer_impl(&path, 0).unwrap();
        let Opened {
            mut buf,
            source_file,
            ..
        } = opened;
        let mut ram = TextBuffer::from_text(&original);

        let insert_at = crate::buffer::Pos {
            line: 4096,
            col: "日".len(),
        };
        let huge_end = buf.insert(insert_at, "X\nY");
        let ram_end = ram.insert(insert_at, "X\nY");
        assert_eq!(huge_end, ram_end);

        let delete_from = crate::buffer::Pos { line: 4094, col: 1 };
        let delete_to = crate::buffer::Pos { line: 4098, col: 1 };
        assert_eq!(
            buf.range_text(delete_from, delete_to),
            ram.range_text(delete_from, delete_to)
        );
        assert_eq!(
            buf.delete(delete_from, delete_to),
            ram.delete(delete_from, delete_to)
        );
        assert_eq!(buf.line_count(), ram.line_count());
        for line in 0..buf.line_count() {
            assert_eq!(buf.line(line), ram.line(line));
        }

        drop(buf);
        drop(source_file);
        std::fs::remove_file(path).unwrap();
    }

    // Feature: BOMなしUTF-16LEの指定再読込
    // Scenario: BOMなしのUTF-16LEテキストをUTF-16LE指定で開く
    // Given: ASCII文字の上位バイトに 0x00 を含むBOMなしUTF-16LEファイル
    // When: open_buffer_as(..., Encoding::Utf16Le) で読み込む
    // Then: バイナリ扱いせず編集可能なテキストとして読み込める
    #[test]
    fn open_buffer_as_utf16le_without_bom_is_not_binary() {
        let path = unique_temp_path("utf16le_no_bom");
        let bytes: Vec<u8> = "hello\n日本語"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        std::fs::write(&path, bytes).unwrap();

        let opened = open_buffer_as(&path, Encoding::Utf16Le).unwrap();
        std::fs::remove_file(&path).unwrap();

        assert!(!opened.is_binary);
        assert_eq!(opened.enc, Encoding::Utf16Le);
        assert_eq!(opened.buf.line(0), "hello");
        assert_eq!(opened.buf.line(1), "日本語");
    }

    // Feature: ファイル読込サイズ上限
    // Scenario: 上限を超えるファイルを read_locked_limit で読む
    // Given: 上限より大きいファイル
    // When: read_locked_limit を呼ぶ
    // Then: FileTooLarge エラーを返す
    #[test]
    fn read_locked_limit_rejects_oversized_files() {
        let path = unique_temp_path("read_limit");
        std::fs::write(&path, b"0123456789").unwrap();
        let file = File::open(&path).unwrap();
        let err = read_locked_limit(&file, 4, "too large").unwrap_err();
        drop(file);
        std::fs::remove_file(&path).unwrap();

        assert_eq!(err.kind(), io::ErrorKind::FileTooLarge);
    }

    // Feature: 巨大ファイル保存の連続未編集チャンク一括コピー
    // Scenario: 先頭と中間のみ編集した複数チャンク HugeBuf を元形式で保存してもバイト列が完全に一致する
    // Given: 4チャンク以上からなる CRLF UTF-8 ファイルを HugeBuf で開き、チャンク0とチャンク2を編集（チャンク1と3..末尾は連続未編集）する
    // When: begin_save_with_progress で別ファイルへ保存する
    // Then: 出力バイト列が全行を愚直に結合した期待値と1バイト単位で一致する
    #[test]
    fn huge_save_coalesces_contiguous_unedited_chunks_losslessly() {
        let src = unique_temp_path("coalesce_src");
        let dst = unique_temp_path("coalesce_dst");
        let total_lines = crate::hugebuf::CHUNK * 4 + 25;
        let mut expected: Vec<String> = (0..total_lines)
            .map(|i| format!("row-{i:06}-payload"))
            .collect();
        let raw = expected.join("\r\n");
        std::fs::write(&src, raw.as_bytes()).unwrap();

        let (huge, enc, eol) = HugeBuf::open(File::open(&src).unwrap()).unwrap();
        huge.wait_for_index().unwrap();
        assert!(huge.nchunks() >= 4);
        let mut buf = TextBuffer::from_huge(huge);

        // 先頭チャンク(0)を編集（バイト長変更）
        buf.insert(crate::buffer::Pos { line: 0, col: 0 }, "HEAD:");
        expected[0].insert_str(0, "HEAD:");
        // チャンク2の先頭行を編集（チャンク1とチャンク3..末尾が未編集ラン）
        let mid_line = crate::hugebuf::CHUNK * 2;
        buf.insert(crate::buffer::Pos { line: mid_line, col: 0 }, "MID:");
        expected[mid_line].insert_str(0, "MID:");

        let mut events = Vec::new();
        let tx = begin_save_with_progress(&dst, &buf, enc, eol, &mut |p| events.push(p)).unwrap();
        tx.commit(&dst)
            .map_err(SaveCommitError::into_error)
            .unwrap();

        let saved = std::fs::read_to_string(&dst).unwrap();
        drop(buf);
        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&dst);

        assert_eq!(saved, expected.join("\r\n"));
    }

    // Feature: 巨大ファイル保存の進捗通知
    // Scenario: SaveProgressTracker が書き出し進捗とディスク同期フェーズを順に通知する
    // Given: total が同期進捗閾値以上の SaveProgressTracker
    // When: 書き出し後に emit_syncing を呼ぶ
    // Then: SaveProgressPhase::Syncing と percent=99 が通知される
    #[test]
    fn save_progress_tracker_emits_syncing_phase_for_large_saves() {
        let mut events = Vec::new();
        {
            let mut emit = |p: DocumentSaveProgress| events.push(p);
            let mut tracker = SaveProgressTracker::new(SAVE_SYNC_PROGRESS_THRESHOLD, &mut emit);
            tracker.on_bytes(SAVE_SYNC_PROGRESS_THRESHOLD);
            tracker.emit_syncing();
        }
        assert!(events
            .last()
            .is_some_and(|p| p.phase == SaveProgressPhase::Syncing && p.percent == 99));
    }
}
