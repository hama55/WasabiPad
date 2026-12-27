import type * as api from "../api";
import { ERROR_CODES } from "../generated/Protocol";
import type { DocumentSession } from "./session";
import {
  classificationPathOf,
  externalFilePathOf,
  formatWindowTitle,
  initialSession,
  registeredCommandPathOf,
  sessionFromDocInfo,
} from "./session";
import type { promptSaveFormat, saveFormatFields, saveFormatFromValues, SaveFormat } from "./save-format";
import type {
  confirmSaveDiscard,
  promptFields,
  PromptField,
  PromptFieldsOptions,
  SaveDiscardLabels,
} from "../shared/prompt";
import type { isPasswordCancelled, withArchivePassword } from "../shared/archive-password";
import { archiveRelOf } from "../shared/archive-path";
import type { showError } from "../shared/dialogs";
import { isAssetViewerFormat, viewerFormatForPath } from "../shared/viewer-formats";
import { basename, joinWindowsRoot, relativePathWithinRoot } from "../shared/path";
import type { BreadcrumbSegment } from "../shared/addressbar";
import type { EditorViewState } from "../shared/editor-view-state";
import { reportErrorSafely } from "../shared/report-error";
import { DEFAULT_MEMO_STEM, DEFAULT_MEMO_EXTENSION, fileNameOf, memoStemOf, type MemoSpec } from "../shared/memo-name";

// 保存ダイアログのフィルタと新規メモの拡張子候補で共有する
export const SAVE_EXTENSIONS = [
  { name: "テキスト", extension: DEFAULT_MEMO_EXTENSION },
  { name: "Markdown", extension: "md" },
  { name: "ログ", extension: "log" },
] as const;

export function canPollExternalDocument(
  session: Pick<DocumentSession, "archivePath" | "archiveEntry" | "displayPath" | "savePath" | "selectedRelPath" | "effectiveExtension">,
): boolean {
  const format = viewerFormatForPath(classificationPathOf(session));
  return session.savePath !== null || (
    session.archivePath === null
    && (isAssetViewerFormat(format) || format === "office")
  );
}

function markdownForSession(session: Readonly<DocumentSession>): boolean {
  return viewerFormatForPath(classificationPathOf(session)) === "markdown";
}

export interface MemoCreationSpec {
  memo: MemoSpec;
  format: SaveFormat;
}

const DEFAULT_MEMO_FORMAT: SaveFormat = { encoding: "utf8", eol: "crlf" };
export const DOCUMENT_NOT_FOUND = ERROR_CODES.documentNotFound;
const DOCUMENT_OPEN_CANCELLED = ERROR_CODES.documentOpenCancelled;

function isDocumentOpenCancelled(error: unknown): boolean {
  return error === DOCUMENT_OPEN_CANCELLED
    || (error instanceof Error && error.message === DOCUMENT_OPEN_CANCELLED);
}

function awaitDocumentLoad(pending: Promise<api.DocInfo>, signal?: AbortSignal): Promise<api.DocInfo | null> {
  if (!signal) return pending;
  // キャンセル後に元の IPC Promise が reject されても未処理 rejection にしない
  pending.catch(() => {});
  return Promise.race([
    pending,
    new Promise<null>(resolve => {
      if (signal.aborted) resolve(null);
      else signal.addEventListener("abort", () => resolve(null), { once: true });
    }),
  ]);
}

export type DocumentControllerApi = Pick<
  typeof api,
  "openPath" | "newDoc" | "selectEntry" | "reloadWithEncoding" | "saveFile" |
  "nextMemoPath" | "listFolderEntries" | "pathIsDirectory"
>;

export interface DocumentControllerServices {
  api: DocumentControllerApi;
  showError: typeof showError;
  confirmSaveDiscard: typeof confirmSaveDiscard;
  promptFields: typeof promptFields;
  promptSaveFormat: typeof promptSaveFormat;
  saveFormatFields: typeof saveFormatFields;
  saveFormatFromValues: typeof saveFormatFromValues;
  isPasswordCancelled: typeof isPasswordCancelled;
  withArchivePassword: typeof withArchivePassword;
}

export interface DocumentEditorIndexMeta {
  indexedLineCount?: number;
  indexComplete?: boolean;
  isHuge?: boolean;
  byteLen?: number;
}

