import {
  EDITOR_MIN_WIDTH,
  PANE_SPLITTER_WIDTH,
  PREVIEW_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  isPreviewFullscreen,
  isPreviewOpenButtonShown,
  isPreviewShown,
  isPreviewSplitterShown,
  previewSplitSize,
  resolvePaneVisibility,
  type PreviewPlacement,
} from "../shared/preview-layout";
import {
  PREVIEW_TOGGLE_DEFAULT_WIDTH,
  paneToggleView,
  previewToggleLeft,
  sidebarToggleLeft,
} from "./pane-toggle";
import type { PreviewLayoutState } from "./preview-controller";

export interface PaneLayoutHost {
  readonly mainEl: HTMLElement;
  readonly sidebarEl: HTMLElement;
  readonly splitterEl: HTMLElement;
  readonly sidebarToggleButton: HTMLButtonElement;
  readonly previewEl: HTMLElement;
  readonly previewSplitterEl: HTMLElement;
  readonly editorHost: HTMLElement;
  readonly previewOpenButtons: readonly HTMLButtonElement[];
  getSidebarAvailable: () => boolean;
  getSidebarCollapsed: () => boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  getPreviewLayoutState: () => PreviewLayoutState;
  getTreeAutoFitWidth: () => boolean;
  getDefaultSidebarWidthSetting: () => unknown;
  requestLayoutRefresh: () => void;
  fitSidebarWidth: () => void;
  setInlinePreviewVisibility: (shown: boolean, resetWhenHidden: boolean) => void;
  setInlinePreviewFullscreen: (fullscreen: boolean, canExpand?: boolean) => void;
  focusInlinePreviewCloseButton: () => void;
}

export interface PaneLayoutController {
  measuredMainWidth: () => number;
  setSidebarWidth: (width: unknown) => void;
  readSidebarWidth: () => number;
  getManualSidebarWidth: () => number;
  autoFitMaximum: (mainWidth: number) => number;
  paneVisibilityAt: (mainWidth: number) => ReturnType<typeof resolvePaneVisibility>;
  applyPaneVisibility: (mainWidth: number) => void;
  refreshVisibility: () => void;
  toggleSidebarCollapsed: () => void;
  expandPreviewFromFullscreen: () => void;
  restoreSidebarAfterFullscreen: () => void;
}

