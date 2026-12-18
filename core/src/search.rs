// 前方/後方検索のスキャンエンジン。文書モデル (Doc) からは独立し、
// TextBuffer と位置だけを扱う。チャンク分割 (budget) の制御もここが持つ。
//
// 「何に当たるか」の定義 (build_matcher) はここが単一の持ち主で、フォルダ検索
// (workspace_search) も同じものを使う。両者が別々に当て方を持つと、同じ語を
// 探したのに片方でしか出ない、という説明できない差になる。
use crate::buffer::{Pos, TextBuffer};
use crate::document_types::{DocSearchOptions, FindCursor};
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};

#[cfg(test)]
pub(crate) const MAX_FIND_HIGHLIGHTS: usize = 2_000;

// use_regex=false でも grep-regex を通すのは、大小文字無視を ASCII だけに
// 閉じないため。素の文字列比較だと Ａ と ａ のような全角/合成文字が当たらない。
pub(crate) fn build_matcher(pat: &str, options: DocSearchOptions) -> Result<RegexMatcher, String> {
    RegexMatcherBuilder::new()
        .case_insensitive(!options.match_case)
        .word(options.whole_word)
        .fixed_strings(!options.use_regex)
        .line_terminator(Some(b'\n'))
        .build(pat)
        .map_err(|error| format!("検索パターンが不正: {error}"))
}

// 1行の中で from 以降の最初の一致 (バイト位置の [開始, 終了))。
// 終端を pat.len() で決めないのは、大小文字を畳んだ一致では
// 一致した実文字列の長さがパターンと変わりうるため。
fn find_from(matcher: &RegexMatcher, line: &str, from: usize) -> Option<(usize, usize)> {
    if from > line.len() {
        return None;
    }
    let mut result = None;
    let _ = matcher.find_iter(line.as_bytes(), |found| {
        if found.start() < from
            || !line.is_char_boundary(found.start())
            || !line.is_char_boundary(found.end())
        {
            return true;
        }
        result = Some((found.start(), found.end()));
        false
    });
    result
}

fn line_match(
    buf: &TextBuffer,
    matcher: &RegexMatcher,
    line: usize,
    col_from: usize,
) -> Option<(Pos, Pos)> {
    find_from(matcher, &buf.line(line), col_from)
        .map(|(s, e)| (Pos { line, col: s }, Pos { line, col: e }))
}

pub(crate) fn find_all_in_range(
    buf: &TextBuffer,
    pat: &str,
    first_line: usize,
    last_line: usize,
    options: DocSearchOptions,
    max_matches: usize,
) -> Result<Vec<(Pos, Pos)>, String> {
    if pat.is_empty() {
        return Ok(Vec::new());
    }
    if pat.contains('\n') {
        // Editor search sends literal control characters after unescaping `\\n`.
        // Keep regex/whole-word multiline behavior unchanged; the find bar uses fixed text.
        if options.use_regex || options.whole_word {
            return Ok(Vec::new());
        }
        let segments: Vec<_> = pat.split('\n').collect();
        let last = last_line.min(buf.line_count());
        let mut matches = Vec::new();
        for line in first_line.min(last)..last {
            if let Some(found) = multiline_match_at(buf, &segments, line, options.match_case) {
                matches.push(found);
                if max_matches > 0 && matches.len() >= max_matches {
                    break;
                }
            }
        }
        return Ok(matches);
    }
    let matcher = build_matcher(pat, options)?;
    let last = last_line.min(buf.line_count());
    let mut matches = Vec::new();
    for line in first_line.min(last)..last {
        let text = buf.line(line);
        let _ = matcher.find_iter(text.as_bytes(), |found| {
            if !text.is_char_boundary(found.start()) || !text.is_char_boundary(found.end()) {
                return true;
            }
            matches.push((
                Pos {
                    line,
                    col: found.start(),
                },
                Pos {
                    line,
                    col: found.end(),
                },
            ));
            max_matches == 0 || matches.len() < max_matches
        });
        if max_matches > 0 && matches.len() == max_matches {
            return Ok(matches);
        }
    }
    Ok(matches)
}

