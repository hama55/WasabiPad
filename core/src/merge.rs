// 開いた時点の本文を基準にした行単位の3-wayマージ。
// 競合時はWasabiPad側を採用し、外部側の変更はプレビューに残す。
use crate::document_types::{ExternalMergeChange, ExternalMergeContextLine, ExternalMergePreview};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Change {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) replacement: Vec<String>,
}

pub(crate) struct MergeResult {
    pub(crate) merged: Vec<String>,
    pub(crate) preview: ExternalMergePreview,
}

const MAX_LCS_CELLS: usize = 2_000_000;
pub(crate) const DIFF_CONTEXT_LINES: usize = 3;

fn diff_changes(base: &[String], variant: &[String]) -> Vec<Change> {
    diff_changes_with_fallback(base, variant).0
}

pub(crate) fn diff_changes_with_fallback(base: &[String], variant: &[String]) -> (Vec<Change>, bool) {
    let mut prefix = 0;
    let min_len = base.len().min(variant.len());
    while prefix < min_len && base[prefix] == variant[prefix] {
        prefix += 1;
    }
    let mut base_end = base.len();
    let mut variant_end = variant.len();
    while base_end > prefix && variant_end > prefix && base[base_end - 1] == variant[variant_end - 1] {
        base_end -= 1;
        variant_end -= 1;
    }
    if prefix == base_end && prefix == variant_end {
        return (Vec::new(), false);
    }
    if prefix == base_end {
        return (
            vec![Change {
                start: prefix,
                end: prefix,
                replacement: variant[prefix..variant_end].to_vec(),
            }],
            false,
        );
    }
    if prefix == variant_end {
        return (
            vec![Change {
                start: prefix,
                end: base_end,
                replacement: Vec::new(),
            }],
            false,
        );
    }

    let base_mid = &base[prefix..base_end];
    let variant_mid = &variant[prefix..variant_end];
    let Some(cells) = (base_mid.len() + 1).checked_mul(variant_mid.len() + 1) else {
        return (
            vec![Change {
                start: prefix,
                end: base_end,
                replacement: variant_mid.to_vec(),
            }],
            true,
        );
    };
    if cells > MAX_LCS_CELLS {
        return (
            vec![Change {
                start: prefix,
                end: base_end,
                replacement: variant_mid.to_vec(),
            }],
            true,
        );
    }

    let mut lcs = vec![vec![0usize; variant_mid.len() + 1]; base_mid.len() + 1];
    for i in (0..base_mid.len()).rev() {
        for j in (0..variant_mid.len()).rev() {
            lcs[i][j] = if base_mid[i] == variant_mid[j] {
                lcs[i + 1][j + 1] + 1
            } else {
                lcs[i + 1][j].max(lcs[i][j + 1])
            };
        }
    }

    let mut changes = Vec::new();
    let mut active: Option<Change> = None;
    let mut i = 0;
    let mut j = 0;
    while i < base_mid.len() || j < variant_mid.len() {
        if i < base_mid.len() && j < variant_mid.len() && base_mid[i] == variant_mid[j] {
            if let Some(change) = active.take() {
                changes.push(change);
            }
            i += 1;
            j += 1;
        } else if j == variant_mid.len()
            || (i < base_mid.len() && lcs[i + 1][j] >= lcs[i][j + 1])
        {
            let change = active.get_or_insert_with(|| Change {
                start: prefix + i,
                end: prefix + i,
                replacement: Vec::new(),
            });
            change.end = prefix + i + 1;
            i += 1;
        } else {
            let change = active.get_or_insert_with(|| Change {
                start: prefix + i,
                end: prefix + i,
                replacement: Vec::new(),
            });
            change.replacement.push(variant_mid[j].clone());
            j += 1;
        }
    }
    if let Some(change) = active {
        changes.push(change);
    }
    (changes, false)
}

fn changes_overlap(a: &Change, b: &Change) -> bool {
    if a.start == a.end && b.start == b.end {
        return a.start == b.start;
    }
    if a.start == a.end {
        return a.start > b.start && a.start < b.end;
    }
    if b.start == b.end {
        return b.start > a.start && b.start < a.end;
    }
    a.start < b.end && b.start < a.end
}

