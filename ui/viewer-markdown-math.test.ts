// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  buildMaskedMarkdownSource,
  extractMarkdownMathFromSource,
  renderMarkdownMathElements,
} from "./viewer-markdown-math";

describe("Feature: Markdown数式表示とAIコピペ数式の非破壊自動復元", () => {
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
      aiCopyRecoveryEnabled: false,
    });

    expect(spans.map((s) => ({ latex: s.latex, displayMode: s.displayMode, source: s.source }))).toEqual([
      { latex: "x^2", displayMode: false, source: "standard" },
      { latex: "f(x)", displayMode: false, source: "standard" },
      { latex: "a_1 + b_1", displayMode: true, source: "standard" },
      { latex: "g(x) = \\frac{1}{x}", displayMode: true, source: "standard" },
    ]);
    for (const span of spans) {
      expect(span.start).toBeGreaterThanOrEqual(0);
      expect(span.end).toBeGreaterThan(span.start);
      expect(span.end).toBeLessThanOrEqual(source.length);
    }
  });

  // Scenario: ラプラス変換サンプルの全数式パターンを元文書を変えず復元する
  // Given: ラプラス変換の話をChatGPTが回答.md の全文
  // When: AIコピペ数式の自動復元を有効にして extractMarkdownMathFromSource を呼ぶ
  // Then: ブロック式・1行複数式・単純式反復・1文字反復の全20箇所が正確に復元される
  it("Scenario: ラプラス変換サンプルの全数式パターンを正確に復元する", () => {
    const source = [
      "■質問",
      "ラプラス変換が電気回路で有用なのは、偶然アレニウス型が電気回路で多いからだよね",
      "",
      "■回答",
      "結論からいうと、半分当たりで、半分違います。",
      "",
      "たとえばRC回路の放電は",
      "",
      "V(t)=V0e−t/RCV(t)=V_0 e^{-t/RC}",
      "",
      "RL回路も",
      "",
      "I(t)=I0e−Rt/LI(t)=I_0 e^{-Rt/L}",
      "",
      "そして",
      "",
      "L[eat]=1s−a\\mathcal{L}[e^{at}] =\\frac{1}{s-a}",
      "",
      "例えばRC回路なら",
      "",
      "RCdVdt+V=0RC \\frac{dV}{dt}+V=0",
      "",
      "ラプラス変換すると",
      "",
      "RC(sV(s)−V(0))+V(s)=0RC(sV(s)-V(0))+V(s)=0",
      "",
      "となり、",
      "",
      "V(s)=RCV(0)RCs+1V(s)=\\frac{RCV(0)}{RCs+1}",
      "",
      "抵抗 RR",
      "コンデンサ CC",
      "コイル LL",
      "",
      "V=LdIdtV=L\\frac{dI}{dt} I=CdVdtI=C\\frac{dV}{dt}",
      "",
      "ZR=RZ_R = R ZL=sLZ_L = sL ZC=1sCZ_C = \\frac{1}{sC}",
      "",
      "V=ZIV=ZI",
      "",
      "any(n)+⋯+a1y′+a0y=0a_n y^{(n)} + \\cdots + a_1 y' +a_0 y=0",
      "",
      "y=eλty=e^{\\lambda t}",
      "",
      "ddteλt=λeλt\\frac{d}{dt}e^{\\lambda t} = \\lambda e^{\\lambda t}",
      "",
      "eλte^{\\lambda t}",
      "",
      "este^{st}",
      "",
      "D=ddtD=\\frac{d}{dt}",
      "",
      "Dest=sestD e^{st}=s e^{st}",
      "",
      "「微分演算子を固有値 ss で対角化して見る方法」",
    ].join("\n");
    const spans = extractMarkdownMathFromSource(source, {
      mathEnabled: true,
      aiCopyRecoveryEnabled: true,
    });

    const latexList = spans.map((s) => s.latex);
    expect(latexList).toEqual([
      "V(t)=V_0 e^{-t/RC}",
      "I(t)=I_0 e^{-Rt/L}",
      "\\mathcal{L}[e^{at}] =\\frac{1}{s-a}",
      "RC \\frac{dV}{dt}+V=0",
      "RC(sV(s)-V(0))+V(s)=0",
      "V(s)=\\frac{RCV(0)}{RCs+1}",
      "R",
      "C",
      "L",
      "V=L\\frac{dI}{dt}",
      "I=C\\frac{dV}{dt}",
      "Z_R = R",
      "Z_L = sL",
      "Z_C = \\frac{1}{sC}",
      "V=ZI",
      "a_n y^{(n)} + \\cdots + a_1 y' +a_0 y=0",
      "y=e^{\\lambda t}",
      "\\frac{d}{dt}e^{\\lambda t} = \\lambda e^{\\lambda t}",
      "e^{\\lambda t}",
      "e^{st}",
      "D=\\frac{d}{dt}",
      "D e^{st}=s e^{st}",
      "s",
    ]);

    // 独立行の単一式は displayMode: true、1行複数式・文中1文字は displayMode: false
    const byLatex = new Map(spans.map((s) => [s.latex, s]));
    expect(byLatex.get("V(t)=V_0 e^{-t/RC}")?.displayMode).toBe(true);
    expect(byLatex.get("V=ZI")?.displayMode).toBe(true);
    expect(byLatex.get("Z_R = R")?.displayMode).toBe(false);
    expect(byLatex.get("Z_L = sL")?.displayMode).toBe(false);
    expect(byLatex.get("Z_C = \\frac{1}{sC}")?.displayMode).toBe(false);
    expect(byLatex.get("R")?.displayMode).toBe(false);
    expect(byLatex.get("s")?.displayMode).toBe(false);
  });

  // Scenario: 明確な二重化数式がない文書や英単語内の重複文字は数式化されない
  // Given: 明確な二重化数式を含まない通常文書、および二重化数式と英単語が混在する文書
  // When: extractMarkdownMathFromSource を呼ぶ
  // Then: 通常文書では1文字反復も数式化されず、混在文書でも英単語内の重複文字は除外される
  it("Scenario: 通常文書におけるASCII 1文字反復と英単語内重複の誤検知を防止する", () => {
    const plain = "class book letter add HTTP www 固有値 ss で 抵抗 RR 2020 12-12 LLサイズ CC:";
    expect(extractMarkdownMathFromSource(plain, {
      mathEnabled: true,
      aiCopyRecoveryEnabled: true,
    })).toEqual([]);

    const mixed = "class book 抵抗 RR\n\neste^{st}\n\n固有値 ss で";
    const spans = extractMarkdownMathFromSource(mixed, {
      mathEnabled: true,
      aiCopyRecoveryEnabled: true,
    });
    expect(spans.map((s) => s.latex)).toEqual(["R", "e^{st}", "s"]);
  });

  // Scenario: 同長マスク文字列が元ソースと同一UTF-16長と改行位置を保つ
  // Given: 複数行のディスプレイ数式を含むMarkdownソース
  // When: buildMaskedMarkdownSource を呼ぶ
  // Then: マスク後の長さと改行インデックスが元ソースと完全一致する
  it("Scenario: buildMaskedMarkdownSource は元ソースと同一長・同一改行位置を保持する", () => {
    const source = "前文\n$$\na_1 + b_1\n$$\n後文";
    const spans = extractMarkdownMathFromSource(source, {
      mathEnabled: true,
      aiCopyRecoveryEnabled: false,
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
});
