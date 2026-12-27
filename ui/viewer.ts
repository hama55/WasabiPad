import "katex/dist/katex.min.css";
import { getCurrentWindow, listen } from "./platform";
import {
  EVENT_NAMES,
  takeViewerPayload,
  type CommandOutputPreviewState,
  type TextDiffResult,
  type ViewerFormat,
  type ViewerPayload,
} from "./api";
import {
  isViewerFormat,
  viewerFormatSpec,
  type EnabledStandardPreviews,
} from "./shared/viewer-formats";
import { getSetting, initSettings } from "./settings/settings";
import { THEME_STORAGE_KEY } from "./settings/theme";
import { showError } from "./shared/dialogs";
import { WindowControls } from "./settings/window-controls";
import { reportWindowOperationError, runWindowOperation } from "./settings/window-operation";
import {
  decodeHostToViewerMessage,
  INLINE_PREVIEW_MESSAGES,
  type ExternalPreviewHeaderSourceKind,
  type PreviewScrollMode,
  type PreviewStatus,
  type ViewerSelectionWithCaret,
  type ViewerToHostMessage,
} from "./shared/inline-preview-protocol";
import { isViewerPayload } from "./shared/viewer-payload";
import {
  createArchiveAssetSession,
  createDefaultImageAssetSourcePorts,
  revokeImageUrl,
} from "./viewer/viewer-image-source";
import { DEFAULT_IMAGE_ZOOM } from "./viewer/viewer-image";
import {
  createViewerAssetRenderer,
  waitForImageLayout,
} from "./viewer/viewer-asset-renderer";
import { createAsyncUnlisten } from "./shared/async-unlisten";
import { createViewerFormatButtons, syncViewerActionButtons, syncViewerFormatButtons } from "./viewer/viewer-format-buttons";
import { ViewerAssetTracker } from "./viewer/viewer-asset-tracker";
import { createViewerChrome } from "./viewer/viewer-chrome";
import { type WindowLayoutCoordinator, type WindowViewport } from "./settings/window-layout";
import { createWindowLayoutRuntime, type WindowLayoutRuntime } from "./settings/window-layout-runtime";
import {
  ViewerSessionManager,
  type ViewerRenderState,
  type ViewerSessionHost,
} from "./viewer/viewer-controller";
import { createViewerCsvController } from "./viewer/viewer-csv-controller";
import { createViewerMarkdownController } from "./viewer/viewer-markdown-controller";
import { queryViewerDom } from "./viewer/viewer-dom";
import {
  classificationSourceOf,
  syncHtmlModeButton,
  syncPreviewStatus,
  viewerRenderStateOf,
} from "./viewer/viewer-status-sync";
import { createViewerRendererRegistry } from "./viewer/viewer-renderers";
import { createViewerInlineMessageRouter } from "./viewer/viewer-inline-router";
import { comparablePath } from "./shared/path";

