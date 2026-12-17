// 巨大ファイル用バッファ: seek_read (ReadFile) + 先頭即時インデックス + バックグラウンド行インデックス + 編集チャンクのみ実体化。
// ファイル本体は RAM に載せず、表示行をオンデマンドでデコードする。
use crate::primitives::Pos;
use crate::document_types::DocumentIndexProgress;
use crate::encoding::{Encoding, Eol};
use encoding_rs::{SHIFT_JIS, UTF_16LE};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Write};
use std::os::windows::fs::FileExt;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub(crate) fn lock_unpoison<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn wait_unpoison<'a, T>(
    cvar: &Condvar,
    guard: MutexGuard<'a, T>,
) -> MutexGuard<'a, T> {
    cvar.wait(guard)
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn wait_timeout_unpoison<'a, T>(
    cvar: &Condvar,
    guard: MutexGuard<'a, T>,
    timeout: Duration,
) -> (MutexGuard<'a, T>, std::sync::WaitTimeoutResult) {
    cvar.wait_timeout(guard, timeout)
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub const CHUNK: usize = 4096; // 1チャンクの最大行数
pub const CHUNK_MAX_BYTES: usize = 8 * 1024 * 1024; // 1チャンクの最大バイト数 (8 MiB)
const HEAD_SAMPLE_BYTES: usize = 1024 * 1024; // エンコーディング/バイナリ判定用先頭サンプル (1 MiB)
const INITIAL_INDEX_BYTES: usize = 4 * 1024 * 1024; // 初回同期インデックス上限 (4 MiB)
const SCAN_CHUNK_BYTES: usize = 4 * 1024 * 1024; // バックグラウンド走査読込単位 (4 MiB)
const SAVE_COPY_BYTES: usize = 8 * 1024 * 1024; // 保存時の未編集連続チャンク一括コピー単位 (8 MiB)
const INDEX_PROGRESS_INTERVAL_MS: u64 = 100; // UI進捗通知間隔
const MAX_DECODE_CHUNK_BYTES: usize = 16 * 1024 * 1024; // 1チャンクデコード上限 (16 MiB)
const CACHE_MAX_CHUNKS: usize = 4;
const CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;

static NEXT_INDEX_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug)]
pub(crate) struct ChunkEntry {
    pub(crate) start_byte: u64,
    pub(crate) end_byte: u64,
    pub(crate) orig_lines: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum IndexStatus {
    Building,
    Complete,
    Failed(String),
}

pub(crate) struct IndexShared {
    pub(crate) entries: Vec<ChunkEntry>,
    pub(crate) indexed_bytes: u64,
    pub(crate) indexed_orig_lines: usize,
    pub(crate) bom_len: u64,
    pub(crate) file_len: u64,
    pub(crate) status: IndexStatus,
    pub(crate) edit_line_delta: AtomicIsize,
    pub(crate) worker_active: bool,
}

impl IndexShared {
    fn estimated_orig_lines(&self) -> usize {
        if !matches!(self.status, IndexStatus::Building) || self.indexed_bytes >= self.file_len {
            return self.indexed_orig_lines;
        }
        let scanned_body = self.indexed_bytes.saturating_sub(self.bom_len).max(1);
        let avg_bytes_per_line = (scanned_body / self.indexed_orig_lines.max(1) as u64).max(1);
        let remaining = self.file_len.saturating_sub(self.indexed_bytes);
        let est_remaining = (remaining / avg_bytes_per_line).max(1);
        self.indexed_orig_lines
            .saturating_add(est_remaining as usize)
    }

    fn apply_delta(&self, orig_lines: usize) -> usize {
        let delta = self.edit_line_delta.load(Ordering::Relaxed);
        (orig_lines as isize).saturating_add(delta).max(1) as usize
    }

    fn progress_snapshot(&self, index_id: u64) -> DocumentIndexProgress {
        let done = !matches!(self.status, IndexStatus::Building);
        let error = match &self.status {
            IndexStatus::Failed(message) => Some(message.clone()),
            _ => None,
        };
        DocumentIndexProgress {
            index_id,
            line_count: self.apply_delta(self.estimated_orig_lines()),
            indexed_line_count: self.apply_delta(self.indexed_orig_lines),
            indexed_bytes: self.indexed_bytes,
            total_bytes: self.file_len,
            estimated: !done,
            done,
            error,
        }
    }
}

struct ChunkTable {
    synced_entries: usize,
    entries: Vec<ChunkEntry>,
    counts: Vec<u32>,
    prefix: Vec<u64>,
    prefix_valid: bool,
    synced_total_lines: usize,
}

impl ChunkTable {
    fn from_initial(entries: Vec<ChunkEntry>) -> Self {
        let counts: Vec<u32> = entries.iter().map(|e| e.orig_lines).collect();
        let synced_total_lines: usize = counts.iter().map(|&n| n as usize).sum();
        let synced_entries = entries.len();
        Self {
            synced_entries,
            entries,
            counts,
            prefix: Vec::new(),
            prefix_valid: false,
            synced_total_lines,
        }
    }

    fn sync_from(&mut self, shared: &IndexShared) {
        if self.synced_entries >= shared.entries.len() {
            return;
        }
        for &entry in &shared.entries[self.synced_entries..] {
            self.entries.push(entry);
            self.counts.push(entry.orig_lines);
            self.synced_total_lines += entry.orig_lines as usize;
        }
        self.synced_entries = shared.entries.len();
        self.prefix_valid = false;
    }

    fn ensure_prefix(&mut self) {
        if self.prefix_valid {
            return;
        }
        self.prefix.clear();
        self.prefix.reserve(self.counts.len() + 1);
        self.prefix.push(0);
        let mut acc = 0u64;
        for &n in &self.counts {
            acc += n as u64;
            self.prefix.push(acc);
        }
        self.prefix_valid = true;
    }

    fn locate(&mut self, line: usize) -> (usize, usize) {
        self.ensure_prefix();
        let c = (self.prefix.partition_point(|&v| v <= line as u64) - 1)
            .min(self.counts.len().saturating_sub(1));
        (c, line - self.prefix[c] as usize)
    }
}

struct WorkerActiveGuard {
    shared: Arc<(Mutex<IndexShared>, Condvar)>,
}

impl Drop for WorkerActiveGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.shared;
        let mut guard = lock_unpoison(lock);
        guard.worker_active = false;
        cvar.notify_all();
    }
}

pub struct BackgroundIndexer {
    // 重要: file を active_guard より先に宣言し、Drop 時にファイルハンドルが必ず先に閉じてから
    // worker_active = false を通知する (Windows での rename/削除競合防止)。
    file: Arc<File>,
    index_id: u64,
    shared: Arc<(Mutex<IndexShared>, Condvar)>,
    cancelled: Arc<AtomicBool>,
    enc: Encoding,
    start_offset: u64,
    _active_guard: WorkerActiveGuard,
}

