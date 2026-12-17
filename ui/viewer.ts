import "katex/dist/katex.min.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  EVENT_NAMES,
  openExternalUrl,
  openInDefaultBrowser,
  probeBinaryPreview,
  readBinaryChunk,
  searchBinaryPreview,
  pickDiffTargetFile,
  diffTextWithFile,
  readOfficeMedia,
  readOfficePreview,
  readOfficeSheetRange,
  searchOfficePreview,
  readSqlitePreview,
  releaseOfficeSession,
  readGitHistory,
  readGitFiles,
  readGitTextDiff,
  readGitBranches,
  readGitWorktreeFiles,
  readGitWorktreeTextDiff,
  takeViewerPayload,
  readDiagramAsset,
  readArchiveAsset,
  registerHtmlPreview,
  releaseHtmlPreview,
  registerExternalHtmlPreview,
  releaseExternalHtmlPreview,
  registerPdfPreview,
  releasePdfPreview,
  type TextDiffResult,
  type CommandOutputPreviewState,
  type ViewerFormat,
  type ViewerPayload,
} from "./api";
import { isArchiveFormat } from "./generated/Protocol";
import { formatFontFamily } from "./shared/format";
import { basename } from "./shared/path";
import {
  DEFAULT_ENABLED_STANDARD_PREVIEWS,
  isViewerFormat,
  viewerFormatSpec,
  type EnabledStandardPreviews,
} from "./viewer/viewer-formats";
import { getSetting, initSettings, setSetting } from "./settings/settings";
import { clampFontSize, promptFontFamily, promptFontSize as promptFontSizeDialog } from "./settings/font-controls";
import { normalizeTheme, THEME_STORAGE_KEY } from "./settings/theme";
import { showError } from "./shared/dialogs";
import { WindowControls } from "./settings/window-controls";
import { reportWindowOperationError, runWindowOperation } from "./settings/window-operation";
import { imageExtensionOf, imageMimeType } from "./viewer/image-formats";
import {
  createViewerBrowserMenuItem,
  createViewerNewTabMenuItem,
  createViewerChartMenuItem,
  createViewerDelimiterMenuItem,
} from "./viewer/viewer-context-menu";
import {
  decodeInlinePreviewEnvelope,
  INLINE_PREVIEW_MESSAGES,
  type ExternalPreviewHeaderSourceKind,
  type PreviewScrollMode,
  type PreviewStatus,
} from "./preview/inline-preview-protocol";
import { isViewerPayload } from "./viewer/viewer-payload";
import {
  createArchiveAssetSession,
  createDefaultImageAssetSourcePorts,
  imageUrlFromArchive,
  imageUrlFromFile,
  imageUrlFromPath,
  imageUrlFromPathWithCacheBust,
  imageUrlFromText,
  revokeImageUrl,
} from "./viewer/viewer-image-source";
import { composeDiagramPreview } from "./editor/diagram-assets";
import { createDiagramAssetReader, isDiagramSvgPath } from "./editor/diagram-asset-reader";
import {
  bindImagePan,
  createImagePreview,
  DEFAULT_IMAGE_ZOOM,
  markImageLoadFailure,
  setImageZoom,
  zoomImageByWheel,
} from "./viewer/viewer-image";
import { createPdfPreview, markPdfLoadFailure } from "./viewer/viewer-pdf";
import { createHtmlPreview } from "./viewer/viewer-html";
import {
  bindExternalSourceNavigation,
  bindExternalPreviewPreferences,
  commitTrustedExternalHtmlPreview,
  createTrustedExternalHtmlPreview,
  externalOutputFormatOf,
  isMemoryExternalOutputPath,
  resolveExternalOutputSource,
} from "./viewer/viewer-external-output";
import { createAsyncUnlisten } from "./shared/async-unlisten";
import {
  viewerSelectionFromDom,
  type ViewerSelectionWithCaret,
} from "./viewer/viewer-selection";
import { createViewerFormatButtons, syncViewerActionButtons, syncViewerFormatButtons } from "./viewer/viewer-format-buttons";
import { ViewerAssetTracker } from "./viewer/viewer-asset-tracker";
import { isFindShortcut } from "./editor/commands";
import { type WindowLayoutCoordinator, type WindowViewport } from "./settings/window-layout";
import { createWindowLayoutRuntime, type WindowLayoutRuntime } from "./settings/window-layout-runtime";
import {
  ViewerSessionManager,
  renderBinarySession,
  renderCommandOutputErrorSession,
  renderCommandOutputLoadingSession,
  renderDiffSession,
  renderGitSession,
  renderOfficeSession,
  renderSqliteSession,
  renderVideoSession,
  type ViewerRenderState,
  type ViewerSessionHost,
} from "./viewer/viewer-controller";
import { createViewerCsvController } from "./viewer/viewer-csv-controller";
import { createViewerMarkdownController } from "./viewer/viewer-markdown-controller";

await initSettings((error) => showError("設定を読み込めませんでした", error));

const isInlineViewer = new URLSearchParams(window.location.search).get("inline") === "1";
const win = isInlineViewer ? null : getCurrentWindow();
const content = document.getElementById("viewer-content")!;
const viewerMain = content.parentElement as HTMLElement;
const title = document.getElementById("viewer-title-text")!;
const formatButtons = document.getElementById("viewer-format")!;
const actionButtons = document.getElementById("viewer-csv-actions")!;
const fullscreenButton = document.getElementById("viewer-fullscreen") as HTMLButtonElement;
const previewCloseButton = document.getElementById("viewer-close") as HTMLButtonElement;
const previewRefreshButton = document.getElementById("viewer-refresh") as HTMLButtonElement;
const htmlModeButton = document.getElementById("viewer-html-mode") as HTMLButtonElement | null;
const outputFolderButton = document.getElementById("viewer-output-folder") as HTMLButtonElement;
const externalSavedBadge = document.getElementById("viewer-external-saved-badge")!;
const externalSaveButton = document.getElementById("viewer-external-save") as HTMLButtonElement;
const previewStatusBanner = document.getElementById("viewer-external-status")!;
const summary = document.getElementById("viewer-summary")!;
const themeButton = document.getElementById("viewer-theme")!;
const fontButton = document.getElementById("viewer-font")!;
const fontSizeButton = document.getElementById("viewer-font-size")!;
const contextMenu = document.getElementById("viewer-context-menu")!;
const chartPanel = document.getElementById("chart-panel")!;
const chartTitle = document.getElementById("chart-title")!;
const chartCanvas = document.getElementById("chart-canvas") as HTMLCanvasElement;

let dynamicHtml = false;
let outputFolderAvailable = false;
let externalSourceKind: ExternalPreviewHeaderSourceKind | null = null;
let externalSaving = false;
let previewStatus: PreviewStatus | null = null;