fn touches_group(change: &Change, start: usize, end: usize) -> bool {
    if change.start == change.end {
        return change.start >= start && change.start <= end;
    }
    change.start < end && start < change.end
}

fn value_for_range(
    base: &[String],
    changes: &[Change],
    start: usize,
    end: usize,
) -> Vec<String> {
    let mut value = Vec::new();
    let mut base_pos = start;
    for change in changes {
        if change.start > base_pos {
            value.extend_from_slice(&base[base_pos..change.start.min(end)]);
        }
        value.extend(change.replacement.iter().cloned());
        base_pos = base_pos.max(change.end);
    }
    if base_pos < end {
        value.extend_from_slice(&base[base_pos..end]);
    }
    value
}

fn append_base(merged: &mut Vec<String>, base: &[String], from: usize, to: usize) {
    if from < to {
        merged.extend_from_slice(&base[from..to]);
    }
}

fn variant_line_at(changes: &[Change], base_pos: usize, include_insertion_at_pos: bool) -> usize {
    let mut base_cursor = 0;
    let mut variant_cursor = 0;
    for change in changes {
        if change.start > base_pos {
            break;
        }
        if change.start > base_cursor {
            variant_cursor += change.start - base_cursor;
            base_cursor = change.start;
        }
        if change.start == base_pos && change.start == change.end {
            if include_insertion_at_pos {
                variant_cursor += change.replacement.len();
            }
            break;
        }
        if change.end > base_pos {
            break;
        }
        variant_cursor += change.replacement.len();
        base_cursor = change.end;
    }
    variant_cursor += base_pos.saturating_sub(base_cursor);
    variant_cursor + 1
}

fn variant_start_line(changes: &[Change], base_pos: usize) -> usize {
    variant_line_at(changes, base_pos, false)
}

fn variant_context_line(changes: &[Change], base_pos: usize) -> usize {
    variant_line_at(changes, base_pos, true)
}

fn context_bounds(
    mine_changes: &[Change],
    theirs_changes: &[Change],
    start: usize,
    end: usize,
    from: usize,
    to: usize,
) -> (usize, usize) {
    let previous_end = mine_changes
        .iter()
        .chain(theirs_changes.iter())
        .filter(|change| {
            change.end <= start && !(change.start == start && change.end == end)
        })
        .map(|change| change.end)
        .max()
        .unwrap_or(0);
    let next_start = mine_changes
        .iter()
        .chain(theirs_changes.iter())
        .filter(|change| {
            change.start >= end && !(change.start == start && change.end == end)
        })
        .map(|change| change.start)
        .min()
        .unwrap_or(usize::MAX);
    (from.max(previous_end), to.min(next_start))
}

fn context_lines(
    base: &[String],
    mine_changes: &[Change],
    theirs_changes: &[Change],
    change_start: usize,
    change_end: usize,
    from: usize,
    to: usize,
) -> Vec<ExternalMergeContextLine> {
    let (from, to) = context_bounds(
        mine_changes,
        theirs_changes,
        change_start,
        change_end,
        from,
        to,
    );
    (from..to)
        .map(|index| ExternalMergeContextLine {
            text: base[index].clone(),
            mine_line: variant_context_line(mine_changes, index),
            theirs_line: variant_context_line(theirs_changes, index),
        })
        .collect()
}

fn after_context_lines(
    base: &[String],
    mine_changes: &[Change],
    theirs_changes: &[Change],
    start: usize,
    end: usize,
) -> Vec<ExternalMergeContextLine> {
    let next_start = mine_changes
        .iter()
        .chain(theirs_changes.iter())
        .filter(|change| !(change.start == start && change.end == end) && change.start >= end)
        .map(|change| change.start)
        .min();
    if next_start.is_some_and(|next| {
        next.saturating_sub(end) <= DIFF_CONTEXT_LINES * 2
    }) {
        return Vec::new();
    }
    context_lines(
        base,
        mine_changes,
        theirs_changes,
        start,
        end,
        end,
        (end + DIFF_CONTEXT_LINES).min(base.len()),
    )
}

