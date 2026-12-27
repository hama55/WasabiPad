// @vitest-environment jsdom
import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { readClipboardText, writeClipboardText } = vi.hoisted(() => ({
  readClipboardText: vi.fn(async () => ""),
  writeClipboardText: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: readClipboardText,
  writeText: writeClipboardText,
}));
const { loadSettings, updateSetting } = vi.hoisted(() => ({
  loadSettings: vi.fn(async () => "{}"),
  updateSetting: vi.fn(async () => {}),
}));
vi.mock("../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api")>(),
  loadSettings,
  updateSetting,
}));
import { fakeDocument } from "./fake-document";
import { installDomStubs, settle } from "../shared/test-doubles";
import { VirtualEditor, type EditorPorts } from "./editor";
import { initSettings, setSetting } from "../settings/settings";
import { promptFields as promptFieldsImpl } from "../shared/prompt";
import type { RegisteredCommandMenuPorts } from "../settings/registered-command-menu";
import { MENU_ICON } from "../shared/menu-icons";
import { loadRegisteredStrings } from "../settings/registered-strings";
import { readDiagramSvg } from "../shared/diagram";

installDomStubs();

describe("Feature: 全選択時の表示位置維持", () => {
  // Given: 長文または短文を縦横スクロールし、折返しの有無を設定している
  // When: Ctrl+A または本文メニューからすべて選択する
  // Then: 全文をコピーでき、縦横の表示位置を維持する
  it.each([
    ["Ctrl+A・長文", false, false, 40],
    ["本文メニュー・長文", true, false, 40],
    ["Ctrl+A・折返し", false, true, 40],
    ["本文メニュー・折返し", true, true, 40],
    ["Ctrl+A・短文", false, false, 1],
  ] as const)("Scenario: %sで全文選択しても表示位置を変えない", async (_name, menu, wrap, count) => {
    const text = Array.from({ length: count }, (_, i) => `line ${i} ${"x".repeat(100)}`).join("\n");
    const { editor, host, press } = mount(text);
    editor.open(count, false);
    editor.setWrap(wrap);
    await settle();
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    if (menu) {
      scroll.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }));
    }
    scroll.scrollTop = count > 1 ? 207 : 0;
    scroll.scrollLeft = wrap ? 0 : 35;
    scroll.dispatchEvent(new Event("scroll"));
    await settle();
    const before = editor.captureViewState();
    const top = scroll.scrollTop;
    const left = scroll.scrollLeft;
    if (menu) {
      [...dropdown.querySelectorAll<HTMLElement>(".dd-label")]
        .find((item) => item.textContent === "すべて選択")!.click();
    } else {
      press("a", { ctrlKey: true });
    }
    await settle();
    expect(scroll.scrollTop).toBe(top);
    expect(scroll.scrollLeft).toBe(left);
    expect(editor.captureViewState()).toMatchObject({
      topLine: before.topLine, wrapIntraLinePx: before.wrapIntraLinePx,
      anchor: { line: 0, col: 0 }, caret: { line: count - 1, col: count > 1 ? 108 : 107 },
    });
    press("c", { ctrlKey: true });
    await vi.waitFor(() => expect(writeClipboardText).toHaveBeenLastCalledWith(text));
    dropdown.remove();
  });
});

describe("Feature: エディタ全て検索", () => {
  it("Scenario: ゼロ幅一致の単発置換後は次の行へ進む", async () => {
    // Given: 2行の本文と行末に一致する正規表現
    const { editor, doc, host } = mount("ab\ncd");
    doc.client.findStep = async (_pat, from) => ({ kind: "Found", start: { line: from.line, col: 2 }, end: { line: from.line, col: 2 } });
    editor.open(2, false);
    await settle();
    editor.openSearch();
    host.querySelector<HTMLInputElement>(".ve-find-regex input")!.checked = true;
    const input = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    input.value = "$";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    // When: 空文字で単発置換する
    host.querySelector<HTMLButtonElement>(".ve-rep-next")!.click();
    await settle();
    // Then: 同じ行末を繰り返さず次行の一致へ進む
    expect(editor.captureViewState().caret).toEqual({ line: 1, col: 2 });
  });
  // Given: 未保存の本文に同じ行の2箇所と別の行の一致がある
  // When: 全て検索の結果を選び、本文を編集する
  // Then: 選んだ一致範囲へ移動し、一覧が編集後の本文に追従する
  it("Scenario: 一致ごとの一覧から移動し未保存の編集へ追従する", async () => {
    const { editor, host, type } = mount("猫 foo foo\nfoo");
    editor.open(2, false);
    editor.openSearch();
    const search = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    search.value = "foo";
    search.dispatchEvent(new Event("input"));
    host.querySelector<HTMLButtonElement>(".ve-find-all")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(2));
    // 1行目のグループを展開して2件目の子行（列 7）を選ぶ
    document.querySelector<HTMLButtonElement>(".editor-search-result-group")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(4));
    const rows = document.querySelectorAll<HTMLButtonElement>(".editor-search-result");
    expect(rows[2].textContent).toContain("列 7");
    rows[2].click();
    expect(editor.captureViewState()).toMatchObject({ anchor: { line: 0, col: 6 }, caret: { line: 0, col: 9 } });
    type("bar");
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(2));
    document.querySelector<HTMLButtonElement>(".editor-search-results-close")!.click();
    expect(host.querySelector<HTMLElement>(".ve-find")!.hidden).toBe(false);
  });

  // Given: 結果パネルが開いている文書
  // When: 別の文書へ切り替えて検索欄を消去する
  // Then: 同じパネルが切替先へ追従し、空欄時は一覧と強調を解除する
  it("Scenario: 文書切替と検索消去へ単一パネルが追従する", async () => {
    const { editor, doc, host } = mount("foo foo");
    editor.open(1, false);
    editor.openSearch();
    const search = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    search.value = "foo";
    search.dispatchEvent(new Event("input"));
    host.querySelector<HTMLButtonElement>(".ve-find-all")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(1));
    expect(document.querySelector(".editor-search-result-count")?.textContent).toBe("(2)");
    await doc.client.edit({ line: 0, col: 0 }, { line: 0, col: 7 }, { line: 0, col: 0 }, "別文書 foo", false);
    editor.open(1, false);
    await vi.waitFor(() => expect(document.querySelector(".editor-search-result")?.textContent).toContain("別文書"));
    expect(document.querySelectorAll(".editor-search-result")).toHaveLength(1);
    host.querySelector<HTMLButtonElement>(".ve-find-all")!.click();
    expect(document.querySelectorAll(".editor-search-results")).toHaveLength(1);
    host.querySelector<HTMLButtonElement>(".ve-find-field .search-input-clear")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(0));
    expect(editor.captureFindHighlightQuery()).toBeNull();
  });

  // Feature: エディタ全て検索パネルのフォーカス維持とエディタ追従
  // Scenario: 検索結果行をマウスクリック後に上下キーでエディタ表示が連動し、上下以外のキーでエディタへフォーカスが移る
  // Given: 2行にそれぞれ一致がある文書で結果パネルを開いている
  // When: 1行目の結果行をマウスクリックし、ArrowDown を送り、続けて文字キーを送る
  // Then: ArrowDown で結果一覧フォーカスを維持したままエディタも2行目へ移動し、文字キー押下でエディタへフォーカスが移る
  it("Scenario: 結果一覧の上下移動にエディタ表示が連動し、上下以外のキーでエディタへフォーカスが移る", async () => {
    const { editor, host } = mount("foo one\nfoo two");
    editor.open(2, false);
    editor.openSearch();
    const search = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    search.value = "foo";
    search.dispatchEvent(new Event("input"));
    host.querySelector<HTMLButtonElement>(".ve-find-all")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(2));

    const list = document.querySelector<HTMLElement>(".editor-search-results-list")!;
    const editorInput = host.querySelector<HTMLTextAreaElement>(".ve-input")!;
    const rows = document.querySelectorAll<HTMLButtonElement>(".editor-search-result");
    rows[0].click();

    expect(document.activeElement).toBe(list);
    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 3 });

    // ArrowDown: 結果一覧の選択とエディタ表示の両方が2行目へ移動し、フォーカスは一覧に留まる
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('[aria-selected="true"] .editor-search-result-position')?.textContent).toBe("2"));
    expect(document.activeElement).toBe(list);
    expect(editor.captureViewState().caret).toEqual({ line: 1, col: 3 });

    // 上下以外のキー: エディタへフォーカスが移動する
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(editorInput);
  });
});

function mount(
  initial: string,
  saveImage?: EditorPorts["saveImage"],
  overrides: Partial<Pick<EditorPorts, "openExternalUrl" | "revealInExplorer" | "openInNewTab" | "openInNewWindow" | "openAs" | "registeredCommandPorts" | "openViewer" | "updateViewer" | "closeViewer" | "togglePreview" | "prepareDiagram">> = {},
) {
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const doc = fakeDocument(initial);
  const events = {
    lineCount: 0,
    cursor: [0, 0] as [number, number],
    fontChanges: [] as { family: string; size: number; changed: "family" | "size" | "both" }[],
    errors: [] as { message: string; error: unknown }[],
  };
  const ports: EditorPorts = {
    onDocChange: (lineCount) => { events.lineCount = lineCount; },
    onCursor: (line, col) => { events.cursor = [line, col]; },
    onFontChange: (family, size, changed) => { events.fontChanges.push({ family, size, changed }); },
    openExternally: () => {},
    openExternalUrl: overrides.openExternalUrl,
    openInNewTab: overrides.openInNewTab,
    openInNewWindow: overrides.openInNewWindow,
    openAs: overrides.openAs,
    revealInExplorer: overrides.revealInExplorer,
    registeredCommandPorts: overrides.registeredCommandPorts ?? {
      promptFields: async () => null,
      runExternalCommand: async () => {},
    },
    onError: async (message, error) => { events.errors.push({ message, error }); },
    togglePreview: overrides.togglePreview ?? (() => {}),
    openViewer: overrides.openViewer ?? (async () => null),
    updateViewer: overrides.updateViewer ?? (async () => true),
    closeViewer: overrides.closeViewer ?? (async () => {}),
    saveImage,
    prepareDiagram: overrides.prepareDiagram,
  };
  const editor = new VirtualEditor(host, ports, undefined, doc.client);
  const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
  Object.defineProperties(scroll, {
    clientHeight: { configurable: true, value: 100 },
    clientWidth: { configurable: true, value: 300 },
  });
  const input = host.querySelector<HTMLTextAreaElement>(".ve-input")!;
  const type = (value: string) => {
    input.value = value;
    input.dispatchEvent(new InputEvent("input"));
  };
  const press = (key: string, options: KeyboardEventInit = {}) =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...options }));
  return { editor, doc, events, host, input, type, press };
}

describe("Feature: 図編集から本文への反映", () => {
  // Given: 選択文章を含む文書
  // When: 図を編集で赤枠を作り OK を押す
  // Then: 選択文章は保持し行直後に挿入、本文 Undo で戻せる
  it("Scenario: 図の挿入は選択文章を保持し本文で戻せる", async () => {
    setSetting("pastedImageWidthEnabled", false);
    const saved: string[] = [];
    const openViewer = vi.fn(async () => "markdown-preview");
    const { editor, doc, press } = mount("説明\n次の行", undefined, {
      openViewer,
      prepareDiagram: async () => ({ assetPrefix: "image_markdown/memo", isCurrent: () => true,
        readImage: async () => { throw new Error("unused"); },
        saveImage: async (bytes) => { saved.push(new TextDecoder().decode(bytes)); return "image_markdown/memo/diagram-123.svg"; }, finish: async () => {},
        applyEdit: (start, end, caret, text) => doc.client.edit(start, end, caret, text, false) }),
    });
    editor.open(2, false); await settle();
    await editor.selectRange(0, 0, 2);
    const edit = editor.editDiagramAt({ line: 0, col: 1 });
    await vi.waitFor(() => expect(document.querySelector(".diagram-canvas")).not.toBeNull());
    const canvas = document.querySelector<SVGSVGElement>(".diagram-canvas")!;
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 } as DOMRect);
    document.querySelector<HTMLButtonElement>('.diagram-tools button[aria-label="四角形"]')!.click();
    canvas.dispatchEvent(new MouseEvent("pointerdown", { clientX: 10, clientY: 20, bubbles: true, button: 0 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 110, clientY: 80 }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 110, clientY: 80 }));
    document.querySelector<HTMLButtonElement>(".diagram-editor .pf-ok")!.click(); await edit;
    expect(doc.text()).toBe('説明\n<img src="image_markdown/memo/diagram-123.svg" alt="図">\n次の行');
    expect(readDiagramSvg(saved[0])?.elements[0].kind).toBe("rect");
    expect(openViewer).toHaveBeenCalled();
    press("z", { ctrlKey: true }); await settle();
    expect(doc.text()).toBe("説明\n次の行");
  });
});

function installMouseLayout(host: HTMLElement) {
  const dropdown = document.createElement("div");
  dropdown.id = "dropdown";
  document.body.appendChild(dropdown);
  const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
  Object.defineProperties(scroll, {
    clientHeight: { configurable: true, value: 100 },
    clientWidth: { configurable: true, value: 300 },
  });
  const scrollRect = vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, right: 300, bottom: 100, width: 300, height: 100,
    toJSON: () => ({}),
  } as DOMRect);
  const originalElementRect = HTMLElement.prototype.getBoundingClientRect;
  const lineRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (!this.classList.contains("ve-line")) return originalElementRect.call(this);
    const top = Number(this.dataset.line) * 20;
    return {
      x: 0, y: top, top, left: 0, right: 300, bottom: top + 20,
      width: 300, height: 20, toJSON: () => ({}),
    } as DOMRect;
  });
  const rangeRect = vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
    const width = this.endOffset * 10;
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: 20, width, height: 20, toJSON: () => ({}) } as DOMRect;
  });
  return {
    scroll,
    restore: () => {
      scrollRect.mockRestore();
      lineRect.mockRestore();
      rangeRect.mockRestore();
      dropdown.remove();
    },
  };
}

function installWrappedMouseHitTesting(host: HTMLElement) {
  const original = document.elementFromPoint;
  const hadOwnProperty = Object.prototype.hasOwnProperty.call(document, "elementFromPoint");
  const gutter = host.querySelector<HTMLElement>(".ve-gutter")!;
  const hitTest = vi.fn((cx: number, cy: number): Element | null => {
    if (cx < 60) return gutter;
    const line = Math.floor(cy / 20);
    return host.querySelector<HTMLElement>(`.ve-line[data-line="${line}"]`)
      ?? host.querySelector<HTMLElement>(".ve-scroll");
  });
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: hitTest,
  });
  return {
    restore: () => {
      if (hadOwnProperty) {
        Object.defineProperty(document, "elementFromPoint", { configurable: true, value: original });
      } else {
        Reflect.deleteProperty(document, "elementFromPoint");
      }
    },
  };
}

function mockBlockSelectionPoints(editor: VirtualEditor) {
  // jsdomのRange座標差を避け、Alt+D&D処理へ渡す文字位置だけを固定する。
  return vi.spyOn(
    editor as unknown as {
      posFromPoint(cx: number, cy: number): { line: number; col: number } | null;
    },
    "posFromPoint",
  ).mockImplementation((cx, cy) => ({
    line: Math.floor(cy / 20),
    col: Math.round((cx - 8) / 10),
  }));
}

