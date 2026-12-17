// アプリの組み立て場所。ここでは部品の生成と配線だけを行い、
// 文書の状態は DocumentController、画面の状態は各部品が持つ。
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import { desktopDir, documentDir, join as joinPath, tempDir } from "@tauri-apps/api/path";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import * as api from "./api";
import { applyDocumentLoadProgress, applyDocumentSaveProgress } from "./document-load-progress";
import type { EditorPorts } from "./editor";
import { createDiagramAssetReader, diagramAssetPrefix } from "./diagram-asset-reader";
import { EditingSurfaceHost } from "./editing-surface-host";
import { WorkspaceHost } from "./workspace-host";
import type { StatusBarPorts } from "./statusbar";
import { WindowChrome } from "./window-chrome";
import { canPollExternalDocument, ExternalWatch } from "./external-watch";
import { confirmExternalMerge, isExternalMergeRetryError } from "./external-merge";
import {
  FolderActions,
  openInOtherApp,
  revealInExplorer,
  type FolderActionsServices,
} from "./folder-actions";
import {
  DocumentController,
  SAVE_EXTENSIONS,
  type DocumentControllerServices,
} from "./document-controller";
import { showError } from "./dialogs";
import { confirmMessage, confirmSaveDiscard, promptFields, showLog } from "./prompt";
import { promptSaveFormat, saveFormatFields, saveFormatFromValues } from "./save-format";
import { isPasswordCancelled, withArchivePassword } from "./archive-password";
import { archiveRelOf } from "./archive-path";
import { comparableDocumentPath, comparablePath, joinWindowsRoot, parentDirectory } from "./path";
import { createCommandRegistry, globalCommandForEvent, runFindForTarget } from "./commands";
import { TabManager } from "./tabs";
import {
  getSetting,
  clampSidebarWidth,
  flushSettings,
  initSettings,
  loadSearchOptions,
  resetUserSettings,
  saveSearchOptions,
  setSetting,
} from "./settings";
import { normalizeTheme, THEME_STORAGE_KEY } from "./theme";
import {
  createSettingsOpener,
  openSettingsModal,
  returnToSettings,
  type SettingsModalState,
  type SettingsPanelPorts,
} from "./settings-panel";
import { searchResultGoto } from "./search-results";
import { runAsyncBoundary, reportUnhandledRejection } from "./async-boundary";
import { openPath as openPathInTabs, reopenFolderPreservingTree } from "./path-opener";
import { runAppStartup } from "./app-startup";
import { applyUserSettingsToUi } from "./settings-sync";
import {
  promptRegisteredCommand,
  saveRegisteredCommand,
} from "./registered-command-menu";
import type { CommandValueKind, RegisteredCommand } from "./registered-commands";
import { promptExternalPreviewAdapter } from "./external-preview-adapter-dialog";
import {
  externalPreviewOutputMode,
  type ExternalPreviewAdapter,
} from "./external-preview-adapter-model";
import { promptAndSaveRegisteredString } from "./registered-string-dialog";
import { openSearchSettings as openSearchSettingsDialog } from "./search-settings-dialog";
import { isStandardPreviewEnabled } from "./viewer-formats";
import { documentPathOf } from "./session";
import {
  isPreviewFullscreen,
  isPreviewShown,
  isPreviewOpenButtonShown,
  isPreviewSplitterShown,
  PREVIEW_MIN_WIDTH,
  EDITOR_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  PANE_SPLITTER_WIDTH,
  resolvePaneVisibility,
  type PreviewPlacement,
  previewSplitSize,
} from "./preview-layout";
import { bindPreviewResize, bindSplitterDrag } from "./preview-resize";
import {
  PREVIEW_TOGGLE_DEFAULT_WIDTH,
  isPreviewTogglePeekPoint,
  paneToggleView,
  previewToggleLeft,
  sidebarToggleLeft,
} from "./pane-toggle";
import { reportErrorSafely } from "./report-error";
import { processExternalWindowRequests } from "./external-window-request";
import { canCloseWindow } from "./close-request";
import { createAsyncUnlisten } from "./async-unlisten";
import { type WindowViewport } from "./window-layout";
import { createWindowLayoutRuntime, type WindowLayoutRuntime } from "./window-layout-runtime";
import { createPreviewController } from "./preview-controller";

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
let tabs: TabManager;
let sidebar: WorkspaceHost["sidebar"];
let addressbar: WorkspaceHost["addressbar"];
let favbar: WorkspaceHost["favbar"];
let fileStatusbar: WorkspaceHost["fileStatusbar"];
let editingStatusbar: EditingSurfaceHost["statusbar"];
let inlinePreview: EditingSurfaceHost["preview"];
let editor: EditingSurfaceHost["editor"];
let settingsPorts: SettingsPanelPorts;
let restoringEditorFont = true;
let previewingEditorFont = false;
let imageCleanupTimer: number | undefined;
let externalRequestChain = Promise.resolve();
const workspaceSearchListener = createAsyncUnlisten();
const documentLoadListener = createAsyncUnlisten();
const documentIndexListener = createAsyncUnlisten();
const documentSaveListener = createAsyncUnlisten();
const externalWindowListener = createAsyncUnlisten();
const dragDropListener = createAsyncUnlisten();
const viewerFindListener = createAsyncUnlisten();
const docFindProgressListener = createAsyncUnlisten();
const docSearchAllBatchListener = createAsyncUnlisten();
let layoutRuntime: WindowLayoutRuntime | null = null;

function setLoading(active: boolean, message = "読み込み中…") {
  if (active && preview.isBlockingLoadingPreview()) inlinePreview.setVisibility(false, true);
  loading.hidden = !active;
  loadingMessage.textContent = message;
  editorHost.setAttribute("aria-busy", String(active));
}

function scheduleImageCleanup() {
  window.clearTimeout(imageCleanupTimer);
  const path = doc.current.savePath;
  if (!path) return;
  const archiveRelPath = archiveRelOf(doc.current.selectedRelPath);
  imageCleanupTimer = window.setTimeout(() => {
    imageCleanupTimer = undefined;
    if (doc.current.savePath !== path) return;
    void withArchivePassword(archiveRelPath, () => api.cleanupUnusedImages(path))
      .catch((error) => reportBackgroundError("不要な画像を削除できませんでした", error));
  }, 400);
}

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

function drainExternalWindowRequests() {
  externalRequestChain = externalRequestChain.then(async () => {
    const requests = await api.takePendingWindowRequests();
    await processExternalWindowRequests(requests, {
      open: (path, goto) => tabs.open(path, goto),
      show: () => win.show(),
      focus: () => win.setFocus(),
      onError: (error) => reportBackgroundError("外部からファイルを開けませんでした", error),
    });
  }).catch((error) => reportBackgroundError("外部からの起動要求を処理できませんでした", error));
}

