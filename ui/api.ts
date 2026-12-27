import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DocumentLoadProgress } from "./generated/DocumentLoadProgress";
import type { PreviewCacheInfo } from "./generated/PreviewCacheInfo";
import { IPC_COMMANDS } from "./generated/IpcCommands";
import type { EditManyItem } from "./generated/EditManyItem";
import type { EditManyResult } from "./generated/EditManyResult";
import type { EditResult } from "./generated/EditResult";
import type { BmNode } from "./generated/BmNode";
import type { DocInfo } from "./generated/DocInfo";
import type { DocFindOutcome } from "./generated/DocFindOutcome";
import type { DocFindProgress } from "./generated/DocFindProgress";
import type { DocSearchAllBatch } from "./generated/DocSearchAllBatch";
import type { DocSearchAllOutcome } from "./generated/DocSearchAllOutcome";
import type { DocSearchHit } from "./generated/DocSearchHit";
import type { DocumentIndexProgress } from "./generated/DocumentIndexProgress";
import type { DocumentSaveProgress } from "./generated/DocumentSaveProgress";
import type { SaveProgressPhase } from "./generated/SaveProgressPhase";
import type { Encoding } from "./generated/Encoding";
import type { Eol } from "./generated/Eol";
import type { ExternalCheck } from "./generated/ExternalCheck";
import type { ExternalMergePreview } from "./generated/ExternalMergePreview";
import type { WindowRequest } from "./generated/WindowRequest";
import type { FileNameMatchMode } from "./generated/FileNameMatchMode";
import type { FindCursor } from "./generated/FindCursor";
import type { FindResult } from "./generated/FindResult";
import type { FindOutcome } from "./generated/FindOutcome";
import type { FolderEntry } from "./generated/FolderEntry";
import type { MarkdownFenceState } from "./generated/MarkdownFenceState";
import type { TreeMetadata } from "./generated/TreeMetadata";
import type { OpenAs } from "./generated/OpenAs";
import type { Pos } from "./generated/Pos";
import type { ReplaceChunkResult } from "./generated/ReplaceChunkResult";
import type { SaveOutcome } from "./generated/SaveOutcome";
import type { ViewerFormat } from "./generated/ViewerFormat";
import type { ViewerPayload } from "./generated/ViewerPayload";
import type { ViewerSelection } from "./generated/ViewerSelection";
import type { SqliteCell } from "./generated/SqliteCell";
import type { SqliteObject } from "./generated/SqliteObject";
import type { SqlitePreview } from "./generated/SqlitePreview";
import type { BinaryPreviewInfo } from "./generated/BinaryPreviewInfo";
import type { BinaryPreviewSourceKind } from "./generated/BinaryPreviewSourceKind";
import type { DiffHunk } from "./generated/DiffHunk";
import type { DiffLineKind } from "./generated/DiffLineKind";
import type { DiffPreviewStatus } from "./generated/DiffPreviewStatus";
import type { DiffRow } from "./generated/DiffRow";
import type { TextDiffResult } from "./generated/TextDiffResult";
import type { ExcelCell } from "./generated/ExcelCell";
import type { ExcelMergeRange } from "./generated/ExcelMergeRange";
import type { ExcelRow } from "./generated/ExcelRow";
import type { ExcelSheetMeta } from "./generated/ExcelSheetMeta";
import type { ExcelSheetVisibility } from "./generated/ExcelSheetVisibility";
import type { OfficeBlock } from "./generated/OfficeBlock";
import type { OfficeContent } from "./generated/OfficeContent";
import type { OfficeExcelSheetChunk } from "./generated/OfficeExcelSheetChunk";
import type { OfficeExcelWorkbook } from "./generated/OfficeExcelWorkbook";
import type { OfficeKind } from "./generated/OfficeKind";
import type { OfficeNoteItem } from "./generated/OfficeNoteItem";
import type { OfficePowerPointPresentation } from "./generated/OfficePowerPointPresentation";
import type { OfficePreview } from "./generated/OfficePreview";
import type { OfficeSearchMatch } from "./generated/OfficeSearchMatch";
import type { OfficeSearchOutcome } from "./generated/OfficeSearchOutcome";
import type { OfficeSearchQuery } from "./generated/OfficeSearchQuery";
import type { OfficeSearchScope } from "./generated/OfficeSearchScope";
import type { OfficeSearchTarget } from "./generated/OfficeSearchTarget";
import type { OfficeSlide } from "./generated/OfficeSlide";
import type { OfficeSlideBounds } from "./generated/OfficeSlideBounds";
import type { OfficeSlideElement } from "./generated/OfficeSlideElement";
import type { OfficeTableCell } from "./generated/OfficeTableCell";
import type { OfficeTableRow } from "./generated/OfficeTableRow";
import type { OfficeTextRun } from "./generated/OfficeTextRun";
import type { OfficeWordDocument } from "./generated/OfficeWordDocument";
import type { WordPageLayout } from "./generated/WordPageLayout";
import type { GitHistory } from "./generated/GitHistory";
import type { GitBranch } from "./generated/GitBranch";
import type { GitChangedFile } from "./generated/GitChangedFile";
import type { GitFileDiff } from "./generated/GitFileDiff";
import type { GitCommitResult } from "./generated/GitCommitResult";
import type { GitFileTarget } from "./generated/GitFileTarget";
import type { GitFileCommit } from "./generated/GitFileCommit";
import type { GitFileHistory } from "./generated/GitFileHistory";
import type { CommandOutputPreviewRequest } from "./generated/CommandOutputPreviewRequest";
import type { CommandOutputPreviewState } from "./generated/CommandOutputPreviewState";
import type { ExternalCommandRequest } from "./generated/ExternalCommandRequest";
import type { ExternalPreviewFormat } from "./generated/ExternalPreviewFormat";
import type { ExternalPreviewRequest } from "./generated/ExternalPreviewRequest";
import type { ExternalPreviewResolveRequest } from "./generated/ExternalPreviewResolveRequest";
import type { ExternalPreviewResolved } from "./generated/ExternalPreviewResolved";
import type { ExternalPreviewSaveOutcome } from "./generated/ExternalPreviewSaveOutcome";
import type { ExternalPreviewSourceKind } from "./generated/ExternalPreviewSourceKind";
import type { WorkspaceSearchBatch } from "./generated/WorkspaceSearchBatch";
import type { WorkspaceSearchOptions } from "./generated/WorkspaceSearchOptions";
import type { WorkspaceSearchOutcome } from "./generated/WorkspaceSearchOutcome";
import type { WorkspaceSearchResult } from "./generated/WorkspaceSearchResult";
import { EVENT_NAMES } from "./generated/Protocol";