pub(crate) fn byte_col_to_char_col(line: &str, byte_col: usize) -> usize {
    if line.is_ascii() {
        return byte_col.min(line.len());
    }
    let end = line.floor_char_boundary(byte_col.min(line.len()));
    line[..end].chars().count()
}

pub(crate) fn char_col_to_byte_col(line: &str, char_col: usize) -> usize {
    if line.is_ascii() {
        return char_col.min(line.len());
    }
    line.char_indices()
        .nth(char_col)
        .map(|(i, _)| i)
        .unwrap_or_else(|| line.len())
}

pub(crate) fn line_equals(line: &str, seg: &str, match_case: bool) -> bool {
    if match_case {
        line == seg
    } else if line.is_ascii() && seg.is_ascii() {
        line.eq_ignore_ascii_case(seg)
    } else {
        line.to_lowercase() == seg.to_lowercase()
    }
}

pub(crate) fn suffix_match_start(line: &str, seg: &str, match_case: bool) -> Option<usize> {
    if seg.is_empty() {
        return Some(line.len());
    }
    if match_case {
        return line.ends_with(seg).then(|| line.len() - seg.len());
    }
    if line.is_ascii() && seg.is_ascii() {
        if line.len() < seg.len() {
            return None;
        }
        let col0 = line.len() - seg.len();
        return line[col0..].eq_ignore_ascii_case(seg).then_some(col0);
    }
    let seg_lower = seg.to_lowercase();
    let seg_chars = seg_lower.chars().count();
    let mut matched_chars = 0usize;
    for (idx, ch) in line.char_indices().rev() {
        matched_chars += ch.to_lowercase().count();
        if matched_chars == seg_chars {
            return (line[idx..].to_lowercase() == seg_lower).then_some(idx);
        }
        if matched_chars > seg_chars {
            return None;
        }
    }
    None
}

pub(crate) fn prefix_match_end(line: &str, seg: &str, match_case: bool) -> Option<usize> {
    if seg.is_empty() {
        return Some(0);
    }
    if match_case {
        return line.starts_with(seg).then_some(seg.len());
    }
    if line.is_ascii() && seg.is_ascii() {
        if line.len() < seg.len() {
            return None;
        }
        return line[..seg.len()]
            .eq_ignore_ascii_case(seg)
            .then_some(seg.len());
    }
    let seg_lower = seg.to_lowercase();
    let seg_chars = seg_lower.chars().count();
    let mut matched_chars = 0usize;
    for (idx, ch) in line.char_indices() {
        matched_chars += ch.to_lowercase().count();
        let end = idx + ch.len_utf8();
        if matched_chars == seg_chars {
            return (line[..end].to_lowercase() == seg_lower).then_some(end);
        }
        if matched_chars > seg_chars {
            return None;
        }
    }
    None
}

// 改行を含むパターンについて、行 l を開始行とする一致があるかどうか (位置フィルタなし)。
// segs[0] は行 l の末尾に一致する必要がある(\n の直前で終わるため)。
fn multiline_match_at(
    buf: &TextBuffer,
    segs: &[&str],
    l: usize,
    match_case: bool,
) -> Option<(Pos, Pos)> {
    let n = buf.line_count();
    let m = segs.len();
    if l + m > n {
        return None;
    }
    let first = buf.line(l);
    let col0 = suffix_match_start(&first, segs[0], match_case)?;
    for (k, segment) in segs.iter().enumerate().take(m - 1).skip(1) {
        if !line_equals(&buf.line(l + k), segment, match_case) {
            return None;
        }
    }
    let last = buf.line(l + m - 1);
    let col_end = prefix_match_end(&last, segs[m - 1], match_case)?;
    Some((
        Pos { line: l, col: col0 },
        Pos {
            line: l + m - 1,
            col: col_end,
        },
    ))
}

