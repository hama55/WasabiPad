import type * as api from "../api";
import { isFolderDraftInfo, type DocumentSession } from "../document/session";
import { isArchiveEntryPath } from "../shared/archive-path";
import { MAX_TEXT_IN_RANGE_BYTES } from "../shared/text-limits";
import { sourcePathForViewer } from "../shared/viewer-formats";
import type { GitPreviewMode } from "../viewer/viewer-git";

export const AUTO_PREVIEW_TEXT_MAX_BYTES = 10 * 1024 * 1024;

export const REUSABLE_TOGGLE_FORMATS: ReadonlySet<api.ViewerFormat> = new Set([
  "markdown",
  "csv",
  "html",
  "binary",
]);

export const BLOCKING_LOADING_FORMATS: ReadonlySet<api.ViewerFormat> = new Set([
  "video",
  "git",
]);

export const INLINE_SEARCHABLE_FORMATS: ReadonlySet<api.ViewerFormat> = new Set([
  "office",
  "binary",
]);

export function isBinaryMemorySource(session: Readonly<DocumentSession>): boolean {
  if (session.dirty) return true;
  if (session.archivePath !== null || session.archiveEntry !== null) return false;
  if (session.savePath !== null) return false;
  if (isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot })) return true;
  return !session.readOnly || !session.displayPath;
}

export function externalPreviewInputPath(session: Readonly<DocumentSession>): string | null {
  if (!session.savePath || session.archivePath !== null || session.archiveEntry !== null) return null;
  if (isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot })) return null;
  return session.savePath;
}

export function diffDocumentUnavailableError(session: Readonly<DocumentSession>): api.TextDiffResult | null {
  if (session.isBinary || (session.archivePath !== null && !isArchiveEntryPath(session.selectedRelPath))) {
    return {
      status: "notText",
      message: "選択中文書はテキストではないため比較できません。",
      addedLines: 0,
      removedLines: 0,
      changeCount: 0,
      fallback: false,
      hunks: [],
    };
  }
  if (session.isHuge || session.byteLen > MAX_TEXT_IN_RANGE_BYTES) {
    return {
      status: "tooLarge",
      message: "選択中文書が上限 (20 MiB) を超えているため比較できません。",
      addedLines: 0,
      removedLines: 0,
      changeCount: 0,
      fallback: false,
      hunks: [],
    };
  }
  return null;
}

export function sqlitePreviewSourcePath(session: Readonly<DocumentSession>): string | null {
  if (session.archivePath !== null || session.archiveEntry !== null) return null;
  if (isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot })) return null;
  return sourcePathForViewer("sqlite", session.savePath, session.displayPath);
}

export function isAutoPreviewUnsupported(
  format: api.ViewerFormat | null,
  session: Readonly<DocumentSession>,
): boolean {
  if (
    (format === "csv" || format === "markdown" || format === "html")
    && (session.isHuge || session.byteLen > AUTO_PREVIEW_TEXT_MAX_BYTES)
  ) {
    return true;
  }
  if (format === "video" && (session.archivePath !== null || session.archiveEntry !== null)) {
    return true;
  }
  return false;
}

export interface ResolvedPreviewSource {
  sourcePath: string | null;
  archivePath: string | null;
  archiveEntry: string | null;
  effectiveExtension: string | null;
  binaryMemory: boolean;
}

export function resolvePreviewSource(
  format: api.ViewerFormat,
  session: Readonly<DocumentSession>,
  path: string,
  effectiveExtension: string | null,
  gitMode: GitPreviewMode = "repo",
): ResolvedPreviewSource {
  const binaryMemory = format === "binary" && isBinaryMemorySource(session);
  const diffFolderDraft = format === "diff"
    && isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot });
  const isRepoGit = format === "git" && gitMode === "repo";
  const sourcePath = isRepoGit
    ? path
    : binaryMemory || diffFolderDraft
      ? null
      : format === "git"
        ? session.savePath
        : sourcePathForViewer(format, session.savePath, session.displayPath);
  const omitArchiveMeta = format === "git" || binaryMemory;
  return {
    sourcePath,
    archivePath: omitArchiveMeta ? null : session.archivePath,
    archiveEntry: omitArchiveMeta ? null : session.archiveEntry,
    effectiveExtension: omitArchiveMeta ? null : effectiveExtension,
    binaryMemory,
  };
}
