//! 他モジュールに依存しない基底型・定数・純粋ヘルパ。

/// テキストバッファ上の位置（0始まりの行番号と行内 UTF-8 バイトオフセット）。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Default)]
pub struct Pos {
    pub line: usize,
    pub col: usize,
}

/// 巨大ファイルで直前の `<img>` タグを遡る上限。
pub(crate) const MAX_IMAGE_TAG_SCAN_LINES: usize = 64;
pub(crate) const MAX_IMAGE_TAG_SCAN_BYTES: usize = 64 * 1024;

pub(crate) fn valid_archive_entry_path(entry: &str) -> bool {
    if entry.is_empty()
        || entry.starts_with('/')
        || entry.starts_with('\\')
        || entry.contains(':')
        || entry.chars().any(char::is_control)
    {
        return false;
    }
    let parts: Vec<&str> = entry.split(['/', '\\']).collect();
    !parts.is_empty()
        && parts
            .iter()
            .all(|part| !part.is_empty() && *part != "." && *part != "..")
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: アーカイブエントリパスの安全性検証
    // Scenario: 相対の通常パスを受け入れ、絶対パス・トラバーサル・ドライブ指定・制御文字を拒否する
    //   Given 正常なアーカイブ内パスと不正なパス群
    //   When valid_archive_entry_path を呼ぶ
    //   Then 正常パスのみ true を返し、不正パスはすべて false を返す
    #[test]
    fn validates_archive_entry_paths() {
        assert!(valid_archive_entry_path("docs/readme.md"));
        assert!(!valid_archive_entry_path(""));
        assert!(!valid_archive_entry_path("/abs/path.md"));
        assert!(!valid_archive_entry_path("../secret.txt"));
        assert!(!valid_archive_entry_path("a/./b.txt"));
        assert!(!valid_archive_entry_path("C:foo.txt"));
        assert!(!valid_archive_entry_path("a\0b.txt"));
    }
}
