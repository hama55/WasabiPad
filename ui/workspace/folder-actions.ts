import * as api from "../api";
import type { ContextTarget } from "./context-target";
import type { SidebarFileCommand } from "./sidebar";
import { fileNameOf } from "./memo-name";
import type { DocumentSession } from "../document/session";
import { showMenu, MenuItem } from "../shared/menu";
import type { confirmMessage, promptFields } from "../shared/prompt";
import type { showError } from "../shared/dialogs";
import {
  basename,
  comparableDocumentPath,
  comparablePath,
  isDescendantPath,
  isSameOrDescendantDocumentPath,
  joinWindowsRoot,
  movedRelativePath,
  relativePathFromRoot,
  type PathRebase,
} from "../shared/path";
import { isArchiveEntryPath } from "./archive-path";
import { createRegisteredCommandMenu, type RegisteredCommandMenuPorts } from "../settings/registered-command-menu";
import { MENU_ICON } from "../shared/menu-icons";
import { MENU_LABELS } from "../shared/menu-labels";
import { createOpenAsMenu } from "./open-as-menu";
import { runAsyncBoundary } from "../shared/async-boundary";
import { reportErrorSafely } from "../shared/report-error";
import type { MemoCreationSpec } from "../document/document-controller";
import { FileOperationHistory, type FileOperation } from "../shared/file-operation-history";
import type { FileTreeDropRequest, FileTreeDropResult } from "./file-tree-drop";
import { getSetting } from "../settings/settings";
import { isStandardPreviewEnabled } from "../viewer/viewer-formats";
export { isImagePath } from "../viewer/image-formats";

type PasteConflictAction = "rename" | "replace" | "skip" | "cancel";

type FileEntryRef = Pick<ContextTarget, "relPath">;

function isPasteConflictAction(value: string | undefined): value is PasteConflictAction {
  return value === "rename" || value === "replace" || value === "skip" || value === "cancel";
}

function isAlreadyExistsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already\s*exists|alreadyexists|同名/i.test(message);
}

function splitFileName(fileName: string): { stem: string; extension: string } {
  const extensionIndex = fileName.lastIndexOf(".");
  const hasExtension = extensionIndex > 0;
  return {
    stem: hasExtension ? fileName.slice(0, extensionIndex) : fileName,
    extension: hasExtension ? fileName.slice(extensionIndex) : "",
  };
}

export function nextDuplicateName(originalName: string, existingNames: ReadonlySet<string>): string {
  const { stem, extension } = splitFileName(originalName);
  const match = /^(.+)_(\d+)$/.exec(stem);
  const parsed = match ? Number(match[2]) : NaN;
  const hasNumericSuffix = match !== null && Number.isSafeInteger(parsed);
  const base = hasNumericSuffix ? match[1] : stem;
  let index = hasNumericSuffix ? parsed + 1 : 1;
  let candidate = `${base}_${index}${extension}`;
  while (existingNames.has(candidate.toLocaleLowerCase("en-US"))) {
    index += 1;
    candidate = `${base}_${index}${extension}`;
  }
  return candidate;
}

function isRealFileTarget(item: ContextTarget): boolean {
  return !!item.relPath && !item.isDir && !isArchiveEntryPath(item.relPath);
}

export interface FolderActionsPorts {
  sidebar: FolderActionsSidebarPort;
  onOpenInNewTab: (relPath: string, goto?: api.Pos) => void;
  onOpenInNewWindow: (path: string, goto?: api.Pos) => void;
  onAddFavorite: (path: string) => void;
  onOpenPath: (path: string) => void;
  onOpenAs: (relPath: string, openAs: api.OpenAs) => void;
  onOpenDiff: (firstRelPath: string, secondRelPath: string) => void | Promise<void>;
}

export interface FolderActionsSidebarPort {
  setEntries: (entries: api.FolderEntry[]) => void;
  selectByRelPath: (relPath: string) => void | Promise<void>;
  selectByRelPaths?: (relPaths: readonly string[]) => void | Promise<void>;
  refreshFolderEntries: () => void | Promise<void>;
  clearFolderMoveUndo?: () => void;
  expandAllFolder: (relDir: string) => void | Promise<void>;
  resolveRealPath?: (relPath: string) => string | null;
  resolveEntryRealPath?: (relPath: string) => string | null;
}

export type FolderActionsApi = Pick<
  typeof api,
  | "createNote"
  | "createFolder"
  | "listFolderEntries"
  | "renameEntry"
  | "deleteEntry"
  | "copyEntry"
  | "copyEntryAs"
  | "moveEntry"
  | "moveEntryAs"
  | "deleteEntryWithoutBackup"
  | "restoreDeletedEntry"
  | "selectEntry"
>;

export interface FolderActionsServices {
  api: FolderActionsApi;
  showError: typeof showError;
  confirmMessage: typeof confirmMessage;
  promptFields: typeof promptFields;
  registeredCommandPorts: Omit<RegisteredCommandMenuPorts, "promptFields">;
  revealInExplorer: typeof revealInExplorer;
  openInOtherApp: typeof openInOtherApp;
  onClipboardChange?: () => void;
  writeClipboardText?: (text: string) => Promise<void>;
  onRebasePath?: (rebase: PathRebase) => void;
}

export interface FolderDocumentPort {
  readonly current: Readonly<DocumentSession>;
  promptMemoSpec: (directory: string) => Promise<MemoCreationSpec | null>;
  setSelectedRelPath: (relPath: string) => void;
  applyDocInfo: (info: api.DocInfo, keepViewers?: boolean, updateTree?: boolean) => void;
  applyMoved: (info: api.DocInfo, selectedRelPath: string) => void;
  markDeleted: () => void;
  markRestored: (relPath: string, absolutePath: string) => void;
  applyRenamed: (info: api.DocInfo, selectedRelPath: string) => void;
}

// フォルダビュー上のファイル操作 (右クリックメニューとその実行)。
export class FolderActions {
  private clipboard: { mode: "copy" | "cut"; entries: ContextTarget[] } | null = null;
  private history = new FileOperationHistory();
  private replayingHistory = false;
  private operationRoot: string | null | undefined;
  private operationGeneration = 0;
  private creatingNote = false;

  constructor(
    private doc: FolderDocumentPort,
    private ports: FolderActionsPorts,
    private services: FolderActionsServices,
  ) {}

  private get root(): string | null {
    return this.doc.current.folderRoot;
  }