describe("Feature: VirtualEditor", () => {
  afterEach(() => {
    // 失敗したテストでもプロトタイプ上のレイアウトモックを次のテストへ残さない。
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  beforeEach(async () => {
    document.body.replaceChildren();
    loadSettings.mockResolvedValue("{}");
    updateSetting.mockReset();
    updateSetting.mockResolvedValue(undefined);
    await initSettings();
    readClipboardText.mockReset();
    readClipboardText.mockResolvedValue("");
    writeClipboardText.mockReset();
    writeClipboardText.mockResolvedValue(undefined);
  });

  // Given: fake DocumentClient に「one\ntwo\nthree」を設定し、VirtualEditor を open(3, false) で開いている
  // When: 初期読み込みを settle まで待つ
  // Then: DocumentClient の呼び出しに lines(...) が1件以上含まれる
  it("Scenario: 注入された DocumentClient から可視行を取得する", async () => {
    const { editor, doc } = mount("one\ntwo\nthree");
    editor.open(3, false);
    await settle();
    expect(doc.calls.some((call) => call.startsWith("lines("))).toBe(true);
  });

  // Given: window最小化中のためeditor viewportが0×0である
  // When: 文書を開いてから復元後の有効なResizeObserver通知を受け取る
  // Then: 0寸法では空の描画を確定せず、復元後に可視行を描画する
  it("Scenario: 0寸法のviewportを描画へ確定せず復元後に再描画する", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let notifyResize: ResizeObserverCallback | undefined;
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    try {
      const { editor, host } = mount("line");
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      Object.defineProperty(host, "clientWidth", { configurable: true, value: 300 });
      Object.defineProperties(scroll, {
        clientHeight: { configurable: true, value: 0 },
        clientWidth: { configurable: true, value: 0 },
      });

      editor.open(1, false);

      expect(host.querySelector(".ve-line")).toBeNull();

      Object.defineProperties(scroll, {
        clientHeight: { configurable: true, value: 100 },
        clientWidth: { configurable: true, value: 300 },
      });
      notifyResize?.([], {} as ResizeObserver);
      await vi.waitFor(() => {
        expect(host.querySelector<HTMLElement>(".ve-line")?.textContent).toBe("line");
        expect(host.classList.contains("ve-find-wrap")).toBe(true);
      });
    } finally {
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = originalResizeObserver;
    }
  });

  // Feature: フォルダ検索の一致単位置換
  // Scenario: エディタ上の一致範囲を置換する
  // Given: 「before needle after」を表示している
  // When: needle の範囲を wasabi へ置換する
  // Then: 文書本文が置換され、成功を返す
  it("Scenario: 検索結果から指定範囲だけを置換する", async () => {
    const { editor, doc } = mount("before needle after");
    editor.open(1, false);
    await settle();

    await expect(editor.replaceRange(0, 7, 13, "wasabi")).resolves.toBe(true);

    expect(doc.text()).toBe("before wasabi after");
  });

  it("Scenario: プレビューから空欄と改行を含むセルを編集できる", async () => {
    // Given: 絵文字、空欄、複数行セルを含む文書
    const raw = '😀,,"before\nlast"';
    const { editor, doc } = mount(raw);
    editor.open(2, false);
    await settle();
    // When: 複数行セルを置き換え、空欄に入力する
    await expect(editor.editCsvCell(raw, 0, 4, raw.length, '"after"', () => true)).resolves.toBe(true);
    await expect(editor.editCsvCell('😀,,"after"', 0, 3, 3, "added", () => true)).resolves.toBe(true);
    // Then: 隣のセルや列を保持する
    expect(doc.text()).toBe('😀,added,"after"');
  });

  // Given: 文書をエディタで表示している
  // When: エディタ上で Ctrl+ホイールを操作する
  // Then: フォントサイズ変更として通知し、フォントファミリー変更とは通知しない
  it("Scenario: エディタのCtrl+ホイールはサイズ変更だけを通知する", async () => {
    const { editor, host, events } = mount("line");
    editor.open(1, false);
    await settle();

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -1, ctrlKey: true }),
    );

    expect(events.fontChanges.at(-1)?.changed).toBe("size");
  });

  // Given: 2行の文書を表示し、1行目の1文字を選択している
  // When: Markdownビューを開く
  // Then: 全文を渡しつつ、選択範囲だけは元の位置で通知する
  it("Scenario: エディタから開くプレビューは全文を映す", async () => {
    const openViewer = vi.fn<EditorPorts["openViewer"]>(async () => "inline-viewer");
    const { editor } = mount("one\ntwo", undefined, { openViewer });
    editor.open(2, false);
    await settle();
    await editor.selectRange(0, 1, 1);

    await editor.openTextViewer("markdown");

    expect(openViewer).toHaveBeenCalledWith("markdown", "one\ntwo", {
      start: { line: 0, col: 1 },
      end: { line: 0, col: 1 },
    });
  });

  // Feature: SVGの全文プレビュー
  // Scenario: SVGの一部を選択中に画像ビューを開く
  // Given: SVG本文の一部が選択されている
  // When: 画像ビューを開く
  // Then: 選択部分ではなくSVG全文をプレビューへ渡す
  it("Scenario: SVG image preview always uses the full document", async () => {
    const openViewer = vi.fn<EditorPorts["openViewer"]>(async () => "inline-viewer");
    const { editor } = mount("<svg>\n<rect/>\n</svg>", undefined, { openViewer });
    editor.open(3, false);
    await settle();
    await editor.restoreViewState({
      anchor: { line: 1, col: 0 },
      caret: { line: 1, col: 7 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });

    await editor.openTextViewer("image");

    expect(openViewer).toHaveBeenCalledWith("image", "<svg>\n<rect/>\n</svg>", {
      start: { line: 1, col: 0 },
      end: { line: 1, col: 7 },
      caret: { line: 1, col: 7 },
    });
  });

  // Given: 文書が「ab」、編集モードで開かれ、既存の .ve-line・.ve-gnum と lines(...) 呼び出し数を記録している
  // When: 「X」を入力してから改行を入力する
  // Then: 1回目は文書が「Xab」、既存DOMノードを維持し lines(...) 呼び出し数も不変、2回目は文書が「X\nab」かつ lineCount が2になる
  it("Scenario: 入力は backend の edit へ委譲され、行数変化が通知される", async () => {
    const { editor, doc, events, host, type } = mount("ab");
    editor.open(1, false);
    await settle();
    const line = host.querySelector(".ve-line");
    const gutterRow = host.querySelector(".ve-gnum");
    const lineFetches = doc.calls.filter((call) => call.startsWith("lines(")).length;
    type("X");
    await settle();
    expect(doc.text()).toBe("Xab");
    expect(host.querySelector(".ve-line")).toBe(line);
    expect(host.querySelector(".ve-gnum")).toBe(gutterRow);
    expect(doc.calls.filter((call) => call.startsWith("lines("))).toHaveLength(lineFetches);
    type("\n");
    await settle();
    expect(doc.text()).toBe("X\nab");
    expect(events.lineCount).toBe(2);
  });

  // Given: 文書が「ab」、backend の edit が gate 解放まで保留され、IME入力「漢字」を compositionstart→composing input→compositionend している
  // When: 変換確定後に commit 処理を確認し、edit の gate を解放して settle する
  // Then: backend反映前は .ve-ime-commit に「漢字」が表示され textarea は空、反映後は commit 要素が消え文書が「漢字ab」になる
  it("Scenario: IME確定文字は backend 反映まで表示を保持する", async () => {
    const { editor, doc, host, input } = mount("ab");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const edit = doc.client.edit;
    doc.client.edit = async (...args) => {
      await gate;
      return edit(...args);
    };
    editor.open(1, false);
    await settle();

    input.dispatchEvent(new CompositionEvent("compositionstart"));
    input.value = "漢字";
    input.dispatchEvent(new InputEvent("input", { isComposing: true }));
    input.dispatchEvent(new CompositionEvent("compositionend"));

    expect(host.querySelector(".ve-ime-commit")?.textContent).toBe("漢字");
    expect(input.value).toBe("");
    release();
    await settle();
    expect(host.querySelector(".ve-ime-commit")).toBeNull();
    expect(doc.text()).toBe("漢字ab");
  });

  // Given: 文書が「ab」、editor.open(1, true) で閲覧専用になっている
  // When: 「X」入力、Backspace、Delete、Enter を実行する
  // Then: 文書は「ab」のままで、edit で始まる backend 呼び出しが空配列になる
  it("Scenario: 閲覧専用なら編集系の呼び出しを一切出さない", async () => {
    const { editor, doc, type, press } = mount("ab");
    editor.open(1, true);
    await settle();
    type("X");
    press("Backspace");
    press("Delete");
    press("Enter");
    await settle();
    expect(doc.text()).toBe("ab");
    expect(doc.calls.filter((call) => call.startsWith("edit"))).toEqual([]);
  });

  // Given: 文書が「\t\tmemo」、キャレットを0行目6列目に置いている
  // When: Enter を押す
  // Then: 文書が「\t\tmemo\n\t\t」になる
  it("Scenario: 改行時に現在行の先頭タブを引き継ぐ", async () => {
    const { editor, doc, press } = mount("\t\tmemo");
    editor.open(1, false);
    await settle();
    editor.goTo(0, 6);

    press("Enter");
    await settle();

    expect(doc.text()).toBe("\t\tmemo\n\t\t");
  });

  // Given: 文書が行頭tab付きのMarkdownリスト「\t* item」または「\t- item」
  // When: 行末でEnterを押す
  // Then: 改行後の行頭へtabと同じリスト記号が引き継がれる
  it.each([
    ["\t* item", "\t* item\n\t* "],
    ["\t- item", "\t- item\n\t- "],
    ["+ item", "+ item\n+ "],
    ["1. item", "1. item\n2. "],
    ["- [ ] item", "- [ ] item\n- [ ] "],
    ["> quote", "> quote\n> "],
    ["| cell | value |", "| cell | value |\n| "],
  ])("Scenario: Markdownの記法を改行後へ継続する", async (initial, expected) => {
    const { editor, doc, press } = mount(initial);
    editor.open(1, false, false, "C:\\work\\memo.md");
    await settle();
    editor.goTo(0, initial.length);

    press("Enter");
    await settle();

    expect(doc.text()).toBe(expected);
  });

  // Given: Markdownの空リスト項目「- 」または「1. 」の末尾
  // When: Enterを押す
  // Then: 記号だけを削除して現在行を空行にする
  it.each([
    ["- item\n- ", "- item\n"],
    ["1. item\n2. ", "1. item\n"],
    ["> - item\n> - ", "> - item\n> "],
  ])("Scenario: Markdownの空リストでEnterするとリストを終了する", async (initial, expected) => {
    const { editor, doc, press } = mount(initial);
    editor.open(initial.split("\n").length, false, false, "C:\\work\\memo.md");
    await settle();
    const line = initial.split("\n").length - 1;
    editor.goTo(line, initial.split("\n").at(-1)!.length);

    press("Enter");
    await settle();

    expect(doc.text()).toBe(expected);
  });

  // Given: Markdownのコードフェンス内に2つの空白で始まる行がある
  // When: 行末でEnterを押す
  // Then: コードブロック内の空白インデントを継承する
  it("Scenario: Markdownコードブロック内の空白インデントを継承する", async () => {
    const initial = "```\n  code";
    const { editor, doc, press } = mount(initial);
    editor.open(2, false, false, "C:\\work\\memo.md");
    await settle();
    editor.goTo(1, initial.split("\n")[1].length);

    press("Enter");
    await settle();

    expect(doc.text()).toBe("```\n  code\n  ");
  });

  // Given: Markdown文書の空行でコードフェンス開始の```を入力する
  // When: ```を入力する
  // Then: 閉じフェンスを自動挿入し、中間行へキャレットを置く
  it("Scenario: Markdownコードフェンスの閉じ側を自動挿入する", async () => {
    const { editor, doc, type } = mount("");
    editor.open(1, false, false, "C:\\work\\memo.md");
    await settle();

    type("```");
    await settle();

    expect(doc.text()).toBe("```\n\n```");
    expect(editor.captureViewState().caret).toEqual({ line: 1, col: 0 });
  });

  // Given: Markdownではないtxt文書で行頭に`- `がある
  // When: 行末でEnterを押す
  // Then: Markdownのリスト記号は自動挿入せず、通常の改行だけを入れる
  it("Scenario: Markdown自動継続をtxt文書へ適用しない", async () => {
    const { editor, doc, press } = mount("- item");
    editor.open(1, false, false, "C:\\work\\memo.txt");
    await settle();
    editor.goTo(0, 6);

    press("Enter");
    await settle();

    expect(doc.text()).toBe("- item\n");
  });

  // Given: Markdownではないtxt文書の空行にいる
  // When: ```を入力する
  // Then: 閉じフェンスを自動挿入しない
  it("Scenario: Markdownコードフェンス自動挿入をtxt文書へ適用しない", async () => {
    const { editor, doc, type } = mount("");
    editor.open(1, false, false, "C:\\work\\memo.txt");
    await settle();

    type("```");
    await settle();

    expect(doc.text()).toBe("```");
  });

  // Given: 文書が「one\ntwo\nthree」、選択範囲が0行1列から1行1列までである
  // When: Tab を押す
  // Then: 選択された各行の先頭へタブを挿入して本文を残す
  it("Scenario: 行途中からの複数行選択もTabでインデントする", async () => {
    const { editor, doc, press } = mount("one\ntwo\nthree");
    editor.open(3, false);
    await settle();
    await editor.restoreViewState({
      anchor: { line: 0, col: 1 },
      caret: { line: 1, col: 1 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });

    press("Tab");
    await settle();

    expect(doc.text()).toBe("\tone\n\ttwo\nthree");
    expect(editor.captureViewState().anchor).toEqual({ line: 0, col: 2 });
    expect(editor.captureViewState().caret).toEqual({ line: 1, col: 2 });
  });

  // Given: 通常選択の部分・全体・逆向き・行頭終端と折り返し表示の例
  // When: Tabを押し、その後Undoを一回実行する
  // Then: 選択状態に応じて置換または行インデントし、Undoで元の本文に戻る
  it.each([
    ["行頭部分", "one", 0, 0, 0, 2, "\te", false],
    ["行途中部分", "one", 0, 1, 0, 2, "o\te", false],
    ["一行全体", "one", 0, 0, 0, 3, "\tone", false],
    ["先頭空白と絵文字を含む全体", " 😀a", 0, 0, 0, 3, "\t 😀a", false],
    ["逆向き全体", "one", 0, 3, 0, 0, "\tone", false],
    ["選択なし", "one", 0, 1, 0, 1, "o\tne", false],
    ["空行", "", 0, 0, 0, 0, "\t", false],
    ["改行を含む一行全体", "one\ntwo", 0, 0, 1, 0, "\tone\ntwo", false],
    ["次行頭終端", "one\ntwo\nthree", 0, 1, 2, 0, "\tone\n\ttwo\nthree", false],
    ["逆向き複数行", "one\ntwo", 1, 1, 0, 1, "\tone\n\ttwo", false],
    ["折り返し内の部分", "one two three", 0, 0, 0, 7, "\t three", true],
  ] as const)("Scenario: Tabの選択境界 — %s", async (_name, initial, al, ac, cl, cc, expected, wrap) => {
    const { editor, doc, press } = mount(initial);
    editor.open(initial.split("\n").length, false);
    editor.setWrap(wrap);
    await settle();
    await editor.restoreViewState({
      anchor: { line: al, col: ac }, caret: { line: cl, col: cc },
      topLine: 0, wrapIntraLinePx: 0, scrollLeft: 0,
    });
    press("Tab");
    await settle();
    expect(doc.text()).toBe(expected);
    if (_name === "逆向き全体") {
      expect(editor.captureViewState()).toMatchObject({
        anchor: { line: 0, col: 4 }, caret: { line: 0, col: 0 },
      });
    }
    press("z", { ctrlKey: true });
    await settle();
    expect(doc.text()).toBe(initial);
  });

  // Given: 選択なしで通常文字を入力した直後
  // When: Tabを入力する
  // Then: 文書編集APIへ履歴を結合しない指定で渡し、UndoはTabだけを戻す
  it("Scenario: Tabを直前の文字入力のUndo単位に結合しない", async () => {
    const { editor, doc, press, type } = mount("");
    const edit = vi.spyOn(doc.client, "edit");
    editor.open(1, false);
    await settle();
    type("a");
    await settle();
    press("Tab");
    await settle();
    expect(doc.text()).toBe("a\t");
    expect(edit.mock.calls.at(-1)?.[4]).toBe(false);
    press("z", { ctrlKey: true });
    await settle();
    expect(doc.text()).toBe("a");
  });

  // Given: 二行の同じ列に複数キャレットがある
  // When: Tabを押す
  // Then: 全キャレットへタブを挿入し、Undo一回で戻る
  it("Scenario: Tabは複数キャレットの全位置へ挿入する", async () => {
    const { editor, doc, press } = mount("one\ntwo");
    editor.open(2, false);
    await settle();
    editor.goTo(0, 0);
    press("ArrowDown", { altKey: true });
    await settle();
    press("Tab");
    await settle();
    expect(doc.text()).toBe("\tone\n\ttwo");
    press("z", { ctrlKey: true });
    await settle();
    expect(doc.text()).toBe("one\ntwo");
  });

  // Given: 文書が「one\ntwo\nthree」、選択範囲が行頭を含む0行0列から1行1列までである
  // When: Tab を押す
  // Then: 選択された各行の先頭へタブを挿入する
  it("Scenario: 行頭を含む複数行選択中のTabは各行の先頭へタブを挿入する", async () => {
    const { editor, doc, press } = mount("one\ntwo\nthree");
    editor.open(3, false);
    await settle();
    await editor.restoreViewState({
      anchor: { line: 0, col: 0 },
      caret: { line: 1, col: 1 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });

    press("Tab");
    await settle();

    expect(doc.text()).toBe("\tone\n\ttwo\nthree");
    expect(doc.calls).toContain("editMany(2)");

    press("Tab");
    await settle();

    expect(doc.text()).toBe("\t\tone\n\t\ttwo\nthree");
    expect(doc.calls.filter((call) => call === "editMany(2)")).toHaveLength(2);
  });

  // Given: 文書が「\tone\ntwo\n\tthree」、3行を選択している
  // When: Shift+Tabを押す
  // Then: 先頭タブがある行だけ各1つ削除され、選択は行内位置を保つ
  it("Scenario: Shift+Tabは選択した各行の先頭タブを1つ削除する", async () => {
    const { editor, doc, press } = mount("\tone\ntwo\n\tthree");
    editor.open(3, false);
    await settle();
    await editor.restoreViewState({
      anchor: { line: 0, col: 0 },
      caret: { line: 2, col: 6 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });

    press("Tab", { shiftKey: true });
    await settle();

    expect(doc.text()).toBe("one\ntwo\nthree");
    expect(doc.calls).toContain("editMany(2)");
    expect(editor.captureViewState().caret).toEqual({ line: 2, col: 5 });
  });

  // Given: 空の新規メモを折り返し表示し、本文の行より下の空白をクリックする
  // When: エディタの範囲外でマウス選択を開始する
  // Then: 選択開始位置を最終行として扱い、キャレットを表示する
  it("Scenario: 折り返し表示の行外クリックは最終行へキャレットを置く", async () => {
    const { editor, host } = mount("");
    editor.open(1, false);
    await settle();
    const layout = installMouseLayout(host);
    editor.setWrap(true);

    layout.scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 90,
    }));

    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 0 });
    expect(host.querySelector(".ve-caret.on")).not.toBeNull();
    layout.restore();
  });

  // Feature: エディタ範囲外クリックのキャレット補正
  // Scenario: 複数行文書の本文下をクリックする
  // Given: 「one\ntwo」を表示し、本文の2行より下をクリックする
  // When: エディタの範囲外でマウス選択を開始する
  // Then: 最終行「two」の末尾へキャレットを置く
  it("Scenario: 複数行の行外クリックは最終行末尾へキャレットを置く", async () => {
    const { editor, host } = mount("one\ntwo");
    editor.open(2, false);
    await settle();
    const layout = installMouseLayout(host);
    editor.setWrap(true);

    layout.scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 90,
    }));

    expect(editor.captureViewState().caret).toEqual({ line: 1, col: 3 });
    layout.restore();
  });

  // Feature: 折り返し字下げ
  // Scenario: 行頭の空白幅を折り返し後の表示行へ引き継ぐ
  // Given: タブ、スペース、混在、字下げなしの長文を折り返し表示している
  // When: 可視行を描画する
  // Then: 行頭空白の表示幅が折り返し字下げとして設定され、字下げなしは0になる
  it.each([
    ["\tlong", "64px"],
    ["  long", "16px"],
    ["\t  long", "80px"],
    ["long", "0px"],
    ["", "0px"],
    ["   ", "0px"],
    [" ".repeat(25) + "long", "200px"],
  ])("Scenario: %s の折り返し字下げを表示幅で揃える", async (text, expectedIndent) => {
    const { editor, host } = mount(text);
    editor.open(1, false);
    await settle();
    editor.setWrap(true);
    await settle();

    expect(host.querySelector<HTMLElement>(".ve-line")?.style.getPropertyValue("--ve-wrap-indent"))
      .toBe(expectedIndent);
  });

  // Feature: 折り返し字下げの再計算
  // Scenario: 文自体が変わったときに表示幅を更新する
  // Given: 1つのスペースで始まる文を折り返し表示している
  // When: 行頭へタブを入力する
  // Then: 折り返し字下げは変更後のタブとスペースの表示幅になる
  it("Scenario: 文の変更後に折り返し字下げを再計算する", async () => {
    const { editor, host, type } = mount(" long");
    editor.open(1, false);
    await settle();
    editor.setWrap(true);
    await settle();
    expect(host.querySelector<HTMLElement>(".ve-line")?.style.getPropertyValue("--ve-wrap-indent"))
      .toBe("8px");

    type("\t");
    await settle();

    expect(host.querySelector<HTMLElement>(".ve-line")?.style.getPropertyValue("--ve-wrap-indent"))
      .toBe("72px");
  });

  // Feature: 折り返し字下げのタブ幅追従
  // Scenario: タブ表示幅を変更すると表示幅を更新する
  // Given: タブで始まる文を折り返し表示している
  // When: タブ表示幅を4へ変更する
  // Then: 折り返し字下げは4文字分の表示幅になる
  it("Scenario: タブ表示幅の変更後に折り返し字下げを再計算する", async () => {
    const { editor, host } = mount("\tlong");
    editor.open(1, false);
    await settle();
    editor.setWrap(true);
    await settle();

    editor.setTabSize(4);
    await settle();

    expect(host.querySelector<HTMLElement>(".ve-line")?.style.getPropertyValue("--ve-wrap-indent"))
      .toBe("32px");
  });

  // Feature: 折り返し字下げのフォント追従
  // Scenario: フォント変更後に表示幅を更新する
  // Given: 1つのスペースで始まる文を折り返し表示している
  // When: フォント設定を変更し、スペース幅が変わる
  // Then: 折り返し字下げは変更後の表示幅になる
  it("Scenario: フォント変更後に折り返し字下げを再計算する", async () => {
    let spaceWidth = 8;
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((type) => {
      if (type !== "2d") return null;
      return {
        font: "",
        measureText: () => ({ width: spaceWidth }),
      } as unknown as CanvasRenderingContext2D;
    });
    try {
      const { editor, host } = mount(" long");
      editor.open(1, false);
      await settle();
      editor.setWrap(true);
      await settle();
      expect(host.querySelector<HTMLElement>(".ve-line")?.style.getPropertyValue("--ve-wrap-indent"))
        .toBe("8px");

      spaceWidth = 12;
      editor.setFont("Meiryo, sans-serif", 20);

      expect(host.querySelector<HTMLElement>(".ve-line")?.style.getPropertyValue("--ve-wrap-indent"))
        .toBe("12px");
    } finally {
      getContext.mockRestore();
    }
  });

  // Feature: 折り返し字下げの表示領域追従
  // Scenario: 本文領域の幅変更後に表示幅を更新する
  // Given: 1つのスペースで始まる文を折り返し表示している
  // When: 本文領域の幅を変更してウィンドウのresizeを通知する
  // Then: 折り返し字下げを再計算する
  it("Scenario: 本文領域の幅変更後に折り返し字下げを再計算する", async () => {
    let spaceWidth = 8;
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((type) => {
      if (type !== "2d") return null;
      return {
        font: "",
        measureText: () => ({ width: spaceWidth }),
      } as unknown as CanvasRenderingContext2D;
    });
    try {
      const { editor, host } = mount(" long");
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      editor.open(1, false);
      await settle();
      editor.setWrap(true);
      await settle();
      expect(host.querySelector<HTMLElement>(".ve-line")?.style.getPropertyValue("--ve-wrap-indent"))
        .toBe("8px");

      Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 180 });
      spaceWidth = 10;
      window.dispatchEvent(new Event("resize"));
      await settle();

      expect(host.querySelector<HTMLElement>(".ve-line")?.style.getPropertyValue("--ve-wrap-indent"))
        .toBe("10px");
    } finally {
      getContext.mockRestore();
    }
  });

  // Feature: 折り返し字下げの表示限定
  // Scenario: 折り返しをオフにしても本文を変更しない
  // Given: タブ字下げの文を折り返し表示している
  // When: 折り返しをオフにする
  // Then: 本文は元のままで、折り返し状態だけが解除される
  it("Scenario: 折り返しをオフにしても本文を変更しない", async () => {
    const { editor, host, doc } = mount("\tlong");
    editor.open(1, false);
    await settle();
    editor.setWrap(true);
    await settle();
    editor.setWrap(false);

    expect(doc.text()).toBe("\tlong");
    expect(host.querySelector(".ve-scroll")?.classList.contains("wrap")).toBe(false);
  });

  // Feature: 折り返し表示中の本文選択境界
  // Scenario: 本文の選択を行番号領域へドラッグしても選択終点をEOFへ拡張しない
  // Given: 「abcdefghij\nklmnopqrst\nuvwxyz」を折り返し表示している
  // When: 本文で選択を開始し、本文内で移動した後、行番号領域を経由して本文へ戻りmouseupする
  // Then: 行番号領域上では対象行の先頭を選択し、本文へ戻ると選択更新を続ける
  it("Scenario: 行番号領域へドラッグしても本文選択をEOFへ拡張しない", async () => {
    const { editor, host } = mount("abcdefghij\nklmnopqrst\nuvwxyz");
    editor.open(3, false);
    await settle();
    const layout = installMouseLayout(host);
    const hitTesting = installWrappedMouseHitTesting(host);
    editor.setWrap(true);
    const scroll = layout.scroll;

    try {
      scroll.dispatchEvent(new MouseEvent("mousedown", {
        bubbles: true, button: 0, clientX: 68, clientY: 10,
      }));
      window.dispatchEvent(new MouseEvent("mousemove", {
        bubbles: true, clientX: 98, clientY: 10,
      }));
      window.dispatchEvent(new MouseEvent("mousemove", {
        bubbles: true, clientX: 20, clientY: 10,
      }));
      expect(editor.captureViewState().caret).toEqual({ line: 0, col: 0 });
      window.dispatchEvent(new MouseEvent("mousemove", {
        bubbles: true, clientX: 78, clientY: 30,
      }));
      window.dispatchEvent(new MouseEvent("mouseup", {
        bubbles: true, clientX: 78, clientY: 30,
      }));

      const state = editor.captureViewState();
      expect(state.anchor).toEqual({ line: 0, col: 6 });
      expect(state.caret).toEqual({ line: 1, col: 7 });
    } finally {
      hitTesting.restore();
      layout.restore();
    }
  });

  // Feature: 行番号領域からの選択
  // Scenario: 本文へ移り行番号領域へ戻る
  // Given: 3行の本文を折り返し表示している
  // When: 2行目の行番号から上の本文、下の本文、行番号領域へドラッグする
  // Then: 開始行全体を含み、本文では文字位置、行番号領域では行単位で選択する
  it("Scenario: 行番号から本文と行番号へ連続して選択する", async () => {
    const { editor, host } = mount("abcdefghij\nklmnopqrst\nuvwxyz");
    editor.open(3, false);
    await settle();
    const layout = installMouseLayout(host);
    const hitTesting = installWrappedMouseHitTesting(host);
    editor.setWrap(true);
    try {
      host.querySelector<HTMLElement>(".ve-gutter")!.dispatchEvent(new MouseEvent("mousedown", {
        bubbles: true, button: 0, clientX: 20, clientY: 30,
      }));
      await settle();
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 78, clientY: 10 }));
      await settle();
      expect(editor.captureViewState()).toMatchObject({ anchor: { line: 2, col: 0 }, caret: { line: 0, col: 7 } });
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 78, clientY: 50 }));
      await settle();
      expect(editor.captureViewState()).toMatchObject({ anchor: { line: 1, col: 0 }, caret: { line: 2, col: 6 } });
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 20, clientY: 10 }));
      await settle();
      expect(editor.captureViewState()).toMatchObject({ anchor: { line: 0, col: 0 }, caret: { line: 2, col: 0 } });
      window.dispatchEvent(new MouseEvent("mouseup"));
    } finally {
      hitTesting.restore();
      layout.restore();
    }
  });

  // Feature: 行番号領域からの選択延長
  // Scenario: Shiftで既存の始点行から本文まで選択する
  // Given: 2行目に選択始点がある
  // When: Shiftを押して3行目の行番号から1行目の本文までドラッグする
  // Then: 2行目全体と1行目の文字位置までを選択する
  it("Scenario: Shiftで行番号から既存の始点行を基準に選択する", async () => {
    const { editor, host } = mount("abcdefghij\nklmnopqrst\nuvwxyz");
    editor.open(3, false);
    await settle();
    const layout = installMouseLayout(host);
    const hitTesting = installWrappedMouseHitTesting(host);
    editor.setWrap(true);
    try {
      layout.scroll.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 78, clientY: 30 }));
      window.dispatchEvent(new MouseEvent("mouseup"));
      host.querySelector<HTMLElement>(".ve-gutter")!.dispatchEvent(new MouseEvent("mousedown", {
        bubbles: true, button: 0, shiftKey: true, clientX: 20, clientY: 50,
      }));
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 78, clientY: 10 }));
      await settle();
      expect(editor.captureViewState()).toMatchObject({ anchor: { line: 2, col: 0 }, caret: { line: 0, col: 7 } });
      window.dispatchEvent(new MouseEvent("mouseup"));
    } finally {
      hitTesting.restore();
      layout.restore();
    }
  });

  // Feature: 折り返し中の既存選択のドロップ境界
  // Scenario: 既存選択を本文内へドロップした後に行番号領域でmouseupする
  // Given: 「abcDEFGHIj\nklmnopqrst」の5〜9列目を選択している
  // When: 選択範囲を本文内の行1列7へドラッグし、行番号領域へ移動してmouseupする
  // Then: ドロップ位置は行番号領域ではなく、直前の本文位置として扱う
  it("Scenario: 行番号領域でmouseupしても既存選択のドロップ位置を保つ", async () => {
    const { editor, doc, host } = mount("abcDEFGHIj\nklmnopqrst");
    editor.open(2, false);
    await settle();
    const layout = installMouseLayout(host);
    const hitTesting = installWrappedMouseHitTesting(host);
    await editor.selectRange(0, 5, 9);
    editor.setWrap(true);
    const scroll = layout.scroll;

    try {
      scroll.dispatchEvent(new MouseEvent("mousedown", {
        bubbles: true, button: 0, clientX: 68, clientY: 10,
      }));
      window.dispatchEvent(new MouseEvent("mousemove", {
        bubbles: true, clientX: 78, clientY: 30,
      }));
      window.dispatchEvent(new MouseEvent("mousemove", {
        bubbles: true, clientX: 20, clientY: 30,
      }));
      window.dispatchEvent(new MouseEvent("mouseup", {
        bubbles: true, clientX: 20, clientY: 30,
      }));
      await settle();

      expect(doc.text()).toBe("abcDEj\nklmnopqFGHIrst");
      expect(editor.captureViewState().caret).toEqual({ line: 1, col: 11 });
    } finally {
      hitTesting.restore();
      layout.restore();
    }
  });

  // Feature: 選択開始直後の行番号領域ドラッグ
  // Scenario: 有効な本文ドロップ位置を得る前に行番号領域でmouseupする
  // Given: 「abcDEFGHIj\nklmnopqrst」の5〜9列目を選択している
  // When: 選択範囲内からドラッグを開始し、本文を経由せず行番号領域でmouseupする
  // Then: 元の選択範囲を維持し、文書も変更しない
  it("Scenario: 有効なドロップ位置がない行番号領域mouseupは元の選択を保つ", async () => {
    const { editor, doc, host } = mount("abcDEFGHIj\nklmnopqrst");
    editor.open(2, false);
    await settle();
    const layout = installMouseLayout(host);
    const hitTesting = installWrappedMouseHitTesting(host);
    await editor.selectRange(0, 5, 9);
    editor.setWrap(true);
    const scroll = layout.scroll;

    try {
      scroll.dispatchEvent(new MouseEvent("mousedown", {
        bubbles: true, button: 0, clientX: 68, clientY: 10,
      }));
      window.dispatchEvent(new MouseEvent("mousemove", {
        bubbles: true, clientX: 20, clientY: 10,
      }));
      window.dispatchEvent(new MouseEvent("mouseup", {
        bubbles: true, clientX: 20, clientY: 10,
      }));

      expect(doc.text()).toBe("abcDEFGHIj\nklmnopqrst");
      expect(editor.captureViewState().anchor).toEqual({ line: 0, col: 5 });
      expect(editor.captureViewState().caret).toEqual({ line: 0, col: 9 });
    } finally {
      hitTesting.restore();
      layout.restore();
    }
  });

  // Given: 行頭を含めて二行の本文全体を矩形選択している
  // When: Tabを押す
  // Then: 行インデントせず各行の選択文字をタブに置換し、Undo一回で戻る
  it("Scenario: Tabは行頭からの矩形選択でも置換を優先する", async () => {
    const { editor, doc, host, press } = mount("abcd\nABCD");
    editor.open(2, false);
    await settle();
    const layout = installMouseLayout(host);
    const points = mockBlockSelectionPoints(editor);
    try {
      layout.scroll.dispatchEvent(new MouseEvent("mousedown", {
        bubbles: true, button: 0, clientX: 8, clientY: 10, altKey: true,
      }));
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 48, clientY: 30, altKey: true }));
      window.dispatchEvent(new MouseEvent("mouseup", { clientX: 48, clientY: 30, altKey: true }));
      press("Tab");
      await settle();
      expect(doc.text()).toBe("\t\n\t");
      press("z", { ctrlKey: true });
      await settle();
      expect(doc.text()).toBe("abcd\nABCD");
    } finally {
      points.mockRestore();
      layout.restore();
    }
  });

  // Given: Alt+D&Dで0〜2行目の1〜3列を矩形選択している
  // When: Deleteを押す
  // Then: すべての行の矩形部分が削除される
  it("Scenario: 複数行複数列の矩形選択をDeleteできる", async () => {
    const { editor, doc, host, press } = mount("abcd\nABCD\nwxyz");
    editor.open(3, false);
    await settle();
    const layout = installMouseLayout(host);
    const points = mockBlockSelectionPoints(editor);
    const scroll = layout.scroll;

    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 18, clientY: 10, altKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 38, clientY: 50, altKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 38, clientY: 50, altKey: true,
    }));

    press("Delete");
    await settle();

    expect(doc.text()).toBe("ad\nAD\nwz");
    expect(doc.calls).toContain("editMany(3)");
    points.mockRestore();
    layout.restore();
  });

  // Given: 「bc」「BC」を矩形コピーし、クリップボードに同じ矩形文字列がある
  // When: 2行目1列へCtrl+Vする
  // Then: 同じ列位置へ2行分を矩形貼り付けする
  it("Scenario: 矩形コピーを同じ列位置へ矩形貼り付けできる", async () => {
    const saveImage = vi.fn(async () => "unused");
    const { editor, doc, host, input, press } = mount("abcd\nABCD\nwxyz\n----", saveImage);
    editor.open(4, false);
    await settle();
    const layout = installMouseLayout(host);
    const points = mockBlockSelectionPoints(editor);
    const scroll = layout.scroll;
    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 18, clientY: 10, altKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 38, clientY: 30, altKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 38, clientY: 30, altKey: true,
    }));

    press("c", { ctrlKey: true });
    await settle();
    expect(writeClipboardText).toHaveBeenLastCalledWith("bc\nBC");
    editor.goTo(2, 1);
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { items: [], getData: () => "bc\nBC" },
    });
    input.dispatchEvent(pasteEvent);
    await settle();

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(doc.text()).toBe("abcd\nABCD\nwbcxyz\n-BC---");
    expect(doc.calls).toContain("editMany(2)");
    points.mockRestore();
    layout.restore();
  });

  // Given: 矩形コピーのクリップボード書き込みが失敗する
  // When: 同じ文字列を通常の貼り付けとして受け取る
  // Then: 失敗した古い矩形メタデータを使わず通常編集する
  it("Scenario: 矩形コピー失敗後は古い矩形メタデータを使わない", async () => {
    const { editor, doc, host, press } = mount("abcd\nABCD\nwxyz");
    editor.open(3, false);
    await settle();
    const layout = installMouseLayout(host);
    const points = mockBlockSelectionPoints(editor);
    const scroll = layout.scroll;
    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 18, clientY: 10, altKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 38, clientY: 30, altKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 38, clientY: 30, altKey: true,
    }));

    writeClipboardText.mockRejectedValueOnce(new Error("clipboard unavailable"));
    press("c", { ctrlKey: true });
    await settle();
    readClipboardText.mockResolvedValue("bc\nBC");
    editor.goTo(2, 1);
    press("v", { ctrlKey: true });
    await settle();

    expect(doc.calls.some((call) => call.startsWith('edit(2:1,2:1,"bc'))).toBe(true);
    expect(doc.calls).not.toContain("editMany(2)");
    points.mockRestore();
    layout.restore();
  });

  // Given: 「bc」「BC」を矩形切り取りし、クリップボードに矩形文字列がある
  // When: 2行目1列へCtrl+Vする
  // Then: 元の矩形を削除した後、同じ列位置へ矩形貼り付けする
  it("Scenario: 矩形切り取りを矩形貼り付けできる", async () => {
    const { editor, doc, host, press } = mount("abcd\nABCD\nwxyz\n----");
    editor.open(4, false);
    await settle();
    const layout = installMouseLayout(host);
    const points = mockBlockSelectionPoints(editor);
    const scroll = layout.scroll;
    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 18, clientY: 10, altKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 38, clientY: 30, altKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 38, clientY: 30, altKey: true,
    }));

    press("x", { ctrlKey: true });
    await settle();
    expect(doc.text()).toBe("ad\nAD\nwxyz\n----");
    readClipboardText.mockResolvedValue("bc\nBC");
    editor.goTo(2, 1);
    press("v", { ctrlKey: true });
    await settle();

    expect(doc.text()).toBe("ad\nAD\nwbcxyz\n-BC---");
    points.mockRestore();
    layout.restore();
  });

  // Given: 文書が「abcDEFghi」、選択範囲が「DEF」
  // When: Ctrlなしで選択範囲を末尾へドラッグし、Undoを1回実行する
  // Then: ドラッグ中はドロップ位置に専用キャレットが表示され、移動はeditMany(2)の1操作で行われ、Undo 1回で元に戻る
  it("Scenario: 選択範囲の移動はドロップ位置を示しUndo一回で戻る", async () => {
    const { editor, doc, host, input, press } = mount("abcDEFghi");
    editor.open(1, false);
    await settle();
    const layout = installMouseLayout(host);
    await editor.selectRange(0, 3, 6);
    const scroll = layout.scroll;

    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 98, clientY: 10,
    }));

    expect(host.querySelector(".ve-drag-caret.on")).not.toBeNull();
    expect(host.querySelector<HTMLElement>(".ve-drag-caret")?.style.left).toBe("98px");

    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    await settle();

    expect(doc.text()).toBe("abcghiDEF");
    expect(doc.calls).toContain("editMany(2)");
    expect(doc.calls.filter((call) => call.startsWith("edit(")).length).toBe(0);
    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 9 });

    input.focus();
    press("z", { ctrlKey: true });
    await settle();
    expect(doc.text()).toBe("abcDEFghi");
    press("y", { ctrlKey: true });
    await settle();
    expect(doc.text()).toBe("abcghiDEF");
    press("z", { ctrlKey: true });
    await settle();
    expect(doc.text()).toBe("abcDEFghi");
    press("z", { ctrlKey: true });
    await settle();
    expect(doc.text()).toBe("abcDEFghi");

    layout.restore();
  });

  // Given: 文書が「abcDEFghi」、選択範囲が「DEF」である
  // When: Ctrlなしで選択範囲を先頭へドラッグする
  // Then: 選択文字列が元位置から削除され、先頭へ移動し、キャレットは移動後末尾になる
  it("Scenario: 選択範囲を元位置より前へ移動できる", async () => {
    const { editor, doc, host } = mount("abcDEFghi");
    editor.open(1, false);
    await settle();
    const layout = installMouseLayout(host);
    await editor.selectRange(0, 3, 6);
    const scroll = layout.scroll;

    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 8, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 8, clientY: 10,
    }));
    await settle();

    expect(doc.text()).toBe("DEFabcghi");
    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 3 });

    layout.restore();
  });

  // Given: 文書が「abcDEFghi」、選択範囲が「DEF」でドラッグ中である
  // When: ウィンドウが失焦してから、マウス移動・mouseupが届く
  // Then: ドラッグをキャンセルし、ドロップも編集も発生しない
  it("Scenario: 失焦した選択範囲ドラッグをキャンセルする", async () => {
    const { editor, doc, host } = mount("abcDEFghi");
    editor.open(1, false);
    await settle();
    const layout = installMouseLayout(host);
    await editor.selectRange(0, 3, 6);
    const scroll = layout.scroll;

    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    expect(host.querySelector(".ve-drag-caret.on")).not.toBeNull();

    window.dispatchEvent(new Event("blur"));
    expect(host.querySelector(".ve-drag-caret.on")).toBeNull();

    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    await settle();

    expect(doc.text()).toBe("abcDEFghi");
    layout.restore();
  });

  // Given: 文書が「abcDEFghi」、選択範囲をドラッグ中でドロップキャレットが表示されている
  // When: 文書をopenし直してから、古いドラッグのmouseupが届く
  // Then: 古いドラッグを破棄し、文書を編集しない
  it("Scenario: 文書切替時に古い選択範囲ドラッグを破棄する", async () => {
    const { editor, doc, host } = mount("abcDEFghi");
    editor.open(1, false);
    await settle();
    const layout = installMouseLayout(host);
    await editor.selectRange(0, 3, 6);
    const scroll = layout.scroll;

    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    expect(host.querySelector(".ve-drag-caret.on")).not.toBeNull();

    editor.open(1, false);
    expect(host.querySelector(".ve-drag-caret.on")).toBeNull();
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    await settle();

    expect(doc.text()).toBe("abcDEFghi");
    layout.restore();
  });

  // Given: 文書が「abcDEFghi」、選択範囲が「DEF」、移動用 backend editMany が Error("ipc failed") で拒否される
  // When: Ctrlなしで選択範囲を末尾へドラッグする
  // Then: エラーを通知し、ドロップキャレットを消して次の操作へ戻る
  it("Scenario: D&D移動のIPC失敗を通知してドラッグ状態を解放する", async () => {
    const { editor, doc, events, host } = mount("abcDEFghi");
    editor.open(1, false);
    await settle();
    const layout = installMouseLayout(host);
    await editor.selectRange(0, 3, 6);
    vi.spyOn(doc.client, "editMany").mockRejectedValueOnce(new Error("ipc failed"));
    const scroll = layout.scroll;

    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    await vi.waitFor(() => expect(events.errors).toHaveLength(1));

    expect(events.errors[0].message).toBe("選択範囲を移動またはコピーできませんでした");
    expect(host.querySelector(".ve-drag-caret.on")).toBeNull();
    expect(doc.text()).toBe("abcDEFghi");
    layout.restore();
  });

  // Given: 文書が「abcDEFghi」、選択範囲が「DEF」
  // When: Ctrlを押しながら選択範囲を末尾へドラッグする
  // Then: 元の文字列を残したまま末尾へコピーし、挿入1回として扱う
  it("Scenario: Ctrl付き選択範囲ドラッグはコピーになる", async () => {
    const { editor, doc, host, input } = mount("abcDEFghi");
    editor.open(1, false);
    await settle();
    const layout = installMouseLayout(host);
    await editor.selectRange(0, 3, 6);
    const scroll = layout.scroll;

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", bubbles: true }));
    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 98, clientY: 10,
    }));
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "Control", bubbles: true }));
    await settle();

    expect(doc.text()).toBe("abcDEFghiDEF");
    expect(doc.calls).toContain('edit(0:9,0:9,"DEF")');
    expect(doc.calls).not.toContain("editMany(2)");
    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 12 });

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
    await settle();
    expect(doc.text()).toBe("abcDEFghi");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "y", ctrlKey: true, bubbles: true }));
    await settle();
    expect(doc.text()).toBe("abcDEFghiDEF");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
    await settle();
    expect(doc.text()).toBe("abcDEFghi");

    layout.restore();
  });

  // Given: 文書が「abcDEFghi」、選択範囲が「DEF」である
  // When: キーボードイベントなしで、Ctrl付きのマウスイベントだけを末尾へ送る
  // Then: 元の文字列を残したまま末尾へコピーし、移動用のeditManyは呼ばない
  it("Scenario: マウスイベントのCtrl修飾だけでもコピーになる", async () => {
    const { editor, doc, host } = mount("abcDEFghi");
    editor.open(1, false);
    await settle();
    const layout = installMouseLayout(host);
    await editor.selectRange(0, 3, 6);
    const scroll = layout.scroll;

    scroll.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, clientX: 48, clientY: 10, ctrlKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, clientX: 98, clientY: 10, ctrlKey: true,
    }));
    window.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, clientX: 98, clientY: 10, ctrlKey: true,
    }));
    await settle();

    expect(doc.text()).toBe("abcDEFghiDEF");
    expect(doc.calls).toContain('edit(0:9,0:9,"DEF")');
    expect(doc.calls).not.toContain("editMany(2)");

    layout.restore();
  });

  // Given: 文書が「abc」、最初の backend edit が Error("ipc failed") で拒否される
  // When: Enter で失敗させた後に「x」を入力する
  // Then: 「編集を反映できませんでした」というエラーを1件通知し、後続入力の結果として文書に「x」が含まれる
  it("Scenario: キー編集失敗を通知し、次の編集queueは継続する", async () => {
    const { doc, editor, events, press, type } = mount("abc");
    editor.open(1, false);
    await settle();
    vi.spyOn(doc.client, "edit").mockRejectedValueOnce(new Error("ipc failed"));

    press("Enter");
    await vi.waitFor(() => expect(events.errors).toHaveLength(1));
    type("x");
    await vi.waitFor(() => expect(doc.text()).toContain("x"));

    expect(events.errors[0].message).toBe("編集を反映できませんでした");
  });

  // Given: 10000行の文書、未取得行の行番号選択用行長取得が Error("ipc failed") で拒否される
  // When: 行番号をクリックして行選択を開始する
  // Then: 「行選択を更新できませんでした」というエラーを通知する
  it("Scenario: 行選択のIPC失敗をイベント境界で通知する", async () => {
    const { editor, doc, events, host } = mount(
      Array.from({ length: 10000 }, (_, i) => `line ${i}`).join("\n"),
    );
    editor.open(10000, false);
    await settle();
    const lineCharLen = vi.spyOn(doc.client, "lineCharLen").mockRejectedValueOnce(new Error("ipc failed"));
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);

    host.querySelector<HTMLElement>(".ve-gutter")!.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 300000 }),
    );
    await settle();
    expect(lineCharLen).toHaveBeenCalled();
    await vi.waitFor(() => expect(events.errors).toHaveLength(1));

    expect(events.errors[0].message).toBe("行選択を更新できませんでした");
    window.dispatchEvent(new MouseEvent("mouseup"));
    dropdown.remove();
  });

  // Given: 文書が「abc」、textarea からの入力用 backend edit が最初だけ Error("ipc failed") で拒否される
  // When: textarea に「x」を入力して失敗した後、同じ入力イベントを再送する
  // Then: 失敗直後は textarea に「x」が戻り、再試行で文書へ反映される
  it("Scenario: textarea入力のIPC失敗時に未反映文字を保持して再試行できる", async () => {
    const { editor, doc, events, input, type } = mount("abc");
    editor.open(1, false);
    await settle();
    vi.spyOn(doc.client, "edit").mockRejectedValueOnce(new Error("ipc failed"));

    type("x");
    await vi.waitFor(() => expect(events.errors).toHaveLength(1));
    expect(input.value).toBe("x");

    input.dispatchEvent(new InputEvent("input"));
    await vi.waitFor(() => expect(doc.text()).toBe("xabc"));
    expect(input.value).toBe("");
  });

  // Given: 文書が「abc」、clipboard write が Error("denied") で拒否される
  // When: Ctrl+A の後に Ctrl+C を実行する
  // Then: 「クリップボードへコピーできませんでした」というエラーを1件通知する
  it("Scenario: Clipboard失敗をイベント境界で通知する", async () => {
    const { editor, events, press } = mount("abc");
    editor.open(1, false);
    await settle();
    writeClipboardText.mockRejectedValueOnce(new Error("denied"));
    press("a", { ctrlKey: true });
    await settle();

    press("c", { ctrlKey: true });
    await vi.waitFor(() => expect(events.errors).toHaveLength(1));

    expect(events.errors[0].message).toBe("クリップボードへコピーできませんでした");
  });

  // Given: クリップボードにPNG画像と「123456」のtext/plainが同時にある
  // When: エディタのpasteイベントへそのクリップボードを渡す
  // Then: pasteイベントを止めず、数値を文書へ挿入し、画像保存へ回さない
  it("Scenario: 混在するクリップボードでは文字の貼り付けを優先する", async () => {
    const saveImage = vi.fn(async () => "image_markdown/memo/pasted-image.png");
    const { editor, doc, input } = mount("", saveImage);
    editor.open(1, false);
    await settle();
    const image = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        items: [{ type: "image/png", getAsFile: () => image }],
        getData: (type: string) => type === "text/plain" ? "123456" : "",
      },
    });

    input.dispatchEvent(event);
    if (!event.defaultPrevented) {
      input.value = "123456";
      input.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        inputType: "insertFromPaste",
        data: "123456",
      }));
    }
    await settle();

    expect(event.defaultPrevented).toBe(false);
    expect(doc.text()).toBe("123456");
    expect(saveImage).not.toHaveBeenCalled();
  });

  // Given: readTextの結果が「123456」、空文字、または読み込みエラーで、clipboard.readにPNG画像がある場合とない場合がある
  // When: エディタの右クリックメニューから「貼り付け」を選ぶ
  // Then: 文字があれば文字を挿入し、なければ画像へフォールバックする
  // Examples: 文字あり→文字を挿入、空文字/読み込みエラーと画像あり→画像を挿入
  it.each([
    { scenario: "文字があれば画像より優先する", text: "123456", hasImage: true, readError: undefined },
    { scenario: "文字のみを貼り付ける", text: "123456", hasImage: false, readError: undefined },
    { scenario: "文字が空なら画像へフォールバックする", text: "", hasImage: true, readError: undefined },
    { scenario: "文字の読み込みに失敗したら画像へフォールバックする", text: "", hasImage: true, readError: new Error("text unavailable") },
  ])("Scenario: 貼り付けメニューは$scenario", async ({ text, hasImage, readError }) => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 300, close: vi.fn() })));
    const saveImage = vi.fn(async () => "image_markdown/memo/pasted-image.png");
    const { editor, doc, events, host } = mount("", saveImage);
    editor.open(1, false);
    await settle();
    const image = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const clipboardRead = vi.fn(async () => hasImage ? [{
      types: ["image/png"],
      getType: async () => image,
    }] : []);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { read: clipboardRead },
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);

    try {
      if (readError) readClipboardText.mockRejectedValueOnce(readError);
      else readClipboardText.mockResolvedValueOnce(text);
      host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
      );
      [...dropdown.querySelectorAll<HTMLElement>(".dd-label")]
        .find((item) => item.textContent === "貼り付け")!.closest<HTMLElement>(".dd-item")!.click();
      await settle();

      if (text) {
        expect(doc.text()).toBe(text);
        expect(clipboardRead).not.toHaveBeenCalled();
        expect(saveImage).not.toHaveBeenCalled();
      } else {
        expect(clipboardRead).toHaveBeenCalledOnce();
        expect(saveImage).toHaveBeenCalledWith([1, 2, 3], "image/png");
        expect(doc.text()).toContain("<img src=\"image_markdown/memo/pasted-image.png\"");
        expect(doc.text()).toContain('width="300"');
      }
      expect(events.errors).toHaveLength(0);
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
      dropdown.remove();
    }
  });

  // Given: 文書が「memo」、画像BlobがPNG形式でバイト列 [1,2,3]、元画像の幅が1600px、saveImage が相対パスを返す
  // When: その画像を clipboardData.items から paste する
  // Then: paste が preventDefault され、saveImage([1,2,3], "image/png") が呼ばれ、文書に `<img src="image_markdown/memo/pasted-image.png" alt="貼り付け画像" width="900">` が含まれる
  it("Scenario: 画像の貼り付けで相対リンク付きタグを挿入する", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1600, close: vi.fn() })));
    const saveImage = vi.fn(async () => "image_markdown/memo/pasted-image.png");
    const { editor, doc, input } = mount("memo", saveImage);
    editor.open(1, false);
    await settle();
    const image = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        items: [{ type: "image/png", getAsFile: () => image }],
        getData: () => "",
      },
    });

    input.dispatchEvent(event);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    expect(saveImage).toHaveBeenCalledWith([1, 2, 3], "image/png");
    expect(doc.text()).toContain("<img src=\"image_markdown/memo/pasted-image.png\" alt=\"貼り付け画像\" width=\"900\">");
  });

  // Given: 設定幅900pxより小さい300pxの画像がある
  // When: Ctrl+Vで画像を貼り付ける
  // Then: 保存画像は変えず、タグは元画像の幅300pxを使う
  it("Scenario: 小さい貼り付け画像を拡大しない", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 300, close })));
    const saveImage = vi.fn(async () => "image_markdown/memo/pasted-image.png");
    const { editor, doc, input } = mount("", saveImage);
    editor.open(1, false);
    await settle();
    const image = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      items: [{ type: "image/png", getAsFile: () => image }], getData: () => "",
    } });
    input.dispatchEvent(event);
    await settle();
    expect(doc.text()).toBe('<img src="image_markdown/memo/pasted-image.png" alt="貼り付け画像" width="300">\n');
    expect(saveImage).toHaveBeenCalledWith([1, 2, 3], "image/png");
    expect(close).toHaveBeenCalledOnce();
  });

  // Given: 1600pxの画像があり、幅指定が有効である
  // When: 同じエディタで設定を変更して画像を繰り返し貼り付ける
  // Then: 既存タグは変えず、次の貼り付けから新しい上限を使い、無指定時は寸法を調べない
  it("Scenario: 表示幅の設定変更を次の画像貼り付けから適用する", async () => {
    const decode = vi.fn(async () => ({ width: 1600, close: vi.fn() }));
    vi.stubGlobal("createImageBitmap", decode);
    const { editor, doc, input } = mount("", vi.fn(async () => "image.png"));
    editor.open(1, false);
    await settle();
    const image = new Blob([new Uint8Array([1])], { type: "image/png" });
    const paste = async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: {
        items: [{ type: "image/png", getAsFile: () => image }], getData: () => "",
      } });
      input.dispatchEvent(event);
      await settle();
    };
    await paste();
    setSetting("pastedImageWidth", 1200);
    await paste();
    setSetting("pastedImageWidthEnabled", false);
    await paste();
    expect(doc.text()).toBe([
      '<img src="image.png" alt="貼り付け画像" width="900">',
      '<img src="image.png" alt="貼り付け画像" width="1200">',
      '<img src="image.png" alt="貼り付け画像">', "",
    ].join("\n"));
    expect(decode).toHaveBeenCalledTimes(2);
  });

  // Given: 画像の寸法取得が失敗する、APIが利用できない、または幅が0である
  // When: 画像を貼り付ける
  // Then: 保存と貼り付けは成功し、width属性を省略する
  it.each(["error", "unavailable", "zero"])("Scenario: 寸法不明の画像も幅指定なしで貼り付ける（%s）", async (scenario) => {
    vi.stubGlobal("createImageBitmap", scenario === "unavailable" ? undefined : vi.fn(async () => {
      if (scenario === "error") throw new Error("decode failed");
      return { width: 0, close: vi.fn() };
    }));
    const saveImage = vi.fn(async () => "image.png");
    const { editor, doc, input, events } = mount("", saveImage);
    editor.open(1, false);
    await settle();
    const image = new Blob([new Uint8Array([1])], { type: "image/png" });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      items: [{ type: "image/png", getAsFile: () => image }], getData: () => "",
    } });
    input.dispatchEvent(event);
    await settle();
    expect(doc.text()).toBe('<img src="image.png" alt="貼り付け画像">\n');
    expect(saveImage).toHaveBeenCalledWith([1], "image/png");
    expect(events.errors).toHaveLength(0);
  });

  // Given: 外部ファイルパスが「C:\work\memo.txt」、revealInExplorer がspyである
  // When: .ve-scroll 上で contextmenu を開き「エクスプローラで開く」をクリックする
  // Then: revealInExplorer が実ファイルのパスで1回だけ呼ばれる
  it("Scenario: 保存済みメモの右クリックから実ファイルをExplorerで開く", async () => {
    const revealInExplorer = vi.fn();
    const openInNewTab = vi.fn();
    const openAs = vi.fn();
    const { editor, host } = mount("memo", undefined, {
      revealInExplorer,
      openInNewTab,
      openAs,
      openInNewWindow: vi.fn(),
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, false, false, "C:\\work\\memo.txt");
    await settle();

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-label")].map((element) => element.textContent)).toEqual([
      "エクスプローラで開く",
      "新規タブで開く",
      "新規ウィンドウで開く",
      "形式を指定して開く ▸",
      "元に戻す",
      "やり直し",
      "切り取り",
      "コピー",
      "貼り付け",
      "削除",
      "すべて選択",
      "コマンドを登録...",
      "プレビュー",
      "Windowsアプリで開く",
    ]);
    expect(dropdown.querySelector<HTMLElement>(".dd-label")?.textContent).toBe("エクスプローラで開く");
    const editorIcons = [
      ["エクスプローラで開く", MENU_ICON.explorer],
      ["新規タブで開く", MENU_ICON.newTab],
      ["新規ウィンドウで開く", MENU_ICON.newWindow],
      ["形式を指定して開く ▸", MENU_ICON.more],
      ["元に戻す", MENU_ICON.undo],
      ["やり直し", MENU_ICON.redo],
      ["切り取り", MENU_ICON.cut],
      ["コピー", MENU_ICON.copy],
      ["貼り付け", MENU_ICON.paste],
      ["削除", MENU_ICON.delete],
      ["すべて選択", MENU_ICON.selectAll],
      ["プレビュー", MENU_ICON.text],
      ["Windowsアプリで開く", MENU_ICON.external],
    ] as const;
    for (const [label, icon] of editorIcons) {
      const menuItem = [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
        .find((element) => element.textContent === label);
      expect(menuItem?.querySelector(`.${icon}`), label).not.toBeNull();
    }
    expect(dropdown.querySelectorAll(".dd-sep")).toHaveLength(6);
    const item = [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((element) => element.textContent === "エクスプローラで開く");
    item?.click();
    await settle();

    expect(revealInExplorer).toHaveBeenCalledWith("C:\\work\\memo.txt", false);

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((element) => element.textContent === "新規タブで開く")!.click();
    await settle();
    expect(openInNewTab).toHaveBeenCalledOnce();

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((element) => element.textContent === "形式を指定して開く ▸")!.click();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-submenu .dd-item")]
      .find((element) => element.textContent === ".md")!.click();
    await settle();
    expect(openAs).toHaveBeenCalledWith("md");
  });

  // Feature: エディタ右クリックからプレビューを切り替える
  // Scenario: 単一の「プレビュー」項目は既存の切替操作を使う
  // Given: プレビュー切替portを持つエディタ
  // When: 右クリックメニューの「プレビュー」を選ぶ
  // Then: 既存の切替操作を1回呼ぶ
  it("Scenario: 右クリックのプレビュー項目が既存の切替操作を呼ぶ", async () => {
    const togglePreview = vi.fn();
    const { host } = mount("memo", undefined, { togglePreview });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    const preview = [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "プレビュー");
    expect(preview).toBeDefined();
    preview?.click();
    await settle();

    expect(togglePreview).toHaveBeenCalledOnce();
  });

  // Given: 外部ファイルパスと新規ウィンドウ操作がある
  // When: エディタの右クリックメニューから新規ウィンドウで開く
  // Then: 外部ファイルパスを新規ウィンドウ操作へ渡す
  it("Scenario: エディタの右クリックから新規ウィンドウで開く", async () => {
    const openInNewWindow = vi.fn();
    const { editor, host } = mount("memo", undefined, {
      revealInExplorer: vi.fn(),
      openInNewWindow,
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, false, false, "C:\\work\\memo.txt");
    await settle();

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "新規ウィンドウで開く")!.click();
    await settle();

    expect(openInNewWindow).toHaveBeenCalledWith("C:\\work\\memo.txt");
  });

  // Given: Editorへ文書Aを表示し、次に文書B、最後に無題文書を表示する
  // When: 各表示状態でEditor本文を右クリックする
  // Then: Explorer対象はAからBへ更新され、無題文書ではメニューから消える
  it("Scenario: 文書切替でExplorer対象を更新し無題文書で消去する", async () => {
    const revealInExplorer = vi.fn();
    const { editor, host } = mount("memo", undefined, { revealInExplorer });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    const openExplorer = async () => {
      host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
      );
      const item = [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
        .find((element) => element.textContent === "エクスプローラで開く");
      item?.click();
      await settle();
    };

    editor.open(1, false, false, "C:\\work\\a.txt");
    await settle();
    await openExplorer();
    expect(revealInExplorer).toHaveBeenLastCalledWith("C:\\work\\a.txt", false);

    editor.open(1, false, false, "C:\\work\\b.txt");
    await settle();
    await openExplorer();
    expect(revealInExplorer).toHaveBeenLastCalledWith("C:\\work\\b.txt", false);

    editor.open(1, false);
    await settle();
    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-label")].map((item) => item.textContent))
      .not.toContain("エクスプローラで開く");
  });

  // Given: 未保存の新規メモを表示している
  // When: エディタ本文のコンテキストメニューを開く
  // Then: 新規タブと形式指定は表示しない
  it("Scenario: 未保存メモでは文書を開く操作を表示しない", async () => {
    const { editor, host } = mount("memo", undefined, {
      openInNewTab: vi.fn(),
      openAs: vi.fn(),
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, false);
    await settle();

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );

    const labels = [...dropdown.querySelectorAll<HTMLElement>(".dd-label")]
      .map((item) => item.textContent);
    expect(labels).not.toContain("新規タブで開く");
    expect(labels).not.toContain("形式を指定して開く ▸");
  });

  // Given: 外部ファイルパスがあり、Explorer起動がError("explorer failed")で拒否される
  // When: 保存済みメモの右クリックから「エクスプローラで開く」をクリックする
  // Then: エディタのエラー境界から「エクスプローラで開けませんでした」を通知する
  it("Scenario: 保存済みメモのExplorer起動失敗を通知する", async () => {
    const revealInExplorer = vi.fn().mockRejectedValue(new Error("explorer failed"));
    const { editor, host, events } = mount("memo", undefined, {
      revealInExplorer,
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, false, false, "C:\\work\\memo.txt");
    await settle();

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((element) => element.textContent === "エクスプローラで開く")!.click();

    await vi.waitFor(() => expect(events.errors).toContainEqual({
      message: "エクスプローラで開けませんでした",
      error: expect.any(Error),
    }));
  });

  // Given: 外部ファイルパスがあり、文書を閲覧専用で開いている
  // When: .ve-scroll 上でコンテキストメニューを開く
  // Then: 編集項目と登録系項目を出さず、Explorerを先頭に維持する
  it("Scenario: 閲覧専用メモの右クリック項目を編集なしで並べる", async () => {
    const { editor, host } = mount("memo", undefined, {
      revealInExplorer: vi.fn(),
      openInNewTab: vi.fn(),
      openInNewWindow: vi.fn(),
      openAs: vi.fn(),
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, true, false, "C:\\work\\memo.txt");
    await settle();

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );

    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-label")].map((item) => item.textContent)).toEqual([
      "エクスプローラで開く",
      "新規タブで開く",
      "新規ウィンドウで開く",
      "形式を指定して開く ▸",
      "コピー",
      "すべて選択",
      "コマンドを登録...",
      "プレビュー",
      "Windowsアプリで開く",
    ]);
    expect(dropdown.querySelectorAll(".dd-sep")).toHaveLength(5);
    for (const [label, icon] of [
      ["エクスプローラで開く", MENU_ICON.explorer],
      ["コピー", MENU_ICON.copy],
      ["すべて選択", MENU_ICON.selectAll],
      ["プレビュー", MENU_ICON.text],
      ["Windowsアプリで開く", MENU_ICON.external],
    ] as const) {
      const item = [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
        .find((element) => element.textContent === label);
      expect(item?.querySelector(`.${icon}`), label).not.toBeNull();
    }
  });

  // Given: 文書が「one\ntwo」、dropdown が存在する
  // When: .ve-gutter 上で contextmenu を開く
  // Then: dropdown のラベルに「すべて選択」が含まれ、Explorerは含まれない
  it("Scenario: メモビューの行番号を右クリックしてもコンテキストメニューを表示する", async () => {
    const { editor, host } = mount("one\ntwo");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(2, false);
    await settle();

    host.querySelector<HTMLElement>(".ve-gutter")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );

    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-label")].map((item) => item.textContent))
      .toContain("すべて選択");
    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-label")].map((item) => item.textContent))
      .not.toContain("エクスプローラで開く");
  });

  // Feature: エディタの登録コマンド
  // Scenario: 選択範囲がない保存済みファイルへファイル用コマンドを表示する
  // Given: ファイル用の登録コマンドと保存済みファイルがある
  // When: エディタ本文の右クリックから登録コマンドを実行する
  // Then: {file}を現在のファイルパスへ置換して実行する
  it("Scenario: エディタの右クリックでファイル用登録コマンドを実行する", async () => {
    loadSettings.mockResolvedValue(JSON.stringify({
      registeredCommands: [{ label: "VS Code", prefix: "", command: 'code "{file}"' }],
    }));
    await initSettings();
    const runExternalCommand = vi.fn(async () => {});
    const { editor, host } = mount("memo", undefined, {
      registeredCommandPorts: {
        promptFields: async () => null,
        runExternalCommand,
      },
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, false, false, "C:\\work\\memo.md");
    await settle();

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "登録コマンド（ファイル） ▸")!.click();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-submenu .dd-item")]
      .find((item) => item.textContent?.startsWith("VS Code"))!.click();

    await vi.waitFor(() => expect(runExternalCommand).toHaveBeenCalledWith({
      prefix: "",
      command: 'code "{file}"',
      value: "C:\\work\\memo.md",
      valueKind: "file",
      path: "C:\\work\\memo.md",
    }));
  });

  // Feature: エディタの登録文字列
  // Scenario: 選択範囲をサブメニューからダイアログで登録し、既存項目を編集・削除する
  // Given: エディタに「before」が表示され、登録文字列のダイアログ入力が用意されている
  // When: 選択範囲を登録文字列サブメニューから登録し、既存の登録文字列を歯車で編集して×で削除する
  // Then: 登録・編集は共通ダイアログを通り、追加は選択時だけ既存項目の後ろに表示する
  it("Scenario: 右クリックの登録文字列をダイアログで管理する", async () => {
    loadSettings.mockResolvedValue(JSON.stringify({ registeredStrings: ["before"] }));
    await initSettings();
    const promptFields = vi.fn(async (...args: Parameters<typeof promptFieldsImpl>) => {
      if (args[0] === "登録文字列を登録") {
        expect(args[1][0].value).toBe("before");
        return ["after"];
      }
      expect(args[0]).toBe("登録文字列を編集");
      expect(args[1][0].value).toBe("before");
      return ["edited"];
    });
    const { editor, host } = mount("before", undefined, {
      registeredCommandPorts: {
        promptFields,
        runExternalCommand: vi.fn(async () => {}),
      },
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, false, false, "C:\\work\\memo.md");
    await settle();

    const showContextMenu = () => host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    await editor.selectRange(0, 0, 6);
    showContextMenu();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "登録文字列 ▸")!.click();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-submenu .dd-item")]
      .find((item) => item.textContent === "選択範囲を登録文字列に追加")!.click();
    await vi.waitFor(() => expect(promptFields).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(loadRegisteredStrings()).toEqual(["before", "after"]));

    showContextMenu();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "登録文字列 ▸")!.click();
    const registeredItem = [...dropdown.querySelectorAll<HTMLElement>(".dd-submenu .dd-item")]
      .find((item) => item.textContent?.startsWith("before"))!;
    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-submenu .dd-item")].at(-1)?.textContent)
      .toBe("選択範囲を登録文字列に追加");
    expect([...registeredItem.querySelectorAll<HTMLButtonElement>(".dd-trailing")]
      .map((button) => button.textContent)).toEqual(["⚙", "×"]);
    registeredItem.querySelectorAll<HTMLButtonElement>(".dd-trailing")[0].click();
    await vi.waitFor(() => expect(loadRegisteredStrings()).toEqual(["edited", "after"]));

    showContextMenu();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "登録文字列 ▸")!.click();
    const editedItem = [...dropdown.querySelectorAll<HTMLElement>(".dd-submenu .dd-item")]
      .find((item) => item.textContent?.startsWith("edited"))!;
    editedItem.querySelectorAll<HTMLButtonElement>(".dd-trailing")[1].click();
    await vi.waitFor(() => expect(loadRegisteredStrings()).toEqual(["after"]));

    editor.goTo(0, 0);
    showContextMenu();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "登録文字列 ▸")!.click();
    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-submenu .dd-item")]
      .map((item) => item.textContent)).not.toContain("選択範囲を登録文字列に追加");
  });

  // Given: 文書が「https://example.com」、選択範囲がURL全体、promptFields が「ブラウザ」「open {string_in_url}」を返し、外部パスが「C:\work\memo.txt」
  // When: 「コマンドを登録...」を選び、登録されたコマンドを選んで実行し、その後実行失敗も発生させる
  // Then: 第2入力欄のラベルがplaceholderの説明付きで、成功時にURLエンコードした文字列が実行され、失敗時に「登録コマンドを実行できませんでした」と Error を含むイベントが通知される
  it("Scenario: メモビューの登録コマンドへ選択文字列を渡す", async () => {
    const promptFields = vi.fn(async () => ["ブラウザ", "default", "html", "memory", "open {string_in_url}"]);
    const runExternalCommand = vi.fn(async () => {});
    const registeredCommandPorts: RegisteredCommandMenuPorts = { promptFields, runExternalCommand };
    const { editor, host, events } = mount("https://example.com", undefined, {
      revealInExplorer: vi.fn(),
      openInNewTab: vi.fn(),
      openInNewWindow: vi.fn(),
      openAs: vi.fn(),
      registeredCommandPorts,
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, false, false, "C:\\work\\memo.txt");
    await editor.restoreViewState({
      anchor: { line: 0, col: 0 },
      caret: { line: 0, col: 19 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });

    const showContextMenu = () => host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    showContextMenu();
    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-label")].map((item) => item.textContent)).toEqual([
      "エクスプローラで開く",
      "新規タブで開く",
      "新規ウィンドウで開く",
      "形式を指定して開く ▸",
      "元に戻す",
      "やり直し",
      "切り取り",
      "コピー",
      "貼り付け",
      "削除",
      "すべて選択",
      "選択範囲を登録文字列に追加",
      "コマンドを登録...",
      "プレビュー",
      "Windowsアプリで開く",
    ]);
    for (const [label, icon] of [
      ["エクスプローラで開く", MENU_ICON.explorer],
      ["選択範囲を登録文字列に追加", MENU_ICON.registeredString],
      ["コマンドを登録...", MENU_ICON.command],
    ] as const) {
      const item = [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
        .find((element) => element.textContent === label);
      expect(item?.querySelector(`.${icon}`), label).not.toBeNull();
    }
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "コマンドを登録...")!.click();

    await vi.waitFor(() => expect(promptFields).toHaveBeenCalled());
    const fields = (promptFields.mock.calls[0] as unknown as [string, { label: string }[]])[1];
    expect(fields[1].label).toBe("出力モード");
    expect(fields[4].label).toContain("{string}=対象文字列");
    expect(fields[4].label).toContain("{string_in_url}=URL用エンコード文字列");

    showContextMenu();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "登録コマンド（選択文字列） ▸")!.click();
    const commandItem = dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item");
    commandItem?.click();

    await vi.waitFor(() => expect(runExternalCommand).toHaveBeenCalledWith({
      prefix: "",
      command: "open {string_in_url}",
      value: "https://example.com",
      valueKind: "string",
      path: "C:\\work\\memo.txt",
    }));

    runExternalCommand.mockRejectedValueOnce(new Error("command failed"));
    showContextMenu();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "登録コマンド（選択文字列） ▸")!.click();
    dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item")!.click();
    await vi.waitFor(() => expect(events.errors).toContainEqual({
      message: "登録コマンドを実行できませんでした",
      error: expect.any(Error),
    }));
  });

  // Given: 文書が「https://example.com」、選択範囲がURL全体、updateSetting が Error("save failed") で拒否される
  // When: contextmenu から「コマンドを登録...」をクリックする
  // Then: 「コマンドを登録できませんでした」と Error を含むイベントが通知される
  it("Scenario: メモビューの登録コマンド保存失敗を通知する", async () => {
    const promptFields = vi.fn(async () => ["ブラウザ", "open {string}"]);
    const registeredCommandPorts: RegisteredCommandMenuPorts = {
      promptFields,
      runExternalCommand: vi.fn(async () => {}),
    };
    const { editor, host, events } = mount("https://example.com", undefined, {
      registeredCommandPorts,
    });
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.appendChild(dropdown);
    editor.open(1, false, false, "C:\\work\\memo.txt");
    await editor.restoreViewState({
      anchor: { line: 0, col: 0 },
      caret: { line: 0, col: 19 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });
    updateSetting.mockRejectedValueOnce(new Error("save failed"));

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }),
    );
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "コマンドを登録...")!.click();

    await vi.waitFor(() => expect(events.errors).toContainEqual({
      message: "コマンドを登録できませんでした",
      error: expect.any(Error),
    }));
  });

  // Given: 文書が「one\ntwo」、編集モードで開いている
  // When: goTo(1, 2) を実行する
  // Then: onCursor の通知値が1始まりの [2, 3] になる
  it("Scenario: goTo はキャレット位置を1始まりで通知する", async () => {
    const { editor, events } = mount("one\ntwo");
    editor.open(2, false);
    await settle();
    editor.goTo(1, 2);
    await settle();
    expect(events.cursor).toEqual([2, 3]);
  });

  // Given: 40行の文書、scroll.clientHeight=100、editor.open(40, false) の状態
  // When: goTo(20, 0) を実行する
  // Then: captureViewState().topLine が18、scroll.scrollTop が360になる
  it("Scenario: goTo も対象行をメモビューの中央へ置く", async () => {
    const { editor, host } = mount(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(40, false);

    editor.goTo(20, 0);

    expect(editor.captureViewState().topLine).toBe(18);
    expect(scroll.scrollTop).toBe(360);
  });

  // Given: 40行の文書、clientHeight=100、topLine=2、キャレットが表示領域の最下行である6行目6列目
  // When: Enter で7行目を作り、その行へ「continued」を続けて入力する
  // Then: 入力内容が文書へ反映され、キャレット行7が表示され続けるため topLine=3、scrollTop=60になる
  it("Scenario: 表示領域の最下行で改行して続けて入力しても新しいキャレット行を表示する", async () => {
    const { editor, doc, host, press, type } = mount(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(40, false);
    await editor.restoreViewState({
      anchor: { line: 6, col: 6 },
      caret: { line: 6, col: 6 },
      topLine: 2,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });

    press("Enter");
    await settle();
    type("continued");
    await settle();

    expect(editor.captureViewState().caret).toEqual({ line: 7, col: 9 });
    expect(doc.text()).toContain("continued\nline 7");
    expect(editor.captureViewState().topLine).toBe(3);
    expect(scroll.scrollTop).toBe(60);
  });

  // Given: 文書が「start」、clientHeight=100、編集モードで開いている
  // When: 改行を8回連続入力する
  // Then: キャレットが8行目0列目、topLine が4、scrollTop が80になる
  it("Scenario: 文書末尾で改行文字を連続入力しても常に入力行を表示する", async () => {
    const { editor, host, type } = mount("start");
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(1, false);

    for (let i = 0; i < 8; i += 1) {
      type("\n");
      await settle();
    }

    expect(editor.captureViewState().caret).toEqual({ line: 8, col: 0 });
    expect(editor.captureViewState().topLine).toBe(4);
    expect(scroll.scrollTop).toBe(80);
  });

  // Given: 1行だけの新規メモ、clientHeight=100、編集モードで開いている
  // When: Enterを10回連続入力する
  // Then: 11行分のスクロール範囲を作り、末尾行を表示しながら直前の行も描画する
  it("Scenario: 新規メモでEnterを連打しても行数とスクロール範囲が増える", async () => {
    const { editor, doc, host, press } = mount("");
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    const inner = host.querySelector<HTMLElement>(".ve-inner")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(1, false);
    await settle();

    for (let i = 0; i < 10; i += 1) {
      press("Enter");
      await settle();
    }

    expect(editor.captureViewState().caret).toEqual({ line: 10, col: 0 });
    expect(doc.text()).toBe("\n".repeat(10));
    expect(inner.style.height).toBe("220px");
    expect(scroll.scrollTop).toBe(120);
    expect(host.querySelectorAll<HTMLElement>(".ve-gnum")).toHaveLength(11);
    expect([...host.querySelectorAll<HTMLElement>(".ve-gnum")].map((row) => row.dataset.line)).toContain("10");
  });

  // Feature: 編集中の垂直スクロール保持
  // Scenario: 行途中の表示位置で文字を編集してもスクロール位置を変えない
  // Given: 40行のメモを表示し、行頭に揃っていない位置を表示している
  // When: 表示中の行へ文字を入力する
  // Then: 編集前のピクセル単位の垂直スクロール位置を保持する
  it("行途中の表示位置で編集しても垂直スクロール位置を保持する", async () => {
    const { editor, host, type } = mount(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(40, false);
    await editor.restoreViewState({
      anchor: { line: 4, col: 1 },
      caret: { line: 4, col: 1 },
      topLine: 2,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });
    scroll.scrollTop = 47;

    type("X");
    await settle();

    expect(scroll.scrollTop).toBe(47);
  });

  // Given: 40行の文書、clientHeight=100、編集モードで開いている
  // When: 20行目の0列目から4列目を selectRange する
  // Then: topLine が18、scrollTop が360になる
  it("Scenario: 検索結果の範囲選択は対象行をメモビューの中央へ置く", async () => {
    const { editor, host } = mount(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(40, false);

    await editor.selectRange(20, 0, 4);

    expect(editor.captureViewState().topLine).toBe(18);
    expect(scroll.scrollTop).toBe(360);
  });

  // Given: 40行の文書、clientHeight=100、forward=true/false、検索結果が20行目0〜7列
  // When: 検索欄に「line 20」を設定して次へ/前へを押す
  // Then: どちらの方向でも topLine が18、scrollTop が360になる
  it.each([
    ["次へ", true],
    ["前へ", false],
  ])("Scenario: 本文検索の%s結果は対象行をメモビューの中央へ置く", async (_label, forward) => {
    const { editor, doc, host } = mount(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(40, false);
    await settle();

    const result = { start: { line: 20, col: 0 }, end: { line: 20, col: 7 } };
    if (forward) doc.client.findStep = async () => ({ kind: "Found", ...result });
    else doc.client.find = async () => result;

    editor.openSearch();
    const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findIn.value = "line 20";
    findIn.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: !forward,
      bubbles: true,
    }));
    await settle();

    expect(editor.captureViewState().topLine).toBe(18);
    expect(scroll.scrollTop).toBe(360);
  });

  // Feature: 可視範囲内の検索一致強調
  // Scenario: 検索欄へ入力すると画面内の全一致へ背景色を付ける
  // Given: 可視範囲にneedleが3個ある文書
  // When: 検索欄へneedleを入力する
  // Then: Enterを待たず3個すべての強調要素を描画する
  it("Scenario: 入力時点で可視範囲の全一致を強調する", async () => {
    const { editor, host } = mount("needle x needle\nnone\nneedle");
    editor.open(3, false);
    await settle();

    editor.openSearch();
    const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findIn.value = "needle";
    findIn.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(host.querySelectorAll(".ve-find-hit")).toHaveLength(3));
  });

  // Feature: 改行・タブ検索結果の一致強調
  // Scenario: `\n\t`で行末から次行のタブまでを検索する
  // Given: 1行目の直後にタブで始まる2行目がある
  // When: 検索欄へ`\n\t`を入力する
  // Then: 改行位置とタブの両方へ黄色い一致背景を描画する
  it("Scenario: 改行とタブをまたぐ検索結果を強調する", async () => {
    const { editor, doc, host } = mount("one\n\ttwo");
    doc.client.findAllInRange = vi.fn().mockResolvedValue([{
      start: { line: 0, col: 3 },
      end: { line: 1, col: 1 },
    }]);
    editor.open(2, false);
    await settle();
    editor.openSearch();

    const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findIn.value = "\\n\\t";
    findIn.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(host.querySelectorAll(".ve-find-hit")).toHaveLength(2));
    expect(doc.client.findAllInRange).toHaveBeenCalledWith("\n\t", 0, 2, false, false, false);
  });

  // Feature: タブ検索結果の一致強調
  // Scenario: `\t`でタブ文字を検索する
  // Given: 行内にタブ文字がある
  // When: 検索欄へ`\t`を入力する
  // Then: タブ位置へ黄色い一致背景を描画する
  it("Scenario: タブ文字の検索結果を強調する", async () => {
    const { editor, doc, host } = mount("a\tb");
    doc.client.findAllInRange = vi.fn().mockResolvedValue([{
      start: { line: 0, col: 1 },
      end: { line: 0, col: 2 },
    }]);
    editor.open(1, false);
    await settle();
    editor.openSearch();

    const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findIn.value = "\\t";
    findIn.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(host.querySelectorAll(".ve-find-hit")).toHaveLength(1));
    expect(doc.client.findAllInRange).toHaveBeenCalledWith("\t", 0, 1, false, false, false);
  });

  // Feature: 改行だけの検索結果の一致強調
  // Scenario: `\n`で行末の改行を検索する
  // Given: 2行の文書がある
  // When: 検索欄へ`\n`を入力する
  // Then: 次行の先頭へ余分な強調を描かず、改行位置だけを強調する
  it("Scenario: 改行だけの検索結果で次行の先頭を余分に強調しない", async () => {
    const { editor, doc, host } = mount("one\ntwo");
    doc.client.findAllInRange = vi.fn().mockResolvedValue([{
      start: { line: 0, col: 3 },
      end: { line: 1, col: 0 },
    }]);
    editor.open(2, false);
    await settle();
    editor.openSearch();

    const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findIn.value = "\\n";
    findIn.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(host.querySelectorAll(".ve-find-hit")).toHaveLength(1));
    expect(doc.client.findAllInRange).toHaveBeenCalledWith("\n", 0, 2, false, false, false);
  });

  // Feature: 検索窓を開いた直後の一致強調
  // Scenario: 選択文字列を初期検索語として検索窓を開く
  // Given: 可視範囲にneedleが3個あり、先頭のneedleを選択している
  // When: 検索窓を表示する
  // Then: 入力イベントや▼操作を待たず3個すべての強調要素を描画する
  it("Scenario: 検索窓を開いた瞬間に初期検索語を強調する", async () => {
    const { editor, host } = mount("needle x needle\nnone\nneedle");
    editor.open(3, false);
    await settle();
    await editor.selectRange(0, 0, 6);

    editor.openSearch();

    expect(host.querySelector<HTMLInputElement>(".ve-find-in")?.value).toBe("needle");
    await vi.waitFor(() => expect(host.querySelectorAll(".ve-find-hit")).toHaveLength(3));
  });

  // Feature: フォルダ検索結果を開いたエディタの一致強調
  // Scenario: フォルダ検索条件で可視範囲の全一致を強調する
  // Given: 可視範囲に正規表現の一致が3個あり、検索ダイアログは閉じている
  // When: フォルダ検索由来の検索語と一致条件を設定する
  // Then: 同じ条件で可視範囲を検索し、3個すべての背景を描画する
  it("Scenario: フォルダ検索条件で可視範囲の全一致を強調する", async () => {
    const { editor, doc, host } = mount("note1 note2\nnone\nnote3");
    const matches = [
      { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } },
      { start: { line: 0, col: 6 }, end: { line: 0, col: 11 } },
      { start: { line: 2, col: 0 }, end: { line: 2, col: 5 } },
    ];
    const findAllInRange = vi.fn().mockResolvedValue(matches);
    doc.client.findAllInRange = findAllInRange;
    editor.open(3, false);
    await settle();

    editor.setFindHighlightQuery("note\\d", false, true, false);

    await vi.waitFor(() => expect(findAllInRange).toHaveBeenCalledWith("note\\d", 0, 3, false, true, false));
    await vi.waitFor(() => expect(host.querySelectorAll(".ve-find-hit")).toHaveLength(3));
    expect(host.querySelector<HTMLElement>(".ve-find")?.hidden).toBe(true);
  });

  // Feature: エディタの選択範囲置換
  // Given: 同じ行の選択範囲内外にneedleがある
  // When: 置換入力欄へ移動して選択のみを押す
  // Then: 選択内だけ置換し、文字数が増えた対象範囲を選択し続ける
  it("Scenario: 部分行の選択内だけを一括置換する", async () => {
    const { editor, doc, host } = mount("needle needle needle needle");
    editor.open(1, false);
    await settle();
    await editor.selectRange(0, 7, 20);

    editor.openSearch();
    host.querySelector<HTMLInputElement>(".ve-find-in")!.value = "needle";
    const replacement = host.querySelector<HTMLInputElement>(".ve-rep-in")!;
    replacement.focus();
    replacement.value = "longer hit";
    host.querySelector<HTMLButtonElement>(".ve-rep-selection")!.click();
    await settle();

    expect(doc.text()).toBe("needle longer hit longer hit needle");
    expect(editor.captureViewState()).toMatchObject({ anchor: { line: 0, col: 7 }, caret: { line: 0, col: 28 } });
  });

  // When: 本文の一部を選んで検索語を入力し、一致箇所へ移動した後に選択のみを押す
  // Then: 最初に選んだ範囲内を置換し、検索一致の選択へ対象範囲を縮めない
  it("Scenario: 検索語入力後も元の選択範囲を置換対象に保つ", async () => {
    // Given: 置換対象の範囲と、その外に検索一致がある本文
    const { editor, doc, host } = mount("needle needle needle needle");
    editor.open(1, false);
    await settle();
    await editor.selectRange(0, 7, 20);
    doc.client.findStep = async () => ({ kind: "Found", start: { line: 0, col: 21 }, end: { line: 0, col: 27 } });
    editor.openSearch();
    const search = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    search.value = "needle";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(editor.captureViewState().caret).toEqual({ line: 0, col: 27 }));
    const replacement = host.querySelector<HTMLInputElement>(".ve-rep-in")!;
    replacement.focus();
    replacement.value = "hit";
    host.querySelector<HTMLButtonElement>(".ve-rep-selection")!.click();
    await vi.waitFor(() => expect(doc.text()).toBe("needle hit hit needle"));
    expect(editor.captureViewState()).toMatchObject({ anchor: { line: 0, col: 7 }, caret: { line: 0, col: 14 } });
  });

  // Given: 未選択の本文に検索一致がある
  // When: 検索語入力で一致が選択表示される
  // Then: 本文で選んだ範囲がなければ選択のみは使えない
  it("Scenario: 検索一致の選択だけでは選択のみを有効にしない", async () => {
    const { editor, doc, host } = mount("needle needle");
    editor.open(1, false);
    await settle();
    doc.client.findStep = async () => ({ kind: "Found", start: { line: 0, col: 0 }, end: { line: 0, col: 6 } });
    editor.openSearch();
    const search = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    search.value = "needle";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(editor.captureViewState().caret).toEqual({ line: 0, col: 6 }));
    expect(host.querySelector<HTMLButtonElement>(".ve-rep-selection")!.disabled).toBe(true);
  });

  // Given: 選択境界をまたぐ一致と範囲内の一致があり、逆向きに選択している
  // When: 選択のみで置換後、Undoを1回実行する
  // Then: 完全に収まる一致だけ置換し、選択方向を保ち、全文を1回で戻せる
  it("Scenario: 逆方向選択の境界をまたぐ一致は置換せずUndo一回で戻す", async () => {
    const original = "needle needle needle needle";
    const { editor, doc, host, press } = mount(original);
    editor.open(1, false);
    await settle();
    await editor.restoreViewState({ anchor: { line: 0, col: 24 }, caret: { line: 0, col: 3 }, topLine: 0, wrapIntraLinePx: 0, scrollLeft: 0 });
    editor.openSearch();
    host.querySelector<HTMLInputElement>(".ve-find-in")!.value = "needle";
    host.querySelector<HTMLInputElement>(".ve-rep-in")!.value = "hit";
    host.querySelector<HTMLButtonElement>(".ve-rep-selection")!.click();
    await vi.waitFor(() => expect(doc.text()).toBe("needle hit hit needle"));
    expect(editor.captureViewState()).toMatchObject({ anchor: { line: 0, col: 18 }, caret: { line: 0, col: 3 } });
    editor.focus();
    press("z", { ctrlKey: true });
    await vi.waitFor(() => expect(doc.text()).toBe(original));
  });

  // Given: 表示外まで続く複数行の選択範囲がある
  // When: 改行を含む文字列で選択のみを置換する
  // Then: 表示外も選択範囲内なら置換し、改行増加後の範囲を選択する
  it("Scenario: 表示外までの複数行選択で改行を増やしても範囲を保持する", async () => {
    const { editor, doc, host } = mount("needle\nneedle\nneedle\nneedle");
    Object.defineProperty(host.querySelector(".ve-scroll")!, "clientHeight", { configurable: true, value: 20 });
    editor.open(4, false);
    await settle();
    await editor.restoreViewState({ anchor: { line: 0, col: 6 }, caret: { line: 2, col: 6 }, topLine: 0, wrapIntraLinePx: 0, scrollLeft: 0 });
    editor.openSearch();
    host.querySelector<HTMLInputElement>(".ve-find-in")!.value = "needle";
    host.querySelector<HTMLInputElement>(".ve-rep-in")!.value = "猫\\n犬";
    host.querySelector<HTMLButtonElement>(".ve-rep-selection")!.click();
    await vi.waitFor(() => expect(doc.text()).toBe("needle\n猫\n犬\n猫\n犬\nneedle"));
    expect(editor.captureViewState()).toMatchObject({ anchor: { line: 0, col: 6 }, caret: { line: 4, col: 1 } });
  });

  // Given: 検索中に保持した範囲がある
  // When: バーを開いたまま本文で選び直し、空文字で選択のみを置換する
  // Then: 新しい選択内だけ削除し、削除後の選択を保つ
  it("Scenario: 本文で選び直した範囲内だけ削除する", async () => {
    const { editor, doc, host } = mount("needle needle needle");
    editor.open(1, false);
    await settle();
    await editor.selectRange(0, 0, 6);
    editor.openSearch();
    await editor.selectRange(0, 7, 20);
    host.querySelector<HTMLInputElement>(".ve-rep-in")!.focus();
    host.querySelector<HTMLButtonElement>(".ve-rep-selection")!.click();
    await vi.waitFor(() => expect(doc.text()).toBe("needle  "));
    expect(editor.captureViewState()).toMatchObject({ anchor: { line: 0, col: 7 }, caret: { line: 0, col: 8 } });
  });

  // Given: 文書検索から選択範囲端にもゼロ幅一致が返る
  // When: 大文字小文字・正規表現の既存条件で選択のみを押す
  // Then: 選択外を除外し、端の一致を一度ずつ挿入して更新範囲を保持する
  it("Scenario: 正規表現のゼロ幅一致を選択範囲内だけ置換する", async () => {
    const { editor, doc, host } = mount("猫ab犬");
    editor.open(1, false);
    await settle();
    await editor.selectRange(0, 1, 3);
    const find = vi.fn(async () => [0, 1, 2, 3, 4].map(col => ({ start: { line: 0, col }, end: { line: 0, col } })));
    doc.client.findAllInRange = find;
    editor.openSearch();
    host.querySelector<HTMLInputElement>(".ve-find-in")!.value = "x*";
    host.querySelector<HTMLInputElement>(".ve-rep-in")!.value = "!";
    for (const condition of ["case", "regex"]) host.querySelector<HTMLInputElement>(`.ve-find-${condition} input`)!.checked = true;
    host.querySelector<HTMLButtonElement>(".ve-rep-selection")!.click();
    await vi.waitFor(() => expect(doc.text()).toBe("猫!a!b!犬"));
    expect(find).toHaveBeenCalledWith("x*", 0, 1, true, true, false, 50_001);
    expect(editor.captureViewState()).toMatchObject({ anchor: { line: 0, col: 1 }, caret: { line: 0, col: 6 } });
  });

  // Given: 選択がない本文
  // When: 検索バーを開き、本文を選択してから選択を解除する
  // Then: 選択のみボタンは選択がある間だけ有効になる
  it("Scenario: 選択がないと選択のみを無効にする", async () => {
    const { editor, host, press } = mount("needle");
    editor.open(1, false);
    await settle();
    editor.openSearch();
    const button = host.querySelector<HTMLButtonElement>(".ve-rep-selection")!;
    expect(button.disabled).toBe(true);
    await editor.selectRange(0, 0, 6);
    expect(button.disabled).toBe(false);
    press("ArrowRight");
    await vi.waitFor(() => expect(button.disabled).toBe(true));
  });

  // Feature: エディタの選択範囲置換
  // Scenario: 閲覧専用文書では選択内一括置換を実行しない
  // Given: needleを含む閲覧専用文書を表示している
  // When: 「選択のみ」を押す
  // Then: 本文と編集系のbackend呼び出しは変わらない
  it("Scenario: 閲覧専用文書では選択内一括置換を実行しない", async () => {
    const { editor, doc, host } = mount("needle");
    editor.open(1, true);
    await settle();
    await editor.selectRange(0, 0, 6);

    editor.openSearch();
    host.querySelector<HTMLInputElement>(".ve-find-in")!.value = "needle";
    host.querySelector<HTMLInputElement>(".ve-rep-in")!.value = "hit";
    host.querySelector<HTMLButtonElement>(".ve-rep-selection")!.click();
    await settle();

    expect(doc.text()).toBe("needle");
    expect(doc.calls.filter((call) => call.startsWith("edit"))).toEqual([]);
  });

  // Feature: 全て検索パネルの複数選択による「選択のみ」置換
  // Scenario: パネル選択があるときは本文選択より優先して「選択のみ」で一括置換し1回のUndoで戻す
  // Given: "foo foo foo foo" の本文で1つ目を本文選択し、全て検索パネルで2・4件目をCtrl+クリックで選択する
  // When: 置換欄に "bar" を入力して「選択のみ」をクリックし、続けて Ctrl+Z を押す
  // Then: パネル選択の2・4件目のみが1回のeditManyで置換され、パネル選択は全解除され、Ctrl+Z 1回で元に戻る
  it("Scenario: パネル複数選択を本文選択より優先して「選択のみ」で一括置換し1回のUndoで戻せる", async () => {
    const { editor, doc, host, press } = mount("foo foo foo foo");
    editor.open(1, false);
    await settle();
    await editor.selectRange(0, 0, 3);

    editor.openSearch();
    const findInput = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findInput.value = "foo";
    findInput.dispatchEvent(new Event("input"));
    await settle();

    host.querySelector<HTMLButtonElement>(".ve-find-all")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(1));
    document.querySelector<HTMLButtonElement>(".editor-search-results-expand-all")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result-child")).toHaveLength(4));

    const childRows = [...document.querySelectorAll<HTMLButtonElement>(".editor-search-result-child")];
    childRows[1].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    childRows[3].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));

    const replaceButton = host.querySelector<HTMLButtonElement>(".ve-rep-selection")!;
    expect(replaceButton.disabled).toBe(false);
    host.querySelector<HTMLInputElement>(".ve-rep-in")!.value = "bar";
    replaceButton.click();

    await vi.waitFor(() => expect(doc.text()).toBe("foo bar foo bar"));
    expect(doc.calls.filter((call) => call.startsWith("editMany"))).toEqual(["editMany(2)"]);
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>(".editor-search-results-selection")!.hidden).toBe(true));

    press("z", { ctrlKey: true });
    await vi.waitFor(() => expect(doc.text()).toBe("foo foo foo foo"));
  });

  // Feature: 全て検索パネルの複数選択による「選択のみ」置換
  // Scenario: 閲覧専用文書ではパネルで複数選択しても「選択のみ」が無効で置換しない
  // Given: 閲覧専用文書で全て検索パネルから2件選択している
  // When: 置換欄に入力し「選択のみ」ボタンを確認する
  // Then: ボタンは無効のままで編集は発生しない
  it("Scenario: 閲覧専用文書ではパネル複数選択しても選択のみを無効にする", async () => {
    const { editor, doc, host } = mount("foo foo");
    editor.open(1, true);
    await settle();

    editor.openSearch();
    const findInput = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findInput.value = "foo";
    findInput.dispatchEvent(new Event("input"));
    await settle();

    host.querySelector<HTMLButtonElement>(".ve-find-all")!.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(1));

    const groupRow = document.querySelector<HTMLButtonElement>(".editor-search-result-group")!;
    groupRow.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));

    const replaceButton = host.querySelector<HTMLButtonElement>(".ve-rep-selection")!;
    expect(replaceButton.disabled).toBe(true);
    replaceButton.click();
    await settle();
    expect(doc.text()).toBe("foo foo");
  });

  // Scenario: 可視範囲の強調検索が一度だけ失敗する
  // Given: 初回のfindAllInRangeが失敗し、次回はneedleの一致を返す
  // When: 同じ検索語・表示範囲のままスクロールして再描画する
  // Then: 強調検索を再試行し、一致背景を描画する
  it("Scenario: 強調検索の一時失敗後に同じ範囲を再試行する", async () => {
    const { editor, doc, host } = mount("needle");
    const findAllInRange = vi.fn()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValue([{ start: { line: 0, col: 0 }, end: { line: 0, col: 6 } }]);
    doc.client.findAllInRange = findAllInRange;
    editor.open(1, false);
    await settle();

    editor.openSearch();
    const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findIn.value = "needle";
    findIn.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(findAllInRange).toHaveBeenCalledTimes(1));

    host.querySelector<HTMLElement>(".ve-scroll")!.dispatchEvent(new Event("scroll"));

    await vi.waitFor(() => expect(findAllInRange).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(host.querySelectorAll(".ve-find-hit")).toHaveLength(1));
  });

  // Given: 古い40行文書で検索結果が release まで保留され、検索結果が旧文書20行目を指している
  // When: 旧文書を検索中に editor.open(1, false) で新文書へ切り替え、release して settle する
  // Then: 保留されていた旧検索結果で移動せず、キャレットが0行0列、topLine が0のままになる
  it("Scenario: 文書切替中に保留された本文検索結果を新しい文書へ適用しない", async () => {
    const { editor, doc, host } = mount(Array.from({ length: 40 }, (_, i) => `old ${i}`).join("\n"));
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    doc.client.findStep = async () => {
      await blocked;
      return { kind: "Found", start: { line: 20, col: 0 }, end: { line: 20, col: 5 } };
    };
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(40, false);
    editor.openSearch();
    const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findIn.value = "old 20";
    findIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle(1);
    editor.open(1, false);
    release();

    await settle();

    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 0 });
    expect(editor.captureViewState().topLine).toBe(0);
  });

  // Given: 文書が「needle」、最初の検索は一致し、failed=true 後の検索は Error("find failed") で失敗する
  // When: 1回目の検索後に2回目の検索を失敗させ、「changed」を入力して置換次へをクリックする
  // Then: edit( で始まる呼び出しが0件で、直前の一致を使った置換を実行しない
  it("Scenario: 本文検索に失敗した後、置換が直前の一致を再利用しない", async () => {
    const { editor, doc, host } = mount("needle");
    let failed = false;
    doc.client.findStep = async () => {
      if (failed) throw new Error("find failed");
      return { kind: "Found", start: { line: 0, col: 0 }, end: { line: 0, col: 6 } };
    };
    editor.open(1, false);
    await settle();

    editor.openSearch();
    const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    findIn.value = "needle";
    findIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();

    failed = true;
    findIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    host.querySelector<HTMLInputElement>(".ve-rep-in")!.value = "changed";
    host.querySelector<HTMLButtonElement>(".ve-rep-next")!.click();
    await settle();

    expect(doc.calls.filter((call) => call.startsWith("edit(")).length).toBe(0);
  });

  // Given: 古い文書の lines 読み込みが blocked で保留されている
  // When: 20行目を selectRange している途中で editor.open(1, false) に切り替え、blocked を release する
  // Then: 古い選択結果が新文書へ適用されず、キャレットが0行0列になる
  it("Scenario: 文書切替中に保留された古い検索結果を新しい文書へ適用しない", async () => {
    const { editor, doc } = mount(Array.from({ length: 40 }, (_, i) => `old ${i}`).join("\n"));
    const originalLines = doc.client.lines;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    doc.client.lines = async (...args) => {
      await blocked;
      return originalLines(...args);
    };

    editor.open(40, false);
    const selecting = editor.selectRange(20, 0, 3);
    editor.open(1, false);
    release();
    await selecting;

    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 0 });
  });

  // Given: 40行の文書、clientHeight=100、scrollTop=200、入力欄にフォーカスがある
  // When: scroll イベント後に IME の compositionstart を発生させる
  // Then: IME textarea の top が「0px」で、textarea の親要素が host になる
  it("Scenario: スクロール直後のIME入力位置を表示領域内へ維持する", async () => {
    const { editor, host, input } = mount(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
    editor.open(40, false);
    await settle();
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    input.focus();
    scroll.scrollTop = 200;
    scroll.dispatchEvent(new Event("scroll"));
    input.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(input.style.top).toBe("0px");
    expect(input.parentElement).toBe(host);
  });

  // Given: 文書が「line」、入力欄の top を「-999px」に設定してフォーカスしている
  // When: window の focus イベント後に compositionstart を発生させる
  // Then: top が「-999px」から補正され、IME textarea の幅が4px以上になる
  it("Scenario: ウィンドウ復帰時にIME入力位置を再同期する", async () => {
    const { editor, input } = mount("line");
    editor.open(1, false);
    await settle();
    input.focus();
    input.style.top = "-999px";

    window.dispatchEvent(new Event("focus"));
    await settle();

    expect(input.style.top).not.toBe("-999px");
    input.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(Number.parseFloat(input.style.width)).toBeGreaterThanOrEqual(4);
  });

  // Given: 文書が「line」、入力欄の left を「-999px」に設定してフォーカスしている
  // When: window の resize イベントを発生させる
  // Then: input.style.left が「-999px」ではなくなる
  it("Scenario: ウィンドウの横幅変更時にIME入力位置を再同期する", async () => {
    const { editor, input } = mount("line");
    editor.open(1, false);
    await settle();
    input.focus();
    input.style.left = "-999px";

    window.dispatchEvent(new Event("resize"));
    await settle();

    expect(input.style.left).not.toBe("-999px");
  });

  // Given: 文書が「line」、入力欄にフォーカスがあり blur をspyしている
  // When: syncWindowGeometry() を実行して80ms待つ
  // Then: blur が1回呼ばれ、document.activeElement が document.body になる
  it("Scenario: ウィンドウ変更後にIME用textareaを次のユーザー操作までblurする", async () => {
    const { editor, input } = mount("line");
    editor.open(1, false);
    await settle();
    input.focus();
    const blur = vi.spyOn(input, "blur");

    editor.syncWindowGeometry();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(blur).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.body);
  });

  // Given: 文書が「line」、入力欄ではなく host 内の button にフォーカスがある
  // When: syncWindowGeometry() を実行して80ms待つ
  // Then: input.focus は呼ばれず、document.activeElement はその button のままになる
  it("Scenario: ウィンドウ変更後も別UIからフォーカスを奪わない", async () => {
    const { editor, host, input } = mount("line");
    editor.open(1, false);
    await settle();
    const button = document.createElement("button");
    host.appendChild(button);
    button.focus();
    const focus = vi.spyOn(input, "focus");

    editor.syncWindowGeometry();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  // Given: 文書が「line」、IME composition中で入力欄にフォーカスがある
  // When: syncWindowGeometry() 後70ms待ち、compositionend 後さらに80ms待つ
  // Then: composition中は blur が呼ばれず、変換終了後に1回だけ blur が呼ばれ、activeElement が body になる
  it("Scenario: IME変換中のフォーカス再初期化は変換終了まで待つ", async () => {
    const { editor, input } = mount("line");
    editor.open(1, false);
    await settle();
    input.focus();
    input.dispatchEvent(new CompositionEvent("compositionstart"));
    const blur = vi.spyOn(input, "blur");

    editor.syncWindowGeometry();
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(blur).not.toHaveBeenCalled();

    input.dispatchEvent(new CompositionEvent("compositionend"));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(blur).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.body);
  });

  // Given: scroll領域の矩形が左40・上20・右240・下120、host矩形が左0・上0・右300・下150、IME textarea矩形が左上(-100,-100)の領域外
  // When: syncWindowGeometry() を実行する
  // Then: input.style.left が「48px」、top が「20px」になる
  it("Scenario: IMEアンカーの実矩形が領域外なら安全位置へ退避する", async () => {
    const { editor, host, input } = mount("line");
    editor.open(1, false);
    await settle();
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue({
      x: 40, y: 20, left: 40, top: 20, right: 240, bottom: 120,
      width: 200, height: 100, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 150,
      width: 300, height: 150, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(input, "getBoundingClientRect").mockReturnValue({
      x: -100, y: -100, left: -100, top: -100, right: -96, bottom: -80,
      width: 4, height: 20, toJSON: () => ({}),
    } as DOMRect);

    editor.syncWindowGeometry();

    expect(input.style.left).toBe("48px");
    expect(input.style.top).toBe("20px");
  });

  // Given: scroll.clientWidth=100、input.scrollWidth=500、IME変換中文字列が「長い変換中文字列」
  // When: compositionstart 後に composing input を発生させる
  // Then: input の幅が88px以下に制限され、scroll.scrollLeft が0より大きくなる
  it("Scenario: IME変換中文字列の幅を表示領域内に制限する", async () => {
    const { editor, host, input } = mount("line");
    editor.open(1, false);
    await settle();
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 100 });
    Object.defineProperty(input, "scrollWidth", { configurable: true, value: 500 });

    input.dispatchEvent(new CompositionEvent("compositionstart"));
    input.value = "長い変換中文字列";
    input.dispatchEvent(new InputEvent("input", { isComposing: true }));

    expect(Number.parseFloat(input.style.width)).toBeLessThanOrEqual(88);
    expect(scroll.scrollLeft).toBeGreaterThan(0);
  });

  // Given: 文書が「0123456789」、折り返し有効、0行目3列目を選択し、scroll.clientWidth=300
  // When: IMEに「AB」を入力する
  // Then: input の幅が100px未満、input に ime class が付き、.ve-line の本文は「0123456789」のままになる
  it("Scenario: 折り返し中のIME背景は変換中文字列の範囲だけを覆う", async () => {
    const { editor, host, input } = mount("0123456789");
    editor.open(1, false);
    editor.setWrap(true);
    await editor.selectRange(0, 3, 3);
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 300 });

    input.dispatchEvent(new CompositionEvent("compositionstart"));
    input.value = "AB";
    input.dispatchEvent(new InputEvent("input", { isComposing: true }));

    expect(Number.parseFloat(input.style.width)).toBeLessThan(100);
    expect(input.classList.contains("ime")).toBe(true);
    expect(host.querySelector(".ve-line")?.textContent).toBe("0123456789");
  });

  // Given: 1000文字の1論理行を折り返し、キャレットが500列目、clientHeight=100、clientWidth=300、scrollTop=900、編集位置の矩形が上940〜960px
  // When: compositionstart を発生させる
  // Then: input.style.top が「40px」、left が8px以上になる
  it("Scenario: 長い折り返し行の途中ではIMEを実際の編集位置へ表示する", async () => {
    const { editor, host, input } = mount("x".repeat(1000));
    editor.open(1, false);
    editor.setWrap(true);
    await editor.selectRange(0, 500, 500);
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 300 },
    });
    scroll.scrollTop = 900;
    const rect = {
      x: 50, y: 940, left: 50, top: 940, right: 50, bottom: 960,
      width: 0, height: 20, toJSON: () => ({}),
    } as DOMRect;
    const ranges = Object.assign([rect], { item: (index: number) => [rect][index] ?? null });
    const getClientRects = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(ranges as DOMRectList);

    input.dispatchEvent(new CompositionEvent("compositionstart"));

    expect(input.style.top).toBe("40px");
    expect(Number.parseFloat(input.style.left)).toBeGreaterThanOrEqual(8);
    getClientRects.mockRestore();
  });

  // Given: 1000文字の1論理行を折り返し、.ve-line の実矩形高さを2000px、scroll.clientHeight=100に設定している
  // When: deltaY=80 の wheel イベントを発生させる
  // Then: line.style.top - scroll.scrollTop が -80 になる
  it("Scenario: 1論理行が多数行へ折り返されてもホイールで行内を移動する", async () => {
    const { editor, host } = mount("x".repeat(1000));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    const lineRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const height = this.classList.contains("ve-line") ? 2000 : 0;
      return {
        x: 0, y: 0, left: 0, top: 0, right: 100, bottom: height,
        width: 100, height, toJSON: () => ({}),
      } as DOMRect;
    });
    editor.open(1, false);
    editor.setWrap(true);
    await settle();

    scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
    await vi.waitFor(() => {
      const line = host.querySelector<HTMLElement>(".ve-line")!;
      expect(Number.parseFloat(line.style.top) - scroll.scrollTop).toBe(-80);
    });
    lineRect.mockRestore();
  });

  // Given: 1000文字の折り返し行、scroll領域100×100、.ve-line の実矩形高さ2000px
  // When: scroll処理後に横のつまみ位置で mousedown し、scrollTop=950 へ移動して mouseup する
  // Then: .ve-inner の高さが2000px、描画行の top - scrollTop が -950 になる
  it("Scenario: 長い折り返し1行でも縦スクロールバーを表示し、つまみ位置へ移動する", async () => {
    const { editor, host } = mount("x".repeat(1000));
    editor.open(1, false);
    editor.setWrap(true);
    await settle();
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    const inner = host.querySelector<HTMLElement>(".ve-inner")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 100 },
      scrollHeight: {
        configurable: true,
        get: () => Number.parseFloat(inner.style.height) || 0,
      },
    });
    scroll.getBoundingClientRect = () => ({
      x: 0, y: 0, left: 0, top: 0, right: 112, bottom: 100,
      width: 112, height: 100, toJSON: () => ({}),
    } as DOMRect);
    const lineRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const height = this.classList.contains("ve-line") ? 2000 : 0;
      return {
        x: 0, y: 0, left: 0, top: 0, right: 100, bottom: height,
        width: 100, height, toJSON: () => ({}),
      } as DOMRect;
    });

    scroll.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(Number.parseFloat(inner.style.height)).toBe(2000));

    scroll.dispatchEvent(new MouseEvent("mousedown", { clientX: 105, clientY: 20 }));
    scroll.scrollTop = 950;
    scroll.dispatchEvent(new Event("scroll"));
    await settle();
    window.dispatchEvent(new MouseEvent("mouseup"));

    const renderedLine = host.querySelector<HTMLElement>(".ve-line")!;
    expect(Number.parseFloat(renderedLine.style.top) - scroll.scrollTop).toBe(-950);
    expect(Number.parseFloat(inner.style.height)).toBe(2000);
    lineRect.mockRestore();
  });

  // Given: 文書が「ab」、IME入力「漢字」を開始して composing input 済み
  // When: compositionend を送らず blur する
  // Then: input から ime class が外れ、input.value が空、文書が「漢字ab」になる
  it("Scenario: compositionendが来ないblurでもIME状態と入力を回収する", async () => {
    const { editor, doc, input } = mount("ab");
    editor.open(1, false);
    await settle();
    input.dispatchEvent(new CompositionEvent("compositionstart"));
    input.value = "漢字";
    input.dispatchEvent(new InputEvent("input", { isComposing: true }));

    input.dispatchEvent(new FocusEvent("blur"));
    await settle();

    expect(input.classList.contains("ime")).toBe(false);
    expect(input.value).toBe("");
    expect(doc.text()).toBe("漢字ab");
  });

  // Given: 文書が「wide line」、通常表示で本文スクロールと独立横スクロールがある
  // When: hScroll を80へスクロールし、本文を25へスクロールした後、折り返しを有効にする
  // Then: 本文側が80、横スクロール側が25へ双方向同期し、折り返し時は hScroll.hidden と host の hscroll-hidden が true になる
  it("Scenario: 横スクロールバーを本文から分離して双方向に同期する", async () => {
    const { editor, host } = mount("wide line");
    editor.open(1, false);
    await settle();
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    const hScroll = host.querySelector<HTMLElement>(".ve-hscroll")!;

    hScroll.scrollLeft = 80;
    hScroll.dispatchEvent(new Event("scroll"));
    expect(scroll.scrollLeft).toBe(80);

    scroll.scrollLeft = 25;
    scroll.dispatchEvent(new Event("scroll"));
    expect(hScroll.scrollLeft).toBe(25);

    editor.setWrap(true);
    expect(hScroll.hidden).toBe(true);
    expect(host.classList.contains("hscroll-hidden")).toBe(true);
  });

  // Given: 50文字の1行文書、scroll.clientWidth=100、範囲終端列×10の矩形を返す Range
  // When: 0行目20列から30列まで selectRange する
  // Then: scroll.scrollLeft が0より大きくなり、hScroll.scrollLeft が本文側と同値になる
  it("Scenario: 文書切替直後の範囲選択を読み込み後に横方向へ表示する", async () => {
    const rect = vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
      return {
        x: 0, y: 0, top: 0, left: 0, right: this.endOffset * 10, bottom: 20,
        width: this.endOffset * 10, height: 20, toJSON: () => ({}),
      } as DOMRect;
    });
    const { editor, host } = mount("x".repeat(50));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    const hScroll = host.querySelector<HTMLElement>(".ve-hscroll")!;
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 100 });

    editor.open(1, false);
    await editor.selectRange(0, 20, 30);

    expect(scroll.scrollLeft).toBeGreaterThan(0);
    expect(hScroll.scrollLeft).toBe(scroll.scrollLeft);
    rect.mockRestore();
  });

  // Given: 初回の長大行取得が保留され、scroll.clientWidth=100、範囲終端列×10の矩形を返す Range
  // When: 取得中に0行目700〜704列を selectRange し、行取得を完了する
  // Then: プレースホルダーではなく実行位置を計測し、横スクロールが0より大きくなる
  it("Scenario: 長大行の取得中に選択しても検索位置へ横スクロールする", async () => {
    const rect = vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
      return {
        x: 0, y: 0, top: 0, left: 0, right: this.endOffset * 10, bottom: 20,
        width: this.endOffset * 10, height: 20, toJSON: () => ({}),
      } as DOMRect;
    });
    const { editor, doc, host } = mount("x".repeat(1000));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 100 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const originalLines = doc.client.lines;
    doc.client.lines = async (...args) => {
      await gate;
      return originalLines(...args);
    };

    editor.open(1, false);
    const selecting = editor.selectRange(0, 700, 704);
    await settle(1);
    release();
    await selecting;

    expect(scroll.scrollLeft).toBeGreaterThan(0);
    rect.mockRestore();
  });

  // Given: 1論理行を折り返し、選択範囲の実矩形が上940〜960px、scroll.clientHeight=100
  // When: 0行目700〜704列を selectRange する
  // Then: 選択範囲の中央が表示領域の中央に配置される
  it("Scenario: 折り返し時は検索結果の選択文字列を表示領域中央へ置く", async () => {
    const lineRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const height = this.classList.contains("ve-line") ? 2000 : 0;
      return {
        x: 0, y: 0, left: 0, top: 0, right: 100, bottom: height,
        width: 100, height, toJSON: () => ({}),
      } as DOMRect;
    });
    const selectionRect = {
      x: 0, y: 940, left: 0, top: 940, right: 40, bottom: 960,
      width: 40, height: 20, toJSON: () => ({}),
    } as DOMRect;
    const ranges = Object.assign([selectionRect], { item: (index: number) => [selectionRect][index] ?? null });
    const rangeRects = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(ranges as DOMRectList);
    const { editor, host } = mount("x".repeat(1000));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    const inner = host.querySelector<HTMLElement>(".ve-inner")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, get: () => Number.parseFloat(inner.style.height) || 0 },
    });

    editor.open(1, false);
    editor.setWrap(true);
    await settle();
    await editor.selectRange(0, 700, 704);

    const selection = host.querySelector<HTMLElement>(".ve-sel")!;
    const selectionCenter = Number.parseFloat(selection.style.top) + Number.parseFloat(selection.style.height) / 2;
    expect(selectionCenter).toBeCloseTo(scroll.scrollTop + scroll.clientHeight / 2);

    rangeRects.mockRestore();
    lineRect.mockRestore();
  });

  // Given: 40行の文書、clientHeight=100、scrollTop=200・scrollLeft=35、12行目1〜4列を選択して view state を保存している
  // When: 文書を再openし、保存した view state を restore する
  // Then: anchor、caret、topLine、scrollLeft が保存前の state とそれぞれ同値になる
  it("Scenario: 選択位置と縦横の表示位置を復元する", async () => {
    const { editor, host } = mount(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
    editor.open(40, false);
    await settle();
    scroll.scrollTop = 200;
    scroll.scrollLeft = 35;
    scroll.dispatchEvent(new Event("scroll"));
    await editor.selectRange(12, 1, 4);
    const state = editor.captureViewState();

    editor.open(40, false);
    await editor.restoreViewState(state);
    const restored = editor.captureViewState();

    expect(restored.anchor).toEqual(state.anchor);
    expect(restored.caret).toEqual(state.caret);
    expect(restored.topLine).toBe(state.topLine);
    expect(restored.scrollLeft).toBe(state.scrollLeft);
  });

  // Given: 旧文書の行取得を保留したまま view state の復元を開始する
  // When: 復元完了前に別文書を open してから旧取得を解決する
  // Then: 旧文書の選択位置を新文書へ適用しない
  it("Scenario: 文書切替中の古い表示状態を新文書へ復元しない", async () => {
    const { editor, doc } = mount("old");
    let release!: (lines: string[]) => void;
    const oldLines = new Promise<string[]>((resolve) => { release = resolve; });
    let calls = 0;
    doc.client.lines = async () => calls++ === 0 ? oldLines : ["new"];

    editor.open(1, false);
    await Promise.resolve();
    const restoring = editor.restoreViewState({
      anchor: { line: 0, col: 2 },
      caret: { line: 0, col: 3 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 24,
    });
    editor.open(1, false);
    release(["old"]);
    await restoring;

    expect(editor.captureViewState().anchor).toEqual({ line: 0, col: 0 });
    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 0 });
  });

  // Given: 文書が「first\nsecond」、first の0〜5列を選択している
  // When: 選択状態を描画する
  // Then: 行番号に selected-line と caret-line が付き、本文行には selected-line/caret-line が付かず、.ve-line-highlight も存在しない
  it("Scenario: キャレット行と選択行を行番号の背景だけで強調する", async () => {
    const { editor, host } = mount("first\nsecond");
    editor.open(2, false);
    await editor.selectRange(0, 0, 5);

    expect(host.querySelector(".ve-gnum.selected-line.caret-line")).not.toBeNull();
    expect(host.querySelector(".ve-line.selected-line, .ve-line.caret-line")).toBeNull();
    expect(host.querySelector(".ve-line-highlight")).toBeNull();
  });

  // Given: 文書が「line」、キャレットを0行0列に復元し、caret要素が存在する
  // When: editor.focus() 後に入力欄を blur する
  // Then: フォーカス中は caret の on class が true、blur 後は false になる
  it("Scenario: フォーカス中のキャレットは常時表示し、フォーカスを失うと隠す", async () => {
    const { editor, host, input } = mount("line");
    editor.open(1, false);
    await settle();
    Object.defineProperty(host.querySelector<HTMLElement>(".ve-scroll")!, "clientHeight", {
      configurable: true,
      value: 100,
    });
    await editor.restoreViewState({
      anchor: { line: 0, col: 0 },
      caret: { line: 0, col: 0 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });
    const caret = host.querySelector<HTMLElement>(".ve-caret")!;

    editor.focus();
    expect(caret.classList.contains("on")).toBe(true);
    input.dispatchEvent(new FocusEvent("blur"));
    expect(caret.classList.contains("on")).toBe(false);
  });

  // Given: 3行の本文で2行目から3行目までを選択している
  // When: CSVビューを開く
  // Then: 選択範囲だけを本文として渡し、行番号にPを表示する
  it("Scenario: opens a selected range as the preview source", async () => {
    const openViewer = vi.fn(async () => "inline-viewer");
    const { editor, host } = mount("one\ntwo\nthree", undefined, { openViewer });
    editor.open(3, false);
    await settle();
    await editor.restoreViewState({
      anchor: { line: 1, col: 0 },
      caret: { line: 2, col: 5 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });

    await editor.openTextViewer("csv");

    expect(openViewer).toHaveBeenCalledWith("csv", "two\nthree", {
      start: { line: 0, col: 0 },
      end: { line: 0, col: 0 },
    });
    expect(editor.captureViewState()).toMatchObject({
      anchor: { line: 1, col: 0 },
      caret: { line: 1, col: 0 },
    });
    const marks = [...host.querySelectorAll<HTMLElement>(".ve-preview-mark")];
    expect(marks.filter((mark) => !mark.hidden).map((mark) => mark.textContent)).toEqual(["P", "P"]);
    expect(marks.filter((mark) => mark.hidden)).toHaveLength(1);
  });

  // Given: 選択範囲だけを対象にしたCSVビューが開き、エディタのキャレットが範囲内にある
  // When: プレビュー側からMarkdownへ形式を切り替える
  // Then: 切替後も同じ選択範囲だけを本文として渡す
  it("Scenario: keeps the selected preview range when changing format", async () => {
    const openViewer = vi.fn<EditorPorts["openViewer"]>(async () => "inline-viewer");
    const { editor } = mount("one\ntwo\nthree", undefined, { openViewer });
    editor.open(3, false);
    await settle();
    await editor.restoreViewState({
      anchor: { line: 1, col: 0 },
      caret: { line: 2, col: 5 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    });

    await editor.openTextViewer("csv");
    editor.goTo(1, 0);
    await editor.openTextViewer("markdown", true);

    expect(openViewer.mock.calls[1][0]).toBe("markdown");
    expect(openViewer.mock.calls[1][1]).toBe("two\nthree");
  });

  // Feature: 選択行プレビューの解除
  // Given: エディタの選択とCSVの選択範囲プレビューがある
  // When: 明示的に範囲モードを解除して同じ形式を再表示する
  // Then: 選択は保持し、全文表示になりPマークが消える。再度の明示的な選択行表示もできる
  it.each(["csv", "markdown", "html"] as const)("Scenario: 範囲解除後の形式切替は全文を維持し明示表示で再選択する (%s)", async (format) => {
    const openViewer = vi.fn<EditorPorts["openViewer"]>(async () => "inline-viewer");
    const { editor, host } = mount("one\ntwo\nthree", undefined, { openViewer });
    editor.open(3, false); await settle();
    await editor.restoreViewState({ anchor: { line: 1, col: 0 }, caret: { line: 2, col: 5 }, topLine: 0, wrapIntraLinePx: 0, scrollLeft: 0 });
    await editor.openTextViewer(format);
    const selection = editor.captureViewState();
    expect(editor.resetPreviewRange()).toBe(true);
    expect([...host.querySelectorAll<HTMLElement>(".ve-preview-mark")].every((mark) => mark.hidden)).toBe(true);
    await editor.openTextViewer(format, true);
    expect(openViewer.mock.calls[1].slice(0, 2)).toEqual([format, "one\ntwo\nthree"]);
    expect(editor.captureViewState()).toMatchObject({ anchor: selection.anchor, caret: selection.caret });
    await editor.openTextViewer("markdown", true);
    expect(openViewer.mock.calls[2][1]).toBe("one\ntwo\nthree");
    await editor.restoreViewState({ anchor: { line: 1, col: 0 }, caret: { line: 2, col: 5 }, topLine: 0, wrapIntraLinePx: 0, scrollLeft: 0 });
    await editor.openTextViewer("csv");
    expect(openViewer.mock.calls[3][1]).toBe("two\nthree");
  });

  // Feature: SQLite適格性確認で不一致になった場合は表示中ビューを維持する
  // Scenario: SQLiteビューを開けなかった場合に既存の追随ビューを閉じない
  // Given: Markdownビューが開いておりSQLiteを開く要求は拒否される
  // When: SQLiteビューを開く
  // Then: 既存ビューのクローズ要求を出さず、そのまま残す
  it("Scenario: keeps the current live viewer when SQLite opening is rejected", async () => {
    const openViewer = vi.fn<EditorPorts["openViewer"]>()
      .mockResolvedValueOnce("markdown-viewer")
      .mockResolvedValueOnce(null);
    const closeViewer = vi.fn(async () => {});
    const { editor } = mount("notes", undefined, { openViewer, closeViewer });
    editor.open(1, false);
    await settle();

    await editor.openTextViewer("markdown");
    await editor.openTextViewer("sqlite");
    await settle();

    expect(closeViewer).not.toHaveBeenCalled();
  });

  // Given: 通常動画のプレビューを要求するエディタ
  // When: Video形式を開く
  // Then: 動画本文や選択範囲を取得せず、直接再生の入口へ渡す
  it("Scenario: 動画プレビューへ本文を渡さない", async () => {
    const openViewer = vi.fn<EditorPorts["openViewer"]>(async () => "video-viewer");
    const { editor } = mount("video bytes", undefined, { openViewer });
    editor.open(1, true);
    await settle();
    await editor.openTextViewer("video");
    expect(openViewer).toHaveBeenCalledWith("video", "", null, false);
  });

  // Given: 未保存の本文とMarkdownの追随プレビューがある
  // When: Gitプレビューを開き本文を編集する
  // Then: 本文をGitへ渡さず、未保存内容を保持し旧プレビューの更新を止める
  it("Scenario: Git表示中も本文を保持し旧プレビューへ追随しない", async () => {
    const openViewer = vi.fn<EditorPorts["openViewer"]>()
      .mockResolvedValueOnce("markdown-viewer").mockResolvedValueOnce("git-viewer");
    const updateViewer = vi.fn(async () => true);
    const { editor, doc, type } = mount("unsaved note", undefined, { openViewer, updateViewer });
    editor.open(1, false);
    await settle();
    await editor.openTextViewer("markdown");
    await editor.openTextViewer("git");
    expect(openViewer).toHaveBeenLastCalledWith("git", "", null, false);
    expect(doc.text()).toBe("unsaved note");
    updateViewer.mockClear();
    type("change");
    await settle();
    expect(updateViewer).not.toHaveBeenCalled();
  });

  // Given: プレビューが開いている
  // When: プレビューから文書位置を受け取る
  // Then: エディタのキャレットをその位置へ移し、中央表示処理を通す
  it("Scenario: moves the editor caret from a preview position", async () => {
    const openViewer = vi.fn(async () => "inline-viewer");
    const { editor, host } = mount("zero\none\ntwo", undefined, { openViewer });
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 100 },
    });
    editor.open(3, false);
    await settle();
    await editor.openTextViewer("markdown");
    await editor.goToPreview({
      start: { line: 2, col: 1 },
      end: { line: 2, col: 2 },
    });

    expect(editor.captureViewState().caret).toEqual({ line: 2, col: 2 });
    expect(host.querySelector(".ve-caret.on")).not.toBeNull();
  });

  // Given: 40行の文書、clientHeight=100・clientWidth=100、Range幅は列×10
  // When: プレビューから20行目12列を受け取る
  // Then: キャレット行を縦横とも表示領域の中央へ移動する
  it("Scenario: centers both scroll axes for a preview position", async () => {
    const rect = vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
      return {
        x: 0, y: 0, top: 0, left: 0, right: this.endOffset * 10, bottom: 20,
        width: this.endOffset * 10, height: 20, toJSON: () => ({}),
      } as DOMRect;
    });
    const { editor, host } = mount(
      Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n"),
      undefined,
      { openViewer: vi.fn(async () => "preview") },
    );
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 100 },
    });
    editor.open(40, false);
    await settle();
    await editor.openTextViewer("markdown");
    await editor.goToPreview({
      start: { line: 20, col: 12 },
      end: { line: 20, col: 12 },
    });

    expect(editor.captureViewState().topLine).toBe(18);
    expect(scroll.scrollTop).toBe(360);
    expect(scroll.scrollLeft).toBeGreaterThan(0);
    rect.mockRestore();
  });

  // Feature: インラインMarkdownプレビュー直接編集（全画面非表示時の裏エディタ同期）
  // Scenario: 全画面表示でeditorhostが非表示（0x0）でもプレビューからの選択・編集・Undo・チェックボックス切替が動作する
  // Given: Markdown文書を開き、scroll要素が clientHeight=0, clientWidth=0 の非表示状態
  // When: applyPreviewSelection、insertText、enter、undo、redo、toggleTask を順に実行する
  // Then: フォーカスを奪わず生Markdownが更新され、topLineFも末尾へ暴走しない
  it("Scenario: 全画面非表示中でもプレビューからの編集・Undo・チェックボックス切替が動作する", async () => {
    const updateViewer = vi.fn(async () => true);
    const { editor, doc, host } = mount("# Title\n- [ ] task", undefined, {
      openViewer: vi.fn(async () => "preview"),
      updateViewer,
    });
    const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 0 },
      clientWidth: { configurable: true, value: 0 },
    });
    editor.open(2, false);
    editor.setExternalFilePath("C:\\work\\memo.md", true);
    await settle();
    await editor.openTextViewer("markdown");

    const focusSentinel = document.createElement("button");
    document.body.append(focusSentinel);
    focusSentinel.focus();

    await editor.applyPreviewSelection({
      start: { line: 0, col: 7 },
      end: { line: 0, col: 7 },
    });
    expect(document.activeElement).toBe(focusSentinel);

    await editor.executePreviewCommand({ kind: "insertText", text: "!" });
    expect(doc.text()).toBe("# Title!\n- [ ] task");
    expect(editor.captureViewState().topLine).toBe(0);

    await editor.executePreviewCommand({ kind: "undo" });
    expect(doc.text()).toBe("# Title\n- [ ] task");

    await editor.executePreviewCommand({ kind: "redo" });
    expect(doc.text()).toBe("# Title!\n- [ ] task");

    await editor.executePreviewCommand({ kind: "toggleTask", line: 1, col: 3, checked: true });
    expect(doc.text()).toBe("# Title!\n- [x] task");
    focusSentinel.remove();
  });

  // Feature: プレビューフォーカス中のエディタ側非アクティブキャレット同期表示
  // Scenario: プレビューにフォーカスがある間はエディタ側にも同じ位置へ非アクティブキャレットを表示し、フォーカス解除で隠す
  // Given: エディタにフォーカスがなく、プレビューがフォーカスされている
  // When: applyPreviewSelection で位置同期し、その後 setPreviewFocused(false) を呼ぶ
  // Then: プレビューフォーカス中は .ve-caret.on.is-inactive が表示され、フォーカス解除後は .on が外れる
  it("Scenario: プレビューフォーカス中はエディタ側にも非アクティブキャレットを表示する", async () => {
    const { editor, host } = mount("# Title\nhello", undefined, {
      openViewer: vi.fn(async () => "preview"),
    });
    editor.open(2, false);
    await settle();
    await editor.openTextViewer("markdown");

    const focusSentinel = document.createElement("button");
    document.body.append(focusSentinel);
    focusSentinel.focus();

    editor.setPreviewFocused(true);
    await editor.applyPreviewSelection({
      start: { line: 1, col: 3 },
      end: { line: 1, col: 3 },
    });

    const caret = host.querySelector<HTMLElement>(".ve-caret")!;
    expect(caret.classList.contains("on")).toBe(true);
    expect(caret.classList.contains("is-inactive")).toBe(true);

    editor.setPreviewFocused(false);
    expect(caret.classList.contains("on")).toBe(false);
    focusSentinel.remove();
  });
});

