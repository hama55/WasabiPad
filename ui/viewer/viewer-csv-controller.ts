import {
  csvCellBoundsForColumn,
  csvColumnAt,
  CSV_LINE_NUMBER_WIDTH,
  CSV_MIN_COLUMN_WIDTH,
  csvSourceOffsetAtPosition,
  csvSourcePositionAtOffset,
  encodeCsvCell,
  fitCsvColumnWidths,
} from "./csv-viewer";
import { startCsvColumnResize as bindCsvColumnResize } from "./csv-column-resize";
import { comparePos } from "../shared/pos";
import {
  INLINE_PREVIEW_MESSAGES,
  type HostToViewerMessage,
  type ViewerToHostMessage,
} from "../shared/inline-preview-protocol";
import { ViewerChartController } from "./viewer-chart";
import { createViewerChartMenuItem, createViewerDelimiterMenuItem } from "./viewer-context-menu";
import type { ViewerActiveSession, ViewerRenderState, ViewerSessionHost } from "./viewer-controller";
import { MAX_TABLE_COLUMNS, MAX_TABLE_ROWS, renderCsvTable } from "./viewer-csv-table";
import { DEFAULT_CSV_DELIMITER } from "../shared/viewer-delimiter";
import { openViewerDelimiterDialog } from "./viewer-delimiter-dialog";
import { viewerFormatSpec } from "../shared/viewer-formats";
import { scrollViewerCaret, scrollViewerCell } from "./viewer-scroll";
import type { ViewerSelection } from "../api";

export interface ViewerCsvControllerHost extends ViewerSessionHost {
  readonly isInlineViewer: boolean;
  readonly actionButtons: HTMLElement;
  readonly chartPanel: HTMLElement;
  readonly chartTitle: HTMLElement;
  readonly chartCanvas: HTMLCanvasElement;
  readonly chartCloseButton: HTMLElement | null;
  readonly domSignal: AbortSignal;
  getCurrentState(): ViewerRenderState;
  postToParent(message: ViewerToHostMessage): void;
  runOperation(title: string, operation: () => void | Promise<unknown>): void;
  reportError(title: string, error: unknown): void;
  renderCurrentViewer(): Promise<boolean>;
}

export interface ViewerCsvController {
  readonly cellEditor: HTMLTextAreaElement;
  render(text: string, state: ViewerRenderState): boolean;
  onPublished(state: ViewerRenderState, formatOrSourceChanged: boolean, nextEditToken?: number): void;
  onMessage(data: HostToViewerMessage): boolean;
  onClear(): void;
  openDelimiterDialog(): void;
  openChartDialog(): void;
  refreshChart(): void;
  dispose(): void;
}

