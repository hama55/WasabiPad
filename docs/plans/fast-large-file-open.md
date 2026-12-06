# WasabiPad 大規模ファイル即時オープン・非ロック化・OOM対策 アーキテクチャ刷新設計書

---

## 1. 背景・ゴール・非ゴール（YAGNI）

### 1.1 背景
現行 WasabiPad は 100MB 以上のテキストファイルで `HugeBuf` による遅延デコードを採用しているが、実測・構造上以下のボトルネックにより EmEditor 級（数百MB〜数十GB）の即時オープンと安全な編集を阻害している。
1. オープン時に `HugeBuf::open_with_encoding` がファイル全量を `encoding_rs::Decoder` でデコード＋`<img` スキャンしており、数GBで数秒〜数分のブロッキングと大量CPU消費が発生する。
2. `Mapping`（`CreateFileMappingW` / `MapViewOfFile`）と `open_exclusive`（`FILE_SHARE_READ` のみ）により、開いている間は他アプリからの追記・上書き・リネーム・削除を阻害し、外部変更ポーリング（`stamp`）も無効化されている。
3. UTF-16LE は `HugeBuf` 非対応で 256MB 上限・全量 RAM 読込にフォールバックしている。
4. `.csv` / `.md` / `.html` の自動プレビューや `markdown_fence_state_before`・`find_all_in_range(max_matches=0)`・`find_backward`・`Ctrl+A`→`Ctrl+C` 等が全文走査または JS 側 OOM を引き起こす。

### 1.2 ゴール
- **瞬時オープン**: 100MB〜数十GBのファイルでも、先頭サンプル判定＋先頭一定量（4 MiB）の初期インデックス化のみで `DocInfo` を即返却し、初回描画を数ミリ秒〜数十ミリ秒で完了させる。
- **バックグラウンド行インデックス**: 残りの改行インデックスをバックグラウンドスレッドで `memchr`（UTF-16LE は 2バイト境界の `\n\0`）走査し、`DocumentOpenGeneration` および RAII (`Drop`) で即座に中断可能にする。総行数は推定値→確定値へ段階更新する。
- **完全非ロック運用＋安全読込**: `Mapping`（mmap）を廃止し、`FileExt::seek_read`（Windows `ReadFile` + オフセット指定）による必要チャンクのみ読込へ移行。テキストファイルはサイズを問わず `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE` で開き、既存の `stamp` ポーリングによる外部変更検知・競合保護と統合する。
- **UTF-16LE 大規模対応**: 256MB 上限（`MAX_UTF16_BYTES`）を撤廃し、`HugeBuf` で直接扱う。
- **OOM / ハング経路根絶**: 大規模ファイル時の自動プレビュー・全文JS転送・Markdown 0行目全走査・無制限検索/置換を安全化する。

### 1.3 非ゴール（YAGNI）
- ピーステーブル（Piece Table）へのバッファ構造全面書き換え（現行 `overlay: BTreeMap<usize, Vec<String>>` + チャンク構造で要件を満たせるため維持）。
- 数GBファイルの自動ライブプレビューレンダリングや巨大ファイル向け 3-way 自動マージ（`merge_base` を RAM に持つと OOM するため、巨大ファイルは再読込/別名退避/無視の 3 択とする）。
- UTF-16BE のフルサポート（3.4 節で比較検討の上、見送り判断）。
- アーカイブ（`.zip` / `.7z` / `.xls`）の非ロック化（3.4 節の理由により既存の `open_exclusive` をアーカイブ専用として維持）。
- 非表示バックグラウンドタブの Rust 側マルチドキュメント常駐（現行 `TabManager` の単一アクティブ `Doc` アーキテクチャを維持）。

---

## 2. 現行の課題と新アーキテクチャ概要

### 2.1 現行アーキテクチャの課題一覧（コードベース調査結果）
| 領域 | 現状箇所 | 課題 |
|---|---|---|
| オープン時全デコード | `core/src/hugebuf.rs:230-288` (`scan_decoded_chunk`) | `4 MiB` ごとに `12 MiB` バッファへ全量デコード＋`<img` 走査し、数GBで長時間CPU/IOを占有。 |
| 排他ロック＋mmap | `core/src/hugebuf.rs:20-85`, `core/src/fileio.rs:220-225, 302` | `open_exclusive` (`FILE_SHARE_READ`) + `CreateFileMappingW` で他アプリの書換・追記・削除を阻害。 |
| UTF-16LE 256MB制限 | `core/src/fileio.rs:96, 330-356`, `hugebuf.rs:216, 224` | UTF-16LE が `HugeBuf` 非対応。`> 256 MiB` は拒否、それ未満も全量 RAM 展開。 |
| 外部変更未検知 | `core/src/fileio.rs:348`, `core/src/doc.rs:1406-1432` | 巨大ファイルは `stamp: None` のため外部変更（縮小/上書き/削除）を検知できない。 |
| バイナリ判定漏れ | `core/src/fileio.rs:466-487` (`open_binary_metadata`) | `.pdf` / `.sqlite` / バイナリ画像が `open_binary_metadata` 対象外でテキスト読込経路を通る。 |
| 自動プレビュー OOM | `ui/main.ts:978-1046`, `ui/live-viewers.ts:121-125`, `ui/line-cache.ts:108-118` | `.csv`/`.md`/`.html` を開くと即 `wholeRange()` + `textInRange()` で全文を JS 文字列化して OOM。カーソル移動・編集ごとに再走。 |
| Markdown フェンス走査 | `core/src/doc.rs:3674-3700`, `ui/editor-mutation.ts:183, 232` | 編集中に 0行目からカーソル行まで全行デコードして `Mutex<DocState>` を長時間ロック。 |
| 無制限検索 / 後方検索 | `ui/editor.ts:281, 2843`, `core/src/search.rs:59-111, 202-270`, `core/src/search_replace.rs` | `find_all_in_range(..., max_matches=0)` と `find_backward` が `Mutex<DocState>` 保持のまま全行走査。`replace_all_chunk` の無制限 `overlay`/`UndoEntry` 化で OOM。 |
| フロント補助処理の罠 | `ui/editor.ts:544, 1786, 1986`, `ui/editor-math.ts:15` | `Ctrl+A`→`Ctrl+C`、`createExternalSourceNavigator`、`editDiagramAt` の全文取得、`charLen` の `[...text].length` 配列化、`Sidebar`/`EditorSearchResults` の非スケールDOM。 |

### 2.2 新アーキテクチャ全体像
```
[Frontend UI (VirtualEditor / LineCache / StatusBar)]
   │ 1. open_path / select_entry
   ▼
[Tauri Commands (src-tauri)] ── DocumentOpenGeneration (AtomicU64)
   │
   │ 2. 先頭1MiB判定 + 先頭4MiB初期インデックス構築 (~数ms)
   │    ファイル共有モード: FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
   ▼
[DocInfo 即時返却] (line_count=推定総行数, indexed_line_count, line_count_estimated, index_id)
   │
   ├──▶ [WebView 初回描画] (先頭可視行を seek_read 経由で即取得・描画)
   │
   └──▶ [Background Indexer Thread] (DocState Mutex 非保持・generation監視)
           │ 4MiB ずつ FileExt::seek_read + memchr (UTF-16LEは2B境界 \n\0)
           │ → IndexShared (Arc<(Mutex<IndexShared>, Condvar)>) へ確定ChunkEntry追記
           │ → ~100ms 間隔で EVENT_DOCUMENT_INDEX_PROGRESS を emit
           ▼
        [UI 進捗反映] 推定行数 → 確定行数へ更新・スクロールバー同期・未到達域の自動再描画
```

