import { openInDefaultBrowser, type ViewerFormat } from "../api";
import { isFindShortcut } from "../shared/commands";
import {
  INLINE_PREVIEW_MESSAGES,
  type PreviewStatus,
  type ViewerToHostMessage,
} from "../shared/inline-preview-protocol";
import { clampFontSize, promptFontFamily, promptFontSize as promptFontSizeDialog } from "../settings/font-controls";
import { setSetting } from "../settings/settings";
import {
  applyTheme as applyDocumentTheme,
  THEME_LABELS,
  THEME_STORAGE_KEY,
} from "../settings/theme";
import { formatFontFamily } from "../shared/format";
import {
  createViewerBrowserMenuItem,
  createViewerChartMenuItem,
  createViewerDelimiterMenuItem,
  createViewerNewTabMenuItem,
} from "./viewer-context-menu";
import type { ViewerSessionManager } from "./viewer-controller";
import { viewerFormatSpec } from "../shared/viewer-formats";
import { viewerSelectionFromDom } from "./viewer-selection";

export interface ViewerChromeDeps {
  content: HTMLElement;
  contextMenu: HTMLElement;
  fontButton: HTMLElement;
  fontSizeButton: HTMLElement;
  fullscreenButton: HTMLButtonElement;
  expandButton?: HTMLButtonElement | null;
  themeButton: HTMLElement;
  previewCloseButton: HTMLButtonElement;
  previewRefreshButton: HTMLButtonElement;
  outputFolderButton: HTMLButtonElement;
  isInlineViewer: boolean;
  domSignal: AbortSignal;
  sessions: ViewerSessionManager;
  getFontFamily: () => string;
  setFontFamily: (family: string) => void;
  getFontSize: () => number;
  setFontSize: (size: number) => void;
  getCurrentState: () => {
    format: ViewerFormat;
    text: string;
    sourcePath: string | null;
    effectiveExtension: string | null;
    externalOutputPath: string | null;
    previewStatus: PreviewStatus | null;
  };
  refreshChart: () => void;
  openDelimiterDialog: () => void;
  openChartDialog: () => void;
  postToParent: (message: ViewerToHostMessage) => void;
  runViewerOperation: (title: string, operation: () => void | Promise<unknown>) => void;
}

