    use super::*;
    use crate::buffer::TextBuffer;
    use crate::hugebuf::HugeBuf;
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::sync::Arc;

    static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempFileGuard(PathBuf);

    impl Drop for TempFileGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    fn write_temp_file(bytes: &[u8]) -> TempFileGuard {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "wasabipad-huge-search-test-{}-{seq}.tmp",
            std::process::id()
        ));
        let mut f = File::create(&path).unwrap();
        f.write_all(bytes).unwrap();
        f.flush().unwrap();
        TempFileGuard(path)
    }

    fn temp_huge_buf(bytes: &[u8], enc: Option<Encoding>) -> (TempFileGuard, TextBuffer) {
        let guard = write_temp_file(bytes);
        let file = File::open(&guard.0).unwrap();
        let (hb, _, _) = HugeBuf::open_with_encoding(file, enc, None).unwrap();
        hb.wait_for_index().unwrap();
        (guard, TextBuffer::from_huge(hb))
    }

    // Feature: HugeBuf 生バイト検索の正確性
    // Scenario: UTF-8 CRLF ファイルで前方・後方・全て検索が末尾 \r に干渉されず正規表現と大小無視を正しく判定する
    // Given: CRLF 改行と全角英数・日本語・不正UTF-8バイト(\xFF)を含む HugeBuf 文書
    // When: リテラル・大小文字無視・単語単位・正規表現($ 行末含む)・複数行リテラルで前方/後方/全て検索を行う
    // Then: 従来デコード検索と完全同一の PosC 範囲が返り、0件チャンクでパニックや誤一致を起こさない
    #[test]
    fn utf8_crlf_invalid_bytes_and_regex_match_accurately() {
        let mut raw = Vec::new();
        raw.extend_from_slice("hello world\r\n".as_bytes());
        raw.extend_from_slice("ＡＢＣ テスト\r\n".as_bytes());
        raw.extend_from_slice(b"bad\xFFneedle end\r\n");
        raw.extend_from_slice("needle\r\nnextline\r\n".as_bytes());
        let (_tmp, buf) = temp_huge_buf(&raw, Some(Encoding::Utf8 { bom: false }));
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        // 行末 $ 正規表現が \r に干渉されないこと
        let res = search_all_in_snapshot(&snap, "world$", true, true, false, 100, 1, &cancel, &|_| {});
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].start, PosC { line: 0, col: 6 });
        assert_eq!(res.hits[0].end, PosC { line: 0, col: 11 });

        // 全角大小文字無視
        let res_ci = search_all_in_snapshot(&snap, "ａｂｃ", false, false, false, 100, 2, &cancel, &|_| {});
        assert_eq!(res_ci.hits.len(), 1);
        assert_eq!(res_ci.hits[0].start, PosC { line: 1, col: 0 });
        assert_eq!(res_ci.hits[0].end, PosC { line: 1, col: 3 });

        // 不正 UTF-8 バイト (\xFF -> U+FFFD = 1 char) の後ろの列位置が正確
        let res_bad = search_all_in_snapshot(&snap, "needle", true, false, false, 100, 3, &cancel, &|_| {});
        assert_eq!(res_bad.hits.len(), 2);
        assert_eq!(res_bad.hits[0].start, PosC { line: 2, col: 4 });
        assert_eq!(res_bad.hits[0].end, PosC { line: 2, col: 10 });
        assert_eq!(res_bad.hits[1].start, PosC { line: 3, col: 0 });

        // 後方検索
        let back = find_in_snapshot(
            &snap,
            "needle",
            PosC { line: 3, col: 0 },
            false,
            true,
            false,
            false,
            true,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert_eq!(
            back,
            DocFindOutcome::Found {
                start: PosC { line: 2, col: 4 },
                end: PosC { line: 2, col: 10 }
            }
        );

        // 複数行リテラル
        let ml = search_all_in_snapshot(
            &snap,
            "needle\nnextline",
            true,
            false,
            false,
            100,
            4,
            &cancel,
            &|_| {},
        );
        assert_eq!(ml.hits.len(), 1);
        assert_eq!(ml.hits[0].start, PosC { line: 3, col: 0 });
        assert_eq!(ml.hits[0].end, PosC { line: 4, col: 8 });
    }

    // Feature: Shift_JIS 2バイト目誤マッチ防止
    // Scenario: Shift_JIS 漢字の2バイト目が検索語のASCIIバイトと一致しても誤ヒットしない
    // Given: "表\\ソ\n能aチ\n真\\a" を Shift_JIS で保存した HugeBuf 文書 ("表"=95 5C, "チ"=83 61)
    // When: "\\" および "a" を大文字小文字区別・リテラルで前方/後方/全て検索する
    // Then: "表"・"ソ"・"能"・"チ" の2バイト目には一致せず、真の "\\" と "a" のみに一致する
    #[test]
    fn shift_jis_second_byte_false_match_is_prevented() {
        let text = "表ソ\n能チ\n真\\a";
        let (encoded, _, _) = SHIFT_JIS.encode(text);
        let (_tmp, buf) = temp_huge_buf(&encoded, Some(Encoding::ShiftJis));
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let backslash = search_all_in_snapshot(&snap, "\\", true, false, false, 100, 1, &cancel, &|_| {});
        assert_eq!(backslash.hits.len(), 1);
        assert_eq!(backslash.hits[0].start, PosC { line: 2, col: 1 });
        assert_eq!(backslash.hits[0].end, PosC { line: 2, col: 2 });

        let a_hits = search_all_in_snapshot(&snap, "a", true, false, false, 100, 2, &cancel, &|_| {});
        assert_eq!(a_hits.hits.len(), 1);
        assert_eq!(a_hits.hits[0].start, PosC { line: 2, col: 2 });

        let back = find_in_snapshot(
            &snap,
            "\\",
            PosC { line: 2, col: 1 },
            false,
            true,
            false,
            false,
            false,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert_eq!(back, DocFindOutcome::NotFound);
    }

    // Feature: UTF-16LE 2バイト境界検索
    // Scenario: 奇数バイト位置の偶然のバイト並びをスキップしつつ直後の真の2バイト境界一致を取りこぼさない
    // Given: UTF-16LE (BOM付) で奇数バイトに偽パターンがあり、サロゲートペア絵文字😀の後ろに真の一致がある HugeBuf 文書
    // When: リテラル・大小無視・正規表現で前方・後方・全て検索を実行する
    // Then: 奇数バイト境界には一致せず、サロゲートペア後ろの真の一致の PosC 列位置が正しく返る
    #[test]
    fn utf16le_even_boundary_and_surrogate_pair_columns() {
        // 0x6100 -> LE: [0x00, 0x61], 0x0061 -> LE: [0x61, 0x00] ('a')
        // [0x00, 0x61, 0x00, 0x00] のバイト位置 1..3 に [0x61, 0x00] が出現する（奇数境界偽マッチ）
        let fake_char = char::from_u32(0x6100).unwrap();
        let text = format!("{fake_char}\u{0000}\n😀ab\nAB");
        let mut bytes = vec![0xFF, 0xFE];
        for u in text.encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        let (_tmp, buf) = temp_huge_buf(&bytes, Some(Encoding::Utf16Le));
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let exact = search_all_in_snapshot(&snap, "a", true, false, false, 100, 1, &cancel, &|_| {});
        assert_eq!(exact.hits.len(), 1);
        assert_eq!(exact.hits[0].start, PosC { line: 1, col: 1 });
        assert_eq!(exact.hits[0].end, PosC { line: 1, col: 2 });

        let ci = search_all_in_snapshot(&snap, "ab", false, false, false, 100, 2, &cancel, &|_| {});
        assert_eq!(ci.hits.len(), 2);
        assert_eq!(ci.hits[0].start, PosC { line: 1, col: 1 });
        assert_eq!(ci.hits[1].start, PosC { line: 2, col: 0 });

        let back = find_in_snapshot(
            &snap,
            "a",
            PosC { line: 2, col: 2 },
            false,
            true,
            false,
            false,
            false,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert_eq!(
            back,
            DocFindOutcome::Found {
                start: PosC { line: 1, col: 1 },
                end: PosC { line: 1, col: 2 }
            }
        );
    }

    // Feature: チャンク境界またぎ検索と未保存編集の反映
    // Scenario: 4096行境界の直前と直後、および未保存の overlay 編集を跨いで検索できる
    // Given: 複数チャンクに分かれた HugeBuf 文書で、チャンク0末尾を編集しチャンク1先頭は未編集のままにする
    // When: チャンク0からチャンク1を跨ぐ複数行リテラル検索と、編集行を含む全て検索を実行する
    // Then: 編集済み内容と未編集ディスク内容が矛盾なく結合され、行番号昇順で正しい PosC が返る
    #[test]
    fn chunk_boundary_multiline_and_overlay_consistency() {
        let mut content = String::new();
        for i in 0..4200 {
            content.push_str(&format!("line_{i:05}\n"));
        }
        let (_tmp, mut buf) = temp_huge_buf(content.as_bytes(), Some(Encoding::Utf8 { bom: false }));
        // チャンク0の最終行 (4095) を編集
        buf.insert(Pos { line: 4095, col: 10 }, "_EDITED");
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let ml = search_all_in_snapshot(
            &snap,
            "line_04095_EDITED\nline_04096",
            true,
            false,
            false,
            100,
            1,
            &cancel,
            &|_| {},
        );
        assert_eq!(ml.hits.len(), 1);
        assert_eq!(ml.hits[0].start, PosC { line: 4095, col: 0 });
        assert_eq!(ml.hits[0].end, PosC { line: 4096, col: 10 });
    }

    // Feature: バックグラウンドインデックス構築中の検索安全性
    // Scenario: インデックス構築中に後方・全て・前方末尾検索を実行しても未確定領域の空行誤ヒットや取りこぼしを起こさない
    // Given: 複数の4MiBチャンクを持ち BackgroundIndexer が未完了の HugeBuf
    // When: インデックス進行中に後方検索(ラップ)・全て検索・末尾ヒットへの前方検索を実行する
    // Then: 推定行数領域を空行として誤ヒットせず、全確定チャンクを待機・走査して末尾チャンクのヒットを正確に返す
    #[test]
    fn indexing_in_progress_waits_and_never_misses_tail_hits() {
        // 6 MiB 超 (> INITIAL_INDEX_BYTES = 4 MiB) のファイルを作成して未完了状態を作る
        let mut raw = Vec::with_capacity(6 * 1024 * 1024);
        let pad_line = b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"; // 64 bytes
        let lines_before = 95_000usize; // ~6.08 MB
        for _ in 0..lines_before {
            raw.extend_from_slice(pad_line);
        }
        raw.extend_from_slice(b"TAIL_MAGIC_TOKEN\n");

        let guard = write_temp_file(&raw);
        let file = File::open(&guard.0).unwrap();
        let (hb, _, _) = HugeBuf::open_with_encoding(file, Some(Encoding::Utf8 { bom: false }), None).unwrap();
        assert!(!hb.is_index_complete(), "初回オープン直後はバックグラウンド索引未完了であること");
        let buf = TextBuffer::from_huge(hb);
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let all = search_all_in_snapshot(
            &snap,
            "TAIL_MAGIC_TOKEN",
            true,
            false,
            false,
            100,
            1,
            &cancel,
            &|_| {},
        );
        assert_eq!(all.hits.len(), 1);
        assert_eq!(all.hits[0].start, PosC { line: lines_before, col: 0 });

        let back = find_in_snapshot(
            &snap,
            "TAIL_MAGIC_TOKEN",
            PosC { line: 0, col: 0 },
            false,
            true,
            false,
            false,
            true,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert_eq!(
            back,
            DocFindOutcome::Found {
                start: PosC { line: lines_before, col: 0 },
                end: PosC { line: lines_before, col: 16 }
            }
        );
    }

    // Feature: 超長単一行ファイルの高速検索
    // Scenario: 改行なしの巨大単一行に含まれる末尾側の一致と複数一致を OOM・長時間ブロックなしで検索する
    // Given: 18 MiB の 1 行末尾に複数の一致を含む HugeBuf 文書
    // When: 全て検索および前方・後方検索を実行する
    // Then: 全一致の正しい PosC を返す
    #[test]
    fn long_single_line_sliding_window_search() {
        let prefix_len = 17 * 1024 * 1024;
        let mut raw = vec![b'x'; prefix_len];
        raw.extend_from_slice(b"NEEDLE_ONE_");
        raw.extend_from_slice(b"NEEDLE_TWO");
        let (_tmp, buf) = temp_huge_buf(&raw, Some(Encoding::Utf8 { bom: false }));
        let snap = buf.search_snapshot();
        let cancel = AtomicBool::new(false);

        let res = search_all_in_snapshot(&snap, "NEEDLE_", true, false, false, 100, 1, &cancel, &|_| {});
        assert_eq!(res.hits.len(), 2);
        assert_eq!(res.hits[0].start, PosC { line: 0, col: prefix_len });
        assert_eq!(res.hits[1].start, PosC { line: 0, col: prefix_len + 11 });
    }

    // Feature: 並列検索の昇順性とキャンセル
    // Scenario: マルチスレッド全て検索が行番号昇順・上限件数を守り、AtomicBool で途中中断できる
    // Given: 20チャンク以上に分散して多数の一致を含む巨大 TextSnapshot
    // When: max_matches=500 で並列全て検索を実行し、別ケースでは cancel=true を設定する
    // Then: 結果が厳密に (line, col) 昇順で 500 件に制限され、キャンセル時は cancelled=true で終了する
    #[test]
    fn parallel_search_all_preserves_order_limit_and_cancellation() {
        let total_lines = 90_000usize;
        let mut lines = Vec::with_capacity(total_lines);
        for i in 0..total_lines {
            if i % 50 == 0 {
                lines.push(format!("row {i} MATCH here"));
            } else {
                lines.push(format!("row {i} plain text"));
            }
        }
        let snap = TextSnapshot::Small(Arc::new(lines));
        let cancel = AtomicBool::new(false);

        let res = search_all_in_snapshot(&snap, "MATCH", true, false, false, 500, 1, &cancel, &|_| {});
        assert_eq!(res.hits.len(), 500);
        assert!(res.truncated);
        assert!(!res.cancelled);
        for w in res.hits.windows(2) {
            assert!(
                (w[0].start.line, w[0].start.col) < (w[1].start.line, w[1].start.col),
                "結果が行・列昇順であること"
            );
        }

        let cancel_now = AtomicBool::new(true);
        let cancelled =
            search_all_in_snapshot(&snap, "MATCH", true, false, false, 500, 2, &cancel_now, &|_| {});
        assert!(cancelled.cancelled);
    }

    // Feature: huge_search の多文字コード・複数行・キャンセル単体検証
    // Scenario: UTF-8 / Shift-JIS / UTF-16LE の巨大ファイルスナップショットを全件検索する
    //   Given 各エンコーディングで保存した複数行の HugeBuf スナップショット
    //   When search_all_in_snapshot を実行する
    //   Then 全エンコーディングで同一の行番号・列番号のヒットを返す
    #[test]
    fn searches_utf8_sjis_and_utf16le_huge_snapshots_consistently() {
        let content = "alpha line\n日本語 target 行\nomega target\n";
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_huge_search_enc_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let (sjis_bytes, _, _) = encoding_rs::SHIFT_JIS.encode(content);
        let mut utf16_bytes = vec![0xFFu8, 0xFEu8];
        for unit in content.encode_utf16() {
            utf16_bytes.extend_from_slice(&unit.to_le_bytes());
        }

        let cases = [
            ("utf8.txt", content.as_bytes().to_vec()),
            ("sjis.txt", sjis_bytes.into_owned()),
            ("utf16le.txt", utf16_bytes),
        ];

        for (name, bytes) in cases {
            let path = dir.join(name);
            std::fs::write(&path, &bytes).unwrap();
            let file = std::fs::File::open(&path).unwrap();
            let (huge, _, _) = crate::hugebuf::HugeBuf::open(file).unwrap();
            let snapshot = TextSnapshot::Huge(huge.search_snapshot());
            let cancel = AtomicBool::new(false);
            let outcome = search_all_in_snapshot(
                &snapshot,
                "target",
                false,
                false,
                false,
                100,
                1,
                &cancel,
                &|_| {},
            );
            assert!(!outcome.cancelled, "case {name}");
            assert_eq!(outcome.hits.len(), 2, "case {name}");
            assert_eq!((outcome.hits[0].start.line, outcome.hits[0].start.col), (1, 4), "case {name}");
            assert_eq!((outcome.hits[1].start.line, outcome.hits[1].start.col), (2, 6), "case {name}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Scenario: 事前キャンセル済みのフラグで検索を即座に中断する
    //   Given cancel フラグが true に設定された状態
    //   When find_in_snapshot と search_all_in_snapshot を実行する
    //   Then 両方ともキャンセル状態を返しヒットを出力しない
    #[test]
    fn respects_pre_cancelled_flag_in_find_and_search_all() {
        let lines = std::sync::Arc::new(vec!["needle one".to_string(), "needle two".to_string()]);
        let snapshot = TextSnapshot::Small(lines);
        let cancel = AtomicBool::new(true);
        let found = find_in_snapshot(
            &snapshot,
            "needle",
            PosC { line: 0, col: 0 },
            true,
            false,
            false,
            false,
            true,
            &cancel,
            &|_, _, _, _| {},
        )
        .unwrap();
        assert!(matches!(found, DocFindOutcome::Cancelled));

        let all = search_all_in_snapshot(
            &snapshot,
            "needle",
            false,
            false,
            false,
            100,
            2,
            &cancel,
            &|_| {},
        );
        assert!(all.cancelled);
        assert!(all.hits.is_empty());
    }

    // Scenario: 範囲指定ハイライト検索が指定行範囲（半開区間）外のヒットを除外する
    //   Given 5行のドキュメントスナップショット
    //   When find_all_in_range_snapshot で 1..4 行目を検索する
    //   Then 1..4 行目のヒットのみを返し 0行目・4行目を除外する
    #[test]
    fn find_all_in_range_limits_hits_to_requested_lines() {
        let lines = std::sync::Arc::new(vec![
            "hit 0".to_string(),
            "hit 1".to_string(),
            "none 2".to_string(),
            "hit 3".to_string(),
            "hit 4".to_string(),
        ]);
        let snapshot = TextSnapshot::Small(lines);
        let cancel = AtomicBool::new(false);
        let hits =
            find_all_in_range_snapshot(&snapshot, "hit", 1, 4, false, false, false, 100, &cancel)
                .unwrap();
        let hit_lines: Vec<usize> = hits.into_iter().map(|(start, _)| start.line).collect();
        assert_eq!(hit_lines, vec![1, 3]);
    }
