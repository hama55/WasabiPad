import { describe, expect, it } from "vitest";
import type { DocumentSession } from "../document/session";
import {
  AUTO_PREVIEW_TEXT_MAX_BYTES,
  BLOCKING_LOADING_FORMATS,
  INLINE_SEARCHABLE_FORMATS,
  REUSABLE_TOGGLE_FORMATS,
  isAutoPreviewUnsupported,
  resolvePreviewSource,
} from "./preview-format-rules";

function session(overrides: Partial<DocumentSession> = {}): DocumentSession {
  return {
    displayPath: "C:\\work\\memo.md",
    savePath: "C:\\work\\memo.md",
    folderRoot: null,
    selectedRelPath: null,
    archivePath: null,
    archiveEntry: null,
    effectiveExtension: null,
    dirty: false,
    readOnly: false,
    isBinary: false,
    isHuge: false,
    byteLen: 128,
    lineCount: 1,
    encoding: "utf8",
    eol: "lf",
    modifiedAt: null,
    kind: "file",
    ...overrides,
  } as DocumentSession;
}

describe("Feature: preview-format-rules", () => {
  // Feature: 自動プレビュー対象外判定
  // Scenario: 10 MiB超または巨大テキスト文書とアーカイブ内動画を自動プレビュー対象外とする
  // Given: 10 MiB超のMarkdown文書、巨大フラグ付きのHTML文書、アーカイブ内の動画エントリ、通常サイズのCSV文書
  // When: isAutoPreviewUnsupported を呼ぶ
  // Then: 10 MiB超・巨大・アーカイブ内動画は true、通常CSVは false を返す
  it("Scenario: 10 MiB超・巨大テキストとアーカイブ内動画を自動プレビュー対象外にする", () => {
    expect(isAutoPreviewUnsupported("markdown", session({ byteLen: AUTO_PREVIEW_TEXT_MAX_BYTES + 1 }))).toBe(true);
    expect(isAutoPreviewUnsupported("html", session({ isHuge: true }))).toBe(true);
    expect(isAutoPreviewUnsupported("video", session({ archivePath: "C:\\work\\a.zip", archiveEntry: "clip.mp4" }))).toBe(true);
    expect(isAutoPreviewUnsupported("csv", session({ byteLen: AUTO_PREVIEW_TEXT_MAX_BYTES }))).toBe(false);
    expect(isAutoPreviewUnsupported("video", session({ displayPath: "C:\\work\\clip.mp4", savePath: "C:\\work\\clip.mp4" }))).toBe(false);
  });

  // Feature: プレビューソース解決の一元化
  // Scenario: git / binaryメモリ / diffフォルダドラフト / アーカイブ内ファイルのソース情報を正しく算出する
  // Given: 各形式に対応する DocumentSession とパス・有効拡張子
  // When: resolvePreviewSource を呼ぶ
  // Then: git は対象パスをそのまま使いメタを落とし、未保存binaryはbinaryMemory=trueかつsourcePath=null、アーカイブ内ファイルはアーカイブ情報を保持する
  it("Scenario: 各プレビュー形式に応じたソースパスとアーカイブ情報を解決する", () => {
    expect(resolvePreviewSource("git", session(), "C:\\repo\\.git", "txt")).toEqual({
      sourcePath: "C:\\repo\\.git",
      archivePath: null,
      archiveEntry: null,
      effectiveExtension: null,
      binaryMemory: false,
    });

    expect(resolvePreviewSource("binary", session({ dirty: true }), "C:\\work\\a.bin", "bin")).toEqual({
      sourcePath: null,
      archivePath: null,
      archiveEntry: null,
      effectiveExtension: null,
      binaryMemory: true,
    });

    expect(
      resolvePreviewSource(
        "diff",
        session({ displayPath: "C:\\work", savePath: null, folderRoot: "C:\\work" }),
        "C:\\work",
        null,
      ),
    ).toEqual({
      sourcePath: null,
      archivePath: null,
      archiveEntry: null,
      effectiveExtension: null,
      binaryMemory: false,
    });

    expect(
      resolvePreviewSource(
        "markdown",
        session({
          displayPath: "C:\\work\\pack.zip::docs/readme.md",
          savePath: null,
          archivePath: "C:\\work\\pack.zip",
          archiveEntry: "docs/readme.md",
        }),
        "C:\\work\\pack.zip::docs/readme.md",
        "md",
      ),
    ).toEqual({
      sourcePath: null,
      archivePath: "C:\\work\\pack.zip",
      archiveEntry: "docs/readme.md",
      effectiveExtension: "md",
      binaryMemory: false,
    });
  });

  // Feature: プレビュー形式分類セット
  // Scenario: 形式ごとの機能分類セットが期待通りのメンバーを持つ
  // Given: REUSABLE_TOGGLE_FORMATS / BLOCKING_LOADING_FORMATS / INLINE_SEARCHABLE_FORMATS
  // When: 各セットの包含関係を確認する
  // Then: 規定のフォーマット集合と一致する
  it("Scenario: 形式分類セットが規定のフォーマットを含む", () => {
    expect([...REUSABLE_TOGGLE_FORMATS].sort()).toEqual(["binary", "csv", "html", "markdown"]);
    expect([...BLOCKING_LOADING_FORMATS].sort()).toEqual(["git", "video"]);
    expect([...INLINE_SEARCHABLE_FORMATS].sort()).toEqual(["binary", "office"]);
  });
});
