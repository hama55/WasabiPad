// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createPaneLayoutController } from "./pane-layout-controller";
import type { PreviewLayoutState } from "./preview-controller";

function setupPaneLayout(initial: {
  mainWidth?: number;
  sidebarAvailable?: boolean;
  sidebarCollapsed?: boolean;
  fullscreen?: boolean;
} = {}) {
  let mainWidth = initial.mainWidth ?? 1200;
  let sidebarAvailable = initial.sidebarAvailable ?? true;
  let sidebarCollapsed = initial.sidebarCollapsed ?? false;
  let previewState: PreviewLayoutState = {
    available: true,
    collapsed: false,
    fullscreen: initial.fullscreen ?? true,
    privacyMode: false,
    placement: "right",
    rightRatio: 0.5,
    verticalRatio: 0.5,
  };
  const mainEl = document.createElement("div");
  mainEl.getBoundingClientRect = () => ({ width: mainWidth, height: 800, top: 0, left: 0, right: mainWidth, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
  const sidebarEl = document.createElement("div");
  sidebarEl.style.width = "240px";
  sidebarEl.getBoundingClientRect = () => ({ width: 240, height: 800, top: 0, left: 0, right: 240, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
  const editorHost = document.createElement("div");
  editorHost.getBoundingClientRect = () => ({ width: 400, height: 800, top: 0, left: 244, right: 644, bottom: 800, x: 244, y: 0, toJSON: () => ({}) });
  const setInlinePreviewFullscreen = vi.fn();

  const controller = createPaneLayoutController({
    mainEl,
    sidebarEl,
    splitterEl: document.createElement("div"),
    sidebarToggleButton: document.createElement("button"),
    previewEl: document.createElement("div"),
    previewSplitterEl: document.createElement("div"),
    editorHost,
    previewOpenButtons: [],
    getSidebarAvailable: () => sidebarAvailable,
    getSidebarCollapsed: () => sidebarCollapsed,
    setSidebarCollapsed: (collapsed) => { sidebarCollapsed = collapsed; },
    getPreviewLayoutState: () => previewState,
    getTreeAutoFitWidth: () => false,
    getDefaultSidebarWidthSetting: () => 240,
    requestLayoutRefresh: vi.fn(),
    fitSidebarWidth: vi.fn(),
    setInlinePreviewVisibility: vi.fn(),
    setInlinePreviewFullscreen,
    focusInlinePreviewCloseButton: vi.fn(),
  });

  return {
    controller,
    setInlinePreviewFullscreen,
    getSidebarCollapsed: () => sidebarCollapsed,
    setMainWidth: (w: number) => { mainWidth = w; },
    setPreviewState: (patch: Partial<PreviewLayoutState>) => { previewState = { ...previewState, ...patch }; },
    setSidebarAvailable: (v: boolean) => { sidebarAvailable = v; },
  };
}

describe("Feature: プレビュー全画面時のさらに拡大とファイルツリー自動復元", () => {
  // Scenario: さらに拡大で閉じたファイルツリーを全画面終了時に復元する
  // Given: sidebarAvailable=true, previewFullscreen=true, 十分な画面幅
  // When: applyPaneVisibility -> expandPreviewFromFullscreen -> restoreSidebarAfterFullscreen を実行する
  // Then: 拡大前は canExpand=true、拡大中は sidebarCollapsed=true かつ canExpand=false、終了後に自動復元される
  it("Scenario: さらに拡大で一時閉鎖したファイルツリーを全画面終了時に復元する", () => {
    const fx = setupPaneLayout({ mainWidth: 1200, sidebarAvailable: true, sidebarCollapsed: false, fullscreen: true });
    fx.controller.applyPaneVisibility(1200);
    expect(fx.setInlinePreviewFullscreen).toHaveBeenLastCalledWith(true, true);

    fx.controller.expandPreviewFromFullscreen();
    expect(fx.getSidebarCollapsed()).toBe(true);
    expect(fx.setInlinePreviewFullscreen).toHaveBeenLastCalledWith(true, false);

    fx.setPreviewState({ fullscreen: false });
    fx.controller.restoreSidebarAfterFullscreen();
    expect(fx.getSidebarCollapsed()).toBe(false);
    expect(fx.setInlinePreviewFullscreen).toHaveBeenLastCalledWith(false, false);
  });

  // Scenario: 事前に手動で閉じていたファイルツリーは全画面終了時に戻さない
  // Given: sidebarCollapsed=true（手動閉鎖）のまま全画面表示中
  // When: restoreSidebarAfterFullscreen を呼ぶ
  // Then: sidebarCollapsed は true のまま維持される
  it("Scenario: 手動で閉じていたファイルツリーは全画面終了時に戻さない", () => {
    const fx = setupPaneLayout({ sidebarCollapsed: true, fullscreen: true });
    fx.controller.applyPaneVisibility(1200);
    expect(fx.setInlinePreviewFullscreen).toHaveBeenLastCalledWith(true, false);

    fx.setPreviewState({ fullscreen: false });
    fx.controller.restoreSidebarAfterFullscreen();
    expect(fx.getSidebarCollapsed()).toBe(true);
  });

  // Scenario: 拡大後に手動で開閉した場合は手動操作を優先し自動復元しない
  // Given: さらに拡大で閉じた状態
  // When: toggleSidebarCollapsed で手動再表示したのち再度手動閉鎖し、全画面終了する
  // Then: restoreSidebarAfterFullscreen 後も閉じたまま維持される
  it("Scenario: 拡大後の手動開閉を優先して自動復元フラグを解除する", () => {
    const fx = setupPaneLayout({ fullscreen: true });
    fx.controller.expandPreviewFromFullscreen();
    expect(fx.getSidebarCollapsed()).toBe(true);

    fx.controller.toggleSidebarCollapsed();
    expect(fx.getSidebarCollapsed()).toBe(false);
    fx.controller.toggleSidebarCollapsed();
    expect(fx.getSidebarCollapsed()).toBe(true);

    fx.setPreviewState({ fullscreen: false });
    fx.controller.restoreSidebarAfterFullscreen();
    expect(fx.getSidebarCollapsed()).toBe(true);
  });

  // Scenario: 狭いウィンドウでサイドバーが自動退避中ならさらに拡大は無視する
  // Given: mainWidth が狭く sidebarShown=false の全画面表示
  // When: applyPaneVisibility と expandPreviewFromFullscreen を呼ぶ
  // Then: canExpand=false で通知され、sidebarCollapsed は変更されない
  it("Scenario: 狭幅でサイドバー非表示中はcanExpand=falseかつ拡大操作を無視する", () => {
    const fx = setupPaneLayout({ mainWidth: 360, sidebarAvailable: true, sidebarCollapsed: false, fullscreen: true });
    fx.controller.applyPaneVisibility(360);
    expect(fx.setInlinePreviewFullscreen).toHaveBeenLastCalledWith(true, false);

    fx.controller.expandPreviewFromFullscreen();
    expect(fx.getSidebarCollapsed()).toBe(false);
  });
});
