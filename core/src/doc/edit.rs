use super::*;

impl Doc {
    pub(super) fn clear_replace_progress(&mut self) {
        if self.replace_progress.is_some() {
            let _ = search_replace::replace_all_cancel(&mut self.undo, &mut self.replace_progress);
        }
    }

    // 範囲[start,end)を削除して text を挿入する統一プリミティブ。
    // 挿入=start==end, 削除=text空, 置換=両方。位置は char 単位。
    pub fn edit(
        &mut self,
        start: PosC,
        end: PosC,
        caret_before: PosC,
        text: &str,
        coalesce: bool,
    ) -> Option<EditResult> {
        // 閲覧専用文書は「編集できた」と嘘をつかず None を返す (呼び出し側でエラーにする)
        if self.is_view_only() {
            return None;
        }
        let indexed = self.buf.indexed_line_count();
        if start.line >= indexed || end.line >= indexed {
            return None;
        }
        self.clear_replace_progress();
        let (s, e) = {
            let a = self.to_byte(start);
            let b = self.to_byte(end);
            if a <= b {
                (a, b)
            } else {
                (b, a)
            }
        };
        let cb = self.to_byte(caret_before);
        let text = normalize_newlines(text);
        self.pending_merge = None;
        let after = editing::apply_edit(&mut self.buf, &mut self.undo, s, e, cb, &text, coalesce);
        self.bump_edit_seq();
        Some(EditResult {
            caret: self.to_char(after),
            line_count: self.buf.line_count(),
        })
    }

    pub fn try_edit_many(
        &mut self,
        items: Vec<EditManyItem>,
        caret_before: PosC,
        primary_index: usize,
    ) -> Result<EditManyResult, &'static str> {
        if self.is_view_only() {
            return Err("閲覧専用の文書は編集できません");
        }
        if items.is_empty() {
            return Ok(EditManyResult {
                carets: Vec::new(),
                line_count: self.buf.line_count(),
            });
        }
        self.clear_replace_progress();
        self.pending_merge = None;
        let cb = self.to_byte(caret_before);
        let byte_items = items
            .into_iter()
            .enumerate()
            .map(|(index, item)| ByteEdit {
                index,
                start: self.to_byte(item.start),
                end: self.to_byte(item.end),
                text: normalize_newlines(&item.text).into_owned(),
            })
            .collect();
        let result =
            editing::apply_edit_many(&mut self.buf, &mut self.undo, byte_items, cb, primary_index)
                .ok_or("編集範囲が不正または重複しています")?;
        self.bump_edit_seq();
        Ok(EditManyResult {
            carets: result
                .carets
                .into_iter()
                .map(|caret| self.to_char(caret))
                .collect(),
            line_count: result.line_count,
        })
    }

    pub fn edit_many(
        &mut self,
        items: Vec<EditManyItem>,
        caret_before: PosC,
        primary_index: usize,
    ) -> Option<EditManyResult> {
        self.try_edit_many(items, caret_before, primary_index).ok()
    }

    pub fn undo(&mut self) -> Option<EditResult> {
        self.clear_replace_progress();
        let caret = editing::undo(&mut self.buf, &mut self.undo)?;
        self.pending_merge = None;
        self.bump_edit_seq();
        Some(EditResult {
            caret: self.to_char(caret),
            line_count: self.buf.line_count(),
        })
    }

    pub fn redo(&mut self) -> Option<EditResult> {
        self.clear_replace_progress();
        let caret = editing::redo(&mut self.buf, &mut self.undo)?;
        self.pending_merge = None;
        self.bump_edit_seq();
        Some(EditResult {
            caret: self.to_char(caret),
            line_count: self.buf.line_count(),
        })
    }

    // 後方検索(前へ)は単発フルスキャン。前方検索(次へ)はチャンク分割エンジンで

    pub(super) fn to_byte(&self, p: PosC) -> Pos {
        let n = self.buf.line_count();
        if n == 0 {
            return Pos { line: 0, col: 0 };
        }
        let line = p.line.min(n - 1);
        let s = self.buf.line(line);
        let col = s
            .char_indices()
            .nth(p.col)
            .map(|(i, _)| i)
            .unwrap_or_else(|| s.len());
        Pos { line, col }
    }

    pub fn markdown_fence_state_before(&self, line: usize) -> Option<MarkdownFenceState> {
        const MAX_MARKDOWN_FENCE_SCAN_LINES: usize = 10_000;
        let limit = line.min(self.buf.indexed_line_count());
        if self.buf.is_huge() && limit > MAX_MARKDOWN_FENCE_SCAN_LINES {
            return None;
        }
        let mut state: Option<MarkdownFenceState> = None;
        for index in 0..limit {
            let text = self.buf.line(index);
            let Some((fence_char, marker_len, rest)) = markdown_fence_at_start(&text) else {
                continue;
            };
            match state {
                None => {
                    state = Some(MarkdownFenceState {
                        char: fence_char,
                        length: marker_len,
                    });
                }
                Some(active) => {
                    if active.char == fence_char
                        && marker_len >= active.length
                        && rest.trim().is_empty()
                    {
                        state = None;
                    }
                }
            }
        }
        state
    }

    pub(super) fn to_char(&self, p: Pos) -> PosC {
        if p.line >= self.buf.line_count() {
            return PosC {
                line: p.line,
                col: 0,
            };
        }
        let s = self.buf.line(p.line);
        let end = s.floor_char_boundary(p.col.min(s.len()));
        let col = s[..end].chars().count();
        PosC { line: p.line, col }
    }
}

fn markdown_fence_at_start(line: &str) -> Option<(MarkdownFenceChar, usize, &str)> {
    let bytes = line.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() && index < 3 && matches!(bytes[index], b' ' | b'\t') {
        index += 1;
    }
    let first = *bytes.get(index)?;
    let fence_char = match first {
        b'`' => MarkdownFenceChar::Backtick,
        b'~' => MarkdownFenceChar::Tilde,
        _ => return None,
    };
    let start = index;
    while index < bytes.len() && bytes[index] == first {
        index += 1;
    }
    let marker_len = index - start;
    if marker_len < 3 {
        return None;
    }
    Some((fence_char, marker_len, &line[index..]))
}

// ---- 検索 ----
// 単一行に収まるパターンの1行内マッチ判定
