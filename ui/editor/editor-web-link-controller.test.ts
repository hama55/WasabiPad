// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorWebLinkController, type EditorWebLinkHost } from "./editor-web-link-controller";
import { WEB_LINK_HIDE_DELAY_MS } from "./web-link";

function makeDomRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function createFixture(options?: {
  lines?: string[];
  peekReturnsUndefined?: boolean;
  wrap?: boolean;
  scrollTopOffset?: number;
  suppressed?: boolean;
  openExternalUrl?: (url: string) => Promise<void>;
}) {
  const host = document.createElement("div");
  host.className = "ve";
  const scroll = document.createElement("div");
  scroll.className = "ve-scroll";
  const inner = document.createElement("div");
  inner.className = "ve-inner";
  const linesLayer = document.createElement("div");
  linesLayer.className = "ve-lines";
  inner.appendChild(linesLayer);
  scroll.appendChild(inner);
  host.appendChild(scroll);
  document.body.appendChild(host);

  const scrollTopOffset = options?.scrollTopOffset ?? 0;
  host.getBoundingClientRect = () => makeDomRect(0, 0, 500, 300);
  scroll.getBoundingClientRect = () => makeDomRect(40, scrollTopOffset, 460, 300 - scrollTopOffset);
  inner.getBoundingClientRect = () => makeDomRect(40, scrollTopOffset, 460, 300 - scrollTopOffset);
  Object.defineProperty(scroll, "clientWidth", { value: 460, configurable: true });
  Object.defineProperty(scroll, "clientHeight", { value: 300 - scrollTopOffset, configurable: true });

  const lines = options?.lines ?? ["see https://example.com/docs here"];
  const lineEls: HTMLElement[] = lines.map((text, idx) => {
    const div = document.createElement("div");
    div.className = "ve-line";
    div.dataset.line = String(idx);
    div.textContent = text;
    linesLayer.appendChild(div);
    return div;
  });

  let suppressed = options?.suppressed ?? false;
  const openExternalUrl = vi.fn(options?.openExternalUrl ?? (async () => {}));
  const dispatch = vi.fn((_message: string, operation: () => void | Promise<unknown>) => {
    void Promise.resolve().then(operation).catch(() => {});
  });

  const controllerHost: EditorWebLinkHost = {
    host,
    scroll,
    inner,
    lineCache: {
      peek: (line: number) => (options?.peekReturnsUndefined ? undefined : lines[line]),
    },
    get lineCount() { return lines.length; },
    get wrap() { return options?.wrap ?? false; },
    get scaleMode() { return false; },
    get lineHeight() { return 20; },
    get viewTopLine() { return 0; },
    lineElem: (line: number) => lineEls[line] ?? null,
    isSuppressed: () => suppressed,
    openExternalUrl,
    dispatch,
  };

  const controller = new EditorWebLinkController(controllerHost);
  const button = host.querySelector<HTMLButtonElement>(".ve-link-btn")!;
  button.getBoundingClientRect = () => makeDomRect(0, 0, 84, 22);

  return {
    host,
    scroll,
    inner,
    linesLayer,
    lineEls,
    button,
    controller,
    openExternalUrl,
    dispatch,
    setSuppressed: (next: boolean) => { suppressed = next; },
    cleanup: () => {
      controller.dispose();
      host.remove();
    },
  };
}

