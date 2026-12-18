import type { DocSearchAllBatch, DocSearchAllOutcome, DocSearchHit, FindResult } from "../api";
import type { SearchHighlightQuery } from "../shared/workspace-search-options";
import { charToU16 } from "./editor-math";
import { FloatingSearchResultsPanel } from "../shared/floating-search-results";

const ROW_HEIGHT = 26;
const MAX_FALLBACK_PREVIEW_CHARS = 400;
const MAX_TITLE_CHARS = 200;

type MatchItem = FindResult & {
  preview?: string;
  highlight?: [number, number];
};

function sliceForFallback(text: string, startCol: number, endCol: number): { preview: string; start: number; end: number } {
  if (text.length <= MAX_FALLBACK_PREVIEW_CHARS) {
    const start = charToU16(text, startCol);
    const end = charToU16(text, endCol);
    return { preview: text, start, end };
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
  };
}

export class EditorSearchResults {
  private panel: FloatingSearchResultsPanel;
  private matches: MatchItem[] = [];
  private generation = 0;
  private renderGeneration = 0;
  private searchSeq = 0;
  private activeSearchId = 0;
  private timer: number | undefined;
  private query: SearchHighlightQuery | null = null;
  private selectedIndices = new Set<number>();
  private activeIndex = -1;
  private anchorIndex = -1;

