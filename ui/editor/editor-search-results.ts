import type { DocSearchAllBatch, DocSearchAllOutcome, DocSearchHit, FindResult } from "../api";
import { isFindShortcut } from "../shared/commands";
import type { SearchHighlightQuery } from "../shared/workspace-search-options";
import { charToU16 } from "./editor-math";
import { FloatingSearchResultsPanel, type FloatingPanelVerticalBounds } from "../shared/floating-search-results";

const ROW_HEIGHT = 26;
const MAX_FALLBACK_PREVIEW_CHARS = 400;
const MAX_TITLE_CHARS = 200;

type MatchItem = FindResult & {
  preview?: string;
  highlight?: [number, number];
};

type DisplayRow =
  | { kind: "single"; line: number; matchIndex: number }
  | { kind: "group"; line: number; matchIndices: number[]; expanded: boolean }
  | { kind: "child"; line: number; matchIndex: number };

function sliceForFallback(text: string, startCol: number, endCol: number): {
  preview: string;
  start: number;
  end: number;
  winStart: number;
  winEnd: number;
  headLen: number;
} {
  if (text.length <= MAX_FALLBACK_PREVIEW_CHARS) {
    const start = charToU16(text, startCol);
    const end = charToU16(text, endCol);
    return { preview: text, start, end, winStart: 0, winEnd: text.length, headLen: 0 };
  }
  const uStart = charToU16(text, startCol);
  const uEnd = charToU16(text, endCol);
  const winStart = Math.max(0, uStart - 40);
  const winEnd = Math.min(text.length, Math.max(uEnd + 80, winStart + 180));
  const head = winStart > 0 ? "…" : "";
  const tail = winEnd < text.length ? "…" : "";
  const body = text.slice(winStart, winEnd);
  return {
    preview: `${head}${body}${tail}`,
    start: uStart - winStart + head.length,
    end: Math.min(body.length, uEnd - winStart) + head.length,
    winStart,
    winEnd,
    headLen: head.length,
  };
}

function appendHighlightedPreview(container: HTMLElement, text: string, ranges: Array<[number, number]>) {
  const valid = ranges
    .map(([s, e]): [number, number] => [Math.max(0, Math.min(text.length, s)), Math.max(0, Math.min(text.length, e))])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (valid.length === 0) {
    container.textContent = text;
    return;
  }
  const merged: Array<[number, number]> = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = valid[i];
    if (curr[0] <= prev[1]) prev[1] = Math.max(prev[1], curr[1]);
    else merged.push(curr);
  }
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) container.append(text.slice(cursor, start));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(start, end);
    container.append(mark);
    cursor = end;
  }
  if (cursor < text.length) container.append(text.slice(cursor));
}

function rowMatchIndices(row: DisplayRow): number[] {
  return row.kind === "group" ? row.matchIndices : [row.matchIndex];
}

export class EditorSearchResults {
  private panel: FloatingSearchResultsPanel;
  private matches: MatchItem[] = [];
  private displayRows: DisplayRow[] = [];
  private collapseByDefault = true;
  private toggledLines = new Set<number>();
  private generation = 0;
  private renderGeneration = 0;
  private searchSeq = 0;
  private activeSearchId = 0;
  private timer: number | undefined;
  private query: SearchHighlightQuery | null = null;
  private selectedIndices = new Set<number>();
  private activeRowIndex = -1;
  private anchorRowIndex = -1;