export function createViewerChrome(deps: ViewerChromeDeps) {
  function applyFontFamily(family: string, persist = true) {
    deps.setFontFamily(family);
    document.documentElement.style.setProperty("--font-mono", family);
    deps.fontButton.textContent = formatFontFamily(family);
    if (persist) {
      if (deps.isInlineViewer) {
        deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.FONT_CHANGE_MESSAGE, family });
      } else {
        setSetting("fontFamily", family);
      }
    }
  }

  function applyFontSize(size: number, persist = true) {
    deps.setFontSize(size);
    document.documentElement.style.setProperty("--viewer-font-size", `${size}px`);
    deps.fontSizeButton.textContent = `${size}px`;
    if (persist) setSetting("previewFontSize", size);
  }

  function applyFont(family: string, size: number, persist = true) {
    applyFontFamily(family, persist);
    applyFontSize(size, persist);
  }

  async function promptFont() {
    const family = await promptFontFamily(deps.getFontFamily());
    if (family) applyFontFamily(family);
  }

  async function promptFontSize() {
    const size = await promptFontSizeDialog(deps.getFontSize());
    if (size !== null) applyFontSize(size);
  }

  function setFullscreenButton(fullscreen: boolean, canExpand = false) {
    deps.fullscreenButton.textContent = fullscreen ? "" : "⛶";
    if (fullscreen) {
      const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      icon.setAttribute("viewBox", "0 0 16 16");
      icon.setAttribute("width", "16");
      icon.setAttribute("height", "16");
      icon.setAttribute("aria-hidden", "true");
      const corners = document.createElementNS(icon.namespaceURI, "path");
      corners.setAttribute("d", "M2 5h3V2m9 3h-3V2M2 11h3v3m9-3h-3v3");
      corners.setAttribute("fill", "none");
      corners.setAttribute("stroke", "currentColor");
      corners.setAttribute("stroke-width", "1.5");
      icon.append(corners);
      deps.fullscreenButton.append(icon);
    }
    const label = fullscreen ? "元の表示に戻す" : "プレビューを全画面表示";
    deps.fullscreenButton.title = label;
    deps.fullscreenButton.setAttribute("aria-label", label);
    deps.fullscreenButton.setAttribute("aria-pressed", String(fullscreen));
    if (deps.expandButton) deps.expandButton.hidden = !(fullscreen && canExpand);
  }

  function applyTheme(theme = localStorage.getItem(THEME_STORAGE_KEY)) {
    const value = applyDocumentTheme(theme);
    deps.themeButton.textContent = THEME_LABELS[value];
    deps.refreshChart();
  }

  function onViewerWheel(event: WheelEvent) {
    if (!event.ctrlKey || deps.content.classList.contains("viewer-loading")) return;
    event.preventDefault();
    if (deps.sessions.current()?.onWheel?.(event)) return;
    if (event.deltaY) applyFontSize(clampFontSize(deps.getFontSize() + (event.deltaY < 0 ? 1 : -1)));
  }

  function notifyParentOfSelection(target?: EventTarget | null) {
    if (!deps.isInlineViewer || deps.content.classList.contains("viewer-loading")) return;
    if (deps.sessions.current()?.suppressDomSelectionSync?.()) return;
    const selection = viewerSelectionFromDom(deps.content, target);
    if (!selection) return;
    deps.postToParent({
      type: INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE,
      selection,
    });
  }

  function bindViewerControls() {
    const { domSignal, isInlineViewer } = deps;
    document.addEventListener("keydown", (event) => {
      if (isFindShortcut(event)) {
        event.preventDefault();
        if (deps.sessions.current()?.openFind?.()) {
          event.stopPropagation();
        }
      }
    }, { capture: true, signal: domSignal });
    if (isInlineViewer) {
      window.addEventListener("focus", () => {
        deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.FOCUS_MESSAGE });
      }, { signal: domSignal });
      document.addEventListener("focusin", () => {
        deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.FOCUS_MESSAGE });
      }, { signal: domSignal });
      window.addEventListener("blur", () => {
        deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.BLUR_MESSAGE });
      }, { signal: domSignal });
    }
    setFullscreenButton(false, false);
    deps.fontButton.addEventListener("click", () => deps.runViewerOperation("フォントを変更できませんでした", promptFont), {
      signal: domSignal,
    });
    deps.fontSizeButton.addEventListener("click", () => deps.runViewerOperation("文字サイズを変更できませんでした", promptFontSize), {
      signal: domSignal,
    });
    deps.content.addEventListener("wheel", onViewerWheel, { passive: false, signal: domSignal });
    deps.fullscreenButton.addEventListener("click", () => {
      deps.runViewerOperation("全画面表示を変更できませんでした", () => {
        if (isInlineViewer) deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_CHANGE_MESSAGE });
      });
    }, { signal: domSignal });
    deps.expandButton?.addEventListener("click", () => {
      deps.runViewerOperation("プレビューをさらに拡大できませんでした", () => {
        if (isInlineViewer) deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.EXPAND_PREVIEW_MESSAGE });
      });
    }, { signal: domSignal });
    deps.previewCloseButton.addEventListener("click", () => {
      if (isInlineViewer) deps.postToParent({
        type: INLINE_PREVIEW_MESSAGES.CLOSE_MESSAGE,
        return_focus: deps.previewCloseButton.matches(":focus-visible"),
      });
    }, { signal: domSignal });
    deps.previewRefreshButton.addEventListener("click", () => {
      const state = deps.getCurrentState();
      if (isInlineViewer && !state.previewStatus?.busy && (state.previewStatus || state.externalOutputPath || state.format === "video" || state.format === "git")) {
        deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE });
      }
    }, { signal: domSignal });
    deps.outputFolderButton.addEventListener("click", () => {
      if (isInlineViewer && !deps.outputFolderButton.hidden && !deps.outputFolderButton.disabled) {
        deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.REVEAL_OUTPUT_MESSAGE });
      }
    }, { signal: domSignal });
    const notifySelection = (event: Event) => deps.runViewerOperation(
      "プレビューの選択位置を通知できませんでした",
      () => notifyParentOfSelection(event.target),
    );
    document.addEventListener("selectionchange", notifySelection, { signal: domSignal });
    deps.content.addEventListener("mouseup", notifySelection, { signal: domSignal });
    deps.content.addEventListener("keyup", notifySelection, { signal: domSignal });
  }

  function showContextMenu(x: number, y: number, gitFile?: HTMLButtonElement) {
    const state = deps.getCurrentState();
    deps.contextMenu.replaceChildren();
    if (gitFile && state.format === "git" && state.sourcePath && !gitFile.closest("[inert]")) {
      const { file, commit } = gitFile.dataset;
      const path = state.sourcePath;
      let token: unknown;
      let mode: unknown;
      try {
        const parsed = JSON.parse(state.text) as { token?: unknown; mode?: unknown } | null;
        token = parsed?.token;
        mode = parsed?.mode;
      } catch {
        token = undefined;
      }
      if (mode !== "file" && file && commit && typeof token === "string") {
        deps.contextMenu.append(createViewerNewTabMenuItem(() => {
          deps.contextMenu.hidden = true;
          if (gitFile.isConnected && !gitFile.closest("[inert]")) {
            deps.postToParent({ type: INLINE_PREVIEW_MESSAGES.GIT_OPEN_FILE_MESSAGE, token, path, commit, file });
          }
        }));
      }
    }
    const formatSpec = viewerFormatSpec(state.format);
    if (formatSpec.supportsDelimiter) {
      deps.contextMenu.appendChild(createViewerDelimiterMenuItem(() => {
        deps.contextMenu.hidden = true;
        deps.runViewerOperation("区切り文字設定を開けませんでした", () => deps.openDelimiterDialog());
      }));
    }
    if (formatSpec.supportsChart) {
      deps.contextMenu.appendChild(createViewerChartMenuItem(() => {
        deps.contextMenu.hidden = true;
        deps.runViewerOperation("グラフ設定を開けませんでした", () => deps.openChartDialog());
      }));
    }
    if (formatSpec.supportsDefaultBrowser && state.sourcePath && !state.externalOutputPath) {
      const path = state.sourcePath;
      deps.contextMenu.appendChild(createViewerBrowserMenuItem(() => {
        deps.contextMenu.hidden = true;
        deps.runViewerOperation(
          "既定のブラウザで開けませんでした",
          () => openInDefaultBrowser(path, state.effectiveExtension),
        );
      }));
    }
    if (!deps.contextMenu.childElementCount) {
      deps.contextMenu.hidden = true;
      return;
    }
    deps.contextMenu.hidden = false;
    deps.contextMenu.style.left = "0";
    deps.contextMenu.style.top = "0";
    const rect = deps.contextMenu.getBoundingClientRect();
    deps.contextMenu.style.left = `${Math.min(x, window.innerWidth - rect.width - 4)}px`;
    deps.contextMenu.style.top = `${Math.min(y, window.innerHeight - rect.height - 4)}px`;
  }

  return {
    applyFontFamily,
    applyFontSize,
    applyFont,
    setFullscreenButton,
    applyTheme,
    bindViewerControls,
    showContextMenu,
  };
}
