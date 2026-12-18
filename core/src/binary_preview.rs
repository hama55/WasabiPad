use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

pub const MAX_BINARY_CHUNK_BYTES: u64 = 1024 * 1024;
pub const MAX_BINARY_ARCHIVE_BYTES: usize = 128 * 1024 * 1024;
pub const MAX_BINARY_SEARCH_NEEDLE_BYTES: usize = 4096;
const BINARY_SEARCH_CHUNK_BYTES: usize = 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum BinaryPreviewSourceKind {
    File,
    Archive,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BinaryPreviewInfo {
    pub total_bytes: u64,
    pub source_kind: BinaryPreviewSourceKind,
}

pub fn probe_file_binary(path: &Path) -> io::Result<BinaryPreviewInfo> {
    let file = crate::fileio::open_shared(path)?;
    let total_bytes = file.metadata()?.len();
    Ok(BinaryPreviewInfo {
        total_bytes,
        source_kind: BinaryPreviewSourceKind::File,
    })
}

pub fn read_file_binary_chunk(path: &Path, offset: u64, length: u64) -> io::Result<Vec<u8>> {
    let clamped_len = length.min(MAX_BINARY_CHUNK_BYTES);
    if clamped_len == 0 {
        return Ok(Vec::new());
    }
    let mut file = crate::fileio::open_shared(path)?;
    let total_bytes = file.metadata()?.len();
    if offset >= total_bytes {
        return Ok(Vec::new());
    }
    file.seek(SeekFrom::Start(offset))?;
    let to_read = clamped_len.min(total_bytes - offset);
    let mut buf = Vec::with_capacity(to_read as usize);
    file.take(to_read).read_to_end(&mut buf)?;
    Ok(buf)
}

pub fn slice_binary_chunk(bytes: &[u8], offset: u64, length: u64) -> Vec<u8> {
    let clamped_len = length.min(MAX_BINARY_CHUNK_BYTES) as usize;
    if clamped_len == 0 {
        return Vec::new();
    }
    let start = match usize::try_from(offset) {
        Ok(start) if start < bytes.len() => start,
        _ => return Vec::new(),
    };
    let end = start.saturating_add(clamped_len).min(bytes.len());
    bytes[start..end].to_vec()
}

pub fn search_bytes_binary(
    bytes: &[u8],
    needle: &[u8],
    from_offset: u64,
    forward: bool,
) -> Option<u64> {
    if needle.is_empty() || needle.len() > bytes.len() {
        return None;
    }
    if forward {
        let start = usize::try_from(from_offset)
            .unwrap_or(bytes.len())
            .min(bytes.len());
        if let Some(pos) = memchr::memmem::find(&bytes[start..], needle) {
            return Some((start + pos) as u64);
        }
        let wrap_end = start
            .saturating_add(needle.len().saturating_sub(1))
            .min(bytes.len());
        memchr::memmem::find(&bytes[..wrap_end], needle).map(|pos| pos as u64)
    } else {
        let end_bound = usize::try_from(from_offset.saturating_add(needle.len() as u64))
            .unwrap_or(bytes.len())
            .min(bytes.len());
        if let Some(pos) = memchr::memmem::rfind(&bytes[..end_bound], needle) {
            return Some(pos as u64);
        }
        memchr::memmem::rfind(bytes, needle).map(|pos| pos as u64)
    }
}

fn scan_file_forward(
    file: &mut std::fs::File,
    needle: &[u8],
    range_start: u64,
    range_end: u64,
    chunk_size: usize,
) -> io::Result<Option<u64>> {
    let needle_len = needle.len() as u64;
    if range_end <= range_start || range_end - range_start < needle_len {
        return Ok(None);
    }
    let finder = memchr::memmem::Finder::new(needle);
    let overlap = needle.len().saturating_sub(1);
    let step = chunk_size.max(needle.len());
    let mut buf = vec![0u8; step + overlap];
    let mut pos = range_start;
    while pos < range_end {
        let to_read = ((range_end - pos) as usize).min(buf.len());
        file.seek(SeekFrom::Start(pos))?;
        let mut filled = 0;
        while filled < to_read {
            let n = file.read(&mut buf[filled..to_read])?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled < needle.len() {
            break;
        }
        if let Some(hit) = finder.find(&buf[..filled]) {
            return Ok(Some(pos + hit as u64));
        }
        let advance = filled.saturating_sub(overlap);
        if advance == 0 {
            break;
        }
        pos = pos.saturating_add(advance as u64);
    }
    Ok(None)
}

fn scan_file_backward(
    file: &mut std::fs::File,
    needle: &[u8],
    range_end: u64,
    chunk_size: usize,
) -> io::Result<Option<u64>> {
    let needle_len = needle.len() as u64;
    if range_end < needle_len {
        return Ok(None);
    }
    let finder = memchr::memmem::FinderRev::new(needle);
    let overlap = needle.len().saturating_sub(1);
    let step = chunk_size.max(needle.len());
    let mut buf = vec![0u8; step + overlap];
    let mut end = range_end;
    while end >= needle_len {
        let start = end.saturating_sub(buf.len() as u64);
        let to_read = (end - start) as usize;
        file.seek(SeekFrom::Start(start))?;
        let mut filled = 0;
        while filled < to_read {
            let n = file.read(&mut buf[filled..to_read])?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled >= needle.len() {
            if let Some(hit) = finder.rfind(&buf[..filled]) {
                return Ok(Some(start + hit as u64));
            }
        }
        if start == 0 {
            break;
        }
        end = start.saturating_add(overlap as u64);
    }
    Ok(None)
}

fn search_file_binary_with_chunk_size(
    path: &Path,
    needle: &[u8],
    from_offset: u64,
    forward: bool,
    chunk_size: usize,
) -> io::Result<Option<u64>> {
    if needle.is_empty() {
        return Ok(None);
    }
    if needle.len() > MAX_BINARY_SEARCH_NEEDLE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "検索バイト列が長すぎます",
        ));
    }
    let mut file = crate::fileio::open_shared(path)?;
    let total = file.metadata()?.len();
    if (needle.len() as u64) > total {
        return Ok(None);
    }
    if forward {
        let start = from_offset.min(total);
        if let Some(hit) = scan_file_forward(&mut file, needle, start, total, chunk_size)? {
            return Ok(Some(hit));
        }
        let wrap_end = start
            .saturating_add(needle.len().saturating_sub(1) as u64)
            .min(total);
        scan_file_forward(&mut file, needle, 0, wrap_end, chunk_size)
    } else {
        let end_bound = from_offset.saturating_add(needle.len() as u64).min(total);
        if let Some(hit) = scan_file_backward(&mut file, needle, end_bound, chunk_size)? {
            return Ok(Some(hit));
        }
        scan_file_backward(&mut file, needle, total, chunk_size)
    }
}