  constructor(private ports: {
    search: (query: SearchHighlightQuery) => Promise<FindResult[]>;
    searchAll?: (query: SearchHighlightQuery, searchId: number) => Promise<DocSearchAllOutcome>;
    cancelSearch?: (searchId: number) => void;
    line: (line: number) => Promise<string>;
    select: (match: FindResult, query: SearchHighlightQuery) => void;
    onSelectionChange?: (count: number) => void;
    onFocusEditor?: () => void;
  }) {
    this.panel = new FloatingSearchResultsPanel({
      classPrefix: "editor-search-results",
      ariaLabel: "エディタ検索結果",
      multiSelect: true,
      onExpandAll: () => this.expandAllGroups(),
      onCollapseAll: () => this.collapseAllGroups(),
      onStop: () => {
        if (this.activeSearchId > 0) {
          this.ports.cancelSearch?.(this.activeSearchId);
        }
        this.panel.setSearching(false);
      },
      onClose: () => {
        this.cancelActive();
        this.generation++;
        this.renderGeneration++;
        window.clearTimeout(this.timer);
        this.panel.setSearching(false);
        this.clearSelection(true);
      },
      onScroll: () => { void this.renderRows(); },
      onKeyDown: (event) => this.handleKeyDown(event),
    });
  }

  open(query: SearchHighlightQuery, belowSearchBar = 0, verticalBounds?: FloatingPanelVerticalBounds) {
    this.panel.open(belowSearchBar, verticalBounds);
    this.refresh(query, 0);
  }

  get showing() { return this.panel.showing; }

  get selectionCount(): number { return this.selectedIndices.size; }

  get currentQuery(): SearchHighlightQuery | null {
    return this.query ? { ...this.query } : null;
  }

  selectedMatches(): FindResult[] {
    return [...this.selectedIndices]
      .filter((index) => index >= 0 && index < this.matches.length)
      .sort((left, right) => left - right)
      .map((index) => this.matches[index]);
  }

  clearSelection(notify = true) {
    const had = this.selectedIndices.size > 0 || this.activeRowIndex !== -1 || this.anchorRowIndex !== -1;
    this.selectedIndices.clear();
    this.activeRowIndex = -1;
    this.anchorRowIndex = -1;
    this.panel.setSelectionCount(0);
    this.syncRenderedRowSelection();
    if (notify && had) this.ports.onSelectionChange?.(0);
  }

  expandAllGroups() {
    this.collapseByDefault = false;
    this.toggledLines.clear();
    this.rebuildDisplayRows();
    void this.renderRows();
  }

  collapseAllGroups() {
    this.collapseByDefault = true;
    this.toggledLines.clear();
    this.rebuildDisplayRows();
    void this.renderRows();
  }

  close() {
    this.panel.close();
  }

  private isLineCollapsed(line: number): boolean {
    return this.toggledLines.has(line) !== this.collapseByDefault;
  }

  private toggleGroup(line: number) {
    if (this.toggledLines.has(line)) this.toggledLines.delete(line);
    else this.toggledLines.add(line);
    this.rebuildDisplayRows();
    void this.renderRows();
  }

  private rebuildDisplayRows() {
    const byLine = new Map<number, number[]>();
    for (let i = 0; i < this.matches.length; i++) {
      const line = this.matches[i].start.line;
      const list = byLine.get(line);
      if (list) list.push(i);
      else byLine.set(line, [i]);
    }
    const rows: DisplayRow[] = [];
    let hasGroups = false;
    for (const [line, indices] of byLine) {
      if (indices.length === 1) {
        rows.push({ kind: "single", line, matchIndex: indices[0] });
      } else {
        hasGroups = true;
        const expanded = !this.isLineCollapsed(line);
        rows.push({ kind: "group", line, matchIndices: indices, expanded });
        if (expanded) {
          for (const matchIndex of indices) {
            rows.push({ kind: "child", line, matchIndex });
          }
        }
      }
    }
    this.displayRows = rows;
    this.panel.setGroupControlsVisible(hasGroups);
    this.panel.spacer.style.height = `${this.displayRows.length * ROW_HEIGHT}px`;
    this.panel.fitHeightToContent(this.displayRows.length * ROW_HEIGHT);
    if (this.activeRowIndex >= this.displayRows.length) this.activeRowIndex = this.displayRows.length - 1;
    if (this.anchorRowIndex >= this.displayRows.length) this.anchorRowIndex = this.displayRows.length - 1;
  }

  private validRowIndex(index: number): number | null {
    return index >= 0 && index < this.displayRows.length ? index : null;
  }

