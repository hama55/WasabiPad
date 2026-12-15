import { describe, expect, it } from "vitest";
import { planLinePrefixEdit, selectedMultiLineRange } from "./line-prefix";

describe("Feature: 行頭の一括編集", () => {
  // Feature: 複数行選択の判定
  // Scenario: 2行以上にまたがる通常選択のみ対象範囲として返す
  // Given: 単一行選択、2行選択、行末改行を含む1行選択、行末改行を含む2行選択
  // When: selectedMultiLineRangeで対象行範囲を求める
  // Then: 実質2行以上の選択だけ範囲を返し、末尾col=0の次行は含めない
  it("Scenario: 2行以上にまたがる通常選択のみ対象範囲として返す", () => {
    expect(selectedMultiLineRange({ line: 0, col: 0 }, { line: 0, col: 5 })).toBeNull();
    expect(selectedMultiLineRange({ line: 0, col: 0 }, { line: 1, col: 0 })).toBeNull();
    expect(selectedMultiLineRange({ line: 0, col: 0 }, { line: 1, col: 3 })).toEqual({ first: 0, last: 1 });
    expect(selectedMultiLineRange({ line: 2, col: 0 }, { line: 0, col: 0 })).toEqual({ first: 0, last: 1 });
  });

  // Feature: 連番の一括付与
  // Scenario: 空行をスキップし字下げを維持して連番を付与する
  // Given: インデント付き行と空行を含む4行を選択している
  // When: 連番付与（number）を計画する
  // Then: 空行を飛ばして1. / 2. / 3. が各行のテキスト開始位置へ挿入される
  it("Scenario: 空行をスキップし字下げを維持して連番を付与する", () => {
    const plan = planLinePrefixEdit(
      { line: 0, col: 0 },
      { line: 3, col: 4 },
      ["alpha", "", "  beta", "\tgamma"],
      { first: 0, last: 3 },
      "number",
    );
    expect(plan).not.toBeNull();
    expect(plan!.edits).toEqual([
      { start: { line: 0, col: 0 }, end: { line: 0, col: 0 }, text: "1. " },
      { start: { line: 2, col: 2 }, end: { line: 2, col: 2 }, text: "2. " },
      { start: { line: 3, col: 1 }, end: { line: 3, col: 1 }, text: "3. " },
    ]);
    expect(plan!.nextAnchor).toEqual({ line: 0, col: 0 });
    expect(plan!.nextCaret).toEqual({ line: 3, col: 7 });
  });

  // Feature: 箇条書き記号の一括付与
  // Scenario: ハイフンと中黒を各行のテキスト開始位置へ付与する
  // Given: インデント付き行と空行を含む3行を選択している
  // When: dash と bullet をそれぞれ計画する
  // Then: 空行を除いた各行のインデント直後へ `- ` または `・` が挿入される
  it("Scenario: ハイフンと中黒を各行のテキスト開始位置へ付与する", () => {
    const dashPlan = planLinePrefixEdit(
      { line: 0, col: 0 },
      { line: 2, col: 3 },
      ["one", "   ", "  two"],
      { first: 0, last: 2 },
      "dash",
    );
    expect(dashPlan!.edits).toEqual([
      { start: { line: 0, col: 0 }, end: { line: 0, col: 0 }, text: "- " },
      { start: { line: 2, col: 2 }, end: { line: 2, col: 2 }, text: "- " },
    ]);

    const bulletPlan = planLinePrefixEdit(
      { line: 0, col: 0 },
      { line: 2, col: 3 },
      ["one", "   ", "  two"],
      { first: 0, last: 2 },
      "bullet",
    );
    expect(bulletPlan!.edits).toEqual([
      { start: { line: 0, col: 0 }, end: { line: 0, col: 0 }, text: "・" },
      { start: { line: 2, col: 2 }, end: { line: 2, col: 2 }, text: "・" },
    ]);
  });

  // Feature: 先頭の連番・記号の一括削除
  // Scenario: 連番・ハイフン・アスタリスク・プラス・中黒をインデント維持で1段階削除する
  // Given: 各種連番・箇条書き記号が先頭に付いた複数行と記号なしの行を選択している
  // When: 削除（remove）を計画する
  // Then: インデントは残したまま先頭トークンだけが削除され、対象外の行は変更されない
  it("Scenario: 各種連番・記号をインデント維持で1段階削除する", () => {
    const plan = planLinePrefixEdit(
      { line: 0, col: 0 },
      { line: 6, col: 5 },
      [
        "1. first",
        "  12) second",
        "- third",
        "\t* fourth",
        "+ fifth",
        "  ・ sixth",
        "3.\u3000fullwidth",
        "plain line",
      ],
      { first: 0, last: 7 },
      "remove",
    );
    expect(plan!.edits).toEqual([
      { start: { line: 0, col: 0 }, end: { line: 0, col: 3 }, text: "" },
      { start: { line: 1, col: 2 }, end: { line: 1, col: 6 }, text: "" },
      { start: { line: 2, col: 0 }, end: { line: 2, col: 2 }, text: "" },
      { start: { line: 3, col: 1 }, end: { line: 3, col: 3 }, text: "" },
      { start: { line: 4, col: 0 }, end: { line: 4, col: 2 }, text: "" },
      { start: { line: 5, col: 2 }, end: { line: 5, col: 4 }, text: "" },
      { start: { line: 6, col: 0 }, end: { line: 6, col: 3 }, text: "" },
    ]);
  });

  // Feature: 削除対象がない場合の無変更
  // Scenario: 記号のない行だけを選択して削除を計画するとnullを返す
  // Given: 通常のテキスト行のみを選択している
  // When: 削除（remove）を計画する
  // Then: 編集不要のためnullを返す
  it("Scenario: 削除対象がない場合はnullを返す", () => {
    expect(planLinePrefixEdit(
      { line: 0, col: 0 },
      { line: 1, col: 3 },
      ["abc", "def"],
      { first: 0, last: 1 },
      "remove",
    )).toBeNull();
  });
});
