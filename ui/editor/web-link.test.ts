import { describe, expect, it } from "vitest";
import {
  computeWebLinkButtonPosition,
  extractWebLinks,
  MAX_WEB_LINK_LINE_CHARS,
  mergeVisualRowRects,
  WEB_LINK_BTN_EDGE_PAD_PX,
  WEB_LINK_BTN_GAP_PX,
} from "./web-link";

describe("Feature: 本文WebリンクURL抽出", () => {
  // Feature: 本文WebリンクURL抽出
  // Scenario: http:// と https:// のみ抽出し対象外スキームを除外する
  // Given: 各種スキームを含む1行テキストがある
  // When: extractWebLinks を実行する
  // Then: http/https（大文字小文字問わず）のみ抽出され、file/mailto/ftp/javascript/プロトコル相対/www単体は除外される
  // Examples: https / HTTP / file / mailto / ftp / javascript / // / www
  it.each([
    { input: "https://example.com/a", expected: ["https://example.com/a"] },
    { input: "HTTP://EXAMPLE.COM/manual", expected: ["HTTP://EXAMPLE.COM/manual"] },
    { input: "file:///C:/work/index.html", expected: [] },
    { input: "mailto:user@example.com", expected: [] },
    { input: "ftp://example.com/file", expected: [] },
    { input: "javascript:alert(1)", expected: [] },
    { input: "//example.com/path", expected: [] },
    { input: "www.example.com", expected: [] },
  ])("Scenario: スキーム選別 ($input)", ({ input, expected }) => {
    expect(extractWebLinks(input).map((s) => s.url)).toEqual(expected);
  });

  // Feature: 本文WebリンクURL抽出
  // Scenario: Markdownリンクと山括弧オートリンクからURL部分だけを抽出する
  // Given: Markdown形式のリンクを含む1行テキストがある
  // When: extractWebLinks を実行する
  // Then: 構文記号を除いたURL部分だけが抽出される
  it.each([
    { input: "[doc](https://example.com/a)", expected: ["https://example.com/a"] },
    { input: "[doc](https://example.com/a_(b))", expected: ["https://example.com/a_(b)"] },
    { input: '[doc](https://example.com/a "title")', expected: ["https://example.com/a"] },
    { input: "[https://a.com](https://b.com)", expected: ["https://a.com", "https://b.com"] },
    { input: "<https://example.com>", expected: ["https://example.com"] },
  ])("Scenario: Markdownリンク抽出 ($input)", ({ input, expected }) => {
    expect(extractWebLinks(input).map((s) => s.url)).toEqual(expected);
  });

  // Feature: 本文WebリンクURL抽出
  // Scenario: 末尾の句読点とURL内で対にならない閉じ記号を除外し、対になる括弧と内部記号は保持する
  // Given: 末尾句読点・閉じ記号・対になる括弧・内部クエリ等を含む行がある
  // When: extractWebLinks を実行する
  // Then: GFM相当のURL境界だけが返る
  it.each([
    { input: "https://example.com.,:;!?、。", expected: ["https://example.com"] },
    { input: "(https://example.com)", expected: ["https://example.com"] },
    { input: "[https://example.com]", expected: ["https://example.com"] },
    { input: "「https://example.com」", expected: ["https://example.com"] },
    { input: '"https://example.com"', expected: ["https://example.com"] },
    { input: "'https://example.com'", expected: ["https://example.com"] },
    { input: "https://en.wikipedia.org/wiki/Foo_(bar)", expected: ["https://en.wikipedia.org/wiki/Foo_(bar)"] },
    { input: "http://[::1]:8080/api?x=[1]", expected: ["http://[::1]:8080/api?x=[1]"] },
    { input: "https://example.com/path?a=1,b=2&c=3#top", expected: ["https://example.com/path?a=1,b=2&c=3#top"] },
    { input: "https://en.wikipedia.org/wiki/O'Reilly", expected: ["https://en.wikipedia.org/wiki/O'Reilly"] },
    { input: "https://example.com/a_(b).", expected: ["https://example.com/a_(b)"] },
    { input: "https://example.com/a).", expected: ["https://example.com/a"] },
  ])("Scenario: 末尾記号と括弧バランス ($input)", ({ input, expected }) => {
    expect(extractWebLinks(input).map((s) => s.url)).toEqual(expected);
  });

  // Feature: 本文WebリンクURL抽出
  // Scenario: HTML属性・日本語文脈・英数字直後・空ホスト・重複URL・入れ子URL・長大行を正しく扱う
  // Given: HTML属性や日本語後続文、不正URL、複数出現、上限超過行がある
  // When: extractWebLinks を実行する
  // Then: 正しい境界と非重複スパンだけが返る
  it("Scenario: HTML属性・日本語文脈・英数字直後・空ホスト・重複URL・入れ子URL・長大行を正しく扱う", () => {
    expect(extractWebLinks('href="https://example.com">link</a>').map((s) => s.url)).toEqual(["https://example.com"]);
    expect(extractWebLinks("https://example.com。次の文").map((s) => s.url)).toEqual(["https://example.com"]);
    expect(extractWebLinks("[l](https://example.com)続き").map((s) => s.url)).toEqual(["https://example.com"]);
    expect(extractWebLinks("<https://a.com><https://b.com>").map((s) => s.url)).toEqual(["https://a.com", "https://b.com"]);
    expect(extractWebLinks("foohttps://example.com")).toEqual([]);
    expect(extractWebLinks("https://a.com/?next=https://b.com").map((s) => s.url)).toEqual(["https://a.com/?next=https://b.com"]);
    expect(extractWebLinks("https://")).toEqual([]);
    expect(extractWebLinks("https://.")).toEqual([]);
    expect(extractWebLinks("https://a.com と https://a.com")).toEqual([
      { url: "https://a.com", startCol: 0, endCol: 13 },
      { url: "https://a.com", startCol: 16, endCol: 29 },
    ]);
    const tooLong = "a".repeat(MAX_WEB_LINK_LINE_CHARS) + " https://example.com";
    expect(extractWebLinks(tooLong)).toEqual([]);
  });

  // Feature: 本文WebリンクURL抽出
  // Scenario: サロゲートペアを含む行でもUnicode文字単位の列番号を返す
  // Given: 先頭とURL内にサロゲートペア絵文字を含む行 "😀 https://example.com/🎉" がある
  // When: extractWebLinks を実行する
  // Then: startCol=2, endCol=23 が返る
  it("Scenario: サロゲートペアを含む行でもUnicode文字単位の列番号を返す", () => {
    expect(extractWebLinks("😀 https://example.com/🎉")).toEqual([
      { url: "https://example.com/🎉", startCol: 2, endCol: 23 },
    ]);
  });
});

