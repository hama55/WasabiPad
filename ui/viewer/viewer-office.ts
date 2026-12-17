import type {
  OfficeKind,
  OfficePreview,
  OfficeSearchMatch,
  OfficeSearchOutcome,
  OfficeSearchQuery,
  OfficeSearchScope,
} from "../api";
import { charToU16 } from "../editor/editor-math";
import { FloatingSearchResultsPanel } from "../editor/floating-search-results";
import { addSearchInputActions } from "../editor/search-input-actions";
import { revokeImageUrl } from "./viewer-image-source";
import { renderWord } from "./viewer-office-document";
import { renderExcel } from "./viewer-office-excel";
import {
  escapeCssAttrValue,
  highlightCharRange,
  isAllowedOfficeExternalUrl,
  unwrapSearchHighlights,
  type ExcelNavigator,
  type OfficeRenderHost,
} from "./viewer-office-helpers";
import { renderPowerPoint } from "./viewer-office-powerpoint";

export { isAllowedOfficeExternalUrl };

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
  ) => Promise<import("../api").OfficeExcelSheetChunk>;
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

const RESULT_ROW_HEIGHT = 26;
const OFFICE_MEDIA_LOAD_CONCURRENCY = 3;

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
  let excelNavigator: ExcelNavigator | null = null;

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


  const renderHost: OfficeRenderHost = {
    summary,
    listeners,
    ports,
    isDisposed: () => disposed,
    isStale: (generation) => disposed || generation !== loadGeneration,
    getActiveSessionId: () => activeSessionId,
    buildShell,
    appendWarnings,
    renderError,
    resetMediaLoads,
    queueMediaLoad,
    reapplyHighlights,
    onExcelSheetChanged: () => {
      if (excelScope === "activeSheet" && findBarEl && !findBarEl.hidden && findInputEl?.value) {
        void runSearch(false);
      }
    },
    setExcelNavigator: (navigator) => {
      excelNavigator = navigator;
    },
    setResizeObserver: (observer) => {
      if (activeResizeObserver) {
        activeResizeObserver.disconnect();
      }
      activeResizeObserver = observer;
    },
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
        renderWord(renderHost, preview.content.document, preview.warnings, preview.sessionId, generation);
      } else if (preview.content.kind === "excel") {
        renderExcel(renderHost, preview.content.workbook, preview.warnings, preview.sessionId, generation);
      } else if (preview.content.kind === "powerPoint") {
        renderPowerPoint(renderHost, preview.content.presentation, preview.warnings, preview.sessionId, generation);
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