  constructor(private ports: {
    search: (query: SearchHighlightQuery) => Promise<FindResult[]>;
    searchAll?: (query: SearchHighlightQuery, searchId: number) => Promise<DocSearchAllOutcome>;
    cancelSearch?: (searchId: number) => void;
    line: (line: number) => Promise<string>;
    select: (match: FindResult, query: SearchHighlightQuery) => void;
    onSelectionChange?: (count: number) => void;
  }) {
    this.panel = new FloatingSearchResultsPanel({
      classPrefix: "editor-search-results",
      ariaLabel: "エディタ検索結果",
      multiSelect: true,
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

  open(query: SearchHighlightQuery, belowSearchBar = 0) {
    this.panel.open(belowSearchBar);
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
    const had = this.selectedIndices.size > 0 || this.activeIndex !== -1 || this.anchorIndex !== -1;
    this.selectedIndices.clear();
    this.activeIndex = -1;
    this.anchorIndex = -1;
    this.panel.setSelectionCount(0);
    this.syncRenderedRowSelection();
    if (notify && had) this.ports.onSelectionChange?.(0);
  }

  close() {
    this.panel.close();
  }

  private validIndex(index: number): number | null {
    return index >= 0 && index < this.matches.length ? index : null;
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
    if (this.activeIndex >= this.matches.length) {
      this.activeIndex = this.matches.length - 1;
      changed = true;
    }
    if (this.anchorIndex >= this.matches.length) {
      this.anchorIndex = this.matches.length - 1;
      changed = true;
    }
    if (changed) {
      this.notifySelectionChange();
      this.syncRenderedRowSelection();
    }
  }

  private syncRenderedRowSelection() {
    for (const row of this.panel.rows.querySelectorAll<HTMLElement>(".editor-search-result")) {
      const index = Number(row.dataset.index);
      if (Number.isNaN(index)) continue;
      row.setAttribute("aria-selected", String(this.selectedIndices.has(index)));
      if (index === this.activeIndex) row.dataset.active = "true";
      else delete row.dataset.active;
    }
  }

  private scrollIndexIntoView(index: number) {
    this.panel.list.scrollTop = Math.max(0, index * ROW_HEIGHT - this.panel.list.clientHeight / 2);
  }

  private selectRangeTo(index: number, additive: boolean) {
    const anchor = this.validIndex(this.anchorIndex) ?? this.validIndex(this.activeIndex) ?? index;
    if (!additive) this.selectedIndices.clear();
    const start = Math.min(anchor, index);
    const end = Math.max(anchor, index);
    for (let i = start; i <= end; i++) this.selectedIndices.add(i);
    this.activeIndex = index;
    this.anchorIndex = anchor;
    this.notifySelectionChange();
    this.syncRenderedRowSelection();
  }

  private handleKeyDown(event: KeyboardEvent) {
    if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "a") {
      event.preventDefault();
      event.stopPropagation();
      if (!this.matches.length) return;
      this.selectedIndices = new Set(Array.from({ length: this.matches.length }, (_, i) => i));
      if (this.validIndex(this.activeIndex) === null) this.activeIndex = 0;
      if (this.validIndex(this.anchorIndex) === null) this.anchorIndex = this.activeIndex;
      this.notifySelectionChange();
      this.syncRenderedRowSelection();
      void this.renderRows();
      return;
    }
    if (!this.matches.length || event.altKey || event.metaKey) return;
    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey) {
      if (!this.query) return;
      event.preventDefault();
      const index = this.validIndex(this.activeIndex) ?? 0;
      if (this.selectedIndices.size === 0 || (this.selectedIndices.size === 1 && !this.selectedIndices.has(index))) {
        this.selectedIndices = new Set([index]);
        this.anchorIndex = index;
        this.notifySelectionChange();
      }
      this.activeIndex = index;
      this.scrollIndexIntoView(index);
      this.syncRenderedRowSelection();
      void this.renderRows();
      this.ports.select(this.matches[index], this.query);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if (event.ctrlKey && !event.shiftKey) return;
    event.preventDefault();
    const nextIndex = event.key === "Home" ? 0
      : event.key === "End" ? this.matches.length - 1
      : event.key === "ArrowDown" ? (this.activeIndex < 0 ? 0 : Math.min(this.matches.length - 1, this.activeIndex + 1))
      : (this.activeIndex < 0 ? 0 : Math.max(0, this.activeIndex - 1));
    if (event.shiftKey) {
      this.selectRangeTo(nextIndex, event.ctrlKey);
    } else {
      this.selectedIndices = new Set([nextIndex]);
      this.activeIndex = nextIndex;
      this.anchorIndex = nextIndex;
      this.notifySelectionChange();
      this.syncRenderedRowSelection();
    }
    this.scrollIndexIntoView(nextIndex);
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
      this.clampSelection();
      this.panel.spacer.style.height = `${this.matches.length * ROW_HEIGHT}px`;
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
          this.clampSelection();
          this.panel.list.scrollTop = 0;
          const countText = `${outcome.total_found.toLocaleString()}件`;
          this.panel.status.textContent = outcome.cancelled
            ? `${countText} (検索を中止)`
            : outcome.truncated
              ? `${countText} (上限で表示を制限)`
              : countText;
          this.panel.spacer.style.height = `${this.matches.length * ROW_HEIGHT}px`;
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
        this.clampSelection();
        this.panel.list.scrollTop = 0;
        this.panel.status.textContent = `${matches.length.toLocaleString()}件`;
        this.panel.spacer.style.height = `${matches.length * ROW_HEIGHT}px`;
        void this.renderRows();
      }).catch(error => {
        if (generation === this.generation) this.panel.status.textContent = String(error);
      });
    }, delay);
  }

  private async renderRows() {
    const generation = ++this.renderGeneration;
    const first = Math.max(0, Math.floor(this.panel.list.scrollTop / ROW_HEIGHT) - 2);
    const last = Math.min(this.matches.length, first + Math.ceil((this.panel.list.clientHeight || 260) / ROW_HEIGHT) + 4);
    const fragment = document.createDocumentFragment();
    try {
      for (let index = first; index < last; index++) {
        const match = this.matches[index];
        let previewText: string;
        let markStart: number;
        let markEnd: number;
        if (match.preview !== undefined) {
          previewText = match.preview;
          const [hStart, hLen] = match.highlight ?? [0, 0];
          markStart = charToU16(previewText, hStart);
          markEnd = charToU16(previewText, hStart + hLen);
        } else {
          const text = await this.ports.line(match.start.line);
          if (generation !== this.renderGeneration || !this.panel.showing) return;
          const endCol = match.end.line === match.start.line ? match.end.col : text.length;
          const sliced = sliceForFallback(text, match.start.col, endCol);
          previewText = sliced.preview;
          markStart = sliced.start;
          markEnd = sliced.end;
        }
        const row = document.createElement("button");
        row.type = "button";
        row.tabIndex = -1;
        row.className = "editor-search-result";
        row.dataset.index = String(index);
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(this.selectedIndices.has(index)));
        if (index === this.activeIndex) row.dataset.active = "true";
        row.style.top = `${index * ROW_HEIGHT}px`;
        const position = document.createElement("span");
        position.className = "editor-search-result-position";
        position.textContent = `${match.start.line + 1}:${match.start.col + 1}`;
        const preview = document.createElement("span");
        preview.className = "editor-search-result-preview";
        const mark = document.createElement("mark");
        mark.textContent = previewText.slice(markStart, markEnd);
        preview.append(previewText.slice(0, markStart), mark, previewText.slice(markEnd));
        const titleBody = previewText.length > MAX_TITLE_CHARS
          ? `${previewText.slice(0, MAX_TITLE_CHARS)}…`
          : previewText;
        row.title = `${position.textContent} ${titleBody}`;
        row.append(position, preview);
        row.addEventListener("click", (event) => {
          if (generation !== this.renderGeneration || !this.query) return;
          if (event.shiftKey) {
            this.panel.list.focus({ preventScroll: true });
            this.selectRangeTo(index, event.ctrlKey || event.metaKey);
            return;
          }
          if (event.ctrlKey || event.metaKey) {
            this.panel.list.focus({ preventScroll: true });
            if (this.selectedIndices.has(index)) this.selectedIndices.delete(index);
            else this.selectedIndices.add(index);
            this.activeIndex = index;
            this.anchorIndex = index;
            this.notifySelectionChange();
            this.syncRenderedRowSelection();
            return;
          }
          this.selectedIndices = new Set([index]);
          this.activeIndex = index;
          this.anchorIndex = index;
          this.notifySelectionChange();
          this.syncRenderedRowSelection();
          this.ports.select(match, this.query);
        });
        fragment.append(row);
      }
      if (generation === this.renderGeneration) this.panel.rows.replaceChildren(fragment);
    } catch (error) {
      if (generation === this.renderGeneration) this.panel.status.textContent = String(error);
    }
  }
}