  private syncOperationRoot(notify = true) {
    const root = this.root;
    if (this.operationRoot === undefined) {
      this.operationRoot = root;
      return;
    }
    if (sameWindowsPath(this.operationRoot, root)) return;
    this.operationGeneration++;
    this.operationRoot = root;
    this.clipboard = null;
    this.history.clear();
    this.ports.sidebar.clearFolderMoveUndo?.();
    if (notify) this.services.onClipboardChange?.();
  }

  private isSameRootSession(
    expectedRoot: string,
    expectedSession: Readonly<DocumentSession>,
  ): boolean {
    return sameWindowsPath(this.root, expectedRoot) && this.doc.current === expectedSession;
  }

  private isSameSelectionContext(
    expectedRoot: string,
    expectedSession: Readonly<DocumentSession>,
    expectedSelectedRelPath: string,
  ): boolean {
    return this.isSameRootSession(expectedRoot, expectedSession)
      && comparableDocumentPath(this.doc.current.selectedRelPath) === comparableDocumentPath(expectedSelectedRelPath);
  }

  private isSameOperationContext(
    expectedRoot: string,
    expectedSession: Readonly<DocumentSession>,
    expectedSelectedRelPath: string,
    expectedOpGen: number,
  ): boolean {
    return expectedOpGen === this.operationGeneration
      && this.isSameSelectionContext(expectedRoot, expectedSession, expectedSelectedRelPath);
  }

  private toAbsolute(relPath: string): string {
    return this.ports.sidebar.resolveEntryRealPath?.(relPath) ?? joinWindowsRoot(this.root!, relPath);
  }

  private toTargetAbsolute(relPath: string): string {
    return this.ports.sidebar.resolveRealPath?.(relPath) ?? joinWindowsRoot(this.root!, relPath);
  }

  private pathContains(selectedRelPath: string, relPath: string): boolean {
    return !!relPath && isSameOrDescendantDocumentPath(selectedRelPath, relPath);
  }

