import { describe, expect, it, vi } from "vitest";

const { openDiagramEditorMock } = vi.hoisted(() => ({
  openDiagramEditorMock: vi.fn(),
}));

vi.mock("./diagram-dialog", () => ({
  openDiagramEditor: openDiagramEditorMock,
  imageDimensions: vi.fn(async () => ({ width: 200, height: 100 })),
}));

vi.mock("../settings/settings", () => ({
  getSetting: vi.fn((key: string) => {
    if (key === "pastedImageWidthEnabled") return true;
    if (key === "pastedImageWidth") return 600;
    return false;
  }),
}));

import { runEditorDiagramEdit, type DiagramAssetSession, type EditorDiagramHost } from "./editor-diagram";

function createSession(overrides: Partial<DiagramAssetSession> = {}): DiagramAssetSession {
  return {
    assetPrefix: "doc.assets",
    isCurrent: () => true,
    readImage: vi.fn(async () => new ArrayBuffer(0)),
    saveImage: vi.fn(async () => "doc.assets/diagram.svg"),
    applyEdit: vi.fn(async () => ({
      line_count: 2,
      dirty: true,
      caret: { line: 1, col: 0 },
    })),
    finish: vi.fn(async () => {}),
    ...overrides,
  };
}

function createHost(
  session: DiagramAssetSession | null,
  overrides: Partial<EditorDiagramHost> = {},
): EditorDiagramHost {
  return {
    prepareDiagram: vi.fn(async () => session),
    getVersion: () => ({ generation: 1, revision: 1 }),
    isDocumentValid: () => true,
    isGenerationCurrent: () => true,
    getCaret: () => ({ line: 0, col: 0 }),
    readFullText: vi.fn(async () => "hello"),
    applyDiagramEdit: vi.fn(),
    renderAfterEdit: vi.fn(async () => {}),
    maybeAutoOpenMarkdownPreview: vi.fn(async () => {}),
    reportActionError: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("Feature: エディタの図編集フロー", () => {
  // Feature: エディタの図編集フロー
  // Scenario: 新規図を保存するとSVGを書き出して文書へimgタグを挿入する
  //   Given 編集可能な文書と有効な図セッションがある
  //   When カーソル位置で図編集を実行し保存する
  //   Then SVGが保存され、文書編集・再描画・Markdownプレビュー自動オープン・セッション終了が実行される
  it("Scenario: 新規図を保存するとSVGを書き出して文書へimgタグを挿入する", async () => {
    const session = createSession();
    const host = createHost(session);
    openDiagramEditorMock.mockImplementationOnce(async ({ save }) => {
      await save({ width: 400, height: 300, elements: [] }, new Map());
    });

    await runEditorDiagramEdit({ line: 0, col: 5 }, host);

    expect(session.saveImage).toHaveBeenCalledWith(expect.any(ArrayBuffer), "image/svg+xml", false);
    expect(session.applyEdit).toHaveBeenCalledTimes(1);
    const applyArgs = (session.applyEdit as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(applyArgs[3]).toContain('<img src="doc.assets/diagram.svg"');
    expect(applyArgs[3]).toContain('width="400"');
    expect(host.applyDiagramEdit).toHaveBeenCalledTimes(1);
    expect(host.renderAfterEdit).toHaveBeenCalledTimes(1);
    expect(host.maybeAutoOpenMarkdownPreview).toHaveBeenCalledTimes(1);
    expect(session.finish).toHaveBeenCalledTimes(1);
  });

  // Feature: エディタの図編集フロー
  // Scenario: 保存時に文書が変更されていた場合は上書きせずエラーを投げる
  //   Given 図編集ダイアログを開いている間に文書のリビジョンが進んでいる
  //   When 図を保存する
  //   Then 文書変更エラーが送出され、applyEdit は呼ばれない
  it("Scenario: 保存時に文書が変更されていた場合は上書きせずエラーを投げる", async () => {
    let valid = true;
    const session = createSession();
    const host = createHost(session, {
      isDocumentValid: () => valid,
    });
    openDiagramEditorMock.mockImplementationOnce(async ({ save }) => {
      valid = false;
      await save({ width: 400, height: 300, elements: [] }, new Map());
    });

    await expect(runEditorDiagramEdit({ line: 0, col: 0 }, host)).rejects.toThrow(
      "元の文書が変更されました",
    );
    expect(session.applyEdit).not.toHaveBeenCalled();
  });
});
