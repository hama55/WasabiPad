import * as api from "../api";
import type { DocumentController } from "../document/document-controller";
import { applyDocumentLoadProgress, applyDocumentSaveProgress } from "../document/document-load-progress";
import type { TabManager } from "../document/tabs";
import { getCurrentWebview, listen } from "../platform";
import { bindPaneSplitters } from "../preview/pane-splitters";
import type { PreviewController } from "../preview/preview-controller";
import { bindPreviewTogglePeek } from "../preview/preview-toggle-peek";
import { processExternalWindowRequests } from "../settings/external-window-request";
import { getSetting, setSetting } from "../settings/settings";
import { createAsyncUnlisten } from "../shared/async-unlisten";
import { createCommandRegistry, globalCommandForEvent, runFindForTarget } from "../shared/commands";
import type { ExternalWatch } from "../shared/external-watch";
import { initMenu } from "../shared/menu";
import type { PreviewPlacement } from "../shared/preview-layout";
import { startFolderRefreshLoop } from "../workspace/folder-refresh-loop";
import type { EditingSurfaceHost } from "./editing-surface-host";
import type { WorkspaceHost } from "./workspace-host";

export interface AppEventsDeps {
  win: { show: () => Promise<void>; setFocus: () => Promise<void>; close: () => Promise<void> };
  mainEl: HTMLElement;
  sidebarEl: HTMLElement;
  editorHost: HTMLElement;
  splitterEl: HTMLElement;
  previewSplitterEl: HTMLElement;
  previewToggle: HTMLButtonElement;
  previewOpenButtons: HTMLButtonElement[];
  toggleBarsButton: HTMLElement;
  navbarsEl: HTMLElement;
  sidebarToggleButton: HTMLElement;
  dropdownEl: HTMLElement;
  loadingEl: HTMLElement;
  loadingMessageEl: HTMLElement;
  editor: EditingSurfaceHost["editor"];
  inlinePreview: EditingSurfaceHost["preview"];
  sidebar: WorkspaceHost["sidebar"];
  favbar: WorkspaceHost["favbar"];
  fileStatusbar: WorkspaceHost["fileStatusbar"];
  doc: DocumentController;
  externalWatch: ExternalWatch;
  preview: PreviewController;
  getTabs: () => TabManager;
  pickAndOpen: (directory: boolean) => Promise<void>;
  saveCurrentDocument: (saveAs?: boolean) => Promise<boolean>;
  toggleSidebarCollapsed: () => void;
  setSidebarWidth: (width: unknown) => void;
  updateSidebarVisibility: () => void;
  runBackground: (title: string, operation: () => void | Promise<unknown>) => void;
  reportBackgroundError: (title: string, error: unknown) => Promise<void>;
}

export interface AppEvents {
  bindPostStartup: () => Promise<void>;
  dispose: () => void;
}

