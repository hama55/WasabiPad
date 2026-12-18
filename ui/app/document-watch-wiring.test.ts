// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createDocumentWatchWiring } from "./document-watch-wiring";

vi.mock("../settings/settings", () => ({
  getSetting: vi.fn(() => null),
}));

describe("Feature: document-watch-wiring", () => {
  // Feature: 保存時のCSV編集待機とタブ切替ガード
  // Scenario: CSV編集待機が失敗した場合や待機中にアクティブタブが切り替わった場合は保存を実行しない
  // Given: DocumentWatchWiring とモック inlinePreview.waitForCsvEdit
  // When: (1) waitForCsvEdit が reject する、(2) waitForCsvEdit 解決中に activeId が変化する
  // Then: どちらも false を返し doc.save() を実行しない
  it("Scenario: CSV編集待機失敗やタブ切替後は保存を中断する", async () => {
    let activeId = "tab-1";
    const waitForCsvEdit = vi.fn().mockRejectedValueOnce(new Error("csv busy"));
    const externalBannerEl = document.createElement("div");
    externalBannerEl.innerHTML = `
      <span id="external-message"></span>
      <button id="external-reload"></button>
      <button id="external-ignore"></button>
      <button id="external-review"></button>
    `;
    const wiring = createDocumentWatchWiring({
      externalBannerEl,
      loadingEl: document.createElement("div"),
      missingDocumentEl: document.createElement("div"),
      editor: { goTo: vi.fn(), focus: vi.fn() } as never,
      editingStatusbar: {} as never,
      inlinePreview: { waitForCsvEdit } as never,
      fileStatusbar: { setByteSize: vi.fn(), setModifiedAt: vi.fn() } as never,
      addressbar: {} as never,
      sidebar: {} as never,
      preview: { onDocumentChanged: vi.fn(), syncPreviewDocument: vi.fn() } as never,
      getTabs: () => ({ state: { activeId }, syncActive: vi.fn(), takeActiveFragment: vi.fn() }) as never,
      getCurrentLine: () => 1,
      setSidebar: vi.fn(),
      setLoading: vi.fn(),
      setTitle: vi.fn(),
      notify: vi.fn(),
      reportBackgroundError: vi.fn(),
    });
    const saveSpy = vi.spyOn(wiring.doc, "save").mockResolvedValue(true);

    await expect(wiring.saveCurrentDocument(false)).resolves.toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();

    waitForCsvEdit.mockImplementationOnce(async () => {
      activeId = "tab-2";
    });
    await expect(wiring.saveCurrentDocument(false)).resolves.toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();

    wiring.dispose();
  });
});
