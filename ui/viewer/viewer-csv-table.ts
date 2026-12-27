import type { ViewerSelection } from "../api";
import { comparePos } from "../shared/pos";
import {
  CSV_LINE_NUMBER_WIDTH,
  csvCellBoundsForColumn,
  csvCellOffsetAt,
  csvColumnAt,
  parseCsvSource,
  csvSourceOffsetAtPosition,
  csvSourcePositionAtOffset,
  type CsvSourceRow,
} from "./csv-viewer";
import { isCollapsedViewerSelection, type ViewerSelectionWithCaret } from "./viewer-selection";

export const MAX_TABLE_ROWS = 10_000;
export const MAX_TABLE_COLUMNS = 200;

export interface CsvTableRenderOptions {
  text: string;
  delimiter: string;
  collapseDelimiters?: boolean;
  fitWidth?: boolean;
  selection: ViewerSelectionWithCaret | null;
  columnWidths: number[];
  onColumnResize: (
    event: PointerEvent,
    table: HTMLTableElement,
    columns: HTMLTableColElement[],
    columnIndex: number,
  ) => void;
}

export interface CsvTableRenderResult {
  table: HTMLTableElement;
  rows: HTMLTableRowElement[];
  values: string[][];
  maxColumns: number;
  errors: { message: string }[];
}

function csvCellPositions(
  sourceRow: CsvSourceRow,
  columnIndex: number,
  delimiter: string,
  collapseDelimiters: boolean,
) {
  const bounds = csvCellBoundsForColumn(sourceRow.text, columnIndex, delimiter, collapseDelimiters);
  return {
    start: csvSourcePositionAtOffset(sourceRow.text, sourceRow.line, bounds.start),
    end: csvSourcePositionAtOffset(sourceRow.text, sourceRow.line, bounds.end),
  };
}

function appendCsvCaret(
  cell: HTMLElement,
  value: string,
  sourceRow: CsvSourceRow,
  columnIndex: number,
  selection: ViewerSelection | null,
  delimiter: string,
  collapseDelimiters: boolean,
) {
  const rowEnd = csvSourcePositionAtOffset(sourceRow.text, sourceRow.line, sourceRow.text.length);
  const position = selection?.start;
  const positionInRow = position
    && comparePos(position, { line: sourceRow.line, col: 0 }) >= 0
    && comparePos(position, rowEnd) <= 0;
  if (!selection || !isCollapsedViewerSelection(selection) || !positionInRow) {
    cell.textContent = value;
    return;
  }
  const sourceOffset = csvSourceOffsetAtPosition(sourceRow.text, sourceRow.line, selection.start);
  const sourceColumn = csvColumnAt(sourceRow.text, sourceOffset, delimiter, collapseDelimiters);
  if (sourceColumn !== columnIndex) {
    cell.textContent = value;
    return;
  }
  const offset = Math.max(0, Math.min(value.length, csvCellOffsetAt(
    sourceRow.text,
    sourceOffset,
    delimiter,
    collapseDelimiters,
  )));
  const caret = document.createElement("span");
  caret.className = "viewer-caret";
  caret.setAttribute("aria-hidden", "true");
  cell.append(
    document.createTextNode(value.slice(0, offset)),
    caret,
    document.createTextNode(value.slice(offset)),
  );
}

function createCsvColumnGroup(
  table: HTMLTableElement,
  columnCount: number,
  columnWidths: number[],
): HTMLTableColElement[] {
  const group = document.createElement("colgroup");
  const lineNumber = document.createElement("col");
  lineNumber.className = "viewer-line-number-column";
  lineNumber.style.width = `${CSV_LINE_NUMBER_WIDTH}px`;
  group.appendChild(lineNumber);
  const columns = Array.from({ length: columnCount }, (_, index) => {
    const column = document.createElement("col");
    const width = columnWidths[index];
    if (width) column.style.width = width + "px";
    group.appendChild(column);
    return column;
  });
  table.appendChild(group);
  if (columns.length && columnWidths.length >= columns.length) {
    table.style.tableLayout = "fixed";
    table.style.width = CSV_LINE_NUMBER_WIDTH + columnWidths.slice(0, columns.length).reduce((sum, width) => sum + width, 0) + "px";
    table.style.minWidth = "0";
  }
  return columns;
}

