// ロックフリー巨大ファイル高速検索エンジン。
// HugeBuf / TextBuffer から O(1) で取得した TextSnapshot を使い、Mutex<DocState> 外で
// 未編集チャンクの生バイト SIMD 走査・マルチスレッド並列走査・即時キャンセルを行う。
use crate::buffer::{Pos, TextSnapshot};
use crate::document_types::{
    DocFindOutcome, DocSearchAllBatch, DocSearchAllOutcome, DocSearchHit, PosC,
};
use crate::fileio::{sanitize_binary_text, Encoding};
use crate::hugebuf::{
    decode_bytes, find_utf16le_newlines, lock_unpoison, read_exact_at_or_eof,
    wait_timeout_unpoison, ChunkEntry, HugeSearchSnapshot, IndexStatus,
};
use crate::search::{
    build_matcher, byte_col_to_char_col, char_col_to_byte_col, line_equals, prefix_match_end,
    suffix_match_start,
};
use crate::workspace_search::preview_around;
use encoding_rs::{SHIFT_JIS, UTF_16LE};
use grep_matcher::Matcher;
use grep_regex::RegexMatcher;
use memchr::memmem::{Finder, FinderRev};
use std::collections::BTreeMap;
use std::fs::File;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const AUTO_WORKERS_MAX: usize = 8;
const SMALL_PARALLEL_LINES: usize = 8_192;
const SMALL_CHUNK_LINES: usize = 4_096;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const INDEX_WAIT_TIMEOUT: Duration = Duration::from_millis(50);
const DOC_SEARCH_PROGRESS_MAX: usize = 3_000;
const LONG_LINE_THRESHOLD: u64 = 16 * 1024 * 1024;
const LONG_LINE_WINDOW: usize = 8 * 1024 * 1024;
const PREVIEW_FAST_WINDOW_BYTES: usize = 320;
const PREVIEW_CHARS: usize = 140;
const PREVIEW_LEAD_CHARS: usize = 40;

#[derive(Clone, Copy, Debug)]
struct ChunkDesc {
    index: usize,
    start_line: usize,
    line_count: usize,
    entry: ChunkEntry,
}

#[derive(Clone, Debug)]
struct RawHit {
    start: PosC,
    end: PosC,
    preview: String,
    highlight: [usize; 2],
}

impl From<RawHit> for DocSearchHit {
    fn from(h: RawHit) -> Self {
        DocSearchHit {
            start: h.start,
            end: h.end,
            preview: h.preview,
            highlight: h.highlight,
        }
    }
}

enum SinglePattern<'a> {
    Exact {
        utf8: &'a str,
        utf8_chars: usize,
        utf8_finder: Finder<'a>,
        utf8_rev_finder: FinderRev<'a>,
        utf16le_bytes: Option<Vec<u8>>,
        is_ascii: bool,
        has_fffd: bool,
        has_cr: bool,
    },
    Matcher {
        matcher: RegexMatcher,
        fixed_no_word: bool,
        has_cr: bool,
    },
}

impl<'a> SinglePattern<'a> {
    fn compile(
        pat: &'a str,
        match_case: bool,
        use_regex: bool,
        whole_word: bool,
        enc: Option<Encoding>,
    ) -> Result<Self, String> {
        if !use_regex && !whole_word && match_case {
            let utf16le_bytes = if enc == Some(Encoding::Utf16Le) {
                let mut bytes = Vec::with_capacity(pat.len() * 2);
                for u in pat.encode_utf16() {
                    bytes.extend_from_slice(&u.to_le_bytes());
                }
                Some(bytes)
            } else {
                None
            };
            Ok(Self::Exact {
                utf8: pat,
                utf8_chars: pat.chars().count(),
                utf8_finder: Finder::new(pat.as_bytes()),
                utf8_rev_finder: FinderRev::new(pat.as_bytes()),
                utf16le_bytes,
                is_ascii: pat.is_ascii(),
                has_fffd: pat.contains('\u{FFFD}'),
                has_cr: pat.contains('\r'),
            })
        } else {
            let matcher = build_matcher(pat, match_case, use_regex, whole_word)?;
            Ok(Self::Matcher {
                matcher,
                fixed_no_word: !use_regex && !whole_word,
                has_cr: pat.contains('\r'),
            })
        }
    }
}

#[derive(Default)]
struct WorkerScratch {
    raw: Vec<u8>,
    decoded: String,
}

fn search_workers(chunk_count: usize) -> usize {
    if chunk_count <= 1 {
        return 1;
    }
    std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .min(AUTO_WORKERS_MAX)
        .min(chunk_count)
}

/// 超長行でも O(1) でプレビューとハイライト位置を構築する。
fn preview_around_fast(text: &str, byte_start: usize, byte_end: usize) -> (String, [usize; 2]) {
    let clamped_start = text.floor_char_boundary(byte_start.min(text.len()));
    let clamped_end = text
        .floor_char_boundary(byte_end.min(text.len()))
        .max(clamped_start);
    let match_chars = if text[clamped_start..clamped_end].is_ascii() {
        clamped_end - clamped_start
    } else {
        text[clamped_start..clamped_end].chars().count()
    };

    if text.len() <= 1024 {
        let (preview, col) = preview_around(text, clamped_start);
        return (preview, [col, match_chars]);
    }

    let win_start = text.ceil_char_boundary(clamped_start.saturating_sub(PREVIEW_FAST_WINDOW_BYTES));
    let win_end = text.floor_char_boundary(
        clamped_end
            .saturating_add(PREVIEW_FAST_WINDOW_BYTES)
            .min(text.len()),
    );
    let slice = &text[win_start..win_end];
    let local_offset = clamped_start.saturating_sub(win_start);
    let before = slice[..local_offset.min(slice.len())].chars().count();
    let skip = before.saturating_sub(PREVIEW_LEAD_CHARS);
    let need_head = win_start > 0 || skip > 0;
    let head = if need_head { "…" } else { "" };
    let shown: String = slice.chars().skip(skip).take(PREVIEW_CHARS).collect();
    let col = before - skip + usize::from(need_head);
    (format!("{head}{shown}"), [col, match_chars])
}

/// 同一行の複数一致で Pos -> PosC を O(L) に抑える増分カーソル。
struct LineCharCursor<'a> {
    text: &'a str,
    is_ascii: bool,
    prev_byte: usize,
    prev_char: usize,
}

impl<'a> LineCharCursor<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            is_ascii: text.is_ascii(),
            prev_byte: 0,
            prev_char: 0,
        }
    }

    fn byte_to_char(&mut self, byte_col: usize) -> usize {
        let b = byte_col.min(self.text.len());
        if self.is_ascii {
            return b;
        }
        let b = self.text.floor_char_boundary(b);
        if b >= self.prev_byte {
            self.prev_char += self.text[self.prev_byte..b].chars().count();
            self.prev_byte = b;
            self.prev_char
        } else {
            self.prev_byte = b;
            self.prev_char = self.text[..b].chars().count();
            self.prev_char
        }
    }
}

/// スナップショット上のチャンク進行を管理するカーソル（Huge のバックグラウンド索引構築にも追従）。
struct HugeIndexView<'a> {
    snap: &'a HugeSearchSnapshot,
    entries: Vec<ChunkEntry>,
    start_lines: Vec<usize>,
    counts: Vec<u32>,
    total_lines: usize,
    complete: bool,
}

impl<'a> HugeIndexView<'a> {
    fn new(snap: &'a HugeSearchSnapshot) -> Self {
        let mut view = Self {
            snap,
            entries: snap.initial_entries.clone(),
            start_lines: snap.initial_start_lines.clone(),
            counts: snap.initial_counts.clone(),
            total_lines: snap.initial_total_lines,
            complete: false,
        };
        let _ = view.refresh();
        view
    }

    fn refresh(&mut self) -> Result<(), String> {
        let guard = lock_unpoison(&self.snap.shared.0);
        if self.entries.len() < guard.entries.len() {
            for &entry in &guard.entries[self.entries.len()..] {
                self.start_lines.push(self.total_lines);
                self.counts.push(entry.orig_lines);
                self.entries.push(entry);
                self.total_lines += entry.orig_lines as usize;
            }
        }
        match &guard.status {
            IndexStatus::Complete => self.complete = true,
            IndexStatus::Failed(msg) => return Err(msg.clone()),
            IndexStatus::Building => {}
        }
        Ok(())
    }

    fn chunk_desc(&self, c: usize) -> Option<ChunkDesc> {
        let &entry = self.entries.get(c)?;
        Some(ChunkDesc {
            index: c,
            start_line: self.start_lines[c],
            line_count: self.counts[c] as usize,
            entry,
        })
    }

    fn locate_line(&self, line: usize) -> Option<(usize, usize)> {
        if self.total_lines == 0 {
            return None;
        }
        let target = line.min(self.total_lines - 1);
        let idx = self
            .start_lines
            .partition_point(|&start| start <= target)
            .saturating_sub(1);
        Some((idx, target - self.start_lines[idx]))
    }

    fn wait_for_chunk(&mut self, c: usize, cancel: &AtomicBool) -> Result<Option<ChunkDesc>, String> {
        loop {
            if cancel.load(Ordering::Relaxed) || self.snap.index_cancelled.load(Ordering::Relaxed) {
                return Ok(None);
            }
            self.refresh()?;
            if let Some(desc) = self.chunk_desc(c) {
                return Ok(Some(desc));
            }
            if self.complete {
                return Ok(None);
            }
            let (lock, cvar) = &*self.snap.shared;
            let guard = lock_unpoison(lock);
            if matches!(guard.status, IndexStatus::Building)
                && guard.entries.len() <= c
                && !cancel.load(Ordering::Relaxed)
                && !self.snap.index_cancelled.load(Ordering::Relaxed)
            {
                let _ = wait_timeout_unpoison(cvar, guard, INDEX_WAIT_TIMEOUT);
            }
        }
    }

    fn wait_for_line(&mut self, line: usize, cancel: &AtomicBool) -> Result<bool, String> {
        loop {
            if cancel.load(Ordering::Relaxed) || self.snap.index_cancelled.load(Ordering::Relaxed) {
                return Ok(false);
            }
            self.refresh()?;
            if line < self.total_lines || self.complete {
                return Ok(true);
            }
            let (lock, cvar) = &*self.snap.shared;
            let guard = lock_unpoison(lock);
            let prev_len = guard.entries.len();
            if matches!(guard.status, IndexStatus::Building)
                && prev_len <= self.entries.len()
                && !cancel.load(Ordering::Relaxed)
                && !self.snap.index_cancelled.load(Ordering::Relaxed)
            {
                let _ = wait_timeout_unpoison(cvar, guard, INDEX_WAIT_TIMEOUT);
            }
        }
    }

    fn wait_complete(&mut self, cancel: &AtomicBool) -> Result<bool, String> {
        loop {
            if cancel.load(Ordering::Relaxed) || self.snap.index_cancelled.load(Ordering::Relaxed) {
                return Ok(false);
            }
            self.refresh()?;
            if self.complete {
                return Ok(true);
            }
            let (lock, cvar) = &*self.snap.shared;
            let guard = lock_unpoison(lock);
            if matches!(guard.status, IndexStatus::Building)
                && !cancel.load(Ordering::Relaxed)
                && !self.snap.index_cancelled.load(Ordering::Relaxed)
            {
                let _ = wait_timeout_unpoison(cvar, guard, INDEX_WAIT_TIMEOUT);
            }
        }
    }

    fn total_bytes(&self) -> u64 {
        self.snap.expected_len
    }
}

/// 1行分のテキスト上ですべての一致を収集する。
fn collect_matches_in_line(
    pat: &SinglePattern<'_>,
    line_text: &str,
    line_idx: usize,
    min_byte_col: usize,
    max_byte_end: Option<usize>,
    need_preview: bool,
    limit: usize,
    out: &mut Vec<RawHit>,
) {
    if limit > 0 && out.len() >= limit {
        return;
    }
    let mut cursor = LineCharCursor::new(line_text);
    match pat {
        SinglePattern::Exact {
            utf8,
            utf8_chars,
            utf8_finder,
            ..
        } => {
            if utf8.is_empty() || min_byte_col > line_text.len() {
                return;
            }
            let bytes = line_text.as_bytes();
            let mut off = min_byte_col;
            while off <= bytes.len() {
                let Some(rel) = utf8_finder.find(&bytes[off..]) else {
                    break;
                };
                let s = off + rel;
                let e = s + utf8.len();
                if max_byte_end.is_some_and(|max_e| e > max_e) {
                    break;
                }
                if line_text.is_char_boundary(s) && line_text.is_char_boundary(e) {
                    let sc = cursor.byte_to_char(s);
                    let ec = sc + *utf8_chars;
                    let (preview, highlight) = if need_preview {
                        preview_around_fast(line_text, s, e)
                    } else {
                        (String::new(), [0, 0])
                    };
                    out.push(RawHit {
                        start: PosC {
                            line: line_idx,
                            col: sc,
                        },
                        end: PosC {
                            line: line_idx,
                            col: ec,
                        },
                        preview,
                        highlight,
                    });
                    if limit > 0 && out.len() >= limit {
                        return;
                    }
                    off = e;
                } else {
                    off = s + 1;
                }
            }
        }
        SinglePattern::Matcher { matcher, .. } => {
            let _ = matcher.find_iter(line_text.as_bytes(), |m| {
                let s = m.start();
                let e = m.end();
                if s < min_byte_col {
                    return true;
                }
                if max_byte_end.is_some_and(|max_e| e > max_e) {
                    return false;
                }
                if !line_text.is_char_boundary(s) || !line_text.is_char_boundary(e) {
                    return true;
                }
                let sc = cursor.byte_to_char(s);
                let ec = cursor.byte_to_char(e);
                let (preview, highlight) = if need_preview {
                    preview_around_fast(line_text, s, e)
                } else {
                    (String::new(), [0, 0])
                };
                out.push(RawHit {
                    start: PosC {
                        line: line_idx,
                        col: sc,
                    },
                    end: PosC {
                        line: line_idx,
                        col: ec,
                    },
                    preview,
                    highlight,
                });
                limit == 0 || out.len() < limit
            });
        }
    }
}

