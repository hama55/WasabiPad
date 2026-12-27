// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { INLINE_PREVIEW_MESSAGES } from "../shared/inline-preview-protocol";
import {
  applyMarkdownHeadingUnderlinesMessage,
  handleMarkdownLinkClick,
  markdownHeadingSlug,
  markdownBlockSelected,
  markdownHighlightTargets,
  markdownPositionFromPoint,
  renderMarkdownOverlay,
  renderRawHtml,
  resolveMarkdownCaretTarget,
  scrollMarkdownFragment,
  scrollMarkdownCaret,
} from "./viewer-markdown";

const escape = (text: string) => {
  const element = document.createElement("div");
  element.textContent = text;
  return element.innerHTML;
};

describe("Feature: Markdown viewer specifications", () => {
  // Feature: inline viewerのMarkdown見出し下線設定
  // Scenario: iframeメッセージで見出し下線を切り替える
  // Given: 下線が無効なviewerのroot要素
  // When: 有効化と無効化の設定メッセージを順に受け取る
  // Then: rootのCSSクラスを設定値に合わせて切り替える
  it("Scenario: iframeの見出し下線設定メッセージをrootへ反映する", () => {
    const root = document.documentElement;
    root.classList.remove("markdown-heading-underlines");
    let current = false;

    current = applyMarkdownHeadingUnderlinesMessage(root, current, {
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: { markdownHeadingUnderlines: true },
    });
    expect(current).toBe(true);
    expect(root.classList.contains("markdown-heading-underlines")).toBe(true);

    current = applyMarkdownHeadingUnderlinesMessage(root, current, {
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: { markdownHeadingUnderlines: false },
    });
    expect(current).toBe(false);
    expect(root.classList.contains("markdown-heading-underlines")).toBe(false);
  });

  // Given: 空行を挟む`first.png`と`second.png`のimgタグ
  // When: `renderRawHtml`をtemplateへ設定
  // Then: img要素2個を生成し、srcは入力順
  it("Scenario: 空行を挟んだ連続imgタグをすべて画像として表示する", () => {
    const html = renderRawHtml(
      `\n<img src="first.png" alt="1">\n\n<img src="second.png" alt="2">\n`,
      escape,
    );
    const template = document.createElement("template");
    template.innerHTML = html;

    expect(template.content.querySelectorAll("img")).toHaveLength(2);
    expect([...template.content.querySelectorAll("img")].map((image) => image.getAttribute("src")))
      .toEqual(["first.png", "second.png"]);
  });

  // Given: `<script>alert(1)</script>`を入力
  // When: `renderRawHtml`を呼ぶ
  // Then: `&lt;script&gt;alert(1)&lt;/script&gt;`として文字列化
  it("Scenario: img以外の生HTMLはHTMLとして解釈せず文字列で表示する", () => {
    expect(renderRawHtml("<script>alert(1)</script>", escape))
      .toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  // Feature: Markdownの明示改行
  // Scenario: 生HTMLのbrを使う
  // Given: 改行だけを表す`<br>`がある
  // When: `renderRawHtml`を呼ぶ
  // Then: 安全な改行要素としてそのまま描画する
  it("Scenario: br要素をMarkdownの改行として許可する", () => {
    expect(renderRawHtml("<br>", escape)).toBe("<br>");
  });

  // Given: 空のa要素と、スクリプト要素を含む生HTML
  // When: `renderRawHtml`を呼ぶ
  // Then: id付きの安全なアンカーだけをHTMLとして残し、スクリプトは文字列化する
  it("Scenario: 明示アンカーだけを安全な生HTMLとして許可する", () => {
    expect(renderRawHtml('<a id="install"></a>', escape)).toBe('<a id="install"></a>');
    expect(renderRawHtml('<span name="legacy">インストール</span>', escape))
      .toBe('<span name="legacy">インストール</span>');
    expect(renderRawHtml('<script id="bad">alert(1)</script>', escape))
      .toBe("&lt;script id=\"bad\"&gt;alert(1)&lt;/script&gt;");
  });

  // Given: `Install Guide v2!`というMarkdown見出し
  // When: 見出しのfragment IDを生成する
  // Then: 小文字化し、句読点を除き、空白をハイフンへ変換する
  it("Scenario: Markdown見出しからfragment用スラッグを作る", () => {
    expect(markdownHeadingSlug("Install Guide v2!")).toBe("install-guide-v2");
    expect(markdownHeadingSlug("日本語の 見出し")).toBe("日本語の-見出し");
  });

  // Given: id付きの対象要素、name付きの対象要素、スクロール可能な本文
  // When: fragmentへ移動する
  // Then: 最初に一致した要素を先頭へスクロールし、空fragmentは本文先頭へ戻す
  it("Scenario: Markdown fragmentを対象要素へスクロールする", () => {
    const article = document.createElement("article");
    const byId = document.createElement("h2");
    byId.id = "install";
    const byName = document.createElement("a");
    byName.setAttribute("name", "legacy");
    const articleScroll = vi.fn();
    const idScroll = vi.fn();
    const nameScroll = vi.fn();
    article.scrollIntoView = articleScroll;
    byId.scrollIntoView = idScroll;
    byName.scrollIntoView = nameScroll;
    article.append(byId, byName);

    expect(scrollMarkdownFragment(article, "install")).toBe(true);
    expect(idScroll).toHaveBeenCalledWith({ block: "start", inline: "nearest" });
    expect(scrollMarkdownFragment(article, "legacy")).toBe(true);
    expect(nameScroll).toHaveBeenCalledWith({ block: "start", inline: "nearest" });
    expect(scrollMarkdownFragment(article, "missing")).toBe(false);
    expect(scrollMarkdownFragment(article, "")).toBe(true);
    expect(articleScroll).toHaveBeenCalledWith({ block: "start", inline: "nearest" });
  });

  // Given: outer範囲`0..3`内にinner範囲`1..2`とnext範囲`3..4`を配置
  // When: `markdownHighlightTargets`を呼ぶ
  // Then: `[inner, next]`だけを返す
  it("Scenario: 連なるMarkdownブロックは最も内側の要素だけを選択対象にする", () => {
    const outer = document.createElement("div");
    outer.dataset.sourceStart = "0";
    outer.dataset.sourceEnd = "3";
    const inner = document.createElement("p");
    inner.dataset.sourceStart = "1";
    inner.dataset.sourceEnd = "2";
    outer.appendChild(inner);
    const next = document.createElement("p");
    next.dataset.sourceStart = "3";
    next.dataset.sourceEnd = "4";

    expect(markdownHighlightTargets([outer, inner, next])).toEqual([inner, next]);
  });

  // Given: キャレットが3行目だけにある選択
  // When: `markdownBlockSelected`を範囲`3..4`/`4..5`で呼ぶ
  // Then: 前者は`true`、後者は`false`
  it("Scenario: キャレットだけの選択は該当するMarkdownブロックを選択状態にする", () => {
    const selection = {
      start: { line: 3, col: 2 },
      end: { line: 3, col: 2 },
    };

    expect(markdownBlockSelected(selection, 3, 4)).toBe(true);
    expect(markdownBlockSelected(selection, 4, 5)).toBe(false);
  });

  // Given: ソース `# hello` に対応する見出しDOMと4列目・0列目（記号上）のキャレット
  // When: `resolveMarkdownCaretTarget`を呼ぶ
  // Then: 本文DOMを分割せず `he` の直後（offset=2, onSyntax=false）と記号上（offset=0, onSyntax=true）を解決する
  it("Scenario: 本文DOMを分割せずにMarkdownキャレット位置と構文記号上を解決する", () => {
    const article = document.createElement("article");
    const heading = document.createElement("h1");
    heading.dataset.sourceStart = "0";
    heading.dataset.sourceEnd = "1";
    const text = document.createElement("span");
    text.dataset.sourceOffsetStart = "2";
    text.dataset.sourceOffsetEnd = "7";
    text.textContent = "hello";
    heading.appendChild(text);
    article.appendChild(heading);

    const bodyTarget = resolveMarkdownCaretTarget(article, "# hello", {
      start: { line: 0, col: 4 },
      end: { line: 0, col: 4 },
    });
    expect(bodyTarget?.kind).toBe("text");
    expect(bodyTarget?.displayOffset).toBe(2);
    expect(bodyTarget?.onSyntax).toBe(false);
    expect(article.querySelector(".viewer-markdown-caret")).toBeNull();
    expect(text.childNodes).toHaveLength(1);

    const syntaxTarget = resolveMarkdownCaretTarget(article, "# hello", {
      start: { line: 0, col: 0 },
      end: { line: 0, col: 0 },
    });
    expect(syntaxTarget?.kind).toBe("text");
    expect(syntaxTarget?.displayOffset).toBe(0);
    expect(syntaxTarget?.onSyntax).toBe(true);
  });

  // Given: source範囲`4..6`の要素と4行目のキャレット
  // When: `scrollMarkdownCaret`を既定（nearest）と明示（center）で呼ぶ
  // Then: 既定は nearest、ジャンプ指定時は center でスクロールする
  it("Scenario: キャレット行を通常時はnearest、ジャンプ時はcenterでスクロールする", () => {
    const target = document.createElement("p");
    target.dataset.sourceStart = "4";
    target.dataset.sourceEnd = "6";
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;

    scrollMarkdownCaret([target], {
      start: { line: 4, col: 0 },
      end: { line: 4, col: 3 },
    });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });

    scrollMarkdownCaret([target], {
      start: { line: 4, col: 0 },
      end: { line: 4, col: 3 },
    }, "center");
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "center", inline: "nearest" });
  });

  // Given: 範囲`0..2`と`4..6`の間の空行3
  // When: `scrollMarkdownCaret`をcenter指定で呼ぶ
  // Then: 後続要素だけを中央スクロールし、先行要素は呼ばない
  it("Scenario: 空行では最寄りのMarkdownブロックをスクロールする", () => {
    const before = document.createElement("p");
    before.dataset.sourceStart = "0";
    before.dataset.sourceEnd = "2";
    const after = document.createElement("p");
    after.dataset.sourceStart = "4";
    after.dataset.sourceEnd = "6";
    const beforeScroll = vi.fn();
    const afterScroll = vi.fn();
    before.scrollIntoView = beforeScroll;
    after.scrollIntoView = afterScroll;

    scrollMarkdownCaret([before, after], {
      start: { line: 3, col: 0 },
      end: { line: 3, col: 0 },
    }, "center");

    expect(beforeScroll).not.toHaveBeenCalled();
    expect(afterScroll).toHaveBeenCalledWith({ block: "center", inline: "nearest" });
  });

  // Feature: Markdownリンククリック時のデフォルト遷移抑止
  // Scenario: 通常クリックと非対応スキームのCtrl+クリックでもデフォルト遷移を抑止する
  // Given: 外部リンクとmailtoリンクを含むMarkdownプレビューDOM
  // When: CtrlなしクリックとmailtoのCtrl+クリックをそれぞれ発火する
  // Then: いずれもdefaultPreventedになり、許可されていない遷移ハンドラは呼ばれない
  it("Scenario: 通常クリックや非対応スキームでもデフォルト遷移を抑止する", () => {
    const content = document.createElement("div");
    const external = document.createElement("a");
    external.href = "https://example.com";
    const mailto = document.createElement("a");
    mailto.href = "mailto:test@example.com";
    const emptyHref = document.createElement("a");
    emptyHref.setAttribute("href", "");
    content.append(external, mailto, emptyHref);

    const onOpenExternal = vi.fn();
    const onPostInlineLink = vi.fn();
    const bind = (anchor: HTMLAnchorElement, isInlineViewer: boolean) => {
      anchor.addEventListener("click", (event) => {
        handleMarkdownLinkClick(event, {
          content,
          currentSourcePath: "C:\\work\\memo.md",
          currentArchivePath: null,
          isInlineViewer,
          onOpenExternal,
          onPostInlineLink,
        });
      });
    };

    const plainClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    bind(external, true);
    external.dispatchEvent(plainClick);
    expect(plainClick.defaultPrevented).toBe(true);
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(onPostInlineLink).not.toHaveBeenCalled();

    const mailtoCtrlClick = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    bind(mailto, false);
    mailto.dispatchEvent(mailtoCtrlClick);
    expect(mailtoCtrlClick.defaultPrevented).toBe(true);
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(onPostInlineLink).not.toHaveBeenCalled();

    const emptyClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    bind(emptyHref, true);
    emptyHref.dispatchEvent(emptyClick);
    expect(emptyClick.defaultPrevented).toBe(true);
    expect(onOpenExternal).not.toHaveBeenCalled();
    expect(onPostInlineLink).not.toHaveBeenCalled();
  });

  // Feature: Markdownリンククリック時の許可済み遷移
  // Scenario: Ctrl+クリックした外部リンクは許可ハンドラへ委譲する
  // Given: HTTPSリンクを含むMarkdownプレビューDOM
  // When: 非インラインビューアでCtrl+クリックする
  // Then: defaultPreventedになりonOpenExternalが呼ばれる
  it("Scenario: Ctrl+クリックした外部リンクを許可ハンドラへ委譲する", () => {
    const content = document.createElement("div");
    const external = document.createElement("a");
    external.href = "https://example.com/docs";
    content.append(external);

    const onOpenExternal = vi.fn();
    const onPostInlineLink = vi.fn();
    const ctrlClick = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    external.addEventListener("click", (event) => {
      handleMarkdownLinkClick(event, {
        content,
        currentSourcePath: "C:\\work\\memo.md",
        currentArchivePath: null,
        isInlineViewer: false,
        onOpenExternal,
        onPostInlineLink,
      });
    });
    external.dispatchEvent(ctrlClick);

    expect(ctrlClick.defaultPrevented).toBe(true);
    expect(onOpenExternal).toHaveBeenCalledWith("https://example.com/docs");
    expect(onPostInlineLink).not.toHaveBeenCalled();
  });

  // Feature: DOM Clobbering 防止プレフィックス付きフラグメント遷移
  // Scenario: user-content- プレフィックス付きの id / name 要素へフラグメント名でスクロールする
  // Given: user-content-install と name="user-content-legacy" を持つ article
  // When: scrollMarkdownFragment(article, "install") と "legacy" を呼ぶ
  // Then: いずれも対応要素へ scrollIntoView して true を返す
  it("Scenario: user-content- プレフィックス付きの id と name へフラグメント遷移する", () => {
    const article = document.createElement("article");
    const heading = document.createElement("h2");
    heading.id = "user-content-install";
    const headingScroll = vi.fn();
    heading.scrollIntoView = headingScroll;
    const anchor = document.createElement("a");
    anchor.setAttribute("name", "user-content-legacy");
    const anchorScroll = vi.fn();
    anchor.scrollIntoView = anchorScroll;
    article.append(heading, anchor);

    expect(scrollMarkdownFragment(article, "install")).toBe(true);
    expect(headingScroll).toHaveBeenCalledOnce();
    expect(scrollMarkdownFragment(article, "legacy")).toBe(true);
    expect(anchorScroll).toHaveBeenCalledOnce();
  });

  // Feature: Markdownプレビュー編集のオーバーレイキャレットとインラインフラグメント遷移
  // Scenario: オーバーレイキャレットは本文DOMを変えず構文記号上スタイルを切り替え、インライン同一文書リンクはCtrl+クリックでのみ遷移する
  // Given: 見出しとフラグメントリンクを含むインラインMarkdownプレビューDOM
  // When: 記号上と本文上でrenderMarkdownOverlayを呼び、リンクを通常クリックとCtrl+クリックする
  // Then: 本文テキストノードは分割されず、記号上のみis-syntaxが付与され、リンクはCtrl+クリック時のみスクロールする
  it("Scenario: オーバーレイキャレット描画とインライン同一文書リンクのCtrl+クリック規則を守る", () => {
    const content = document.createElement("div");
    const article = document.createElement("article");
    const heading = document.createElement("h1");
    heading.id = "user-content-sec";
    heading.dataset.sourceStart = "0";
    heading.dataset.sourceEnd = "1";
    const span = document.createElement("span");
    span.dataset.sourceOffsetStart = "2";
    span.dataset.sourceOffsetEnd = "5";
    span.textContent = "sec";
    heading.append(span);
    const headingScroll = vi.fn();
    heading.scrollIntoView = headingScroll;
    const link = document.createElement("a");
    link.setAttribute("href", "#sec");
    article.append(heading, link);
    const overlay = document.createElement("div");
    content.append(article, overlay);

    renderMarkdownOverlay(article, overlay, content, "# sec", { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, true);
    expect(span.childNodes).toHaveLength(1);
    expect(overlay.querySelector(".viewer-markdown-caret-overlay.is-syntax")?.getAttribute("data-syntax-caret")).toBe("true");

    renderMarkdownOverlay(article, overlay, content, "# sec", { start: { line: 0, col: 3 }, end: { line: 0, col: 3 } }, false);
    const bodyCaret = overlay.querySelector(".viewer-markdown-caret-overlay");
    expect(bodyCaret?.classList.contains("is-syntax")).toBe(false);
    expect(bodyCaret?.classList.contains("is-inactive")).toBe(true);

    link.addEventListener("click", (event) => {
      handleMarkdownLinkClick(event, {
        content,
        currentSourcePath: "C:\\work\\memo.md",
        currentArchivePath: null,
        isInlineViewer: true,
        onOpenExternal: vi.fn(),
        onPostInlineLink: vi.fn(),
      });
    });
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(headingScroll).not.toHaveBeenCalled();

    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(headingScroll).toHaveBeenCalledOnce();
  });

  // Feature: インラインMarkdownプレビュー編集における数式の不可分単位扱い
  // Scenario: 数式要素の内部ソースオフセットでは構文キャレットになり、選択時は単一矩形で覆われる
  // Given: 前後にテキストを持つ数式要素 [data-math-latex] がある
  // When: 数式ソース内部オフセットで resolveMarkdownCaretTarget と renderMarkdownOverlay を呼ぶ
  // Then: kind="math"・onSyntax=true となり、数式を含む選択では単一の選択矩形が描画される
  it("Scenario: 数式要素はインライン編集で不可分1単位として扱われる", () => {
    const source = "前$a_1$後";
    const content = document.createElement("div");
    const article = document.createElement("article");
    const p = document.createElement("p");
    const mathEl = document.createElement("span");
    mathEl.setAttribute("data-math-latex", "a_1");
    mathEl.setAttribute("data-source-offset-start", "1");
    mathEl.setAttribute("data-source-offset-end", "6");
    mathEl.getBoundingClientRect = () => ({
      left: 20, top: 10, right: 60, bottom: 30, width: 40, height: 20, x: 20, y: 10, toJSON: () => ({}),
    });
    p.append(mathEl);
    article.append(p);
    const overlay = document.createElement("div");
    content.append(article, overlay);

    const insideTarget = resolveMarkdownCaretTarget(article, source, {
      start: { line: 0, col: 3 },
      end: { line: 0, col: 3 },
    });
    expect(insideTarget?.kind).toBe("math");
    expect(insideTarget?.onSyntax).toBe(true);

    renderMarkdownOverlay(
      article,
      overlay,
      content,
      source,
      { start: { line: 0, col: 1 }, end: { line: 0, col: 6 } },
      true,
    );
    expect(overlay.querySelectorAll(".viewer-markdown-selection-rect")).toHaveLength(1);
  });

  // Feature: Markdown プレビュー編集の座標→オフセット二分探索
  // Scenario: 長文テキストノードでも 1 文字線形走査せず二分探索で O(log N) 回数以内に正確な列を特定する
  // Given: 200 文字のテキストノードを持つマッピング済み段落
  // When: 123 文字目付近の座標で markdownPositionFromPoint を呼ぶ
  // Then: col=123 を返し、range.getClientRects() の呼び出し回数は線形走査（201回）より大幅に少ない
  it("Scenario: 長文テキストノードの座標解決を二分探索で O(log N) に抑える", () => {
    const source = "a".repeat(200);
    const article = document.createElement("article");
    const p = document.createElement("p");
    p.setAttribute("data-source-offset-start", "0");
    p.setAttribute("data-source-offset-end", "200");
    p.textContent = source;
    p.getBoundingClientRect = () => ({
      left: 0, top: 0, right: 1600, bottom: 20, width: 1600, height: 20, x: 0, y: 0, toJSON: () => ({}),
    });
    article.append(p);

    let rectCalls = 0;
    const origCreateRange = document.createRange.bind(document);
    const createRangeSpy = vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = origCreateRange();
      range.getClientRects = (() => {
        rectCalls += 1;
        const x = range.startOffset * 8;
        return [{
          left: x, top: 0, right: x + 1, bottom: 20, width: 1, height: 20, x, y: 0, toJSON: () => ({}),
        }] as unknown as DOMRectList;
      });
      return range;
    });

    try {
      const pos = markdownPositionFromPoint(article, source, 123 * 8 + 1, 10);
      expect(pos).toEqual({ line: 0, col: 123 });
      expect(rectCalls).toBeLessThan(25);
    } finally {
      createRangeSpy.mockRestore();
    }
  });
});
