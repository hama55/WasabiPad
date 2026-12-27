import { clampSidebarWidth, PANE_SPLITTER_WIDTH, type PreviewPlacement } from "../shared/preview-layout";
import { bindPreviewResize, bindSplitterDrag } from "./preview-resize";

export interface PaneSplittersPorts {
  sidebarSplitter: HTMLElement;
  previewSplitter: HTMLElement;
  mainEl: HTMLElement;
  sidebarEl: HTMLElement;
  editorHost: HTMLElement;
  getTreeAutoFitWidth: () => boolean;
  disableTreeAutoFit: () => void;
  setSidebarWidth: (width: number) => void;
  updateSidebarVisibility: () => void;
  saveSidebarWidth: (width: number) => void;
  getPreviewLayoutState: () => { placement: PreviewPlacement; rightRatio: number; verticalRatio: number };
  setPreviewRatio: (placement: PreviewPlacement, ratio: number) => void;
  savePreviewRatios: (rightRatio: number, verticalRatio: number) => void;
}

export function bindPaneSplitters(ports: PaneSplittersPorts): () => void {
  const unbindSidebar = bindSplitterDrag(ports.sidebarSplitter, {
    onStart: () => {
      if (ports.getTreeAutoFitWidth()) ports.disableTreeAutoFit();
      document.body.classList.add("preview-resizing");
    },
    onMove: (ev) => {
      ports.setSidebarWidth(ev.clientX);
      ports.updateSidebarVisibility();
    },
    onStop: () => {
      document.body.classList.remove("preview-resizing");
      const width = Number.parseFloat(ports.sidebarEl.style.width);
      if (Number.isFinite(width)) ports.saveSidebarWidth(clampSidebarWidth(width));
    },
  });

  const unbindPreview = bindPreviewResize(ports.previewSplitter, {
    placement: () => ports.getPreviewLayoutState().placement,
    bounds: () => {
      const main = ports.mainEl.getBoundingClientRect();
      return {
        left: ports.editorHost.getBoundingClientRect().left,
        right: main.right,
        top: main.top,
        bottom: main.bottom,
      };
    },
    setSize: (size) => {
      const placement = ports.getPreviewLayoutState().placement;
      const main = ports.mainEl.getBoundingClientRect();
      const total = placement === "right"
        ? main.right - ports.editorHost.getBoundingClientRect().left
        : main.height;
      const ratio = size / (total - PANE_SPLITTER_WIDTH);
      if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return;
      ports.setPreviewRatio(placement, ratio);
    },
    onStart: () => {
      document.body.classList.add("preview-resizing");
      document.body.classList.toggle(
        "preview-resizing-vertical",
        ports.getPreviewLayoutState().placement !== "right",
      );
    },
    onStop: () => {
      document.body.classList.remove("preview-resizing", "preview-resizing-vertical");
      const layout = ports.getPreviewLayoutState();
      ports.savePreviewRatios(layout.rightRatio, layout.verticalRatio);
    },
  });

  return () => {
    unbindSidebar();
    unbindPreview();
  };
}
