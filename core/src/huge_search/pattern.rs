use super::*;

#[allow(clippy::large_enum_variant)]
pub(super) enum SinglePattern<'a> {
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
    pub(super) fn compile(
        pat: &'a str,
        options: DocSearchOptions,
        enc: Option<Encoding>,
    ) -> Result<Self, String> {
        if !options.use_regex && !options.whole_word && options.match_case {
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
            let matcher = build_matcher(pat, options)?;
            Ok(Self::Matcher {
                matcher,
                fixed_no_word: !options.use_regex && !options.whole_word,
                has_cr: pat.contains('\r'),
            })
        }
    }
}

#[derive(Default)]
pub(super) struct WorkerScratch {
    pub(super) raw: Vec<u8>,
    pub(super) decoded: String,
}

pub(super) fn search_workers(chunk_count: usize) -> usize {
    if chunk_count <= 1 {
        return 1;
    }
    std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .min(AUTO_WORKERS_MAX)
        .min(chunk_count)
}

/// 超長行でも O(1) でプレビューとハイライト位置を構築する。
pub(super) fn preview_around_fast(
    text: &str,
    byte_start: usize,
    byte_end: usize,
) -> (String, [usize; 2]) {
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

    let win_start =
        text.ceil_char_boundary(clamped_start.saturating_sub(PREVIEW_FAST_WINDOW_BYTES));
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
pub(super) struct LineCharCursor<'a> {
    text: &'a str,
    is_ascii: bool,
    prev_byte: usize,
    prev_char: usize,
}

impl<'a> LineCharCursor<'a> {
    pub(super) fn new(text: &'a str) -> Self {
        Self {
            text,
            is_ascii: text.is_ascii(),
            prev_byte: 0,
            prev_char: 0,
        }
    }

    pub(super) fn byte_to_char(&mut self, byte_col: usize) -> usize {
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
pub(super) struct HugeIndexView<'a> {
    pub(super) snap: &'a HugeSearchSnapshot,
    pub(super) entries: Vec<ChunkEntry>,
    pub(super) start_lines: Vec<usize>,
    pub(super) counts: Vec<u32>,
    pub(super) total_lines: usize,
    pub(super) complete: bool,
}

impl<'a> HugeIndexView<'a> {
    pub(super) fn new(snap: &'a HugeSearchSnapshot) -> Self {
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

    pub(super) fn refresh(&mut self) -> Result<(), String> {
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

    pub(super) fn chunk_desc(&self, c: usize) -> Option<ChunkDesc> {
        let &entry = self.entries.get(c)?;
        Some(ChunkDesc {
            index: c,
            start_line: self.start_lines[c],
            line_count: self.counts[c] as usize,
            entry,
        })
    }

    pub(super) fn locate_line(&self, line: usize) -> Option<(usize, usize)> {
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

    pub(super) fn wait_for_chunk(
        &mut self,
        c: usize,
        cancel: &AtomicBool,
    ) -> Result<Option<ChunkDesc>, String> {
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

    pub(super) fn wait_for_line(
        &mut self,
        line: usize,
        cancel: &AtomicBool,
    ) -> Result<bool, String> {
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

    pub(super) fn wait_complete(&mut self, cancel: &AtomicBool) -> Result<bool, String> {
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

    pub(super) fn total_bytes(&self) -> u64 {
        self.snap.expected_len
    }
}

/// 1行分のテキスト上ですべての一致を収集する。
#[allow(clippy::too_many_arguments)]
pub(super) fn collect_matches_in_line(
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
pub(super) fn find_one_in_line(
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
#[allow(clippy::too_many_arguments)]
pub(super) fn scan_lines_slice(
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

#[allow(clippy::too_many_arguments)]
pub(super) fn find_one_in_lines_slice(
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