// Feature: 外部プレビューから元ソースへのキャレット移動
it("Scenario: external source navigation uses the full document and keeps preview focus", async () => {
  // Given: 補助文字を含む文書、部分プレビュー、フォーカスのあるプレビュー
  vi.stubGlobal("crypto", webcrypto);
  try {
    const text = "zero\n😀C D";
    const { editor, host } = mount(text, undefined, { openViewer: vi.fn(async () => "preview") });
    editor.open(2, false);
    await settle();
    await editor.selectRange(1, 1, 4);
    await editor.openTextViewer("markdown");
    const preview = document.createElement("button");
    document.body.append(preview);
    preview.focus();
    const navigate = await editor.createExternalSourceNavigator();
    // When: 全文のUTF-16 offsetでCを指す
    const reason = await navigate({ type: "wasabipad-external-source-navigation", request_id: 1,
      source_hash: createHash("sha256").update(text).digest("hex"), offset: 7 });
    // Then: 部分範囲の開始を加算せずCへ移動し、フォーカスを奪わない
    expect(reason).toBeNull();
    expect(editor.captureViewState().caret).toEqual({ line: 1, col: 1 });
    expect(document.activeElement).toBe(preview);
    preview.remove(); host.remove();
  } finally { vi.unstubAllGlobals(); }
});