export interface DocumentEditorPort {
  open: (
    lineCount: number,
    readOnly: boolean,
    keepViewers?: boolean,
    externalFilePath?: string | null,
    markdown?: boolean,
  ) => void;
  setIndexMeta?: (meta: DocumentEditorIndexMeta) => void;
  updateIndexProgress?: (progress: api.DocumentIndexProgress) => void;
  setExternalFilePath: (path: string | null, markdown?: boolean) => void;
  setRegisteredCommandPath: (path: string | null) => void;
  focus: () => void;
  goTo: (line: number, col: number) => void;
  captureViewState: () => EditorViewState;
  restoreViewState: (state: EditorViewState) => Promise<void>;
}

export interface DocumentStatusPort {
  setFormat: (session: Readonly<DocumentSession>) => void;
  setLineCount: (count: number, estimated?: boolean, percent?: number) => void;
}

export interface DocumentFileStatusPort {
  setByteSize: (bytes: number | null, isHuge?: boolean) => void;
  setModifiedAt: (timestamp: number | null) => void;
}

export interface DocumentAddressPort {
  render: (path: string, folderRoot: string | null, draft?: boolean, segments?: BreadcrumbSegment[]) => void;
}

export interface DocumentSidebarPort {
  setWorkspaceSearch: (folderRoot: string | null) => void;
  setArchiveEntries: (entries: string[]) => void;
  setArchiveRoot: (displayName: string) => void;
  setEntries: (entries: api.FolderEntry[]) => void;
  selectByRelPath: (relPath: string) => void | Promise<void>;
  buildBreadcrumbSegments?: (folderRoot: string, relPath: string, realPath?: string) => BreadcrumbSegment[];
}

// 文書の入れ替えに伴って更新される表示先。実装 (VirtualEditor など) のうち
// ここで実際に使う操作だけを要求する。
export interface DocumentView {
  editor: DocumentEditorPort;
  statusbar: DocumentStatusPort;
  fileStatusbar: DocumentFileStatusPort;
  addressbar: DocumentAddressPort;
  sidebar: DocumentSidebarPort;
  setSidebar: (on: boolean, label?: string) => void;
  setLoading: (active: boolean, message?: string) => void;
  setTitle: (title: string) => void;
  onDocumentChange?: (session: Readonly<DocumentSession>, keepViewers?: boolean) => void;
  onSessionChange?: (session: Readonly<DocumentSession>) => void;
  onDocumentSaved?: (session: Readonly<DocumentSession>) => void;
  hideExternalBanner: () => void;
  // ファイル保存先を選ばせる (OS のダイアログ)
  pickSavePath: (defaultPath: string) => Promise<string | null>;
}

// 開いている文書そのもの。session を書き換えてよいのはこのクラスだけで、
// 他の部品は current で読むか、ここのメソッド経由で変更する。
export class DocumentController {
  private session = initialSession();
  private loadRequest = 0;
  private editRevision = 0;
  private savedEditRevision = 0;
  private draftDirectory: string | null = null;

  constructor(
    private view: DocumentView,
    private services: DocumentControllerServices,
  ) {}

  get current(): Readonly<DocumentSession> {
    return this.session;
  }

  private hasUnsavedChanges(): boolean {
    return this.editRevision !== this.savedEditRevision || this.session.eol !== this.session.sourceEol;
  }

  // 編集で変わるのは行数と dirty だけ。タイトルの再描画もここに寄せる。
  onEdit(lineCount: number) {
    this.editRevision += 1;
    this.session.lineCount = lineCount;
    if (!this.session.dirty) {
      this.session.dirty = true;
      this.updateTitle();
    }
  }

  setEol(eol: api.Eol): boolean {
    if (this.session.readOnly) return false;
    if (this.session.eol === eol) return true;
    this.session.eol = eol;
    const nextDirty = this.hasUnsavedChanges();
    const dirtyChanged = this.session.dirty !== nextDirty;
    this.session.dirty = nextDirty;
    this.view.statusbar.setFormat(this.session);
    if (dirtyChanged) this.updateTitle();
    else this.view.onSessionChange?.(this.session);
    return true;
  }

  updateTitle(notifySession = true) {
    try {
      this.view.setTitle(formatWindowTitle(this.session));
    } catch (error) {
      void this.reportError("タイトルを更新できませんでした", error);
    }
    if (!notifySession) return;
    try {
      this.view.onSessionChange?.(this.session);
    } catch (error) {
      void this.reportError("タブ状態を更新できませんでした", error);
    }
  }