  private isRowSelected(row: DisplayRow): boolean {
    return rowMatchIndices(row).every((index) => this.selectedIndices.has(index));
  }

  private notifySelectionChange() {
    this.panel.setSelectionCount(this.selectedIndices.size);
    this.ports.onSelectionChange?.(this.selectedIndices.size);
  }

  private clampSelection() {
    let changed = false;
    for (const index of [...this.selectedIndices]) {
      if (index < 0 || index >= this.matches.length) {
        this.selectedIndices.delete(index);
        changed = true;
      }
    }
    if (this.activeRowIndex >= this.displayRows.length) {
      this.activeRowIndex = this.displayRows.length - 1;
      changed = true;
    }
    if (this.anchorRowIndex >= this.displayRows.length) {
      this.anchorRowIndex = this.displayRows.length - 1;
      changed = true;
    }
    if (changed) {
      this.notifySelectionChange();
      this.syncRenderedRowSelection();
    }
  }

  private syncRenderedRowSelection() {
    for (const el of this.panel.rows.querySelectorAll<HTMLElement>(".editor-search-result")) {
      const rowIndex = Number(el.dataset.index);
      if (Number.isNaN(rowIndex) || rowIndex < 0 || rowIndex >= this.displayRows.length) continue;
      el.setAttribute("aria-selected", String(this.isRowSelected(this.displayRows[rowIndex])));
      if (rowIndex === this.activeRowIndex) el.dataset.active = "true";
      else delete el.dataset.active;
    }
  }

  private scrollRowIntoView(rowIndex: number) {
    this.panel.list.scrollTop = Math.max(0, rowIndex * ROW_HEIGHT - this.panel.list.clientHeight / 2);
  }

  private selectRowRangeTo(rowIndex: number, additive: boolean) {
    const anchor = this.validRowIndex(this.anchorRowIndex) ?? this.validRowIndex(this.activeRowIndex) ?? rowIndex;
    if (!additive) this.selectedIndices.clear();
    const start = Math.min(anchor, rowIndex);
    const end = Math.max(anchor, rowIndex);
    for (let i = start; i <= end; i++) {
      for (const matchIndex of rowMatchIndices(this.displayRows[i])) {
        this.selectedIndices.add(matchIndex);
      }
    }
    this.activeRowIndex = rowIndex;
    this.anchorRowIndex = anchor;
    this.notifySelectionChange();
    this.syncRenderedRowSelection();
  }