// Feature: 古い・不明・不正な外部プレビュー位置は文書を動かさない
it.each(["edited", "reopened", "hash", "unknown", "negative", "fraction", "range", "surrogate"])("Scenario: external source navigation rejects %s", async kind => {
  // Given: 表示時点の文書snapshot
  vi.stubGlobal("crypto", webcrypto);
  try {
    const text = "😀C D";
    const { editor, host, type } = mount(text);
    editor.open(1, false); await settle();
    const navigate = await editor.createExternalSourceNavigator();
    const request = { type: "wasabipad-external-source-navigation" as const, request_id: 1,
      source_hash: createHash("sha256").update(text).digest("hex"), offset: 2 as number | null };
    // When: 編集・文書再読込または対応しない位置を渡す
    if (kind === "edited") { type("x"); await settle(); }
    if (kind === "reopened") { editor.open(1, false); await settle(); }
    if (kind === "hash") request.source_hash = "0".repeat(64);
    if (kind === "unknown") request.offset = null;
    if (kind === "negative") request.offset = -1;
    if (kind === "fraction") request.offset = 2.5;
    if (kind === "range") request.offset = 99;
    if (kind === "surrogate") request.offset = 1;
    const before = editor.captureViewState();
    // Then: 理由を返し、キャレットとスクロールを維持
    expect(await navigate(request)).toEqual(expect.any(String));
    expect(editor.captureViewState()).toEqual(before);
    host.remove();
  } finally { vi.unstubAllGlobals(); }
});

