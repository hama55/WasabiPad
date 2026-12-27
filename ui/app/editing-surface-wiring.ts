import * as api from "../api";
import type { DocumentController } from "../document/document-controller";
import type { StatusBarPorts } from "../document/statusbar";
import type { TabManager } from "../document/tabs";
import type { EditorPorts } from "../editor/editor";
import type { PreviewController } from "../preview/preview-controller";
import type { RegisteredCommandMenuPorts } from "../settings/registered-command-menu";
import { getSetting, setSetting } from "../settings/settings";
import { archiveRelOf } from "../shared/archive-path";
import { withArchivePassword } from "../shared/archive-password";
import { createDiagramAssetReader, diagramAssetPrefix } from "../shared/diagram-asset-reader";
import { showError } from "../shared/dialogs";
import { confirmMessage } from "../shared/prompt";
import { openInOtherApp, revealInExplorer } from "../workspace/folder-actions";
import type { EditingSurfaceHost, EditingSurfaceHostPorts } from "./editing-surface-host";
import type { WorkspaceHost } from "./workspace-host";

export interface EditingSurfaceWiringDeps {
  getDoc: () => DocumentController;
  getTabs: () => TabManager;
  getEditor: () => EditingSurfaceHost["editor"];
  getInlinePreview: () => EditingSurfaceHost["preview"];
  getEditingStatusbar: () => EditingSurfaceHost["statusbar"];
  getSidebar: () => WorkspaceHost["sidebar"] | undefined;
  getAddressbar: () => WorkspaceHost["addressbar"] | undefined;
  preview: PreviewController;
  registeredCommandPorts: RegisteredCommandMenuPorts;
  runBackground: (title: string, operation: () => void | Promise<unknown>) => void;
  launchNewWindow: (request: Partial<api.WindowRequest>) => Promise<boolean>;
  scheduleImageCleanup: () => void;
  onCurrentLineChange: (line: number) => void;
  confirmReloadDiscardingEdits?: () => Promise<boolean>;
}

export interface EditingSurfaceWiring {
  hostPorts: EditingSurfaceHostPorts;
  restoreEditorFont: (family: string, size: number, changed?: "family" | "size" | "both") => void;
}

