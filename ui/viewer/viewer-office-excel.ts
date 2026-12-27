import type {
  ExcelCell,
  ExcelMergeRange,
  OfficeExcelSheetChunk,
  OfficeExcelWorkbook,
} from "../api";
import { startCsvColumnResize } from "./csv-column-resize";
import {
  EXCEL_AUTO_MAX_PX,
  EXCEL_AUTO_MIN_PX,
  EXCEL_DEFAULT_COL_PX,
  EXCEL_MAX_COL_PX,
  EXCEL_MIN_COL_PX,
  EXCEL_PAGE_COLS,
  EXCEL_PAGE_ROWS,
  excelColumnLabel,
  measureTextWidth,
  sheetVisibilitySuffix,
  type OfficeRenderHost,
} from "./viewer-office-helpers";

export function renderExcel(
  host: OfficeRenderHost,
  workbook: OfficeExcelWorkbook,
  topWarnings: readonly string[],
  sessionId: string,
  generation: number,
): void {
  const contentArea = host.buildShell("excel");
  const root = document.createElement("div");
  root.className = "office-excel";
  host.appendWarnings(root, topWarnings);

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
  host.listeners.signal.addEventListener("abort", () => {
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
    host.appendWarnings(sheetWarningsHost, chunk.warnings);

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
    host.summary.classList.remove("warning");
    host.summary.textContent = sheetMeta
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
    host.reapplyHighlights(false);
  };

  const loadChunk = async (sheetIndex: number, rowStart: number, colStart: number): Promise<boolean> => {
    const chunkGen = ++chunkGeneration;
    pendingSheetIndex = sheetIndex;
    try {
      const next = await host.ports.readSheetRange(
        sessionId,
        sheetIndex,
        Math.max(0, rowStart),
        EXCEL_PAGE_ROWS,
        Math.max(0, colStart),
        EXCEL_PAGE_COLS,
      );
      if (host.isStale(generation) || host.getActiveSessionId() !== sessionId || chunkGen !== chunkGeneration) {
        return false;
      }
      pendingSheetIndex = null;
      renderChunk(next);
      gridWrap.scrollTop = 0;
      return true;
    } catch (error) {
      if (host.isStale(generation) || host.getActiveSessionId() !== sessionId || chunkGen !== chunkGeneration) {
        return false;
      }
      pendingSheetIndex = null;
      host.renderError(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  host.setExcelNavigator({
    getActiveSheetIndex: () => currentSheetIndex,
    ensureCellVisible: async (sheetIndex: number, row: number, col: number): Promise<boolean> => {
      const inRow = row >= currentRowStart && row < currentRowStart + Math.max(1, currentRowCount);
      const inCol = col >= currentColStart && col < currentColStart + Math.max(1, currentColCount);
      if (pendingSheetIndex === null && sheetIndex === currentSheetIndex && inRow && inCol) return true;
      const nextRowStart = Math.floor(row / EXCEL_PAGE_ROWS) * EXCEL_PAGE_ROWS;
      const nextColStart = Math.floor(col / EXCEL_PAGE_COLS) * EXCEL_PAGE_COLS;
      return loadChunk(sheetIndex, nextRowStart, nextColStart);
    },
  });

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
        host.onExcelSheetChanged();
      });
    }, { signal: host.listeners.signal });
    tabs.appendChild(btn);
  }

  prevBtn.addEventListener("click", () => {
    void loadChunk(currentSheetIndex, Math.max(0, currentRowStart - EXCEL_PAGE_ROWS), currentColStart);
  }, { signal: host.listeners.signal });

  nextBtn.addEventListener("click", () => {
    void loadChunk(currentSheetIndex, currentRowStart + EXCEL_PAGE_ROWS, currentColStart);
  }, { signal: host.listeners.signal });

  prevColBtn.addEventListener("click", () => {
    void loadChunk(currentSheetIndex, currentRowStart, Math.max(0, currentColStart - EXCEL_PAGE_COLS));
  }, { signal: host.listeners.signal });

  nextColBtn.addEventListener("click", () => {
    void loadChunk(currentSheetIndex, currentRowStart, currentColStart + EXCEL_PAGE_COLS);
  }, { signal: host.listeners.signal });

  gotoForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const targetRow = Number.parseInt(gotoInput.value, 10);
    if (!Number.isFinite(targetRow) || targetRow < 1) return;
    const clamped = Math.min(Math.max(1, currentTotalRows), targetRow) - 1;
    void loadChunk(currentSheetIndex, clamped, currentColStart);
  }, { signal: host.listeners.signal });

  renderChunk(workbook.initialSheet);
};