---

## 3. 要件1〜4の詳細設計

### 3.1 要件1: オープン時の全量デコード・`<img` スキャン廃止

#### (1) 先頭サンプル判定のみへの一本化
- **対象ファイル**: `core/src/fileio.rs`, `core/src/hugebuf.rs`
- **定数**: `HEAD_SAMPLE_BYTES: usize = 1024 * 1024`（1 MiB、現行 `hugebuf.rs:212` と同一）。
- **判定ロジック (`core/src/fileio.rs`)**:
  - 旧 `detect_mmap_format` を廃止し、`detect_huge_format(bytes: &[u8]) -> (Encoding, usize, Eol)` に刷新（UTF-16LE も `None` を返さず直接処理するため返り値を非 `Option` 化）。
    1. `[0xFF, 0xFE]` で始まる → `(Encoding::Utf16Le, 2, detect_eol_utf16le(&bytes[2..]))`
    2. `[0xEF, 0xBB, 0xBF]` で始まる → `(Encoding::Utf8 { bom: true }, 3, detect_eol_bytes(&bytes[3..]))`
    3. `valid_utf8_prefix(bytes)` → `(Encoding::Utf8 { bom: false }, 0, detect_eol_bytes(bytes))`
    4. それ以外 → `(Encoding::ShiftJis, 0, detect_eol_bytes(bytes))`
  - **EOL 判定 (`detect_eol_utf16le`)**:
    - 2バイト境界の `[0x0A, 0x00]` を探索し、直前 2 バイトが `[0x0D, 0x00]` なら `Eol::Crlf`、そうでなければ `Eol::Lf`、改行無しならデフォルト `Eol::Crlf`。
  - **バイナリ判定 (`is_binary_sample(sample: &[u8], enc: Encoding) -> bool`)**:
    - オープン時の先頭サンプル `head`（最大 1 MiB）のみで判定し、2MB 以降のデコード走査は一切行わない。
    - 1 MiB 境界でマルチバイト文字が途中で切れて誤判定になるのを防ぐため、`trim_incomplete_tail(sample, enc)` を行った上で既存の `is_binary_for_encoding` 相当の検査を行う:
      - `Utf8`: BOM 除去後、末尾の不完全 UTF-8 シーケンス（最大 3 バイト、`std::str::from_utf8` の `error.error_len().is_none()`）を切り落とし、NUL バイト有無 + `from_utf8` で判定。
      - `ShiftJis`: `bytes.contains(&0)` なら `true`。末尾 1 バイトが先行バイトで切れる可能性を考慮し、末尾 1..=2 バイト以内のエラーか、`SHIFT_JIS.decode_without_bom_handling` の先頭 `(len - 2)` までで `had_errors` が無いかで判定。
      - `Utf16Le`: BOM `[0xFF, 0xFE]` 除去後、サンプルがファイル全体（`file_len <= HEAD_SAMPLE_BYTES`）なら奇数長は `true`、サンプル切り詰め時は末尾 1 バイトを落として偶数長化し、**2バイト単位 `[0x00, 0x00]` の存在** または **`UTF_16LE.decode_without_bom_handling` のサロゲートエラー（末尾の孤立上位サロゲート 2 バイトはサンプル境界として許容）** で判定。
      - **注意**: UTF-16LE では ASCII 文字の奇数バイトが `0x00` になるため、`sample.contains(&0)` は**絶対に使わない**。

#### (2) `image_tag_lines` の参照箇所と廃止・置き換え方針
全コードベース検索で確認された `image_tag_lines` 関連箇所：
1. `core/src/hugebuf.rs:101, 115-143, 243-279, 317, 328, 666-699`: `HugeBuf::image_tag_lines: BTreeSet<usize>`, `scan_decoded_chunk()`, `image_tag_lines()`。
2. `core/src/buffer.rs:20, 36-43, 49-62, 122, 153`: `TextBuffer::image_tag_lines`, `from_text`, `from_huge`, `preceding_image_tag_line`, `update_image_tag_lines`。
3. `core/src/document_assets.rs:166-221`: `image_references_in_lines(buf, first, last)` が `buf.preceding_image_tag_line(first)` を呼び出す（呼び出し元は `core/src/editing.rs:28, 50, 104, 131`）。
4. `core/src/doc.rs:2751, 2772` (`read_diagram_asset`): `image_sources(&self.buf)` が `0..buf.line_count()` を全行走査。
5. `core/src/doc.rs:3006` (`cleanup_unused_images`): 既に `if self.buf.is_huge() { return Ok(()); }` でスキップ済み。

**設計方針（既存仕様を維持しつつ O(1) 化）**:
- `HugeBuf` から `image_tag_lines` フィールド・`scan_decoded_chunk()`・`image_tag_lines()` を**完全削除**する。
- `TextBuffer` (`core/src/buffer.rs`):
  - `Store::Small`: 現行どおり `image_tag_lines: BTreeSet<usize>` を構築・維持する（小ファイルの仕様・テスト 100% 維持）。
  - `Store::Huge`: `image_tag_lines` は空のまま保持し、`update_image_tag_lines` は `if self.is_huge() { return; }` で何もしない。
  - `TextBuffer::preceding_image_tag_line(&self, line: usize) -> Option<usize>`:
    - `Store::Small` の場合は現行どおり `self.image_tag_lines.range(..=line).next_back().copied()`。
    - `Store::Huge` の場合は、`document_assets.rs:163-164` の `MAX_IMAGE_TAG_SCAN_LINES`（64行）・`MAX_IMAGE_TAG_SCAN_BYTES`（64 KiB）を SSoT（`pub(crate)` 定数として共有、DRY）にし、`line` から最大 64 行・累積 64 KiB だけ後方へ `self.line(k)` を走査して `Self::has_image_tag` に一致する直近行を返す。
    - 元々 `image_references_in_lines` は `first.saturating_sub(opening) <= 64` の範囲しか採用しないため、仕様上完全に等価かつメモリ消費ゼロになる。
- `Doc::read_diagram_asset` (`core/src/doc.rs:2751, 2770`):
  - `self.buf.is_huge()` の場合は `image_sources(&self.buf)` による全行走査と `(0..line_count)` 全連結を実行しない（`owns` = `<memo>.image/` 配下チェックのみ許可し、親フォルダ直下の任意画像参照走査は行わない）。

#### (3) `open_binary_metadata` の拡充 (`core/src/fileio.rs:466-487`)
- 現行は `is_video_extension || is_office_extension` のみバイナリメタデータ短絡していたため、大容量 `.pdf` / `.sqlite` / バイナリ画像が `HugeBuf` 走査・全量 RAM 読込されていた。
- 拡張対象: `is_video_extension || is_office_extension || ext.eq_ignore_ascii_case("pdf") || is_binary_image_with_extension(classified_path, None) || is_sqlite_magic(classified_path, file)`。
  - `is_sqlite_magic`: 拡張子が `.sqlite` / `.sqlite3` / `.db` の場合のみ先頭 16 バイトを読み、`b"SQLite format 3\0"` に一致したらバイナリメタデータ短絡（SQLite でない `.db` テキストファイルはそのままテキストとして開ける）。
  - `open_as: Txt` 等の明示指定時は `classified_path` 拡張子が変わるため従来どおりテキストとして開ける。

