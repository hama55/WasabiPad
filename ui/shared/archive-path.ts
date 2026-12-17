import { ARCHIVE_ENTRY_SEPARATOR, isArchiveFormat } from "../generated/Protocol";

export { ARCHIVE_ENTRY_SEPARATOR } from "../generated/Protocol";

export interface ArchiveEntryPath {
  archiveRelPath: string;
  entryName: string;
}

export function splitArchiveEntryPath(relPath: string): ArchiveEntryPath | null {
  const separator = relPath.indexOf(ARCHIVE_ENTRY_SEPARATOR);
  if (separator < 0) return null;
  return {
    archiveRelPath: relPath.slice(0, separator),
    entryName: relPath.slice(separator + ARCHIVE_ENTRY_SEPARATOR.length),
  };
}

export function archiveRelOf(relPath: string): string {
  return splitArchiveEntryPath(relPath)?.archiveRelPath ?? "";
}

export function archiveEntryPath(archiveRelPath: string, entryName: string): string {
  return archiveRelPath ? `${archiveRelPath}${ARCHIVE_ENTRY_SEPARATOR}${entryName}` : entryName;
}

export function isArchiveEntryPath(relPath: string): boolean {
  return splitArchiveEntryPath(relPath) !== null;
}

export function isArchiveEntryUnder(relPath: string, archiveRelPath: string): boolean {
  return relPath.startsWith(`${archiveRelPath}${ARCHIVE_ENTRY_SEPARATOR}`);
}

/**
 * 形式分類（プレビュー種別判定等）に使う仮想パスを解決する SSoT。
 * アーカイブ内項目では書庫形式の有効拡張子を分類へ混ぜない。
 */
export function classificationPathForSource(
  basePath: string | null,
  isArchiveEntry: boolean,
  effectiveExtension: string | null | undefined,
  emptyFallback?: string,
): string | null {
  if (!effectiveExtension) return basePath;
  if (!basePath) {
    return emptyFallback ? `${emptyFallback}.${effectiveExtension}` : basePath;
  }
  if (isArchiveEntry && isArchiveFormat(effectiveExtension)) {
    return basePath;
  }
  return `${basePath}.${effectiveExtension}`;
}
