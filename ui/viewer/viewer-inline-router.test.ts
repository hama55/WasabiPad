// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { INLINE_PREVIEW_MESSAGES } from "../shared/inline-preview-protocol";
import { ViewerSessionManager, type ViewerRenderState } from "./viewer-controller";
import { createViewerInlineMessageRouter } from "./viewer-inline-router";

function makeDeps() {
  const sessions = new ViewerSessionManager();
  const postToParent = vi.fn();
  const renderPayload = vi.fn().mockResolvedValue(true);
  const setExternalSaveState = vi.fn();
  const setPreviewCacheDirectory = vi.fn();
  const applyFontFamily = vi.fn();
  const applyFontSize = vi.fn();
  const onMarkdownMessage = vi.fn().mockReturnValue(false);
  const onCsvMessage = vi.fn();
  const content = document.createElement("div");
  content.innerHTML = "<p>old</p>";
  const summary = document.createElement("div");
  summary.className = "warning";
  summary.textContent = "warn";
  const previewRefreshButton = document.createElement("button");
  const externalSavedBadge = document.createElement("span");
  const externalSaveButton = document.createElement("button");
  const previewCloseButton = document.createElement("button");
  const formatButtons = document.createElement("div");

  const deps = {
    content,
    summary,
    formatButtons,
    previewCloseButton,
    previewRefreshButton,
    externalSavedBadge,
    externalSaveButton,
    sessions,
    beginRender: vi.fn().mockReturnValue(1),
    finishRender: vi.fn(),
    revokeArchiveAssetUrls: vi.fn(),
    clearCachedAssets: vi.fn(),
    onResetState: vi.fn(),
    onCsvClear: vi.fn(),
    onMarkdownClear: vi.fn(),
    onMarkdownMessage,
    onCsvMessage,
    setOutputFolderAvailable: vi.fn(),
    setExternalSaveState,
    setPreviewStatus: vi.fn(),
    setPreviewVisible: vi.fn(),
    setPreviewCacheDirectory,
    setEnabledStandardPreviews: vi.fn(),
    getCurrentState: (): ViewerRenderState => ({
      format: "markdown",
      text: "",
      selection: null,
      sourcePath: null,
      effectiveExtension: null,
      archivePath: null,
      archiveEntry: null,
      externalOutputPath: null,
      dynamicHtml: false,
    }),
    syncPreviewStatus: vi.fn(),
    applyFontFamily,
    applyFontSize,
    setFullscreenButton: vi.fn(),
    renderPayload,
    postToParent,
    runViewerOperation: (_title: string, op: () => void | Promise<unknown>) => { void op(); },
  };
  return { deps, router: createViewerInlineMessageRouter(deps) };
}