---

### 3.2 要件2: 先頭即時表示＋バックグラウンド行インデックス構築

#### (1) データ構造 (`core/src/hugebuf.rs`)
```rust
pub const CHUNK: usize = 4096;                     // 1チャンクの最大行数
pub const CHUNK_MAX_BYTES: usize = 8 * 1024 * 1024; // 1チャンクの最大バイト数 (8 MiB, 巨大行による肥大化防止)
const HEAD_SAMPLE_BYTES: usize = 1024 * 1024;       // 1 MiB
const INITIAL_INDEX_BYTES: usize = 4 * 1024 * 1024; // 初回同期インデックス対象 (4 MiB)
const SCAN_CHUNK_BYTES: usize = 4 * 1024 * 1024;    // バックグラウンド走査チャンク (4 MiB)
const INDEX_PROGRESS_INTERVAL_MS: u64 = 100;        // UI通知間隔
const CACHE_MAX_CHUNKS: usize = 4;
const CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;    // デコードキャッシュ合計バイト上限

#[derive(Clone, Copy, Debug)]
pub(crate) struct ChunkEntry {
    pub start_byte: u64, // チャンク先頭バイト位置 (chunk 0 は bom_len)
    pub end_byte: u64,   // チャンク終端バイト位置 (中間チャンクは改行直後、末尾は file_len)
    pub orig_lines: u32, // 元ファイルでのこのチャンクの行数
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IndexStatus {
    Building,
    Complete,
    Failed(String),
}

pub(crate) struct IndexShared {
    pub entries: Vec<ChunkEntry>,
    pub indexed_bytes: u64,
    pub indexed_orig_lines: usize,
    pub bom_len: u64,
    pub file_len: u64,
    pub status: IndexStatus,
    pub edit_line_delta: AtomicIsize, // 編集中に行増減してもバックグラウンド通知と SSoT 一致
}
```
- `IndexShared` は `Arc<(Mutex<IndexShared>, Condvar)>` で保持する。
- `HugeBuf` 構造体:
  ```rust
  pub struct HugeBuf {
      file: Option<Arc<File>>, // open_shared で開いたファイルハンドル (Seek位置非依存の seek_read 用)
      index_id: u64,           // AtomicU64 採番。フロント進捗イベント照合用
      shared: Arc<(Mutex<IndexShared>, Condvar)>,
      cancelled: Arc<AtomicBool>,
      pub enc: Encoding,
      pub orig_eol: Eol,
      binary: bool,
      bom_len: u64,
      chunks: RefCell<ChunkTable>, // shared.entries を差分同期したローカル表
      overlay: BTreeMap<usize, Vec<String>>,
      cache: RefCell<Vec<(usize, usize, Arc<Vec<String>>)>>, // (chunk_idx, byte_size, lines)
  }
  ```
  - `Drop for HugeBuf`: `self.cancelled.store(true, Ordering::Relaxed);`（タブ切替・クローズ・再読込で古い `HugeBuf` が破棄された瞬間にバックグラウンドスレッドを即停止）。
- `ChunkTable` フィールド:
  - `synced_entries: usize`
  - `entries: Vec<ChunkEntry>`（`start_byte`, `end_byte`, `orig_lines`）
  - `counts: Vec<u32>`（編集により増減し得る現在行数）
  - `prefix: Vec<u64>`, `prefix_valid: bool`
  - `synced_total_lines: usize`（同期済みチャンクの現在総行数）

#### (2) オープン・バックグラウンドスキャン・総行数推定
1. **即時オープン (`HugeBuf::open_with_encoding`)**:
   - `file` から `file_len = file.metadata()?.len()` と `stamp` を取得。
   - 先頭 `HEAD_SAMPLE_BYTES` (1 MiB) を `seek_read(0)` で読み、`enc`, `bom_len`, `eol`, `binary` を確定。
   - 続けて `bom_len` から先頭 `INITIAL_INDEX_BYTES`（4 MiB）を走査（`memchr` / UTF-16LE 2バイト境界 `\n\0`）。
   - 4 MiB 内に 1 個以上改行があれば最後の改行直後までを確定 `ChunkEntry` として `IndexShared.entries` へ格納し、即座に `HugeBuf` を返却。
   - 4 MiB 内に 1 個も改行がない場合（超長1行）のみ、`cancelled` / `LoadProgress` を 4 MiB ごとに確認しつつ最初の改行または EOF までスキャンしてチャンク 0 を確定させる。
   - `file_len` まで初期走査で到達した場合はその場で `IndexStatus::Complete`。残余があれば `IndexStatus::Building` のまま `DocInfo` を返す。
2. **総行数の推定ロジック (`IndexShared::estimated_orig_lines(&self) -> usize`)**:
   - `IndexStatus::Complete` / `Failed` の場合: `self.indexed_orig_lines`。
   - `IndexStatus::Building` の場合:
     - `scanned_body = self.indexed_bytes.saturating_sub(self.bom_len).max(1)`
     - `avg_bytes_per_line = (scanned_body / self.indexed_orig_lines.max(1) as u64).max(1)`
     - `remaining = self.file_len.saturating_sub(self.indexed_bytes)`
     - `est_remaining = (remaining / avg_bytes_per_line).max(1)`
     - 返り値: `self.indexed_orig_lines.saturating_add(est_remaining as usize)`
   - `HugeBuf::line_count(&self)` は `((shared.estimated_orig_lines() as isize) + shared.edit_line_delta.load(Relaxed)).max(1) as usize`。
   - `HugeBuf::indexed_line_count(&self)` は `sync_index()` 後の `synced_total_lines`（実際に読み書き・座標変換可能な確定済み行数）。
3. **バックグラウンドワーカー起動 (`Doc::start_background_indexing` / `commands/document.rs`)**:
   - `open_path` / `select_entry` / `reload_from_disk` / `reload_with_encoding` で `*doc = d` として確定採用された**直後**（または `reload` 成功直後）に、`!d.is_index_complete()` ならワーカースレッドを起動する。
   - ワーカーは **`DocState` Mutex を一切保持しない**。`Arc<File>` に対し `seek_read` で `SCAN_CHUNK_BYTES`（4 MiB）ずつ読み、`memchr`（UTF-16LE は偶数境界の `\n\0`）で改行を数える。
   - 各 4 MiB ループの先頭で以下を確認し、どちらか true なら即終了:
     - `cancelled.load(Ordering::Relaxed)`（`HugeBuf::drop` 等）
     - `!latest.is_current(generation)`（`DocumentOpenGeneration` による割り込み中断）
   - チャンク上限（`CHUNK = 4096` 行 **または** `CHUNK_MAX_BYTES = 8 MiB`）に達したら短い `IndexShared` ロックを取り `entries.push(...)` + `indexed_bytes` 更新 + `condvar.notify_all()`。
   - `INDEX_PROGRESS_INTERVAL_MS`（100ms）経過、または EOF 完了時に `EVENT_DOCUMENT_INDEX_PROGRESS` を `app.emit` する（emitted 前にも `latest.is_current(generation)` をチェック）。

#### (3) IPC 型・イベント・プロトコル変更
- **`shared/protocol.json`** (`npm run sync:protocol` で `core/src/protocol.rs` と `ui/generated/Protocol.ts` へ自動反映):
  - `events` に `"documentIndexProgress": "document-index-progress"` を追加。
