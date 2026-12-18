use super::chunk_scan::*;
use super::pattern::*;
use super::*;

pub(super) struct LineFetcher<'a> {
    snap: &'a HugeSearchSnapshot,
    cached_chunk: Option<(usize, Vec<String>)>,
}

impl<'a> LineFetcher<'a> {
    pub(super) fn new(snap: &'a HugeSearchSnapshot) -> Self {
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

    fn get_line(
        &mut self,
        view: &mut HugeIndexView<'_>,
        line: usize,
        cancel: &AtomicBool,
    ) -> Option<String> {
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

pub(super) fn multiline_match_at_huge(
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
        start: PosC { line, col: col0_c },
        end: PosC {
            line: line + m - 1,
            col: col_end_c,
        },
        preview,
        highlight,
    })
}

pub(super) fn multiline_match_at_small(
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
        start: PosC { line, col: col0_c },
        end: PosC {
            line: line + m - 1,
            col: col_end_c,
        },
        preview,
        highlight,
    })
}

/// 複数行リテラル検索で、未編集チャンクに segs[0] が含まれない場合にチャンク丸ごとスキップできるか判定する。
pub(super) fn chunk_may_start_multiline(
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

pub(super) fn find_single_in_small(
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
            if let Some((s, e)) =
                find_one_in_lines_slice(lines, 0, pat, 0, start_line + 1, None, None, true, cancel)
            {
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

pub(super) fn find_single_in_huge(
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
            let descs: Vec<ChunkDesc> = (lo..hi).rev().filter_map(|c| view.chunk_desc(c)).collect();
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
                let descs: Vec<ChunkDesc> =
                    (lo..hi).rev().filter_map(|c| view.chunk_desc(c)).collect();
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
pub(super) fn scan_window_find_first(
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
pub(super) fn scan_window_find_last(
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
pub(super) fn find_multiline_in_snapshot(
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
                    if let Some(hit) = multiline_match_at_small(lines, &segs, l, match_case, false)
                    {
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
                    if let Some(hit) = multiline_match_at_small(lines, &segs, l, match_case, false)
                    {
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
                SinglePattern::compile(
                    segs[0],
                    DocSearchOptions::case_sensitive(match_case),
                    Some(snap.enc),
                )
                .ok()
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
                    if chunk_may_start_multiline(
                        snap,
                        desc,
                        seg0_pat.as_ref(),
                        cancel,
                        &mut scratch,
                    ) {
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

pub(super) struct OrderedCollector {
    next_expected: usize,
    pending: BTreeMap<usize, (Vec<RawHit>, u64)>,
    hits: Vec<DocSearchHit>,
    scanned_bytes: u64,
    truncated: bool,
    last_sent_at: Option<Instant>,
    sent_count: usize,
}

impl OrderedCollector {
    pub(super) fn new() -> Self {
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

    #[allow(clippy::too_many_arguments)]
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

pub(super) fn search_all_single_small(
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
                    let chunk_bytes: u64 = lines[start_l..end_l]
                        .iter()
                        .map(|s| s.len() as u64 + 1)
                        .sum();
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

pub(super) fn search_all_single_huge(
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
pub(super) fn search_all_multiline_in_snapshot(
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
                SinglePattern::compile(
                    segs[0],
                    DocSearchOptions::case_sensitive(match_case),
                    Some(snap.enc),
                )
                .ok()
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