// Feature: 楽譜で選んだ音符の元記述を選択表示する
it.each([
  { text: "zero\n😀C4 D", offset: 7, end_offset: 9, anchor: {line:1,col:1}, caret: {line:1,col:3} },
  { text: "<score>\n<note>\n <rest/>\n</note>\n</score>", offset: 8, end_offset: 31, anchor: {line:1,col:0}, caret: {line:3,col:7} },
])("Scenario: selects the source range without taking preview focus: $text", async sample => {
  // Given: 元ソースとフォーカスのあるプレビュー
  vi.stubGlobal("crypto", webcrypto);
  try {
    const {editor,host}=mount(sample.text);editor.open(sample.text.split("\n").length,false);await settle();
    const preview=document.createElement('button');document.body.append(preview);preview.focus();
    const navigate=await editor.createExternalSourceNavigator();
    // When: 音符記述の開始と終了を受け取る
    const reason=await navigate({type:'wasabipad-external-source-navigation',request_id:1,source_hash:createHash('sha256').update(sample.text).digest('hex'),offset:sample.offset,end_offset:sample.end_offset});
    // Then: 全記述を選択して強調し、楽譜側のフォーカスを維持する
    expect(reason).toBeNull();
    expect(editor.captureViewState()).toMatchObject({anchor:sample.anchor,caret:sample.caret});
    expect(host.querySelector('.ve-sel')).not.toBeNull();expect(document.activeElement).toBe(preview);
    preview.remove();host.remove();
  } finally {vi.unstubAllGlobals();}
});