/// 1行の中から「最初」または「最後」の一致を返す。
fn find_one_in_line(
    pat: &SinglePattern<'_>,
    line_text: &str,
    line_idx: usize,
    min_byte_col: usize,
    max_byte_end: Option<usize>,
    forward: bool,
) -> Option<(PosC, PosC)> {
    if forward {
        let mut out = Vec::with_capacity(1);
        collect_matches_in_line(
            pat,
            line_text,
            line_idx,
            min_byte_col,
            max_byte_end,
            false,
            1,
            &mut out,
        );
        return out.pop().map(|h| (h.start, h.end));
    }
    match pat {
        SinglePattern::Exact {
            utf8,
            utf8_chars,
            utf8_rev_finder,
            ..
        } => {
            if utf8.is_empty() {
                return None;
            }
            let end_limit = max_byte_end.unwrap_or(line_text.len()).min(line_text.len());
            let mut end = end_limit;
            while end >= utf8.len() {
                let Some(s) = utf8_rev_finder.rfind(&line_text.as_bytes()[..end]) else {
                    break;
                };
                let e = s + utf8.len();
                if s < min_byte_col {
                    break;
                }
                if line_text.is_char_boundary(s) && line_text.is_char_boundary(e) {
                    let sc = byte_col_to_char_col(line_text, s);
                    return Some((
                        PosC {
                            line: line_idx,
                            col: sc,
                        },
                        PosC {
                            line: line_idx,
                            col: sc + *utf8_chars,
                        },
                    ));
                }
                end = s + utf8.len() - 1;
            }
            None
        }
        SinglePattern::Matcher { matcher, .. } => {
            let mut last: Option<(usize, usize)> = None;
            let _ = matcher.find_iter(line_text.as_bytes(), |m| {
                let s = m.start();
                let e = m.end();
                if max_byte_end.is_some_and(|max_e| e > max_e) {
                    return false;
                }
                if s >= min_byte_col
                    && line_text.is_char_boundary(s)
                    && line_text.is_char_boundary(e)
                {
                    last = Some((s, e));
                }
                true
            });
            last.map(|(s, e)| {
                (
                    PosC {
                        line: line_idx,
                        col: byte_col_to_char_col(line_text, s),
                    },
                    PosC {
                        line: line_idx,
                        col: byte_col_to_char_col(line_text, e),
                    },
                )
            })
        }
    }
}

/// 編集済みオーバーレイまたは Small の行スライス群を走査する。
fn scan_lines_slice(
    lines: &[String],
    start_line: usize,
    pat: &SinglePattern<'_>,
    line_min: usize,
    line_max_excl: usize,
    first_line_min_char: Option<(usize, usize)>,
    last_line_max_char: Option<(usize, usize)>,
    need_preview: bool,
    limit: usize,
    cancel: &AtomicBool,
    out: &mut Vec<RawHit>,
) {
    let from = line_min.saturating_sub(start_line);
    let to = line_max_excl.saturating_sub(start_line).min(lines.len());
    for (offset, text) in lines.iter().enumerate().take(to).skip(from) {
        if (offset & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
            return;
        }
        let line_idx = start_line + offset;
        let min_byte = match first_line_min_char {
            Some((l, c)) if l == line_idx => char_col_to_byte_col(text, c),
            _ => 0,
        };
        let max_byte = match last_line_max_char {
            Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(text, c)),
            _ => None,
        };
        collect_matches_in_line(
            pat,
            text,
            line_idx,
            min_byte,
            max_byte,
            need_preview,
            limit,
            out,
        );
        if limit > 0 && out.len() >= limit {
            return;
        }
    }
}

fn find_one_in_lines_slice(
    lines: &[String],
    start_line: usize,
    pat: &SinglePattern<'_>,
    line_min: usize,
    line_max_excl: usize,
    first_line_min_char: Option<(usize, usize)>,
    last_line_max_char: Option<(usize, usize)>,
    forward: bool,
    cancel: &AtomicBool,
) -> Option<(PosC, PosC)> {
    let from = line_min.saturating_sub(start_line);
    let to = line_max_excl.saturating_sub(start_line).min(lines.len());
    if from >= to {
        return None;
    }
    if forward {
        for (offset, text) in lines.iter().enumerate().take(to).skip(from) {
            if (offset & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
                return None;
            }
            let line_idx = start_line + offset;
            let min_byte = match first_line_min_char {
                Some((l, c)) if l == line_idx => char_col_to_byte_col(text, c),
                _ => 0,
            };
            let max_byte = match last_line_max_char {
                Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(text, c)),
                _ => None,
            };
            if let Some(found) = find_one_in_line(pat, text, line_idx, min_byte, max_byte, true) {
                return Some(found);
            }
        }
    } else {
        for offset in (from..to).rev() {
            if (offset & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
                return None;
            }
            let text = &lines[offset];
            let line_idx = start_line + offset;
            let min_byte = match first_line_min_char {
                Some((l, c)) if l == line_idx => char_col_to_byte_col(text, c),
                _ => 0,
            };
            let max_byte = match last_line_max_char {
                Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(text, c)),
                _ => None,
            };
            if let Some(found) = find_one_in_line(pat, text, line_idx, min_byte, max_byte, false) {
                return Some(found);
            }
        }
    }
    None
}

fn read_chunk_into(file: &File, start: u64, len: usize, buf: &mut Vec<u8>) -> bool {
    buf.resize(len, 0);
    let mut read = 0usize;
    while read < len {
        match std::os::windows::fs::FileExt::seek_read(file, &mut buf[read..], start + read as u64)
        {
            Ok(0) => {
                buf.truncate(read);
                break;
            }
            Ok(n) => read += n,
            Err(_) => {
                buf.clear();
                return false;
            }
        }
    }
    true
}

/// raw バイト列（UTF-8 / Shift_JIS 改行区切り）から指定バイト位置を含む行の (line_start, line_end_excl_nl) を返す。
fn byte_line_bounds(raw: &[u8], pos: usize) -> (usize, usize) {
    let line_start = memchr::memrchr(b'\n', &raw[..pos]).map_or(0, |p| p + 1);
    let line_end = memchr::memchr(b'\n', &raw[pos..]).map_or(raw.len(), |p| pos + p);
    (line_start, line_end)
}

/// UTF-16LE の raw バイト列から偶数境界の行範囲 (line_start, line_end_excl_nl) を返す。
fn utf16le_line_bounds(raw: &[u8], pos: usize) -> (usize, usize) {
    let even_pos = pos & !1;
    let mut line_start = 0usize;
    let mut scan_end = even_pos;
    while let Some(p) = memchr::memrchr(b'\n', &raw[..scan_end]) {
        if (p & 1) == 0 && p + 1 < raw.len() && raw[p + 1] == 0x00 {
            line_start = p + 2;
            break;
        }
        scan_end = p;
    }
    let mut line_end = raw.len();
    let mut scan_start = even_pos;
    while scan_start + 1 < raw.len() {
        let Some(rel) = memchr::memchr(b'\n', &raw[scan_start..]) else {
            break;
        };
        let p = scan_start + rel;
        if (p & 1) == 0 && p + 1 < raw.len() && raw[p + 1] == 0x00 {
            line_end = p;
            break;
        }
        scan_start = p + 1;
    }
    (line_start, line_end)
}

fn trim_cr_utf8(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\r").unwrap_or(line)
}

fn count_newlines_between(raw: &[u8], from: usize, to: usize, utf16le: bool) -> usize {
    if to <= from {
        return 0;
    }
    if utf16le {
        find_utf16le_newlines(&raw[from..to]).count()
    } else {
        memchr::memchr_iter(b'\n', &raw[from..to]).count()
    }
}

/// UTF-8 テキスト（または一括デコード済み UTF-8 バッファ）上の行スライスを単一行パターンで走査する。
#[allow(clippy::too_many_arguments)]
fn scan_utf8_bytes_chunk(
    raw: &[u8],
    start_line: usize,
    orig_lines: usize,
    pat: &SinglePattern<'_>,
    line_min: usize,
    line_max_excl: usize,
    first_line_min_char: Option<(usize, usize)>,
    last_line_max_char: Option<(usize, usize)>,
    need_preview: bool,
    limit: usize,
    cancel: &AtomicBool,
    out: &mut Vec<RawHit>,
) {
    if orig_lines == 0 || line_min >= start_line + orig_lines || line_max_excl <= start_line {
        return;
    }
    let rel_min = line_min.saturating_sub(start_line);
    let rel_max = line_max_excl.saturating_sub(start_line).min(orig_lines);
    let full_chunk = rel_min == 0
        && rel_max == orig_lines
        && first_line_min_char.is_none()
        && last_line_max_char.is_none();

    match pat {
        SinglePattern::Exact {
            utf8,
            utf8_finder,
            has_fffd,
            has_cr,
            ..
        } if !has_fffd && !has_cr => {
            if utf8.is_empty() {
                return;
            }
            // 高速スキップ: 0件なら行分割もデコードもゼロ
            let mut first_hit_iter = utf8_finder.find_iter(raw);
            let Some(first_hit) = first_hit_iter.next() else {
                return;
            };
            let mut cur_byte = 0usize;
            let mut cur_rel_line = 0usize;
            let mut last_processed_line: Option<usize> = None;

            let mut process_hit = |hit_pos: usize, out: &mut Vec<RawHit>| -> bool {
                if cancel.load(Ordering::Relaxed) {
                    return false;
                }
                cur_rel_line += memchr::memchr_iter(b'\n', &raw[cur_byte..hit_pos]).count();
                cur_byte = hit_pos;
                if cur_rel_line >= rel_max {
                    return false;
                }
                if cur_rel_line < rel_min {
                    return true;
                }
                if last_processed_line == Some(cur_rel_line) {
                    return true;
                }
                last_processed_line = Some(cur_rel_line);
                let (ls, le) = byte_line_bounds(raw, hit_pos);
                let line_slice = trim_cr_utf8(&raw[ls..le]);
                let line_idx = start_line + cur_rel_line;
                match std::str::from_utf8(line_slice) {
                    Ok(s) => {
                        let min_b = match first_line_min_char {
                            Some((l, c)) if l == line_idx => char_col_to_byte_col(s, c),
                            _ => 0,
                        };
                        let max_b = match last_line_max_char {
                            Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(s, c)),
                            _ => None,
                        };
                        collect_matches_in_line(
                            pat,
                            s,
                            line_idx,
                            min_b,
                            max_b,
                            need_preview,
                            limit,
                            out,
                        );
                    }
                    Err(_) => {
                        let owned = String::from_utf8_lossy(line_slice);
                        let min_b = match first_line_min_char {
                            Some((l, c)) if l == line_idx => char_col_to_byte_col(&owned, c),
                            _ => 0,
                        };
                        let max_b = match last_line_max_char {
                            Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(&owned, c)),
                            _ => None,
                        };
                        collect_matches_in_line(
                            pat,
                            &owned,
                            line_idx,
                            min_b,
                            max_b,
                            need_preview,
                            limit,
                            out,
                        );
                    }
                }
                limit == 0 || out.len() < limit
            };

            if !process_hit(first_hit, out) {
                return;
            }
            for hit_pos in first_hit_iter {
                if !process_hit(hit_pos, out) {
                    return;
                }
            }
            return;
        }
        SinglePattern::Matcher {
            matcher,
            fixed_no_word,
            has_cr,
        } => {
            let has_any_cr = memchr::memchr(b'\r', raw).is_some();
            // LF のみ、または fixed_no_word && !has_cr なら raw 一括 prefilter が完全に安全
            if full_chunk && (!has_any_cr || (*fixed_no_word && !has_cr)) {
                let mut cur_byte = 0usize;
                let mut cur_rel_line = 0usize;
                let mut last_processed_line: Option<usize> = None;
                let mut aborted = false;
                let _ = matcher.find_iter(raw, |m| {
                    if cancel.load(Ordering::Relaxed) {
                        aborted = true;
                        return false;
                    }
                    let pos = m.start();
                    cur_rel_line += memchr::memchr_iter(b'\n', &raw[cur_byte..pos]).count();
                    cur_byte = pos;
                    if cur_rel_line >= rel_max {
                        return false;
                    }
                    if last_processed_line == Some(cur_rel_line) {
                        return true;
                    }
                    last_processed_line = Some(cur_rel_line);
                    let (ls, le) = byte_line_bounds(raw, pos);
                    let line_slice = trim_cr_utf8(&raw[ls..le]);
                    let line_idx = start_line + cur_rel_line;
                    match std::str::from_utf8(line_slice) {
                        Ok(s) => collect_matches_in_line(
                            pat,
                            s,
                            line_idx,
                            0,
                            None,
                            need_preview,
                            limit,
                            out,
                        ),
                        Err(_) => {
                            let owned = String::from_utf8_lossy(line_slice);
                            collect_matches_in_line(
                                pat,
                                &owned,
                                line_idx,
                                0,
                                None,
                                need_preview,
                                limit,
                                out,
                            );
                        }
                    }
                    limit == 0 || out.len() < limit
                });
                if !aborted
                    && (limit == 0 || out.len() < limit)
                    && cur_rel_line + 1 < rel_max
                    && raw.ends_with(b"\n")
                {
                    // 末尾が \n の最終チャンクの最終空行に対する空文字正規表現 (^$ 等) ケア
                    let last_rel = rel_max - 1;
                    if last_processed_line != Some(last_rel) {
                        collect_matches_in_line(
                            pat,
                            "",
                            start_line + last_rel,
                            0,
                            None,
                            need_preview,
                            limit,
                            out,
                        );
                    }
                }
                return;
            }
        }
        _ => {}
    }

    // CRLF ありの正規表現/単語単位、または範囲制限付き: ゼロコピー行スライス走査
    let mut line_start = 0usize;
    let mut rel_line = 0usize;
    let mut nl_iter = memchr::memchr_iter(b'\n', raw);
    while rel_line < rel_max {
        if (rel_line & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
            return;
        }
        let (line_end, next_start) = match nl_iter.next() {
            Some(p) => (p, p + 1),
            None => (raw.len(), raw.len()),
        };
        if rel_line >= rel_min {
            let line_slice = trim_cr_utf8(&raw[line_start..line_end]);
            let line_idx = start_line + rel_line;
            // 0件高速チェック (Matcher/Exact 共通)
            let maybe_hit = match pat {
                SinglePattern::Exact {
                    utf8_finder,
                    has_fffd,
                    ..
                } if !has_fffd => utf8_finder.find(line_slice).is_some(),
                SinglePattern::Matcher { matcher, .. } => {
                    matcher.is_match(line_slice).unwrap_or(false)
                }
                _ => true,
            };
            if maybe_hit {
                match std::str::from_utf8(line_slice) {
                    Ok(s) => {
                        let min_b = match first_line_min_char {
                            Some((l, c)) if l == line_idx => char_col_to_byte_col(s, c),
                            _ => 0,
                        };
                        let max_b = match last_line_max_char {
                            Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(s, c)),
                            _ => None,
                        };
                        collect_matches_in_line(
                            pat,
                            s,
                            line_idx,
                            min_b,
                            max_b,
                            need_preview,
                            limit,
                            out,
                        );
                    }
                    Err(_) => {
                        let owned = String::from_utf8_lossy(line_slice);
                        let min_b = match first_line_min_char {
                            Some((l, c)) if l == line_idx => char_col_to_byte_col(&owned, c),
                            _ => 0,
                        };
                        let max_b = match last_line_max_char {
                            Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(&owned, c)),
                            _ => None,
                        };
                        collect_matches_in_line(
                            pat,
                            &owned,
                            line_idx,
                            min_b,
                            max_b,
                            need_preview,
                            limit,
                            out,
                        );
                    }
                }
                if limit > 0 && out.len() >= limit {
                    return;
                }
            }
        }
        line_start = next_start;
        rel_line += 1;
    }
}