export type {
  EditManyItem,
  EditManyResult,
  EditResult,
  BmNode,
  DocInfo,
  DocFindOutcome,
  DocFindProgress,
  DocSearchAllBatch,
  DocSearchAllOutcome,
  DocSearchHit,
  DocumentIndexProgress,
  DocumentSaveProgress,
  SaveProgressPhase,
  Encoding,
  Eol,
  ExternalCheck,
  ExternalMergePreview,
  WindowRequest,
  FileNameMatchMode,
  FindCursor,
  FindResult,
  FindOutcome,
  FolderEntry,
  MarkdownFenceState,
  OpenAs,
  Pos,
  ReplaceChunkResult,
  SaveOutcome,
  ViewerFormat,
  ViewerPayload,
  ViewerSelection,
  CommandOutputPreviewRequest,
  CommandOutputPreviewState,
  SqliteCell,
  SqliteObject,
  SqlitePreview,
  BinaryPreviewInfo,
  BinaryPreviewSourceKind,
  DiffHunk,
  DiffLineKind,
  DiffPreviewStatus,
  DiffRow,
  TextDiffResult,
  ExcelCell,
  ExcelMergeRange,
  ExcelRow,
  ExcelSheetMeta,
  ExcelSheetVisibility,
  OfficeBlock,
  OfficeContent,
  OfficeExcelSheetChunk,
  OfficeExcelWorkbook,
  OfficeKind,
  OfficeNoteItem,
  OfficePowerPointPresentation,
  OfficePreview,
  OfficeSearchMatch,
  OfficeSearchOutcome,
  OfficeSearchQuery,
  OfficeSearchScope,
  OfficeSearchTarget,
  OfficeSlide,
  OfficeSlideBounds,
  OfficeSlideElement,
  OfficeTableCell,
  OfficeTableRow,
  OfficeTextRun,
  OfficeWordDocument,
  WordPageLayout,
  GitHistory,
  GitBranch,
  GitChangedFile,
  GitFileDiff,
  GitCommitResult,
  GitFileTarget,
  GitFileCommit,
  GitFileHistory,
  ExternalCommandRequest,
  ExternalPreviewFormat,
  ExternalPreviewRequest,
  ExternalPreviewResolveRequest,
  ExternalPreviewResolved,
  ExternalPreviewSaveOutcome,
  ExternalPreviewSourceKind,
  WorkspaceSearchBatch,
  WorkspaceSearchOptions,
  WorkspaceSearchOutcome,
  WorkspaceSearchResult,
};

export const READ_ENCODINGS = ["utf8", "sjis", "utf16le"] as const;
export type ReadEncoding = (typeof READ_ENCODINGS)[number];

