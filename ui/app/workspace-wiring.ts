import * as api from "../api";
import type { DocumentController } from "../document/document-controller";
import type { TabManager } from "../document/tabs";
import { openDialog, writeClipboardText } from "../platform";
import { openFilesInDiff as launchFilesInDiff } from "../preview/diff-launcher";
import type { PaneLayoutController } from "../preview/pane-layout-controller";
import type { PreviewController } from "../preview/preview-controller";
import { getSetting, loadSearchOptions, saveSearchOptions } from "../settings/settings";
import { isPasswordCancelled, withArchivePassword } from "../shared/archive-password";
import { showError } from "../shared/dialogs";
import { comparablePath, joinWindowsRoot, parentDirectory } from "../shared/path";
import { clampSidebarWidth } from "../shared/preview-layout";
import { confirmMessage, promptFields } from "../shared/prompt";
import { isStandardPreviewEnabled } from "../shared/viewer-formats";
import {
  FolderActions,
  openInOtherApp,
  revealInExplorer,
  type FolderActionsServices,
} from "../workspace/folder-actions";
import { openPath as openPathInTabs, reopenFolderPreservingTree } from "../workspace/path-opener";
import { searchResultGoto } from "../workspace/search-results";
import type { EditingSurfaceHost } from "./editing-surface-host";
import { WorkspaceHost, type WorkspaceHostElements } from "./workspace-host";

export interface WorkspaceWiringDeps {
  elements: WorkspaceHostElements;
  getDoc: () => DocumentController;
  getTabs: () => TabManager;
  getEditor: () => EditingSurfaceHost["editor"];
  paneLayout: PaneLayoutController;
  preview: PreviewController;
  openSettings: () => void;
  saveCurrentDocument: (saveAs?: boolean) => Promise<boolean>;
  launchNewWindow: (request?: Partial<api.WindowRequest>) => Promise<boolean>;
  runBackground: (title: string, operation: () => void | Promise<unknown>) => void;
  reportBackgroundError: (title: string, error: unknown) => Promise<void>;
  updateSidebarVisibility: () => void;
}

export interface WorkspaceWiring {
  host: WorkspaceHost;
  createFolderActions: (doc: DocumentController, cacheAwareApi: typeof api) => FolderActions;
  pickAndOpen: (directory: boolean) => Promise<void>;
  openFromAddressBar: (rawPath: string, newTab?: boolean) => Promise<boolean>;
  dispose: () => void;
}