#[allow(clippy::too_many_arguments)]
fn add_preview(
    preview: &mut ExternalMergePreview,
    base: &[String],
    mine_changes: &[Change],
    theirs_changes: &[Change],
    start: usize,
    end: usize,
    mine_start_line: usize,
    theirs_start_line: usize,
    mine: Vec<String>,
    theirs: Vec<String>,
    conflict: bool,
) {
    let original = &base[start..end];
    if !conflict && theirs == original {
        return;
    }
    if mine == theirs {
        return;
    }
    if conflict {
        preview.conflict_count += 1;
    }
    preview.changes.push(ExternalMergeChange {
        start_line: start + 1,
        mine_start_line,
        theirs_start_line,
        before: context_lines(
            base,
            mine_changes,
            theirs_changes,
            start,
            end,
            start.saturating_sub(DIFF_CONTEXT_LINES),
            start,
        ),
        mine,
        theirs,
        after: after_context_lines(base, mine_changes, theirs_changes, start, end),
        conflict,
    });
}

pub(crate) fn three_way(base: &[String], mine: &[String], theirs: &[String]) -> MergeResult {
    let mine_changes = diff_changes(base, mine);
    let theirs_changes = diff_changes(base, theirs);
    let mut merged = Vec::new();
    let mut preview = ExternalMergePreview {
        changes: Vec::new(),
        conflict_count: 0,
    };
    let mut mine_index = 0;
    let mut theirs_index = 0;
    let mut base_pos = 0;

    while mine_index < mine_changes.len() || theirs_index < theirs_changes.len() {
        let Some(mine_change) = mine_changes.get(mine_index) else {
            let theirs_change = &theirs_changes[theirs_index];
            append_base(&mut merged, base, base_pos, theirs_change.start);
            merged.extend(theirs_change.replacement.iter().cloned());
            add_preview(
                &mut preview,
                base,
                &mine_changes,
                &theirs_changes,
                theirs_change.start,
                theirs_change.end,
                variant_start_line(&mine_changes, theirs_change.start),
                variant_start_line(&theirs_changes, theirs_change.start),
                base[theirs_change.start..theirs_change.end].to_vec(),
                theirs_change.replacement.clone(),
                false,
            );
            base_pos = theirs_change.end;
            theirs_index += 1;
            continue;
        };
        let Some(theirs_change) = theirs_changes.get(theirs_index) else {
            append_base(&mut merged, base, base_pos, mine_change.start);
            merged.extend(mine_change.replacement.iter().cloned());
            base_pos = mine_change.end;
            mine_index += 1;
            continue;
        };

        if !changes_overlap(mine_change, theirs_change) {
            if mine_change.start < theirs_change.start
                || (mine_change.start == theirs_change.start && mine_change.start == mine_change.end)
            {
                append_base(&mut merged, base, base_pos, mine_change.start);
                merged.extend(mine_change.replacement.iter().cloned());
                base_pos = mine_change.end;
                mine_index += 1;
            } else {
                append_base(&mut merged, base, base_pos, theirs_change.start);
                merged.extend(theirs_change.replacement.iter().cloned());
                add_preview(
                    &mut preview,
                    base,
                    &mine_changes,
                    &theirs_changes,
                    theirs_change.start,
                    theirs_change.end,
                    variant_start_line(&mine_changes, theirs_change.start),
                    variant_start_line(&theirs_changes, theirs_change.start),
                    base[theirs_change.start..theirs_change.end].to_vec(),
                    theirs_change.replacement.clone(),
                    false,
                );
                base_pos = theirs_change.end;
                theirs_index += 1;
            }
            continue;
        }

        let group_start = mine_change.start.min(theirs_change.start);
        let mut group_end = mine_change.end.max(theirs_change.end);
        let mine_start = mine_index;
        let theirs_start = theirs_index;
        loop {
            let mut expanded = false;
            while let Some(change) = mine_changes.get(mine_index) {
                if !touches_group(change, group_start, group_end) {
                    break;
                }
                group_end = group_end.max(change.end);
                mine_index += 1;
                expanded = true;
            }
            while let Some(change) = theirs_changes.get(theirs_index) {
                if !touches_group(change, group_start, group_end) {
                    break;
                }
                group_end = group_end.max(change.end);
                theirs_index += 1;
                expanded = true;
            }
            if !expanded {
                break;
            }
        }

        let mine_value = value_for_range(
            base,
            &mine_changes[mine_start..mine_index],
            group_start,
            group_end,
        );
        let theirs_value = value_for_range(
            base,
            &theirs_changes[theirs_start..theirs_index],
            group_start,
            group_end,
        );
        append_base(&mut merged, base, base_pos, group_start);
        merged.extend(mine_value.iter().cloned());
        add_preview(
            &mut preview,
            base,
            &mine_changes,
            &theirs_changes,
            group_start,
            group_end,
            variant_start_line(&mine_changes, group_start),
            variant_start_line(&theirs_changes, group_start),
            mine_value,
            theirs_value,
            true,
        );
        base_pos = group_end;
    }
    append_base(&mut merged, base, base_pos, base.len());

    MergeResult { merged, preview }
}