export { EVENT_NAMES } from "./generated/Protocol";

export type { DocumentLoadProgress, PreviewCacheInfo };

export const openPath = (path: string, openAs?: OpenAs) =>
  invoke<DocInfo>(IPC_COMMANDS.openPath, { path, openAs });
export const cancelDocumentOpen = () => invoke<void>(IPC_COMMANDS.cancelDocumentOpen);
export const newDoc = () => invoke<void>(IPC_COMMANDS.newDoc);
export const closeDoc = () => invoke<void>(IPC_COMMANDS.closeDoc);

// 可視範囲だけ取得 (全文は決して渡らない)
export const lines = (start: number, count: number) =>
  invoke<string[]>(IPC_COMMANDS.lines, { start, count });
export const lineCharLen = (line: number) => invoke<number>(IPC_COMMANDS.lineCharLen, { line });
export const markdownFenceStateBefore = (line: number) =>
  invoke<MarkdownFenceState | null>(IPC_COMMANDS.markdownFenceStateBefore, { line });
export const selectEntry = (
  relPath: string,
  openAs?: OpenAs,
  cacheDirectory: string | null = null,
) => invoke<DocInfo>(IPC_COMMANDS.selectEntry, { relPath, openAs, cacheDirectory });

// ツリーの展開ボタン用。zip/xlsx/xls の中身一覧だけを取得する (本文は読まない)。
// relPath が空文字なら直接開いているアーカイブ自身、それ以外はフォルダ内の相対パス。
export const listArchiveEntries = (relPath: string) =>
  invoke<string[]>(IPC_COMMANDS.listArchiveEntries, { relPath });

// パスワード付き 7z 用。入力されたパスワードを記憶させ、失敗した操作を再試行する。
export const setArchivePassword = (relPath: string, password: string) =>
  invoke<void>(IPC_COMMANDS.setArchivePassword, { relPath, password });
import type { ClosedConfidentialArchives } from "./generated/ClosedConfidentialArchives";
export type { ClosedConfidentialArchives };
export const listConfidentialArchives = () =>
  invoke<string[]>(IPC_COMMANDS.listConfidentialArchives);
export const closeConfidentialArchives = (paths: string[] | null = null) =>
  invoke<ClosedConfidentialArchives>(IPC_COMMANDS.closeConfidentialArchives, { paths });

// 指定フォルダの直下だけを取得する。サブフォルダの中身は展開時まで取得しない。
export const listFolderEntries = (relDir: string) =>
  invoke<FolderEntry[]>(IPC_COMMANDS.listFolderEntries, { relDir });
export type { TreeMetadata } from "./generated/TreeMetadata";
export const folderMetadata = (paths: string[], includeCounts: boolean) => invoke<TreeMetadata[]>(IPC_COMMANDS.folderMetadata, { paths, includeCounts });
export const resolveAddressBarPath = (rawPath: string, baseDir: string | null) =>
  invoke<string>(IPC_COMMANDS.resolveAddressBarPath, { rawPath, baseDir });
export const resolveWorkspacePath = (relPath: string) =>
  invoke<string>(IPC_COMMANDS.resolveWorkspacePath, { relPath });

// searchId は打ち切った検索の取りこぼしを次の検索から締め出すための世代番号
export const workspaceSearch = (pat: string, options: WorkspaceSearchOptions, searchId: number) =>
  invoke<WorkspaceSearchOutcome>(IPC_COMMANDS.workspaceSearch, { pat, options, searchId });

// 検索中の途中経過。確定を待たずに出せるものを出す (走査順で、確定後の並びとは別)
export const onWorkspaceSearchBatch = (handler: (batch: WorkspaceSearchBatch) => void) =>
  listen<WorkspaceSearchBatch>(EVENT_NAMES.workspaceSearchBatch, (event) => handler(event.payload));

export const onDocumentLoadProgress = (handler: (progress: DocumentLoadProgress) => void) =>
  listen<DocumentLoadProgress>(EVENT_NAMES.documentLoadProgress, (event) => handler(event.payload));
export const onDocumentIndexProgress = (handler: (progress: DocumentIndexProgress) => void) =>
  listen<DocumentIndexProgress>(EVENT_NAMES.documentIndexProgress, (event) => handler(event.payload));
export const onDocumentSaveProgress = (handler: (progress: DocumentSaveProgress) => void) =>
  listen<DocumentSaveProgress>(EVENT_NAMES.documentSaveProgress, (event) => handler(event.payload));
export const onDocFindProgress = (handler: (progress: DocFindProgress) => void) =>
  listen<DocFindProgress>(EVENT_NAMES.docFindProgress, (event) => handler(event.payload));
