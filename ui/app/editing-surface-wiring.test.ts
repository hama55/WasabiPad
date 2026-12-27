import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEditingSurfaceWiring } from "./editing-surface-wiring";

vi.mock("../settings/settings", () => ({
  getSetting: vi.fn((key: string) => (key === "fontFamily" ? "Consolas" : 14)),
  setSetting: vi.fn(),
}));

vi.mock("../api", async () => {
  const actual = await vi.importActual<typeof import("../api")>("../api");
  return {
    ...actual,
    openExternalUrl: vi.fn(async () => {}),
  };
});

vi.mock("../shared/dialogs", () => ({
  showError: vi.fn(async () => {}),
}));

import * as api from "../api";
import { setSetting } from "../settings/settings";
import { showError } from "../shared/dialogs";

describe("Feature: editing-surface-wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Feature: エディタ・ステータスバー配線ガード
  // Scenario: 起動直後の restoreEditorFont でエディタ・ステータスバー・プレビューへフォントを復元し、設定を再保存しない
  // Given: createEditingSurfaceWiring を生成した直後の状態
  // When: restoreEditorFont("Meiryo", 18, "both") を呼ぶ
  // Then: editor.setFont・statusbar.setFont・inlinePreview.setFontFamily が呼ばれ、setSetting は呼ばれない
  it("Scenario: 起動直後のrestoreEditorFontでフォントを復元し設定を再保存しない", () => {
    const setFontStatus = vi.fn();
    const setPreviewFontFamily = vi.fn();
    const setEditorFont = vi.fn();
    let triggerOnFontChange: ((f: string, s: number, c: "family" | "size" | "both") => void) | undefined;

    const wiring = createEditingSurfaceWiring({
      getDoc: () => ({ current: { dirty: false, readOnly: false } }) as never,
      getTabs: () => ({ state: { activeId: "t1" }, syncCursor: vi.fn() }) as never,
      getEditor: () => ({
        setFont: (family: string, size: number, changed: "family" | "size" | "both" = "both") => {
          setEditorFont(family, size, changed);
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

    wiring.restoreEditorFont("Meiryo", 18, "both");

    expect(setEditorFont).toHaveBeenCalledWith("Meiryo", 18, "both");
    expect(setFontStatus).toHaveBeenCalledWith("Meiryo", 18);
    expect(setPreviewFontFamily).toHaveBeenCalledWith("Meiryo");
    expect(setSetting).not.toHaveBeenCalled();
  });

  // Feature: エディタ・ステータスバー配線ガード
  // Scenario: ユーザー操作によるフォント・フォントサイズ変更を設定へ保存し再帰反映を抑止する
  // Given: setSetting 呼び出し時に restoreEditorFont を同期的に呼び返す設定同期リスナがある
  // When: statusbar.onFontFamily("BIZ UDGothic") と statusbar.onFontSize(20) を呼ぶ
  // Then: setSetting("fontFamily", "BIZ UDGothic") と setSetting("fontSize", 20) が保存され、editor.setFont は各1回のみ呼ばれる
  it("Scenario: ユーザー操作によるフォント変更を設定へ保存し再帰反映を抑止する", () => {
    const setFontStatus = vi.fn();
    const setPreviewFontFamily = vi.fn();
    const setEditorFont = vi.fn();
    let triggerOnFontChange: ((f: string, s: number, c: "family" | "size" | "both") => void) | undefined;

    const wiring = createEditingSurfaceWiring({
      getDoc: () => ({ current: { dirty: false, readOnly: false } }) as never,
      getTabs: () => ({ state: { activeId: "t1" }, syncCursor: vi.fn() }) as never,
      getEditor: () => ({
        setFont: (family: string, size: number, changed: "family" | "size" | "both" = "both") => {
          setEditorFont(family, size, changed);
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

    vi.mocked(setSetting).mockImplementation((key, value) => {
      if (key === "fontFamily") wiring.restoreEditorFont(value as string, 14, "family");
      if (key === "fontSize") wiring.restoreEditorFont("Consolas", value as number, "size");
    });

    wiring.hostPorts.statusbar.onFontFamily?.("BIZ UDGothic");
    wiring.hostPorts.statusbar.onFontSize?.(20);

    expect(setSetting).toHaveBeenCalledWith("fontFamily", "BIZ UDGothic");
    expect(setSetting).toHaveBeenCalledWith("fontSize", 20);
    expect(setEditorFont).toHaveBeenCalledTimes(2);
    expect(setFontStatus).toHaveBeenCalledWith("BIZ UDGothic", 14);
    expect(setFontStatus).toHaveBeenCalledWith("Consolas", 20);
    expect(setPreviewFontFamily).toHaveBeenCalledWith("BIZ UDGothic");
  });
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
  // Scenario: プライバシーモード切替をエディタ・プレビュー・タブ状態へ同期し、未保存確認キャンセル時は再読込しない
  // Given: 未保存変更のある文書と confirmReloadDiscardingEdits が false を返す配線
  // When: onPrivacyMode(true) と onReadEncoding("sjis") を呼ぶ
  // Then: editor/preview の setPrivacyMode(true) と tabs.syncPrivacyMode(true) が呼ばれ、reloadWithEncoding は呼ばれない
  it("Scenario: プライバシーモードを両方へ反映し未保存確認キャンセル時は再読込しない", async () => {
    const setEditorPrivacy = vi.fn();
    const setPreviewPrivacy = vi.fn();
    const syncPrivacyMode = vi.fn();
    const reloadWithEncoding = vi.fn();

    const wiring = createEditingSurfaceWiring({
      getDoc: () => ({
        current: { dirty: true, readOnly: false },
        reloadWithEncoding,
      }) as never,
      getTabs: () => ({ state: { activeId: "t1" }, syncPrivacyMode }) as never,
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
    expect(syncPrivacyMode).toHaveBeenCalledWith(true);

    await expect(wiring.hostPorts.statusbar.onReadEncoding?.("sjis")).resolves.toBe(false);
    expect(reloadWithEncoding).not.toHaveBeenCalled();
  });

  // Feature: エディタ・ステータスバー配線ガード
  // Scenario: editorPorts.openExternalUrl が api.openExternalUrl に委譲し、onError が showError に接続される
  // Given: api.openExternalUrl と dialogs.showError をモックした EditingSurfaceWiring
  // When: hostPorts.editor.openExternalUrl("https://example.com") と hostPorts.editor.onError("既定のブラウザで開けませんでした", err) を呼ぶ
  // Then: api.openExternalUrl("https://example.com") と showError("既定のブラウザで開けませんでした", err) が呼ばれる
  it("Scenario: editorPorts.openExternalUrlがapi.openExternalUrlへ委譲しonErrorがshowErrorへ接続される", async () => {
    const wiring = createEditingSurfaceWiring({
      getDoc: () => ({ current: { dirty: false, readOnly: false } }) as never,
      getTabs: () => ({ state: { activeId: "t1" } }) as never,
      getEditor: () => ({}) as never,
      getInlinePreview: () => ({}) as never,
      getEditingStatusbar: () => ({}) as never,
      getSidebar: () => undefined,
      getAddressbar: () => undefined,
      preview: { setPrivacyMode: vi.fn(), openPreview: vi.fn(), openViewer: vi.fn(), inlinePreviewPorts: {} } as never,
      registeredCommandPorts: {} as never,
      runBackground: vi.fn(),
      launchNewWindow: vi.fn(),
      scheduleImageCleanup: vi.fn(),
      onCurrentLineChange: vi.fn(),
    });

    await wiring.hostPorts.editor.openExternalUrl?.("https://example.com");
    expect(api.openExternalUrl).toHaveBeenCalledWith("https://example.com");

    const err = new Error("open failed");
    await wiring.hostPorts.editor.onError("既定のブラウザで開けませんでした", err);
    expect(showError).toHaveBeenCalledWith("既定のブラウザで開けませんでした", err);
  });
});