let currentFormat: ViewerFormat = "csv";
let currentText = "";
let currentSelection: ViewerSelectionWithCaret | null = null;
let currentSourcePath: string | null = null;
let currentEffectiveExtension: string | null = null;
let currentArchivePath: string | null = null;
let currentArchiveEntry: string | null = null;
let currentExternalOutputPath: string | null = null;
let currentWindowTitle: string | null = null;
let currentCommandOutput: CommandOutputPreviewState | null = null;
let currentExternalRenderId: string | undefined;
let renderGeneration = 0;
let renderAbortController = new AbortController();
let imageZoom = DEFAULT_IMAGE_ZOOM;
let enabledStandardPreviews: EnabledStandardPreviews = getSetting("enabledStandardPreviews");
let previewVisible = true;
let previewCacheDirectory = getSetting("previewCacheDirectory");
const viewerImageSourcePorts = createDefaultImageAssetSourcePorts(() => previewCacheDirectory);
const archiveAssetTracker = new ViewerAssetTracker(revokeImageUrl);
const archiveAssetSession = createArchiveAssetSession(viewerImageSourcePorts);
let fontFamily = getSetting("fontFamily");
let fontSize = getSetting("previewFontSize");
const viewerUpdateListener = createAsyncUnlisten();
const viewerFindListener = createAsyncUnlisten();
const viewerDomListeners = new AbortController();
let windowControls: WindowControls | null = null;
let viewerLayoutCoordinator: WindowLayoutCoordinator | null = null;
let viewerLayoutRuntime: WindowLayoutRuntime | null = null;
let viewerDisposed = false;

const sessions = new ViewerSessionManager();

function archiveFormatExtension(extension: string | null, archiveEntry: string | null): boolean {
  return !!archiveEntry && isArchiveFormat(extension);
}

function classificationSourceOf(state: ViewerRenderState): string | null {
  return state.effectiveExtension && !archiveFormatExtension(state.effectiveExtension, state.archiveEntry)
    ? `${state.archiveEntry ?? state.sourcePath ?? "source"}.${state.effectiveExtension}`
    : state.archiveEntry ?? state.sourcePath;
}

function currentViewerRenderState(): ViewerRenderState {
  return {
    format: currentFormat,
    text: currentText,
    selection: currentSelection,
    sourcePath: currentSourcePath,
    effectiveExtension: currentEffectiveExtension,
    archivePath: currentArchivePath,
    archiveEntry: currentArchiveEntry,
    externalOutputPath: currentExternalOutputPath,
    windowTitle: currentWindowTitle,
    commandOutput: currentCommandOutput,
    renderId: currentExternalRenderId,
    dynamicHtml,
  };
}

function viewerRenderStateOf(
  payload: ViewerPayload,
  renderId?: string,
  nextDynamicHtml = false,
  diffTargetPath?: string | null,
  diffDocError?: TextDiffResult | null,
  scrollMode?: PreviewScrollMode,
): ViewerRenderState {
  return {
    format: payload.format,
    text: payload.text,
    selection: payload.selection as ViewerSelectionWithCaret | null,
    sourcePath: payload.source_path,
    effectiveExtension: payload.effective_extension,
    archivePath: payload.archive_path,
    archiveEntry: payload.archive_entry,
    externalOutputPath: payload.external_output_path ?? null,
    windowTitle: payload.window_title ?? null,
    commandOutput: payload.command_output ?? null,
    renderId,
    dynamicHtml: nextDynamicHtml,
    diffTargetPath,
    diffDocError,
    scrollMode,
  };
}

function syncHtmlModeButton() {
  if (!htmlModeButton) return;
  htmlModeButton.hidden = currentFormat !== "html" || currentExternalOutputPath !== null;
  htmlModeButton.textContent = dynamicHtml ? "Safeに戻す" : "Full表示";
  htmlModeButton.setAttribute("aria-pressed", String(dynamicHtml));
  if (!htmlModeButton.hidden) {
    const trigger = formatButtons.querySelector(".viewer-format-trigger");
    if (trigger) trigger.textContent = `${dynamicHtml ? "HTML (Full)" : viewerFormatSpec("html").title} ▾`;
  }
}

function syncPreviewStatus() {
  syncHtmlModeButton();
  const external = previewStatus ? previewStatus.kind !== "standard" : !!currentExternalOutputPath;
  const externalError = previewStatus?.error === true;
  const externalBusy = previewStatus?.busy === true;
  const kind = document.getElementById("viewer-preview-kind");
  if (kind) {
    kind.textContent = currentCommandOutput
      ? "コマンド出力プレビュー"
      : external
        ? "外部プレビュー"
        : "標準プレビュー";
  }
  externalSavedBadge.hidden = !isInlineViewer || !external || externalSourceKind !== "saved";
  externalSaveButton.hidden = !isInlineViewer || !external;
  externalSaveButton.disabled = !isInlineViewer
    || !external
    || externalSourceKind !== "temporary"
    || externalBusy
    || externalError
    || externalSaving;
  previewStatusBanner.hidden = previewStatus === null;
  previewStatusBanner.textContent = previewStatus?.message ?? "";
  previewRefreshButton.disabled = previewStatus?.busy ?? false;
  previewRefreshButton.hidden = !isInlineViewer || (!external && currentFormat !== "video" && currentFormat !== "git");
  const refreshLabel = external ? "外部プレビューを更新" : currentFormat === "git" ? "Git履歴を更新" : "動画プレビューを更新";
  previewRefreshButton.title = refreshLabel;
  previewRefreshButton.setAttribute("aria-label", refreshLabel);
  outputFolderButton.hidden = !isInlineViewer || !external;
  outputFolderButton.disabled = !outputFolderAvailable;
}

function beginRender(): number {
  renderAbortController.abort();
  renderAbortController = new AbortController();
  const generation = ++renderGeneration;
  content.querySelectorAll<HTMLElement>(":scope > .viewer-pending").forEach((pending) => pending.remove());
  content.classList.add("viewer-loading");
  viewerMain.classList.add("viewer-loading");
  content.setAttribute("aria-busy", "true");
  return generation;
}

function finishRender(generation: number) {
  if (generation !== renderGeneration) return;
  content.classList.remove("viewer-loading");
  viewerMain.classList.remove("viewer-loading");
  content.removeAttribute("aria-busy");
}

function postToParent(message: unknown) {
  window.parent.postMessage(message, window.location.origin);
}

function reportWindowError(titleText: string, error: unknown) {
  void reportWindowOperationError(showError, titleText, error);
}

function runViewerOperation(titleText: string, operation: () => void | Promise<unknown>) {
  if (viewerDisposed) return;
  runWindowOperation(showError, titleText, operation);
}

function revokeArchiveAssetUrls() {
  archiveAssetTracker.revokeAll();
}

function retainAssetUrl(url: string, generation: number): boolean {
  return archiveAssetTracker.retain(url, generation, renderGeneration);
}

function releaseAssetUrl(url: string) {
  archiveAssetTracker.release(url);
}

function replaceWithViewerError(wrapper: HTMLElement, label: string) {
  const message = document.createElement("p");
  message.className = "viewer-error";
  message.textContent = `${label}（読み込めません）`;
  wrapper.replaceChildren(message);
}

async function waitForImageLayout(image: HTMLImageElement): Promise<boolean> {
  if (!image.getAttribute("src")) return false;
  let loaded = image.complete && image.naturalWidth > 0;
  if (!image.complete) {
    loaded = await new Promise<boolean>((resolve) => {
      let timeout: number | undefined;
      const finish = (ready: boolean) => {
        window.clearTimeout(timeout);
        image.removeEventListener("load", onLoad);
        image.removeEventListener("error", onError);
        resolve(ready);
      };
      const onLoad = () => finish(true);
      const onError = () => finish(false);
      image.addEventListener("load", onLoad, { once: true });
      image.addEventListener("error", onError, { once: true });
      timeout = window.setTimeout(() => finish(false), 2000);
      if (image.complete) finish(image.naturalWidth > 0);
    });
  }
  try {
    if (image.decode) {
      await image.decode();
      loaded = true;
    }
  } catch {
    loaded = false;
  }
  return loaded;
}