export const onDocSearchAllBatch = (handler: (batch: DocSearchAllBatch) => void) =>
  listen<DocSearchAllBatch>(EVENT_NAMES.docSearchAllBatch, (event) => handler(event.payload));

// 進行中の検索を打ち切る (無制限指定で走り出した検索から抜ける手段)
export const workspaceSearchCancel = (searchId: number) =>
  invoke<void>(IPC_COMMANDS.workspaceSearchCancel, { searchId });

// フォルダ内に空の新規ファイルを作り、その場で開く (dir はフォルダルートからの相対パス)
export const createNote = (dir: string | null, name: string, enc: Encoding, eol: Eol) =>
  invoke<DocInfo>(IPC_COMMANDS.createNote, { dir, name, enc, eol });

export const createFolder = (relDir: string, name: string) =>
  invoke<string>(IPC_COMMANDS.createFolder, { relDir, name });

// サイドバー上のファイル/フォルダをリネームする (relPath はフォルダルートからの相対パス)
export const renameEntry = (relPath: string, newName: string) =>
  invoke<DocInfo>(IPC_COMMANDS.renameEntry, { relPath, newName });
export const moveEntry = (sourceRelPath: string, targetRelDir: string) =>
  invoke<DocInfo>(IPC_COMMANDS.moveEntry, { sourceRelPath, targetRelDir });
export const copyEntry = (sourceRelPath: string, targetRelDir: string) =>
  invoke<DocInfo>(IPC_COMMANDS.copyEntry, { sourceRelPath, targetRelDir });
export const copyEntryAs = (sourceRelPath: string, targetRelDir: string, targetName: string, overwrite = false) =>
  invoke<DocInfo>(IPC_COMMANDS.copyEntryAs, { sourceRelPath, targetRelDir, targetName, overwrite });
export const moveEntryAs = (sourceRelPath: string, targetRelDir: string, targetName: string, overwrite = false) =>
  invoke<DocInfo>(IPC_COMMANDS.moveEntryAs, { sourceRelPath, targetRelDir, targetName, overwrite });
export const deleteEntry = (relPath: string) =>
  invoke<DocInfo>(IPC_COMMANDS.deleteEntry, { relPath });
export const deleteEntryWithoutBackup = (relPath: string) =>
  invoke<DocInfo>(IPC_COMMANDS.deleteEntryWithoutBackup, { relPath });
export const restoreDeletedEntry = (relPath: string) =>
  invoke<DocInfo>(IPC_COMMANDS.restoreDeletedEntry, { relPath });

export const savePastedImage = (bytes: number[], mimeType: string) =>
  invoke<string>(IPC_COMMANDS.savePastedImage, { bytes, mimeType });
export const saveDiagramImage = (bytes: number[], mimeType: string, shared: boolean, sourcePath: string, archiveEntry: string | null) =>
  invoke<string>(IPC_COMMANDS.saveDiagramImage, { bytes, mimeType, shared, sourcePath, archiveEntry });
export const finishDiagramAssets = (sourcePath: string, archiveEntry: string | null) =>
  invoke<void>(IPC_COMMANDS.finishDiagramAssets, { sourcePath, archiveEntry });
export const readDiagramAsset = (path: string, sourcePath: string) =>
  invoke<ArrayBuffer>(IPC_COMMANDS.readDiagramAsset, { path, sourcePath });
export const applyDiagramEdit = (start: Pos, end: Pos, caretBefore: Pos, text: string, expected: string, expectedLine: string, sourcePath: string, archiveEntry: string | null) =>
  invoke<EditResult>(IPC_COMMANDS.applyDiagramEdit, { start, end, caretBefore, text, expected, expectedLine, sourcePath, archiveEntry });
export const cleanupUnusedImages = (path: string) =>
  invoke<void>(IPC_COMMANDS.cleanupUnusedImages, { path });
export const readArchiveAsset = (
  archivePath: string,
  entry: string,
  cacheDirectory: string | null = null,
) => invoke<ArrayBuffer>(IPC_COMMANDS.readArchiveAsset, { archivePath, entry, cacheDirectory });
export const readFileAsset = (path: string, cacheDirectory: string | null = null) =>
  invoke<ArrayBuffer>(IPC_COMMANDS.readFileAsset, { path, cacheDirectory });

export const getPreviewCacheInfo = (cacheDirectory: string | null = null) =>
  invoke<PreviewCacheInfo>(IPC_COMMANDS.previewCacheInfo, { cacheDirectory });
export const clearPreviewCache = (cacheDirectory: string | null = null) =>
  invoke<void>(IPC_COMMANDS.clearPreviewCache, { cacheDirectory });

