// アプリの組み立て場所。ここでは部品の生成と配線だけを行い、
// 文書の状態は DocumentController、画面の状態は各部品が持つ。
import {
  desktopDir,
  documentDir,
  getCurrentWindow,
  writeClipboardText,
} from "./platform";
import * as api from "./api";
import { EditingSurfaceHost } from "./app/editing-surface-host";
import { createEditingSurfaceWiring } from "./app/editing-surface-wiring";
import { createSettingsWiring } from "./app/settings-wiring";
import { createWorkspaceWiring } from "./app/workspace-wiring";
import { createDocumentWatchWiring } from "./app/document-watch-wiring";
import { createAppEvents } from "./app/app-events";
import { createConfidentialArchiveAutoClose } from "./app/confidential-archive-auto-close";
import { WindowChrome } from "./settings/window-chrome";
import { revealInExplorer } from "./workspace/folder-actions";
import { showError } from "./shared/dialogs";
import { confirmMessage, promptFields, showLog } from "./shared/prompt";
import { TabManager } from "./document/tabs";
import { flushSettings, getSetting, initSettings, setSetting } from "./settings/settings";
import { runAsyncBoundary, reportUnhandledRejection } from "./shared/async-boundary";
import { openPath as openPathInTabs } from "./workspace/path-opener";
import { runAppStartup } from "./settings/app-startup";
import {
  PREVIEW_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  PANE_SPLITTER_WIDTH,
} from "./shared/preview-layout";
import { PREVIEW_TOGGLE_DEFAULT_WIDTH } from "./preview/pane-toggle";
import { reportErrorSafely } from "./shared/report-error";
import { canCloseWindow } from "./settings/close-request";
import { type WindowViewport } from "./settings/window-layout";
import { createWindowLayoutRuntime, type WindowLayoutRuntime } from "./settings/window-layout-runtime";
import { createPaneLayoutController } from "./preview/pane-layout-controller";
import { createPreviewController } from "./preview/preview-controller";

