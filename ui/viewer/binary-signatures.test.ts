import { describe, expect, it } from "vitest";
import {
  BINARY_SIGNATURES,
  EDGE_SCAN_BYTES,
  FULL_SCAN_MAX_BYTES,
  filterSignatures,
  scanBinarySignatures,
} from "./binary-signatures";

function memoryReader(bytes: Uint8Array) {
  return {
    async read(offset: number, length: number): Promise<Uint8Array> {
      if (offset >= bytes.length || length <= 0) return new Uint8Array(0);
      return bytes.subarray(offset, Math.min(bytes.length, offset + length));
    },
  };
}

describe("Feature: バイナリシグネチャ検出とリファレンス", () => {
  // Feature: UTF-8 BOM の検出
  // Scenario: 先頭が EF BB BF のデータから UTF-8 BOM を検出する
  // Given: 先頭に EF BB BF を持つバイト列がある
  // When: scanBinarySignatures でスキャンする
  // Then: UTF-8 BOM (EF BB BF) がオフセット 0 で検出される
  it("Scenario: UTF-8 BOM (EF BB BF) を先頭オフセット 0 で検出する", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x48, 0x65, 0x6c, 0x6c, 0x6f]);
    const detected = await scanBinarySignatures(memoryReader(bytes), bytes.length);
    const bom = detected.find((d) => d.spec.id === "utf8-bom");
    expect(bom).toBeDefined();
    expect(bom!.spec.hexLabel).toBe("EF BB BF");
    expect(bom!.offsets).toEqual([0]);
  });

  // Feature: ファイル途中のチャンク・フッター検出
  // Scenario: PNG の先頭シグネチャだけでなくファイル内の IHDR と末尾の IEND も検出する
  // Given: PNG ヘッダ、IHDR、IEND を含むバイト列がある
  // When: scanBinarySignatures でスキャンする
  // Then: png-header(0), png-ihdr(12), png-iend(24) がそれぞれ正しいオフセットで検出される
  it("Scenario: 先頭ヘッダだけでなくファイル内のチャンクや終端マーカーも検出する", async () => {
    const bytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // 0: PNG header
      0x00, 0x00, 0x00, 0x0d,                         // 8: length
      0x49, 0x48, 0x44, 0x52,                         // 12: IHDR
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, // 16: dummy
      0x49, 0x45, 0x4e, 0x44,                         // 24: IEND
    ]);
    const detected = await scanBinarySignatures(memoryReader(bytes), bytes.length);
    expect(detected.find((d) => d.spec.id === "png-header")?.offsets).toEqual([0]);
    expect(detected.find((d) => d.spec.id === "png-ihdr")?.offsets).toEqual([12]);
    expect(detected.find((d) => d.spec.id === "png-iend")?.offsets).toEqual([24]);
  });

  // Feature: 先頭限定シグネチャの誤爆防止
  // Scenario: 先頭限定シグネチャ (MZ など) はオフセット 0 以外に出現しても自動検出しない
  // Given: オフセット 4 に "MZ" (4D 5A) を含むバイト列がある
  // When: scanBinarySignatures でスキャンする
  // Then: pe-mz は検出されない
  it("Scenario: 先頭限定シグネチャはオフセット 0 以外では誤検出しない", async () => {
    const bytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x4d, 0x5a, 0x90, 0x00]);
    const detected = await scanBinarySignatures(memoryReader(bytes), bytes.length);
    expect(detected.find((d) => d.spec.id === "pe-mz")).toBeUndefined();
  });

  // Feature: 大容量ファイルの先頭・末尾限定スキャン
  // Scenario: 10MB超のファイルでは先頭64KBと末尾64KBのみ読み込んでスキャンする
  // Given: 総サイズ 12MB の仮想ソース（先頭に PDF ヘッダ、末尾に %%EOF）
  // When: scanBinarySignatures でスキャンする
  // Then: 中間領域を読まずに先頭と末尾のシグネチャを検出する
  it("Scenario: 10MB超のファイルは先頭64KBと末尾64KBのみスキャンする", async () => {
    expect(FULL_SCAN_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(EDGE_SCAN_BYTES).toBe(64 * 1024);
    const totalBytes = 12 * 1024 * 1024;
    const readOffsets: number[] = [];
    const reader = {
      async read(offset: number, length: number): Promise<Uint8Array> {
        readOffsets.push(offset);
        const buf = new Uint8Array(Math.min(length, totalBytes - offset));
        if (offset === 0) {
          buf.set([0x25, 0x50, 0x44, 0x46, 0x2d], 0); // %PDF-
        }
        const eofOffset = totalBytes - 5;
        if (offset <= eofOffset && offset + buf.length >= totalBytes) {
          buf.set([0x25, 0x25, 0x45, 0x4f, 0x46], eofOffset - offset); // %%EOF
        }
        return buf;
      },
    };
    const detected = await scanBinarySignatures(reader, totalBytes);
    expect(readOffsets).toEqual([0, totalBytes - EDGE_SCAN_BYTES]);
    expect(detected.find((d) => d.spec.id === "pdf-header")?.offsets).toEqual([0]);
    expect(detected.find((d) => d.spec.id === "pdf-eof")?.offsets).toEqual([totalBytes - 5]);
  });

  // Feature: リファレンス一覧の検索・カテゴリ絞り込み
  // Scenario: キーワードとカテゴリで収録シグネチャを絞り込める
  // Given: 4カテゴリの標準シグネチャ一覧がある
  // When: "EF BB" やカテゴリ "bom" で絞り込む
  // Then: 一致するシグネチャのみ返る
  it("Scenario: キーワードとカテゴリでリファレンス一覧を絞り込める", () => {
    expect(BINARY_SIGNATURES.length).toBeGreaterThanOrEqual(24);
    const bomOnly = filterSignatures(BINARY_SIGNATURES, "", "bom");
    expect(bomOnly.every((s) => s.category === "bom")).toBe(true);
    const byHex = filterSignatures(BINARY_SIGNATURES, "ef bb", "all");
    expect(byHex.map((s) => s.id)).toContain("utf8-bom");
  });
});
