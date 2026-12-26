// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  buildMaskedMarkdownSource,
  extractMarkdownMathFromSource,
  renderMarkdownMathElements,
} from "./viewer-markdown-math";

describe("Feature: Markdown数式表示（明示デリミタのみ）", () => {
  // Scenario: 標準LaTeX数式のみを検出し、通貨・エスケープ・コードブロック内は除外する
  // Given: 4種の標準LaTeXデリミタ、通貨表現、エスケープ、インラインコード、コードブロックを含むMarkdown
  // When: extractMarkdownMathFromSource を呼ぶ
  // Then: 標準LaTeXの4件のみが抽出され、デリミタ無しのlatexと正確なオフセットが返る
  it("Scenario: 標準LaTeXデリミタのみを抽出し通貨・エスケープ・コード内を除外する", () => {
    const source = [
      "インライン $x^2$ と \\(f(x)\\) がある。",
      "価格は $100 〜 $200 で ($5-$10) や 100$x$ ではない。",
      "エスケープ \\$y\\$ とインラインコード `$z$` は除外。",
      "",
      "$$",
      "a_1 + b_1",
      "$$",
      "",
      "\\[g(x) = \\frac{1}{x}\\]",
      "",
      "```",
      "$$ignored$$",
      "```",
    ].join("\n");

    const spans = extractMarkdownMathFromSource(source, {
      mathEnabled: true,
    });

    expect(spans.map((s) => ({ latex: s.latex, displayMode: s.displayMode }))).toEqual([
      { latex: "x^2", displayMode: false },
      { latex: "f(x)", displayMode: false },
      { latex: "a_1 + b_1", displayMode: true },
      { latex: "g(x) = \\frac{1}{x}", displayMode: true },
    ]);
    for (const span of spans) {
      expect(span.start).toBeGreaterThanOrEqual(0);
      expect(span.end).toBeGreaterThan(span.start);
      expect(span.end).toBeLessThanOrEqual(source.length);
    }
  });

  // Scenario: 明示的な前後記号がないAIコピペ二重化テキストは数式として抽出しない
  // Given: デリミタなしのAIコピペ二重化数式や1文字反復を含むMarkdown
  // When: mathEnabled: true で extractMarkdownMathFromSource を呼ぶ
  // Then: 1件も数式として抽出されない
  it("Scenario: 明示デリミタがないAIコピペ二重化テキストを数式化しない", () => {
    const source = [
      "V(t)=V0e−t/RCV(t)=V_0 e^{-t/RC}",
      "",
      "L[eat]=1s−a\\mathcal{L}[e^{at}] =\\frac{1}{s-a}",
      "",
      "抵抗 RR と固有値 ss",
    ].join("\n");

    const spans = extractMarkdownMathFromSource(source, {
      mathEnabled: true,
    });

    expect(spans).toEqual([]);
  });

  // Scenario: 同長マスク文字列が元ソースと同一UTF-16長と改行位置を保つ
  // Given: 複数行のディスプレイ数式を含むMarkdownソース
  // When: buildMaskedMarkdownSource を呼ぶ
  // Then: マスク後の長さと改行インデックスが元ソースと完全一致する
  it("Scenario: buildMaskedMarkdownSource は元ソースと同一長・同一改行位置を保持する", () => {
    const source = "前文\n$$\na_1 + b_1\n$$\n後文";
    const spans = extractMarkdownMathFromSource(source, {
      mathEnabled: true,
    });
    const masked = buildMaskedMarkdownSource(source, spans);
    expect(masked.length).toBe(source.length);
    for (let i = 0; i < source.length; i += 1) {
      if (source[i] === "\n" || source[i] === "\r") {
        expect(masked[i]).toBe(source[i]);
      }
    }
  });

  // Scenario: KaTeX描画で不正な構文があっても例外を投げずフォールバック描画する
  // Given: 正常な数式と不正なコマンドを含む [data-math-latex] 要素
  // When: renderMarkdownMathElements を呼ぶ
  // Then: 正常な数式は .katex へ組版され、不正な数式もクラッシュせず描画される
  it("Scenario: KaTeX描画は正常式を組版し不正構文でもフォールバックする", () => {
    const container = document.createElement("div");
    container.innerHTML = [
      '<span data-math-latex="x^2" data-math-display="inline"></span>',
      '<span data-math-latex="\\unknownMacro{x" data-math-display="block"></span>',
    ].join("");

    renderMarkdownMathElements(container);
    const items = container.querySelectorAll<HTMLElement>("[data-math-latex]");
    expect(items[0].classList.contains("viewer-markdown-math-inline")).toBe(true);
    expect(items[0].querySelector(".katex")).not.toBeNull();
    expect(items[1].classList.contains("viewer-markdown-math-display")).toBe(true);
    expect(items[1].textContent).toContain("\\unknownMacro");
  });

  // Scenario: KaTeX の \rule で極端な寸法が指定されても maxSize により上限クランプされる
  // Given: \rule{999999em}{999999em} を含む [data-math-latex] 要素
  // When: renderMarkdownMathElements を呼ぶ
  // Then: 出力 HTML の寸法に 999999em がそのまま現れず、20em 以下へ制限される
  it("Scenario: KaTeX の過大な rule 寸法を maxSize で制限する", () => {
    const container = document.createElement("div");
    container.innerHTML = '<span data-math-latex="\\rule{999999em}{999999em}" data-math-display="inline"></span>';

    renderMarkdownMathElements(container);
    const katexHtml = container.querySelector(".katex")?.innerHTML ?? "";
    expect(katexHtml).not.toContain("999999em");
    expect(katexHtml).toContain("20em");
  });
});