export const revealInExplorer = (path: string, isDir: boolean) =>
  invoke<void>(IPC_COMMANDS.revealInExplorer, { path, isDir });

export const openInOtherApp = (path: string) =>
  invoke<void>(IPC_COMMANDS.openInOtherApp, { path });
export const openInDefaultBrowser = (path: string, effectiveExtension: string | null = null) =>
  invoke<void>(IPC_COMMANDS.openInDefaultBrowser, { path, effectiveExtension });
export const openExternalUrl = (url: string) =>
  invoke<void>(IPC_COMMANDS.openExternalUrl, { url });
export const runExternalCommand = (request: ExternalCommandRequest) =>
  invoke<void>(IPC_COMMANDS.runExternalCommand, { request });
export const openCommandOutputPreview = (request: CommandOutputPreviewRequest) =>
  invoke<string>(IPC_COMMANDS.openCommandOutputPreview, { request });

// 範囲[start,end)を削除して text を挿入する統一プリミティブ
// Tauri は Rust の snake_case 引数名を camelCase に変換して受け取るため、
// invoke に渡すキーは camelCase で揃える (caret_before ではなく caretBefore)。
export const edit = (
  start: Pos,
  end: Pos,
  caretBefore: Pos,
  text: string,
  coalesce: boolean
) => invoke<EditResult>(IPC_COMMANDS.edit, { start, end, caretBefore, text, coalesce });

export const editMany = (edits: EditManyItem[], caretBefore: Pos, primaryIndex: number) =>
  invoke<EditManyResult>(IPC_COMMANDS.editMany, { edits, caretBefore, primaryIndex });

export const undo = () => invoke<EditResult | null>(IPC_COMMANDS.undo);
export const redo = () => invoke<EditResult | null>(IPC_COMMANDS.redo);

// 後方検索 (前へ / Shift+Enter) 用。単発フルスキャン
export const find = (pat: string, from: Pos, forward: boolean, matchCase: boolean, useRegex = false, wholeWord = false) =>
  invoke<FindResult | null>(IPC_COMMANDS.find, { pat, from, forward, matchCase, useRegex, wholeWord });

export const findAllInRange = (
  pat: string,
  firstLine: number,
  lastLine: number,
  matchCase: boolean,
  useRegex = false,
  wholeWord = false,
  // 0 means unlimited; the default keeps the highlight result bounded.
  maxMatches = 2_000,
) => invoke<FindResult[]>(IPC_COMMANDS.findAllInRange, {
  pat,
  firstLine,
  lastLine,
  matchCase,
  useRegex,
  wholeWord,
  maxMatches,
});

// 前方検索 (次へ) 用。1回で最大 budget 行だけ走査し、続きがあれば cursor を返す。
// Found/NotFound になるまで cursor を渡して呼び出し側でループする。
export const findStep = (
  pat: string,
  from: Pos,
  matchCase: boolean,
  cursor: FindCursor | undefined,
  budget: number,
  useRegex = false,
  wholeWord = false,
) => invoke<FindOutcome>(IPC_COMMANDS.findStep, { pat, from, matchCase, cursor: cursor ?? null, budget, useRegex, wholeWord });

export const docFind = (
  pat: string,
  from: Pos,
  forward: boolean,
  matchCase: boolean,
  useRegex = false,
  wholeWord = false,
  wrapAround = true,
  searchId = 0,
) => invoke<DocFindOutcome>(IPC_COMMANDS.docFind, {
  pat,
  from,
  forward,
  matchCase,
  useRegex,
  wholeWord,
  wrapAround,
  searchId,
});

export const docFindCancel = (searchId: number) =>
  invoke<void>(IPC_COMMANDS.docFindCancel, { searchId });

export const docSearchAll = (
  pat: string,
  matchCase: boolean,
  useRegex = false,
  wholeWord = false,
  maxMatches = 10_000,
  searchId = 0,
) => invoke<DocSearchAllOutcome>(IPC_COMMANDS.docSearchAll, {
  pat,
  matchCase,
  useRegex,
  wholeWord,
  maxMatches,
  searchId,
});

export const docSearchAllCancel = (searchId: number) =>
  invoke<void>(IPC_COMMANDS.docSearchAllCancel, { searchId });

// 1回で最大 budget 件だけ置換する。done=false の間は呼び出し側でループする
// (再開状態は backend の Doc が保持するため、追加の引数は不要)。
export const replaceAllChunk = (pat: string, rep: string, matchCase: boolean, budget: number, useRegex = false, wholeWord = false) =>
  invoke<ReplaceChunkResult>(IPC_COMMANDS.replaceAllChunk, { pat, rep, matchCase, budget, useRegex, wholeWord });

