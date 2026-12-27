import { describe, expect, it } from "vitest";
import { encodeCsvDelimiters } from "../shared/viewer-delimiter";
import {
  csvCellBounds,
  csvCellBoundsForColumns,
  csvCellSourceOffsetAtDisplayOffset,
  csvCellOffsetAt,
  csvColumnAt,
  CSV_LINE_NUMBER_WIDTH,
  decodeDelimiter,
  fitCsvColumnWidths,
  isSingleCsvCellSelection,
  parseCsvSource,
  resizedCsvColumnWidth,
} from "./csv-viewer";

describe("Feature: CSV viewer helpers", () => {
  // Given: delimiter入力が`"\\t"`と`","`
  // When: `decodeDelimiter`を呼ぶ
  // Then: タブ文字と`,`へ変換
  it("Scenario: 入力欄の \\t をタブ区切りへ変換する", () => {
    expect(decodeDelimiter("\\t")).toBe("\t");
    expect(decodeDelimiter(",")).toBe(",");
  });

  // Given: textが`"a\tb"\tc`、位置6、delimiter入力が`"\\t"`
  // When: `csvColumnAt`を呼ぶ
  // Then: 列番号1
  it("Scenario: 引用符内の区切り文字は列境界に数えない", () => {
    expect(csvColumnAt('"a\tb"\tc', 6, "\\t")).toBe(1);
  });

  // Given: text=`"a\tb"`で選択範囲が同一セル内の`0:0→0:1`またがる`0:0→0:2`
  // When: `isSingleCsvCellSelection`を呼ぶ
  // Then: true、false
  it("Scenario: 同じセル内だけの選択を判定する", () => {
    expect(isSingleCsvCellSelection("a\tb", {
      start: { line: 0, col: 0 },
      end: { line: 0, col: 1 },
    }, "\\t")).toBe(true);
    expect(isSingleCsvCellSelection("a\tb", {
      start: { line: 0, col: 0 },
      end: { line: 0, col: 2 },
    }, "\\t")).toBe(false);
  });
  // Given: "a,b",cのCSV行とセル内のソース位置
  // When: 対応するセル範囲と表示文字列上のキャレット位置を求める
  // Then: 引用符を除いたセル内位置として返る
  it("Scenario: quoted CSV cell positions ignore syntax quotes", () => {
    expect(csvCellBounds('"a,b",c', 3, ",")).toEqual({ start: 0, end: 5 });
    expect(csvCellOffsetAt('"a,b",c', 3, ",")).toBe(2);
    expect(csvCellOffsetAt('"a,b",c', 1, ",")).toBe(0);
  });

  // Given: 引用符内にエスケープ引用符を含む`"a""b",c`
  // When: 表示文字列の2文字目までをCSVソース位置へ逆変換する
  // Then: `a"`の後ろにあるraw列4へ到達する
  it("Scenario: escaped quote display offsets map back to raw CSV offsets", () => {
    expect(csvCellSourceOffsetAtDisplayOffset('"a""b",c', 0, 2, ",")).toBe(4);
    expect(csvCellSourceOffsetAtDisplayOffset('"a""b",c', 0, 3, ",")).toBe(5);
  });

  // Given: 空セル・末尾セルを含む`a,,c`
  // When: 1行分のセル境界を1回の走査で求める
  // Then: 区切り位置を含めず、空セルも独立した範囲になる
  it("Scenario: one canonical scan preserves empty and trailing cells", () => {
    expect(csvCellBoundsForColumns("a,,c", ",")).toEqual([
      { start: 0, end: 1 },
      { start: 2, end: 2 },
      { start: 3, end: 4 },
    ]);
  });

  // Given: 引用符内改行を含むCSV
  // When: Papa Parseの論理レコードと原文範囲を同時に求める
  // Then: 2行目は物理3行目ではなく、論理レコード開始行2として追跡される
  it("Scenario: multiline quoted records keep their physical source line", () => {
    const parsed = parseCsvSource('a,b\n"multi\nline",c\nd,e', ",");
    expect(parsed.rows.map(({ values, line, text }) => ({ values, line, text }))).toEqual([
      { values: ["a", "b"], line: 0, text: "a,b" },
      { values: ["multi\nline", "c"], line: 1, text: '"multi\nline",c' },
      { values: ["d", "e"], line: 3, text: "d,e" },
    ]);
  });

  // Given: 列幅12pxのCSV列
  // When: 列幅を左右へドラッグする
  // Then: 最小幅を下回らず、整数pxで反映する
  it("Scenario: column resize keeps the minimum width", () => {
    expect(resizedCsvColumnWidth(80, 23.4)).toBe(103);
    expect(resizedCsvColumnWidth(80, -200)).toBe(12);
  });

  // Given: CSV/TSV表示の行番号列
  // When: 共通の列幅定数を参照する
  // Then: delimiterに関係なく同じ幅を使う
  it("Scenario: 行番号列の幅をCSVとTSVで共通化する", () => {
    expect(CSV_LINE_NUMBER_WIDTH).toBe(64);
  });
});
it("Scenario: 複数の区切り文字と全解除で列を切り替える", () => {
  // Given: カンマとタブが混在したCSV
  const source = '東京,\t"新,宿"';
  // When: 両方を指定する
  const selected = encodeCsvDelimiters([",", "\\t"]);
  // Then: 空欄と引用符内のカンマを保持し、全解除では1列になる
  expect(parseCsvSource(source, selected).rows[0].values).toEqual(["東京", "", "新,宿"]);
  expect(parseCsvSource(source, "").rows[0].values).toEqual([source]);
});

