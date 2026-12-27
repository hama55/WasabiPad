// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  isCollapsedViewerSelection,
  sourcePositionFromPoint,
  viewerSelectionFromDom,
} from "./viewer-selection";
import { renderMarkdownDocument } from "./viewer-markdown-renderer";

describe("Feature: viewer source selection mapping", () => {
  // Given: 表示値`a"b`と原文`"a""b",c`を持つCSVセル
  // When: 表示値のエスケープ引用符の直後を選択位置へ変換する
  // Then: 原文側はraw列4になる
  it("Scenario: escaped quotes do not shift reverse selection", () => {
    const row = document.createElement("tr");
    row.dataset.sourceLine = "2";
    row.dataset.sourceCsv = '"a""b",c';
    row.dataset.delimiter = ",";
    const cell = document.createElement("td");
    cell.dataset.sourceColumn = "0";
    cell.textContent = 'a"b';
    row.appendChild(cell);
    document.body.appendChild(row);

    expect(sourcePositionFromPoint(cell.firstChild!, 2)).toEqual({ line: 2, col: 4 });
  });

  // Feature: 連続区切り文字統合時の逆変換
  // Scenario: data-collapse-delimiters=1 の行で2列目のセル位置が元の列番号へ対応する
  // Given: row.dataset.sourceCsv = "a\t\tbc", delimiter = "\\t", collapseDelimiters = "1"
  // When: 2列目セルの表示オフセット1を sourcePositionFromPoint へ渡す
  // Then: { line: 0, col: 4 } が返る
  it("Scenario: 連続区切り文字統合時の表示オフセットを原文列位置へ逆変換する", () => {
    const row = document.createElement("tr");
    row.dataset.sourceLine = "0";
    row.dataset.sourceCsv = "a\t\tbc";
    row.dataset.delimiter = "\\t";
    row.dataset.collapseDelimiters = "1";
    const cell = document.createElement("td");
    cell.dataset.sourceColumn = "1";
    cell.textContent = "bc";
    row.appendChild(cell);
    document.body.appendChild(row);

    expect(sourcePositionFromPoint(cell.firstChild!, 1)).toEqual({ line: 0, col: 4 });
  });

  // Given: 2セルのCSV表示と、その中のDOM範囲
  // When: DOM選択を親へ返すviewer selectionへ変換する
  // Then: 逆向きでもstart/endが正規化される
  it("Scenario: DOM selection is normalized to source order", () => {
    const content = document.createElement("div");
    const row = document.createElement("div");
    row.dataset.sourceLine = "0";
    row.dataset.sourceCsv = "abc,def";
    row.dataset.delimiter = ",";
    const first = document.createElement("td");
    first.dataset.sourceColumn = "0";
    first.textContent = "abc";
    const second = document.createElement("td");
    second.dataset.sourceColumn = "1";
    second.textContent = "def";
    row.append(first, second);
    content.append(row);
    document.body.appendChild(content);

    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.setBaseAndExtent(second.firstChild!, 1, first.firstChild!, 1);

    expect(viewerSelectionFromDom(content)).toEqual({
      start: { line: 0, col: 1 },
      end: { line: 0, col: 5 },
    });
  });

  // Given: Markdownの原文`# title`と表示文字列`title`を持つブロック
  // When: 表示文字列の先頭と末尾を原文位置へ変換する
  // Then: Markdown記号を飛ばした原文列2〜7へ対応する
  it("Scenario: markdown syntax is excluded from source caret columns", () => {
    const article = document.createElement("article");
    article.dataset.markdownSource = "# title";
    const block = document.createElement("h1");
    block.dataset.sourceStart = "0";
    block.dataset.sourceEnd = "1";
    const text = document.createElement("span");
    text.dataset.sourceOffsetStart = "2";
    text.dataset.sourceOffsetEnd = "7";
    text.textContent = "title";
    block.append(text);
    article.append(block);
    document.body.append(article);

    expect(sourcePositionFromPoint(text.firstChild!, 0)).toEqual({ line: 0, col: 2 });
    expect(sourcePositionFromPoint(text.firstChild!, 5)).toEqual({ line: 0, col: 7 });
  });

  // Given: 選択範囲がないviewer selection
  // When: collapsed判定を呼ぶ
  // Then: nullはcaretとして扱わずfalseを返す
  it("Scenario: empty selection is not treated as a preview range", () => {
    expect(isCollapsedViewerSelection(null)).toBe(false);
    expect(isCollapsedViewerSelection({ start: { line: 1, col: 2 }, end: { line: 1, col: 2 } })).toBe(true);
  });

  // Feature: Markdownプレビューの画像クリックからキャレット位置へ移動する
  // Scenario: 同じ行にある複数画像のうち、クリックした画像記法の先頭へ移動する
  // Given: Markdown画像が2つ並ぶプレビュー
  // When: 2つ目の画像をクリックする
  // Then: 2つ目の記法の先頭にキャレット位置を返す
  it("Scenario: クリックしたMarkdown画像の記法先頭を返す", () => {
    const source = "![first](one.png) ![second](two.png)";
    const { article } = renderMarkdownDocument(source, null);
    const images = article.querySelectorAll<HTMLImageElement>("img");

    expect(viewerSelectionFromDom(article, images[1])).toEqual({
      start: { line: 0, col: 18 },
      end: { line: 0, col: 18 },
    });
  });

  // Given: 生HTMLのimgを含むMarkdownプレビュー
  // When: 画像をクリックする
  // Then: HTMLタグの先頭にキャレット位置を返す
  it("Scenario: クリックしたHTML imgのタグ先頭を返す", () => {
    const source = '<img src="diagram.png">';
    const { article } = renderMarkdownDocument(source, null);
    const image = article.querySelector<HTMLImageElement>("img")!;

    expect(viewerSelectionFromDom(article, image)).toEqual({
      start: { line: 0, col: 0 },
      end: { line: 0, col: 0 },
    });
  });

  // Given: Markdown画像がリンク内にある
  // When: 画像をクリックする
  // Then: キャレット移動を通知せず既存のリンク操作に委ねる
  it("Scenario: リンク内画像はキャレット移動の対象にしない", () => {
    const { article } = renderMarkdownDocument("[![diagram](diagram.png)](target.html)", null);
    const image = article.querySelector<HTMLImageElement>("img")!;

    expect(viewerSelectionFromDom(article, image)).toBeNull();
  });
});