function setSidebar(on: boolean, label = "") {
  sidebarAvailable = on;
  updateSidebarVisibility();
  editingStatusbar.setMode(label);
}

function measuredMainWidth(): number {
  const width = mainEl.getBoundingClientRect().width;
  return Number.isFinite(width) && width > 0 ? width : 0;
}

let manualSidebarWidth = SIDEBAR_DEFAULT_WIDTH;
function setSidebarWidth(width: unknown) {
  manualSidebarWidth = clampSidebarWidth(width);
  sidebarEl.style.width = `${manualSidebarWidth}px`;
}

function readSidebarWidth(): number {
  const width = Number.parseFloat(sidebarEl.style.width);
  return Number.isFinite(width) ? clampSidebarWidth(width) : clampSidebarWidth(getSetting("sidebarWidth"));
}

function autoFitMaximum(mainWidth: number): number {
  const ps = preview.getLayoutState();
  const previewOpen = ps.available && !ps.collapsed;
  const contentMinimum = previewOpen && ps.fullscreen ? PREVIEW_MIN_WIDTH : EDITOR_MIN_WIDTH;
  const previewReserve = previewOpen && !ps.fullscreen && ps.placement === "right"
    ? PREVIEW_MIN_WIDTH + PANE_SPLITTER_WIDTH : 0;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.floor(mainWidth - contentMinimum - PANE_SPLITTER_WIDTH - previewReserve));
}