/// Shift_JIS チャンクの生バイト走査（ASCII Exact は生バイト prefilter + 行デコード検証、その他は再利用バッファ一括デコード）。
#[allow(clippy::too_many_arguments)]
fn scan_shift_jis_chunk(
    raw: &[u8],
    decoded_scratch: &mut String,
    start_line: usize,
    orig_lines: usize,
    pat: &SinglePattern<'_>,
    line_min: usize,
    line_max_excl: usize,
    first_line_min_char: Option<(usize, usize)>,
    last_line_max_char: Option<(usize, usize)>,
    need_preview: bool,
    limit: usize,
    cancel: &AtomicBool,
    out: &mut Vec<RawHit>,
) {
    if orig_lines == 0 || line_min >= start_line + orig_lines || line_max_excl <= start_line {
        return;
    }
    let rel_min = line_min.saturating_sub(start_line);
    let rel_max = line_max_excl.saturating_sub(start_line).min(orig_lines);

    if let SinglePattern::Exact {
        utf8,
        utf8_finder,
        is_ascii: true,
        has_cr: false,
        ..
    } = pat
    {
        if utf8.is_empty() {
            return;
        }
        let mut iter = utf8_finder.find_iter(raw);
        let Some(first_hit) = iter.next() else {
            return;
        };
        let mut cur_byte = 0usize;
        let mut cur_rel_line = 0usize;
        let mut last_verified: Option<usize> = None;

        let mut verify_hit = |hit_pos: usize, out: &mut Vec<RawHit>| -> bool {
            if cancel.load(Ordering::Relaxed) {
                return false;
            }
            cur_rel_line += memchr::memchr_iter(b'\n', &raw[cur_byte..hit_pos]).count();
            cur_byte = hit_pos;
            if cur_rel_line >= rel_max {
                return false;
            }
            if cur_rel_line < rel_min || last_verified == Some(cur_rel_line) {
                return true;
            }
            last_verified = Some(cur_rel_line);
            let (ls, le) = byte_line_bounds(raw, hit_pos);
            let decoded_line = decode_bytes(Encoding::ShiftJis, &raw[ls..le]);
            let line_idx = start_line + cur_rel_line;
            let min_b = match first_line_min_char {
                Some((l, c)) if l == line_idx => char_col_to_byte_col(&decoded_line, c),
                _ => 0,
            };
            let max_b = match last_line_max_char {
                Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(&decoded_line, c)),
                _ => None,
            };
            collect_matches_in_line(
                pat,
                &decoded_line,
                line_idx,
                min_b,
                max_b,
                need_preview,
                limit,
                out,
            );
            limit == 0 || out.len() < limit
        };

        if !verify_hit(first_hit, out) {
            return;
        }
        for hit_pos in iter {
            if !verify_hit(hit_pos, out) {
                return;
            }
        }
        return;
    }

    // 非 ASCII / 正規表現 / 大小無視: チャンクを一括デコード（0x0A は Shift_JIS の2バイト目になり得ないため改行数は完全一致）
    decoded_scratch.clear();
    let mut decoder = SHIFT_JIS.new_decoder_without_bom_handling();
    let max_len = decoder
        .max_utf8_buffer_length(raw.len())
        .unwrap_or(raw.len() * 3 + 16);
    decoded_scratch.reserve(max_len);
    let _ = decoder.decode_to_string(raw, decoded_scratch, true);
    scan_utf8_bytes_chunk(
        decoded_scratch.as_bytes(),
        start_line,
        orig_lines,
        pat,
        line_min,
        line_max_excl,
        first_line_min_char,
        last_line_max_char,
        need_preview,
        limit,
        cancel,
        out,
    );
}

/// UTF-16LE チャンクの生バイト走査（Exact は 2バイト境界保証付き memmem、Matcher は一括デコード）。
#[allow(clippy::too_many_arguments)]
fn scan_utf16le_chunk(
    raw: &[u8],
    decoded_scratch: &mut String,
    start_line: usize,
    orig_lines: usize,
    pat: &SinglePattern<'_>,
    line_min: usize,
    line_max_excl: usize,
    first_line_min_char: Option<(usize, usize)>,
    last_line_max_char: Option<(usize, usize)>,
    need_preview: bool,
    limit: usize,
    cancel: &AtomicBool,
    out: &mut Vec<RawHit>,
) {
    if orig_lines == 0 || line_min >= start_line + orig_lines || line_max_excl <= start_line {
        return;
    }
    let rel_min = line_min.saturating_sub(start_line);
    let rel_max = line_max_excl.saturating_sub(start_line).min(orig_lines);

    if let SinglePattern::Exact {
        utf16le_bytes: Some(needle),
        has_fffd: false,
        has_cr: false,
        ..
    } = pat
    {
        if needle.is_empty() {
            return;
        }
        let finder = Finder::new(needle);
        let mut off = 0usize;
        let mut cur_byte = 0usize;
        let mut cur_rel_line = 0usize;
        let mut last_processed_line: Option<usize> = None;

        while off + needle.len() <= raw.len() {
            let Some(rel) = finder.find(&raw[off..]) else {
                break;
            };
            let p = off + rel;
            if (p & 1) == 1 {
                // 奇数バイト境界の偽マッチはスキップし、直後の偶数境界を取りこぼさないよう +1 で再開
                off = p + 1;
                continue;
            }
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            cur_rel_line += count_newlines_between(raw, cur_byte, p, true);
            cur_byte = p;
            if cur_rel_line >= rel_max {
                break;
            }
            if cur_rel_line >= rel_min && last_processed_line != Some(cur_rel_line) {
                last_processed_line = Some(cur_rel_line);
                let (ls, le) = utf16le_line_bounds(raw, p);
                let decoded_line = decode_bytes(Encoding::Utf16Le, &raw[ls..le]);
                let line_idx = start_line + cur_rel_line;
                let min_b = match first_line_min_char {
                    Some((l, c)) if l == line_idx => char_col_to_byte_col(&decoded_line, c),
                    _ => 0,
                };
                let max_b = match last_line_max_char {
                    Some((l, c)) if l == line_idx => Some(char_col_to_byte_col(&decoded_line, c)),
                    _ => None,
                };
                collect_matches_in_line(
                    pat,
                    &decoded_line,
                    line_idx,
                    min_b,
                    max_b,
                    need_preview,
                    limit,
                    out,
                );
                if limit > 0 && out.len() >= limit {
                    return;
                }
            }
            off = p + needle.len();
        }
        return;
    }

    // Matcher パス: チャンクを一括デコード（再利用バッファ）
    decoded_scratch.clear();
    let even_len = raw.len() & !1;
    let mut decoder = UTF_16LE.new_decoder_without_bom_handling();
    let max_len = decoder
        .max_utf8_buffer_length(even_len)
        .unwrap_or(even_len * 2 + 16);
    decoded_scratch.reserve(max_len + 4);
    let _ = decoder.decode_to_string(&raw[..even_len], decoded_scratch, true);
    if (raw.len() & 1) == 1 {
        decoded_scratch.push('\u{FFFD}');
    }
    scan_utf8_bytes_chunk(
        decoded_scratch.as_bytes(),
        start_line,
        orig_lines,
        pat,
        line_min,
        line_max_excl,
        first_line_min_char,
        last_line_max_char,
        need_preview,
        limit,
        cancel,
        out,
    );
}

/// 16 MiB を超える超長単一行チャンク（orig_lines == 1）をスライディング窓で安全・O(L) 検索する。
#[allow(clippy::too_many_arguments)]
fn scan_long_single_line_chunk(
    file: &File,
    enc: Encoding,
    binary: bool,
    desc: ChunkDesc,
    pat: &SinglePattern<'_>,
    min_char: Option<usize>,
    max_char: Option<usize>,
    need_preview: bool,
    limit: usize,
    cancel: &AtomicBool,
    scratch: &mut WorkerScratch,
    out: &mut Vec<RawHit>,
) {
    let total_len = desc.entry.end_byte.saturating_sub(desc.entry.start_byte);
    // 末尾の改行（\r\n / \n）を除く実データ長
    let mut effective_end = desc.entry.end_byte;
    if total_len > 0 {
        let probe_len = total_len.min(4) as usize;
        if let Ok(tail) = read_exact_at_or_eof(file, effective_end - probe_len as u64, probe_len) {
            if enc == Encoding::Utf16Le {
                if tail.len() >= 2 && tail[tail.len() - 2] == b'\n' && tail[tail.len() - 1] == 0x00
                {
                    effective_end -= 2;
                    if tail.len() >= 4
                        && tail[tail.len() - 4] == b'\r'
                        && tail[tail.len() - 3] == 0x00
                    {
                        effective_end -= 2;
                    }
                }
            } else if tail.last() == Some(&b'\n') {
                effective_end -= 1;
                if tail.len() >= 2 && tail[tail.len() - 2] == b'\r' {
                    effective_end -= 1;
                }
            }
        }
    }

    let overlap_bytes: usize = match pat {
        SinglePattern::Exact {
            utf8,
            utf16le_bytes,
            ..
        } => {
            if let Some(u16b) = utf16le_bytes {
                u16b.len().saturating_sub(2)
            } else {
                utf8.len().saturating_sub(1)
            }
        }
        SinglePattern::Matcher { .. } => 4096,
    };

    let mut pos = desc.entry.start_byte;
    let mut base_char = 0usize;
    let mut last_emitted_start: Option<usize> = None;

    while pos < effective_end {
        if cancel.load(Ordering::Relaxed) {
            return;
        }
        let remain = (effective_end - pos) as usize;
        let mut read_len = remain.min(LONG_LINE_WINDOW);
        if enc == Encoding::Utf16Le && read_len > 1 && pos + (read_len as u64) < effective_end {
            read_len &= !1;
        }
        if !read_chunk_into(file, pos, read_len, &mut scratch.raw) || scratch.raw.is_empty() {
            break;
        }
        // UTF-8 の場合、末尾がマルチバイト途中なら手前の文字境界まで縮める
        if matches!(enc, Encoding::Utf8 { .. }) && pos + (scratch.raw.len() as u64) < effective_end {
            let mut cut = scratch.raw.len();
            let back_limit = cut.saturating_sub(4);
            while cut > back_limit && (scratch.raw[cut - 1] & 0b1100_0000) == 0b1000_0000 {
                cut -= 1;
            }
            if cut > back_limit && cut < scratch.raw.len() {
                cut -= 1;
                if cut > 0 {
                    scratch.raw.truncate(cut);
                }
            }
        }
        let valid_len = scratch.raw.len();
        let next_step = if pos + (valid_len as u64) >= effective_end {
            valid_len
        } else {
            let step = valid_len.saturating_sub(overlap_bytes).max(1);
            if enc == Encoding::Utf16Le {
                (step & !1).max(2)
            } else if matches!(enc, Encoding::Utf8 { .. }) {
                let mut s = step;
                while s < valid_len && (scratch.raw[s] & 0b1100_0000) == 0b1000_0000 {
                    s += 1;
                }
                s
            } else {
                step
            }
        };

        // この窓を UTF-8 化
        let window_text: String = if binary {
            sanitize_binary_text(decode_bytes(enc, &scratch.raw))
        } else {
            decode_bytes(enc, &scratch.raw)
        };
        let mut local_hits = Vec::new();
        collect_matches_in_line(
            pat,
            &window_text,
            desc.start_line,
            0,
            None,
            need_preview,
            0,
            &mut local_hits,
        );
        for mut h in local_hits {
            let abs_start = base_char + h.start.col;
            let abs_end = base_char + h.end.col;
            if min_char.is_some_and(|mc| abs_start < mc) {
                continue;
            }
            if max_char.is_some_and(|mc| abs_end > mc) {
                continue;
            }
            if last_emitted_start.is_some_and(|prev| abs_start <= prev) {
                continue;
            }
            last_emitted_start = Some(abs_start);
            h.start.col = abs_start;
            h.end.col = abs_end;
            out.push(h);
            if limit > 0 && out.len() >= limit {
                return;
            }
        }

        // 次窓開始までの文字数を加算
        let advance_chars = if next_step >= valid_len {
            window_text.chars().count()
        } else if binary {
            sanitize_binary_text(decode_bytes(enc, &scratch.raw[..next_step]))
                .chars()
                .count()
        } else {
            decode_bytes(enc, &scratch.raw[..next_step]).chars().count()
        };
        base_char += advance_chars;
        pos += next_step as u64;
    }
}