  private renderAddressbar(path: string) {
    const segments = this.session.folderRoot && this.session.selectedRelPath && this.view.sidebar.buildBreadcrumbSegments
      ? this.view.sidebar.buildBreadcrumbSegments(this.session.folderRoot, this.session.selectedRelPath, path)
      : undefined;
    if (segments) this.view.addressbar.render(path, this.session.folderRoot, false, segments);
    else this.view.addressbar.render(path, this.session.folderRoot);
  }

  private notifyDocumentChange(keepViewers: boolean): boolean {
    if (!this.view.onDocumentChange) return false;
    try {
      this.view.onDocumentChange(this.session, keepViewers);
      return true;
    } catch (error) {
      void this.reportError("文書表示を更新できませんでした", error);
      return false;
    }
  }

  private setLoading(active: boolean, request: number) {
    if (request !== this.loadRequest) return;
    try {
      this.view.setLoading(active);
    } catch (error) {
      void this.reportError(active ? "読み込み表示を開始できませんでした" : "読み込み表示を終了できませんでした", error);
    }
  }

  private async reportError(title: string, error: unknown) {
    await reportErrorSafely(this.services.showError, title, error);
  }

  // アーカイブ選択後/フォルダのエントリ切替後で共通の状態反映。
  // keepViewers は「同じファイルの読み直し」= 開いているCSV/Markdownビューを維持する場合。
  applyDocInfo(info: api.DocInfo, keepViewers = false, updateTree = false) {
    this.editRevision += 1;
    this.savedEditRevision = this.editRevision;
    this.view.hideExternalBanner();
    this.session = sessionFromDocInfo(this.session, info);
    this.view.statusbar.setFormat(this.session);
    this.view.fileStatusbar.setByteSize(info.byte_len, info.is_huge);
    this.view.fileStatusbar.setModifiedAt(info.modified_at);
    if (info.line_count_estimated) {
      this.view.statusbar.setLineCount(info.line_count, true);
    } else {
      this.view.statusbar.setLineCount(info.line_count);
    }
    this.renderAddressbar(info.path);
    if (updateTree) this.showTree(info);
    this.view.editor.open(
      info.line_count,
      this.session.readOnly,
      keepViewers,
      externalFilePathOf(info),
      markdownForSession(this.session),
    );
    this.view.editor.setIndexMeta?.({
      indexedLineCount: info.indexed_line_count,
      indexComplete: !info.line_count_estimated,
      isHuge: info.is_huge,
      byteLen: info.byte_len,
    });
    this.view.editor.setRegisteredCommandPath(registeredCommandPathOf(this.session));
    this.view.editor.focus();
    const documentChangeNotified = this.notifyDocumentChange(keepViewers);
    this.updateTitle(!documentChangeNotified);
  }

  updateIndexProgress(progress: api.DocumentIndexProgress) {
    if (progress.index_id !== this.session.indexId) return;
    this.session.lineCount = progress.line_count;
    this.session.indexedLineCount = progress.indexed_line_count;
    this.session.lineCountEstimated = progress.estimated;
    const percent = progress.total_bytes > 0
      ? Math.min(99, Math.floor((progress.indexed_bytes * 100) / progress.total_bytes))
      : 100;
    this.view.statusbar.setLineCount(
      progress.line_count,
      progress.estimated,
      progress.estimated ? percent : undefined,
    );
    this.view.editor.updateIndexProgress?.(progress);
  }

  applyMergedDocInfo(info: api.DocInfo) {
    this.applyDocInfo(info, true);
    this.onEdit(info.line_count);
  }

  // フォルダ内の移動後は本文を読み直さず、保存先と表示パスだけ追従させる。
  // dirty は維持する。
  applyMoved(info: api.DocInfo, selectedRelPath: string) {
    this.applyPathChange(info, selectedRelPath, false);
  }

  // 選択中の実ファイルがごみ箱へ移動された後は、フォルダルートの空文書へ戻す。
  markDeleted() {
    this.resetSelectedEntry(true);
  }

  // 機密アーカイブの自動クローズ等で選択中文書だけを空状態へ戻す。
  clearSelectedEntry() {
    this.resetSelectedEntry(false);
  }

