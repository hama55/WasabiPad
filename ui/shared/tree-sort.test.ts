import { describe, expect, it } from "vitest";
import {
  DEFAULT_TREE_SORT,
  compareNaturalNamesWithTieBreak,
  isTreeSortState,
  naturalNameCompare,
  nextTreeSort,
  normalizeTreeSortForColumns,
  sizeBarPercent,
  sortTreeRows,
  type SortableTreeRow,
  type TreeSortMetadata,
} from "./tree-sort";

describe("sizeBarPercent", () => {
  // Feature: サイズバーの対数 min-max 正規化
  // Scenario: フォルダ内の全ファイルが 0 B のときは 0% になる
  // Given: minSize=0, maxSize=0
  // When: size=0 のサイズバー幅を計算する
  // Then: 0 を返す
  it("Scenario: 全ファイルが 0 B のときは 0% を返す", () => {
    expect(sizeBarPercent(0, 0, 0)).toBe(0);
  });

  // Feature: サイズバーの対数 min-max 正規化
  // Scenario: 1 B 以上で同サイズまたは 1 件のみのときは 50% になる
  // Given: minSize=11264, maxSize=11264
  // When: size=11264 のサイズバー幅を計算する
  // Then: 50 を返す
  it("Scenario: 1 B 以上で minSize === maxSize のときは 50% を返す", () => {
    expect(sizeBarPercent(1, 1, 1)).toBe(50);
    expect(sizeBarPercent(11264, 11264, 11264)).toBe(50);
  });

  // Feature: サイズバーの対数 min-max 正規化
  // Scenario: 最小値は 0%、最大値は 100%、中間は対数スケールで補間される
  // Given: 最小 11 KB、最大 2 MB および [1, 10, 100]
  // When: 各サイズのサイズバー幅を計算する
  // Then: 最小は 0%、最大は 100%、10 は [1, 10, 100] で約 43% になる
  it("Scenario: 最小は 0%、最大は 100%、中間は対数 min-max になる", () => {
    const min = 11 * 1024;
    const max = 2 * 1024 * 1024;
    expect(sizeBarPercent(min, min, max)).toBe(0);
    expect(sizeBarPercent(max, min, max)).toBe(100);
    expect(Math.round(sizeBarPercent(1, 1, 100))).toBe(0);
    expect(Math.round(sizeBarPercent(10, 1, 100))).toBe(43);
    expect(Math.round(sizeBarPercent(100, 1, 100))).toBe(100);
  });
});

describe("naturalNameCompare", () => {
  // Feature: Rust 互換の自然順名前比較
  // Scenario: 数字列は数値として比較し、同値時は桁数・大文字小文字で決定的に並べる
  // Given: memo2, memo02, memo10, Memo2
  // When: compareNaturalNamesWithTieBreak で並べる
  // Then: Memo2 < memo2 < memo02 < memo10 になる
  it("Scenario: 数字列・ゼロ埋め・大文字小文字タイブレークを Rust と同様に比較する", () => {
    expect(naturalNameCompare("memo2", "memo10")).toBeLessThan(0);
    expect(naturalNameCompare("memo2", "memo02")).toBeLessThan(0);
    expect(naturalNameCompare("Memo2", "memo2")).toBe(0);
    const sorted = ["memo10", "memo02", "memo2", "Memo2"].sort(compareNaturalNamesWithTieBreak);
    expect(sorted).toEqual(["Memo2", "memo2", "memo02", "memo10"]);
  });
});