#[cfg(test)]
mod tests {
    use super::three_way;

    fn lines(text: &str) -> Vec<String> {
        text.lines().map(str::to_string).collect()
    }

    // Feature: 外部変更の3-wayマージ
    // Scenario: 自分と外部が別の行を変更する
    // Given: 開いた時点の本文と、自分側/外部側の別行変更
    // When: three_wayを呼ぶ
    // Then: 両方の変更を取り込む
    #[test]
    fn merges_non_overlapping_changes() {
        let result = three_way(
            &lines("a\nb\nc"),
            &lines("a\n私のb\nc"),
            &lines("a\nb\n外部のc"),
        );

        assert_eq!(result.merged, lines("a\n私のb\n外部のc"));
        assert_eq!(result.preview.changes.len(), 1);
        assert_eq!(result.preview.conflict_count, 0);
    }

    // Feature: 外部変更の3-wayマージ
    // Scenario: 同じ行を双方が変更する
    // Given: 開いた時点の本文と、同じ行への異なる変更
    // When: three_wayを呼ぶ
    // Then: 自分側を残し、競合を1件返す
    #[test]
    fn keeps_mine_on_conflict() {
        let result = three_way(
            &lines("a\nb\nc"),
            &lines("a\n私のb\nc"),
            &lines("a\n外部のb\nc"),
        );

        assert_eq!(result.merged, lines("a\n私のb\nc"));
        assert_eq!(result.preview.conflict_count, 1);
        assert!(result.preview.changes[0].conflict);
    }

    // Feature: 外部変更のプレビュー
    // Scenario: 自分だけが変更した行がある
    // Given: 外部側は基準本文のまま、自分側だけが変更
    // When: three_wayを呼ぶ
    // Then: 外部変更としては表示しない
    #[test]
    fn hides_mine_only_changes_from_external_preview() {
        let result = three_way(
            &lines("a\nb"),
            &lines("私のa\nb"),
            &lines("a\nb"),
        );

        assert_eq!(result.merged, lines("私のa\nb"));
        assert!(result.preview.changes.is_empty());
    }

    // Feature: 外部変更の差分コンテキスト
    // Scenario: 外部変更の前後に未変更行がある
    // Given: 基準本文と1行だけの外部変更
    // When: three_wayのプレビューを作る
    // Then: 変更の前後3行以内をコンテキストとして返す
    #[test]
    fn includes_context_around_external_change() {
        let result = three_way(
            &lines("a\nb\nc\nd\ne\nf\ng"),
            &lines("a\nb\nc\nd\ne\nf\ng"),
            &lines("a\nb\n外部のc\nd\ne\nf\ng"),
        );

        let change = &result.preview.changes[0];
        assert_eq!(
            change.before.iter().map(|line| line.text.clone()).collect::<Vec<_>>(),
            lines("a\nb")
        );
        assert_eq!(
            change.after.iter().map(|line| line.text.clone()).collect::<Vec<_>>(),
            lines("d\ne\nf")
        );
    }