impl BackgroundIndexer {
    pub fn run<F>(self, mut on_progress: F)
    where
        F: FnMut(DocumentIndexProgress) -> bool,
    {
        let (lock, cvar) = &*self.shared;
        let is_utf16le = self.enc == Encoding::Utf16Le;
        let mut buf = vec![0u8; SCAN_CHUNK_BYTES];
        let mut offset = self.start_offset;
        let mut chunk_start = self.start_offset;
        let mut chunk_lines: u32 = 0;
        let mut last_emit = Instant::now();

        loop {
            if self.cancelled.load(Ordering::Relaxed) {
                cvar.notify_all();
                return;
            }
            let n = match self.file.seek_read(&mut buf, offset) {
                Ok(n) => n,
                Err(error) => {
                    let snapshot = {
                        let mut guard = lock_unpoison(lock);
                        guard.status = IndexStatus::Failed(error.to_string());
                        cvar.notify_all();
                        guard.progress_snapshot(self.index_id)
                    };
                    let _ = on_progress(snapshot);
                    return;
                }
            };
            if n == 0 {
                break;
            }

            let mut newly_completed: Vec<ChunkEntry> = Vec::new();
            let mut new_lines = 0usize;
            if is_utf16le {
                let even_len = n & !1;
                if even_len == 0 {
                    offset += n as u64;
                    break;
                }
                for p in find_utf16le_newlines(&buf[..even_len]) {
                    let line_end = offset + p as u64 + 2;
                    chunk_lines += 1;
                    if chunk_lines as usize >= CHUNK
                        || line_end.saturating_sub(chunk_start) >= CHUNK_MAX_BYTES as u64
                    {
                        newly_completed.push(ChunkEntry {
                            start_byte: chunk_start,
                            end_byte: line_end,
                            orig_lines: chunk_lines,
                        });
                        new_lines += chunk_lines as usize;
                        chunk_start = line_end;
                        chunk_lines = 0;
                    }
                }
                offset += even_len as u64;
            } else {
                for p in memchr::memchr_iter(b'\n', &buf[..n]) {
                    let line_end = offset + p as u64 + 1;
                    chunk_lines += 1;
                    if chunk_lines as usize >= CHUNK
                        || line_end.saturating_sub(chunk_start) >= CHUNK_MAX_BYTES as u64
                    {
                        newly_completed.push(ChunkEntry {
                            start_byte: chunk_start,
                            end_byte: line_end,
                            orig_lines: chunk_lines,
                        });
                        new_lines += chunk_lines as usize;
                        chunk_start = line_end;
                        chunk_lines = 0;
                    }
                }
                offset += n as u64;
            }

            if !newly_completed.is_empty() {
                let last_end = newly_completed.last().map(|e| e.end_byte).unwrap_or(offset);
                let maybe_snapshot = {
                    let mut guard = lock_unpoison(lock);
                    guard.entries.extend(newly_completed);
                    guard.indexed_bytes = last_end;
                    guard.indexed_orig_lines += new_lines;
                    cvar.notify_all();
                    if last_emit.elapsed() >= Duration::from_millis(INDEX_PROGRESS_INTERVAL_MS) {
                        last_emit = Instant::now();
                        Some(guard.progress_snapshot(self.index_id))
                    } else {
                        None
                    }
                };
                if let Some(snapshot) = maybe_snapshot {
                    if !on_progress(snapshot) {
                        self.cancelled.store(true, Ordering::Relaxed);
                        cvar.notify_all();
                        return;
                    }
                }
            } else if last_emit.elapsed() >= Duration::from_millis(INDEX_PROGRESS_INTERVAL_MS) {
                last_emit = Instant::now();
                let snapshot = {
                    let guard = lock_unpoison(lock);
                    guard.progress_snapshot(self.index_id)
                };
                if !on_progress(snapshot) {
                    self.cancelled.store(true, Ordering::Relaxed);
                    cvar.notify_all();
                    return;
                }
            }
        }

        if self.cancelled.load(Ordering::Relaxed) {
            cvar.notify_all();
            return;
        }
        let tail_lines = chunk_lines + 1;
        let snapshot = {
            let mut guard = lock_unpoison(lock);
            guard.entries.push(ChunkEntry {
                start_byte: chunk_start,
                end_byte: offset,
                orig_lines: tail_lines,
            });
            guard.indexed_bytes = offset;
            guard.indexed_orig_lines += tail_lines as usize;
            guard.file_len = offset;
            guard.status = IndexStatus::Complete;
            cvar.notify_all();
            guard.progress_snapshot(self.index_id)
        };
        let _ = on_progress(snapshot);
    }
}

type CacheEntry = (usize, usize, Arc<Vec<String>>);

#[derive(Clone)]
pub struct HugeSearchSnapshot {
    pub(crate) file: Option<Arc<File>>,
    pub(crate) shared: Arc<(Mutex<IndexShared>, Condvar)>,
    pub(crate) index_cancelled: Arc<AtomicBool>,
    pub(crate) enc: Encoding,
    pub(crate) binary: bool,
    pub(crate) expected_len: u64,
    pub(crate) initial_start_lines: Vec<usize>,
    pub(crate) initial_counts: Vec<u32>,
    pub(crate) initial_entries: Vec<ChunkEntry>,
    pub(crate) initial_total_lines: usize,
    pub(crate) overlay: BTreeMap<usize, Arc<Vec<String>>>,
}

pub struct HugeBuf {
    file: Option<Arc<File>>,
    index_id: u64,
    expected_len: u64,
    shared: Arc<(Mutex<IndexShared>, Condvar)>,
    cancelled: Arc<AtomicBool>,
    worker_started: AtomicBool,
    pub enc: Encoding,
    pub orig_eol: Eol,
    binary: bool,
    chunks: RefCell<ChunkTable>,
    overlay: BTreeMap<usize, Arc<Vec<String>>>, // 編集済み chunk のみ実体化 (COW)
    cache: RefCell<Vec<CacheEntry>>,            // 未編集 chunk のデコードキャッシュ (LRU)
}

impl Drop for HugeBuf {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
        self.shared.1.notify_all();
    }
}

pub(crate) fn read_exact_at_or_eof(file: &File, offset: u64, len: usize) -> io::Result<Vec<u8>> {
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

pub(crate) fn find_utf16le_newlines(buf: &[u8]) -> impl Iterator<Item = usize> + '_ {
    let even_len = buf.len() & !1;
    memchr::memchr_iter(b'\n', &buf[..even_len])
        .filter(move |&p| (p & 1) == 0 && buf[p + 1] == 0x00)
}

pub(crate) fn decode_bytes(enc: Encoding, mut b: &[u8]) -> String {
    match enc {
        Encoding::Utf16Le => {
            if b.len() >= 2 && b[b.len() - 2] == b'\r' && b[b.len() - 1] == 0x00 {
                b = &b[..b.len() - 2];
            }
            UTF_16LE.decode_without_bom_handling(b).0.into_owned()
        }
        Encoding::ShiftJis => {
            if b.last() == Some(&b'\r') {
                b = &b[..b.len() - 1];
            }
            SHIFT_JIS.decode(b).0.into_owned()
        }
        Encoding::Utf8 { .. } => {
            if b.last() == Some(&b'\r') {
                b = &b[..b.len() - 1];
            }
            String::from_utf8_lossy(b).into_owned()
        }
    }
}

impl HugeBuf {
    pub fn open(file: File) -> io::Result<(HugeBuf, Encoding, Eol)> {
        Self::open_with_encoding(file, None, None)
    }

    pub fn open_as(file: File, enc: Encoding) -> io::Result<(HugeBuf, Encoding, Eol)> {
        Self::open_with_encoding(file, Some(enc), None)
    }

    pub fn open_with_progress(
        file: File,
        progress: Option<&mut crate::fileio::LoadProgress<'_>>,
    ) -> io::Result<(HugeBuf, Encoding, Eol)> {
        Self::open_with_encoding(file, None, progress)
    }

