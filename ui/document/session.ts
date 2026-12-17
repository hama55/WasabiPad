import type { DocInfo, Encoding, Eol, ReadEncoding } from "../api";
import { splitArchiveEntryPath } from "../shared/archive-path";
import { isArchiveFormat } from "../generated/Protocol";
import { formatTitleBar } from "../shared/format";
import { basename } from "../shared/path";

// BOM の有無は読込時に自動判定される (指定して読み直す対象ではない) ため、
// 読込側の選択肢は BOM 無しへ畳む。
export function readEncodingOf(encoding: Encoding): ReadEncoding {
  return encoding === "utf8bom" ? "utf8" : encoding;
}

export interface DocumentSession {
  displayPath: string;
  savePath: string | null;
  // undefined は従来の空タブ、null は＋タブの候補取得失敗。
  draftSavePath?: string | null;
  folderRoot: string | null;
  readOnly: boolean;
  isBinary: boolean;
  dirty: boolean;
  encoding: Encoding;
  sourceEncoding: Encoding;
  eol: Eol;
  sourceEol: Eol;
  lineCount: number;
  indexedLineCount: number;
  lineCountEstimated: boolean;
  indexId: number;
  isHuge: boolean;
  byteLen: number;
  selectedRelPath: string;
  archivePath: string | null;
  archiveEntry: string | null;
  effectiveExtension: string | null;
}

export function initialSession(): DocumentSession {
  return {
    displayPath: "",
    savePath: null,
    folderRoot: null,
    readOnly: false,
    isBinary: false,
    dirty: false,
    encoding: "utf8",
    sourceEncoding: "utf8",
    eol: "crlf",
    sourceEol: "crlf",
    lineCount: 1,
    indexedLineCount: 1,
    lineCountEstimated: false,
    indexId: 0,
    isHuge: false,
    byteLen: 0,
    selectedRelPath: "",
    archivePath: null,
    archiveEntry: null,
    effectiveExtension: null,
  };
}

export function isFolderDraftInfo(info: Pick<DocInfo, "path" | "folder_root">): boolean {
  return info.folder_root !== null && info.folder_root === info.path;
}

export function externalFilePathOf(info: Pick<DocInfo, "path" | "folder_root">): string | null {
  return info.path && !isFolderDraftInfo(info) ? info.path : null;
}

export function registeredCommandPathOf(
  session: Pick<DocumentSession, "savePath" | "archivePath" | "archiveEntry">
    & Partial<Pick<DocumentSession, "readOnly">>,
): string | null {
  return !session.readOnly && session.savePath && !session.archivePath && !session.archiveEntry
    ? session.savePath
    : null;
}

export function documentPathOf(
  session: Pick<DocumentSession, "selectedRelPath" | "savePath" | "displayPath">
    & Partial<Pick<DocumentSession, "archiveEntry" | "effectiveExtension">>,
): string {
  const path = session.selectedRelPath || session.savePath || session.displayPath;
  if (!path || !session.effectiveExtension || session.archiveEntry || splitArchiveEntryPath(path)) return path;
  return `${path}.${session.effectiveExtension}`;
}

// 表示対象の識別子は実パス/アーカイブ内相対パスのまま保持し、
// 拡張子で形式を判定する箇所だけ有効拡張子を付加する。
// アーカイブ内項目では書庫形式を分類へ混ぜず、項目へ指定した形式だけを
// `archive.bin::memo.bin.md`のように判定へ反映する。
export function classificationPathOf(
  session: Pick<DocumentSession, "selectedRelPath" | "savePath" | "displayPath">
    & Partial<Pick<DocumentSession, "archiveEntry" | "effectiveExtension">>,
): string {
  const path = session.selectedRelPath || session.savePath || session.displayPath;
  if (!path || !session.effectiveExtension) return path;
  if (session.archiveEntry || splitArchiveEntryPath(path)) {
    // archive形式は書庫を開くための指定であり、内部項目の分類には使わない。
    if (isArchiveFormat(session.effectiveExtension)) return path;
    return `${path}.${session.effectiveExtension}`;
  }
  return documentPathOf(session);
}

export function sessionFromDocInfo(
  previous: Readonly<DocumentSession>,
  info: DocInfo
): DocumentSession {
  const folderDraft = isFolderDraftInfo(info);
  const archiveEntryPath = splitArchiveEntryPath(previous.selectedRelPath);
  const archivePath = archiveEntryPath
    ? info.path
    : info.kind === "archive" && previous.selectedRelPath ? info.path : null;
  const archiveEntry = archiveEntryPath?.entryName
    ?? (archivePath ? previous.selectedRelPath : null);
  return {
    displayPath: info.path,
    savePath: info.view_only || folderDraft ? null : info.path,
    folderRoot: info.folder_root,
    readOnly: info.view_only,
    isBinary: info.is_binary,
    dirty: false,
    encoding: info.enc,
    sourceEncoding: info.enc,
    eol: info.eol,
    sourceEol: info.eol,
    lineCount: info.line_count,
    indexedLineCount: info.indexed_line_count,
    lineCountEstimated: info.line_count_estimated,
    indexId: info.index_id,
    isHuge: info.is_huge,
    byteLen: info.byte_len,
    selectedRelPath: previous.selectedRelPath,
    archivePath,
    archiveEntry,
    effectiveExtension: info.effective_extension,
  };
}

export function displayName(session: Readonly<DocumentSession>): string {
  const path = session.savePath ?? (session.readOnly ? session.displayPath : "");
  return path ? basename(path) : "無題";
}

export const formatWindowTitle = (session: Readonly<DocumentSession>) =>
  formatTitleBar(`${session.dirty ? "● " : ""}${displayName(session)}`);
