import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRIVACY_MASK_FULL_WIDTH,
  DEFAULT_PRIVACY_MASK_HALF_WIDTH,
  isValidPrivacyMaskChar,
  isValidPrivacyVisibleRadius,
  maskLineForPrivacy,
  PRIVACY_VISIBLE_RADIUS,
} from "./privacy-mode";

describe("Feature: プライバシーモード", () => {
  // Feature: カーソル付近以外のマスク表示
  // Scenario: カーソル行の前後10文字だけを表示し、それ以外は全角・半角別の記号へ置換する
  // Given: 編集カーソルが行0の列15にある
  // When: 行0のテキストをプライバシーモード用にマスク変換する
  // Then: 列5〜24は原文のまま残り、それ以外の半角文字は`:`、全角文字は`・`、空白・タブはそのまま維持される
  it("Scenario: カーソル行の前後10文字だけを残し、他を全角・半角別の記号でマスクする", () => {
    expect(PRIVACY_VISIBLE_RADIUS).toBe(10);
    const raw = "あいうえお 0123456789ABCDE 漢字テスト";
    // col=15 ('9'の後, 'A'のあたり): 可視は [5, 25) -> " 0123456789ABCDE 漢字テ"
    const masked = maskLineForPrivacy(raw, 0, {
      carets: [{ line: 0, col: 15 }],
      selection: null,
      block: null,
    });
    expect(masked).toBe("・・・・・ 0123456789ABCDE 漢字テ・・");
  });

  // Feature: 非カーソル行の完全マスク
  // Scenario: カーソルも選択範囲もない行は空白を除きすべてマスクする
  // Given: カーソルは行0にあり、選択範囲はない
  // When: 行1（インデントと英数字・日本語を含む）をマスク変換する
  // Then: 先頭インデントとスペースは維持し、半角文字は`:`、全角文字は`・`になる
  it("Scenario: 非カーソル行は空白・タブを維持して全文字をマスクする", () => {
    const masked = maskLineForPrivacy("  \tabc 日本語!", 1, {
      carets: [{ line: 0, col: 0 }],
      selection: null,
      block: null,
    });
    expect(masked).toBe("  \t::: ・・・:");
  });

  // Feature: 選択範囲の露出
  // Scenario: テキスト選択中はカーソル付近に加えて選択範囲も読める状態で表示する
  // Given: 行0の列2から行1の列4までを選択している（カーソルは行1の列4）
  // When: 行0をマスク変換する
  // Then: 行0の列0〜1はマスクされ、選択範囲の列2以降は原文のまま表示される
  it("Scenario: テキスト選択範囲はカーソル行以外でも原文を表示する", () => {
    const masked = maskLineForPrivacy("AB秘密のメモ", 0, {
      carets: [{ line: 1, col: 4 }],
      selection: { start: { line: 0, col: 2 }, end: { line: 1, col: 4 } },
      block: null,
    });
    expect(masked).toBe("::秘密のメモ");
  });

  // Feature: プライバシーモードの表示文字数と隠蔽文字の設定
  // Scenario: カスタムの表示文字数と全角・半角の隠蔽文字を適用し、範囲外・不正文字を検証する
  // Given: visibleRadius=2、全角マスク='■'、半角マスク='*' を指定する
  // When: maskLineForPrivacy とバリデーション関数を呼ぶ
  // Then: カーソル前後2文字だけ残り、他は指定文字で置換され、不正な設定値は拒否される
  it("Scenario: 表示文字数と全角・半角マスク文字を設定値で変更し、不正値を拒否する", () => {
    expect(DEFAULT_PRIVACY_MASK_FULL_WIDTH).toBe("・");
    expect(DEFAULT_PRIVACY_MASK_HALF_WIDTH).toBe(":");

    const masked = maskLineForPrivacy(
      "あいうabcdefえお",
      0,
      { carets: [{ line: 0, col: 6 }], selection: null, block: null },
      { visibleRadius: 2, maskFullWidth: "■", maskHalfWidth: "*" },
    );
    // col=6 -> 可視は [4, 8) -> "bcde"
    expect(masked).toBe("■■■*bcde*■■");

    expect(isValidPrivacyVisibleRadius(0)).toBe(true);
    expect(isValidPrivacyVisibleRadius(50)).toBe(true);
    expect(isValidPrivacyVisibleRadius(-1)).toBe(false);
    expect(isValidPrivacyVisibleRadius(51)).toBe(false);
    expect(isValidPrivacyVisibleRadius(10.5)).toBe(false);

    expect(isValidPrivacyMaskChar("・")).toBe(true);
    expect(isValidPrivacyMaskChar("*")).toBe(true);
    expect(isValidPrivacyMaskChar("ab")).toBe(true);
    expect(isValidPrivacyMaskChar("・。●")).toBe(true);
    expect(isValidPrivacyMaskChar("")).toBe(false);
    expect(isValidPrivacyMaskChar(" ")).toBe(false);
    expect(isValidPrivacyMaskChar("a b")).toBe(false);
    expect(isValidPrivacyMaskChar("\n")).toBe(false);
    expect(isValidPrivacyMaskChar("a\x00b")).toBe(false);
  });

  // Feature: プライバシーモードの複数隠蔽文字ランダム置換
  // Scenario: 全角・半角の隠蔽文字に複数文字を指定すると候補から位置ベースで決定論的に選ばれる
  // Given: 全角マスク='・。●'、半角マスク=':*#'、固定シードを指定する
  // When: 同じ行を2回マスク変換する
  // Then: 出力の各文字は指定候補のみで構成され、複数種類の候補が現れ、再呼び出しでも同一結果になる
  it("Scenario: 複数文字を指定すると候補から決定論的にランダム選択して置換する", () => {
    const ctx = { carets: [{ line: 1, col: 0 }], selection: null, block: null };
    const options = {
      visibleRadius: 0,
      maskFullWidth: "・。●",
      maskHalfWidth: ":*#",
      randomSeed: 42,
    };
    const raw = "あいうえおかきくけこさしすせそ abcdefghijklmno";
    const masked1 = maskLineForPrivacy(raw, 0, ctx, options);
    const masked2 = maskLineForPrivacy(raw, 0, ctx, options);

    expect(masked1).toBe(masked2);
    const [fullPart, halfPart] = masked1.split(" ");
    expect(Array.from(fullPart).every((ch) => "・。●".includes(ch))).toBe(true);
    expect(Array.from(halfPart).every((ch) => ":*#".includes(ch))).toBe(true);
    expect(new Set(Array.from(fullPart)).size).toBeGreaterThan(1);
    expect(new Set(Array.from(halfPart)).size).toBeGreaterThan(1);
  });
});