describe("Feature: エディタ本文の外部リンクホバー制御", () => {
  let originalGetClientRects: typeof Range.prototype.getClientRects;

  beforeEach(() => {
    originalGetClientRects = Range.prototype.getClientRects;
  });

  afterEach(() => {
    Range.prototype.getClientRects = originalGetClientRects;
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  // Feature: エディタ本文の外部リンクホバー制御
  // Scenario: 通常時は装飾とボタンを出さず、URLホバー時のみハイライトとボタンを表示する
  // Given: URLを含む表示行があり、ホバー前の状態である
  // When: URL矩形上に mousemove する
  // Then: 初期状態は .ve-link-hl 0件・button.hidden=true で、ホバー後のみ .ve-link-hl と「リンクを開く」ボタンが表示される
  it("Scenario: 通常時は装飾とボタンを出さずURLホバー時のみハイライトとボタンを表示する", () => {
    const f = createFixture({ lines: ["a", "b", "c", "see https://example.com/docs here"] });
    try {
      Range.prototype.getClientRects = () => [makeDomRect(80, 60, 160, 18)] as unknown as DOMRectList;

      expect(f.host.querySelectorAll(".ve-link-hl")).toHaveLength(0);
      expect(f.button.hidden).toBe(true);

      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 68, bubbles: true }));
      expect(f.host.querySelectorAll(".ve-link-hl")).toHaveLength(1);
      expect(f.button.hidden).toBe(false);
      expect(f.button.textContent).toBe("リンクを開く");
      expect(f.button.title).toBe("https://example.com/docs");
      expect(f.button.getAttribute("aria-label")).toBe("リンクを開く: https://example.com/docs");
      expect(f.button.dataset.placement).toBe("above");
    } finally {
      f.cleanup();
    }
  });

  // Feature: エディタ本文の外部リンクホバー制御
  // Scenario: 折り返しURLは全視覚行をハイライトし、カーソルのある視覚行基準でボタンを配置する
  // Given: 複数視覚行に折り返されたURLがある
  // When: 1行目から2行目へ mousemove する
  // Then: ハイライトは全視覚行に描画され、ボタン位置が1行目基準から2行目基準へ更新される
  it("Scenario: 折り返しURLは全視覚行をハイライトしカーソルのある視覚行基準でボタンを配置する", () => {
    const f = createFixture({ wrap: true });
    try {
      Range.prototype.getClientRects = () =>
        [
          makeDomRect(180, 60, 200, 18),
          makeDomRect(50, 80, 120, 18),
        ] as unknown as DOMRectList;

      f.lineEls[0].dispatchEvent(new MouseEvent("mousemove", { clientX: 200, clientY: 68, bubbles: true }));
      expect(f.host.querySelectorAll(".ve-link-hl")).toHaveLength(2);
      const topRow1 = f.button.style.top;
      const leftRow1 = f.button.style.left;

      f.lineEls[0].dispatchEvent(new MouseEvent("mousemove", { clientX: 80, clientY: 88, bubbles: true }));
      expect(f.host.querySelectorAll(".ve-link-hl")).toHaveLength(2);
      expect(f.button.style.top).not.toBe(topRow1);
      expect(f.button.style.left).not.toBe(leftRow1);
      expect(f.button.style.top).toBe("56px");
    } finally {
      f.cleanup();
    }
  });

  // Feature: エディタ本文の外部リンクホバー制御
  // Scenario: 上端に収まらないURL（検索バー展開時含む）ではボタンを下に反転する
  // Given: scrollRect.top - hostRect.top が 40px で1行目URLが上端付近にある
  // When: URL上に mousemove する
  // Then: button.dataset.placement が "below" になり、検索バー領域と重ならない
  it("Scenario: 上端に収まらないURLではボタンを下に反転する", () => {
    const f = createFixture({ scrollTopOffset: 40 });
    try {
      Range.prototype.getClientRects = () => [makeDomRect(80, 42, 160, 18)] as unknown as DOMRectList;
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 50, bubbles: true }));
      expect(f.button.hidden).toBe(false);
      expect(f.button.dataset.placement).toBe("below");
      expect(parseInt(f.button.style.top, 10)).toBeGreaterThanOrEqual(60);
    } finally {
      f.cleanup();
    }
  });

  // Feature: エディタ本文の外部リンクホバー制御
  // Scenario: URL外の余白や未取得行プレースホルダ("…")では表示しない
  // Given: URL末尾右の空白座標および lineCache.peek が undefined の行がある
  // When: それらの上に mousemove する
  // Then: ハイライトとボタンは表示されない
  it("Scenario: URL外の余白や未取得行プレースホルダでは表示しない", () => {
    const f = createFixture();
    try {
      Range.prototype.getClientRects = () => [makeDomRect(80, 0, 160, 18)] as unknown as DOMRectList;
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 300, clientY: 10, bubbles: true }));
      expect(f.button.hidden).toBe(true);
      expect(f.host.querySelectorAll(".ve-link-hl")).toHaveLength(0);
    } finally {
      f.cleanup();
    }

    const fUnloaded = createFixture({ lines: ["…"], peekReturnsUndefined: true });
    try {
      Range.prototype.getClientRects = () => [makeDomRect(80, 0, 160, 18)] as unknown as DOMRectList;
      fUnloaded.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 100, clientY: 10, bubbles: true }));
      expect(fUnloaded.button.hidden).toBe(true);
    } finally {
      fUnloaded.cleanup();
    }
  });

  // Feature: エディタ本文の外部リンクホバー制御
  // Scenario: リンク↔ボタン移動の250ms猶予と、空白移動で延長されないこと
  // Given: URLホバーでボタンが表示中であり fakeTimers を有効にしている
  // When: 空白へ離れて100ms後にボタンへ入り、ボタンから離れて200msでURLへ戻り、最後に離れて空白上を連続移動しながら250ms経過させる
  // Then: 猶予内移動では消えず、空白上を連続 mousemove してもタイマーは延長されず250ms経過後に閉じる
  it("Scenario: リンク↔ボタン移動の250ms猶予と空白移動で延長されないこと", () => {
    vi.useFakeTimers();
    const f = createFixture();
    try {
      Range.prototype.getClientRects = () => [makeDomRect(80, 0, 160, 18)] as unknown as DOMRectList;
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 10, bubbles: true }));
      expect(f.button.hidden).toBe(false);

      // URLから空白へ離れて100ms後にボタンへ入る
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 300, clientY: 10, bubbles: true }));
      vi.advanceTimersByTime(100);
      f.button.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
      vi.advanceTimersByTime(WEB_LINK_HIDE_DELAY_MS);
      expect(f.button.hidden).toBe(false);

      // ボタンから離れて200ms後にURLへ戻る
      f.button.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
      vi.advanceTimersByTime(200);
      expect(f.button.hidden).toBe(false);
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 10, bubbles: true }));
      vi.advanceTimersByTime(WEB_LINK_HIDE_DELAY_MS);
      expect(f.button.hidden).toBe(false);

      // 空白へ離れ、途中で連続 mousemove しても延長されず250msで閉じる
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 300, clientY: 10, bubbles: true }));
      vi.advanceTimersByTime(150);
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 310, clientY: 10, bubbles: true }));
      vi.advanceTimersByTime(100);
      expect(f.button.hidden).toBe(true);
      expect(f.host.querySelectorAll(".ve-link-hl")).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });

  // Feature: エディタ本文の外部リンクホバー制御
  // Scenario: ボタンのmousedownはフォーカスを奪わず、clickでopenExternalUrlを呼び即閉じる
  // Given: URLホバーでボタンが表示中である
  // When: ボタンへ mousedown と click を送る
  // Then: mousedown は preventDefault され、click で openExternalUrl(url) が1回呼ばれボタンが即閉じる
  it("Scenario: ボタンのmousedownはフォーカスを奪わずclickでopenExternalUrlを呼び即閉じる", async () => {
    const f = createFixture();
    try {
      Range.prototype.getClientRects = () => [makeDomRect(80, 0, 160, 18)] as unknown as DOMRectList;
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 10, bubbles: true }));

      const md = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      f.button.dispatchEvent(md);
      expect(md.defaultPrevented).toBe(true);

      f.button.click();
      expect(f.button.hidden).toBe(true);
      await Promise.resolve();
      expect(f.dispatch).toHaveBeenCalledWith("既定のブラウザで開けませんでした", expect.any(Function));
      expect(f.openExternalUrl).toHaveBeenCalledTimes(1);
      expect(f.openExternalUrl).toHaveBeenCalledWith("https://example.com/docs");
    } finally {
      f.cleanup();
    }
  });

  // Feature: エディタ本文の外部リンクホバー制御
  // Scenario: 抑止条件中は即閉じ、抑止中は再表示されない
  // Given: URLホバーでボタンが表示中である
  // When: 抑止状態にして mousemove または hide を行う
  // Then: 即座に閉じ、抑止解除まで再表示されない
  it("Scenario: 抑止条件中は即閉じ再表示されない", () => {
    const f = createFixture();
    try {
      Range.prototype.getClientRects = () => [makeDomRect(80, 0, 160, 18)] as unknown as DOMRectList;
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 10, bubbles: true }));
      expect(f.button.hidden).toBe(false);

      f.setSuppressed(true);
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 10, bubbles: true }));
      expect(f.button.hidden).toBe(true);
      expect(f.host.querySelectorAll(".ve-link-hl")).toHaveLength(0);

      // 左ボタン押下中(ドラッグ選択中)も即閉じる
      f.setSuppressed(false);
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 10, bubbles: true }));
      expect(f.button.hidden).toBe(false);
      f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 125, clientY: 10, buttons: 1, bubbles: true }));
      expect(f.button.hidden).toBe(true);
    } finally {
      f.cleanup();
    }
  });

  // Feature: エディタ本文の外部リンクホバー制御
  // Scenario: disposeでタイマー・リスナ・DOM要素を破棄する
  // Given: 消去タイマー稼働中のコントローラがある
  // When: dispose() を呼んで250ms進める
  // Then: .ve-link-layer と .ve-link-btn がDOMから削除され、以後の mousemove やタイマー発火で何も起きない
  it("Scenario: disposeでタイマー・リスナ・DOM要素を破棄する", () => {
    vi.useFakeTimers();
    const f = createFixture();
    Range.prototype.getClientRects = () => [makeDomRect(80, 0, 160, 18)] as unknown as DOMRectList;
    f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 10, bubbles: true }));
    f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 300, clientY: 10, bubbles: true }));

    f.controller.dispose();
    vi.advanceTimersByTime(WEB_LINK_HIDE_DELAY_MS * 2);
    expect(f.host.querySelector(".ve-link-layer")).toBeNull();
    expect(f.host.querySelector(".ve-link-btn")).toBeNull();
    f.scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 120, clientY: 10, bubbles: true }));
    expect(f.host.querySelector(".ve-link-btn")).toBeNull();
    f.host.remove();
  });
});
