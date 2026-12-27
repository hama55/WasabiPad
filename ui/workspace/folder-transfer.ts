import type * as api from "../api";
import type { DocumentSession } from "../document/session";
import type { FileOperation } from "../shared/file-operation-history";
import {
  basename,
  comparableDocumentPath,
  comparablePath,
  movedRelativePath,
  parentRelPath,
  type PathRebase,
} from "../shared/path";
import type { promptFields } from "../shared/prompt";
import { isArchiveEntryPath } from "../shared/archive-path";
import type { ContextTarget } from "./context-target";
import type { FileTreeDropRequest, FileTreeDropResult } from "./file-tree-drop";

type PasteConflictAction = "rename" | "replace" | "skip" | "cancel";
export type FileEntryRef = Pick<ContextTarget, "relPath">;

export interface FolderTransferClipboard {
  mode: "copy" | "cut";
  entries: FileEntryRef[];
}

export interface FolderTransferDeps {
  getRoot: () => string | null;
  syncOperationRoot: (clearForeign?: boolean) => void;
  nextOperationGeneration: () => number;
  getClipboard: () => FolderTransferClipboard | null;
  clearClipboard: () => void;
  onClipboardChange?: () => void;
  getDocCurrent: () => Readonly<DocumentSession>;
  applyMoved: (info: api.DocInfo, selectedRelPath: string) => void;
  onRebasePath?: (rebase: PathRebase) => void;
  promptFields: typeof promptFields;
  api: Pick<typeof api, "copyEntry" | "copyEntryAs" | "moveEntry" | "moveEntryAs" | "listFolderEntries">;
  refreshFolderEntries: () => void | Promise<void>;
  selectByRelPath: (relPath: string) => void | Promise<void>;
  selectTreeEntries: (relPaths: readonly string[]) => Promise<void>;
  toAbsolute: (relPath: string) => string;
  pathContains: (candidate: string, target: string) => boolean;
  isSameOperationContext: (
    expectedRoot: string,
    expectedSession: Readonly<DocumentSession>,
    expectedSelected: string,
    opGen: number,
  ) => boolean;
  reloadSelectedEntry: (
    selectedRelPath: string,
    affectedRelPath: string,
    expectedRoot: string,
    opGen: number,
  ) => Promise<void>;
  recordOperations: (operations: FileOperation[], drop?: boolean) => void;
  reportError: (title: string, error: unknown) => Promise<void>;
}

function sameWindowsPath(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return comparablePath(left) === comparablePath(right);
}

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

