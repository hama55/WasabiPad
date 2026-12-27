use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use wasabipad_core::{search_workspace, SearchOptions};

// Feature: 検索最適化設定の比較用測定（製品の動作テストではない）。
// Given: 同じ固定データと並列数。
// When: 公開フォルダ検索APIをウォームアップ後10回実行する。
// Then: 毎回の結果を照合し、API実行時間と初回ヒット到達時間を出力する。

#[derive(Clone, Copy)]
struct BenchCase {
    name: &'static str,
    pattern: &'static str,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
    search_file_names: bool,
    search_contents: bool,
    exclude_binary: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Suite {
    Legacy,
    Mixed10k,
    Large,
    All,
}

fn legacy_cases() -> Vec<BenchCase> {
    vec![
        BenchCase {
            name: "literal_miss",
            pattern: "NoSuchNeedleXYZ",
            match_case: true,
            use_regex: false,
            whole_word: false,
            search_file_names: false,
            search_contents: true,
            exclude_binary: true,
        },
        BenchCase {
            name: "literal_hits",
            pattern: "WasabiNeedle",
            match_case: true,
            use_regex: false,
            whole_word: false,
            search_file_names: false,
            search_contents: true,
            exclude_binary: true,
        },
        BenchCase {
            name: "ignore_case",
            pattern: "wasabineedle",
            match_case: false,
            use_regex: false,
            whole_word: false,
            search_file_names: false,
            search_contents: true,
            exclude_binary: true,
        },
        BenchCase {
            name: "regex_hits",
            pattern: r"WasabiNeedle[0-9]{4}",
            match_case: true,
            use_regex: true,
            whole_word: false,
            search_file_names: false,
            search_contents: true,
            exclude_binary: true,
        },
        BenchCase {
            name: "regex_miss",
            pattern: r"NoSuchNeedle[A-Z]{4}",
            match_case: true,
            use_regex: true,
            whole_word: false,
            search_file_names: false,
            search_contents: true,
            exclude_binary: true,
        },
        BenchCase {
            name: "japanese",
            pattern: "検索対象",
            match_case: true,
            use_regex: false,
            whole_word: false,
            search_file_names: false,
            search_contents: true,
            exclude_binary: true,
        },
    ]
}

fn mixed10k_cases() -> Vec<BenchCase> {
    vec![
        BenchCase {
            name: "mixed_all_hits",
            pattern: "needle",
            match_case: false,
            use_regex: false,
            whole_word: false,
            search_file_names: true,
            search_contents: true,
            exclude_binary: true,
        },
        BenchCase {
            name: "mixed_all_miss",
            pattern: "NoSuchNeedleXYZ",
            match_case: false,
            use_regex: false,
            whole_word: false,
            search_file_names: true,
            search_contents: true,
            exclude_binary: true,
        },
        BenchCase {
            name: "mixed_name_only_fuzzy",
            pattern: "needle",
            match_case: false,
            use_regex: false,
            whole_word: false,
            search_file_names: true,
            search_contents: false,
            exclude_binary: true,
        },
        BenchCase {
            name: "mixed_name_only_strict",
            pattern: "needle",
            match_case: false,
            use_regex: false,
            whole_word: true,
            search_file_names: true,
            search_contents: false,
            exclude_binary: true,
        },
        BenchCase {
            name: "mixed_contents_regex",
            pattern: r"WasabiNeedle[0-9]{4}",
            match_case: true,
            use_regex: true,
            whole_word: false,
            search_file_names: false,
            search_contents: true,
            exclude_binary: true,
        },
    ]
}

fn large_cases() -> Vec<BenchCase> {
    vec![
        BenchCase {
            name: "large_mixed_all",
            pattern: "WasabiNeedle",
            match_case: false,
            use_regex: false,
            whole_word: false,
            search_file_names: true,
            search_contents: true,
            exclude_binary: true,
        },
        BenchCase {
            name: "large_mixed_miss",
            pattern: "NoSuchNeedleXYZ",
            match_case: false,
            use_regex: false,
            whole_word: false,
            search_file_names: true,
            search_contents: true,
            exclude_binary: true,
        },
    ]
}

fn median(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let mid = sorted.len() / 2;
    if sorted.len().is_multiple_of(2) {
        Some((sorted[mid - 1] + sorted[mid]) / 2.0)
    } else {
        Some(sorted[mid])
    }
}

fn generate_mixed10k(root: &Path) {
    if root.exists() {
        fs::remove_dir_all(root).unwrap();
    }
    fs::create_dir_all(root).unwrap();

    let text_exts = ["txt", "md", "rs", "ts", "json", "csv", "log"];
    let known_bin_exts = [
        "png", "jpg", "pdf", "zip", "7z", "exe", "dll", "pyc", "mp4", "mp3", "docx", "xlsx",
        "sqlite",
    ];
    let filler_line =
        "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi\n";

    // 1. テキスト 6,000 件
    for i in 0..6000usize {
        let dir = root
            .join(format!("area_{:02}", i % 20))
            .join(format!("sub_{:02}", (i / 20) % 10))
            .join(format!("leaf_{:02}", (i / 200) % 5));
        fs::create_dir_all(&dir).unwrap();
        let ext = text_exts[i % text_exts.len()];
        let file_name = if i < 20 {
            format!("needle-report-{i:04}.{ext}")
        } else if i < 30 {
            format!("wasabi-search-{i:04}.{ext}")
        } else {
            format!("doc_{i:04}.{ext}")
        };
        let path = dir.join(file_name);

        let lines = 8 + (i % 180); // ~680B 〜 ~16KB
        let mut content = Vec::with_capacity(lines * filler_line.len() + 128);
        if i % 25 == 0 {
            content.extend_from_slice(&[0xEF, 0xBB, 0xBF]); // UTF-8 BOM
        }
        if i % 50 == 1 {
            // Shift-JIS 日本語混在
            let sjis_line = b"\x8c\x9f\x8d\xf5\x91\xce\x8f\xdb line content alpha beta\n";
            for _ in 0..lines {
                content.extend_from_slice(sjis_line);
            }
        } else {
            for line_idx in 0..lines {
                if i < 50 && line_idx == lines / 2 {
                    content.extend_from_slice(
                        format!("hit line WasabiNeedle{i:04} and needle marker\n").as_bytes(),
                    );
                } else if line_idx % 20 == 0 && i % 7 == 0 {
                    content.extend_from_slice("日本語テキスト 検索対象 のサンプル行\n".as_bytes());
                } else {
                    content.extend_from_slice(filler_line.as_bytes());
                }
            }
        }
        fs::write(&path, &content).unwrap();
    }

    // 2. 既知バイナリ拡張子 3,000 件
    let mut bin_template = vec![0x5Au8; 64 * 1024];
    for pos in (0..bin_template.len()).step_by(257) {
        bin_template[pos] = 0x00;
    }
    bin_template[128..134].copy_from_slice(b"needle");
    for i in 0..3000usize {
        let dir = root
            .join(format!("assets_{:02}", i % 15))
            .join(format!("bucket_{:02}", (i / 15) % 10));
        fs::create_dir_all(&dir).unwrap();
        let ext = known_bin_exts[i % known_bin_exts.len()];
        let file_name = if i < 15 {
            format!("needle-diagram-{i:04}.{ext}")
        } else if i < 25 {
            format!("needle-spec-{i:04}.{ext}")
        } else {
            format!("asset_{i:04}.{ext}")
        };
        let size = (4 + (i % 61)) * 1024; // 4KB 〜 64KB
        fs::write(dir.join(file_name), &bin_template[..size]).unwrap();
    }

    // 3. 拡張子なし / 未知拡張子バイナリ 1,000 件
    for i in 0..1000usize {
        let dir = root
            .join(format!("raw_{:02}", i % 10))
            .join(format!("part_{:02}", (i / 10) % 5));
        fs::create_dir_all(&dir).unwrap();
        let file_name = if i % 2 == 0 {
            format!("blob_{i:04}")
        } else {
            format!("blob_{i:04}.binblob")
        };
        let size = (4 + (i % 29)) * 1024; // 4KB 〜 32KB
        fs::write(dir.join(file_name), &bin_template[..size]).unwrap();
    }
}

fn generate_large(root: &Path) {
    if root.exists() {
        fs::remove_dir_all(root).unwrap();
    }
    fs::create_dir_all(root).unwrap();

    let chunk =
        "0123456789abcdef alpha beta gamma delta epsilon zeta eta theta iota kappa\n".repeat(1024); // ~74KB

    // 巨大 UTF-8 テキスト 20MB x 5 + 100MB x 1
    let large_sizes_mb = [20usize, 20, 20, 20, 20, 100];
    for (idx, mb) in large_sizes_mb.iter().enumerate() {
        let target_bytes = mb * 1024 * 1024;
        let mut buf = Vec::with_capacity(target_bytes + 1024);
        while buf.len() < target_bytes {
            buf.extend_from_slice(chunk.as_bytes());
        }
        buf.extend_from_slice(format!("WasabiNeedle large hit {idx}\n").as_bytes());
        fs::write(root.join(format!("large_utf8_{idx}.log")), &buf).unwrap();
    }

    // 巨大 Shift-JIS テキスト 10MB x 1
    {
        let sjis_chunk =
            b"\x8c\x9f\x8d\xf5\x91\xce\x8f\xdb large shift jis content alpha beta gamma\n"
                .repeat(1024);
        let mut buf = Vec::with_capacity(10 * 1024 * 1024 + 1024);
        while buf.len() < 10 * 1024 * 1024 {
            buf.extend_from_slice(&sjis_chunk);
        }
        buf.extend_from_slice(b"WasabiNeedle sjis hit\n");
        fs::write(root.join("large_sjis.txt"), &buf).unwrap();
    }

    // 通常テキスト 500 本
    let text_dir = root.join("texts");
    fs::create_dir_all(&text_dir).unwrap();
    for i in 0..500usize {
        let body = if i % 50 == 0 {
            format!("normal text file {i}\nWasabiNeedle marker {i}\n")
        } else {
            format!("normal text file {i}\nordinary lines without hit\n")
        };
        fs::write(text_dir.join(format!("text_{i:04}.txt")), body).unwrap();
    }

    // バイナリ 500 本（20MB zip/bin 含む）
    let bin_dir = root.join("bins");
    fs::create_dir_all(&bin_dir).unwrap();
    let mut big_bin = vec![0x33u8; 20 * 1024 * 1024];
    big_bin[64] = 0x00;
    fs::write(bin_dir.join("archive_big.zip"), &big_bin).unwrap();
    fs::write(bin_dir.join("raw_big.bin"), &big_bin).unwrap();
    let small_bin = &big_bin[..16 * 1024];
    for i in 0..498usize {
        let ext = if i % 2 == 0 { "png" } else { "bin" };
        fs::write(bin_dir.join(format!("bin_{i:04}.{ext}")), small_bin).unwrap();
    }
}

type SummaryRow = (&'static str, usize, f64, Option<f64>, usize, usize);

fn run_cases(root: &Path, cases: &[BenchCase], workers_list: &[usize]) {
    let mut summary_rows: Vec<SummaryRow> = Vec::new();
    for &workers in workers_list {
        for case in cases {
            let options = SearchOptions {
                match_case: case.match_case,
                use_regex: case.use_regex,
                whole_word: case.whole_word,
                max_file_bytes: 0,
                max_files: 0,
                max_results: 0,
                exclude_dirs: vec![],
                exclude_globs: vec![],
                exclude_binary: case.exclude_binary,
                respect_gitignore: false,
                search_file_names: case.search_file_names,
                search_contents: case.search_contents,
                workers,
            };
            let cancel = AtomicBool::new(false);
            let mut samples = Vec::with_capacity(10);
            let mut first_hit_samples = Vec::with_capacity(10);
            let mut expected = None;
            for i in 0..12 {
                let start = Instant::now();
                let first_batch_ns = AtomicU64::new(u64::MAX);
                let outcome = search_workspace(root, case.pattern, &options, &cancel, &|batch| {
                    if !batch.is_empty() {
                        let _ = first_batch_ns.compare_exchange(
                            u64::MAX,
                            start.elapsed().as_nanos() as u64,
                            Ordering::Relaxed,
                            Ordering::Relaxed,
                        );
                    }
                });
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                let first_ns = first_batch_ns.load(Ordering::Relaxed);
                let first_ms = (first_ns != u64::MAX).then_some(first_ns as f64 / 1_000_000.0);

                assert!(outcome.pattern_error.is_none());
                assert_eq!(outcome.skipped_files, 0);
                assert!(!outcome.hit_file_limit && !outcome.hit_result_limit);

                let mut records: Vec<String> = outcome
                    .results
                    .iter()
                    .map(|r| serde_json::to_string(r).unwrap())
                    .collect();
                records.sort();
                let mut hash = 14695981039346656037u64;
                for record in &records {
                    for byte in record.bytes() {
                        hash = (hash ^ u64::from(byte)).wrapping_mul(1099511628211);
                    }
                }
                let identity = (records.len(), outcome.scanned_files, hash);
                if let Some(ref previous) = expected {
                    assert_eq!(previous, &identity);
                } else {
                    expected = Some(identity);
                }
                if i >= 2 {
                    samples.push(ms);
                    if let Some(fms) = first_ms {
                        first_hit_samples.push(fms);
                    }
                }
            }
            let median_ms = median(&samples).unwrap_or(0.0);
            let first_hit_median_ms = median(&first_hit_samples);
            let (hits, scanned, _) = expected.unwrap_or((0, 0, 0));
            summary_rows.push((
                case.name,
                workers,
                median_ms,
                first_hit_median_ms,
                hits,
                scanned,
            ));
            println!(
                "{}",
                serde_json::json!({
                    "case": case.name,
                    "workers": workers,
                    "median_ms": median_ms,
                    "first_hit_median_ms": first_hit_median_ms,
                    "samples_ms": samples,
                    "first_hit_samples_ms": first_hit_samples,
                    "identity": expected
                })
            );
        }
    }

    if workers_list.len() > 1 || cases.len() > 1 {
        eprintln!(
            "\n{:<24} {:>7} {:>11} {:>12} {:>7} {:>8}",
            "case", "workers", "median_ms", "first_hit_ms", "hits", "scanned"
        );
        for (name, workers, med, first, hits, scanned) in summary_rows {
            let first_str = first.map_or_else(|| "-".to_string(), |v| format!("{v:.2}"));
            eprintln!(
                "{:<24} {:>7} {:>11.2} {:>12} {:>7} {:>8}",
                name, workers, med, first_str, hits, scanned
            );
        }
    }
}

fn temp_fixture_dir(tag: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis();
    std::env::temp_dir().join(format!(
        "wasabipad_bench_{tag}_{}_{stamp}",
        std::process::id()
    ))
}

fn parse_workers(raw: &str) -> Vec<usize> {
    raw.split(',')
        .map(|s| s.trim().parse::<usize>().expect("invalid workers value"))
        .collect()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // 従来呼び出し互換: search-profile-bench <data-directory> <workers>
    if args.len() == 3 && !args[1].starts_with("--") {
        let root = PathBuf::from(&args[1]);
        let workers: usize = args[2].parse().unwrap();
        run_cases(&root, &legacy_cases(), &[workers]);
        return;
    }

    let mut suite = Suite::Mixed10k;
    let mut workers_list: Vec<usize> = vec![0];
    let mut data_dir: Option<PathBuf> = None;
    let mut generate_dir: Option<PathBuf> = None;
    let mut generate_only = false;

    let mut idx = 1;
    while idx < args.len() {
        match args[idx].as_str() {
            "--suite" => {
                idx += 1;
                suite = match args.get(idx).map(String::as_str) {
                    Some("legacy") => Suite::Legacy,
                    Some("mixed10k") => Suite::Mixed10k,
                    Some("large") => Suite::Large,
                    Some("all") => Suite::All,
                    _ => {
                        eprintln!("Invalid --suite (expected: legacy|mixed10k|large|all)");
                        std::process::exit(2);
                    }
                };
            }
            "--workers" => {
                idx += 1;
                workers_list = parse_workers(args.get(idx).expect("--workers requires a value"));
            }
            "--data-dir" => {
                idx += 1;
                data_dir = Some(PathBuf::from(
                    args.get(idx).expect("--data-dir requires a path"),
                ));
            }
            "--generate-dir" => {
                idx += 1;
                generate_dir = Some(PathBuf::from(
                    args.get(idx).expect("--generate-dir requires a path"),
                ));
            }
            "--generate-only" => {
                generate_only = true;
            }
            _ => {
                eprintln!(
                    "Usage:\n  search-profile-bench <data-directory> <workers>\n  search-profile-bench --suite <legacy|mixed10k|large|all> --workers <csv> [--data-dir <dir>] [--generate-dir <dir>] [--generate-only]"
                );
                std::process::exit(2);
            }
        }
        idx += 1;
    }

    let suites_to_run: Vec<Suite> = if suite == Suite::All {
        vec![Suite::Mixed10k, Suite::Large]
    } else {
        vec![suite]
    };

    for current in suites_to_run {
        match current {
            Suite::Legacy => {
                let root = data_dir
                    .clone()
                    .expect("--data-dir is required for --suite legacy");
                run_cases(&root, &legacy_cases(), &workers_list);
            }
            Suite::Mixed10k => {
                let (root, cleanup) = if let Some(ref dir) = generate_dir {
                    let target = if suite == Suite::All {
                        dir.join("mixed10k")
                    } else {
                        dir.clone()
                    };
                    generate_mixed10k(&target);
                    (target, false)
                } else if let Some(ref dir) = data_dir {
                    let target = if suite == Suite::All {
                        dir.join("mixed10k")
                    } else {
                        dir.clone()
                    };
                    (target, false)
                } else {
                    let target = temp_fixture_dir("mixed10k");
                    generate_mixed10k(&target);
                    (target, true)
                };
                if !generate_only {
                    run_cases(&root, &mixed10k_cases(), &workers_list);
                }
                if cleanup {
                    let _ = fs::remove_dir_all(&root);
                }
            }
            Suite::Large => {
                let (root, cleanup) = if let Some(ref dir) = generate_dir {
                    let target = if suite == Suite::All {
                        dir.join("large")
                    } else {
                        dir.clone()
                    };
                    generate_large(&target);
                    (target, false)
                } else if let Some(ref dir) = data_dir {
                    let target = if suite == Suite::All {
                        dir.join("large")
                    } else {
                        dir.clone()
                    };
                    (target, false)
                } else {
                    let target = temp_fixture_dir("large");
                    generate_large(&target);
                    (target, true)
                };
                if !generate_only {
                    run_cases(&root, &large_cases(), &workers_list);
                }
                if cleanup {
                    let _ = fs::remove_dir_all(&root);
                }
            }
            Suite::All => unreachable!(),
        }
    }
}