- **`core/src/document_types.rs`** (`npm run sync:ipc` で `ui/generated/*.ts` へ反映):
  - `DocInfo` に以下 3 フィールドを追加（テストリテラル数 ~12 箇所の更新のみで済み影響小）:
    - `pub indexed_line_count: usize`
    - `pub line_count_estimated: bool`
    - `pub index_id: u64`（非 Huge / 完了済み含む一意ID、進捗イベント照合用）
  - 新規イベントペイロード型 `DocumentIndexProgress` (`#[derive(Serialize, Clone, ts_rs::TS)] #[ts(export)]`):
    ```rust
    pub struct DocumentIndexProgress {
        pub index_id: u64,
        pub line_count: usize,
        pub indexed_line_count: usize,
        pub indexed_bytes: u64,
        pub total_bytes: u64,
        pub estimated: bool,
        pub done: bool,
        pub error: Option<String>,
    }
    ```
- **`core/src/doc.rs` / `src-tauri/src/main.rs` 既存コマンド**:
  - `Doc::lines(start, count)`: `start >= self.buf.indexed_line_count()` なら `Vec::new()` を返し、また `start + count` は `indexed_line_count()` でクランプする（未確定領域の空文字を返さない）。
  - `Doc::line_char_len(line)`: `line >= self.buf.indexed_line_count()` なら `0`。

#### (4) UI 状態遷移 (`ui/`)
- `ui/session.ts` (`DocumentSession`): `indexedLineCount: number`, `lineCountEstimated: boolean`, `indexId: number` を追加。
- `ui/main.ts`:
  - `api.onDocumentIndexProgress((progress) => ...)` を購読。
  - `progress.index_id !== doc.current.indexId` なら破棄（旧タブ・旧オープン世代のイベントを完全無視）。
  - 一致する場合:
    1. `doc.updateIndexProgress(progress)`（`session` の `lineCount`, `indexedLineCount`, `lineCountEstimated` を更新）。
    2. `editingStatusbar.setLineCount(progress.line_count, progress.estimated)`（推定中はステータスバーへ `約 X 行 (読込中 XX%)` 等を表示、完了時に確定 `X 行` へ切替）。
    3. `editor.updateIndexProgress(progress)`:
       - 境界チャンク `LineCache.chunkOf(prevIndexedLineCount - 1)` が部分チャンクだった場合にのみ局所 invalidate（既にキャッシュ済みの先頭チャンク群は破棄しない）。
       - `this.lineCount` と `this.indexedLineCount` / `this.indexComplete` を更新、`updateMetrics()` でスクロールバー高さを追従（`wasAtBottom` または `pendingEndJump` 中ならスクロール位置も新末尾へ追従）。
       - `render()` 内のチャンク fetch ループで **`if (!this.indexComplete && c * LineCache.CHUNK >= this.indexedLineCount) continue;` をガード** し、未インデックス領域を何度も IPC フェッチして無限ループになるのを防ぐ。未到達行は既存の `"…"` プレースホルダ表示のままとし、`updateIndexProgress` の `this.schedule()` によって到達瞬間に自動描画する。
       - `done === true` で `pendingEndJump` / `pendingSelectAll` の待機 Promise を解決する。

---

### 3.3 要件3: 大規模ファイル時の自動プレビュー・全文走査トラップ抑止

#### (1) 自動プレビューおよび `wholeRange()` + `textInRange()` OOM 抑止
1. **SSoT 上限定数 (`ui/viewer-formats.ts` / `ui/line-cache.ts`)**:
   - `AUTO_TEXT_PREVIEW_MAX_BYTES = 10 * 1024 * 1024`（10 MiB）：テキスト系自動プレビューを抑止する閾値。
   - `MAX_TEXT_IN_RANGE_BYTES = 32 * 1024 * 1024`（32 MiB）および `MAX_TEXT_IN_RANGE_LINES = 200_000`：`LineCache.textInRange` / クリップボードコピーのハード上限。
2. **自動プレビュー抑止 (`ui/main.ts:978-1046` `syncPreviewDocument`)**:
   - `viewerFormatForAutomaticPreview` がテキスト展開型プレビュー（`"csv"` | `"markdown"` | `"html"`）かつ `session.isHuge || session.byteLen > AUTO_TEXT_PREVIEW_MAX_BYTES` の場合:
     - `syncPreviewDocument` は自動プレビューを開かず `clearPreview(session)` としてエディタ単体で即表示する（`pdf` / `sqlite` / `video` / `office` / `image` は `textInRange` を使わないため従来どおり許可）。
   - **重要**: `VirtualEditor.notifyCursor` / `applyResult` がカーソル移動や入力のたびに `liveViewers.scheduleRefresh()` を呼ぶ構造のため、そもそも大規模ファイルで全文プレビューを `LiveViewers` に登録しないことが根本対策となる。
3. **手動プレビュー起動時・`LineCache.textInRange` 自身のハードガード**:
   - `editor.openTextViewer` (`ui/editor.ts:1836`): `range === null`（全文）かつ `this.docByteLen > MAX_TEXT_IN_RANGE_BYTES`（または `this.isHuge`）の場合、エラー通知（`"ファイルサイズが大きすぎるため全文プレビューを表示できません。範囲を選択してからプレビューを開いてください"`）を出して `null` を返し、`wholeRange()` + `textInRange()` を実行させない。範囲選択がある場合はその範囲を `textInRange` へ渡す。
   - `LineCache.textInRange(start, end)` (`ui/line-cache.ts:108`): ループ中に累積文字数（UTF-16 コード単位長）が `MAX_TEXT_IN_RANGE_BYTES / 2`（または UTF-8 換算上限）を超えた瞬間に安全エラーを throw し、どの経路（`copy` / `LiveViewers` / `editDiagramAt` / 登録コマンド文字列）から呼ばれても JS OOM を物理的に不可能にする。

#### (2) Markdown `markdown_fence_state_before` の全走査抑止
- **対象ファイル**: `core/src/doc.rs:3674-3700`
- **定数**: `MAX_MARKDOWN_FENCE_SCAN_LINES: usize = 10_000`
- **設計**:
  ```rust
  pub fn markdown_fence_state_before(&self, line: usize) -> Option<MarkdownFenceState> {
      let limit = line.min(self.buf.indexed_line_count());
      if self.buf.is_huge() && limit > MAX_MARKDOWN_FENCE_SCAN_LINES {
          return None;
      }
      // 既存の 0..limit 走査 (小ファイルおよび巨大ファイル先頭 10,000 行は 100% 従来精度)
      ...
  }
  ```
  - **理由**: ウィンドウ途中（例: `limit - 2000 .. limit`）から走査すると閉じ ` ``` ` を開き ` ``` ` と誤認するバグが出るため、`is_huge() && limit > 10_000` では走査せず `None` を返すのが誤判定ゼロ・O(1) で最も KISS。