export function createFolderTransfer(deps: FolderTransferDeps) {
  async function nextAvailableName(sourceRelPath: string, targetRelDir: string): Promise<string> {
    const entries = await deps.api.listFolderEntries(targetRelDir);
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

  async function performPaste(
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
    const sessionBefore = deps.getDocCurrent();
    const selectedBefore = sessionBefore.selectedRelPath;
    let info: api.DocInfo;
    if (targetName) {
      if (mode === "copy") {
        info = await deps.api.copyEntryAs(entry.relPath, targetRelDir, targetName, overwrite);
      } else {
        info = await deps.api.moveEntryAs(entry.relPath, targetRelDir, targetName, overwrite);
      }
    } else if (mode === "copy") {
      info = await deps.api.copyEntry(entry.relPath, targetRelDir);
    } else {
      info = await deps.api.moveEntry(entry.relPath, targetRelDir);
    }
    if (!sameWindowsPath(deps.getRoot(), expectedRoot)) {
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
      if (deps.isSameOperationContext(expectedRoot, sessionBefore, selectedBefore, opGen)) {
        deps.applyMoved(info, selectedAfter);
      }
      if (deps.getRoot()) {
        deps.onRebasePath?.({
          oldAbsolute: deps.toAbsolute(entry.relPath),
          newAbsolute: deps.toAbsolute(targetRelPath),
          oldRelPath: entry.relPath,
          newRelPath: targetRelPath,
        });
      }
    }
    const reloadSession = deps.getDocCurrent();
    const reloadSelected = reloadSession.selectedRelPath;
    if (
      overwrite
      && deps.pathContains(selectedBefore, targetRelPath)
      && deps.isSameOperationContext(expectedRoot, reloadSession, reloadSelected, opGen)
    ) {
      const selectedAfter = mode === "cut"
        ? movedRelativePath(selectedBefore, entry.relPath, targetRelDir, name)
        : selectedBefore;
      await deps.reloadSelectedEntry(selectedAfter, targetRelPath, expectedRoot, opGen);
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

  async function pasteEntries(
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
      if (!sameWindowsPath(deps.getRoot(), expectedRoot)) break;
      try {
        const operation = await performPaste(mode, entry, targetRelDir, expectedRoot, opGen);
        if (!sameWindowsPath(deps.getRoot(), expectedRoot)) break;
        operations.push(operation);
        completedSources.add(entry.relPath);
      } catch (error) {
        if (!sameWindowsPath(deps.getRoot(), expectedRoot)) break;
        if (!isAlreadyExistsError(error)) {
          await deps.reportError("貼り付けできませんでした", error);
          continue;
        }
        let action: PasteConflictAction | null = applyToAll ? conflictAction : null;
        if (!action) {
          const choice = await deps.promptFields("同名項目の処理", [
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
          if (!sameWindowsPath(deps.getRoot(), expectedRoot)) break;
          action = isPasteConflictAction(choice?.[0]) ? choice[0] : "cancel";
          applyToAll = choice?.[1] === "all";
          conflictAction = action;
        }
        if (action === "cancel") break;
        if (action === "skip") continue;
        try {
          const name = action === "rename"
            ? await nextAvailableName(entry.relPath, targetRelDir)
            : basename(entry.relPath);
          if (!sameWindowsPath(deps.getRoot(), expectedRoot)) break;
          const operation = await performPaste(
            mode,
            entry,
            targetRelDir,
            expectedRoot,
            opGen,
            name,
            action === "replace",
          );
          if (!sameWindowsPath(deps.getRoot(), expectedRoot)) break;
          operations.push(operation);
          completedSources.add(entry.relPath);
        } catch (retryError) {
          if (sameWindowsPath(deps.getRoot(), expectedRoot)) {
            await deps.reportError("貼り付けできませんでした", retryError);
          }
        }
      }
    }
    return { operations, completedSources };
  }

  async function paste(target: ContextTarget | null) {
    deps.syncOperationRoot();
    const root = deps.getRoot();
    const clipboard = deps.getClipboard();
    if (!root || !clipboard || (target && !target.isDir)) return;
    const opGen = deps.nextOperationGeneration();
    const targetRelDir = target?.relPath ?? "";
    const result = await pasteEntries(clipboard.mode, clipboard.entries, targetRelDir, root, opGen);
    if (!sameWindowsPath(deps.getRoot(), root)) return;
    deps.recordOperations(result.operations);
    if (clipboard.mode === "cut" && result.completedSources.size) {
      clipboard.entries = clipboard.entries.filter((entry) => !result.completedSources.has(entry.relPath));
      if (!clipboard.entries.length) deps.clearClipboard();
      deps.onClipboardChange?.();
    }
    await deps.refreshFolderEntries();
  }

  async function dropEntries(request: FileTreeDropRequest): Promise<FileTreeDropResult> {
    deps.syncOperationRoot();
    const root = deps.getRoot();
    if (!root) return { undoable: false };
    const opGen = deps.nextOperationGeneration();
    const entries = request.sourceRelPaths.map((relPath) => ({ relPath }));
    const result = await pasteEntries(
      request.mode === "copy" ? "copy" : "cut",
      entries,
      request.targetRelDir,
      root,
      opGen,
    );
    if (!sameWindowsPath(deps.getRoot(), root)) return { undoable: false };
    deps.recordOperations(result.operations, true);
    const sessionAfterPaste = deps.getDocCurrent();
    const selectedAfterPaste = sessionAfterPaste.selectedRelPath;
    await deps.refreshFolderEntries();
    if (!deps.isSameOperationContext(root, sessionAfterPaste, selectedAfterPaste, opGen)) {
      return { undoable: result.operations.length > 0 };
    }
    const selectedRelPath = [...result.operations]
      .reverse()
      .find((operation): operation is Extract<FileOperation, { kind: "copy" | "move" }> =>
        operation.kind === "copy" || operation.kind === "move")?.targetRelPath ?? "";
    if (selectedRelPath) await deps.selectByRelPath(selectedRelPath);
    return { undoable: result.operations.length > 0 };
  }

  async function duplicateEntries(entries: ContextTarget[]) {
    deps.syncOperationRoot();
    const root = deps.getRoot();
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
    const opGen = deps.nextOperationGeneration();
    const dirNames = new Map<string, Set<string>>();
    const operations: FileOperation[] = [];
    const createdRelPaths: string[] = [];
    for (const entry of files) {
      if (!sameWindowsPath(deps.getRoot(), root)) return;
      const targetRelDir = parentRelPath(entry.relPath);
      const dirKey = comparableDocumentPath(targetRelDir);
      let names = dirNames.get(dirKey);
      if (!names) {
        try {
          const folderEntries = await deps.api.listFolderEntries(targetRelDir);
          names = new Set(folderEntries.map((item) => item.name.toLocaleLowerCase("en-US")));
          dirNames.set(dirKey, names);
        } catch (error) {
          if (sameWindowsPath(deps.getRoot(), root)) await deps.reportError("複製できませんでした", error);
          continue;
        }
      }
      if (!sameWindowsPath(deps.getRoot(), root)) return;
      const originalName = basename(entry.relPath);
      for (let attempt = 0; attempt < 1000; attempt++) {
        const targetName = nextDuplicateName(originalName, names);
        names.add(targetName.toLocaleLowerCase("en-US"));
        try {
          await deps.api.copyEntryAs(entry.relPath, targetRelDir, targetName, false);
          if (!sameWindowsPath(deps.getRoot(), root)) return;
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
          if (sameWindowsPath(deps.getRoot(), root)) await deps.reportError("複製できませんでした", error);
          break;
        }
      }
    }
    if (!operations.length || !sameWindowsPath(deps.getRoot(), root)) return;
    deps.recordOperations(operations);
    const sessionAfter = deps.getDocCurrent();
    const selectedAfter = sessionAfter.selectedRelPath;
    await deps.refreshFolderEntries();
    if (!deps.isSameOperationContext(root, sessionAfter, selectedAfter, opGen)) return;
    await deps.selectTreeEntries(createdRelPaths);
  }

  return {
    paste,
    dropEntries,
    duplicateEntries,
  };
}
