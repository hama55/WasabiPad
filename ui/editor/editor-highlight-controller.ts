import type * as api from "../api";
import type { SearchHighlightQuery } from "../workspace/workspace-search-options";

const HUGE_HIGHLIGHT_DEBOUNCE_MS = 60;

export interface EditorHighlightHost {
  readonly documentGeneration: number;
  readonly isHuge: boolean;
  findAllInRange(
    pat: string,
    first: number,
    last: number,
    matchCase: boolean,
    useRegex: boolean,
    wholeWord: boolean,
  ): Promise<api.FindResult[]>;
  schedule(): void;
  setFindProgress(message: string): void;
  reportActionError(message: string, error: unknown): Promise<void>;
}

export class EditorHighlightController {
  private activeFind: SearchHighlightQuery | null = null;
  private matches: api.FindResult[] = [];
  private requestKey = "";
  private generation = 0;
  private timer: number | undefined;

  constructor(private readonly host: EditorHighlightHost) {}

  get currentMatches(): readonly api.FindResult[] {
    return this.matches;
  }

  setQuery(pat: string, matchCase: boolean, useRegex = false, wholeWord = false): void {
    const next = pat ? { pat, matchCase, useRegex, wholeWord } : null;
    if (
      this.activeFind?.pat === next?.pat
      && this.activeFind?.matchCase === next?.matchCase
      && this.activeFind?.useRegex === next?.useRegex
      && this.activeFind?.wholeWord === next?.wholeWord
    ) {
      return;
    }
    this.activeFind = next;
    this.invalidate();
    this.host.schedule();
  }

  captureQuery(): SearchHighlightQuery | null {
    return this.activeFind ? { ...this.activeFind } : null;
  }

  restoreQuery(query: SearchHighlightQuery | null): void {
    this.setQuery(
      query?.pat ?? "",
      query?.matchCase ?? false,
      query?.useRegex ?? false,
      query?.wholeWord ?? false,
    );
  }

  invalidate(): void {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.matches = [];
    this.requestKey = "";
    this.generation++;
  }

  requestRange(first: number, last: number): void {
    const query = this.activeFind;
    if (!query) return;
    const key = `${this.host.documentGeneration}:${first}:${last}:${query.matchCase}:${query.useRegex}:${query.wholeWord}:${query.pat}`;
    if (key === this.requestKey) return;
    this.requestKey = key;
    const generation = ++this.generation;
    window.clearTimeout(this.timer);
    this.timer = undefined;
    const execute = () => {
      void this.host.findAllInRange(
        query.pat,
        first,
        last,
        query.matchCase,
        query.useRegex,
        query.wholeWord,
      )
        .then((matches) => {
          if (generation !== this.generation || key !== this.requestKey) return;
          this.matches = matches;
          this.host.schedule();
        })
        .catch((error) => {
          if (generation !== this.generation || key !== this.requestKey) return;
          this.matches = [];
          if (String(error).includes("検索パターンが不正")) {
            this.host.setFindProgress(String(error));
            return;
          }
          this.requestKey = "";
          void this.host.reportActionError("検索結果を強調表示できませんでした", error);
        });
    };
    if (this.host.isHuge) {
      this.timer = window.setTimeout(() => {
        this.timer = undefined;
        if (generation !== this.generation || key !== this.requestKey) return;
        execute();
      }, HUGE_HIGHLIGHT_DEBOUNCE_MS);
    } else {
      execute();
    }
  }

  dispose(): void {
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