describe("TreeSortState helpers", () => {
  // Feature: ファイルツリー見出し行のソート切替
  // Scenario: 同列クリックで昇降反転し、別列初回は名前=昇順・更新日時/サイズ=降順になる
  // Given: 既定のソート状態（名前昇順）
  // When: 各列見出しをクリックする
  // Then: 仕様通りの方向へ切り替わる
  it("Scenario: 列見出しクリックの方向遷移規則に従う", () => {
    expect(nextTreeSort(DEFAULT_TREE_SORT, "name")).toEqual({ column: "name", direction: "desc" });
    expect(nextTreeSort({ column: "name", direction: "desc" }, "name")).toEqual({ column: "name", direction: "asc" });
    expect(nextTreeSort(DEFAULT_TREE_SORT, "modified")).toEqual({ column: "modified", direction: "desc" });
    expect(nextTreeSort({ column: "modified", direction: "desc" }, "modified")).toEqual({ column: "modified", direction: "asc" });
    expect(nextTreeSort(DEFAULT_TREE_SORT, "size")).toEqual({ column: "size", direction: "desc" });
    expect(nextTreeSort({ column: "size", direction: "desc" }, "name")).toEqual({ column: "name", direction: "asc" });
  });

  // Feature: 非表示列のソート自動解除
  // Scenario: ソート中の列が非表示になったときは名前昇順へ戻す
  // Given: 更新日時降順・サイズ昇順のソート状態
  // When: 対応する列表示フラグを false にして正規化する
  // Then: 名前昇順へ戻る
  it("Scenario: 非表示列でソート中なら名前昇順へ戻す", () => {
    expect(normalizeTreeSortForColumns({ column: "modified", direction: "desc" }, false, true)).toEqual(DEFAULT_TREE_SORT);
    expect(normalizeTreeSortForColumns({ column: "size", direction: "asc" }, true, false)).toEqual(DEFAULT_TREE_SORT);
    expect(normalizeTreeSortForColumns({ column: "size", direction: "asc" }, false, true)).toEqual({ column: "size", direction: "asc" });
    expect(normalizeTreeSortForColumns({ column: "name", direction: "desc" }, false, false)).toEqual({ column: "name", direction: "desc" });
  });

  // Feature: 保存済みソート状態の妥当性検証
  // Scenario: 有効な column/direction の組だけを受け入れる
  // Given: 有効値と不正値
  // When: isTreeSortState で検証する
  // Then: 有効値のみ true になる
  it("Scenario: 正当な TreeSortState のみ true を返す", () => {
    expect(isTreeSortState({ column: "name", direction: "asc" })).toBe(true);
    expect(isTreeSortState({ column: "modified", direction: "desc" })).toBe(true);
    expect(isTreeSortState({ column: "size", direction: "asc" })).toBe(true);
    expect(isTreeSortState({ column: "invalid", direction: "asc" })).toBe(false);
    expect(isTreeSortState({ column: "name", direction: "up" })).toBe(false);
    expect(isTreeSortState(null)).toBe(false);
  });
});