export async function bootstrapViewer(): Promise<void> {
  await initSettings((error) => showError("設定を読み込めませんでした", error));

  const isInlineViewer = new URLSearchParams(window.location.search).get("inline") === "1";
  const win = isInlineViewer ? null : getCurrentWindow();
  const dom = queryViewerDom(document);
  const {
    content,
    viewerMain,
    title,
    formatButtons,
    actionButtons,
    fullscreenButton,
    expandButton,
    previewCloseButton,
    previewRefreshButton,
    htmlModeButton,
    outputFolderButton,
    externalSavedBadge,
    externalSaveButton,
    summary,
    themeButton,
    fontButton,
    fontSizeButton,
    contextMenu,
    chartPanel,
    chartTitle,
    chartCanvas,
    chartCloseButton,
  } = dom;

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
  let gitFileState: { sourcePath: string | null; available: boolean } = { sourcePath: null, available: false };

  function gitFileAvailableFor(state: ViewerRenderState): boolean {
    return state.sourcePath !== null
      && state.archivePath === null
      && state.archiveEntry === null
      && gitFileState.sourcePath !== null
      && comparablePath(state.sourcePath) === comparablePath(gitFileState.sourcePath)
      && gitFileState.available;
  }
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

  function refreshPreviewStatus() {
    syncPreviewStatus(dom, {
      isInlineViewer,
      currentFormat,
      currentExternalOutputPath,
      currentCommandOutput,
      dynamicHtml,
      outputFolderAvailable,
      externalSourceKind,
      externalSaving,
      previewStatus,
    });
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

  function postToParent(message: ViewerToHostMessage) {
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
    chartCloseButton,
    domSignal: viewerDomListeners.signal,
    getCurrentState: currentViewerRenderState,
    postToParent: (message) => postToParent(message as ViewerToHostMessage),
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
    postToParent: (message) => postToParent(message as ViewerToHostMessage),
    runOperation: runViewerOperation,
    renderCurrentViewer: () => renderCurrentViewer(),
    retainAssetUrl,
    releaseAssetUrl,
    revokeStaleArchiveAssets: (generation) => archiveAssetTracker.revokeStale(generation),
    waitForImageLayout,
  });

  function publishViewerRenderState(state: ViewerRenderState, nextImageZoom: number) {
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
    refreshPreviewStatus();
    imageZoom = nextImageZoom;
    syncViewerFormatButtons(
      formatButtons,
      state.format,
      classificationSourceOf(state),
      state.archivePath !== null || state.archiveEntry !== null,
      enabledStandardPreviews,
      gitFileAvailableFor(state),
    );
    syncHtmlModeButton(dom, currentFormat, currentExternalOutputPath, dynamicHtml);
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
    expandButton,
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
    postToParent: (message) => postToParent(message as ViewerToHostMessage),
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

  viewerLayoutRuntime = createWindowLayoutRuntime(window, {
    measure: (): WindowViewport => {
      const rect = viewerMain.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    },
    apply: () => runViewerOperation("ビューのレイアウトを更新できませんでした", () => {
      sessions.current()?.refreshLayout?.();
    }),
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
    postToParent: (message) => postToParent(message as ViewerToHostMessage),
    runViewerOperation,
    showContextMenu,
    replaceWithViewerError,
  });

  const rendererRegistry = createViewerRendererRegistry({
    sessionHost,
    sessions,
    isDisposed: () => viewerDisposed,
    renderCsv: (text, state) => csvController.render(text, state),
    renderMarkdown: (text, state) => markdownController.render(text, state),
    renderImage: (text, state, nextImageZoom) => assetRenderer.renderImage(text, state, nextImageZoom),
    renderPdf: (state) => assetRenderer.renderPdf(state),
    renderHtml: (text, state) => assetRenderer.renderHtml(text, state),
    renderExternalOutput: (state, requireLoadedOutput) => assetRenderer.renderExternalOutput(state, requireLoadedOutput),
    showContextMenu,
  });

  function renderViewerState(
    state: ViewerRenderState,
    nextImageZoom: number,
    requireLoadedOutput = false,
  ): Promise<boolean> {
    return rendererRegistry.renderState(state, nextImageZoom, requireLoadedOutput);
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

  const handleInlineMessage = createViewerInlineMessageRouter({
    content,
    summary,
    formatButtons,
    previewCloseButton,
    previewRefreshButton,
    externalSavedBadge,
    externalSaveButton,
    sessions,
    beginRender,
    finishRender,
    revokeArchiveAssetUrls,
    clearCachedAssets: () => archiveAssetSession.clearCachedAssets(),
    onResetState: () => {
      currentText = "";
      currentSelection = null;
      currentSourcePath = null;
      currentEffectiveExtension = null;
      currentArchivePath = null;
      currentArchiveEntry = null;
      currentExternalOutputPath = null;
      currentWindowTitle = null;
      currentCommandOutput = null;
      currentExternalRenderId = undefined;
      gitFileState = { sourcePath: null, available: false };
    },
    onCsvClear: () => csvController.onClear(),
    onMarkdownClear: () => markdownController.onClear(),
    onMarkdownMessage: (message) => markdownController.onMessage(message),
    onCsvMessage: (message) => csvController.onMessage(message),
    setOutputFolderAvailable: (available) => { outputFolderAvailable = available; },
    setExternalSaveState: (sourceKind, saving) => {
      externalSourceKind = sourceKind;
      externalSaving = saving;
    },
    setPreviewStatus: (status) => { previewStatus = status; },
    setPreviewVisible: (visible) => { previewVisible = visible; },
    setPreviewCacheDirectory: (directory) => { previewCacheDirectory = directory; },
    setEnabledStandardPreviews: (enabled) => { enabledStandardPreviews = enabled; },
    setGitFileState: (next) => {
      gitFileState = next;
      const state = currentViewerRenderState();
      syncViewerFormatButtons(
        formatButtons,
        state.format,
        classificationSourceOf(state),
        state.archivePath !== null || state.archiveEntry !== null,
        enabledStandardPreviews,
        gitFileAvailableFor(state),
      );
    },
    isGitFileAvailable: () => gitFileAvailableFor(currentViewerRenderState()),
    getCurrentState: currentViewerRenderState,
    syncPreviewStatus: refreshPreviewStatus,
    applyFontFamily,
    applyFontSize,
    setFullscreenButton,
    renderPayload,
    postToParent,
    runViewerOperation,
  });

  async function start() {
    try {
      if (isInlineViewer) {
        document.body.classList.add("inline-viewer");
        let lastActivitySentAt = -Infinity;
        const notifyActivity = () => {
          const now = Date.now();
          if (now - lastActivitySentAt < 1000) return;
          lastActivitySentAt = now;
          postToParent({ type: INLINE_PREVIEW_MESSAGES.USER_ACTIVITY_MESSAGE });
        };
        const activityOptions: AddEventListenerOptions = {
          capture: true,
          passive: true,
          signal: viewerDomListeners.signal,
        };
        for (const eventName of ["keydown", "mousedown", "pointerdown", "wheel", "scroll"] as const) {
          window.addEventListener(eventName, notifyActivity, activityOptions);
        }
      }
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
          const message = decodeHostToViewerMessage(event.data);
          if (message) {
            handleInlineMessage(message);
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

  await start().catch((error) => {
    console.error("ビューの起動処理に失敗しました", error);
  });
}

void bootstrapViewer();