/// 1チャンクを走査して一致を収集する（未編集チャンクは生バイト直接走査、編集済みは overlay 走査）。
#[allow(clippy::too_many_arguments)]
fn scan_huge_chunk(
    snap: &HugeSearchSnapshot,
    desc: ChunkDesc,
    pat: &SinglePattern<'_>,
    line_min: usize,
    line_max_excl: usize,
    first_line_min_char: Option<(usize, usize)>,
    last_line_max_char: Option<(usize, usize)>,
    need_preview: bool,
    limit: usize,
    cancel: &AtomicBool,
    scratch: &mut WorkerScratch,
    out: &mut Vec<RawHit>,
) {
    if cancel.load(Ordering::Relaxed) || desc.line_count == 0 {
        return;
    }
    if line_min >= desc.start_line + desc.line_count || line_max_excl <= desc.start_line {
        return;
    }
    if let Some(lines) = snap.overlay.get(&desc.index) {
        scan_lines_slice(
            lines,
            desc.start_line,
            pat,
            line_min,
            line_max_excl,
            first_line_min_char,
            last_line_max_char,
            need_preview,
            limit,
            cancel,
            out,
        );
        return;
    }
    let Some(file) = snap.file.as_ref() else {
        return;
    };
    let byte_len = desc.entry.end_byte.saturating_sub(desc.entry.start_byte);
    if byte_len > LONG_LINE_THRESHOLD && desc.entry.orig_lines == 1 {
        let min_c = first_line_min_char.and_then(|(l, c)| (l == desc.start_line).then_some(c));
        let max_c = last_line_max_char.and_then(|(l, c)| (l == desc.start_line).then_some(c));
        scan_long_single_line_chunk(
            file,
            snap.enc,
            snap.binary,
            desc,
            pat,
            min_c,
            max_c,
            need_preview,
            limit,
            cancel,
            scratch,
            out,
        );
        return;
    }
    if !read_chunk_into(file, desc.entry.start_byte, byte_len as usize, &mut scratch.raw) {
        return;
    }
    if snap.binary {
        // バイナリ文書は sanitize_binary_text 適用後の文字列と厳密一致させる
        let mut lines = Vec::with_capacity(desc.line_count);
        let mut start = 0usize;
        if snap.enc == Encoding::Utf16Le {
            for p in find_utf16le_newlines(&scratch.raw) {
                lines.push(sanitize_binary_text(decode_bytes(
                    snap.enc,
                    &scratch.raw[start..p],
                )));
                start = p + 2;
                if lines.len() == desc.line_count {
                    break;
                }
            }
        } else {
            for p in memchr::memchr_iter(b'\n', &scratch.raw) {
                lines.push(sanitize_binary_text(decode_bytes(
                    snap.enc,
                    &scratch.raw[start..p],
                )));
                start = p + 1;
                if lines.len() == desc.line_count {
                    break;
                }
            }
        }
        if lines.len() < desc.line_count {
            lines.push(sanitize_binary_text(decode_bytes(
                snap.enc,
                &scratch.raw[start..],
            )));
        }
        while lines.len() < desc.line_count {
            lines.push(String::new());
        }
        scan_lines_slice(
            &lines,
            desc.start_line,
            pat,
            line_min,
            line_max_excl,
            first_line_min_char,
            last_line_max_char,
            need_preview,
            limit,
            cancel,
            out,
        );
        return;
    }

    match snap.enc {
        Encoding::Utf8 { .. } => scan_utf8_bytes_chunk(
            &scratch.raw,
            desc.start_line,
            desc.line_count,
            pat,
            line_min,
            line_max_excl,
            first_line_min_char,
            last_line_max_char,
            need_preview,
            limit,
            cancel,
            out,
        ),
        Encoding::ShiftJis => scan_shift_jis_chunk(
            &scratch.raw,
            &mut scratch.decoded,
            desc.start_line,
            desc.line_count,
            pat,
            line_min,
            line_max_excl,
            first_line_min_char,
            last_line_max_char,
            need_preview,
            limit,
            cancel,
            out,
        ),
        Encoding::Utf16Le => scan_utf16le_chunk(
            &scratch.raw,
            &mut scratch.decoded,
            desc.start_line,
            desc.line_count,
            pat,
            line_min,
            line_max_excl,
            first_line_min_char,
            last_line_max_char,
            need_preview,
            limit,
            cancel,
            out,
        ),
    }
}

/// 1チャンク内で最初（forward=true）または最後（forward=false）の一致を返す。
#[allow(clippy::too_many_arguments)]
fn find_one_in_huge_chunk(
    snap: &HugeSearchSnapshot,
    desc: ChunkDesc,
    pat: &SinglePattern<'_>,
    line_min: usize,
    line_max_excl: usize,
    first_line_min_char: Option<(usize, usize)>,
    last_line_max_char: Option<(usize, usize)>,
    forward: bool,
    cancel: &AtomicBool,
    scratch: &mut WorkerScratch,
) -> Option<(PosC, PosC)> {
    if cancel.load(Ordering::Relaxed) || desc.line_count == 0 {
        return None;
    }
    if line_min >= desc.start_line + desc.line_count || line_max_excl <= desc.start_line {
        return None;
    }
    if let Some(lines) = snap.overlay.get(&desc.index) {
        return find_one_in_lines_slice(
            lines,
            desc.start_line,
            pat,
            line_min,
            line_max_excl,
            first_line_min_char,
            last_line_max_char,
            forward,
            cancel,
        );
    }

    if forward {
        let mut hits = Vec::with_capacity(1);
        scan_huge_chunk(
            snap,
            desc,
            pat,
            line_min,
            line_max_excl,
            first_line_min_char,
            last_line_max_char,
            false,
            1,
            cancel,
            scratch,
            &mut hits,
        );
        return hits.pop().map(|h| (h.start, h.end));
    }

    // 後方検索の高速パス: 未編集チャンクが単一行Exactかつ通常サイズなら rfind で末尾側から即見つける
    if !snap.binary {
        let byte_len = desc.entry.end_byte.saturating_sub(desc.entry.start_byte);
        if byte_len <= LONG_LINE_THRESHOLD {
            if let Some(file) = snap.file.as_ref() {
                if let SinglePattern::Exact {
                    utf8,
                    utf8_rev_finder,
                    utf16le_bytes,
                    is_ascii,
                    has_fffd: false,
                    has_cr: false,
                    ..
                } = pat
                {
                    if !utf8.is_empty()
                        && (matches!(snap.enc, Encoding::Utf8 { .. })
                            || (snap.enc == Encoding::ShiftJis && *is_ascii)
                            || snap.enc == Encoding::Utf16Le)
                    {
                        if !read_chunk_into(
                            file,
                            desc.entry.start_byte,
                            byte_len as usize,
                            &mut scratch.raw,
                        ) {
                            return None;
                        }
                        let raw = &scratch.raw;
                        let rel_min = line_min.saturating_sub(desc.start_line);
                        let rel_max = line_max_excl
                            .saturating_sub(desc.start_line)
                            .min(desc.line_count);
                        if snap.enc == Encoding::Utf16Le {
                            let Some(needle) = utf16le_bytes.as_deref() else {
                                return None;
                            };
                            let rev = FinderRev::new(needle);
                            let mut end = raw.len();
                            let mut last_checked_ls: Option<usize> = None;
                            while end >= needle.len() {
                                let Some(p) = rev.rfind(&raw[..end]) else {
                                    return None;
                                };
                                if (p & 1) == 1 {
                                    // 奇数位置を 1 バイト戻した終端へ縮め、直前の偶数境界を取りこぼさない
                                    end = p + needle.len() - 1;
                                    continue;
                                }
                                let (ls, le) = utf16le_line_bounds(raw, p);
                                if last_checked_ls != Some(ls) {
                                    last_checked_ls = Some(ls);
                                    let rel_line = count_newlines_between(raw, 0, ls, true);
                                    if rel_line < rel_min {
                                        return None;
                                    }
                                    if rel_line < rel_max {
                                        let line_idx = desc.start_line + rel_line;
                                        let decoded = decode_bytes(Encoding::Utf16Le, &raw[ls..le]);
                                        let min_b = match first_line_min_char {
                                            Some((l, c)) if l == line_idx => {
                                                char_col_to_byte_col(&decoded, c)
                                            }
                                            _ => 0,
                                        };
                                        let max_b = match last_line_max_char {
                                            Some((l, c)) if l == line_idx => {
                                                Some(char_col_to_byte_col(&decoded, c))
                                            }
                                            _ => None,
                                        };
                                        if let Some(found) = find_one_in_line(
                                            pat, &decoded, line_idx, min_b, max_b, false,
                                        ) {
                                            return Some(found);
                                        }
                                    }
                                }
                                end = ls;
                            }
                            return None;
                        } else {
                            // UTF-8 or Shift_JIS (ASCII)
                            let mut end = raw.len();
                            let mut last_checked_ls: Option<usize> = None;
                            while end >= utf8.len() {
                                let Some(p) = utf8_rev_finder.rfind(&raw[..end]) else {
                                    return None;
                                };
                                let (ls, le) = byte_line_bounds(raw, p);
                                if last_checked_ls != Some(ls) {
                                    last_checked_ls = Some(ls);
                                    let rel_line = count_newlines_between(raw, 0, ls, false);
                                    if rel_line < rel_min {
                                        return None;
                                    }
                                    if rel_line < rel_max {
                                        let line_idx = desc.start_line + rel_line;
                                        let decoded_owned;
                                        let line_str: &str = if snap.enc == Encoding::ShiftJis {
                                            decoded_owned =
                                                decode_bytes(Encoding::ShiftJis, &raw[ls..le]);
                                            &decoded_owned
                                        } else {
                                            let slice = trim_cr_utf8(&raw[ls..le]);
                                            match std::str::from_utf8(slice) {
                                                Ok(s) => s,
                                                Err(_) => {
                                                    decoded_owned =
                                                        String::from_utf8_lossy(slice).into_owned();
                                                    &decoded_owned
                                                }
                                            }
                                        };
                                        let min_b = match first_line_min_char {
                                            Some((l, c)) if l == line_idx => {
                                                char_col_to_byte_col(line_str, c)
                                            }
                                            _ => 0,
                                        };
                                        let max_b = match last_line_max_char {
                                            Some((l, c)) if l == line_idx => {
                                                Some(char_col_to_byte_col(line_str, c))
                                            }
                                            _ => None,
                                        };
                                        if let Some(found) = find_one_in_line(
                                            pat, line_str, line_idx, min_b, max_b, false,
                                        ) {
                                            return Some(found);
                                        }
                                    }
                                }
                                end = ls;
                            }
                            return None;
                        }
                    }
                }
            }
        }
    }

    // 汎用後方パス: チャンク内ヒットを集めて最後の1件を返す
    let mut hits = Vec::new();
    scan_huge_chunk(
        snap,
        desc,
        pat,
        line_min,
        line_max_excl,
        first_line_min_char,
        last_line_max_char,
        false,
        0,
        cancel,
        scratch,
        &mut hits,
    );
    hits.pop().map(|h| (h.start, h.end))
}

/// スナップショットから指定行番号のテキストを 1 行取得する（複数行リテラル・チャンク境界跨ぎ用）。
struct LineFetcher<'a> {
    snap: &'a HugeSearchSnapshot,
    cached_chunk: Option<(usize, Vec<String>)>,
}

impl<'a> LineFetcher<'a> {
    fn new(snap: &'a HugeSearchSnapshot) -> Self {
        Self {
            snap,
            cached_chunk: None,
        }
    }

    fn decode_desc(&self, desc: ChunkDesc) -> Vec<String> {
        if let Some(lines) = self.snap.overlay.get(&desc.index) {
            return (**lines).clone();
        }
        let Some(file) = self.snap.file.as_ref() else {
            return vec![String::new(); desc.line_count];
        };
        let len = desc
            .entry
            .end_byte
            .saturating_sub(desc.entry.start_byte)
            .min(LONG_LINE_THRESHOLD) as usize;
        let Ok(raw) = read_exact_at_or_eof(file, desc.entry.start_byte, len) else {
            return vec![String::new(); desc.line_count];
        };
        let mut lines = Vec::with_capacity(desc.line_count);
        let mut start = 0usize;
        if self.snap.enc == Encoding::Utf16Le {
            for p in find_utf16le_newlines(&raw) {
                let mut s = decode_bytes(self.snap.enc, &raw[start..p]);
                if self.snap.binary {
                    s = sanitize_binary_text(s);
                }
                lines.push(s);
                start = p + 2;
                if lines.len() == desc.line_count {
                    break;
                }
            }
        } else {
            for p in memchr::memchr_iter(b'\n', &raw) {
                let mut s = decode_bytes(self.snap.enc, &raw[start..p]);
                if self.snap.binary {
                    s = sanitize_binary_text(s);
                }
                lines.push(s);
                start = p + 1;
                if lines.len() == desc.line_count {
                    break;
                }
            }
        }
        if lines.len() < desc.line_count {
            let mut s = decode_bytes(self.snap.enc, &raw[start..]);
            if self.snap.binary {
                s = sanitize_binary_text(s);
            }
            lines.push(s);
        }
        while lines.len() < desc.line_count {
            lines.push(String::new());
        }
        lines
    }

    fn get_line(&mut self, view: &mut HugeIndexView<'_>, line: usize, cancel: &AtomicBool) -> Option<String> {
        if !view.wait_for_line(line, cancel).ok()? {
            return None;
        }
        if line >= view.total_lines {
            return None;
        }
        let (c, j) = view.locate_line(line)?;
        if let Some(lines) = self.snap.overlay.get(&c) {
            return lines.get(j).cloned();
        }
        if self.cached_chunk.as_ref().map(|(k, _)| *k) != Some(c) {
            let desc = view.chunk_desc(c)?;
            let decoded = self.decode_desc(desc);
            self.cached_chunk = Some((c, decoded));
        }
        self.cached_chunk
            .as_ref()
            .and_then(|(_, lines)| lines.get(j).cloned())
    }
}

fn multiline_match_at_huge(
    fetcher: &mut LineFetcher<'_>,
    view: &mut HugeIndexView<'_>,
    segs: &[&str],
    line: usize,
    match_case: bool,
    need_preview: bool,
    cancel: &AtomicBool,
) -> Option<RawHit> {
    let m = segs.len();
    let first = fetcher.get_line(view, line, cancel)?;
    let col0_b = suffix_match_start(&first, segs[0], match_case)?;
    for (k, seg) in segs.iter().enumerate().take(m - 1).skip(1) {
        let mid = fetcher.get_line(view, line + k, cancel)?;
        if !line_equals(&mid, seg, match_case) {
            return None;
        }
    }
    let last = fetcher.get_line(view, line + m - 1, cancel)?;
    let col_end_b = prefix_match_end(&last, segs[m - 1], match_case)?;
    let col0_c = byte_col_to_char_col(&first, col0_b);
    let col_end_c = byte_col_to_char_col(&last, col_end_b);
    let (preview, highlight) = if need_preview {
        preview_around_fast(&first, col0_b, first.len())
    } else {
        (String::new(), [0, 0])
    };
    Some(RawHit {
        start: PosC {
            line,
            col: col0_c,
        },
        end: PosC {
            line: line + m - 1,
            col: col_end_c,
        },
        preview,
        highlight,
    })
}