function waitForFrameLayout(frame: HTMLIFrameElement, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let timeout: number | undefined;
    const finish = (ready: boolean) => {
      window.clearTimeout(timeout);
      frame.removeEventListener("load", onLoad);
      frame.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
      resolve(ready);
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);
    const onAbort = () => finish(false);
    frame.addEventListener("load", onLoad, { once: true });
    frame.addEventListener("error", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    timeout = window.setTimeout(() => finish(true), 2000);
  });
}

const sessionHost: ViewerSessionHost = {
  content,
  summary,
  sessions,
  beginRender,
  finishRender,
  getRenderGeneration: () => renderGeneration,
  getPreviewVisible: () => previewVisible,
  getPreviewCacheDirectory: () => previewCacheDirectory,
  replaceWithError: (message) => replaceWithViewerError(content, message),
  revokeArchiveAssetUrls,
};

const csvController = createViewerCsvController({
  ...sessionHost,
  isInlineViewer,
  actionButtons,
  chartPanel,
  chartTitle,
  chartCanvas,
  chartCloseButton: document.getElementById("chart-close"),
  domSignal: viewerDomListeners.signal,
  getCurrentState: currentViewerRenderState,
  postToParent,
  runOperation: runViewerOperation,
  reportError: reportWindowError,
  renderCurrentViewer: () => renderCurrentViewer(),
});

const markdownController = createViewerMarkdownController({
  ...sessionHost,
  isInlineViewer,
  contextMenu,
  domSignal: viewerDomListeners.signal,
  archiveAssetSession,
  getCurrentState: currentViewerRenderState,
  setCurrentSelection: (selection) => { currentSelection = selection; },
  postToParent,
  runOperation: runViewerOperation,
  renderCurrentViewer: () => renderCurrentViewer(),
  retainAssetUrl,
  releaseAssetUrl,
  revokeStaleArchiveAssets: (generation) => archiveAssetTracker.revokeStale(generation),
  waitForImageLayout,
});

function publishViewerRenderState(
  state: ViewerRenderState,
  nextImageZoom: number,
) {
  dynamicHtml = state.dynamicHtml;
  currentFormat = state.format;
  currentText = state.text;
  currentSelection = state.selection;
  currentSourcePath = state.sourcePath;
  currentEffectiveExtension = state.effectiveExtension;
  currentArchivePath = state.archivePath;
  currentArchiveEntry = state.archiveEntry;
  currentExternalOutputPath = state.externalOutputPath;
  currentWindowTitle = state.windowTitle ?? null;
  currentCommandOutput = state.commandOutput ?? null;
  currentExternalRenderId = state.renderId;
  syncPreviewStatus();
  imageZoom = nextImageZoom;
  syncViewerFormatButtons(
    formatButtons,
    state.format,
    classificationSourceOf(state),
    state.archivePath !== null || state.archiveEntry !== null,
    enabledStandardPreviews,
  );
  syncHtmlModeButton();
  syncViewerActionButtons(actionButtons, state.format);
  csvController.onPublished(state, false);
  const formatSpec = viewerFormatSpec(state.format);
  title.textContent = state.windowTitle?.trim() || formatSpec.title;
  document.title = title.textContent;
  if (!isInlineViewer) runViewerOperation("タイトルを更新できませんでした", () => win!.setTitle(title.textContent));
  markdownController.onPublished(state);
}

htmlModeButton?.addEventListener("click", () => {
  const nextState: ViewerRenderState = { ...currentViewerRenderState(), dynamicHtml: !dynamicHtml };
  runViewerOperation("HTML の表示を切り替えられませんでした", async () => {
    const committed = await renderViewerState(nextState, imageZoom);
    if (viewerDisposed || !committed) return;
    publishViewerRenderState(nextState, imageZoom);
    if (isInlineViewer) {
      postToParent({ type: INLINE_PREVIEW_MESSAGES.HTML_MODE_CHANGE_MESSAGE, dynamic: nextState.dynamicHtml });
    }
  });
}, { signal: viewerDomListeners.signal });

externalSaveButton.addEventListener("click", () => {
  if (!isInlineViewer || externalSaveButton.hidden || externalSaveButton.disabled) return;
  postToParent({ type: INLINE_PREVIEW_MESSAGES.SAVE_EXTERNAL_PREVIEW_MESSAGE });
}, { signal: viewerDomListeners.signal });

function disposeViewer() {
  if (viewerDisposed) return;
  viewerDisposed = true;
  renderAbortController.abort();
  renderGeneration += 1;
  sessions.disposeActive();
  content.classList.remove("viewer-loading");
  viewerMain.classList.remove("viewer-loading");
  content.removeAttribute("aria-busy");
  viewerDomListeners.abort();
  viewerLayoutRuntime?.dispose();
  viewerLayoutRuntime = null;
  viewerLayoutCoordinator = null;
  try {
    viewerUpdateListener.dispose();
    viewerFindListener.dispose();
  } catch (error) {
    console.error("ビュー更新の購読解除に失敗しました", error);
  }
  try {
    windowControls?.dispose();
  } catch (error) {
    console.error("ウィンドウ操作の後始末に失敗しました", error);
  } finally {
    windowControls = null;
  }
  try {
    revokeArchiveAssetUrls();
  } catch (error) {
    console.error("画像URLの後始末に失敗しました", error);
  }
  try {
    archiveAssetSession.dispose();
  } catch (error) {
    console.error("アーカイブ資産の後始末に失敗しました", error);
  }
  csvController.dispose();
}

function applyFontFamily(family: string, persist = true) {
  fontFamily = family;
  document.documentElement.style.setProperty("--font-mono", family);
  fontButton.textContent = formatFontFamily(family);
  if (persist) {
    if (isInlineViewer) {
      postToParent({ type: INLINE_PREVIEW_MESSAGES.FONT_CHANGE_MESSAGE, family });
    } else {
      setSetting("fontFamily", family);
    }
  }
}

function applyFontSize(size: number, persist = true) {
  fontSize = size;
  document.documentElement.style.setProperty("--viewer-font-size", `${size}px`);
  fontSizeButton.textContent = `${size}px`;
  if (persist) setSetting("previewFontSize", size);
}

function applyFont(family: string, size: number, persist = true) {
  applyFontFamily(family, persist);
  applyFontSize(size, persist);
}

async function promptFont() {
  const family = await promptFontFamily(fontFamily);
  if (family) applyFontFamily(family);
}

async function promptFontSize() {
  const size = await promptFontSizeDialog(fontSize);
  if (size !== null) applyFontSize(size);
}

function setFullscreenButton(fullscreen: boolean) {
  fullscreenButton.textContent = fullscreen ? "" : "⛶";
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
    fullscreenButton.append(icon);
  }
  const label = fullscreen ? "元の表示に戻す" : "プレビューを全画面表示";
  fullscreenButton.title = label;
  fullscreenButton.setAttribute("aria-label", label);
  fullscreenButton.setAttribute("aria-pressed", String(fullscreen));
}

function applyTheme(theme = localStorage.getItem(THEME_STORAGE_KEY)) {
  const value = normalizeTheme(theme);
  document.documentElement.dataset.theme = value;
  themeButton.textContent = value === "dark" ? "ダーク" : "ライト";
  localStorage.setItem(THEME_STORAGE_KEY, value);
  csvController.refreshChart();
}