#### (3) その他発見された OOM / ハング経路と対策一覧
| # | 発見箇所 | 原因 | 対策 |
|---|---|---|---|
| 1 | `ui/editor.ts:281` (`EditorSearchResults`) & `ui/editor.ts:1736` | `findAllInRange(..., max_matches=0)` で無制限検索。さらにタイプごとに自動再実行。 | `MAX_SEARCH_RESULTS_PANEL = 10_000` を上限指定（UI に「10,000件以上は省略」表示）。`isHuge` 時は自動タイプ追従デバウンス延長または明示検索のみ。 |
| 2 | `ui/editor.ts:2843` (`doReplaceSelection`) | `Ctrl+A` 選択後の「選択範囲を置換」が `max_matches=0` で全件収集＋`editMany`。 | `max_matches = 50_000` で上限制限し、超過時はエラー通知して「すべて置換 (`replaceAllChunk`)」へ誘導。 |
| 3 | `core/src/search.rs:202-270`, `doc.rs:3280` | `find_backward`（`Shift+Enter`）が `Mutex<DocState>` 保持のまま全行同期逆走査。 | `find_step` を後方にも対応（`FindCursor` に `forward: bool` または `find_backward_step` を共通エンジンで実装）し、`FIND_BUDGET = 20_000` 行ずつチャンク分割。 |
| 4 | `core/src/search_replace.rs:112-289` (`replace_all_chunk`) | 大規模ファイルで一致多数時に `overlay` 全チャンク展開＋`UndoEntry::edits` 肥大化で OOM。 | `ReplaceProgress` に `MAX_COLLECTED_REPLACE_MATCHES`（既存 500,000）に加え、`is_huge` 時は Undo 保持上限または `overlay` 展開上限（超過時にエラー/確認または Undo 無効化通知）を設ける。 |
| 5 | `ui/editor.ts:1696, 1777` (`Ctrl+A`→`Ctrl+C`) | `selectAll` 後のコピーが `LineCache.textInRange` で全文をクリップボードへ構築。 | `LineCache.textInRange` 共通ガード（32 MiB）で OOM 防止し「選択範囲が大きすぎるためコピーできません」を表示。 |
| 6 | `ui/editor.ts:544` (`createExternalSourceNavigator`) | 外部プレビュー起動時に無条件で `textInRange(0..last)` + SHA-256。 | `isHuge || byteLen > MAX_TEXT_IN_RANGE_BYTES` のときは no-op ナビゲータを返し全文取得をスキップ。 |
| 7 | `ui/editor.ts:1986` (`editDiagramAt`) | 図編集時に `textInRange(0..last)` + `text.split("\n")` 実行。 | `isHuge` 時は図編集を無効化、またはカーソル前後 ±64 行の局所スライスのみで動作させる。 |
| 8 | `ui/editor-math.ts:14-16` (`charLen`) | `[...text].length` で行の全文字を配列アロケーション。巨大1行で OOM。 | `for (const _ of text) count++;` へ置換（ヒープ確保ゼロ）。`HugeBuf` 側も `MAX_DECODE_LINE_BYTES = 16 MiB` を設け、1行が異常肥大したファイルは表示を安全長に切り詰め `view_only = true` 扱いにする。 |
| 9 | `ui/editor-search-results.ts:74` | `matches.length * 26px` を無制限セット（WebView 高さ上限超過で崩れる）。 | `MAX_SEARCH_RESULTS_PANEL = 10_000` 制限により最大 `260,000px` に収まるため安全。 |
| 10 | `core/src/workspace_search.rs:24-31`, `ui/workspace-search-options.ts:32` | デフォルト `max_file_bytes: 0`（無制限）でフォルダ内に 10GB ログがあると検索OOM。 | フォルダ検索オプションの初期値または上限検討（UI設定との整合を確認）。 |

---

### 3.4 要件4: mmap 廃止 → `ReadFile` (`seek_read`) ベース読込 + UTF-16LE 大規模対応 + 非ロック運用

#### (1) `Mapping` 廃止と `FileExt::seek_read` 読込 (`core/src/hugebuf.rs`)
- `struct Mapping`, `CreateFileMappingW`, `MapViewOfFile`, `UnmapViewOfFile`, `unsafe impl Send for Mapping` を**すべて削除**（`hugebuf.rs` から `unsafe` を完全除去）。
- `std::os::windows::fs::FileExt::seek_read(&self, buf: &mut [u8], offset: u64)` を使うヘルパー:
  ```rust
  fn read_exact_at_or_eof(file: &File, offset: u64, len: usize) -> io::Result<Vec<u8>> {
      let mut buf = vec![0u8; len];
      let mut read = 0usize;
      while read < len {
          let n = file.seek_read(&mut buf[read..], offset + read as u64)?;
          if n == 0 {
              buf.truncate(read);
              break;
          }
          read += n;
      }
      Ok(buf)
  }
  ```
- `seek_read` は OS レベルで `OVERLAPPED` オフセット渡し `ReadFile` を行うため、ファイルシーク位置を変更せず、**表示スレッドとバックグラウンドスレッドが同一ファイルを並列に読んでも競合しない**。
- `decode_chunk(&self, c: usize)`:
  - `self.file` が `None` なら空文字ベクタ返却（既存 `restore_mapping` 失敗時仕様を踏襲）。
  - `entry = self.chunks.borrow().entries[c]` の `(start_byte, end_byte)` から `raw_len = (end_byte - start_byte) as usize` を取得（`MAX_DECODE_CHUNK_BYTES = 16 MiB` 超の単一巨大行は安全上限でキャップ）。
  - `read_exact_at_or_eof(file, entry.start_byte, raw_len)` で必要範囲のみ読み出し。
  - 外部縮小等で `raw.len() < raw_len` でもパニックせず、読めたバイト範囲だけを改行分割・lossy デコードし、不足行を `""` 埋めする。
  - キャッシュは `(chunk_idx, approx_bytes, Arc<Vec<String>>)` とし、`CACHE_MAX_CHUNKS = 4` **かつ** 合計バイト `<= CACHE_MAX_BYTES`（32 MiB）で LRU 破棄。

#### (2) 非ロック共有モードとアーカイブへの影響
- **`core/src/fileio.rs`**:
  - 新関数 `open_shared(path: &Path) -> io::Result<File>`:
    ```rust
    #[cfg(windows)]
    pub fn open_shared(path: &Path) -> io::Result<File> {
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(path)
    }
    ```
  - `open_buffer_impl_with_progress` / `open_buffer_as_impl_with_progress`:
    - `probe = open_shared(path)?` で開き、小ファイル（`< MMAP_THRESHOLD`）は全量読込後ハンドル解放、巨大テキストファイル（`>= MMAP_THRESHOLD`）も **`open_exclusive` に開き直さず `probe`（非ロック共有ハンドル）をそのまま `HugeBuf` へ渡す**。
  - **アーカイブ（`.zip` / `.7z` / `.xls`）への影響と方針**:
    - `open_exclusive` はアーカイブ専用として維持する（影響箇所: `doc.rs:1282, 1685, 3149`, `fileio.rs:302` のアーカイブ分岐のみ）。
    - **理由**: (1) `7z.exe` や `ziptext`/`xlstext` はコンテナの内部オフセット整合性を前提とし外部同時書換で破壊しやすい、(2) アーカイブ書き戻し時は `run_archive_command` が既に「一時解放 → `7z u -si` → 再ロック」を行う設計で完結している、(3) `ui/external-watch.ts:34-42` がアーカイブを外部変更監視対象外としているため。