function paneVisibilityAt(mainWidth: number) {
  const ps = preview.getLayoutState();
  const sidebarWidth = Number.parseFloat(sidebarEl.style.width)
    || Math.max(SIDEBAR_MIN_WIDTH, sidebarEl.getBoundingClientRect().width || SIDEBAR_DEFAULT_WIDTH);
  const mainHeight = mainEl.getBoundingClientRect().height;
  const effectivePreviewCollapsed = ps.collapsed || ps.privacyMode;
  const initial = resolvePaneVisibility({
    mainWidth, mainHeight, previewPlacement: ps.placement, sidebarAvailable, sidebarCollapsed, sidebarWidth,
    previewAvailable: ps.available, previewCollapsed: effectivePreviewCollapsed, fullscreen: ps.fullscreen,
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
}

function applyPaneVisibility(mainWidth: number) {
  if (!Number.isFinite(mainWidth) || mainWidth <= 0) {
    layoutRuntime?.coordinator.request();
    return;
  }
  if (getSetting("treeAutoFitWidth")) {
    sidebarEl.style.width = `${Math.min(readSidebarWidth(), autoFitMaximum(mainWidth))}px`;
  }
  const layout = paneVisibilityAt(mainWidth);
  const ps = preview.getLayoutState();
  const sidebarShown = layout.sidebarShown;
  sidebarEl.hidden = !sidebarShown;
  if (sidebarShown && getSetting("treeAutoFitWidth")) requestAnimationFrame(() => sidebar?.fitWidth());
  splitter.hidden = !sidebarShown;
  const sidebarToggle = $<HTMLButtonElement>("sidebar-toggle");
  const sidebarView = paneToggleView("sidebar", sidebarShown);
  sidebarToggle.hidden = !sidebarAvailable;
  sidebarToggle.textContent = sidebarView.icon;
  sidebarToggle.title = sidebarView.title;
  sidebarToggle.setAttribute("aria-label", sidebarView.title);
  sidebarToggle.style.left = `${sidebarToggleLeft(
    sidebarShown,
    sidebarEl.getBoundingClientRect().width,
    sidebarToggle.offsetWidth || PREVIEW_TOGGLE_DEFAULT_WIDTH,
  )}px`;

  const previewState = {
    available: ps.available,
    collapsed: !layout.previewShown,
    fullscreen: layout.fullscreen,
  };
  const previewShown = isPreviewShown(previewState);
  const fullscreen = isPreviewFullscreen(previewState);
  const returnFocusToCloseButton = previewShown && previewOpenButtons.some((button) => button.matches(":focus-visible"));
  previewEl.hidden = !previewShown;
  inlinePreview.setVisibility(previewShown, ps.collapsed || ps.privacyMode);
  previewSplitter.hidden = !isPreviewSplitterShown(previewState);
  mainEl.classList.toggle("preview-fullscreen", fullscreen);
  mainEl.classList.toggle("preview-vertical", previewShown && !fullscreen && ps.placement !== "right");
  mainEl.dataset.previewPlacement = ps.placement;
  mainEl.style.setProperty("--visible-sidebar-width", `${sidebarShown ? readSidebarWidth() : 0}px`);
  mainEl.style.setProperty("--visible-sidebar-splitter", `${sidebarShown ? PANE_SPLITTER_WIDTH : 0}px`);
  const splitWidth = mainWidth - (sidebarShown ? readSidebarWidth() + PANE_SPLITTER_WIDTH : 0);
  const splitHeight = mainEl.getBoundingClientRect().height;
  previewEl.style.width = ps.placement === "right"
    ? `${previewSplitSize(splitWidth, ps.rightRatio, "right")}px` : "auto";
  previewEl.style.height = ps.placement === "right" ? "auto"
    : `${previewSplitSize(splitHeight, ps.verticalRatio, ps.placement)}px`;
  mainEl.style.setProperty("--preview-height", previewEl.style.height);
  previewSplitter.setAttribute("aria-orientation", ps.placement === "right" ? "vertical" : "horizontal");
  previewSplitter.setAttribute("aria-label", ps.placement === "right" ? "プレビュー幅" : "プレビュー高さ");
  inlinePreview.setFullscreen(fullscreen);
  const mainRect = mainEl.getBoundingClientRect();
  const editorRect = editorHost.getBoundingClientRect();
  mainEl.style.setProperty("--preview-editor-top", `${editorRect.top - mainRect.top}px`);
  mainEl.style.setProperty("--preview-editor-height", `${editorRect.height}px`);
  mainEl.style.setProperty("--preview-editor-bottom", `${mainRect.bottom - editorRect.bottom}px`);
  for (const button of previewOpenButtons) {
    const placement = button.dataset.previewPlacement as PreviewPlacement;
    button.hidden = !isPreviewOpenButtonShown(previewState, ps.placement, placement);
    button.style.left = `${previewToggleLeft(
      false, mainRect.left, editorRect.right, editorRect.right - mainRect.left,
      button.offsetWidth || PREVIEW_TOGGLE_DEFAULT_WIDTH,
    )}px`;
  }
  if (returnFocusToCloseButton) inlinePreview.focusCloseButton();
}

function updateSidebarVisibility() {
  const width = measuredMainWidth();
  if (width <= 0) {
    layoutRuntime?.coordinator.request();
    return;
  }
  applyPaneVisibility(width);
}

function updatePreviewVisibility() {
  const width = measuredMainWidth();
  if (width <= 0) {
    layoutRuntime?.coordinator.request();
    return;
  }
  applyPaneVisibility(width);
}

const registeredCommandPorts = {
  promptFields,
  confirmMessage,
  runExternalCommand: api.runExternalCommand,
  openCommandOutputPreview: api.openCommandOutputPreview,
  writeClipboardText,
};

const preview = createPreviewController({
  getDoc: () => doc,
  getTabs: () => tabs,
  getEditor: () => editor,
  getInlinePreview: () => inlinePreview,
  getEditingStatusbar: () => editingStatusbar,
  getSidebar: () => sidebar,
  registeredCommandPorts,
  runBackground,
  reportBackgroundError,
  saveCurrentDocument,
  openPathInTabs: (path, newTab) => openPathInTabs(tabs, path, newTab),
  revealInExplorer,
  confirmMessage,
  setExternalPreviewLog,
  notify: (message) => windowChrome.notify(message),
  updatePreviewVisibility,
  isPreviewShown: () => {
    const layoutWidth = measuredMainWidth();
    return Number.isFinite(layoutWidth) && layoutWidth > 0 && paneVisibilityAt(layoutWidth).previewShown;
  },
  focusPreviewOpenButton: (placement) => {
    previewOpenButtons.find((button) => button.dataset.previewPlacement === placement)?.focus();
  },
});

// ---- 編集・プレビュー側 ----
const editingStatusbarPorts = {
  onGoTo: (line) => editor.goTo(line, 0),
  onFontFamily: (family) => editor.setFont(family, getSetting("fontSize"), "family"),
  onFontSize: (size) => editor.setFont(getSetting("fontFamily"), size, "size"),
  onPreviewFontFamily: (family) => previewEditorFont(family, getSetting("fontSize"), "family"),
  onPreviewFontSize: (size) => previewEditorFont(getSetting("fontFamily"), size, "size"),
  onPreviewDelimiter: () => inlinePreview.openDelimiter(),
  onWrap: (on) => editor.setWrap(on),
  onPrivacyMode: (on) => {
    editor.setPrivacyMode(on);
    preview.setPrivacyMode(on);
  },
  onIndent: (size) => {
    setSetting("indentSize", size);
    editor.setTabSize(size);
  },
  onReadEncoding: async (encoding) => {
    if (doc.current.dirty && !(await confirmReloadDiscardingEdits())) return false;
    return doc.reloadWithEncoding(encoding);
  },
  onEol: (eol) => doc.setEol(eol),
  onError: showError,
} satisfies StatusBarPorts;
function applyTheme(theme: ReturnType<typeof normalizeTheme>) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem(THEME_STORAGE_KEY, theme);
}

applyTheme(normalizeTheme(localStorage.getItem(THEME_STORAGE_KEY)));
window.addEventListener("storage", (event) => {
  if (event.key === THEME_STORAGE_KEY) applyTheme(normalizeTheme(event.newValue));
});

function openRegisteredStringSettings(current?: string) {
  runSettingsChild("登録文字列を保存できませんでした", () =>
    promptAndSaveRegisteredString(promptFields, current));
}

function openRegisteredCommandSettings(kind: CommandValueKind, current?: RegisteredCommand) {
  runSettingsChild("登録コマンドを保存できませんでした", async () => {
    const value = await promptRegisteredCommand(
      registeredCommandPorts,
      current === undefined ? "コマンドを登録" : "登録コマンドを編集",
      kind,
      current,
    );
    if (!value) return;
    await saveRegisteredCommand(kind, value, current);
  });
}

function openExternalPreviewAdapterSettings(current?: ExternalPreviewAdapter, onSaved?: () => void) {
  runBackground("外部プレビューを保存できませんでした", async () => {
    const value = await promptExternalPreviewAdapter({ promptFields }, current);
    if (!value) return;
    if (current) {
      const selections = { ...getSetting("externalPreviewAdapterSelections") };
      for (const [extension, id] of Object.entries(selections)) {
        if (id === current.id && !value.extensions.includes(extension)) delete selections[extension];
      }
      setSetting("externalPreviewAdapterSelections", selections);
    }
    if (current && (
      current.command !== value.command
      || current.args !== value.args
      || externalPreviewOutputMode(current) !== externalPreviewOutputMode(value)
    )) {
      setSetting("trustedExternalPreviewAdapterIds",
        getSetting("trustedExternalPreviewAdapterIds").filter((id) => id !== current.id));
    }
    const adapters = getSetting("externalPreviewAdapters");
    setSetting("externalPreviewAdapters", current
      ? adapters.map((adapter) => adapter === current ? value : adapter)
      : [...adapters, value]);
    await flushSettings();
    onSaved?.();
  });
}

function runSettingsChild(title: string, operation: () => void | Promise<void>) {
  void runBackground(title, () => returnToSettings(operation, openSettings));
}

function openSearchSettingsFromSettings() {
  openSearchSettingsDialog(loadSearchOptions(), {
    onChange: (options) => {
      saveSearchOptions(options);
      sidebar?.setSearchOptions(options);
    },
    onClose: openSettings,
  });
}

function previewEditorFont(family: string, size: number, changed: "family" | "size") {
  previewingEditorFont = true;
  try {
    editor.setFont(family, size, changed);
  } finally {
    previewingEditorFont = false;
  }
  if (changed === "family") inlinePreview.setFontFamily(family);
}

const editorPorts = {
  onDocChange: (lineCount, edits) => {
    doc.onEdit(lineCount);
    editingStatusbar.setLineCount(lineCount);
    sidebar?.refreshWorkspaceSearch(doc.current.selectedRelPath, edits ?? []);
    scheduleImageCleanup();
  },
  onCursor: (line, col) => {
    currentLine = line;
    editingStatusbar.setCursor(line, col);
    tabs?.syncCursor(line - 1);
  },
  onFontChange: (family, size, changed) => {
    if (previewingEditorFont) return;
    editingStatusbar.setFont(family, size);
    if (changed !== "size") inlinePreview.setFontFamily(family);
    if (!restoringEditorFont) {
      if (changed !== "size") setSetting("fontFamily", family);
      if (changed !== "family") setSetting("fontSize", size);
    }
  },
  registeredCommandPorts,
  openExternally: (path) => openInOtherApp(path),
  openInNewTab: () => runBackground("新規タブで開けませんでした", () => tabs.openCurrentInNewTab()),
  openInNewWindow: (path) => runBackground("新規ウィンドウで開けませんでした", () => launchNewWindow({ path })),
  openAs: (openAs) => runBackground("指定した形式で開けませんでした", () => tabs.openCurrentAs(openAs)),
  revealInExplorer: (path, isDir) => revealInExplorer(path, isDir),
  onError: (message, error) => showError(message, error),
  togglePreview: () => preview.openPreview(),
  cancelPendingViewerOpen: () => inlinePreview.cancelPendingExternalOpen(),
  openViewer: preview.openViewer,
  updateViewer: (label, text, selection, scrollMode) => inlinePreview.update(label, text, selection, scrollMode),
  closeViewer: (label) => inlinePreview.close(label),
  saveImage: async (bytes, mimeType) => {
    return withArchivePassword(
      archiveRelOf(doc.current.selectedRelPath),
      () => api.savePastedImage(bytes, mimeType),
    );
  },
  onSearchVisibilityChange: (open) => addressbar?.setFindActive(open),
  prepareDiagram: async () => {
    const owner = tabs.state.activeId;
    if (doc.current.readOnly) return null;
    if (!doc.current.savePath && !doc.current.archivePath && !await doc.saveAs()) return null;
    if (owner !== tabs.state.activeId || doc.current.readOnly) return null;
    const session = doc.current;
    const sourcePath = session.archivePath ?? session.savePath;
    if (!sourcePath) return null;
    const archiveEntry = session.archiveEntry;
    const isCurrent = () => owner === tabs.state.activeId
      && sourcePath === (doc.current.archivePath ?? doc.current.savePath)
      && archiveEntry === doc.current.archiveEntry;
    const ensureCurrent = () => { if (!isCurrent()) throw new Error("編集対象の文書が変わりました"); };
    return {
      assetPrefix: diagramAssetPrefix(archiveEntry ?? sourcePath), isCurrent,
      readImage: createDiagramAssetReader({ sourcePath, archivePath: session.archivePath, archiveEntry }, {
        readLocal: api.readDiagramAsset,
        readArchive: (archive, entry) => withArchivePassword(archiveRelOf(session.selectedRelPath), () => api.readArchiveAsset(archive, entry)),
      }),
      saveImage: async (bytes, mimeType, shared) => {
        ensureCurrent();
        return withArchivePassword(archiveRelOf(session.selectedRelPath), () => api.saveDiagramImage(Array.from(new Uint8Array(bytes)), mimeType, shared, sourcePath, archiveEntry));
      },
      finish: async () => { ensureCurrent(); await api.finishDiagramAssets(sourcePath, archiveEntry); },
      applyEdit: async (start, end, caret, text, expected, expectedLine) => {
        ensureCurrent();
        return api.applyDiagramEdit(start, end, caret, text, expected, expectedLine, sourcePath, archiveEntry);
      },
    };
  },
} satisfies EditorPorts;

const editingSurfaceHost = new EditingSurfaceHost(
  { editor: editorHost, preview: previewEl, statusbar: $("editing-statusbar") },
  { editor: editorPorts, preview: preview.inlinePreviewPorts, statusbar: editingStatusbarPorts },
);
editor = editingSurfaceHost.editor;
inlinePreview = editingSurfaceHost.preview;
editingStatusbar = editingSurfaceHost.statusbar;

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

function applySettingsToUi() {
  applyUserSettingsToUi({
    setSidebarWidth,
    restoreEditorFont: (family, size) => {
      restoringEditorFont = true;
      try {
        editor.setFont(family, size);
      } finally {
        restoringEditorFont = false;
      }
    },
    setIndent: (size) => {
      editor.setTabSize(editingStatusbar.setIndent(size));
    },
    setPreviewFontFamily: (family) => inlinePreview.setFontFamily(family),
    setPreviewFontSize: (size) => inlinePreview.setFontSize(size),
    setMarkdownSoftBreaks: (enabled) => inlinePreview.setMarkdownSoftBreaks(enabled),
    setMarkdownLineHeight: (value) => inlinePreview.setMarkdownLineHeight(value),
    setMarkdownHeadingUnderlines: (enabled) => inlinePreview.setMarkdownHeadingUnderlines(enabled),
    setMarkdownMathEnabled: (enabled) => inlinePreview.setMarkdownMathEnabled(enabled),
    setMarkdownMathAiCopyRecoveryEnabled: (enabled) => inlinePreview.setMarkdownMathAiCopyRecoveryEnabled(enabled),
    setEnabledStandardPreviews: preview.handleEnabledStandardPreviewsChange,
    setPreviewCacheDirectory: (directory) => inlinePreview.setPreviewCacheDirectory(directory),
    syncSidebar: () => {
      sidebar?.setSearchOptions(loadSearchOptions());
      sidebar?.syncDisplaySettings();
    },
    setPreviewLayout: preview.setLayout,
    updatePreviewVisibility,
  });
}

applySettingsToUi();

settingsPorts = {
  getTheme: () => normalizeTheme(document.documentElement.getAttribute("data-theme")),
  setTheme: applyTheme,
  getSetting,
  setSetting,
  applyFontFamily: (family) => {
    restoringEditorFont = true;
    try {
      editor.setFont(family, getSetting("fontSize"), "family");
    } finally {
      restoringEditorFont = false;
    }
  },
  applyFontSize: (size) => {
    restoringEditorFont = true;
    try {
      editor.setFont(getSetting("fontFamily"), size, "size");
    } finally {
      restoringEditorFont = false;
    }
  },
  applyIndent: (size) => {
    editor.setTabSize(size);
    editingStatusbar.setIndent(size);
  },
  applyPreviewFontSize: (size) => inlinePreview.setFontSize(size),
  applyMarkdownSoftBreaks: (enabled) => inlinePreview.setMarkdownSoftBreaks(enabled),
  applyMarkdownLineHeight: (value) => inlinePreview.setMarkdownLineHeight(value),
  applyMarkdownHeadingUnderlines: (enabled) => inlinePreview.setMarkdownHeadingUnderlines(enabled),
  applyMarkdownMathEnabled: (enabled) => inlinePreview.setMarkdownMathEnabled(enabled),
  applyMarkdownMathAiCopyRecoveryEnabled: (enabled) => inlinePreview.setMarkdownMathAiCopyRecoveryEnabled(enabled),
  applyEnabledStandardPreviews: preview.handleEnabledStandardPreviewsChange,
  applyPreviewCacheDirectory: (directory) => inlinePreview.setPreviewCacheDirectory(directory),
  pickPreviewCacheDirectory: async (defaultPath?: string) => {
    try {
      const selected = await openDialog({ directory: true, multiple: false, defaultPath });
      return typeof selected === "string" ? selected : null;
    } catch (error) {
      await reportBackgroundError("プレビューキャッシュ保存場所を選べませんでした", error);
      return null;
    }
  },
  pickExternalPreviewTemporaryDirectory: async (defaultPath?: string) => {
    try {
      const initialPath = defaultPath ?? await joinPath(await tempDir(), "WasabiPad", "external-preview");
      const selected = await openDialog({ directory: true, multiple: false, defaultPath: initialPath });
      return typeof selected === "string" ? selected : null;
    } catch (error) {
      await reportBackgroundError("外部プレビュー一時ファイル保存先を選べませんでした", error);
      return null;
    }
  },
  flushSettings: async () => {
    try {
      await flushSettings();
    } catch (error) {
      await reportBackgroundError("外部プレビュー一時保存先を保存できませんでした", error);
      throw error;
    }
  },
  clearPreviewCache: async () => {
    try {
      await api.clearPreviewCache(getSetting("previewCacheDirectory"));
    } catch (error) {
      await reportBackgroundError("プレビューキャッシュを削除できませんでした", error);
    }
  },
  getPreviewCacheInfo: async () => {
    try {
      return await api.getPreviewCacheInfo(getSetting("previewCacheDirectory"));
    } catch (error) {
      console.error("プレビューキャッシュの情報を取得できませんでした", error);
      return null;
    }
  },
  openSearchSettings: openSearchSettingsFromSettings,
  openRegisteredString: openRegisteredStringSettings,
  openRegisteredCommand: openRegisteredCommandSettings,
  openExternalPreviewAdapter: openExternalPreviewAdapterSettings,
  confirmReset: () => confirmMessage(
    "設定を初期化",
    "アプリ設定を初期値へ戻します。再開タブは保持されます。",
    "初期化",
  ),
  resetSettings: () => {
    resetUserSettings();
    applyTheme("dark");
    applySettingsToUi();
  },
};

let settingsModalState: SettingsModalState | undefined;
const openSettings = createSettingsOpener((onClose) => {
  const initialState = settingsModalState;
  settingsModalState = undefined;
  return openSettingsModal(settingsPorts, (state) => {
    settingsModalState = state;
    onClose();
  }, initialState);
});

function currentAddressBarBaseDir(): string | null {
  if (doc.current.folderRoot) return doc.current.folderRoot;
  if (doc.current.savePath) return parentDirectory(doc.current.savePath);
  if (doc.current.draftSavePath) return parentDirectory(doc.current.draftSavePath);
  return null;
}

async function openFromAddressBar(rawPath: string, newTab?: boolean): Promise<boolean> {
  let target = rawPath;
  if (newTab === undefined) {
    const resolved = await api.resolveAddressBarPath(rawPath, currentAddressBarBaseDir());
    if (!resolved) return false;
    if (doc.current.draftSavePath && comparablePath(resolved) === comparablePath(doc.current.draftSavePath)) {
      return false;
    }
    target = resolved;
  }
  return openPathInTabs(tabs, target, newTab);
}

const workspaceHost = new WorkspaceHost(
  {
    topbar: $("topbar"),
    sidebar: sidebarEl,
    favbar: $("favbar"),
    fileStatusbar: $("file-statusbar"),
  },
  {
    addressbar: {
      onOpen: (path, newTab) => runBackground("開けませんでした", () => openFromAddressBar(path, newTab)),
      onSave: () => runBackground("保存できませんでした", () => saveCurrentDocument()),
      onSaveAs: () => runBackground("名前を付けて保存できませんでした", () => saveCurrentDocument(true)),
      onNew: () => runBackground("新規ウィンドウを開けませんでした", launchNewWindow),
      onFind: () => editor.toggleSearch(),
      onPick: () => runBackground("ファイルを開けませんでした", () => pickAndOpen(false)),
      onFavorite: () => runBackground("お気に入りに追加できませんでした", () => favbar.addCurrent()),
      onSettings: openSettings,
    },
    sidebar: {
      onClearSelection: () => {
        const root = doc.current.folderRoot;
        if (!root) return Promise.resolve(false);
        const owner = tabs.state.activeId;
        return reopenFolderPreservingTree(tabs, root, sidebar, () =>
          tabs.state.activeId === owner && doc.current.folderRoot === root && !doc.current.selectedRelPath);
      },
      onSelect: async (relPath, newTab) => {
        if (newTab) return openInNewTab(relPath);
        return preview.navigateTreeEntry(relPath);
      },
      onGitPreview: preview.openGitPreview,
      onContextMenu: (x, y, target, selected) => folderActions.showContextMenu(x, y, target, selected),
      onFileCommand: (command, selected) => folderActions.executeCommand(command, selected),
      onRenameEntry: (relPath, newName) => folderActions.renameEntry(relPath, newName),
      isCut: (relPath) => folderActions.isCut(relPath),
      onExpandArchive: (relPath) =>
        withArchivePassword(relPath, () => api.listArchiveEntries(relPath)),
      onExpandFolder: (relDir) => api.listFolderEntries(relDir),
      onFolderMetadata: (paths, includeCounts) => api.folderMetadata(paths, includeCounts),
      onAutoFitChange: (enabled, width) => {
        if (!enabled) {
          sidebarEl.style.width = `${manualSidebarWidth}px`;
        } else {
          const mainWidth = measuredMainWidth();
          if (width <= 18 || mainWidth <= 0 || sidebarEl.hidden) return;
          const fitted = Math.min(clampSidebarWidth(width), autoFitMaximum(mainWidth));
          if (readSidebarWidth() === fitted) return;
          sidebarEl.style.width = `${fitted}px`;
        }
        updateSidebarVisibility();
      },
      onDropEntries: (request) => folderActions.dropEntries(request),
      onUndoLastDrop: () => folderActions.undoLastDrop(),
      onExpandedLinkLost: (collapsedRelPaths) => {
        const selected = doc.current.selectedRelPath;
        if (selected && collapsedRelPaths.some((lost) => selected === lost || selected.startsWith(`${lost}/`))) {
          if (!doc.current.dirty) {
            doc.markDeleted();
          } else {
            doc.setSelectedRelPath("");
            addressbar.render(doc.current.displayPath, doc.current.folderRoot);
          }
        }
      },
      onTreeError: async (error) => {
        if (!isPasswordCancelled(error)) await showError("フォルダを展開できませんでした", error);
      },
      onSearch: (pat, options, searchId) => api.workspaceSearch(pat, options, searchId),
      onCancel: (searchId) => api.workspaceSearchCancel(searchId),
      onCancelError: (error) => showError("検索を中止できませんでした", error),
      onError: (error) => showError("フォルダを検索できませんでした", error),
      onOptionsChange: saveSearchOptions,
      onClear: () => editor.setFindHighlightQuery("", false),
      onOpen: async (result, newTab, query) => {
        if (newTab) {
          if (!(await openInNewTab(result.rel_path, searchResultGoto(result)))) return false;
        } else if (!(await preview.navigateTreeEntry(result.rel_path))) {
          return false;
        }
        // 当たった長さは backend が返す範囲から取る。正規表現や大小の畳み込みでは
        // 入力したパターンの長さと一致しない。
        const [, length] = result.highlights[0] ?? [0, 0];
        if (result.is_filename) {
          editor.setFindHighlightQuery("", false);
          if (!newTab) editor.goTo(result.line, result.col);
        } else {
          editor.setFindHighlightQuery(query.pat, query.matchCase, query.useRegex, query.wholeWord);
          if (!newTab) await editor.selectRange(result.line, result.col, result.col + length);
        }
        return true;
      },
      onReplace: async (result, replacement) => {
        if (result.is_filename) return false;
        if (!(await preview.navigateTreeEntry(result.rel_path))) return false;
        const [, length] = result.highlights[0] ?? [0, 0];
        if (!length) return false;
        return editor.replaceRange(result.line, result.col, result.col + length, replacement);
      },
      onSortChange: (sort) => tabs?.syncFileTreeSort(sort),
    },
    favbar: {
      onOpen: (path, newTab) => runBackground("お気に入りを開けませんでした", () => openPathInTabs(tabs, path, newTab)),
      onOpenInNewWindow: (path) => launchNewWindow({ path }),
      onAddGroupToTabs: (items) => tabs.addLinks(items),
      revealInExplorer,
      currentFile: () => doc.current.draftSavePath !== undefined ? null : addressbar.path || null,
      onError: (error) => showError("お気に入りを移動できませんでした", error),
    },
  },
  loadSearchOptions(),
);
addressbar = workspaceHost.addressbar;
addressbar.setFindActive(editor.isSearchOpen);
sidebar = workspaceHost.sidebar;
window.addEventListener("resize", () => sidebar.fitWidth());
favbar = workspaceHost.favbar;
fileStatusbar = workspaceHost.fileStatusbar;

// 検索の途中経過。確定を待たずに届いた分から並べる
void api.onWorkspaceSearchBatch((batch) => runBackground("検索結果を画面へ反映できませんでした", () =>
  sidebar.acceptSearchBatch(batch.search_id, batch.results)
))
  .then((unlisten) => workspaceSearchListener.set(unlisten))
  .catch((error) => reportBackgroundError("検索結果の受信を開始できませんでした", error));

// フォルダビュー由来の relPath は、独立したファイルタブ用の絶対パスへ戻す
void api.onDocumentLoadProgress((progress) => {
  applyDocumentLoadProgress(loading, loadingMessage, progress);
})
  .then((unlisten) => documentLoadListener.set(unlisten))
  .catch((error) => reportBackgroundError("読み込み進捗の受信を開始できませんでした", error));

void api.onDocumentIndexProgress((progress) => {
  doc.updateIndexProgress(progress);
})
  .then((unlisten) => documentIndexListener.set(unlisten))
  .catch((error) => reportBackgroundError("インデックス進捗の受信を開始できませんでした", error));

void api.onDocumentSaveProgress((progress) => {
  applyDocumentSaveProgress(loading, loadingMessage, progress);
})
  .then((unlisten) => documentSaveListener.set(unlisten))
  .catch((error) => reportBackgroundError("保存進捗の受信を開始できませんでした", error));

void api.onDocFindProgress((progress) => {
  editor.acceptFindProgress(progress);
})
  .then((unlisten) => docFindProgressListener.set(unlisten))
  .catch((error) => reportBackgroundError("検索進捗の受信を開始できませんでした", error));

void api.onDocSearchAllBatch((batch) => {
  editor.acceptSearchAllBatch(batch);
})
  .then((unlisten) => docSearchAllBatchListener.set(unlisten))
  .catch((error) => reportBackgroundError("全て検索結果の受信を開始できませんでした", error));

async function openInNewTab(relPath: string, goto?: api.Pos): Promise<boolean> {
  const root = doc.current.folderRoot;
  if (!root) return false;
  const resolved = sidebar.resolveRealPath(relPath)
    ?? await api.resolveWorkspacePath(relPath).catch(() => joinWindowsRoot(root, relPath));
  return tabs.openInNewTab(resolved, goto);
}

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

const cacheAwareDocumentApi = {
  ...api,
  selectEntry: (relPath: string, openAs?: api.OpenAs) =>
    api.selectEntry(relPath, openAs, getSetting("previewCacheDirectory")),
};

const doc: DocumentController = new DocumentController({
  editor,
  statusbar: editingStatusbar,
  fileStatusbar,
  addressbar,
  sidebar,
  setSidebar,
  setLoading,
  setTitle: (title) => windowChrome.setTitle(title),
  onDocumentChange: (session, keepViewers = false) => {
    missingDocument.hidden = true;
    tabs?.syncActive(session);
    preview.onDocumentChanged(session, keepViewers, tabs?.takeActiveFragment() ?? null);
  },
  onSessionChange: (session) => {
    tabs?.syncActive(session);
    preview.syncPreviewDocument(session);
  },
  hideExternalBanner: () => externalWatch.hide(),
  pickSavePath: async (defaultPath) => {
    const path = await saveDialog({
      filters: [
        ...SAVE_EXTENSIONS.map(({ name, extension }) => ({ name, extensions: [extension] })),
        { name: "すべて", extensions: ["*"] },
      ],
      defaultPath,
    });
    return path ?? null;
  },
}, {
  api: cacheAwareDocumentApi,
  showError,
  confirmSaveDiscard,
  promptFields,
  promptSaveFormat,
  saveFormatFields,
  saveFormatFromValues,
  isPasswordCancelled,
  withArchivePassword,
} satisfies DocumentControllerServices);

function applyExternalInfo(info: api.DocInfo) {
  const line = currentLine;
  doc.applyDocInfo(info, true);
  editor.goTo(line - 1, 0);
}

function applyExternalMetadata(info: api.DocInfo) {
  fileStatusbar.setByteSize(info.byte_len, info.is_huge);
  fileStatusbar.setModifiedAt(info.modified_at);
}

const externalWatch = new ExternalWatch($("external-banner"), {
  canPoll: () => canPollExternalDocument(doc.current) && loading.hidden && missingDocument.hidden,
  canMerge: () => !doc.current.isHuge,
  isDirty: () => doc.current.dirty,
  onReload: applyExternalInfo,
  onMissing: (path) => tabs?.showMissingDocument(path),
  onNotice: (text) => windowChrome.notify(text),
  onError: showError,
  onIgnore: (info) => {
    applyExternalMetadata(info);
    editor.focus();
  },
  onConflict: async (preview, subscribe) => {
    const choice = await confirmExternalMerge(preview, subscribe);
    if (!choice) return false;
    try {
      if (choice === "merge") {
        const info = await api.mergeExternal();
        const line = currentLine;
        doc.applyMergedDocInfo(info);
        editor.goTo(line - 1, 0);
        windowChrome.notify("外部の変更をマージしました。内容を確認して保存してください");
      } else if (choice === "keep") {
        const info = await api.ackExternal();
        applyExternalMetadata(info);
        editor.focus();
      } else {
        applyExternalInfo(await api.reloadFromDisk());
      }
      return true;
    } catch (error) {
      if (choice === "merge" && isExternalMergeRetryError(error)) {
        windowChrome.notify("外部ファイルが再変更されたため、最新の差分を確認してください");
        return "retry";
      }
      await showError("外部変更を解決できませんでした", error);
      return false;
    }
  },
}, api);
window.addEventListener("beforeunload", () => {
  preview.clearExternalPreviewOutput();
  void api.externalPreviewCleanupAll().catch((error) => {
    console.warn("外部プレビューの一時生成物を終了清掃できませんでした", error);
  });
  workspaceSearchListener.dispose();
  documentLoadListener.dispose();
  documentIndexListener.dispose();
  documentSaveListener.dispose();
  externalWindowListener.dispose();
  dragDropListener.dispose();
  viewerFindListener.dispose();
  docFindProgressListener.dispose();
  docSearchAllBatchListener.dispose();
  layoutRuntime?.dispose();
  layoutRuntime = null;
  windowChrome.dispose();
  externalWatch.dispose();
  favbar.dispose();
});

async function openFilesInDiff(firstRelPath: string, secondRelPath: string): Promise<void> {
  if (!isStandardPreviewEnabled("diff", getSetting("enabledStandardPreviews"))) return;
  const activeTabIdBefore = tabs?.state.activeId ?? null;
  const opened = await preview.navigateTreeEntry(firstRelPath);
  if (!opened) return;
  if ((tabs?.state.activeId ?? null) !== activeTabIdBefore) return;
  if (comparableDocumentPath(doc.current.selectedRelPath) !== comparableDocumentPath(firstRelPath)) return;
  const targetPath = await api.setDiffTargetEntry(secondRelPath);
  if ((tabs?.state.activeId ?? null) !== activeTabIdBefore) return;
  if (comparableDocumentPath(doc.current.selectedRelPath) !== comparableDocumentPath(firstRelPath)) return;
  const session = doc.current;
  preview.openPreviewFormat(session, documentPathOf(session), "diff", null, {
    diffTargetPath: targetPath,
  });
}

const folderActions = new FolderActions(doc, {
  sidebar,
  onOpenInNewTab: (relPath, goto) => runBackground("新規タブで開けませんでした", () => openInNewTab(relPath, goto)),
  onOpenInNewWindow: (path, goto) => launchNewWindow({ path, goto: goto ?? null }),
  onOpenAs: (relPath, openAs) => {
    runBackground("指定した形式で開けませんでした", () => preview.navigateTreeEntry(relPath, openAs));
  },
  onOpenDiff: (firstRelPath, secondRelPath) =>
    runBackground("Diffプレビューを開けませんでした", () => openFilesInDiff(firstRelPath, secondRelPath)),
  onAddFavorite: (path) => runBackground("お気に入りに追加できませんでした", () => favbar.addExternal(path)),
  onOpenPath: (path) => {
    runBackground("開けませんでした", () => openPathInTabs(tabs, path));
  },
}, {
  api: cacheAwareDocumentApi,
  showError,
  confirmMessage,
  promptFields,
  registeredCommandPorts: {
    confirmMessage,
    runExternalCommand: api.runExternalCommand,
    writeClipboardText,
  },
  revealInExplorer,
  openInOtherApp,
  onClipboardChange: () => sidebar.refreshFileOperationState(),
  writeClipboardText,
  onRebasePath: (rebase) => tabs?.rebasePaths(rebase),
} satisfies FolderActionsServices);

// ---- 配線 ----
function confirmReloadDiscardingEdits(): Promise<boolean> {
  return confirmMessage(
    "文字コードを指定して再読込",
    "未保存の変更を破棄して、元ファイルを再読込する",
    "再読込"
  );
}

async function pickAndOpen(directory: boolean) {
  try {
    const path = await openDialog({ directory });
    if (typeof path === "string") await tabs.navigatePath(path);
  } catch (error) {
    await reportBackgroundError("ファイルを開けませんでした", error);
  }
}

async function saveCurrentDocument(saveAs = false) {
  const session = doc.current;
  const owner = tabs.state.activeId;
  try { await inlinePreview.waitForCsvEdit(); } catch { return false; }
  if (session !== doc.current || owner !== tabs.state.activeId) return false;
  return saveAs ? doc.saveAs() : doc.save();
}

const commands = createCommandRegistry({
  newFile: () => tabs.newBlank(),
  openFile: () => { void pickAndOpen(false); },
  openFolder: () => { void pickAndOpen(true); },
  save: () => saveCurrentDocument(),
  saveAs: () => saveCurrentDocument(true),
  refresh: () => externalWatch.refresh(),
  quit: () => win.close(),
  find: () => editor.openSearch(),
  reopenClosedTab: () => tabs.reopenLastClosed(),
});

$("toggle-bars").addEventListener("click", () => {
  $("navbars").hidden = !$("navbars").hidden;
});
$("sidebar-toggle").addEventListener("click", () => {
  const currentlyShown = paneVisibilityAt(measuredMainWidth()).sidebarShown;
  // 幅不足による自動退避中は、利用者の開いた状態を保持する。
  if (currentlyShown || sidebarCollapsed) sidebarCollapsed = !sidebarCollapsed;
  updateSidebarVisibility();
});
for (const button of previewOpenButtons) {
  button.addEventListener("click", () => preview.openPreview(button.dataset.previewPlacement as PreviewPlacement));
}

// プレビュー切替は本文上へ常駐させず、エディタと縦スクロールバーの境界へ
// ポインターを近づけたときだけ見せる。キーボード操作中はfocus-visibleで表示する。
let previewToggleHovered = false;
let previewTogglePeekTimer: number | undefined;
function showPreviewTogglePeek() {
  window.clearTimeout(previewTogglePeekTimer);
  previewTogglePeekTimer = undefined;
  mainEl.classList.add("preview-toggle-peek");
}
function hidePreviewTogglePeekLater() {
  window.clearTimeout(previewTogglePeekTimer);
  previewTogglePeekTimer = window.setTimeout(() => {
    previewTogglePeekTimer = undefined;
    if (!previewToggleHovered && !previewOpenButtons.includes(document.activeElement as HTMLButtonElement)) {
      mainEl.classList.remove("preview-toggle-peek");
    }
  }, 450);
}
function pointerNearPreviewBoundary(clientX: number): boolean {
  const boundary = editorHost.getBoundingClientRect().right;
  return isPreviewTogglePeekPoint(
    clientX,
    boundary,
    previewToggle.offsetWidth || PREVIEW_TOGGLE_DEFAULT_WIDTH,
  );
}
mainEl.addEventListener("pointermove", (event) => {
  if (pointerNearPreviewBoundary(event.clientX)) showPreviewTogglePeek();
  else if (!previewToggleHovered) hidePreviewTogglePeekLater();
});

mainEl.addEventListener("pointerleave", hidePreviewTogglePeekLater);
for (const button of previewOpenButtons) {
  button.addEventListener("pointerenter", () => {
    previewToggleHovered = true;
    showPreviewTogglePeek();
  });
  button.addEventListener("pointerleave", () => {
    previewToggleHovered = false;
    hidePreviewTogglePeekLater();
  });
  button.addEventListener("focus", showPreviewTogglePeek);
  button.addEventListener("blur", hidePreviewTogglePeekLater);
}
document.addEventListener("contextmenu", (e) => e.preventDefault());

// サイドバー幅のドラッグ変更
bindSplitterDrag(splitter, {
  onStart: () => {
    if (getSetting("treeAutoFitWidth")) sidebar.setAutoFit(false);
    document.body.classList.add("preview-resizing");
  },
  onMove: (ev) => {
    setSidebarWidth(ev.clientX);
    updateSidebarVisibility();
  },
  onStop: () => {
    document.body.classList.remove("preview-resizing");
    const width = Number.parseFloat(sidebarEl.style.width);
    if (Number.isFinite(width)) setSetting("sidebarWidth", clampSidebarWidth(width));
  },
});

// プレビューの分割軸に沿ってドラッグし、右幅と上下共通の高さを別々に保存する。
bindPreviewResize(previewSplitter, {
  placement: () => preview.getLayoutState().placement,
  bounds: () => {
    const main = mainEl.getBoundingClientRect();
    return { left: editorHost.getBoundingClientRect().left, right: main.right, top: main.top, bottom: main.bottom };
  },
  setSize: (size) => {
    const placement = preview.getLayoutState().placement;
    const main = mainEl.getBoundingClientRect();
    const total = placement === "right" ? main.right - editorHost.getBoundingClientRect().left : main.height;
    const ratio = size / (total - PANE_SPLITTER_WIDTH);
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return;
    preview.setRatio(placement, ratio);
  },
  onStart: () => {
    document.body.classList.add("preview-resizing");
    document.body.classList.toggle("preview-resizing-vertical", preview.getLayoutState().placement !== "right");
  },
  onStop: () => {
    document.body.classList.remove("preview-resizing", "preview-resizing-vertical");
    const layout = preview.getLayoutState();
    setSetting("previewRightRatio", layout.rightRatio);
    setSetting("previewVerticalRatio", layout.verticalRatio);
  },
});

void listen(api.EVENT_NAMES.viewerFind, () => {
  if (document.querySelector(".pf-overlay")) return;
  if (preview.isInlineSearchablePreviewActive()) inlinePreview.triggerFind();
}).then((unlisten) => viewerFindListener.set(unlisten))
  .catch((error) => reportBackgroundError("プレビュー検索ショートカットを受信できませんでした", error));

// グローバルショートカット（検索はフォーカス領域へ振り分ける）
window.addEventListener("keydown", (e) => {
  const command = globalCommandForEvent(commands, e);
  if (!command) return;
  e.preventDefault();
  runBackground(`${command.label}を実行できませんでした`, () => {
    if (command === commands.find) {
      runFindForTarget(e.target, {
        openEditorSearch: () => editor.openSearch(),
        focusWorkspaceSearch: () => sidebar.focusWorkspaceSearch(),
        openPreviewFind: () => {
          if (preview.isInlineSearchablePreviewActive()) inlinePreview.triggerFind();
        },
      });
      return;
    }
    return command.run();
  });
});

// お気に入りバー上へのdropは登録、それ以外は従来どおり開く
async function bindDragDropListener() {
  try {
    const unlisten = await getCurrentWebview().onDragDropEvent((ev) => {
      if (ev.payload.type !== "drop" || ev.payload.paths.length === 0) return;
      const scale = window.devicePixelRatio || 1;
      const cssX = ev.payload.position.x / scale;
      const cssY = ev.payload.position.y / scale;
      if (document.elementFromPoint(cssX, cssY)?.closest("#favbar")) {
        void favbar.addDropped(ev.payload.paths, cssX, cssY)
          .catch((error) => reportBackgroundError("お気に入りへ追加できませんでした", error));
      } else {
        void tabs.open(ev.payload.paths[0])
          .catch((error) => reportBackgroundError("ドロップしたファイルを開けませんでした", error));
      }
    });
    dragDropListener.set(unlisten);
  } catch (error) {
    await reportBackgroundError("ファイルのドロップを受信できませんでした", error);
  }
}

// フォルダビューは他アプリによる増減を拾うため定期的に取り直す
let folderRefreshRunning = false;
let folderRefreshErrorReported = false;
async function refreshFolderPeriodically() {
  if (document.hidden) return;
  fileStatusbar.refreshModifiedAt();
  if (!doc.current.folderRoot || folderRefreshRunning) return;
  folderRefreshRunning = true;
  try {
    await sidebar.refreshFolderEntries();
    folderRefreshErrorReported = false;
  } catch (error) {
    // 一時的に列挙できなくても、次の周期で再試行する。
    if (!folderRefreshErrorReported) {
      folderRefreshErrorReported = true;
      await reportBackgroundError("フォルダ一覧を更新できませんでした", error);
    }
  } finally {
    folderRefreshRunning = false;
  }
}
window.setInterval(() => {
  void refreshFolderPeriodically();
}, 3000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refreshFolderPeriodically();
});

// ---- 起動 ----
const storedTabs = secondaryInstance ? { tabs: [], activeId: null } : getSetting("openTabs");
await runAppStartup({
  createTabs: () => {
    tabs = new TabManager($("tabs"), doc, {
      cancelDocumentOpen: api.cancelDocumentOpen,
      onMissingDocument: (path) => {
        preview.clearPreview(doc.current);
        missingDocument.textContent = `ファイルが見つかりません\n${path}`;
        missingDocument.hidden = false;
      },
      onChange: (state) => {
        preview.onTabsChanged(state.tabs.map((tab) => tab.id));
        if (!secondaryInstance) setSetting("openTabs", state);
      },
      workspace: {
        capture: () => ({ ...sidebar.captureViewState(), fileTreeWidth: manualSidebarWidth, gitPreviewPath: preview.getGitPreviewPath() }),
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
    await bindDragDropListener();
    const unlisten = await api.onExternalWindowRequest(drainExternalWindowRequests);
    externalWindowListener.set(unlisten);
    drainExternalWindowRequests();
  },
  finish: () => doc.updateTitle(),
  reportError: reportBackgroundError,
});
