import type {
  ExcelCell,
  ExcelMergeRange,
  ExcelSheetMeta,
  OfficeBlock,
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
  OfficeSlide,
  OfficeTableRow,
  OfficeTextRun,
  OfficeWordDocument,
} from "./api";
import { startCsvColumnResize } from "./csv-column-resize";
import { charToU16 } from "./editor-math";
import { FloatingSearchResultsPanel } from "./floating-search-results";
import { addSearchInputActions } from "./search-input-actions";
import { revokeImageUrl } from "./viewer-image-source";

export interface OfficePreviewSource {
  readonly sourcePath: string | null;
  readonly archivePath: string | null;
  readonly archiveEntry: string | null;
  readonly effectiveExtension: string | null;
  readonly cacheDirectory?: string | null;
}

export interface OfficePreviewPorts {
  readPreview: (
    path: string | null,
    archivePath: string | null,
    archiveEntry: string | null,
    effectiveExtension: string | null,
    cacheDirectory?: string | null,
  ) => Promise<OfficePreview>;
  readSheetRange: (
    sessionId: string,
    sheetIndex: number,
    rowStart: number,
    rowCount: number,
    colStart: number,
    colCount: number,
  ) => Promise<OfficeExcelSheetChunk>;
  readMedia: (sessionId: string, mediaId: string) => Promise<ArrayBuffer>;
  searchOffice?: (sessionId: string, query: OfficeSearchQuery) => Promise<OfficeSearchOutcome>;
  releaseSession: (sessionId: string) => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
  createObjectUrl?: (bytes: Uint8Array, mimeType: string) => string;
  revokeObjectUrl?: (url: string) => void;
}

export interface OfficePreviewController {
  load: () => Promise<boolean>;
  dispose: () => void;
  openFind: () => void;
  closeFind: () => void;
}

const EXCEL_PAGE_ROWS = 200;
const EXCEL_PAGE_COLS = 100;
const EXCEL_DEFAULT_COL_PX = 100;
const EXCEL_MIN_COL_PX = 36;
const EXCEL_MAX_COL_PX = 800;
const EXCEL_AUTO_MIN_PX = 48;
const EXCEL_AUTO_MAX_PX = 480;
const PPT_BASE_STAGE_WIDTH = 960;
const RESULT_ROW_HEIGHT = 26;

export function isAllowedOfficeExternalUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}

function excelColumnLabel(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sheetVisibilitySuffix(visibility: ExcelSheetMeta["visibility"]): string {
  if (visibility === "hidden") return " (非表示)";
  if (visibility === "veryHidden") return " (非表示:詳細)";
  return "";
}

function measureTextWidth(text: string): number {
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.font = "12px sans-serif";
      return ctx.measureText(text).width;
    }
  } catch {
    // jsdom fallback
  }
  return Array.from(text).length * 8;
}

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function unwrapSearchHighlights(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>("mark.office-search-hit").forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    mark.replaceWith(document.createTextNode(mark.textContent ?? ""));
    parent.normalize();
  });
  root.querySelectorAll(".office-excel-cell-hit, .office-excel-cell-hit-active").forEach((el) => {
    el.classList.remove("office-excel-cell-hit", "office-excel-cell-hit-active");
  });
}

function isIgnoredForSearch(node: Node, stopAt: HTMLElement): boolean {
  let cur = node.parentElement;
  while (cur && cur !== stopAt) {
    if (cur.dataset.officeIgnoreSearch === "true") return true;
    cur = cur.parentElement;
  }
  return false;
}

function highlightCharRange(
  root: HTMLElement,
  charStart: number,
  charLen: number,
  active: boolean,
): HTMLElement | null {
  if (charLen <= 0) return null;
  const charEnd = charStart + charLen;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: { node: Text; startU16: number; endU16: number }[] = [];
  let cursor = 0;
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    if (!isIgnoredForSearch(textNode, root)) {
      const value = textNode.nodeValue ?? "";
      const nodeChars = Array.from(value).length;
      const nodeEnd = cursor + nodeChars;
      if (nodeEnd > charStart && cursor < charEnd) {
        const localStart = Math.max(0, charStart - cursor);
        const localEnd = Math.min(nodeChars, charEnd - cursor);
        segments.push({
          node: textNode,
          startU16: charToU16(value, localStart),
          endU16: charToU16(value, localEnd),
        });
      }
      cursor = nodeEnd;
      if (cursor >= charEnd) break;
    }
    current = walker.nextNode();
  }
  let firstMark: HTMLElement | null = null;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg.endU16 <= seg.startU16) continue;
    let targetNode = seg.node;
    if (seg.endU16 < targetNode.length) {
      targetNode.splitText(seg.endU16);
    }
    if (seg.startU16 > 0) {
      targetNode = targetNode.splitText(seg.startU16);
    }
    const mark = document.createElement("mark");
    mark.className = active ? "office-search-hit office-search-hit-active" : "office-search-hit";
    targetNode.parentNode?.insertBefore(mark, targetNode);
    mark.appendChild(targetNode);
    firstMark = mark;
  }
  return firstMark;
}