#### (3) UTF-16LE 大規模対応（256MB 上限撤廃）と UTF-16BE 要否検討
1. **UTF-16LE 直接対応 (`core/src/hugebuf.rs`, `core/src/fileio.rs`)**:
   - `fileio::MAX_UTF16_BYTES`（256 MiB）制限と、`open_buffer_*` 内の UTF-16LE フォールバック拒否を削除。
   - **2バイト境界 `\n\0` スキャンの高速・境界安全実装**:
     ```rust
     // buf は常にコードユニット境界 (bom からの偶数オフセット) から開始し、
     // even_len = buf.len() & !1 の偶数バイト分のみを処理する (余り1バイトは次回先頭に再読込)。
     fn find_utf16le_newlines(buf: &[u8]) -> impl Iterator<Item = usize> + '_ {
         let even_len = buf.len() & !1;
         memchr::memchr_iter(b'\n', &buf[..even_len])
             .filter(move |&p| (p & 1) == 0 && buf[p + 1] == 0x00)
     }
     ```
     - **高速性**: SIMD `memchr` が `0x0A` の位置のみを抽出し、偶数オフセット `(p & 1) == 0` かつ次バイト `0x00` の条件で本物の `U+000A` のみを拾う（上位バイトの偶然 `0x0A` は `(p & 1) == 1` で弾かれる）。
     - **境界またぎ防止**: チャンク読込の有効長を常に偶数 `even_len` に切り捨て、未処理の末尾 1 バイトは `scan_offset += even_len as u64` として次回 `seek_read(scan_offset)` の先頭に読まれるため、`[0x0A]` と `[0x00]` のペアがバッファ境界で分断されることが**構造上あり得ない**（EOF の最終 1 バイト孤立時のみ非改行として末尾チャンクへ収容）。
   - **デコード (`decode_bytes`)**:
     - `Encoding::Utf16Le` のときは行終端の `[0x0D, 0x00]`（`\r\0`）を除去し、`encoding_rs::UTF_16LE.decode_without_bom_handling(b)` でデコードする（※先頭BOMは `bom_len = 2` でスキップ済みのため `decode_without_bom_handling` が必須）。
   - **チャンク内分割 (`decode_chunk`)**:
     - UTF-16LE では `find_utf16le_newlines(raw)` のヒット位置 `p` で `&raw[start..p]` を切り出し、`start = p + 2` とする。
   - **高速無変換保存 (`write_raw_chunk_trimmed`)**:
     - `matches_format(enc, eol)` が真の未編集チャンク（`c + 1 < nchunks`）は、末尾 4 バイトを確認して UTF-16LE なら `[0x0A, 0x00]` (2B) および直前の `[0x0D, 0x00]` (2B) を除いた `[start .. end - trim]` を `4 MiB` 固定バッファで `seek_read` → `BufWriter` へ直接コピーする。
2. **UTF-16BE の要否検討と比較判断**:
   - Windows 実務での 100MB〜数GB テキストの大半は UTF-16LE であり、UTF-16BE は極めて稀。プロトコル enum・UI 選択肢・エンコーダ/テスト全網羅の変更コストを避け、**YAGNI により今回は見送り**とする（ただし `hugebuf.rs` の改行探索は将来 `Encoding::Utf16Be` を足す場合に `p & 1 == 1 && buf[p - 1] == 0x00` へ 1 関数追加するだけで対応できる疎結合構造に保つ）。

#### (4) 非ロック運用時の外部変更検知・保護・保存 (`core/src/doc.rs`, `core/src/fileio.rs`, `ui/external-watch.ts`)
1. **`stamp` の常時付与と監視対象統合**:
   - 巨大ファイルを含むすべての通常テキストファイルで `Opened.stamp = Some(stamp)` を設定（`merge_base` は `if o.stamp.is_some() && !is_binary && !o.buf.is_huge()` の条件で小ファイルのみ作成し、巨大ファイルでの RAM 倍増を防ぐ）。
   - `Doc::poll_external(&mut self, dirty: bool)` が巨大ファイルでも動作する:
     - `!dirty` かつ変更検知（追記・上書き・縮小）: `reload_from_disk()` で再オープン（先頭即時オープンなので一瞬、古いバックグラウンドスレッドは `Drop` で即停止）。
     - `!dirty` かつファイル削除 (`NotFound`): `ExternalCheck::Missing { path }`（既に開いている `HugeBuf` ハンドルが削除保留データを保持するため表示継続できクラッシュしない）。
     - `dirty == true` かつ変更/削除検知: 自動再読込せず **`ExternalCheck::Conflict`** を返す。
2. **巨大ファイル競合時の UI 保護 (`ui/external-watch.ts`)**:
   - 現状 `ExternalWatch::poll` (`ui/external-watch.ts:138`) は `Conflict` 時に無条件で `externalMergePreview()` を呼ぶため、`merge_base == None` の巨大ファイルではエラーダイアログが出てしまう。
   - **対策**: `ExternalWatchPorts` に `canMerge?: () => boolean`（`() => !doc.current.isHuge`）を追加。`!canMerge()` なら `externalMergePreview()` を呼ばずにバナー（`this.banner.hidden = false`、`reviewButton.hidden = true`）のみを表示し、ユーザーに「再読込（編集破棄）」または「無視（このまま別名保存等へ進む）」を選ばせる。
3. **`ack_external`（「無視」）の改善 (`core/src/doc.rs:1522-1547`)**:
   - 現状 `ack_external()` は `open_buffer_with_classification` でファイル全体を再オープンしようとしている。巨大ファイルでこれを行うと無意味なファイル切替とバックグラウンド再走査が走り、さらに未保存の `overlay` が壊れる危険がある。
   - **対策**: `self.buf.is_huge()` の場合は `fileio::stamp(&path)` と `byte_len` のみ更新して `self.source.set_stamp(Some(stamp))` を更新し、`self.buf`（編集済み `overlay`）は維持する。
4. **保存処理 (`begin_save` / `commit` / `save_with_reloader`) の安全化 (`core/src/doc.rs:3437-3601`)**:
   - **Step 1 (競合検知)**: `same_target` かつ `stored = self.source.stamp()` と `fileio::stamp(path)` が不一致なら、従来通り `conflict_path` へ `begin_save` + `commit` して `SaveOutcome::Conflict` を返す（未保存編集も外部ファイルも保護）。
   - **Step 2 (インデックス完了待機)**: `self.buf.wait_for_index()` を呼ぶ（インデックスがエラー終了していた場合は保存を中断しエラー返却）。
   - **Step 3 (ストリーミング一時書き出し)**: `fileio::begin_save` が `write_stream` で `4 MiB` バッファを使って `<path>.mptmp-<pid>-<seq>` へ書き出し、`sync_all()` 完了。このとき `HugeBuf` 側の未編集チャンク読出で期待バイト数より短かった場合（外部プロセスが縮小・改変済み）は **`UnexpectedEof` エラーを返して中断**し、不完全ファイルで元ファイルを上書きする事故を防ぐ。
   - **Step 4 (ハンドル一時解放 → 原子置換)**: Windows では自プロセスのオープンハンドルがあると `std::fs::rename(&temp, target)` が失敗するため、既存の `release_mapping` / `restore_mapping` を **`release_backing_file` / `restore_backing_file`（`has_backing_file`）** にリネームして踏襲する。
   - **Step 5 (再オープン)**: `commit` 成功後の `reload` も新 `HugeBuf` により先頭 4 MiB のみで即完了し、必要なら残りのバックグラウンドインデックスを起動して `Saved` を返す。

---

## 4. エッジケースと安全設計

