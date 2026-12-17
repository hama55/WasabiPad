import type * as api from "../api";
import type { DocumentSession } from "../document/session";
import type { FileOperation, FileOperationHistory } from "../shared/file-operation-history";
import { basename, comparablePath, movedRelativePath, parentRelPath } from "../shared/path";

export interface FolderHistoryReplayDeps {
  history: FileOperationHistory;
  getRoot: () => string | null;
  isReplaying: () => boolean;
  setReplaying: (value: boolean) => void;
  nextOperationGeneration: () => number;
  getDocCurrent: () => Readonly<DocumentSession>;
  setSelectedRelPath: (relPath: string) => void;
  applyDocInfo: (info: api.DocInfo) => void;
  applyMoved: (info: api.DocInfo, selectedRelPath: string) => void;
  markDeleted: () => void;
  api: Pick<
    typeof api,
    | "restoreDeletedEntry"
    | "selectEntry"
    | "deleteEntry"
    | "deleteEntryWithoutBackup"
    | "copyEntryAs"
    | "moveEntryAs"
    | "createFolder"
    | "createNote"
  >;
  refreshFolderEntries: () => void | Promise<void>;
  selectByRelPath: (relPath: string) => void | Promise<void>;
  selectTreeEntries: (relPaths: readonly string[]) => Promise<void>;
  isSameRootSession: (expectedRoot: string, expectedSession: Readonly<DocumentSession>) => boolean;
  isSameOperationContext: (
    expectedRoot: string,
    expectedSession: Readonly<DocumentSession>,
    expectedSelected: string,
    opGen: number,
  ) => boolean;
  pathContains: (candidate: string, target: string) => boolean;
  reloadSelectedEntry: (
    selectedRelPath: string,
    affectedRelPath: string,
    expectedRoot: string,
    opGen: number,
  ) => Promise<void>;
  rebaseTabs: (oldRelPath: string, newRelPath: string) => void;
  renameEntryForHistory: (relPath: string, newName: string, expectedRoot: string, opGen: number) => Promise<void>;
}

function sameWindowsPath(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return comparablePath(left) === comparablePath(right);
}

