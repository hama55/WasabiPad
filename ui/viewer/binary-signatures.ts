export type BinarySignatureCategory = "bom" | "image" | "archive" | "document";

export const BINARY_SIGNATURE_CATEGORY_LABELS: Record<BinarySignatureCategory, string> = {
  bom: "BOM",
  image: "画像",
  archive: "圧縮・アーカイブ",
  document: "文書・DB・実行",
};

export interface BinarySignatureSpec {
  id: string;
  name: string;
  category: BinarySignatureCategory;
  bytes: readonly number[];
  hexLabel: string;
  description: string;
  offsetHint: "head" | "any";
}

export interface DetectedSignature {
  spec: BinarySignatureSpec;
  offsets: number[];
}

export interface BinaryChunkReader {
  read(offset: number, length: number): Promise<Uint8Array>;
}

export const FULL_SCAN_MAX_BYTES = 10 * 1024 * 1024;
export const EDGE_SCAN_BYTES = 64 * 1024;
const SCAN_CHUNK_BYTES = 64 * 1024;
const SCAN_OVERLAP_BYTES = 32;
const MAX_HITS_PER_SIGNATURE = 100;

function formatHex(bytes: readonly number[]): string {
  return bytes.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

function spec(
  id: string,
  name: string,
  category: BinarySignatureCategory,
  bytes: readonly number[],
  description: string,
  offsetHint: "head" | "any",
): BinarySignatureSpec {
  return { id, name, category, bytes, hexLabel: formatHex(bytes), description, offsetHint };
}

export const BINARY_SIGNATURES: readonly BinarySignatureSpec[] = [
  // BOM
  spec("utf8-bom", "UTF-8 BOM", "bom", [0xef, 0xbb, 0xbf], "UTF-8 バイトオーダーマーク", "head"),
  spec("utf16le-bom", "UTF-16 LE BOM", "bom", [0xff, 0xfe], "UTF-16 リトルエンディアン BOM", "head"),
  spec("utf16be-bom", "UTF-16 BE BOM", "bom", [0xfe, 0xff], "UTF-16 ビッグエンディアン BOM", "head"),
  spec("utf32le-bom", "UTF-32 LE BOM", "bom", [0xff, 0xfe, 0x00, 0x00], "UTF-32 リトルエンディアン BOM", "head"),
  spec("utf32be-bom", "UTF-32 BE BOM", "bom", [0x00, 0x00, 0xfe, 0xff], "UTF-32 ビッグエンディアン BOM", "head"),

  // 画像
  spec("png-header", "PNG ヘッダ", "image", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG 画像シグネチャ", "head"),
  spec("png-ihdr", "PNG IHDR", "image", [0x49, 0x48, 0x44, 0x52], "PNG イメージヘッダチャンク", "any"),
  spec("png-iend", "PNG IEND", "image", [0x49, 0x45, 0x4e, 0x44], "PNG 終端チャンク", "any"),
  spec("jpeg-soi", "JPEG SOI", "image", [0xff, 0xd8, 0xff], "JPEG 開始マーカー", "head"),
  spec("jpeg-eoi", "JPEG EOI", "image", [0xff, 0xd9], "JPEG 終了マーカー", "any"),
  spec("gif87a", "GIF87a", "image", [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], "GIF 87a ヘッダ", "head"),
  spec("gif89a", "GIF89a", "image", [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], "GIF 89a ヘッダ", "head"),
  spec("bmp-header", "BMP ヘッダ", "image", [0x42, 0x4d], "Windows Bitmap (BM)", "head"),
  spec("webp-riff", "RIFF / WebP", "image", [0x52, 0x49, 0x46, 0x46], "RIFF コンテナヘッダ (WebP/WAV/AVI)", "head"),
  spec("webp-tag", "WEBP 識別子", "image", [0x57, 0x45, 0x42, 0x50], "WebP フォーマット識別子", "any"),
  spec("ico-header", "ICO ヘッダ", "image", [0x00, 0x00, 0x01, 0x00], "Windows アイコン (ICO)", "head"),

  // 圧縮・アーカイブ
  spec("zip-local", "ZIP / OOXML", "archive", [0x50, 0x4b, 0x03, 0x04], "ZIP ローカルファイルヘッダ (docx/xlsx/pptx等)", "any"),
  spec("zip-eocd", "ZIP EOCD", "archive", [0x50, 0x4b, 0x05, 0x06], "ZIP End of Central Directory", "any"),
  spec("gzip-header", "GZIP ヘッダ", "archive", [0x1f, 0x8b], "GZIP 圧縮ヘッダ", "head"),
  spec("7z-header", "7z ヘッダ", "archive", [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], "7-Zip アーカイブ", "head"),
  spec("rar5-header", "RAR5 ヘッダ", "archive", [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00], "RAR 5.x アーカイブ", "head"),
  spec("rar4-header", "RAR4 ヘッダ", "archive", [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00], "RAR 4.x アーカイブ", "head"),
  spec("tar-ustar", "tar (ustar)", "archive", [0x75, 0x73, 0x74, 0x61, 0x72], "POSIX tar (ustar マジック)", "any"),

  // 文書・DB・実行
  spec("pdf-header", "PDF ヘッダ", "document", [0x25, 0x50, 0x44, 0x46, 0x2d], "PDF 文書ヘッダ (%PDF-)", "head"),
  spec("pdf-eof", "PDF EOF", "document", [0x25, 0x25, 0x45, 0x4f, 0x46], "PDF 終端マーカー (%%EOF)", "any"),
  spec("sqlite3", "SQLite 3", "document", [
    0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
  ], "SQLite 3 データベースヘッダ", "head"),
  spec("pe-mz", "PE / EXE (MZ)", "document", [0x4d, 0x5a], "Windows 実行ファイル (MZ)", "head"),
  spec("elf-header", "ELF ヘッダ", "document", [0x7f, 0x45, 0x4c, 0x46], "Linux/Unix ELF 実行ファイル", "head"),
  spec("ole2-header", "OLE2 複合文書", "document", [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], "旧Office (.doc/.xls/.ppt) 等", "head"),
];

function matchesBytesAt(buf: Uint8Array, pos: number, needle: readonly number[]): boolean {
  if (pos + needle.length > buf.length) return false;
  for (let i = 0; i < needle.length; i += 1) {
    if (buf[pos + i] !== needle[i]) return false;
  }
  return true;
}

function scanChunk(
  buf: Uint8Array,
  baseOffset: number,
  specs: readonly BinarySignatureSpec[],
  hitsMap: Map<string, Set<number>>,
) {
  for (const s of specs) {
    const existing = hitsMap.get(s.id);
    if (existing && existing.size >= MAX_HITS_PER_SIGNATURE) continue;

    if (s.offsetHint === "head") {
      if (baseOffset === 0 && matchesBytesAt(buf, 0, s.bytes)) {
        const set = existing ?? new Set<number>();
        set.add(0);
        if (!existing) hitsMap.set(s.id, set);
      }
      continue;
    }

    const limit = buf.length - s.bytes.length;
    const firstByte = s.bytes[0];
    for (let i = 0; i <= limit; i += 1) {
      if (buf[i] !== firstByte) continue;
      if (!matchesBytesAt(buf, i, s.bytes)) continue;
      const set = hitsMap.get(s.id) ?? new Set<number>();
      if (set.size >= MAX_HITS_PER_SIGNATURE) break;
      set.add(baseOffset + i);
      if (!hitsMap.has(s.id)) hitsMap.set(s.id, set);
    }
  }
}

export async function scanBinarySignatures(
  reader: BinaryChunkReader,
  totalBytes: number,
  specs: readonly BinarySignatureSpec[] = BINARY_SIGNATURES,
): Promise<DetectedSignature[]> {
  if (totalBytes <= 0) return [];
  const hitsMap = new Map<string, Set<number>>();

  if (totalBytes <= FULL_SCAN_MAX_BYTES) {
    let offset = 0;
    while (offset < totalBytes) {
      const readLen = Math.min(SCAN_CHUNK_BYTES + SCAN_OVERLAP_BYTES, totalBytes - offset);
      const chunk = await reader.read(offset, readLen);
      if (chunk.length === 0) break;
      scanChunk(chunk, offset, specs, hitsMap);
      if (offset + chunk.length >= totalBytes) break;
      offset += SCAN_CHUNK_BYTES;
    }
  } else {
    const headChunk = await reader.read(0, EDGE_SCAN_BYTES);
    if (headChunk.length > 0) {
      scanChunk(headChunk, 0, specs, hitsMap);
    }
    const tailOffset = Math.max(0, totalBytes - EDGE_SCAN_BYTES);
    if (tailOffset > 0) {
      const tailChunk = await reader.read(tailOffset, totalBytes - tailOffset);
      if (tailChunk.length > 0) {
        scanChunk(tailChunk, tailOffset, specs, hitsMap);
      }
    }
  }

  const detected: DetectedSignature[] = [];
  for (const s of specs) {
    const set = hitsMap.get(s.id);
    if (!set || set.size === 0) continue;
    detected.push({
      spec: s,
      offsets: [...set].sort((a, b) => a - b),
    });
  }
  return detected;
}

export function filterSignatures(
  specs: readonly BinarySignatureSpec[],
  query: string,
  category: BinarySignatureCategory | "all",
): BinarySignatureSpec[] {
  const normalized = query.trim().toLowerCase();
  const compactQuery = normalized.replace(/\s+/g, "");
  return specs.filter((s) => {
    if (category !== "all" && s.category !== category) return false;
    if (!normalized) return true;
    const hexCompact = s.hexLabel.toLowerCase().replace(/\s+/g, "");
    return (
      s.name.toLowerCase().includes(normalized)
      || s.description.toLowerCase().includes(normalized)
      || s.hexLabel.toLowerCase().includes(normalized)
      || hexCompact.includes(compactQuery)
    );
  });
}