export function createWorkspaceWiring(deps: WorkspaceWiringDeps): WorkspaceWiring {
  let folderActions: FolderActions | undefined;
  let host!: WorkspaceHost;

  function currentAddressBarBaseDir(): string | null {
    const current = deps.getDoc().current;
    if (current.folderRoot) return current.folderRoot;
    if (current.savePath) return parentDirectory(current.savePath);
    if (current.draftSavePath) return parentDirectory(current.draftSavePath);
    return null;
  }

  async function openFromAddressBar(rawPath: string, newTab?: boolean): Promise<boolean> {
    let target = rawPath;
    const doc = deps.getDoc();
    if (newTab === undefined) {
      const resolved = await api.resolveAddressBarPath(rawPath, currentAddressBarBaseDir());
      if (!resolved) return false;
      if (doc.current.draftSavePath && comparablePath(resolved) === comparablePath(doc.current.draftSavePath)) {
        return false;
      }
      target = resolved;
    }
    return openPathInTabs(deps.getTabs(), target, newTab);
  }

  async function openInNewTab(relPath: string, goto?: api.Pos): Promise<boolean> {
    const root = deps.getDoc().current.folderRoot;
    if (!root) return false;
    const resolved = host.sidebar.resolveRealPath(relPath)
      ?? await api.resolveWorkspacePath(relPath).catch(() => joinWindowsRoot(root, relPath));
    return deps.getTabs().openInNewTab(resolved, goto);
  }

  async function pickAndOpen(directory: boolean): Promise<void> {
    try {
      const path = await openDialog({ directory });
      if (typeof path === "string") await deps.getTabs().navigatePath(path);
    } catch (error) {
      await deps.reportBackgroundError("ファイルを開けませんでした", error);
    }
  }

  async function openFilesInDiff(firstRelPath: string, secondRelPath: string): Promise<void> {
    await launchFilesInDiff(firstRelPath, secondRelPath, {
      isDiffEnabled: () => isStandardPreviewEnabled("diff", getSetting("enabledStandardPreviews")),
      getActiveTabId: () => deps.getTabs()?.state.activeId ?? null,
      getCurrentSession: () => deps.getDoc().current,
      navigateTreeEntry: (relPath) => deps.preview.navigateTreeEntry(relPath),
      setDiffTargetEntry: (relPath) => api.setDiffTargetEntry(relPath),
      openDiffPreview: (session, path, targetPath) => {
        deps.preview.openPreviewFormat(session, path, "diff", null, { diffTargetPath: targetPath });
      },
    });
  }

  const sidebarEl = deps.elements.sidebar;
  host = new WorkspaceHost(
    deps.elements,
    {
      addressbar: {
        onOpen: (path, newTab) => deps.runBackground("開けませんでした", () => openFromAddressBar(path, newTab)),
        onSave: () => deps.runBackground("保存できませんでした", () => deps.saveCurrentDocument()),
        onSaveAs: () => deps.runBackground("名前を付けて保存できませんでした", () => deps.saveCurrentDocument(true)),
        onNew: () => deps.runBackground("新規ウィンドウを開けませんでした", () => deps.launchNewWindow()),
        onFind: () => deps.getEditor().toggleSearch(),
        onPick: () => deps.runBackground("ファイルを開けませんでした", () => pickAndOpen(false)),
        onFavorite: () => deps.runBackground("お気に入りに追加できませんでした", () => host.favbar.addCurrent()),
        onSettings: deps.openSettings,
      },
      sidebar: {
        onClearSelection: () => {
          const doc = deps.getDoc();
          const tabs = deps.getTabs();
          const root = doc.current.folderRoot;
          if (!root) return Promise.resolve(false);
          const owner = tabs.state.activeId;
          return reopenFolderPreservingTree(tabs, root, host.sidebar, () =>
            tabs.state.activeId === owner && doc.current.folderRoot === root && !doc.current.selectedRelPath);
        },
        onSelect: async (relPath, newTab) => {
          if (newTab) return openInNewTab(relPath);
          return deps.preview.navigateTreeEntry(relPath);
        },
        onGitPreview: deps.preview.openGitPreview,
        onContextMenu: (x, y, target, selected) => folderActions?.showContextMenu(x, y, target, selected),
        onFileCommand: (command, selected) => folderActions?.executeCommand(command, selected),
        onRenameEntry: (relPath, newName) => folderActions?.renameEntry(relPath, newName),
        isCut: (relPath) => folderActions?.isCut(relPath) ?? false,
        onExpandArchive: (relPath) =>
          withArchivePassword(relPath, () => api.listArchiveEntries(relPath)),
        onExpandFolder: (relDir) => api.listFolderEntries(relDir),
        onFolderMetadata: (paths, includeCounts) => api.folderMetadata(paths, includeCounts),
        onAutoFitChange: (enabled, width) => {
          if (!enabled) {
            sidebarEl.style.width = `${deps.paneLayout.getManualSidebarWidth()}px`;
          } else {
            const mainWidth = deps.paneLayout.measuredMainWidth();
            if (width <= 18 || mainWidth <= 0 || sidebarEl.hidden) return;
            const fitted = Math.min(clampSidebarWidth(width), deps.paneLayout.autoFitMaximum(mainWidth));
            if (deps.paneLayout.readSidebarWidth() === fitted) return;
            sidebarEl.style.width = `${fitted}px`;
          }
          deps.updateSidebarVisibility();
        },
        onDropEntries: (request) => folderActions!.dropEntries(request),
        onUndoLastDrop: () => folderActions!.undoLastDrop(),
        onExpandedLinkLost: (collapsedRelPaths) => {
          const doc = deps.getDoc();
          const selected = doc.current.selectedRelPath;
          if (selected && collapsedRelPaths.some((lost) => selected === lost || selected.startsWith(`${lost}/`))) {
            if (!doc.current.dirty) {
              doc.markDeleted();
            } else {
              doc.setSelectedRelPath("");
              host.addressbar.render(doc.current.displayPath, doc.current.folderRoot);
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
        onClear: () => deps.getEditor().setFindHighlightQuery("", false),
        onOpen: async (result, newTab, query) => {
          if (newTab) {
            if (!(await openInNewTab(result.rel_path, searchResultGoto(result)))) return false;
          } else if (!(await deps.preview.navigateTreeEntry(result.rel_path))) {
            return false;
          }
          const [, length] = result.highlights[0] ?? [0, 0];
          const editor = deps.getEditor();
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
          if (!(await deps.preview.navigateTreeEntry(result.rel_path))) return false;
          const [, length] = result.highlights[0] ?? [0, 0];
          if (!length) return false;
          return deps.getEditor().replaceRange(result.line, result.col, result.col + length, replacement);
        },
        onSortChange: (sort) => deps.getTabs()?.syncFileTreeSort(sort),
      },
      favbar: {
        onOpen: (path, newTab, favoriteLabel) =>
          deps.runBackground("お気に入りを開けませんでした", () => (
            newTab
              ? deps.getTabs().openInNewTab(path, undefined, favoriteLabel)
              : openPathInTabs(deps.getTabs(), path, false)
          )),
        onOpenInNewWindow: (path) => deps.launchNewWindow({ path }),
        onAddGroupToTabs: (items) => deps.getTabs().addLinks(items),
        onFavoriteRenamed: (path, oldName, newName) => deps.getTabs()?.renameFavoriteTabs(path, oldName, newName),
        onFavoritesRemoved: (items) => deps.getTabs()?.clearFavoriteTabs(items),
        revealInExplorer,
        currentFile: () => deps.getDoc().current.draftSavePath !== undefined ? null : host.addressbar.path || null,
        onError: (error) => showError("お気に入りを移動できませんでした", error),
      },
    },
    loadSearchOptions(),
  );

  const onResize = () => host.sidebar.fitWidth();
  window.addEventListener("resize", onResize);

  function createFolderActions(doc: DocumentController, cacheAwareApi: typeof api): FolderActions {
    folderActions = new FolderActions(doc, {
      sidebar: host.sidebar,
      onOpenInNewTab: (relPath, goto) =>
        deps.runBackground("新規タブで開けませんでした", () => openInNewTab(relPath, goto)),
      onOpenInNewWindow: (path, goto) => deps.launchNewWindow({ path, goto: goto ?? null }),
      onOpenAs: (relPath, openAs) => {
        deps.runBackground("指定した形式で開けませんでした", () => deps.preview.navigateTreeEntry(relPath, openAs));
      },
      onOpenDiff: (firstRelPath, secondRelPath) =>
        deps.runBackground("Diffプレビューを開けませんでした", () => openFilesInDiff(firstRelPath, secondRelPath)),
      onAddFavorite: (path) => deps.runBackground("お気に入りに追加できませんでした", () => host.favbar.addExternal(path)),
      onOpenPath: (path) => {
        deps.runBackground("開けませんでした", () => openPathInTabs(deps.getTabs(), path));
      },
    }, {
      api: cacheAwareApi,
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
      onClipboardChange: () => host.sidebar.refreshFileOperationState(),
      writeClipboardText,
      onRebasePath: (rebase) => deps.getTabs()?.rebasePaths(rebase),
    } satisfies FolderActionsServices);
    return folderActions;
  }

  return {
    host,
    createFolderActions,
    pickAndOpen,
    openFromAddressBar,
    dispose: () => {
      window.removeEventListener("resize", onResize);
      host.sidebar.dispose();
      host.favbar.dispose();
    },
  };
}
