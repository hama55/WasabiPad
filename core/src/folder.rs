// フォルダ直下の列挙と並び順。文書の状態には触らない (パスと名前だけの世界)。
use serde::Serialize;
use std::cmp::Ordering;
use std::path::Path;

pub(crate) fn split_archive_entry_path(path: &str) -> Option<(&str, &str)> {
    path.split_once(crate::protocol::ARCHIVE_ENTRY_SEPARATOR)
}

// ツリー1回の展開で返す上限。巨大ディレクトリでも列挙時間を一定に抑える。
const MAX_ENTRIES: usize = 2000;

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct FolderEntry {
    pub name: String,
    pub is_dir: bool,
    pub is_archive: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub is_link: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub link_target: Option<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct TreeMetadata {
    pub size: u64,
    pub modified: Option<u64>,
    pub incomplete: bool,
    pub is_link: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub child_count: Option<u8>,
}

pub fn tree_metadata(path: &Path, include_counts: bool) -> TreeMetadata {
    let mut result = TreeMetadata {
        size: 0,
        modified: None,
        incomplete: false,
        is_link: false,
        child_count: None,
    };
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(_) => {
            result.incomplete = true;
            return result;
        }
    };
    let is_link = crate::link::is_link_path(path, &metadata);
    match metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
    {
        Some(time) => result.modified = Some(time.as_millis().min(u64::MAX as u128) as u64),
        None => result.incomplete = true,
    }
    if is_link {
        result.is_link = true;
        return result;
    }
    if metadata.is_file() {
        result.size = metadata.len();
    }
    if include_counts && metadata.is_dir() {
        if let Ok(entries) = std::fs::read_dir(path) {
            let mut count = 0;
            for entry in entries.take(100) {
                if entry.is_err() {
                    return result;
                }
                count += 1;
            }
            result.child_count = Some(count);
        }
    }
    result
}

pub fn is_lazy_archive_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(crate::protocol::is_archive_extension)
}

// 指定ディレクトリ (rel_dir が空文字ならルート) の直下だけを列挙する。
// サブフォルダの中身は再帰しない (ツリーの展開ボタンで都度呼ばれる想定)。
pub fn list_children(root: &Path, rel_dir: &str) -> std::io::Result<Vec<FolderEntry>> {
    let dir = crate::link::resolve_workspace_target(root, rel_dir)?;
    let mut raw_entries = Vec::new();
    for entry in std::fs::read_dir(&dir)? {
        let Ok(entry) = entry else {
            continue;
        };
        let entry_path = entry.path();
        let Ok(symlink_meta) = std::fs::symlink_metadata(&entry_path) else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_link_candidate = crate::link::is_lnk_file(&entry_path, &symlink_meta)
            || crate::link::is_reparse_link(&entry_path, &symlink_meta);
        // フォルダまたはフォルダになり得るリンク候補を優先して先に並べ、
        // 上限を超える通常ファイルに対する不要な .lnk 解決を避ける。
        let priority_dir = symlink_meta.is_dir() || is_link_candidate;
        raw_entries.push((priority_dir, name, entry_path, symlink_meta));
    }
    raw_entries.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| natural_name_cmp(&a.1, &b.1))
            .then_with(|| a.1.cmp(&b.1))
    });
    // .lnk がファイルだった場合にも通常ファイルが MAX_ENTRIES 分残るよう、
    // リンク候補数 + MAX_ENTRIES を上限として安全に解決対象を絞る。
    let resolve_limit = MAX_ENTRIES.saturating_add(
        raw_entries
            .iter()
            .take(MAX_ENTRIES)
            .filter(|(priority, _, _, meta)| *priority && !meta.is_dir())
            .count(),
    );
    let mut items = Vec::with_capacity(raw_entries.len().min(resolve_limit));
    for (_, name, entry_path, symlink_meta) in raw_entries.into_iter().take(resolve_limit) {
        let link_info = crate::link::inspect_link_entry(&entry_path, &symlink_meta);
        items.push(FolderEntry {
            name,
            is_archive: !link_info.is_dir
                && !link_info.is_link
                && is_lazy_archive_path(&entry_path),
            is_dir: link_info.is_dir,
            is_link: link_info.is_link.then_some(true),
            link_target: link_info.link_target,
        });
    }
    items.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| natural_name_cmp(&a.name, &b.name))
            .then_with(|| a.name.cmp(&b.name))
    });
    items.truncate(MAX_ENTRIES);
    Ok(items)
}

