import { isPreviewTogglePeekPoint, PREVIEW_TOGGLE_DEFAULT_WIDTH } from "./pane-toggle";

export interface PreviewTogglePeekPorts {
  mainEl: HTMLElement;
  editorHost: HTMLElement;
  previewToggle: HTMLElement;
  previewOpenButtons: readonly HTMLButtonElement[];
  hideDelayMs?: number;
}

/**
 * プレビュー切替ボタンを本文上へ常駐させず、境界近接・ホバー・フォーカス時だけ表示する。
 */
export function bindPreviewTogglePeek(ports: PreviewTogglePeekPorts): () => void {
  const { mainEl, editorHost, previewToggle, previewOpenButtons, hideDelayMs = 450 } = ports;
  let previewToggleHovered = false;
  let previewTogglePeekTimer: number | undefined;

  const showPreviewTogglePeek = () => {
    window.clearTimeout(previewTogglePeekTimer);
    previewTogglePeekTimer = undefined;
    mainEl.classList.add("preview-toggle-peek");
  };

  const hidePreviewTogglePeekLater = () => {
    window.clearTimeout(previewTogglePeekTimer);
    previewTogglePeekTimer = window.setTimeout(() => {
      previewTogglePeekTimer = undefined;
      if (!previewToggleHovered && !previewOpenButtons.includes(document.activeElement as HTMLButtonElement)) {
        mainEl.classList.remove("preview-toggle-peek");
      }
    }, hideDelayMs);
  };

  const pointerNearPreviewBoundary = (clientX: number): boolean => {
    const boundary = editorHost.getBoundingClientRect().right;
    return isPreviewTogglePeekPoint(
      clientX,
      boundary,
      previewToggle.offsetWidth || PREVIEW_TOGGLE_DEFAULT_WIDTH,
    );
  };

  const onPointerMove = (event: PointerEvent) => {
    if (pointerNearPreviewBoundary(event.clientX)) showPreviewTogglePeek();
    else if (!previewToggleHovered) hidePreviewTogglePeekLater();
  };

  const onButtonEnter = () => {
    previewToggleHovered = true;
    showPreviewTogglePeek();
  };
  const onButtonLeave = () => {
    previewToggleHovered = false;
    hidePreviewTogglePeekLater();
  };

  mainEl.addEventListener("pointermove", onPointerMove);
  mainEl.addEventListener("pointerleave", hidePreviewTogglePeekLater);
  for (const button of previewOpenButtons) {
    button.addEventListener("pointerenter", onButtonEnter);
    button.addEventListener("pointerleave", onButtonLeave);
    button.addEventListener("focus", showPreviewTogglePeek);
    button.addEventListener("blur", hidePreviewTogglePeekLater);
  }

  return () => {
    window.clearTimeout(previewTogglePeekTimer);
    previewTogglePeekTimer = undefined;
    mainEl.removeEventListener("pointermove", onPointerMove);
    mainEl.removeEventListener("pointerleave", hidePreviewTogglePeekLater);
    for (const button of previewOpenButtons) {
      button.removeEventListener("pointerenter", onButtonEnter);
      button.removeEventListener("pointerleave", onButtonLeave);
      button.removeEventListener("focus", showPreviewTogglePeek);
      button.removeEventListener("blur", hidePreviewTogglePeekLater);
    }
  };
}
