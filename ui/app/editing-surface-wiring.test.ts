import { describe, expect, it, vi } from "vitest";
import { createEditingSurfaceWiring } from "./editing-surface-wiring";

vi.mock("../settings/settings", () => ({
  getSetting: vi.fn((key: string) => (key === "fontFamily" ? "Consolas" : 14)),
  setSetting: vi.fn(),
}));

import { setSetting } from "../settings/settings";

describe("Feature: editing-surface-wiring", () => {
  // Feature: エディタ・ステータスバー配線ガード
  // Scenario: フォントプレビュー中の onFontChange で設定永続化やステータスバー更新を再帰発火しない
  // Given: EditingSurfaceWiring とモック editor / inlinePreview / editingStatusbar
  // When: statusbar.onPreviewFontFamily を呼び、内部から editor.onFontChange が同期的に通知される
  // Then: previewingEditorFont ガードにより setFont 通知が抑止され、setSetting は呼ばれない
  it("Scenario: フォントプレビュー中はonFontChangeの再帰反映を抑止する", () => {
    const setFontStatus = vi.fn();
    const setPreviewFontFamily = vi.fn();
    let triggerOnFontChange: ((f: string, s: number, c: "family" | "size" | "both") => void) | undefined;

    const wiring = createEditingSurfaceWiring({
      getDoc: () => ({ current: { dirty: false, readOnly: false } }) as never,
      getTabs: () => ({ state: { activeId: "t1" }, syncCursor: vi.fn() }) as never,
      getEditor: () => ({
        setFont: (family: string, size: number, changed: "family" | "size" | "both" = "both") => {
          triggerOnFontChange?.(family, size, changed);
        },
        setPrivacyMode: vi.fn(),
      }) as never,
      getInlinePreview: () => ({ setFontFamily: setPreviewFontFamily }) as never,
      getEditingStatusbar: () => ({ setFont: setFontStatus }) as never,
      getSidebar: () => undefined,
      getAddressbar: () => undefined,
      preview: { setPrivacyMode: vi.fn(), openPreview: vi.fn(), openViewer: vi.fn(), inlinePreviewPorts: {} } as never,
      registeredCommandPorts: {} as never,
      runBackground: vi.fn(),
      launchNewWindow: vi.fn(),
      scheduleImageCleanup: vi.fn(),
      onCurrentLineChange: vi.fn(),
    });
    triggerOnFontChange = wiring.hostPorts.editor.onFontChange;

    wiring.hostPorts.statusbar.onPreviewFontFamily?.("Meiryo");

    expect(setFontStatus).not.toHaveBeenCalled();
    expect(setSetting).not.toHaveBeenCalled();
    expect(setPreviewFontFamily).toHaveBeenCalledWith("Meiryo");
  });

  // Feature: プライバシーモードと文字コード再読込ガード
  // Scenario: プライバシーモード切替をエディタとプレビュー両方へ同期し、未保存確認キャンセル時は再読込しない
  // Given: 未保存変更のある文書と confirmReloadDiscardingEdits が false を返す配線
  // When: onPrivacyMode(true) と onReadEncoding("sjis") を呼ぶ
  // Then: editor/preview 両方の setPrivacyMode(true) が呼ばれ、reloadWithEncoding は呼ばれない
  it("Scenario: プライバシーモードを両方へ反映し未保存確認キャンセル時は再読込しない", async () => {
    const setEditorPrivacy = vi.fn();
    const setPreviewPrivacy = vi.fn();
    const reloadWithEncoding = vi.fn();

    const wiring = createEditingSurfaceWiring({
      getDoc: () => ({
        current: { dirty: true, readOnly: false },
        reloadWithEncoding,
      }) as never,
      getTabs: () => ({ state: { activeId: "t1" } }) as never,
      getEditor: () => ({ setPrivacyMode: setEditorPrivacy }) as never,
      getInlinePreview: () => ({}) as never,
      getEditingStatusbar: () => ({}) as never,
      getSidebar: () => undefined,
      getAddressbar: () => undefined,
      preview: { setPrivacyMode: setPreviewPrivacy, openPreview: vi.fn(), openViewer: vi.fn(), inlinePreviewPorts: {} } as never,
      registeredCommandPorts: {} as never,
      runBackground: vi.fn(),
      launchNewWindow: vi.fn(),
      scheduleImageCleanup: vi.fn(),
      onCurrentLineChange: vi.fn(),
      confirmReloadDiscardingEdits: vi.fn().mockResolvedValue(false),
    });

    wiring.hostPorts.statusbar.onPrivacyMode?.(true);
    expect(setEditorPrivacy).toHaveBeenCalledWith(true);
    expect(setPreviewPrivacy).toHaveBeenCalledWith(true);

    await expect(wiring.hostPorts.statusbar.onReadEncoding?.("sjis")).resolves.toBe(false);
    expect(reloadWithEncoding).not.toHaveBeenCalled();
  });
});
