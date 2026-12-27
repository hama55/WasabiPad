import { describe, expect, it, vi } from "vitest";
import { createEditorFindController, type EditorFindContext } from "./editor-find-controller";
import { EditorMutationController } from "./editor-mutation";
import { fakeDocument } from "./fake-document";
import { LineCache } from "./line-cache";
import { Selection } from "./selection";

function setupFindController(overrides: Partial<EditorFindContext> = {}) {
  const fake = fakeDocument("alpha\nbeta\n");
  const sel = new Selection();
  const lineCache = new LineCache(fake.client);
  let generation = 1;
  let busy = false;
  let findGen = 0;
  let docFindSeq = 0;
  let activeDocFindId = 0;
  let lastFindMatch: ReturnType<EditorFindContext["getLastFindMatch"]> = null;

  const applyResult = vi.fn();
  const ensureVisible = vi.fn();
  const render = vi.fn();
  const notifyCursor = vi.fn();
  const onError = vi.fn(async () => {});
  const confirmMessage = vi.fn(async () => true);

  const mutation = new EditorMutationController({
    doc: fake.client,
    selection: sel,
    lineCache,
    lineCount: () => 2,
    getGeneration: () => generation,
    isReadOnly: () => false,
    isMarkdown: () => false,
    applyResult,
    renderAfterEdit: async () => {},
  });

  const ctx: EditorFindContext = {
    doc: fake.client,
    sel,
    lineCache,
    findBar: { setProgress: vi.fn() } as unknown as EditorFindContext["findBar"],
    findResults: {
      refresh: vi.fn(),
      currentQuery: null,
      selectedMatches: () => [],
      clearSelection: vi.fn(),
    } as unknown as EditorFindContext["findResults"],
    mutation,
    getLineCount: () => 2,
    getDocumentGeneration: () => generation,
    isReadOnly: () => false,
    isHuge: () => false,
    isBusy: () => busy,
    setBusy: (value) => { busy = value; },
    getFindGen: () => findGen,
    nextFindGen: () => ++findGen,
    getLastFindMatch: () => lastFindMatch,
    setLastFindMatch: (match) => { lastFindMatch = match; },
    nextDocFindSeq: () => ++docFindSeq,
    getActiveDocFindId: () => activeDocFindId,
    setActiveDocFindId: (id) => { activeDocFindId = id; },
    cancelActiveDocFind: vi.fn(),
    setFindHighlightQuery: vi.fn(),
    hasPanelSelection: () => false,
    getReplacementSelection: () => null,
    applyResult,
    selectAndCenter: vi.fn(),
    ensureVisible,
    render,
    notifyCursor,
    onError,
    confirmMessage,
    ...overrides,
  };

  return {
    controller: createEditorFindController(ctx),
    ctx,
    doc: fake.client,
    confirmMessage,
    applyResult,
    bumpGeneration: () => { generation += 1; },
  };
}

describe("Feature: EditorFindController doReplaceAll 確認ダイアログ (H-8)", () => {
  // Scenario: 5,000 件超のすべて置換で非同期 confirmMessage を呼び、続行で最後まで置換する
  // Given: replaceAllChunk が 1 回目に 5,000 件・未完了、2 回目に 7,500 件・完了を返す
  // When: doReplaceAll を実行し confirmMessage が true を返す
  // Then: window.confirm を使わず confirmMessage が呼ばれ、7,500 件置換完了する
  it("Scenario: 5,000件超で confirmMessage を呼び、続行を選ぶと最後まで置換を完了する", async () => {
    const { controller, doc, confirmMessage, applyResult } = setupFindController();
    doc.replaceAllChunk = vi.fn()
      .mockResolvedValueOnce({ done: false, count: 5_000, caret: { line: 0, col: 0 }, line_count: 2 })
      .mockResolvedValueOnce({ done: true, count: 7_500, caret: { line: 1, col: 0 }, line_count: 2 });
    doc.replaceAllCancel = vi.fn();

    const count = await controller.doReplaceAll("a", "b", false);

    expect(confirmMessage).toHaveBeenCalledTimes(1);
    expect(confirmMessage).toHaveBeenCalledWith(
      "すべて置換",
      "既に5000件置換しています。続行しますか？",
      "続行",
      "中止",
    );
    expect(doc.replaceAllCancel).not.toHaveBeenCalled();
    expect(applyResult).toHaveBeenCalledWith({ caret: { line: 1, col: 0 }, line_count: 2 }, 0);
    expect(count).toBe(7_500);
  });

  // Scenario: 5,000 件超の確認で中止を選ぶと replaceAllCancel を呼んで打ち切る
  // Given: replaceAllChunk が 5,000 件・未完了を返し、confirmMessage が false を返す
  // When: doReplaceAll を実行する
  // Then: replaceAllCancel が呼ばれ、それまでの 5,000 件で終了する
  it("Scenario: 5,000件超の確認で中止を選ぶと replaceAllCancel で打ち切る", async () => {
    const { controller, doc, confirmMessage, applyResult } = setupFindController();
    confirmMessage.mockResolvedValueOnce(false);
    doc.replaceAllChunk = vi.fn()
      .mockResolvedValueOnce({ done: false, count: 5_000, caret: { line: 0, col: 0 }, line_count: 2 });
    doc.replaceAllCancel = vi.fn(async () => ({ caret: { line: 0, col: 5 }, line_count: 2 }));

    const count = await controller.doReplaceAll("a", "b", false);

    expect(confirmMessage).toHaveBeenCalledTimes(1);
    expect(doc.replaceAllCancel).toHaveBeenCalledTimes(1);
    expect(applyResult).toHaveBeenCalledWith({ caret: { line: 0, col: 5 }, line_count: 2 }, 0);
    expect(count).toBe(5_000);
  });

  // Scenario: confirmMessage 待機中に文書世代が変わったら結果を適用せず中断する
  // Given: confirmMessage が保留中で、その間に文書が切り替わる
  // When: confirmMessage が後から解決される
  // Then: replaceAllCancel も applyResult も呼ばれず 0 を返す
  it("Scenario: confirmMessage 待機中に文書世代が変わったら適用せず 0 を返す", async () => {
    let resolveConfirm!: (value: boolean) => void;
    const confirmMessage = vi.fn(() => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }));
    const { controller, doc, applyResult, bumpGeneration } = setupFindController({ confirmMessage });
    doc.replaceAllChunk = vi.fn()
      .mockResolvedValueOnce({ done: false, count: 5_000, caret: { line: 0, col: 0 }, line_count: 2 });
    doc.replaceAllCancel = vi.fn();

    const pending = controller.doReplaceAll("a", "b", false);
    await vi.waitFor(() => expect(confirmMessage).toHaveBeenCalledTimes(1));
    bumpGeneration();
    resolveConfirm(false);
    const count = await pending;

    expect(count).toBe(0);
    expect(doc.replaceAllCancel).not.toHaveBeenCalled();
    expect(applyResult).not.toHaveBeenCalled();
  });
});