    pub fn open_with_encoding(
        file: File,
        forced: Option<Encoding>,
        mut progress: Option<&mut crate::fileio::LoadProgress<'_>>,
    ) -> io::Result<(HugeBuf, Encoding, Eol)> {
        let len = file.metadata()?.len();
        if let Some(report) = progress.as_deref_mut() {
            if !report(0, len) {
                return Err(crate::fileio::load_cancelled_error());
            }
        }
        // 先頭 1 MiB のみでエンコーディング / EOL / バイナリ判定
        let head_len = len.min(HEAD_SAMPLE_BYTES as u64) as usize;
        let head = read_exact_at_or_eof(&file, 0, head_len)?;
        let (enc, bom, eol) = match forced {
            Some(Encoding::Utf16Le) => {
                let bom = usize::from(head.starts_with(&[0xFF, 0xFE])) * 2;
                (
                    Encoding::Utf16Le,
                    bom,
                    crate::fileio::detect_eol_utf16le(&head[bom..]),
                )
            }
            Some(Encoding::ShiftJis) => {
                (Encoding::ShiftJis, 0, crate::fileio::detect_eol_bytes(&head))
            }
            Some(Encoding::Utf8 { .. }) => {
                let bom = usize::from(head.starts_with(&[0xEF, 0xBB, 0xBF])) * 3;
                (
                    Encoding::Utf8 { bom: bom > 0 },
                    bom,
                    crate::fileio::detect_eol_bytes(&head[bom..]),
                )
            }
            None => crate::fileio::detect_huge_format(&head),
        };
        let binary = crate::fileio::is_binary_sample(&head, len, enc);

        // 先頭 INITIAL_INDEX_BYTES (4 MiB) のみ即座にインデックス化し、残りはバックグラウンドへ委譲する。
        // 4 MiB 以内に改行が1個もない超長1行のみ、最初の改行または EOF まで継続する。
        let mut entries: Vec<ChunkEntry> = Vec::new();
        let mut chunk_start: u64 = bom as u64;
        let mut chunk_lines: u32 = 0;
        let mut last_nl_end: Option<u64> = None;
        let mut total_indexed_lines: usize = 0;
        let mut buf = vec![0u8; INITIAL_INDEX_BYTES];
        let mut offset: u64 = bom as u64;
        let is_utf16le = enc == Encoding::Utf16Le;
        let mut reached_eof = false;

        loop {
            if let Some(report) = progress.as_deref_mut() {
                if !report(offset, len) {
                    return Err(crate::fileio::load_cancelled_error());
                }
            }
            let n = file.seek_read(&mut buf, offset)?;
            if n == 0 {
                reached_eof = true;
                break;
            }
            if is_utf16le {
                let even_len = n & !1;
                if even_len == 0 {
                    offset += n as u64;
                    reached_eof = true;
                    break;
                }
                for p in find_utf16le_newlines(&buf[..even_len]) {
                    let line_end = offset + p as u64 + 2;
                    last_nl_end = Some(line_end);
                    chunk_lines += 1;
                    if chunk_lines as usize >= CHUNK
                        || line_end.saturating_sub(chunk_start) >= CHUNK_MAX_BYTES as u64
                    {
                        entries.push(ChunkEntry {
                            start_byte: chunk_start,
                            end_byte: line_end,
                            orig_lines: chunk_lines,
                        });
                        total_indexed_lines += chunk_lines as usize;
                        chunk_start = line_end;
                        chunk_lines = 0;
                    }
                }
                offset += even_len as u64;
            } else {
                for p in memchr::memchr_iter(b'\n', &buf[..n]) {
                    let line_end = offset + p as u64 + 1;
                    last_nl_end = Some(line_end);
                    chunk_lines += 1;
                    if chunk_lines as usize >= CHUNK
                        || line_end.saturating_sub(chunk_start) >= CHUNK_MAX_BYTES as u64
                    {
                        entries.push(ChunkEntry {
                            start_byte: chunk_start,
                            end_byte: line_end,
                            orig_lines: chunk_lines,
                        });
                        total_indexed_lines += chunk_lines as usize;
                        chunk_start = line_end;
                        chunk_lines = 0;
                    }
                }
                offset += n as u64;
            }

            if offset >= len {
                reached_eof = true;
                break;
            }
            // 先頭 4 MiB 以上スキャン済みかつ 1 個以上改行があればここで即座に返す
            if last_nl_end.is_some() {
                break;
            }
        }

        let (indexed_bytes, status, final_file_len) = if reached_eof {
            let tail_lines = chunk_lines + 1;
            entries.push(ChunkEntry {
                start_byte: chunk_start,
                end_byte: offset,
                orig_lines: tail_lines,
            });
            total_indexed_lines += tail_lines as usize;
            (offset, IndexStatus::Complete, offset)
        } else {
            let boundary = last_nl_end.unwrap_or(offset);
            if chunk_lines > 0 {
                entries.push(ChunkEntry {
                    start_byte: chunk_start,
                    end_byte: boundary,
                    orig_lines: chunk_lines,
                });
                total_indexed_lines += chunk_lines as usize;
            }
            (boundary, IndexStatus::Building, len)
        };

        if let Some(report) = progress {
            if !report(final_file_len, final_file_len) {
                return Err(crate::fileio::load_cancelled_error());
            }
        }
        drop(buf);

        let chunk_table = ChunkTable::from_initial(entries.clone());
        let shared = Arc::new((
            Mutex::new(IndexShared {
                entries,
                indexed_bytes,
                indexed_orig_lines: total_indexed_lines,
                bom_len: bom as u64,
                file_len: final_file_len,
                status,
                edit_line_delta: AtomicIsize::new(0),
                worker_active: false,
            }),
            Condvar::new(),
        ));
        let index_id = NEXT_INDEX_ID.fetch_add(1, Ordering::Relaxed);
        Ok((
            HugeBuf {
                file: Some(Arc::new(file)),
                index_id,
                expected_len: final_file_len,
                shared,
                cancelled: Arc::new(AtomicBool::new(false)),
                worker_started: AtomicBool::new(false),
                enc,
                orig_eol: eol,
                binary,
                chunks: RefCell::new(chunk_table),
                overlay: BTreeMap::new(),
                cache: RefCell::new(Vec::new()),
            },
            enc,
            eol,
        ))
    }

    fn sync_index(&self) {
        let guard = lock_unpoison(&self.shared.0);
        let mut chunks = self.chunks.borrow_mut();
        chunks.sync_from(&guard);
    }

    pub fn index_id(&self) -> u64 {
        self.index_id
    }

    pub fn is_index_complete(&self) -> bool {
        let guard = lock_unpoison(&self.shared.0);
        !matches!(guard.status, IndexStatus::Building)
    }

    pub fn take_background_indexer(&self) -> Option<BackgroundIndexer> {
        let file = self.file.as_ref()?.clone();
        let start_offset = {
            let mut guard = lock_unpoison(&self.shared.0);
            if !matches!(guard.status, IndexStatus::Building) {
                return None;
            }
            if self.worker_started.swap(true, Ordering::AcqRel) {
                return None;
            }
            guard.worker_active = true;
            guard.indexed_bytes
        };
        Some(BackgroundIndexer {
            file,
            index_id: self.index_id,
            shared: self.shared.clone(),
            cancelled: self.cancelled.clone(),
            enc: self.enc,
            start_offset,
            _active_guard: WorkerActiveGuard {
                shared: self.shared.clone(),
            },
        })
    }

