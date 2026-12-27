// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  groupFileNameResults,
  groupResults,
  highlightedPreview,
  searchResultGoto,
  sectionSearchResults,
  sortResults,
} from "./search-results";
import type { WorkspaceSearchResult } from "../api";

const hit = (
  rel_path: string,
  line: number,
  is_filename = false,
  score = 0
): WorkspaceSearchResult => ({
  rel_path,
  line,
  col: 0,
  preview: rel_path,
  highlights: [],
  is_filename,
  score,
});

const render = (preview: string, highlights: [number, number][]) => {
  const host = document.createElement("div");
  host.appendChild(highlightedPreview(preview, highlights));
  return host;
};

describe("Feature: groupResults", () => {
  // Given: a.rsにfilename/body一致、b.txtに一致
  // When: `groupResults`を呼ぶ
  // Then: a.rsを一致2件の見出し、b.txtを1件の見出しに集約
  it("Scenario: 同じファイルの一致を1つの見出しへまとめる", () => {
    const groups = groupResults([
      hit("core/src/a.rs", 0, true),
      hit("core/src/a.rs", 3),
      hit("b.txt", 7),
    ]);

    expect(groups.map((group) => [group.fileName, group.dirPath, group.matches.length])).toEqual([
      ["a.rs", "core/src", 2],
      ["b.txt", "", 1],
    ]);
  });

  // Given: 結果順がa,b,a
  // When: `groupResults`を呼ぶ
  // Then: relPathを`a.txt,b.txt,a.txt`の別groupとして保持
  it("Scenario: パスが飛び飛びなら別の見出しにする (backend の並び順を信用しない)", () => {
    const groups = groupResults([hit("a.txt", 0), hit("b.txt", 0), hit("a.txt", 5)]);
    expect(groups.map((group) => group.relPath)).toEqual(["a.txt", "b.txt", "a.txt"]);
  });
});

describe("Feature: searchResultGoto", () => {
  // Given: body一致memo.md行4とfilename一致
  // When: `searchResultGoto`を呼ぶ
  // Then: bodyは`{line:4,col:0}`、filenameはundefined
  it("Scenario: 本文一致だけを本文位置へ変換し、ファイル名一致は飛ばさない", () => {
    expect(searchResultGoto(hit("memo.md", 4))).toEqual({ line: 4, col: 0 });
    expect(searchResultGoto(hit("memo.md", 0, true))).toBeUndefined();
  });
});

describe("Feature: sortResults", () => {
  // 走査順で届く結果 (途中経過も確定結果も) を、見せる順に直せること
  // Given: a/z.txtにfilename行0とbody行1/5、b.txt行0
  // When: path順でsort
  // Then: a/z.txt filename→行1→行5→b.txt
  it("Scenario: パス順・同じファイル内はファイル名一致を先に、以降は行順", () => {
    const sorted = sortResults(
      [hit("b.txt", 0), hit("a/z.txt", 5), hit("a/z.txt", 1), hit("a/z.txt", 0, true)],
      { search_file_names: true, search_contents: true }
    );
    expect(sorted.map((result) => [result.rel_path, result.line, result.is_filename])).toEqual([
      ["a/z.txt", 0, true],
      ["a/z.txt", 1, false],
      ["a/z.txt", 5, false],
      ["b.txt", 0, false],
    ]);
  });

  // Given: filename-only検索、scoreがb10/z90/a10
  // When: `sortResults`を呼ぶ
  // Then: `z.txt,a.txt,b.txt`の順
  it("Scenario: ファイル名だけを探しているときはスコア順 (同点はパス順)", () => {
    const sorted = sortResults(
      [hit("b.txt", 0, true, 10), hit("z.txt", 0, true, 90), hit("a.txt", 0, true, 10)],
      { search_file_names: true, search_contents: false }
    );
    expect(sorted.map((result) => result.rel_path)).toEqual(["z.txt", "a.txt", "b.txt"]);
  });
});

describe("Feature: highlightedPreview", () => {
  // Given: previewにneedleが2箇所
  // When: highlights範囲を渡して描画
  // Then: 2つのmarkがneedle、本文全体は保持
  it("Scenario: backend が返した範囲だけを mark で囲む", () => {
    const host = render("needle and needle", [[0, 6], [11, 6]]);
    expect([...host.querySelectorAll("mark")].map((el) => el.textContent)).toEqual(["needle", "needle"]);
    expect(host.textContent).toBe("needle and needle");
  });

  // Given: `sidebar.ts`の飛び飛び範囲を指定
  // When: highlight描画
  // Then: markが`s`,`b`,`.`
  it("Scenario: 飛び飛びの一致 (ファジー) もそのまま強調できる", () => {
    const host = render("sidebar.ts", [[0, 1], [4, 1], [7, 1]]);
    expect([...host.querySelectorAll("mark")].map((el) => el.textContent)).toEqual(["s", "b", "."]);
  });

  // Given: previewがサロゲートペアを含む
  // When: `[3,3]`をhighlight
  // Then: markが`のかん`、本文位置がずれない
  it("Scenario: サロゲートペアを跨いでも位置がずれない", () => {
    // 𠮷 は UTF-16 では2要素。素の slice(3,6) だと "家のか" になってしまう
    const host = render("𠮷野家のかんじ", [[3, 3]]);
    expect(host.querySelector("mark")?.textContent).toBe("のかん");
    expect(host.textContent).toBe("𠮷野家のかんじ");
  });

  // Given: previewが`plain text`、範囲空
  // When: highlight描画
  // Then: preview本文をそのまま表示
  it("Scenario: 範囲が空でも preview はそのまま出す", () => {
    expect(render("plain text", []).textContent).toBe("plain text");
  });

  // Given: `abc`に範囲外`[99,3]`を指定
  // When: highlight描画
  // Then: markなし、本文は`abc`
  it("Scenario: 範囲外を指す壊れた指定は無視する", () => {
    const host = render("abc", [[99, 3]]);
    expect(host.querySelectorAll("mark")).toHaveLength(0);
    expect(host.textContent).toBe("abc");
  });

  // Given: サロゲートペアを含まない日本語BMP文字列に2箇所の範囲を指定
  // When: highlight描画
  // Then: 指定された文字位置の2箇所だけがmarkで囲まれ全文が保持される
  it("Scenario: 日本語BMP文字列でも文字位置どおりに強調できる", () => {
    const host = render("検索対象と検索結果", [[0, 2], [5, 2]]);
    expect([...host.querySelectorAll("mark")].map((el) => el.textContent)).toEqual(["検索", "検索"]);
    expect(host.textContent).toBe("検索対象と検索結果");
  });
});