// 進行中の全置換を打ち切り、ここまでの変更を1つの undo エントリとして確定する
export const replaceAllCancel = () => invoke<EditResult>(IPC_COMMANDS.replaceAllCancel);

export const saveFile = (path: string, enc: Encoding, eol: Eol) =>
  invoke<SaveOutcome>(IPC_COMMANDS.saveFile, { path, enc, eol });
export const reloadWithEncoding = (enc: ReadEncoding) =>
  invoke<DocInfo>(IPC_COMMANDS.reloadWithEncoding, { enc });

// 外部変更ポーリング (小ファイルのみ backend 側が対象を判定する)
export const pollExternal = (dirty: boolean) =>
  invoke<ExternalCheck>(IPC_COMMANDS.pollExternal, { dirty });
export const reloadFromDisk = () => invoke<DocInfo>(IPC_COMMANDS.reloadFromDisk);
export const ackExternal = () => invoke<DocInfo>(IPC_COMMANDS.ackExternal);
export const externalMergePreview = () => invoke<ExternalMergePreview>(IPC_COMMANDS.externalMergePreview);
export const mergeExternal = () => invoke<DocInfo>(IPC_COMMANDS.mergeExternal);
export const setEncoding = (enc: Encoding) => invoke<void>(IPC_COMMANDS.setEncoding, { enc });
export const setEol = (eol: Eol) => invoke<void>(IPC_COMMANDS.setEol, { eol });

// 設定は不透明な JSON 文字列として往復させる (構造を知るのは ui/settings.ts だけ)
export const loadSettings = () => invoke<string>(IPC_COMMANDS.loadSettings);
export const updateSetting = (key: string, valueJson: string) =>
  invoke<void>(IPC_COMMANDS.updateSetting, { key, valueJson });

export const loadBookmarks = () => invoke<BmNode[]>(IPC_COMMANDS.loadBookmarks);
export const saveBookmarks = (nodes: BmNode[]) => invoke<void>(IPC_COMMANDS.saveBookmarks, { nodes });
export const pathIsDirectory = (path: string) => invoke<boolean>(IPC_COMMANDS.pathIsDirectory, { path });
export const nextMemoPath = (directory: string, stem: string, extension: string) =>
  invoke<string>(IPC_COMMANDS.nextMemoPath, { directory, stem, extension });
export const launchNewInstance = (request: WindowRequest) =>
  invoke<void>(IPC_COMMANDS.launchNewInstance, { request });
export const initialWindowRequest = () => invoke<WindowRequest>(IPC_COMMANDS.initialWindowRequest);
export const onExternalWindowRequest = (handler: () => void) =>
  listen(EVENT_NAMES.externalWindowRequest, () => handler());
export const takePendingWindowRequests = () =>
  invoke<WindowRequest[]>(IPC_COMMANDS.takePendingWindowRequests);

// エディタが必要とする文書操作だけを切り出した口。エディタはこの型にだけ依存し、
// 既定の実装 (下の documentClient) が Tauri の invoke を呼ぶ。
export interface DocumentClient {
  lines: typeof lines;
  lineCharLen: typeof lineCharLen;
  markdownFenceStateBefore: typeof markdownFenceStateBefore;
  edit: typeof edit;
  editMany: typeof editMany;
  undo: typeof undo;
  redo: typeof redo;
  find: typeof find;
  findAllInRange: typeof findAllInRange;
  findStep: typeof findStep;
  docFind?: typeof docFind;
  docFindCancel?: typeof docFindCancel;
  docSearchAll?: typeof docSearchAll;
  docSearchAllCancel?: typeof docSearchAllCancel;
  replaceAllChunk: typeof replaceAllChunk;
  replaceAllCancel: typeof replaceAllCancel;
}

export const documentClient: DocumentClient = {
  lines,
  lineCharLen,
  markdownFenceStateBefore,
  edit,
  editMany,
  undo,
  redo,
  find,
  findAllInRange,
  findStep,
  docFind,
  docFindCancel,
  docSearchAll,
  docSearchAllCancel,
  replaceAllChunk,
  replaceAllCancel,
};

export const openViewer = (
  format: ViewerFormat,
  text: string,
  selection: ViewerSelection | null,
  sourcePath: string | null,
  effectiveExtension: string | null = null,
) => invoke<string>(IPC_COMMANDS.openViewer, {
  format,
  text,
  selection,
  sourcePath,
  effectiveExtension,
});
export const setInlinePreviewFocus = (focused: boolean) =>
  invoke<void>(IPC_COMMANDS.setInlinePreviewFocus, { focused });
