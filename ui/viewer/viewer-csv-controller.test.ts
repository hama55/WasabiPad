// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { INLINE_PREVIEW_MESSAGES } from "../shared/inline-preview-protocol";
import { ViewerSessionManager, type ViewerRenderState } from "./viewer-controller";
import { createViewerCsvController } from "./viewer-csv-controller";

function setupCsvFixture(initialFormat: ViewerRenderState["format"] = "markdown") {
  document.body.innerHTML = `
    <div id="host">
      <div id="content"></div>
      <div id="summary"></div>
      <div id="actions"></div>
      <div id="chart-panel" hidden><div id="chart-title"></div><button id="chart-close"></button><canvas id="chart-canvas"></canvas></div>
    </div>
  `;
  const content = document.getElementById("content")!;
  const summary = document.getElementById("summary")!;
  const actionButtons = document.getElementById("actions")!;
  const chartPanel = document.getElementById("chart-panel")!;
  const chartTitle = document.getElementById("chart-title")!;
  const chartCanvas = document.getElementById("chart-canvas") as HTMLCanvasElement;
  const chartCloseButton = document.getElementById("chart-close");
  const sessions = new ViewerSessionManager();
  const domController = new AbortController();
  let generation = 0;
  let currentState: ViewerRenderState = {
    format: initialFormat,
    text: "",
    selection: null,
    sourcePath: "C:\\work\\a.tsv",
    effectiveExtension: null,
    archivePath: null,
    archiveEntry: null,
    externalOutputPath: null,
    dynamicHtml: false,
  };

  const postToParent = vi.fn();
  const renderCurrentViewer = vi.fn().mockResolvedValue(true);
  const controller = createViewerCsvController({
    content,
    summary,
    actionButtons,
    chartPanel,
    chartTitle,
    chartCanvas,
    chartCloseButton,
    sessions,
    isInlineViewer: true,
    domSignal: domController.signal,
    beginRender: () => ++generation,
    finishRender: () => {},
    getRenderGeneration: () => generation,
    getPreviewVisible: () => true,
    getPreviewCacheDirectory: () => null,
    replaceWithError: () => {},
    revokeArchiveAssetUrls: () => {},
    getCurrentState: () => currentState,
    postToParent,
    runOperation: (_title, op) => { void op(); },
    reportError: vi.fn(),
    renderCurrentViewer,
  });

  return {
    content,
    summary,
    actionButtons,
    sessions,
    controller,
    postToParent,
    renderCurrentViewer,
    setState(next: Partial<ViewerRenderState>) {
      currentState = { ...currentState, ...next };
    },
    getState: () => currentState,
    cleanup: () => {
      controller.dispose();
      domController.abort();
    },
  };
}

