// ファイル名のファジー一致。VSCode の fuzzyScore と同じ狙い
// (DP + 先頭優先 + 区切り/camelCase 境界の加点) を整数スコアで実装する。
//
// なぜ DP か: 「wsopt」が "workspace-search-options.ts" に当たってほしい一方、
// どこで当てるかによって良し悪しが変わる。貪欲に前から取ると
// 区切り直後の頭文字を拾い損ねるため、全配置を評価して最良を選ぶ。

const SCORE_MIN: i32 = i32::MIN / 2;
// 飛ばした文字の減点。先頭側を軽くしすぎると後方の一致が勝ってしまう
const SCORE_GAP_LEADING: i32 = -5;
const SCORE_GAP_TRAILING: i32 = -5;
const SCORE_GAP_INNER: i32 = -10;
// 直前の文字が何かで「単語の頭らしさ」を測る
const SCORE_MATCH_CONSECUTIVE: i32 = 100;
const SCORE_MATCH_SLASH: i32 = 90;
const SCORE_MATCH_WORD: i32 = 80;
const SCORE_MATCH_CAPITAL: i32 = 70;
const SCORE_MATCH_DOT: i32 = 60;
// ファイル名で当たったほうを常に優先する (VSCode がラベルをパスより重く見るのと同じ)
const SCORE_IN_FILE_NAME: i32 = 10_000;
// 長すぎるパスで DP が膨らまないようにする。Windows の MAX_PATH に余裕を足した値
const MAX_WORD_CHARS: usize = 512;
const MAX_PATTERN_CHARS: usize = 64;

pub struct FuzzyMatch {
    pub score: i32,
    pub positions: Vec<usize>, // 対象文字列の char index (昇順)
}

/// ワーカーごとに使い回す一時バッファ。ファイル数だけ Vec 確保するのを防ぐ。
#[derive(Default)]
pub struct FuzzyScratch {
    pat: Vec<char>,
    target: Vec<char>,
    bonuses: Vec<i32>,
    ends: Vec<i32>,
    best: Vec<i32>,
}

fn same(a: char, b: char, match_case: bool) -> bool {
    if match_case {
        a == b
    } else {
        fold(a) == fold(b)
    }
}

