// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../api", () => ({
  loadSettings: vi.fn(async () => "{}"),
  updateSetting: vi.fn(async () => {}),
}));
import { applyUserSettingsToUi, bindUserSettingsToUi, type SettingsUiSyncPorts } from "./settings-sync";
import { resetUserSettings, setSetting } from "./settings";

beforeEach(() => {
  localStorage.clear();
  resetUserSettings();
});

describe("Feature: 設定初期化のUI同期", () => {
  // Feature: 設定初期化のUI同期
  // Scenario: resetUserSettings 後の applyUserSettingsToUi で Sidebar 表示設定・キャッシュ保存先・previewPlacement を含む全UIキャッシュが既定値へ同期される
  // Given: sidebarWidth・previewOpenPlacement・previewLastPlacement・previewRightRatio・previewVerticalRatio・previewCacheDirectory・フォント・Markdown設定を変更した状態
  // When: resetUserSettings() に続けて applyUserSettingsToUi(ports) を実行する
  // Then: setSidebarWidth(220) が syncSidebar より先に呼ばれ、previewPlacement="right"・比率0.5・previewCacheDirectory=null 等の既定値が全ポートへ反映される
  it("Scenario: syncs all user settings including sidebar, preview layout, and cache directory after reset", () => {
    setSetting("sidebarWidth", 360);
    setSetting("treeShowModified", true);
    setSetting("treeShowSize", true);
    setSetting("treeAutoFitWidth", true);
    setSetting("previewOpenPlacement", "bottom");
    setSetting("previewLastPlacement", "top");
    setSetting("previewRightRatio", 0.3);
    setSetting("previewVerticalRatio", 0.7);
    setSetting("previewCacheDirectory", "D:\\custom-cache");
    setSetting("fontSize", 20);
    setSetting("indentSize", 2);
    setSetting("markdownSoftBreaks", false);
    setSetting("markdownLineHeight", 1.9);
    setSetting("markdownHeadingUnderlines", true);

    resetUserSettings();

    const order: string[] = [];
    const ports: SettingsUiSyncPorts = {
      setSidebarWidth: vi.fn((width) => { order.push(`sidebarWidth:${width}`); }),
      restoreEditorFont: vi.fn(),
      setIndent: vi.fn(),
      setPreviewFontFamily: vi.fn(),
      setPreviewFontSize: vi.fn(),
      setMarkdownSoftBreaks: vi.fn(),
      setMarkdownLineHeight: vi.fn(),
      setMarkdownHeadingUnderlines: vi.fn(),
      setPreviewCacheDirectory: vi.fn(),
      syncSidebar: vi.fn(() => { order.push("syncSidebar"); }),
      setPreviewLayout: vi.fn(),
      updatePreviewVisibility: vi.fn(),
    };

    applyUserSettingsToUi(ports);

    expect(order).toEqual(["sidebarWidth:220", "syncSidebar"]);
    expect(ports.setIndent).toHaveBeenCalledWith(8);
    expect(ports.setMarkdownSoftBreaks).toHaveBeenCalledWith(true);
    expect(ports.setMarkdownLineHeight).toHaveBeenCalledWith(1.65);
    expect(ports.setMarkdownHeadingUnderlines).toHaveBeenCalledWith(false);
    expect(ports.setPreviewCacheDirectory).toHaveBeenCalledWith(null);
    expect(ports.setPreviewLayout).toHaveBeenCalledWith({
      placement: "right",
      rightRatio: 0.5,
      verticalRatio: 0.5,
    });
    expect(ports.updatePreviewVisibility).toHaveBeenCalledOnce();
  });

  // Feature: 設定変更の自動UI同期
  // Scenario: bindUserSettingsToUi接続後にsetSettingを行うと二重配線なしでUIポートが同期し解除後は呼ばれない
  // Given: bindUserSettingsToUi(ports) で購読を開始した状態
  // When: setSetting で markdownSoftBreaks・fontSize・previewCacheDirectory を変更し、解除後に再変更する
  // Then: 解除前は対応するポートが即座に呼ばれ、解除後は呼ばれない
  it("Scenario: reactively syncs UI ports via bindUserSettingsToUi and stops after unbind", () => {
    const ports: SettingsUiSyncPorts = {
      setSidebarWidth: vi.fn(),
      restoreEditorFont: vi.fn(),
      setIndent: vi.fn(),
      setPreviewFontFamily: vi.fn(),
      setPreviewFontSize: vi.fn(),
      setMarkdownSoftBreaks: vi.fn(),
      setMarkdownLineHeight: vi.fn(),
      setMarkdownHeadingUnderlines: vi.fn(),
      setMarkdownMathEnabled: vi.fn(),
      setMarkdownMathAiCopyRecoveryEnabled: vi.fn(),
      setEnabledStandardPreviews: vi.fn(),
      setPreviewCacheDirectory: vi.fn(),
      syncSidebar: vi.fn(),
      setPreviewLayout: vi.fn(),
      updatePreviewVisibility: vi.fn(),
    };

    const unbind = bindUserSettingsToUi(ports);
    setSetting("markdownSoftBreaks", false);
    setSetting("fontSize", 18);
    setSetting("previewCacheDirectory", "D:\\cache");
    setSetting("previewCacheDirectory", null);

    expect(ports.setMarkdownSoftBreaks).toHaveBeenCalledWith(false);
    expect(ports.restoreEditorFont).toHaveBeenCalledWith(expect.any(String), 18, "size");
    expect(ports.setPreviewCacheDirectory).toHaveBeenNthCalledWith(1, "D:\\cache");
    expect(ports.setPreviewCacheDirectory).toHaveBeenNthCalledWith(2, null);

    unbind();
    setSetting("indentSize", 2);
    expect(ports.setIndent).not.toHaveBeenCalled();
  });
});