export function createOfficePreviewController(
  host: HTMLElement,
  summary: HTMLElement,
  source: OfficePreviewSource,
  ports: OfficePreviewPorts,
): OfficePreviewController {
  let disposed = false;
  let loadGeneration = 0;
  let activeSessionId: string | null = null;
  let activeOfficeKind: OfficeKind | null = null;
  let activeResizeObserver: ResizeObserver | null = null;

  const createUrl = ports.createObjectUrl ?? ((bytes: Uint8Array, mimeType: string) =>
    URL.createObjectURL(new Blob([bytes.slice()], { type: mimeType })));
  const revokeUrl = ports.revokeObjectUrl ?? revokeImageUrl;
  const trackedMediaUrls: string[] = [];
  const mediaAssets = {
    track(url: string): string {
      trackedMediaUrls.push(url);
      return url;
    },
    revokeAll() {
      while (trackedMediaUrls.length > 0) {
        const url = trackedMediaUrls.pop();
        if (url) revokeUrl(url);
      }
    },
  };
  const listeners = new AbortController();

  // Excel navigation bridge for cross-sheet / cross-chunk search jumps
  let excelNavigator: {
    getActiveSheetIndex: () => number;
    ensureCellVisible: (sheetIndex: number, row: number, col: number) => Promise<boolean>;
  } | null = null;

  // Search state
  let shellContentEl: HTMLElement | null = null;
  let findBarEl: HTMLElement | null = null;
  let findInputEl: HTMLInputElement | null = null;
  let findCountEl: HTMLElement | null = null;
  let findErrorEl: HTMLElement | null = null;
  let scopeBtnEl: HTMLButtonElement | null = null;
  let matchCase = false;
  let wholeWord = false;
  let useRegex = false;
  let excelScope: OfficeSearchScope = "activeSheet";
  let searchGeneration = 0;
  let searchMatches: OfficeSearchMatch[] = [];
  let searchTruncated = false;
  let activeMatchIndex = -1;

  const resultsPanel = new FloatingSearchResultsPanel({
    classPrefix: "office-search-results",
    ariaLabel: "Officeプレビュー検索結果",
    title: "検索結果",
    onScroll: () => renderResultRows(),
    onKeyDown: (event) => {
      if (!searchMatches.length || !["ArrowDown", "ArrowUp", "Home", "End", "Enter"].includes(event.key)) return;
      event.preventDefault();
      const index = event.key === "Home" ? 0
        : event.key === "End" ? searchMatches.length - 1
        : event.key === "ArrowDown" ? Math.min(searchMatches.length - 1, activeMatchIndex + 1)
        : event.key === "ArrowUp" ? Math.max(0, activeMatchIndex - 1)
        : Math.max(0, activeMatchIndex);
      void jumpToMatch(index);
    },
  });

  const renderResultRows = () => {
    if (!resultsPanel.showing) return;
    const first = Math.max(0, Math.floor(resultsPanel.list.scrollTop / RESULT_ROW_HEIGHT) - 2);
    const last = Math.min(
      searchMatches.length,
      first + Math.ceil((resultsPanel.list.clientHeight || 260) / RESULT_ROW_HEIGHT) + 4,
    );
    const fragment = document.createDocumentFragment();
    for (let i = first; i < last; i += 1) {
      const m = searchMatches[i];
      const row = document.createElement("button");
      row.type = "button";
      row.tabIndex = -1;
      row.className = "office-search-result";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(i === activeMatchIndex));
      row.style.top = `${i * RESULT_ROW_HEIGHT}px`;

      const loc = document.createElement("span");
      loc.className = "office-search-result-location";
      loc.textContent = m.location;
      row.appendChild(loc);

      if (m.hidden) {
        const badge = document.createElement("span");
        badge.className = "office-search-hidden-badge";
        badge.textContent = "非表示";
        row.appendChild(badge);
      }

      const prev = document.createElement("span");
      prev.className = "office-search-result-preview";
      const startU16 = charToU16(m.preview, m.matchStart);
      const endU16 = charToU16(m.preview, m.matchStart + m.matchLen);
      const mark = document.createElement("mark");
      mark.textContent = m.preview.slice(startU16, endU16);
      prev.append(m.preview.slice(0, startU16), mark, m.preview.slice(endU16));
      row.title = `${m.location} ${m.preview}`;
      row.appendChild(prev);

      row.addEventListener("click", () => {
        void jumpToMatch(i);
      });
      fragment.appendChild(row);
    }
    resultsPanel.rows.replaceChildren(fragment);
  };

  const syncFindCount = () => {
    if (!findCountEl) return;
    const pattern = findInputEl?.value ?? "";
    if (!pattern) {
      findCountEl.textContent = "";
      return;
    }
    const suffix = searchTruncated ? "+" : "";
    if (searchMatches.length === 0) {
      findCountEl.textContent = "0件";
    } else {
      const pos = activeMatchIndex >= 0 ? activeMatchIndex + 1 : 0;
      findCountEl.textContent = `${pos} / ${searchMatches.length.toLocaleString()}${suffix}`;
    }
  };

  const reapplyHighlights = (scrollToActive = false) => {
    if (!shellContentEl) return;
    unwrapSearchHighlights(shellContentEl);
    if (searchMatches.length === 0) return;

    const activeSheet = excelNavigator?.getActiveSheetIndex() ?? 0;
    const byElement = new Map<HTMLElement, { charStart: number; charLen: number; active: boolean }[]>();

    for (let i = 0; i < searchMatches.length; i += 1) {
      const m = searchMatches[i];
      let el: HTMLElement | null = null;
      if (m.target.kind === "block") {
        el = shellContentEl.querySelector<HTMLElement>(`[data-search-target="${escapeCssAttrValue(m.target.targetId)}"]`);
      } else if (m.target.kind === "excelCell" && m.target.sheetIndex === activeSheet) {
        el = shellContentEl.querySelector<HTMLElement>(
          `td[data-excel-row="${m.target.row}"][data-excel-col="${m.target.col}"]`,
        );
      }
      if (!el) continue;
      let list = byElement.get(el);
      if (!list) {
        list = [];
        byElement.set(el, list);
      }
      list.push({
        charStart: m.target.charStart,
        charLen: m.target.charLen,
        active: i === activeMatchIndex,
      });
    }

    let activeEl: HTMLElement | null = null;
    for (const [el, ranges] of byElement.entries()) {
      const hasActive = ranges.some((r) => r.active);
      if (el.tagName === "TD") {
        el.classList.add("office-excel-cell-hit");
        if (hasActive) el.classList.add("office-excel-cell-hit-active");
      }
      // Apply from highest offset downward so text splits never shift earlier offsets.
      ranges.sort((a, b) => b.charStart - a.charStart);
      for (const range of ranges) {
        const mark = highlightCharRange(el, range.charStart, range.charLen, range.active);
        if (range.active) activeEl = mark ?? el;
      }
    }

    if (scrollToActive && activeEl) {
      activeEl.scrollIntoView?.({ block: "center", inline: "center" });
    }
  };

  const jumpToMatch = async (index: number) => {
    if (searchMatches.length === 0) return;
    const normalized = ((index % searchMatches.length) + searchMatches.length) % searchMatches.length;
    activeMatchIndex = normalized;
    syncFindCount();
    if (resultsPanel.showing) {
      resultsPanel.list.scrollTop = Math.max(
        0,
        normalized * RESULT_ROW_HEIGHT - resultsPanel.list.clientHeight / 2,
      );
      renderResultRows();
    }
    const jumpGen = searchGeneration;
    const match = searchMatches[normalized];
    if (match.target.kind === "excelCell" && excelNavigator) {
      const visible = await excelNavigator.ensureCellVisible(
        match.target.sheetIndex,
        match.target.row,
        match.target.col,
      );
      if (!visible) return;
    }
    if (disposed || jumpGen !== searchGeneration || activeMatchIndex !== normalized) return;
    reapplyHighlights(true);
  };

  const runSearch = async (jumpFirst: boolean) => {
    const pattern = findInputEl?.value ?? "";
    const gen = ++searchGeneration;
    if (findErrorEl) {
      findErrorEl.textContent = "";
      findErrorEl.hidden = true;
    }
    if (!pattern || !activeSessionId || !ports.searchOffice) {
      searchMatches = [];
      searchTruncated = false;
      activeMatchIndex = -1;
      syncFindCount();
      if (shellContentEl) unwrapSearchHighlights(shellContentEl);
      if (resultsPanel.showing) {
        resultsPanel.status.textContent = "";
        resultsPanel.spacer.style.height = "0px";
        resultsPanel.rows.replaceChildren();
      }
      return;
    }

    const query: OfficeSearchQuery = {
      pattern,
      matchCase,
      wholeWord,
      useRegex,
      scope: activeOfficeKind === "excel" ? excelScope : "all",
      activeSheetIndex: activeOfficeKind === "excel"
        ? (excelNavigator?.getActiveSheetIndex() ?? 0)
        : null,
    };

    try {
      const outcome = await ports.searchOffice(activeSessionId, query);
      if (disposed || gen !== searchGeneration) return;
      if (outcome.patternError) {
        searchMatches = [];
        searchTruncated = false;
        activeMatchIndex = -1;
        if (findErrorEl) {
          findErrorEl.textContent = outcome.patternError;
          findErrorEl.hidden = false;
        }
        syncFindCount();
        if (shellContentEl) unwrapSearchHighlights(shellContentEl);
        if (resultsPanel.showing) {
          resultsPanel.status.textContent = outcome.patternError;
          resultsPanel.spacer.style.height = "0px";
          resultsPanel.rows.replaceChildren();
        }
        return;
      }
      searchMatches = outcome.matches;
      searchTruncated = outcome.truncated;
      activeMatchIndex = -1;
      syncFindCount();
      if (resultsPanel.showing) {
        const suffix = searchTruncated ? "+" : "";
        resultsPanel.status.textContent = `${searchMatches.length.toLocaleString()}${suffix}件`;
        resultsPanel.spacer.style.height = `${searchMatches.length * RESULT_ROW_HEIGHT}px`;
        resultsPanel.list.scrollTop = 0;
        renderResultRows();
      }
      if (jumpFirst && searchMatches.length > 0) {
        await jumpToMatch(0);
      } else {
        reapplyHighlights(false);
      }
    } catch (error) {
      if (disposed || gen !== searchGeneration) return;
      if (findErrorEl) {
        findErrorEl.textContent = error instanceof Error ? error.message : String(error);
        findErrorEl.hidden = false;
      }
    }
  };

  const openFind = () => {
    if (!findBarEl || !findInputEl) return;
    findBarEl.hidden = false;
    findInputEl.focus();
    findInputEl.select();
  };

  const closeFind = () => {
    if (findBarEl) findBarEl.hidden = true;
    resultsPanel.close();
    searchGeneration += 1;
    searchMatches = [];
    searchTruncated = false;
    activeMatchIndex = -1;
    if (shellContentEl) unwrapSearchHighlights(shellContentEl);
    syncFindCount();
  };

  const buildShell = (
    kind: OfficeKind,
    leftToolbarSlot?: HTMLElement,
  ): HTMLElement => {
    activeOfficeKind = kind;
    const shell = document.createElement("div");
    shell.className = "office-shell";

    const toolbar = document.createElement("div");
    toolbar.className = "office-toolbar";
    const left = document.createElement("div");
    left.className = "office-toolbar-left";
    if (leftToolbarSlot) left.appendChild(leftToolbarSlot);
    const right = document.createElement("div");
    right.className = "office-toolbar-right";
    const searchToggle = document.createElement("button");
    searchToggle.type = "button";
    searchToggle.className = "office-btn office-search-open-btn";
    searchToggle.textContent = "検索";
    searchToggle.title = "プレビュー内を検索 (Ctrl+F)";
    searchToggle.addEventListener("click", () => openFind(), { signal: listeners.signal });
    right.appendChild(searchToggle);
    toolbar.append(left, right);

    const findBar = document.createElement("div");
    findBar.className = "office-findbar";
    findBar.hidden = true;

    const input = document.createElement("input");
    input.type = "text";
    input.className = "office-find-input";
    input.placeholder = "プレビュー内を検索...";
    input.setAttribute("aria-label", "プレビュー内を検索");

    const makeToggle = (label: string, title: string, get: () => boolean, set: (v: boolean) => void) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "office-btn office-find-opt";
      btn.textContent = label;
      btn.title = title;
      btn.setAttribute("aria-pressed", String(get()));
      btn.addEventListener("click", () => {
        set(!get());
        btn.setAttribute("aria-pressed", String(get()));
        btn.classList.toggle("active", get());
        void runSearch(false);
      }, { signal: listeners.signal });
      return btn;
    };

    const caseBtn = makeToggle("Aa", "大文字・小文字を区別", () => matchCase, (v) => { matchCase = v; });
    const wordBtn = makeToggle("ab", "単語単位で検索", () => wholeWord, (v) => { wholeWord = v; });
    const regexBtn = makeToggle(".*", "正規表現で検索", () => useRegex, (v) => { useRegex = v; });

    scopeBtnEl = null;
    if (kind === "excel") {
      const scopeBtn = document.createElement("button");
      scopeBtn.type = "button";
      scopeBtn.className = "office-btn office-find-scope";
      scopeBtn.dataset.officeSearchScope = excelScope;
      const syncScopeLabel = () => {
        scopeBtn.dataset.officeSearchScope = excelScope;
        scopeBtn.textContent = excelScope === "all" ? "全シート" : "選択中シート";
        scopeBtn.title = "検索範囲を切り替え（選択中シート ⇔ 全シート）";
        scopeBtn.classList.toggle("active", excelScope === "all");
      };
      syncScopeLabel();
      scopeBtn.addEventListener("click", () => {
        excelScope = excelScope === "all" ? "activeSheet" : "all";
        syncScopeLabel();
        void runSearch(false);
      }, { signal: listeners.signal });
      scopeBtnEl = scopeBtn;
    }

    const countEl = document.createElement("span");
    countEl.className = "office-find-count";
    countEl.setAttribute("role", "status");

    const stepMatch = (forward: boolean) => {
      if (searchMatches.length === 0) {
        void runSearch(true);
        return;
      }
      const nextIndex = activeMatchIndex < 0
        ? (forward ? 0 : searchMatches.length - 1)
        : (forward ? activeMatchIndex + 1 : activeMatchIndex - 1);
      void jumpToMatch(nextIndex);
    };

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "office-btn office-find-prev";
    prevBtn.textContent = "▲";
    prevBtn.title = "前を検索 (Shift+Enter)";
    prevBtn.addEventListener("click", () => stepMatch(false), { signal: listeners.signal });

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "office-btn office-find-next";
    nextBtn.textContent = "▼";
    nextBtn.title = "次を検索 (Enter)";
    nextBtn.addEventListener("click", () => stepMatch(true), { signal: listeners.signal });

    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "office-btn office-find-all";
    allBtn.textContent = "すべて検索";
    allBtn.title = "すべて検索（一覧パネルを開く）";
    allBtn.addEventListener("click", () => {
      if (resultsPanel.showing) {
        resultsPanel.close();
        return;
      }
      const rect = findBar.getBoundingClientRect();
      resultsPanel.open(rect.bottom + 8);
      void runSearch(false);
    }, { signal: listeners.signal });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "office-btn office-find-close";
    closeBtn.textContent = "×";
    closeBtn.title = "検索を閉じる (Esc)";
    closeBtn.addEventListener("click", () => closeFind(), { signal: listeners.signal });

    const errorEl = document.createElement("div");
    errorEl.className = "office-findbar-error";
    errorEl.hidden = true;

    const row = document.createElement("div");
    row.className = "office-findbar-row";
    row.append(input, caseBtn, wordBtn, regexBtn);
    if (scopeBtnEl) row.appendChild(scopeBtnEl);
    row.append(countEl, prevBtn, nextBtn, allBtn, closeBtn);
    findBar.append(row, errorEl);

    addSearchInputActions(input, () => {}, { allowTauriClipboard: false });

    input.addEventListener("input", () => {
      void runSearch(false);
    }, { signal: listeners.signal });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeFind();
      } else if (event.key === "Enter") {
        event.preventDefault();
        stepMatch(!event.shiftKey);
      }
    }, { signal: listeners.signal });

    const contentArea = document.createElement("div");
    contentArea.className = "office-content";

    shell.append(toolbar, findBar, contentArea);
    host.replaceChildren(shell);

    findBarEl = findBar;
    findInputEl = input;
    findCountEl = countEl;
    findErrorEl = errorEl;
    shellContentEl = contentArea;
    return contentArea;
  };

  const releaseActiveSession = () => {
    activeResizeObserver?.disconnect();
    activeResizeObserver = null;
    resultsPanel.close();
    excelNavigator = null;
    mediaAssets.revokeAll();
    if (activeSessionId) {
      const id = activeSessionId;
      activeSessionId = null;
      void ports.releaseSession(id).catch(() => {});
    }
  };

  const renderError = (message: string) => {
    host.replaceChildren();
    const box = document.createElement("div");
    box.className = "office-error";
    const text = document.createElement("p");
    text.className = "office-error-message";
    text.textContent = message;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "office-btn";
    retry.textContent = "再読み込み";
    retry.addEventListener("click", () => {
      void load();
    }, { signal: listeners.signal });
    box.append(text, retry);
    host.appendChild(box);
    summary.classList.add("warning");
    summary.textContent = "Officeプレビューを読み込めません";
  };

  const appendWarnings = (container: HTMLElement, warnings: readonly string[]) => {
    if (warnings.length === 0) return;
    const banner = document.createElement("div");
    banner.className = "office-warnings";
    for (const warning of warnings) {
      const item = document.createElement("div");
      item.className = "office-warning-item";
      item.textContent = warning;
      banner.appendChild(item);
    }
    container.appendChild(banner);
  };

  const appendRuns = (
    parent: HTMLElement,
    runs: readonly OfficeTextRun[],
    signal: AbortSignal = listeners.signal,
  ) => {
    for (const run of runs) {
      if (!run.text && !run.noteRef) continue;
      if (run.text) {
        let node: HTMLElement | Text = document.createTextNode(run.text);
        if (run.bold || run.italic || run.underline || run.strike) {
          const span = document.createElement("span");
          span.textContent = run.text;
          if (run.bold) span.classList.add("office-bold");
          if (run.italic) span.classList.add("office-italic");
          if (run.underline) span.classList.add("office-underline");
          if (run.strike) span.classList.add("office-strike");
          node = span;
        }
        if (isAllowedOfficeExternalUrl(run.linkUrl)) {
          const href = run.linkUrl.trim();
          const anchor = document.createElement("a");
          anchor.href = href;
          anchor.className = "office-link";
          anchor.rel = "noopener noreferrer";
          anchor.appendChild(node);
          anchor.addEventListener("click", (event) => {
            event.preventDefault();
            void ports.openExternalUrl(href).catch(() => {});
          }, { signal });
          parent.appendChild(anchor);
        } else {
          parent.appendChild(node);
        }
      }
      if (run.noteRef) {
        const sup = document.createElement("sup");
        sup.className = "office-note-ref";
        sup.dataset.officeIgnoreSearch = "true";
        sup.textContent = run.noteRef;
        parent.appendChild(sup);
      }
    }
  };

  const OFFICE_MEDIA_LOAD_CONCURRENCY = 3;
  let mediaQueue: Array<() => Promise<void>> = [];
  let mediaInFlight = 0;
  let mediaRenderGeneration = 0;

  const resetMediaLoads = () => {
    mediaRenderGeneration += 1;
    mediaQueue = [];
    mediaAssets.revokeAll();
  };

  const pumpMediaQueue = () => {
    while (mediaInFlight < OFFICE_MEDIA_LOAD_CONCURRENCY && mediaQueue.length > 0) {
      const task = mediaQueue.shift()!;
      mediaInFlight += 1;
      void task().finally(() => {
        mediaInFlight -= 1;
        pumpMediaQueue();
      });
    }
  };

  const queueMediaLoad = (
    img: HTMLImageElement,
    placeholder: HTMLElement,
    sessionId: string,
    mediaId: string,
    mimeType: string,
    generation: number,
  ) => {
    const mediaGen = mediaRenderGeneration;
    mediaQueue.push(async () => {
      if (disposed || generation !== loadGeneration || mediaGen !== mediaRenderGeneration || activeSessionId !== sessionId) {
        return;
      }
      try {
        const buffer = await ports.readMedia(sessionId, mediaId);
        if (disposed || generation !== loadGeneration || mediaGen !== mediaRenderGeneration || activeSessionId !== sessionId) {
          return;
        }
        const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
        const url = mediaAssets.track(createUrl(bytes, mimeType));
        img.src = url;
        img.hidden = false;
        placeholder.remove();
      } catch {
        if (disposed || generation !== loadGeneration || mediaGen !== mediaRenderGeneration) return;
        placeholder.textContent = `[画像読込失敗: ${mediaId}]`;
      }
    });
    pumpMediaQueue();
  };

  const renderBlocks = (
    container: HTMLElement,
    blocks: readonly OfficeBlock[],
    sessionId: string,
    generation: number,
    targetPrefix?: string,
    signal: AbortSignal = listeners.signal,
  ) => {
    let orderedCounter = 0;
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      const blockTarget = targetPrefix ? `${targetPrefix}:b${i}` : undefined;
      if (block.kind !== "listItem" || !block.ordered) orderedCounter = 0;
      if (block.kind === "heading") {
        const level = Math.min(6, Math.max(1, block.level));
        const h = document.createElement(`h${level}`);
        h.className = "office-heading";
        if (blockTarget) h.dataset.searchTarget = blockTarget;
        appendRuns(h, block.runs, signal);
        container.appendChild(h);
      } else if (block.kind === "paragraph") {
        const p = document.createElement("p");
        p.className = "office-paragraph";
        if (blockTarget) p.dataset.searchTarget = blockTarget;
        appendRuns(p, block.runs, signal);
        container.appendChild(p);
      } else if (block.kind === "listItem") {
        const item = document.createElement("div");
        item.className = `office-list-item ${block.ordered ? "office-list-ordered" : "office-list-bullet"}`;
        item.style.paddingLeft = `${Math.min(8, block.level) * 18 + 16}px`;
        const marker = document.createElement("span");
        marker.className = "office-list-marker";
        marker.dataset.officeIgnoreSearch = "true";
        marker.textContent = block.ordered ? `${++orderedCounter}.` : "•";
        const body = document.createElement("span");
        if (blockTarget) body.dataset.searchTarget = blockTarget;
        appendRuns(body, block.runs, signal);
        item.append(marker, body);
        container.appendChild(item);
      } else if (block.kind === "table") {
        renderTable(container, block.rows, sessionId, generation, blockTarget, signal);
      } else if (block.kind === "image") {
        const figure = document.createElement("figure");
        figure.className = "office-image-wrap";
        const placeholder = document.createElement("div");
        placeholder.className = "office-image-placeholder";
        placeholder.textContent = block.alt ? `画像読込中: ${block.alt}` : "画像読込中…";
        const img = document.createElement("img");
        img.className = "office-image";
        img.alt = block.alt;
        img.hidden = true;
        figure.append(placeholder, img);
        container.appendChild(figure);
        queueMediaLoad(img, placeholder, sessionId, block.mediaId, block.mimeType, generation);
      } else if (block.kind === "unsupported") {
        const box = document.createElement("div");
        box.className = "office-unsupported";
        box.textContent = block.label;
        container.appendChild(box);
      }
    }
  };

  const renderTable = (
    container: HTMLElement,
    rows: readonly OfficeTableRow[],
    sessionId: string,
    generation: number,
    targetPrefix?: string,
    signal: AbortSignal = listeners.signal,
  ) => {
    const wrap = document.createElement("div");
    wrap.className = "office-table-wrap";
    const table = document.createElement("table");
    table.className = "office-table";
    const tbody = document.createElement("tbody");
    for (let r = 0; r < rows.length; r += 1) {
      const row = rows[r];
      const tr = document.createElement("tr");
      for (let c = 0; c < row.cells.length; c += 1) {
        const cell = row.cells[c];
        const td = document.createElement(cell.isHeader || row.isHeader ? "th" : "td");
        if (cell.colspan > 1) td.colSpan = cell.colspan;
        if (cell.rowspan > 1) td.rowSpan = cell.rowspan;
        const cellPrefix = targetPrefix ? `${targetPrefix}:r${r}:c${c}` : undefined;
        renderBlocks(td, cell.blocks, sessionId, generation, cellPrefix, signal);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    container.appendChild(wrap);
  };

  const renderNotesSection = (
    container: HTMLElement,
    title: string,
    notes: readonly OfficeNoteItem[],
    sessionId: string,
    generation: number,
    noteKind: "footnote" | "endnote",
  ) => {
    if (notes.length === 0) return;
    const section = document.createElement("section");
    section.className = "office-notes-section";
    const h = document.createElement("h2");
    h.className = "office-notes-title";
    h.textContent = title;
    section.appendChild(h);
    for (let i = 0; i < notes.length; i += 1) {
      const note = notes[i];
      const item = document.createElement("div");
      item.className = "office-note-item";
      const label = document.createElement("div");
      label.className = "office-note-label";
      label.textContent = note.label;
      const body = document.createElement("div");
      body.className = "office-note-body";
      renderBlocks(body, note.blocks, sessionId, generation, `word:${noteKind}:${i}`);
      item.append(label, body);
      section.appendChild(item);
    }
    container.appendChild(section);
  };

  const renderWord = (
    doc: OfficeWordDocument,
    warnings: readonly string[],
    sessionId: string,
    generation: number,
  ) => {
    const contentArea = buildShell("word");
    const viewport = document.createElement("div");
    viewport.className = "office-word-viewport";

    const article = document.createElement("article");
    article.className = "office-word office-word-page";
    const layout = doc.pageLayout;
    if (layout) {
      article.style.setProperty("--office-page-width", `${layout.widthPx}px`);
      article.style.setProperty("--office-page-min-height", `${layout.heightPx}px`);
      article.style.setProperty("--office-page-pad-top", `${layout.marginTopPx}px`);
      article.style.setProperty("--office-page-pad-right", `${layout.marginRightPx}px`);
      article.style.setProperty("--office-page-pad-bottom", `${layout.marginBottomPx}px`);
      article.style.setProperty("--office-page-pad-left", `${layout.marginLeftPx}px`);
    }

    appendWarnings(article, warnings);
    if (doc.blocks.length === 0) {
      const empty = document.createElement("p");
      empty.className = "office-empty";
      empty.textContent = "表示できる本文がありません";
      article.appendChild(empty);
    } else {
      renderBlocks(article, doc.blocks, sessionId, generation, "word:body");
    }
    renderNotesSection(article, "脚注", doc.footnotes, sessionId, generation, "footnote");
    renderNotesSection(article, "文末脚注", doc.endnotes, sessionId, generation, "endnote");
    viewport.appendChild(article);
    contentArea.replaceChildren(viewport);
    summary.classList.remove("warning");
    summary.textContent = `Word (${doc.blocks.length}要素)`;
  };

  const renderExcel = (
    workbook: OfficeExcelWorkbook,
    topWarnings: readonly string[],
    sessionId: string,
    generation: number,
  ) => {
    const contentArea = buildShell("excel");
    const root = document.createElement("div");
    root.className = "office-excel";
    appendWarnings(root, topWarnings);

    const toolbar = document.createElement("div");
    toolbar.className = "office-excel-toolbar";
    const tabs = document.createElement("div");
    tabs.className = "office-sheet-tabs";
    tabs.setAttribute("role", "tablist");

    const nav = document.createElement("div");
    nav.className = "office-excel-nav";
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "office-btn";
    prevBtn.textContent = "前の200行";
    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "office-btn";
    nextBtn.textContent = "次の200行";
    const prevColBtn = document.createElement("button");
    prevColBtn.type = "button";
    prevColBtn.className = "office-btn";
    prevColBtn.textContent = "前の100列";
    const nextColBtn = document.createElement("button");
    nextColBtn.type = "button";
    nextColBtn.className = "office-btn";
    nextColBtn.textContent = "次の100列";
    const gotoForm = document.createElement("form");
    gotoForm.className = "office-goto-form";
    const gotoInput = document.createElement("input");
    gotoInput.type = "number";
    gotoInput.min = "1";
    gotoInput.className = "office-goto-input";
    gotoInput.placeholder = "行番号";
    const gotoBtn = document.createElement("button");
    gotoBtn.type = "submit";
    gotoBtn.className = "office-btn";
    gotoBtn.textContent = "移動";
    gotoForm.append(gotoInput, gotoBtn);
    const rangeLabel = document.createElement("span");
    rangeLabel.className = "office-range-label";
    nav.append(prevBtn, nextBtn, prevColBtn, nextColBtn, gotoForm, rangeLabel);

    toolbar.append(tabs, nav);
    const sheetWarningsHost = document.createElement("div");
    const gridWrap = document.createElement("div");
    gridWrap.className = "office-excel-grid-wrap";
    root.append(toolbar, sheetWarningsHost, gridWrap);
    contentArea.replaceChildren(root);

    let currentSheetIndex = workbook.initialSheet.sheetIndex;
    let currentRowStart = workbook.initialSheet.rowStart;
    let currentRowCount = workbook.initialSheet.rowCount;
    let currentColStart = workbook.initialSheet.colStart;
    let currentColCount = workbook.initialSheet.colCount;
    let currentTotalRows = workbook.initialSheet.totalRows;
    let chunkGeneration = 0;
    let pendingSheetIndex: number | null = null;
    const colWidthsBySheet = new Map<number, Map<number, number>>();

    const getSheetColMap = (sheetIdx: number) => {
      let map = colWidthsBySheet.get(sheetIdx);
      if (!map) {
        map = new Map<number, number>();
        colWidthsBySheet.set(sheetIdx, map);
      }
      return map;
    };

    const resolveColWidth = (
      sheetIdx: number,
      absCol: number,
      colOffset: number,
      chunk: OfficeExcelSheetChunk,
    ): number => {
      const manual = colWidthsBySheet.get(sheetIdx)?.get(absCol);
      if (manual !== undefined) return manual;
      const fromCol = chunk.colWidths?.[colOffset];
      if (typeof fromCol === "number" && fromCol > 0) return fromCol;
      if (typeof chunk.defaultColWidth === "number" && chunk.defaultColWidth > 0) {
        return chunk.defaultColWidth;
      }
      return EXCEL_DEFAULT_COL_PX;
    };

    const updateTabSelection = () => {
      tabs.querySelectorAll<HTMLButtonElement>("[data-sheet-index]").forEach((btn) => {
        const active = Number(btn.dataset.sheetIndex) === currentSheetIndex;
        btn.setAttribute("aria-selected", String(active));
        btn.classList.toggle("active", active);
      });
    };

    let chunkListeners: AbortController | null = null;
    listeners.signal.addEventListener("abort", () => {
      chunkListeners?.abort();
      chunkListeners = null;
    }, { once: true });

    const renderChunk = (chunk: OfficeExcelSheetChunk) => {
      chunkListeners?.abort();
      chunkListeners = new AbortController();
      const chunkSignal = chunkListeners.signal;
      currentSheetIndex = chunk.sheetIndex;
      currentRowStart = chunk.rowStart;
      currentRowCount = chunk.rowCount;
      currentColStart = chunk.colStart;
      currentColCount = chunk.colCount;
      currentTotalRows = chunk.totalRows;
      updateTabSelection();

      sheetWarningsHost.replaceChildren();
      appendWarnings(sheetWarningsHost, chunk.warnings);

      const shownStart = chunk.totalRows === 0 ? 0 : chunk.rowStart + 1;
      const shownEnd = Math.min(chunk.totalRows, chunk.rowStart + chunk.rowCount);
      const colShownEnd = Math.min(chunk.totalCols, chunk.colStart + chunk.colCount);
      rangeLabel.textContent = chunk.totalRows === 0
        ? "空のシート"
        : `${shownStart}〜${shownEnd}行 / 全${chunk.totalRows}行 (${chunk.totalCols}列)`;
      prevBtn.disabled = chunk.rowStart <= 0;
      nextBtn.disabled = shownEnd >= chunk.totalRows;
      const hasMultiColPages = chunk.totalCols > EXCEL_PAGE_COLS;
      prevColBtn.hidden = !hasMultiColPages;
      nextColBtn.hidden = !hasMultiColPages;
      prevColBtn.disabled = chunk.colStart <= 0;
      nextColBtn.disabled = colShownEnd >= chunk.totalCols;

      const sheetMeta = workbook.sheets[chunk.sheetIndex];
      summary.classList.remove("warning");
      summary.textContent = sheetMeta
        ? `Excel: ${sheetMeta.name}${sheetVisibilitySuffix(sheetMeta.visibility)} (${chunk.totalRows}行×${chunk.totalCols}列)`
        : "Excel";

      if (chunk.totalRows === 0 || chunk.totalCols === 0) {
        const empty = document.createElement("p");
        empty.className = "office-empty";
        empty.textContent = "セルデータがありません";
        gridWrap.replaceChildren(empty);
        return;
      }

      const colEnd = Math.min(chunk.totalCols, chunk.colStart + Math.max(1, chunk.colCount));
      const rowEnd = Math.min(chunk.totalRows, chunk.rowStart + Math.max(1, chunk.rowCount));

      const mergeOrigin = new Map<string, ExcelMergeRange>();
      const mergeCovered = new Set<string>();
      for (const m of chunk.merges) {
        if (m.endRow < chunk.rowStart || m.startRow >= rowEnd || m.endCol < chunk.colStart || m.startCol >= colEnd) {
          continue;
        }
        const sr = Math.max(m.startRow, chunk.rowStart);
        const sc = Math.max(m.startCol, chunk.colStart);
        const er = Math.min(m.endRow, rowEnd - 1);
        const ec = Math.min(m.endCol, colEnd - 1);
        mergeOrigin.set(`${sr}:${sc}`, { startRow: sr, startCol: sc, endRow: er, endCol: ec });
        for (let r = sr; r <= er; r += 1) {
          for (let c = sc; c <= ec; c += 1) {
            if (r !== sr || c !== sc) mergeCovered.add(`${r}:${c}`);
          }
        }
      }

      const rowMap = new Map<number, Map<number, ExcelCell>>();
      for (const row of chunk.rows) {
        const cells = new Map<number, ExcelCell>();
        for (const cell of row.cells) cells.set(cell.col, cell);
        rowMap.set(row.rowIndex, cells);
      }

      const table = document.createElement("table");
      table.className = "office-excel-table";

      const colgroup = document.createElement("colgroup");
      const rowHeaderCol = document.createElement("col");
      rowHeaderCol.className = "office-excel-row-col";
      rowHeaderCol.style.width = "44px";
      colgroup.appendChild(rowHeaderCol);

      const colElements = new Map<number, HTMLTableColElement>();
      for (let c = chunk.colStart; c < colEnd; c += 1) {
        const colEl = document.createElement("col");
        const initialW = resolveColWidth(chunk.sheetIndex, c, c - chunk.colStart, chunk);
        colEl.style.width = `${initialW}px`;
        colEl.dataset.excelCol = String(c);
        colgroup.appendChild(colEl);
        colElements.set(c, colEl);
      }
      table.appendChild(colgroup);

      const thead = document.createElement("thead");
      const headTr = document.createElement("tr");
      const corner = document.createElement("th");
      corner.className = "office-excel-row-header";
      headTr.appendChild(corner);

      for (let c = chunk.colStart; c < colEnd; c += 1) {
        const absCol = c;
        const offset = c - chunk.colStart;
        const th = document.createElement("th");
        th.dataset.excelCol = String(absCol);
        const labelSpan = document.createElement("span");
        labelSpan.className = "office-excel-col-label";
        labelSpan.textContent = excelColumnLabel(absCol);
        const handle = document.createElement("span");
        handle.className = "office-col-resize-handle";
        handle.title = "ドラッグで列幅を調整 / ダブルクリックで自動調整";
        handle.addEventListener("pointerdown", (event) => {
          const colEl = colElements.get(absCol);
          if (!colEl) return;
          const startWidth = Number.parseFloat(colEl.style.width)
            || th.getBoundingClientRect().width
            || resolveColWidth(chunk.sheetIndex, absCol, offset, chunk);
          startCsvColumnResize(event, {
            startWidth,
            startX: event.clientX,
            update: (width) => {
              const clamped = Math.max(EXCEL_MIN_COL_PX, Math.min(EXCEL_MAX_COL_PX, Math.round(width)));
              colEl.style.width = `${clamped}px`;
              getSheetColMap(chunk.sheetIndex).set(absCol, clamped);
            },
            setResizing: (active) => {
              handle.classList.toggle("is-resizing", active);
            },
          });
        }, { signal: chunkSignal });
        handle.addEventListener("dblclick", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const colEl = colElements.get(absCol);
          if (!colEl) return;
          let maxPx = measureTextWidth(excelColumnLabel(absCol));
          table.querySelectorAll<HTMLTableCellElement>(`tbody td[data-excel-col="${absCol}"]`).forEach((td) => {
            if (td.colSpan > 1) return;
            const text = td.textContent ?? "";
            if (!text) return;
            for (const line of text.split(/\r?\n/)) {
              maxPx = Math.max(maxPx, measureTextWidth(line));
            }
          });
          const nextW = Math.max(EXCEL_AUTO_MIN_PX, Math.min(EXCEL_AUTO_MAX_PX, Math.ceil(maxPx) + 24));
          colEl.style.width = `${nextW}px`;
          getSheetColMap(chunk.sheetIndex).set(absCol, nextW);
        }, { signal: chunkSignal });
        th.append(labelSpan, handle);
        headTr.appendChild(th);
      }
      thead.appendChild(headTr);

      const tbody = document.createElement("tbody");
      for (let r = chunk.rowStart; r < rowEnd; r += 1) {
        const tr = document.createElement("tr");
        const rowTh = document.createElement("th");
        rowTh.className = "office-excel-row-header";
        rowTh.textContent = String(r + 1);
        tr.appendChild(rowTh);
        const cells = rowMap.get(r);
        for (let c = chunk.colStart; c < colEnd; c += 1) {
          const key = `${r}:${c}`;
          if (mergeCovered.has(key)) continue;
          const td = document.createElement("td");
          td.dataset.excelRow = String(r);
          td.dataset.excelCol = String(c);
          const merge = mergeOrigin.get(key);
          if (merge) {
            const rs = merge.endRow - merge.startRow + 1;
            const cs = merge.endCol - merge.startCol + 1;
            if (rs > 1) td.rowSpan = rs;
            if (cs > 1) td.colSpan = cs;
          }
          const cell = cells?.get(c);
          if (cell) {
            td.textContent = cell.text;
            if (cell.wrapText) td.classList.add("office-cell-wrap");
            if (cell.bold) td.classList.add("office-bold");
            if (cell.align === "right") td.classList.add("office-align-right");
            else if (cell.align === "center") td.classList.add("office-align-center");
            if (cell.isUncachedFormula) td.classList.add("office-cell-formula");
            if (cell.formula) td.title = `=${cell.formula}`;
          }
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.append(thead, tbody);
      gridWrap.replaceChildren(table);
      reapplyHighlights(false);
    };

    const loadChunk = async (sheetIndex: number, rowStart: number, colStart: number): Promise<boolean> => {
      const chunkGen = ++chunkGeneration;
      pendingSheetIndex = sheetIndex;
      try {
        const next = await ports.readSheetRange(
          sessionId,
          sheetIndex,
          Math.max(0, rowStart),
          EXCEL_PAGE_ROWS,
          Math.max(0, colStart),
          EXCEL_PAGE_COLS,
        );
        if (disposed || generation !== loadGeneration || activeSessionId !== sessionId || chunkGen !== chunkGeneration) {
          return false;
        }
        pendingSheetIndex = null;
        renderChunk(next);
        gridWrap.scrollTop = 0;
        return true;
      } catch (error) {
        if (disposed || generation !== loadGeneration || activeSessionId !== sessionId || chunkGen !== chunkGeneration) {
          return false;
        }
        pendingSheetIndex = null;
        renderError(error instanceof Error ? error.message : String(error));
        return false;
      }
    };

    excelNavigator = {
      getActiveSheetIndex: () => currentSheetIndex,
      ensureCellVisible: async (sheetIndex: number, row: number, col: number): Promise<boolean> => {
        const inRow = row >= currentRowStart && row < currentRowStart + Math.max(1, currentRowCount);
        const inCol = col >= currentColStart && col < currentColStart + Math.max(1, currentColCount);
        if (pendingSheetIndex === null && sheetIndex === currentSheetIndex && inRow && inCol) return true;
        const nextRowStart = Math.floor(row / EXCEL_PAGE_ROWS) * EXCEL_PAGE_ROWS;
        const nextColStart = Math.floor(col / EXCEL_PAGE_COLS) * EXCEL_PAGE_COLS;
        return loadChunk(sheetIndex, nextRowStart, nextColStart);
      },
    };

    for (const sheet of workbook.sheets) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "office-sheet-tab";
      if (sheet.visibility !== "visible") btn.classList.add("office-sheet-hidden");
      btn.dataset.sheetIndex = String(sheet.index);
      btn.setAttribute("role", "tab");
      btn.textContent = `${sheet.name}${sheetVisibilitySuffix(sheet.visibility)}`;
      btn.addEventListener("click", () => {
        if (sheet.index === currentSheetIndex) {
          if (pendingSheetIndex !== null && pendingSheetIndex !== sheet.index) {
            chunkGeneration += 1;
            pendingSheetIndex = null;
          }
          return;
        }
        void loadChunk(sheet.index, 0, 0).then((applied) => {
          if (!applied) return;
          if (excelScope === "activeSheet" && findBarEl && !findBarEl.hidden && findInputEl?.value) {
            void runSearch(false);
          }
        });
      }, { signal: listeners.signal });
      tabs.appendChild(btn);
    }

    prevBtn.addEventListener("click", () => {
      void loadChunk(currentSheetIndex, Math.max(0, currentRowStart - EXCEL_PAGE_ROWS), currentColStart);
    }, { signal: listeners.signal });

    nextBtn.addEventListener("click", () => {
      void loadChunk(currentSheetIndex, currentRowStart + EXCEL_PAGE_ROWS, currentColStart);
    }, { signal: listeners.signal });

    prevColBtn.addEventListener("click", () => {
      void loadChunk(currentSheetIndex, currentRowStart, Math.max(0, currentColStart - EXCEL_PAGE_COLS));
    }, { signal: listeners.signal });

    nextColBtn.addEventListener("click", () => {
      void loadChunk(currentSheetIndex, currentRowStart, currentColStart + EXCEL_PAGE_COLS);
    }, { signal: listeners.signal });

    gotoForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const targetRow = Number.parseInt(gotoInput.value, 10);
      if (!Number.isFinite(targetRow) || targetRow < 1) return;
      const clamped = Math.min(Math.max(1, currentTotalRows), targetRow) - 1;
      void loadChunk(currentSheetIndex, clamped, currentColStart);
    }, { signal: listeners.signal });

    renderChunk(workbook.initialSheet);
  };

  const canUseSlideCanvas = (
    slide: OfficeSlide,
    presentation: OfficePowerPointPresentation,
  ): boolean => (
    presentation.slideWidthEmu > 0
    && presentation.slideHeightEmu > 0
    && slide.elements.length > 0
    && slide.elements.every((el) => el.bounds !== null)
  );

  const renderPowerPoint = (
    presentation: OfficePowerPointPresentation,
    warnings: readonly string[],
    sessionId: string,
    generation: number,
  ) => {
    let viewMode: "slides" | "text" = "slides";
    let zoomMode: "fit" | "manual" = "fit";
    let manualZoom = 1.0;

    const pptControls = document.createElement("div");
    pptControls.className = "office-ppt-controls";

    const slidesModeBtn = document.createElement("button");
    slidesModeBtn.type = "button";
    slidesModeBtn.className = "office-btn active";
    slidesModeBtn.dataset.pptMode = "slides";
    slidesModeBtn.textContent = "スライド表示";
    slidesModeBtn.setAttribute("aria-pressed", "true");

    const textModeBtn = document.createElement("button");
    textModeBtn.type = "button";
    textModeBtn.className = "office-btn";
    textModeBtn.dataset.pptMode = "text";
    textModeBtn.textContent = "テキスト表示";
    textModeBtn.setAttribute("aria-pressed", "false");

    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "office-btn";
    zoomOutBtn.textContent = "−";
    zoomOutBtn.title = "縮小";

    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "office-btn";
    zoomInBtn.textContent = "+";
    zoomInBtn.title = "拡大";

    const zoomFitBtn = document.createElement("button");
    zoomFitBtn.type = "button";
    zoomFitBtn.className = "office-btn active";
    zoomFitBtn.textContent = "幅に合わせる";

    const zoomLabel = document.createElement("span");
    zoomLabel.className = "office-ppt-zoom-label";
    zoomLabel.textContent = "幅";

    pptControls.append(slidesModeBtn, textModeBtn, zoomOutBtn, zoomInBtn, zoomFitBtn, zoomLabel);

    const contentArea = buildShell("powerpoint", pptControls);
    const root = document.createElement("div");
    root.className = "office-ppt";
    appendWarnings(root, warnings);

    if (presentation.slides.length === 0) {
      const empty = document.createElement("p");
      empty.className = "office-empty";
      empty.textContent = "表示できるスライドがありません";
      root.appendChild(empty);
      contentArea.replaceChildren(root);
      summary.classList.remove("warning");
      summary.textContent = "PowerPoint (0スライド)";
      return;
    }

    const toc = document.createElement("nav");
    toc.className = "office-ppt-toc";
    toc.setAttribute("aria-label", "スライド目次");
    const slidesContainer = document.createElement("div");
    slidesContainer.className = "office-ppt-slides";
    root.append(toc, slidesContainer);
    contentArea.replaceChildren(root);

    const baseStageHeight = Math.max(
      120,
      Math.round(
        PPT_BASE_STAGE_WIDTH
        * (presentation.slideHeightEmu > 0 && presentation.slideWidthEmu > 0
          ? presentation.slideHeightEmu / presentation.slideWidthEmu
          : 9 / 16),
      ),
    );

    const updateStageScales = () => {
      const availWidth = Math.max(240, (slidesContainer.clientWidth || 720) - 36);
      const fitScale = availWidth / PPT_BASE_STAGE_WIDTH;
      const scale = zoomMode === "fit" ? fitScale : fitScale * manualZoom;
      zoomLabel.textContent = zoomMode === "fit" ? "幅" : `${Math.round(manualZoom * 100)}%`;
      slidesContainer.querySelectorAll<HTMLElement>(".office-ppt-stage-outer").forEach((outer) => {
        outer.style.width = `${Math.round(PPT_BASE_STAGE_WIDTH * scale)}px`;
        outer.style.height = `${Math.round(baseStageHeight * scale)}px`;
        const stage = outer.querySelector<HTMLElement>(".office-ppt-stage");
        if (stage) {
          stage.style.transform = `scale(${scale})`;
        }
      });
    };

    const syncControls = () => {
      const isSlides = viewMode === "slides";
      slidesModeBtn.classList.toggle("active", isSlides);
      slidesModeBtn.setAttribute("aria-pressed", String(isSlides));
      textModeBtn.classList.toggle("active", !isSlides);
      textModeBtn.setAttribute("aria-pressed", String(!isSlides));
      zoomOutBtn.disabled = !isSlides;
      zoomInBtn.disabled = !isSlides;
      zoomFitBtn.disabled = !isSlides;
      zoomFitBtn.classList.toggle("active", zoomMode === "fit");
    };

    let slideListeners: AbortController | null = null;
    listeners.signal.addEventListener("abort", () => {
      slideListeners?.abort();
      slideListeners = null;
    }, { once: true });

    const renderSlides = () => {
      slideListeners?.abort();
      slideListeners = new AbortController();
      const slideSignal = slideListeners.signal;
      resetMediaLoads();
      toc.replaceChildren();
      slidesContainer.replaceChildren();
      slidesContainer.classList.toggle("office-ppt-mode-slides", viewMode === "slides");
      slidesContainer.classList.toggle("office-ppt-mode-text", viewMode === "text");

      for (let sIdx = 0; sIdx < presentation.slides.length; sIdx += 1) {
        const slide = presentation.slides[sIdx];
        const cardId = `office-slide-${slide.slideNumber}`;
        const tocBtn = document.createElement("button");
        tocBtn.type = "button";
        tocBtn.className = "office-ppt-toc-item";
        if (slide.hidden) tocBtn.classList.add("office-slide-hidden");
        tocBtn.textContent = slide.title
          ? `${slide.slideNumber}. ${slide.title}`
          : `スライド ${slide.slideNumber}`;
        const card = document.createElement("section");
        card.id = cardId;
        card.className = "office-slide-card";
        if (slide.hidden) card.classList.add("office-slide-hidden");
        tocBtn.addEventListener("click", () => {
          card.scrollIntoView?.({ behavior: "smooth", block: "start" });
        }, { signal: slideSignal });
        toc.appendChild(tocBtn);

        const header = document.createElement("header");
        header.className = "office-slide-header";
        const useCanvas = viewMode === "slides" && canUseSlideCanvas(slide, presentation);
        const fallbackNote = viewMode === "slides" && !useCanvas && slide.elements.length > 0
          ? " (テキスト表示フォールバック)"
          : "";
        header.textContent = `${slide.hidden ? `スライド ${slide.slideNumber} (非表示)` : `スライド ${slide.slideNumber}`}${fallbackNote}`;
        card.appendChild(header);

        if (useCanvas) {
          const outer = document.createElement("div");
          outer.className = "office-ppt-stage-outer";
          const stage = document.createElement("div");
          stage.className = "office-ppt-stage";
          stage.style.width = `${PPT_BASE_STAGE_WIDTH}px`;
          stage.style.height = `${baseStageHeight}px`;

          for (const el of slide.elements) {
            if (!el.bounds) continue;
            const box = document.createElement("div");
            box.className = "office-ppt-element";
            const leftPct = (el.bounds.xEmu / presentation.slideWidthEmu) * 100;
            const topPct = (el.bounds.yEmu / presentation.slideHeightEmu) * 100;
            const widthPct = (el.bounds.widthEmu / presentation.slideWidthEmu) * 100;
            const heightPct = (el.bounds.heightEmu / presentation.slideHeightEmu) * 100;
            box.style.left = `${leftPct}%`;
            box.style.top = `${topPct}%`;
            box.style.width = `${widthPct}%`;
            box.style.height = `${heightPct}%`;
            renderBlocks(box, el.blocks, sessionId, generation, `ppt:${sIdx}:e${el.elementIndex}`, slideSignal);
            stage.appendChild(box);
          }
          outer.appendChild(stage);
          card.appendChild(outer);
        } else {
          const body = document.createElement("div");
          body.className = "office-slide-body";
          for (const el of slide.elements) {
            renderBlocks(body, el.blocks, sessionId, generation, `ppt:${sIdx}:e${el.elementIndex}`, slideSignal);
          }
          card.appendChild(body);
        }

        if (slide.notes.length > 0) {
          const notes = document.createElement("aside");
          notes.className = "office-slide-notes";
          const notesTitle = document.createElement("div");
          notesTitle.className = "office-slide-notes-title";
          notesTitle.textContent = "発表者ノート";
          notes.appendChild(notesTitle);
          for (let nIdx = 0; nIdx < slide.notes.length; nIdx += 1) {
            const p = document.createElement("p");
            p.dataset.searchTarget = `ppt:${sIdx}:n${nIdx}`;
            p.textContent = slide.notes[nIdx];
            notes.appendChild(p);
          }
          card.appendChild(notes);
        }

        slidesContainer.appendChild(card);
      }

      syncControls();
      if (viewMode === "slides") updateStageScales();
      reapplyHighlights(false);
    };

    slidesModeBtn.addEventListener("click", () => {
      if (viewMode === "slides") return;
      viewMode = "slides";
      renderSlides();
    }, { signal: listeners.signal });

    textModeBtn.addEventListener("click", () => {
      if (viewMode === "text") return;
      viewMode = "text";
      renderSlides();
    }, { signal: listeners.signal });

    zoomOutBtn.addEventListener("click", () => {
      zoomMode = "manual";
      manualZoom = Math.max(0.25, Math.round((manualZoom - 0.15) * 100) / 100);
      syncControls();
      updateStageScales();
    }, { signal: listeners.signal });

    zoomInBtn.addEventListener("click", () => {
      zoomMode = "manual";
      manualZoom = Math.min(3.0, Math.round((manualZoom + 0.15) * 100) / 100);
      syncControls();
      updateStageScales();
    }, { signal: listeners.signal });

    zoomFitBtn.addEventListener("click", () => {
      zoomMode = "fit";
      manualZoom = 1.0;
      syncControls();
      updateStageScales();
    }, { signal: listeners.signal });

    if (typeof ResizeObserver !== "undefined") {
      activeResizeObserver = new ResizeObserver(() => {
        if (!disposed && viewMode === "slides") updateStageScales();
      });
      activeResizeObserver.observe(slidesContainer);
    }

    renderSlides();
    summary.classList.remove("warning");
    summary.textContent = `PowerPoint (${presentation.slides.length}スライド)`;
  };

  const load = async (): Promise<boolean> => {
    const generation = ++loadGeneration;
    releaseActiveSession();
    const loading = document.createElement("div");
    loading.className = "office-loading";
    loading.textContent = "Office文書を読み込み中…";
    host.replaceChildren(loading);
    summary.classList.remove("warning");
    summary.textContent = "読み込み中…";

    try {
      const preview = await ports.readPreview(
        source.sourcePath,
        source.archivePath,
        source.archiveEntry,
        source.effectiveExtension,
        source.cacheDirectory ?? null,
      );
      if (disposed || generation !== loadGeneration) {
        void ports.releaseSession(preview.sessionId).catch(() => {});
        return false;
      }
      activeSessionId = preview.sessionId;
      if (preview.content.kind === "word") {
        renderWord(preview.content.document, preview.warnings, preview.sessionId, generation);
      } else if (preview.content.kind === "excel") {
        renderExcel(preview.content.workbook, preview.warnings, preview.sessionId, generation);
      } else if (preview.content.kind === "powerPoint") {
        renderPowerPoint(preview.content.presentation, preview.warnings, preview.sessionId, generation);
      }
      return true;
    } catch (error) {
      if (disposed || generation !== loadGeneration) return false;
      renderError(error instanceof Error ? error.message : String(error));
      return true;
    }
  };

  const dispose = () => {
    disposed = true;
    loadGeneration += 1;
    searchGeneration += 1;
    listeners.abort();
    releaseActiveSession();
    resultsPanel.dispose();
  };

  return { load, dispose, openFind, closeFind };
}
