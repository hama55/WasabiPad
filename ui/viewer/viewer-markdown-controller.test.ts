// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { INLINE_PREVIEW_MESSAGES } from "../preview/inline-preview-protocol";
import { ViewerSessionManager, type ViewerRenderState } from "./viewer-controller";
import { createViewerMarkdownController } from "./viewer-markdown-controller";
import { createArchiveAssetSession, createDefaultImageAssetSourcePorts } from "./viewer-image-source";

function setupMarkdownFixture() {
  document.body.innerHTML = `
    <div id="parent">
      <div id="content"></div>
      <div id="summary"></div>
      <div id="menu" hidden></div>
    </div>
  `;
  const content = document.getElementById("content")!;
  const summary = document.getElementById("summary")!;
  const contextMenu = document.getElementById("menu")!;
  const sessions = new ViewerSessionManager();
  const domController = new AbortController();
  let generation = 0;
  let currentState: ViewerRenderState = {
    format: "markdown",
    text: "# Title\n\nhello",
    selection: null,
    sourcePath: "C:\\work\\doc.md",
    effectiveExtension: null,
    archivePath: null,
    archiveEntry: null,
    externalOutputPath: null,
    dynamicHtml: false,
  };

  const controller = createViewerMarkdownController({
    content,
    summary,
    contextMenu,
    sessions,
    isInlineViewer: true,
    domSignal: domController.signal,
    archiveAssetSession: createArchiveAssetSession(createDefaultImageAssetSourcePorts(() => null)),
    beginRender: () => ++generation,
    finishRender: () => {},
    getRenderGeneration: () => generation,
    getPreviewVisible: () => true,
    getPreviewCacheDirectory: () => null,
    replaceWithError: () => {},
    revokeArchiveAssetUrls: () => {},
    retainAssetUrl: () => true,
    releaseAssetUrl: () => {},
    revokeStaleArchiveAssets: () => {},
    waitForImageLayout: async () => true,
    getCurrentState: () => currentState,
    setCurrentSelection: (sel) => { currentState = { ...currentState, selection: sel }; },
    postToParent: vi.fn(),
    runOperation: (_title, op) => { void op(); },
    renderCurrentViewer: vi.fn().mockResolvedValue(true),
  });

  return {
    content,
    sessions,
    controller,
    getState: () => currentState,
    setState: (next: Partial<ViewerRenderState>) => { currentState = { ...currentState, ...next }; },
    cleanup: () => {
      sessions.disposeActive();
      domController.abort();
    },
  };
}

describe("Feature: Markdownコントローラのインクリメンタル更新と編集入力寿命", () => {
  // Given: 描画済みの Markdown article DOM がある
  // When: 同じテキスト・同じソース・同じ編集可否で選択位置だけ変更して prepareForPayload を呼ぶ
  // Then: handledIncrementally === true を返し article DOM ノードの参照が維持される
  it("Scenario: 同一テキスト・同一編集可否の選択変更では article DOM を再構築せずオーバーレイのみ更新する", async () => {
    const fx = setupMarkdownFixture();
    try {
      await fx.controller.render(fx.getState().text, fx.getState());
      const articleBefore = fx.content.querySelector("article");
      expect(articleBefore).not.toBeNull();

      const nextState: ViewerRenderState = {
        ...fx.getState(),
        selection: { start: { line: 2, col: 0 }, end: { line: 2, col: 5 } },
      };
      const result = fx.controller.prepareForPayload(nextState, fx.getState(), false, false);

      expect(result.handledIncrementally).toBe(true);
      expect(fx.content.querySelector("article")).toBe(articleBefore);
    } finally {
      fx.cleanup();
    }
  });

  // Given: インライン編集中の Markdown セッション
  // When: 別セッションがコミットされて Markdown セッションが dispose される
  // Then: markdownInput が非表示になり ime クラスも解除される
  it("Scenario: 他形式への切替時に IME 入力欄とオーバーレイ状態を確実に隠蔽・解除する", async () => {
    const fx = setupMarkdownFixture();
    try {
      fx.controller.onMessage({ type: INLINE_PREVIEW_MESSAGES.MARKDOWN_EDIT_STATE_MESSAGE, editable: true });
      await fx.controller.render(fx.getState().text, fx.getState());
      const input = document.querySelector<HTMLTextAreaElement>(".viewer-markdown-input")!;
      input.hidden = false;
      input.classList.add("ime");

      fx.sessions.commit({ id: "csv", dispose: () => {} });

      expect(input.hidden).toBe(true);
      expect(input.classList.contains("ime")).toBe(false);
    } finally {
      fx.cleanup();
    }
  });
});