export function renderCsvTable(options: CsvTableRenderOptions): CsvTableRenderResult {
  const collapseDelimiters = options.collapseDelimiters === true;
  const parsed = parseCsvSource(options.text, options.delimiter, collapseDelimiters);
  const sourceRows = parsed.rows;
  const values = sourceRows.map((row) => row.values);
  const table = document.createElement("table");
  table.className = "viewer-grid";
  table.classList.toggle("viewer-grid-fit", options.fitWidth === true);
  const body = document.createElement("tbody");
  const fragment = document.createDocumentFragment();
  const rows: HTMLTableRowElement[] = [];
  const maxColumns = values.reduce((max, row) => Math.max(max, row.length), 0);
  const renderedColumns = Math.min(maxColumns, MAX_TABLE_COLUMNS);
  const columns = createCsvColumnGroup(table, renderedColumns, options.columnWidths);
  const maxRowsByCells = Math.max(1, Math.floor(100_000 / Math.max(1, renderedColumns)));
  const renderedRowLimit = Math.min(MAX_TABLE_ROWS, maxRowsByCells);

  values.slice(0, renderedRowLimit).forEach((row, rowIndex) => {
    const sourceRow = sourceRows[rowIndex] ?? { values: row, text: "", line: rowIndex };
    const tr = document.createElement("tr");
    tr.dataset.sourceLine = String(sourceRow.line);
    tr.dataset.sourceCsv = sourceRow.text;
    tr.dataset.delimiter = options.delimiter;
    if (collapseDelimiters) tr.dataset.collapseDelimiters = "1";
    const lineNumber = document.createElement(rowIndex === 0 ? "th" : "td");
    lineNumber.className = "viewer-line-number";
    lineNumber.textContent = String(rowIndex + 1);
    lineNumber.dataset.sourceLine = String(sourceRow.line);
    const selection = options.selection;
    const caretLine = selection?.caret?.line
      ?? (selection && isCollapsedViewerSelection(selection) ? selection.start.line : null);
    lineNumber.classList.toggle("viewer-caret-line-number", sourceRow.line === caretLine);
    tr.appendChild(lineNumber);
    const hasRangeSelection = !!selection && !isCollapsedViewerSelection(selection);
    const rowStart = { line: sourceRow.line, col: 0 };
    const rowEnd = hasRangeSelection
      ? csvSourcePositionAtOffset(sourceRow.text, sourceRow.line, sourceRow.text.length)
      : rowStart;
    const rowOverlapsSelection = hasRangeSelection
      && comparePos(selection!.start, rowEnd) < 0
      && comparePos(selection!.end, rowStart) > 0;
    const rowCellPositions = rowOverlapsSelection
      ? row.slice(0, MAX_TABLE_COLUMNS).map((_, index) => csvCellPositions(sourceRow, index, options.delimiter, collapseDelimiters))
      : null;
    const previousRowColumns = rowIndex > 0
      ? Math.min(values[rowIndex - 1]?.length ?? 0, MAX_TABLE_COLUMNS)
      : null;
    row.slice(0, MAX_TABLE_COLUMNS).forEach((value, columnIndex) => {
      const cell = document.createElement(rowIndex === 0 ? "th" : "td");
      cell.dataset.sourceColumn = String(columnIndex);
      if (previousRowColumns !== null && columnIndex >= previousRowColumns) {
        cell.classList.add("viewer-csv-top-border");
      }
      appendCsvCaret(cell, value, sourceRow, columnIndex, options.selection, options.delimiter, collapseDelimiters);
      const cellPos = rowCellPositions?.[columnIndex];
      const cellSelected = !!cellPos
        && comparePos(selection!.start, cellPos.end) < 0
        && comparePos(selection!.end, cellPos.start) > 0;
      cell.classList.toggle("viewer-source-selected", cellSelected);
      tr.appendChild(cell);
      if (rowIndex === 0 && columns[columnIndex]) {
        const handle = document.createElement("span");
        handle.className = "viewer-column-resizer";
        handle.setAttribute("aria-hidden", "true");
        handle.addEventListener("pointerdown", (event) =>
          options.onColumnResize(event, table, columns, columnIndex));
        cell.appendChild(handle);
      }
    });
    if (rowCellPositions && selection) {
      const selectedCells = rowCellPositions.filter((cellPos) =>
        comparePos(selection.start, cellPos.end) < 0 && comparePos(selection.end, cellPos.start) > 0);
      const rowSelected = selectedCells.length !== 1
        || comparePos(selection.start, selectedCells[0].start) < 0
        || comparePos(selection.end, selectedCells[0].end) > 0;
      tr.classList.toggle("viewer-source-selected", rowSelected);
    } else {
      tr.classList.toggle("viewer-source-selected", false);
    }
    rows.push(tr);
    fragment.appendChild(tr);
  });
  body.appendChild(fragment);
  table.appendChild(body);
  return {
    table,
    rows,
    values,
    maxColumns,
    errors: parsed.errors,
  };
}
