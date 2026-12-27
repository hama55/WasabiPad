import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const style = readFileSync(new URL("./viewer.css", import.meta.url), "utf8");

describe("Feature: viewer viewport layout", () => {
  // Given: standalone/inline viewerのflexレイアウト規則を読み込む
  // When: 横幅の大きな表やiframeを含む狭いwindowの規則を検査する
  // Then: rootが内容に引っ張られず、viewer contentが自分のviewport内でスクロールする
  it("Scenario: 狭いviewer windowでも本文viewportを横へ押し広げない", () => {
    expect(style).toMatch(/#titlebar\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    expect(style).toMatch(/main\s*\{[^}]*min-width:\s*0;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/s);
    expect(style).toMatch(/#viewer-content\s*\{[^}]*min-width:\s*0;[^}]*min-height:\s*0;/s);
    expect(style).toMatch(/#viewer-content:empty::before\s*\{[^}]*content:\s*"読み込み中…";/s);
    expect(style).toMatch(/#viewer-content\.viewer-loading\s*>\s*\*,\s*main\.viewer-loading\s*>\s*\*\s*\{\s*pointer-events:\s*none;/s);
    expect(style).toMatch(/#viewer-content\s*>\s*\.viewer-pending\s*\{[^}]*position:\s*absolute;[^}]*visibility:\s*hidden;/s);
    expect(style).toMatch(/#viewer-content\s*>\s*\.viewer-pending:only-child\s*\{[^}]*visibility:\s*visible;/s);
  });

  // Given: PDF・HTML・画像viewerのwrapperとiframeがviewportの子である
  // When: restore後の寸法変化を受けるCSS規則を検査する
  // Then: 子要素が親の有効領域からはみ出さず、空の右上領域を作らない
  it("Scenario: viewerのコンテンツを親viewportへ追随させる", () => {
    expect(style).toMatch(/\.viewer-pdf-wrap\s*\{[^}]*min-width:\s*0;[^}]*min-height:\s*0;/s);
    expect(style).toMatch(/\.viewer-html-wrap\s*\{[^}]*min-width:\s*0;[^}]*min-height:\s*0;/s);
    expect(style).toMatch(/\.viewer-image-wrap\s*\{[^}]*min-width:\s*0;/s);
    expect(style).toMatch(/\.viewer-pdf,\s*\.viewer-html\s*\{[^}]*max-width:\s*100%;/s);
  });

  // Feature: Markdown本文の可読性
  // Scenario: 見出し・本文・列挙のCSSを表示する
  // Given: Markdown viewerのCSS
  // When: 本文のレイアウト規則を検査する
  // Then: 既定の共通規則に見出しの下線はなく、設定クラスで切り替え可能な行間と間隔を使う
  it("Scenario: Markdown本文の行間とブロック間隔を読みやすくする", () => {
    expect(style).not.toMatch(/article\s+h[1-6][^{]*\{[^}]*border-bottom/s);
    expect(style).toContain("line-height: var(--markdown-line-height);");
    expect(style).not.toContain("var(--markdown-line-height, 1.65)");
    expect(style).toMatch(/article\s+:where\(h1,\s*h2,\s*h3,\s*h4,\s*h5,\s*h6\)\s*\{[^}]*margin-block:/s);
    expect(style).toMatch(/article\s+:where\(p,\s*blockquote,\s*pre,\s*table\)\s*\{[^}]*margin-block:/s);
    expect(style).toMatch(/article\s+:where\(ul,\s*ol\)\s*\{[^}]*margin-block:/s);
    expect(style).toMatch(/article\s+li\s*\+\s*li\s*\{[^}]*margin-block-start:/s);
    expect(style).toMatch(/:root\.markdown-heading-underlines\s+article\s+:where\(h1,\s*h2,\s*h3,\s*h4,\s*h5,\s*h6\)\s*\{[^}]*border-bottom:/s);
  });

  // Feature: Markdownプレビューのオーバーレイキャレット表示
  // Scenario: DOM非変更オーバーレイでキャレットとIME入力を表示し、縦帯とDOM挿入キャレットを廃止する
  // Given: viewer.cssのMarkdownプレビュー用スタイルを読み込む
  // When: 廃止クラスと新規オーバーレイクラスの定義を確認する
  // Then: .viewer-caret-line と .viewer-markdown-caret は存在せず、オーバーレイキャレット・構文記号上スタイル・IME入力層が定義されている
  it("Scenario: 本文DOMを動かさないオーバーレイキャレットとIME入力層のCSSを定義する", () => {
    expect(style).not.toMatch(/\.viewer-caret-line\s*\{/);
    expect(style).not.toMatch(/\.viewer-markdown-caret\s*\{/);
    expect(style).toMatch(/\.viewer-markdown-overlay\s*\{[^}]*position:\s*absolute;[^}]*pointer-events:\s*none;/s);
    expect(style).toMatch(/\.viewer-markdown-caret-overlay\s*\{[^}]*position:\s*absolute;/s);
    expect(style).toMatch(/\.viewer-markdown-caret-overlay\.is-syntax\s*\{[^}]*border-left:\s*2px dashed var\(--syntax-caret\);/s);
    expect(style).toMatch(/\.viewer-markdown-input\s*\{[^}]*position:\s*absolute;/s);
  });

  // Feature: ビューアステータスバーのテーマ枠色化と1行固定
  // Scenario: 別ウィンドウビューアのステータスバーもテーマ枠色と1行固定に統一する
  // Given: viewer.css のステータスバー定義を読み込む
  // When: 背景色・文字色・境界線・Lightテーマ警告色・ボタン縮小抑止を確認する
  // Then: --bg-side と --fg と --border-strong を使い、Lightテーマでも警告文が判読可能でボタンが縮まない
  it("Scenario: ビューアのステータスバーをテーマ枠色と1行固定にする", () => {
    expect(style).toMatch(/#statusbar\s*\{[^}]*background:\s*var\(--bg-side\);[^}]*color:\s*var\(--fg\);[^}]*border-top:\s*1px solid var\(--border-strong\);[^}]*box-sizing:\s*border-box;/s);
    expect(style).toMatch(/:root\[data-theme="light"\]\s+#viewer-summary\.warning\s*\{[^}]*color:\s*#8a5300;/s);
    expect(style).toMatch(/\.st-spacer\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;/s);
    expect(style).toMatch(/#statusbar button\s*\{[^}]*color:\s*inherit;[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/s);
  });

  // Feature: ビューアの Apple HIG Layout 統一トークン適用
  // Scenario: ビューアのメニュー・ポップオーバー・ダイアログが共通トークンを使い視覚効果抑止に対応する
  // Given: viewer.css を読み込む
  // When: コンテキストメニュー・ダイアログ・出力ログ・prefers-reduced-motion を検査する
  // Then: theme.css の角丸・影・オーバーレイ変数を利用し、未定義変数(--bg2)が残らない
  it("Scenario: ビューアのメニュー・ダイアログ・出力ログが共通レイアウトトークンに揃っている", () => {
    expect(style).toMatch(/#viewer-context-menu\s*\{[^}]*border-radius:\s*var\(--radius-md\);[^}]*box-shadow:\s*var\(--shadow-popover\);/s);
    expect(style).toMatch(/\.viewer-dialog-overlay\s*\{[^}]*background:\s*var\(--overlay-backdrop\);[^}]*backdrop-filter:\s*blur\(2px\);/s);
    expect(style).toMatch(/\.viewer-dialog\s*\{[^}]*border-radius:\s*var\(--radius-lg\);[^}]*box-shadow:\s*var\(--shadow-dialog\);/s);
    expect(style).toMatch(/\.viewer-delimiter-choices\s*\{[^}]*border:\s*1px solid var\(--border\);[^}]*background:\s*var\(--surface-subtle\);/s);
    expect(style).toMatch(/\.viewer-dialog select,\s*\.viewer-dialog input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\)/s);
    expect(style).toMatch(/\.viewer-dialog-error\s*\{[^}]*color:\s*var\(--color-danger\);/s);
    expect(style).toMatch(/\.viewer-error\s*\{[^}]*color:\s*var\(--color-danger\);/s);
    expect(style).toMatch(/\.viewer-dialog-buttons\s*\{[^}]*border-top:\s*1px solid var\(--border\);/s);
    expect(style).not.toContain("var(--bg2)");
    expect(style).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*scroll-behavior:\s*auto !important;/s);
  });

});