  private resetSelectedEntry(focus: boolean) {
    this.editRevision += 1;
    this.savedEditRevision = this.editRevision;
    this.view.hideExternalBanner();
    this.session.displayPath = this.session.folderRoot ?? "";
    this.session.savePath = null;
    this.session.selectedRelPath = "";
    this.session.archivePath = null;
    this.session.archiveEntry = null;
    this.session.effectiveExtension = null;
    this.session.readOnly = false;
    this.session.isBinary = false;
    this.session.dirty = false;
    this.session.eol = this.session.sourceEol;
    this.session.lineCount = 1;
    this.session.indexedLineCount = 1;
    this.session.lineCountEstimated = false;
    this.session.indexId = 0;
    this.session.isHuge = false;
    this.session.byteLen = 0;
    this.view.statusbar.setFormat(this.session);
    this.view.fileStatusbar.setByteSize(null);
    this.view.fileStatusbar.setModifiedAt(null);
    this.view.statusbar.setLineCount(1);
    this.renderAddressbar(this.session.displayPath);
    this.view.editor.open(1, false, false, null, false);
    this.view.editor.setRegisteredCommandPath(null);
    if (focus) this.view.editor.focus();
    const documentChangeNotified = this.notifyDocumentChange(false);
    this.updateTitle(!documentChangeNotified);
  }

  markRestored(relPath: string, absolutePath: string) {
    this.editRevision += 1;
    this.view.hideExternalBanner();
    this.session.savePath = absolutePath;
    this.session.displayPath = absolutePath;
    this.session.selectedRelPath = relPath;
    this.session.dirty = true;
    this.view.editor.setExternalFilePath(absolutePath, markdownForSession(this.session));
    this.view.editor.setRegisteredCommandPath(registeredCommandPathOf(this.session));
    this.renderAddressbar(absolutePath);
    this.updateTitle();
  }

  openTabPath(path: string, openAs: api.OpenAs | undefined, signal: AbortSignal): Promise<boolean> {
    return this.openPath(path, false, openAs, signal, true);
  }

  selectTabEntry(relPath: string, openAs: api.OpenAs | undefined, signal: AbortSignal): Promise<boolean> {
    return this.selectEntry(relPath, openAs, signal, true);
  }

  async openPath(path: string, confirm = true, openAs?: api.OpenAs, signal?: AbortSignal, restoreTab = false): Promise<boolean> {
    if (confirm && !(await this.confirmDiscard())) return false;
    const request = ++this.loadRequest;
    const started = performance.now();
    try {
      this.setLoading(true, request);
      const pending = openAs === undefined
        ? this.services.api.openPath(path)
        : this.services.api.openPath(path, openAs);
      const info = await awaitDocumentLoad(pending, signal);
      if (!info || signal?.aborted) return false;
      if (request !== this.loadRequest) return false;
      this.session.selectedRelPath = "";
      this.showTree(info);
      this.applyDocInfo(info);
      return true;
    } catch (e) {
      if (signal?.aborted || isDocumentOpenCancelled(e)) return false;
      if (restoreTab && request === this.loadRequest && e === DOCUMENT_NOT_FOUND) throw e;
      if (request === this.loadRequest) {
        await this.reportError("開けませんでした", e === DOCUMENT_NOT_FOUND ? `ファイルが見つかりません: ${path}` : e);
      }
      return false;
    } finally {
      this.setLoading(false, request);
      performance.measure("wasabipad: open document", { start: started, end: performance.now() });
    }
  }

  // 開いた対象に応じてサイドバーの中身を決める (アーカイブ / フォルダ / 単一ファイル)
  private showTree(info: api.DocInfo) {
    if (info.kind === "archive") {
      // 編集可否は拡張子ではなく、アーカイブを開いたbackendの判定に従う。
      const editable = !info.view_only;
      this.view.setSidebar(true, editable ? "アーカイブ" : "閲覧モード");
      this.view.sidebar.setWorkspaceSearch(null);
      if (info.entries) {
        this.view.sidebar.setArchiveEntries(info.entries);
      } else {
        // zip/xlsx/xls は展開前: 名前だけの1行を表示し、展開ボタンで初めて中身を取得する
        this.view.sidebar.setArchiveRoot(basename(info.path));
      }
    } else if (info.folder_entries) {
      this.view.setSidebar(true, "");
      this.view.sidebar.setWorkspaceSearch(info.folder_root);
      this.view.sidebar.setEntries(info.folder_entries);
    } else {
      this.view.sidebar.setWorkspaceSearch(null);
      this.view.setSidebar(false);
    }
  }