    pub fn wait_for_index(&self) -> io::Result<()> {
        if let Some(indexer) = self.take_background_indexer() {
            indexer.run(|_| true);
        }
        let (lock, cvar) = &*self.shared;
        let mut guard = lock_unpoison(lock);
        while matches!(guard.status, IndexStatus::Building)
            && !self.cancelled.load(Ordering::Relaxed)
        {
            guard = wait_unpoison(cvar, guard);
        }
        let result = match &guard.status {
            IndexStatus::Complete => Ok(()),
            IndexStatus::Failed(message) => Err(io::Error::other(message.clone())),
            IndexStatus::Building => Err(crate::fileio::load_cancelled_error()),
        };
        drop(guard);
        self.sync_index();
        result
    }

    pub fn wait_for_index_progress(&self, timeout: Duration) {
        let (lock, cvar) = &*self.shared;
        let guard = lock_unpoison(lock);
        if matches!(guard.status, IndexStatus::Building) {
            let _ = wait_timeout_unpoison(cvar, guard, timeout);
        }
        self.sync_index();
    }

    pub fn line_count(&self) -> usize {
        let guard = lock_unpoison(&self.shared.0);
        guard.apply_delta(guard.estimated_orig_lines())
    }

    pub fn indexed_line_count(&self) -> usize {
        self.sync_index();
        self.chunks.borrow().synced_total_lines
    }

    pub fn nchunks(&self) -> usize {
        self.sync_index();
        self.chunks.borrow().entries.len()
    }

    pub fn matches_format(&self, enc: Encoding, eol: Eol) -> bool {
        self.enc == enc && self.orig_eol == eol
    }

    pub fn is_binary(&self) -> bool {
        self.binary
    }

    pub(crate) fn has_backing_file(&self) -> bool {
        self.file.is_some()
    }

    pub(crate) fn release_backing_file(&mut self) -> bool {
        self.cancelled.store(true, Ordering::Release);
        let (lock, cvar) = &*self.shared;
        let mut guard = lock_unpoison(lock);
        cvar.notify_all();
        while guard.worker_active {
            guard = wait_unpoison(cvar, guard);
        }
        drop(guard);
        self.file.take().is_some()
    }