fn fold(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

// 直前の文字から決まる、その位置で一致したときの加点
fn boundary_bonus(prev: char, current: char) -> i32 {
    match prev {
        '/' | '\\' => SCORE_MATCH_SLASH,
        '_' | '-' | ' ' => SCORE_MATCH_WORD,
        '.' => SCORE_MATCH_DOT,
        _ if prev.is_lowercase() && current.is_uppercase() => SCORE_MATCH_CAPITAL,
        _ => 0,
    }
}

fn fill_bonuses(word: &[char], out: &mut Vec<i32>) {
    out.clear();
    out.reserve(word.len());
    let mut prev = '/'; // 先頭は区切りの直後とみなす
    for &c in word {
        out.push(boundary_bonus(prev, c));
        prev = c;
    }
}

// 順序を保って全文字が現れるか。ここで落ちる候補が大半なので DP の前に済ませる
fn is_subsequence(pattern: &[char], word: &[char], match_case: bool) -> bool {
    let mut chars = word.iter();
    pattern
        .iter()
        .all(|&p| chars.any(|&w| same(w, p, match_case)))
}

fn fill_match_chars(pattern: &str, word: &str, pat: &mut Vec<char>, target: &mut Vec<char>) {
    pat.clear();
    pat.extend(pattern.chars().filter(|c| !c.is_whitespace()));
    target.clear();
    target.extend(word.chars());
}

/// pattern が word の中に連続して含まれるかを確認する。
/// 候補抽出のファジー一致とは別に、表示してよいファイル名かを検証するために使う。
#[cfg(test)]
pub fn has_contiguous_match(pattern: &str, word: &str, match_case: bool) -> bool {
    let mut scratch = FuzzyScratch::default();
    has_contiguous_match_with(&mut scratch, pattern, word, match_case)
}

/// `FuzzyScratch` を再利用して連続一致を確認する。ASCII のみならヒープ確保なしで判定する。
pub fn has_contiguous_match_with(
    scratch: &mut FuzzyScratch,
    pattern: &str,
    word: &str,
    match_case: bool,
) -> bool {
    if pattern.is_ascii() && word.is_ascii() && !pattern.bytes().any(|b| b.is_ascii_whitespace()) {
        let pat = pattern.as_bytes();
        let target = word.as_bytes();
        if pat.is_empty() || pat.len() > target.len() {
            return false;
        }
        return if match_case {
            target.windows(pat.len()).any(|w| w == pat)
        } else {
            target
                .windows(pat.len())
                .any(|w| w.eq_ignore_ascii_case(pat))
        };
    }

    fill_match_chars(pattern, word, &mut scratch.pat, &mut scratch.target);
    !scratch.pat.is_empty()
        && scratch.pat.len() <= scratch.target.len()
        && scratch.target.windows(scratch.pat.len()).any(|window| {
            window
                .iter()
                .zip(&scratch.pat)
                .all(|(&word_char, &pattern_char)| same(word_char, pattern_char, match_case))
        })
}

/// pattern が word に順序を保って含まれるなら、最良の配置とそのスコアを返す。
/// 大小文字の扱いは DP の中で決める。配置を1つ選んでから後段で大小を検めると、
/// "abAB" から "AB" を探したときにスコアの高い "ab" 側が選ばれて落ちてしまう。
#[cfg(test)]
pub fn fuzzy_match(pattern: &str, word: &str, match_case: bool) -> Option<FuzzyMatch> {
    let mut scratch = FuzzyScratch::default();
    fuzzy_match_with(&mut scratch, pattern, word, match_case)
}

pub fn fuzzy_match_with(
    scratch: &mut FuzzyScratch,
    pattern: &str,
    word: &str,
    match_case: bool,
) -> Option<FuzzyMatch> {
    fill_match_chars(pattern, word, &mut scratch.pat, &mut scratch.target);
    let (rows, cols) = (scratch.pat.len(), scratch.target.len());
    if rows == 0
        || rows > cols
        || rows > MAX_PATTERN_CHARS
        || cols > MAX_WORD_CHARS
        || !is_subsequence(&scratch.pat, &scratch.target, match_case)
    {
        return None;
    }

    fill_bonuses(&scratch.target, &mut scratch.bonuses);
    // ends: その位置で一致して終わる最良スコア / best: その位置までの最良スコア
    let size = rows * cols;
    scratch.ends.clear();
    scratch.ends.resize(size, SCORE_MIN);
    scratch.best.clear();
    scratch.best.resize(size, SCORE_MIN);

    let pat = &scratch.pat;
    let target = &scratch.target;
    let bonus = &scratch.bonuses;
    let ends = &mut scratch.ends;
    let best = &mut scratch.best;

    for (i, &pat_char) in pat.iter().enumerate() {
        let gap = if i == rows - 1 {
            SCORE_GAP_TRAILING
        } else {
            SCORE_GAP_INNER
        };
        let mut carried = SCORE_MIN;
        for j in 0..cols {
            let at = i * cols + j;
            if same(pat_char, target[j], match_case) {
                let score = if i == 0 {
                    (j as i32) * SCORE_GAP_LEADING + bonus[j]
                } else if j == 0 {
                    SCORE_MIN
                } else {
                    let prev = (i - 1) * cols + (j - 1);
                    (best[prev].saturating_add(bonus[j]))
                        .max(ends[prev].saturating_add(SCORE_MATCH_CONSECUTIVE))
                };
                ends[at] = score;
                carried = score.max(carried.saturating_add(gap));
            } else {
                carried = carried.saturating_add(gap);
            }
            best[at] = carried;
        }
    }

    Some(FuzzyMatch {
        score: best[size - 1],
        positions: backtrack(ends, best, rows, cols),
    })
}

// 末尾から、そのマスで一致を使ったかどうかを辿って配置を復元する
fn backtrack(ends: &[i32], best: &[i32], rows: usize, cols: usize) -> Vec<usize> {
    let mut positions = vec![0; rows];
    let mut j = cols;
    let mut must_match = false;
    for i in (0..rows).rev() {
        while j > 0 {
            j -= 1;
            let at = i * cols + j;
            if ends[at] == SCORE_MIN || !(must_match || ends[at] == best[at]) {
                continue;
            }
            // 直前の文字と連続していたなら、そこも一致でなければ辻褄が合わない
            must_match = i > 0
                && j > 0
                && ends[at]
                    == ends[(i - 1) * cols + (j - 1)].saturating_add(SCORE_MATCH_CONSECUTIVE);
            positions[i] = j;
            break;
        }
    }
    positions
}

/// 相対パスに対する一致。ファイル名だけで当たるならそちらを優先し、
/// 位置は常に rel_path 上の char index で返す。
#[cfg(test)]
pub fn match_path(pattern: &str, rel_path: &str, match_case: bool) -> Option<FuzzyMatch> {
    let mut scratch = FuzzyScratch::default();
    match_path_with(&mut scratch, pattern, rel_path, match_case)
}

pub fn match_path_with(
    scratch: &mut FuzzyScratch,
    pattern: &str,
    rel_path: &str,
    match_case: bool,
) -> Option<FuzzyMatch> {
    let name_byte_start = rel_path.rfind('/').map_or(0, |i| i + 1);
    let name = &rel_path[name_byte_start..];
    if let Some(found) = fuzzy_match_with(scratch, pattern, name, match_case) {
        let name_start = rel_path[..name_byte_start].chars().count();
        return Some(FuzzyMatch {
            score: found.score.saturating_add(SCORE_IN_FILE_NAME),
            positions: found.positions.iter().map(|at| at + name_start).collect(),
        });
    }
    // 長いパスは、順序さえ合えば文字が散らばっていてもいつかは当たってしまう
    // ("@rtk" が ".../openxr@ef0033a586bf/Runtime/MockRuntime.meta" に当たる)。
    // 飛ばした分の減点が加点を上回ったもの = 当たったより飛ばしたほうが多い
    // 一致なので、偶然として捨てる。フォルダを跨ぐ意図的な指定 ("ui/sidebar",
    // "srcmain") は隙間が小さく、実測でも正の側に十分な差で残る。
    fuzzy_match_with(scratch, pattern, rel_path, match_case).filter(|found| found.score >= 0)
}

/// 隣接する位置をまとめて [開始, 長さ] の並びにする (強調表示用)。
pub fn to_ranges(positions: &[usize]) -> Vec<[usize; 2]> {
    let mut ranges: Vec<[usize; 2]> = Vec::new();
    for &at in positions {
        match ranges.last_mut() {
            Some(last) if last[0] + last[1] == at => last[1] += 1,
            _ => ranges.push([at, 1]),
        }
    }
    ranges
}

#[cfg(test)]
mod tests {
    use super::{fuzzy_match, match_path, to_ranges};

    fn positions(pattern: &str, word: &str) -> Vec<usize> {
        fuzzy_match(pattern, word, false)
            .expect("一致するはず")
            .positions
    }

    #[test]
    fn picks_word_heads_over_the_earliest_placement() {
        // 貪欲に前から取ると "w-o-r-k" の o を拾ってしまう
        assert_eq!(
            positions("wso", "workspace-search-options.ts"),
            vec![0, 10, 17]
        );
        assert_eq!(
            positions("wsopt", "workspace-search-options.ts"),
            vec![0, 10, 17, 18, 19]
        );
    }

    #[test]
    fn matches_camel_case_initials() {
        assert_eq!(positions("dc", "DocumentController.ts"), vec![0, 8]);
    }

    #[test]
    fn order_must_be_kept_and_missing_chars_fail() {
        assert!(fuzzy_match("cba", "abc", false).is_none());
        assert!(fuzzy_match("abcd", "abc", false).is_none());
        assert!(fuzzy_match("", "abc", false).is_none());
    }

    #[test]
    fn contiguous_and_leading_matches_score_higher() {
        let exact = fuzzy_match("main", "main.ts", false).unwrap().score;
        let scattered = fuzzy_match("main", "my-application-inner.ts", false)
            .unwrap()
            .score;
        let late = fuzzy_match("main", "src/deep/main.ts", false)
            .unwrap()
            .score;
        assert!(exact > scattered, "連続かつ先頭の一致が強い");
        assert!(exact > late, "先頭に近いほうが強い");
    }

    #[test]
    fn file_name_matches_beat_path_matches() {
        let in_name = match_path("side", "ui/sidebar.ts", false).unwrap();
        let in_path = match_path("uisi", "ui/sidebar.ts", false).unwrap();
        assert!(in_name.score > in_path.score);
        assert_eq!(in_name.positions, vec![3, 4, 5, 6], "位置は rel_path 基準");
    }

    // 長いパスほど「順序さえ合えば当たる」ので、偶然の散らばりを落とす必要がある。
    // 落とす境目は連続性ではない (連続を求めると wsopt が当たらなくなる)。
    #[test]
    fn scattered_path_matches_are_dropped_but_deliberate_ones_survive() {
        let noise =
            "Library/PackageCache/com.unity.xr.openxr@ef0033a586bf/Runtime/MockRuntime.meta";
        assert!(
            match_path("@rtk", noise, false).is_none(),
            "@,r,t,k が順に出るだけの偶然"
        );
        assert!(match_path("main", noise, false).is_none());
        assert!(
            match_path("mockruntime", noise, false).is_some(),
            "ファイル名そのものは当たる"
        );
        assert!(
            match_path("xropenxr", noise, false).is_some(),
            "フォルダ名を跨ぐ指定は残る"
        );

        assert!(match_path("ui/sidebar", "ui/sidebar.ts", false).is_some());
        assert!(match_path("srcmain", "src-tauri/src/main.rs", false).is_some());
        // ファイル名の中で散らばる分は落とさない (ファジー一致の本来の使い道)
        assert!(match_path("wsopt", "ui/workspace-search-options.ts", false).is_some());
    }

    // 大小を検めるのは DP の中。配置を選んでから後段で検めると、
    // スコアの高い "ab" が選ばれて "AB" を取りこぼす
    #[test]
    fn case_sensitivity_is_decided_inside_the_placement_search() {
        assert_eq!(
            fuzzy_match("AB", "abAB", false).unwrap().positions,
            vec![0, 1]
        );
        assert_eq!(
            fuzzy_match("AB", "abAB", true).unwrap().positions,
            vec![2, 3]
        );
        assert!(fuzzy_match("AB", "abab", true).is_none());
    }

    #[test]
    fn adjacent_positions_merge_into_one_range() {
        assert_eq!(to_ranges(&[0, 1, 2, 5, 7, 8]), vec![[0, 3], [5, 1], [7, 2]]);
        assert_eq!(to_ranges(&[]), Vec::<[usize; 2]>::new());
    }

    // Feature: ファジー検索のバッファ再利用と事前一致判定
    // Scenario: FuzzyScratch を連続再利用しても異なる条件・非ASCII文字の結果が汚染されない
    // Given: 単一の FuzzyScratch インスタンス
    // When: 長大パス・日本語・大小文字切替・不一致・連続一致確認を連続実行する
    // Then: 毎回新規実行した fuzzy_match / match_path / has_contiguous_match と同一のスコア・位置・真偽値を返す
    #[test]
    fn scratch_reuse_matches_fresh_calls_across_diverse_inputs() {
        use super::{
            fuzzy_match_with, has_contiguous_match, has_contiguous_match_with, match_path_with,
            FuzzyScratch,
        };

        let mut scratch = FuzzyScratch::default();
        let cases = [
            ("wsopt", "ui/workspace-search-options.ts", false),
            ("AB", "src/abAB.ts", true),
            ("AB", "src/abAB.ts", false),
            ("日本語", "フォルダ/日本語ファイル.txt", false),
            ("ui/sidebar", "ui/sidebar.ts", false),
            (
                "no_match",
                "a/b/c/very-long-file-name-for-scratch-reuse.rs",
                true,
            ),
            ("s i d e", "ui/sidebar.ts", false),
        ];
        for (pattern, rel_path, match_case) in cases {
            let expected_contig = has_contiguous_match(pattern, rel_path, match_case);
            let actual_contig =
                has_contiguous_match_with(&mut scratch, pattern, rel_path, match_case);
            assert_eq!(
                actual_contig, expected_contig,
                "contiguous mismatch for {pattern}"
            );

            let expected_fuzzy = fuzzy_match(pattern, rel_path, match_case);
            let actual_fuzzy = fuzzy_match_with(&mut scratch, pattern, rel_path, match_case);
            assert_eq!(
                actual_fuzzy.as_ref().map(|m| (m.score, &m.positions)),
                expected_fuzzy.as_ref().map(|m| (m.score, &m.positions)),
                "fuzzy mismatch for {pattern}"
            );

            let expected_path = match_path(pattern, rel_path, match_case);
            let actual_path = match_path_with(&mut scratch, pattern, rel_path, match_case);
            assert_eq!(
                actual_path.as_ref().map(|m| (m.score, &m.positions)),
                expected_path.as_ref().map(|m| (m.score, &m.positions)),
                "path mismatch for {pattern}"
            );
        }
    }
}
