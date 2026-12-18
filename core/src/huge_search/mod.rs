// ロックフリー巨大ファイル高速検索エンジン。
// HugeBuf / TextBuffer から O(1) で取得した TextSnapshot を使い、Mutex<DocState> 外で
// 未編集チャンクの生バイト SIMD 走査・マルチスレッド並列走査・即時キャンセルを行う。
use crate::buffer::{Pos, TextSnapshot};
use crate::document_types::{
    DocFindOutcome, DocSearchAllBatch, DocSearchAllOutcome, DocSearchHit, DocSearchOptions, PosC,
};
use crate::encoding::{sanitize_binary_text, Encoding};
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

pub(super) const AUTO_WORKERS_MAX: usize = 8;
pub(super) const SMALL_PARALLEL_LINES: usize = 8_192;
pub(super) const SMALL_CHUNK_LINES: usize = 4_096;
pub(super) const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
pub(super) const INDEX_WAIT_TIMEOUT: Duration = Duration::from_millis(50);
pub(super) const DOC_SEARCH_PROGRESS_MAX: usize = 3_000;
pub(super) const LONG_LINE_THRESHOLD: u64 = 16 * 1024 * 1024;
pub(super) const LONG_LINE_WINDOW: usize = 8 * 1024 * 1024;
pub(super) const PREVIEW_FAST_WINDOW_BYTES: usize = 320;
pub(super) const PREVIEW_CHARS: usize = 140;
pub(super) const PREVIEW_LEAD_CHARS: usize = 40;

#[derive(Clone, Copy, Debug)]
pub(super) struct ChunkDesc {
    pub(super) index: usize,
    pub(super) start_line: usize,
    pub(super) line_count: usize,
    pub(super) entry: ChunkEntry,
}

#[derive(Clone, Debug)]
pub(super) struct RawHit {
    start: PosC,
    end: PosC,
    pub(super) preview: String,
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

mod chunk_scan;
mod multiline;
mod pattern;

use chunk_scan::*;
use multiline::*;
use pattern::*;

#[allow(clippy::too_many_arguments)]
pub fn find_in_snapshot(
    snapshot: &TextSnapshot,
    pat: &str,
    from: PosC,
    forward: bool,
    options: DocSearchOptions,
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
        if options.use_regex || options.whole_word {
            // 既存仕様互換: 改行含む正規表現/単語単位は構文検証のみ行い NotFound
            build_matcher(pat, options)?;
            return Ok(DocFindOutcome::NotFound);
        }
        return find_multiline_in_snapshot(
            snapshot,
            pat,
            from,
            forward,
            options.match_case,
            wrap_around,
            cancel,
            on_progress,
        );
    }

    let enc = match snapshot {
        TextSnapshot::Small(_) => None,
        TextSnapshot::Huge(h) => Some(h.enc),
    };
    let compiled = SinglePattern::compile(pat, options, enc)?;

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

pub fn search_all_in_snapshot(
    snapshot: &TextSnapshot,
    pat: &str,
    options: DocSearchOptions,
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
        if options.use_regex || options.whole_word {
            let err = build_matcher(pat, options).err();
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
            options.match_case,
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
    let compiled = match SinglePattern::compile(pat, options, enc) {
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

pub fn find_all_in_range_snapshot(
    snapshot: &TextSnapshot,
    pat: &str,
    first_line: usize,
    last_line: usize,
    options: DocSearchOptions,
    max_matches: usize,
    cancel: &AtomicBool,
) -> Result<Vec<(PosC, PosC)>, String> {
    if pat.is_empty() || first_line >= last_line {
        return Ok(Vec::new());
    }
    if pat.contains('\n') {
        if options.use_regex || options.whole_word {
            build_matcher(pat, options)?;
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
                    if let Some(h) =
                        multiline_match_at_small(lines, &segs, l, options.match_case, false)
                    {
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
                        options.match_case,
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
    let compiled = SinglePattern::compile(pat, options, enc)?;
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
mod tests;
