import { describe, expect, it } from "vitest";
import {
  archiveEntryPath,
  archiveRelOf,
  classificationPathForSource,
  isArchiveEntryPath,
  isArchiveEntryUnder,
  splitArchiveEntryPath,
} from "./archive-path";

describe("Feature: archive path codec", () => {
  // Given: `sub/data.7z::dir/a.txt`
  // When: `splitArchiveEntryPath`と`archiveRelOf`を呼ぶ
  // Then: `{archiveRelPath:"sub/data.7z",entryName:"dir/a.txt"}`と`"sub/data.7z"`
  it("Scenario: splits a folder-relative archive entry", () => {
    expect(splitArchiveEntryPath("sub/data.7z::dir/a.txt")).toEqual({
      archiveRelPath: "sub/data.7z",
      entryName: "dir/a.txt",
    });
    expect(archiveRelOf("sub/data.7z::dir/a.txt")).toBe("sub/data.7z");
  });

  // Given: archive相対パスが空または`data.zip`、entryが`sheet1`
  // When: `archiveEntryPath`と`isArchiveEntryPath`を呼ぶ
  // Then: `"sheet1"`、`"data.zip::sheet1"`、判定false、true
  it("Scenario: keeps direct archive entries as plain entry names", () => {
    expect(archiveEntryPath("", "sheet1")).toBe("sheet1");
    expect(archiveEntryPath("data.zip", "sheet1")).toBe("data.zip::sheet1");
    expect(isArchiveEntryPath("sheet1")).toBe(false);
    expect(isArchiveEntryPath("data.zip::sheet1")).toBe(true);
  });

  // Given: `data.zip::sheet1`、`data.zip.bak::sheet1`、`plain.txt`
  // When: `isArchiveEntryUnder`と`archiveRelOf`を呼ぶ
  // Then: true、false、空文字
  it("Scenario: does not confuse a similar archive path with a child entry", () => {
    expect(isArchiveEntryUnder("data.zip::sheet1", "data.zip")).toBe(true);
    expect(isArchiveEntryUnder("data.zip.bak::sheet1", "data.zip")).toBe(false);
    expect(archiveRelOf("plain.txt")).toBe("");
  });

  // Feature: 分類用パス解決 SSoT
  // Scenario: 書庫内エントリと未保存ビューアで有効拡張子と書庫判定を正しく扱う
  // Given: 通常ファイル・アーカイブ内エントリ・未保存(null)パスと有効拡張子
  // When: classificationPathForSource を呼ぶ
  // Then: アーカイブ内エントリでは書庫拡張子を付加せず、通常拡張子や未保存フォールバックは正しく付加する
  it("Scenario: resolves classification paths consistently for archive entries and unsaved sources", () => {
    expect(classificationPathForSource("note.bin", false, "md")).toBe("note.bin.md");
    expect(classificationPathForSource("archive.bin::memo.bin", true, "zip")).toBe("archive.bin::memo.bin");
    expect(classificationPathForSource("archive.bin::memo.bin", true, "md")).toBe("archive.bin::memo.bin.md");
    expect(classificationPathForSource(null, false, "md", "source")).toBe("source.md");
    expect(classificationPathForSource(null, false, "md")).toBeNull();
  });
});