  private async reloadSelectedEntry(
    selectedRelPath: string,
    affectedRelPath: string,
    expectedRoot: string,
    expectedOpGen: number,
  ): Promise<void> {
    if (!this.pathContains(selectedRelPath, affectedRelPath)) return;
    const sessionBefore = this.doc.current;
    const selectedBefore = this.doc.current.selectedRelPath;
    if (!this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, expectedOpGen)) return;
    const info = await this.services.api.selectEntry(selectedRelPath);
    if (!this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, expectedOpGen)) return;
    this.doc.setSelectedRelPath(selectedRelPath);
    this.doc.applyDocInfo(info, true);
  }

  private run(title: string, operation: () => void | Promise<unknown>) {
    runAsyncBoundary(operation, (error) => this.reportError(title, error));
  }

  private async reportError(title: string, error: unknown) {
    await reportErrorSafely(this.services.showError, title, error);
  }

  showContextMenu(x: number, y: number, target: ContextTarget | null, selected: ContextTarget[] = target ? [target] : []) {
    this.syncOperationRoot();
    const root = this.root;
    if (!root) return; // アーカイブ閲覧中はファイル操作の対象がない
    const rawTargets = this.rawSelectedTargets(target, selected);
    const operationTargets = this.operationTargets(target, selected);
    const isMultiSelect = rawTargets.length >= 2;
    const allRealFiles = rawTargets.length > 0 && rawTargets.every(isRealFileTarget);
    const canDuplicate = allRealFiles;
    const diffEnabled = isStandardPreviewEnabled("diff", getSetting("enabledStandardPreviews"));
    const canDiff = isMultiSelect && rawTargets.length === 2 && allRealFiles && diffEnabled;
    if (isMultiSelect) {
      const items: MenuItem[] = [];
      if (operationTargets.length) {
        items.push({
          label: MENU_LABELS.cut,
          iconClass: MENU_ICON.cut,
          action: () => this.copyToClipboard("cut", operationTargets),
        });
        items.push({
          label: MENU_LABELS.copy,
          iconClass: MENU_ICON.copy,
          action: () => this.copyToClipboard("copy", operationTargets),
        });
      }
      if (canDuplicate) {
        items.push({
          label: MENU_LABELS.duplicate,
          iconClass: MENU_ICON.duplicate,
          action: () => this.run("複製できませんでした", () => this.duplicateEntries(rawTargets)),
        });
      }
      if (operationTargets.length && this.services.writeClipboardText) {
        items.push({
          label: MENU_LABELS.copyPath,
          iconClass: MENU_ICON.copy,
          action: () => this.run("パスをコピーできませんでした", () => this.copyPath(operationTargets)),
        });
      }
      if (canDiff) {
        items.push({
          label: MENU_LABELS.diff,
          iconClass: MENU_ICON.diff,
          sep: items.length > 0,
          action: () => this.run("Diffプレビューを開けませんでした", () => this.ports.onOpenDiff(rawTargets[0].relPath, rawTargets[1].relPath)),
        });
      }
      if (operationTargets.length) {
        items.push({
          label: MENU_LABELS.delete,
          iconClass: MENU_ICON.delete,
          sep: items.length > 0,
          action: () => this.run("削除できませんでした", () => this.deleteEntries(operationTargets)),
        });
      }
      if (items.length) showMenu(x, y, items);
      return;
    }
    const revealPath = target ? this.toAbsolute(target.relPath) : root;
    const revealIsDir = target ? target.isDir && !/\.lnk$/i.test(revealPath) : true;
    const items: MenuItem[] = [];
    items.push({
      label: MENU_LABELS.explorer,
      iconClass: MENU_ICON.explorer,
      action: () => this.run("エクスプローラで開けませんでした", () => this.services.revealInExplorer(revealPath, revealIsDir)),
    });
    const newFolderItem = (relDir: string): MenuItem => ({
      label: MENU_LABELS.newFolder,
      iconClass: MENU_ICON.newFolder,
      action: () => this.run("新規フォルダを作成できませんでした", () => this.createFolder(relDir)),
    });
    const newMemoItem = (relDir: string | null, sep: boolean): MenuItem => ({
      label: MENU_LABELS.newMemo,
      iconClass: MENU_ICON.newMemo,
      action: () => this.run("新規メモを作成できませんでした", () => this.createNote(relDir)),
      sep,
    });
    if (!target) {
      items.push({ ...newFolderItem(""), sep: true });
      items.push(newMemoItem(null, false));
    }
    const pushPaste = () => {
      if (!this.clipboard) return;
      items.push({
        label: MENU_LABELS.paste,
        iconClass: MENU_ICON.paste,
        action: () => this.run("貼り付けできませんでした", () => this.paste(target)),
      });
    };
    if (!target) {
      pushPaste();
    }
    const pushCutAndCopy = (sep = false) => {
      if (!operationTargets.length) return;
      items.push({
        label: MENU_LABELS.cut,
        iconClass: MENU_ICON.cut,
        sep,
        action: () => this.copyToClipboard("cut", operationTargets),
      });
      items.push({
        label: MENU_LABELS.copy,
        iconClass: MENU_ICON.copy,
        action: () => this.copyToClipboard("copy", operationTargets),
      });
    };
    if (target) {
      items.push({
        label: MENU_LABELS.newTab,
        iconClass: MENU_ICON.newTab,
        sep: true,
        action: () => this.ports.onOpenInNewTab(target.relPath, target.goto),
      });
      items.push({
        label: MENU_LABELS.newWindow,
        iconClass: MENU_ICON.newWindow,
        action: () => this.ports.onOpenInNewWindow(this.toTargetAbsolute(target.relPath), target.goto),
      });
      if (target.isDir) {
        items.push({
          label: MENU_LABELS.expandFolder,
          iconClass: MENU_ICON.expandFolder,
          sep: true,
          action: () => this.run(`${MENU_LABELS.expandFolder}できませんでした`, () => this.ports.sidebar.expandAllFolder(target.relPath)),
        });
        items.push(newFolderItem(target.relPath));
        items.push(newMemoItem(target.relPath, false));
        pushCutAndCopy(true);
        pushPaste();
      }
      if (!target.isDir) {
        const externalPath = this.toTargetAbsolute(target.relPath);
        if (operationTargets.some((entry) => entry.relPath === target.relPath)) {
          items.push(createOpenAsMenu((openAs) => this.ports.onOpenAs(target.relPath, openAs)));
        }
        items.push({
          label: MENU_LABELS.external,
          iconClass: MENU_ICON.external,
          action: () => this.run("Windowsアプリで開けませんでした", () => this.services.openInOtherApp(externalPath)),
          sep: true,
        });
        items.push(this.registeredCommandMenu(target.relPath));
        pushCutAndCopy(true);
        if (canDuplicate) {
          items.push({
            label: MENU_LABELS.duplicate,
            iconClass: MENU_ICON.duplicate,
            action: () => this.run("複製できませんでした", () => this.duplicateEntries(rawTargets)),
          });
        }
        if (operationTargets.length && this.services.writeClipboardText) {
          items.push({
            label: MENU_LABELS.copyPath,
            iconClass: MENU_ICON.copy,
            action: () => this.run("パスをコピーできませんでした", () => this.copyPath(operationTargets)),
          });
        }
      }
      items.push({
        label: MENU_LABELS.address,
        iconClass: MENU_ICON.address,
        sep: !target.isDir,
        action: () => this.ports.onOpenPath(this.toTargetAbsolute(target.relPath)),
      });
      if (target.isDir && operationTargets.length && this.services.writeClipboardText) {
        items.push({
          label: MENU_LABELS.copyPath,
          iconClass: MENU_ICON.copy,
          action: () => this.run("パスをコピーできませんでした", () => this.copyPath(operationTargets)),
        });
      }
    }
    const favoriteItem: MenuItem = {
      label: MENU_LABELS.favorite,
      iconClass: MENU_ICON.favorite,
      action: () => this.ports.onAddFavorite(target ? this.toTargetAbsolute(target.relPath) : root),
      sep: target?.isDir !== false,
    };
    if (target) items.push(favoriteItem);
    if (!target) {
      items.push({
        label: MENU_LABELS.expandFolder,
        iconClass: MENU_ICON.expandFolder,
        action: () => this.run(`${MENU_LABELS.expandFolder}できませんでした`, () => this.ports.sidebar.expandAllFolder("")),
      });
    }
    if (target) {
      items.push({
        label: MENU_LABELS.rename,
        iconClass: MENU_ICON.rename,
        sep: true,
        action: () => this.run("名前を変更できませんでした", () => this.rename(target.relPath)),
      });
      const deleteItem: MenuItem = {
        label: MENU_LABELS.delete,
        iconClass: MENU_ICON.delete,
        action: () => this.run(
          "削除できませんでした",
          () => this.deleteEntries(operationTargets.length ? operationTargets : [target]),
        ),
      };
      items.push(deleteItem);
    }
    if (!target) items.push(favoriteItem);
    showMenu(x, y, items);
  }

  executeCommand(command: SidebarFileCommand, selected: ContextTarget[]) {
    this.syncOperationRoot();
    if (!this.root) return;
    const targets = this.operationTargets(selected[0] ?? null, selected);
    switch (command) {
      case "copy":
        this.copyToClipboard("copy", targets);
        return;
      case "cut":
        this.copyToClipboard("cut", targets);
        return;
      case "paste":
        if (selected.length > 1) return;
        // ファイルツリーのルートは行として選択できないため、ファイル行が
        // 選択されたままのCtrl+Vはワークスペース直下への貼り付けとみなす。
        this.run(
          "貼り付けできませんでした",
          () => this.paste(selected[0]?.isDir ? selected[0] : null),
        );
        return;
      case "undo":
        this.run("ファイル操作を元に戻せませんでした", () => this.undoFileOperation());
        return;
      case "redo":
        this.run("ファイル操作をやり直せませんでした", () => this.redoFileOperation());
        return;
      case "delete":
        if (targets.length) this.run("削除できませんでした", () => this.deleteEntries(targets));
        return;
      default:
        return;
    }
  }

  private rawSelectedTargets(target: ContextTarget | null, selected: ContextTarget[]): ContextTarget[] {
    const candidates = selected.length ? selected : target ? [target] : [];
    const seen = new Set<string>();
    const result: ContextTarget[] = [];
    for (const item of candidates) {
      const comparable = comparableDocumentPath(item.relPath);
      if (!item.relPath || seen.has(comparable)) continue;
      seen.add(comparable);
      result.push(item);
    }
    return result;
  }

  private operationTargets(target: ContextTarget | null, selected: ContextTarget[]): ContextTarget[] {
    const candidates = selected.length ? selected : target ? [target] : [];
    const seen = new Set<string>();
    const result: ContextTarget[] = [];
    for (const item of candidates) {
      const comparable = comparableDocumentPath(item.relPath);
      if (!item.relPath || isArchiveEntryPath(item.relPath) || seen.has(comparable)) continue;
      seen.add(comparable);
      if (result.some((parent) => parent.isDir && isDescendantPath(item.relPath, parent.relPath))) continue;
      for (let i = result.length - 1; i >= 0; i--) {
        if (item.isDir && isDescendantPath(result[i].relPath, item.relPath)) result.splice(i, 1);
      }
      result.push(item);
    }
    return result;
  }

  private copyToClipboard(mode: "copy" | "cut", entries: ContextTarget[]) {
    if (!entries.length) return;
    this.clipboard = { mode, entries: entries.map((entry) => ({ ...entry })) };
    this.services.onClipboardChange?.();
  }

  private async copyPath(entries: ContextTarget[]) {
    if (!this.services.writeClipboardText) return;
    await this.services.writeClipboardText(entries.map((entry) => this.toAbsolute(entry.relPath)).join("\n"));
  }

  isCut(relPath: string): boolean {
    this.syncOperationRoot(false);
    return this.clipboard?.mode === "cut"
      && this.clipboard.entries.some((entry) => entry.relPath === relPath);
  }

  private async paste(target: ContextTarget | null) {
    this.syncOperationRoot();
    const root = this.root;
    if (!root || !this.clipboard || (target && !target.isDir)) return;
    const opGen = ++this.operationGeneration;
    const clipboard = this.clipboard;
    const targetRelDir = target?.relPath ?? "";
    const result = await this.pasteEntries(clipboard.mode, clipboard.entries, targetRelDir, root, opGen);
    if (!sameWindowsPath(this.root, root)) return;
    this.recordOperations(result.operations);
    if (clipboard.mode === "cut" && result.completedSources.size) {
      clipboard.entries = clipboard.entries.filter((entry) => !result.completedSources.has(entry.relPath));
      if (!clipboard.entries.length) this.clipboard = null;
      this.services.onClipboardChange?.();
    }
    await this.ports.sidebar.refreshFolderEntries();
  }

  private async pasteEntries(
    mode: "copy" | "cut",
    entries: FileEntryRef[],
    targetRelDir: string,
    expectedRoot: string,
    opGen: number,
  ): Promise<{
    operations: FileOperation[];
    completedSources: Set<string>;
  }> {
    let applyToAll = false;
    let conflictAction: PasteConflictAction | null = null;
    const completedSources = new Set<string>();
    const operations: FileOperation[] = [];
    for (const entry of entries) {
      if (!sameWindowsPath(this.root, expectedRoot)) break;
      try {
        const operation = await this.performPaste(mode, entry, targetRelDir, expectedRoot, opGen);
        if (!sameWindowsPath(this.root, expectedRoot)) break;
        operations.push(operation);
        completedSources.add(entry.relPath);
      } catch (error) {
        if (!sameWindowsPath(this.root, expectedRoot)) break;
        if (!isAlreadyExistsError(error)) {
          await this.reportError("貼り付けできませんでした", error);
          continue;
        }
        let action: PasteConflictAction | null = applyToAll ? conflictAction : null;
        if (!action) {
          const choice = await this.services.promptFields("同名項目の処理", [
            {
              label: "処理",
              value: "rename",
              options: [
                { label: "自動で名前を変更", value: "rename" },
                { label: "置き換える", value: "replace" },
                { label: "スキップ", value: "skip" },
                { label: "キャンセル", value: "cancel" },
              ],
            },
            {
              label: "適用範囲",
              value: "one",
              options: [
                { label: "この項目だけ", value: "one" },
                { label: "以後すべて", value: "all" },
              ],
            },
          ]);
          if (!sameWindowsPath(this.root, expectedRoot)) break;
          action = isPasteConflictAction(choice?.[0]) ? choice[0] : "cancel";
          applyToAll = choice?.[1] === "all";
          conflictAction = action;
        }
        if (action === "cancel") break;
        if (action === "skip") continue;
        try {
          const name = action === "rename"
            ? await this.nextAvailableName(entry.relPath, targetRelDir)
            : basename(entry.relPath);
          if (!sameWindowsPath(this.root, expectedRoot)) break;
          const operation = await this.performPaste(
            mode,
            entry,
            targetRelDir,
            expectedRoot,
            opGen,
            name,
            action === "replace",
          );
          if (!sameWindowsPath(this.root, expectedRoot)) break;
          operations.push(operation);
          completedSources.add(entry.relPath);
        } catch (retryError) {
          if (sameWindowsPath(this.root, expectedRoot)) {
            await this.reportError("貼り付けできませんでした", retryError);
          }
        }
      }
    }
    return { operations, completedSources };
  }

  private recordOperations(operations: FileOperation[], drop = false) {
    if (!operations.length || this.replayingHistory) return;
    this.history.record(operations, drop);
    this.ports.sidebar.clearFolderMoveUndo?.();
  }

  async dropEntries(request: FileTreeDropRequest): Promise<FileTreeDropResult> {
    this.syncOperationRoot();
    const root = this.root;
    if (!root) return { undoable: false };
    const opGen = ++this.operationGeneration;
    const entries = request.sourceRelPaths.map((relPath) => ({ relPath }));
    const result = await this.pasteEntries(
      request.mode === "copy" ? "copy" : "cut",
      entries,
      request.targetRelDir,
      root,
      opGen,
    );
    if (!sameWindowsPath(this.root, root)) return { undoable: false };
    this.recordOperations(result.operations, true);
    const sessionAfterPaste = this.doc.current;
    const selectedAfterPaste = this.doc.current.selectedRelPath;
    await this.ports.sidebar.refreshFolderEntries();
    if (!this.isSameOperationContext(root, sessionAfterPaste, selectedAfterPaste, opGen)) {
      return { undoable: result.operations.length > 0 };
    }
    const selectedRelPath = [...result.operations]
      .reverse()
      .find((operation): operation is Extract<FileOperation, { kind: "copy" | "move" }> =>
        operation.kind === "copy" || operation.kind === "move")?.targetRelPath ?? "";
    if (selectedRelPath) await this.ports.sidebar.selectByRelPath(selectedRelPath);
    return { undoable: result.operations.length > 0 };
  }

  async undoLastDrop(): Promise<boolean> {
    if (this.replayingHistory || !this.history.lastDropUndo()) return false;
    await this.undoFileOperation();
    return true;
  }

  private async performPaste(
    mode: "copy" | "cut",
    entry: FileEntryRef,
    targetRelDir: string,
    expectedRoot: string,
    opGen: number,
    targetName?: string,
    overwrite = false,
  ): Promise<FileOperation> {
    const name = targetName ?? basename(entry.relPath);
    const targetRelPath = targetRelDir ? `${targetRelDir}/${name}` : name;
    const sessionBefore = this.doc.current;
    const selectedBefore = this.doc.current.selectedRelPath;
    let info: api.DocInfo;
    if (targetName) {
      if (mode === "copy") {
        info = await this.services.api.copyEntryAs(entry.relPath, targetRelDir, targetName, overwrite);
      } else {
        info = await this.services.api.moveEntryAs(entry.relPath, targetRelDir, targetName, overwrite);
      }
    } else if (mode === "copy") {
      info = await this.services.api.copyEntry(entry.relPath, targetRelDir);
    } else {
      info = await this.services.api.moveEntry(entry.relPath, targetRelDir);
    }
    if (!sameWindowsPath(this.root, expectedRoot)) {
      return {
        kind: mode === "cut" ? "move" : "copy",
        sourceRelPath: entry.relPath,
        targetRelPath,
        targetRelDir,
        targetName: name,
        overwrite,
      };
    }
    if (mode === "cut") {
      const selectedAfter = movedRelativePath(selectedBefore, entry.relPath, targetRelDir, name);
      if (this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) {
        this.doc.applyMoved(info, selectedAfter);
      }
      const root = this.root;
      if (root) {
        this.services.onRebasePath?.({
          oldAbsolute: this.toAbsolute(entry.relPath),
          newAbsolute: this.toAbsolute(targetRelPath),
          oldRelPath: entry.relPath,
          newRelPath: targetRelPath,
        });
      }
    }
    const reloadSession = this.doc.current;
    const reloadSelected = this.doc.current.selectedRelPath;
    if (
      overwrite
      && this.pathContains(selectedBefore, targetRelPath)
      && this.isSameOperationContext(expectedRoot, reloadSession, reloadSelected, opGen)
    ) {
      const selectedAfter = mode === "cut"
        ? movedRelativePath(selectedBefore, entry.relPath, targetRelDir, name)
        : selectedBefore;
      await this.reloadSelectedEntry(selectedAfter, targetRelPath, expectedRoot, opGen);
    }
    return {
      kind: mode === "cut" ? "move" : "copy",
      sourceRelPath: entry.relPath,
      targetRelPath,
      targetRelDir,
      targetName: name,
      overwrite,
    };
  }

  private async selectTreeEntries(relPaths: readonly string[]): Promise<void> {
    if (!relPaths.length) return;
    if (this.ports.sidebar.selectByRelPaths) {
      await this.ports.sidebar.selectByRelPaths(relPaths);
      return;
    }
    await this.ports.sidebar.selectByRelPath(relPaths[relPaths.length - 1]);
  }

  private async duplicateEntries(entries: ContextTarget[]) {
    this.syncOperationRoot();
    const root = this.root;
    if (!root) return;
    const files: ContextTarget[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!isRealFileTarget(entry)) continue;
      const comparable = comparableDocumentPath(entry.relPath);
      if (seen.has(comparable)) continue;
      seen.add(comparable);
      files.push(entry);
    }
    if (!files.length) return;
    const opGen = ++this.operationGeneration;
    const dirNames = new Map<string, Set<string>>();
    const operations: FileOperation[] = [];
    const createdRelPaths: string[] = [];
    for (const entry of files) {
      if (!sameWindowsPath(this.root, root)) return;
      const targetRelDir = parentRelPath(entry.relPath);
      const dirKey = comparableDocumentPath(targetRelDir);
      let names = dirNames.get(dirKey);
      if (!names) {
        try {
          const folderEntries = await this.services.api.listFolderEntries(targetRelDir);
          names = new Set(folderEntries.map((item) => item.name.toLocaleLowerCase("en-US")));
          dirNames.set(dirKey, names);
        } catch (error) {
          if (sameWindowsPath(this.root, root)) await this.reportError("複製できませんでした", error);
          continue;
        }
      }
      if (!sameWindowsPath(this.root, root)) return;
      const originalName = basename(entry.relPath);
      for (let attempt = 0; attempt < 1000; attempt++) {
        const targetName = nextDuplicateName(originalName, names);
        names.add(targetName.toLocaleLowerCase("en-US"));
        try {
          await this.services.api.copyEntryAs(entry.relPath, targetRelDir, targetName, false);
          if (!sameWindowsPath(this.root, root)) return;
          const targetRelPath = targetRelDir ? `${targetRelDir}/${targetName}` : targetName;
          operations.push({
            kind: "copy",
            sourceRelPath: entry.relPath,
            targetRelPath,
            targetRelDir,
            targetName,
            overwrite: false,
          });
          createdRelPaths.push(targetRelPath);
          break;
        } catch (error) {
          if (isAlreadyExistsError(error)) continue;
          if (sameWindowsPath(this.root, root)) await this.reportError("複製できませんでした", error);
          break;
        }
      }
    }
    if (!operations.length || !sameWindowsPath(this.root, root)) return;
    this.recordOperations(operations);
    const sessionAfter = this.doc.current;
    const selectedAfter = this.doc.current.selectedRelPath;
    await this.ports.sidebar.refreshFolderEntries();
    if (!this.isSameOperationContext(root, sessionAfter, selectedAfter, opGen)) return;
    await this.selectTreeEntries(createdRelPaths);
  }

  private async nextAvailableName(sourceRelPath: string, targetRelDir: string): Promise<string> {
    const entries = await this.services.api.listFolderEntries(targetRelDir);
    const names = new Set(entries.map((entry) => entry.name.toLocaleLowerCase("en-US")));
    const { stem, extension } = splitFileName(basename(sourceRelPath));
    let index = 1;
    let candidate = `${stem} (${index})${extension}`;
    while (names.has(candidate.toLocaleLowerCase("en-US"))) {
      index += 1;
      candidate = `${stem} (${index})${extension}`;
    }
    return candidate;
  }

  private async undoFileOperation() {
    if (this.replayingHistory) return;
    const root = this.root;
    if (!root) return;
    const operations = this.history.takeUndo();
    if (!operations) return;
    const opGen = ++this.operationGeneration;
    this.replayingHistory = true;
    try {
      for (const operation of [...operations].reverse()) {
        if (!sameWindowsPath(this.root, root)) return;
        await this.replayOperation(operation, "undo", root, opGen);
      }
      if (!sameWindowsPath(this.root, root)) return;
      this.history.completeUndo(operations);
    } catch (error) {
      if (sameWindowsPath(this.root, root)) this.history.restoreUndo(operations);
      throw error;
    } finally {
      this.replayingHistory = false;
    }
    if (!sameWindowsPath(this.root, root)) return;
    const sessionAfterReplay = this.doc.current;
    const selectedAfterReplay = this.doc.current.selectedRelPath;
    await this.ports.sidebar.refreshFolderEntries();
    if (!this.isSameOperationContext(root, sessionAfterReplay, selectedAfterReplay, opGen)) return;
    const restored = [...operations]
      .reverse()
      .find((operation): operation is Extract<FileOperation, { kind: "delete" }> =>
        operation.kind === "delete" && !!operation.restoreRelPath)?.restoreRelPath;
    if (restored) await this.ports.sidebar.selectByRelPath(restored);
  }

  private async redoFileOperation() {
    if (this.replayingHistory) return;
    const root = this.root;
    if (!root) return;
    const operations = this.history.takeRedo();
    if (!operations) return;
    const opGen = ++this.operationGeneration;
    this.replayingHistory = true;
    try {
      for (const operation of operations) {
        if (!sameWindowsPath(this.root, root)) return;
        await this.replayOperation(operation, "redo", root, opGen);
      }
      if (!sameWindowsPath(this.root, root)) return;
      this.history.completeRedo(operations);
    } catch (error) {
      if (sameWindowsPath(this.root, root)) this.history.restoreRedo(operations);
      throw error;
    } finally {
      this.replayingHistory = false;
    }
    if (!sameWindowsPath(this.root, root)) return;
    const sessionAfterReplay = this.doc.current;
    const selectedAfterReplay = this.doc.current.selectedRelPath;
    await this.ports.sidebar.refreshFolderEntries();
    if (!this.isSameOperationContext(root, sessionAfterReplay, selectedAfterReplay, opGen)) return;
    const createdCopies: string[] = [];
    for (const operation of operations) {
      if (operation.kind === "copy" && !operation.overwrite) {
        createdCopies.push(operation.targetRelPath);
      }
    }
    if (createdCopies.length) await this.selectTreeEntries(createdCopies);
  }

  private async replayOperation(
    operation: FileOperation,
    direction: "undo" | "redo",
    expectedRoot: string,
    opGen: number,
  ) {
    const undo = direction === "undo";
    if (!sameWindowsPath(this.root, expectedRoot)) return;
    const sessionBefore = this.doc.current;
    const selectedBefore = this.doc.current.selectedRelPath;
    if (operation.kind === "delete") {
      if (undo) {
        await this.services.api.restoreDeletedEntry(operation.relPath);
        if (!this.isSameRootSession(expectedRoot, sessionBefore)) return;
        if (operation.restoreRelPath && !this.doc.current.selectedRelPath) {
          const info = await this.services.api.selectEntry(operation.restoreRelPath);
          if (!this.isSameOperationContext(expectedRoot, sessionBefore, "", opGen)) return;
          this.doc.setSelectedRelPath(operation.restoreRelPath);
          this.doc.applyDocInfo(info);
        }
      } else {
        await this.services.api.deleteEntry(operation.relPath);
        if (!this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        if (operation.restoreRelPath && this.pathContains(selectedBefore, operation.restoreRelPath)) {
          this.doc.markDeleted();
        }
      }
      return;
    }
    if (operation.kind === "copy") {
      if (undo) {
        await this.services.api.deleteEntryWithoutBackup(operation.targetRelPath);
        if (!sameWindowsPath(this.root, expectedRoot)) return;
        if (operation.overwrite) await this.services.api.restoreDeletedEntry(operation.targetRelPath);
        if (!this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        if (operation.overwrite && this.pathContains(selectedBefore, operation.targetRelPath)) {
          await this.reloadSelectedEntry(selectedBefore, operation.targetRelPath, expectedRoot, opGen);
        } else if (!operation.overwrite && this.pathContains(selectedBefore, operation.targetRelPath)) {
          this.doc.setSelectedRelPath("");
          this.doc.markDeleted();
        }
      } else {
        await this.services.api.copyEntryAs(
          operation.sourceRelPath,
          operation.targetRelDir,
          operation.targetName,
          operation.overwrite,
        );
        if (!this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        if (operation.overwrite && this.pathContains(selectedBefore, operation.targetRelPath)) {
          await this.reloadSelectedEntry(selectedBefore, operation.targetRelPath, expectedRoot, opGen);
        } else if (!operation.overwrite && this.pathContains(selectedBefore, operation.targetRelPath)) {
          this.doc.setSelectedRelPath("");
          this.doc.markDeleted();
        }
      }
      return;
    }
    if (operation.kind === "move") {
      if (undo) {
        const sourceRelDir = parentRelPath(operation.sourceRelPath);
        const info = await this.services.api.moveEntryAs(
          operation.targetRelPath,
          sourceRelDir,
          basename(operation.sourceRelPath),
        );
        if (!sameWindowsPath(this.root, expectedRoot)) return;
        this.rebaseTabs(operation.targetRelPath, operation.sourceRelPath);
        if (this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) {
          this.doc.applyMoved(
            info,
            movedRelativePath(selectedBefore, operation.targetRelPath, sourceRelDir, basename(operation.sourceRelPath)),
          );
        }
        const sessionAfterMove = this.doc.current;
        const selectedAfterMove = this.doc.current.selectedRelPath;
        if (operation.overwrite) await this.services.api.restoreDeletedEntry(operation.targetRelPath);
        if (!this.isSameOperationContext(expectedRoot, sessionAfterMove, selectedAfterMove, opGen)) return;
        if (operation.overwrite && this.pathContains(selectedBefore, operation.targetRelPath)) {
          await this.reloadSelectedEntry(selectedBefore, operation.targetRelPath, expectedRoot, opGen);
        }
      } else {
        const info = await this.services.api.moveEntryAs(
          operation.sourceRelPath,
          operation.targetRelDir,
          operation.targetName,
          operation.overwrite,
        );
        if (!sameWindowsPath(this.root, expectedRoot)) return;
        this.rebaseTabs(operation.sourceRelPath, operation.targetRelPath);
        if (this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) {
          this.doc.applyMoved(
            info,
            movedRelativePath(selectedBefore, operation.sourceRelPath, operation.targetRelDir, operation.targetName),
          );
        }
        if (
          operation.overwrite
          && this.pathContains(selectedBefore, operation.targetRelPath)
          && this.isSameOperationContext(expectedRoot, this.doc.current, this.doc.current.selectedRelPath, opGen)
        ) {
          await this.reloadSelectedEntry(selectedBefore, operation.targetRelPath, expectedRoot, opGen);
        }
      }
      return;
    }
    if (operation.kind === "create") {
      if (undo) {
        await this.services.api.deleteEntryWithoutBackup(operation.relPath);
        if (!this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        if (this.pathContains(selectedBefore, operation.relPath)) {
          this.doc.setSelectedRelPath("");
          this.doc.markDeleted();
        }
      } else if (operation.isDir) {
        await this.services.api.createFolder(parentRelPath(operation.relPath), basename(operation.relPath));
      } else {
        const info = await this.services.api.createNote(
          parentRelPath(operation.relPath) || null,
          basename(operation.relPath),
          operation.encoding,
          operation.eol,
        );
        if (!this.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        const parent = parentRelPath(operation.relPath);
        const actualName = info.path ? basename(info.path) : basename(operation.relPath);
        const actualRelPath = parent ? `${parent}/${actualName}` : actualName;
        operation.relPath = actualRelPath;
        this.doc.setSelectedRelPath(actualRelPath);
        this.doc.applyDocInfo(info);
      }
      return;
    }
    await this.renameEntryForHistory(
      undo ? operation.targetRelPath : operation.sourceRelPath,
      undo ? basename(operation.sourceRelPath) : basename(operation.targetRelPath),
      expectedRoot,
      opGen,
    );
  }

  private registeredCommandMenu(relPath: string): MenuItem {
    const path = this.toTargetAbsolute(relPath);
    return createRegisteredCommandMenu(path, {
      promptFields: this.services.promptFields,
      confirmMessage: this.services.confirmMessage,
      ...this.services.registeredCommandPorts,
      run: (title, operation) => this.run(title, operation),
    });
  }

  async createNote(relDir: string | null) {
    this.syncOperationRoot();
    const root = this.root;
    if (!root) {
      await this.reportError("新規メモを作成できませんでした", new Error("フォルダを開いていません"));
      return;
    }
    if (this.creatingNote) return;
    this.creatingNote = true;
    try {
      const sessionBeforePrompt = this.doc.current;
      const directory = relDir ? this.toTargetAbsolute(relDir) : root;
      let spec: MemoCreationSpec | null;
      try {
        spec = await this.doc.promptMemoSpec(directory);
      } catch (e) {
        await this.reportError("新規メモを作成できませんでした", e);
        return;
      }
      if (!spec || !this.isSameRootSession(root, sessionBeforePrompt)) return;
      const opGen = ++this.operationGeneration;
      const sessionBeforeCreate = this.doc.current;
      const selectedBeforeCreate = this.doc.current.selectedRelPath;
      const requestedName = fileNameOf(spec.memo);
      let info: api.DocInfo;
      try {
        info = await this.services.api.createNote(relDir, requestedName, spec.format.encoding, spec.format.eol);
      } catch (e) {
        if (sameWindowsPath(this.root, root)) await this.reportError("新規メモを作成できませんでした", e);
        return;
      }
      if (!sameWindowsPath(this.root, root)) return;
      const actualName = info.path ? basename(info.path) : requestedName;
      const relPath = relDir ? `${relDir}/${actualName}` : actualName;
      this.recordOperations([{
        kind: "create",
        relPath,
        isDir: false,
        encoding: spec.format.encoding,
        eol: spec.format.eol,
      }]);
      if (!this.isSameOperationContext(root, sessionBeforeCreate, selectedBeforeCreate, opGen)) return;
      try {
        this.doc.setSelectedRelPath(relPath);
        this.doc.applyDocInfo(info);
      } catch (e) {
        await this.reportError("メモは作成されましたが画面を更新できませんでした", e);
        return;
      }
      const sessionAfterApply = this.doc.current;
      const selectedAfterApply = this.doc.current.selectedRelPath;
      try {
        await this.ports.sidebar.refreshFolderEntries();
        if (!this.isSameOperationContext(root, sessionAfterApply, selectedAfterApply, opGen)) return;
        await this.ports.sidebar.selectByRelPath(relPath);
      } catch (e) {
        if (sameWindowsPath(this.root, root)) {
          await this.reportError("メモは作成されましたが一覧を更新できませんでした", e);
        }
      }
    } finally {
      this.creatingNote = false;
    }
  }

  async createFolder(relDir = "") {
    const root = this.root;
    if (!root) {
      await this.reportError("新規フォルダを作成できませんでした", new Error("フォルダを開いていません"));
      return;
    }
    let result: string[] | null;
    try {
      result = await this.services.promptFields("新規フォルダ", [{
        label: "フォルダ名",
        value: "folder",
        validate: (value) => value.trim() ? null : "名前を入力してください",
      }]);
    } catch (error) {
      if (sameWindowsPath(this.root, root)) await this.reportError("新規フォルダを作成できませんでした", error);
      return;
    }
    const name = result?.[0].trim();
    if (!name || !sameWindowsPath(this.root, root)) return;
    let actualName: string;
    try {
      actualName = (await this.services.api.createFolder(relDir, name)) || name;
    } catch (error) {
      if (sameWindowsPath(this.root, root)) await this.reportError("新規フォルダを作成できませんでした", error);
      return;
    }
    if (!sameWindowsPath(this.root, root)) return;
    const actualRelPath = relDir ? `${relDir}/${actualName}` : actualName;
    this.recordOperations([{
      kind: "create",
      relPath: actualRelPath,
      isDir: true,
    }]);
    try {
      await this.ports.sidebar.refreshFolderEntries();
    } catch (error) {
      if (sameWindowsPath(this.root, root)) {
        await this.reportError("フォルダは作成されましたが一覧を更新できませんでした", error);
      }
    }
  }

  private async rename(relPath: string) {
    const root = this.root;
    if (!root) return;
    const current = basename(relPath);
    const result = await this.services.promptFields("名前を変更", [{
      label: "新しい名前",
      value: current,
      validate: (value) => value.trim() ? null : "名前を入力してください",
    }]);
    const newName = result?.[0].trim();
    if (!newName || newName === current || !sameWindowsPath(this.root, root)) return;
    await this.renameEntry(relPath, newName);
  }

  async renameEntry(relPath: string, newName: string) {
    this.syncOperationRoot();
    const root = this.root;
    if (!root) return;
    const current = basename(relPath);
    if (!newName.trim() || newName.trim() === current) return;
    newName = newName.trim();
    const opGen = ++this.operationGeneration;
    const sessionBefore = this.doc.current;
    const selectedBefore = this.doc.current.selectedRelPath;
    const separator = relPath.lastIndexOf("/");
    const newRelPath = separator < 0 ? newName : `${relPath.slice(0, separator + 1)}${newName}`;
    const rebase: PathRebase = {
      oldAbsolute: this.toAbsolute(relPath),
      newAbsolute: this.toAbsolute(newRelPath),
      oldRelPath: relPath,
      newRelPath,
    };
    let info: api.DocInfo;
    try {
      info = await this.services.api.renameEntry(relPath, newName);
    } catch (e) {
      if (sameWindowsPath(this.root, root)) await this.reportError("名前を変更できませんでした", e);
      return;
    }
    if (!sameWindowsPath(this.root, root)) return;
    if (!this.replayingHistory) {
      this.recordOperations([{
        kind: "rename",
        sourceRelPath: relPath,
        targetRelPath: newRelPath,
      }]);
    }
    this.services.onRebasePath?.(rebase);
    try {
      await this.applyRenameInfo(info, rebase, root, sessionBefore, selectedBefore, opGen);
    } catch (e) {
      if (sameWindowsPath(this.root, root)) {
        await this.reportError("名前は変更されましたが画面を更新できませんでした", e);
      }
    }
  }

  private async renameEntryForHistory(
    relPath: string,
    newName: string,
    expectedRoot: string,
    opGen: number,
  ) {
    const sessionBefore = this.doc.current;
    const selectedBefore = this.doc.current.selectedRelPath;
    const separator = relPath.lastIndexOf("/");
    const newRelPath = separator < 0 ? newName : `${relPath.slice(0, separator + 1)}${newName}`;
    const rebase: PathRebase = {
      oldAbsolute: this.toAbsolute(relPath),
      newAbsolute: this.toAbsolute(newRelPath),
      oldRelPath: relPath,
      newRelPath,
    };
    const info = await this.services.api.renameEntry(relPath, newName);
    if (!sameWindowsPath(this.root, expectedRoot)) return;
    this.rebaseTabs(relPath, newRelPath);
    await this.applyRenameInfo(info, rebase, expectedRoot, sessionBefore, selectedBefore, opGen);
  }

  private rebaseTabs(oldRelPath: string, newRelPath: string) {
    const root = this.root;
    if (!root) return;
    this.services.onRebasePath?.({
      oldAbsolute: this.toAbsolute(oldRelPath),
      newAbsolute: this.toAbsolute(newRelPath),
      oldRelPath,
      newRelPath,
    });
  }

  private async applyRenameInfo(
    info: api.DocInfo,
    rebase: PathRebase,
    expectedRoot: string,
    expectedSession: Readonly<DocumentSession>,
    expectedSelected: string,
    expectedOpGen: number,
  ) {
    if (!sameWindowsPath(this.root, expectedRoot) || expectedOpGen !== this.operationGeneration) return;
    this.ports.sidebar.setEntries(info.folder_entries ?? []);
    const root = this.root;
    if (info.path && root) {
      if (!this.isSameOperationContext(expectedRoot, expectedSession, expectedSelected, expectedOpGen)) return;
      const infoRelPath = relativePathFromRoot(root, info.path);
      const currentSelected = this.doc.current.selectedRelPath;
      const rebasedSelected = movedRelativePath(
        currentSelected,
        rebase.oldRelPath,
        parentRelPath(rebase.newRelPath),
        basename(rebase.newRelPath),
      );
      const selectedRelPath = rebasedSelected !== currentSelected
        ? rebasedSelected
        : (currentSelected || infoRelPath);
      await this.ports.sidebar.selectByRelPath(selectedRelPath);
      if (!this.isSameOperationContext(expectedRoot, expectedSession, expectedSelected, expectedOpGen)) return;
      this.doc.applyRenamed(info, selectedRelPath);
    }
  }

  private async deleteEntries(targets: ContextTarget[]) {
    this.syncOperationRoot();
    const root = this.root;
    if (!root) return;
    if (!targets.length) return;
    const sessionBeforeConfirm = this.doc.current;
    const message = targets.length === 1
      ? `「${basename(targets[0].relPath)}」${targets[0].isDir ? "フォルダと中身" : "ファイル"}をごみ箱へ移動します。元に戻せます。`
      : `${targets.length}項目をごみ箱へ移動します。元に戻せます。`;
    const selected = this.doc.current.selectedRelPath;
    const discardsUnsaved = this.doc.current.dirty
      && targets.some((target) => this.pathContains(selected, target.relPath));
    const confirmation = discardsUnsaved
      ? `${message}\n未保存の編集内容も失われます。`
      : message;
    if (!await this.services.confirmMessage("削除", confirmation, "削除")) return;
    if (!this.isSameRootSession(root, sessionBeforeConfirm)) return;
    let changed = false;
    const operations: FileOperation[] = [];
    for (const target of targets) {
      if (!sameWindowsPath(this.root, root)) break;
      const sessionBeforeDelete = this.doc.current;
      const selectedBeforeDelete = this.doc.current.selectedRelPath;
      try {
        await this.services.api.deleteEntry(target.relPath);
      } catch (error) {
        if (sameWindowsPath(this.root, root)) await this.reportError("削除できませんでした", error);
        continue;
      }
      if (!sameWindowsPath(this.root, root)) return;
      changed = true;
      try {
        const deletedSelection = this.pathContains(selectedBeforeDelete, target.relPath);
        operations.push({
          kind: "delete",
          relPath: target.relPath,
          restoreRelPath: deletedSelection ? selectedBeforeDelete : null,
        });
        if (
          deletedSelection
          && this.isSameSelectionContext(root, sessionBeforeDelete, selectedBeforeDelete)
        ) {
          this.doc.setSelectedRelPath("");
          this.doc.markDeleted();
        }
      } catch (error) {
        await this.reportError("削除は完了しましたが画面を更新できませんでした", error);
      }
    }
    if (!changed || !sameWindowsPath(this.root, root)) return;
    this.recordOperations(operations);
    try {
      await this.ports.sidebar.refreshFolderEntries();
    } catch (error) {
      if (sameWindowsPath(this.root, root)) {
        await this.reportError("削除は完了しましたが一覧を更新できませんでした", error);
      }
    }
  }
}

function parentRelPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/\/$/, "");
  const separator = normalized.lastIndexOf("/");
  return separator < 0 ? "" : normalized.slice(0, separator);
}

function sameWindowsPath(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return comparablePath(left) === comparablePath(right);
}

export async function revealInExplorer(path: string, isDir: boolean) {
  await api.revealInExplorer(path, isDir);
}

export async function openInOtherApp(path: string) {
  await api.openInOtherApp(path);
}
