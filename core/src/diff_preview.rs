// 差分プレビュー用コア: 既存 merge.rs の行単位 LCS 差分を流用し、
// 選択中文書と比較先ファイルのテキスト差分をハンク単位で返す。
use crate::fileio;
use crate::merge::{self, Change, DIFF_CONTEXT_LINES};
use serde::Serialize;
use std::io;
use std::path::Path;

pub const MAX_DIFF_FILE_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum DiffPreviewStatus {
    Ok,
    NotText,
    TooLarge,
    ReadError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum DiffLineKind {
    Context,
    Removed,
    Added,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiffRow {
    pub kind: DiffLineKind,
    pub left_line: Option<usize>,
    pub right_line: Option<usize>,
    pub text: String,
    pub change_group: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiffHunk {
    pub left_start: usize,
    pub left_count: usize,
    pub right_start: usize,
    pub right_count: usize,
    pub rows: Vec<DiffRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TextDiffResult {
    pub status: DiffPreviewStatus,
    pub message: Option<String>,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub change_count: usize,
    pub fallback: bool,
    pub hunks: Vec<DiffHunk>,
}

impl TextDiffResult {
    pub(crate) fn error(status: DiffPreviewStatus, message: impl Into<String>) -> Self {
        Self {
            status,
            message: Some(message.into()),
            added_lines: 0,
            removed_lines: 0,
            change_count: 0,
            fallback: false,
            hunks: Vec::new(),
        }
    }
}

fn split_lines(text: &str) -> Vec<String> {
    text.lines().map(str::to_string).collect()
}

fn push_context_lines(
    rows: &mut Vec<DiffRow>,
    left_lines: &[String],
    left_cursor: &mut usize,
    until_left: usize,
    delta: isize,
    left_count: &mut usize,
    right_count: &mut usize,
) {
    while *left_cursor < until_left {
        let right_idx = (*left_cursor as isize + delta) as usize;
        rows.push(DiffRow {
            kind: DiffLineKind::Context,
            left_line: Some(*left_cursor + 1),
            right_line: Some(right_idx + 1),
            text: left_lines[*left_cursor].clone(),
            change_group: None,
        });
        *left_cursor += 1;
        *left_count += 1;
        *right_count += 1;
    }
}

fn build_hunk(
    left_lines: &[String],
    changes: &[Change],
    change_indices: &[usize],
    ctx_start: usize,
    ctx_end: usize,
    initial_delta: isize,
) -> DiffHunk {
    let mut rows = Vec::new();
    let mut left_cursor = ctx_start;
    let mut delta = initial_delta;
    let mut left_count = 0usize;
    let mut right_count = 0usize;

    let right_start_zero_based = (ctx_start as isize + initial_delta).max(0) as usize;

    for &change_idx in change_indices {
        let change = &changes[change_idx];
        push_context_lines(
            &mut rows,
            left_lines,
            &mut left_cursor,
            change.start,
            delta,
            &mut left_count,
            &mut right_count,
        );

        for (offset, removed_text) in left_lines[change.start..change.end].iter().enumerate() {
            let line_idx = change.start + offset;
            rows.push(DiffRow {
                kind: DiffLineKind::Removed,
                left_line: Some(line_idx + 1),
                right_line: None,
                text: removed_text.clone(),
                change_group: Some(change_idx),
            });
            left_count += 1;
        }
        let right_base = (change.start as isize + delta) as usize;
        for (offset, added_text) in change.replacement.iter().enumerate() {
            rows.push(DiffRow {
                kind: DiffLineKind::Added,
                left_line: None,
                right_line: Some(right_base + offset + 1),
                text: added_text.clone(),
                change_group: Some(change_idx),
            });
            right_count += 1;
        }
        delta += change.replacement.len() as isize - (change.end - change.start) as isize;
        left_cursor = change.end;
    }

    push_context_lines(
        &mut rows,
        left_lines,
        &mut left_cursor,
        ctx_end,
        delta,
        &mut left_count,
        &mut right_count,
    );

    DiffHunk {
        left_start: if left_count == 0 {
            ctx_start
        } else {
            ctx_start + 1
        },
        left_count,
        right_start: if right_count == 0 {
            right_start_zero_based
        } else {
            right_start_zero_based + 1
        },
        right_count,
        rows,
    }
}

pub fn compute_text_diff(left_text: &str, right_text: &str, full_context: bool) -> TextDiffResult {
    let left_lines = split_lines(left_text);
    let right_lines = split_lines(right_text);
    let (changes, fallback) = merge::diff_changes_with_fallback(&left_lines, &right_lines);

    let removed_lines: usize = changes.iter().map(|c| c.end - c.start).sum();
    let added_lines: usize = changes.iter().map(|c| c.replacement.len()).sum();
    let change_count = changes.len();

    if changes.is_empty() {
        let hunks = if full_context && !left_lines.is_empty() {
            let rows = left_lines
                .iter()
                .enumerate()
                .map(|(i, text)| DiffRow {
                    kind: DiffLineKind::Context,
                    left_line: Some(i + 1),
                    right_line: Some(i + 1),
                    text: text.clone(),
                    change_group: None,
                })
                .collect();
            vec![DiffHunk {
                left_start: 1,
                left_count: left_lines.len(),
                right_start: 1,
                right_count: left_lines.len(),
                rows,
            }]
        } else {
            Vec::new()
        };
        return TextDiffResult {
            status: DiffPreviewStatus::Ok,
            message: None,
            added_lines: 0,
            removed_lines: 0,
            change_count: 0,
            fallback: false,
            hunks,
        };
    }

    let hunks = if full_context {
        let all_indices: Vec<usize> = (0..changes.len()).collect();
        vec![build_hunk(
            &left_lines,
            &changes,
            &all_indices,
            0,
            left_lines.len(),
            0,
        )]
    } else {
        let mut hunks = Vec::new();
        let mut delta_before_change: Vec<isize> = Vec::with_capacity(changes.len());
        let mut running_delta = 0isize;
        for change in &changes {
            delta_before_change.push(running_delta);
            running_delta +=
                change.replacement.len() as isize - (change.end - change.start) as isize;
        }

        let mut group_indices: Vec<usize> = vec![0];
        let mut group_start = changes[0].start.saturating_sub(DIFF_CONTEXT_LINES);
        let mut group_end = (changes[0].end + DIFF_CONTEXT_LINES).min(left_lines.len());
        let mut group_delta = delta_before_change[0];

        for idx in 1..changes.len() {
            let next_start = changes[idx].start.saturating_sub(DIFF_CONTEXT_LINES);
            let next_end = (changes[idx].end + DIFF_CONTEXT_LINES).min(left_lines.len());
            if next_start <= group_end {
                group_indices.push(idx);
                group_end = group_end.max(next_end);
            } else {
                hunks.push(build_hunk(
                    &left_lines,
                    &changes,
                    &group_indices,
                    group_start,
                    group_end,
                    group_delta,
                ));
                group_indices = vec![idx];
                group_start = next_start;
                group_end = next_end;
                group_delta = delta_before_change[idx];
            }
        }
        hunks.push(build_hunk(
            &left_lines,
            &changes,
            &group_indices,
            group_start,
            group_end,
            group_delta,
        ));
        hunks
    };

    TextDiffResult {
        status: DiffPreviewStatus::Ok,
        message: None,
        added_lines,
        removed_lines,
        change_count,
        fallback,
        hunks,
    }
}

pub fn diff_byte_slices(
    left: &[u8],
    right: &[u8],
    full_context: bool,
    max_bytes: u64,
) -> TextDiffResult {
    if left.len() as u64 > max_bytes || right.len() as u64 > max_bytes {
        return TextDiffResult::error(
            DiffPreviewStatus::TooLarge,
            format!(
                "ファイルが上限 ({} MiB) を超えているため比較できません。",
                max_bytes / (1024 * 1024)
            ),
        );
    }
    if fileio::is_binary_bytes(left) || fileio::is_binary_bytes(right) {
        return TextDiffResult::error(
            DiffPreviewStatus::NotText,
            "バイナリファイルが変更されています。",
        );
    }
    let (left_text, _) = fileio::decode(left);
    let (right_text, _) = fileio::decode(right);
    compute_text_diff(&left_text, &right_text, full_context)
}

pub fn diff_document_with_file(
    doc_text: &str,
    target_path: &Path,
    full_context: bool,
    swap_sides: bool,
    max_bytes: u64,
) -> TextDiffResult {
    if doc_text.len() as u64 > max_bytes {
        return TextDiffResult::error(
            DiffPreviewStatus::TooLarge,
            format!(
                "選択中文書が上限 ({} MiB) を超えているため比較できません。",
                max_bytes / (1024 * 1024)
            ),
        );
    }
    if fileio::is_binary_bytes(doc_text.as_bytes()) {
        return TextDiffResult::error(
            DiffPreviewStatus::NotText,
            "選択中文書はテキストではないため比較できません。",
        );
    }

    let file = match fileio::open_shared(target_path) {
        Ok(file) => file,
        Err(err) => {
            return TextDiffResult::error(
                DiffPreviewStatus::ReadError,
                format!("比較先ファイルを開けません: {err}"),
            );
        }
    };

    let bytes = match fileio::read_locked_limit(&file, max_bytes, "too large") {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == io::ErrorKind::FileTooLarge => {
            return TextDiffResult::error(
                DiffPreviewStatus::TooLarge,
                format!(
                    "比較先ファイルが上限 ({} MiB) を超えているため比較できません。",
                    max_bytes / (1024 * 1024)
                ),
            );
        }
        Err(err) => {
            return TextDiffResult::error(
                DiffPreviewStatus::ReadError,
                format!("比較先ファイルを読み込めません: {err}"),
            );
        }
    };

    if fileio::is_binary_bytes(&bytes) {
        return TextDiffResult::error(
            DiffPreviewStatus::NotText,
            "比較先ファイルはテキストではないため比較できません。",
        );
    }

    let (target_text, _) = fileio::decode(&bytes);
    if swap_sides {
        compute_text_diff(doc_text, &target_text, full_context)
    } else {
        compute_text_diff(&target_text, doc_text, full_context)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_file(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_diff_preview_{}_{}",
            std::process::id(),
            name
        ));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }

    // Feature: 差分プレビューのテキスト比較
    // Scenario: 改行コードのみ異なるテキストは差分なしとして扱う
    // Given: LF 改行と CRLF 改行で本文が同一の2テキストがある
    // When: full_context=false と full_context=true で比較する
    // Then: 差分なしとなり、full_context=true のときだけ全文が Context として返る
    #[test]
    fn identical_text_with_different_eol_has_no_diff() {
        let left = "alpha\nbeta\ngamma\n";
        let right = "alpha\r\nbeta\r\ngamma\r\n";

        let compact = compute_text_diff(left, right, false);
        assert_eq!(compact.status, DiffPreviewStatus::Ok);
        assert_eq!(compact.added_lines, 0);
        assert_eq!(compact.removed_lines, 0);
        assert_eq!(compact.change_count, 0);
        assert!(compact.hunks.is_empty());

        let full = compute_text_diff(left, right, true);
        assert_eq!(full.hunks.len(), 1);
        assert_eq!(full.hunks[0].rows.len(), 3);
        assert!(full.hunks[0]
            .rows
            .iter()
            .all(|r| r.kind == DiffLineKind::Context));
    }

    // Feature: 差分プレビューのハンク分割と行番号
    // Scenario: 離れた変更は前後3行コンテキスト付きで別ハンクに分離される
    // Given: 12行テキストの2行目と11行目がそれぞれ変更されている
    // When: full_context=false で比較する
    // Then: 2つのハンクに分かれ、左右の行番号と change_group が正しく割り当てられる
    #[test]
    fn distant_changes_split_into_separate_hunks_with_context() {
        let left = (1..=12)
            .map(|i| format!("line{i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let mut right_lines: Vec<String> = (1..=12).map(|i| format!("line{i}")).collect();
        right_lines[1] = "line2_edited".into();
        right_lines.insert(2, "line2_added".into());
        right_lines[11] = "line11_edited".into();
        let right = right_lines.join("\n");

        let result = compute_text_diff(&left, &right, false);
        assert_eq!(result.status, DiffPreviewStatus::Ok);
        assert_eq!(result.removed_lines, 2);
        assert_eq!(result.added_lines, 3);
        assert_eq!(result.change_count, 2);
        assert_eq!(result.hunks.len(), 2);

        // 1つ目のハンク: 1行目〜5行目（2行目の置換+1行追加）
        let h0 = &result.hunks[0];
        assert_eq!(h0.left_start, 1);
        assert_eq!(h0.right_start, 1);
        assert!(h0.rows.iter().any(|r| r.kind == DiffLineKind::Removed
            && r.left_line == Some(2)
            && r.change_group == Some(0)));
        assert!(h0.rows.iter().any(|r| r.kind == DiffLineKind::Added
            && r.right_line == Some(3)
            && r.change_group == Some(0)));

        // 2つ目のハンク: 左8行目〜12行目、右は+1行ずれて9行目〜13行目
        let h1 = &result.hunks[1];
        assert_eq!(h1.left_start, 8);
        assert_eq!(h1.right_start, 9);
        assert!(h1.rows.iter().any(|r| r.kind == DiffLineKind::Removed
            && r.left_line == Some(11)
            && r.change_group == Some(1)));
        assert!(h1.rows.iter().any(|r| r.kind == DiffLineKind::Added
            && r.right_line == Some(12)
            && r.change_group == Some(1)));
    }

    // Feature: 差分プレビューのファイル比較と左右入替・文字コード自動判定
    // Scenario: 既定は比較先ファイルが左(-)、選択中文書が右(+)になり、swap_sides で反転する
    // Given: Shift-JIS で保存された比較先ファイルがある
    // When: swap_sides=false と swap_sides=true で選択中文書と比較する
    // Then: 文字コードが自動判定され、左右の削除・追加が指定通りになる
    #[test]
    fn file_diff_supports_sjis_and_swap_sides() {
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("あいう\n旧行\n");
        let path = temp_file("sjis.txt", &sjis);

        let normal =
            diff_document_with_file("あいう\n新行\n", &path, false, false, MAX_DIFF_FILE_BYTES);
        assert_eq!(normal.status, DiffPreviewStatus::Ok);
        assert!(normal.hunks[0]
            .rows
            .iter()
            .any(|r| r.kind == DiffLineKind::Removed && r.text == "旧行"));
        assert!(normal.hunks[0]
            .rows
            .iter()
            .any(|r| r.kind == DiffLineKind::Added && r.text == "新行"));

        let swapped =
            diff_document_with_file("あいう\n新行\n", &path, false, true, MAX_DIFF_FILE_BYTES);
        assert_eq!(swapped.status, DiffPreviewStatus::Ok);
        assert!(swapped.hunks[0]
            .rows
            .iter()
            .any(|r| r.kind == DiffLineKind::Removed && r.text == "新行"));
        assert!(swapped.hunks[0]
            .rows
            .iter()
            .any(|r| r.kind == DiffLineKind::Added && r.text == "旧行"));

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    // Feature: 差分プレビューの対象外ファイル判定
    // Scenario: バイナリファイルとサイズ上限超過ファイルは専用ステータスを返す
    // Given: NUL バイトを含むバイナリファイルと上限超過ファイルがある
    // When: diff_document_with_file を呼ぶ
    // Then: それぞれ NotText / TooLarge を返す
    #[test]
    fn rejects_binary_and_too_large_files() {
        let bin_path = temp_file("bin.dat", b"abc\0def");
        let bin_res = diff_document_with_file("abc", &bin_path, false, false, MAX_DIFF_FILE_BYTES);
        assert_eq!(bin_res.status, DiffPreviewStatus::NotText);
        let _ = fs::remove_dir_all(bin_path.parent().unwrap());

        let large_path = temp_file("large.txt", b"0123456789abcdef");
        let large_res = diff_document_with_file("abc", &large_path, false, false, 8);
        assert_eq!(large_res.status, DiffPreviewStatus::TooLarge);

        let doc_large = diff_document_with_file("0123456789", &large_path, false, false, 8);
        assert_eq!(doc_large.status, DiffPreviewStatus::TooLarge);
        let _ = fs::remove_dir_all(large_path.parent().unwrap());
    }
}