describe("Feature: ファイル名一致の最長共通フォルダグループ化とセクション分離", () => {
  // Feature: ファイル名一致の最長共通フォルダグループ化
  // Scenario: 最長共通フォルダで1階層にまとめ、単独ファイルはグループ化せず1行にする
  // Given: docs/spec/a.md, docs/spec/b.md, docs/notes/c.md, readme.md の4件がある
  // When: groupFileNameResults をパス順で呼ぶ
  // Then: docs/spec が2件のグループになり、docs/notes/c.md と readme.md は単独エントリになる
  it("Scenario: 最長共通フォルダで1階層にまとめ、単独ファイルは単独エントリにする", () => {
    const entries = groupFileNameResults(
      [
        hit("docs/spec/a.md", 0, true),
        hit("docs/spec/b.md", 0, true),
        hit("docs/notes/c.md", 0, true),
        hit("readme.md", 0, true),
      ],
      false,
    );
    expect(entries.map((entry) => (
      entry.kind === "group"
        ? { kind: "group", dirPath: entry.dirPath, paths: entry.matches.map((m) => m.rel_path) }
        : { kind: "single", relPath: entry.relPath }
    ))).toEqual([
      { kind: "single", relPath: "docs/notes/c.md" },
      { kind: "group", dirPath: "docs/spec", paths: ["docs/spec/a.md", "docs/spec/b.md"] },
      { kind: "single", relPath: "readme.md" },
    ]);
  });

  // Feature: ファイル名一致の最長共通フォルダグループ化
  // Scenario: 末端フォルダが1件ずつでも親フォルダを共有していれば親で1階層グループ化しサブグループは作らない
  // Given: docs/a/1.md と docs/b/2.md がある
  // When: groupFileNameResults を呼ぶ
  // Then: docs の1階層グループに2件がまとまる
  it("Scenario: 共通の親フォルダで1階層グループ化しサブグループを作らない", () => {
    const entries = groupFileNameResults(
      [hit("docs/a/1.md", 0, true), hit("docs/b/2.md", 0, true)],
      false,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "group", dirPath: "docs" });
    if (entries[0].kind === "group") {
      expect(entries[0].matches.map((m) => m.rel_path)).toEqual(["docs/a/1.md", "docs/b/2.md"]);
    }
  });

  // Feature: ファイル名一致のスコア順並び替え
  // Scenario: ファイル名のみ検索時はグループ内の最高スコア降順で並ぶ
  // Given: a/1.md(10), a/2.md(20), z/1.md(90), z/2.md(30), top.md(50)
  // When: groupFileNameResults を scoreOrder=true で呼ぶ
  // Then: z(90) → top.md(50) → a(20) の順に並ぶ
  it("Scenario: ファイル名のみ検索時はグループ内最高スコア降順で並ぶ", () => {
    const entries = groupFileNameResults(
      [
        hit("a/1.md", 0, true, 10),
        hit("a/2.md", 0, true, 20),
        hit("z/1.md", 0, true, 90),
        hit("z/2.md", 0, true, 30),
        hit("top.md", 0, true, 50),
      ],
      true,
    );
    expect(entries.map((entry) => (entry.kind === "group" ? entry.dirPath : entry.relPath))).toEqual([
      "z",
      "top.md",
      "a",
    ]);
  });

  // Feature: ファイル名一致と文章内一致のセクション分離
  // Scenario: 同じファイルにファイル名一致と文章内一致がある場合、別セクションへ分離しつつユニークファイル数を維持する
  // Given: src/app.ts にファイル名一致と本文一致、src/util.ts に本文一致がある
  // When: sectionSearchResults を呼ぶ
  // Then: fileNameEntries に1件、contentGroups に2ファイル分が入り、uniqueFileCount は2になる
  it("Scenario: ファイル名一致と文章内一致を分離して集計する", () => {
    const sectioned = sectionSearchResults(
      [
        hit("src/app.ts", 0, true),
        hit("src/app.ts", 10, false),
        hit("src/util.ts", 3, false),
      ],
      { search_file_names: true, search_contents: true },
    );
    expect(sectioned.fileNameCount).toBe(1);
    expect(sectioned.contentMatchCount).toBe(2);
    expect(sectioned.uniqueFileCount).toBe(2);
    expect(sectioned.contentGroups.map((g) => g.relPath)).toEqual(["src/app.ts", "src/util.ts"]);
  });
});