    pub(crate) fn restore_backing_file(&mut self, file: File) -> io::Result<()> {
        if self.file.is_none() {
            let actual_len = file.metadata()?.len();
            if actual_len != self.expected_len || actual_len == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "読込中にファイルサイズが変更されました",
                ));
            }
            self.file = Some(Arc::new(file));
            self.cancelled.store(false, Ordering::Release);
            self.worker_started.store(false, Ordering::Release);
            if !self.is_index_complete() {
                self.ensure_background_indexer_started();
            }
        }
        Ok(())
    }

    pub fn expected_byte_len(&self) -> u64 {
        self.expected_len
    }

    // c_start から始まる連続した未編集チャンク範囲 [c_start..end) の終端を返す。
    pub fn contiguous_unedited_run_end(&self, c_start: usize) -> usize {
        self.sync_index();
        let chunks = self.chunks.borrow();
        let n = chunks.entries.len();
        if c_start >= n || self.overlay.contains_key(&c_start) {
            return c_start;
        }
        let mut end = c_start + 1;
        while end < n
            && !self.overlay.contains_key(&end)
            && chunks.entries[end].start_byte == chunks.entries[end - 1].end_byte
        {
            end += 1;
        }
        end
    }

    // 保存用: 連続する未編集チャンク範囲 [c_start..c_end_exclusive) の生バイトを一括ストリーミング書き出し
    // (ファイル末尾チャンクを含まない範囲は終端改行を除去し、呼び出し側の改行付与と整合させる)
    pub fn write_raw_chunk_range_trimmed<W: Write, F: FnMut(u64)>(
        &self,
        c_start: usize,
        c_end_exclusive: usize,
        w: &mut W,
        copy_buf: &mut Vec<u8>,
        on_written: &mut F,
    ) -> io::Result<()> {
        if c_start >= c_end_exclusive {
            return Ok(());
        }
        let Some(file) = self.file.as_ref() else {
            return Err(io::Error::other(
                "元ファイルのハンドルが失われたため保存できません",
            ));
        };
        self.sync_index();
        let (start, mut end, is_last) = {
            let chunks = self.chunks.borrow();
            let first = chunks.entries[c_start];
            let last = chunks.entries[c_end_exclusive - 1];
            (
                first.start_byte,
                last.end_byte,
                c_end_exclusive >= chunks.entries.len(),
            )
        };
        if !is_last && end > start {
            let max_probe = if self.enc == Encoding::Utf16Le { 4 } else { 2 };
            let probe_len = (end - start).min(max_probe) as usize;
            let tail = read_exact_at_or_eof(file, end - probe_len as u64, probe_len)?;
            if tail.len() < probe_len {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "保存中に元ファイルが縮小または変更されました",
                ));
            }
            let mut trim = 0usize;
            if self.enc == Encoding::Utf16Le {
                if tail.len() >= 2
                    && tail[tail.len() - 2] == b'\n'
                    && tail[tail.len() - 1] == 0x00
                {
                    trim += 2;
                    if tail.len() >= 4
                        && tail[tail.len() - 4] == b'\r'
                        && tail[tail.len() - 3] == 0x00
                    {
                        trim += 2;
                    }
                }
            } else if tail.last() == Some(&b'\n') {
                trim += 1;
                if tail.len() >= 2 && tail[tail.len() - 2] == b'\r' {
                    trim += 1;
                }
            }
            end -= trim as u64;
        }
        let remaining = end.saturating_sub(start);
        if remaining == 0 {
            return Ok(());
        }
        let want_buf = (remaining.min(SAVE_COPY_BYTES as u64) as usize).max(1);
        if copy_buf.len() < want_buf {
            copy_buf.resize(want_buf, 0);
        }
        let mut pos = start;
        while pos < end {
            let want = ((end - pos) as usize).min(copy_buf.len());
            let n = file.seek_read(&mut copy_buf[..want], pos)?;
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "保存中に元ファイルが縮小または変更されました",
                ));
            }
            w.write_all(&copy_buf[..n])?;
            pos += n as u64;
            on_written(n as u64);
        }
        Ok(())
    }

    pub(crate) fn ensure_background_indexer_started(&self) {
        if let Some(indexer) = self.take_background_indexer() {
            let _ = std::thread::Builder::new()
                .name(format!("huge-index-{}", self.index_id))
                .spawn(move || indexer.run(|_| true));
        }
    }

    pub(crate) fn search_snapshot(&self) -> HugeSearchSnapshot {
        self.ensure_background_indexer_started();
        self.sync_index();
        let (initial_start_lines, initial_counts, initial_entries, initial_total_lines) = {
            let mut chunks = self.chunks.borrow_mut();
            chunks.ensure_prefix();
            let start_lines = chunks
                .prefix
                .iter()
                .take(chunks.counts.len())
                .map(|&v| v as usize)
                .collect();
            (
                start_lines,
                chunks.counts.clone(),
                chunks.entries.clone(),
                chunks.synced_total_lines,
            )
        };
        let overlay = self
            .overlay
            .iter()
            .map(|(&k, v)| (k, Arc::clone(v)))
            .collect();
        HugeSearchSnapshot {
            file: self.file.clone(),
            shared: self.shared.clone(),
            index_cancelled: self.cancelled.clone(),
            enc: self.enc,
            binary: self.binary,
            expected_len: self.expected_len,
            initial_start_lines,
            initial_counts,
            initial_entries,
            initial_total_lines,
            overlay,
        }
    }

    pub fn overlay_lines(&self, c: usize) -> Option<&Vec<String>> {
        self.overlay.get(&c).map(Arc::as_ref)
    }

    fn decode_raw_lines(&self, raw: &[u8], want: usize) -> Vec<String> {
        let mut lines = Vec::with_capacity(want);
        let mut start = 0usize;
        if self.enc == Encoding::Utf16Le {
            for p in find_utf16le_newlines(raw) {
                lines.push(decode_bytes(self.enc, &raw[start..p]));
                start = p + 2;
                if lines.len() == want {
                    break;
                }
            }
        } else {
            for p in memchr::memchr_iter(b'\n', raw) {
                lines.push(decode_bytes(self.enc, &raw[start..p]));
                start = p + 1;
                if lines.len() == want {
                    break;
                }
            }
        }
        if lines.len() < want {
            lines.push(decode_bytes(self.enc, &raw[start..]));
        }
        while lines.len() < want {
            lines.push(String::new());
        }
        if self.binary {
            lines = lines
                .into_iter()
                .map(crate::fileio::sanitize_binary_text)
                .collect();
        }
        lines
    }

    fn insert_cache(&self, c: usize, arc: &Arc<Vec<String>>) {
        let approx_bytes: usize = arc.iter().map(|s| s.len() + 24).sum();
        let mut cache = self.cache.borrow_mut();
        cache.insert(0, (c, approx_bytes, arc.clone()));
        while cache.len() > CACHE_MAX_CHUNKS {
            cache.pop();
        }
        while cache.len() > 1
            && cache.iter().map(|(_, bytes, _)| *bytes).sum::<usize>() > CACHE_MAX_BYTES
        {
            cache.pop();
        }
    }

    pub fn try_decode_chunk(&self, c: usize) -> io::Result<Arc<Vec<String>>> {
        {
            let mut cache = self.cache.borrow_mut();
            if let Some(i) = cache.iter().position(|(k, _, _)| *k == c) {
                let e = cache.remove(i);
                let arc = e.2.clone();
                cache.insert(0, e);
                return Ok(arc);
            }
        }
        self.sync_index();
        let entry = self.chunks.borrow().entries[c];
        let want = entry.orig_lines as usize;
        let full_len = entry.end_byte.saturating_sub(entry.start_byte);
        if full_len > MAX_DECODE_CHUNK_BYTES as u64 {
            return Err(io::Error::other(
                "1チャンクの上限(16 MiB)を超える長い行が含まれるため形式変換保存または編集できません",
            ));
        }
        let Some(file) = self.file.as_ref() else {
            return Err(io::Error::other(
                "元ファイルのハンドルが失われたため読み込めません",
            ));
        };
        let raw_len = full_len as usize;
        let raw = read_exact_at_or_eof(file, entry.start_byte, raw_len)?;
        if raw.len() < raw_len {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "保存または読込中に元ファイルが縮小または変更されました",
            ));
        }
        let arc = Arc::new(self.decode_raw_lines(&raw, want));
        self.insert_cache(c, &arc);
        Ok(arc)
    }

    pub fn decode_chunk(&self, c: usize) -> Arc<Vec<String>> {
        if let Ok(arc) = self.try_decode_chunk(c) {
            return arc;
        }
        self.sync_index();
        let entry = self.chunks.borrow().entries[c];
        let want = entry.orig_lines as usize;
        let Some(file) = self.file.as_ref() else {
            return Arc::new(vec![String::new(); want]);
        };
        let raw_len = entry
            .end_byte
            .saturating_sub(entry.start_byte)
            .min(MAX_DECODE_CHUNK_BYTES as u64) as usize;
        let raw = match read_exact_at_or_eof(file, entry.start_byte, raw_len) {
            Ok(bytes) => bytes,
            Err(_) => return Arc::new(vec![String::new(); want]),
        };
        // 切り捨てまたは縮小したチャンクはキャッシュに入れず表示専用として返す
        Arc::new(self.decode_raw_lines(&raw, want))
    }

    pub fn line(&self, i: usize) -> String {
        self.sync_index();
        let (c, j) = {
            let mut chunks = self.chunks.borrow_mut();
            if i >= chunks.synced_total_lines {
                return String::new();
            }
            chunks.locate(i)
        };
        if let Some(lines) = self.overlay.get(&c) {
            lines.get(j).cloned().unwrap_or_default()
        } else {
            self.decode_chunk(c).get(j).cloned().unwrap_or_default()
        }
    }

    fn materialize(&mut self, c: usize) -> bool {
        if self.overlay.contains_key(&c) {
            return true;
        }
        let Ok(arc) = self.try_decode_chunk(c) else {
            return false;
        };
        self.overlay.insert(c, arc);
        self.cache.borrow_mut().retain(|(k, _, _)| *k != c);
        true
    }

    pub fn insert(&mut self, pos: Pos, text: &str) -> Pos {
        self.sync_index();
        let total = self.chunks.borrow().synced_total_lines;
        if total == 0 {
            return Pos { line: 0, col: 0 };
        }
        let line = pos.line.min(total - 1);
        let (c, j) = self.chunks.borrow_mut().locate(line);
        if !self.materialize(c) {
            return Pos { line, col: 0 };
        }
        let Some(lines) = self.overlay.get_mut(&c).map(Arc::make_mut) else {
            return Pos { line, col: 0 };
        };
        if lines.is_empty() {
            return Pos { line, col: 0 };
        }
        let j = j.min(lines.len() - 1);
        let col = clamp_col(&lines[j], pos.col);
        if !text.contains('\n') {
            lines[j].insert_str(col, text);
            return Pos {
                line,
                col: col + text.len(),
            };
        }
        let tail = lines[j].split_off(col);
        let mut it = text.split('\n');
        if let Some(first) = it.next() {
            lines[j].push_str(first);
        }
        let mut cur = j;
        for seg in it {
            cur += 1;
            lines.insert(cur, seg.to_string());
        }
        let end_col = lines[cur].len();
        lines[cur].push_str(&tail);
        let added = cur - j;
        {
            let mut chunks = self.chunks.borrow_mut();
            chunks.counts[c] += added as u32;
            chunks.synced_total_lines += added;
            chunks.prefix_valid = false;
        }
        lock_unpoison(&self.shared.0)
            .edit_line_delta
            .fetch_add(added as isize, Ordering::Relaxed);
        Pos {
            line: line + added,
            col: end_col,
        }
    }

    pub fn delete(&mut self, s: Pos, e: Pos) -> String {
        self.sync_index();
        let total = self.chunks.borrow().synced_total_lines;
        if total == 0 {
            return String::new();
        }
        let s_line = s.line.min(total - 1);
        let e_line = e.line.min(total - 1);
        if s_line > e_line {
            return String::new();
        }
        let (c1, j1) = self.chunks.borrow_mut().locate(s_line);
        let (c2, j2) = self.chunks.borrow_mut().locate(e_line);
        if c1 == c2 {
            if !self.materialize(c1) {
                return String::new();
            }
            let Some(lines) = self.overlay.get_mut(&c1).map(Arc::make_mut) else {
                return String::new();
            };
            if lines.is_empty() {
                return String::new();
            }
            let j1 = j1.min(lines.len() - 1);
            let j2 = j2.min(lines.len() - 1);
            if j1 > j2 {
                return String::new();
            }
            if j1 == j2 {
                let s_col = clamp_col(&lines[j1], s.col);
                let e_col = clamp_col(&lines[j1], e.col);
                if s_col >= e_col {
                    return String::new();
                }
                return lines[j1].drain(s_col..e_col).collect();
            }
            let s_col = clamp_col(&lines[j1], s.col);
            let e_col = clamp_col(&lines[j2], e.col);
            let mut removed = String::new();
            removed.push_str(&lines[j1][s_col..]);
            removed.push('\n');
            for l in &lines[j1 + 1..j2] {
                removed.push_str(l);
                removed.push('\n');
            }
            removed.push_str(&lines[j2][..e_col]);
            let tail = lines[j2][e_col..].to_string();
            lines[j1].truncate(s_col);
            lines[j1].push_str(&tail);
            lines.drain(j1 + 1..=j2);
            let n = j2 - j1;
            {
                let mut chunks = self.chunks.borrow_mut();
                chunks.counts[c1] -= n as u32;
                chunks.synced_total_lines -= n;
                chunks.prefix_valid = false;
            }
            lock_unpoison(&self.shared.0)
                .edit_line_delta
                .fetch_sub(n as isize, Ordering::Relaxed);
            removed
        } else {
            if !self.materialize(c1) || !self.materialize(c2) {
                return String::new();
            }
            let s_col = self
                .overlay
                .get(&c1)
                .and_then(|l1| l1.get(j1))
                .map(|line| clamp_col(line, s.col))
                .unwrap_or(0);
            let e_col = self
                .overlay
                .get(&c2)
                .and_then(|l2| l2.get(j2))
                .map(|line| clamp_col(line, e.col))
                .unwrap_or(0);
            let removed = self.range_text(
                Pos {
                    line: s_line,
                    col: s_col,
                },
                Pos {
                    line: e_line,
                    col: e_col,
                },
            );
            let tail = {
                let Some(l2) = self.overlay.get(&c2) else {
                    return String::new();
                };
                if j2 >= l2.len() {
                    return String::new();
                }
                l2[j2][e_col..].to_string()
            };
            {
                let Some(l1) = self.overlay.get_mut(&c1).map(Arc::make_mut) else {
                    return String::new();
                };
                if j1 >= l1.len() {
                    return String::new();
                }
                l1.truncate(j1 + 1);
                l1[j1].truncate(s_col);
                l1[j1].push_str(&tail);
            }
            {
                if let Some(l2) = self.overlay.get_mut(&c2).map(Arc::make_mut) {
                    let drain_end = j2.min(l2.len().saturating_sub(1));
                    l2.drain(..=drain_end);
                }
            }
            let removed_lines = e_line - s_line;
            {
                let mut chunks = self.chunks.borrow_mut();
                chunks.counts[c1] = (j1 + 1) as u32;
                chunks.counts[c2] = chunks.counts[c2].saturating_sub((j2 + 1) as u32);
                for (mid, count) in chunks.counts.iter_mut().enumerate().take(c2).skip(c1 + 1) {
                    self.overlay.insert(mid, Arc::new(Vec::new()));
                    *count = 0;
                }
                chunks.synced_total_lines = chunks.synced_total_lines.saturating_sub(removed_lines);
                chunks.prefix_valid = false;
            }
            lock_unpoison(&self.shared.0)
                .edit_line_delta
                .fetch_sub(removed_lines as isize, Ordering::Relaxed);
            removed
        }
    }

    pub fn range_text(&self, s: Pos, e: Pos) -> String {
        self.sync_index();
        let total = self.chunks.borrow().synced_total_lines;
        if total == 0 {
            return String::new();
        }
        let s_line = s.line.min(total - 1);
        let e_line = e.line.min(total - 1);
        if s_line > e_line {
            return String::new();
        }
        if s_line == e_line {
            let l = self.line(s_line);
            let s_col = clamp_col(&l, s.col);
            let e_col = clamp_col(&l, e.col);
            if s_col >= e_col {
                return String::new();
            }
            return l[s_col..e_col].to_string();
        }
        let mut out = String::new();
        for i in s_line..=e_line {
            let l = self.line(i);
            if i == s_line {
                let s_col = clamp_col(&l, s.col);
                out.push_str(&l[s_col..]);
            } else if i == e_line {
                out.push('\n');
                let e_col = clamp_col(&l, e.col);
                out.push_str(&l[..e_col]);
            } else {
                out.push('\n');
                out.push_str(&l);
            }
        }
        out
    }
}

