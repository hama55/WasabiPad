import { sourceTextHash, sourcePositionAtOffset, type ExternalSourceNavigator } from "../shared/external-source-navigation";
import { confirmMessage } from "../shared/prompt";
import * as api from "../api";
import type { Pos } from "../api";
import { writeClipboardText } from "../platform";
import {
  handlePasteEvent,
  insertPastedImage,
  normalizeClipboardText,
  pasteFromClipboard,
  RectangularClipboard,
  type EditorClipboardHost,
} from "./editor-clipboard";
import { runEditorDiagramEdit } from "./editor-diagram";
import { createEditorFindController } from "./editor-find-controller";
import { EditorHighlightController } from "./editor-highlight-controller";
import { EditorImeController } from "./editor-ime-controller";
import { EditorPointerController } from "./editor-pointer-controller";
import { EditorWebLinkController } from "./editor-web-link-controller";
import { FindBar } from "./findbar";
import { EditorSearchResults } from "./editor-search-results";
import { clampFontSize, DEFAULT_INDENT_SIZE } from "../settings/font-controls";
import { DEFAULT_EDITOR_CONFIG, EditorConfig } from "../shared/editor-config";
import type { RegisteredCommandMenuPorts } from "../settings/registered-command-menu";
import { isStandardPreviewAutoOpenEnabled, viewerFormatForPath } from "../shared/viewer-formats";
import { LineCache, MAX_TEXT_IN_RANGE_BYTES } from "./line-cache";
import { maskLineForPrivacy, type PrivacyMaskContext, type PrivacyMaskOptions } from "./privacy-mode";
import { EditorMutationController } from "./editor-mutation";
import { LiveViewers } from "./live-viewers";
import { lineNumberGroups, lineNumberWidth } from "./line-number";
import { blockRangeForLine, Selection } from "./selection";
import { MAX_SAFE_HEIGHT, ViewportMetrics } from "../shared/viewport-metrics";
import { getSetting } from "../settings/settings";
import {
  charClass,
  charLen,
  charToU16,
  clampImeAnchor,
  closestRowIndex,
  comparePos as cmp,
  groupVisualRowTops,
  unescapePattern,
  WrapHeightMap,
} from "./editor-math";
import type { EditorViewState } from "../shared/editor-view-state";
import { selectedLineRange } from "./editor-edit-plan";
import type { PreviewEditCommand, PreviewScrollMode } from "../shared/inline-preview-protocol";
import type { ViewerSelectionWithCaret } from "../shared/inline-preview-protocol";
import type { SearchHighlightQuery } from "../shared/workspace-search-options";
import type { DiagramAssetSession } from "./diagram-editor-session";

const OVERSCAN = 8;

export type { EditorViewState } from "../shared/editor-view-state";

function isPreviewLine(line: number, range: { start: Pos; end: Pos } | null): boolean {
  const selected = range ? selectedLineRange(range.start, range.end) : null;
  return !!selected && line >= selected.first && line <= selected.last;
}

export interface EditorPorts {
  onDocChange: (lineCount: number, edits?: api.EditManyItem[]) => void;
  onCursor: (line: number, col: number) => void;
  onSearchVisibilityChange?: (open: boolean) => void;
  onFontChange: (fontFamily: string, fontSize: number, changed: "family" | "size" | "both") => void;
  openExternally: (path: string) => void | Promise<unknown>;
  openExternalUrl?: (url: string) => Promise<void>;
  togglePreview: () => void;
  openInNewTab?: () => void | Promise<unknown>;
  openInNewWindow?: (path: string) => void | Promise<unknown>;
  openAs?: (openAs: api.OpenAs) => void | Promise<unknown>;
  registeredCommandPorts: RegisteredCommandMenuPorts;
  revealInExplorer?: (path: string, isDir: boolean) => void | Promise<unknown>;
  onError: (message: string, error: unknown) => Promise<void>;
  confirmMessage?: (title: string, message: string, okLabel: string, cancelLabel?: string) => Promise<boolean>;
  cancelPendingViewerOpen?: () => Promise<void>;
  openViewer: (
    format: api.ViewerFormat,
    text: string,
    selection: api.ViewerSelection | null,
    sqliteHeaderChecked?: boolean,
    externalOutputPath?: string | null,
    isCurrentRequest?: () => boolean,
  ) => Promise<string | null>;
  updateViewer: (
    label: string,
    text: string,
    selection: api.ViewerSelection | null,
    scrollMode?: PreviewScrollMode,
  ) => Promise<boolean>;
  closeViewer: (label: string) => Promise<void>;
  saveImage?: (bytes: number[], mimeType: string) => Promise<string>;
  prepareDiagram?: () => Promise<DiagramAssetSession | null>;
}

// 全ファイル共通の仮想スクロールエディタ。文書は backend(HugeBuf/overlay)が所有し、
// ここは可視スライスの描画と入力の中継のみを行う (全文を持たない)。
export class VirtualEditor {
  private static readonly LARGE_PREVIEW_BYTES = 100_000;
  private static readonly LARGE_PREVIEW_LINES = 2_000;
  private replacementSelection: { start: Pos; end: Pos; backwards: boolean } | null = null;
  private pendingRevealCaret = false;
  private previewFocused = false;
  private previewImmediateDepth = 0;
  private nextPreviewScrollMode: PreviewScrollMode | null = null;
  private gutter: HTMLElement;
  private scroll: HTMLElement;
  private hScroll: HTMLElement;
  private hScrollSpacer: HTMLElement;
  private inner: HTMLElement;
  private linesLayer: HTMLElement; // 行/選択ハイライトの描画専用コンテナ
  private caretEl: HTMLElement;
  private dragCaretEl: HTMLElement;
  private secondaryCaretEls: HTMLElement[] = [];
  private input: HTMLTextAreaElement;
  private findBar: FindBar;
  private findResults: EditorSearchResults;

  private lineCount = 1;
  private documentGeneration = 0;
  private readOnly = false;
  private metrics: ViewportMetrics;
  private lineCache: LineCache;
  private raf = 0;
  private inputPositionRaf = 0;
  private maxWidth = 0;
  private fontFamily: string;
  private fontSize: number;
  private readonly lineHeightExtra: number;
  private readonly paddingLeft: number;
  private readonly gutterWidth: number;
  private gutterMeasureContext: CanvasRenderingContext2D | null | undefined = undefined;
  private lastGutterMeasureKey = "";
  private wrap = false;
  private tabSize = DEFAULT_INDENT_SIZE;
  private wrapIndentContext: CanvasRenderingContext2D | null | undefined;
  private wrapIntraLinePx = 0;
  private wrapHeights = new WrapHeightMap(1, 1);
  private wrapMeasureWidth = -1;
  private localRowTops = new Map<number, number>();
  private pendingCenterLine: number | null = null;
  private viewTop = 0; // 直近 render() 時点の scroll.scrollTop
  private viewTopLine = 0; // 直近 render() 時点で viewTop に対応する行番号
  // scaleMode 専用: 現在の仮想的な先頭行 (小数)。scrollTop からの逆算に頼らない権威値。
  // 巨大文書 (例: 2億4千万行) では1行あたりの圧縮px幅が1デバイスpx未満になり、
  // ホイールの小さい delta を scrollTop へ書き込んでもブラウザ側で丸められて
  // 変化が消えてしまう。scrollTop を読み戻して現在地を求めると、その丸めで
  // 毎回ゼロに戻ってしまい延々スクロールできなくなるため、ここで独自に保持する。
  private topLineF = 0;
  private scrollbarDragging = false; // ネイティブscrollTopを入力として扱う間だけtrue

  private sel = new Selection();
  private dragCaret: Pos | null = null;
  private dragCleanup: (() => void) | null = null;
  private ctrlDown = false;
  private mutation: EditorMutationController;
  private imeController!: EditorImeController;
  private highlightController!: EditorHighlightController;
  private pointerController!: EditorPointerController;
  private webLinkController!: EditorWebLinkController;
  private get composing(): boolean {
    return this.imeController.composing;
  }
  private findGen = 0; // 検索ループの世代。closeやEnter連打で古いループを打ち切るため
  private docFindSeq = 0;
  private activeDocFindId = 0;
  private lastFindMatch: api.FindResult & SearchHighlightQuery | null = null; // 置換が対象にしてよい直前の一致
  private busy = false; // 全置換チャンク実行中は入力を無効化 (レジューム状態の破損防止)
  private privacyMode = false;
  private readonly privacyRandomSeed = Math.floor(Math.random() * 0x7fffffff);
  private privacyMaskOptions: PrivacyMaskOptions = { randomSeed: this.privacyRandomSeed };

  private onDocChange: (lineCount: number, edits?: api.EditManyItem[]) => void;
  private onCursor: (line: number, col: number) => void;
  private onSearchVisibilityChange?: (open: boolean) => void;
  private onFontChange: (fontFamily: string, fontSize: number, changed: "family" | "size" | "both") => void;
  private externalFilePath: string | null = null;
  private registeredCommandPath: string | null = null;
  private markdown = false;
  private openExternally: (path: string) => void | Promise<unknown>;
  private openExternalUrl: (url: string) => Promise<void>;
  private openInNewTab?: () => void | Promise<unknown>;
  private openInNewWindow?: (path: string) => void | Promise<unknown>;
  private openAs?: (openAs: api.OpenAs) => void | Promise<unknown>;
  private registeredCommandPorts: RegisteredCommandMenuPorts;
  private revealInExplorer?: (path: string, isDir: boolean) => void | Promise<unknown>;
  private onError: (message: string, error: unknown) => Promise<void>;
  private togglePreview: EditorPorts["togglePreview"];
  private onPasteImage?: (bytes: number[], mimeType: string) => Promise<string>;
  private prepareDiagram?: EditorPorts["prepareDiagram"];
  private contentRevision = 0;
  private indexedLineCount = 1;
  private readonly domListeners = new AbortController();
  private resizeObserver: ResizeObserver | null = null;
  private indexComplete = true;
  private isHuge = false;
  private docByteLen = 0;
  private pendingEndJump: { extend: boolean } | null = null;
  private pendingSelectAll = false;
  private diagramEditing = false;
  private rectangularClipboard = new RectangularClipboard();
  private liveViewers: LiveViewers;
  private openViewer: EditorPorts["openViewer"];
  private confirmMessage: typeof confirmMessage;