export async function bootstrapApp(): Promise<void> {
  const win = getCurrentWindow();
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const externalPreviewLogButton = $("external-preview-log");
  let externalPreviewLastLog: string | null = null;

  function setExternalPreviewLog(log: string | null) {
    externalPreviewLastLog = log;
    externalPreviewLogButton.hidden = log === null;
  }

  externalPreviewLogButton.addEventListener("click", () => {
    if (externalPreviewLastLog !== null) {
      void showLog("外部プレビュー実行ログ", externalPreviewLastLog);
    }
  });

  window.addEventListener("error", () => runBackground("画面を再表示できませんでした", () => win.show()), { once: true });
  window.addEventListener("unhandledrejection", (event) => {
    reportUnhandledRejection(event, (error) => reportBackgroundError("予期しない非同期エラーが発生しました", error));
  });

  // 以降のモジュール初期化は設定値を同期的に読むため、ここで一度だけ待つ
  await initSettings((error) => reportBackgroundError("設定を読み込めませんでした", error));
  try {
    await api.externalPreviewCleanupStale(getSetting("externalPreviewTemporaryDirectories"));
  } catch (error) {
    console.warn("外部プレビューの古い一時生成物を削除できませんでした", error);
  }
  let windowRequest: api.WindowRequest;
  try {
    windowRequest = await api.initialWindowRequest();
  } catch (error) {
    await reportBackgroundError("起動引数を取得できませんでした", error);
    windowRequest = { secondary: false, path: null, goto: null, selectedRelPath: null, viewState: null };
  }
  const secondaryInstance = windowRequest.secondary;

  const editorHost = $("editorhost");
  const mainEl = $("main");
  const sidebarEl = $("sidebar");
  const splitter = $("splitter");
  const previewSplitter = $("preview-splitter");
  const previewEl = $("preview");
  const previewToggle = $<HTMLButtonElement>("preview-toggle");
  const previewOpenButtons = Array.from(mainEl.querySelectorAll<HTMLButtonElement>("[data-preview-placement]"));
  const loading = $("loading");
  const missingDocument = $("missing-document");
  const loadingMessage = $("loading-message");
  document.documentElement.style.setProperty("--sidebar-default-width", `${SIDEBAR_DEFAULT_WIDTH}px`);
  document.documentElement.style.setProperty("--sidebar-min-width", `${SIDEBAR_MIN_WIDTH}px`);
  document.documentElement.style.setProperty("--pane-splitter-width", `${PANE_SPLITTER_WIDTH}px`);
  mainEl.style.setProperty("--preview-min-width", `${PREVIEW_MIN_WIDTH}px`);
  mainEl.style.setProperty("--preview-toggle-width", `${PREVIEW_TOGGLE_DEFAULT_WIDTH}px`);

  let sidebarAvailable = false;
  let sidebarCollapsed = false;
  let currentLine = 1;
  let tabs!: TabManager;
  let layoutRuntime: WindowLayoutRuntime | null = null;

  async function reportBackgroundError(title: string, error: unknown) {
    await reportErrorSafely(showError, title, error);
  }

  function runBackground(
    title: string,
    operation: () => void | Promise<unknown>,
    onError: (error: unknown) => void | Promise<void> = (error) => reportBackgroundError(title, error),
  ) {
    runAsyncBoundary(() => Promise.resolve().then(operation), onError);
  }

  async function launchNewWindow(request: Partial<api.WindowRequest> = {}): Promise<boolean> {
    try {
      await api.launchNewInstance({
        secondary: true,
        path: null,
        goto: null,
        selectedRelPath: null,
        viewState: null,
        ...request,
      });
      return true;
    } catch (error) {
      await reportBackgroundError("新規ウィンドウを開けませんでした", error);
      return false;
    }
  }

  const paneLayout = createPaneLayoutController({
    mainEl,
    sidebarEl,
    splitterEl: splitter,
    sidebarToggleButton: $<HTMLButtonElement>("sidebar-toggle"),
    previewEl,
    previewSplitterEl: previewSplitter,
    editorHost,
    previewOpenButtons,
    getSidebarAvailable: () => sidebarAvailable,
    getSidebarCollapsed: () => sidebarCollapsed,
    setSidebarCollapsed: (collapsed) => { sidebarCollapsed = collapsed; },
    getPreviewLayoutState: () => preview.getLayoutState(),
    getTreeAutoFitWidth: () => getSetting("treeAutoFitWidth"),
    getDefaultSidebarWidthSetting: () => getSetting("sidebarWidth"),
    requestLayoutRefresh: () => layoutRuntime?.coordinator.request(),
    fitSidebarWidth: () => workspaceWiring?.host.sidebar.fitWidth(),
    setInlinePreviewVisibility: (shown, resetWhenHidden) => inlinePreview.setVisibility(shown, resetWhenHidden),
    setInlinePreviewFullscreen: (fullscreen, canExpand) => inlinePreview.setFullscreen(fullscreen, canExpand),
    focusInlinePreviewCloseButton: () => inlinePreview.focusCloseButton(),
  });

  const measuredMainWidth = () => paneLayout.measuredMainWidth();
  const setSidebarWidth = (width: unknown) => paneLayout.setSidebarWidth(width);
  const paneVisibilityAt = (mainWidth: number) => paneLayout.paneVisibilityAt(mainWidth);
  const applyPaneVisibility = (mainWidth: number) => paneLayout.applyPaneVisibility(mainWidth);
  const updateSidebarVisibility = () => paneLayout.refreshVisibility();
  const updatePreviewVisibility = () => paneLayout.refreshVisibility();

  const registeredCommandPorts = {
    promptFields,
    confirmMessage,
    runExternalCommand: api.runExternalCommand,
    openCommandOutputPreview: api.openCommandOutputPreview,
    writeClipboardText,
  };

  let documentWatch!: ReturnType<typeof createDocumentWatchWiring>;
  let workspaceWiring!: ReturnType<typeof createWorkspaceWiring>;
  let confidentialAutoClose!: ReturnType<typeof createConfidentialArchiveAutoClose>;

  const preview = createPreviewController({
    getDoc: () => documentWatch.doc,
    getTabs: () => tabs,
    getEditor: () => editor,
    getInlinePreview: () => inlinePreview,
    setStatusbarPreviewFormat: (format) => editingStatusbar.setPreviewFormat(format),
    notifyStatusbar: (message) => editingStatusbar.notify(message),
    refreshWorkspaceFolder: () => workspaceWiring?.host.sidebar.refreshFolderEntries() ?? Promise.resolve(),
    registeredCommandPorts,
    runBackground,
    reportBackgroundError,
    saveCurrentDocument: (saveAs) => documentWatch.saveCurrentDocument(saveAs),
    openPathInTabs: (path, newTab) => openPathInTabs(tabs, path, newTab),
    revealInExplorer,
    confirmMessage,
    setExternalPreviewLog,
    notify: (message) => windowChrome.notify(message),
    updatePreviewVisibility,
    onExpandPreview: () => paneLayout.expandPreviewFromFullscreen(),
    onFullscreenExit: () => paneLayout.restoreSidebarAfterFullscreen(),
    onUserActivity: () => confidentialAutoClose?.recordActivity(),
    isPreviewShown: () => {
      const layoutWidth = measuredMainWidth();
      return Number.isFinite(layoutWidth) && layoutWidth > 0 && paneVisibilityAt(layoutWidth).previewShown;
    },
    focusPreviewOpenButton: (placement) => {
      previewOpenButtons.find((button) => button.dataset.previewPlacement === placement)?.focus();
    },
  });

  const editingWiring = createEditingSurfaceWiring({
    getDoc: () => documentWatch.doc,
    getTabs: () => tabs,
    getEditor: () => editor,
    getInlinePreview: () => inlinePreview,
    getEditingStatusbar: () => editingStatusbar,
    getSidebar: () => workspaceWiring?.host.sidebar,
    getAddressbar: () => workspaceWiring?.host.addressbar,
    preview,
    registeredCommandPorts,
    runBackground,
    launchNewWindow,
    scheduleImageCleanup: () => documentWatch.scheduleImageCleanup(),
    onCurrentLineChange: (line) => { currentLine = line; },
  });

  const editingSurfaceHost = new EditingSurfaceHost(
    { editor: editorHost, preview: previewEl, statusbar: $("editing-statusbar") },
    editingWiring.hostPorts,
  );
  const { editor, preview: inlinePreview, statusbar: editingStatusbar } = editingSurfaceHost;

  layoutRuntime = createWindowLayoutRuntime(window, {
    measure: (): WindowViewport => {
      const rect = mainEl.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    },
    apply: (viewport) => {
      try {
        applyPaneVisibility(viewport.width);
        editor.syncWindowGeometry();
      } catch (error) {
        void reportBackgroundError("画面レイアウトを更新できませんでした", error);
      }
    },
  });

  const settingsWiring = createSettingsWiring({
    setSidebarWidth,
    restoreEditorFont: editingWiring.restoreEditorFont,
    getEditor: () => editor,
    getInlinePreview: () => inlinePreview,
    getEditingStatusbar: () => editingStatusbar,
    getSidebar: () => workspaceWiring?.host.sidebar,
    preview,
    setConfidentialArchiveAutoCloseMinutes: (minutes) => confidentialAutoClose?.setTimeoutMinutes(minutes),
    updatePreviewVisibility,
    registeredCommandPorts,
    runBackground,
    reportBackgroundError,
  });

  workspaceWiring = createWorkspaceWiring({
    elements: {
      topbar: $("topbar"),
      sidebar: sidebarEl,
      favbar: $("favbar"),
      fileStatusbar: $("file-statusbar"),
    },
    getDoc: () => documentWatch.doc,
    getTabs: () => tabs,
    getEditor: () => editor,
    paneLayout,
    preview,
    openSettings: settingsWiring.openSettings,
    saveCurrentDocument: (saveAs) => documentWatch.saveCurrentDocument(saveAs),
    launchNewWindow,
    runBackground,
    reportBackgroundError,
    updateSidebarVisibility,
  });
  const { addressbar, sidebar, favbar, fileStatusbar } = workspaceWiring.host;
  addressbar.setFindActive(editor.isSearchOpen);

  const windowChrome = new WindowChrome($("titlebar"), win, {
    onCloseRequest: () => canCloseWindow({
      saveForExit: (onProceed) => tabs.saveForExit(onProceed),
      flushSettings,
      onSettingsError: (error) => showError("設定を保存できませんでした", error),
    }),
    onGeometryChange: () => layoutRuntime?.coordinator.request(),
    onStateChange: (state) => {
      if (state !== "minimized") layoutRuntime?.coordinator.request();
    },
    onError: showError,
  }, $("save-notice"));

  function setSidebar(on: boolean, label = "") {
    sidebarAvailable = on;
    updateSidebarVisibility();
    editingStatusbar.setMode(label);
  }

  function setLoading(active: boolean, message = "読み込み中…") {
    if (active && preview.isBlockingLoadingPreview()) inlinePreview.setVisibility(false, true);
    loading.hidden = !active;
    loadingMessage.textContent = message;
    editorHost.setAttribute("aria-busy", String(active));
  }

  documentWatch = createDocumentWatchWiring({
    externalBannerEl: $("external-banner"),
    loadingEl: loading,
    missingDocumentEl: missingDocument,
    editor,
    editingStatusbar,
    inlinePreview,
    fileStatusbar,
    addressbar,
    sidebar,
    preview,
    getTabs: () => tabs,
    getCurrentLine: () => currentLine,
    setSidebar,
    setLoading,
    setTitle: (title) => windowChrome.setTitle(title),
    notify: (text) => windowChrome.notify(text),
    reportBackgroundError,
  });
  const { doc, externalWatch, saveCurrentDocument } = documentWatch;
  workspaceWiring.createFolderActions(doc, documentWatch.cacheAwareDocumentApi);

  const confidentialArchivePorts = {
    listPaths: () => api.listConfidentialArchives(),
    close: async (paths: string[] | null) => {
      const result = await api.closeConfidentialArchives(paths);
      if (result.archivePaths.length > 0) {
        if (result.clearedActiveDoc) {
          await inlinePreview.clearConfidentialPreview();
        } else {
          await inlinePreview.clearIfArchiveIn(result.archivePaths);
        }
      }
      return result;
    },
  };

  confidentialAutoClose = createConfidentialArchiveAutoClose({
    getTimeoutMinutes: () => getSetting("confidentialArchiveAutoCloseMinutes"),
    onTimeout: async () => {
      const heldPaths = await confidentialArchivePorts.listPaths();
      if (heldPaths.length === 0) return false;
      await api.cancelDocumentOpen();
      const closed = await confidentialArchivePorts.close(null);
      if (closed.archivePaths.length === 0) return false;
      if (closed.clearedActiveDoc) {
        preview.clearPreview(doc.current);
      }
      await tabs.applyConfidentialArchiveTimeout(closed, {
        clearActiveSelection: () => doc.clearSelectedEntry(),
        collapseArchives: (relPaths) => { sidebar.collapseAndUnloadArchives(relPaths); },
      });
      return true;
    },
    notify: (message, durationMs) => windowChrome.notify(message, durationMs),
  });

  const appEvents = createAppEvents({
    win,
    mainEl,
    sidebarEl,
    editorHost,
    splitterEl: splitter,
    previewSplitterEl: previewSplitter,
    previewToggle,
    previewOpenButtons,
    toggleBarsButton: $("toggle-bars"),
    navbarsEl: $("navbars"),
    sidebarToggleButton: $("sidebar-toggle"),
    dropdownEl: $("dropdown"),
    loadingEl: loading,
    loadingMessageEl: loadingMessage,
    editor,
    inlinePreview,
    sidebar,
    favbar,
    fileStatusbar,
    doc,
    externalWatch,
    preview,
    getTabs: () => tabs,
    pickAndOpen: workspaceWiring.pickAndOpen,
    saveCurrentDocument,
    toggleSidebarCollapsed: () => paneLayout.toggleSidebarCollapsed(),
    setSidebarWidth,
    updateSidebarVisibility,
    runBackground,
    reportBackgroundError,
  });

  window.addEventListener("beforeunload", () => {
    preview.clearExternalPreviewOutput();
    void api.externalPreviewCleanupAll().catch((error) => {
      console.warn("外部プレビューの一時生成物を終了清掃できませんでした", error);
    });
    appEvents.dispose();
    confidentialAutoClose.dispose();
    layoutRuntime?.dispose();
    layoutRuntime = null;
    windowChrome.dispose();
    documentWatch.dispose();
    workspaceWiring.dispose();
    settingsWiring.dispose();
    editor.dispose();
    editingStatusbar.dispose();
  });

  // ---- 起動 ----
  const storedTabs = secondaryInstance ? { tabs: [], activeId: null } : getSetting("openTabs");
  await runAppStartup({
    createTabs: () => {
      tabs = new TabManager($("tabs"), doc, {
        cancelDocumentOpen: api.cancelDocumentOpen,
        confidentialArchive: confidentialArchivePorts,
        onMissingDocument: (path) => {
          preview.clearPreview(doc.current);
          missingDocument.textContent = `ファイルが見つかりません\n${path}`;
          missingDocument.hidden = false;
        },
        onChange: (state) => {
          preview.onTabsChanged(state.tabs.map((tab) => tab.id));
          if (!secondaryInstance) setSetting("openTabs", state);
        },
        onPrivacyModeChange: (on) => {
          editingStatusbar.setPrivacyMode(on);
          editor.setPrivacyMode(on);
          preview.setPrivacyMode(on);
        },
        workspace: {
          capture: () => ({ ...sidebar.captureViewState(), fileTreeWidth: paneLayout.getManualSidebarWidth(), gitPreviewPath: preview.getGitPreviewPath() }),
          reset: () => { preview.resetGitPreview(); sidebar.resetViewState(); },
          isLinkPath: (relPath) => sidebar.hasLinkInPath(relPath),
          restore: async (state) => {
            const owner = tabs.state.activeId;
            setSidebarWidth(state?.fileTreeWidth ?? getSetting("sidebarWidth"));
            updateSidebarVisibility();
            await sidebar.restoreViewState(state);
            sidebar.fitWidth();
            if (owner !== tabs.state.activeId) return;
            if (state?.gitPreviewPath) preview.restoreGitPreview(state.gitPreviewPath, doc.current);
          },
        },
        findHighlight: {
          capture: () => editor.captureFindHighlightQuery(),
          restore: (query) => editor.restoreFindHighlightQuery(query),
        },
        onError: (error, message = "タブを操作できませんでした") => reportBackgroundError(message, error),
        onDetach: (request) => launchNewWindow(request),
        onOpenInNewWindow: (request) => launchNewWindow(request),
        defaultMemoDirectory: desktopDir,
        defaultSaveDirectory: async () => getSetting("defaultSaveDirectory")?.trim() || await documentDir(),
        nextMemoPath: api.nextMemoPath,
        onAddFavorite: (path) => favbar.addExternal(path),
        promptTabRename: async (tab) => {
          const result = await promptFields("タブ名を変更", [{
            label: "タブ名（空で元に戻す）",
            value: tab.customLabel ?? tab.favoriteLabel ?? tab.label,
          }]);
          return result ? result[0] : null;
        },
        revealInExplorer,
      }, {
        ...registeredCommandPorts,
      });
    },
    syncWindowState: async () => {
      layoutRuntime?.coordinator.refresh();
      await windowChrome.syncWindowState();
    },
    showWindow: async () => {
      await win.show();
      layoutRuntime?.coordinator.request();
    },
    initTabs: () => tabs.init(
      storedTabs,
      windowRequest.path,
      windowRequest.goto ?? undefined,
      windowRequest.selectedRelPath ?? undefined,
      windowRequest.viewState ?? undefined,
    ),
    initFallbackTabs: () => tabs.init({ tabs: [], activeId: null }, null),
    initFavbar: () => favbar.init(),
    bindPostStartupListeners: async () => {
      await appEvents.bindPostStartup();
      confidentialAutoClose.start();
    },
    finish: () => doc.updateTitle(),
    reportError: reportBackgroundError,
  });
}

void bootstrapApp();