  private handleKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" || event.key === "Tab" || ["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
      return;
    }
    if (!event.shiftKey && isFindShortcut(event)) return;
    if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "a") {
      event.preventDefault();
      event.stopPropagation();
      if (!this.matches.length) return;
      this.selectedIndices = new Set(Array.from({ length: this.matches.length }, (_, i) => i));
      if (this.validRowIndex(this.activeRowIndex) === null) this.activeRowIndex = 0;
      if (this.validRowIndex(this.anchorRowIndex) === null) this.anchorRowIndex = this.activeRowIndex;
      this.notifySelectionChange();
      this.syncRenderedRowSelection();
      void this.renderRows();
      return;
    }
    if (!this.displayRows.length || event.altKey || event.metaKey) return;
    if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && !event.shiftKey && !event.ctrlKey) {
      const rowIndex = this.validRowIndex(this.activeRowIndex);
      if (rowIndex !== null) {
        const row = this.displayRows[rowIndex];
        if (row.kind === "group") {
          if (event.key === "ArrowRight" && !row.expanded) {
            event.preventDefault();
            this.toggleGroup(row.line);
            return;
          }
          if (event.key === "ArrowLeft" && row.expanded) {
            event.preventDefault();
            this.toggleGroup(row.line);
            return;
          }
        }
      }
      this.ports.onFocusEditor?.();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey) {
      if (!this.query) return;
      event.preventDefault();
      const rowIndex = this.validRowIndex(this.activeRowIndex) ?? 0;
      const row = this.displayRows[rowIndex];
      const indices = rowMatchIndices(row);
      if (this.selectedIndices.size === 0 || (this.selectedIndices.size === 1 && !indices.every((i) => this.selectedIndices.has(i)))) {
        this.selectedIndices = new Set(indices);
        this.anchorRowIndex = rowIndex;
        this.notifySelectionChange();
      }
      this.activeRowIndex = rowIndex;
      this.scrollRowIntoView(rowIndex);
      this.syncRenderedRowSelection();
      void this.renderRows();
      this.ports.select(this.matches[indices[0]], this.query);
      this.ports.onFocusEditor?.();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      this.ports.onFocusEditor?.();
      return;
    }
    if (event.ctrlKey && !event.shiftKey) return;
    event.preventDefault();
    const nextRowIndex = event.key === "Home" ? 0
      : event.key === "End" ? this.displayRows.length - 1
      : event.key === "ArrowDown" ? (this.activeRowIndex < 0 ? 0 : Math.min(this.displayRows.length - 1, this.activeRowIndex + 1))
      : (this.activeRowIndex < 0 ? 0 : Math.max(0, this.activeRowIndex - 1));
    if (event.shiftKey) {
      this.selectRowRangeTo(nextRowIndex, event.ctrlKey);
    } else {
      const nextRow = this.displayRows[nextRowIndex];
      const indices = rowMatchIndices(nextRow);
      this.selectedIndices = new Set(indices);
      this.activeRowIndex = nextRowIndex;
      this.anchorRowIndex = nextRowIndex;
      this.notifySelectionChange();
      this.syncRenderedRowSelection();
      if (this.query) this.ports.select(this.matches[indices[0]], this.query);
    }
    this.scrollRowIntoView(nextRowIndex);
    void this.renderRows();
  }

  private cancelActive() {
    if (this.activeSearchId > 0) {
      const id = this.activeSearchId;
      this.activeSearchId = 0;
      this.ports.cancelSearch?.(id);
    }
  }

  acceptBatch(batch: DocSearchAllBatch) {
    if (!this.panel.showing || batch.search_id !== this.activeSearchId) return;
    if (batch.hits.length > 0) {
      this.matches = batch.hits;
      this.rebuildDisplayRows();
      this.clampSelection();
      void this.renderRows();
    }
    const pct = batch.total_bytes > 0
      ? Math.min(99, Math.floor((batch.scanned_bytes / batch.total_bytes) * 100))
      : 0;
    this.panel.status.textContent = `検索中… ${batch.total_found.toLocaleString()}件 (${pct}%)`;
  }

  refresh(query: SearchHighlightQuery, delay = 80) {
    if (!this.panel.showing) return;
    this.cancelActive();
    const generation = ++this.generation;
    this.renderGeneration++;
    window.clearTimeout(this.timer);
    this.query = { ...query };
    this.matches = [];
    this.displayRows = [];
    this.collapseByDefault = true;
    this.toggledLines.clear();
    this.panel.setGroupControlsVisible(false);
    this.clearSelection(true);
    this.panel.rows.replaceChildren();
    this.panel.spacer.style.height = "0px";
    this.panel.status.textContent = query.pat ? "検索中…" : "";
    this.panel.setSearching(Boolean(query.pat && this.ports.searchAll));
    if (!query.pat) return;
    this.timer = window.setTimeout(() => {
      if (this.ports.searchAll) {
        const searchId = ++this.searchSeq;
        this.activeSearchId = searchId;
        void this.ports.searchAll(query, searchId).then((outcome) => {
          if (generation !== this.generation || !this.panel.showing) return;
          if (this.activeSearchId === searchId) this.activeSearchId = 0;
          this.panel.setSearching(false);
          if (outcome.pattern_error) {
            this.panel.status.textContent = outcome.pattern_error;
            return;
          }
          this.matches = outcome.hits as DocSearchHit[];
          this.rebuildDisplayRows();
          this.clampSelection();
          this.panel.list.scrollTop = 0;
          const countText = `${outcome.total_found.toLocaleString()}件`;
          this.panel.status.textContent = outcome.cancelled
            ? `${countText} (検索を中止)`
            : outcome.truncated
              ? `${countText} (上限で表示を制限)`
              : countText;
          void this.renderRows();
        }).catch(error => {
          if (generation === this.generation) {
            if (this.activeSearchId === searchId) this.activeSearchId = 0;
            this.panel.setSearching(false);
            this.panel.status.textContent = String(error);
          }
        });
        return;
      }
      void this.ports.search(query).then(matches => {
        if (generation !== this.generation || !this.panel.showing) return;
        this.matches = matches;
        this.rebuildDisplayRows();
        this.clampSelection();
        this.panel.list.scrollTop = 0;
        this.panel.status.textContent = `${matches.length.toLocaleString()}件`;
        void this.renderRows();
      }).catch(error => {
        if (generation === this.generation) this.panel.status.textContent = String(error);
      });
    }, delay);
  }

  private async resolveSinglePreview(match: MatchItem, generation: number): Promise<{ preview: string; ranges: Array<[number, number]> } | null> {
    if (match.preview !== undefined) {
      const [hStart, hLen] = match.highlight ?? [0, 0];
      return {
        preview: match.preview,
        ranges: [[charToU16(match.preview, hStart), charToU16(match.preview, hStart + hLen)]],
      };
    }
    const text = await this.ports.line(match.start.line);
    if (generation !== this.renderGeneration || !this.panel.showing) return null;
    const endCol = match.end.line === match.start.line ? match.end.col : text.length;
    const sliced = sliceForFallback(text, match.start.col, endCol);
    return { preview: sliced.preview, ranges: [[sliced.start, sliced.end]] };
  }

  private async resolveGroupPreview(matchIndices: number[], line: number, generation: number): Promise<{ preview: string; ranges: Array<[number, number]> } | null> {
    const firstMatch = this.matches[matchIndices[0]];
    if (firstMatch.preview !== undefined) {
      const preview = firstMatch.preview;
      const ranges: Array<[number, number]> = [];
      for (const index of matchIndices) {
        const item = this.matches[index];
        if (item.preview !== preview) continue;
        const [hStart, hLen] = item.highlight ?? [0, 0];
        ranges.push([charToU16(preview, hStart), charToU16(preview, hStart + hLen)]);
      }
      return { preview, ranges };
    }
    const text = await this.ports.line(line);
    if (generation !== this.renderGeneration || !this.panel.showing) return null;
    const firstEndCol = firstMatch.end.line === line ? firstMatch.end.col : text.length;
    const sliced = sliceForFallback(text, firstMatch.start.col, firstEndCol);
    const ranges: Array<[number, number]> = [];
    for (const index of matchIndices) {
      const item = this.matches[index];
      const uStart = charToU16(text, item.start.col);
      const itemEndCol = item.end.line === line ? item.end.col : text.length;
      const uEnd = charToU16(text, itemEndCol);
      if (uEnd <= sliced.winStart || uStart >= sliced.winEnd) continue;
      const s = Math.max(0, uStart - sliced.winStart) + sliced.headLen;
      const e = Math.min(sliced.winEnd - sliced.winStart, uEnd - sliced.winStart) + sliced.headLen;
      if (e > s) ranges.push([s, e]);
    }
    return { preview: sliced.preview, ranges };
  }

  private async renderRows() {
    const generation = ++this.renderGeneration;
    const first = Math.max(0, Math.floor(this.panel.list.scrollTop / ROW_HEIGHT) - 2);
    const last = Math.min(this.displayRows.length, first + Math.ceil((this.panel.list.clientHeight || 260) / ROW_HEIGHT) + 4);
    const fragment = document.createDocumentFragment();
    try {
      for (let rowIndex = first; rowIndex < last; rowIndex++) {
        const displayRow = this.displayRows[rowIndex];
        const resolved = displayRow.kind === "group"
          ? await this.resolveGroupPreview(displayRow.matchIndices, displayRow.line, generation)
          : await this.resolveSinglePreview(this.matches[displayRow.matchIndex], generation);
        if (!resolved) return;

        const row = document.createElement("button");
        row.type = "button";
        row.tabIndex = -1;
        row.className = displayRow.kind === "group"
          ? "editor-search-result editor-search-result-group"
          : displayRow.kind === "child"
            ? "editor-search-result editor-search-result-child"
            : "editor-search-result";
        row.dataset.index = String(rowIndex);
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(this.isRowSelected(displayRow)));
        if (displayRow.kind === "group") {
          row.setAttribute("aria-expanded", String(displayRow.expanded));
        }
        if (rowIndex === this.activeRowIndex) row.dataset.active = "true";
        row.style.top = `${rowIndex * ROW_HEIGHT}px`;

        const position = document.createElement("span");
        position.className = "editor-search-result-position";
        if (displayRow.kind === "child") {
          const match = this.matches[displayRow.matchIndex];
          position.textContent = `列 ${match.start.col + 1}`;
        } else {
          position.textContent = `${displayRow.line + 1}`;
        }

        const preview = document.createElement("span");
        preview.className = "editor-search-result-preview";
        appendHighlightedPreview(preview, resolved.preview, resolved.ranges);

        const titleBody = resolved.preview.length > MAX_TITLE_CHARS
          ? `${resolved.preview.slice(0, MAX_TITLE_CHARS)}…`
          : resolved.preview;

        if (displayRow.kind === "group") {
          const twisty = document.createElement("span");
          twisty.className = "editor-search-result-twisty";
          twisty.textContent = displayRow.expanded ? "⌄" : "›";
          const count = document.createElement("span");
          count.className = "editor-search-result-count";
          count.textContent = `(${displayRow.matchIndices.length})`;
          row.title = `${displayRow.line + 1} (${displayRow.matchIndices.length}件) ${titleBody}`;
          row.append(twisty, position, count, preview);
        } else if (displayRow.kind === "child") {
          const match = this.matches[displayRow.matchIndex];
          row.title = `${match.start.line + 1}:${match.start.col + 1} ${titleBody}`;
          row.append(position, preview);
        } else {
          row.title = `${displayRow.line + 1} ${titleBody}`;
          row.append(position, preview);
        }

        row.addEventListener("click", (event) => {
          if (generation !== this.renderGeneration || !this.query) return;
          const indices = rowMatchIndices(displayRow);
          if (event.shiftKey) {
            this.panel.list.focus({ preventScroll: true });
            this.selectRowRangeTo(rowIndex, event.ctrlKey || event.metaKey);
            return;
          }
          if (event.ctrlKey || event.metaKey) {
            this.panel.list.focus({ preventScroll: true });
            const allSelected = indices.every((index) => this.selectedIndices.has(index));
            for (const index of indices) {
              if (allSelected) this.selectedIndices.delete(index);
              else this.selectedIndices.add(index);
            }
            this.activeRowIndex = rowIndex;
            this.anchorRowIndex = rowIndex;
            this.notifySelectionChange();
            this.syncRenderedRowSelection();
            return;
          }
          this.selectedIndices = new Set(indices);
          this.activeRowIndex = rowIndex;
          this.anchorRowIndex = rowIndex;
          this.notifySelectionChange();
          this.syncRenderedRowSelection();
          this.panel.list.focus({ preventScroll: true });
          if (displayRow.kind === "group") {
            this.toggleGroup(displayRow.line);
            return;
          }
          this.ports.select(this.matches[displayRow.matchIndex], this.query);
        });
        fragment.append(row);
      }
      if (generation === this.renderGeneration) this.panel.rows.replaceChildren(fragment);
    } catch (error) {
      if (generation === this.renderGeneration) this.panel.status.textContent = String(error);
    }
  }

  dispose(): void {
    this.cancelActive();
    this.panel.dispose();
  }
}
