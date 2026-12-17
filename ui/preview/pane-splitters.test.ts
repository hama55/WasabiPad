// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { bindPaneSplitters } from "./pane-splitters";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("Feature: ペインスプリッターのドラッグ調整", () => {
  // Feature: ペインスプリッターのドラッグ調整
  // Scenario: サイドバースプリッター操作でauto-fit解除と終了時設定保存を行う
  // Given: treeAutoFitWidth=true で bindPaneSplitters を接続したスプリッター要素
  // When: mousedown → mousemove(clientX=300) → mouseup を発火する
  // Then: disableTreeAutoFit・setSidebarWidth(300)・updateSidebarVisibility・saveSidebarWidth(300) が呼ばれる
  it("Scenario: disables auto-fit during sidebar drag and saves clamped width on stop", () => {
    const sidebarSplitter = document.createElement("div");
    const previewSplitter = document.createElement("div");
    const mainEl = document.createElement("div");
    const sidebarEl = document.createElement("div");
    const editorHost = document.createElement("div");
    document.body.append(sidebarSplitter, previewSplitter, mainEl, sidebarEl, editorHost);

    const disableTreeAutoFit = vi.fn();
    const setSidebarWidth = vi.fn((width: number) => { sidebarEl.style.width = `${width}px`; });
    const updateSidebarVisibility = vi.fn();
    const saveSidebarWidth = vi.fn();

    const dispose = bindPaneSplitters({
      sidebarSplitter,
      previewSplitter,
      mainEl,
      sidebarEl,
      editorHost,
      getTreeAutoFitWidth: () => true,
      disableTreeAutoFit,
      setSidebarWidth,
      updateSidebarVisibility,
      saveSidebarWidth,
      getPreviewLayoutState: () => ({ placement: "right", rightRatio: 0.5, verticalRatio: 0.5 }),
      setPreviewRatio: vi.fn(),
      savePreviewRatios: vi.fn(),
    });

    const down = new Event("pointerdown", { bubbles: true });
    Object.defineProperty(down, "button", { value: 0 });
    Object.defineProperty(down, "pointerId", { value: 1 });
    sidebarSplitter.dispatchEvent(down);
    const move = new Event("pointermove");
    Object.defineProperty(move, "clientX", { value: 300 });
    Object.defineProperty(move, "pointerId", { value: 1 });
    window.dispatchEvent(move);
    const up = new Event("pointerup");
    Object.defineProperty(up, "pointerId", { value: 1 });
    window.dispatchEvent(up);

    expect(disableTreeAutoFit).toHaveBeenCalledOnce();
    expect(setSidebarWidth).toHaveBeenCalledWith(300);
    expect(updateSidebarVisibility).toHaveBeenCalledOnce();
    expect(saveSidebarWidth).toHaveBeenCalledWith(300);

    dispose();
  });
});
