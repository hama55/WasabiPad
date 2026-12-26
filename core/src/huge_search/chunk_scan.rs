use super::pattern::*;
use super::*;

pub(super) fn read_chunk_into(file: &File, start: u64, len: usize, buf: &mut Vec<u8>) -> bool {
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
pub(super) fn byte_line_bounds(raw: &[u8], pos: usize) -> (usize, usize) {
    let line_start = memchr::memrchr(b'\n', &raw[..pos]).map_or(0, |p| p + 1);
    let line_end = memchr::memchr(b'\n', &raw[pos..]).map_or(raw.len(), |p| pos + p);
    (line_start, line_end)
}

/// UTF-16LE の raw バイト列から偶数境界の行範囲 (line_start, line_end_excl_nl) を返す。
pub(super) fn utf16le_line_bounds(raw: &[u8], pos: usize) -> (usize, usize) {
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

pub(super) fn trim_cr_utf8(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\r").unwrap_or(line)
}

pub(super) fn count_newlines_between(raw: &[u8], from: usize, to: usize, utf16le: bool) -> usize {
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
pub(super) fn scan_utf8_bytes_chunk(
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
pub(super) fn scan_shift_jis_chunk(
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
pub(super) fn scan_utf16le_chunk(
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

fn is_sjis_lead(b: u8) -> bool {
    (0x81..=0x9F).contains(&b) || (0xE0..=0xFC).contains(&b)
}

fn is_sjis_trail(b: u8) -> bool {
    (0x40..=0x7E).contains(&b) || (0x80..=0xFC).contains(&b)
}

/// 先頭が Shift_JIS 文字境界にある `bytes` で、末尾が未完の 2 バイト先行バイトなら手前まで縮めた長さを返す。
fn sjis_valid_prefix_len(bytes: &[u8]) -> usize {
    let mut i = 0;
    while i < bytes.len() {
        if is_sjis_lead(bytes[i]) {
            if i + 1 < bytes.len() && is_sjis_trail(bytes[i + 1]) {
                i += 2;
            } else if i + 1 == bytes.len() {
                return i;
            } else {
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    bytes.len()
}

/// 先頭が Shift_JIS 文字境界にある `bytes` で、`target` 以上の最小の文字境界位置を返す。
fn sjis_align_boundary(bytes: &[u8], target: usize) -> usize {
    let mut i = 0;
    while i < bytes.len() && i < target {
        if is_sjis_lead(bytes[i]) && i + 1 < bytes.len() && is_sjis_trail(bytes[i + 1]) {
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

/// 16 MiB を超える超長単一行チャンク（orig_lines == 1）をスライディング窓で安全・O(L) 検索する。
#[allow(clippy::too_many_arguments)]
pub(super) fn scan_long_single_line_chunk(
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
        // UTF-8 / Shift_JIS の場合、末尾がマルチバイト途中なら手前の文字境界まで縮める
        if matches!(enc, Encoding::Utf8 { .. }) && pos + (scratch.raw.len() as u64) < effective_end
        {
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
        } else if enc == Encoding::ShiftJis && pos + (scratch.raw.len() as u64) < effective_end {
            let cut = sjis_valid_prefix_len(&scratch.raw);
            if cut > 0 {
                scratch.raw.truncate(cut);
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
            } else if enc == Encoding::ShiftJis {
                sjis_align_boundary(&scratch.raw, step)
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
pub(super) fn scan_huge_chunk(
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
    if !read_chunk_into(
        file,
        desc.entry.start_byte,
        byte_len as usize,
        &mut scratch.raw,
    ) {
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
pub(super) fn find_one_in_huge_chunk(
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
                            let needle = utf16le_bytes.as_deref()?;
                            let rev = FinderRev::new(needle);
                            let mut end = raw.len();
                            let mut last_checked_ls: Option<usize> = None;
                            while end >= needle.len() {
                                let p = rev.rfind(&raw[..end])?;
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
                                let p = utf8_rev_finder.rfind(&raw[..end])?;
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

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: Shift_JIS 超長単一行の窓境界文字分断防止
    // Scenario: Shift_JIS 2バイト文字の途中で窓末尾や next_step が落ちる場合に有効な文字境界へ揃える
    // Given: ASCII 'a' + 全角 'あ'(0x82,0xA0) + 全角 'い'(0x82,0xA2) の Shift_JIS バイト列
    // When: 2バイト文字途中で切るスライスに sjis_valid_prefix_len、途中オフセットに sjis_align_boundary を適用する
    // Then: 末尾の未完リードバイトは切り詰められ、next_step は 2バイト文字を分断しない次の文字境界へ揃う
    #[test]
    fn aligns_shift_jis_window_prefix_and_step_to_character_boundaries() {
        // 'a' (1B) + 'あ' (2B: 0x82, 0xA0) + 'い' (2B: 0x82, 0xA2) = 5 bytes
        let sjis: &[u8] = &[b'a', 0x82, 0xA0, 0x82, 0xA2];

        // 末尾が 'あ' の1バイト目(0x82)で切れている → 1バイト目手前(len=1)まで縮める
        assert_eq!(sjis_valid_prefix_len(&sjis[..2]), 1);
        // 末尾が 'あ' の2バイト目まで揃っている → そのまま(len=3)
        assert_eq!(sjis_valid_prefix_len(&sjis[..3]), 3);
        // 末尾が 'い' の1バイト目で切れている → len=3
        assert_eq!(sjis_valid_prefix_len(&sjis[..4]), 3);
        // 全バイト揃っている → len=5
        assert_eq!(sjis_valid_prefix_len(sjis), 5);

        // target=2 は 'あ'(1..3) の途中 → 境界 3 へ揃える
        assert_eq!(sjis_align_boundary(sjis, 2), 3);
        // target=4 は 'い'(3..5) の途中 → 境界 5 へ揃える
        assert_eq!(sjis_align_boundary(sjis, 4), 5);
        // すでに境界上(1, 3)ならそのまま
        assert_eq!(sjis_align_boundary(sjis, 1), 1);
        assert_eq!(sjis_align_boundary(sjis, 3), 3);
    }
}