    // Feature: 外部変更の左右行番号
    // Scenario: 自分側に先行する行追加がある
    // Given: 外部変更より前に自分側だけが1行追加されている
    // When: three_wayのプレビューを作る
    // Then: 左右それぞれの実文書上の開始行を返す
    #[test]
    fn reports_side_specific_start_lines() {
        let result = three_way(
            &lines("a\nb\nc\nd"),
            &lines("a\n自分の追加\nb\nc\nd"),
            &lines("a\nb\n外部のc\nd"),
        );

        let change = &result.preview.changes[0];
        assert_eq!(change.start_line, 3);
        assert_eq!(change.mine_start_line, 4);
        assert_eq!(change.theirs_start_line, 3);
    }

    // Feature: 外部変更の差分コンテキスト
    // Scenario: 複数の変更が近接している
    // Given: 変更間隔がコンテキスト行数より短い本文
    // When: three_wayのプレビューを作る
    // Then: 変更行を別の変更のコンテキストとして重複表示しない
    #[test]
    fn avoids_duplicate_context_between_nearby_changes() {
        let result = three_way(
            &lines("a\nb\nc\nd\ne\nf"),
            &lines("a\nb\nc\nd\ne\nf"),
            &lines("a\n外部のb\nc\n外部のd\ne\nf"),
        );

        assert_eq!(result.preview.changes.len(), 2);
        assert!(result.preview.changes[0].after.is_empty());
        assert_eq!(
            result.preview.changes[1]
                .before
                .iter()
                .map(|line| line.text.clone())
                .collect::<Vec<_>>(),
            lines("c")
        );
    }

    // Feature: 外部変更の3-wayマージ
    // Scenario: 自分が行を挿入し、外部が直後の元行を変更する
    // Given: 同じ基準行の境界にある独立した変更
    // When: three_wayを呼ぶ
    // Then: 挿入と外部変更の両方を残す
    #[test]
    fn keeps_boundary_insert_and_external_edit_separate() {
        let result = three_way(
            &lines("a\nb\nc"),
            &lines("a\n自分の追加\nb\nc"),
            &lines("a\n外部のb\nc"),
        );

        assert_eq!(result.merged, lines("a\n自分の追加\n外部のb\nc"));
        assert_eq!(result.preview.conflict_count, 0);
    }

    // Feature: 外部変更の3-wayマージ
    // Scenario: 外部が行を削除し、自分が別の行を変更する
    // Given: 基準本文と、重ならない削除/変更
    // When: three_wayを呼ぶ
    // Then: 外部の削除と自分の変更を両方取り込む
    #[test]
    fn merges_external_deletion_with_mine_change() {
        let result = three_way(
            &lines("a\nb\nc"),
            &lines("a\nb\n私のc"),
            &lines("a\nc"),
        );

        assert_eq!(result.merged, lines("a\n私のc"));
        assert_eq!(result.preview.conflict_count, 0);
    }

    // Feature: 大きな文書での3-wayマージと挿入後コンテキスト行番号 (M-3)
    // Scenario: 2,000行超の文書で先頭・末尾変更をマージし、純粋挿入後の after 行番号を確認する
    // Given: 2,000行の基準本文と、先頭付近の自分側変更・末尾付近の外部側挿入
    // When: three_way を実行する
    // Then: MAX_LCS_CELLS 超過の全体競合に陥らず両方の変更をマージし、挿入直後の after コンテキスト行番号も挿入行数を反映する
    #[test]
    fn merges_large_document_via_prefix_suffix_trimming_and_tracks_after_insertion_line_numbers() {
        let mut base: Vec<String> = (1..=2000).map(|i| format!("line-{i}")).collect();
        let mut mine = base.clone();
        let mut theirs = base.clone();
        mine[2] = "mine-3".to_string();
        theirs.insert(1998, "theirs-inserted".to_string());

        let result = three_way(&base, &mine, &theirs);
        assert_eq!(result.preview.conflict_count, 0);
        assert_eq!(result.merged.len(), 2001);
        assert_eq!(result.merged[2], "mine-3");
        assert_eq!(result.merged[1998], "theirs-inserted");
        let change = &result.preview.changes[0];
        assert_eq!(change.theirs_start_line, 1999);
        assert_eq!(change.after[0].text, "line-1999");
        assert_eq!(change.after[0].mine_line, 1999);
        assert_eq!(change.after[0].theirs_line, 2000);
        base.clear();
    }
}