function onViewerWheel(event: WheelEvent) {
  if (!event.ctrlKey || content.classList.contains("viewer-loading")) return;
  event.preventDefault();
  if (sessions.current()?.onWheel?.(event)) return;
  if (event.deltaY) applyFontSize(clampFontSize(fontSize + (event.deltaY < 0 ? 1 : -1)));
}

function refreshViewerLayout() {
  sessions.current()?.refreshLayout?.();
}

viewerLayoutRuntime = createWindowLayoutRuntime(window, {
  measure: (): WindowViewport => {
    const rect = viewerMain.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  },
  apply: () => runViewerOperation("ビューのレイアウトを更新できませんでした", refreshViewerLayout),
});
viewerLayoutCoordinator = viewerLayoutRuntime.coordinator;

function notifyParentOfSelection(target?: EventTarget | null) {
  if (!isInlineViewer || content.classList.contains("viewer-loading")) return;
  if (sessions.current()?.suppressDomSelectionSync?.()) return;
  const selection = viewerSelectionFromDom(content, target);
  if (!selection) return;
  postToParent({
    type: INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE,
    selection,
  });
}

function bindViewerControls() {
  document.addEventListener("keydown", (event) => {
    if (isFindShortcut(event)) {
      event.preventDefault();
      if (sessions.current()?.openFind?.()) {
        event.stopPropagation();
      }
    }
  }, { capture: true, signal: viewerDomListeners.signal });
  if (isInlineViewer) {
    window.addEventListener("focus", () => {
      postToParent({ type: INLINE_PREVIEW_MESSAGES.FOCUS_MESSAGE });
    }, { signal: viewerDomListeners.signal });
    document.addEventListener("focusin", () => {
      postToParent({ type: INLINE_PREVIEW_MESSAGES.FOCUS_MESSAGE });
    }, { signal: viewerDomListeners.signal });
    window.addEventListener("blur", () => {
      postToParent({ type: INLINE_PREVIEW_MESSAGES.BLUR_MESSAGE });
    }, { signal: viewerDomListeners.signal });
  }
  setFullscreenButton(false);
  fontButton.addEventListener("click", () => runViewerOperation("フォントを変更できませんでした", promptFont), {
    signal: viewerDomListeners.signal,
  });
  fontSizeButton.addEventListener("click", () => runViewerOperation("文字サイズを変更できませんでした", promptFontSize), {
    signal: viewerDomListeners.signal,
  });
  content.addEventListener("wheel", onViewerWheel, { passive: false, signal: viewerDomListeners.signal });
  fullscreenButton.addEventListener("click", () => {
    runViewerOperation("全画面表示を変更できませんでした", () => {
      if (isInlineViewer) postToParent({ type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_CHANGE_MESSAGE });
    });
  }, { signal: viewerDomListeners.signal });
  previewCloseButton.addEventListener("click", () => {
    if (isInlineViewer) postToParent({
      type: INLINE_PREVIEW_MESSAGES.CLOSE_MESSAGE,
      return_focus: previewCloseButton.matches(":focus-visible"),
    });
  }, { signal: viewerDomListeners.signal });
  previewRefreshButton.addEventListener("click", () => {
    if (isInlineViewer && !previewStatus?.busy && (previewStatus || currentExternalOutputPath || currentFormat === "video" || currentFormat === "git")) {
      postToParent({ type: INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE });
    }
  }, { signal: viewerDomListeners.signal });
  outputFolderButton.addEventListener("click", () => {
    if (isInlineViewer && !outputFolderButton.hidden && !outputFolderButton.disabled) {
      postToParent({ type: INLINE_PREVIEW_MESSAGES.REVEAL_OUTPUT_MESSAGE });
    }
  }, { signal: viewerDomListeners.signal });
  const notifySelection = (event: Event) => runViewerOperation(
    "プレビューの選択位置を通知できませんでした",
    () => notifyParentOfSelection(event.target),
  );
  document.addEventListener("selectionchange", notifySelection, { signal: viewerDomListeners.signal });
  content.addEventListener("mouseup", notifySelection, { signal: viewerDomListeners.signal });
  content.addEventListener("keyup", notifySelection, { signal: viewerDomListeners.signal });
}

interface AssetPreviewTarget {
  wrapper: HTMLElement;
  setSource: (url: string) => void;
  waitForReady?: () => Promise<boolean | void>;
  markFailure: () => void;
  dispose?: () => void;
  createSession?: (scopedRelease: (() => void) | null) => {
    dispose(): void;
    refreshLayout?: () => void;
    onWheel?: (event: WheelEvent) => boolean;
  };
}

async function renderAssetPreview(
  name: string,
  mimeType: string,
  createTarget: () => AssetPreviewTarget,
  sourceText?: string | (() => Promise<string>),
  cacheBustFile = false,
  state: ViewerRenderState = currentViewerRenderState(),
  nextImageZoom = imageZoom,
  prepareLocalUrl?: (sourcePath: string, generation: number) => Promise<{ url: string; release: () => void } | null>,
): Promise<boolean> {
  const generation = beginRender();
  const sourcePath = state.sourcePath;
  const archivePath = state.archivePath;
  const archiveEntry = state.archiveEntry;
  let target: AssetPreviewTarget | null = null;
  let assetUrl: string | null = null;
  let keepAssetUrl = false;
  let pendingScopedRelease: (() => void) | null = null;
  let adoptedScopedRelease = false;
  let committed = false;
  try {
    target = createTarget();
    target.wrapper.classList.add("viewer-pending");
    content.appendChild(target.wrapper);
    const discardTarget = () => {
      target?.dispose?.();
      target?.wrapper.remove();
    };
    const commitTarget = (activate = true) => {
      if (!target) return;
      target.wrapper.classList.remove("viewer-pending");
      content.replaceChildren(target.wrapper);
      if (activate) {
        const scopedRelease = pendingScopedRelease;
        if (scopedRelease) adoptedScopedRelease = true;
        const customSession = target.createSession?.(scopedRelease);
        sessions.commit({
          id: state.format,
          dispose: () => {
            if (customSession) customSession.dispose();
            else {
              target?.dispose?.();
              scopedRelease?.();
            }
          },
          refreshLayout: customSession?.refreshLayout,
          onWheel: customSession?.onWheel,
        });
      } else {
        target.dispose?.();
        sessions.commit({ id: state.format, dispose: () => {} });
      }
      archiveAssetTracker.revokeStale(generation);
      summary.classList.remove("warning");
      summary.title = "";
      summary.textContent = state.format === "image" ? `${name} ${Math.round(nextImageZoom * 100)}%` : name;
      committed = true;
    };

    const preparedSourceText = typeof sourceText === "function" ? await sourceText() : sourceText;
    if (preparedSourceText !== undefined) {
      assetUrl = imageUrlFromText(preparedSourceText, mimeType);
      if (!retainAssetUrl(assetUrl, generation)) {
        assetUrl = null;
        discardTarget();
        return false;
      }
      target.setSource(assetUrl);
    } else if (archivePath && archiveEntry) {
      assetUrl = state.format === "image"
        ? await archiveAssetSession.imageUrlFromArchive(archivePath, archiveEntry, mimeType)
        : await imageUrlFromArchive(archivePath, archiveEntry, mimeType, viewerImageSourcePorts);
      if (!retainAssetUrl(assetUrl, generation)) {
        assetUrl = null;
        discardTarget();
        return false;
      }
      target.setSource(assetUrl);
    } else if (sourcePath && state.effectiveExtension) {
      assetUrl = await imageUrlFromFile(sourcePath, mimeType, viewerImageSourcePorts);
      if (!retainAssetUrl(assetUrl, generation)) {
        assetUrl = null;
        discardTarget();
        return false;
      }
      target.setSource(assetUrl);
    } else if (sourcePath && generation === renderGeneration) {
      if (prepareLocalUrl) {
        const prepared = await prepareLocalUrl(sourcePath, generation);
        if (!prepared || generation !== renderGeneration) {
          prepared?.release();
          discardTarget();
          return false;
        }
        pendingScopedRelease = prepared.release;
        target.setSource(prepared.url);
      } else {
        target.setSource(cacheBustFile
          ? imageUrlFromPathWithCacheBust(sourcePath, generation)
          : imageUrlFromPath(sourcePath));
      }
    } else {
      target.markFailure();
      if (generation === renderGeneration) commitTarget(false);
      else discardTarget();
      return committed;
    }
    const ready = await target.waitForReady?.();
    if (ready === false) target.markFailure();
    if (generation !== renderGeneration) {
      discardTarget();
      return false;
    }
    commitTarget(ready !== false);
    keepAssetUrl = ready !== false;
    return committed;
  } catch (error) {
    if (generation !== renderGeneration) {
      target?.dispose?.();
      target?.wrapper.remove();
      return false;
    }
    if (!target || committed) throw error;
    target.markFailure();
    target.wrapper.classList.remove("viewer-pending");
    content.replaceChildren(target.wrapper);
    target.dispose?.();
    sessions.commit({ id: state.format, dispose: () => {} });
    archiveAssetTracker.revokeStale(generation);
    summary.classList.remove("warning");
    summary.title = "";
    summary.textContent = name;
    committed = true;
    return true;
  } finally {
    if (pendingScopedRelease && (!adoptedScopedRelease || generation !== renderGeneration)) {
      pendingScopedRelease();
    }
    if (assetUrl && (!keepAssetUrl || generation !== renderGeneration)) {
      releaseAssetUrl(assetUrl);
    }
    finishRender(generation);
  }
}