export const takeViewerPayload = (label: string) =>
  invoke<ViewerPayload>(IPC_COMMANDS.takeViewerPayload, { label });
export const updateViewer = (label: string, text: string, selection: ViewerSelection | null) =>
  invoke<boolean>(IPC_COMMANDS.updateViewer, { label, text, selection });
export const closeViewer = (label: string) =>
  invoke<void>(IPC_COMMANDS.closeViewer, { label });
export const probeSqlitePreview = (path: string) =>
  invoke<boolean>(IPC_COMMANDS.probeSqlitePreview, { path });

export const readGitHistory = (path: string, head: string | null, offset: number) =>
  invoke<GitHistory>(IPC_COMMANDS.readGitHistory, { path, head, offset });
export const readGitBranches = (path: string) => invoke<GitBranch[]>(IPC_COMMANDS.readGitBranches, { path });
export const resolveGitWorktreeFile = (path: string, commit: string, file: string) => invoke<string>(IPC_COMMANDS.resolveGitWorktreeFile, { path, commit, file });
export const readGitWorktreeFiles = (path: string) => invoke<GitChangedFile[]>(IPC_COMMANDS.readGitWorktreeFiles, { path });
export const readGitWorktreeDiff = (path: string, file: string) => invoke<GitFileDiff>(IPC_COMMANDS.readGitWorktreeDiff, { path, file });
export const readGitWorktreeTextDiff = (path: string, file: string, fullContext: boolean) =>
  invoke<TextDiffResult>(IPC_COMMANDS.readGitWorktreeTextDiff, { path, file, fullContext });
export const readGitFiles = (path: string, commit: string) =>
  invoke<GitChangedFile[]>(IPC_COMMANDS.readGitFiles, { path, commit });
export const readGitDiff = (path: string, commit: string, file: string) =>
  invoke<GitFileDiff>(IPC_COMMANDS.readGitDiff, { path, commit, file });
export const readGitTextDiff = (path: string, commit: string, file: string, fullContext: boolean) =>
  invoke<TextDiffResult>(IPC_COMMANDS.readGitTextDiff, { path, commit, file, fullContext });
export const commitGitFiles = (path: string, files: string[], message: string) =>
  invoke<GitCommitResult>(IPC_COMMANDS.commitGitFiles, { path, files, message });
export const commitGitFile = (path: string, message: string) =>
  invoke<GitCommitResult>(IPC_COMMANDS.commitGitFile, { path, message });
export const resolveGitFileTarget = (path: string) =>
  invoke<GitFileTarget | null>(IPC_COMMANDS.resolveGitFileTarget, { path });
export const readGitFileBranches = (path: string) =>
  invoke<GitBranch[]>(IPC_COMMANDS.readGitFileBranches, { path });
export const readGitFileHistory = (
  path: string,
  head: string | null,
  offset: number,
  limit: number | null = null,
) => invoke<GitFileHistory>(IPC_COMMANDS.readGitFileHistory, { path, head, offset, limit });
export const readGitFileWorktreeStatus = (path: string) =>
  invoke<GitChangedFile | null>(IPC_COMMANDS.readGitFileWorktreeStatus, { path });
export const readGitFileWorktreeTextDiff = (path: string, fullContext: boolean) =>
  invoke<TextDiffResult>(IPC_COMMANDS.readGitFileWorktreeTextDiff, { path, fullContext });
export const readGitFileCommitTextDiff = (
  path: string,
  head: string | null,
  commit: string,
  filePath: string,
  fullContext: boolean,
) => invoke<TextDiffResult>(IPC_COMMANDS.readGitFileCommitTextDiff, { path, head, commit, filePath, fullContext });
export const readSqlitePreview = (
  path: string,
  selectedName: string | null,
  offset: number,
  limit: number,
  includeMetadata: boolean,
  querySql?: string,
) => invoke<SqlitePreview>(IPC_COMMANDS.readSqlitePreview, {
  path,
  selectedName,
  offset,
  limit,
  includeMetadata,
  querySql: querySql ?? null,
});

export const readOfficePreview = (
  path: string | null,
  archivePath: string | null,
  archiveEntry: string | null,
  effectiveExtension: string | null,
  cacheDirectory: string | null = null,
) => invoke<OfficePreview>(IPC_COMMANDS.readOfficePreview, {
  path,
  archivePath,
  archiveEntry,
  effectiveExtension,
  cacheDirectory,
});

export const readOfficeSheetRange = (
  sessionId: string,
  sheetIndex: number,
  rowStart: number,
  rowCount: number,
  colStart: number,
  colCount: number,
) => invoke<OfficeExcelSheetChunk>(IPC_COMMANDS.readOfficeSheetRange, {
  sessionId,
  sheetIndex,
  rowStart,
  rowCount,
  colStart,
  colCount,
});