| ケース | リスク | 設計上の安全策 |
|---|---|---|
| **インデックス未完了中の末尾ジャンプ (`Ctrl+End` / 行移動)** | 推定総行数へ飛ぶと `lineLength` が `0` を返し誤位置に留まる | `VirtualEditor` が `pendingEndJump` を保持し、進捗ごとに `maxTopLine()` へ追従、`done == true` で確定最終行・最終列へスナップ。途中手動スクロール・編集・タブ切替で自動解除。 |
| **インデックス未完了中のスクロール** | 未確定領域を `LineCache` が無限再フェッチし CPU 100% | `Doc::lines` は未到達なら `[]` を返し、`VirtualEditor.render()` は `c * CHUNK >= indexedLineCount` をフェッチせず `"…"` 表示。進捗イベント時のみ `schedule()`。 |
| **インデックス未完了中の `Ctrl+A` / 編集 / 保存** | 未確定行に対する `delete` や不完全保存によるデータ欠損 | 確定範囲内 (`< indexed_line_count`) の編集は 0ms 即時許可。`Ctrl+A` はインデックス完了待機後に確定選択。未確定行への `edit` はエラー拒否。`save` は `wait_for_index()` 完了後にのみ実行。 |
| **インデックス未完了中の検索 (`Enter` / `Shift+Enter`)** | ファイル後半が見つからない / 終了しない | `find_step`（前後共通）が `indexed_line_count` に達し且つ `Building` 中なら `Condvar::wait_timeout(50ms)` 等（または `More` 返却）で進捗に追従し、完了後に `NotFound` 確定。 |
| **インデックス未完了中のタブ切替・閉じる・再オープン** | 旧ファイルのバックグラウンドスレッドが残留し IO 帯域や CPU を浪費 | `DocumentOpenGeneration::advance()` かつ `HugeBuf::drop` による `cancelled.store(true)` の二重ガードで、最大 1 チャンク（4 MiB）以内に即停止。 |
| **他アプリによる外部縮小 (`truncate`) / 上書き** | `seek_read` が期待バイト未満しか読めずスライス境界エラーやパニック | `decode_chunk` は実読込長にクランプして lossy デコード＋不足行 `""` 埋め（パニックゼロ）。`write_stream`（保存時）はサイズ不足検知で `UnexpectedEof` エラー返却しデータ破壊を阻止。 |
| **他アプリによる削除・リネーム** | `FILE_SHARE_DELETE` 下で削除された後にアクセスしてクラッシュ | Windows では削除後もオープン中ハンドル経由で読取継続できる。3秒ポーリングの `poll_external` が `NotFound` を検知し `!dirty` なら `Missing`、`dirty` なら `Conflict` 通知。 |
| **UTF-16LE で `\n\0` や `\r\0` が 4MiB 境界・ファイル末尾で分断** | 改行見落とし・奇数バイトずれで文字化け | スキャン処理長を常に `even_len = n & !1`（`bom` からの偶数長）に丸め、余り 1 バイトを次チャンク先頭に回すことで 2 バイト境界分断を完全に排除。デコード時も `[0x0D, 0x00]` 単位で `\r` 除去＋`decode_without_bom_handling`。 |
| **1行が極端に長い（例: 100MB 1行の minified JSON）** | 1チャンクデコードで数百MB確保＋WebView DOM 停止 | 1) 通常複数行は `CHUNK_MAX_BYTES = 8 MiB` でチャンク分割。2) 単一改行無し > `16 MiB` (`MAX_DECODE_LINE_BYTES`) の行は表示読込を上限長で切り詰め＋`view_only = true` 化（保存時は生ストリームコピーで元データ無劣化維持も可）。 |

---

## 5. 段階的実装プラン（各 Phase でビルド & テスト通過）

CLAUDE.md の手順に従い、各 Phase 完了ごとに `npm run check:generated && npm run build && cargo test --workspace --locked && cargo clippy --workspace --all-targets --locked -- -D warnings` を通過させる。

- **Phase 1: `HugeBuf` の `seek_read` 化・非ロック化・`<img` 全走査廃止（同期オープン版の置き換え）**
  - `core/src/hugebuf.rs`: `Mapping` 削除、`FileExt::seek_read` 導入、`image_tag_lines` フィールドと `scan_decoded_chunk` 削除、先頭 1 MiB サンプル判定、`CHUNK_MAX_BYTES = 8 MiB` 導入、`release_backing_file` / `restore_backing_file` 化。
  - `core/src/buffer.rs` & `core/src/document_assets.rs` & `core/src/doc.rs`: `Store::Huge` 時の `preceding_image_tag_line` 64行後方走査化、`read_diagram_asset` の Huge 全走査抑止。
  - `core/src/fileio.rs`: `open_shared` 追加、テキストファイルの非ロック化（アーカイブのみ `open_exclusive` 維持）、`open_binary_metadata` へ PDF/画像/SQLite 追加、`write_stream` のストリーミング読込化。
  - テスト: `hugebuf.rs` / `fileio.rs` の排他テストを「テキストは非ロック・アーカイブは排他」へ更新、全テスト・clippy 通過。

- **Phase 2: UTF-16LE 大規模対応（256MB 上限撤廃）**
  - `core/src/fileio.rs` & `core/src/hugebuf.rs`: `MAX_UTF16_BYTES` 削除、`detect_huge_format` / `detect_eol_utf16le` / `is_binary_sample`（UTF-16LE の `[0x00, 0x00]` 判定）実装、`find_utf16le_newlines`（偶数境界 `\n\0` スキャン）、`decode_bytes`・`decode_chunk`・`write_stream` の UTF-16LE 対応。
  - テスト: 閾値注入テスト（`threshold = 0` または小閾値）で UTF-16LE BOM あり/なし・サロゲートペア・4MiB境界またぎ・`\r\0\n\0`・編集保存ラウンドトリップの BDD テスト追加＆通過。

- **Phase 3: 先頭即時表示＋バックグラウンド行インデックス構築**
  - `core/src/hugebuf.rs`: `IndexShared` (`Arc<(Mutex<IndexShared>, Condvar)>`, `AtomicIsize` edit delta)、先頭 4 MiB 即時インデックス、バックグラウンドスレッド（`DocumentOpenGeneration` + `Drop` キャンセル連動）、`wait_for_index()`、`indexed_line_count()`。
  - `shared/protocol.json` & `core/src/document_types.rs`: `EVENT_DOCUMENT_INDEX_PROGRESS`, `DocumentIndexProgress`, `DocInfo` 拡張（`npm run sync:protocol && npm run sync:ipc`）。
  - `src-tauri/src/commands/document.rs` & `core/src/doc.rs`: インデックス開始連携、`Doc::lines` / `line_char_len` の未確定境界ガード、`save` 前の `wait_for_index()`。
  - `ui/` (`session.ts`, `document-controller.ts`, `editor.ts`, `statusbar.ts`, `main.ts`): 進捗イベント受信、推定行数表示、フェッチ境界ガード、`pendingEndJump` / `pendingSelectAll`。
  - テスト: Rust・Vitest の既存テスト及び進捗・中断・境界操作の BDD テスト通過。

- **Phase 4: 非ロック運用時の外部変更・保護統合**
  - `core/src/fileio.rs` & `core/src/doc.rs`: 巨大テキストへも `stamp: Some(...)` 付与（`merge_base` は作らない）、`ack_external` の Huge 時メタデータのみ更新、保存時の縮小/上書き `UnexpectedEof` ガード。
  - `ui/external-watch.ts` & `ui/main.ts`: `canMerge` ポート追加（巨大ファイル競合時は 3-way マージ API を呼ばず競合バナー表示）。
  - テスト: 巨大ファイルの外部追記・外部上書き・外部縮小・外部削除・dirty 競合保存退避の BDD テスト通過。

