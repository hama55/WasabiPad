import "katex/dist/katex.min.css";
import { getCurrentWindow, listen } from "./platform";
import {
  EVENT_NAMES,
  openExternalUrl,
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
  type TextDiffResult,
  type CommandOutputPreviewState,
  type ViewerFormat,
  type ViewerPayload,
} from "./api";
import { isArchiveFormat } from "./generated/Protocol";
import {
  DEFAULT_ENABLED_STANDARD_PREVIEWS,
  isViewerFormat,
  viewerFormatSpec,
  type EnabledStandardPreviews,
} from "./viewer/viewer-formats";
import { getSetting, initSettings, setSetting } from "./settings/settings";
import { THEME_STORAGE_KEY } from "./settings/theme";
import { showError } from "./shared/dialogs";
import { WindowControls } from "./settings/window-controls";
import { reportWindowOperationError, runWindowOperation } from "./settings/window-operation";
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
  revokeImageUrl,
} from "./viewer/viewer-image-source";
import { DEFAULT_IMAGE_ZOOM } from "./viewer/viewer-image";
import {
  createViewerAssetRenderer,
  waitForImageLayout,
  type AssetPreviewTarget,
} from "./viewer/viewer-asset-renderer";
import { createAsyncUnlisten } from "./shared/async-unlisten";
import type { ViewerSelectionWithCaret } from "./viewer/viewer-selection";
import { createViewerFormatButtons, syncViewerActionButtons, syncViewerFormatButtons } from "./viewer/viewer-format-buttons";
import { ViewerAssetTracker } from "./viewer/viewer-asset-tracker";
import { createViewerChrome } from "./viewer/viewer-chrome";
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

const viewerChrome = createViewerChrome({
  content,
  contextMenu,
  fontButton,
  fontSizeButton,
  fullscreenButton,
  themeButton,
  previewCloseButton,
  previewRefreshButton,
  outputFolderButton,
  isInlineViewer,
  domSignal: viewerDomListeners.signal,
  sessions,
  getFontFamily: () => fontFamily,
  setFontFamily: (family) => { fontFamily = family; },
  getFontSize: () => fontSize,
  setFontSize: (size) => { fontSize = size; },
  getCurrentState: () => ({
    format: currentFormat,
    text: currentText,
    sourcePath: currentSourcePath,
    effectiveExtension: currentEffectiveExtension,
    externalOutputPath: currentExternalOutputPath,
    previewStatus,
  }),
  refreshChart: () => csvController.refreshChart(),
  openDelimiterDialog: () => csvController.openDelimiterDialog(),
  openChartDialog: () => csvController.openChartDialog(),
  postToParent,
  runViewerOperation,
});

const {
  applyFontFamily,
  applyFontSize,
  applyFont,
  setFullscreenButton,
  applyTheme,
  bindViewerControls,
  showContextMenu,
} = viewerChrome;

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

const assetRenderer = createViewerAssetRenderer({
  content,
  summary,
  isInlineViewer,
  commitSession: (session) => sessions.commit(session),
  archiveAssetSession,
  archiveAssetTracker,
  viewerImageSourcePorts,
  beginRender,
  finishRender,
  getRenderGeneration: () => renderGeneration,
  getRenderAbortSignal: () => renderAbortController.signal,
  retainAssetUrl,
  releaseAssetUrl,
  revokeArchiveAssetUrls,
  getImageZoom: () => imageZoom,
  setImageZoom: (zoom) => { imageZoom = zoom; },
  getActiveImageSource: () => currentArchiveEntry ?? currentSourcePath ?? "image",
  postToParent,
  runViewerOperation,
  showContextMenu,
  replaceWithViewerError,
});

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
  try {
    return await assetRenderer.renderAssetPreviewBody(
      generation,
      name,
      mimeType,
      createTarget,
      sourceText,
      cacheBustFile,
      state,
      nextImageZoom,
      prepareLocalUrl,
    );
  } finally {
    finishRender(generation);
  }
}

async function renderImage(
  text: string,
  state: ViewerRenderState = currentViewerRenderState(),
  nextImageZoom = imageZoom,
): Promise<boolean> {
  return assetRenderer.renderImage(text, state, nextImageZoom, renderAssetPreview);
}

async function renderPdf(
  _text: string,
  state: ViewerRenderState = currentViewerRenderState(),
): Promise<boolean> {
  return assetRenderer.renderPdf(state, renderAssetPreview);
}

async function renderHtml(
  text: string,
  state: ViewerRenderState = currentViewerRenderState(),
): Promise<boolean> {
  return assetRenderer.renderHtml(text, state);
}

async function renderExternalOutput(
  state: ViewerRenderState,
  requireLoadedOutput = false,
): Promise<boolean> {
  return assetRenderer.renderExternalOutput(state, requireLoadedOutput);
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