fn clamp_col(s: &str, col: usize) -> usize {
    s.floor_char_boundary(col.min(s.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 大規模ファイルの先頭サンプル判定と <img 全走査廃止
    // Scenario: ファイル後半に不正バイトや <img タグがあってもオープン時デコードを行わない
    // Given: 先頭1MiBが有効なUTF-8で、2MiB以降に <img タグおよび不正UTF-8バイト列を含むファイル
    // When: HugeBuf::open でファイルを開き、局所行の preceding_image_tag_line を確認する
    // Then: 先頭サンプル判定のみにより is_binary は false で開かれ、64行以内の <img タグが正しく解決される
    #[test]
    fn head_sample_only_detection_and_local_image_tag_scan() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_head_only_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sample.txt");

        let mut data = Vec::with_capacity(2 * 1024 * 1024 + 256);
        while data.len() < HEAD_SAMPLE_BYTES + 4096 {
            data.extend_from_slice(b"valid utf8 line\n");
        }
        let tag_line = data.iter().filter(|&&b| b == b'\n').count();
        data.extend_from_slice(b"<img src=\"diagram-1.svg\"\nalt=\"x\">\n\xFF\xFF\n");
        std::fs::write(&path, &data).unwrap();

        let (huge, enc, _) = HugeBuf::open(File::open(&path).unwrap()).unwrap();
        assert_eq!(enc, Encoding::Utf8 { bom: false });
        assert!(!huge.is_binary());

        let buf = crate::buffer::TextBuffer::from_huge(huge);
        assert_eq!(buf.preceding_image_tag_line(tag_line + 1), Some(tag_line));
        assert_eq!(buf.preceding_image_tag_line(10), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: 先頭即時表示とバックグラウンド行インデックス構築
    // Scenario: 4MiB超のファイルオープン時に先頭のみインデックス化して即座に返し、バックグラウンド完了後に正確な総行数へ一致する
    // Given: 複数の4MiBチャンクに跨る約9MiBテキストファイル
    // When: HugeBuf::open で開き、先頭行を読み取った後にバックグラウンドインデクサを実行する
    // Then: オープン直後は is_index_complete=false で推定総行数を返し、完了後は is_index_complete=true で正確な総行数と末尾行が一致する
    #[test]
    fn instant_open_returns_partial_index_then_background_completes_exact_count() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_bg_index_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("large.txt");

        let line_count = 100_000usize;
        let mut content = String::with_capacity(line_count * 100);
        for i in 0..line_count {
            if i > 0 {
                content.push('\n');
            }
            content.push_str(&format!("{i:06}:{}", "x".repeat(90)));
        }
        assert!(content.len() > INITIAL_INDEX_BYTES * 2);
        std::fs::write(&path, &content).unwrap();

        let (huge, _, _) = HugeBuf::open(File::open(&path).unwrap()).unwrap();
        assert!(!huge.is_index_complete());
        assert!(huge.indexed_line_count() < line_count);
        assert!(huge.line_count() > huge.indexed_line_count());
        assert_eq!(huge.line(0), format!("000000:{}", "x".repeat(90)));

        let indexer = huge.take_background_indexer().expect("indexer expected");
        let handle = std::thread::spawn(move || {
            let mut finished = false;
            indexer.run(|progress| {
                if progress.done {
                    finished = true;
                }
                true
            });
            finished
        });
        huge.wait_for_index().unwrap();
        let saw_done = handle.join().unwrap();

        assert!(saw_done);
        assert!(huge.is_index_complete());
        assert_eq!(huge.line_count(), line_count);
        assert_eq!(huge.indexed_line_count(), line_count);
        assert_eq!(
            huge.line(line_count - 1),
            format!("{:06}:{}", line_count - 1, "x".repeat(90))
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: HugeBuf のスレッド安全性
    // Scenario: HugeBuf 単体が unsafe なしで Send を満たす
    // Given: seek_read ベースの HugeBuf
    // When: コンパイル時境界を確認する
    // Then: unsafe impl Send に頼らず Send である
    #[test]
    fn huge_buf_is_send() {
        fn assert_send<T: Send>() {}
        assert_send::<HugeBuf>();
    }

    // Feature: HugeBuf のファイルハンドル復元失敗時の安全性
    // Scenario: restore_backing_file が失敗しても行アクセスでパニックせず保存も拒否する
    // Given: 複数行を持つ HugeBuf のハンドルを解放した状態
    // When: サイズ不一致のファイルで restore_backing_file に失敗した後、行読み取りと保存を行う
    // Then: restore_backing_file は Err を返し、line(0)/line(2) はパニックせず、encode_buffer_to_bytes は Err で空上書きを防ぐ
    #[test]
    fn restore_backing_file_failure_does_not_panic_and_blocks_unsound_save() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_restore_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let orig = dir.join("orig.txt");
        let wrong = dir.join("wrong.txt");
        std::fs::write(&orig, "line0\nline1\nline2\n").unwrap();
        std::fs::write(&wrong, "x").unwrap();

        let (mut huge, _, _) = HugeBuf::open(File::open(&orig).unwrap()).unwrap();
        assert!(huge.release_backing_file());
        assert!(!huge.has_backing_file());

        let wrong_file = File::open(&wrong).unwrap();
        assert!(huge.restore_backing_file(wrong_file).is_err());
        assert!(!huge.has_backing_file());

        assert_eq!(huge.line(0), "");
        assert_eq!(huge.line(2), "");

        let buf = crate::buffer::TextBuffer::from_huge(huge);
        assert!(
            crate::fileio::encode_buffer_to_bytes(&buf, Encoding::Utf8 { bom: false }, Eol::Lf)
                .is_err()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: 巨大ファイル読み込みの実 IO 中断
    // Scenario: 走査途中で進捗コールバックが false を返したら全量読み込み前に中断する
    // Given: 複数の 4MB チャンクに跨る 9MB テキストファイルと、1チャンク読み込み後に false を返す進捗コールバック
    // When: HugeBuf::open_with_progress を呼ぶ
    // Then: is_load_cancelled なエラーが返り、通知された最大読み込みバイト数はファイル全長より小さい
    #[test]
    fn cancels_hugebuf_scan_midway_when_progress_returns_false() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_cancel_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("huge.txt");
        let total_bytes = 9 * 1024 * 1024usize;
        std::fs::write(&path, vec![b'a'; total_bytes]).unwrap();

        let mut max_loaded = 0u64;
        let mut progress = |loaded: u64, _total: u64| -> bool {
            max_loaded = max_loaded.max(loaded);
            loaded == 0
        };
        let err = HugeBuf::open_with_progress(File::open(&path).unwrap(), Some(&mut progress))
            .err()
            .expect("expected cancellation error");
        assert!(
            crate::fileio::is_load_cancelled(&err),
            "unexpected error: {err}"
        );
        assert!(
            max_loaded < total_bytes as u64,
            "expected early cancel before {total_bytes}, got {max_loaded}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: HugeBuf の UTF-8 境界・範囲外位置に対するパニック防止
    // Scenario: マルチバイト文字の途中バイト列や範囲外行・逆転範囲を渡してもパニックせず安全に処理する
    // Given: マルチバイト文字列 "あいう\nえお" を開いた HugeBuf
    // When: 非文字境界 col=1, 2 や範囲外行・逆転範囲で range_text / insert / delete を呼ぶ
    // Then: パニックせず安全にクランプまたは空文字列で処理される
    #[test]
    fn guards_against_non_boundary_cols_and_out_of_range_positions() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_guard_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("utf8.txt");
        std::fs::write(&path, "あいう\nえお").unwrap();

        let (mut buf, _, _) = HugeBuf::open(File::open(&path).unwrap()).unwrap();
        assert_eq!(
            buf.range_text(Pos { line: 0, col: 1 }, Pos { line: 0, col: 4 }),
            "あ"
        );
        assert_eq!(
            buf.range_text(Pos { line: 99, col: 10 }, Pos { line: 0, col: 0 }),
            ""
        );
        let inserted = buf.insert(Pos { line: 0, col: 1 }, "X");
        assert_eq!(inserted, Pos { line: 0, col: 1 });
        assert_eq!(buf.line(0), "Xあいう");
        let deleted = buf.delete(Pos { line: 0, col: 2 }, Pos { line: 0, col: 5 });
        assert_eq!(deleted, "あ");
        assert_eq!(buf.line(0), "Xいう");
        assert_eq!(
            buf.delete(Pos { line: 5, col: 99 }, Pos { line: 0, col: 0 }),
            ""
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: UTF-16LE 大規模ファイルの境界またぎ読込と編集保存ラウンドトリップ
    // Scenario: BOM付き UTF-16LE で \r\0\n\0 と絵文字サロゲートペアが 4MiB スキャン境界をまたいでも正しく読み書きできる
    // Given: 4MiB 境界をまたぐ BOM付き UTF-16LE ファイル（CRLF改行・日本語・絵文字😀を含む）
    // When: HugeBuf::open で開き、インデックス完了を待って境界付近の行を読み取り、1行編集して UTF-16LE/CRLF で保存する
    // Then: 改行分裂や文字化けがなく、保存後のバイト列が期待テキストの UTF-16LE エンコードと完全一致する
    #[test]
    fn utf16le_hugebuf_handles_4mib_boundary_surrogates_and_save_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_utf16le_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("utf16le.txt");

        let unit_line = format!("行テスト😀{}", "A".repeat(440));
        let mut expected_lines: Vec<String> =
            (0..5000).map(|i| format!("{i:04}:{unit_line}")).collect();
        let full_text = expected_lines.join("\r\n");
        let mut raw = vec![0xFF, 0xFE];
        for u in full_text.encode_utf16() {
            raw.extend_from_slice(&u.to_le_bytes());
        }
        assert!(raw.len() > SCAN_CHUNK_BYTES);
        std::fs::write(&path, &raw).unwrap();

        let (huge, enc, eol) = HugeBuf::open(File::open(&path).unwrap()).unwrap();
        assert_eq!(enc, Encoding::Utf16Le);
        assert_eq!(eol, Eol::Crlf);
        assert!(!huge.is_binary());
        huge.wait_for_index().unwrap();
        assert_eq!(huge.line_count(), expected_lines.len());
        assert_eq!(huge.line(0), expected_lines[0]);
        assert_eq!(huge.line(4095), expected_lines[4095]);
        assert_eq!(huge.line(4096), expected_lines[4096]);
        assert_eq!(huge.line(4999), expected_lines[4999]);

        let mut buf = crate::buffer::TextBuffer::from_huge(huge);
        buf.insert(Pos { line: 4096, col: 0 }, "EDIT:");
        expected_lines[4096].insert_str(0, "EDIT:");

        let saved =
            crate::fileio::encode_buffer_to_bytes(&buf, Encoding::Utf16Le, Eol::Crlf).unwrap();
        let mut expected_bytes = vec![0xFF, 0xFE];
        for u in expected_lines.join("\r\n").encode_utf16() {
            expected_bytes.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(saved, expected_bytes);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: 非ロック時の外部縮小に対する安全ガード
    // Scenario: 外部プロセスによってファイルが縮小されても行読み取りでパニックせず保存時は UnexpectedEof で中断する
    // Given: 複数行のファイルを非ロック共有モードで開いた HugeBuf
    // When: 外部からファイルを 3 バイトへ縮小した後に line() と encode_buffer_to_bytes() を呼ぶ
    // Then: line() はパニックせず安全に返却し、encode_buffer_to_bytes() は UnexpectedEof エラーで中断する
    #[test]
    fn external_truncation_does_not_panic_on_read_and_blocks_corrupt_save() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_truncate_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shrink.txt");
        let original = (0..50).map(|i| format!("line-{i:04}")).collect::<Vec<_>>().join("\n");
        std::fs::write(&path, &original).unwrap();

        let file = crate::fileio::open_shared(&path).unwrap();
        let (huge, enc, eol) = HugeBuf::open(file).unwrap();
        assert_eq!(huge.line_count(), 50);

        // 外部から縮小
        std::fs::write(&path, "abc").unwrap();

        // 読み取りはパニックしない
        let _ = huge.line(0);
        let _ = huge.line(49);

        // 保存は期待長不足を検知して UnexpectedEof で中断する
        let buf = crate::buffer::TextBuffer::from_huge(huge);
        let err = crate::fileio::encode_buffer_to_bytes(&buf, enc, eol).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: 巨大チャンクと外部縮小に対する再エンコード保存の破損防止
    // Scenario: 16 MiB超の単一行チャンクを改行コード変更保存しようとするとサイレント切り捨てせずエラーで拒否する
    // Given: MAX_DECODE_CHUNK_BYTES (16 MiB) を超える1行ファイルを開いた HugeBuf
    // When: 改行コードを変更して encode_buffer_to_bytes() で書き出す（same == false 経路）
    // Then: サイレントに切り捨て保存されずエラーが返る
    #[test]
    fn reencode_save_rejects_oversized_chunk_instead_of_truncating() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_oversized_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("oversized.txt");
        let content = vec![b'a'; MAX_DECODE_CHUNK_BYTES + 1024];
        std::fs::write(&path, &content).unwrap();

        let file = crate::fileio::open_shared(&path).unwrap();
        let (huge, enc, orig_eol) = HugeBuf::open(file).unwrap();
        huge.wait_for_index().unwrap();

        let other_eol = if orig_eol == Eol::Lf {
            Eol::Crlf
        } else {
            Eol::Lf
        };
        let buf = crate::buffer::TextBuffer::from_huge(huge);
        let err = crate::fileio::encode_buffer_to_bytes(&buf, enc, other_eol).unwrap_err();
        assert!(
            err.to_string().contains("16 MiB"),
            "unexpected error: {err}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: 巨大チャンクと外部縮小に対する再エンコード保存の破損防止
    // Scenario: 外部から縮小されたファイルを改行コード変更保存しようとすると UnexpectedEof で拒否する
    // Given: 複数行ファイルを非ロック共有モードで開いた HugeBuf
    // When: 外部からファイルを縮小した後に改行コードを変えて encode_buffer_to_bytes() を呼ぶ
    // Then: 空行で上書きされず UnexpectedEof エラーで中断する
    #[test]
    fn reencode_save_rejects_externally_truncated_file() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_reencode_trunc_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shrink_reencode.txt");
        let original = (0..50)
            .map(|i| format!("line-{i:04}"))
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(&path, &original).unwrap();

        let file = crate::fileio::open_shared(&path).unwrap();
        let (huge, enc, _eol) = HugeBuf::open(file).unwrap();
        std::fs::write(&path, "abc").unwrap();

        let buf = crate::buffer::TextBuffer::from_huge(huge);
        let err = crate::fileio::encode_buffer_to_bytes(&buf, enc, Eol::Crlf).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: HugeBuf バックグラウンド索引とファイルハンドル解放・復元の同期
    // Scenario: 索引稼働中に backing file を解放して復元すると、索引が再開して全行完了する
    // Given: 初回同期上限 (4 MiB) を超えバックグラウンド索引が必要なファイルを開いた HugeBuf
    // When: 索引スレッド起動後に release_backing_file() で解放し、restore_backing_file() で復元する
    // Then: 解放時にファイルハンドルが確実に解放され、復元後に wait_for_index() が全行を完了する
    #[test]
    fn release_and_restore_backing_file_resumes_background_indexing() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_hugebuf_release_restore_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big.txt");
        let line_payload = "x".repeat(90);
        let total_lines = 60_000usize; // > 5 MiB (> INITIAL_INDEX_BYTES)
        let mut raw = String::with_capacity(total_lines * 100);
        for i in 0..total_lines {
            if i > 0 {
                raw.push('\n');
            }
            raw.push_str(&format!("{i:06}:{line_payload}"));
        }
        std::fs::write(&path, &raw).unwrap();

        let file = crate::fileio::open_shared(&path).unwrap();
        let (mut huge, _enc, _eol) = HugeBuf::open(file).unwrap();
        assert!(!huge.is_index_complete(), "初回は部分索引のはず");

        huge.ensure_background_indexer_started();
        assert!(huge.release_backing_file());
        assert!(!huge.has_backing_file());

        // 復元後は索引が再開して全行完了できること
        let reopened = crate::fileio::open_shared(&path).unwrap();
        huge.restore_backing_file(reopened).unwrap();
        huge.wait_for_index().unwrap();
        assert!(huge.is_index_complete());
        assert_eq!(huge.line_count(), total_lines);
        assert_eq!(huge.line(total_lines - 1), format!("{:06}:{line_payload}", total_lines - 1));

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: Mutex ポイズン時の連鎖クラッシュ防止
    // Scenario: パニックでポイズンされた Mutex でも lock_unpoison が安全にロックを取得できる
    // Given: 別スレッドのパニックによりポイズンされた Mutex<usize>
    // When: lock_unpoison() を呼び出す
    // Then: パニックせず内部値へアクセスできる
    #[test]
    fn lock_unpoison_recovers_from_poisoned_mutex() {
        let m = Arc::new(Mutex::new(42usize));
        let m2 = Arc::clone(&m);
        let _ = std::thread::spawn(move || {
            let _g = m2.lock().unwrap();
            panic!("intentional poison");
        })
        .join();
        assert!(m.is_poisoned());
        assert_eq!(*lock_unpoison(&m), 42);
    }
}