export function createFolderHistoryReplay(deps: FolderHistoryReplayDeps) {
  async function replayOperation(
    operation: FileOperation,
    direction: "undo" | "redo",
    expectedRoot: string,
    opGen: number,
  ) {
    const undo = direction === "undo";
    if (!sameWindowsPath(deps.getRoot(), expectedRoot)) return;
    const sessionBefore = deps.getDocCurrent();
    const selectedBefore = sessionBefore.selectedRelPath;
    if (operation.kind === "delete") {
      if (undo) {
        await deps.api.restoreDeletedEntry(operation.relPath);
        if (!deps.isSameRootSession(expectedRoot, sessionBefore)) return;
        if (operation.restoreRelPath && !deps.getDocCurrent().selectedRelPath) {
          const info = await deps.api.selectEntry(operation.restoreRelPath);
          if (!deps.isSameOperationContext(expectedRoot, sessionBefore, "", opGen)) return;
          deps.setSelectedRelPath(operation.restoreRelPath);
          deps.applyDocInfo(info);
        }
      } else {
        await deps.api.deleteEntry(operation.relPath);
        if (!deps.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        if (operation.restoreRelPath && deps.pathContains(selectedBefore, operation.restoreRelPath)) {
          deps.markDeleted();
        }
      }
      return;
    }
    if (operation.kind === "copy") {
      if (undo) {
        await deps.api.deleteEntryWithoutBackup(operation.targetRelPath);
        if (!sameWindowsPath(deps.getRoot(), expectedRoot)) return;
        if (operation.overwrite) await deps.api.restoreDeletedEntry(operation.targetRelPath);
        if (!deps.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        if (operation.overwrite && deps.pathContains(selectedBefore, operation.targetRelPath)) {
          await deps.reloadSelectedEntry(selectedBefore, operation.targetRelPath, expectedRoot, opGen);
        } else if (!operation.overwrite && deps.pathContains(selectedBefore, operation.targetRelPath)) {
          deps.setSelectedRelPath("");
          deps.markDeleted();
        }
      } else {
        await deps.api.copyEntryAs(
          operation.sourceRelPath,
          operation.targetRelDir,
          operation.targetName,
          operation.overwrite,
        );
        if (!deps.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        if (operation.overwrite && deps.pathContains(selectedBefore, operation.targetRelPath)) {
          await deps.reloadSelectedEntry(selectedBefore, operation.targetRelPath, expectedRoot, opGen);
        } else if (!operation.overwrite && deps.pathContains(selectedBefore, operation.targetRelPath)) {
          deps.setSelectedRelPath("");
          deps.markDeleted();
        }
      }
      return;
    }
    if (operation.kind === "move") {
      if (undo) {
        const sourceRelDir = parentRelPath(operation.sourceRelPath);
        const info = await deps.api.moveEntryAs(
          operation.targetRelPath,
          sourceRelDir,
          basename(operation.sourceRelPath),
        );
        if (!sameWindowsPath(deps.getRoot(), expectedRoot)) return;
        deps.rebaseTabs(operation.targetRelPath, operation.sourceRelPath);
        if (deps.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) {
          deps.applyMoved(
            info,
            movedRelativePath(selectedBefore, operation.targetRelPath, sourceRelDir, basename(operation.sourceRelPath)),
          );
        }
        const sessionAfterMove = deps.getDocCurrent();
        const selectedAfterMove = sessionAfterMove.selectedRelPath;
        if (operation.overwrite) await deps.api.restoreDeletedEntry(operation.targetRelPath);
        if (!deps.isSameOperationContext(expectedRoot, sessionAfterMove, selectedAfterMove, opGen)) return;
        if (operation.overwrite && deps.pathContains(selectedBefore, operation.targetRelPath)) {
          await deps.reloadSelectedEntry(selectedBefore, operation.targetRelPath, expectedRoot, opGen);
        }
      } else {
        const info = await deps.api.moveEntryAs(
          operation.sourceRelPath,
          operation.targetRelDir,
          operation.targetName,
          operation.overwrite,
        );
        if (!sameWindowsPath(deps.getRoot(), expectedRoot)) return;
        deps.rebaseTabs(operation.sourceRelPath, operation.targetRelPath);
        if (deps.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) {
          deps.applyMoved(
            info,
            movedRelativePath(selectedBefore, operation.sourceRelPath, operation.targetRelDir, operation.targetName),
          );
        }
        if (
          operation.overwrite
          && deps.pathContains(selectedBefore, operation.targetRelPath)
          && deps.isSameOperationContext(expectedRoot, deps.getDocCurrent(), deps.getDocCurrent().selectedRelPath, opGen)
        ) {
          await deps.reloadSelectedEntry(selectedBefore, operation.targetRelPath, expectedRoot, opGen);
        }
      }
      return;
    }
    if (operation.kind === "create") {
      if (undo) {
        await deps.api.deleteEntryWithoutBackup(operation.relPath);
        if (!deps.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        if (deps.pathContains(selectedBefore, operation.relPath)) {
          deps.setSelectedRelPath("");
          deps.markDeleted();
        }
      } else if (operation.isDir) {
        await deps.api.createFolder(parentRelPath(operation.relPath), basename(operation.relPath));
      } else {
        const info = await deps.api.createNote(
          parentRelPath(operation.relPath) || null,
          basename(operation.relPath),
          operation.encoding,
          operation.eol,
        );
        if (!deps.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) return;
        const parent = parentRelPath(operation.relPath);
        const actualName = info.path ? basename(info.path) : basename(operation.relPath);
        const actualRelPath = parent ? `${parent}/${actualName}` : actualName;
        operation.relPath = actualRelPath;
        deps.setSelectedRelPath(actualRelPath);
        deps.applyDocInfo(info);
      }
      return;
    }
    await deps.renameEntryForHistory(
      undo ? operation.targetRelPath : operation.sourceRelPath,
      undo ? basename(operation.sourceRelPath) : basename(operation.targetRelPath),
      expectedRoot,
      opGen,
    );
  }

  async function undoFileOperation() {
    if (deps.isReplaying()) return;
    const root = deps.getRoot();
    if (!root) return;
    const operations = deps.history.takeUndo();
    if (!operations) return;
    const opGen = deps.nextOperationGeneration();
    deps.setReplaying(true);
    try {
      for (const operation of [...operations].reverse()) {
        if (!sameWindowsPath(deps.getRoot(), root)) return;
        await replayOperation(operation, "undo", root, opGen);
      }
      if (!sameWindowsPath(deps.getRoot(), root)) return;
      deps.history.completeUndo(operations);
    } catch (error) {
      if (sameWindowsPath(deps.getRoot(), root)) deps.history.restoreUndo(operations);
      throw error;
    } finally {
      deps.setReplaying(false);
    }
    if (!sameWindowsPath(deps.getRoot(), root)) return;
    const sessionAfterReplay = deps.getDocCurrent();
    const selectedAfterReplay = sessionAfterReplay.selectedRelPath;
    await deps.refreshFolderEntries();
    if (!deps.isSameOperationContext(root, sessionAfterReplay, selectedAfterReplay, opGen)) return;
    const restored = [...operations]
      .reverse()
      .find((operation): operation is Extract<FileOperation, { kind: "delete" }> =>
        operation.kind === "delete" && !!operation.restoreRelPath)?.restoreRelPath;
    if (restored) await deps.selectByRelPath(restored);
  }

  async function redoFileOperation() {
    if (deps.isReplaying()) return;
    const root = deps.getRoot();
    if (!root) return;
    const operations = deps.history.takeRedo();
    if (!operations) return;
    const opGen = deps.nextOperationGeneration();
    deps.setReplaying(true);
    try {
      for (const operation of operations) {
        if (!sameWindowsPath(deps.getRoot(), root)) return;
        await replayOperation(operation, "redo", root, opGen);
      }
      if (!sameWindowsPath(deps.getRoot(), root)) return;
      deps.history.completeRedo(operations);
    } catch (error) {
      if (sameWindowsPath(deps.getRoot(), root)) deps.history.restoreRedo(operations);
      throw error;
    } finally {
      deps.setReplaying(false);
    }
    if (!sameWindowsPath(deps.getRoot(), root)) return;
    const sessionAfterReplay = deps.getDocCurrent();
    const selectedAfterReplay = sessionAfterReplay.selectedRelPath;
    await deps.refreshFolderEntries();
    if (!deps.isSameOperationContext(root, sessionAfterReplay, selectedAfterReplay, opGen)) return;
    const createdCopies: string[] = [];
    for (const operation of operations) {
      if (operation.kind === "copy" && !operation.overwrite) {
        createdCopies.push(operation.targetRelPath);
      }
    }
    if (createdCopies.length) await deps.selectTreeEntries(createdCopies);
  }

  return {
    undoFileOperation,
    redoFileOperation,
  };
}