  async selectEntry(relPath: string, openAs?: api.OpenAs, signal?: AbortSignal, restoreTab = false): Promise<boolean> {
    const request = ++this.loadRequest;
    const started = performance.now();
    try {
      this.setLoading(true, request);
      const info = await awaitDocumentLoad(this.services.withArchivePassword(
        archiveRelOf(relPath),
        () => signal?.aborted
          ? Promise.reject(DOCUMENT_OPEN_CANCELLED)
          : this.services.api.selectEntry(relPath, openAs),
      ), signal);
      if (!info || signal?.aborted || request !== this.loadRequest) return false;
      this.session.selectedRelPath = relPath;
      this.applyDocInfo(info, false, openAs !== undefined);
      // 選択した行を一覧側にも戻す。深い階層は必要ならここで展開する。
      try {
        await this.view.sidebar.selectByRelPath(relPath);
        if (request === this.loadRequest) this.renderAddressbar(info.path);
      } catch (error) {
        // 本文の読込は成功しているため、一覧の再展開失敗で選択を取り消さない。
        await this.reportError("一覧の選択状態を更新できませんでした", error);
      }
      if (request !== this.loadRequest) return false;
      return true;
    } catch (error) {
      if (signal?.aborted || isDocumentOpenCancelled(error)) return false;
      if (restoreTab && request === this.loadRequest && error === DOCUMENT_NOT_FOUND) throw error;
      if (request === this.loadRequest && !this.services.isPasswordCancelled(error)) {
        await this.reportError("開けませんでした",
          error === DOCUMENT_NOT_FOUND ? `ファイルが見つかりません: ${relPath}` : error);
      }
      return false;
    } finally {
      this.setLoading(false, request);
      performance.measure("wasabipad: select folder entry", { start: started, end: performance.now() });
    }
  }

  async newFile(confirm = true, draftDirectory: string | null = null, draftSavePath?: string | null) {
    if (confirm && !(await this.confirmDiscard())) return;
    const request = ++this.loadRequest;
    try {
      await this.services.api.newDoc();
    } catch (error) {
      if (request === this.loadRequest) await this.reportError("新規文書を作成できませんでした", error);
      return;
    }
    if (request !== this.loadRequest) return;
    this.editRevision += 1;
    this.savedEditRevision = this.editRevision;
    this.view.hideExternalBanner();
    this.session = initialSession();
    if (draftSavePath !== undefined) this.session.draftSavePath = draftSavePath;
    this.draftDirectory = draftDirectory;
    this.view.statusbar.setFormat(this.session);
    this.view.fileStatusbar.setByteSize(null);
    this.view.fileStatusbar.setModifiedAt(null);
    this.view.statusbar.setLineCount(1);
    if (draftSavePath) this.view.addressbar.render(draftSavePath, null, true);
    else this.renderAddressbar("");
    this.view.setSidebar(false);
    this.view.sidebar.setWorkspaceSearch(null);
    this.view.editor.open(1, false);
    this.view.editor.focus();
    const documentChangeNotified = this.notifyDocumentChange(false);
    this.updateTitle(!documentChangeNotified);
  }

  showMissingDocument(path: string) {
    this.view.hideExternalBanner();
    this.session.readOnly = true;
    this.session.dirty = false;
    this.session.savePath = null;
    this.session.displayPath = path;
    this.session.lineCount = 1;
    this.session.indexedLineCount = 1;
    this.session.indexId = 0;
    this.session.lineCountEstimated = false;
    this.view.statusbar.setFormat(this.session);
    this.view.statusbar.setLineCount(1);
    this.view.addressbar.render(path, null);
    this.view.editor.open(1, true);
    this.updateTitle();
  }

  async reloadWithEncoding(encoding: api.ReadEncoding): Promise<boolean> {
    const request = ++this.loadRequest;
    try {
      this.setLoading(true, request);
      const info = await this.services.api.reloadWithEncoding(encoding);
      if (request !== this.loadRequest) return false;
      this.applyDocInfo(info);
      return true;
    } catch (error) {
      if (request === this.loadRequest) await this.reportError("再読込できませんでした", error);
      return false;
    } finally {
      this.setLoading(false, request);
    }
  }