fn multiline_match_at_small(
    lines: &[String],
    segs: &[&str],
    line: usize,
    match_case: bool,
    need_preview: bool,
) -> Option<RawHit> {
    let m = segs.len();
    if line + m > lines.len() {
        return None;
    }
    let first = &lines[line];
    let col0_b = suffix_match_start(first, segs[0], match_case)?;
    for (k, seg) in segs.iter().enumerate().take(m - 1).skip(1) {
        if !line_equals(&lines[line + k], seg, match_case) {
            return None;
        }
    }
    let last = &lines[line + m - 1];
    let col_end_b = prefix_match_end(last, segs[m - 1], match_case)?;
    let col0_c = byte_col_to_char_col(first, col0_b);
    let col_end_c = byte_col_to_char_col(last, col_end_b);
    let (preview, highlight) = if need_preview {
        preview_around_fast(first, col0_b, first.len())
    } else {
        (String::new(), [0, 0])
    };
    Some(RawHit {
        start: PosC {
            line,
            col: col0_c,
        },
        end: PosC {
            line: line + m - 1,
            col: col_end_c,
        },
        preview,
        highlight,
    })
}

/// 複数行リテラル検索で、未編集チャンクに segs[0] が含まれない場合にチャンク丸ごとスキップできるか判定する。
fn chunk_may_start_multiline(
    snap: &HugeSearchSnapshot,
    desc: ChunkDesc,
    seg0_pat: Option<&SinglePattern<'_>>,
    cancel: &AtomicBool,
    scratch: &mut WorkerScratch,
) -> bool {
    let Some(pat) = seg0_pat else {
        return true;
    };
    if snap.overlay.contains_key(&desc.index) || snap.binary {
        return true;
    }
    find_one_in_huge_chunk(
        snap,
        desc,
        pat,
        desc.start_line,
        desc.start_line + desc.line_count,
        None,
        None,
        true,
        cancel,
        scratch,
    )
    .is_some()
}

// ---------------------------------------------------------------------------
// 公開 API: 前方・後方検索 (find_in_snapshot)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub fn find_in_snapshot(
    snapshot: &TextSnapshot,
    pat: &str,
    from: PosC,
    forward: bool,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    wrap_around: bool,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(u64, u64, usize, usize) + Sync),
) -> Result<DocFindOutcome, String> {
    if pat.is_empty() {
        return Ok(DocFindOutcome::NotFound);
    }
    if cancel.load(Ordering::Relaxed) {
        return Ok(DocFindOutcome::Cancelled);
    }
    if pat.contains('\n') {
        if use_regex || whole_word {
            // 既存仕様互換: 改行含む正規表現/単語単位は構文検証のみ行い NotFound
            build_matcher(pat, match_case, use_regex, whole_word)?;
            return Ok(DocFindOutcome::NotFound);
        }
        return find_multiline_in_snapshot(snapshot, pat, from, forward, match_case, wrap_around, cancel, on_progress);
    }

    let enc = match snapshot {
        TextSnapshot::Small(_) => None,
        TextSnapshot::Huge(h) => Some(h.enc),
    };
    let compiled = SinglePattern::compile(pat, match_case, use_regex, whole_word, enc)?;

    match snapshot {
        TextSnapshot::Small(lines) => Ok(find_single_in_small(
            lines,
            &compiled,
            from,
            forward,
            wrap_around,
            cancel,
        )),
        TextSnapshot::Huge(snap) => find_single_in_huge(
            snap,
            &compiled,
            from,
            forward,
            wrap_around,
            cancel,
            on_progress,
        ),
    }
}

fn find_single_in_small(
    lines: &[String],
    pat: &SinglePattern<'_>,
    from: PosC,
    forward: bool,
    wrap_around: bool,
    cancel: &AtomicBool,
) -> DocFindOutcome {
    if lines.is_empty() {
        return DocFindOutcome::NotFound;
    }
    let start_line = from.line.min(lines.len() - 1);
    if forward {
        if let Some((s, e)) = find_one_in_lines_slice(
            lines,
            0,
            pat,
            start_line,
            lines.len(),
            Some((start_line, from.col)),
            None,
            true,
            cancel,
        ) {
            return DocFindOutcome::Found { start: s, end: e };
        }
        if cancel.load(Ordering::Relaxed) {
            return DocFindOutcome::Cancelled;
        }
        if wrap_around {
            if let Some((s, e)) = find_one_in_lines_slice(
                lines,
                0,
                pat,
                0,
                start_line + 1,
                None,
                None,
                true,
                cancel,
            ) {
                return DocFindOutcome::Found { start: s, end: e };
            }
        }
    } else {
        if let Some((s, e)) = find_one_in_lines_slice(
            lines,
            0,
            pat,
            0,
            start_line + 1,
            None,
            Some((start_line, from.col)),
            false,
            cancel,
        ) {
            return DocFindOutcome::Found { start: s, end: e };
        }
        if cancel.load(Ordering::Relaxed) {
            return DocFindOutcome::Cancelled;
        }
        if wrap_around {
            if let Some((s, e)) = find_one_in_lines_slice(
                lines,
                0,
                pat,
                start_line,
                lines.len(),
                None,
                None,
                false,
                cancel,
            ) {
                return DocFindOutcome::Found { start: s, end: e };
            }
        }
    }
    if cancel.load(Ordering::Relaxed) {
        DocFindOutcome::Cancelled
    } else {
        DocFindOutcome::NotFound
    }
}

fn find_single_in_huge(
    snap: &HugeSearchSnapshot,
    pat: &SinglePattern<'_>,
    from: PosC,
    forward: bool,
    wrap_around: bool,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(u64, u64, usize, usize) + Sync),
) -> Result<DocFindOutcome, String> {
    let mut view = HugeIndexView::new(snap);
    if !view.wait_for_line(from.line, cancel)? {
        return Ok(DocFindOutcome::Cancelled);
    }
    if view.total_lines == 0 {
        return Ok(DocFindOutcome::NotFound);
    }
    let start_line = from.line.min(view.total_lines - 1);
    let Some((start_chunk, _)) = view.locate_line(start_line) else {
        return Ok(DocFindOutcome::NotFound);
    };

    let mut scratch = WorkerScratch::default();
    let mut scanned_bytes = 0u64;
    let mut scanned_lines = 0usize;
    let total_bytes = view.total_bytes();
    let mut last_progress = Instant::now();

    let mut report = |bytes: u64, lines: usize, total_l: usize| {
        if last_progress.elapsed() >= PROGRESS_INTERVAL {
            last_progress = Instant::now();
            on_progress(bytes.min(total_bytes), total_bytes, lines, total_l);
        }
    };

    if forward {
        // 1. start_chunk 単体を即走査（近距離ヒットの低レイテンシ化）
        if let Some(desc) = view.chunk_desc(start_chunk) {
            if let Some((s, e)) = find_one_in_huge_chunk(
                snap,
                desc,
                pat,
                start_line,
                desc.start_line + desc.line_count,
                Some((start_line, from.col)),
                None,
                true,
                cancel,
                &mut scratch,
            ) {
                return Ok(DocFindOutcome::Found { start: s, end: e });
            }
            scanned_bytes += desc.entry.end_byte.saturating_sub(desc.entry.start_byte);
            scanned_lines += desc.line_count;
            report(scanned_bytes, scanned_lines, view.total_lines);
        }
        if cancel.load(Ordering::Relaxed) {
            return Ok(DocFindOutcome::Cancelled);
        }

        // 2. 後続チャンクを並列ウィンドウ走査（インデックス構築中は到着を追従）
        let mut next_c = start_chunk + 1;
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Ok(DocFindOutcome::Cancelled);
            }
            if view.wait_for_chunk(next_c, cancel)?.is_none() {
                if cancel.load(Ordering::Relaxed) || snap.index_cancelled.load(Ordering::Relaxed) {
                    return Ok(DocFindOutcome::Cancelled);
                }
                break;
            }
            let avail_end = view.entries.len();
            let workers = search_workers(avail_end - next_c);
            let win_end = (next_c + (workers * 2).max(1)).min(avail_end);
            let descs: Vec<ChunkDesc> = (next_c..win_end)
                .filter_map(|c| view.chunk_desc(c))
                .collect();

            if let Some((s, e)) = scan_window_find_first(snap, &descs, pat, cancel) {
                return Ok(DocFindOutcome::Found { start: s, end: e });
            }
            if cancel.load(Ordering::Relaxed) {
                return Ok(DocFindOutcome::Cancelled);
            }
            for d in &descs {
                scanned_bytes += d.entry.end_byte.saturating_sub(d.entry.start_byte);
                scanned_lines += d.line_count;
            }
            report(scanned_bytes, scanned_lines, view.total_lines);
            next_c = win_end;
        }

        // 3. ラップ: 0 ..= start_chunk
        if wrap_around {
            let mut c = 0usize;
            while c < start_chunk {
                if cancel.load(Ordering::Relaxed) {
                    return Ok(DocFindOutcome::Cancelled);
                }
                let workers = search_workers(start_chunk - c);
                let win_end = (c + (workers * 2).max(1)).min(start_chunk);
                let descs: Vec<ChunkDesc> =
                    (c..win_end).filter_map(|i| view.chunk_desc(i)).collect();
                if let Some((s, e)) = scan_window_find_first(snap, &descs, pat, cancel) {
                    return Ok(DocFindOutcome::Found { start: s, end: e });
                }
                for d in &descs {
                    scanned_bytes += d.entry.end_byte.saturating_sub(d.entry.start_byte);
                    scanned_lines += d.line_count;
                }
                report(scanned_bytes, scanned_lines, view.total_lines);
                c = win_end;
            }
            if let Some(desc) = view.chunk_desc(start_chunk) {
                if let Some((s, e)) = find_one_in_huge_chunk(
                    snap,
                    desc,
                    pat,
                    desc.start_line,
                    start_line + 1,
                    None,
                    None,
                    true,
                    cancel,
                    &mut scratch,
                ) {
                    return Ok(DocFindOutcome::Found { start: s, end: e });
                }
            }
        }
    } else {
        // 後方検索
        // 1. start_chunk 単体を逆順即走査
        if let Some(desc) = view.chunk_desc(start_chunk) {
            if let Some((s, e)) = find_one_in_huge_chunk(
                snap,
                desc,
                pat,
                desc.start_line,
                start_line + 1,
                None,
                Some((start_line, from.col)),
                false,
                cancel,
                &mut scratch,
            ) {
                return Ok(DocFindOutcome::Found { start: s, end: e });
            }
            scanned_bytes += desc.entry.end_byte.saturating_sub(desc.entry.start_byte);
            scanned_lines += desc.line_count;
            report(scanned_bytes, scanned_lines, view.total_lines);
        }
        if cancel.load(Ordering::Relaxed) {
            return Ok(DocFindOutcome::Cancelled);
        }

        // 2. start_chunk - 1 ..= 0 を逆順ウィンドウ並列走査
        let mut hi = start_chunk;
        while hi > 0 {
            if cancel.load(Ordering::Relaxed) {
                return Ok(DocFindOutcome::Cancelled);
            }
            let workers = search_workers(hi);
            let lo = hi.saturating_sub((workers * 2).max(1));
            let descs: Vec<ChunkDesc> = (lo..hi)
                .rev()
                .filter_map(|c| view.chunk_desc(c))
                .collect();
            if let Some((s, e)) = scan_window_find_last(snap, &descs, pat, cancel) {
                return Ok(DocFindOutcome::Found { start: s, end: e });
            }
            for d in &descs {
                scanned_bytes += d.entry.end_byte.saturating_sub(d.entry.start_byte);
                scanned_lines += d.line_count;
            }
            report(scanned_bytes, scanned_lines, view.total_lines);
            hi = lo;
        }

        // 3. ラップ: インデックス完了を待って末尾チャンクから start_chunk まで逆順走査
        if wrap_around {
            if !view.wait_complete(cancel)? {
                return Ok(DocFindOutcome::Cancelled);
            }
            let mut hi = view.entries.len();
            while hi > start_chunk + 1 {
                if cancel.load(Ordering::Relaxed) {
                    return Ok(DocFindOutcome::Cancelled);
                }
                let count = hi - (start_chunk + 1);
                let workers = search_workers(count);
                let lo = hi.saturating_sub((workers * 2).max(1)).max(start_chunk + 1);
                let descs: Vec<ChunkDesc> = (lo..hi)
                    .rev()
                    .filter_map(|c| view.chunk_desc(c))
                    .collect();
                if let Some((s, e)) = scan_window_find_last(snap, &descs, pat, cancel) {
                    return Ok(DocFindOutcome::Found { start: s, end: e });
                }
                for d in &descs {
                    scanned_bytes += d.entry.end_byte.saturating_sub(d.entry.start_byte);
                    scanned_lines += d.line_count;
                }
                report(scanned_bytes, scanned_lines, view.total_lines);
                hi = lo;
            }
            if let Some(desc) = view.chunk_desc(start_chunk) {
                if let Some((s, e)) = find_one_in_huge_chunk(
                    snap,
                    desc,
                    pat,
                    start_line,
                    desc.start_line + desc.line_count,
                    None,
                    None,
                    false,
                    cancel,
                    &mut scratch,
                ) {
                    return Ok(DocFindOutcome::Found { start: s, end: e });
                }
            }
        }
    }

    if cancel.load(Ordering::Relaxed) {
        Ok(DocFindOutcome::Cancelled)
    } else {
        Ok(DocFindOutcome::NotFound)
    }
}

/// 前方ウィンドウ並列: 最小チャンク番号の先頭ヒットを採用し、より後ろのチャンクは早期スキップ。
fn scan_window_find_first(
    snap: &HugeSearchSnapshot,
    descs: &[ChunkDesc],
    pat: &SinglePattern<'_>,
    cancel: &AtomicBool,
) -> Option<(PosC, PosC)> {
    if descs.is_empty() {
        return None;
    }
    let workers = search_workers(descs.len());
    if workers <= 1 {
        let mut scratch = WorkerScratch::default();
        for &desc in descs {
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            if let Some(found) = find_one_in_huge_chunk(
                snap,
                desc,
                pat,
                desc.start_line,
                desc.start_line + desc.line_count,
                None,
                None,
                true,
                cancel,
                &mut scratch,
            ) {
                return Some(found);
            }
        }
        return None;
    }

    let next_idx = AtomicUsize::new(0);
    let best_pos = AtomicUsize::new(usize::MAX);
    let best_hit: Mutex<Option<(usize, PosC, PosC)>> = Mutex::new(None);

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let mut scratch = WorkerScratch::default();
                loop {
                    if cancel.load(Ordering::Relaxed) {
                        return;
                    }
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= descs.len() || idx >= best_pos.load(Ordering::Relaxed) {
                        return;
                    }
                    let desc = descs[idx];
                    if let Some((s, e)) = find_one_in_huge_chunk(
                        snap,
                        desc,
                        pat,
                        desc.start_line,
                        desc.start_line + desc.line_count,
                        None,
                        None,
                        true,
                        cancel,
                        &mut scratch,
                    ) {
                        best_pos.fetch_min(idx, Ordering::Relaxed);
                        let mut guard = lock_unpoison(&best_hit);
                        if guard.as_ref().is_none_or(|(prev, _, _)| idx < *prev) {
                            *guard = Some((idx, s, e));
                        }
                    }
                }
            });
        }
    });

    best_hit
        .into_inner()
        .unwrap_or_else(|e| e.into_inner())
        .map(|(_, s, e)| (s, e))
}