export const readOfficeMedia = (sessionId: string, mediaId: string) =>
  invoke<ArrayBuffer>(IPC_COMMANDS.readOfficeMedia, { sessionId, mediaId });

export const probeBinaryPreview = (
  path: string | null,
  archivePath: string | null = null,
  archiveEntry: string | null = null,
) => invoke<BinaryPreviewInfo>(IPC_COMMANDS.probeBinaryPreview, {
  path,
  archivePath,
  archiveEntry,
});

export const readBinaryChunk = (
  path: string | null,
  archivePath: string | null,
  archiveEntry: string | null,
  offset: number,
  length: number,
) => invoke<ArrayBuffer>(IPC_COMMANDS.readBinaryChunk, {
  path,
  archivePath,
  archiveEntry,
  offset,
  length,
});

export const searchBinaryPreview = (
  path: string | null,
  archivePath: string | null,
  archiveEntry: string | null,
  needle: number[],
  fromOffset: number,
  forward: boolean,
) => invoke<number | null>(IPC_COMMANDS.searchBinaryPreview, {
  path,
  archivePath,
  archiveEntry,
  needle,
  fromOffset,
  forward,
});

export const pickDiffTargetFile = (defaultDir: string | null = null) =>
  invoke<string | null>(IPC_COMMANDS.pickDiffTargetFile, { defaultDir });

export const setDiffTargetEntry = (relPath: string) =>
  invoke<string>(IPC_COMMANDS.setDiffTargetEntry, { relPath });

export const diffTextWithFile = (
  docText: string,
  targetPath: string,
  fullContext: boolean,
  swapSides: boolean,
) => invoke<TextDiffResult>(IPC_COMMANDS.diffTextWithFile, {
  docText,
  targetPath,
  fullContext,
  swapSides,
});

export const searchOfficePreview = (sessionId: string, query: OfficeSearchQuery) =>
  invoke<OfficeSearchOutcome>(IPC_COMMANDS.searchOfficePreview, { sessionId, query });

export const releaseOfficeSession = (sessionId: string) =>
  invoke<void>(IPC_COMMANDS.releaseOfficeSession, { sessionId });

export const registerHtmlPreview = (id: string, html: string, sourcePath: string | null) =>
  invoke<void>(IPC_COMMANDS.registerHtmlPreview, { id, html, sourcePath });
export const releaseHtmlPreview = (id: string) =>
  invoke<void>(IPC_COMMANDS.releaseHtmlPreview, { id });
export const registerExternalHtmlPreview = (id: string, entryPath: string) =>
  invoke<void>(IPC_COMMANDS.registerExternalHtmlPreview, { id, entryPath });
export const releaseExternalHtmlPreview = (id: string) =>
  invoke<void>(IPC_COMMANDS.releaseExternalHtmlPreview, { id });
export const registerPdfPreview = (id: string, path: string) =>
  invoke<void>(IPC_COMMANDS.registerPdfPreview, { id, path });
export const releasePdfPreview = (id: string) =>
  invoke<void>(IPC_COMMANDS.releasePdfPreview, { id });
export const externalPreviewResolve = (request: ExternalPreviewResolveRequest) =>
  invoke<ExternalPreviewResolved | null>(IPC_COMMANDS.externalPreviewResolve, { request });
export const externalPreviewGenerate = (
  request: ExternalPreviewRequest,
  displayedOutputPath: string | null = null,
) => invoke<string>(IPC_COMMANDS.externalPreviewGenerate, { request, displayedOutputPath });
export const externalPreviewSave = (
  inputPath: string,
  outputPath: string,
  outputFormat: ExternalPreviewFormat,
  overwrite = false,
) => invoke<ExternalPreviewSaveOutcome>(IPC_COMMANDS.externalPreviewSave, {
  inputPath,
  outputPath,
  outputFormat,
  overwrite,
});
export const externalPreviewCancel = (requestId: string) =>
  invoke<void>(IPC_COMMANDS.externalPreviewCancel, { requestId });
export const externalPreviewCleanup = (outputPath: string) =>
  invoke<void>(IPC_COMMANDS.externalPreviewCleanup, { outputPath });
export const externalPreviewDiscard = (outputPath: string) =>
  invoke<void>(IPC_COMMANDS.externalPreviewDiscard, { outputPath });
export const externalPreviewCleanupAll = () =>
  invoke<void>(IPC_COMMANDS.externalPreviewCleanupAll);
export const externalPreviewCleanupStale = (workRoots: string[]) =>
  invoke<void>(IPC_COMMANDS.externalPreviewCleanupStale, { workRoots });