// 数字の並びを桁数ではなく数値として比較する (memo2 < memo10)。
pub fn natural_name_cmp(a: &str, b: &str) -> Ordering {
    let a = a.to_lowercase();
    let b = b.to_lowercase();
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    loop {
        match (ai.peek(), bi.peek()) {
            (Some(ac), Some(bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let mut an = String::new();
                let mut bn = String::new();
                while ai.peek().is_some_and(|c| c.is_ascii_digit()) {
                    an.push(ai.next().unwrap());
                }
                while bi.peek().is_some_and(|c| c.is_ascii_digit()) {
                    bn.push(bi.next().unwrap());
                }
                let av = an.trim_start_matches('0');
                let bv = bn.trim_start_matches('0');
                let av = if av.is_empty() { "0" } else { av };
                let bv = if bv.is_empty() { "0" } else { bv };
                let ord = av
                    .len()
                    .cmp(&bv.len())
                    .then_with(|| av.cmp(bv))
                    .then_with(|| an.len().cmp(&bn.len()));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(_), Some(_)) => {
                let ord = ai.next().cmp(&bi.next());
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            _ => return ai.next().cmp(&bi.next()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{list_children, natural_name_cmp};
    use std::cmp::Ordering;

    // Feature: フォルダ直下の件数表示
    // Scenario: 直下だけを最大100件まで数える
    // Given: 隠しファイルと子フォルダ、その孫を含むフォルダ
    // When: フォルダ情報を取得する
    // Then: 直下が0〜99件なら実数、100件以上なら100を返す
    #[test]
    fn folder_metadata_counts_direct_children_up_to_one_hundred() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_metadata_count_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(super::tree_metadata(&root, true).child_count, Some(0));
        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/nested"), "nested").unwrap();
        std::fs::write(root.join(".hidden"), "hidden").unwrap();
        assert_eq!(super::tree_metadata(&root, true).child_count, Some(2));
        assert_eq!(super::tree_metadata(&root, false).child_count, None);
        for index in 2..9 {
            std::fs::write(root.join(format!("file{index}")), "").unwrap();
        }
        assert_eq!(super::tree_metadata(&root, true).child_count, Some(9));
        std::fs::write(root.join("file9"), "").unwrap();
        assert_eq!(super::tree_metadata(&root, true).child_count, Some(10));
        std::fs::write(root.join("file10"), "").unwrap();
        assert_eq!(super::tree_metadata(&root, true).child_count, Some(11));
        for index in 11..99 {
            std::fs::write(root.join(format!("file{index}")), "").unwrap();
        }
        assert_eq!(super::tree_metadata(&root, true).child_count, Some(99));
        std::fs::write(root.join("file99"), "").unwrap();
        assert_eq!(super::tree_metadata(&root, true).child_count, Some(100));
        std::fs::write(root.join("file100"), "").unwrap();
        assert_eq!(super::tree_metadata(&root, true).child_count, Some(100));
        assert_eq!(
            super::tree_metadata(&root.join("file9"), true).child_count,
            None
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: フォルダの情報表示
    // Scenario: フォルダの配下を集計しない
    // Given: フォルダに 3 バイトのファイルと子フォルダ内に 5 バイトの隠しファイルがある
    // When: フォルダ情報を取得する
    // Then: サイズを集計せず、フォルダ自身の更新日時を返す
    #[test]
    fn folder_metadata_does_not_include_descendants() {
        let root = std::env::temp_dir().join(format!("wasabipad_metadata_{}", std::process::id()));
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("a.txt"), "abc").unwrap();
        std::fs::write(root.join("sub/.hidden"), "12345").unwrap();
        let metadata = super::tree_metadata(&root, false);
        assert_eq!(metadata.size, 0);
        assert!(metadata.modified.is_some());
        assert!(!metadata.incomplete);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Scenario: 読めないパスは部分取得不可として扱う
    // Given: 存在しない項目
    // When: 情報を取得する
    // Then: 完全な集計値として扱わない
    #[test]
    fn missing_metadata_is_incomplete() {
        let path =
            std::env::temp_dir().join(format!("wasabipad_missing_metadata_{}", std::process::id()));
        assert!(super::tree_metadata(&path, false).incomplete);
    }

    // Scenario: 子ファイルの更新日時がフォルダ自身より新しい
    // Given: 子ファイルを将来の日時に設定したフォルダ
    // When: フォルダ情報を取得する
    // Then: フォルダ自身の日時を返す
    #[test]
    fn folder_metadata_uses_own_time() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_metadata_time_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let file = std::fs::File::create(root.join("file.txt")).unwrap();
        let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(4_000_000_000);
        file.set_times(std::fs::FileTimes::new().set_modified(time))
            .unwrap();
        let own_time = std::fs::metadata(&root)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        assert_eq!(super::tree_metadata(&root, false).modified, Some(own_time));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn numbers_compare_by_value_not_by_digit_count() {
        assert_eq!(natural_name_cmp("memo2.txt", "memo10.txt"), Ordering::Less);
        assert_eq!(
            natural_name_cmp("memo10.txt", "memo2.txt"),
            Ordering::Greater
        );
        assert_eq!(
            natural_name_cmp("Memo2", "memo2"),
            Ordering::Equal,
            "大小文字は無視する"
        );
        assert_eq!(
            natural_name_cmp("memo02", "memo2"),
            Ordering::Greater,
            "ゼロ埋めは後ろ"
        );
    }

    #[test]
    fn directories_come_before_files_and_names_are_sorted() {
        let root = std::env::temp_dir().join(format!("wasabipad_folder_{}", std::process::id()));
        std::fs::create_dir_all(root.join("sub10")).unwrap();
        std::fs::create_dir_all(root.join("sub2")).unwrap();
        std::fs::write(root.join("a10.txt"), "").unwrap();
        std::fs::write(root.join("a2.txt"), "").unwrap();

        let names: Vec<String> = list_children(&root, "")
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, vec!["sub2", "sub10", "a2.txt", "a10.txt"]);
        assert!(list_children(&root, "missing").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    // Feature: ワークスペース内リンクの列挙とインライン展開
    // Scenario: フォルダ .lnk とファイル .lnk と壊れた .lnk を含むフォルダを列挙し、フォルダ .lnk 配下を展開できる
    // Given: ワークスペース外フォルダを指す docs.lnk、外部ファイルを指す note.lnk、不在先を指す broken.lnk がある
    // When: ルートと "docs.lnk" の list_children および tree_metadata を実行する
    // Then: 親一覧は壊れたリンクも含めて成功し、docs.lnk は is_dir=true/is_link=true で配下を展開でき、tree_metadata は is_link=true を返す
    #[cfg(windows)]
    #[test]
    fn scenario_list_and_expand_folder_lnk_with_broken_link_resilience() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "wasabipad_folder_lnk_ws_{}_{unique}",
            std::process::id()
        ));
        let ext = std::env::temp_dir().join(format!(
            "wasabipad_folder_lnk_ext_{}_{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(ext.join("api")).unwrap();
        let design = ext.join("api/design.md");
        std::fs::write(&design, "# design").unwrap();

        let docs_lnk = root.join("docs.lnk");
        let note_lnk = root.join("note.lnk");
        let broken_lnk = root.join("broken.lnk");
        crate::link::create_test_lnk(&docs_lnk, &ext.to_string_lossy()).unwrap();
        crate::link::create_test_lnk(&note_lnk, &design.to_string_lossy()).unwrap();
        crate::link::create_test_lnk(&broken_lnk, &ext.join("missing").to_string_lossy()).unwrap();

        let entries = list_children(&root, "").unwrap();
        let docs = entries.iter().find(|e| e.name == "docs.lnk").unwrap();
        assert!(docs.is_dir);
        assert_eq!(docs.is_link, Some(true));
        assert!(!docs.is_archive);
        assert!(docs.link_target.is_some());

        let note = entries.iter().find(|e| e.name == "note.lnk").unwrap();
        assert!(!note.is_dir);
        assert_eq!(note.is_link, Some(true));

        let broken = entries.iter().find(|e| e.name == "broken.lnk").unwrap();
        assert_eq!(broken.is_link, Some(true));

        let child_entries = list_children(&root, "docs.lnk/api").unwrap();
        assert_eq!(child_entries.len(), 1);
        assert_eq!(child_entries[0].name, "design.md");
        assert_eq!(child_entries[0].is_link, None);

        assert!(list_children(&root, "broken.lnk").is_err());
        assert!(super::tree_metadata(&docs_lnk, true).is_link);
        assert_eq!(super::tree_metadata(&docs_lnk, true).child_count, None);

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&ext);
    }

    // Feature: フォルダ列挙の上限とリンク優先保護
    // Scenario: MAX_ENTRIES を超えるファイルがあるフォルダでもサブフォルダが欠落せず上限件数で返る
    // Given: 2050 個のファイルと 2 個のサブフォルダを持つディレクトリ
    // When: list_children を呼ぶ
    // Then: 返却件数は MAX_ENTRIES (2000) 件で、先頭に 2 個のサブフォルダが含まれる
    #[test]
    fn list_children_preserves_directories_and_truncates_to_max_entries() {
        let root =
            std::env::temp_dir().join(format!("wasabipad_folder_cap_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("z_dir_1")).unwrap();
        std::fs::create_dir_all(root.join("z_dir_2")).unwrap();
        for i in 0..2050 {
            std::fs::write(root.join(format!("file_{i:04}.txt")), b"").unwrap();
        }

        let entries = list_children(&root, "").unwrap();
        assert_eq!(entries.len(), super::MAX_ENTRIES);
        assert!(entries[0].is_dir && entries[0].name == "z_dir_1");
        assert!(entries[1].is_dir && entries[1].name == "z_dir_2");

        let _ = std::fs::remove_dir_all(&root);
    }
}