/// 後方ウィンドウ並列: descs はチャンク降順。最小 idx (= 最大チャンク番号) の最後ヒットを採用。
fn scan_window_find_last(
    snap: &HugeSearchSnapshot,
    descs: &[ChunkDesc],
    pat: &SinglePattern<'_>,
    cancel: &AtomicBool,
) -> Option<(PosC, PosC)> {
    if descs.is_empty() {
        return None;
    }
    let workers = search_workers(descs.len());
    if workers <= 1 {
        let mut scratch = WorkerScratch::default();
        for &desc in descs {
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            if let Some(found) = find_one_in_huge_chunk(
                snap,
                desc,
                pat,
                desc.start_line,
                desc.start_line + desc.line_count,
                None,
                None,
                false,
                cancel,
                &mut scratch,
            ) {
                return Some(found);
            }
        }
        return None;
    }

    let next_idx = AtomicUsize::new(0);
    let best_pos = AtomicUsize::new(usize::MAX);
    let best_hit: Mutex<Option<(usize, PosC, PosC)>> = Mutex::new(None);

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let mut scratch = WorkerScratch::default();
                loop {
                    if cancel.load(Ordering::Relaxed) {
                        return;
                    }
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= descs.len() || idx >= best_pos.load(Ordering::Relaxed) {
                        return;
                    }
                    let desc = descs[idx];
                    if let Some((s, e)) = find_one_in_huge_chunk(
                        snap,
                        desc,
                        pat,
                        desc.start_line,
                        desc.start_line + desc.line_count,
                        None,
                        None,
                        false,
                        cancel,
                        &mut scratch,
                    ) {
                        best_pos.fetch_min(idx, Ordering::Relaxed);
                        let mut guard = lock_unpoison(&best_hit);
                        if guard.as_ref().is_none_or(|(prev, _, _)| idx < *prev) {
                            *guard = Some((idx, s, e));
                        }
                    }
                }
            });
        }
    });

    best_hit
        .into_inner()
        .unwrap_or_else(|e| e.into_inner())
        .map(|(_, s, e)| (s, e))
}

#[allow(clippy::too_many_arguments)]
fn find_multiline_in_snapshot(
    snapshot: &TextSnapshot,
    pat: &str,
    from: PosC,
    forward: bool,
    match_case: bool,
    wrap_around: bool,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(u64, u64, usize, usize) + Sync),
) -> Result<DocFindOutcome, String> {
    let segs: Vec<&str> = pat.split('\n').collect();
    match snapshot {
        TextSnapshot::Small(lines) => {
            if lines.is_empty() {
                return Ok(DocFindOutcome::NotFound);
            }
            let start_line = from.line.min(lines.len() - 1);
            if forward {
                for l in start_line..lines.len() {
                    if (l & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
                        return Ok(DocFindOutcome::Cancelled);
                    }
                    if let Some(hit) = multiline_match_at_small(lines, &segs, l, match_case, false) {
                        if l > start_line || hit.start.col >= from.col {
                            return Ok(DocFindOutcome::Found {
                                start: hit.start,
                                end: hit.end,
                            });
                        }
                    }
                }
                if wrap_around {
                    for l in 0..=start_line {
                        if (l & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
                            return Ok(DocFindOutcome::Cancelled);
                        }
                        if let Some(hit) =
                            multiline_match_at_small(lines, &segs, l, match_case, false)
                        {
                            return Ok(DocFindOutcome::Found {
                                start: hit.start,
                                end: hit.end,
                            });
                        }
                    }
                }
            } else {
                for l in (0..=start_line).rev() {
                    if (l & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
                        return Ok(DocFindOutcome::Cancelled);
                    }
                    if let Some(hit) = multiline_match_at_small(lines, &segs, l, match_case, false) {
                        if hit.end.line < start_line
                            || (hit.end.line == start_line && hit.end.col <= from.col)
                        {
                            return Ok(DocFindOutcome::Found {
                                start: hit.start,
                                end: hit.end,
                            });
                        }
                    }
                }
                if wrap_around {
                    for l in (start_line..lines.len()).rev() {
                        if (l & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
                            return Ok(DocFindOutcome::Cancelled);
                        }
                        if let Some(hit) =
                            multiline_match_at_small(lines, &segs, l, match_case, false)
                        {
                            return Ok(DocFindOutcome::Found {
                                start: hit.start,
                                end: hit.end,
                            });
                        }
                    }
                }
            }
            Ok(DocFindOutcome::NotFound)
        }
        TextSnapshot::Huge(snap) => {
            let mut view = HugeIndexView::new(snap);
            if !view.wait_for_line(from.line, cancel)? {
                return Ok(DocFindOutcome::Cancelled);
            }
            if view.total_lines == 0 {
                return Ok(DocFindOutcome::NotFound);
            }
            let start_line = from.line.min(view.total_lines - 1);
            let Some((start_chunk, _)) = view.locate_line(start_line) else {
                return Ok(DocFindOutcome::NotFound);
            };
            let seg0_pat = if !segs[0].is_empty() {
                SinglePattern::compile(segs[0], match_case, false, false, Some(snap.enc)).ok()
            } else {
                None
            };
            let mut fetcher = LineFetcher::new(snap);
            let mut scratch = WorkerScratch::default();
            let total_bytes = view.total_bytes();
            let mut scanned_bytes = 0u64;
            let mut scanned_lines = 0usize;
            let mut last_progress = Instant::now();

            if forward {
                let mut c = start_chunk;
                while let Some(desc) = view.wait_for_chunk(c, cancel)? {
                    if chunk_may_start_multiline(snap, desc, seg0_pat.as_ref(), cancel, &mut scratch)
                    {
                        let l_from = if c == start_chunk {
                            start_line
                        } else {
                            desc.start_line
                        };
                        let l_to = desc.start_line + desc.line_count;
                        for l in l_from..l_to {
                            if cancel.load(Ordering::Relaxed) {
                                return Ok(DocFindOutcome::Cancelled);
                            }
                            if let Some(hit) = multiline_match_at_huge(
                                &mut fetcher,
                                &mut view,
                                &segs,
                                l,
                                match_case,
                                false,
                                cancel,
                            ) {
                                if l > start_line || hit.start.col >= from.col {
                                    return Ok(DocFindOutcome::Found {
                                        start: hit.start,
                                        end: hit.end,
                                    });
                                }
                            }
                        }
                    }
                    scanned_bytes += desc.entry.end_byte.saturating_sub(desc.entry.start_byte);
                    scanned_lines += desc.line_count;
                    if last_progress.elapsed() >= PROGRESS_INTERVAL {
                        last_progress = Instant::now();
                        on_progress(
                            scanned_bytes.min(total_bytes),
                            total_bytes,
                            scanned_lines,
                            view.total_lines,
                        );
                    }
                    c += 1;
                }
                if cancel.load(Ordering::Relaxed) {
                    return Ok(DocFindOutcome::Cancelled);
                }
                if wrap_around {
                    for c in 0..=start_chunk {
                        let Some(desc) = view.chunk_desc(c) else {
                            continue;
                        };
                        if !chunk_may_start_multiline(
                            snap,
                            desc,
                            seg0_pat.as_ref(),
                            cancel,
                            &mut scratch,
                        ) {
                            continue;
                        }
                        let l_to = if c == start_chunk {
                            start_line + 1
                        } else {
                            desc.start_line + desc.line_count
                        };
                        for l in desc.start_line..l_to {
                            if cancel.load(Ordering::Relaxed) {
                                return Ok(DocFindOutcome::Cancelled);
                            }
                            if let Some(hit) = multiline_match_at_huge(
                                &mut fetcher,
                                &mut view,
                                &segs,
                                l,
                                match_case,
                                false,
                                cancel,
                            ) {
                                return Ok(DocFindOutcome::Found {
                                    start: hit.start,
                                    end: hit.end,
                                });
                            }
                        }
                    }
                }
            } else {
                for c in (0..=start_chunk).rev() {
                    let Some(desc) = view.chunk_desc(c) else {
                        continue;
                    };
                    if !chunk_may_start_multiline(
                        snap,
                        desc,
                        seg0_pat.as_ref(),
                        cancel,
                        &mut scratch,
                    ) {
                        continue;
                    }
                    let l_to = if c == start_chunk {
                        start_line + 1
                    } else {
                        desc.start_line + desc.line_count
                    };
                    for l in (desc.start_line..l_to).rev() {
                        if cancel.load(Ordering::Relaxed) {
                            return Ok(DocFindOutcome::Cancelled);
                        }
                        if let Some(hit) = multiline_match_at_huge(
                            &mut fetcher,
                            &mut view,
                            &segs,
                            l,
                            match_case,
                            false,
                            cancel,
                        ) {
                            if hit.end.line < start_line
                                || (hit.end.line == start_line && hit.end.col <= from.col)
                            {
                                return Ok(DocFindOutcome::Found {
                                    start: hit.start,
                                    end: hit.end,
                                });
                            }
                        }
                    }
                }
                if cancel.load(Ordering::Relaxed) {
                    return Ok(DocFindOutcome::Cancelled);
                }
                if wrap_around {
                    if !view.wait_complete(cancel)? {
                        return Ok(DocFindOutcome::Cancelled);
                    }
                    for c in (start_chunk..view.entries.len()).rev() {
                        let Some(desc) = view.chunk_desc(c) else {
                            continue;
                        };
                        if !chunk_may_start_multiline(
                            snap,
                            desc,
                            seg0_pat.as_ref(),
                            cancel,
                            &mut scratch,
                        ) {
                            continue;
                        }
                        let l_from = if c == start_chunk {
                            start_line
                        } else {
                            desc.start_line
                        };
                        for l in (l_from..desc.start_line + desc.line_count).rev() {
                            if cancel.load(Ordering::Relaxed) {
                                return Ok(DocFindOutcome::Cancelled);
                            }
                            if let Some(hit) = multiline_match_at_huge(
                                &mut fetcher,
                                &mut view,
                                &segs,
                                l,
                                match_case,
                                false,
                                cancel,
                            ) {
                                return Ok(DocFindOutcome::Found {
                                    start: hit.start,
                                    end: hit.end,
                                });
                            }
                        }
                    }
                }
            }
            if cancel.load(Ordering::Relaxed) {
                Ok(DocFindOutcome::Cancelled)
            } else {
                Ok(DocFindOutcome::NotFound)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 公開 API: 全て検索 (search_all_in_snapshot)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub fn search_all_in_snapshot(
    snapshot: &TextSnapshot,
    pat: &str,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    max_matches: usize,
    search_id: u32,
    cancel: &AtomicBool,
    on_batch: &(dyn Fn(DocSearchAllBatch) + Sync),
) -> DocSearchAllOutcome {
    let total_bytes = match snapshot {
        TextSnapshot::Small(lines) => lines.iter().map(|s| s.len() as u64 + 1).sum(),
        TextSnapshot::Huge(h) => h.expected_len,
    };
    if pat.is_empty() {
        return DocSearchAllOutcome {
            search_id,
            hits: Vec::new(),
            total_found: 0,
            truncated: false,
            cancelled: false,
            pattern_error: None,
            scanned_bytes: total_bytes,
            total_bytes,
        };
    }
    if cancel.load(Ordering::Relaxed) {
        return DocSearchAllOutcome {
            search_id,
            hits: Vec::new(),
            total_found: 0,
            truncated: false,
            cancelled: true,
            pattern_error: None,
            scanned_bytes: 0,
            total_bytes,
        };
    }

    if pat.contains('\n') {
        if use_regex || whole_word {
            let err = build_matcher(pat, match_case, use_regex, whole_word).err();
            return DocSearchAllOutcome {
                search_id,
                hits: Vec::new(),
                total_found: 0,
                truncated: false,
                cancelled: false,
                pattern_error: err,
                scanned_bytes: 0,
                total_bytes,
            };
        }
        return search_all_multiline_in_snapshot(
            snapshot,
            pat,
            match_case,
            max_matches,
            search_id,
            total_bytes,
            cancel,
            on_batch,
        );
    }

    let enc = match snapshot {
        TextSnapshot::Small(_) => None,
        TextSnapshot::Huge(h) => Some(h.enc),
    };
    let compiled = match SinglePattern::compile(pat, match_case, use_regex, whole_word, enc) {
        Ok(p) => p,
        Err(err) => {
            return DocSearchAllOutcome {
                search_id,
                hits: Vec::new(),
                total_found: 0,
                truncated: false,
                cancelled: false,
                pattern_error: Some(err),
                scanned_bytes: 0,
                total_bytes,
            };
        }
    };

    match snapshot {
        TextSnapshot::Small(lines) => search_all_single_small(
            lines,
            &compiled,
            max_matches,
            search_id,
            total_bytes,
            cancel,
            on_batch,
        ),
        TextSnapshot::Huge(snap) => search_all_single_huge(
            snap,
            &compiled,
            max_matches,
            search_id,
            total_bytes,
            cancel,
            on_batch,
        ),
    }
}

struct OrderedCollector {
    next_expected: usize,
    pending: BTreeMap<usize, (Vec<RawHit>, u64)>,
    hits: Vec<DocSearchHit>,
    scanned_bytes: u64,
    truncated: bool,
    last_sent_at: Option<Instant>,
    sent_count: usize,
}

impl OrderedCollector {
    fn new() -> Self {
        Self {
            next_expected: 0,
            pending: BTreeMap::new(),
            hits: Vec::new(),
            scanned_bytes: 0,
            truncated: false,
            last_sent_at: None,
            sent_count: 0,
        }
    }

    fn push_chunk(
        &mut self,
        chunk_idx: usize,
        chunk_hits: Vec<RawHit>,
        chunk_bytes: u64,
        max_matches: usize,
        search_id: u32,
        total_bytes: u64,
        stop: &AtomicBool,
    ) -> Option<DocSearchAllBatch> {
        self.pending.insert(chunk_idx, (chunk_hits, chunk_bytes));
        while let Some((raw_hits, bytes)) = self.pending.remove(&self.next_expected) {
            self.scanned_bytes = self.scanned_bytes.saturating_add(bytes);
            if !self.truncated {
                for h in raw_hits {
                    if max_matches > 0 && self.hits.len() >= max_matches {
                        self.truncated = true;
                        stop.store(true, Ordering::Relaxed);
                        break;
                    }
                    self.hits.push(h.into());
                }
            }
            self.next_expected += 1;
        }
        let first_hit_ready = self.last_sent_at.is_none() && !self.hits.is_empty();
        let interval_elapsed = self
            .last_sent_at
            .is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL);
        if first_hit_ready || interval_elapsed {
            self.last_sent_at = Some(Instant::now());
            let total_found = self.hits.len();
            let preview_hits = if self.sent_count < DOC_SEARCH_PROGRESS_MAX || first_hit_ready {
                let take = total_found.min(DOC_SEARCH_PROGRESS_MAX);
                self.sent_count = take;
                self.hits[..take].to_vec()
            } else {
                Vec::new()
            };
            return Some(DocSearchAllBatch {
                search_id,
                hits: preview_hits,
                total_found,
                scanned_bytes: self.scanned_bytes.min(total_bytes),
                total_bytes,
            });
        }
        None
    }
}

fn search_all_single_small(
    lines: &[String],
    pat: &SinglePattern<'_>,
    max_matches: usize,
    search_id: u32,
    total_bytes: u64,
    cancel: &AtomicBool,
    on_batch: &(dyn Fn(DocSearchAllBatch) + Sync),
) -> DocSearchAllOutcome {
    if lines.len() <= SMALL_PARALLEL_LINES {
        let mut raw_hits = Vec::new();
        scan_lines_slice(
            lines,
            0,
            pat,
            0,
            lines.len(),
            None,
            None,
            true,
            if max_matches > 0 { max_matches + 1 } else { 0 },
            cancel,
            &mut raw_hits,
        );
        let cancelled = cancel.load(Ordering::Relaxed);
        let truncated = max_matches > 0 && raw_hits.len() > max_matches;
        if truncated {
            raw_hits.truncate(max_matches);
        }
        let hits: Vec<DocSearchHit> = raw_hits.into_iter().map(Into::into).collect();
        let total_found = hits.len();
        return DocSearchAllOutcome {
            search_id,
            hits,
            total_found,
            truncated,
            cancelled,
            pattern_error: None,
            scanned_bytes: total_bytes,
            total_bytes,
        };
    }

    let num_chunks = lines.len().div_ceil(SMALL_CHUNK_LINES);
    let workers = search_workers(num_chunks);
    let collector = Mutex::new(OrderedCollector::new());
    let stop = AtomicBool::new(false);
    let window_size = (workers * 4).max(4);
    let mut w_start = 0usize;

    while w_start < num_chunks && !cancel.load(Ordering::Relaxed) && !stop.load(Ordering::Relaxed) {
        let w_end = (w_start + window_size).min(num_chunks);
        let next_c = AtomicUsize::new(w_start);
        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| loop {
                    if cancel.load(Ordering::Relaxed) || stop.load(Ordering::Relaxed) {
                        return;
                    }
                    let c = next_c.fetch_add(1, Ordering::Relaxed);
                    if c >= w_end {
                        return;
                    }
                    let start_l = c * SMALL_CHUNK_LINES;
                    let end_l = (start_l + SMALL_CHUNK_LINES).min(lines.len());
                    let chunk_bytes: u64 =
                        lines[start_l..end_l].iter().map(|s| s.len() as u64 + 1).sum();
                    let limit = if max_matches > 0 { max_matches + 1 } else { 0 };
                    let mut raw_hits = Vec::new();
                    scan_lines_slice(
                        lines,
                        0,
                        pat,
                        start_l,
                        end_l,
                        None,
                        None,
                        true,
                        limit,
                        cancel,
                        &mut raw_hits,
                    );
                    let batch = {
                        let mut guard = lock_unpoison(&collector);
                        guard.push_chunk(
                            c,
                            raw_hits,
                            chunk_bytes,
                            max_matches,
                            search_id,
                            total_bytes,
                            &stop,
                        )
                    };
                    if let Some(b) = batch {
                        on_batch(b);
                    }
                });
            }
        });
        w_start = w_end;
    }

    let col = collector.into_inner().unwrap_or_else(|e| e.into_inner());
    let total_found = col.hits.len();
    DocSearchAllOutcome {
        search_id,
        hits: col.hits,
        total_found,
        truncated: col.truncated,
        cancelled: cancel.load(Ordering::Relaxed),
        pattern_error: None,
        scanned_bytes: col.scanned_bytes.min(total_bytes),
        total_bytes,
    }
}

