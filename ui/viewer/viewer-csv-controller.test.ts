// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { INLINE_PREVIEW_MESSAGES } from "../preview/inline-preview-protocol";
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
    postToParent: vi.fn(),
    runOperation: (_title, op) => { void op(); },
    reportError: vi.fn(),
    renderCurrentViewer: vi.fn().mockResolvedValue(true),
  });

  return {
    content,
    summary,
    sessions,
    controller,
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
});