describe("sortTreeRows", () => {
  const row = (
    label: string,
    kind: SortableTreeRow["kind"],
    depth = 0,
    relPath = label,
    isLink = false,
  ): SortableTreeRow => ({ label, kind, depth, relPath, isLink });

  // Feature: ファイルツリーの並び替え規則
  // Scenario: フォルダは常に先頭固定で、名前・更新日時時はフォルダ内もソート、サイズ時はフォルダ名前昇順維持
  // Given: フォルダ2件とファイル3件、各メタデータ
  // When: 名前降順・更新日時降順・サイズ降順でソートする
  // Then: 各基準の並び順規則を満たす
  it("Scenario: フォルダ先頭固定と列ごとのフォルダ並び規則を守る", () => {
    const rows = [
      row("dirA", "dir"),
      row("dirB", "dir"),
      row("file1.txt", "file"),
      row("file2.txt", "file"),
    ];
    const meta = new Map<string, TreeSortMetadata>([
      ["dirA", { size: 0, modified: 100 }],
      ["dirB", { size: 0, modified: 300 }],
      ["file1.txt", { size: 500, modified: 200 }],
      ["file2.txt", { size: 100, modified: 400 }],
    ]);

    expect(sortTreeRows(rows, { column: "name", direction: "desc" }, meta).map((r) => r.label)).toEqual([
      "dirB",
      "dirA",
      "file2.txt",
      "file1.txt",
    ]);
    expect(sortTreeRows(rows, { column: "modified", direction: "desc" }, meta).map((r) => r.label)).toEqual([
      "dirB",
      "dirA",
      "file2.txt",
      "file1.txt",
    ]);
    expect(sortTreeRows(rows, { column: "size", direction: "desc" }, meta).map((r) => r.label)).toEqual([
      "dirA",
      "dirB",
      "file1.txt",
      "file2.txt",
    ]);
  });

  // Feature: ファイルツリーの並び替え規則
  // Scenario: 値なし行は昇降順にかかわらず末尾に置き、同値は名前自然順昇順で並べる
  // Given: 通常ファイル、同サイズファイル、リンク項目、取得不可、未取得行
  // When: サイズ昇順・降順でソートする
  // Then: 値なし行は常に末尾、同値は名前昇順になる
  it("Scenario: 値なし行は昇降順とも末尾、同値は名前自然順昇順になる", () => {
    const rows = [
      row("missing.txt", "file"),
      row("b.txt", "file"),
      row("a.txt", "file"),
      row("link.lnk", "file", 0, "link.lnk", true),
      row("err.txt", "file"),
      row("big.txt", "file"),
    ];
    const meta = new Map<string, TreeSortMetadata>([
      ["b.txt", { size: 100, modified: 10 }],
      ["a.txt", { size: 100, modified: 10 }],
      ["link.lnk", { size: 0, modified: null, is_link: true }],
      ["err.txt", { size: 0, modified: null, incomplete: true }],
      ["big.txt", { size: 500, modified: 20 }],
    ]);

    expect(sortTreeRows(rows, { column: "size", direction: "asc" }, meta).map((r) => r.label)).toEqual([
      "a.txt",
      "b.txt",
      "big.txt",
      "err.txt",
      "link.lnk",
      "missing.txt",
    ]);
    expect(sortTreeRows(rows, { column: "size", direction: "desc" }, meta).map((r) => r.label)).toEqual([
      "big.txt",
      "a.txt",
      "b.txt",
      "err.txt",
      "link.lnk",
      "missing.txt",
    ]);
  });

  // Feature: 展開済みサブツリーとアーカイブ仮想項目の維持
  // Scenario: 同一階層ごとにソートしつつ、展開済みアーカイブの仮想項目は並び替えず親へ追従する
  // Given: 展開済みフォルダと展開済みアーカイブを含む階層行
  // When: サイズ降順でソートする
  // Then: フォルダ内もサイズ降順になり、アーカイブ内仮想項目は元の順序のまま親アーカイブ直下に留まる
  it("Scenario: 同一階層ごとにソートし、アーカイブ仮想項目は元の順序のまま親へ追従する", () => {
    const rows = [
      row("sub", "dir", 0, "sub"),
      row("small.txt", "file", 1, "sub/small.txt"),
      row("large.txt", "file", 1, "sub/large.txt"),
      row("book.zip", "archive", 0, "book.zip"),
      row("z-entry.txt", "archiveEntry", 1, "book.zip::z-entry.txt"),
      row("a-entry.txt", "archiveEntry", 1, "book.zip::a-entry.txt"),
      row("root.txt", "file", 0, "root.txt"),
    ];
    const meta = new Map<string, TreeSortMetadata>([
      ["sub/small.txt", { size: 10, modified: 1 }],
      ["sub/large.txt", { size: 900, modified: 2 }],
      ["book.zip", { size: 500, modified: 3 }],
      ["root.txt", { size: 50, modified: 4 }],
    ]);

    expect(sortTreeRows(rows, { column: "size", direction: "desc" }, meta).map((r) => r.relPath)).toEqual([
      "sub",
      "sub/large.txt",
      "sub/small.txt",
      "book.zip",
      "book.zip::z-entry.txt",
      "book.zip::a-entry.txt",
      "root.txt",
    ]);
  });

  // Feature: 部分スライスのソート
  // Scenario: depth > 0 の子行スライスだけを渡しても正しくソートできる
  // Given: depth=1 の子ファイル配列
  // When: sortTreeRows を呼ぶ
  // Then: 兄弟同士が正しくソートされる
  it("Scenario: depth > 0 の子行スライスもソートできる", () => {
    const rows = [
      row("a.txt", "file", 1, "sub/a.txt"),
      row("b.txt", "file", 1, "sub/b.txt"),
    ];
    const meta = new Map<string, TreeSortMetadata>([
      ["sub/a.txt", { size: 10, modified: 1 }],
      ["sub/b.txt", { size: 500, modified: 2 }],
    ]);
    expect(sortTreeRows(rows, { column: "size", direction: "desc" }, meta).map((r) => r.label)).toEqual([
      "b.txt",
      "a.txt",
    ]);
  });
});