async function renderImage(
  text: string,
  state: ViewerRenderState = currentViewerRenderState(),
  nextImageZoom = imageZoom,
): Promise<boolean> {
  const source = state.archiveEntry ?? state.sourcePath ?? "image";
  const name = basename(source);
  const classificationSource = state.effectiveExtension
    ? `${source}.${state.effectiveExtension}`
    : source;
  const mimeType = imageMimeType(classificationSource);
  const editedSvg = imageExtensionOf(classificationSource) === "svg" ? text : undefined;
  const previewSvg = editedSvg && isDiagramSvgPath(source) ? async () => {
    const readDiagramImage = createDiagramAssetReader(
      { sourcePath: state.sourcePath ?? state.archivePath ?? source, archivePath: state.archivePath, archiveEntry: state.archiveEntry },
      { readLocal: readDiagramAsset, readArchive: readArchiveAsset },
    );
    const preview = await composeDiagramPreview(editedSvg, (relative) => readDiagramImage(relative));
    return preview?.svg ?? editedSvg;
  } : editedSvg;
  return renderAssetPreview(name, mimeType, () => {
    const { wrapper, image } = createImagePreview(name);
    const disposePan = bindImagePan(image, content);
    return {
      wrapper,
      setSource: (url) => { image.src = url; },
      waitForReady: async () => {
        const ready = await waitForImageLayout(image);
        if (ready) setImageZoom(image, nextImageZoom);
        return ready;
      },
      markFailure: () => markImageLoadFailure(image, name),
      dispose: disposePan,
      createSession: () => ({
        dispose: disposePan,
        refreshLayout: () => { setImageZoom(image, imageZoom); },
        onWheel: (event) => {
          if (event.deltaY) {
            imageZoom = zoomImageByWheel(image, imageZoom, event.deltaY);
            const activeSource = currentArchiveEntry ?? currentSourcePath ?? "image";
            summary.textContent = `${basename(activeSource)} ${Math.round(imageZoom * 100)}%`;
          }
          return true;
        },
      }),
    };
  }, previewSvg, true, state, nextImageZoom);
}

function createOneShotReleaser(releaseAction: () => Promise<unknown>, warningMessage: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    void releaseAction().catch((error) => console.warn(warningMessage, error));
  };
}

async function renderPdf(
  _text: string,
  state: ViewerRenderState = currentViewerRenderState(),
): Promise<boolean> {
  const name = basename(state.archiveEntry ?? state.sourcePath ?? "document.pdf");
  return renderAssetPreview(name, "application/pdf", () => {
    const { wrapper, frame } = createPdfPreview(name);
    return {
      wrapper,
      setSource: (url) => { frame.src = url; },
      waitForReady: () => waitForFrameLayout(frame, renderAbortController.signal),
      markFailure: () => {
        markPdfLoadFailure(frame, name);
        replaceWithViewerError(wrapper, name);
      },
      dispose: () => frame.remove(),
      createSession: (scopedRelease) => ({
        dispose: () => {
          frame.remove();
          scopedRelease?.();
        },
      }),
    };
  }, undefined, false, state, imageZoom, async (sourcePath, generation) => {
    const id = window.crypto.randomUUID();
    await registerPdfPreview(id, sourcePath);
    const release = createOneShotReleaser(
      () => releasePdfPreview(id),
      "PDFプレビューを解放できませんでした",
    );
    if (generation !== renderGeneration) {
      release();
      return null;
    }
    return { url: `${convertFileSrc(id, "wasabi-pdf")}/document.pdf`, release };
  });
}

function htmlBaseUrl(sourcePath: string | null): string | null {
  if (!sourcePath) return null;
  try {
    return new URL(".", imageUrlFromPath(sourcePath)).toString();
  } catch {
    return null;
  }
}

async function renderHtml(
  text: string,
  state: ViewerRenderState = currentViewerRenderState(),
): Promise<boolean> {
  const generation = beginRender();
  const signal = renderAbortController.signal;
  let pendingHtmlRelease: (() => void) | null = null;
  let adoptedHtmlRelease = false;
  try {
    const sourcePath = state.sourcePath;
    const name = basename(sourcePath ?? state.archiveEntry ?? "document.html");
    let dynamicUrl: string | undefined;
    if (state.dynamicHtml) {
      const id = window.crypto.randomUUID();
      await registerHtmlPreview(id, text, state.archivePath ? null : sourcePath);
      const release = createOneShotReleaser(
        () => releaseHtmlPreview(id),
        "HTML プレビューを解放できませんでした",
      );
      pendingHtmlRelease = release;
      if (generation !== renderGeneration || signal.aborted) {
        return false;
      }
      dynamicUrl = `${convertFileSrc(id, "wasabi-html")}/__wasabipad_document__.html`;
    }
    const { wrapper } = createHtmlPreview({
      name,
      html: text,
      baseUrl: state.archivePath ? null : htmlBaseUrl(sourcePath),
      dynamicUrl,
      onContextMenu: (x, y) => {
        if (generation !== renderGeneration || !sourcePath) return;
        runViewerOperation("既定のブラウザで開けませんでした", () => showContextMenu(x, y));
      },
    });
    const frame = wrapper.querySelector<HTMLIFrameElement>(".viewer-html");
    wrapper.classList.add("viewer-pending");
    content.appendChild(wrapper);
    const ready = frame ? await waitForFrameLayout(frame, signal) : true;
    if (!ready) replaceWithViewerError(wrapper, name);
    if (generation !== renderGeneration) {
      wrapper.remove();
      return false;
    }
    wrapper.classList.remove("viewer-pending");
    content.replaceChildren(wrapper);
    const activeRelease = ready ? pendingHtmlRelease : null;
    if (activeRelease) adoptedHtmlRelease = true;
    sessions.commit({
      id: "html",
      dispose: () => activeRelease?.(),
    });
    revokeArchiveAssetUrls();
    summary.classList.remove("warning");
    summary.title = "";
    summary.textContent = name;
    return true;
  } finally {
    if (pendingHtmlRelease && !adoptedHtmlRelease) {
      pendingHtmlRelease();
    }
    finishRender(generation);
  }
}

