// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { INLINE_PREVIEW_MESSAGES } from "../shared/inline-preview-protocol";
import { createViewerChrome } from "./viewer-chrome";
import { ViewerSessionManager } from "./viewer-controller";

function setupChrome(isInlineViewer = true) {
  const domController = new AbortController();
  const postToParent = vi.fn();
  const expandButton = document.createElement("button");
  expandButton.hidden = true;
  const chrome = createViewerChrome({
    content: document.createElement("div"),
    contextMenu: document.createElement("div"),
    fontButton: document.createElement("button"),
    fontSizeButton: document.createElement("button"),
    fullscreenButton: document.createElement("button"),
    expandButton,
    themeButton: document.createElement("button"),
    previewCloseButton: document.createElement("button"),
    previewRefreshButton: document.createElement("button"),
    outputFolderButton: document.createElement("button"),
    isInlineViewer,
    domSignal: domController.signal,
    sessions: new ViewerSessionManager(),
    getFontFamily: () => "monospace",
    setFontFamily: () => {},
    getFontSize: () => 14,
    setFontSize: () => {},
    getCurrentState: () => ({
      format: "markdown",
      text: "",
      sourcePath: null,
      effectiveExtension: null,
      externalOutputPath: null,
      previewStatus: null,
    }),
    refreshChart: () => {},
    openDelimiterDialog: () => {},
    openChartDialog: () => {},
    postToParent,
    runViewerOperation: (_title, op) => { void op(); },
  });
  chrome.bindViewerControls();
  return { chrome, expandButton, postToParent, cleanup: () => domController.abort() };
}

describe("Feature: プレビュー全画面時のさらに拡大ボタン", () => {
  // Scenario: プレビュー全画面かつ canExpand 時のみさらに拡大ボタンを表示し押下で通知する
  // Given: isInlineViewer=true で初期化された viewerChrome
  // When: setFullscreenButton に4通りの組み合わせを渡し、表示時にクリックする
  // Then: (true, true) のときだけ hidden=false となり、クリックで EXPAND_PREVIEW_MESSAGE を送信する
  it("Scenario: 全画面かつcanExpand時のみさらに拡大ボタンを表示し押下で親へ通知する", () => {
    const fx = setupChrome(true);
    try {
      expect(fx.expandButton.hidden).toBe(true);
      fx.chrome.setFullscreenButton(false, true);
      expect(fx.expandButton.hidden).toBe(true);
      fx.chrome.setFullscreenButton(true, false);
      expect(fx.expandButton.hidden).toBe(true);
      fx.chrome.setFullscreenButton(true, true);
      expect(fx.expandButton.hidden).toBe(false);

      fx.expandButton.click();
      expect(fx.postToParent).toHaveBeenCalledTimes(1);
      expect(fx.postToParent).toHaveBeenCalledWith({
        type: INLINE_PREVIEW_MESSAGES.EXPAND_PREVIEW_MESSAGE,
      });
    } finally {
      fx.cleanup();
    }
  });

  // Scenario: スタンドアロンビューアでは押下しても親通知を送らない
  // Given: isInlineViewer=false の viewerChrome
  // When: expandButton をクリックする
  // Then: postToParent は呼ばれない
  it("Scenario: スタンドアロン時はさらに拡大通知を送らない", () => {
    const fx = setupChrome(false);
    try {
      fx.expandButton.click();
      expect(fx.postToParent).not.toHaveBeenCalled();
    } finally {
      fx.cleanup();
    }
  });

  // Feature: Git コンテキストメニューの不正 JSON 耐性
  // Scenario: state.text が不正な JSON でも例外を投げずにコンテキストメニュー処理を完了する
  // Given: format="git"・sourcePath あり・state.text="{broken" の viewerChrome
  // When: gitFile ボタンに対して showContextMenu を呼ぶ
  // Then: 例外を送出せず、該当メニュー項目を省略してメニューを非表示のままにする
  it("Scenario: Gitコンテキストメニューでstate.textが不正JSONでも例外を出さない", () => {
    const domController = new AbortController();
    const contextMenu = document.createElement("div");
    const chrome = createViewerChrome({
      content: document.createElement("div"),
      contextMenu,
      fontButton: document.createElement("button"),
      fontSizeButton: document.createElement("button"),
      fullscreenButton: document.createElement("button"),
      expandButton: document.createElement("button"),
      themeButton: document.createElement("button"),
      previewCloseButton: document.createElement("button"),
      previewRefreshButton: document.createElement("button"),
      outputFolderButton: document.createElement("button"),
      isInlineViewer: true,
      domSignal: domController.signal,
      sessions: new ViewerSessionManager(),
      getFontFamily: () => "monospace",
      setFontFamily: () => {},
      getFontSize: () => 14,
      setFontSize: () => {},
      getCurrentState: () => ({
        format: "git",
        text: "{broken",
        sourcePath: "C:\\repo\\.git",
        effectiveExtension: null,
        externalOutputPath: null,
        previewStatus: null,
      }),
      refreshChart: () => {},
      openDelimiterDialog: () => {},
      openChartDialog: () => {},
      postToParent: vi.fn(),
      runViewerOperation: (_title, op) => { void op(); },
    });
    const gitFile = document.createElement("button");
    gitFile.dataset.file = "README.md";
    gitFile.dataset.commit = "abc1234";
    try {
      expect(() => chrome.showContextMenu(10, 10, gitFile)).not.toThrow();
      expect(contextMenu.hidden).toBe(true);
      expect(contextMenu.childElementCount).toBe(0);
    } finally {
      domController.abort();
    }
  });
});