// Feature: 終端が不正な範囲は選択を変えない
it.each([-1, 1, 3.5, 99, NaN])("Scenario: rejects invalid source selection end %s", async end_offset=>{
  // Given: 補助文字を含む入力元と既存の選択
  vi.stubGlobal("crypto",webcrypto);
  try {
    const text="😀C4 D";const {editor,host}=mount(text);editor.open(1,false);await settle();
    await editor.selectRange(0,2,3);const before=editor.captureViewState();const navigate=await editor.createExternalSourceNavigator();
    // When: 開始より前、小数、範囲外などの終端を受ける
    const reason=await navigate({type:'wasabipad-external-source-navigation',request_id:1,offset:2,end_offset,source_hash:createHash('sha256').update(text).digest('hex')});
    // Then: キャレット・選択・スクロールを維持して理由を返す
    expect(reason).toEqual(expect.any(String));expect(editor.captureViewState()).toEqual(before);host.remove();
  } finally {vi.unstubAllGlobals();}
});

// Feature: 外部プレビューの表示用選択は置換対象範囲を上書きしない
it("Scenario: source highlighting preserves the explicit replace-selection scope", async()=>{
  // Given: FindBarに元の置換対象範囲を保持している
  vi.stubGlobal('crypto',webcrypto);
  try {
    const text='needle needle needle needle';const {editor,doc,host}=mount(text);editor.open(1,false);await settle();
    await editor.selectRange(0,7,20);editor.openSearch();
    host.querySelector<HTMLInputElement>('.ve-find-in')!.value='needle';
    const navigate=await editor.createExternalSourceNavigator();
    // When: 範囲外の音符を表示用に選択してから選択のみを置換
    await navigate({type:'wasabipad-external-source-navigation',request_id:1,offset:21,end_offset:27,source_hash:createHash('sha256').update(text).digest('hex')});
    const replacement=host.querySelector<HTMLInputElement>('.ve-rep-in')!;replacement.focus();replacement.value='hit';
    host.querySelector<HTMLButtonElement>('.ve-rep-selection')!.click();await settle();
    // Then: 明示した元範囲だけを置換し、表示用の音符は変更しない
    expect(doc.text()).toBe('needle hit hit needle');host.remove();
  } finally {vi.unstubAllGlobals();}
});