  private isSameDocument(request: number, targetSession: DocumentSession): boolean {
    return request === this.loadRequest && this.session === targetSession;
  }

  save(): Promise<boolean> {
    if (this.session.readOnly) return Promise.resolve(false);
    if (!this.session.savePath) return this.saveAs();
    return this.saveTo(this.session.savePath);
  }

  async saveAs(): Promise<boolean> {
    const request = this.loadRequest;
    const targetSession = this.session;
    try {
      if (this.session.folderRoot && !this.session.savePath && !this.session.selectedRelPath) {
        return await this.saveFolderDraft(request, targetSession);
      }
      let defaultPath = this.session.savePath ?? "";
      let newMemoFormat: SaveFormat | undefined;
      if (!defaultPath && this.session.draftSavePath !== undefined) {
        defaultPath = this.session.draftSavePath ?? `${DEFAULT_MEMO_STEM}.${DEFAULT_MEMO_EXTENSION}`;
        let directoryAvailable = false;
        try {
          directoryAvailable = !!this.draftDirectory && await this.services.api.pathIsDirectory(this.draftDirectory);
        } catch {
          // 保存先を調べられなくても、本文を保持して別の保存先を選べる。
        }
        if (!this.isSameDocument(request, targetSession)) return false;
        if (!directoryAvailable) {
          await this.reportError("デフォルトの保存フォルダを使用できません", "保存ダイアログで別の保存先を選んでください。");
          if (!this.isSameDocument(request, targetSession)) return false;
          defaultPath = basename(defaultPath);
        }
      } else if (!defaultPath) {
        const spec = await this.promptNewMemoSave();
        if (!spec || !this.isSameDocument(request, targetSession)) return false;
        defaultPath = fileNameOf(spec.memo);
        if (this.draftDirectory) defaultPath = joinWindowsRoot(this.draftDirectory, defaultPath);
        newMemoFormat = spec.format;
      }
      const path = await this.view.pickSavePath(defaultPath);
      if (!path || !this.isSameDocument(request, targetSession)) return false;
      return this.saveAsTo(path, null, newMemoFormat, request, targetSession);
    } catch (error) {
      if (this.isSameDocument(request, targetSession)) {
        await this.reportError("名前を付けて保存できませんでした", error);
      }
      return false;
    }
  }

  // 新規メモ作成・別名保存が保存形式の決定点。以降の上書き保存はここで決めた形式を使い回す。
  private async saveAsTo(
    path: string,
    folderDraftRoot: string | null = null,
    format?: SaveFormat,
    request = this.loadRequest,
    targetSession = this.session,
  ): Promise<boolean> {
    if (!this.isSameDocument(request, targetSession)) return false;
    try {
      const chosen = format ?? await this.services.promptSaveFormat(this.session);
      if (!chosen || !this.isSameDocument(request, targetSession)) return false;
      return await this.saveTo(path, folderDraftRoot, chosen, request, targetSession);
    } catch (error) {
      if (this.isSameDocument(request, targetSession)) {
        await this.reportError("保存形式を決められませんでした", error);
      }
      return false;
    }
  }

  // フォルダを開いた状態の無題文書は、保存先ダイアログではなくフォルダ直下へ置く
  private async saveFolderDraft(
    request = this.loadRequest,
    targetSession = this.session,
  ): Promise<boolean> {
    const root = this.session.folderRoot;
    if (!root) return false;
    try {
      const spec = await this.promptNewMemoSave(root);
      if (!spec || !this.isSameDocument(request, targetSession)) return false;
      const path = joinWindowsRoot(root, fileNameOf(spec.memo));
      return this.saveAsTo(path, root, spec.format, request, targetSession);
    } catch (e) {
      if (this.isSameDocument(request, targetSession)) {
        await this.reportError("ファイル名を決められませんでした", e);
      }
      return false;
    }
  }

