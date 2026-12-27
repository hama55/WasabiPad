// テキストバッファ: 通常は行単位 Vec<String>、巨大ファイルは seek_read ベース (hugebuf)。
// 内部 UTF-8、\r は持たない。
use crate::hugebuf::{BackgroundIndexer, HugeBuf, HugeSearchSnapshot};
use std::borrow::Cow;
use std::collections::BTreeSet;
use std::sync::Arc;

pub use crate::primitives::Pos;

#[derive(Clone)]
pub enum TextSnapshot {
    Small(Arc<Vec<String>>),
    Huge(HugeSearchSnapshot),
}

pub enum Store {
    Small(Arc<Vec<String>>),
    Huge(Box<HugeBuf>),
}

pub struct TextBuffer {
    pub store: Store,
    image_tag_lines: BTreeSet<usize>,
}

impl Default for TextBuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl TextBuffer {
    pub fn new() -> Self {
        TextBuffer {
            store: Store::Small(Arc::new(vec![String::new()])),
            image_tag_lines: BTreeSet::new(),
        }
    }

    pub fn from_text(text: &str) -> Self {
        let mut lines: Vec<String> = text
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l).to_string())
            .collect();
        if lines.is_empty() {
            lines.push(String::new());
        }
        let image_tag_lines = lines
            .iter()
            .enumerate()
            .filter_map(|(i, line)| Self::has_image_tag(line).then_some(i))
            .collect();
        TextBuffer {
            store: Store::Small(Arc::new(lines)),
            image_tag_lines,
        }
    }

    pub fn from_huge(h: HugeBuf) -> Self {
        TextBuffer {
            store: Store::Huge(Box::new(h)),
            image_tag_lines: BTreeSet::new(),
        }
    }

    pub(crate) fn has_image_tag(text: &str) -> bool {
        text.as_bytes()
            .windows(4)
            .any(|part| part.eq_ignore_ascii_case(b"<img"))
    }

    pub(crate) fn preceding_image_tag_line(&self, line: usize) -> Option<usize> {
        match &self.store {
            Store::Small(_) => self.image_tag_lines.range(..=line).next_back().copied(),
            Store::Huge(h) => {
                let total = h.line_count();
                if total == 0 {
                    return None;
                }
                let start = line.min(total - 1);
                let min_line = start.saturating_sub(crate::primitives::MAX_IMAGE_TAG_SCAN_LINES);
                let mut scanned_bytes = 0usize;
                for current in (min_line..=start).rev() {
                    let text = h.line(current);
                    scanned_bytes = scanned_bytes.saturating_add(text.len() + 1);
                    if Self::has_image_tag(&text) {
                        return Some(current);
                    }
                    if scanned_bytes >= crate::primitives::MAX_IMAGE_TAG_SCAN_BYTES {
                        break;
                    }
                }
                None
            }
        }
    }

    fn update_image_tag_lines(&mut self, first: usize, old_last: usize, new_last: usize) {
        if self.is_huge() {
            return;
        }
        self.image_tag_lines = self
            .image_tag_lines
            .iter()
            .filter_map(|&line| {
                if line < first {
                    Some(line)
                } else if line > old_last {
                    Some(line - old_last + new_last)
                } else {
                    None
                }
            })
            .collect();
        for line in first..=new_last {
            if Self::has_image_tag(&self.line(line)) {
                self.image_tag_lines.insert(line);
            }
        }
    }

    pub fn is_huge(&self) -> bool {
        matches!(self.store, Store::Huge(_))
    }

    pub fn search_snapshot(&self) -> TextSnapshot {
        match &self.store {
            Store::Small(lines) => TextSnapshot::Small(Arc::clone(lines)),
            Store::Huge(h) => TextSnapshot::Huge(h.search_snapshot()),
        }
    }

    pub(crate) fn has_backing_file(&self) -> bool {
        match &self.store {
            Store::Small(_) => true,
            Store::Huge(h) => h.has_backing_file(),
        }
    }

    pub(crate) fn release_backing_file(&mut self) -> bool {
        match &mut self.store {
            Store::Small(_) => false,
            Store::Huge(h) => h.release_backing_file(),
        }
    }

    pub(crate) fn restore_backing_file(&mut self, file: std::fs::File) -> std::io::Result<()> {
        match &mut self.store {
            Store::Small(_) => Ok(()),
            Store::Huge(h) => h.restore_backing_file(file),
        }
    }

    pub fn line_count(&self) -> usize {
        match &self.store {
            Store::Small(lines) => lines.len(),
            Store::Huge(h) => h.line_count(),
        }
    }

    pub fn indexed_line_count(&self) -> usize {
        match &self.store {
            Store::Small(lines) => lines.len(),
            Store::Huge(h) => h.indexed_line_count(),
        }
    }

    pub fn is_index_complete(&self) -> bool {
        match &self.store {
            Store::Small(_) => true,
            Store::Huge(h) => h.is_index_complete(),
        }
    }

    pub fn index_id(&self) -> u64 {
        match &self.store {
            Store::Small(_) => 0,
            Store::Huge(h) => h.index_id(),
        }
    }

    pub fn wait_for_index(&self) -> std::io::Result<()> {
        match &self.store {
            Store::Small(_) => Ok(()),
            Store::Huge(h) => h.wait_for_index(),
        }
    }

    pub fn wait_for_index_progress(&self, timeout: std::time::Duration) {
        if let Store::Huge(h) = &self.store {
            h.wait_for_index_progress(timeout);
        }
    }

    pub fn take_background_indexer(&self) -> Option<BackgroundIndexer> {
        match &self.store {
            Store::Small(_) => None,
            Store::Huge(h) => h.take_background_indexer(),
        }
    }

    pub fn line(&self, i: usize) -> Cow<'_, str> {
        match &self.store {
            Store::Small(lines) => Cow::Borrowed(&lines[i]),
            Store::Huge(h) => Cow::Owned(h.line(i)),
        }
    }

    #[cfg(test)]
    pub fn line_len(&self, i: usize) -> usize {
        match &self.store {
            Store::Small(lines) => lines[i].len(),
            Store::Huge(h) => h.line(i).len(),
        }
    }

    // テスト用
    #[cfg(test)]
    pub fn small_lines(&self) -> Option<&Vec<String>> {
        match &self.store {
            Store::Small(lines) => Some(lines.as_ref()),
            Store::Huge(_) => None,
        }
    }

    // text は '\n' 区切り可。挿入後の終端位置を返す
    pub fn insert(&mut self, pos: Pos, text: &str) -> Pos {
        let end = self.insert_inner(pos, text);
        self.update_image_tag_lines(pos.line, pos.line, end.line);
        end
    }

    fn insert_inner(&mut self, pos: Pos, text: &str) -> Pos {
        match &mut self.store {
            Store::Small(lines) => {
                let lines = Arc::make_mut(lines);
                if !text.contains('\n') {
                    lines[pos.line].insert_str(pos.col, text);
                    return Pos {
                        line: pos.line,
                        col: pos.col + text.len(),
                    };
                }
                let tail = lines[pos.line].split_off(pos.col);
                let mut it = text.split('\n');
                let first = it.next().unwrap();
                lines[pos.line].push_str(first);
                let mut cur = pos.line;
                for seg in it {
                    cur += 1;
                    lines.insert(cur, seg.to_string());
                }
                let end = Pos {
                    line: cur,
                    col: lines[cur].len(),
                };
                lines[cur].push_str(&tail);
                end
            }
            Store::Huge(h) => h.insert(pos, text),
        }
    }

    // 削除したテキストを返す ('\n' 区切り)
    pub fn delete(&mut self, start: Pos, end: Pos) -> String {
        let removed = self.delete_inner(start, end);
        self.update_image_tag_lines(start.line, end.line, start.line);
        removed
    }

    fn delete_inner(&mut self, start: Pos, end: Pos) -> String {
        match &mut self.store {
            Store::Small(lines) => {
                let lines = Arc::make_mut(lines);
                if start.line == end.line {
                    return lines[start.line].drain(start.col..end.col).collect();
                }
                let mut removed = String::new();
                removed.push_str(&lines[start.line][start.col..]);
                removed.push('\n');
                for l in &lines[start.line + 1..end.line] {
                    removed.push_str(l);
                    removed.push('\n');
                }
                removed.push_str(&lines[end.line][..end.col]);
                let tail = lines[end.line][end.col..].to_string();
                lines[start.line].truncate(start.col);
                lines[start.line].push_str(&tail);
                lines.drain(start.line + 1..=end.line);
                removed
            }
            Store::Huge(h) => h.delete(start, end),
        }
    }

    pub fn range_text(&self, start: Pos, end: Pos) -> String {
        match &self.store {
            Store::Small(lines) => {
                if start.line == end.line {
                    return lines[start.line][start.col..end.col].to_string();
                }
                let mut s = String::new();
                s.push_str(&lines[start.line][start.col..]);
                s.push('\n');
                for l in &lines[start.line + 1..end.line] {
                    s.push_str(l);
                    s.push('\n');
                }
                s.push_str(&lines[end.line][..end.col]);
                s
            }
            Store::Huge(h) => h.range_text(start, end),
        }
    }

    // pos に text を挿入した場合の終端位置 (undo 用、変更なし)
    pub fn end_of_insert(pos: Pos, text: &str) -> Pos {
        match text.rfind('\n') {
            None => Pos {
                line: pos.line,
                col: pos.col + text.len(),
            },
            Some(i) => Pos {
                line: pos.line + text.matches('\n').count(),
                col: text.len() - i - 1,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(b: &TextBuffer) -> &Vec<String> {
        b.small_lines().unwrap()
    }

    #[test]
    fn insert_delete_roundtrip() {
        let mut b = TextBuffer::from_text("あいう\nabc");
        let end = b.insert(Pos { line: 0, col: 3 }, "X\nY");
        assert_eq!(lines(&b), &vec!["あX", "Yいう", "abc"]);
        assert_eq!(end, Pos { line: 1, col: 1 });
        let removed = b.delete(Pos { line: 0, col: 3 }, end);
        assert_eq!(removed, "X\nY");
        assert_eq!(lines(&b), &vec!["あいう", "abc"]);
    }

    #[test]
    fn end_of_insert_matches() {
        let mut b = TextBuffer::from_text("hello");
        let p = Pos { line: 0, col: 2 };
        let t = "aa\nbb\ncc";
        let end = b.insert(p, t);
        assert_eq!(end, TextBuffer::end_of_insert(p, t));
    }

    // Feature: 図タグ位置の追従
    // Given: 大文字の img タグがある文書
    // When: 前に行を挿入し、タグを削除して戻す
    // Then: 位置索引が実際の本文に一致する
    #[test]
    fn image_tag_index_follows_edits() {
        let mut b = TextBuffer::from_text("head\n<IMG src=\"x\">\nend");
        assert_eq!(b.preceding_image_tag_line(2), Some(1));
        b.insert(Pos { line: 0, col: 0 }, "new\n");
        assert_eq!(b.preceding_image_tag_line(3), Some(2));
        let removed = b.delete(Pos { line: 2, col: 0 }, Pos { line: 2, col: 4 });
        assert_eq!(b.preceding_image_tag_line(3), None);
        b.insert(Pos { line: 2, col: 0 }, &removed);
        assert_eq!(b.preceding_image_tag_line(3), Some(2));
    }
}