describe("Feature: CSVコントローラの状態保持とリセット境界", () => {
  // Given: Markdown 表示中に DELIMITER_MESSAGE (\t) を受信する
  // When: 後から CSV ペイロードを描画する
  // Then: 保持されていたタブ区切りでテーブルが 2 列として描画される
  it("Scenario: CSV非表示中に受信した DELIMITER_MESSAGE も持続設定として保持する", () => {
    const fx = setupCsvFixture("markdown");
    try {
      expect(fx.controller.onMessage({
        type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
        delimiter: "\t",
      })).toBe(true);

      fx.setState({ format: "csv", text: "a\tb\n1\t2" });
      expect(fx.controller.render("a\tb\n1\t2", fx.getState())).toBe(true);

      expect(fx.summary.textContent).toContain("2行 × 2列");
    } finally {
      fx.cleanup();
    }
  });

  // Given: CSV セッションでセル選択・編集有効化された状態
  // When: onClear() を実行し、その後再び CSV を描画する
  // Then: 編集状態とセル選択はリセットされるが、区切り文字設定は維持される
  it("Scenario: CLEAR時は編集状態と選択をリセットしつつ持続的な区切り文字設定を維持する", () => {
    const fx = setupCsvFixture("csv");
    try {
      fx.controller.onMessage({ type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE, delimiter: "\t" });
      fx.controller.onMessage({ type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_STATE_MESSAGE, editable: true });
      fx.setState({ format: "csv", text: "x\ty" });
      fx.controller.render("x\ty", fx.getState());
      fx.controller.onPublished(fx.getState(), false, 42);
      expect(fx.controller.cellEditor.readOnly).toBe(false);

      fx.controller.onClear();
      expect(fx.controller.cellEditor.hidden).toBe(true);
      expect(fx.controller.cellEditor.readOnly).toBe(true);

      // 区切り文字 (\t) は維持されている
      fx.controller.render("x\ty", fx.getState());
      expect(fx.summary.textContent).toContain("1行 × 2列");
    } finally {
      fx.cleanup();
    }
  });

  // Feature: 横幅一致チェックボックスとリサイズ追従
  // Scenario: 横幅一致ONで按分適用し、ペイン幅リサイズに追従し、手動リサイズで自動OFF、OFFで自動幅へ戻す
  // Given: clientWidth を制御でき ResizeObserver と canvas.measureText をモックした CSV プレビュー
  // When: 横幅一致をON → リサイズ → 手動ドラッグ（および誤クリック） → OFF を試す
  // Then: 按分・追従・手動ドラッグ時の自動OFF・クリック単体維持・OFF復元が期待どおり動く
  it("Scenario: 横幅一致のON/OFF・ペイン幅追従・手動リサイズ自動OFFを正しく制御する", () => {
    const callbacks: ResizeObserverCallback[] = [];
    const origResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      font: "",
      measureText: (text: string) => ({ width: text.length * 10 }),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    const fx = setupCsvFixture("csv");
    try {
      let viewportWidth = 1064;
      Object.defineProperty(fx.content, "clientWidth", { configurable: true, get: () => viewportWidth });
      fx.setState({ format: "csv", text: "a,bbbbbbbbbb" });
      fx.controller.render("a,bbbbbbbbbb", fx.getState());

      expect(fx.actionButtons.querySelector("[data-viewer-action='auto-width']")).toBeNull();
      const fitCheckbox = fx.actionButtons.querySelector<HTMLInputElement>("label[data-viewer-action='fit-width'] input[type='checkbox']")!;
      expect(fitCheckbox).not.toBeNull();
      expect(fitCheckbox.checked).toBe(false);

      // ON -> 1064px (64 + 1000)
      fitCheckbox.click();
      const table = fx.content.querySelector<HTMLTableElement>(".viewer-grid")!;
      expect(table.classList.contains("viewer-grid-fit")).toBe(true);
      expect(table.style.width).toBe("1064px");

      // リサイズ -> 564px (64 + 500)
      viewportWidth = 564;
      callbacks.forEach((cb) => cb([], {} as ResizeObserver));
      expect(table.style.width).toBe("564px");

      // ハンドルのクリック単体では解除されない
      const handle = table.querySelector<HTMLElement>(".viewer-column-resizer")!;
      handle.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 100, bubbles: true }));
      window.dispatchEvent(new MouseEvent("pointerup", { button: 0, clientX: 100 }));
      expect(fitCheckbox.checked).toBe(true);

      // 手動ドラッグで自動OFF
      handle.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 100, bubbles: true }));
      window.dispatchEvent(new MouseEvent("pointermove", { button: 0, clientX: 140 }));
      window.dispatchEvent(new MouseEvent("pointerup", { button: 0, clientX: 140 }));
      expect(fitCheckbox.checked).toBe(false);
      expect(table.classList.contains("viewer-grid-fit")).toBe(false);

      // 再度ON→OFFで renderCurrentViewer を呼ぶ
      fitCheckbox.click();
      expect(fitCheckbox.checked).toBe(true);
      fx.renderCurrentViewer.mockClear();
      fitCheckbox.click();
      expect(fitCheckbox.checked).toBe(false);
      expect(fx.renderCurrentViewer).toHaveBeenCalledOnce();
    } finally {
      fx.cleanup();
      globalThis.ResizeObserver = origResizeObserver;
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });

  // Feature: 連続区切り文字統合のCSV編集とメッセージ同期
  // Scenario: 連続統合ONでセル編集すると未編集箇所の連続区切り文字を保持したオフセットで通知する
  // Given: "\t\ta\t\tb\t\t" と DELIMITER_MESSAGE(collapseDelimiters=true) と編集可能状態
  // When: 3列目("b")を選択して "B" へ変更し Enter を押す
  // Then: CSV_EDIT_MESSAGE が start=5, end=6, text="B" で送信され、collapseDelimiters のみ変更でも再描画する
  it("Scenario: 連続区切り文字統合ONでのセル編集オフセットとcollapseDelimiters変更再描画", () => {
    const fx = setupCsvFixture("csv");
    try {
      fx.setState({ format: "csv", text: "\t\ta\t\tb\t\t" });
      fx.controller.onMessage({
        type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
        delimiter: "\\t",
        collapseDelimiters: true,
      });
      fx.controller.onMessage({
        type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_STATE_MESSAGE,
        editable: true,
      });
      fx.controller.render("\t\ta\t\tb\t\t", fx.getState());
      fx.controller.onPublished(fx.getState(), false, 7);

      const cell = fx.content.querySelector<HTMLTableCellElement>('[data-source-column="2"]')!;
      expect(cell.textContent).toBe("b");
      cell.click();
      fx.controller.cellEditor.value = "B";
      fx.controller.cellEditor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      expect(fx.postToParent).toHaveBeenCalledWith({
        type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE,
        token: 7,
        row: "\t\ta\t\tb\t\t",
        line: 0,
        start: 5,
        end: 6,
        text: "B",
      });

      fx.renderCurrentViewer.mockClear();
      fx.controller.onMessage({
        type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
        delimiter: "\\t",
        collapseDelimiters: false,
      });
      expect(fx.renderCurrentViewer).toHaveBeenCalledOnce();
    } finally {
      fx.cleanup();
    }
  });

  // Feature: CSV プレビューのセル数上限省略通知と複数行セルのキャレット同期
  // Scenario: 100列×1200行のセル上限超過時に省略通知を表示し、複数行セルを含むCSVでsourceLine基準の行へスクロールする
  // Given: (a) 100列×1200行のCSV、(b) 1行目が3行にわたる複数行セルを含むCSV
  // When: それぞれ描画し、(b) では sourceLine=3 に相当する 2 行目レコードへキャレットを置く
  // Then: (a) サマリーに省略通知が付き、(b) 2 行目レコード（dataset.sourceLine="3"）に対して scrollIntoView が呼ばれる
  it("Scenario: セル上限超過の省略通知と複数行セル時のsourceLineベースキャレットスクロール", () => {
    const fx = setupCsvFixture("csv");
    try {
      // (a) 100 cols x 1200 rows = 120,000 cells (> MAX_TABLE_CELLS 100,000), rows < MAX_TABLE_ROWS (10,000)
      const oneRow = Array.from({ length: 100 }, (_, i) => String(i)).join(",");
      const bigCsv = Array.from({ length: 1200 }, () => oneRow).join("\n");
      fx.setState({ format: "csv", text: bigCsv, selection: null });
      fx.controller.render(bigCsv, fx.getState());
      expect(fx.summary.textContent).toContain("表示上限を超えた部分は省略");

      // (b) multiline cell: record 0 occupies lines 0..2, record 1 is on line 3
      const multiCsv = '"line0\nline1\nline2",a\nrow1,b\nrow2,c';
      fx.setState({
        format: "csv",
        text: multiCsv,
        selection: { start: { line: 3, col: 0 }, end: { line: 3, col: 0 } },
      });
      const scrolledRows: string[] = [];
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
        if (this.tagName === "TR") scrolledRows.push(this.dataset.sourceLine ?? "");
      };
      try {
        fx.controller.render(multiCsv, fx.getState());
        expect(scrolledRows).toEqual(["3"]);
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      }
    } finally {
      fx.cleanup();
    }
  }, 20_000);
});
