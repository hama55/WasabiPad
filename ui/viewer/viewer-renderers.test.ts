import { describe, expect, it, vi } from "vitest";
import { ViewerSessionManager, type ViewerRenderState, type ViewerSessionHost } from "./viewer-controller";
import { createViewerRendererRegistry } from "./viewer-renderers";

function makeState(overrides: Partial<ViewerRenderState> = {}): ViewerRenderState {
  return {
    format: "markdown",
    text: "# hello",
    selection: null,
    sourcePath: "C:\\work\\a.md",
    effectiveExtension: null,
    archivePath: null,
    archiveEntry: null,
    externalOutputPath: null,
    windowTitle: null,
    commandOutput: null,
    dynamicHtml: false,
    ...overrides,
  };
}

describe("Feature: viewer-renderers", () => {
  // Feature: ビューア描画ディスパッチ
  // Scenario: commandOutput(loading/error) -> externalOutputPath -> format別レンダラの優先順で描画し、旧videoセッションを即時破棄する
  // Given: 各レンダラとモックセッションを持つ ViewerRendererRegistry
  // When: commandOutput(loading/error)、externalOutputPath、markdown の各状態で renderState を呼ぶ
  // Then: 優先順に従って対応レンダラだけが呼ばれ、直前の video セッションが dispose される
  it("Scenario: 優先順に従ってレンダラを振り分け旧videoセッションを即時破棄する", async () => {
    const sessions = new ViewerSessionManager();
    const videoDispose = vi.fn();
    sessions.commit({ id: "video", dispose: videoDispose });

    const renderMarkdown = vi.fn().mockResolvedValue(true);
    const renderExternalOutput = vi.fn().mockResolvedValue(true);
    const renderCommandOutputLoading = vi.fn().mockReturnValue(true);
    const renderCommandOutputError = vi.fn().mockReturnValue(true);
    const sessionHost = {} as ViewerSessionHost;

    const registry = createViewerRendererRegistry({
      sessionHost,
      sessions,
      isDisposed: () => false,
      renderCsv: vi.fn().mockResolvedValue(true),
      renderMarkdown,
      renderImage: vi.fn().mockResolvedValue(true),
      renderPdf: vi.fn().mockResolvedValue(true),
      renderHtml: vi.fn().mockResolvedValue(true),
      renderExternalOutput,
      showContextMenu: vi.fn(),
      renderCommandOutputLoading,
      renderCommandOutputError,
    });

    await expect(
      registry.renderState(makeState({ commandOutput: { status: "loading", command_label: "Run" } }), 1),
    ).resolves.toBe(true);
    expect(videoDispose).toHaveBeenCalledOnce();
    expect(renderCommandOutputLoading).toHaveBeenCalledWith(sessionHost, "Run");
    expect(renderMarkdown).not.toHaveBeenCalled();

    const errorOutput = { status: "error" as const, command_label: "Run", message: "boom", stderr: null, stdout: null };
    await expect(registry.renderState(makeState({ commandOutput: errorOutput }), 1)).resolves.toBe(true);
    expect(renderCommandOutputError).toHaveBeenCalledWith(sessionHost, errorOutput);

    await expect(
      registry.renderState(makeState({ externalOutputPath: "C:\\tmp\\out.html" }), 1, true),
    ).resolves.toBe(true);
    expect(renderExternalOutput).toHaveBeenCalledWith(expect.objectContaining({ externalOutputPath: "C:\\tmp\\out.html" }), true);

    await expect(registry.renderState(makeState({ format: "markdown", text: "# hi" }), 1)).resolves.toBe(true);
    expect(renderMarkdown).toHaveBeenCalledWith("# hi", expect.objectContaining({ format: "markdown" }));
  });

  // Feature: 破棄済みビューアの描画ガード
  // Scenario: isDisposed() が true の場合は何も描画せず false を返す
  // Given: 破棄済み状態の ViewerRendererRegistry
  // When: renderState を呼ぶ
  // Then: false を返しレンダラを一切呼ばない
  it("Scenario: 破棄済みなら描画せず false を返す", async () => {
    const renderMarkdown = vi.fn().mockResolvedValue(true);
    const registry = createViewerRendererRegistry({
      sessionHost: {} as ViewerSessionHost,
      sessions: new ViewerSessionManager(),
      isDisposed: () => true,
      renderCsv: vi.fn(),
      renderMarkdown,
      renderImage: vi.fn(),
      renderPdf: vi.fn(),
      renderHtml: vi.fn(),
      renderExternalOutput: vi.fn(),
      showContextMenu: vi.fn(),
    });

    await expect(registry.renderState(makeState(), 1)).resolves.toBe(false);
    expect(renderMarkdown).not.toHaveBeenCalled();
  });
});