describe("Feature: 連続区切り文字の統合とCSV横幅一致の列幅按分", () => {
  // Feature: 連続区切り文字の統合
  // Scenario: 同じ区切り文字の連続を1区切りとして統合し行頭行末は1区切り残す
  // Given: "\t\ta\t\t\tb\t\t"、delimiter "\\t"、collapseDelimiters = true
  // When: parseCsvSource と csvCellBoundsForColumns を呼ぶ
  // Then: values が ["", "a", "b", ""]、bounds が [{0,0}, {2,3}, {6,7}, {9,9}]、raw が元文字列のまま
  it("Scenario: 同じ区切り文字の連続を1区切りに統合し行頭行末は空セル1個とする", () => {
    const line = "\t\ta\t\t\tb\t\t";
    const parsed = parseCsvSource(line, "\\t", true);
    expect(parsed.rows).toEqual([{ values: ["", "a", "b", ""], text: line, line: 0 }]);
    expect(csvCellBoundsForColumns(line, "\\t", true)).toEqual([
      { start: 0, end: 0 },
      { start: 2, end: 3 },
      { start: 6, end: 7 },
      { start: 9, end: 9 },
    ]);
  });

  // Feature: 連続区切り文字の統合
  // Scenario: 異なる区切り文字の混在や空白挟みは統合しない
  // Given: ",  ," や "a,\tb" や "a,,\t\tb"
  // When: collapseDelimiters = true で parseCsvSource を呼ぶ
  // Then: 空白挟みや異なる区切り文字同士は統合されない
  it("Scenario: 空白挟みや異なる区切り文字同士の連続は統合しない", () => {
    expect(parseCsvSource(",  ,", ",", true).rows[0].values).toEqual(["", "  ", ""]);
    const commaTab = encodeCsvDelimiters([",", "\\t"]);
    expect(parseCsvSource("a,\tb", commaTab, true).rows[0].values).toEqual(["a", "", "b"]);
    expect(parseCsvSource("a,,\t\tb", commaTab, true).rows[0].values).toEqual(["a", "", "b"]);
  });

  // Feature: 連続区切り文字の統合
  // Scenario: クォート内の連続区切り文字は統合対象外とし改行含む行番号を保つ
  // Given: '"a\t\tb"\t\t"c\n\t\td"\ne\t\tf'
  // When: collapseDelimiters = true で parseCsvSource を呼ぶ
  // Then: クォート内は保持され、各行の物理行番号が正しく復元される
  it("Scenario: クォート内の連続区切り文字を保護し改行含む行番号を保つ", () => {
    const parsed = parseCsvSource('"a\t\tb"\t\t"c\n\t\td"\ne\t\tf', "\\t", true);
    expect(parsed.rows.map(({ values, line }) => ({ values, line }))).toEqual([
      { values: ["a\t\tb", "c\n\t\td"], line: 0 },
      { values: ["e", "f"], line: 2 },
    ]);
  });

  // Feature: 連続区切り文字の統合
  // Scenario: 複数文字のカスタム区切り文字の連続も同一区切りのみ統合する
  // Given: "x::::y"（"::"）と "x:::y"（["::", ":"]）
  // When: collapseDelimiters = true で parseCsvSource を呼ぶ
  // Then: 同一区切りの連続だけが統合される
  it("Scenario: 複数文字カスタム区切り文字の連続を正しく統合する", () => {
    expect(parseCsvSource("x::::y", "::", true).rows[0].values).toEqual(["x", "y"]);
    const multi = encodeCsvDelimiters(["::", ":"]);
    expect(parseCsvSource("x:::y", multi, true).rows[0].values).toEqual(["x", "", "y"]);
  });

  // Feature: 連続区切り文字の統合
  // Scenario: 連続統合時の列番号と表示オフセット変換が原文位置へ戻る
  // Given: '"a\t\tb"\t\tc' と collapseDelimiters = true
  // When: csvColumnAt / csvCellSourceOffsetAtDisplayOffset / csvCellOffsetAt を呼ぶ
  // Then: 原文位置がズレなく相互変換される
  it("Scenario: 連続統合時の列番号と表示オフセット変換が一致する", () => {
    const line = '"a\t\tb"\t\tc';
    expect(csvColumnAt(line, 8, "\\t", true)).toBe(1);
    expect(csvCellSourceOffsetAtDisplayOffset(line, 1, 0, "\\t", true)).toBe(8);
    expect(csvCellOffsetAt(line, 8, "\\t", true)).toBe(0);
    expect(parseCsvSource("a\t\tb", "\\t", false).rows[0].values).toEqual(["a", "", "b"]);
  });

  // Feature: CSV横幅一致の列幅按分
  // Scenario: 内容幅に比例して行番号列64pxを除いた幅へぴったり一致させ、極端な差や端数も守る
  // Given: 各種の自然幅配列とビューポート幅
  // When: fitCsvColumnWidths を呼ぶ
  // Then: 最小幅12px下限のwater-filling＋最大剰余法で合計がavailableに一致し、収まらない場合は全列12px
  it("Scenario: 内容幅比例・最小幅下限・端数調整・収まらない列数の各ケースで按分する", () => {
    expect(fitCsvColumnWidths([100, 300], 1064)).toEqual([250, 750]);
    expect(fitCsvColumnWidths([12, 12, 1000], 164)).toEqual([12, 12, 76]);
    expect(fitCsvColumnWidths([100, 100, 100], 90)).toEqual([12, 12, 12]);
    expect(fitCsvColumnWidths([100, 100, 100], 165)).toEqual([34, 34, 33]);
    expect(fitCsvColumnWidths([], 800)).toEqual([]);
  });
});