  constructor(
    private host: HTMLElement,
    ports: EditorPorts,
    config: EditorConfig = DEFAULT_EDITOR_CONFIG,
    private doc: api.DocumentClient = api.documentClient
  ) {
    this.metrics = new ViewportMetrics(
      () => ({
        clientHeight: this.scroll.clientHeight,
        maxScroll: Math.max(0, this.scroll.scrollHeight - this.scroll.clientHeight),
      }),
      config.fontSize + config.lineHeightExtra
    );
    this.lineCache = new LineCache(doc);
    this.openViewer = ports.openViewer;
    this.confirmMessage = ports.confirmMessage ?? confirmMessage;
    this.prepareDiagram = ports.prepareDiagram;
    this.liveViewers = new LiveViewers({
      openViewer: (format, text, selection, externalOutputPath, isCurrentRequest) => {
        if (externalOutputPath === undefined && !isCurrentRequest) {
          return ports.openViewer(format, text, selection);
        }
        return ports.openViewer(format, text, selection, false, externalOutputPath, isCurrentRequest);
      },
      cancelPendingOpen: () => ports.cancelPendingViewerOpen?.() ?? Promise.resolve(),
      updateViewer: ports.updateViewer,
      closeViewer: ports.closeViewer,
      shouldDebounceRefresh: () => this.shouldDebouncePreviewRefresh(),
      wholeRange: async () => {
        const last = this.lineCount - 1;
        return { start: { line: 0, col: 0 }, end: { line: last, col: await this.lineCache.lineLength(last) } };
      },
      textInRange: (start, end) => this.lineCache.textInRange(start, end),
      onError: (error) => this.reportActionError("プレビューを更新できませんでした", error),
    });
    this.mutation = new EditorMutationController({
      doc: this.doc,
      selection: this.sel,
      lineCache: this.lineCache,
      lineCount: () => this.lineCount,
      getGeneration: () => this.documentGeneration,
      isReadOnly: () => this.readOnly,
      isMarkdown: () => this.markdown,
      applyResult: (result, fromLine, edits) => this.applyResult(result, fromLine, edits),
      renderAfterEdit: () => this.renderAfterEdit(),
    });
    this.onDocChange = ports.onDocChange;
    this.onCursor = ports.onCursor;
    this.onSearchVisibilityChange = ports.onSearchVisibilityChange;
    this.onFontChange = ports.onFontChange;
    this.openExternally = ports.openExternally;
    this.openExternalUrl = ports.openExternalUrl ?? api.openExternalUrl;
    this.openInNewTab = ports.openInNewTab;
    this.openInNewWindow = ports.openInNewWindow;
    this.openAs = ports.openAs;
    this.registeredCommandPorts = ports.registeredCommandPorts;
    this.revealInExplorer = ports.revealInExplorer;
    this.onError = ports.onError;
    this.togglePreview = ports.togglePreview;
    this.onPasteImage = ports.saveImage;
    this.fontFamily = config.fontFamily;
    this.fontSize = config.fontSize;
    this.lineHeightExtra = config.lineHeightExtra;
    this.metrics.lineHeight = config.fontSize + config.lineHeightExtra;
    this.paddingLeft = config.paddingLeft;
    this.gutterWidth = config.gutterWidth;
    this.host.classList.add("ve");
    this.host.style.setProperty("--ve-font-family", this.fontFamily);
    this.host.style.setProperty("--ve-font", `${this.fontSize}px`);
    this.host.style.setProperty("--line-h", `${this.metrics.lineHeight}px`);
    this.host.style.setProperty("--ve-pad-left", `${this.paddingLeft}px`);
    this.host.style.setProperty("--gutter-w", `${this.gutterWidth}px`);

    this.gutter = el("div", "ve-gutter");
    this.scroll = el("div", "ve-scroll");
    this.hScroll = el("div", "ve-hscroll");
    this.hScrollSpacer = el("div", "ve-hscroll-spacer");
    this.inner = el("div", "ve-inner");
    this.linesLayer = el("div", "ve-lines");
    this.caretEl = el("div", "ve-caret");
    this.dragCaretEl = el("div", "ve-caret ve-drag-caret");
    this.input = document.createElement("textarea");
    this.input.className = "ve-input";
    this.input.spellcheck = false;
    this.input.autocapitalize = "off";
    (this.input as unknown as { autocorrect: string }).autocorrect = "off";

    // caretEl は一度だけ挿入し、以後 render() では linesLayer の中身だけ差し替える。
    this.inner.appendChild(this.linesLayer);
    this.inner.appendChild(this.caretEl);
    this.inner.appendChild(this.dragCaretEl);
    this.scroll.appendChild(this.inner);
    this.hScroll.appendChild(this.hScrollSpacer);
    this.host.appendChild(this.gutter);
    this.host.appendChild(this.scroll);
    this.host.appendChild(this.hScroll);
    // native IME用textareaは仮想本文のclip領域外に置く。WebView2へ空のcaret矩形を渡さないため。
    this.host.appendChild(this.input);

    this.findResults = new EditorSearchResults({
      search: query => this.doc.findAllInRange(query.pat, 0, this.lineCount, query.matchCase, query.useRegex, query.wholeWord, 10_000),
      searchAll: this.doc.docSearchAll
        ? (query, searchId) => this.doc.docSearchAll!(query.pat, query.matchCase, query.useRegex, query.wholeWord, 10_000, searchId)
        : undefined,
      cancelSearch: this.doc.docSearchAllCancel
        ? (searchId) => { void this.doc.docSearchAllCancel!(searchId); }
        : undefined,
      line: line => this.lineCache.line(line),
      select: (match, query) => {
        if (this.busy) return;
        this.findGen++;
        this.setFindHighlightQuery(query.pat, query.matchCase, query.useRegex, query.wholeWord);
        this.selectAndCenter(match.start, match.end, false);
        this.lastFindMatch = { ...match, ...query };
      },
      onSelectionChange: () => this.syncSelectionReplaceAvailability(),
      onFocusEditor: () => this.focus(),
    });
    this.findBar = new FindBar(
      this.host,
      (pat, forward, mc, regex, word) => this.doFind(pat, forward, mc, regex, word),
      (pat, rep, mc, regex, word) => this.doReplaceAll(pat, rep, mc, regex, word),
      (pat, rep, mc, regex, word) => this.doReplaceSelection(pat, rep, mc, regex, word),
      (pat, rep, mc, regex, word) => this.doReplaceNext(pat, rep, mc, regex, word),
      () => {
        this.cancelActiveDocFind();
        this.findGen++;
        this.lastFindMatch = null;
        this.setFindHighlightQuery("", false);
        this.focus();
      },
      (message, error) => this.reportActionError(message, error),
      (pat, matchCase, useRegex, wholeWord) => {
        this.setFindHighlightQuery(useRegex ? pat : unescapePattern(pat), matchCase, useRegex, wholeWord);
        this.findResults.refresh(this.findBar.query, this.isHuge ? 350 : 80);
      },
      async query => {
        this.setFindHighlightQuery(query.pat, query.matchCase, query.useRegex, query.wholeWord);
        const hostRect = this.host.getBoundingClientRect();
        const findBarEl = this.host.querySelector<HTMLElement>(".ve-find");
        const hasVisibleFindBar = Boolean(findBarEl && !findBarEl.hidden);
        const minTop = hasVisibleFindBar
          ? findBarEl!.getBoundingClientRect().bottom + 8
          : hostRect.top + 8;
        const maxBottom = hostRect.bottom > minTop ? hostRect.bottom - 8 : window.innerHeight - 8;
        this.findResults.open(query, minTop, { minTop, maxBottom });
      },
      () => this.cancelActiveDocFind(),
      (open) => this.onSearchVisibilityChange?.(open),
      (query) => {
        if (this.isHuge) {
          this.setFindHighlightQuery(query.pat, query.matchCase, query.useRegex, query.wholeWord);
          this.findResults.refresh(query, 350);
        }
      },
    );

    this.scroll.addEventListener("scroll", () => {
      this.hScroll.scrollLeft = this.scroll.scrollLeft;
      this.onScroll();
    });
    this.hScroll.addEventListener("scroll", () => {
      this.scroll.scrollLeft = this.hScroll.scrollLeft;
      this.webLinkController.hide();
    });
    const editor = this;
    this.highlightController = new EditorHighlightController({
      get documentGeneration() { return editor.documentGeneration; },
      get isHuge() { return editor.isHuge; },
      findAllInRange: (pat, first, last, matchCase, useRegex, wholeWord) =>
        this.doc.findAllInRange(pat, first, last, matchCase, useRegex, wholeWord),
      schedule: () => this.schedule(),
      setFindProgress: (message) => this.findBar.setProgress(message),
      reportActionError: (message, error) => this.reportActionError(message, error),
    });
    this.imeController = new EditorImeController({
      host: this.host,
      scroll: this.scroll,
      inner: this.inner,
      hScroll: this.hScroll,
      hScrollSpacer: this.hScrollSpacer,
      caretEl: this.caretEl,
      input: this.input,
      get wrap() { return editor.wrap; },
      get fontFamily() { return editor.fontFamily; },
      get fontSize() { return editor.fontSize; },
      get lineHeight() { return editor.metrics.lineHeight; },
      paddingLeft: this.paddingLeft,
      get maxWidth() { return editor.maxWidth; },
      get caret() { return editor.sel.caret; },
      displayLineText: (line) => this.displayLineText(line),
      lineElem: (line) => this.lineElem(line),
      colToX: (lineEl, text, col) => this.colToX(lineEl, text, col),
      setHorizontalScroll: (left) => this.setHorizontalScroll(left),
      insertText: (text) => this.insertText(text),
      updateWidth: () => this.updateWidth(),
      syncImeAnchor: () => this.syncImeAnchor(),
      syncCaretVisibility: () => this.syncCaretVisibility(),
      dispatch: (message, operation) => this.dispatch(message, operation),
      reportActionError: (message, error) => this.reportActionError(message, error),
    });
    this.pointerController = new EditorPointerController({
      scroll: this.scroll,
      inner: this.inner,
      gutter: this.gutter,
      sel: this.sel,
      lineCache: this.lineCache,
      get lineCount() { return editor.lineCount; },
      get documentGeneration() { return editor.documentGeneration; },
      get contentRevision() { return editor.contentRevision; },
      get busy() { return editor.busy; },
      get readOnly() { return editor.readOnly; },
      get wrap() { return editor.wrap; },
      get scaleMode() { return editor.metrics.scaleMode; },
      get lineHeight() { return editor.metrics.lineHeight; },
      get viewTopLine() { return editor.viewTopLine; },
      get topLineF() { return editor.topLineF; },
      get fontFamily() { return editor.fontFamily; },
      get fontSize() { return editor.fontSize; },
      get ctrlDown() { return editor.ctrlDown; },
      get externalFilePath() { return editor.externalFilePath; },
      get registeredCommandPath() { return editor.registeredCommandPath; },
      get hasDiagramSupport() { return Boolean(editor.prepareDiagram); },
      registeredCommandPorts: this.registeredCommandPorts,
      revealInExplorer: this.revealInExplorer,
      openInNewTab: this.openInNewTab,
      openInNewWindow: this.openInNewWindow,
      openAs: this.openAs,
      openExternally: this.openExternally,
      togglePreview: this.togglePreview,
      setScrollbarDragging: (dragging) => { this.scrollbarDragging = dragging; },
      getDragCleanup: () => this.dragCleanup,
      setDragCleanup: (cleanup) => { this.dragCleanup = cleanup; },
      setFont: (fontFamily, fontSize, changed) => this.setFont(fontFamily, fontSize, changed),
      scrollWrapBy: (deltaPx) => this.scrollWrapBy(deltaPx),
      setTopLine: (line) => this.setTopLine(line),
      pageRows: () => this.pageRows(),
      schedule: () => this.schedule(),
      focus: () => this.focus(),
      render: () => this.render(),
      syncCaretVisibility: () => this.syncCaretVisibility(),
      notifyCursor: () => this.notifyCursor(),
      showDragCaret: (pos) => this.showDragCaret(pos),
      clearDragCaret: () => this.clearDragCaret(),
      moveSelection: (start, end, target, copy) => this.moveSelection(start, end, target, copy),
      moveTo: (pos, extend) => this.moveTo(pos, extend),
      displayLineText: (line) => this.displayLineText(line),
      lineElem: (line) => this.lineElem(line),
      xToCol: (lineEl, text, x) => this.xToCol(lineEl, text, x),
      posFromPoint: (cx, cy) => this.posFromPoint(cx, cy),
      undo: (redo) => this.doUndo(redo),
      copy: (cut) => this.copy(cut),
      paste: () => this.paste(),
      deleteSel: () => this.deleteSel(),
      selectAll: () => this.selectAll(),
      insertText: (text) => this.insertText(text),
      editLinePrefixes: (action) => this.mutation.editLinePrefixes(action),
      editDiagramAt: (target) => this.editDiagramAt(target),
      blockText: (generation, revision) => this.blockText(generation, revision),
      dispatch: (message, operation) => this.dispatch(message, operation),
      reportActionError: (message, error) => this.reportActionError(message, error),
    });

    this.webLinkController = new EditorWebLinkController({
      host: this.host,
      scroll: this.scroll,
      inner: this.inner,
      lineCache: this.lineCache,
      get lineCount() { return editor.lineCount; },
      get wrap() { return editor.wrap; },
      get scaleMode() { return editor.metrics.scaleMode; },
      get lineHeight() { return editor.metrics.lineHeight; },
      get viewTopLine() { return editor.viewTopLine; },
      lineElem: (line) => this.lineElem(line),
      isSuppressed: () => this.privacyMode || this.composing || this.dragCleanup !== null || this.scrollbarDragging || this.busy,
      openExternalUrl: (url) => this.openExternalUrl(url),
      dispatch: (message, operation) => this.dispatch(message, operation),
    });

    this.scroll.addEventListener("wheel", (e) => {
      this.webLinkController.hide();
      this.pointerController.onWheel(e);
    }, { passive: false });
    this.scroll.addEventListener("mousedown", (e) => {
      this.webLinkController.hide();
      this.pointerController.onMouseDown(e);
    });
    this.scroll.addEventListener("contextmenu", (e) => {
      this.webLinkController.hide();
      this.pointerController.onContextMenu(e);
    });
    this.gutter.addEventListener("mousedown", (e) => {
      this.webLinkController.hide();
      this.pointerController.onGutterMouseDown(e);
    });
    this.gutter.addEventListener("contextmenu", (e) => {
      this.webLinkController.hide();
      this.pointerController.onGutterContextMenu(e);
    });
    this.input.addEventListener("keydown", (e) => this.onKeyDown(e));
    this.input.addEventListener("paste", (e) => this.onPaste(e));
    this.input.addEventListener("input", (e) => {
      if ((e as InputEvent).isComposing) this.webLinkController.hide();
      this.imeController.onInput(e as InputEvent);
    });
    this.input.addEventListener("compositionstart", () => {
      this.webLinkController.hide();
      this.imeController.onCompositionStart();
    });
    this.input.addEventListener("compositionend", () => this.imeController.onCompositionEnd());
    this.input.addEventListener("blur", () => {
      this.imeController.onBlur();
      const showInactive = this.previewFocused && this.dragCaret === null;
      this.caretEl.classList.toggle("on", showInactive);
      this.caretEl.classList.toggle("is-inactive", showInactive);
      this.secondaryCaretEls.forEach((caret) => caret.classList.remove("on"));
    });
    this.input.addEventListener("focus", () => this.render());
    const globalSignal = { signal: this.domListeners.signal };
    window.addEventListener("mouseup", () => {
      if (!this.scrollbarDragging) return;
      if (this.wrap) {
        const anchor = this.wrapAnchorFromPx(this.scroll.scrollTop);
        this.topLineF = anchor.line;
        this.wrapIntraLinePx = anchor.intraLinePx;
      } else {
        this.topLineF = this.pxToLine(this.scroll.scrollTop);
      }
      this.scrollbarDragging = false;
      this.schedule();
    }, globalSignal);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Control") this.ctrlDown = true;
    }, globalSignal);
    window.addEventListener("keyup", (e) => {
      if (e.key === "Control") this.ctrlDown = false;
    }, globalSignal);
    window.addEventListener("blur", () => {
      this.ctrlDown = false;
      this.webLinkController.hide();
    }, globalSignal);
    window.addEventListener("focus", () => this.syncImeAnchorAfterLayout(), globalSignal);
    window.addEventListener("resize", () => this.syncWindowGeometry(), globalSignal);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.syncImeAnchorAfterLayout();
    }, globalSignal);
    window.visualViewport?.addEventListener("resize", () => this.syncImeAnchorAfterLayout(), globalSignal);
    window.visualViewport?.addEventListener("scroll", () => this.syncImeAnchorAfterLayout(), globalSignal);

    this.resizeObserver = new ResizeObserver(() => {
      this.webLinkController.hide();
      this.syncFindLayout();
      if (!this.hasUsableViewport()) return;
      const topLine = this.wrap || this.metrics.scaleMode ? this.topLineF : this.pxToLine(this.scroll.scrollTop);
      const intraLinePx = this.wrapIntraLinePx;
      const wasAtBottom = topLine >= this.maxTopLine();
      if (this.wrap && this.wrapMeasureWidth !== this.scroll.getBoundingClientRect().width) {
        this.resetWrapHeights();
      }
      this.updateMetrics();
      const nextTopLine = wasAtBottom ? this.maxTopLine() : topLine;
      if (this.wrap) this.setWrapAnchor(nextTopLine, nextTopLine === topLine ? intraLinePx : 0);
      else this.setTopLine(nextTopLine);
      if (this.pendingCenterLine !== null) this.centerLine(this.pendingCenterLine);
      else if (this.pendingRevealCaret) {
        this.pendingRevealCaret = false;
        this.ensureVisible();
      }
      this.syncImeAnchorAfterLayout();
      this.schedule();
    });
    this.resizeObserver.observe(this.scroll);
    this.syncFindLayout();
  }

  dispose(): void {
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    if (this.inputPositionRaf) {
      cancelAnimationFrame(this.inputPositionRaf);
      this.inputPositionRaf = 0;
    }
    this.dragCleanup?.();
    this.dragCleanup = null;
    this.domListeners.abort();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.liveViewers.clear();
    this.findResults.dispose();
    this.highlightController.dispose();
    this.imeController.dispose();
    this.webLinkController.dispose();
  }

  // ---- 文書ロード ----
  // keepViewers: 同じファイルを読み直しただけの場合。開いているビューを閉じずに新内容へ差し替える
  open(
    lineCount: number,
    readOnly: boolean,
    keepViewers = false,
    externalFilePath: string | null = null,
    markdown = viewerFormatForPath(externalFilePath ?? "") === "markdown",
  ) {
    this.dragCleanup?.();
    this.clearDragCaret();
    this.webLinkController.invalidate();
    this.externalFilePath = externalFilePath;
    this.registeredCommandPath = externalFilePath;
    this.markdown = markdown;
    this.rectangularClipboard.clear();
    this.documentGeneration++;
    this.cancelActiveDocFind();
    this.findGen++;
    this.lastFindMatch = null;
    this.invalidateFindHighlights();
    if (keepViewers) this.liveViewers.scheduleRefresh();
    else this.liveViewers.clear();
    this.lineCount = Math.max(1, lineCount);
    this.indexedLineCount = this.lineCount;
    this.indexComplete = true;
    this.isHuge = false;
    this.findBar.setHuge(false);
    this.docByteLen = 0;
    this.pendingEndJump = null;
    this.pendingSelectAll = false;
    this.wrapIntraLinePx = 0;
    this.resetWrapHeights();
    this.readOnly = readOnly;
    this.lineCache.clear();
    
    this.maxWidth = 0;
    this.pendingCenterLine = null;
    this.sel.reset();
    this.secondaryCaretEls.forEach((caret) => caret.remove());
    this.secondaryCaretEls = [];
    this.scroll.scrollLeft = 0;
    this.hScroll.scrollLeft = 0;
    this.topLineF = 0;
    this.updateMetrics();
    this.setTopLine(0);
    this.render();
    this.notifyCursor();
    if (this.findResults.showing) {
      const query = this.findBar.query;
      this.setFindHighlightQuery(query.pat, query.matchCase, query.useRegex, query.wholeWord);
      this.findResults.refresh(query);
    }
  }

  setIndexMeta(meta: {
    indexedLineCount?: number;
    indexComplete?: boolean;
    isHuge?: boolean;
    byteLen?: number;
  }) {
    this.indexedLineCount = Math.max(1, meta.indexedLineCount ?? this.lineCount);
    this.indexComplete = meta.indexComplete ?? true;
    this.isHuge = meta.isHuge ?? false;
    this.docByteLen = meta.byteLen ?? 0;
    this.findBar.setHuge(this.isHuge);
  }

  acceptFindProgress(progress: api.DocFindProgress) {
    if (progress.search_id !== this.activeDocFindId || this.activeDocFindId === 0) return;
    const pct = progress.total_bytes > 0
      ? Math.min(99, Math.floor((progress.scanned_bytes / progress.total_bytes) * 100))
      : 0;
    this.findBar.setProgress(`検索中… ${pct}%`);
  }

  acceptSearchAllBatch(batch: api.DocSearchAllBatch) {
    this.findResults.acceptBatch(batch);
  }

  private cancelActiveDocFind() {
    if (this.activeDocFindId > 0) {
      const id = this.activeDocFindId;
      this.activeDocFindId = 0;
      void this.doc.docFindCancel?.(id);
    }
  }

  updateIndexProgress(progress: api.DocumentIndexProgress) {
    const prevIndexed = this.indexedLineCount;
    const prevTopLine = this.topLineF;
    const wasAtBottom = prevTopLine >= this.maxTopLine();
    if (prevIndexed > 0 && prevIndexed % LineCache.CHUNK !== 0) {
      this.lineCache.invalidateFrom(prevIndexed - 1);
    }
    this.lineCount = Math.max(1, progress.line_count);
    this.indexedLineCount = Math.max(1, progress.indexed_line_count);
    this.indexComplete = progress.done;
    this.updateMetrics();
    if (this.pendingEndJump) {
      if (progress.done) {
        const { extend } = this.pendingEndJump;
        this.pendingEndJump = null;
        void this.gotoEnd(extend);
      } else {
        this.setTopLine(this.maxTopLine());
      }
    } else if (wasAtBottom && prevTopLine > 0) {
      this.setTopLine(this.maxTopLine());
    }
    if (this.pendingSelectAll && progress.done) {
      this.pendingSelectAll = false;
      void this.selectAll();
    }
    this.schedule();
  }

  setPreviewFocused(focused: boolean) {
    if (this.previewFocused === focused) return;
    this.previewFocused = focused;
    this.render();
  }

  private isEditorFocused(): boolean {
    return document.activeElement === this.input;
  }

  private shouldShowCaret(): boolean {
    return (this.isEditorFocused() || this.previewFocused) && this.dragCaret === null;
  }

  private isInactiveCaret(): boolean {
    return !this.isEditorFocused() && this.previewFocused;
  }

  setReadOnly(on: boolean) {
    this.readOnly = on;
    this.syncSelectionReplaceAvailability();
  }

  setExternalFilePath(
    path: string | null,
    markdown = viewerFormatForPath(path ?? "") === "markdown",
  ) {
    this.externalFilePath = path;
    this.registeredCommandPath = path;
    this.markdown = markdown;
  }

  setRegisteredCommandPath(path: string | null) {
    this.registeredCommandPath = path;
  }

  focus() {
    this.syncImeAnchor();
    this.input.focus({ preventScroll: true });
    this.syncImeAnchor();
  }

  captureViewState(): EditorViewState {
    const topLine = this.wrap || this.metrics.scaleMode
      ? this.topLineF
      : this.pxToLine(this.scroll.scrollTop);
    return {
      anchor: { ...this.sel.anchor },
      caret: { ...this.sel.caret },
      topLine,
      wrapIntraLinePx: this.wrapIntraLinePx,
      scrollLeft: this.scroll.scrollLeft,
    };
  }

  async restoreViewState(state: EditorViewState) {
    const generation = this.documentGeneration;
    const anchorLine = Math.max(0, Math.min(this.lineCount - 1, state.anchor.line));
    const caretLine = Math.max(0, Math.min(this.lineCount - 1, state.caret.line));
    const [anchorText, caretText] = await Promise.all([
      this.lineCache.line(anchorLine),
      this.lineCache.line(caretLine),
    ]);
    if (generation !== this.documentGeneration) return;
    this.sel.anchor = {
      line: anchorLine,
      col: Math.max(0, Math.min(charLen(anchorText), state.anchor.col)),
    };
    this.sel.caret = {
      line: caretLine,
      col: Math.max(0, Math.min(charLen(caretText), state.caret.col)),
    };
    this.sel.secondary = [];
    this.sel.block = null;
    this.sel.clearGoal();
    const topLine = Math.max(0, Math.min(this.maxTopLine(), state.topLine));
    if (this.wrap) this.setWrapAnchor(topLine, Math.max(0, state.wrapIntraLinePx));
    else this.setTopLine(topLine);
    await this.lineCache.line(Math.floor(topLine));
    if (generation !== this.documentGeneration) return;
    this.render();
    this.setHorizontalScroll(Math.max(0, state.scrollLeft));
    this.notifyCursor();
  }

  syncWindowGeometry() {
    this.webLinkController.hide();
    this.syncImeAnchorAfterLayout();
    this.schedule();
    this.imeController.scheduleBlurAfterGeometry();
  }

  get isSearchOpen(): boolean {
    return this.findBar.showing;
  }

  openSearch() {
    const sel = this.selectionText();
    this.notifyCursor();
    this.findBar.open(sel);
  }

  focusSearchInput() {
    this.findBar.focusFindInput();
  }

  toggleSearch() {
    if (this.findBar.showing) {
      this.findBar.close();
      return;
    }
    this.openSearch();
  }

  goTo(line: number, col: number) {
    const pos = { line: Math.max(0, Math.min(this.lineCount - 1, line)), col: Math.max(0, col) };
    this.nextPreviewScrollMode = "center";
    this.moveTo(pos, false);
    this.centerLine(pos.line);
    this.render();
    this.focus();
  }

  async createExternalSourceNavigator(isCurrent: () => boolean = () => true): Promise<ExternalSourceNavigator> {
    if (this.isHuge || this.docByteLen > MAX_TEXT_IN_RANGE_BYTES) {
      return async () => "ファイルサイズが大きすぎるためソース位置を特定できません。";
    }
    const generation = this.documentGeneration, revision = this.contentRevision;
    const valid = () => generation === this.documentGeneration && revision === this.contentRevision && isCurrent();
    const last = this.lineCount - 1;
    const text = await this.lineCache.textInRange({ line: 0, col: 0 }, { line: last, col: await this.lineCache.lineLength(last) });
    const hash = await sourceTextHash(text);
    return async (request, currentDisplay = () => true) => {
      const current = () => valid() && currentDisplay();
      if (!current() || request.source_hash !== hash) return "元の文書が変更されています。プレビューを更新してください。";
      const start = sourcePositionAtOffset(text, request.offset);
      const end = sourcePositionAtOffset(text, request.end_offset ?? request.offset);
      if (!start || !end || (request.end_offset !== undefined && (request.offset === null || request.end_offset < request.offset))) return "元ソースの位置を特定できません。";
      await this.goToPreview({ start, end }, { focus: false, absolute: true, select: request.end_offset !== undefined, isCurrent: current });
      return current() ? null : "元の文書が変更されています。プレビューを更新してください。";
    };
  }

  private shouldDebouncePreviewRefresh(): boolean {
    return this.isHuge
      || this.docByteLen > VirtualEditor.LARGE_PREVIEW_BYTES
      || this.lineCount > VirtualEditor.LARGE_PREVIEW_LINES;
  }

  async applyPreviewSelection(selection: ViewerSelectionWithCaret): Promise<void> {
    await this.runCursorMove(async (isCurrent) => {
      const rawStart = this.liveViewers.positionInDocument(selection.start);
      const rawEnd = this.liveViewers.positionInDocument(selection.end);
      const rawCaret = selection.caret ? this.liveViewers.positionInDocument(selection.caret) : rawEnd;
      const clampPos = async (pos: Pos): Promise<Pos | null> => {
        const line = Math.max(0, Math.min(this.lineCount - 1, pos.line));
        const text = await this.lineCache.line(line);
        if (!isCurrent()) return null;
        return { line, col: Math.max(0, Math.min(charLen(text), pos.col)) };
      };
      const start = await clampPos(rawStart);
      const end = await clampPos(rawEnd);
      const caret = await clampPos(rawCaret);
      if (!start || !end || !caret || !isCurrent()) return;
      const backwards = cmp(caret, start) === 0 && cmp(start, end) !== 0;
      this.sel.anchor = backwards ? end : start;
      this.sel.caret = backwards ? start : end;
      this.sel.secondary = [];
      this.sel.block = null;
      this.sel.clearGoal();
      this.sel.multiCaretX = null;
      if (this.hasUsableViewport()) {
        this.ensureVisible();
        this.render();
      } else {
        this.pendingRevealCaret = true;
      }
      this.nextPreviewScrollMode = "none";
      this.previewImmediateDepth++;
      try {
        this.notifyCursor();
      } finally {
        this.previewImmediateDepth--;
      }
    });
  }

  async executePreviewCommand(command: PreviewEditCommand): Promise<void> {
    if (this.busy) return;
    this.previewImmediateDepth++;
    try {
      switch (command.kind) {
        case "insertText":
          await this.insertText(command.text);
          return;
        case "pasteText":
          await this.insertText(normalizeClipboardText(command.text));
          return;
        case "pasteImage":
          await this.insertImage(command.bytes, command.mimeType);
          return;
        case "pasteFromClipboard":
          await this.paste();
          return;
        case "backspace":
          await this.backspace();
          return;
        case "delete":
          await this.deleteForward();
          return;
        case "enter":
          await this.insertNewlineWithIndent();
          return;
        case "tab":
          if (command.shift) await this.unindentSelection();
          else await this.indentSelection();
          return;
        case "undo":
          await this.doUndo(false);
          return;
        case "redo":
          await this.doUndo(true);
          return;
        case "copy":
          await this.copy(false);
          return;
        case "cut":
          await this.copy(true);
          return;
        case "selectAll": {
          const range = this.liveViewers.previewRange();
          if (range) {
            await this.runCursorMove(async () => {
              this.sel.anchor = { ...range.start };
              this.moveTo({ ...range.end }, true, false, false, true, false);
            });
          } else {
            await this.selectAll();
          }
          return;
        }
        case "move": {
          const ext = command.extend === true;
          switch (command.direction) {
            case "left":
              if (command.word) await this.wordMove(-1, ext);
              else await this.horiz(-1, ext);
              return;
            case "right":
              if (command.word) await this.wordMove(1, ext);
              else await this.horiz(1, ext);
              return;
            case "up":
              await this.vert(-1, ext);
              return;
            case "down":
              await this.vert(1, ext);
              return;
            case "pageUp":
              await this.vert(-Math.max(1, this.pageRows()), ext);
              return;
            case "pageDown":
              await this.vert(Math.max(1, this.pageRows()), ext);
              return;
            case "lineStart":
              await this.home(ext);
              return;
            case "lineEnd":
              await this.end(ext);
              return;
            case "docStart":
              await this.runCursorMove(async () => {
                this.moveTo({ line: 0, col: 0 }, ext);
              });
              return;
            case "docEnd":
              await this.gotoEnd(ext);
              return;
          }
          return;
        }
        case "toggleTask": {
          if (this.readOnly) return;
          await this.mutation.enqueue(async (isCurrent) => {
            if (!isCurrent() || this.readOnly) return;
            const target = this.liveViewers.positionInDocument({ line: command.line, col: command.col });
            const lineText = await this.lineCache.line(target.line);
            if (!isCurrent()) return;
            const chars = [...lineText];
            if (target.col <= 0 || target.col >= chars.length) return;
            if (chars[target.col - 1] !== "[" || chars[target.col + 1] !== "]") return;
            const nextChar = command.checked ? "x" : " ";
            if (chars[target.col] === nextChar) return;
            const start = { line: target.line, col: target.col };
            const end = { line: target.line, col: target.col + 1 };
            const caretAfter = { line: target.line, col: Math.min(chars.length, target.col + 3) };
            const result = await this.doc.edit(start, end, caretAfter, nextChar, false);
            if (!isCurrent()) return;
            this.applyResult(result, target.line, [{ start, end, text: nextChar }]);
            await this.renderAfterEdit();
          }, undefined);
          return;
        }
      }
    } finally {
      this.previewImmediateDepth--;
    }
  }

  async goToPreview(selection: api.ViewerSelection, options: { focus?: boolean; absolute?: boolean; select?: boolean; isCurrent?: () => boolean } = {}) {
    const generation = this.documentGeneration;
    const target = options.absolute ? selection.end : this.liveViewers.positionInDocument(selection.end);
    const line = Math.max(0, Math.min(this.lineCount - 1, target.line));
    const text = await this.lineCache.line(line);
    if (generation !== this.documentGeneration) return;
    if (options.isCurrent && !options.isCurrent()) return;
    const pos = { line, col: Math.max(0, Math.min(charLen(text), target.col)) };
    if (options.select) {
      const start = options.absolute ? selection.start : this.liveViewers.positionInDocument(selection.start);
      this.selectAndCenter(start, pos, false);
      if (options.focus !== false) this.focus();
      return;
    }
    this.sel.reset(pos);
    this.centerLine(line);
    this.render();
    if (!this.wrap) {
      const lineEl = this.lineElem(line);
      if (lineEl) {
        const x = this.colToX(lineEl, text, pos.col);
        this.setHorizontalScroll(x - this.scroll.clientWidth / 2);
      }
    }
    this.render();
    this.nextPreviewScrollMode = "center";
    this.notifyCursor();
    if (options.focus !== false) this.focus();
  }

  async selectRange(line: number, startCol: number, endCol: number) {
    const targetLine = Math.max(0, Math.min(this.lineCount - 1, line));
    const generation = this.documentGeneration;
    await this.lineCache.line(targetLine);
    if (generation !== this.documentGeneration) return;
    this.selectAndCenter(
      { line: targetLine, col: Math.max(0, startCol) },
      { line: targetLine, col: Math.max(startCol, endCol) },
    );
    this.focus();
  }

  // フォルダ検索の「この一致だけ置換」。編集後は onDocChange が検索を引き直すため、
  // 古い結果を次の置換へ持ち越さない。
  async replaceRange(line: number, startCol: number, endCol: number, text: string): Promise<boolean> {
    if (this.readOnly || this.busy) return false;
    return this.mutation.enqueue(async (isCurrent) => {
      if (!isCurrent() || this.readOnly || this.busy) return false;
      const targetLine = Math.max(0, Math.min(this.lineCount - 1, line));
      const lineText = await this.lineCache.line(targetLine);
      if (!isCurrent() || this.readOnly || this.busy) return false;
      const start = Math.max(0, Math.min(charLen(lineText), startCol));
      const end = Math.max(start, Math.min(charLen(lineText), endCol));
      if (start === end) return false;
      const startPos = { line: targetLine, col: start };
      const endPos = { line: targetLine, col: end };
      const result = await this.doc.edit(startPos, endPos, startPos, text, false);
      if (!isCurrent()) return false;
      this.applyResult(result, targetLine, [{ start: startPos, end: endPos, text }]);
      await this.renderAfterEdit();
      if (!isCurrent()) return false;
      this.focus();
      return true;
    }, false);
  }

  async editCsvCell(row: string, line: number, startOffset: number, endOffset: number, text: string, isCurrent: () => boolean) {
    const revision = this.contentRevision;
    return this.mutation.enqueue(async (isSameGeneration) => {
      const current = () => isSameGeneration() && revision === this.contentRevision
        && !this.readOnly && !this.busy && isCurrent();
      if (!current()) return false;
      const position = (offset: number) => {
        const prefix = row.slice(0, offset).replace(/\r\n|\r/g, "\n");
        const relative = sourcePositionAtOffset(prefix, prefix.length)!;
        return this.liveViewers.positionInDocument({ line: line + relative.line, col: relative.col });
      };
      const start = position(startOffset);
      const end = position(endOffset);
      const expected = row.replace(/\r\n|\r/g, "\n");
      if (await this.lineCache.textInRange(position(0), position(row.length)) !== expected || !current()) return false;
      const result = await this.doc.edit(start, end, this.sel.caret, text, false);
      if (!isSameGeneration()) return false;
      this.applyResult(result, start.line, [{ start, end, text }]);
      await this.renderAfterEdit();
      return true;
    }, false);
  }

  setWrap(on: boolean) {
    if (this.wrap === on) return;
    this.webLinkController.hide();
    const topLine = this.wrap || this.metrics.scaleMode ? this.topLineF : this.pxToLine(this.scroll.scrollTop);
    const wasAtBottom = topLine >= this.maxTopLine();
    this.wrap = on;
    this.wrapIntraLinePx = 0;
    this.sel.clearGoal();
    this.resetWrapHeights();
    this.scroll.classList.toggle("wrap", on);
    this.scroll.parentElement!.classList.toggle("hscroll-hidden", on);
    this.host.classList.toggle("wrap", on);
    this.hScroll.hidden = on;
    this.scroll.scrollLeft = 0;
    this.hScroll.scrollLeft = 0;
    this.maxWidth = 0;
    this.updateMetrics();
    this.setTopLine(wasAtBottom ? this.maxTopLine() : topLine);
    this.render();
  }

  setFont(fontFamily: string, fontSize: number, changed: "family" | "size" | "both" = "both") {
    this.webLinkController.hide();
    const topLine = this.wrap || this.metrics.scaleMode ? this.topLineF : this.pxToLine(this.scroll.scrollTop);
    const wasAtBottom = topLine >= this.maxTopLine();
    this.fontFamily = fontFamily;
    this.fontSize = clampFontSize(fontSize);
    this.metrics.lineHeight = this.fontSize + this.lineHeightExtra;
    this.scroll.parentElement!.style.setProperty("--ve-font-family", this.fontFamily);
    this.scroll.parentElement!.style.setProperty("--ve-font", `${this.fontSize}px`);
    this.scroll.parentElement!.style.setProperty("--line-h", `${this.metrics.lineHeight}px`);
    if (this.wrap) this.wrapIntraLinePx = 0;
    this.resetWrapHeights();
    this.maxWidth = 0;
    this.updateMetrics();
    this.setTopLine(wasAtBottom ? this.maxTopLine() : topLine);
    this.render();
    this.onFontChange(this.fontFamily, this.fontSize, changed);
  }

  setTabSize(size: number) {
    this.webLinkController.hide();
    this.tabSize = Math.max(1, Math.min(16, size));
    this.scroll.parentElement!.style.setProperty("--ve-tab-size", String(this.tabSize));
    this.maxWidth = 0;
    this.resetWrapHeights();
    this.updateMetrics();
    this.render();
  }

  // 行数/行高の変更を metrics へ反映し、スクロール範囲をDOMへ書き戻す。
  private updateMetrics() {
    this.metrics.lineCount = this.lineCount;
    this.metrics.wrap = this.wrap;
    const height = this.wrap
      ? Math.min(this.wrapHeights.totalHeight(), MAX_SAFE_HEIGHT)
      : this.metrics.scrollHeight;
    this.inner.style.height = `${Math.max(height, 1)}px`;
  }

  private resetWrapHeights() {
    this.wrapHeights.reset(this.lineCount, this.metrics.lineHeight);
    this.wrapMeasureWidth = this.scroll?.getBoundingClientRect().width ?? -1;
  }

  private maxTopLine(): number {
    return this.metrics.maxTopLine();
  }

  private lineToPx(line: number): number {
    return this.metrics.lineToPx(line);
  }

  private pxToLine(px: number): number {
    return this.metrics.pxToLine(px);
  }

  // topLineF (権威値) を line に設定し、scrollTop へも反映する。
  // scrollTop 側は1億行超級の文書では1行 <1デバイスpx になり、ブラウザが
  // 書き込み値を丸めてしまうことがあるが、実際に何行目を描画するかは
  // render() が topLineF を直接見るため、scrollTop が丸められても表示は壊れない
  // (scrollTop はネイティブスクロールバーのつまみ位置を近似するためだけに使う)。
  private setTopLine(line: number) {
    this.webLinkController.hide();
    this.topLineF = Math.max(0, Math.min(this.maxTopLine(), line));
    if (this.wrap) this.wrapIntraLinePx = 0;
    this.scroll.scrollTop = this.wrap
      ? this.wrapAnchorToPx(this.topLineF, 0)
      : this.lineToPx(this.topLineF);
  }

  private centerLine(line: number) {
    const viewportHeight = this.scroll.clientHeight;
    if (viewportHeight <= 0) {
      this.pendingCenterLine = line;
      return;
    }
    this.pendingCenterLine = null;
    if (this.wrap) {
      const targetHeight = this.wrappedLineHeight(line);
      const maxOffset = Math.max(0, this.wrapHeights.totalHeight() - viewportHeight);
      const targetOffset = this.wrapHeights.offsetOf(line) - (viewportHeight - targetHeight) / 2;
      const offset = Math.max(0, Math.min(maxOffset, targetOffset));
      const anchor = this.wrapHeights.anchorAt(offset);
      this.setWrapAnchor(anchor.line, anchor.intraLinePx);
      return;
    }
    const visibleRows = Math.max(1, viewportHeight / this.metrics.lineHeight);
    this.setTopLine(line - (visibleRows - 1) / 2);
  }

  private centerSelection(line: number) {
    if (!this.wrap) {
      this.centerLine(line);
      return;
    }
    const viewportHeight = this.scroll.clientHeight;
    if (viewportHeight <= 0) {
      this.pendingCenterLine = line;
      return;
    }
    this.pendingCenterLine = null;
    const boxes = [...this.linesLayer.querySelectorAll<HTMLElement>(".ve-sel")];
    let top = Infinity;
    let bottom = -Infinity;
    for (const box of boxes) {
      const boxTop = Number.parseFloat(box.style.top);
      const height = Number.parseFloat(box.style.height);
      if (!Number.isFinite(boxTop) || !Number.isFinite(height)) continue;
      top = Math.min(top, boxTop);
      bottom = Math.max(bottom, boxTop + height);
    }
    if (!Number.isFinite(top) || !Number.isFinite(bottom)) {
      this.centerLine(line);
      return;
    }
    const selectionCenter = (top + bottom) / 2;
    this.scrollWrapBy(selectionCenter - (this.viewTop + viewportHeight / 2));
  }

  private selectAndCenter(start: Pos, end: Pos, updateReplacementSelection = true) {
    this.nextPreviewScrollMode = "center";
    this.sel.anchor = start;
    this.moveTo(end, true, false, false, updateReplacementSelection);
    // moveTo() の描画後に横方向の可視性を確定し、行高を反映した中央配置を
    // 最後に行う。フォルダ検索と本文検索の結果を同じ規則へ通す。
    this.ensureVisible();
    if (this.wrap) this.render();
    this.centerSelection(start.line);
    this.render();
  }

  private setWrapAnchor(line: number, intraLinePx: number) {
    this.topLineF = Math.max(0, Math.min(this.maxTopLine(), Math.floor(line)));
    this.wrapIntraLinePx = Math.max(
      0,
      Math.min(
        intraLinePx,
        Math.max(this.wrapHeights.heightAt(this.topLineF), this.wrappedLineHeight(this.topLineF)),
      ),
    );
    this.scroll.scrollTop = this.wrapAnchorToPx(this.topLineF, this.wrapIntraLinePx);
  }

  private wrapAnchorToPx(line: number, intraLinePx: number): number {
    const virtualMax = Math.max(0, this.wrapHeights.totalHeight() - this.scroll.clientHeight);
    const nativeMax = Math.max(0, this.scroll.scrollHeight - this.scroll.clientHeight);
    if (!virtualMax || !nativeMax) return 0;
    return Math.min(1, this.wrapHeights.offsetOf(line, intraLinePx) / virtualMax) * nativeMax;
  }

  private wrapAnchorFromPx(px: number): { line: number; intraLinePx: number } {
    const virtualMax = Math.max(0, this.wrapHeights.totalHeight() - this.scroll.clientHeight);
    const nativeMax = Math.max(0, this.scroll.scrollHeight - this.scroll.clientHeight);
    const offset = nativeMax ? Math.min(1, Math.max(0, px / nativeMax)) * virtualMax : 0;
    return this.wrapHeights.anchorAt(offset);
  }

  private wrappedLineHeight(line: number): number {
    const elem = this.lineElem(line);
    return elem ? Math.max(this.metrics.lineHeight, elem.getBoundingClientRect().height) : this.metrics.lineHeight;
  }

  private scrollWrapBy(deltaPx: number) {
    this.webLinkController.hide();
    let line = Math.round(this.topLineF);
    let intra = this.wrapIntraLinePx + deltaPx;
    while (intra >= this.wrappedLineHeight(line) && line < this.lineCount - 1) {
      intra -= this.wrappedLineHeight(line);
      line++;
    }
    while (intra < 0 && line > 0) {
      line--;
      intra += this.wrappedLineHeight(line);
    }
    if (line === 0) intra = Math.max(0, intra);
    if (line === this.lineCount - 1) {
      intra = Math.min(intra, Math.max(0, this.wrappedLineHeight(line) - this.scroll.clientHeight));
    }
    this.setWrapAnchor(line, intra);
  }

  // 行 i の描画用 top (px)。scaleMode では viewTopLine を viewTop に固定し、
  // 可視域内は常に行高の間隔で並べる (行密度が px 密度を上回っても崩れない)。
  private rowTop(i: number): number {
    if (this.wrap) return this.localRowTops.get(i) ?? this.viewTop;
    return this.metrics.scaleMode ? this.viewTop + (i - this.viewTopLine) * this.metrics.lineHeight : i * this.metrics.lineHeight;
  }

  // ---- 行キャッシュ ----
  // ---- 描画 ----
  private schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  private hasUsableViewport(): boolean {
    return this.scroll.clientWidth > 0 && this.scroll.clientHeight > 0;
  }

  private syncFindLayout() {
    this.host.classList.toggle(
      "ve-find-wrap",
      this.host.clientWidth > 0 && this.host.clientWidth <= VirtualEditor.FIND_WRAP_MAX_WIDTH,
    );
  }

  private onScroll() {
    this.webLinkController.hide();
    if (this.wrap && this.scrollbarDragging) {
      const anchor = this.wrapAnchorFromPx(this.scroll.scrollTop);
      this.topLineF = anchor.line;
      this.wrapIntraLinePx = anchor.intraLinePx;
    } else if (!this.wrap && (!this.metrics.scaleMode || this.scrollbarDragging)) {
      this.topLineF = this.pxToLine(this.scroll.scrollTop);
    }
    if (document.activeElement === this.input) this.placeCaret();
    this.schedule();
  }

  private render() {
    if (!this.hasUsableViewport()) return;
    const top = this.scroll.scrollTop;
    const h = this.scroll.clientHeight;
    const topLine = Math.round(this.topLineF);
    this.viewTop = top;
    this.viewTopLine = topLine;
    const visibleRows = Math.ceil(h / this.metrics.lineHeight) + 1;
    const first = Math.max(0, topLine - (this.wrap ? visibleRows : 0) - OVERSCAN);
    // 1論理行の最小高はlineHeight→この件数なら折り返し量に関係なく
    // viewportとoverscanを必ず埋められる。
    const last = Math.min(this.lineCount, topLine + visibleRows + OVERSCAN);
    this.requestFindHighlights(first, last);

    // 未取得チャンクを要求 (未インデックス領域への無駄な IPC フェッチを防止)
    let needFetch = false;
    for (let c = LineCache.chunkOf(first); c <= LineCache.chunkOf(last - 1); c++) {
      if (!this.indexComplete && c * LineCache.CHUNK >= this.indexedLineCount) continue;
      if (!this.lineCache.has(c)) {
        needFetch = true;
        void this.lineCache.fetch(c)
          .then(() => this.schedule())
          .catch((error) => this.reportActionError("表示用の行を読み込めませんでした", error));
      }
    }

    // 行 + ガター
    // 行番号から行を選択すると、改行込みで選択するため
    // caret は選択末尾の「次の行の先頭」に置かれる (行1をクリック→caretは行2)。
    // それをそのまま「現在行」として使うと、クリックした行の1つ下が光って見える
    // ため、この形の行選択中は1つ前の行(実際に選択されている行)を現在行として扱う。
    const wholeLineSelectEnd =
      this.sel.anchor.col === 0 && this.sel.caret.col === 0 && this.sel.caret.line > this.sel.anchor.line;
    const curLine = wholeLineSelectEnd ? this.sel.caret.line - 1 : this.sel.caret.line;
    const caretLines = new Set([curLine, ...this.sel.secondary.map((caret) => caret.line)]);
    const selectedLines = this.sel.blockBounds() ?? selectedLineRange(this.sel.anchor, this.sel.caret);
    this.renderVisibleLines(first, last);
    this.layoutVisibleLines(first, last, topLine, top);

    this.renderGutter(first, last, top, selectedLines, caretLines, this.liveViewers.previewRange());

    // 新しい可視行DOMを基準にRangeを測定する。旧DOMを測るとスクロール後に欠落する。
    const decorationFrag = document.createDocumentFragment();
    this.appendSelection(decorationFrag, first, last);
    this.appendFindHighlights(decorationFrag, first, last);
    this.linesLayer.prepend(decorationFrag);

    // 横スクロール用に inner 幅を可視行の最大幅へ更新
    this.updateWidth();
    if (!needFetch) this.updateGutterWidth();
    this.syncImeAnchor();
    this.webLinkController.syncAfterRender();
  }

  setPrivacyMode(on: boolean) {
    if (this.privacyMode === on) return;
    this.privacyMode = on;
    if (on) this.webLinkController.hide();
    this.render();
  }

  setPrivacyMaskOptions(options: PrivacyMaskOptions) {
    this.privacyMaskOptions = {
      ...options,
      randomSeed: options.randomSeed ?? this.privacyRandomSeed,
    };
    if (this.privacyMode) this.render();
  }

  private privacyMaskContext(): PrivacyMaskContext {
    const block = this.sel.blockBounds();
    const selection = !block && this.sel.hasSel()
      ? (() => {
          const [start, end] = this.sel.norm();
          return { start, end };
        })()
      : null;
    return {
      carets: [this.sel.caret, ...this.sel.secondary],
      selection,
      block,
    };
  }

  private displayLineText(lineIndex: number, fallback = ""): string {
    const raw = this.lineCache.peek(lineIndex);
    if (raw === undefined) return fallback;
    return this.privacyMode
      ? maskLineForPrivacy(raw, lineIndex, this.privacyMaskContext(), this.privacyMaskOptions)
      : raw;
  }

  private renderVisibleLines(first: number, last: number) {
    const current = [...this.linesLayer.querySelectorAll<HTMLElement>(":scope > .ve-line")];
    const canReuse = current.length === last - first
      && current.every((line, index) => line.dataset.line === String(first + index));
    if (canReuse) {
      this.linesLayer.querySelectorAll(":scope > .ve-sel, :scope > .ve-find-hit")
        .forEach((decoration) => decoration.remove());
      current.forEach((line, index) => {
        const text = this.displayLineText(first + index, "…");
        if (line.textContent !== text) line.textContent = text;
      });
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) {
      const line = el("div", "ve-line");
      line.dataset.line = String(i);
      line.textContent = this.displayLineText(i, "…");
      frag.appendChild(line);
    }
    this.linesLayer.replaceChildren(frag);
  }

  private renderGutter(
    first: number,
    last: number,
    top: number,
    selectedLines: { first: number; last: number } | null,
    caretLines: Set<number>,
    previewRange: { start: Pos; end: Pos } | null,
  ) {
    let rows = [...this.gutter.querySelectorAll<HTMLElement>(":scope > .ve-gnum")];
    const canReuse = rows.length === last - first
      && rows.every((row, index) => row.dataset.line === String(first + index));
    if (!canReuse) {
      const frag = document.createDocumentFragment();
      for (let i = first; i < last; i++) {
        const row = el("div", "ve-gnum");
        row.dataset.line = String(i);
        const previewMark = el("span", "ve-preview-mark");
        previewMark.textContent = "P";
        previewMark.setAttribute("aria-hidden", "true");
        row.appendChild(previewMark);
        const groups = lineNumberGroups(i + 1);
        row.append(document.createTextNode(groups[0]));
        for (const group of groups.slice(1)) {
          const separator = el("span", "ve-gnum-separator");
          separator.textContent = group;
          row.appendChild(separator);
        }
        frag.appendChild(row);
      }
      this.gutter.replaceChildren(frag);
      rows = [...this.gutter.querySelectorAll<HTMLElement>(":scope > .ve-gnum")];
    }
    rows.forEach((row, index) => {
      const line = first + index;
      const previewMark = row.querySelector<HTMLElement>(".ve-preview-mark");
      if (previewMark) previewMark.hidden = !isPreviewLine(line, previewRange);
      row.style.top = `${this.rowTop(line) - top}px`;
      row.classList.toggle(
        "selected-line",
        selectedLines !== null && line >= selectedLines.first && line <= selectedLines.last,
      );
      row.classList.toggle("caret-line", caretLines.has(line));
    });
  }

  private layoutVisibleLines(first: number, last: number, topLine: number, viewTop: number) {
    this.localRowTops.clear();
    if (!this.wrap) {
      for (let i = first; i < last; i++) {
        const line = this.lineElem(i);
        if (line) line.style.top = `${this.rowTop(i)}px`;
      }
      return;
    }

    // topLineだけをviewportへ固定し、前後は今回生成したDOMの実測高だけで並べる。
    // 可視外の折り返し数や文書先頭からの累積値は保持しない。
    let heightsChanged = false;
    let y = viewTop - this.wrapIntraLinePx;
    for (let i = topLine; i < last; i++) {
      const line = this.lineElem(i);
      if (!line) continue;
      this.applyWrapIndent(line, this.lineCache.peek(i) ?? "");
      this.localRowTops.set(i, y);
      line.style.top = `${y}px`;
      const height = Math.max(this.metrics.lineHeight, line.getBoundingClientRect().height);
      if (!this.scrollbarDragging) {
        heightsChanged = this.wrapHeights.set(i, height) || heightsChanged;
      }
      y += height;
    }
    y = viewTop - this.wrapIntraLinePx;
    for (let i = topLine - 1; i >= first; i--) {
      const line = this.lineElem(i);
      if (!line) continue;
      this.applyWrapIndent(line, this.lineCache.peek(i) ?? "");
      const height = Math.max(this.metrics.lineHeight, line.getBoundingClientRect().height);
      if (!this.scrollbarDragging) {
        heightsChanged = this.wrapHeights.set(i, height) || heightsChanged;
      }
      y -= height;
      this.localRowTops.set(i, y);
      line.style.top = `${y}px`;
    }
    if (heightsChanged) {
      this.updateMetrics();
      this.scroll.scrollTop = this.wrapAnchorToPx(this.topLineF, this.wrapIntraLinePx);
      this.schedule();
    }
  }

  private applyWrapIndent(line: HTMLElement, text: string) {
    const leading = /^[ \t]+/.exec(text)?.[0];
    if (!leading || leading.length === text.length) {
      line.style.setProperty("--ve-wrap-indent", "0px");
      return;
    }
    if (this.wrapIndentContext === undefined) {
      this.wrapIndentContext = document.createElement("canvas").getContext("2d");
    }
    const context = this.wrapIndentContext;
    if (!context) {
      line.style.setProperty("--ve-wrap-indent", "0px");
      return;
    }
    context.font = `${this.fontSize}px ${this.fontFamily}`;
    const spaceWidth = context.measureText(" ").width;
    if (!(spaceWidth > 0)) {
      line.style.setProperty("--ve-wrap-indent", "0px");
      return;
    }
    let width = 0;
    for (const char of leading) {
      if (char === "\t") {
        const tabWidth = spaceWidth * this.tabSize;
        width += tabWidth - (width % tabWidth);
      } else {
        width += spaceWidth;
      }
    }
    line.style.setProperty("--ve-wrap-indent", `${Math.max(0, width)}px`);
  }

  private updateWidth() {
    if (this.wrap) {
      this.inner.style.width = "100%";
      this.hScrollSpacer.style.width = "100%";
      return;
    }
    let w = 0;
    for (const l of this.inner.querySelectorAll<HTMLElement>(".ve-line")) {
      w = Math.max(w, l.scrollWidth);
    }
    this.maxWidth = Math.max(this.maxWidth, w + 40);
    this.inner.style.width = `${this.maxWidth}px`;
    const viewportDifference = this.hScroll.clientWidth - this.scroll.clientWidth;
    this.hScrollSpacer.style.width = `${Math.max(0, this.maxWidth + viewportDifference)}px`;
  }

  private updateGutterWidth() {
    const digits = Math.max(1, String(this.lineCount).length);
    const measureKey = `${digits}:${this.fontFamily}:${this.fontSize}`;
    if (measureKey === this.lastGutterMeasureKey) return;
    const sample = this.gutter.querySelector<HTMLElement>(".ve-gnum");
    const style = getComputedStyle(sample ?? this.gutter);
    if (this.gutterMeasureContext === undefined) {
      this.gutterMeasureContext = document.createElement("canvas").getContext("2d");
    }
    const context = this.gutterMeasureContext;
    if (!context) return;
    context.font = style.font;
    const numberWidth = lineNumberWidth(this.lineCount, (digit) => context.measureText(digit).width);
    // プレビュー印の余白も常に確保し、表示の有無で本文を動かさない。
    const w = Math.max(this.gutterWidth, Math.ceil(numberWidth + 24 + 14));
    this.scroll.parentElement!.style.setProperty("--gutter-w", `${w}px`);
    this.lastGutterMeasureKey = measureKey;
  }

  // 指定行内の col(char) の x ピクセル (行左端padding基準)
  private colToX(lineEl: HTMLElement, s: string, col: number): number {
    const node = lineEl.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE) return this.paddingLeft;
    const u = charToU16(s, col);
    const r = document.createRange();
    r.setStart(node, 0);
    r.setEnd(node, Math.min(u, (node.textContent ?? "").length));
    return this.paddingLeft + r.getBoundingClientRect().width;
  }

  private lineElem(i: number): HTMLElement | null {
    return this.inner.querySelector<HTMLElement>(`.ve-line[data-line="${i}"]`);
  }

  private placeCaret() {
    const s = this.displayLineText(this.sel.caret.line);
    const lineEl = this.lineElem(this.sel.caret.line);
    const y = lineEl ? this.rowTop(this.sel.caret.line) : this.scroll.scrollTop;
    const point = lineEl && this.wrap ? this.wrapPoint(lineEl, s, this.sel.caret.col) : null;
    const caretY = point?.y ?? y;
    const outsideViewport = caretY < this.scroll.scrollTop
      || caretY + this.metrics.lineHeight > this.scroll.scrollTop + this.scroll.clientHeight;
    if (!lineEl || outsideViewport) {
      // 画面外の論理行座標へ focused textarea を置くと、巨大文書ではCSS座標上限を
      // 超えてスクロール範囲自体が変わる。入力フォーカスだけ表示領域内で維持する。
      this.caretEl.classList.remove("on");
      this.placeInputAt(this.scroll.scrollLeft + this.paddingLeft, this.scroll.scrollTop);
      this.placeSecondaryCarets();
      return;
    }
    this.caretEl.classList.toggle("on", this.shouldShowCaret());
    this.caretEl.classList.toggle("is-inactive", this.isInactiveCaret());
    const x = point?.x ?? (lineEl ? this.colToX(lineEl, s, this.sel.caret.col) : this.paddingLeft);
    this.caretEl.style.top = `${caretY}px`;
    this.caretEl.style.left = `${x}px`;
    this.placeSecondaryCarets();
    // IME 変換窓を追従させるため textarea も同座標へ
    if (this.composing && this.wrap) {
      this.placeInputAt(this.paddingLeft, caretY);
      const indent = Math.max(0, x - this.paddingLeft);
      this.input.style.textIndent = `${indent}px`;
      this.input.style.setProperty("--ime-indent", `${indent}px`);
    } else {
      this.placeInputAt(x, caretY);
      this.input.style.removeProperty("text-indent");
      this.input.style.removeProperty("--ime-indent");
    }
  }

  private placeDragCaret() {
    if (!this.dragCaret) {
      this.dragCaretEl.classList.remove("on");
      return;
    }
    const line = this.lineElem(this.dragCaret.line);
    if (!line) {
      this.dragCaretEl.classList.remove("on");
      return;
    }
    const text = this.displayLineText(this.dragCaret.line);
    const point = this.wrap ? this.wrapPoint(line, text, this.dragCaret.col) : null;
    this.dragCaretEl.style.top = `${point?.y ?? this.rowTop(this.dragCaret.line)}px`;
    this.dragCaretEl.style.left = `${point?.x ?? this.colToX(line, text, this.dragCaret.col)}px`;
    this.dragCaretEl.classList.add("on");
  }

  private showDragCaret(pos: Pos) {
    this.dragCaret = { ...pos };
    this.placeCaret();
    this.placeDragCaret();
  }

  private clearDragCaret() {
    this.dragCaret = null;
    this.dragCaretEl.classList.remove("on");
    this.syncCaretVisibility();
  }

  private placeInputAt(contentX: number, contentY: number) {
    const viewportX = contentX - this.scroll.scrollLeft;
    const viewportY = contentY - this.scroll.scrollTop;
    const { x, y } = clampImeAnchor(
      viewportX,
      viewportY,
      this.scroll.clientWidth,
      this.scroll.clientHeight,
      this.paddingLeft,
      this.metrics.lineHeight,
    );
    this.input.style.left = `${this.scroll.offsetLeft + x}px`;
    this.input.style.top = `${this.scroll.offsetTop + y}px`;
  }

  private syncImeAnchor() {
    this.placeCaret();
    this.placeDragCaret();
    if (this.composing) this.imeController.resizeInput();
    this.keepImeAnchorInsideViewport();
    // WebView2がnative IMEへ渡すcaret矩形を、現在のlayoutで確定させる。
    void this.input.getBoundingClientRect();
  }

  private syncImeAnchorAfterLayout() {
    this.syncImeAnchor();
    if (this.inputPositionRaf) return;
    this.inputPositionRaf = requestAnimationFrame(() => {
      this.inputPositionRaf = 0;
      this.syncImeAnchor();
    });
  }

  private keepImeAnchorInsideViewport() {
    const viewport = this.scroll.getBoundingClientRect();
    const input = this.input.getBoundingClientRect();
    if (viewport.width <= 0 || viewport.height <= 0 || input.width <= 0 || input.height <= 0) return;
    const inside = input.left >= viewport.left
      && input.top >= viewport.top
      && input.right <= viewport.right
      && input.bottom <= viewport.bottom;
    if (inside) return;
    const host = this.host.getBoundingClientRect();
    this.input.style.left = `${viewport.left - host.left + this.paddingLeft}px`;
    this.input.style.top = `${viewport.top - host.top}px`;
  }

  private wrapPoint(lineEl: HTMLElement, s: string, col: number): { x: number; y: number } | null {
    const node = lineEl.firstChild;
    if (!node) return null;
    const range = document.createRange();
    range.setStart(node, Math.min(charToU16(s, col), node.textContent?.length ?? 0));
    range.collapse(true);
    const rect = range.getClientRects()[0] ?? lineEl.getBoundingClientRect();
    const inner = this.inner.getBoundingClientRect();
    return { x: rect.left - inner.left, y: rect.top - inner.top };
  }

  private appendSelection(frag: DocumentFragment, first: number, last: number) {
    const block = this.sel.blockBounds();
    if (block) {
      for (let i = Math.max(first, block.first); i < Math.min(last, block.last + 1); i++) {
        const str = this.displayLineText(i);
        const lineEl = this.lineElem(i);
        const { start: c0, end: c1 } = blockRangeForLine(str, block);
        if (this.wrap) {
          const node = lineEl?.firstChild;
          if (!node) continue;
          const inner = this.inner.getBoundingClientRect();
          const range = document.createRange();
          range.setStart(node, charToU16(str, c0));
          range.setEnd(node, charToU16(str, c1));
          for (const rect of range.getClientRects()) {
            const box = el("div", "ve-sel");
            box.style.top = `${rect.top - inner.top}px`;
            box.style.left = `${rect.left - inner.left}px`;
            box.style.width = `${Math.max(2, rect.width)}px`;
            box.style.height = `${rect.height}px`;
            frag.insertBefore(box, frag.firstChild);
          }
        } else {
          const x0 = lineEl ? this.colToX(lineEl, str, c0) : this.paddingLeft;
          const x1 = lineEl ? this.colToX(lineEl, str, c1) : this.paddingLeft;
          const box = el("div", "ve-sel");
          box.style.top = `${this.rowTop(i)}px`;
          box.style.left = `${x0}px`;
          box.style.width = `${Math.max(2, x1 - x0)}px`;
          frag.insertBefore(box, frag.firstChild);
        }
      }
      return;
    }
    if (cmp(this.sel.anchor, this.sel.caret) === 0) return;
    const [s, e] = cmp(this.sel.anchor, this.sel.caret) < 0 ? [this.sel.anchor, this.sel.caret] : [this.sel.caret, this.sel.anchor];
    if (this.wrap) {
      const inner = this.inner.getBoundingClientRect();
      for (let i = Math.max(first, s.line); i < Math.min(last, e.line + 1); i++) {
        const str = this.displayLineText(i);
        const line = this.lineElem(i);
        const node = line?.firstChild;
        if (!node) continue;
        const c0 = i === s.line ? s.col : 0;
        const c1 = i === e.line ? e.col : charLen(str);
        const range = document.createRange();
        range.setStart(node, charToU16(str, c0));
        range.setEnd(node, charToU16(str, c1));
        for (const rect of range.getClientRects()) {
          const box = el("div", "ve-sel");
          box.style.top = `${rect.top - inner.top}px`;
          box.style.left = `${rect.left - inner.left}px`;
          box.style.width = `${Math.max(2, rect.width)}px`;
          box.style.height = `${rect.height}px`;
          frag.insertBefore(box, frag.firstChild);
        }
      }
      return;
    }
    for (let i = Math.max(first, s.line); i < Math.min(last, e.line + 1); i++) {
      const str = this.displayLineText(i);
      const lineEl = this.lineElem(i);
      const c0 = i === s.line ? s.col : 0;
      const c1 = i === e.line ? e.col : charLen(str);
      const x0 = lineEl ? this.colToX(lineEl, str, c0) : this.paddingLeft;
      let x1 = lineEl ? this.colToX(lineEl, str, c1) : this.paddingLeft;
      if (i < e.line) x1 += 6; // 行末(改行)まで選択している見た目
      const box = el("div", "ve-sel");
      box.style.top = `${this.rowTop(i)}px`;
      box.style.left = `${x0}px`;
      box.style.width = `${Math.max(2, x1 - x0)}px`;
      frag.insertBefore(box, frag.firstChild);
    }
  }

  private appendFindHighlights(frag: DocumentFragment, first: number, last: number) {
    if (this.privacyMode) return;
    const perLineCount = new Map<number, number>();
    for (const match of this.highlightController.currentMatches) {
      if (match.start.line < first || match.start.line >= last) continue;
      for (let line = match.start.line; line <= Math.min(match.end.line, last - 1); line++) {
        const str = this.lineCache.peek(line) ?? "";
        if (str.length > VirtualEditor.MAX_HIGHLIGHT_LINE_CHARS) continue;
        const drawn = perLineCount.get(line) ?? 0;
        if (drawn >= VirtualEditor.MAX_HIGHLIGHT_HITS_PER_LINE) continue;
        const lineEl = this.lineElem(line);
        if (!lineEl) continue;
        perLineCount.set(line, drawn + 1);
        const startCol = line === match.start.line ? match.start.col : 0;
        const endCol = line === match.end.line ? match.end.col : charLen(str);
        if (line > match.start.line && line === match.end.line && endCol === 0) continue;
        if (this.wrap) {
          const node = lineEl.firstChild;
          const inner = this.inner.getBoundingClientRect();
          if (node) {
            const range = document.createRange();
            range.setStart(node, charToU16(str, startCol));
            range.setEnd(node, charToU16(str, endCol));
            for (const rect of range.getClientRects()) {
              const box = el("div", "ve-find-hit");
              box.style.top = `${rect.top - inner.top}px`;
              box.style.left = `${rect.left - inner.left}px`;
              box.style.width = `${Math.max(2, rect.width)}px`;
              box.style.height = `${rect.height}px`;
              frag.insertBefore(box, frag.firstChild);
            }
          }
          if (line < match.end.line) {
            const markerRange = document.createRange();
            if (node) {
              const end = charToU16(str, endCol);
              markerRange.setStart(node, end);
              markerRange.setEnd(node, end);
            }
            const rect = node ? markerRange.getBoundingClientRect() : lineEl.getBoundingClientRect();
            const box = el("div", "ve-find-hit");
            box.style.top = `${rect.top - inner.top}px`;
            box.style.left = `${rect.left - inner.left}px`;
            box.style.width = "6px";
            box.style.height = `${rect.height || this.metrics.lineHeight}px`;
            frag.insertBefore(box, frag.firstChild);
          }
          continue;
        }
        const x0 = this.colToX(lineEl, str, startCol);
        let x1 = this.colToX(lineEl, str, endCol);
        if (line < match.end.line) x1 += 6;
        const box = el("div", "ve-find-hit");
        box.style.top = `${this.rowTop(line)}px`;
        box.style.left = `${x0}px`;
        box.style.width = `${Math.max(2, x1 - x0)}px`;
        frag.insertBefore(box, frag.firstChild);
      }
    }
  }

  setFindHighlightQuery(pat: string, matchCase: boolean, useRegex = false, wholeWord = false) {
    this.highlightController.setQuery(pat, matchCase, useRegex, wholeWord);
  }

  captureFindHighlightQuery(): SearchHighlightQuery | null {
    return this.highlightController.captureQuery();
  }

  restoreFindHighlightQuery(query: SearchHighlightQuery | null) {
    this.highlightController.restoreQuery(query);
  }

  private invalidateFindHighlights() {
    this.highlightController.invalidate();
  }

  private requestFindHighlights(first: number, last: number) {
    this.highlightController.requestRange(first, last);
  }

  private hasPanelSelection(): boolean {
    return this.findResults.showing && this.findResults.selectionCount > 0;
  }

  private canReplaceSelection(): boolean {
    return !this.readOnly && (this.hasPanelSelection() || this.replacementSelection !== null);
  }

  private syncSelectionReplaceAvailability() {
    this.findBar.setSelectionAvailable(this.canReplaceSelection());
  }

  // ---- カーソル移動 ----
  private notifyCursor(updateReplacementSelection = true) {
    const [start, end] = this.sel.norm();
    if (updateReplacementSelection) {
      this.replacementSelection = this.sel.hasSel() && !this.sel.blockBounds()
        ? { start: { ...start }, end: { ...end }, backwards: cmp(this.sel.anchor, this.sel.caret) > 0 }
        : null;
    }
    this.syncSelectionReplaceAvailability();
    const scrollMode = this.nextPreviewScrollMode ?? "nearest";
    this.nextPreviewScrollMode = null;
    if (this.previewImmediateDepth > 0 || scrollMode !== "nearest") {
      this.liveViewers.setSelection(
        { start, end },
        this.sel.caret,
        { immediate: this.previewImmediateDepth > 0, scrollMode },
      );
    } else {
      this.liveViewers.setSelection({ start, end }, this.sel.caret);
    }
    this.onCursor(this.sel.caret.line + 1, this.sel.caret.col + 1);
  }

  private moveTo(pos: Pos, extend: boolean, keepGoal = false, keepSecondary = false, updateReplacementSelection = true, reveal = true) {
    if (!keepSecondary) {
      this.sel.secondary = [];
      this.sel.block = null;
      this.sel.multiCaretX = null;
    }
    this.sel.caret = pos;
    if (!extend) this.sel.anchor = pos;
    if (!keepGoal) this.sel.clearGoal();
    if (reveal) this.ensureVisible();
    this.render();
    this.notifyCursor(updateReplacementSelection);
  }

  private syncCaretVisibility() {
    this.caretEl.classList.toggle("on", this.shouldShowCaret());
    this.caretEl.classList.toggle("is-inactive", this.isInactiveCaret());
    const showSecondary = this.isEditorFocused() && this.dragCaret === null;
    this.secondaryCaretEls.slice(0, this.sel.secondary.length).forEach((caret) => {
      caret.classList.toggle("on", showSecondary);
    });
  }

  private runCursorMove(operation: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    return this.mutation.enqueue(async (isCurrent) => {
      if (!isCurrent() || this.busy) return;
      await operation(isCurrent);
    }, undefined);
  }

  private async addCaretVert(delta: -1 | 1) {
    await this.runCursorMove(async (isCurrent) => {
      if (this.sel.hasSel()) return;
      const revision = this.contentRevision;
      const from = this.sel.caret;
      const line = Math.max(0, Math.min(this.lineCount - 1, from.line + delta));
      if (line === from.line) return;
      await this.lineCache.line(from.line);
      if (!isCurrent() || revision !== this.contentRevision
        || this.sel.hasSel() || cmp(this.sel.caret, from) !== 0) return;
      const fromLine = this.lineElem(from.line);
      if (this.sel.multiCaretX === null && fromLine) {
        this.sel.multiCaretX = this.colToX(fromLine, this.displayLineText(from.line), from.col);
      }
      const x = this.sel.multiCaretX;
      await this.lineCache.line(line);
      if (!isCurrent() || revision !== this.contentRevision
        || this.sel.hasSel() || cmp(this.sel.caret, from) !== 0) return;
      this.render();
      const targetText = this.displayLineText(line);
      const targetLine = this.lineElem(line);
      const target = {
        line,
        col: x !== null && targetLine ? this.xToCol(targetLine, targetText, x) : Math.min(from.col, charLen(targetText)),
      };
      if (this.sel.all().some((p) => cmp(p, target) === 0)) return;
      this.sel.secondary.push(from);
      this.sel.caret = target;
      this.sel.anchor = target;
      this.sel.clearGoal();
      this.ensureVisible();
      this.render();
      this.syncCaretVisibility();
      this.notifyCursor();
    });
  }

  private ensureVisible() {
    if (!this.hasUsableViewport()) {
      this.pendingRevealCaret = true;
      return;
    }
    if (this.wrap) {
      const lineEl = this.lineElem(this.sel.caret.line);
      if (!lineEl) {
        this.setTopLine(this.sel.caret.line);
        return;
      }
      const s = this.displayLineText(this.sel.caret.line);
      const point = this.wrapPoint(lineEl, s, this.sel.caret.col);
      if (!point) return;
      const top = this.viewTop;
      const bottom = top + this.scroll.clientHeight - this.metrics.lineHeight;
      if (point.y < top) this.scrollWrapBy(point.y - top);
      else if (point.y > bottom) this.scrollWrapBy(point.y - bottom);
      return;
    }
    // scrollTop はブラウザや巨大文書の比例配分で丸められるため、行番号で
    // 可視判定する。改行直後のキャレット行を座標の誤差で取りこぼさない。
    const visibleRows = Math.max(1, Math.floor(this.scroll.clientHeight / this.metrics.lineHeight));
    const topLine = this.metrics.scaleMode ? this.topLineF : this.pxToLine(this.scroll.scrollTop);
    if (this.sel.caret.line < topLine) {
      this.setTopLine(this.sel.caret.line);
    } else if (this.sel.caret.line >= topLine + visibleRows) {
      this.setTopLine(this.sel.caret.line - visibleRows + 1);
    }
    // 横方向: caret が見えるように
    const s = this.displayLineText(this.sel.caret.line);
    const lineEl = this.lineElem(this.sel.caret.line);
    if (lineEl) {
      const x = this.colToX(lineEl, s, this.sel.caret.col);
      const sl = this.scroll.scrollLeft;
      const w = this.scroll.clientWidth;
      if (x < sl + this.paddingLeft) this.setHorizontalScroll(Math.max(0, x - this.paddingLeft));
      else if (x > sl + w - 20) this.setHorizontalScroll(x - w + 20);
    }
  }

  private setHorizontalScroll(left: number) {
    this.scroll.scrollLeft = left;
    this.hScroll.scrollLeft = this.scroll.scrollLeft;
  }


  private async horiz(dir: -1 | 1, extend: boolean) {
    await this.runCursorMove(async (isCurrent) => {
      const c = this.sel.caret;
      if (!extend && cmp(this.sel.anchor, c) !== 0) {
        // 選択解除は端へ
        const [s, e] = cmp(this.sel.anchor, c) < 0 ? [this.sel.anchor, c] : [c, this.sel.anchor];
        this.moveTo(dir < 0 ? s : e, false);
        return;
      }
      if (dir < 0) {
        if (c.col > 0) this.moveTo({ line: c.line, col: c.col - 1 }, extend);
        else if (c.line > 0) {
          const len = await this.lineCache.lineLength(c.line - 1);
          if (!isCurrent()) return;
          this.moveTo({ line: c.line - 1, col: len }, extend);
        }
      } else {
        const len = await this.lineCache.lineLength(c.line);
        if (!isCurrent()) return;
        if (c.col < len) this.moveTo({ line: c.line, col: c.col + 1 }, extend);
        else if (c.line + 1 < this.lineCount) this.moveTo({ line: c.line + 1, col: 0 }, extend);
      }
    });
  }

  private async wordMove(dir: -1 | 1, extend: boolean) {
    await this.runCursorMove(async (isCurrent) => {
      const c = this.sel.caret;
      const s = await this.lineCache.line(c.line);
      if (!isCurrent()) return;
      const chars = [...s];
      if (dir < 0) {
        if (c.col === 0) {
          if (c.line > 0) {
            const len = await this.lineCache.lineLength(c.line - 1);
            if (!isCurrent()) return;
            this.moveTo({ line: c.line - 1, col: len }, extend);
          }
          return;
        }
        let i = c.col - 1;
        while (i > 0 && charClass(chars[i]) === 0) i--; // 空白スキップ
        const cls = charClass(chars[i]);
        while (i > 0 && charClass(chars[i - 1]) === cls) i--;
        this.moveTo({ line: c.line, col: i }, extend);
      } else {
        if (c.col >= chars.length) {
          if (c.line + 1 < this.lineCount) this.moveTo({ line: c.line + 1, col: 0 }, extend);
          return;
        }
        let i = c.col;
        const cls = charClass(chars[i]);
        while (i < chars.length && charClass(chars[i]) === cls) i++;
        while (i < chars.length && charClass(chars[i]) === 0) i++; // 続く空白
        this.moveTo({ line: c.line, col: i }, extend);
      }
    });
  }

  private async ensureLineRendered(line: number, isCurrent: () => boolean): Promise<HTMLElement | null> {
    await this.lineCache.line(line);
    if (!isCurrent() || !this.hasUsableViewport()) return null;
    let lineEl = this.lineElem(line);
    if (!lineEl) {
      if (line === this.sel.caret.line) this.ensureVisible();
      else this.setTopLine(line);
      this.render();
      lineEl = this.lineElem(line);
      if (!lineEl) {
        this.setTopLine(line);
        this.render();
        lineEl = this.lineElem(line);
      }
    } else if (lineEl.textContent !== this.displayLineText(line)) {
      this.render();
      lineEl = this.lineElem(line);
    }
    return lineEl;
  }

  private visualRowTops(lineEl: HTMLElement, line: number): { tops: number[]; hasClientRects: boolean } {
    const node = lineEl.firstChild;
    if (!node || !node.textContent?.length) {
      return { tops: [this.rowTop(line)], hasClientRects: false };
    }
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, node.textContent.length);
    const inner = this.inner.getBoundingClientRect();
    const tops = groupVisualRowTops(range.getClientRects(), inner.top, this.metrics.lineHeight);
    if (tops.length === 0) return { tops: [this.rowTop(line)], hasClientRects: false };
    return { tops, hasClientRects: true };
  }

  private findWrapRowRange(
    lineEl: HTMLElement,
    s: string,
    rowTops: number[],
    targetRow: number,
  ): { start: number; end: number } {
    const len = charLen(s);
    const rowOf = (col: number): number => {
      const pt = this.wrapPoint(lineEl, s, col);
      return pt ? closestRowIndex(pt.y, rowTops) : 0;
    };
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rowOf(mid) < targetRow) lo = mid + 1;
      else hi = mid;
    }
    const rowStart = lo;
    if (rowOf(rowStart) !== targetRow) {
      const clamped = Math.min(rowStart, len);
      return { start: clamped, end: clamped };
    }
    lo = rowStart;
    hi = len;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (rowOf(mid) <= targetRow) lo = mid;
      else hi = mid - 1;
    }
    return { start: rowStart, end: lo };
  }

  private xToColInWrapRow(
    lineEl: HTMLElement,
    s: string,
    rowStart: number,
    rowEnd: number,
    targetX: number,
  ): number {
    let lo = rowStart;
    let hi = rowEnd;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const pt = this.wrapPoint(lineEl, s, mid);
      if (pt && pt.x <= targetX) lo = mid;
      else hi = mid - 1;
    }
    if (lo >= rowEnd) return rowEnd;
    const p0 = this.wrapPoint(lineEl, s, lo);
    const p1 = this.wrapPoint(lineEl, s, lo + 1);
    if (!p0 || !p1) return lo;
    return targetX - p0.x <= p1.x - targetX ? lo : lo + 1;
  }

  private vert(delta: number, extend: boolean): Promise<void> {
    if (delta === 0) return Promise.resolve();
    return this.runCursorMove(async (isCurrent) => {
      const collapsingSelection = !extend && this.sel.hasSel();
      const [selStart, selEnd] = collapsingSelection ? this.sel.norm() : [this.sel.caret, this.sel.caret];
      const origin = collapsingSelection ? (delta < 0 ? selStart : selEnd) : this.sel.caret;
      if (collapsingSelection) this.sel.clearGoal();

      if (!this.hasUsableViewport()) {
        await this.vertLogicalFallback(origin, delta, extend, collapsingSelection, isCurrent);
        return;
      }

      if (this.wrap) {
        await this.vertWrapped(origin, delta, extend, collapsingSelection, isCurrent);
        return;
      }

      const targetLine = Math.max(0, Math.min(this.lineCount - 1, origin.line + delta));
      if (targetLine === origin.line) {
        if (collapsingSelection) this.moveTo(origin, false);
        else if (!this.lineElem(origin.line)) { this.ensureVisible(); this.render(); }
        return;
      }

      if (this.sel.goalX === null && this.sel.goalCol === null) {
        this.sel.goalCol = origin.col;
        const originEl = await this.ensureLineRendered(origin.line, isCurrent);
        if (!isCurrent()) return;
        if (originEl && this.hasUsableViewport()) {
          const measuredX = this.colToX(originEl, this.displayLineText(origin.line), origin.col) - this.paddingLeft;
          if (origin.col === 0 || measuredX > 0) this.sel.goalX = measuredX;
        }
      }

      const targetRaw = await this.lineCache.line(targetLine);
      if (!isCurrent()) return;
      if (!this.hasUsableViewport()) {
        this.moveTo({ line: targetLine, col: Math.min(this.sel.goalCol ?? origin.col, charLen(targetRaw)) }, extend, true);
        return;
      }
      const targetEl = await this.ensureLineRendered(targetLine, isCurrent);
      if (!isCurrent()) return;
      const targetText = this.displayLineText(targetLine, targetRaw);
      const col = this.sel.goalX !== null && targetEl && this.hasUsableViewport()
        ? this.xToCol(targetEl, targetText, this.paddingLeft + this.sel.goalX)
        : Math.min(this.sel.goalCol ?? origin.col, charLen(targetRaw));
      this.moveTo({ line: targetLine, col }, extend, true);
    });
  }

  private async vertLogicalFallback(
    origin: Pos,
    delta: number,
    extend: boolean,
    collapsingSelection: boolean,
    isCurrent: () => boolean,
  ): Promise<void> {
    const targetLine = Math.max(0, Math.min(this.lineCount - 1, origin.line + delta));
    if (targetLine === origin.line) {
      if (collapsingSelection) this.moveTo(origin, false);
      return;
    }
    if (this.sel.goalCol === null) this.sel.goalCol = origin.col;
    const targetText = await this.lineCache.line(targetLine);
    if (!isCurrent()) return;
    this.moveTo({ line: targetLine, col: Math.min(this.sel.goalCol, charLen(targetText)) }, extend, true);
  }

  private async vertWrapped(
    origin: Pos,
    delta: number,
    extend: boolean,
    collapsingSelection: boolean,
    isCurrent: () => boolean,
  ): Promise<void> {
    const originEl = await this.ensureLineRendered(origin.line, isCurrent);
    if (!isCurrent()) return;
    if (!this.hasUsableViewport() || !originEl) {
      await this.vertLogicalFallback(origin, delta, extend, collapsingSelection, isCurrent);
      return;
    }

    const originText = this.displayLineText(origin.line);
    const originRows = this.visualRowTops(originEl, origin.line);
    const originPt = originRows.hasClientRects ? this.wrapPoint(originEl, originText, origin.col) : null;
    let rowIndex = originPt ? closestRowIndex(originPt.y, originRows.tops) : 0;

    if ((delta < 0 && origin.line === 0 && rowIndex === 0)
      || (delta > 0 && origin.line === this.lineCount - 1 && rowIndex === originRows.tops.length - 1)) {
      if (collapsingSelection) this.moveTo(origin, false);
      return;
    }

    if (this.sel.goalX === null && this.sel.goalCol === null) {
      this.sel.goalCol = origin.col;
      this.sel.goalX = originPt
        ? originPt.x - this.paddingLeft
        : this.colToX(originEl, originText, origin.col) - this.paddingLeft;
    }

    let line = origin.line;
    let lineEl: HTMLElement = originEl;
    let lineText = originText;
    let lineRows = originRows;
    let remaining = Math.abs(delta);
    const dir: -1 | 1 = delta < 0 ? -1 : 1;

    while (remaining > 0) {
      if (dir < 0) {
        if (remaining <= rowIndex) {
          rowIndex -= remaining;
          remaining = 0;
        } else if (line === 0) {
          rowIndex = 0;
          remaining = 0;
        } else {
          remaining -= rowIndex + 1;
          line -= 1;
          const nextEl = await this.ensureLineRendered(line, isCurrent);
          if (!isCurrent()) return;
          if (!this.hasUsableViewport() || !nextEl) {
            const fallbackText = await this.lineCache.line(line);
            if (!isCurrent()) return;
            this.moveTo({ line, col: Math.min(this.sel.goalCol ?? origin.col, charLen(fallbackText)) }, extend, true);
            return;
          }
          lineEl = nextEl;
          lineText = this.displayLineText(line);
          lineRows = this.visualRowTops(lineEl, line);
          rowIndex = lineRows.tops.length - 1;
        }
      } else {
        const rowsBelow = lineRows.tops.length - 1 - rowIndex;
        if (remaining <= rowsBelow) {
          rowIndex += remaining;
          remaining = 0;
        } else if (line === this.lineCount - 1) {
          rowIndex = lineRows.tops.length - 1;
          remaining = 0;
        } else {
          remaining -= rowsBelow + 1;
          line += 1;
          const nextEl = await this.ensureLineRendered(line, isCurrent);
          if (!isCurrent()) return;
          if (!this.hasUsableViewport() || !nextEl) {
            const fallbackText = await this.lineCache.line(line);
            if (!isCurrent()) return;
            this.moveTo({ line, col: Math.min(this.sel.goalCol ?? origin.col, charLen(fallbackText)) }, extend, true);
            return;
          }
          lineEl = nextEl;
          lineText = this.displayLineText(line);
          lineRows = this.visualRowTops(lineEl, line);
          rowIndex = 0;
        }
      }
    }

    let col: number;
    if (charLen(lineText) === 0) {
      col = 0;
    } else if (this.sel.goalX === null && this.sel.goalCol !== null) {
      if (lineRows.hasClientRects) {
        const { start, end } = this.findWrapRowRange(lineEl, lineText, lineRows.tops, rowIndex);
        col = Math.max(start, Math.min(this.sel.goalCol, end));
      } else {
        col = Math.min(this.sel.goalCol, charLen(lineText));
      }
    } else if (lineRows.hasClientRects) {
      const { start, end } = this.findWrapRowRange(lineEl, lineText, lineRows.tops, rowIndex);
      col = this.xToColInWrapRow(lineEl, lineText, start, end, this.paddingLeft + (this.sel.goalX ?? 0));
    } else {
      col = this.xToCol(lineEl, lineText, this.paddingLeft + (this.sel.goalX ?? 0));
    }
    this.moveTo({ line, col }, extend, true);
  }

  // xピクセル -> col(char)。caretRangeFromPoint はpadding付近の境界で行の
  // テキストノードでなく親要素にヒットすることがあり、その場合 col が行末に
  // 化けて誤ったジャンプを起こす(長い行の先頭付近をドラッグすると全選択に
  // 化けて画面が末尾まで飛ぶ不具合の原因だった)。colToX(単調増加)の逆写像を
  // 2分探索で求めることで、ヒットテストに頼らず正確な col を得る。
  private xToCol(lineEl: HTMLElement, s: string, x: number): number {
    const len = charLen(s);
    if (len === 0 || x <= this.paddingLeft) return 0;
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.colToX(lineEl, s, mid) <= x) lo = mid;
      else hi = mid - 1;
    }
    if (lo >= len) return len;
    const x0 = this.colToX(lineEl, s, lo);
    const x1 = this.colToX(lineEl, s, lo + 1);
    return x - x0 <= x1 - x ? lo : lo + 1;
  }

  private pageRows(): number {
    return Math.max(1, Math.floor(this.scroll.clientHeight / this.metrics.lineHeight) - 1);
  }

  private async home(extend: boolean) {
    await this.runCursorMove(async () => {
      this.moveTo({ line: this.sel.caret.line, col: 0 }, extend);
    });
  }
  private async end(extend: boolean) {
    await this.runCursorMove(async (isCurrent) => {
      const line = this.sel.caret.line;
      const len = await this.lineCache.lineLength(line);
      if (!isCurrent()) return;
      this.moveTo({ line, col: len }, extend);
    });
  }

  // ---- 選択 ----
  private async blockText(generation: number, revision: number): Promise<string | null> {
    const block = this.sel.blockBounds();
    if (!block) return "";
    const parts: string[] = [];
    for (let line = block.first; line <= block.last; line += 1) {
      const value = await this.lineCache.line(line);
      if (generation !== this.documentGeneration || revision !== this.contentRevision) return null;
      const range = blockRangeForLine(value, block);
      parts.push([...value].slice(range.start, range.end).join(""));
    }
    return parts.join("\n");
  }

  private selectionText(): string {
    if (!this.sel.hasSel() || this.sel.blockBounds()) return "";
    const [s, e] = this.sel.norm();
    if (s.line === e.line) {
      const str = this.lineCache.peek(s.line) ?? "";
      return [...str].slice(s.col, e.col).join("");
    }
    return ""; // 複数行はプレースホルダ用途のみ (検索欄初期値)
  }

  private async selectAll() {
    if (!this.indexComplete) {
      this.pendingSelectAll = true;
      return;
    }
    await this.runCursorMove(async (isCurrent) => {
      const last = this.lineCount - 1;
      const len = await this.lineCache.lineLength(last);
      if (!isCurrent()) return;
      this.sel.anchor = { line: 0, col: 0 };
      this.moveTo({ line: last, col: len }, true, false, false, true, false);
    });
  }

  // ---- 編集 (backend へ委譲・順序保証) ----
  private applyResult(r: api.EditResult, fromLine: number, edits: api.EditManyItem[] = []) {
    this.webLinkController.invalidate();
    this.contentRevision += 1;
    const usableViewport = this.hasUsableViewport();
    const oldScrollTop = this.scroll.scrollTop;
    const oldTopLine = this.wrap || this.metrics.scaleMode ? this.topLineF : this.pxToLine(oldScrollTop);
    const oldIntraLinePx = this.wrapIntraLinePx;
    const oldMaxScroll = Math.max(0, this.metrics.scrollHeight - this.scroll.clientHeight);
    const wasAtBottom = usableViewport && (this.wrap || this.metrics.scaleMode
      ? oldTopLine >= this.maxTopLine()
      : oldScrollTop >= oldMaxScroll);
    const oldLineCount = this.lineCount;
    this.lineCount = Math.max(1, r.line_count);
    this.resetWrapHeights();
    this.updateMetrics();
    if (!usableViewport) {
      this.topLineF = Math.min(oldTopLine, Math.max(0, this.lineCount - 1));
      this.pendingRevealCaret = true;
    } else {
      // 行数変更前後の座標系を混在させない。末尾表示中は新しい末尾へ追従し、
      // それ以外は同じ先頭行を維持する。
      const nextTopLine = wasAtBottom ? this.maxTopLine() : oldTopLine;
      if (this.wrap) this.setWrapAnchor(nextTopLine, nextTopLine === oldTopLine ? oldIntraLinePx : 0);
      else if (this.metrics.scaleMode || wasAtBottom) this.setTopLine(nextTopLine);
      else {
        // 通常モードでは行途中のスクロール位置を編集前のまま保持する。
        this.scroll.scrollTop = Math.min(oldScrollTop, Math.max(0, this.metrics.scrollHeight - this.scroll.clientHeight));
        this.topLineF = this.pxToLine(this.scroll.scrollTop);
      }
    }
    const cached = oldLineCount === this.lineCount
      && edits.length === 1
      && this.lineCache.applySingleLineEdit(edits[0].start, edits[0].end, edits[0].text);
    if (!cached) this.lineCache.invalidateFrom(fromLine);
    this.findGen++;
    this.lastFindMatch = null;
    this.invalidateFindHighlights();
    this.findResults.refresh(this.findBar.query);
    this.liveViewers.applyEdits(edits);
    this.sel.caret = r.caret;
    this.sel.anchor = r.caret;
    this.sel.secondary = [];
    this.sel.block = null;
    this.sel.clearGoal();
    this.onDocChange(this.lineCount, edits);
    if (this.previewImmediateDepth > 0) {
      this.liveViewers.scheduleRefresh({ immediate: true, scrollMode: "nearest" });
    } else {
      this.liveViewers.scheduleRefresh();
    }
  }

  private async renderAfterEdit() {
    const generation = this.documentGeneration;
    const revision = this.contentRevision;
    if (!this.hasUsableViewport()) {
      const chunk = LineCache.chunkOf(this.sel.caret.line);
      await this.lineCache.fetch(chunk);
      if (generation !== this.documentGeneration || revision !== this.contentRevision) return;
      this.pendingRevealCaret = true;
      this.notifyCursor();
      return;
    }
    const previousScrollLeft = this.scroll.scrollLeft;
    const visibleRows = Math.ceil(this.scroll.clientHeight / this.metrics.lineHeight) + OVERSCAN;
    const topLine = this.metrics.scaleMode ? Math.round(this.topLineF) : this.pxToLine(this.scroll.scrollTop);
    const first = Math.max(0, topLine - OVERSCAN);
    const last = Math.min(this.lineCount - 1, topLine + visibleRows);
    for (let c = LineCache.chunkOf(first); c <= LineCache.chunkOf(last); c++) {
      await this.lineCache.fetch(c);
      if (generation !== this.documentGeneration || revision !== this.contentRevision) return;
    }
    if (generation !== this.documentGeneration || revision !== this.contentRevision) return;
    if (!this.wrap) this.ensureVisible();
    this.render();
    if (!this.wrap) this.scroll.scrollLeft = previousScrollLeft;
    this.ensureVisible();
    this.syncImeAnchor();
    this.notifyCursor();
  }

  private insertText(text: string): Promise<void> { return this.mutation.insertText(text); }
  private insertNewlineWithIndent(): Promise<void> { return this.mutation.insertNewlineWithIndent(); }
  private indentSelection(): Promise<void> { return this.mutation.indentSelection(); }
  private unindentSelection(): Promise<void> { return this.mutation.unindentSelection(); }
  private deleteSel(): Promise<void> { return this.mutation.deleteSel(); }
  private backspace(): Promise<void> { return this.mutation.backspace(); }
  private deleteForward(): Promise<void> { return this.mutation.deleteForward(); }
  private doUndo(redo: boolean): Promise<void> { return this.mutation.undo(redo); }

  private async copy(cut: boolean) {
    if (!this.sel.hasSel()) return;
    const generation = this.documentGeneration;
    const revision = this.contentRevision;
    const block = this.sel.blockBounds();
    const anchorBefore = { ...this.sel.anchor };
    const caretBefore = { ...this.sel.caret };
    const text = block
      ? await this.blockText(generation, revision)
      : await this.lineCache.textInRange(...this.sel.norm());
    if (text === null || generation !== this.documentGeneration || revision !== this.contentRevision) return;
    this.rectangularClipboard.clear();
    await writeClipboardText(text);
    if (generation !== this.documentGeneration) return;
    if (block) this.rectangularClipboard.set(text);
    if (!cut || this.readOnly) return;
    if (revision !== this.contentRevision) return;
    const currentBlock = this.sel.blockBounds();
    const sameBlock = block
      ? currentBlock !== null
        && currentBlock.first === block.first
        && currentBlock.last === block.last
        && currentBlock.left === block.left
        && currentBlock.right === block.right
      : currentBlock === null
        && cmp(this.sel.anchor, anchorBefore) === 0
        && cmp(this.sel.caret, caretBefore) === 0;
    if (!sameBlock) return;
    await this.deleteSel();
  }

  private placeSecondaryCarets() {
    while (this.secondaryCaretEls.length < this.sel.secondary.length) {
      const caret = el("div", "ve-caret on");
      this.inner.appendChild(caret);
      this.secondaryCaretEls.push(caret);
    }
    for (let i = 0; i < this.secondaryCaretEls.length; i++) {
      const caret = this.secondaryCaretEls[i];
      const pos = this.sel.secondary[i];
      if (!pos) { caret.classList.remove("on"); continue; }
      const text = this.displayLineText(pos.line);
      const line = this.lineElem(pos.line);
      if (!line) { caret.classList.remove("on"); continue; }
      const point = this.wrap ? this.wrapPoint(line, text, pos.col) : null;
      caret.style.top = `${point?.y ?? this.rowTop(pos.line)}px`;
      caret.style.left = `${point?.x ?? this.colToX(line, text, pos.col)}px`;
      caret.classList.toggle("on", document.activeElement === this.input);
    }
  }


  resetPreviewRange(): boolean {
    const [start, end] = this.sel.norm();
    const reset = this.liveViewers.resetPreviewRange({ start, end }, this.sel.caret);
    if (reset) this.render();
    return reset;
  }

  async openTextViewer(
    format: api.ViewerFormat,
    keepPreviewRange = false,
    sqliteHeaderChecked = false,
    keepCurrentUntilOpened = false,
    externalOutputPath?: string | null,
    isCurrentRequest?: () => boolean,
    sourceSelection: Pick<EditorViewState, "anchor" | "caret"> = this.captureViewState(),
    binaryMemorySource = false,
  ) {
    await this.liveViewers.cancelPendingOpen();
    if (isCurrentRequest && !isCurrentRequest()) return null;
    if (
      format === "sqlite"
      || format === "video"
      || format === "git"
      || format === "office"
      || (format === "binary" && !binaryMemorySource)
      || (format === "diff" && (this.isHuge || this.docByteLen > MAX_TEXT_IN_RANGE_BYTES))
    ) {
      const opened = isCurrentRequest
        ? await this.openViewer(format, "", null, sqliteHeaderChecked, undefined, isCurrentRequest)
        : await this.openViewer(format, "", null, sqliteHeaderChecked);
      if (opened) {
        this.liveViewers.clear();
        this.render();
      }
      return opened;
    }
    const { anchor, caret } = sourceSelection;
    const [selectionStart, selectionEnd] = cmp(anchor, caret) <= 0 ? [anchor, caret] : [caret, anchor];
    const selection = { start: selectionStart, end: selectionEnd };
    const previewRange = keepPreviewRange ? this.liveViewers.previewRange() : null;
    const range = format === "image" || format === "binary" || format === "diff" ? null : keepPreviewRange ? previewRange : (cmp(selectionStart, selectionEnd) !== 0
      ? { start: { ...selectionStart }, end: { ...selectionEnd } }
      : null);
    if (
      range === null
      && (format === "csv" || format === "markdown" || format === "html" || format === "binary" || format === "diff")
      && (this.isHuge || this.docByteLen > MAX_TEXT_IN_RANGE_BYTES)
    ) {
      await this.onError(
        "プレビューを表示できませんでした",
        format === "binary"
          ? "未保存の文書が大きすぎるためバイナリプレビューを表示できません。保存してから表示してください"
          : format === "diff"
            ? "選択中文書が大きすぎるため差分プレビューを表示できません"
            : "ファイルサイズが大きすぎるため全文プレビューを表示できません。範囲を選択してからプレビューを開いてください",
      );
      return null;
    }
    const shouldClearSelection = !keepPreviewRange && range !== null;
    const viewerSelection = shouldClearSelection
      ? { start: selectionStart, end: selectionStart }
      : selection;
    const viewerCaret = shouldClearSelection ? selectionStart : caret;
    if (!keepCurrentUntilOpened) this.liveViewers.clear();
    const opened = await (keepCurrentUntilOpened
      ? this.liveViewers.replace(format, range, viewerSelection, viewerCaret, externalOutputPath, isCurrentRequest)
      : this.liveViewers.open(format, range, viewerSelection, viewerCaret, externalOutputPath, isCurrentRequest));
    if (opened && shouldClearSelection && cmp(this.sel.anchor, anchor) === 0 && cmp(this.sel.caret, caret) === 0) {
      this.moveTo({ ...selectionStart }, false, false, false, true, false);
    } else {
      this.render();
    }
    return opened;
  }

  cancelPendingTextViewerOpens(): Promise<void> {
    this.liveViewers.invalidatePendingOpens();
    return this.liveViewers.cancelPendingOpen();
  }

  private moveSelection(start: Pos, end: Pos, target: Pos, copy: boolean) {
    return this.mutation.moveSelection(start, end, target, copy);
  }

  private clipboardHost(): EditorClipboardHost {
    return {
      isReadOnly: () => this.readOnly,
      getGeneration: () => this.documentGeneration,
      hasImagePasteHandler: () => Boolean(this.onPasteImage),
      savePastedImage: (bytes, mimeType) => this.onPasteImage!(bytes, mimeType),
      insertText: (text) => this.insertText(text),
      pasteBlock: (rows) => this.mutation.pasteBlock(rows),
      maybeAutoOpenMarkdownPreview: () => this.maybeAutoOpenMarkdownPreview(),
      dispatch: (message, operation) => this.dispatch(message, operation),
    };
  }

  private async maybeAutoOpenMarkdownPreview(): Promise<void> {
    if (!this.liveViewers.has("markdown") && isStandardPreviewAutoOpenEnabled("markdown", getSetting("enabledStandardPreviews"), getSetting("autoOpenStandardPreviews"))) {
      await this.openTextViewer("markdown");
    }
  }

  private paste() {
    return pasteFromClipboard(this.clipboardHost(), this.rectangularClipboard);
  }

  private onPaste(event: ClipboardEvent) {
    handlePasteEvent(event, this.clipboardHost(), this.rectangularClipboard);
  }

  private insertImage(bytes: number[], mimeType: string, generation = this.documentGeneration) {
    return insertPastedImage(this.clipboardHost(), bytes, mimeType, generation);
  }

  async editDiagramAt(pos: Pos): Promise<void> {
    if (this.readOnly || this.busy || this.diagramEditing || this.isHuge || !this.prepareDiagram) return;
    this.diagramEditing = true;
    try {
      await runEditorDiagramEdit(pos, {
        prepareDiagram: () => this.prepareDiagram!(),
        getVersion: () => ({ generation: this.documentGeneration, revision: this.contentRevision }),
        isDocumentValid: (generation, revision) =>
          generation === this.documentGeneration && revision === this.contentRevision && !this.readOnly,
        isGenerationCurrent: (generation) => generation === this.documentGeneration,
        getCaret: () => this.sel.caret,
        readFullText: async () => {
          const last = this.lineCount - 1;
          return this.lineCache.textInRange({ line: 0, col: 0 }, { line: last, col: await this.lineCache.lineLength(last) });
        },
        applyDiagramEdit: (result, fromLine, edit) => this.applyResult(result, fromLine, [edit]),
        renderAfterEdit: () => this.renderAfterEdit(),
        maybeAutoOpenMarkdownPreview: () => this.maybeAutoOpenMarkdownPreview(),
        reportActionError: (message, error) => this.reportActionError(message, error),
      });
    } finally { this.diagramEditing = false; this.focus(); }
  }

  // ---- キー入力 ----
  private onKeyDown(e: KeyboardEvent) {
    if (this.composing || this.busy) return;
    const ext = e.shiftKey;
    if (e.ctrlKey && !e.altKey) {
      switch (e.key.toLowerCase()) {
        case "z": e.preventDefault(); this.dispatch("編集を反映できませんでした", () => this.doUndo(e.shiftKey)); return;
        case "y": e.preventDefault(); this.dispatch("編集を反映できませんでした", () => this.doUndo(true)); return;
        case "a": e.preventDefault(); this.dispatch("全選択できませんでした", () => this.selectAll()); return;
        case "c": e.preventDefault(); this.dispatch("クリップボードへコピーできませんでした", () => this.copy(false)); return;
        case "x": e.preventDefault(); this.dispatch("切り取りできませんでした", () => this.copy(true)); return;
        case "v":
          // 画像対応時は native paste イベントから画像を受け取り、文字列は textarea の input で処理する。
          if (this.onPasteImage) return;
          e.preventDefault();
          this.dispatch("クリップボードから貼り付けできませんでした", () => this.paste());
          return;
        case "f": e.preventDefault(); this.openSearch(); return;
        case "arrowleft": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.wordMove(-1, ext)); return;
        case "arrowright": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.wordMove(1, ext)); return;
        case "home": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () =>
          this.runCursorMove(async () => { this.moveTo({ line: 0, col: 0 }, ext); })); return;
        case "end": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.gotoEnd(ext)); return;
      }
      return;
    }
    if (e.altKey && !e.shiftKey) {
      if (e.key === "ArrowUp") { e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.addCaretVert(-1)); return; }
      if (e.key === "ArrowDown") { e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.addCaretVert(1)); return; }
    }
    switch (e.key) {
      case "ArrowLeft": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.horiz(-1, ext)); break;
      case "ArrowRight": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.horiz(1, ext)); break;
      case "ArrowUp": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.vert(-1, ext)); break;
      case "ArrowDown": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.vert(1, ext)); break;
      case "PageUp": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.vert(-this.pageRows(), ext)); break;
      case "PageDown": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.vert(this.pageRows(), ext)); break;
      case "Home": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.home(ext)); break;
      case "End": e.preventDefault(); this.dispatch("カーソルを移動できませんでした", () => this.end(ext)); break;
      case "Backspace": e.preventDefault(); this.dispatch("編集を反映できませんでした", () => this.backspace()); break;
      case "Delete": e.preventDefault(); this.dispatch("編集を反映できませんでした", () => this.deleteForward()); break;
      case "Enter": e.preventDefault(); this.dispatch("編集を反映できませんでした", () => this.insertNewlineWithIndent()); break;
      case "Tab": e.preventDefault(); this.dispatch("編集を反映できませんでした", () =>
        e.shiftKey ? this.unindentSelection() : this.indentSelection()); break;
      case "Escape": this.findBar.close(); break;
    }
  }

  private async gotoEnd(extend: boolean) {
    if (!this.indexComplete) {
      this.pendingEndJump = { extend };
      this.setTopLine(this.maxTopLine());
      this.schedule();
      return;
    }
    await this.runCursorMove(async (isCurrent) => {
      const revision = this.contentRevision;
      const last = this.lineCount - 1;
      const len = await this.lineCache.lineLength(last);
      if (!isCurrent() || revision !== this.contentRevision) return;
      this.moveTo({ line: last, col: len }, extend);
    });
  }

  private posFromPoint(cx: number, cy: number): Pos | null {
    return this.pointerController.posFromPoint(cx, cy);
  }

  private dispatch(message: string, operation: () => void | Promise<unknown>) {
    void Promise.resolve()
      .then(operation)
      .catch((error) => this.reportActionError(message, error));
  }

  private async reportActionError(message: string, error: unknown) {
    try {
      await this.onError(message, error);
    } catch (reportError) {
      console.error("操作エラーを表示できませんでした", reportError);
    }
  }

  // ---- 検索 ----
  // 1回のIPC呼び出しで最大この行数だけ走査する。巨大ファイルで一致が見つからない場合でも
  // 呼び出し毎にbackendのMutexを解放するため、その間にスクロール/入力が割り込める。
  private static readonly FIND_WRAP_MAX_WIDTH = 920;
  private static readonly MAX_HIGHLIGHT_LINE_CHARS = 50_000;
  private static readonly MAX_HIGHLIGHT_HITS_PER_LINE = 200;
  private findControllerCache: ReturnType<typeof createEditorFindController> | null = null;

  private get findController() {
    this.findControllerCache ??= createEditorFindController({
      doc: this.doc,
      sel: this.sel,
      lineCache: this.lineCache,
      findBar: this.findBar,
      findResults: this.findResults,
      mutation: this.mutation,
      getLineCount: () => this.lineCount,
      getDocumentGeneration: () => this.documentGeneration,
      isReadOnly: () => this.readOnly,
      isHuge: () => this.isHuge,
      isBusy: () => this.busy,
      setBusy: (busy) => { this.busy = busy; },
      getFindGen: () => this.findGen,
      nextFindGen: () => ++this.findGen,
      getLastFindMatch: () => this.lastFindMatch,
      setLastFindMatch: (match) => { this.lastFindMatch = match; },
      nextDocFindSeq: () => ++this.docFindSeq,
      getActiveDocFindId: () => this.activeDocFindId,
      setActiveDocFindId: (id) => { this.activeDocFindId = id; },
      cancelActiveDocFind: () => this.cancelActiveDocFind(),
      setFindHighlightQuery: (pat, matchCase, useRegex, wholeWord) =>
        this.setFindHighlightQuery(pat, matchCase, useRegex, wholeWord),
      hasPanelSelection: () => this.hasPanelSelection(),
      getReplacementSelection: () => this.replacementSelection,
      applyResult: (result, fromLine, edits) => this.applyResult(result, fromLine, edits),
      selectAndCenter: (start, end, focus) => this.selectAndCenter(start, end, focus),
      ensureVisible: () => this.ensureVisible(),
      render: () => this.render(),
      notifyCursor: () => this.notifyCursor(),
      onError: (title, error) => this.onError(title, error),
      confirmMessage: (title, message, okLabel, cancelLabel) =>
        this.confirmMessage(title, message, okLabel, cancelLabel),
    });
    return this.findControllerCache;
  }

  private async doFind(pat: string, forward: boolean, matchCase: boolean, useRegex = false, wholeWord = false): Promise<boolean> {
    return this.findController.doFind(pat, forward, matchCase, useRegex, wholeWord);
  }

  // 現在の選択が直前の検索結果そのものであれば置換してから次を検索する。
  // そうでなければ (まだ何も検索していない等) 次の一致を探すだけに留める。
  private async doReplaceNext(pat: string, rep: string, matchCase: boolean, useRegex = false, wholeWord = false): Promise<boolean> {
    return this.findController.doReplaceNext(pat, rep, matchCase, useRegex, wholeWord);
  }

  private async doReplaceSelection(pat: string, rep: string, matchCase: boolean, useRegex = false, wholeWord = false): Promise<number> {
    return this.findController.doReplaceSelection(pat, rep, matchCase, useRegex, wholeWord);
  }

  private async doReplaceAll(pat: string, rep: string, matchCase: boolean, useRegex = false, wholeWord = false): Promise<number> {
    return this.findController.doReplaceAll(pat, rep, matchCase, useRegex, wholeWord);
  }
}

function el(tag: string, cls: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  return e;
}
