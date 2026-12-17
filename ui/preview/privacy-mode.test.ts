import { describe, expect, it } from "vitest";
import { maskLineForPrivacy, PRIVACY_VISIBLE_RADIUS } from "./privacy-mode";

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
});