  private async saveTo(
    path: string,
    folderDraftRoot: string | null = null,
    format: SaveFormat = this.session,
    request = this.loadRequest,
    targetSession = this.session,
  ): Promise<boolean> {
    if (!this.isSameDocument(request, targetSession)) return false;
    const savingSelectedEntryInPlace = (this.session.folderRoot !== null || this.session.archivePath !== null)
      && this.session.selectedRelPath !== ""
      && this.session.savePath === path;
    let outcome: api.SaveOutcome;
    let savedRevision = this.editRevision;
    let eolAtSaveStart = this.session.eol;
    const savedFormatEncoding = format.encoding;
    const savedFormatEol = format.eol;
    let saveOverlayShown = false;
    const saveOverlayTimer = globalThis.setTimeout(() => {
      if (!this.isSameDocument(request, targetSession)) return;
      saveOverlayShown = true;
      this.view.setLoading(true, "保存中…");
    }, 200);
    try {
      // 7z エントリの書き戻し中にパスワードが要求されたら入力させて再試行する
      outcome = await this.services.withArchivePassword(archiveRelOf(this.session.selectedRelPath), () => {
        savedRevision = this.editRevision;
        eolAtSaveStart = this.session.eol;
        return this.services.api.saveFile(path, savedFormatEncoding, savedFormatEol);
      });
    } catch (e) {
      if (this.isSameDocument(request, targetSession) && !this.services.isPasswordCancelled(e)) {
        await this.reportError("保存できませんでした", e);
      }
      return false;
    } finally {
      globalThis.clearTimeout(saveOverlayTimer);
      if (saveOverlayShown && this.isSameDocument(request, targetSession)) {
        this.view.setLoading(false);
      }
    }
    if (!this.isSameDocument(request, targetSession)) return false;
    if (outcome.kind === "conflict") {
      // 本体は上書きされていない。dirty のまま残し、バナーで再読込/無視を選ばせる
      await this.reportError(
        "保存先が他のアプリで変更されています",
        `編集内容を退避保存しました:\n${outcome.saved_to}`
      );
      return false;
    }
    const saveWarning = outcome.kind === "savedwithwarning" ? outcome.warning : null;
    this.session.encoding = savedFormatEncoding;
    if (this.session.eol === eolAtSaveStart) {
      this.session.eol = savedFormatEol;
    }
    this.session.savePath = path;
    delete this.session.draftSavePath;
    this.session.displayPath = path;
    this.session.sourceEncoding = savedFormatEncoding;
    this.session.sourceEol = savedFormatEol;
    this.savedEditRevision = savedRevision;
    this.session.dirty = this.hasUnsavedChanges();
    if (!folderDraftRoot && !savingSelectedEntryInPlace) {
      this.session.selectedRelPath = "";
      this.session.archivePath = null;
      this.session.archiveEntry = null;
    }
    try {
      this.view.editor.setExternalFilePath(path, markdownForSession(this.session));
      this.view.editor.setRegisteredCommandPath(registeredCommandPathOf(this.session));
      this.renderAddressbar(path);
      this.view.statusbar.setFormat(this.session);
      this.view.fileStatusbar.setModifiedAt(outcome.modified_at);
      this.updateTitle();
      this.view.onDocumentSaved?.(this.session);
    } catch (error) {
      await this.reportError("保存後の画面更新に失敗しました", error);
    }
    if (saveWarning && this.isSameDocument(request, targetSession)) {
      await this.reportError("保存後の再読込に失敗しました", saveWarning);
    }
    if (folderDraftRoot && this.isSameDocument(request, targetSession)) {
      await this.revealSavedDraft(folderDraftRoot, path, request, targetSession);
    }
    return true;
  }

  private async revealSavedDraft(
    folderDraftRoot: string,
    path: string,
    request: number,
    targetSession: DocumentSession,
  ) {
    const rel = relativePathWithinRoot(folderDraftRoot, path);
    if (rel === null) return;
    const previous = this.session.selectedRelPath;
    try {
      const entries = await this.services.api.listFolderEntries("");
      if (!this.isSameDocument(request, targetSession)) return;
      this.view.sidebar.setEntries(entries);
      await this.view.sidebar.selectByRelPath(rel);
      if (!this.isSameDocument(request, targetSession)) return;
      this.session.selectedRelPath = rel;
    } catch (error) {
      if (this.isSameDocument(request, targetSession)) {
        this.session.selectedRelPath = previous;
        // 保存自体は成功しているため、一覧更新の失敗でdirtyへ戻さない。
        await this.reportError("保存後に一覧を更新できませんでした", error);
      }
    }
  }

