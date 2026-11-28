import type { FindResult } from "./api";
import type { SearchHighlightQuery } from "./workspace-search-options";
import { charToU16 } from "./editor-math";
import { FloatingSearchResultsPanel } from "./floating-search-results";

const ROW_HEIGHT = 26;

export class EditorSearchResults {
  private panel: FloatingSearchResultsPanel;
  private matches: FindResult[] = [];
  private generation = 0;
  private renderGeneration = 0;
  private timer: number | undefined;
  private query: SearchHighlightQuery | null = null;
  private selected = -1;

  constructor(private ports: {
    search: (query: SearchHighlightQuery) => Promise<FindResult[]>;
    line: (line: number) => Promise<string>;
    select: (match: FindResult, query: SearchHighlightQuery) => void;
  }) {
    this.panel = new FloatingSearchResultsPanel({
      classPrefix: "editor-search-results",
      ariaLabel: "エディタ検索結果",
      onClose: () => {
        this.generation++;
        this.renderGeneration++;
        window.clearTimeout(this.timer);
      },
      onScroll: () => { void this.renderRows(); },
      onKeyDown: (event) => {
        if (!this.matches.length || !["ArrowDown", "ArrowUp", "Home", "End", "Enter"].includes(event.key)) return;
        event.preventDefault();
        const index = event.key === "Home" ? 0 : event.key === "End" ? this.matches.length - 1
          : event.key === "ArrowDown" ? Math.min(this.matches.length - 1, this.selected + 1)
          : event.key === "ArrowUp" ? Math.max(0, this.selected - 1) : Math.max(0, this.selected);
        this.selected = index;
        this.panel.list.scrollTop = Math.max(0, index * ROW_HEIGHT - this.panel.list.clientHeight / 2);
        void this.renderRows();
        if (event.key === "Enter" && this.query) this.ports.select(this.matches[index], this.query);
      },
    });
  }

  open(query: SearchHighlightQuery, belowSearchBar = 0) {
    this.panel.open(belowSearchBar);
    this.refresh(query, 0);
  }

  get showing() { return this.panel.showing; }

  close() {
    this.panel.close();
  }

  refresh(query: SearchHighlightQuery, delay = 80) {
    if (!this.panel.showing) return;
    const generation = ++this.generation;
    this.renderGeneration++;
    window.clearTimeout(this.timer);
    this.query = { ...query };
    this.matches = [];
    this.selected = -1;
    this.panel.rows.replaceChildren();
    this.panel.spacer.style.height = "0px";
    this.panel.status.textContent = query.pat ? "検索中…" : "";
    if (!query.pat) return;
    this.timer = window.setTimeout(() => {
      void this.ports.search(query).then(matches => {
        if (generation !== this.generation || !this.panel.showing) return;
        this.matches = matches;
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
        const text = await this.ports.line(match.start.line);
        if (generation !== this.renderGeneration || !this.panel.showing) return;
        const row = document.createElement("button");
        row.type = "button";
        row.tabIndex = -1;
        row.className = "editor-search-result";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(index === this.selected));
        row.style.top = `${index * ROW_HEIGHT}px`;
        const position = document.createElement("span");
        position.className = "editor-search-result-position";
        position.textContent = `${match.start.line + 1}:${match.start.col + 1}`;
        const preview = document.createElement("span");
        preview.className = "editor-search-result-preview";
        const start = charToU16(text, match.start.col);
        const end = match.end.line === match.start.line ? charToU16(text, match.end.col) : text.length;
        const mark = document.createElement("mark");
        mark.textContent = text.slice(start, end);
        preview.append(text.slice(0, start), mark, text.slice(end));
        row.title = `${position.textContent} ${text}`;
        row.append(position, preview);
        row.addEventListener("click", () => {
          if (generation !== this.renderGeneration || !this.query) return;
          this.selected = index;
          this.ports.select(match, this.query);
          void this.renderRows();
        });
        fragment.append(row);
      }
      if (generation === this.renderGeneration) this.panel.rows.replaceChildren(fragment);
    } catch (error) {
      if (generation === this.renderGeneration) this.panel.status.textContent = String(error);
    }
  }
}