pub fn search_file_binary(
    path: &Path,
    needle: &[u8],
    from_offset: u64,
    forward: bool,
) -> io::Result<Option<u64>> {
    search_file_binary_with_chunk_size(
        path,
        needle,
        from_offset,
        forward,
        BINARY_SEARCH_CHUNK_BYTES,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_file(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("wasabipad_bin_{name}_{nanos}.bin"));
        std::fs::write(&path, bytes).unwrap();
        path
    }

    // Feature: バイナリプレビューのファイルチャンク読込
    // Scenario: 実ファイルの総バイト数と任意オフセットのチャンクを取得できる
    // Given: 0x00..0x20の32バイト実ファイルが存在する
    // When: probe_file_binary と read_file_binary_chunk(offset=16, length=8) を呼ぶ
    // Then: 総バイト数32・File種別と、16..24の8バイト列が返る
    #[test]
    fn probe_and_read_file_binary_chunk() {
        let data: Vec<u8> = (0u8..32).collect();
        let path = temp_file("chunk", &data);
        let info = probe_file_binary(&path).unwrap();
        assert_eq!(
            info,
            BinaryPreviewInfo {
                total_bytes: 32,
                source_kind: BinaryPreviewSourceKind::File,
            }
        );
        let chunk = read_file_binary_chunk(&path, 16, 8).unwrap();
        assert_eq!(chunk, (16u8..24).collect::<Vec<u8>>());
        let tail = read_file_binary_chunk(&path, 28, 16).unwrap();
        assert_eq!(tail, vec![28, 29, 30, 31]);
        let beyond = read_file_binary_chunk(&path, 32, 16).unwrap();
        assert!(beyond.is_empty());
        let _ = std::fs::remove_file(path);
    }

    // Feature: バイナリプレビューのメモリチャンク切り出し
    // Scenario: オフセット超過や長さ超過を安全にクランプする
    // Given: 6バイトのバイト列
    // When: 範囲内・末尾またぎ・範囲外のオフセットで slice_binary_chunk を呼ぶ
    // Then: 範囲外は空、末尾またぎは残りバイトのみ返す
    #[test]
    fn slice_binary_chunk_clamps_bounds() {
        let bytes = [0x41, 0x42, 0x00, 0xFF, 0x7E, 0x7F];
        assert_eq!(slice_binary_chunk(&bytes, 1, 3), vec![0x42, 0x00, 0xFF]);
        assert_eq!(slice_binary_chunk(&bytes, 4, 10), vec![0x7E, 0x7F]);
        assert!(slice_binary_chunk(&bytes, 6, 10).is_empty());
        assert!(slice_binary_chunk(&bytes, 0, 0).is_empty());
    }

    // Feature: バイナリプレビューのバイト列検索（前方・後方・ラップアラウンド・チャンク境界）
    // Scenario: チャンク境界をまたぐバイト列を前方・後方・ラップアラウンドで漏れなく検出する
    // Given: 64バイトの実ファイルにオフセット5と30と58へパターン [0xDE, 0xAD, 0xBE, 0xEF] を配置する
    // When: チャンクサイズ16バイトで前方検索・後方検索・ラップアラウンド検索を実行する
    // Then: 境界をまたぐ位置も含めて期待オフセットが返り、メモリ検索とも完全一致する
    #[test]
    fn search_file_and_bytes_across_chunk_boundaries() {
        let mut data = vec![0x11u8; 64];
        let pat = [0xDE, 0xAD, 0xBE, 0xEF];
        data[5..9].copy_from_slice(&pat);
        data[30..34].copy_from_slice(&pat); // 32バイトのチャンク境界をまたぐ
        data[58..62].copy_from_slice(&pat);
        let path = temp_file("search", &data);

        for (from, forward, expected) in [
            (0u64, true, Some(5u64)),
            (6, true, Some(30)),
            (31, true, Some(58)),
            (59, true, Some(5)), // ラップアラウンド
            (63, false, Some(58)),
            (57, false, Some(30)),
            (29, false, Some(5)),
            (4, false, Some(58)), // 後方ラップアラウンド
        ] {
            let file_hit =
                search_file_binary_with_chunk_size(&path, &pat, from, forward, 16).unwrap();
            let mem_hit = search_bytes_binary(&data, &pat, from, forward);
            assert_eq!(
                file_hit, expected,
                "file search from={from} forward={forward}"
            );
            assert_eq!(
                mem_hit, expected,
                "mem search from={from} forward={forward}"
            );
        }
        assert_eq!(
            search_file_binary_with_chunk_size(&path, &[0x99, 0x88], 0, true, 16).unwrap(),
            None
        );
        let _ = std::fs::remove_file(path);
    }
}