// ---- 後方検索 (前へ / Shift+Enter): 対話的な利用頻度が低いため従来通り単発フルスキャン ----
#[cfg(test)]
pub(crate) fn find_backward(
    buf: &TextBuffer,
    pat: &str,
    start: Pos,
    options: DocSearchOptions,
    wrap_around: bool,
) -> Option<(Pos, Pos)> {
    if pat.contains('\n') {
        if options.use_regex || options.whole_word {
            return None;
        }
        let segs: Vec<&str> = pat.split('\n').collect();
        return multiline_backward(buf, &segs, start, options.match_case, wrap_around);
    }
    let n = buf.line_count();
    let matcher = build_matcher(pat, options).ok()?;
    let scan = |line: usize, limit: usize| -> Option<(usize, usize)> {
        let text = buf.line(line);
        let mut last = None;
        let _ = matcher.find_iter(text.as_bytes(), |found| {
            if found.end() > limit {
                return false;
            }
            if text.is_char_boundary(found.start()) && text.is_char_boundary(found.end()) {
                last = Some((found.start(), found.end()));
            }
            true
        });
        last
    };
    for line in (0..=start.line).rev() {
        let limit = if line == start.line {
            start.col
        } else {
            buf.line_len(line)
        };
        if let Some((s, e)) = scan(line, limit) {
            return Some((Pos { line, col: s }, Pos { line, col: e }));
        }
    }
    if wrap_around {
        for line in (start.line..n).rev() {
            let limit = buf.line_len(line);
            if let Some((s, e)) = scan(line, limit) {
                return Some((Pos { line, col: s }, Pos { line, col: e }));
            }
        }
    }
    None
}

#[cfg(test)]
fn multiline_backward(
    buf: &TextBuffer,
    segs: &[&str],
    start: Pos,
    match_case: bool,
    wrap_around: bool,
) -> Option<(Pos, Pos)> {
    let n = buf.line_count();
    for l in (0..=start.line).rev() {
        if let Some(r) = multiline_match_at(buf, segs, l, match_case) {
            if r.1.line < start.line || (r.1.line == start.line && r.1.col <= start.col) {
                return Some(r);
            }
        }
    }
    if wrap_around {
        for l in (0..n).rev() {
            if let Some(r) = multiline_match_at(buf, segs, l, match_case) {
                return Some(r);
            }
        }
    }
    None
}

// ---- 前方検索のチャンク分割エンジン (次へ / 全置換で共用) ----
// 1回で最大 budget 行だけ走査し、続きがあれば Continue(次回に渡すカーソル) を返す。
pub(crate) enum ChunkStep {
    Found(Pos, Pos),
    More(FindCursor),
    NotFound,
}