describe("Feature: viewer-inline-router", () => {
  // Feature: インラインビューア postMessage ルーティング
  // Scenario: PAYLOAD_MESSAGE(render_id付き) の成功・失敗で DISPLAY_COMMITTED / DISPLAY_FAILED を親へ返す
  // Given: ViewerInlineMessageRouter とモック renderPayload
  // When: render_id 付き PAYLOAD_MESSAGE を成功ケース・false返却ケースで送信する
  // Then: それぞれ DISPLAY_COMMITTED_MESSAGE / DISPLAY_FAILED_MESSAGE が同じ render_id で通知される
  it("Scenario: render_id付きPAYLOAD_MESSAGEの結果を親へ通知する", async () => {
    const { deps, router } = makeDeps();
    const payload = {
      format: "markdown" as const,
      text: "# ok",
      selection: null,
      source_path: null,
      effective_extension: null,
      archive_path: null,
      archive_entry: null,
      external_output_path: null,
      window_title: null,
      command_output: null,
    };

    router({ type: INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE, payload, render_id: "r1" });
    await Promise.resolve();
    expect(deps.postToParent).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE,
      render_id: "r1",
    });

    deps.renderPayload.mockResolvedValueOnce(false);
    router({ type: INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE, payload, render_id: "r2" });
    await Promise.resolve();
    expect(deps.postToParent).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,
      render_id: "r2",
    });
  });

  // Feature: インラインビューアのクリア処理
  // Scenario: CLEAR_MESSAGE でアクティブセッション・DOM・更新ボタンを初期化し CLEARED_MESSAGE を返す
  // Given: 表示中コンテンツとアクティブセッションがある状態
  // When: CLEAR_MESSAGE を受信する
  // Then: セッションが破棄され、contentが空になり、previewRefreshButtonが隠れ、CLEARED_MESSAGEが返る
  it("Scenario: CLEAR_MESSAGEでセッションとUIを初期化しCLEARED_MESSAGEを返す", () => {
    const { deps, router } = makeDeps();
    const dispose = vi.fn();
    deps.sessions.commit({ id: "markdown", dispose });

    router({ type: INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE, render_id: "c1" });

    expect(dispose).toHaveBeenCalledOnce();
    expect(deps.content.childNodes.length).toBe(0);
    expect(deps.previewRefreshButton.hidden).toBe(true);
    expect(deps.summary.textContent).toBe("");
    expect(deps.summary.classList.contains("warning")).toBe(false);
    expect(deps.postToParent).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.CLEARED_MESSAGE,
      render_id: "c1",
    });
  });

  // Feature: 設定パッチとフォールバックメッセージ
  // Scenario: SETTINGS_MESSAGE でキャッシュパス・フォント設定を反映し、未知メッセージは markdown -> csv へフォールバックする
  // Given: ViewerInlineMessageRouter
  // When: SETTINGS_MESSAGE と CSV用メッセージを送信する
  // Then: previewCacheDirectory・fontFamily・fontSize が反映され、markdown未処理メッセージが csv へ渡される
  it("Scenario: SETTINGS_MESSAGE反映とmarkdown/csvフォールバックを行う", () => {
    const { deps, router } = makeDeps();

    router({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: { previewCacheDirectory: "  ", fontFamily: "Consolas", fontSize: 15 },
    });
    expect(deps.setPreviewCacheDirectory).toHaveBeenCalledWith(null);
    expect(deps.applyFontFamily).toHaveBeenCalledWith("Consolas", false);
    expect(deps.applyFontSize).toHaveBeenCalledWith(15, false);

    router({ type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_STATE_MESSAGE, editable: true });
    expect(deps.onMarkdownMessage).toHaveBeenCalled();
    expect(deps.onCsvMessage).toHaveBeenCalled();
  });

  // Feature: さらに拡大ボタン表示可否の中継
  // Scenario: FULLSCREEN_STATE_MESSAGE の canExpand を setFullscreenButton へ中継する
  // Given: ViewerInlineMessageRouter
  // When: canExpand=true と未指定の FULLSCREEN_STATE_MESSAGE を渡す
  // Then: setFullscreenButton が (true, true) と (true, false) で呼ばれる
  it("Scenario: FULLSCREEN_STATE_MESSAGEのcanExpandをsetFullscreenButtonへ中継する", () => {
    const { deps, router } = makeDeps();
    router({ type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE, fullscreen: true, canExpand: true });
    router({ type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE, fullscreen: true });
    expect(deps.setFullscreenButton).toHaveBeenNthCalledWith(1, true, true);
    expect(deps.setFullscreenButton).toHaveBeenNthCalledWith(2, true, false);
  });

  // Feature: クリア時のビューア内部状態リセット
  // Scenario: CLEAR_MESSAGE 受信時に onResetState を呼び出して機密アーカイブの残存参照を消去する
  // Given: onResetState を設定した ViewerInlineMessageRouter
  // When: CLEAR_MESSAGE を送信する
  // Then: onResetState が呼ばれ、CLEARED_MESSAGE を返す
  it("Scenario: CLEAR_MESSAGE受信時にonResetStateで内部状態をクリアする", () => {
    const { deps, router } = makeDeps();
    router({ type: INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE, render_id: "c2" });
    expect(deps.onResetState).toHaveBeenCalledOnce();
    expect(deps.postToParent).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.CLEARED_MESSAGE,
      render_id: "c2",
    });
  });
});
