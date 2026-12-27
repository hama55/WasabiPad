use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::atomic::AtomicBool;
use std::time::Instant;
use wasabipad_core::{
    find_in_snapshot, search_all_in_snapshot, Doc, DocFindOutcome, DocSearchOptions, PosC,
};

fn main() {
    let size_mb: usize = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(500);
    let path = std::env::temp_dir().join(format!("wasabipad-huge-search-bench-{size_mb}mb.txt"));

    // 1行 100 バイト × (size_mb * 1024 * 1024 / 100) 行のテストファイルを生成
    let target_bytes = size_mb * 1024 * 1024;
    let pad = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef012\n";
    let total_lines = target_bytes / pad.len();
    let mid_line = total_lines / 2;
    let tail_line = total_lines.saturating_sub(2);
    {
        let file = File::create(&path).unwrap();
        let mut w = BufWriter::with_capacity(4 * 1024 * 1024, file);
        for i in 0..total_lines {
            if i == mid_line {
                w.write_all(b"MIDDLE_UNIQUE_NEEDLE_XYZ padding padding padding padding padding padding padding padding padding 00\n").unwrap();
            } else if i == tail_line {
                w.write_all(b"TAIL_UNIQUE_NEEDLE_99999 padding padding padding padding padding padding padding padding padding 00\n").unwrap();
            } else {
                w.write_all(pad.as_bytes()).unwrap();
            }
        }
        w.flush().unwrap();
    }
    let actual_bytes = std::fs::metadata(&path).unwrap().len();
    let actual_mb = actual_bytes as f64 / (1024.0 * 1024.0);
    println!("File: {actual_mb:.1} MiB ({total_lines} lines)");

    let t_open = Instant::now();
    let doc = Doc::open(&path).unwrap();
    let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;
    println!("Open (instant): {open_ms:.1} ms");

    let snap = doc.search_snapshot();
    let cancel = AtomicBool::new(false);

    // 1. 前方検索 (先頭 -> 末尾ヒット、インデックス完了待ち込みのコールド走査)
    let t1 = Instant::now();
    let r1 = find_in_snapshot(
        &snap,
        "TAIL_UNIQUE_NEEDLE_99999",
        PosC { line: 0, col: 0 },
        true,
        DocSearchOptions::case_sensitive(true),
        true,
        &cancel,
        &|_, _, _, _| {},
    )
    .unwrap();
    let ms1 = t1.elapsed().as_secs_f64() * 1000.0;
    assert!(matches!(r1, DocFindOutcome::Found { start, .. } if start.line == tail_line));
    println!(
        "Forward Exact (cold + index): {ms1:.1} ms ({:.1} MiB/s)",
        actual_mb / (ms1 / 1000.0)
    );

    // 2. 前方検索 (ウォーム: 索引完了後の 0件フルスキャン)
    let t2 = Instant::now();
    let r2 = find_in_snapshot(
        &snap,
        "NON_EXISTENT_PATTERN_ZZZ",
        PosC { line: 0, col: 0 },
        true,
        DocSearchOptions::case_sensitive(true),
        true,
        &cancel,
        &|_, _, _, _| {},
    )
    .unwrap();
    let ms2 = t2.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(r2, DocFindOutcome::NotFound);
    println!(
        "Forward Exact (miss full scan): {ms2:.1} ms ({:.1} MiB/s)",
        actual_mb / (ms2 / 1000.0)
    );

    // 3. 後方検索 (末尾 -> 中央ヒット)
    let t3 = Instant::now();
    let r3 = find_in_snapshot(
        &snap,
        "MIDDLE_UNIQUE_NEEDLE_XYZ",
        PosC {
            line: tail_line,
            col: 0,
        },
        false,
        DocSearchOptions::case_sensitive(true),
        true,
        &cancel,
        &|_, _, _, _| {},
    )
    .unwrap();
    let ms3 = t3.elapsed().as_secs_f64() * 1000.0;
    assert!(matches!(r3, DocFindOutcome::Found { start, .. } if start.line == mid_line));
    println!(
        "Backward Exact (tail -> mid): {ms3:.1} ms ({:.1} MiB/s)",
        (actual_mb * 0.5) / (ms3 / 1000.0)
    );

    // 4. 全て検索 (並列フルスキャン、2件ヒット)
    let t4 = Instant::now();
    let r4 = search_all_in_snapshot(
        &snap,
        "_UNIQUE_NEEDLE_",
        DocSearchOptions::case_sensitive(true),
        10_000,
        1,
        &cancel,
        &|_| {},
    );
    let ms4 = t4.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(r4.hits.len(), 2);
    println!(
        "Search All Exact (parallel): {ms4:.1} ms ({:.1} MiB/s)",
        actual_mb / (ms4 / 1000.0)
    );

    // 5. 全て検索 (正規表現並列フルスキャン)
    let t5 = Instant::now();
    let r5 = search_all_in_snapshot(
        &snap,
        "TAIL_UNIQUE_[A-Z]+_\\d+",
        DocSearchOptions {
            match_case: true,
            use_regex: true,
            whole_word: false,
        },
        10_000,
        2,
        &cancel,
        &|_| {},
    );
    let ms5 = t5.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(r5.hits.len(), 1);
    println!(
        "Search All Regex (parallel): {ms5:.1} ms ({:.1} MiB/s)",
        actual_mb / (ms5 / 1000.0)
    );

    drop(snap);
    drop(doc);
    let _ = std::fs::remove_file(&path);
}