// Feature: 非同期置換と画像貼付の世代分離
// Scenario: replaceAllや画像保存の待機中に別文書が開かれた場合は新文書へ結果を反映しない
// Given: 進行中のreplaceAllChunkとsaveImageがある
// When: 待機中にeditor.open()で新しい文書へ切り替わる
// Then: onDocChangeやinsertTextが新文書に対して発火しない
it("Scenario: drops stale replaceAll and image paste results after switching documents", async () => {
  let resolveReplaceChunk!: (res: { count: number; done: boolean; caret: { line: number; col: number }; line_count: number }) => void;
  let resolveSaveImage!: (src: string) => void;
  const { editor, doc, events, host } = mount(
    "alpha\nalpha",
    () => new Promise<string>((resolve) => { resolveSaveImage = resolve; }),
  );
  try {
    doc.client.replaceAllChunk = () => new Promise((resolve) => { resolveReplaceChunk = resolve; });
    editor.open(2, false);
    await settle();

    // 1. Stale replaceAllChunk completion after open() must not touch the new document
    const priv = editor as unknown as {
      doReplaceAll: (pat: string, rep: string, mc: boolean) => Promise<number>;
      insertImage: (bytes: number[], mimeType: string) => Promise<void>;
    };
    const replacing = priv.doReplaceAll("alpha", "beta", false);
    await vi.waitFor(() => expect(resolveReplaceChunk).toBeDefined());
    editor.open(1, false);
    resolveReplaceChunk({ count: 2, done: true, caret: { line: 0, col: 4 }, line_count: 2 });
    await expect(replacing).resolves.toBe(0);
    expect(events.lineCount).toBe(0);

    // 2. Stale saveImage completion after open() must not insert <img> into the new document
    const pasting = priv.insertImage([137, 80, 78, 71], "image/png");
    await vi.waitFor(() => expect(resolveSaveImage).toBeDefined());
    editor.open(1, false);
    resolveSaveImage("assets/pasted.png");
    await pasting;
    expect(doc.calls.filter((call) => call.startsWith("edit("))).toHaveLength(0);
    expect(events.lineCount).toBe(0);
  } finally {
    host.remove();
  }
});

// Feature: 非同期検索と編集操作の世代分離
// Scenario: doFind の古い検索結果が null で返っても最新の lastFindMatch を消さない
// Given: 1 回目の検索が未解決のまま 2 回目の検索が先にヒットして解決する
// When: 遅れて 1 回目の検索が null で解決する
// Then: 2 回目の検索結果 (lastFindMatch) が保持されたままになる
it("Scenario: stale doFind null result does not clear newer lastFindMatch", async () => {
  const { editor, doc, host } = mount("alpha beta");
  try {
    editor.open(1, false);
    await settle();
    const resolvers: Array<(res: { kind: "Found"; start: { line: number; col: number }; end: { line: number; col: number } } | { kind: "NotFound" }) => void> = [];
    doc.client.findStep = () => new Promise((resolve) => { resolvers.push(resolve); });
    const priv = editor as unknown as {
      doFind: (pat: string, dir: 1 | -1, mc: boolean) => Promise<boolean>;
      lastFindMatch: { pat: string; mc: boolean; start: { line: number; col: number }; end: { line: number; col: number } } | null;
    };

    const first = priv.doFind("alpha", 1, false);
    const second = priv.doFind("beta", 1, false);
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    resolvers[1]({ kind: "Found", start: { line: 0, col: 6 }, end: { line: 0, col: 10 } });
    await expect(second).resolves.toBe(true);
    expect(priv.lastFindMatch?.pat).toBe("beta");

    resolvers[0]({ kind: "NotFound" });
    await expect(first).resolves.toBe(false);
    expect(priv.lastFindMatch?.pat).toBe("beta");
  } finally {
    host.remove();
  }
});