async function renderExternalOutput(
  state: ViewerRenderState,
  requireLoadedOutput = false,
): Promise<boolean> {
  const outputPath = state.externalOutputPath;
  if (!outputPath) return false;
  const generation = beginRender();
  const renderSignal = renderAbortController.signal;
  let wrapper: HTMLElement | null = null;
  let disposePan: (() => void) | undefined;
  let pendingExternalHtmlRelease: (() => void) | null = null;
  let adoptedExternalHtmlRelease = false;
  try {
    const format = externalOutputFormatOf(outputPath);
    if (format === "html") {
      const id = window.crypto.randomUUID();
      await registerExternalHtmlPreview(id, outputPath);
      const release = createOneShotReleaser(
        () => releaseExternalHtmlPreview(id),
        "外部HTMLプレビューを解放できませんでした",
      );
      pendingExternalHtmlRelease = release;
      if (generation !== renderGeneration || renderSignal.aborted) {
        return false;
      }
      const preview = createTrustedExternalHtmlPreview(outputPath, id);
      wrapper = preview.wrapper;
      if (!await commitTrustedExternalHtmlPreview(
        content,
        wrapper,
        preview.frame,
        () => generation === renderGeneration,
        renderSignal,
      )) return false;
      adoptedExternalHtmlRelease = true;
      const navigationController = new AbortController();
      if (isInlineViewer && state.renderId) {
        bindExternalSourceNavigation(preview.frame, state.renderId, postToParent, navigationController.signal);
        bindExternalPreviewPreferences(preview.frame, state.renderId, postToParent, navigationController.signal);
      }
      sessions.commit({
        id: "external-output",
        dispose: () => {
          navigationController.abort();
          release();
        },
      });
    } else {
      let memoryPreviewId: string | undefined;
      if (isMemoryExternalOutputPath(outputPath)) {
        const id = window.crypto.randomUUID();
        await registerExternalHtmlPreview(id, outputPath);
        const release = createOneShotReleaser(
          () => releaseExternalHtmlPreview(id),
          "外部メモリSVGプレビューを解放できませんでした",
        );
        pendingExternalHtmlRelease = release;
        if (generation !== renderGeneration || renderSignal.aborted) {
          return false;
        }
        memoryPreviewId = id;
      }
      const source = resolveExternalOutputSource(outputPath, memoryPreviewId);
      const preview = createImagePreview(basename(outputPath));
      wrapper = preview.wrapper;
      disposePan = bindImagePan(preview.image, content);
      wrapper.classList.add("viewer-pending");
      content.appendChild(wrapper);
      preview.image.src = source.url;
      const ready = await waitForImageLayout(preview.image);
      if (!ready && requireLoadedOutput) {
        disposePan?.();
        wrapper.remove();
        return false;
      }
      if (!ready) markImageLoadFailure(preview.image, basename(outputPath));
      if (generation !== renderGeneration) {
        disposePan?.();
        wrapper.remove();
        return false;
      }
      wrapper.classList.remove("viewer-pending");
      content.replaceChildren(wrapper);
      const activeRelease = pendingExternalHtmlRelease;
      if (activeRelease) adoptedExternalHtmlRelease = true;
      const activePan = disposePan;
      sessions.commit({
        id: "external-output",
        dispose: () => {
          activePan?.();
          activeRelease?.();
        },
      });
    }
    revokeArchiveAssetUrls();
    summary.classList.remove("warning");
    summary.title = "";
    summary.textContent = basename(outputPath);
    return true;
  } catch (error) {
    if (generation !== renderGeneration || requireLoadedOutput) {
      disposePan?.();
      wrapper?.remove();
      return false;
    }
    if (wrapper) {
      wrapper.classList.remove("viewer-pending");
      replaceWithViewerError(wrapper, basename(outputPath));
      content.replaceChildren(wrapper);
      sessions.commit({ id: "external-output", dispose: () => {} });
      summary.classList.add("warning");
      summary.textContent = String(error);
      return true;
    }
    throw error;
  } finally {
    if (pendingExternalHtmlRelease && !adoptedExternalHtmlRelease) {
      pendingExternalHtmlRelease();
    }
    finishRender(generation);
  }
}

type ViewerStateRenderer = (
  text: string,
  state: ViewerRenderState,
  nextImageZoom: number,
) => boolean | Promise<boolean>;

const VIEWER_RENDERERS: Record<ViewerFormat, ViewerStateRenderer> = {
  csv: (text, state) => csvController.render(text, state),
  markdown: (text, state) => markdownController.render(text, state),
  image: renderImage,
  pdf: renderPdf,
  html: renderHtml,
  sqlite: (_text, state) => renderSqliteSession(sessionHost, state, {
    read: readSqlitePreview,
    getRowLimit: () => getSetting("sqlitePreviewRows"),
  }),
  video: (_text, state) => renderVideoSession(sessionHost, state),
  office: (_text, state) => renderOfficeSession(sessionHost, state, {
    readPreview: readOfficePreview,
    readSheetRange: readOfficeSheetRange,
    readMedia: readOfficeMedia,
    searchOffice: searchOfficePreview,
    releaseSession: releaseOfficeSession,
    openExternalUrl,
  }),
  git: (text, state) => renderGitSession(
    sessionHost,
    text,
    state,
    {
      history: readGitHistory,
      files: readGitFiles,
      diff: readGitTextDiff,
      branches: readGitBranches,
      worktreeFiles: readGitWorktreeFiles,
      worktreeDiff: readGitWorktreeTextDiff,
      getRatio: () => getSetting("gitPreviewRatio"),
      saveRatio: (ratio) => setSetting("gitPreviewRatio", ratio),
    },
    (event, target) => {
      const gitFile = target.closest<HTMLButtonElement>("button[data-file][data-commit]");
      if (!gitFile) return false;
      event.preventDefault();
      showContextMenu(event.clientX, event.clientY, gitFile);
      return true;
    },
  ),
  binary: (text, state) => renderBinarySession(sessionHost, text, state, {
    probe: () => probeBinaryPreview(state.sourcePath, state.archivePath, state.archiveEntry),
    readChunk: (offset, length) =>
      readBinaryChunk(state.sourcePath, state.archivePath, state.archiveEntry, offset, length),
    search: (needle, fromOffset, forward) =>
      searchBinaryPreview(
        state.sourcePath,
        state.archivePath,
        state.archiveEntry,
        Array.from(needle),
        fromOffset,
        forward,
      ),
  }),
  diff: (text, state) => renderDiffSession(sessionHost, text, state, {
    pickTargetFile: (defaultDir) => pickDiffTargetFile(defaultDir),
    computeDiff: (docText, targetPath, fullContext, swapSides) =>
      diffTextWithFile(docText, targetPath, fullContext, swapSides),
  }),
};

