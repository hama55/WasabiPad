import * as api from "../api";
import {
  canPollExternalDocument,
  DocumentController,
  SAVE_EXTENSIONS,
  type DocumentControllerServices,
} from "../document/document-controller";
import { promptSaveFormat, saveFormatFields, saveFormatFromValues } from "../document/save-format";
import type { TabManager } from "../document/tabs";
import { saveDialog } from "../platform";
import type { PreviewController } from "../preview/preview-controller";
import { getSetting } from "../settings/settings";
import { archiveRelOf } from "../shared/archive-path";
import { isPasswordCancelled, withArchivePassword } from "../shared/archive-password";
import { showError } from "../shared/dialogs";
import { confirmExternalMerge, isExternalMergeRetryError } from "../shared/external-merge";
import { ExternalWatch } from "../shared/external-watch";
import { confirmSaveDiscard, promptFields } from "../shared/prompt";
import type { EditingSurfaceHost } from "./editing-surface-host";
import type { WorkspaceHost } from "./workspace-host";

export interface DocumentWatchWiringDeps {
  externalBannerEl: HTMLElement;
  loadingEl: HTMLElement;
  missingDocumentEl: HTMLElement;
  editor: EditingSurfaceHost["editor"];
  editingStatusbar: EditingSurfaceHost["statusbar"];
  inlinePreview: EditingSurfaceHost["preview"];
  fileStatusbar: WorkspaceHost["fileStatusbar"];
  addressbar: WorkspaceHost["addressbar"];
  sidebar: WorkspaceHost["sidebar"];
  preview: PreviewController;
  getTabs: () => TabManager | undefined;
  getCurrentLine: () => number;
  setSidebar: (on: boolean, label?: string) => void;
  setLoading: (active: boolean, message?: string) => void;
  setTitle: (title: string) => void;
  notify: (text: string) => void;
  reportBackgroundError: (title: string, error: unknown) => Promise<void>;
}

export interface DocumentWatchWiring {
  cacheAwareDocumentApi: typeof api;
  doc: DocumentController;
  externalWatch: ExternalWatch;
  saveCurrentDocument: (saveAs?: boolean) => Promise<boolean>;
  scheduleImageCleanup: () => void;
  dispose: () => void;
}

export function createDocumentWatchWiring(deps: DocumentWatchWiringDeps): DocumentWatchWiring {
  let imageCleanupTimer: number | undefined;
  let externalWatch!: ExternalWatch;

  const cacheAwareDocumentApi: typeof api = {
    ...api,
    selectEntry: (relPath: string, openAs?: api.OpenAs) =>
      api.selectEntry(relPath, openAs, getSetting("previewCacheDirectory")),
  };

  const doc = new DocumentController({
    editor: deps.editor,
    statusbar: deps.editingStatusbar,
    fileStatusbar: deps.fileStatusbar,
    addressbar: deps.addressbar,
    sidebar: deps.sidebar,
    setSidebar: deps.setSidebar,
    setLoading: deps.setLoading,
    setTitle: deps.setTitle,
    onDocumentChange: (session, keepViewers = false) => {
      deps.missingDocumentEl.hidden = true;
      const tabs = deps.getTabs();
      tabs?.syncActive(session);
      deps.preview.onDocumentChanged(session, keepViewers, tabs?.takeActiveFragment() ?? null);
    },
    onSessionChange: (session) => {
      deps.getTabs()?.syncActive(session);
      deps.preview.syncPreviewDocument(session);
    },
    onDocumentSaved: (session) => {
      deps.preview.onDocumentSaved(session);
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
    const line = deps.getCurrentLine();
    doc.applyDocInfo(info, true);
    deps.editor.goTo(line - 1, 0);
  }

  function applyExternalMetadata(info: api.DocInfo) {
    deps.fileStatusbar.setByteSize(info.byte_len, info.is_huge);
    deps.fileStatusbar.setModifiedAt(info.modified_at);
  }

  externalWatch = new ExternalWatch(deps.externalBannerEl, {
    canPoll: () => canPollExternalDocument(doc.current) && deps.loadingEl.hidden && deps.missingDocumentEl.hidden,
    canMerge: () => !doc.current.isHuge,
    isDirty: () => doc.current.dirty,
    onReload: applyExternalInfo,
    onMissing: (path) => deps.getTabs()?.showMissingDocument(path),
    onNotice: deps.notify,
    onError: showError,
    onIgnore: (info) => {
      applyExternalMetadata(info);
      deps.editor.focus();
    },
    onConflict: async (preview, subscribe) => {
      const choice = await confirmExternalMerge(preview, subscribe);
      if (!choice) return false;
      try {
        if (choice === "merge") {
          const info = await api.mergeExternal();
          const line = deps.getCurrentLine();
          doc.applyMergedDocInfo(info);
          deps.editor.goTo(line - 1, 0);
          deps.notify("外部の変更をマージしました。内容を確認して保存してください");
        } else if (choice === "keep") {
          const info = await api.ackExternal();
          applyExternalMetadata(info);
          deps.editor.focus();
        } else {
          applyExternalInfo(await api.reloadFromDisk());
        }
        return true;
      } catch (error) {
        if (choice === "merge" && isExternalMergeRetryError(error)) {
          deps.notify("外部ファイルが再変更されたため、最新の差分を確認してください");
          return "retry";
        }
        await showError("外部変更を解決できませんでした", error);
        return false;
      }
    },
  }, api);

  function scheduleImageCleanup() {
    window.clearTimeout(imageCleanupTimer);
    const path = doc.current.savePath;
    if (!path) return;
    const archiveRelPath = archiveRelOf(doc.current.selectedRelPath);
    imageCleanupTimer = window.setTimeout(() => {
      imageCleanupTimer = undefined;
      if (doc.current.savePath !== path) return;
      void withArchivePassword(archiveRelPath, () => api.cleanupUnusedImages(path))
        .catch((error) => deps.reportBackgroundError("不要な画像を削除できませんでした", error));
    }, 400);
  }

  async function saveCurrentDocument(saveAs = false): Promise<boolean> {
    const session = doc.current;
    const owner = deps.getTabs()?.state.activeId;
    try { await deps.inlinePreview.waitForCsvEdit(); } catch { return false; }
    if (session !== doc.current || owner !== deps.getTabs()?.state.activeId) return false;
    return saveAs ? doc.saveAs() : doc.save();
  }

  return {
    cacheAwareDocumentApi,
    doc,
    externalWatch,
    saveCurrentDocument,
    scheduleImageCleanup,
    dispose: () => {
      window.clearTimeout(imageCleanupTimer);
      externalWatch.dispose();
    },
  };
}