export function createAppEvents(deps: AppEventsDeps): AppEvents {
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
  const domController = new AbortController();
  const { signal } = domController;

  void api.onWorkspaceSearchBatch((batch) => deps.runBackground("検索結果を画面へ反映できませんでした", () =>
    deps.sidebar.acceptSearchBatch(batch.search_id, batch.results)
  ))
    .then((unlisten) => workspaceSearchListener.set(unlisten))
    .catch((error) => deps.reportBackgroundError("検索結果の受信を開始できませんでした", error));

  void api.onDocumentLoadProgress((progress) => {
    applyDocumentLoadProgress(deps.loadingEl, deps.loadingMessageEl, progress);
  })
    .then((unlisten) => documentLoadListener.set(unlisten))
    .catch((error) => deps.reportBackgroundError("読み込み進捗の受信を開始できませんでした", error));

  void api.onDocumentIndexProgress((progress) => {
    deps.doc.updateIndexProgress(progress);
  })
    .then((unlisten) => documentIndexListener.set(unlisten))
    .catch((error) => deps.reportBackgroundError("インデックス進捗の受信を開始できませんでした", error));

  void api.onDocumentSaveProgress((progress) => {
    applyDocumentSaveProgress(deps.loadingEl, deps.loadingMessageEl, progress);
  })
    .then((unlisten) => documentSaveListener.set(unlisten))
    .catch((error) => deps.reportBackgroundError("保存進捗の受信を開始できませんでした", error));

  void api.onDocFindProgress((progress) => {
    deps.editor.acceptFindProgress(progress);
  })
    .then((unlisten) => docFindProgressListener.set(unlisten))
    .catch((error) => deps.reportBackgroundError("検索進捗の受信を開始できませんでした", error));

  void api.onDocSearchAllBatch((batch) => {
    deps.editor.acceptSearchAllBatch(batch);
  })
    .then((unlisten) => docSearchAllBatchListener.set(unlisten))
    .catch((error) => deps.reportBackgroundError("全て検索結果の受信を開始できませんでした", error));

  const commands = createCommandRegistry({
    newFile: () => deps.getTabs().newBlank(),
    openFile: () => { void deps.pickAndOpen(false); },
    openFolder: () => { void deps.pickAndOpen(true); },
    save: () => deps.saveCurrentDocument(),
    saveAs: () => deps.saveCurrentDocument(true),
    refresh: () => deps.externalWatch.refresh(),
    quit: () => deps.win.close(),
    find: () => deps.editor.openSearch(),
    reopenClosedTab: () => deps.getTabs().reopenLastClosed(),
  });

  deps.toggleBarsButton.addEventListener("click", () => {
    deps.navbarsEl.hidden = !deps.navbarsEl.hidden;
  }, { signal });
  deps.sidebarToggleButton.addEventListener("click", deps.toggleSidebarCollapsed, { signal });
  for (const button of deps.previewOpenButtons) {
    button.addEventListener(
      "click",
      () => deps.preview.openPreview(button.dataset.previewPlacement as PreviewPlacement),
      { signal },
    );
  }

  const menuController = initMenu(deps.dropdownEl);

  const unbindPreviewTogglePeek = bindPreviewTogglePeek({
    mainEl: deps.mainEl,
    editorHost: deps.editorHost,
    previewToggle: deps.previewToggle,
    previewOpenButtons: deps.previewOpenButtons,
  });
  document.addEventListener("contextmenu", (e) => e.preventDefault(), { signal });

  const unbindPaneSplitters = bindPaneSplitters({
    sidebarSplitter: deps.splitterEl,
    previewSplitter: deps.previewSplitterEl,
    mainEl: deps.mainEl,
    sidebarEl: deps.sidebarEl,
    editorHost: deps.editorHost,
    getTreeAutoFitWidth: () => getSetting("treeAutoFitWidth"),
    disableTreeAutoFit: () => deps.sidebar.setAutoFit(false),
    setSidebarWidth: deps.setSidebarWidth,
    updateSidebarVisibility: deps.updateSidebarVisibility,
    saveSidebarWidth: (width) => setSetting("sidebarWidth", width),
    getPreviewLayoutState: () => deps.preview.getLayoutState(),
    setPreviewRatio: (placement, ratio) => deps.preview.setRatio(placement, ratio),
    savePreviewRatios: (rightRatio, verticalRatio) => {
      setSetting("previewRightRatio", rightRatio);
      setSetting("previewVerticalRatio", verticalRatio);
    },
  });

  void listen(api.EVENT_NAMES.viewerFind, () => {
    if (document.querySelector(".pf-overlay")) return;
    if (deps.preview.isInlineSearchablePreviewActive()) deps.inlinePreview.triggerFind();
  }).then((unlisten) => viewerFindListener.set(unlisten))
    .catch((error) => deps.reportBackgroundError("プレビュー検索ショートカットを受信できませんでした", error));

  window.addEventListener("keydown", (e) => {
    const command = globalCommandForEvent(commands, e);
    if (!command) return;
    e.preventDefault();
    deps.runBackground(`${command.label}を実行できませんでした`, () => {
      if (command === commands.find) {
        runFindForTarget(e.target, {
          openEditorSearch: () => deps.editor.openSearch(),
          focusEditorSearch: () => deps.editor.focusSearchInput(),
          focusWorkspaceSearch: () => deps.sidebar.focusWorkspaceSearch(),
          openPreviewFind: () => {
            if (deps.preview.isInlineSearchablePreviewActive()) deps.inlinePreview.triggerFind();
          },
        });
        return;
      }
      return command.run();
    });
  }, { signal });

  function drainExternalWindowRequests() {
    externalRequestChain = externalRequestChain.then(async () => {
      const requests = await api.takePendingWindowRequests();
      await processExternalWindowRequests(requests, {
        open: (path, goto) => deps.getTabs().open(path, goto),
        show: () => deps.win.show(),
        focus: () => deps.win.setFocus(),
        onError: (error) => deps.reportBackgroundError("外部からファイルを開けませんでした", error),
      });
    }).catch((error) => deps.reportBackgroundError("外部からの起動要求を処理できませんでした", error));
  }

  async function bindDragDropListener() {
    try {
      const unlisten = await getCurrentWebview().onDragDropEvent((ev) => {
        if (ev.payload.type !== "drop" || ev.payload.paths.length === 0) return;
        const scale = window.devicePixelRatio || 1;
        const cssX = ev.payload.position.x / scale;
        const cssY = ev.payload.position.y / scale;
        if (document.elementFromPoint(cssX, cssY)?.closest("#favbar")) {
          void deps.favbar.addDropped(ev.payload.paths, cssX, cssY)
            .catch((error) => deps.reportBackgroundError("お気に入りへ追加できませんでした", error));
        } else {
          void deps.getTabs().open(ev.payload.paths[0])
            .catch((error) => deps.reportBackgroundError("ドロップしたファイルを開けませんでした", error));
        }
      });
      dragDropListener.set(unlisten);
    } catch (error) {
      await deps.reportBackgroundError("ファイルのドロップを受信できませんでした", error);
    }
  }

  const stopFolderRefreshLoop = startFolderRefreshLoop({
    hasFolderRoot: () => Boolean(deps.doc.current.folderRoot),
    refreshModifiedAt: () => deps.fileStatusbar.refreshModifiedAt(),
    refreshFolderEntries: () => deps.sidebar.refreshFolderEntries(),
    onError: deps.reportBackgroundError,
  });

  return {
    bindPostStartup: async () => {
      await bindDragDropListener();
      const unlisten = await api.onExternalWindowRequest(drainExternalWindowRequests);
      externalWindowListener.set(unlisten);
      drainExternalWindowRequests();
    },
    dispose: () => {
      domController.abort();
      workspaceSearchListener.dispose();
      documentLoadListener.dispose();
      documentIndexListener.dispose();
      documentSaveListener.dispose();
      externalWindowListener.dispose();
      dragDropListener.dispose();
      viewerFindListener.dispose();
      docFindProgressListener.dispose();
      docSearchAllBatchListener.dispose();
      unbindPreviewTogglePeek();
      unbindPaneSplitters();
      stopFolderRefreshLoop();
      menuController.dispose();
    },
  };
}
