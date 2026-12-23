export interface ViewerDom {
  content: HTMLElement;
  viewerMain: HTMLElement;
  title: HTMLElement;
  formatButtons: HTMLElement;
  actionButtons: HTMLElement;
  fullscreenButton: HTMLButtonElement;
  expandButton: HTMLButtonElement | null;
  previewCloseButton: HTMLButtonElement;
  previewRefreshButton: HTMLButtonElement;
  htmlModeButton: HTMLButtonElement | null;
  outputFolderButton: HTMLButtonElement;
  externalSavedBadge: HTMLElement;
  externalSaveButton: HTMLButtonElement;
  previewStatusBanner: HTMLElement;
  previewKind: HTMLElement | null;
  summary: HTMLElement;
  themeButton: HTMLElement;
  fontButton: HTMLElement;
  fontSizeButton: HTMLElement;
  contextMenu: HTMLElement;
  chartPanel: HTMLElement;
  chartTitle: HTMLElement;
  chartCanvas: HTMLCanvasElement;
  chartCloseButton: HTMLElement | null;
}

export function queryViewerDom(doc: Document = document): ViewerDom {
  const content = doc.getElementById("viewer-content")!;
  return {
    content,
    viewerMain: content.parentElement as HTMLElement,
    title: doc.getElementById("viewer-title-text")!,
    formatButtons: doc.getElementById("viewer-format")!,
    actionButtons: doc.getElementById("viewer-csv-actions")!,
    fullscreenButton: doc.getElementById("viewer-fullscreen") as HTMLButtonElement,
    expandButton: doc.getElementById("viewer-expand") as HTMLButtonElement | null,
    previewCloseButton: doc.getElementById("viewer-close") as HTMLButtonElement,
    previewRefreshButton: doc.getElementById("viewer-refresh") as HTMLButtonElement,
    htmlModeButton: doc.getElementById("viewer-html-mode") as HTMLButtonElement | null,
    outputFolderButton: doc.getElementById("viewer-output-folder") as HTMLButtonElement,
    externalSavedBadge: doc.getElementById("viewer-external-saved-badge")!,
    externalSaveButton: doc.getElementById("viewer-external-save") as HTMLButtonElement,
    previewStatusBanner: doc.getElementById("viewer-external-status")!,
    previewKind: doc.getElementById("viewer-preview-kind"),
    summary: doc.getElementById("viewer-summary")!,
    themeButton: doc.getElementById("viewer-theme")!,
    fontButton: doc.getElementById("viewer-font")!,
    fontSizeButton: doc.getElementById("viewer-font-size")!,
    contextMenu: doc.getElementById("viewer-context-menu")!,
    chartPanel: doc.getElementById("chart-panel")!,
    chartTitle: doc.getElementById("chart-title")!,
    chartCanvas: doc.getElementById("chart-canvas") as HTMLCanvasElement,
    chartCloseButton: doc.getElementById("chart-close"),
  };
}
