use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

pub const MAX_BINARY_CHUNK_BYTES: u64 = 1024 * 1024;
pub const MAX_BINARY_ARCHIVE_BYTES: usize = 128 * 1024 * 1024;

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
}
