// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { bindPreviewTogglePeek } from "./preview-toggle-peek";

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("Feature: プレビュー開閉ボタンの近接Peek表示", () => {
  // Feature: プレビュー開閉ボタンの近接Peek表示
  // Scenario: 境界近接でpeek付与・離脱遅延で解除・disposeでタイマーとリスナを停止する
  // Given: mainEl・editorHost・previewToggle・previewOpenButtons に bindPreviewTogglePeek を接続した状態
  // When: 境界近接 pointermove → pointerleave → 遅延経過、さらに dispose 後の pointermove を行う
  // Then: 近接で preview-toggle-peek が付与され、遅延後に解除され、dispose 後は反応しない
  it("Scenario: toggles peek class on boundary proximity and cleans up on dispose", () => {
    vi.useFakeTimers();
    const mainEl = document.createElement("div");
    const editorHost = document.createElement("div");
    const previewToggle = document.createElement("button");
    mainEl.append(editorHost, previewToggle);
    document.body.append(mainEl);

    vi.spyOn(editorHost, "getBoundingClientRect").mockReturnValue({
      right: 500, left: 0, top: 0, bottom: 400, width: 500, height: 400, x: 0, y: 0, toJSON: () => ({}),
    });

    const dispose = bindPreviewTogglePeek({
      mainEl,
      editorHost,
      previewToggle,
      previewOpenButtons: [previewToggle],
      hideDelayMs: 200,
    });

    const moveNear = new Event("pointermove") as PointerEvent;
    Object.defineProperty(moveNear, "clientX", { value: 498 });
    mainEl.dispatchEvent(moveNear);
    expect(mainEl.classList.contains("preview-toggle-peek")).toBe(true);

    mainEl.dispatchEvent(new Event("pointerleave"));
    expect(mainEl.classList.contains("preview-toggle-peek")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(mainEl.classList.contains("preview-toggle-peek")).toBe(false);

    dispose();
    mainEl.dispatchEvent(moveNear);
    expect(mainEl.classList.contains("preview-toggle-peek")).toBe(false);
  });
});