- **Phase 5: OOM / ハング経路の網羅的抑止**
  - `ui/main.ts` / `ui/editor.ts` / `ui/line-cache.ts` / `ui/viewer-formats.ts` / `ui/editor-math.ts`: 自動プレビュー抑止（`AUTO_TEXT_PREVIEW_MAX_BYTES`）、`LineCache.textInRange` 32 MiB 上限ガード、`createExternalSourceNavigator` / `editDiagramAt` ガード、`charLen` 非配列化、`EditorSearchResults` / `doReplaceSelection` の `max_matches` 上限付与。
  - `core/src/doc.rs` & `core/src/search.rs`: `markdown_fence_state_before` の `is_huge() && limit > 10_000` 打ち切り、後方検索のチャンク分割化（`find_backward_step` / `find_step` 統合）。
  - テスト: 各境界（Vitest + Rust）の BDD テストと全体ビルド通過。

---

## 6. BDD テスト設計（Gherkin 構文）

### Feature 1: オープン時全量デコード・`<img` スキャン廃止と局所図参照
```gherkin
Feature: 大規模ファイルの先頭サンプル判定と <img 全走査廃止
  Scenario: ファイル後半に不正バイトや <img タグがあってもオープン時デコードを行わない
    Given 先頭1MiBが有効なUTF-8で、10MiB以降に <img タグおよび不正UTF-8バイト列を含む巨大テキストファイルがある
    When HugeBuf::open_with_encoding でファイルを開く
    Then 先頭サンプル判定のみにより is_binary は false として即座に開かれる
    And HugeBuf は全ファイルデコードを行わず、その後の局所編集時の図参照チェックは前後64行以内のみで正しく解決される

  Scenario: SQLite / PDF / バイナリ画像は大規模であってもテキストスキャン経路を通らない
    Given 有効な SQLite ヘッダ ("SQLite format 3\0") を持つ .db ファイルがある
    When open_buffer_with_classification で開く
    Then open_binary_metadata により TextBuffer を空のまま即座に is_binary=true で返却する
```

### Feature 2: 先頭即時表示＋バックグラウンド行インデックス構築
```gherkin
Feature: 先頭即時表示とバックグラウンド行インデックス構築
  Scenario: 巨大ファイルオープン時に先頭のみインデックス化して即座に DocInfo を返す
    Given 複数の4MiBチャンクに跨る20MiBテキストファイルがある（テスト閾値以下で HugeBuf 強制）
    When HugeBuf を初期オープンモードで開く
    Then 初回チャンクのみインデックス化された状態で即座に返却され、先頭行が読み取れる
    And line_count は推定総行数を返し、index_complete は false である
    And バックグラウンドスレッド完了後に index_complete が true となり、line_count が正確な総行数へ一致する

  Scenario: バックグラウンドインデックス構築中に別ファイルへ切り替えると旧走査が中断される
    Given 巨大ファイルのバックグラウンドインデックス構築が進行中である
    When DocumentOpenGeneration が進む（open_path または close_doc が呼ばれる）
    Then 旧バックグラウンドスレッドは次チャンク境界で即座に終了し、新ファイルのイベントに古い進捗が混入しない

  Scenario: インデックス構築中の末尾ジャンプと未到達スクロールが安全に完了する
    Given バックグラウンド構築中 (indexComplete=false, indexedLineCount=4096, 推定 lineCount=100000) のエディタがある
    When ユーザーが未到達行領域へスクロールした後に Ctrl+End を押す
    Then 未到達領域に対して無限 IPC フェッチを起こさず "…" を表示し、indexComplete=true の進捗イベント受信時に確定最終行・最終列へキャレットを移動する
```

### Feature 3: 自動プレビュー抑止・全文走査トラップ対策
```gherkin
Feature: 大規模ファイルにおける OOM・全文走査トラップの防止
  Scenario: 10MiB超の CSV / Markdown / HTML を開いた際に自動プレビューを起動しない
    Given バイトサイズが 12MiB の .csv ファイルの DocInfo を受信する
    When DocumentController が syncPreviewDocument を呼び出す
    Then 自動プレビューは開かれず、wholeRange や textInRange は一度も呼ばれない

  Scenario: LineCache.textInRange が上限超過で安全に中断する
    Given 合計文字数が 32MiB を超える複数行範囲が指定されている
    When LineCache.textInRange でテキスト取得を試みる
    Then 全文を結合して OOM する前に文字数上限エラーを返して中断する

  Scenario: 巨大 Markdown ファイルの深い行での Enter 入力が 0行目から全走査しない
    Given 100,000行の HugeBuf Markdown 文書がある
    When 50,000行目で markdown_fence_state_before(50000) を呼ぶ
    Then 0行目からの全行デコード走査を行わず即座に None を返す

  Scenario: 検索結果パネルと選択範囲置換が無制限全件取得しない
    Given 大量のヒットを含む巨大文書がある
    When エディタ検索結果一覧を開く
    Then findAllInRange に上限 (10,000件) が渡され、無制限 (max_matches=0) 呼び出しを行わない
```

### Feature 4: mmap 廃止 (`seek_read`)・UTF-16LE 大規模対応・非ロック外部変更検知
```gherkin
Feature: 非ロック seek_read と UTF-16LE 大規模対応および外部変更保護
  Scenario: 100MB以上のテキストファイルを開いても他アプリからの書換・追記・リネームを阻害しない
    Given 閾値以上の通常テキストファイル（UTF-8 および UTF-16LE）を HugeBuf で開いている
    When 外部プロセス（別ハンドル）で同ファイルへ追記書き込みおよびリネームを行う
    Then いずれの外部ファイル操作も共有違反エラーにならず成功する
    And 既存のアーカイブ (.zip/.7z) については従来どおり排他ロックを維持する

  Scenario: 256MB超設定相当の巨大 UTF-16LE ファイルを境界またぎ・サロゲートペアを含め正しく開いて編集保存できる
    Given BOM付き UTF-16LE で、改行 (\r\0\n\0) と絵文字サロゲートペアが 4MiB 読込境界をまたぐファイルがある（テスト時は小閾値で強制 HugeBuf）
    When HugeBuf で開き、行読み取り・一部編集・別形式または同形式で保存する
    Then 256MB 上限エラーにならず、全行が文字化け・改行分裂なく読め、保存結果も元の改行・エンコーディングと一致する

  Scenario: 非ロックで開いた巨大ファイルが未保存編集中に外部変更された場合に上書きを保護する
    Given 巨大テキストファイルを開いて先頭行を編集済み (dirty=true) である
    When 外部プロセスがファイルを追記または書き換え、poll_external(true) が呼ばれる
    Then 自動再読込せず ExternalCheck::Conflict を返す
    And UI は 3-way マージ API を呼ばず競合バナーを表示し、そのまま上書き保存すると conflict ファイルへ退避保存する

  Scenario: 外部プロセスによってファイルが縮小された状態で保存しようとしても欠損保存しない
    Given 巨大テキストファイルを HugeBuf で開いている
    When 外部プロセスがファイルを 10 バイトへ縮小 (truncate) した後に read_chunk または save を行う
    Then 行読み取り時は範囲外パニックせず安全に空埋め表示し、保存時は UnexpectedEof エラーで中断して元ファイル破壊を防ぐ
```