  async confirmDiscard(
    onProceed?: () => void | Promise<void>,
    labels?: SaveDiscardLabels,
  ): Promise<boolean> {
    if (!this.session.dirty || this.session.readOnly) {
      await onProceed?.();
      return true;
    }
    const request = this.loadRequest;
    const targetSession = this.session;
    const choice = await this.services.confirmSaveDiscard(labels);
    if (!this.isSameDocument(request, targetSession)) return false;
    if (choice === "discard") {
      await onProceed?.();
      if (this.isSameDocument(request, targetSession)) this.session.dirty = false;
      return true;
    }
    if (choice !== "save") return false;
    if (!await this.save()) return false;
    await onProceed?.();
    return true;
  }

  goTo(pos: api.Pos) {
    this.view.editor.goTo(pos.line, pos.col);
  }

  captureViewState(): EditorViewState {
    return this.view.editor.captureViewState();
  }

  restoreViewState(state: EditorViewState): Promise<void> {
    return this.view.editor.restoreViewState(state);
  }

  private memoFields(initialStem: string) {
    return [
      {
        label: "ファイル名",
        value: initialStem,
        validate: (value: string) => value.trim() ? null : "名前を入力してください",
      },
      {
        label: "拡張子",
        value: DEFAULT_MEMO_EXTENSION,
        options: [
          ...SAVE_EXTENSIONS.map(({ extension }) => ({ label: `.${extension}`, value: extension })),
          { label: "拡張子なし", value: "" },
        ],
      },
    ];
  }

  private async initialMemoStem(directory: string | null, extension: string): Promise<string> {
    if (!directory) return DEFAULT_MEMO_STEM;
    const path = await this.services.api.nextMemoPath(directory, DEFAULT_MEMO_STEM, extension);
    return memoStemOf(path, extension);
  }

  private memoPromptOptions(directory: string | null): PromptFieldsOptions {
    return directory
      ? { onChangeError: (error) => this.reportError("ファイル名を決められませんでした", error) }
      : {};
  }

  private async promptMemoValues(
    title: string,
    directory: string | null,
    extraFields: PromptField[] = [],
  ): Promise<string[] | null> {
    const stem = await this.initialMemoStem(directory, DEFAULT_MEMO_EXTENSION);
    return this.services.promptFields(title, [
      ...this.memoFields(stem),
      ...extraFields,
    ], this.memoPromptOptions(directory));
  }

  private memoCreationSpec(values: string[] | null): MemoCreationSpec | null {
    const enteredStem = values?.[0].trim();
    return enteredStem
      ? {
          memo: { stem: enteredStem, extension: values![1] },
          format: this.services.saveFormatFromValues(values!, 2),
        }
      : null;
  }

  async promptMemoSpec(directory: string | null = null): Promise<MemoCreationSpec | null> {
    return this.memoCreationSpec(await this.promptMemoValues(
      "新規メモ作成",
      directory,
      this.services.saveFormatFields(DEFAULT_MEMO_FORMAT),
    ));
  }

  private async promptNewMemoSave(directory: string | null = null): Promise<MemoCreationSpec | null> {
    return this.memoCreationSpec(await this.promptMemoValues(
      "新規メモ保存",
      directory,
      this.services.saveFormatFields(this.session),
    ));
  }

  // フォルダビューでの名前変更後、開いている文書のパスを追従させる
  applyRenamed(info: api.DocInfo, selectedRelPath: string) {
    this.applyPathChange(info, selectedRelPath, true);
  }

  private applyPathChange(info: api.DocInfo, selectedRelPath: string, replaceSavePath: boolean) {
    this.view.hideExternalBanner();
    this.session.displayPath = info.path;
    if (replaceSavePath) this.session.savePath = this.session.readOnly ? null : info.path;
    else if (this.session.savePath) this.session.savePath = info.path;
    if (this.session.archivePath) this.session.archivePath = info.path;
    this.session.selectedRelPath = selectedRelPath;
    this.renderAddressbar(info.path);
    this.view.editor.setExternalFilePath(externalFilePathOf(info), markdownForSession(this.session));
    this.view.editor.setRegisteredCommandPath(registeredCommandPathOf(this.session));
    this.view.fileStatusbar.setModifiedAt(info.modified_at);
    this.updateTitle();
  }

  setSelectedRelPath(relPath: string) {
    this.session.selectedRelPath = relPath;
  }
}
