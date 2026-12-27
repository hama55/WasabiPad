// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { INLINE_PREVIEW_MESSAGES } from "../shared/inline-preview-protocol";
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

  const postToParent = vi.fn();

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
    postToParent,
    runOperation: (_title, op) => { void op(); },
    renderCurrentViewer: vi.fn().mockResolvedValue(true),
  });

  return {
    content,
    sessions,
    controller,
    postToParent,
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

function dispatchImagePaste(input: HTMLTextAreaElement, file: { type: string; arrayBuffer: () => Promise<ArrayBuffer> }) {
  const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, "clipboardData", {
    configurable: true,
    value: {
      getData: () => "",
      items: [
        {
          type: file.type,
          getAsFile: () => file,
        },
      ],
    },
  });
  input.dispatchEvent(pasteEvent);
}

describe("Feature: Markdownインライン編集の画像貼り付け非同期保護", () => {
  // Given: editToken=1 でインライン編集可能な Markdown プレビュー
  // When: 画像貼り付けの arrayBuffer() 解決前に editToken=2 の別文書へ切り替えてから解決する
  // Then: 切り替え先文書へ pasteImage コマンドを誤送信しない
  it("Scenario: 画像読み込み中に別文書へ切り替えた場合は pasteImage を送信しない", async () => {
    const fx = setupMarkdownFixture();
    try {
      const initial = fx.getState();
      fx.controller.prepareForPayload(initial, initial, false, false, 1, true);
      const input = document.querySelector<HTMLTextAreaElement>(".viewer-markdown-input")!;

      let resolveBuffer!: (buf: ArrayBuffer) => void;
      const pending = new Promise<ArrayBuffer>((resolve) => { resolveBuffer = resolve; });
      dispatchImagePaste(input, { type: "image/png", arrayBuffer: () => pending });

      const switched: ViewerRenderState = { ...initial, sourcePath: "C:\\work\\other.md" };
      fx.setState(switched);
      fx.controller.prepareForPayload(switched, initial, false, true, 2, true);

      resolveBuffer(new Uint8Array([1, 2, 3]).buffer);
      await Promise.resolve();
      await Promise.resolve();

      expect(fx.postToParent).not.toHaveBeenCalled();
    } finally {
      fx.cleanup();
    }
  });

  // Given: editToken=1 でインライン編集可能な Markdown プレビュー
  // When: 同一文書のまま画像貼り付けの arrayBuffer() が解決する
  // Then: 元の editToken=1 で pasteImage コマンドを送信する
  it("Scenario: 同一文書のまま画像読み込みが完了した場合は pasteImage を送信する", async () => {
    const fx = setupMarkdownFixture();
    try {
      const initial = fx.getState();
      fx.controller.prepareForPayload(initial, initial, false, false, 1, true);
      const input = document.querySelector<HTMLTextAreaElement>(".viewer-markdown-input")!;

      dispatchImagePaste(input, {
        type: "image/png",
        arrayBuffer: () => Promise.resolve(new Uint8Array([10, 20]).buffer),
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(fx.postToParent).toHaveBeenCalledWith({
        type: INLINE_PREVIEW_MESSAGES.MARKDOWN_COMMAND_MESSAGE,
        token: 1,
        command: {
          kind: "pasteImage",
          bytes: [10, 20],
          mimeType: "image/png",
        },
      });
    } finally {
      fx.cleanup();
    }
  });

  // Given: editToken=1 でインライン編集可能な Markdown プレビュー
  // When: 画像貼り付けの arrayBuffer() が失敗（reject）する
  // Then: 未処理 Rejection を起こさずエラーログ出力し、コマンドも送信しない
  it("Scenario: 画像読み込み失敗時は未処理 Rejection を起こさず安全に捕捉する", async () => {
    const fx = setupMarkdownFixture();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const initial = fx.getState();
      fx.controller.prepareForPayload(initial, initial, false, false, 1, true);
      const input = document.querySelector<HTMLTextAreaElement>(".viewer-markdown-input")!;

      const readError = new Error("disk read failed");
      dispatchImagePaste(input, {
        type: "image/png",
        arrayBuffer: () => Promise.reject(readError),
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(fx.postToParent).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith("貼り付け画像の読み込みに失敗しました", readError);
    } finally {
      errorSpy.mockRestore();
      fx.cleanup();
    }
  });

  // Given: インライン編集可能な Markdown プレビューで左ボタンドラッグを開始した
  // When: 1 フレーム内に mousemove を 5 回連続発火し、その後 requestAnimationFrame を 1 回進める
  // Then: SELECTION_CHANGE_MESSAGE はドラッグ開始時の 1 回 + rAF 後の 1 回だけに間引かれる
  it("Scenario: ドラッグ選択中の mousemove を requestAnimationFrame でスロットルする", async () => {
    const fx = setupMarkdownFixture();
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      const initial = fx.getState();
      fx.controller.prepareForPayload(initial, initial, false, false, 1, true);
      await fx.controller.render(initial.text, initial);
      Object.defineProperty(fx.content, "clientWidth", { configurable: true, value: 800 });
      Object.defineProperty(fx.content, "clientHeight", { configurable: true, value: 600 });
      fx.content.getBoundingClientRect = () => ({
        left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}),
      });

      fx.content.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: 10, clientY: 10, bubbles: true, cancelable: true }));
      const callsAfterDown = fx.postToParent.mock.calls.length;

      for (let i = 0; i < 5; i += 1) {
        window.dispatchEvent(new MouseEvent("mousemove", { clientX: 20 + i * 10, clientY: 10 }));
      }
      expect(rafQueue).toHaveLength(1);
      expect(fx.postToParent).toHaveBeenCalledTimes(callsAfterDown);

      rafQueue.shift()!(16);
      expect(fx.postToParent).toHaveBeenCalledTimes(callsAfterDown + 1);

      window.dispatchEvent(new MouseEvent("mouseup"));
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
      fx.cleanup();
    }
  });
});