export function createViewerCsvController(host: ViewerCsvControllerHost): ViewerCsvController {
  const cellEditor = document.createElement("textarea");
  cellEditor.id = "viewer-csv-cell-editor";
  cellEditor.rows = 1;
  cellEditor.wrap = "off";
  cellEditor.hidden = true;
  cellEditor.disabled = true;
  cellEditor.readOnly = true;
  cellEditor.setAttribute("aria-label", "セル編集欄");
  cellEditor.placeholder = "セルを選択";
  host.content.before(cellEditor);

  let delimiter = DEFAULT_CSV_DELIMITER;
  let collapseDelimiters = false;
  let fitWidth = false;
  let rows: string[][] = [];
  let columnWidths: number[] = [];
  let naturalWidths: number[] | null = null;
  let measuredFont = "";
  let lastViewportWidth = 0;
  let editable = false;
  let editToken: number | undefined;
  let selectedCell: HTMLTableCellElement | null = null;
  let closeDelimiterDialog: (() => void) | null = null;

  function resetFitMeasurements() {
    naturalWidths = null;
    measuredFont = "";
    lastViewportWidth = 0;
  }

  function applyColumnWidthsToTable(
    table: HTMLTableElement,
    columns: HTMLTableColElement[],
    widths: number[],
  ) {
    table.style.tableLayout = "fixed";
    table.style.minWidth = "0";
    columns.forEach((column, index) => {
      if (widths[index] !== undefined) column.style.width = `${widths[index]}px`;
    });
    const total = widths.slice(0, columns.length).reduce((sum, value) => sum + value, 0);
    table.style.width = `${CSV_LINE_NUMBER_WIDTH + total}px`;
  }

  function measureNaturalWidths(table: HTMLTableElement, colCount: number): number[] | null {
    if (colCount <= 0) return [];
    const style = getComputedStyle(table);
    const font = `${style.fontSize} ${style.fontFamily}`;
    if (naturalWidths && naturalWidths.length === colCount && measuredFont === font) {
      return naturalWidths;
    }
    const canvas = document.createElement("canvas").getContext("2d");
    if (!canvas) return null;
    canvas.font = font;
    const measured = Array<number>(colCount).fill(CSV_MIN_COLUMN_WIDTH);
    for (const row of rows.slice(0, MAX_TABLE_ROWS)) {
      row.slice(0, colCount).forEach((value, index) => {
        if (measured[index] >= 520) return;
        for (const line of value.split(/\r\n|\r|\n/)) {
          measured[index] = Math.min(520, Math.max(measured[index], Math.ceil(canvas.measureText(line).width) + 20));
        }
      });
    }
    naturalWidths = measured;
    measuredFont = font;
    return measured;
  }

  function applyFitWidth(force = false) {
    if (!fitWidth || host.getCurrentState().format !== "csv") return;
    const viewportWidth = host.content.clientWidth;
    if (viewportWidth <= 0) return;
    if (!force && viewportWidth === lastViewportWidth && columnWidths.length > 0) return;
    const table = host.content.querySelector<HTMLTableElement>(".viewer-grid");
    if (!table) return;
    const columns = [...table.querySelectorAll<HTMLTableColElement>("colgroup > col")].slice(1);
    if (columns.length === 0) return;
    const natural = measureNaturalWidths(table, columns.length);
    if (!natural) return;
    columnWidths = fitCsvColumnWidths(natural, viewportWidth);
    lastViewportWidth = viewportWidth;
    table.classList.add("viewer-grid-fit");
    applyColumnWidthsToTable(table, columns, columnWidths);
  }

  function selectCell(cell: HTMLTableCellElement | null) {
    selectedCell?.classList.remove("viewer-csv-cell-active");
    selectedCell = cell;
    cell?.classList.add("viewer-csv-cell-active");
    const value = (cell?.textContent ?? "").replace(/\r\n|\r/g, "\n");
    if (cellEditor.defaultValue !== value || !cell) cellEditor.value = value;
    cellEditor.defaultValue = value;
    cellEditor.disabled = !cell;
  }

  function scrollRows(tableRows: HTMLElement[], selection: ViewerSelection | null) {
    scrollViewerCaret(tableRows, selection, (row, index) => {
      const sourceLine = Number(row.dataset.sourceLine);
      if (!Number.isFinite(sourceLine)) return { start: index, end: index + 1 };
      const sourceText = row.dataset.sourceCsv ?? "";
      const rowEnd = csvSourcePositionAtOffset(sourceText, sourceLine, sourceText.length);
      return { start: sourceLine, end: Math.max(sourceLine + 1, rowEnd.line + 1) };
    });
    scrollViewerCell(tableRows, selection, (row, current) => {
      const sourceLine = Number(row.dataset.sourceLine);
      const sourceText = row.dataset.sourceCsv ?? "";
      if (!Number.isFinite(sourceLine)) return null;
      const rowStart = { line: sourceLine, col: 0 };
      const rowEnd = csvSourcePositionAtOffset(sourceText, sourceLine, sourceText.length);
      if (comparePos(current.end, rowStart) < 0 || comparePos(current.end, rowEnd) > 0) return null;
      const sourceOffset = csvSourceOffsetAtPosition(sourceText, sourceLine, current.end);
      const column = csvColumnAt(
        sourceText,
        sourceOffset,
        row.dataset.delimiter ?? delimiter,
        row.dataset.collapseDelimiters === "1",
      );
      return row.querySelector<HTMLElement>(`[data-source-column="${column}"]`);
    });
  }

  function startColumnResize(
    event: PointerEvent,
    table: HTMLTableElement,
    columns: HTMLTableColElement[],
    columnIndex: number,
  ) {
    if (event.button !== 0) return;
    const handle = event.currentTarget as HTMLElement;
    const header = handle.parentElement;
    if (!header) return;
    const startWidth = header.getBoundingClientRect().width;
    const startX = event.clientX;
    if (columnWidths.length < columns.length) {
      const cells = [...table.rows[0]?.cells ?? []];
      columnWidths = columns.map((_, index) => columnWidths[index]
        ?? cells[index + 1]?.getBoundingClientRect().width
        ?? startWidth);
    }
    bindCsvColumnResize(event, {
      startWidth,
      startX,
      update: (width) => {
        if (fitWidth) {
          fitWidth = false;
          fitWidthCheckbox.checked = false;
          resetFitMeasurements();
          table.classList.remove("viewer-grid-fit");
        }
        if (!columns[columnIndex]) return;
        columnWidths[columnIndex] = width;
        applyColumnWidthsToTable(table, columns, columnWidths);
      },
      setResizing: (active) => {
        document.body.classList.toggle("viewer-resizing", active);
      },
      onError: (error) => host.reportError("CSV列幅を変更できませんでした", error),
    });
  }

  const chartController = new ViewerChartController({
    panel: host.chartPanel,
    title: host.chartTitle,
    canvas: host.chartCanvas,
    content: host.content,
    run: (operation) => host.runOperation("グラフを描画できませんでした", operation),
    onClose: () => {
      const state = host.getCurrentState();
      if (state.format === "csv") {
        if (fitWidth) applyFitWidth();
        scrollRows([...host.content.querySelectorAll<HTMLTableRowElement>(".viewer-grid tbody > tr")], state.selection);
      }
    },
  });

  function applyDelimiter(value: string, collapse: boolean) {
    if (value === delimiter && collapse === collapseDelimiters) return;
    selectCell(null);
    columnWidths = [];
    resetFitMeasurements();
    delimiter = value;
    collapseDelimiters = collapse;
    if (host.isInlineViewer) {
      host.postToParent({
        type: INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE,
        delimiter: value,
        collapseDelimiters: collapse,
      });
    }
    host.runOperation("ビューを再描画できませんでした", host.renderCurrentViewer);
  }

  function openDelimiterDialog() {
    closeDelimiterDialog?.();
    closeDelimiterDialog = openViewerDelimiterDialog({
      value: delimiter,
      collapseDelimiters,
      onApply: (value, collapse) => {
        applyDelimiter(value, collapse);
      },
    });
  }

  const delimiterActionButton = createViewerDelimiterMenuItem(() => {
    host.runOperation("区切り文字設定を開けませんでした", openDelimiterDialog);
  });
  const chartActionButton = createViewerChartMenuItem(() => {
    host.runOperation("グラフ設定を開けませんでした", () => chartController.openDialog());
  });
  const fitWidthLabel = document.createElement("label");
  fitWidthLabel.dataset.viewerAction = "fit-width";
  const fitWidthCheckbox = document.createElement("input");
  fitWidthCheckbox.type = "checkbox";
  fitWidthCheckbox.checked = fitWidth;
  fitWidthLabel.append(fitWidthCheckbox, "横幅一致");
  fitWidthCheckbox.addEventListener("change", () => {
    host.runOperation("CSV列幅を調整できませんでした", () => {
      fitWidth = fitWidthCheckbox.checked;
      if (fitWidth) {
        lastViewportWidth = 0;
        applyFitWidth(true);
        return;
      }
      columnWidths = [];
      resetFitMeasurements();
      return host.renderCurrentViewer();
    });
  }, { signal: host.domSignal });
  host.actionButtons.replaceChildren(delimiterActionButton, fitWidthLabel, chartActionButton);

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => {
      if (fitWidth && host.getCurrentState().format === "csv") applyFitWidth();
    });
    resizeObserver.observe(host.content);
  }

  host.chartCloseButton?.addEventListener("click", () => {
    host.runOperation("グラフを閉じられませんでした", () => chartController.close());
  }, { signal: host.domSignal });

  host.content.addEventListener("click", (event) => {
    if (host.getCurrentState().format !== "csv" || !(event.target instanceof Element)
      || event.target.closest(".viewer-column-resizer")) return;
    selectCell(event.target.closest<HTMLTableCellElement>(".viewer-grid [data-source-column]"));
    if (selectedCell) cellEditor.value = cellEditor.defaultValue;
  }, { signal: host.domSignal });

  cellEditor.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      cellEditor.value = cellEditor.defaultValue;
      cellEditor.setCustomValidity("");
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && editable) {
      event.preventDefault();
      host.postToParent({ type: INLINE_PREVIEW_MESSAGES.CSV_SAVE_MESSAGE, token: editToken });
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    const cell = selectedCell;
    const row = cell?.parentElement;
    const raw = row?.dataset.sourceCsv;
    if (!editable || !cell || raw === undefined || cellEditor.value === cellEditor.defaultValue) return;
    if (!delimiter && cellEditor.value.includes("\n")) {
      cellEditor.setCustomValidity("区切り文字を指定していない場合、セルに改行を入力できません");
      cellEditor.reportValidity();
      return;
    }
    const { start, end } = csvCellBoundsForColumn(
      raw,
      Number(cell.dataset.sourceColumn),
      delimiter,
      collapseDelimiters,
    );
    host.postToParent({
      type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE,
      token: editToken,
      row: raw,
      line: Number(row?.dataset.sourceLine),
      start,
      end,
      text: encodeCsvCell(cellEditor.value, delimiter, raw.slice(start, end)),
    });
  }, { signal: host.domSignal });

  cellEditor.addEventListener("input", () => cellEditor.setCustomValidity(""), { signal: host.domSignal });

  const session: ViewerActiveSession = {
    id: "csv",
    refreshLayout: () => {
      const state = host.getCurrentState();
      if (state.format === "csv") {
        if (fitWidth) applyFitWidth();
        scrollRows([...host.content.querySelectorAll<HTMLTableRowElement>(".viewer-grid tbody > tr")], state.selection);
      }
      chartController.refresh();
    },
    dispose: () => {
      closeDelimiterDialog?.();
      closeDelimiterDialog = null;
      chartController.clear();
      rows = [];
      resetFitMeasurements();
      selectCell(null);
      cellEditor.hidden = true;
      cellEditor.setCustomValidity("");
    },
  };

  return {
    cellEditor,
    render(text: string, state: ViewerRenderState): boolean {
      const generation = host.beginRender();
      const current = host.getCurrentState();
      const sameSource = state.sourcePath === current.sourcePath
        && state.effectiveExtension === current.effectiveExtension
        && state.archivePath === current.archivePath
        && state.archiveEntry === current.archiveEntry;
      try {
        resetFitMeasurements();
        const rendered = renderCsvTable({
          text,
          delimiter,
          collapseDelimiters,
          fitWidth,
          selection: state.selection,
          columnWidths: state.format === current.format && sameSource ? columnWidths : [],
          onColumnResize: (event, table, columns, columnIndex) => host.runOperation(
            "CSV列幅の変更を開始できませんでした",
            () => startColumnResize(event, table, columns, columnIndex),
          ),
        });
        rows = rendered.values;
        chartController.setRows(rows);
        const line = sameSource ? selectedCell?.parentElement?.dataset.sourceLine : undefined;
        const column = selectedCell?.dataset.sourceColumn;
        host.content.replaceChildren(rendered.table);
        if (fitWidth) applyFitWidth(true);
        const selectedRow = line === undefined ? undefined : rendered.rows.find((row) => row.dataset.sourceLine === line);
        selectCell(selectedRow?.cells[Number(column) + 1] ?? null);
        host.sessions.commit(session);
        host.revokeArchiveAssetUrls();
        scrollRows(rendered.rows, state.selection);

        const truncated = rows.length > rendered.rows.length || rendered.maxColumns > MAX_TABLE_COLUMNS;
        host.summary.classList.toggle("warning", rendered.errors.length > 0);
        host.summary.title = rendered.errors.map((error) => error.message).join("\n");
        host.summary.textContent = `${rows.length.toLocaleString()}行 × ${rendered.maxColumns.toLocaleString()}列${
          truncated ? "（表示上限を超えた部分は省略）" : ""
        }`;
        chartController.refresh();
        return generation === host.getRenderGeneration();
      } finally {
        host.finishRender(generation);
      }
    },
    onPublished(state: ViewerRenderState, formatOrSourceChanged: boolean, nextEditToken?: number) {
      if (nextEditToken !== undefined) editToken = nextEditToken;
      if (formatOrSourceChanged) {
        columnWidths = [];
        resetFitMeasurements();
      }
      cellEditor.hidden = state.format !== "csv" || !!state.externalOutputPath;
      if (cellEditor.hidden) selectCell(null);
    },
    onMessage(data: HostToViewerMessage): boolean {
      if (data.type === INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE) {
        const nextCollapse = data.collapseDelimiters ?? collapseDelimiters;
        if (delimiter === data.delimiter && collapseDelimiters === nextCollapse) return true;
        selectCell(null);
        columnWidths = [];
        resetFitMeasurements();
        delimiter = data.delimiter;
        collapseDelimiters = nextCollapse;
        if (!viewerFormatSpec(host.getCurrentState().format).supportsDelimiter) return true;
        host.runOperation("ビューを再描画できませんでした", host.renderCurrentViewer);
        return true;
      }
      if (data.type === INLINE_PREVIEW_MESSAGES.OPEN_DELIMITER_MESSAGE) {
        if (host.getCurrentState().format === "csv") openDelimiterDialog();
        return true;
      }
      if (data.type === INLINE_PREVIEW_MESSAGES.CSV_EDIT_STATE_MESSAGE) {
        editable = data.editable;
        cellEditor.readOnly = !editable;
        return true;
      }
      return false;
    },
    onClear() {
      session.dispose();
      cellEditor.readOnly = true;
      editToken = undefined;
      editable = false;
    },
    openDelimiterDialog,
    openChartDialog: () => chartController.openDialog(),
    refreshChart: () => chartController.refresh(),
    dispose() {
      try {
        resizeObserver?.disconnect();
        resizeObserver = null;
        closeDelimiterDialog?.();
        closeDelimiterDialog = null;
        chartController.clear();
      } catch (error) {
        console.error("グラフの後始末に失敗しました", error);
      }
    },
  };
}