export function createEditingSurfaceWiring(deps: EditingSurfaceWiringDeps): EditingSurfaceWiring {
  let restoringEditorFont = false;
  let previewingEditorFont = false;

  const confirmReloadDiscardingEdits = deps.confirmReloadDiscardingEdits ?? (() => confirmMessage(
    "文字コードを指定して再読込",
    "未保存の変更を破棄して、元ファイルを再読込する",
    "再読込",
  ));

  function previewEditorFont(family: string, size: number, changed: "family" | "size") {
    previewingEditorFont = true;
    try {
      deps.getEditor().setFont(family, size, changed);
    } finally {
      previewingEditorFont = false;
    }
    if (changed === "family") deps.getInlinePreview().setFontFamily(family);
  }

  function restoreEditorFont(family: string, size: number, changed?: "family" | "size" | "both") {
    if (restoringEditorFont) return;
    restoringEditorFont = true;
    try {
      deps.getEditor().setFont(family, size, changed);
    } finally {
      restoringEditorFont = false;
    }
  }

  const statusbarPorts = {
    onGoTo: (line) => deps.getEditor().goTo(line, 0),
    onFontFamily: (family) => deps.getEditor().setFont(family, getSetting("fontSize"), "family"),
    onFontSize: (size) => deps.getEditor().setFont(getSetting("fontFamily"), size, "size"),
    onPreviewFontFamily: (family) => previewEditorFont(family, getSetting("fontSize"), "family"),
    onPreviewFontSize: (size) => previewEditorFont(getSetting("fontFamily"), size, "size"),
    onPreviewDelimiter: () => deps.getInlinePreview().openDelimiter(),
    onWrap: (on) => deps.getEditor().setWrap(on),
    onPrivacyMode: (on) => {
      deps.getEditor().setPrivacyMode(on);
      deps.preview.setPrivacyMode(on);
      deps.getTabs().syncPrivacyMode(on);
    },
    onIndent: (size) => {
      setSetting("indentSize", size);
      deps.getEditor().setTabSize(size);
    },
    onReadEncoding: async (encoding) => {
      const doc = deps.getDoc();
      if (doc.current.dirty && !(await confirmReloadDiscardingEdits())) return false;
      return doc.reloadWithEncoding(encoding);
    },
    onEol: (eol) => deps.getDoc().setEol(eol),
    onError: showError,
  } satisfies StatusBarPorts;

  const editorPorts = {
    onDocChange: (lineCount, edits) => {
      const doc = deps.getDoc();
      doc.onEdit(lineCount);
      deps.getEditingStatusbar().setLineCount(lineCount);
      deps.getSidebar()?.refreshWorkspaceSearch(doc.current.selectedRelPath, edits ?? []);
      deps.scheduleImageCleanup();
    },
    onCursor: (line, col) => {
      deps.onCurrentLineChange(line);
      deps.getEditingStatusbar().setCursor(line, col);
      deps.getTabs()?.syncCursor(line - 1);
    },
    onFontChange: (family, size, changed) => {
      if (previewingEditorFont) return;
      deps.getEditingStatusbar().setFont(family, size);
      if (changed !== "size") deps.getInlinePreview().setFontFamily(family);
      if (!restoringEditorFont) {
        restoringEditorFont = true;
        try {
          if (changed !== "size") setSetting("fontFamily", family);
          if (changed !== "family") setSetting("fontSize", size);
        } finally {
          restoringEditorFont = false;
        }
      }
    },
    registeredCommandPorts: deps.registeredCommandPorts,
    openExternally: (path) => openInOtherApp(path),
    openExternalUrl: (url) => api.openExternalUrl(url),
    openInNewTab: () => deps.runBackground("新規タブで開けませんでした", () => deps.getTabs().openCurrentInNewTab()),
    openInNewWindow: (path) => deps.runBackground("新規ウィンドウで開けませんでした", () => deps.launchNewWindow({ path })),
    openAs: (openAs) => deps.runBackground("指定した形式で開けませんでした", () => deps.getTabs().openCurrentAs(openAs)),
    revealInExplorer: (path, isDir) => revealInExplorer(path, isDir),
    onError: (message, error) => showError(message, error),
    togglePreview: () => deps.preview.openPreview(),
    cancelPendingViewerOpen: () => deps.getInlinePreview().cancelPendingExternalOpen(),
    openViewer: deps.preview.openViewer,
    updateViewer: (label, text, selection, scrollMode) => deps.getInlinePreview().update(label, text, selection, scrollMode),
    closeViewer: (label) => deps.getInlinePreview().close(label),
    saveImage: async (bytes, mimeType) => {
      return withArchivePassword(
        archiveRelOf(deps.getDoc().current.selectedRelPath),
        () => api.savePastedImage(bytes, mimeType),
      );
    },
    onSearchVisibilityChange: (open) => deps.getAddressbar()?.setFindActive(open),
    prepareDiagram: async () => {
      const tabs = deps.getTabs();
      const doc = deps.getDoc();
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
        assetPrefix: diagramAssetPrefix(archiveEntry ?? sourcePath),
        isCurrent,
        readImage: createDiagramAssetReader({ sourcePath, archivePath: session.archivePath, archiveEntry }, {
          readLocal: api.readDiagramAsset,
          readArchive: (archive, entry) =>
            withArchivePassword(archiveRelOf(session.selectedRelPath), () => api.readArchiveAsset(archive, entry)),
        }),
        saveImage: async (bytes, mimeType, shared) => {
          ensureCurrent();
          return withArchivePassword(
            archiveRelOf(session.selectedRelPath),
            () => api.saveDiagramImage(Array.from(new Uint8Array(bytes)), mimeType, shared, sourcePath, archiveEntry),
          );
        },
        finish: async () => { ensureCurrent(); await api.finishDiagramAssets(sourcePath, archiveEntry); },
        applyEdit: async (start, end, caret, text, expected, expectedLine) => {
          ensureCurrent();
          return api.applyDiagramEdit(start, end, caret, text, expected, expectedLine, sourcePath, archiveEntry);
        },
      };
    },
  } satisfies EditorPorts;

  return {
    hostPorts: {
      editor: editorPorts,
      preview: deps.preview.inlinePreviewPorts,
      statusbar: statusbarPorts,
    },
    restoreEditorFont,
  };
}