async function renderViewerState(
  state: ViewerRenderState,
  nextImageZoom: number,
  requireLoadedOutput = false,
): Promise<boolean> {
  if (viewerDisposed) return false;
  if (sessions.current()?.id === "video") {
    sessions.disposeActive();
  }
  if (state.commandOutput?.status === "loading") {
    return renderCommandOutputLoadingSession(sessionHost, state.commandOutput.command_label);
  }
  if (state.commandOutput?.status === "error") {
    return renderCommandOutputErrorSession(sessionHost, state.commandOutput);
  }
  if (state.externalOutputPath) return renderExternalOutput(state, requireLoadedOutput);
  return VIEWER_RENDERERS[state.format](state.text, state, nextImageZoom);
}

function renderCurrentViewer(): Promise<boolean> {
  if (viewerDisposed) return Promise.resolve(false);
  return renderViewerState(currentViewerRenderState(), imageZoom);
}

async function renderPayload(
  payload: ViewerPayload,
  requireLoadedOutput = false,
  renderId?: string,
  inlineHtmlMode?: boolean,
  nextCsvEditToken?: number,
  diffTargetPath?: string | null,
  diffDocError?: TextDiffResult | null,
  nextMarkdownEditToken?: number,
  nextMarkdownEditable?: boolean,
  scrollMode?: PreviewScrollMode,
): Promise<boolean> {
  if (!isViewerPayload(payload)) throw new Error("ビューのデータが不正です");
  const previousState = currentViewerRenderState();
  const sourceChanged = payload.source_path !== previousState.sourcePath
    || payload.effective_extension !== previousState.effectiveExtension
    || payload.archive_path !== previousState.archivePath
    || payload.archive_entry !== previousState.archiveEntry
    || (payload.external_output_path ?? null) !== previousState.externalOutputPath;
  const nextDynamicHtml = inlineHtmlMode !== undefined
    ? inlineHtmlMode
    : sourceChanged
      ? false
      : previousState.dynamicHtml;
  const nextState = viewerRenderStateOf(payload, renderId, nextDynamicHtml, diffTargetPath, diffDocError, scrollMode);
  const formatChanged = nextState.format !== previousState.format;
  const markdownPrep = markdownController.prepareForPayload(
    nextState,
    previousState,
    formatChanged,
    sourceChanged,
    nextMarkdownEditToken,
    nextMarkdownEditable,
  );
  if (markdownPrep.handledIncrementally) {
    publishViewerRenderState(nextState, imageZoom);
    return true;
  }
  sessions.disposeIfDifferentFormat(nextState.format, sourceChanged);
  const nextImageZoom = sourceChanged ? DEFAULT_IMAGE_ZOOM : imageZoom;
  if (sourceChanged) archiveAssetSession.clearCachedAssets();
  const committed = await renderViewerState(nextState, nextImageZoom, requireLoadedOutput);
  if (viewerDisposed || !committed) {
    return false;
  }
  csvController.onPublished(nextState, formatChanged || sourceChanged, nextCsvEditToken);
  publishViewerRenderState(nextState, nextImageZoom);
  return true;
}

function showContextMenu(x: number, y: number, gitFile?: HTMLButtonElement) {
  contextMenu.replaceChildren();
  if (gitFile && currentFormat === "git" && currentSourcePath && !gitFile.closest("[inert]")) {
    const { file, commit } = gitFile.dataset;
    const path = currentSourcePath;
    const token = JSON.parse(currentText).token;
    contextMenu.append(createViewerNewTabMenuItem(() => {
      contextMenu.hidden = true;
      if (gitFile.isConnected && !gitFile.closest("[inert]")) {
        postToParent({ type: INLINE_PREVIEW_MESSAGES.GIT_OPEN_FILE_MESSAGE, token, path, commit, file });
      }
    }));
  }
  const formatSpec = viewerFormatSpec(currentFormat);
  if (formatSpec.supportsDelimiter) {
    contextMenu.appendChild(createViewerDelimiterMenuItem(() => {
      contextMenu.hidden = true;
      runViewerOperation("区切り文字設定を開けませんでした", () => csvController.openDelimiterDialog());
    }));
  }
  if (formatSpec.supportsChart) {
    contextMenu.appendChild(createViewerChartMenuItem(() => {
      contextMenu.hidden = true;
      runViewerOperation("グラフ設定を開けませんでした", () => csvController.openChartDialog());
    }));
  }
  if (formatSpec.supportsDefaultBrowser && currentSourcePath && !currentExternalOutputPath) {
    const path = currentSourcePath;
    contextMenu.appendChild(createViewerBrowserMenuItem(() => {
      contextMenu.hidden = true;
      runViewerOperation(
        "既定のブラウザで開けませんでした",
        () => openInDefaultBrowser(path, currentEffectiveExtension),
      );
    }));
  }
  if (!contextMenu.childElementCount) {
    contextMenu.hidden = true;
    return;
  }
  contextMenu.hidden = false;
  contextMenu.style.left = "0";
  contextMenu.style.top = "0";
  const rect = contextMenu.getBoundingClientRect();
  contextMenu.style.left = `${Math.min(x, window.innerWidth - rect.width - 4)}px`;
  contextMenu.style.top = `${Math.min(y, window.innerHeight - rect.height - 4)}px`;
}

