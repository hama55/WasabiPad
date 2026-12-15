import { sourceTextHash, sourcePositionAtOffset, type ExternalSourceNavigator } from "./external-source-navigation";
import * as api from "./api";
import type { Pos } from "./api";
import { readText as readClipboardText, writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import { RectangularClipboard } from "./editor-clipboard";
import { findForward } from "./editor-find-loop";
import { FindBar } from "./findbar";
import { EditorSearchResults } from "./editor-search-results";
import { clampFontSize, DEFAULT_INDENT_SIZE } from "./font-controls";
import { DEFAULT_EDITOR_CONFIG, EditorConfig } from "./editor-config";
import { showMenu, type MenuItem } from "./menu";
import {
  createRegisteredCommandMenu,
  type RegisteredCommandMenuPorts,
} from "./registered-command-menu";
import { commandsForKind } from "./registered-commands";
import { MENU_ICON } from "./menu-icons";
import { MENU_LABELS } from "./menu-labels";
import { REGISTERED_COMMAND_LABELS } from "./registered-command-model";
import { createOpenAsMenu } from "./open-as-menu";
import { isStandardPreviewAutoOpenEnabled, viewerFormatForPath } from "./viewer-formats";
import { LineCache, MAX_TEXT_IN_RANGE_BYTES } from "./line-cache";
import { selectedMultiLineRange } from "./line-prefix";
import { maskLineForPrivacy, type PrivacyMaskContext } from "./privacy-mode";
import { EditorMutationController } from "./editor-mutation";
import { LiveViewers } from "./live-viewers";
import { lineNumberGroups, lineNumberWidth } from "./line-number";
import { blockRangeForLine, Selection } from "./selection";
import { MAX_SAFE_HEIGHT, ViewportMetrics } from "./viewport-metrics";
import {
  loadRegisteredStrings,
  registeredStringLabel,
  removeRegisteredString,
} from "./registered-strings";
import { promptAndSaveRegisteredString } from "./registered-string-dialog";
import { flushSettings, getSetting } from "./settings";
import {
  charClass,
  charLen,
  charToU16,
  clampImeAnchor,
  comparePos as cmp,
  findProgressPercent,
  u16ToChar,
  unescapePattern,
  WrapHeightMap,
  wordBounds,
} from "./editor-math";
import type { EditorViewState } from "./editor-view-state";
import { planMatchReplaceEdits, selectedLineRange } from "./editor-edit-plan";
import { transformTrackedRange } from "./viewer-range";
import type { PreviewEditCommand, PreviewScrollMode } from "./inline-preview-protocol";
import type { ViewerSelectionWithCaret } from "./viewer-selection";
import type { SearchHighlightQuery } from "./workspace-search-options";
import { readDiagramSvg, writeDiagramSvg, validateStandaloneSvg, type Diagram } from "./diagram";
import { imageDataUrl } from "./diagram-assets";
import { openDiagramEditor, imageDimensions, type DiagramBackground } from "./diagram-dialog";
import { diagramTargetAt, diagramInsertion, diagramImageTag, replaceDiagramTarget, offsetToDiagramPos } from "./diagram-target";
import type { DiagramAssetSession } from "./diagram-editor-session";
import { imageMimeType } from "./image-formats";
import { basename } from "./path";

const OVERSCAN = 8;

function normalizeClipboardText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export type { EditorViewState } from "./editor-view-state";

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
  togglePreview: () => void;
  openInNewTab?: () => void | Promise<unknown>;
  openInNewWindow?: (path: string) => void | Promise<unknown>;
  openAs?: (openAs: api.OpenAs) => void | Promise<unknown>;
  registeredCommandPorts: RegisteredCommandMenuPorts;
  revealInExplorer?: (path: string, isDir: boolean) => void | Promise<unknown>;
  onError: (message: string, error: unknown) => Promise<void>;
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

// 全ファイル共通の仮想スクロールエディタ。文書は backend(mmap/overlay)が所有し、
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
  private imeBlurTimer: number | undefined;
  private imeBlurPending = false;
  private maxWidth = 0;
  private fontFamily: string;
  private fontSize: number;
  private readonly lineHeightExtra: number;
  private readonly paddingLeft: number;
  private readonly gutterWidth: number;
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
  private composing = false;
  private mutation: EditorMutationController;
  private findGen = 0; // 検索ループの世代。closeやEnter連打で古いループを打ち切るため
  private docFindSeq = 0;
  private activeDocFindId = 0;
  private lastFindMatch: api.FindResult & SearchHighlightQuery | null = null; // 置換が対象にしてよい直前の一致
  private activeFind: SearchHighlightQuery | null = null;
  private findHighlights: api.FindResult[] = [];
  private findHighlightRequestKey = "";
  private findHighlightGeneration = 0;
  private findHighlightTimer: number | undefined;
  private busy = false; // 全置換チャンク実行中は入力を無効化 (レジューム状態の破損防止)
  private privacyMode = false;

  private onDocChange: (lineCount: number, edits?: api.EditManyItem[]) => void;
  private onCursor: (line: number, col: number) => void;
  private onSearchVisibilityChange?: (open: boolean) => void;
  private onFontChange: (fontFamily: string, fontSize: number, changed: "family" | "size" | "both") => void;
  private externalFilePath: string | null = null;
  private registeredCommandPath: string | null = null;
  private markdown = false;
  private openExternally: (path: string) => void | Promise<unknown>;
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
  private indexComplete = true;
  private isHuge = false;
  private docByteLen = 0;
  private pendingEndJump: { extend: boolean } | null = null;
  private pendingSelectAll = false;
  private diagramEditing = false;
  private rectangularClipboard = new RectangularClipboard();
  private liveViewers: LiveViewers;
  private openViewer: EditorPorts["openViewer"];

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
        this.focus();
      },
      onSelectionChange: () => this.syncSelectionReplaceAvailability(),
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
        this.findResults.open(query, this.host.querySelector(".ve-find")!.getBoundingClientRect().bottom + 8);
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
    });
    this.scroll.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    this.scroll.addEventListener("mousedown", (e) => this.onMouseDown(e));
    this.scroll.addEventListener("contextmenu", (e) => this.onContextMenu(e));
    this.gutter.addEventListener("mousedown", (e) => this.onGutterMouseDown(e));
    this.gutter.addEventListener("contextmenu", (e) => this.onGutterContextMenu(e));
    this.input.addEventListener("keydown", (e) => this.onKeyDown(e));
    this.input.addEventListener("paste", (e) => this.onPaste(e));
    this.input.addEventListener("input", (e) => this.onInput(e as InputEvent));
    this.input.addEventListener("compositionstart", () => {
      this.composing = true;
      this.input.classList.add("ime"); // 変換中は textarea を可視化
      this.syncImeAnchor();
      this.caretEl.classList.remove("on");
    });
    this.input.addEventListener("compositionend", () => {
      this.finishComposition();
      if (this.imeBlurPending && this.imeBlurTimer === undefined) {
        this.imeBlurTimer = window.setTimeout(() => this.blurImeAfterGeometry(), 0);
      }
    });
    this.input.addEventListener("blur", () => {
      window.clearTimeout(this.imeBlurTimer);
      this.imeBlurTimer = undefined;
      this.imeBlurPending = false;
      if (this.composing || this.input.value) this.finishComposition();
      const showInactive = this.previewFocused && this.dragCaret === null;
      this.caretEl.classList.toggle("on", showInactive);
      this.caretEl.classList.toggle("is-inactive", showInactive);
      this.secondaryCaretEls.forEach((caret) => caret.classList.remove("on"));
    });
    this.input.addEventListener("focus", () => this.render());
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
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Control") this.ctrlDown = true;
    });
    window.addEventListener("keyup", (e) => {
      if (e.key === "Control") this.ctrlDown = false;
    });
    window.addEventListener("blur", () => {
      this.ctrlDown = false;
    });
    window.addEventListener("focus", () => this.syncImeAnchorAfterLayout());
    window.addEventListener("resize", () => this.syncWindowGeometry());
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.syncImeAnchorAfterLayout();
    });
    window.visualViewport?.addEventListener("resize", () => this.syncImeAnchorAfterLayout());
    window.visualViewport?.addEventListener("scroll", () => this.syncImeAnchorAfterLayout());

    new ResizeObserver(() => {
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
    }).observe(this.scroll);
    this.syncFindLayout();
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
    this.sel.goalX = null;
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
    this.syncImeAnchorAfterLayout();
    this.schedule();
    window.clearTimeout(this.imeBlurTimer);
    this.imeBlurTimer = undefined;
    if (document.activeElement !== this.input) {
      this.imeBlurPending = false;
      return;
    }
    this.imeBlurPending = true;
    this.imeBlurTimer = window.setTimeout(() => this.blurImeAfterGeometry(), 50);
  }

  get isSearchOpen(): boolean {
    return this.findBar.showing;
  }

  openSearch() {
    const sel = this.selectionText();
    this.notifyCursor();
    this.findBar.open(sel);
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
    const generation = this.documentGeneration;
    const rawStart = this.liveViewers.positionInDocument(selection.start);
    const rawEnd = this.liveViewers.positionInDocument(selection.end);
    const rawCaret = selection.caret ? this.liveViewers.positionInDocument(selection.caret) : rawEnd;
    const clampPos = async (pos: Pos): Promise<Pos | null> => {
      const line = Math.max(0, Math.min(this.lineCount - 1, pos.line));
      const text = await this.lineCache.line(line);
      if (generation !== this.documentGeneration) return null;
      return { line, col: Math.max(0, Math.min(charLen(text), pos.col)) };
    };
    const start = await clampPos(rawStart);
    const end = await clampPos(rawEnd);
    const caret = await clampPos(rawCaret);
    if (!start || !end || !caret || generation !== this.documentGeneration) return;
    const backwards = cmp(caret, start) === 0 && cmp(start, end) !== 0;
    this.sel.anchor = backwards ? end : start;
    this.sel.caret = backwards ? start : end;
    this.sel.secondary = [];
    this.sel.block = null;
    this.sel.goalX = null;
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
            this.sel.anchor = { ...range.start };
            this.moveTo({ ...range.end }, true, false, false, true, false);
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
              this.moveTo({ line: 0, col: 0 }, ext);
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
    const topLine = this.wrap || this.metrics.scaleMode ? this.topLineF : this.pxToLine(this.scroll.scrollTop);
    const wasAtBottom = topLine >= this.maxTopLine();
    this.wrap = on;
    this.wrapIntraLinePx = 0;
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
  }

  setPrivacyMode(on: boolean) {
    if (this.privacyMode === on) return;
    this.privacyMode = on;
    this.render();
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
    return this.privacyMode ? maskLineForPrivacy(raw, lineIndex, this.privacyMaskContext()) : raw;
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
    const sample = this.gutter.querySelector<HTMLElement>(".ve-gnum");
    const style = getComputedStyle(sample ?? this.gutter);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return;
    context.font = style.font;
    const numberWidth = lineNumberWidth(this.lineCount, (digit) => context.measureText(digit).width);
    // プレビュー印の余白も常に確保し、表示の有無で本文を動かさない。
    const w = Math.max(this.gutterWidth, Math.ceil(numberWidth + 24 + 14));
    this.scroll.parentElement!.style.setProperty("--gutter-w", `${w}px`);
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
    if (this.composing) this.resizeImeInput();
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

  private blurImeAfterGeometry() {
    this.imeBlurTimer = undefined;
    if (!this.imeBlurPending || this.composing || document.activeElement !== this.input) return;

    this.imeBlurPending = false;
    this.input.blur();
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
    for (const match of this.findHighlights) {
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
    const next = pat ? { pat, matchCase, useRegex, wholeWord } : null;
    if (this.activeFind?.pat === next?.pat
      && this.activeFind?.matchCase === next?.matchCase
      && this.activeFind?.useRegex === next?.useRegex
      && this.activeFind?.wholeWord === next?.wholeWord) return;
    this.activeFind = next;
    this.invalidateFindHighlights();
    this.schedule();
  }

  captureFindHighlightQuery(): SearchHighlightQuery | null {
    return this.activeFind ? { ...this.activeFind } : null;
  }

  restoreFindHighlightQuery(query: SearchHighlightQuery | null) {
    this.setFindHighlightQuery(
      query?.pat ?? "",
      query?.matchCase ?? false,
      query?.useRegex ?? false,
      query?.wholeWord ?? false,
    );
  }

  private invalidateFindHighlights() {
    window.clearTimeout(this.findHighlightTimer);
    this.findHighlightTimer = undefined;
    this.findHighlights = [];
    this.findHighlightRequestKey = "";
    this.findHighlightGeneration++;
  }

  private requestFindHighlights(first: number, last: number) {
    const query = this.activeFind;
    if (!query) return;
    const key = `${this.documentGeneration}:${first}:${last}:${query.matchCase}:${query.useRegex}:${query.wholeWord}:${query.pat}`;
    if (key === this.findHighlightRequestKey) return;
    this.findHighlightRequestKey = key;
    const generation = ++this.findHighlightGeneration;
    window.clearTimeout(this.findHighlightTimer);
    this.findHighlightTimer = undefined;
    const execute = () => {
      void this.doc.findAllInRange(
        query.pat,
        first,
        last,
        query.matchCase,
        query.useRegex,
        query.wholeWord,
      )
        .then((matches) => {
          if (generation !== this.findHighlightGeneration || key !== this.findHighlightRequestKey) return;
          this.findHighlights = matches;
          this.schedule();
        })
        .catch((error) => {
          if (generation !== this.findHighlightGeneration || key !== this.findHighlightRequestKey) return;
          this.findHighlights = [];
          if (String(error).includes("検索パターンが不正")) {
            this.findBar.setProgress(String(error));
            return;
          }
          this.findHighlightRequestKey = "";
          void this.reportActionError("検索結果を強調表示できませんでした", error);
        });
    };
    if (this.isHuge) {
      this.findHighlightTimer = window.setTimeout(() => {
        this.findHighlightTimer = undefined;
        if (generation !== this.findHighlightGeneration || key !== this.findHighlightRequestKey) return;
        execute();
      }, VirtualEditor.HUGE_HIGHLIGHT_DEBOUNCE_MS);
    } else {
      execute();
    }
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
    if (!keepGoal) this.sel.goalX = null;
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

  private async addCaretVert(delta: -1 | 1) {
    if (this.sel.hasSel()) return;
    const generation = this.documentGeneration;
    const revision = this.contentRevision;
    const from = this.sel.caret;
    const line = Math.max(0, Math.min(this.lineCount - 1, from.line + delta));
    if (line === from.line) return;
    await this.lineCache.line(from.line);
    if (generation !== this.documentGeneration || revision !== this.contentRevision
      || this.sel.hasSel() || cmp(this.sel.caret, from) !== 0) return;
    const fromLine = this.lineElem(from.line);
    if (this.sel.multiCaretX === null && fromLine) {
      this.sel.multiCaretX = this.colToX(fromLine, this.displayLineText(from.line), from.col);
    }
    const x = this.sel.multiCaretX;
    await this.lineCache.line(line);
    if (generation !== this.documentGeneration || revision !== this.contentRevision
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
    this.sel.goalX = null;
    this.ensureVisible();
    this.render();
    this.syncCaretVisibility();
    this.notifyCursor();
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
    const generation = this.documentGeneration;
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
        if (generation !== this.documentGeneration) return;
        this.moveTo({ line: c.line - 1, col: len }, extend);
      }
    } else {
      const len = await this.lineCache.lineLength(c.line);
      if (generation !== this.documentGeneration) return;
      if (c.col < len) this.moveTo({ line: c.line, col: c.col + 1 }, extend);
      else if (c.line + 1 < this.lineCount) this.moveTo({ line: c.line + 1, col: 0 }, extend);
    }
  }

  private async wordMove(dir: -1 | 1, extend: boolean) {
    const generation = this.documentGeneration;
    const c = this.sel.caret;
    const s = await this.lineCache.line(c.line);
    if (generation !== this.documentGeneration) return;
    const chars = [...s];
    if (dir < 0) {
      if (c.col === 0) {
        if (c.line > 0) {
          const len = await this.lineCache.lineLength(c.line - 1);
          if (generation !== this.documentGeneration) return;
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
  }

  private async vert(delta: number, extend: boolean) {
    const generation = this.documentGeneration;
    const c = this.sel.caret;
    const targetLine = Math.max(0, Math.min(this.lineCount - 1, c.line + delta));
    if (targetLine === c.line) return;
    if (this.sel.goalX === null) {
      const s = this.displayLineText(c.line);
      const lineEl = this.lineElem(c.line);
      this.sel.goalX = lineEl ? this.colToX(lineEl, s, c.col) - this.paddingLeft : 0;
    }
    // 目標 x に最も近い列へ (行が描画済みでなければ列を長さで近似)
    await this.lineCache.line(targetLine);
    if (generation !== this.documentGeneration) return;
    this.render();
    const s = this.displayLineText(targetLine);
    const lineEl = this.lineElem(targetLine);
    let col = charLen(s);
    if (lineEl) col = this.xToCol(lineEl, s, this.paddingLeft + (this.sel.goalX ?? 0));
    this.moveTo({ line: targetLine, col }, extend, true);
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
    this.moveTo({ line: this.sel.caret.line, col: 0 }, extend);
  }
  private async end(extend: boolean) {
    const generation = this.documentGeneration;
    const line = this.sel.caret.line;
    const len = await this.lineCache.lineLength(line);
    if (generation !== this.documentGeneration) return;
    this.moveTo({ line, col: len }, extend);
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
    const generation = this.documentGeneration;
    const last = this.lineCount - 1;
    const len = await this.lineCache.lineLength(last);
    if (generation !== this.documentGeneration) return;
    this.sel.anchor = { line: 0, col: 0 };
    this.moveTo({ line: last, col: len }, true, false, false, true, false);
  }

  // ---- 編集 (backend へ委譲・順序保証) ----
  private applyResult(r: api.EditResult, fromLine: number, edits: api.EditManyItem[] = []) {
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
    this.sel.goalX = null;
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

  private async paste() {
    if (this.readOnly) return;
    let text = "";
    let textReadFailed = false;
    let textReadError: unknown;
    try {
      text = normalizeClipboardText(await readClipboardText());
    } catch (error) {
      textReadFailed = true;
      textReadError = error;
    }

    const rows = this.rectangularClipboard.rowsFor(text);
    if (text && !rows) {
      await this.insertText(text);
      return;
    }

    if (!text) {
      const image = await this.readClipboardImage();
      if (image && this.onPasteImage) {
        await this.insertImage(image.bytes, image.mimeType);
        return;
      }
      if (textReadFailed) throw textReadError;
    }
    if (rows) await this.mutation.pasteBlock(rows);
  }

  private onPaste(event: ClipboardEvent) {
    if (this.readOnly) return;
    const text = normalizeClipboardText(event.clipboardData?.getData("text/plain") ?? "");
    const rows = this.rectangularClipboard.rowsFor(text);
    if (!text) {
      const item = [...(event.clipboardData?.items ?? [])]
        .find((candidate) => candidate.type.toLowerCase().startsWith("image/"));
      const file = item?.getAsFile();
      if (file) {
        event.preventDefault();
        this.dispatch("クリップボードから画像を貼り付けできませんでした", () => this.insertImageBlob(file));
        return;
      }
    }
    if (!rows) return;
    event.preventDefault();
    this.dispatch(
      "矩形を貼り付けできませんでした",
      () => this.mutation.pasteBlock(rows),
    );
  }

  private async readClipboardImage(): Promise<{ bytes: number[]; mimeType: string } | null> {
    if (!navigator.clipboard?.read) return null;
    try {
      for (const item of await navigator.clipboard.read()) {
        const mimeType = item.types.find((type) => type.toLowerCase().startsWith("image/"));
        if (!mimeType) continue;
        const blob = await item.getType(mimeType);
        return { bytes: Array.from(new Uint8Array(await blob.arrayBuffer())), mimeType };
      }
    } catch {
      // 画像の読込権限が無い環境では、通常の文字貼り付けへフォールバックする。
    }
    return null;
  }

  private async insertImageBlob(blob: Blob) {
    const generation = this.documentGeneration;
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
    if (generation !== this.documentGeneration || this.readOnly) return;
    await this.insertImage(bytes, blob.type, generation);
  }

  private async insertImage(bytes: number[], mimeType: string, generation = this.documentGeneration) {
    if (!this.onPasteImage || this.readOnly || generation !== this.documentGeneration) return;
    let widthAttribute = "";
    if (getSetting("pastedImageWidthEnabled")) {
      const maximumWidth = getSetting("pastedImageWidth");
      try {
        const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: mimeType }));
        try {
          if (image.width > 0) widthAttribute = ` width="${Math.min(maximumWidth, image.width)}"`;
        } finally {
          image.close();
        }
      } catch {
        // 寸法を取得できない画像は、拡大を避けるため幅を指定せず貼り付ける。
      }
    }
    if (generation !== this.documentGeneration || this.readOnly) return;
    const src = await this.onPasteImage(bytes, mimeType);
    if (generation !== this.documentGeneration || this.readOnly) return;
    await this.insertText(`<img src="${src}" alt="貼り付け画像"${widthAttribute}>\n`);
    if (generation !== this.documentGeneration) return;
    if (!this.liveViewers.has("markdown") && isStandardPreviewAutoOpenEnabled("markdown", getSetting("enabledStandardPreviews"), getSetting("autoOpenStandardPreviews"))) {
      await this.openTextViewer("markdown");
    }
  }

  async editDiagramAt(pos: Pos): Promise<void> {
    if (this.readOnly || this.busy || this.diagramEditing || this.isHuge || !this.prepareDiagram) return;
    this.diagramEditing = true;
    try {
      const session = await this.prepareDiagram();
      if (!session || !session.isCurrent()) return;
      const generation = this.documentGeneration, revision = this.contentRevision;
      const last = this.lineCount - 1;
      const text = await this.lineCache.textInRange({ line: 0, col: 0 }, { line: last, col: await this.lineCache.lineLength(last) });
      const check = () => {
        if (generation !== this.documentGeneration || revision !== this.contentRevision || !session.isCurrent() || this.readOnly) throw new Error("元の文書が変更されました。図の編集内容は保持しています。");
      };
      check();
      const lines = text.split("\n");
      const clickedOffset = lines.slice(0, pos.line).reduce((sum, line) => sum + line.length + 1, 0) + charToU16(lines[pos.line] ?? "", pos.col);
      const target = diagramTargetAt(text, clickedOffset);
      let initial: Diagram = { width: 800, height: 600, elements: [] };
      const sources = new Map<string, string>(), initialBackgrounds = new Map<string, DiagramBackground>(), missing: string[] = [];
      if (target) {
        const bytes = await session.readImage(target.src);
        check();
        const mimeType = imageMimeType(target.src);
        const svg = mimeType === "image/svg+xml" ? new TextDecoder().decode(bytes) : null;
        const diagram = svg !== null ? readDiagramSvg(svg) : null;
        if (diagram) {
          initial = diagram;
          for (const element of diagram.elements) {
            if (element.kind !== "image" || !element.src || sources.has(element.src)) continue;
            try {
              const background = await session.readImage(element.src, target.src);
              const backgroundMime = imageMimeType(element.src);
              if (backgroundMime === "image/svg+xml") validateStandaloneSvg(new TextDecoder().decode(background));
              const dataUrl = imageDataUrl(background, backgroundMime);
              sources.set(element.src, dataUrl);
              if (!target.src.replace(/\\/g, "/").startsWith(`${session.assetPrefix}/`)) initialBackgrounds.set(element.src, { bytes: background, mimeType: backgroundMime, dataUrl });
            } catch { sources.set(element.src, ""); missing.push(element.src); }
          }
        } else {
          if (svg !== null) validateStandaloneSvg(svg);
          const dataUrl = imageDataUrl(bytes, mimeType), size = await imageDimensions(dataUrl);
          const src = basename(target.src);
          initial = { width: Math.min(10000, size.width), height: Math.min(10000, size.height), elements: [{ id: 1, kind: "image", src, x: 0, y: 0, width: size.width, height: size.height }] };
          sources.set(src, dataUrl);
          if (!target.src.replace(/\\/g, "/").startsWith(`${session.assetPrefix}/`)) initialBackgrounds.set(src, { bytes, mimeType, dataUrl });
        }
      }
      check();
      await openDiagramEditor({ initial, sources, initialBackgrounds, missing, save: async (diagram, backgrounds) => {
        check();
        let committed = false;
        try {
          const elements = [];
          const imported = new Map<string, string>();
          for (const element of diagram.elements) {
            const background = element.src ? backgrounds.get(element.src) : null;
            if (element.kind === "image" && element.src && background) {
              let src = imported.get(element.src);
              if (!src) { src = basename(await session.saveImage(background.bytes, background.mimeType, true)); imported.set(element.src, src); check(); }
              elements.push({ ...element, src });
            } else elements.push(element);
          }
          const svg = writeDiagramSvg({ ...diagram, elements });
          const src = await session.saveImage(new TextEncoder().encode(svg).buffer, "image/svg+xml", false);
          check();
          const width = getSetting("pastedImageWidthEnabled") ? Math.min(getSetting("pastedImageWidth"), diagram.width) : undefined;
          const edit = target ? { start: target.start, end: target.end, text: replaceDiagramTarget(target, src) }
            : diagramInsertion(text, clickedOffset, diagramImageTag(src, width) + "\n");
          const start = offsetToDiagramPos(text, edit.start), end = offsetToDiagramPos(text, edit.end);
          const result = await session.applyEdit(start, end, this.sel.caret, edit.text, text.slice(edit.start, edit.end), lines[start.line] ?? "");
          committed = true;
          if (generation !== this.documentGeneration || !session.isCurrent()) return;
          this.applyResult(result, start.line, [{ start, end, text: edit.text }]);
          try {
            await this.renderAfterEdit();
            if (generation !== this.documentGeneration) return;
            if (!this.liveViewers.has("markdown") && isStandardPreviewAutoOpenEnabled("markdown", getSetting("enabledStandardPreviews"), getSetting("autoOpenStandardPreviews"))) {
              await this.openTextViewer("markdown");
            }
          } catch (error) { await this.reportActionError("図は反映しましたが、プレビューを更新できませんでした", error); }
        } finally {
          try { await session.finish(); }
          catch (error) { if (!committed) throw error; await this.reportActionError("図は反映しましたが、不要画像を整理できませんでした", error); }
        }
      } });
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
        case "home": e.preventDefault(); this.moveTo({ line: 0, col: 0 }, ext); return;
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
    const generation = this.documentGeneration;
    const revision = this.contentRevision;
    const last = this.lineCount - 1;
    const len = await this.lineCache.lineLength(last);
    if (generation !== this.documentGeneration || revision !== this.contentRevision) return;
    this.moveTo({ line: last, col: len }, extend);
  }

  // ---- 入力 / IME ----
  // textarea の内容を文書へ流し込む。clear 済みなら二重挿入しない (IME終了時の重複対策)。
  private async flushInput() {
    const v = this.input.value;
    this.input.value = "";
    if (!v) return;
    try {
      await this.insertText(v);
    } catch (error) {
      // IPC失敗でtextareaを空にしたままにすると、未保存の入力だけが失われる。
      this.input.value = v + this.input.value;
      throw error;
    }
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

  private onInput(e: InputEvent) {
    if (this.composing || e.isComposing) {
      this.ensureCompositionVisible();
      this.syncImeAnchor();
      return;
    }
    this.dispatch("入力を反映できませんでした", () => this.flushInput());
  }

  private finishComposition() {
    const committed = this.input.value;
    const overlay = committed ? this.showImeCommit(committed) : null;
    this.composing = false;
    this.input.classList.remove("ime");
    this.input.style.removeProperty("width");
    this.input.style.removeProperty("height");
    this.input.style.removeProperty("text-indent");
    this.input.style.removeProperty("--ime-indent");
    if (!committed) this.updateWidth();
    this.syncCaretVisibility();
    void this.flushInput()
      .catch((error) => this.reportActionError("入力を反映できませんでした", error))
      .finally(() => overlay?.remove());
  }

  private showImeCommit(text: string): HTMLElement {
    const overlay = el("div", "ve-ime-commit");
    overlay.textContent = text;
    overlay.style.top = this.input.style.top;
    overlay.style.left = this.input.style.left;
    overlay.style.width = this.input.style.width;
    overlay.style.height = this.input.style.height;
    overlay.style.textIndent = this.input.style.textIndent;
    overlay.style.setProperty("--ime-indent", this.input.style.getPropertyValue("--ime-indent"));
    if (this.wrap) overlay.classList.add("wrap");
    this.host.appendChild(overlay);
    return overlay;
  }

  private resizeImeInput() {
    const left = Number.parseFloat(this.input.style.left) || this.scroll.offsetLeft + this.paddingLeft;
    const viewportRight = this.scroll.offsetLeft + this.scroll.clientWidth;
    const available = Math.max(4, viewportRight - left - 4);
    if (this.wrap) {
      const indent = Number.parseFloat(this.input.style.textIndent) || 0;
      // 入力欄の不透明背景は変換中文字列の範囲だけに置き、右側の既存文を隠さない。
      const contentWidth = Math.max(4, this.measureInputText() + 2);
      this.input.style.width = `${Math.min(available, indent + contentWidth)}px`;
      this.input.style.height = "1px";
      const height = Math.max(this.metrics.lineHeight, this.input.scrollHeight);
      this.input.style.height = `${Math.min(Math.max(this.metrics.lineHeight, this.scroll.clientHeight), height)}px`;
      return;
    }
    this.input.style.width = "4px";
    this.input.style.width = `${Math.min(available, Math.max(4, this.input.scrollWidth + 2))}px`;
  }

  private ensureCompositionVisible() {
    if (this.wrap) return;
    const line = this.displayLineText(this.sel.caret.line);
    const lineEl = this.lineElem(this.sel.caret.line);
    if (!lineEl) return;
    const caretX = this.colToX(lineEl, line, this.sel.caret.col);
    const inputWidth = Math.max(this.measureInputText(), this.input.scrollWidth) + 2;
    const right = caretX + inputWidth;
    const width = Math.max(this.maxWidth, right + 20);
    this.inner.style.width = `${width}px`;
    const viewportDifference = this.hScroll.clientWidth - this.scroll.clientWidth;
    this.hScrollSpacer.style.width = `${Math.max(0, width + viewportDifference)}px`;
    if (right > this.scroll.scrollLeft + this.scroll.clientWidth - 20) {
      this.setHorizontalScroll(right - this.scroll.clientWidth + 20);
    }
  }

  private measureInputText(): number {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return charLen(this.input.value) * this.fontSize;
    context.font = `${this.fontSize}px ${this.fontFamily}`;
    return Math.max(...this.input.value.split("\n").map((line) => context.measureText(line).width), 0);
  }

  // ---- ホイール ----
  // scaleMode ではブラウザ標準のホイールスクロール(scrollTopをdeltaYそのまま加算)に任せると、
  // 圧縮された scrollTop 空間では1notchが数千行分の移動になってしまう。非scaleMode時と
  // 同じ「見た目の行数」だけ動くよう、行番号ベースで自前計算して scrollTop を設定する。
  private onWheel(e: WheelEvent) {
    if (e.ctrlKey) {
      e.preventDefault();
      if (e.deltaY) this.setFont(this.fontFamily, this.fontSize + (e.deltaY < 0 ? 1 : -1), "size");
      return;
    }
    if (this.wrap) {
      e.preventDefault();
      if (e.deltaX) this.scroll.scrollLeft += e.deltaX;
      const pages = Math.max(1, this.scroll.clientHeight - this.metrics.lineHeight);
      const deltaPx = e.deltaMode === 1 ? e.deltaY * this.metrics.lineHeight
        : e.deltaMode === 2 ? e.deltaY * pages
        : e.deltaY;
      if (deltaPx) {
        // 未測定行を仮の1行高で何画面も通過しない。1イベントの移動量を
        // 現在生成済みのDOMで必ず測定できる範囲へ制限する。
        const limited = Math.max(-this.scroll.clientHeight, Math.min(this.scroll.clientHeight, deltaPx));
        this.scrollWrapBy(limited);
        this.schedule();
      }
      return;
    }
    if (!this.metrics.scaleMode) return;
    e.preventDefault();
    if (e.deltaX) this.scroll.scrollLeft += e.deltaX;
    let deltaLines: number;
    if (e.deltaMode === 1) deltaLines = e.deltaY; // DOM_DELTA_LINE
    else if (e.deltaMode === 2) deltaLines = e.deltaY * this.pageRows(); // DOM_DELTA_PAGE
    else deltaLines = e.deltaY / this.metrics.lineHeight; // DOM_DELTA_PIXEL
    if (!deltaLines) return;
    // topLineF (権威値) に直接加算する。scrollTop を読み戻して積算すると、
    // 超巨大文書 (1行あたり1デバイスpx未満に圧縮される文書) では書き込んだ
    // 端数がブラウザ側で丸められて消え、延々スクロールできなくなる。
    this.setTopLine(this.topLineF + deltaLines);
    // scrollTop が丸めで実質変化しない場合でも topLineF は進んでいるため、
    // 'scroll' イベントに頼らず明示的に再描画する。
    this.schedule();
  }

  // ---- マウス ----
  private onMouseDown(e: MouseEvent) {
    if (e.button !== 0 || this.busy) return;
    // ネイティブスクロールバー(トラック/つまみ)は .ve-scroll のヒット領域に含まれるため、
    // clientWidth/clientHeight (スクロールバー分を除いた実コンテンツ領域) の外側でのクリックは
    // キャレット配置として扱わずブラウザに任せる。でないとスクロールバー操作の瞬間に
    // 意図しない位置へジャンプし、ネイティブドラッグも preventDefault で壊れる。
    const rect = this.scroll.getBoundingClientRect();
    if (e.clientX - rect.left >= this.scroll.clientWidth) {
      this.scrollbarDragging = true;
      return;
    }
    if (e.clientY - rect.top >= this.scroll.clientHeight) return;
    const pos = this.posFromPoint(e.clientX, e.clientY);
    if (!pos) return;
    e.preventDefault();
    this.focus();
    if (e.altKey) {
      const base = this.sel.all().map((item) => ({ ...item }));
      const origin = { ...pos };
      const baseLines = [...new Set(base.map((item) => item.line))];
      const existingColumn = baseLines.length > 1
        && base.every((item) => item.col === base[0].col);
      const baseColumn = existingColumn ? base[0].col : origin.col;
      const update = (ev: MouseEvent) => {
        const end = this.posFromPoint(ev.clientX, ev.clientY);
        if (!end) return;
        const blockLines = existingColumn
          ? [...baseLines, origin.line, end.line]
          : [origin.line, end.line];
        const first = Math.min(...blockLines);
        const last = Math.max(...blockLines);
        if (baseColumn !== end.col) {
          this.sel.setBlock(
            { line: first, col: baseColumn },
            { line: last, col: end.col },
          );
        } else {
          const lo = Math.min(origin.line, end.line);
          const hi = Math.max(origin.line, end.line);
          const added: Pos[] = [];
          for (let line = lo; line <= hi; line++) {
            const raw = this.lineCache.peek(line);
            if (raw !== undefined) added.push(this.posFromLineAndX(line, ev.clientX, this.displayLineText(line)));
          }
          const primary = added.find((item) => item.line === end.line) ?? origin;
          const unique = [...base, ...added].filter(
            (item, index, items) => items.findIndex((candidate) => cmp(candidate, item) === 0) === index
          );
          this.sel.block = null;
          this.sel.caret = primary;
          this.sel.anchor = primary;
          this.sel.secondary = unique.filter((item) => cmp(item, primary) !== 0);
        }
        this.sel.multiCaretX = null;
        this.sel.goalX = null;
        this.render();
        this.syncCaretVisibility();
        this.notifyCursor();
      };
      update(e);
      const move = (ev: MouseEvent) => update(ev);
      const cleanup = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        window.removeEventListener("blur", cancel);
      };
      const cancel = () => {
        cleanup();
        this.syncCaretVisibility();
      };
      const up = () => {
        cleanup();
        this.syncCaretVisibility();
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
      window.addEventListener("blur", cancel);
      return;
    }
    if (!this.readOnly && this.sel.hasSel()) {
      const [s, end] = this.sel.norm();
      if (cmp(pos, s) >= 0 && cmp(pos, end) < 0) {
        const startX = e.clientX;
        const startY = e.clientY;
        const originalAnchor = { ...this.sel.anchor };
        const originalCaret = { ...this.sel.caret };
        let copy = this.isCtrlPressed(e);
        let dragging = false;
        let drop: Pos | null = null;
        const updateSelectionDrag = (ev: MouseEvent) => {
          if (!dragging && (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3)) {
            dragging = true;
          }
          if (!dragging) return;
          const next = this.posFromPoint(ev.clientX, ev.clientY);
          if (!next) return;
          drop = next;
          copy = this.isCtrlPressed(ev);
          this.showDragCaret(next);
        };
        const cleanupSelectionDrag = () => {
          window.removeEventListener("mousemove", updateSelectionDrag);
          window.removeEventListener("mouseup", upSelection);
          window.removeEventListener("blur", cancelSelectionDrag);
          if (this.dragCleanup === cleanupSelectionDrag) this.dragCleanup = null;
          this.clearDragCaret();
        };
        const cancelSelectionDrag = () => {
          cleanupSelectionDrag();
        };
        const upSelection = (ev: MouseEvent) => {
          try {
            updateSelectionDrag(ev);
            if (dragging) {
              if (!drop || (cmp(drop, s) >= 0 && cmp(drop, end) <= 0)) {
                this.sel.anchor = originalAnchor;
                this.sel.caret = originalCaret;
                this.render();
                this.notifyCursor();
                return;
              }
              void this.moveSelection(s, end, drop, copy)
                .catch((error) => this.reportActionError("選択範囲を移動またはコピーできませんでした", error));
            } else {
              this.moveTo(pos, false);
            }
          } catch (error) {
            void this.reportActionError("選択範囲を移動またはコピーできませんでした", error);
          } finally {
            cleanupSelectionDrag();
          }
        };
        this.dragCleanup = cleanupSelectionDrag;
        window.addEventListener("mousemove", updateSelectionDrag);
        window.addEventListener("mouseup", upSelection);
        window.addEventListener("blur", cancelSelectionDrag);
        return;
      }
    }
    if (e.detail === 2) {
      const text = this.lineCache.peek(pos.line) ?? "";
      const bounds = wordBounds(text, pos.col);
      if (bounds) {
        this.moveTo({ line: pos.line, col: bounds.start }, false);
        this.moveTo({ line: pos.line, col: bounds.end }, true);
      }
      return;
    }
    this.moveTo(pos, e.shiftKey);
    const move = (ev: MouseEvent) => {
      const hit = document.elementFromPoint?.(ev.clientX, ev.clientY);
      const p = hit?.closest(".ve-gutter")
        ? { line: this.lineFromGutterY(ev.clientY), col: 0 }
        : this.posFromPoint(ev.clientX, ev.clientY);
      if (p) this.moveTo(p, true);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", cancel);
    };
    const up = () => cleanup();
    const cancel = () => cleanup();
    window.addEventListener("blur", cancel);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  private isCtrlPressed(e: MouseEvent): boolean {
    return e.ctrlKey || e.getModifierState("Control") || this.ctrlDown;
  }

  private posFromPoint(cx: number, cy: number): Pos | null {
    const hit = document.elementFromPoint?.(cx, cy);
    if (hit?.closest(".ve-gutter")) return null;
    if (this.wrap) {
      const target = hit?.closest<HTMLElement>(".ve-line");
      if (!target?.dataset.line) {
        // 行のない空白 (新規メモの本文下など) でもクリックを捨てず、文書末尾へ置く。
        const line = this.lineCount - 1;
        const text = this.lineCache.peek(line) ?? "";
        return { line, col: charLen(text) };
      }
      const line = Number(target.dataset.line);
      const point = document.caretPositionFromPoint?.(cx, cy);
      const text = this.displayLineText(line);
      if (point?.offsetNode === target.firstChild) {
        return { line, col: u16ToChar(text, point.offset) };
      }
      const legacy = (document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      }).caretRangeFromPoint?.(cx, cy);
      if (legacy?.startContainer === target.firstChild) {
        return { line, col: u16ToChar(text, legacy.startOffset) };
      }
      return { line, col: this.posFromLineAndX(line, cx, text).col };
    }
    const rect = this.scroll.getBoundingClientRect();
    // scaleMode では画面上の行は常に viewTopLine を基準に行高の間隔で並ぶため、
    // 画面相対オフセットのみで行番号を求める (絶対 px 密度には依存しない)。
    const rel = cy - rect.top;
    const line = this.metrics.scaleMode
      ? this.viewTopLine + Math.floor(rel / this.metrics.lineHeight)
      : Math.floor((rel + this.scroll.scrollTop) / this.metrics.lineHeight);
    const clamped = Math.max(0, Math.min(this.lineCount - 1, line));
    const s = this.lineCache.peek(clamped) !== undefined ? this.displayLineText(clamped) : undefined;
    return this.posFromLineAndX(clamped, cx, s);
  }

  private posFromLineAndX(line: number, cx: number, s: string | undefined): Pos {
    if (s === undefined) return { line, col: 0 };
    const lineEl = this.lineElem(line);
    if (!lineEl) return { line, col: 0 };
    const lr = lineEl.getBoundingClientRect();
    const col = this.xToCol(lineEl, s, cx - lr.left);
    return { line, col: Math.max(0, Math.min(charLen(s), col)) };
  }

  // ---- 右クリックメニュー ----
  private onContextMenu(e: MouseEvent, pos = this.posFromPoint(e.clientX, e.clientY)) {
    e.preventDefault();
    if (pos && !this.sel.contains(pos)) this.moveTo(pos, false);
    this.focus();
    const items: MenuItem[] = [];
    const commandPath = this.externalFilePath;
    const hasOpenItems = Boolean(commandPath && (
      this.revealInExplorer || this.openInNewTab || this.openInNewWindow || this.openAs
    ));
    if (commandPath && this.revealInExplorer) {
      items.push({
        label: MENU_LABELS.explorer,
        iconClass: MENU_ICON.explorer,
        action: () => this.dispatch("エクスプローラで開けませんでした", () => this.revealInExplorer?.(commandPath, false)),
      });
    }
    if (commandPath && this.openInNewTab) {
      items.push({
        label: MENU_LABELS.newTab,
        iconClass: MENU_ICON.newTab,
        sep: Boolean(this.revealInExplorer),
        action: () => this.dispatch("新規タブで開けませんでした", () => this.openInNewTab?.()),
      });
    }
    if (commandPath && this.openInNewWindow) {
      items.push({
        label: MENU_LABELS.newWindow,
        iconClass: MENU_ICON.newWindow,
        action: () => this.dispatch("新規ウィンドウで開けませんでした", () => this.openInNewWindow?.(commandPath)),
      });
    }
    if (commandPath && this.openAs) {
      items.push({
        ...createOpenAsMenu((openAs) => this.dispatch(
          "指定した形式で開けませんでした",
          () => this.openAs?.(openAs),
        )),
      });
    }
    if (!this.readOnly) {
      items.push({ label: "元に戻す", iconClass: MENU_ICON.undo, key: "Ctrl+Z", action: () =>
        this.dispatch("編集を反映できませんでした", () => this.doUndo(false)), sep: hasOpenItems });
      items.push({ label: "やり直し", iconClass: MENU_ICON.redo, key: "Ctrl+Y", action: () =>
        this.dispatch("編集を反映できませんでした", () => this.doUndo(true)) });
      items.push({ label: "切り取り", iconClass: MENU_ICON.cut, key: "Ctrl+X", action: () =>
        this.dispatch("切り取りできませんでした", () => this.copy(true)), sep: true });
    }
    items.push({ label: "コピー", iconClass: MENU_ICON.copy, key: "Ctrl+C", action: () =>
      this.dispatch("クリップボードへコピーできませんでした", () => this.copy(false)), sep: this.readOnly });
    if (!this.readOnly) {
      items.push({ label: "貼り付け", iconClass: MENU_ICON.paste, key: "Ctrl+V", action: () =>
        this.dispatch("クリップボードから貼り付けできませんでした", () => this.paste()) });
      items.push({ label: MENU_LABELS.delete, iconClass: MENU_ICON.delete, action: () => {
        if (this.sel.hasSel()) this.dispatch("編集を反映できませんでした", () => this.deleteSel());
      } });
    }
    items.push({
      label: "すべて選択",
      iconClass: MENU_ICON.selectAll,
      key: "Ctrl+A",
      action: () => this.dispatch("全選択できませんでした", () => this.selectAll()),
    });
    let customStarted = false;
    const addCustomItem = (item: MenuItem) => {
      items.push(customStarted ? item : { ...item, sep: true });
      customStarted = true;
    };
    if (!this.readOnly) {
      if (!this.sel.blockBounds() && selectedMultiLineRange(this.sel.anchor, this.sel.caret)) {
        addCustomItem({
          label: "行頭の一括編集",
          iconClass: MENU_ICON.more,
          sub: [
            {
              label: "連番を追加 (1. )",
              iconClass: MENU_ICON.more,
              action: () => this.dispatch("行頭の連番を追加できませんでした", () => this.mutation.editLinePrefixes("number")),
            },
            {
              label: "箇条書きを追加 (- )",
              iconClass: MENU_ICON.more,
              action: () => this.dispatch("行頭の箇条書きを追加できませんでした", () => this.mutation.editLinePrefixes("dash")),
            },
            {
              label: "箇条書きを追加 (・)",
              iconClass: MENU_ICON.more,
              action: () => this.dispatch("行頭の箇条書きを追加できませんでした", () => this.mutation.editLinePrefixes("bullet")),
            },
            {
              label: "先頭の連番・記号を削除",
              iconClass: MENU_ICON.delete,
              sep: true,
              action: () => this.dispatch("行頭の連番・記号を削除できませんでした", () => this.mutation.editLinePrefixes("remove")),
            },
          ],
        });
      }
      if (this.prepareDiagram && pos) addCustomItem({ label: "図を編集", iconClass: MENU_ICON.image, action: () => this.dispatch("図を編集できませんでした", () => this.editDiagramAt({ ...pos })) });
      const addRegisteredString: MenuItem = {
        label: "選択範囲を登録文字列に追加",
        iconClass: MENU_ICON.registeredString,
        action: () => this.dispatch("登録文字列に追加できませんでした", () => this.addSelectionAsRegisteredString()),
      };
      const registered = loadRegisteredStrings();
      if (registered.length) {
        addCustomItem({
          label: "登録文字列",
          iconClass: MENU_ICON.registeredString,
          sub: [
            ...registered.map((text) => ({
              label: registeredStringLabel(text),
              iconClass: MENU_ICON.registeredString,
              action: () => this.dispatch("登録文字列を挿入できませんでした", () => this.insertText(text)),
              trailing: [
                {
                  label: "⚙",
                  title: "この登録文字列を編集",
                  action: () => this.dispatch("登録文字列を編集できませんでした", () => this.editRegisteredString(text)),
                },
                {
                  label: "×",
                  title: "登録文字列を削除",
                  action: () => this.dispatch("登録文字列を削除できませんでした", async () => {
                    removeRegisteredString(text);
                    await flushSettings();
                  }),
                },
              ],
            })),
            ...(this.sel.hasSel() ? [{ ...addRegisteredString, sep: true }] : []),
          ],
        });
      } else if (this.sel.hasSel()) {
        addCustomItem(addRegisteredString);
      }
    }
    if (this.registeredCommandPath || (this.sel.hasSel() && commandsForKind("string").some((c) => c.outputPreview))) {
      const registeredCommandServices = {
        ...this.registeredCommandPorts,
        run: (title: string, operation: () => void | Promise<unknown>) => this.dispatch(title, operation),
      };
      if (this.registeredCommandPath) {
        const hasFileCommands = commandsForKind("file").length > 0;
        const fileMenu = createRegisteredCommandMenu({ path: this.registeredCommandPath, valueKind: "file" }, registeredCommandServices);
        if (hasFileCommands) fileMenu.label = REGISTERED_COMMAND_LABELS.file;
        if (!this.sel.hasSel() || hasFileCommands) addCustomItem(fileMenu);
      }
      if (this.sel.hasSel()) {
        const [start, end] = this.sel.norm();
        const stringMenu = createRegisteredCommandMenu({
          path: this.registeredCommandPath ?? "",
          value: async () => (this.sel.blockBounds()
            ? (await this.blockText(this.documentGeneration, this.contentRevision)) ?? ""
            : this.lineCache.textInRange(start, end)),
          valueKind: "string",
        }, registeredCommandServices);
        if (commandsForKind("string").length) stringMenu.label = REGISTERED_COMMAND_LABELS.string;
        addCustomItem(stringMenu);
      }
    }
    items.push({
      label: "プレビュー",
      iconClass: MENU_ICON.text,
      action: () => this.dispatch("プレビューを切り替えられませんでした", () => this.togglePreview()),
      sep: true,
    });
    if (commandPath) {
      items.push({
        label: MENU_LABELS.external,
        iconClass: MENU_ICON.external,
        action: () => this.dispatch("Windowsアプリで開けませんでした", () => this.openExternally(commandPath)),
        sep: true,
      });
    }
    showMenu(e.clientX, e.clientY, items);
  }

  private onGutterContextMenu(e: MouseEvent) {
    this.onContextMenu(e, { line: this.lineFromGutterY(e.clientY), col: 0 });
  }

  private async addSelectionAsRegisteredString() {
    const [start, end] = this.sel.norm();
    const selected = await this.lineCache.textInRange(start, end);
    await promptAndSaveRegisteredString(
      this.registeredCommandPorts.promptFields,
      undefined,
      selected,
    );
  }

  private async editRegisteredString(previous: string) {
    await promptAndSaveRegisteredString(this.registeredCommandPorts.promptFields, previous);
  }

  // ---- ガター(行番号) ----
  private lineFromGutterY(cy: number): number {
    if (this.wrap) {
      for (const line of this.inner.querySelectorAll<HTMLElement>(".ve-line")) {
        const rect = line.getBoundingClientRect();
        if (cy >= rect.top && cy < rect.bottom) return Number(line.dataset.line);
      }
    }
    const rect = this.gutter.getBoundingClientRect();
    const rel = cy - rect.top;
    const line = this.metrics.scaleMode
      ? this.viewTopLine + Math.floor(rel / this.metrics.lineHeight)
      : Math.floor((rel + this.scroll.scrollTop) / this.metrics.lineHeight);
    return Math.max(0, Math.min(this.lineCount - 1, line));
  }

  private onGutterMouseDown(e: MouseEvent) {
    if (e.button !== 0 || this.busy) return;
    this.dragCleanup?.();
    e.preventDefault();
    this.focus();
    const generation = this.documentGeneration;
    const clicked = this.lineFromGutterY(e.clientY);
    const startLine = e.shiftKey ? this.sel.anchor.line : clicked;
    let revision = 0;
    const move = (ev: MouseEvent) => {
      if (generation !== this.documentGeneration) {
        cleanup();
        return;
      }
      const hit = document.elementFromPoint?.(ev.clientX, ev.clientY);
      if (!hit || !this.scroll.contains(hit) || hit.closest(".ve-gutter")) {
        update(this.lineFromGutterY(ev.clientY));
      } else {
        const pos = this.posFromPoint(ev.clientX, ev.clientY);
        if (pos) update(pos.line, pos);
      }
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", cancel);
      if (this.dragCleanup === cleanup) this.dragCleanup = null;
    };
    const cancel = () => cleanup();
    const up = () => cleanup();
    this.dragCleanup = cleanup;
    const update = (line: number, pos: Pos | null = null) => {
      if (generation !== this.documentGeneration) {
        cleanup();
        return;
      }
      const current = ++revision;
      const contentRev = this.contentRevision;
      this.dispatch("行選択を更新できませんでした", async () => {
        const wholeLines = !pos || pos.line === startLine;
        const lo = wholeLines ? Math.min(startLine, line) : startLine;
        const hi = wholeLines ? Math.max(startLine, line) : startLine;
        const end = hi + 1 < this.lineCount
          ? { line: hi + 1, col: 0 }
          : { line: hi, col: await this.lineCache.lineLength(hi) };
        if (current !== revision || generation !== this.documentGeneration || contentRev !== this.contentRevision) return;
        this.sel.anchor = wholeLines || pos!.line > startLine ? { line: lo, col: 0 } : end;
        this.moveTo(wholeLines ? end : pos!, true);
      });
    };
    update(clicked);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    window.addEventListener("blur", cancel);
  }

  // ---- 検索 ----
  // 1回のIPC呼び出しで最大この行数だけ走査する。巨大ファイルで一致が見つからない場合でも
  // 呼び出し毎にbackendのMutexを解放するため、その間にスクロール/入力が割り込める。
  private static readonly FIND_BUDGET = 20_000;
  private static readonly REPLACE_BUDGET = 2_000;
  private static readonly REPLACE_WARN_THRESHOLD = 5_000;
  private static readonly FIND_WRAP_MAX_WIDTH = 920;
  private static readonly MAX_HIGHLIGHT_LINE_CHARS = 50_000;
  private static readonly MAX_HIGHLIGHT_HITS_PER_LINE = 200;
  private static readonly HUGE_HIGHLIGHT_DEBOUNCE_MS = 60;

  private async doFind(pat: string, forward: boolean, matchCase: boolean, useRegex = false, wholeWord = false): Promise<boolean> {
    if (this.busy) return false;
    this.cancelActiveDocFind();
    const myGen = ++this.findGen;
    const previousMatch = this.lastFindMatch;
    const p = useRegex ? pat : unescapePattern(pat);
    this.setFindHighlightQuery(p, matchCase, useRegex, wholeWord);
    this.findResults.refresh({ pat: p, matchCase, useRegex, wholeWord }, this.isHuge ? 350 : 80);
    this.lastFindMatch = null;
    if (!p) return false;
    const selectionIsPrevious = previousMatch
      && cmp(this.sel.anchor, previousMatch.start) === 0
      && cmp(this.sel.caret, previousMatch.end) === 0;
    const refiningCurrent = forward && selectionIsPrevious
      && (previousMatch.pat !== p || previousMatch.matchCase !== matchCase || previousMatch.useRegex !== useRegex || previousMatch.wholeWord !== wholeWord);
    let from = forward ? (refiningCurrent ? previousMatch.start : this.sel.norm()[1]) : this.sel.norm()[0];
    if (!refiningCurrent && selectionIsPrevious && cmp(previousMatch.start, previousMatch.end) === 0) {
      const length = await this.lineCache.lineLength(from.line);
      if (myGen !== this.findGen) return false;
      if (forward) from = from.col < length ? { ...from, col: from.col + 1 }
        : from.line + 1 < this.lineCount ? { line: from.line + 1, col: 0 } : { line: 0, col: 0 };
      else from = from.col > 0 ? { ...from, col: from.col - 1 }
        : { line: (from.line + this.lineCount - 1) % this.lineCount, col: await this.lineCache.lineLength((from.line + this.lineCount - 1) % this.lineCount) };
      if (myGen !== this.findGen) return false;
    }
    if (this.doc.docFind) {
      const searchId = ++this.docFindSeq;
      this.activeDocFindId = searchId;
      const outcome = await this.doc.docFind(p, from, forward, matchCase, useRegex, wholeWord, true, searchId);
      if (this.activeDocFindId === searchId) this.activeDocFindId = 0;
      if (myGen !== this.findGen || outcome.kind === "Cancelled") return false;
      if (outcome.kind !== "Found") {
        this.lastFindMatch = null;
        return false;
      }
      this.findBar.setProgress("");
      this.selectAndCenter(outcome.start, outcome.end, false);
      this.lastFindMatch = { start: outcome.start, end: outcome.end, pat: p, matchCase, useRegex, wholeWord };
      return true;
    }
    if (!forward) {
      const r = await this.doc.find(p, from, false, matchCase, useRegex, wholeWord);
      if (myGen !== this.findGen) return false;
      if (!r) { this.lastFindMatch = null; return false; }
      this.selectAndCenter(r.start, r.end, false);
      this.lastFindMatch = { start: r.start, end: r.end, pat: p, matchCase, useRegex, wholeWord };
      return true;
    }
    const outcome = await findForward(
      this.doc,
      p,
      from,
      matchCase,
      VirtualEditor.FIND_BUDGET,
      () => myGen === this.findGen,
      (cursor) => this.findBar.setProgress(
        `検索中… ${findProgressPercent(cursor, from.line, this.lineCount)}%`,
      ),
      useRegex,
      wholeWord,
    );
    if (myGen !== this.findGen) return false;
    if (!outcome || outcome.kind !== "Found") {
      this.lastFindMatch = null;
      return false;
    }
    this.findBar.setProgress("");
    this.selectAndCenter(outcome.start, outcome.end, false);
    this.lastFindMatch = { start: outcome.start, end: outcome.end, pat: p, matchCase, useRegex, wholeWord };
    return true;
  }

  // 現在の選択が直前の検索結果そのものであれば置換してから次を検索する。
  // そうでなければ (まだ何も検索していない等) 次の一致を探すだけに留める。
  private async doReplaceNext(pat: string, rep: string, matchCase: boolean, useRegex = false, wholeWord = false): Promise<boolean> {
    if (this.busy) return false;
    if (this.readOnly) return this.doFind(pat, true, matchCase, useRegex, wholeWord);
    const p = useRegex ? pat : unescapePattern(pat);
    if (!p) return false;
    const generation = this.documentGeneration;
    const m = this.lastFindMatch;
    if (
      m && m.pat === p && m.matchCase === matchCase && m.useRegex === useRegex && m.wholeWord === wholeWord &&
      cmp(this.sel.anchor, m.start) === 0 && cmp(this.sel.caret, m.end) === 0
    ) {
      const r = unescapePattern(rep);
      const replaced = await this.mutation.enqueue(async (isCurrent) => {
        if (!isCurrent() || this.readOnly || this.busy) return false;
        if (
          this.lastFindMatch !== m
          || cmp(this.sel.anchor, m.start) !== 0
          || cmp(this.sel.caret, m.end) !== 0
        ) return false;
        const res = await this.doc.edit(m.start, m.end, this.sel.caret, r, false);
        if (!isCurrent()) return false;
        this.lastFindMatch = null;
        this.applyResult(res, m.start.line, [{ start: m.start, end: m.end, text: r }]);
        if (cmp(m.start, m.end) === 0) {
          this.lastFindMatch = { ...m, start: { ...this.sel.caret }, end: { ...this.sel.caret } };
        }
        this.ensureVisible();
        this.render();
        this.notifyCursor();
        return true;
      }, false);
      if (!replaced || generation !== this.documentGeneration) return false;
    }
    if (generation !== this.documentGeneration) return false;
    return this.doFind(pat, true, matchCase, useRegex, wholeWord);
  }

  private async doReplaceSelection(pat: string, rep: string, matchCase: boolean, useRegex = false, wholeWord = false): Promise<number> {
    if (this.readOnly || this.busy) return 0;
    const usePanel = this.hasPanelSelection();
    if (!usePanel && !this.replacementSelection) return 0;
    const p = useRegex ? pat : unescapePattern(pat);
    if (!p) return 0;
    const r = unescapePattern(rep);
    const selection = this.replacementSelection;

    return this.mutation.enqueue(async (isCurrent) => {
      if (!isCurrent() || this.readOnly || this.busy) return 0;
      const maxSelectionReplaceMatches = 50_000;
      if (this.hasPanelSelection()) {
        const panelQuery = this.findResults.currentQuery;
        if (
          !panelQuery
          || panelQuery.pat !== p
          || panelQuery.matchCase !== matchCase
          || panelQuery.useRegex !== useRegex
          || panelQuery.wholeWord !== wholeWord
        ) {
          return 0;
        }
        const selectedMatches = this.findResults.selectedMatches();
        if (selectedMatches.length > maxSelectionReplaceMatches) {
          await this.onError(
            "選択範囲の置換を実行できませんでした",
            "選択範囲内の一致件数が上限（50,000件）を超えています。すべて置換を使用してください",
          );
          return 0;
        }
        const edits = planMatchReplaceEdits(selectedMatches, r);
        if (edits.length === 0) return 0;
        this.busy = true;
        try {
          const primaryIndex = edits.length - 1;
          const result = await this.doc.editMany(edits, this.sel.caret, primaryIndex);
          if (!isCurrent()) return 0;
          this.findResults.clearSelection();
          this.applyResult({ caret: result.carets[primaryIndex] ?? this.sel.caret, line_count: result.line_count }, edits[0].start.line, edits);
          this.ensureVisible();
          this.render();
          this.notifyCursor();
          return edits.length;
        } finally {
          this.busy = false;
        }
      }
      if (usePanel || !selection) return 0;
      const { start, end, backwards } = selection;
      this.busy = true;
      try {
        const matches = await this.doc.findAllInRange(
          p,
          start.line,
          end.line + 1,
          matchCase,
          useRegex,
          wholeWord,
          maxSelectionReplaceMatches + 1,
        );
        if (!isCurrent()) return 0;
        if (matches.length > maxSelectionReplaceMatches) {
          await this.onError(
            "選択範囲の置換を実行できませんでした",
            "選択範囲内の一致件数が上限（50,000件）を超えています。すべて置換を使用してください",
          );
          return 0;
        }
        const edits = planMatchReplaceEdits(
          matches.filter(match => cmp(match.start, start) >= 0 && cmp(match.end, end) <= 0),
          r,
        );
        if (edits.length === 0) return 0;
        const primaryIndex = edits.length - 1;
        const result = await this.doc.editMany(edits, this.sel.caret, primaryIndex);
        if (!isCurrent()) return 0;
        const updated = transformTrackedRange({ start, end }, edits);
        this.applyResult({ caret: result.carets[primaryIndex] ?? this.sel.caret, line_count: result.line_count }, start.line, edits);
        this.sel.anchor = backwards ? updated.end : updated.start;
        this.sel.caret = backwards ? updated.start : updated.end;
        this.ensureVisible();
        this.render();
        this.notifyCursor();
        return edits.length;
      } finally {
        this.busy = false;
      }
    }, 0);
  }

  private async doReplaceAll(pat: string, rep: string, matchCase: boolean, useRegex = false, wholeWord = false): Promise<number> {
    if (this.readOnly || this.busy) return 0;
    const p = useRegex ? pat : unescapePattern(pat);
    if (!p) return 0;
    const r = unescapePattern(rep);
    return this.mutation.enqueue(async (isCurrent) => {
      if (!isCurrent() || this.readOnly || this.busy) return 0;
      this.busy = true;
      try {
        let warned = false;
        for (;;) {
          if (!isCurrent()) return 0;
          const res = await this.doc.replaceAllChunk(p, r, matchCase, VirtualEditor.REPLACE_BUDGET, useRegex, wholeWord);
          if (!isCurrent()) return 0;
          if (!warned && !res.done && res.count >= VirtualEditor.REPLACE_WARN_THRESHOLD) {
            warned = true;
            const cont = window.confirm(`既に${res.count}件置換しています。続行しますか?`);
            if (!isCurrent()) return 0;
            if (!cont) {
              const fin = await this.doc.replaceAllCancel();
              if (!isCurrent()) return 0;
              this.applyResult(fin, 0);
              this.ensureVisible();
              this.render();
              this.notifyCursor();
              return res.count;
            }
          }
          if (res.done) {
            if (res.count > 0) {
              this.applyResult({ caret: res.caret, line_count: res.line_count }, 0);
              this.ensureVisible();
              this.render();
              this.notifyCursor();
            }
            return res.count;
          }
        }
      } finally {
        this.busy = false;
      }
    }, 0);
  }
}

function el(tag: string, cls: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  return e;
}