// Feature: 非同期ナビゲーション・カット・マルチカーソルの世代分離
// Scenario: gotoEnd / copy(cut) / addCaretVert / renderAfterEdit / onGutterMouseDown の待機中に別文書へ切り替わったら旧結果を破棄する
// Given: 各非同期 IPC (getLines / getRangeText / edit) が未解決の状態
// When: 待機中に editor.open() で新しい文書へ切り替わってから旧 IPC が解決する
// Then: 新文書のキャレット・選択・編集結果が旧文書のレスポンスで汚染されない
it("Scenario: drops stale gotoEnd, cut, addCaretVert, renderAfterEdit, and gutter drag results after open()", async () => {
  const { editor, doc, events, host } = mount("line0\nline1\nline2");
  try {
    editor.open(3, false);
    await settle();

    const priv = editor as unknown as {
      gotoEnd: (extend: boolean) => Promise<void>;
      copy: (cut: boolean) => Promise<void>;
      addCaretVert: (delta: -1 | 1) => Promise<void>;
      renderAfterEdit: () => Promise<void>;
      secondaryCaretEls: HTMLElement[];
      lineCache: { clear: () => void };
    };

    // 1. gotoEnd: stale lines() must not move caret after open()
    const origLines = doc.client.lines;
    priv.lineCache.clear();
    let resolveLines: ((lines: string[]) => void) | undefined;
    doc.client.lines = () => new Promise((resolve) => { resolveLines = resolve; });
    const goingEnd = priv.gotoEnd(false);
    await vi.waitFor(() => expect(resolveLines).toBeDefined());
    doc.client.lines = origLines;
    editor.open(1, false);
    resolveLines!(["stale-end-line"]);
    await goingEnd;
    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 0 });

    // 2. copy(true) (cut): stale lines() must not edit the new document
    editor.open(3, false);
    await settle();
    await editor.selectRange(0, 0, 5);
    priv.lineCache.clear();
    resolveLines = undefined;
    doc.client.lines = () => new Promise((resolve) => { resolveLines = resolve; });
    const editsBeforeCut = doc.calls.filter((c) => c.startsWith("edit(")).length;
    const cutting = priv.copy(true);
    await vi.waitFor(() => expect(resolveLines).toBeDefined());
    doc.client.lines = origLines;
    editor.open(1, false);
    resolveLines!(["line0"]);
    await cutting;
    expect(doc.calls.filter((c) => c.startsWith("edit(")).length).toBe(editsBeforeCut);

    // 3. addCaretVert: stale lines() must not add a second caret to the new document
    editor.open(3, false);
    await settle();
    priv.lineCache.clear();
    resolveLines = undefined;
    doc.client.lines = () => new Promise((resolve) => { resolveLines = resolve; });
    const addingCaret = priv.addCaretVert(1);
    await vi.waitFor(() => expect(resolveLines).toBeDefined());
    doc.client.lines = origLines;
    editor.open(1, false);
    resolveLines!(["line1"]);
    await addingCaret;
    expect(priv.secondaryCaretEls).toHaveLength(0);

    // 4. renderAfterEdit: stale lines() must not fire onDocChange after open()
    editor.open(3, false);
    await settle();
    const docChangesBefore = events.lineCount;
    priv.lineCache.clear();
    resolveLines = undefined;
    doc.client.lines = () => new Promise((resolve) => { resolveLines = resolve; });
    const rendering = priv.renderAfterEdit();
    await vi.waitFor(() => expect(resolveLines).toBeDefined());
    doc.client.lines = origLines;
    editor.open(1, false);
    resolveLines!(["stale"]);
    await rendering;
    expect(events.lineCount).toBe(docChangesBefore);

    // 5. onGutterMouseDown: stale lines() must not select text in the new document
    editor.open(3, false);
    await settle();
    priv.lineCache.clear();
    resolveLines = undefined;
    const gutter = host.querySelector<HTMLElement>(".ve-gutter")!;
    doc.client.lines = () => new Promise((resolve) => { resolveLines = resolve; });
    gutter.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientY: 10, bubbles: true }));
    await vi.waitFor(() => expect(resolveLines).toBeDefined());
    doc.client.lines = origLines;
    editor.open(1, false);
    resolveLines!(["line0"]);
    await settle();
    expect(editor.captureViewState().caret).toEqual({ line: 0, col: 0 });
  } finally {
    host.remove();
  }
});

describe("Feature: エディタ上下矢印移動（非表示・折り返し・画面外・非同期直列化・境界選択解除）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Given: エディタ本体が非表示（0x0、display:none相当で0幅.ve-lineが残存）の状態
  // When: 1行目col=6から短い行を挟んで上下矢印キーで移動し、文字入力を行う
  // Then: 行頭へ飛ばず論理列（goalCol）を維持し、水平移動でgoalColがリセットされる
  it("Scenario: 非表示（0x0）時は論理列を維持して上下移動し、短い行を挟んでも列が戻る", async () => {
    const { editor, doc, host, press, type } = mount("0123456789\nab\nABCDEFGHIJ");
    try {
      editor.open(3, false);
      await settle();
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      // display:none 相当（既存の .ve-line DOM は残ったまま幅0・clientWidth/Height=0）
      Object.defineProperty(scroll, "clientWidth", { value: 0, configurable: true });
      Object.defineProperty(scroll, "clientHeight", { value: 0, configurable: true });
      vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(
        { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect,
      );

      await editor.executePreviewCommand({ kind: "move", direction: "docStart" });
      await editor.executePreviewCommand({ kind: "move", direction: "down" });
      await editor.executePreviewCommand({ kind: "move", direction: "down" });
      // 2行目末尾付近 (col=6) へ移動
      for (let i = 0; i < 6; i++) await editor.executePreviewCommand({ kind: "move", direction: "right" });
      expect(editor.captureViewState().caret).toEqual({ line: 2, col: 6 });

      // 短い行(1行目: "ab")へ上移動 → col=2、さらに0行目へ上移動 → goalCol=6 へ戻る
      await editor.executePreviewCommand({ kind: "move", direction: "up" });
      expect(editor.captureViewState().caret).toEqual({ line: 1, col: 2 });
      await editor.executePreviewCommand({ kind: "move", direction: "up" });
      expect(editor.captureViewState().caret).toEqual({ line: 0, col: 6 });

      // 文字入力が既存文字を無視して行頭に書かれないこと
      type("X");
      await settle();
      expect(doc.text()).toBe("012345X6789\nab\nABCDEFGHIJ");

      // 水平移動後は goalCol がリセットされる
      press("ArrowLeft");
      await settle();
      expect(editor.captureViewState().caret).toEqual({ line: 0, col: 6 });
    } finally {
      host.remove();
    }
  });

  // Given: 折り返し表示ONで10文字ずつ2段に折り返される論理行がある
  // When: 1段目から ArrowDown / ArrowUp で上下移動する
  // Then: 同一論理行内の表示行を1段ずつ移動し、論理行境界では隣接論理行の端の表示行へ移る
  it("Scenario: 折り返し表示ON時は表示行単位で1段ずつ上下移動し論理行境界も正しく跨ぐ", async () => {
    const line0 = "0123456789abcdefghij"; // 20文字: 0..9 (row 0), 10..19 (row 1)
    const line1 = "ABCDEFGHIJ"; // 10文字: 0..9 (row 0)
    const { editor, host, press } = mount(`${line0}\n${line1}`);
    try {
      editor.open(2, false);
      editor.setWrap(true);
      await settle();

      const inner = host.querySelector<HTMLElement>(".ve-inner")!;
      vi.spyOn(inner, "getBoundingClientRect").mockReturnValue(
        { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON: () => ({}) } as DOMRect,
      );

      // 各文字幅 8px、10文字ごとに折り返し（高さ20px）を再現する Range.getClientRects モック
      vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
        const text = this.startContainer.textContent ?? "";
        const lineEl = (this.startContainer.parentElement ?? null) as HTMLElement | null;
        const lineIdx = lineEl?.dataset.line ? Number(lineEl.dataset.line) : 0;
        const baseTop = lineIdx === 0 ? 0 : 40;
        const makeRect = (left: number, top: number, width: number, height: number): DOMRect =>
          ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
        const toList = (items: DOMRect[]): DOMRectList => {
          const list: Record<number | string, unknown> = { length: items.length, item: (i: number) => items[i] ?? null };
          items.forEach((r, i) => { list[i] = r; });
          return list as unknown as DOMRectList;
        };
        if (this.collapsed) {
          const offset = Math.max(0, Math.min(text.length, this.startOffset));
          const row = text.length > 10 && offset >= 10 ? 1 : 0;
          const colInRow = row === 1 ? offset - 10 : offset;
          return toList([makeRect(8 + colInRow * 8, baseTop + row * 20, 0, 20)]);
        }
        if (text.length > 10) {
          return toList([
            makeRect(8, baseTop, 80, 20),
            makeRect(8, baseTop + 20, (text.length - 10) * 8, 20),
          ]);
        }
        return toList([makeRect(8, baseTop, text.length * 8, 20)]);
      });

      editor.goTo(0, 4);
      await settle();

      // 論理行0の1段目(col=4) → 論理行0の2段目(col=14)
      press("ArrowDown");
      await settle();
      expect(editor.captureViewState().caret).toEqual({ line: 0, col: 14 });

      // 論理行0の2段目(col=14) → 論理行1の1段目(col=4)
      press("ArrowDown");
      await settle();
      expect(editor.captureViewState().caret).toEqual({ line: 1, col: 4 });

      // 論理行1の1段目(col=4) → 論理行0の2段目(col=14)
      press("ArrowUp");
      await settle();
      expect(editor.captureViewState().caret).toEqual({ line: 0, col: 14 });

      // 論理行0の2段目(col=14) → 論理行0の1段目(col=4)
      press("ArrowUp");
      await settle();
      expect(editor.captureViewState().caret).toEqual({ line: 0, col: 4 });
    } finally {
      host.remove();
    }
  });

  // Given: 80行の文書でキャレットが50行目col=6にあり、ユーザーが大きく上へスクロールしてキャレット行が画面外（DOM外）にある
  // When: ArrowUp を押して文字を入力する
  // Then: goalX=0 に固定されず、49行目の col=6 付近へ移動してそこに文字が挿入される
  it("Scenario: キャレットが画面外（lineElem が null）の状態から ArrowUp しても行頭に飛ばず同列へ移動する", async () => {
    const lines = Array.from({ length: 80 }, (_, i) => `line${String(i).padStart(2, "0")}_abcdef`);
    const { editor, doc, host, press, type } = mount(lines.join("\n"));
    try {
      vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
        const width = Math.max(0, this.endOffset - this.startOffset) * 8;
        return { left: 8, top: 0, right: 8 + width, bottom: 20, width, height: 20, x: 8, y: 0, toJSON: () => ({}) } as DOMRect;
      });
      editor.open(80, false);
      await settle();
      editor.goTo(50, 8);
      await settle();

      // 先頭へスクロールし、50行目の DOM が存在しない状態を作る
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      scroll.scrollTop = 0;
      scroll.dispatchEvent(new Event("scroll"));
      await settle();
      expect(host.querySelector('.ve-line[data-line="50"]')).toBeNull();

      press("ArrowUp");
      await settle();
      expect(editor.captureViewState().caret).toEqual({ line: 49, col: 8 });

      type("Z");
      await settle();
      expect(doc.text().split("\n")[49]).toBe("line49_aZbcdef");
    } finally {
      host.remove();
    }
  });

  // Given: 512行チャンク境界（512行目col=5）で 511行目の取得が非同期に遅延している
  // When: ArrowUp を押した直後に文字 "X" を入力する
  // Then: 入力が ArrowUp を追い越さず、移動後の 511 行目 col=5 に挿入される
  it("Scenario: 512行チャンク境界の ArrowUp 待機中に文字入力しても追い越さず移動後の行に挿入される", async () => {
    const lines = Array.from({ length: 520 }, (_, i) => `L${String(i).padStart(3, "0")}_12345`);
    const { editor, doc, host, press, type } = mount(lines.join("\n"));
    try {
      editor.open(520, false);
      await settle();
      editor.goTo(512, 5);
      await settle();

      const priv = editor as unknown as { lineCache: { clear: () => void } };
      priv.lineCache.clear();
      const origLines = doc.client.lines;
      let resolveTarget: ((rows: string[]) => void) | undefined;
      doc.client.lines = (start, count) => {
        if (start <= 511 && start + count > 511) {
          return new Promise((resolve) => {
            resolveTarget = resolve;
          });
        }
        return origLines(start, count);
      };

      press("ArrowUp");
      await vi.waitFor(() => expect(resolveTarget).toBeDefined());

      // ArrowUp の lines 待機中に文字入力を発火
      type("X");
      await Promise.resolve();

      doc.client.lines = origLines;
      const chunk = await origLines(0, 512);
      resolveTarget!(chunk);
      await settle();

      expect(doc.text().split("\n")[511]).toBe("L511_X12345");
      expect(doc.text().split("\n")[512]).toBe("L512_12345");
    } finally {
      host.remove();
    }
  });

  // Given: 先頭行（0行目）または最終行に選択範囲がある
  // When: Shift なしで先頭行で ArrowUp / 最終行で ArrowDown を押してから文字を入力する
  // Then: 選択範囲が解除されて先頭/末尾へ畳まれ、既存テキストが上書き消去されない
  it("Scenario: 先頭行の ArrowUp・最終行の ArrowDown で選択範囲を解除し、次入力で既存文字を消さない", async () => {
    const { editor, doc, host, press, type } = mount("hello world\nsecond line");
    try {
      editor.open(2, false);
      await settle();

      // 先頭行で "hello" を選択した状態で Shift なし ArrowUp
      await editor.selectRange(0, 0, 5);
      press("ArrowUp");
      await settle();
      expect(editor.captureViewState()).toMatchObject({
        anchor: { line: 0, col: 0 },
        caret: { line: 0, col: 0 },
      });
      type("A");
      await settle();
      expect(doc.text()).toBe("Ahello world\nsecond line");

      // 最終行で "second" を選択した状態で Shift なし ArrowDown
      await editor.selectRange(1, 0, 6);
      press("ArrowDown");
      await settle();
      expect(editor.captureViewState()).toMatchObject({
        anchor: { line: 1, col: 6 },
        caret: { line: 1, col: 6 },
      });
      type("!");
      await settle();
      expect(doc.text()).toBe("Ahello world\nsecond! line");

      // Shift+ArrowUp は選択範囲を維持する
      await editor.selectRange(0, 1, 6);
      press("ArrowUp", { shiftKey: true });
      await settle();
      expect(editor.captureViewState()).toMatchObject({
        anchor: { line: 0, col: 1 },
        caret: { line: 0, col: 6 },
      });
    } finally {
      host.remove();
    }
  });

  // Feature: ドラッグリスナーのクリーンアップ登録と dispose 解放 (M-9 / M-10)
  // Scenario: 通常ドラッグ中に open() や dispose() が起きても window の mousemove リスナーが残留しない
  // Given: エディタ上で通常ドラッグを開始して mouseup していない状態
  // When: editor.open() を呼んでから window へ mousemove を送る
  // Then: ドラッグ中リスナーが解除されており別文書の選択状態が書き換わらない
  it("Scenario: 通常ドラッグ中に open() / dispose() しても window リスナーが残留しない", async () => {
    const { host, editor } = mount("alpha beta\ngamma delta");
    try {
      editor.open(2, false);
      await settle();
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      Object.defineProperty(scroll, "clientWidth", { value: 400, configurable: true });
      Object.defineProperty(scroll, "clientHeight", { value: 200, configurable: true });
      scroll.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200, x: 0, y: 0, toJSON: () => {} });

      // 通常ドラッグ開始（mouseup しない）
      scroll.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: 20, clientY: 5, bubbles: true }));
      // ドラッグ中に別文書を開く
      editor.open(2, false);
      await settle();
      const before = editor.captureViewState();

      // 残留リスナーがあれば選択が変化する
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 200, clientY: 30, bubbles: true }));
      await settle();
      expect(editor.captureViewState()).toEqual(before);

      // Alt ドラッグ開始中に dispose() した場合も残留しない
      scroll.dispatchEvent(new MouseEvent("mousedown", { button: 0, altKey: true, clientX: 20, clientY: 5, bubbles: true }));
      editor.dispose();
      const afterDispose = editor.captureViewState();
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 200, clientY: 30, bubbles: true }));
      expect(editor.captureViewState()).toEqual(afterDispose);
    } finally {
      editor.dispose();
      host.remove();
    }
  });

  // Feature: VirtualEditor.dispose の rAF・検索パネル解放 (M-10)
  // Scenario: dispose() で予約済み rAF をキャンセルし document.body 直下の検索結果パネル DOM を除去する
  // Given: 検索結果パネルが DOM に存在し、dispose() を呼ぶ
  // When: editor.dispose() を実行する
  // Then: 検索結果パネル DOM が document.body から除去される
  it("Scenario: dispose() で検索結果パネル DOM が除去される", async () => {
    const { host, editor } = mount("foo\nbar\nfoo");
    try {
      editor.open(3, false);
      await settle();
      editor.toggleSearch();
      const findInput = host.querySelector<HTMLInputElement>(".ve-find-field input")!;
      findInput.value = "foo";
      findInput.dispatchEvent(new Event("input", { bubbles: true }));
      host.querySelector<HTMLButtonElement>(".ve-find-all")!.click();
      await vi.waitFor(() => expect(document.body.querySelector(".editor-search-results")).not.toBeNull());

      editor.dispose();
      expect(document.body.querySelector(".editor-search-results")).toBeNull();
    } finally {
      host.remove();
    }
  });
});

describe("Feature: VirtualEditor 外部Webリンク統合", () => {
  // Feature: VirtualEditor 外部Webリンク統合
  // Scenario: 非Markdownの通常テキストファイルでもURLホバーボタンから openExternalUrl を呼ぶ
  // Given: externalFilePath が "C:\\work\\memo.txt"（markdown=false）で本文に https://example.com がある
  // When: URL上へ mousemove し、「リンクを開く」ボタンをクリックする
  // Then: ports.openExternalUrl("https://example.com") が呼ばれる
  it("Scenario: 非Markdownの通常テキストファイルでもURLホバーボタンからopenExternalUrlを呼ぶ", async () => {
    const openExternalUrl = vi.fn(async () => {});
    const { host, editor } = mount("see https://example.com/guide here", undefined, { openExternalUrl });
    const rectSpy = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([
      { left: 60, top: 0, right: 220, bottom: 18, width: 160, height: 18, x: 60, y: 0, toJSON: () => ({}) },
    ] as unknown as DOMRectList);
    try {
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 300, width: 500, height: 300, x: 0, y: 0, toJSON: () => ({}) });
      scroll.getBoundingClientRect = () => ({ left: 40, top: 0, right: 500, bottom: 300, width: 460, height: 300, x: 40, y: 0, toJSON: () => ({}) });
      editor.open(1, false, false, "C:\\work\\memo.txt", false);
      await settle();

      scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 100, clientY: 10, bubbles: true }));
      const btn = host.querySelector<HTMLButtonElement>(".ve-link-btn")!;
      expect(btn).not.toBeNull();
      expect(btn.hidden).toBe(false);

      btn.click();
      await settle();
      expect(openExternalUrl).toHaveBeenCalledWith("https://example.com/guide");
      expect(btn.hidden).toBe(true);
    } finally {
      rectSpy.mockRestore();
      editor.dispose();
      host.remove();
    }
  });

  // Feature: VirtualEditor 外部Webリンク統合
  // Scenario: openExternalUrl失敗時はports.onErrorへ通知される
  // Given: ports.openExternalUrl が reject する
  // When: 「リンクを開く」ボタンをクリックする
  // Then: events.errors に message="既定のブラウザで開けませんでした" が記録される
  it("Scenario: openExternalUrl失敗時はports.onErrorへ通知される", async () => {
    const openExternalUrl = vi.fn(async () => { throw new Error("launch failed"); });
    const { host, editor, events } = mount("https://example.com/fail", undefined, { openExternalUrl });
    const rectSpy = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([
      { left: 60, top: 0, right: 220, bottom: 18, width: 160, height: 18, x: 60, y: 0, toJSON: () => ({}) },
    ] as unknown as DOMRectList);
    try {
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 300, width: 500, height: 300, x: 0, y: 0, toJSON: () => ({}) });
      scroll.getBoundingClientRect = () => ({ left: 40, top: 0, right: 500, bottom: 300, width: 460, height: 300, x: 40, y: 0, toJSON: () => ({}) });
      editor.open(1, false);
      await settle();

      scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 100, clientY: 10, bubbles: true }));
      const btn = host.querySelector<HTMLButtonElement>(".ve-link-btn")!;
      expect(btn.hidden).toBe(false);
      btn.click();
      await settle();
      expect(events.errors).toContainEqual(expect.objectContaining({ message: "既定のブラウザで開けませんでした" }));
    } finally {
      rectSpy.mockRestore();
      editor.dispose();
      host.remove();
    }
  });

  // Feature: VirtualEditor 外部Webリンク統合
  // Scenario: プライバシーモード中は即閉じ、キャレット近傍の可視URLでも全面無効化される
  // Given: URLホバーでボタン表示中、かつキャレットがURL直上にある
  // When: editor.setPrivacyMode(true) を呼び、再度URL上へ mousemove する
  // Then: ボタンが即閉じ、プライバシーモード解除まで再表示されない
  it("Scenario: プライバシーモード中は即閉じ全面無効化される", async () => {
    const { host, editor } = mount("https://example.com/secret");
    const rectSpy = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([
      { left: 60, top: 0, right: 220, bottom: 18, width: 160, height: 18, x: 60, y: 0, toJSON: () => ({}) },
    ] as unknown as DOMRectList);
    try {
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 300, width: 500, height: 300, x: 0, y: 0, toJSON: () => ({}) });
      scroll.getBoundingClientRect = () => ({ left: 40, top: 0, right: 500, bottom: 300, width: 460, height: 300, x: 40, y: 0, toJSON: () => ({}) });
      editor.open(1, false);
      await settle();

      scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 100, clientY: 10, bubbles: true }));
      const btn = host.querySelector<HTMLButtonElement>(".ve-link-btn")!;
      expect(btn.hidden).toBe(false);

      editor.setPrivacyMode(true);
      expect(btn.hidden).toBe(true);
      scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 100, clientY: 10, bubbles: true }));
      expect(btn.hidden).toBe(true);

      editor.setPrivacyMode(false);
      scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 100, clientY: 10, bubbles: true }));
      expect(btn.hidden).toBe(false);
    } finally {
      rectSpy.mockRestore();
      editor.dispose();
      host.remove();
    }
  });

  // Feature: VirtualEditor 外部Webリンク統合
  // Scenario: scroll・wheel・mousedown・compositionstart・文字編集・openでボタンが即閉じる
  // Given: URLホバーでボタン表示中である
  // When: 各操作を行う
  // Then: いずれの場合も猶予時間を待たず即座にハイライトとボタンが閉じる
  it("Scenario: scroll・wheel・mousedown・compositionstart・文字編集・openでボタンが即閉じる", async () => {
    const { host, editor, type } = mount("https://example.com/a\nline2");
    const rectSpy = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([
      { left: 60, top: 0, right: 220, bottom: 18, width: 160, height: 18, x: 60, y: 0, toJSON: () => ({}) },
    ] as unknown as DOMRectList);
    try {
      const scroll = host.querySelector<HTMLElement>(".ve-scroll")!;
      const input = host.querySelector<HTMLTextAreaElement>(".ve-input")!;
      host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 300, width: 500, height: 300, x: 0, y: 0, toJSON: () => ({}) });
      scroll.getBoundingClientRect = () => ({ left: 40, top: 0, right: 500, bottom: 300, width: 460, height: 300, x: 40, y: 0, toJSON: () => ({}) });
      editor.open(2, false);
      await settle();

      const btn = host.querySelector<HTMLButtonElement>(".ve-link-btn")!;
      const showBtn = () => {
        scroll.dispatchEvent(new MouseEvent("mousemove", { clientX: 100, clientY: 10, bubbles: true }));
        expect(btn.hidden).toBe(false);
      };

      showBtn();
      scroll.dispatchEvent(new Event("scroll"));
      expect(btn.hidden).toBe(true);

      showBtn();
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 20, bubbles: true, cancelable: true }));
      expect(btn.hidden).toBe(true);

      showBtn();
      scroll.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: 60, clientY: 10, bubbles: true }));
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      expect(btn.hidden).toBe(true);

      showBtn();
      input.dispatchEvent(new Event("compositionstart"));
      expect(btn.hidden).toBe(true);
      input.dispatchEvent(new Event("compositionend"));

      showBtn();
      type("x");
      await settle();
      expect(btn.hidden).toBe(true);

      showBtn();
      editor.open(2, false);
      expect(btn.hidden).toBe(true);
    } finally {
      rectSpy.mockRestore();
      editor.dispose();
      host.remove();
    }
  });
});