function handleInlineMessage(data: Record<string, unknown>) {
  if (data.type === INLINE_PREVIEW_MESSAGES.OUTPUT_FOLDER_STATE_MESSAGE) {
    if (typeof data.available !== "boolean") return;
    outputFolderAvailable = data.available;
    syncPreviewStatus();
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.EXTERNAL_SAVE_STATE_MESSAGE) {
    const sourceKind = data.sourceKind;
    if ((sourceKind !== null && sourceKind !== "temporary" && sourceKind !== "saved" && sourceKind !== "sibling")
      || typeof data.saving !== "boolean") return;
    externalSourceKind = sourceKind;
    externalSaving = data.saving;
    syncPreviewStatus();
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.PREVIEW_STATUS_MESSAGE) {
    const status = data.status as PreviewStatus | null;
    if (status !== null && (typeof status?.message !== "string" || typeof status?.busy !== "boolean"
      || (status.kind !== undefined && status.kind !== "standard" && status.kind !== "external")
      || (status.error !== undefined && typeof status.error !== "boolean"))) return;
    previewStatus = status;
    syncPreviewStatus();
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE) {
    if (typeof data.visible !== "boolean" || typeof data.reset !== "boolean") return;
    previewVisible = data.visible;
    sessions.current()?.setVisible?.(previewVisible, data.reset);
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE) {
    const active = sessions.current();
    if (active?.refresh) runViewerOperation("Git履歴を更新できませんでした", () => active.refresh!());
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE) {
    if (!isViewerPayload(data.payload)) return;
    const nextCsvEditToken = typeof data.csv_edit_token === "number" ? data.csv_edit_token : undefined;
    const diffTargetPath = typeof data.diff_target_path === "string" ? data.diff_target_path : undefined;
    const diffDocError = data.diff_doc_error && typeof data.diff_doc_error === "object"
      ? data.diff_doc_error as TextDiffResult
      : undefined;
    const nextMarkdownEditToken = typeof data.markdown_edit_token === "number" ? data.markdown_edit_token : undefined;
    const nextMarkdownEditable = typeof data.markdown_editable === "boolean" ? data.markdown_editable : undefined;
    const scrollMode = data.scroll_mode === "nearest" || data.scroll_mode === "center" || data.scroll_mode === "none"
      ? data.scroll_mode
      : undefined;
    const renderId = data.render_id;
    if (typeof renderId === "string") {
      runViewerOperation("ビューを更新できませんでした", async () => {
        try {
          const rendered = await renderPayload(
            data.payload as ViewerPayload,
            true,
            renderId,
            data.dynamic_html === true,
            nextCsvEditToken,
            diffTargetPath,
            diffDocError,
            nextMarkdownEditToken,
            nextMarkdownEditable,
            scrollMode,
          );
          postToParent({
            type: rendered
              ? INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE
              : INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,
            render_id: renderId,
          });
        } catch (error) {
          postToParent({
            type: INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,
            render_id: renderId,
          });
          throw error;
        }
      });
      return;
    }
    runViewerOperation("ビューを更新できませんでした", () =>
      renderPayload(
        data.payload as ViewerPayload,
        false,
        undefined,
        data.dynamic_html === true,
        nextCsvEditToken,
        diffTargetPath,
        diffDocError,
        nextMarkdownEditToken,
        nextMarkdownEditable,
        scrollMode,
      ));
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE) {
    if (typeof data.render_id !== "string") return;
    const generation = beginRender();
    sessions.disposeActive();
    revokeArchiveAssetUrls();
    archiveAssetSession.clearCachedAssets();
    csvController.onClear();
    markdownController.onClear();
    content.replaceChildren();
    previewRefreshButton.hidden = true;
    externalSourceKind = null;
    externalSaving = false;
    externalSavedBadge.hidden = true;
    externalSaveButton.hidden = true;
    externalSaveButton.disabled = true;
    summary.classList.remove("warning");
    summary.textContent = "";
    finishRender(generation);
    postToParent({
      type: INLINE_PREVIEW_MESSAGES.CLEARED_MESSAGE,
      render_id: data.render_id,
    });
    return;
  }
  if (markdownController.onMessage(data)) return;
  if (csvController.onMessage(data)) return;
  if (data.type === INLINE_PREVIEW_MESSAGES.PREVIEW_CACHE_DIRECTORY_MESSAGE) {
    const directory = data.directory;
    if (directory !== null && typeof directory !== "string") return;
    previewCacheDirectory = directory && directory.trim().length > 0 ? directory : null;
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.STANDARD_PREVIEWS_MESSAGE) {
    if (data.enabled && typeof data.enabled === "object") {
      enabledStandardPreviews = { ...DEFAULT_ENABLED_STANDARD_PREVIEWS, ...(data.enabled as Partial<EnabledStandardPreviews>) };
      const state = currentViewerRenderState();
      syncViewerFormatButtons(
        formatButtons,
        state.format,
        classificationSourceOf(state),
        state.archivePath !== null || state.archiveEntry !== null,
        enabledStandardPreviews,
      );
    }
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.FONT_MESSAGE) {
    if (typeof data.family !== "string") return;
    applyFontFamily(data.family, false);
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.FONT_SIZE_MESSAGE) {
    if (typeof data.size !== "number") return;
    applyFontSize(data.size, false);
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE) {
    if (typeof data.fullscreen !== "boolean") return;
    setFullscreenButton(data.fullscreen);
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.FOCUS_CLOSE_MESSAGE) {
    previewCloseButton.focus();
    return;
  }
  if (data.type === INLINE_PREVIEW_MESSAGES.FIND_MESSAGE) {
    sessions.current()?.openFind?.();
  }
}

async function start() {
  try {
    if (isInlineViewer) document.body.classList.add("inline-viewer");
    applyTheme();
    if (!isInlineViewer) {
      windowControls = new WindowControls(document.body, win!, title, {
        onError: reportWindowError,
        onGeometryChange: () => viewerLayoutCoordinator?.request(),
        onStateChange: (state) => {
          if (state !== "minimized") viewerLayoutCoordinator?.request();
        },
      });
    }
    const notifyFormatChange = (format: ViewerFormat) => {
      runViewerOperation("表示形式を変更できませんでした", () => {
        if (!isInlineViewer || !isViewerFormat(format)) return;
        postToParent({
          type: INLINE_PREVIEW_MESSAGES.FORMAT_CHANGE_MESSAGE,
          format,
        });
      });
    };
    createViewerFormatButtons(formatButtons, notifyFormatChange, viewerDomListeners.signal);
    bindViewerControls();
    applyFont(fontFamily, fontSize, false);
    markdownController.initializeStyles();
    themeButton.addEventListener("click", () => {
      runViewerOperation("配色を変更できませんでした", () => {
        applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
      });
    }, { signal: viewerDomListeners.signal });
    content.addEventListener("contextmenu", (event) => {
      if (content.classList.contains("viewer-loading")) return;
      const target = event.target as Element;
      if (sessions.current()?.handleContextMenu?.(event, target)) return;
      if (viewerFormatSpec(currentFormat).supportsChart && target.closest(".viewer-grid")) {
        event.preventDefault();
        runViewerOperation("グラフメニューを表示できませんでした", () => showContextMenu(event.clientX, event.clientY));
      } else if (viewerFormatSpec(currentFormat).supportsDefaultBrowser
        && currentSourcePath && !currentExternalOutputPath && target.closest(".viewer-html-wrap")) {
        event.preventDefault();
        runViewerOperation("HTMLメニューを表示できませんでした", () => showContextMenu(event.clientX, event.clientY));
      }
    }, { signal: viewerDomListeners.signal });
    document.addEventListener("mousedown", (event) => {
      if (!contextMenu.contains(event.target as Node)) contextMenu.hidden = true;
    }, { signal: viewerDomListeners.signal });
    // PDF/画像の資産取得を待つ間も、空のビューア（読込み中…）を先に表示する。
    if (!isInlineViewer) await win!.show();
    if (isInlineViewer) {
      window.addEventListener("message", (event) => {
        if (event.source !== window.parent || event.origin !== window.location.origin) return;
        const envelope = decodeInlinePreviewEnvelope(event.data);
        if (envelope) {
          handleInlineMessage(envelope);
        }
      }, { signal: viewerDomListeners.signal });
      postToParent({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
    } else {
      viewerUpdateListener.set(await listen<ViewerPayload>(EVENT_NAMES.viewerUpdate, (event) => {
        runViewerOperation("ビューを更新できませんでした", () => renderPayload(event.payload));
      }));
      viewerFindListener.set(await listen(EVENT_NAMES.viewerFind, () => {
        sessions.current()?.openFind?.();
      }));
      await renderPayload(await takeViewerPayload(win!.label));
    }
    viewerLayoutCoordinator?.refresh();
    viewerLayoutCoordinator?.request();
  } catch (error) {
    disposeViewer();
    title.textContent = "表示できませんでした";
    const message = document.createElement("p");
    message.className = "viewer-error";
    message.textContent = String(error);
    content.replaceChildren(message);
    if (!isInlineViewer) {
      try {
        await win!.show();
      } catch (showError) {
        reportWindowError("ビューを表示できませんでした", showError);
      }
    }
  }
}

window.addEventListener("beforeunload", disposeViewer, { once: true, signal: viewerDomListeners.signal });
window.addEventListener("storage", (event) => {
  if (event.key === THEME_STORAGE_KEY) {
    runViewerOperation("配色を同期できませんでした", () => applyTheme(event.newValue));
  }
}, { signal: viewerDomListeners.signal });

void start().catch((error) => {
  console.error("ビューの起動処理に失敗しました", error);
});