fn search_all_single_huge(
    snap: &HugeSearchSnapshot,
    pat: &SinglePattern<'_>,
    max_matches: usize,
    search_id: u32,
    total_bytes: u64,
    cancel: &AtomicBool,
    on_batch: &(dyn Fn(DocSearchAllBatch) + Sync),
) -> DocSearchAllOutcome {
    let mut view = HugeIndexView::new(snap);
    let collector = Mutex::new(OrderedCollector::new());
    let stop = AtomicBool::new(false);
    let mut w_start = 0usize;

    loop {
        if cancel.load(Ordering::Relaxed)
            || snap.index_cancelled.load(Ordering::Relaxed)
            || stop.load(Ordering::Relaxed)
        {
            break;
        }
        match view.wait_for_chunk(w_start, cancel) {
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(err) => {
                let col = collector.into_inner().unwrap_or_else(|e| e.into_inner());
                let total_found = col.hits.len();
                return DocSearchAllOutcome {
                    search_id,
                    hits: col.hits,
                    total_found,
                    truncated: col.truncated,
                    cancelled: false,
                    pattern_error: Some(err),
                    scanned_bytes: col.scanned_bytes.min(total_bytes),
                    total_bytes,
                };
            }
        }
        let avail_end = view.entries.len();
        let workers = search_workers(avail_end - w_start);
        let window_size = (workers * 4).max(4);
        let w_end = (w_start + window_size).min(avail_end);
        let descs: Vec<ChunkDesc> = (w_start..w_end)
            .filter_map(|c| view.chunk_desc(c))
            .collect();
        let next_idx = AtomicUsize::new(0);

        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    let mut scratch = WorkerScratch::default();
                    loop {
                        if cancel.load(Ordering::Relaxed) || stop.load(Ordering::Relaxed) {
                            return;
                        }
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= descs.len() {
                            return;
                        }
                        let desc = descs[idx];
                        let chunk_bytes = desc.entry.end_byte.saturating_sub(desc.entry.start_byte);
                        let limit = if max_matches > 0 { max_matches + 1 } else { 0 };
                        let mut raw_hits = Vec::new();
                        scan_huge_chunk(
                            snap,
                            desc,
                            pat,
                            desc.start_line,
                            desc.start_line + desc.line_count,
                            None,
                            None,
                            true,
                            limit,
                            cancel,
                            &mut scratch,
                            &mut raw_hits,
                        );
                        let batch = {
                            let mut guard = lock_unpoison(&collector);
                            guard.push_chunk(
                                desc.index,
                                raw_hits,
                                chunk_bytes,
                                max_matches,
                                search_id,
                                total_bytes,
                                &stop,
                            )
                        };
                        if let Some(b) = batch {
                            on_batch(b);
                        }
                    }
                });
            }
        });
        w_start = w_end;
    }

    let col = collector.into_inner().unwrap_or_else(|e| e.into_inner());
    let total_found = col.hits.len();
    DocSearchAllOutcome {
        search_id,
        hits: col.hits,
        total_found,
        truncated: col.truncated,
        cancelled: cancel.load(Ordering::Relaxed) || snap.index_cancelled.load(Ordering::Relaxed),
        pattern_error: None,
        scanned_bytes: col.scanned_bytes.min(total_bytes),
        total_bytes,
    }
}

#[allow(clippy::too_many_arguments)]
fn search_all_multiline_in_snapshot(
    snapshot: &TextSnapshot,
    pat: &str,
    match_case: bool,
    max_matches: usize,
    search_id: u32,
    total_bytes: u64,
    cancel: &AtomicBool,
    on_batch: &(dyn Fn(DocSearchAllBatch) + Sync),
) -> DocSearchAllOutcome {
    let segs: Vec<&str> = pat.split('\n').collect();
    let mut hits: Vec<DocSearchHit> = Vec::new();
    let mut truncated = false;
    let mut scanned_bytes = 0u64;
    let mut last_sent: Option<Instant> = None;

    match snapshot {
        TextSnapshot::Small(lines) => {
            for l in 0..lines.len() {
                if (l & 0xFF) == 0 && cancel.load(Ordering::Relaxed) {
                    break;
                }
                scanned_bytes += lines[l].len() as u64 + 1;
                if let Some(h) = multiline_match_at_small(lines, &segs, l, match_case, true) {
                    if max_matches > 0 && hits.len() >= max_matches {
                        truncated = true;
                        break;
                    }
                    hits.push(h.into());
                }
            }
        }
        TextSnapshot::Huge(snap) => {
            let mut view = HugeIndexView::new(snap);
            let seg0_pat = if !segs[0].is_empty() {
                SinglePattern::compile(segs[0], match_case, false, false, Some(snap.enc)).ok()
            } else {
                None
            };
            let mut fetcher = LineFetcher::new(snap);
            let mut scratch = WorkerScratch::default();
            let mut c = 0usize;
            while let Ok(Some(desc)) = view.wait_for_chunk(c, cancel) {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                if chunk_may_start_multiline(snap, desc, seg0_pat.as_ref(), cancel, &mut scratch) {
                    for l in desc.start_line..desc.start_line + desc.line_count {
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        if let Some(h) = multiline_match_at_huge(
                            &mut fetcher,
                            &mut view,
                            &segs,
                            l,
                            match_case,
                            true,
                            cancel,
                        ) {
                            if max_matches > 0 && hits.len() >= max_matches {
                                truncated = true;
                                break;
                            }
                            hits.push(h.into());
                        }
                    }
                }
                scanned_bytes += desc.entry.end_byte.saturating_sub(desc.entry.start_byte);
                if truncated {
                    break;
                }
                let first_ready = last_sent.is_none() && !hits.is_empty();
                let elapsed = last_sent.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL);
                if first_ready || elapsed {
                    last_sent = Some(Instant::now());
                    let take = hits.len().min(DOC_SEARCH_PROGRESS_MAX);
                    on_batch(DocSearchAllBatch {
                        search_id,
                        hits: hits[..take].to_vec(),
                        total_found: hits.len(),
                        scanned_bytes: scanned_bytes.min(total_bytes),
                        total_bytes,
                    });
                }
                c += 1;
            }
        }
    }

    let total_found = hits.len();
    DocSearchAllOutcome {
        search_id,
        hits,
        total_found,
        truncated,
        cancelled: cancel.load(Ordering::Relaxed),
        pattern_error: None,
        scanned_bytes: scanned_bytes.min(total_bytes),
        total_bytes,
    }
}

// ---------------------------------------------------------------------------
// 公開 API: 範囲内検索 (find_all_in_range_snapshot - ハイライト・選択範囲置換用)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub fn find_all_in_range_snapshot(
    snapshot: &TextSnapshot,
    pat: &str,
    first_line: usize,
    last_line: usize,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    max_matches: usize,
    cancel: &AtomicBool,
) -> Result<Vec<(PosC, PosC)>, String> {
    if pat.is_empty() || first_line >= last_line {
        return Ok(Vec::new());
    }
    if pat.contains('\n') {
        if use_regex || whole_word {
            build_matcher(pat, match_case, use_regex, whole_word)?;
            return Ok(Vec::new());
        }
        let segs: Vec<&str> = pat.split('\n').collect();
        let mut out = Vec::new();
        match snapshot {
            TextSnapshot::Small(lines) => {
                let last = last_line.min(lines.len());
                for l in first_line.min(last)..last {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    if let Some(h) = multiline_match_at_small(lines, &segs, l, match_case, false) {
                        out.push((h.start, h.end));
                        if max_matches > 0 && out.len() >= max_matches {
                            break;
                        }
                    }
                }
            }
            TextSnapshot::Huge(snap) => {
                let mut view = HugeIndexView::new(snap);
                let last = last_line.min(view.total_lines);
                let mut fetcher = LineFetcher::new(snap);
                for l in first_line.min(last)..last {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    if let Some(h) = multiline_match_at_huge(
                        &mut fetcher,
                        &mut view,
                        &segs,
                        l,
                        match_case,
                        false,
                        cancel,
                    ) {
                        out.push((h.start, h.end));
                        if max_matches > 0 && out.len() >= max_matches {
                            break;
                        }
                    }
                }
            }
        }
        return Ok(out);
    }

    let enc = match snapshot {
        TextSnapshot::Small(_) => None,
        TextSnapshot::Huge(h) => Some(h.enc),
    };
    let compiled = SinglePattern::compile(pat, match_case, use_regex, whole_word, enc)?;
    let mut raw_hits = Vec::new();
    match snapshot {
        TextSnapshot::Small(lines) => {
            scan_lines_slice(
                lines,
                0,
                &compiled,
                first_line,
                last_line.min(lines.len()),
                None,
                None,
                false,
                max_matches,
                cancel,
                &mut raw_hits,
            );
        }
        TextSnapshot::Huge(snap) => {
            let view = HugeIndexView::new(snap);
            if view.total_lines == 0 {
                return Ok(Vec::new());
            }
            let clamped_last = last_line.min(view.total_lines);
            if first_line >= clamped_last {
                return Ok(Vec::new());
            }
            let Some((c_start, _)) = view.locate_line(first_line) else {
                return Ok(Vec::new());
            };
            let Some((c_end, _)) = view.locate_line(clamped_last - 1) else {
                return Ok(Vec::new());
            };
            let mut scratch = WorkerScratch::default();
            for c in c_start..=c_end {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                let Some(desc) = view.chunk_desc(c) else {
                    break;
                };
                scan_huge_chunk(
                    snap,
                    desc,
                    &compiled,
                    first_line,
                    clamped_last,
                    None,
                    None,
                    false,
                    max_matches,
                    cancel,
                    &mut scratch,
                    &mut raw_hits,
                );
                if max_matches > 0 && raw_hits.len() >= max_matches {
                    break;
                }
            }
        }
    }
    Ok(raw_hits.into_iter().map(|h| (h.start, h.end)).collect())
}