/** メインウィンドウのサイドバー・エディタ・プレビューの3ペイン可視性と寸法計算を統括する。 */
export function createPaneLayoutController(host: PaneLayoutHost): PaneLayoutController {
  let manualSidebarWidth = SIDEBAR_DEFAULT_WIDTH;
  let sidebarCollapsedByPreviewExpand = false;

  const measuredMainWidth = (): number => {
    const width = host.mainEl.getBoundingClientRect().width;
    return Number.isFinite(width) && width > 0 ? width : 0;
  };

  const setSidebarWidth = (width: unknown) => {
    manualSidebarWidth = clampSidebarWidth(width);
    host.sidebarEl.style.width = `${manualSidebarWidth}px`;
  };

  const readSidebarWidth = (): number => {
    const width = Number.parseFloat(host.sidebarEl.style.width);
    return Number.isFinite(width)
      ? clampSidebarWidth(width)
      : clampSidebarWidth(host.getDefaultSidebarWidthSetting());
  };

  const autoFitMaximum = (mainWidth: number): number => {
    const ps = host.getPreviewLayoutState();
    const previewOpen = ps.available && !ps.collapsed;
    const contentMinimum = previewOpen && ps.fullscreen ? PREVIEW_MIN_WIDTH : EDITOR_MIN_WIDTH;
    const previewReserve = previewOpen && !ps.fullscreen && ps.placement === "right"
      ? PREVIEW_MIN_WIDTH + PANE_SPLITTER_WIDTH
      : 0;
    return Math.max(
      SIDEBAR_MIN_WIDTH,
      Math.floor(mainWidth - contentMinimum - PANE_SPLITTER_WIDTH - previewReserve),
    );
  };

  const paneVisibilityAt = (mainWidth: number) => {
    const ps = host.getPreviewLayoutState();
    const sidebarWidth = Number.parseFloat(host.sidebarEl.style.width)
      || Math.max(SIDEBAR_MIN_WIDTH, host.sidebarEl.getBoundingClientRect().width || SIDEBAR_DEFAULT_WIDTH);
    const mainHeight = host.mainEl.getBoundingClientRect().height;
    const effectivePreviewCollapsed = ps.collapsed || ps.privacyMode;
    const sidebarAvailable = host.getSidebarAvailable();
    const sidebarCollapsed = host.getSidebarCollapsed();
    const initial = resolvePaneVisibility({
      mainWidth,
      mainHeight,
      previewPlacement: ps.placement,
      sidebarAvailable,
      sidebarCollapsed,
      sidebarWidth,
      previewAvailable: ps.available,
      previewCollapsed: effectivePreviewCollapsed,
      fullscreen: ps.fullscreen,
    });
    const splitWidth = mainWidth - (initial.sidebarShown ? sidebarWidth + PANE_SPLITTER_WIDTH : 0);
    return resolvePaneVisibility({
      mainWidth,
      mainHeight,
      previewPlacement: ps.placement,
      sidebarAvailable,
      sidebarCollapsed,
      sidebarWidth,
      previewAvailable: ps.available,
      previewCollapsed: effectivePreviewCollapsed,
      previewWidth: previewSplitSize(splitWidth, ps.rightRatio, "right"),
      fullscreen: ps.fullscreen,
    });
  };

  const applyPaneVisibility = (mainWidth: number) => {
    if (!Number.isFinite(mainWidth) || mainWidth <= 0) {
      host.requestLayoutRefresh();
      return;
    }
    if (host.getTreeAutoFitWidth()) {
      host.sidebarEl.style.width = `${Math.min(readSidebarWidth(), autoFitMaximum(mainWidth))}px`;
    }
    const layout = paneVisibilityAt(mainWidth);
    const ps = host.getPreviewLayoutState();
    const sidebarShown = layout.sidebarShown;
    host.sidebarEl.hidden = !sidebarShown;
    if (sidebarShown && host.getTreeAutoFitWidth()) {
      requestAnimationFrame(() => host.fitSidebarWidth());
    }
    host.splitterEl.hidden = !sidebarShown;
    const sidebarView = paneToggleView("sidebar", sidebarShown);
    host.sidebarToggleButton.hidden = !host.getSidebarAvailable();
    host.sidebarToggleButton.textContent = sidebarView.icon;
    host.sidebarToggleButton.title = sidebarView.title;
    host.sidebarToggleButton.setAttribute("aria-label", sidebarView.title);
    host.sidebarToggleButton.style.left = `${sidebarToggleLeft(
      sidebarShown,
      host.sidebarEl.getBoundingClientRect().width,
      host.sidebarToggleButton.offsetWidth || PREVIEW_TOGGLE_DEFAULT_WIDTH,
    )}px`;

    const previewState = {
      available: ps.available,
      collapsed: !layout.previewShown,
      fullscreen: layout.fullscreen,
    };
    const previewShown = isPreviewShown(previewState);
    const fullscreen = isPreviewFullscreen(previewState);
    const returnFocusToCloseButton = previewShown
      && host.previewOpenButtons.some((button) => button.matches(":focus-visible"));
    host.previewEl.hidden = !previewShown;
    host.setInlinePreviewVisibility(previewShown, ps.collapsed || ps.privacyMode);
    host.previewSplitterEl.hidden = !isPreviewSplitterShown(previewState);
    host.mainEl.classList.toggle("preview-fullscreen", fullscreen);
    host.mainEl.classList.toggle("preview-vertical", previewShown && !fullscreen && ps.placement !== "right");
    host.mainEl.dataset.previewPlacement = ps.placement;
    host.mainEl.style.setProperty("--visible-sidebar-width", `${sidebarShown ? readSidebarWidth() : 0}px`);
    host.mainEl.style.setProperty("--visible-sidebar-splitter", `${sidebarShown ? PANE_SPLITTER_WIDTH : 0}px`);
    const splitWidth = mainWidth - (sidebarShown ? readSidebarWidth() + PANE_SPLITTER_WIDTH : 0);
    const splitHeight = host.mainEl.getBoundingClientRect().height;
    host.previewEl.style.width = ps.placement === "right"
      ? `${previewSplitSize(splitWidth, ps.rightRatio, "right")}px`
      : "auto";
    host.previewEl.style.height = ps.placement === "right"
      ? "auto"
      : `${previewSplitSize(splitHeight, ps.verticalRatio, ps.placement)}px`;
    host.mainEl.style.setProperty("--preview-height", host.previewEl.style.height);
    host.previewSplitterEl.setAttribute("aria-orientation", ps.placement === "right" ? "vertical" : "horizontal");
    host.previewSplitterEl.setAttribute("aria-label", ps.placement === "right" ? "プレビュー幅" : "プレビュー高さ");
    host.setInlinePreviewFullscreen(fullscreen, fullscreen && sidebarShown);
    const mainRect = host.mainEl.getBoundingClientRect();
    const editorRect = host.editorHost.getBoundingClientRect();
    host.mainEl.style.setProperty("--preview-editor-top", `${editorRect.top - mainRect.top}px`);
    host.mainEl.style.setProperty("--preview-editor-height", `${editorRect.height}px`);
    host.mainEl.style.setProperty("--preview-editor-bottom", `${mainRect.bottom - editorRect.bottom}px`);
    for (const button of host.previewOpenButtons) {
      const placement = button.dataset.previewPlacement as PreviewPlacement;
      button.hidden = !isPreviewOpenButtonShown(previewState, ps.placement, placement);
      button.style.left = `${previewToggleLeft(
        false,
        mainRect.left,
        editorRect.right,
        editorRect.right - mainRect.left,
        button.offsetWidth || PREVIEW_TOGGLE_DEFAULT_WIDTH,
      )}px`;
    }
    if (returnFocusToCloseButton) host.focusInlinePreviewCloseButton();
  };

  const refreshVisibility = () => {
    const width = measuredMainWidth();
    if (width <= 0) {
      host.requestLayoutRefresh();
      return;
    }
    applyPaneVisibility(width);
  };

  const toggleSidebarCollapsed = () => {
    const currentlyShown = paneVisibilityAt(measuredMainWidth()).sidebarShown;
    if (currentlyShown || host.getSidebarCollapsed()) {
      sidebarCollapsedByPreviewExpand = false;
      host.setSidebarCollapsed(!host.getSidebarCollapsed());
    }
    refreshVisibility();
  };

  const expandPreviewFromFullscreen = () => {
    const layout = paneVisibilityAt(measuredMainWidth());
    if (!layout.fullscreen || !layout.sidebarShown) return;
    sidebarCollapsedByPreviewExpand = true;
    host.setSidebarCollapsed(true);
    refreshVisibility();
  };

  const restoreSidebarAfterFullscreen = () => {
    if (!sidebarCollapsedByPreviewExpand) return;
    sidebarCollapsedByPreviewExpand = false;
    host.setSidebarCollapsed(false);
    refreshVisibility();
  };

  return {
    measuredMainWidth,
    setSidebarWidth,
    readSidebarWidth,
    getManualSidebarWidth: () => manualSidebarWidth,
    autoFitMaximum,
    paneVisibilityAt,
    applyPaneVisibility,
    refreshVisibility,
    toggleSidebarCollapsed,
    expandPreviewFromFullscreen,
    restoreSidebarAfterFullscreen,
  };
}