describe("Feature: 視覚行矩形マージとボタン配置計算", () => {
  // Feature: 視覚行矩形マージとボタン配置計算
  // Scenario: 同一視覚行に分割された複数矩形を1つにまとめ、異なる視覚行は分離する
  // Given: 同一y帯の複数矩形と別y帯の矩形・幅0矩形がある
  // When: mergeVisualRowRects を実行する
  // Then: lineHeight/2 未満の差の矩形が統合され、別行は別要素として返る
  it("Scenario: 同一視覚行に分割された複数矩形を1つにまとめ、異なる視覚行は分離する", () => {
    const merged = mergeVisualRowRects(
      [
        { left: 100, top: 40, right: 160, bottom: 58, width: 60, height: 18 },
        { left: 10, top: 20, right: 80, bottom: 38, width: 70, height: 18 },
        { left: 80, top: 22, right: 140, bottom: 39, width: 60, height: 17 },
        { left: 0, top: 0, right: 0, bottom: 18, width: 0, height: 18 },
      ],
      20,
    );
    expect(merged).toEqual([
      { left: 10, top: 20, right: 140, bottom: 39, width: 130, height: 19 },
      { left: 100, top: 40, right: 160, bottom: 58, width: 60, height: 18 },
    ]);
  });

  // Feature: 視覚行矩形マージとボタン配置計算
  // Scenario: 上端に収まる場合は上配置し、収まらない場合は下へ反転する
  // Given: viewport とアンカー視覚行矩形・ボタン寸法がある
  // When: computeWebLinkButtonPosition を実行する
  // Then: 上に余裕があれば placement="above"、上端または検索バー領域にはみ出す場合は placement="below"、狭小領域では余白の広い側へクランプされる
  it("Scenario: 上端に収まる場合は上配置し、収まらない場合は下へ反転する", () => {
    const viewport = { left: 40, top: 40, right: 540, bottom: 440, width: 500, height: 400 };
    const buttonSize = { width: 84, height: 22 };

    const above = computeWebLinkButtonPosition(
      { left: 100, top: 100, right: 260, bottom: 120, width: 160, height: 20 },
      viewport,
      buttonSize,
    );
    expect(above).toEqual({
      left: 100,
      top: 100 - buttonSize.height - WEB_LINK_BTN_GAP_PX,
      placement: "above",
    });

    const below = computeWebLinkButtonPosition(
      { left: 100, top: 44, right: 260, bottom: 64, width: 160, height: 20 },
      viewport,
      buttonSize,
    );
    expect(below).toEqual({
      left: 100,
      top: 64 + WEB_LINK_BTN_GAP_PX,
      placement: "below",
    });

    const tightViewport = { left: 0, top: 0, right: 200, bottom: 30, width: 200, height: 30 };
    const tight = computeWebLinkButtonPosition(
      { left: 20, top: 8, right: 120, bottom: 26, width: 100, height: 18 },
      tightViewport,
      buttonSize,
    );
    expect(tight.placement).toBe("above");
    expect(tight.top).toBe(0);
  });

  // Feature: 視覚行矩形マージとボタン配置計算
  // Scenario: 横端や長大URLでもボタンがビューポート幅内に収まる
  // Given: 左右端やビューポートからはみ出すアンカー視覚行矩形がある
  // When: computeWebLinkButtonPosition を実行する
  // Then: left はビューポート幅（edgePad考慮）内にクランプされる
  it("Scenario: 横端や長大URLでもボタンがビューポート幅内に収まる", () => {
    const viewport = { left: 40, top: 0, right: 340, bottom: 300, width: 300, height: 300 };
    const buttonSize = { width: 90, height: 22 };

    const nearRight = computeWebLinkButtonPosition(
      { left: 310, top: 100, right: 420, bottom: 120, width: 110, height: 20 },
      viewport,
      buttonSize,
    );
    expect(nearRight.left).toBe(viewport.right - buttonSize.width - WEB_LINK_BTN_EDGE_PAD_PX);

    const overflowLeft = computeWebLinkButtonPosition(
      { left: 10, top: 100, right: 200, bottom: 120, width: 190, height: 20 },
      viewport,
      buttonSize,
    );
    expect(overflowLeft.left).toBe(viewport.left + WEB_LINK_BTN_EDGE_PAD_PX);
  });
});