pub(crate) fn find_chunk(
    buf: &TextBuffer,
    pat: &str,
    start: Pos,
    options: DocSearchOptions,
    cur: FindCursor,
    budget: usize,
    wrap_around: bool,
) -> ChunkStep {
    let multiline = pat.contains('\n');
    if multiline && (options.use_regex || options.whole_word) {
        return ChunkStep::NotFound;
    }
    // 通常検索のエスケープされた改行は、行をまたぐ固定文字列として扱う。
    let matcher = if multiline {
        None
    } else {
        match build_matcher(pat, options) {
            Ok(matcher) => Some(matcher),
            Err(_) => return ChunkStep::NotFound,
        }
    };
    find_chunk_with_matcher(
        buf,
        pat,
        start,
        options,
        cur,
        budget,
        wrap_around,
        matcher.as_ref(),
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn find_chunk_with_matcher(
    buf: &TextBuffer,
    pat: &str,
    start: Pos,
    options: DocSearchOptions,
    cur: FindCursor,
    budget: usize,
    wrap_around: bool,
    matcher: Option<&RegexMatcher>,
) -> ChunkStep {
    let n = buf.line_count();
    if n == 0 {
        return ChunkStep::NotFound;
    }
    let multiline = pat.contains('\n');
    if multiline && (options.use_regex || options.whole_word) {
        return ChunkStep::NotFound;
    }
    if !multiline && matcher.is_none() {
        return ChunkStep::NotFound;
    }
    let segs: Vec<&str> = if multiline {
        pat.split('\n').collect()
    } else {
        Vec::new()
    };

    let hi = if !cur.wrapped {
        n
    } else {
        (start.line + 1).min(n)
    };
    if cur.line >= hi {
        return if !cur.wrapped && wrap_around {
            find_chunk_with_matcher(
                buf,
                pat,
                start,
                options,
                FindCursor {
                    wrapped: true,
                    line: 0,
                },
                budget,
                wrap_around,
                matcher,
            )
        } else {
            ChunkStep::NotFound
        };
    }
    let end_line = cur.line.saturating_add(budget.max(1)).min(hi);

    for line in cur.line..end_line {
        let hit = match matcher {
            Some(matcher) => {
                let col_from = if !cur.wrapped && line == start.line {
                    start.col
                } else {
                    0
                };
                line_match(buf, matcher, line, col_from)
            }
            None => multiline_match_at(buf, &segs, line, options.match_case),
        };
        let Some((s, e)) = hit else { continue };
        // 前方フェーズでは、カーソル位置より前で終わる一致(まだ primary で除外していないもの)は対象外
        if !cur.wrapped && multiline && !(s.line > start.line || s.col >= start.col) {
            continue;
        }
        return ChunkStep::Found(s, e);
    }

    if end_line < hi {
        return ChunkStep::More(FindCursor {
            wrapped: cur.wrapped,
            line: end_line,
        });
    }
    if !cur.wrapped && wrap_around {
        find_chunk_with_matcher(
            buf,
            pat,
            start,
            options,
            FindCursor {
                wrapped: true,
                line: 0,
            },
            budget,
            wrap_around,
            matcher,
        )
    } else {
        ChunkStep::NotFound
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 正規表現検索のUTF-8文字境界安全性 (C-8)
    // Scenario: `(?-u)` 付きバイト単位正規表現でマルチバイト文字の途中バイトに一致するパターンを検索する
    // Given: 日本語マルチバイト文字 ("あいう") を含む TextBuffer
    // When: `(?-u)\x81` で前方検索・範囲検索・後方検索を実行する
    // Then: UTF-8 文字境界でないバイト一致はスキップされ、後続のスライスでパニックしない
    #[test]
    fn non_char_boundary_regex_matches_are_safely_skipped() {
        let buf = TextBuffer::from_text("あいう");
        let opts = DocSearchOptions {
            match_case: true,
            use_regex: true,
            whole_word: false,
        };
        let matcher = build_matcher(r"(?-u)\x81", opts).unwrap();
        assert_eq!(find_from(&matcher, "あいう", 0), None);
        assert!(find_all_in_range(&buf, r"(?-u)\x81", 0, 1, opts, 10)
            .unwrap()
            .is_empty());
        assert_eq!(
            find_backward(&buf, r"(?-u)\x81", Pos { line: 0, col: 9 }, opts, true),
            None
        );
    }

    // Feature: 複数行検索の Unicode 大文字小文字無視
    // Scenario: 非 ASCII の大文字・小文字を含む複数行パターンを大文字小文字無視で一致検出する
    // Given: "prefix ÄÖÜ\nΣigma suffix" を含むバッファ
    // When: "äöü\nσigma" を match_case=false で検索する
    // Then: 2 行にまたがる正しい開始・終了バイト位置が返る
    #[test]
    fn multiline_case_insensitive_search_supports_unicode_case_folding() {
        let buf = TextBuffer::from_text("prefix ÄÖÜ\nΣigma suffix");
        let segs = ["äöü", "σigma"];
        let found = multiline_match_at(&buf, &segs, 0, false);
        assert_eq!(
            found,
            Some((
                Pos {
                    line: 0,
                    col: "prefix ".len()
                },
                Pos {
                    line: 1,
                    col: "Σigma".len()
                }
            ))
        );
        assert_eq!(multiline_match_at(&buf, &segs, 0, true), None);
    }
}
