import type {
  ExcelCell,
  ExcelMergeRange,
  ExcelSheetMeta,
  OfficeBlock,
  OfficeExcelSheetChunk,
  OfficeExcelWorkbook,
  OfficeNoteItem,
  OfficePowerPointPresentation,
  OfficePreview,
  OfficeTableRow,
  OfficeTextRun,
  OfficeWordDocument,
} from "./api";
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
  releaseSession: (sessionId: string) => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
  createObjectUrl?: (bytes: Uint8Array, mimeType: string) => string;
  revokeObjectUrl?: (url: string) => void;
}

export interface OfficePreviewController {
  load: () => Promise<boolean>;
  dispose: () => void;
}

const EXCEL_PAGE_ROWS = 200;
const EXCEL_PAGE_COLS = 100;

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

export function createOfficePreviewController(
  host: HTMLElement,
  summary: HTMLElement,
  source: OfficePreviewSource,
  ports: OfficePreviewPorts,
): OfficePreviewController {
  let disposed = false;
  let loadGeneration = 0;
  let activeSessionId: string | null = null;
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

  const releaseActiveSession = () => {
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

  const appendRuns = (parent: HTMLElement, runs: readonly OfficeTextRun[]) => {
    for (const run of runs) {
      if (!run.text && !run.noteRef) continue;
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
        const anchor = document.createElement("a");
        anchor.href = run.linkUrl;
        anchor.className = "office-link";
        anchor.rel = "noopener noreferrer";
        anchor.appendChild(node);
        const href = run.linkUrl;
        anchor.addEventListener("click", (event) => {
          event.preventDefault();
          void ports.openExternalUrl(href).catch(() => {});
        }, { signal: listeners.signal });
        parent.appendChild(anchor);
      } else {
        parent.appendChild(node);
      }
      if (run.noteRef) {
        const sup = document.createElement("sup");
        sup.className = "office-note-ref";
        sup.textContent = run.noteRef;
        parent.appendChild(sup);
      }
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
    void ports.readMedia(sessionId, mediaId).then((buffer) => {
      if (disposed || generation !== loadGeneration || activeSessionId !== sessionId) return;
      const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      const url = mediaAssets.track(createUrl(bytes, mimeType));
      img.src = url;
      img.hidden = false;
      placeholder.remove();
    }).catch(() => {
      if (disposed || generation !== loadGeneration) return;
      placeholder.textContent = `[画像読込失敗: ${mediaId}]`;
    });
  };

  const renderBlocks = (
    container: HTMLElement,
    blocks: readonly OfficeBlock[],
    sessionId: string,
    generation: number,
  ) => {
    let orderedCounter = 0;
    for (const block of blocks) {
      if (block.kind !== "listItem" || !block.ordered) orderedCounter = 0;
      if (block.kind === "heading") {
        const level = Math.min(6, Math.max(1, block.level));
        const h = document.createElement(`h${level}`);
        h.className = "office-heading";
        appendRuns(h, block.runs);
        container.appendChild(h);
      } else if (block.kind === "paragraph") {
        const p = document.createElement("p");
        p.className = "office-paragraph";
        appendRuns(p, block.runs);
        container.appendChild(p);
      } else if (block.kind === "listItem") {
        const item = document.createElement("div");
        item.className = `office-list-item ${block.ordered ? "office-list-ordered" : "office-list-bullet"}`;
        item.style.paddingLeft = `${Math.min(8, block.level) * 18 + 16}px`;
        const marker = document.createElement("span");
        marker.className = "office-list-marker";
        marker.textContent = block.ordered ? `${++orderedCounter}.` : "•";
        const body = document.createElement("span");
        appendRuns(body, block.runs);
        item.append(marker, body);
        container.appendChild(item);
      } else if (block.kind === "table") {
        renderTable(container, block.rows, sessionId, generation);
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
  ) => {
    const wrap = document.createElement("div");
    wrap.className = "office-table-wrap";
    const table = document.createElement("table");
    table.className = "office-table";
    const tbody = document.createElement("tbody");
    for (const row of rows) {
      const tr = document.createElement("tr");
      for (const cell of row.cells) {
        const td = document.createElement(cell.isHeader || row.isHeader ? "th" : "td");
        if (cell.colspan > 1) td.colSpan = cell.colspan;
        if (cell.rowspan > 1) td.rowSpan = cell.rowspan;
        renderBlocks(td, cell.blocks, sessionId, generation);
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
  ) => {
    if (notes.length === 0) return;
    const section = document.createElement("section");
    section.className = "office-notes-section";
    const h = document.createElement("h2");
    h.className = "office-notes-title";
    h.textContent = title;
    section.appendChild(h);
    for (const note of notes) {
      const item = document.createElement("div");
      item.className = "office-note-item";
      const label = document.createElement("div");
      label.className = "office-note-label";
      label.textContent = note.label;
      const body = document.createElement("div");
      body.className = "office-note-body";
      renderBlocks(body, note.blocks, sessionId, generation);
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
    const article = document.createElement("article");
    article.className = "office-word";
    appendWarnings(article, warnings);
    if (doc.blocks.length === 0) {
      const empty = document.createElement("p");
      empty.className = "office-empty";
      empty.textContent = "表示できる本文がありません";
      article.appendChild(empty);
    } else {
      renderBlocks(article, doc.blocks, sessionId, generation);
    }
    renderNotesSection(article, "脚注", doc.footnotes, sessionId, generation);
    renderNotesSection(article, "文末脚注", doc.endnotes, sessionId, generation);
    host.replaceChildren(article);
    summary.classList.remove("warning");
    summary.textContent = `Word (${doc.blocks.length}要素)`;
  };

  const renderExcel = (
    workbook: OfficeExcelWorkbook,
    topWarnings: readonly string[],
    sessionId: string,
    generation: number,
  ) => {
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
    host.replaceChildren(root);

    let currentSheetIndex = workbook.initialSheet.sheetIndex;
    let currentRowStart = workbook.initialSheet.rowStart;
    let currentColStart = workbook.initialSheet.colStart;
    let currentTotalRows = workbook.initialSheet.totalRows;

    const updateTabSelection = () => {
      tabs.querySelectorAll<HTMLButtonElement>("[data-sheet-index]").forEach((btn) => {
        const active = Number(btn.dataset.sheetIndex) === currentSheetIndex;
        btn.setAttribute("aria-selected", String(active));
        btn.classList.toggle("active", active);
      });
    };

    const renderChunk = (chunk: OfficeExcelSheetChunk) => {
      currentSheetIndex = chunk.sheetIndex;
      currentRowStart = chunk.rowStart;
      currentColStart = chunk.colStart;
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
      const thead = document.createElement("thead");
      const headTr = document.createElement("tr");
      const corner = document.createElement("th");
      corner.className = "office-excel-row-header";
      headTr.appendChild(corner);
      for (let c = chunk.colStart; c < colEnd; c += 1) {
        const th = document.createElement("th");
        th.textContent = excelColumnLabel(c);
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
    };

    const loadChunk = async (sheetIndex: number, rowStart: number, colStart: number) => {
      try {
        const next = await ports.readSheetRange(
          sessionId,
          sheetIndex,
          Math.max(0, rowStart),
          EXCEL_PAGE_ROWS,
          Math.max(0, colStart),
          EXCEL_PAGE_COLS,
        );
        if (disposed || generation !== loadGeneration || activeSessionId !== sessionId) return;
        renderChunk(next);
        gridWrap.scrollTop = 0;
      } catch (error) {
        if (disposed || generation !== loadGeneration) return;
        renderError(error instanceof Error ? error.message : String(error));
      }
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
        if (sheet.index === currentSheetIndex) return;
        void loadChunk(sheet.index, 0, 0);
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

  const renderPowerPoint = (
    presentation: OfficePowerPointPresentation,
    warnings: readonly string[],
    sessionId: string,
    generation: number,
  ) => {
    const root = document.createElement("div");
    root.className = "office-ppt";
    appendWarnings(root, warnings);

    if (presentation.slides.length === 0) {
      const empty = document.createElement("p");
      empty.className = "office-empty";
      empty.textContent = "表示できるスライドがありません";
      root.appendChild(empty);
      host.replaceChildren(root);
      summary.classList.remove("warning");
      summary.textContent = "PowerPoint (0スライド)";
      return;
    }

    const toc = document.createElement("nav");
    toc.className = "office-ppt-toc";
    toc.setAttribute("aria-label", "スライド目次");
    const slidesContainer = document.createElement("div");
    slidesContainer.className = "office-ppt-slides";

    for (const slide of presentation.slides) {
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
        card.scrollIntoView({ behavior: "smooth", block: "start" });
      }, { signal: listeners.signal });
      toc.appendChild(tocBtn);

      const header = document.createElement("header");
      header.className = "office-slide-header";
      header.textContent = slide.hidden
        ? `スライド ${slide.slideNumber} (非表示)`
        : `スライド ${slide.slideNumber}`;
      card.appendChild(header);

      const body = document.createElement("div");
      body.className = "office-slide-body";
      renderBlocks(body, slide.blocks, sessionId, generation);
      card.appendChild(body);

      if (slide.notes.length > 0) {
        const notes = document.createElement("aside");
        notes.className = "office-slide-notes";
        const notesTitle = document.createElement("div");
        notesTitle.className = "office-slide-notes-title";
        notesTitle.textContent = "発表者ノート";
        notes.appendChild(notesTitle);
        for (const line of slide.notes) {
          const p = document.createElement("p");
          p.textContent = line;
          notes.appendChild(p);
        }
        card.appendChild(notes);
      }

      slidesContainer.appendChild(card);
    }

    root.append(toc, slidesContainer);
    host.replaceChildren(root);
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
    listeners.abort();
    releaseActiveSession();
  };

  return { load, dispose };
}