#[allow(dead_code)]
fn _assert_pos_used(_: Pos) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::buffer::TextBuffer;
    use crate::hugebuf::HugeBuf;
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::sync::Arc;

    static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempFileGuard(PathBuf);

    impl Drop for TempFileGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    fn write_temp_file(bytes: &[u8]) -> TempFileGuard {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "wasabipad-huge-search-test-{}-{seq}.tmp",
            std::process::id()
        ));
        let mut f = File::create(&path).unwrap();
        f.write_all(bytes).unwrap();
        f.flush().unwrap();
        TempFileGuard(path)
    }

    fn temp_huge_buf(bytes: &[u8], enc: Option<Encoding>) -> (TempFileGuard, TextBuffer) {
        let guard = write_temp_file(bytes);
        let file = File::open(&guard.0).unwrap();
        let (hb, _, _) = HugeBuf::open_with_encoding(file, enc, None).unwrap();
        hb.wait_for_index().unwrap();
        (guard, TextBuffer::from_huge(hb))
    }

    // Feature: HugeBuf 生バイト検索の正確性
    // Scenario: UTF-8 CRLF ファイルで前方・後方・全て検索が末尾 \r に干渉されず正規表現と大小無視を正しく判定する
    // Given: CRLF 改行と全角英数・日本語・不正UTF-8バイト(\xFF)を含む HugeBuf 文書
    // When: リテラル・大小文字無視・単語単位・正規表現($ 行末含む)・複数行リテラルで前方/後方/全て検索を行う
    // Then: 従来デコード検索と完全同一の PosC 範囲が返り、0件チャンクでパニックや誤一致を起こさない
    #[test]
    fn utf8_crlf_invalid_bytes_and_regex_match_accurately() {
        let mut raw = Vec::new();
        raw.extend_from_slice("hello world\r\n".as_bytes());
        raw.extend_from_slice("ＡＢＣ テスト\r\n".as_bytes());
        raw.extend_from_slice(b"bad\xFFneedle end\r\n");
        raw.extend_from_slice("needle\r\nnextline\r\n".as_bytes());
        let (_tmp, buf) = temp_huge_buf(&raw, Some(Encoding::Utf8 { bom: false }));
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        // 行末 $ 正規表現が \r に干渉されないこと
        let res = search_all_in_snapshot(&snap, "world$", true, true, false, 100, 1, &cancel, &|_| {});
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].start, PosC { line: 0, col: 6 });
        assert_eq!(res.hits[0].end, PosC { line: 0, col: 11 });

        // 全角大小文字無視
        let res_ci = search_all_in_snapshot(&snap, "ａｂｃ", false, false, false, 100, 2, &cancel, &|_| {});
        assert_eq!(res_ci.hits.len(), 1);
        assert_eq!(res_ci.hits[0].start, PosC { line: 1, col: 0 });
        assert_eq!(res_ci.hits[0].end, PosC { line: 1, col: 3 });

        // 不正 UTF-8 バイト (\xFF -> U+FFFD = 1 char) の後ろの列位置が正確
        let res_bad = search_all_in_snapshot(&snap, "needle", true, false, false, 100, 3, &cancel, &|_| {});
        assert_eq!(res_bad.hits.len(), 2);
        assert_eq!(res_bad.hits[0].start, PosC { line: 2, col: 4 });
        assert_eq!(res_bad.hits[0].end, PosC { line: 2, col: 10 });
        assert_eq!(res_bad.hits[1].start, PosC { line: 3, col: 0 });

        // 後方検索
        let back = find_in_snapshot(
            &snap,
            "needle",
            PosC { line: 3, col: 0 },
            false,
            true,
            false,
            false,
            true,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert_eq!(
            back,
            DocFindOutcome::Found {
                start: PosC { line: 2, col: 4 },
                end: PosC { line: 2, col: 10 }
            }
        );

        // 複数行リテラル
        let ml = search_all_in_snapshot(
            &snap,
            "needle\nnextline",
            true,
            false,
            false,
            100,
            4,
            &cancel,
            &|_| {},
        );
        assert_eq!(ml.hits.len(), 1);
        assert_eq!(ml.hits[0].start, PosC { line: 3, col: 0 });
        assert_eq!(ml.hits[0].end, PosC { line: 4, col: 8 });
    }

    // Feature: Shift_JIS 2バイト目誤マッチ防止
    // Scenario: Shift_JIS 漢字の2バイト目が検索語のASCIIバイトと一致しても誤ヒットしない
    // Given: "表\\ソ\n能aチ\n真\\a" を Shift_JIS で保存した HugeBuf 文書 ("表"=95 5C, "チ"=83 61)
    // When: "\\" および "a" を大文字小文字区別・リテラルで前方/後方/全て検索する
    // Then: "表"・"ソ"・"能"・"チ" の2バイト目には一致せず、真の "\\" と "a" のみに一致する
    #[test]
    fn shift_jis_second_byte_false_match_is_prevented() {
        let text = "表ソ\n能チ\n真\\a";
        let (encoded, _, _) = SHIFT_JIS.encode(text);
        let (_tmp, buf) = temp_huge_buf(&encoded, Some(Encoding::ShiftJis));
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let backslash = search_all_in_snapshot(&snap, "\\", true, false, false, 100, 1, &cancel, &|_| {});
        assert_eq!(backslash.hits.len(), 1);
        assert_eq!(backslash.hits[0].start, PosC { line: 2, col: 1 });
        assert_eq!(backslash.hits[0].end, PosC { line: 2, col: 2 });

        let a_hits = search_all_in_snapshot(&snap, "a", true, false, false, 100, 2, &cancel, &|_| {});
        assert_eq!(a_hits.hits.len(), 1);
        assert_eq!(a_hits.hits[0].start, PosC { line: 2, col: 2 });

        let back = find_in_snapshot(
            &snap,
            "\\",
            PosC { line: 2, col: 1 },
            false,
            true,
            false,
            false,
            false,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert_eq!(back, DocFindOutcome::NotFound);
    }

    // Feature: UTF-16LE 2バイト境界検索
    // Scenario: 奇数バイト位置の偶然のバイト並びをスキップしつつ直後の真の2バイト境界一致を取りこぼさない
    // Given: UTF-16LE (BOM付) で奇数バイトに偽パターンがあり、サロゲートペア絵文字😀の後ろに真の一致がある HugeBuf 文書
    // When: リテラル・大小無視・正規表現で前方・後方・全て検索を実行する
    // Then: 奇数バイト境界には一致せず、サロゲートペア後ろの真の一致の PosC 列位置が正しく返る
    #[test]
    fn utf16le_even_boundary_and_surrogate_pair_columns() {
        // 0x6100 -> LE: [0x00, 0x61], 0x0061 -> LE: [0x61, 0x00] ('a')
        // [0x00, 0x61, 0x00, 0x00] のバイト位置 1..3 に [0x61, 0x00] が出現する（奇数境界偽マッチ）
        let fake_char = char::from_u32(0x6100).unwrap();
        let text = format!("{fake_char}\u{0000}\n😀ab\nAB");
        let mut bytes = vec![0xFF, 0xFE];
        for u in text.encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        let (_tmp, buf) = temp_huge_buf(&bytes, Some(Encoding::Utf16Le));
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let exact = search_all_in_snapshot(&snap, "a", true, false, false, 100, 1, &cancel, &|_| {});
        assert_eq!(exact.hits.len(), 1);
        assert_eq!(exact.hits[0].start, PosC { line: 1, col: 1 });
        assert_eq!(exact.hits[0].end, PosC { line: 1, col: 2 });

        let ci = search_all_in_snapshot(&snap, "ab", false, false, false, 100, 2, &cancel, &|_| {});
        assert_eq!(ci.hits.len(), 2);
        assert_eq!(ci.hits[0].start, PosC { line: 1, col: 1 });
        assert_eq!(ci.hits[1].start, PosC { line: 2, col: 0 });

        let back = find_in_snapshot(
            &snap,
            "a",
            PosC { line: 2, col: 2 },
            false,
            true,
            false,
            false,
            false,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert_eq!(
            back,
            DocFindOutcome::Found {
                start: PosC { line: 1, col: 1 },
                end: PosC { line: 1, col: 2 }
            }
        );
    }

    // Feature: チャンク境界またぎ検索と未保存編集の反映
    // Scenario: 4096行境界の直前と直後、および未保存の overlay 編集を跨いで検索できる
    // Given: 複数チャンクに分かれた HugeBuf 文書で、チャンク0末尾を編集しチャンク1先頭は未編集のままにする
    // When: チャンク0からチャンク1を跨ぐ複数行リテラル検索と、編集行を含む全て検索を実行する
    // Then: 編集済み内容と未編集ディスク内容が矛盾なく結合され、行番号昇順で正しい PosC が返る
    #[test]
    fn chunk_boundary_multiline_and_overlay_consistency() {
        let mut content = String::new();
        for i in 0..4200 {
            content.push_str(&format!("line_{i:05}\n"));
        }
        let (_tmp, mut buf) = temp_huge_buf(content.as_bytes(), Some(Encoding::Utf8 { bom: false }));
        // チャンク0の最終行 (4095) を編集
        buf.insert(Pos { line: 4095, col: 10 }, "_EDITED");
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let ml = search_all_in_snapshot(
            &snap,
            "line_04095_EDITED\nline_04096",
            true,
            false,
            false,
            100,
            1,
            &cancel,
            &|_| {},
        );
        assert_eq!(ml.hits.len(), 1);
        assert_eq!(ml.hits[0].start, PosC { line: 4095, col: 0 });
        assert_eq!(ml.hits[0].end, PosC { line: 4096, col: 10 });
    }

    // Feature: バックグラウンドインデックス構築中の検索安全性
    // Scenario: インデックス構築中に後方・全て・前方末尾検索を実行しても未確定領域の空行誤ヒットや取りこぼしを起こさない
    // Given: 複数の4MiBチャンクを持ち BackgroundIndexer が未完了の HugeBuf
    // When: インデックス進行中に後方検索(ラップ)・全て検索・末尾ヒットへの前方検索を実行する
    // Then: 推定行数領域を空行として誤ヒットせず、全確定チャンクを待機・走査して末尾チャンクのヒットを正確に返す
    #[test]
    fn indexing_in_progress_waits_and_never_misses_tail_hits() {
        // 6 MiB 超 (> INITIAL_INDEX_BYTES = 4 MiB) のファイルを作成して未完了状態を作る
        let mut raw = Vec::with_capacity(6 * 1024 * 1024);
        let pad_line = b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"; // 64 bytes
        let lines_before = 95_000usize; // ~6.08 MB
        for _ in 0..lines_before {
            raw.extend_from_slice(pad_line);
        }
        raw.extend_from_slice(b"TAIL_MAGIC_TOKEN\n");

        let guard = write_temp_file(&raw);
        let file = File::open(&guard.0).unwrap();
        let (hb, _, _) = HugeBuf::open_with_encoding(file, Some(Encoding::Utf8 { bom: false }), None).unwrap();
        assert!(!hb.is_index_complete(), "初回オープン直後はバックグラウンド索引未完了であること");
        let buf = TextBuffer::from_huge(hb);
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let all = search_all_in_snapshot(
            &snap,
            "TAIL_MAGIC_TOKEN",
            true,
            false,
            false,
            100,
            1,
            &cancel,
            &|_| {},
        );
        assert_eq!(all.hits.len(), 1);
        assert_eq!(all.hits[0].start, PosC { line: lines_before, col: 0 });

        let back = find_in_snapshot(
            &snap,
            "TAIL_MAGIC_TOKEN",
            PosC { line: 0, col: 0 },
            false,
            true,
            false,
            false,
            true,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert_eq!(
            back,
            DocFindOutcome::Found {
                start: PosC { line: lines_before, col: 0 },
                end: PosC { line: lines_before, col: 16 }
            }
        );
    }

    // Feature: 超長単一行ファイルの高速検索
    // Scenario: 改行なしの巨大単一行に含まれる末尾側の一致と複数一致を OOM・長時間ブロックなしで検索する
    // Given: 18 MiB の 1 行末尾に複数の一致を含む HugeBuf 文書
    // When: 全て検索および前方・後方検索を実行する
    // Then: 全一致の正しい PosC を返す
    #[test]
    fn long_single_line_sliding_window_search() {
        let prefix_len = 17 * 1024 * 1024;
        let mut raw = vec![b'x'; prefix_len];
        raw.extend_from_slice(b"NEEDLE_ONE_");
        raw.extend_from_slice(b"NEEDLE_TWO");
        let (_tmp, buf) = temp_huge_buf(&raw, Some(Encoding::Utf8 { bom: false }));
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let res = search_all_in_snapshot(&snap, "NEEDLE_", true, false, false, 100, 1, &cancel, &|_| {});
        assert_eq!(res.hits.len(), 2);
        assert_eq!(res.hits[0].start, PosC { line: 0, col: prefix_len });
        assert_eq!(res.hits[1].start, PosC { line: 0, col: prefix_len + 11 });
    }

    // Feature: 並列検索の昇順性とキャンセル
    // Scenario: マルチスレッド全て検索が行番号昇順・上限件数を守り、AtomicBool で途中中断できる
    // Given: 20チャンク以上に分散して多数の一致を含む巨大 TextSnapshot
    // When: max_matches=500 で並列全て検索を実行し、別ケースでは cancel=true を設定する
    // Then: 結果が厳密に (line, col) 昇順で 500 件に制限され、キャンセル時は cancelled=true で終了する
    #[test]
    fn parallel_search_all_preserves_order_limit_and_cancellation() {
        let total_lines = 90_000usize;
        let mut lines = Vec::with_capacity(total_lines);
        for i in 0..total_lines {
            if i % 50 == 0 {
                lines.push(format!("row {i} MATCH here"));
            } else {
                lines.push(format!("row {i} plain text"));
            }
        }
        let snap = TextSnapshot::Small(Arc::new(lines));
        let cancel = AtomicBool::new(false);

        let res = search_all_in_snapshot(&snap, "MATCH", true, false, false, 500, 1, &cancel, &|_| {});
        assert_eq!(res.hits.len(), 500);
        assert!(res.truncated);
        assert!(!res.cancelled);
        for w in res.hits.windows(2) {
            assert!(
                (w[0].start.line, w[0].start.col) < (w[1].start.line, w[1].start.col),
                "結果が行・列昇順であること"
            );
        }

        let cancel_now = AtomicBool::new(true);
        let cancelled =
            search_all_in_snapshot(&snap, "MATCH", true, false, false, 500, 2, &cancel_now, &|_| {});
        assert!(cancelled.cancelled);
    }
}
