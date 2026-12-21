import type { EditManyItem, WorkspaceSearchOptions, WorkspaceSearchOutcome, WorkspaceSearchResult } from "../api";
import type { ContextTarget } from "./context-target";
import { comparePos } from "../shared/pos";
import { isMiddleClick } from "../shared/interaction-constants";
import { CHEVRON_DOWN, CHEVRON_RIGHT, iconButton } from "../shared/icon-button";
import {
  highlightedPreview,
  isScoreOrderMode,
  searchResultGoto,
  sectionSearchResults,
  type FileNameGroupEntry,
  type FileNameSingleEntry,
  type ResultGroup,
  type SectionedSearchResults,
} from "./search-results";
import { openSearchSettings } from "./search-settings-dialog";
import { formatFileSize, formatTreeModified } from "../shared/format";
import { addSearchInputActions } from "../shared/search-input-actions";
import {
  clampSearchOptions,
  optionTitle,
  sameSearchOptions,
  searchScopeSummary,
  type BoolOptionKey,
  type SearchHighlightQuery,
} from "../shared/workspace-search-options";

// フォルダ検索の窓と結果ツリー。検索条件の保持・実行・打ち切り・途中経過の
// 取り込みまでを持ち、ファイルツリー (Sidebar) とは状態を共有しない。
// 器 (どこに描くか) は持たない: 結果ツリーは断片として返し、置き場は Sidebar が決める。

export interface WorkspaceSearchPorts {
  onSearch: (
    pat: string,
    options: WorkspaceSearchOptions,
    searchId: number
  ) => Promise<WorkspaceSearchOutcome>;
  onCancel: (searchId: number) => void | Promise<void>;
  onCancelError?: (error: unknown) => void | Promise<void>;
  onError: (error: unknown) => Promise<void>;
  // 選択範囲は result.highlights、画面内の全一致強調は query を使う。
  // 正規表現ではパターン長と一致長が異なるため、両者を混同しない。
  onOpen: (
    result: WorkspaceSearchResult,
    newTab: boolean,
    query: SearchHighlightQuery,
  ) => void | boolean | Promise<void | boolean>;
  // 本文一致を検索結果の位置で1件置換する。成功時は呼び出し側が
  // refreshAfterDocumentChange を通知する。ファイル名一致では呼ばない。
  onReplace: (result: WorkspaceSearchResult, replacement: string) => void | boolean | Promise<void | boolean>;
  onContextMenu: (x: number, y: number, target: ContextTarget) => void;
  // 検索条件が変わった。保存先を知るのは呼び出し側 (ここは永続化を知らない)
  onOptionsChange: (options: WorkspaceSearchOptions) => void;
  onClear?: () => void;
  onClose?: (hadFocus: boolean) => void;
  onFocusResults?: () => void;
  getModified?: (relPath: string) => number | null | undefined;
  getSize?: (relPath: string) => number | null | undefined;
  getShowModified?: () => boolean;
  getShowSize?: () => boolean;
  // 出すべき中身が変わった → 器の描き替えを頼む
  onViewChange: () => void;
}

// DOM の行数だけは有限にしないと画面が固まる。超えた分は隠さず「ここまで」と告げる
const MAX_RENDERED_ROWS = 3000;
// これを超える結果は畳んで出す (件数が多いときにファイル一覧を先に見せるため)
const AUTO_COLLAPSE_MATCHES = 500;
type ToggleKey = BoolOptionKey;
type SearchState = WorkspaceSearchOutcome | "searching" | "stopped" | null;
import type { WorkspaceSearchViewState } from "../shared/workspace-view-state";
export type { WorkspaceSearchViewState };
type SearchViewState = {
  pattern: string;
  outcome: SearchState;
  partial: WorkspaceSearchResult[];
  selected: string | null;
  collapseByDefault: boolean;
  collapsed: Set<string>;
  collapseTouched: boolean;
};

// 「どう当てるか」は入力欄の中へ (VSCode の Aa / ab / .* と同じ位置)。
// 説明文は OPTION_TEXTS が持ち、ここが持つのは記号だけ。
const MATCH_TOGGLES: [string, ToggleKey][] = [
  ["Aa", "match_case"],
  ["ab", "whole_word"],
  [".*", "use_regex"],
];
// 「どこを探すか」はヘッダへ。入力欄に5つ並べると打つ場所が無くなる
const SCOPE_TOGGLES: [string, ToggleKey][] = [
  ["名", "search_file_names"],
  ["文", "search_contents"],
];

export class WorkspaceSearchPanel {
  readonly bar: HTMLElement; // 検索窓 (ヘッダ + 入力欄 + 件数)
  private searchInput: HTMLInputElement;
  private syncSearchInput: () => void;
  private replaceInput: HTMLInputElement;
  private replaceRow: HTMLElement;
  private replaceToggle: HTMLButtonElement;
  private searchStop: HTMLButtonElement;
  private summary: HTMLElement;
  private toggleButtons = new Map<ToggleKey, HTMLButtonElement>();
  private options: WorkspaceSearchOptions;
  private isOpen = false;
  private folderRoot: string | null = null;
  private viewState = createSearchViewState();
  private hiddenPattern = "";
  private searchGen = 0;
  private searchTimer: number | undefined;
  private running: Promise<WorkspaceSearchOutcome> | null = null; // 走行中の検索
  private runningSearchId: number | null = null;
  private openRequest = 0;
  private pendingOpenPrevious: string | null | undefined = undefined;
  private replacementInProgress = false;
  private replaceVisible = false;
  private ports: WorkspaceSearchPorts;
  private sectionedCache: {
    mode: "partial" | "outcome";
    sourceRef: WorkspaceSearchResult[];
    processedCount: number;
    scoreOrder: boolean;
    sectioned: SectionedSearchResults;
  } | null = null;
  private groupRowCache = new Map<string, {
    row: HTMLElement;
    twisty: HTMLElement;
    count: HTMLElement;
    modified: HTMLElement;
    size: HTMLElement;
    firstMatch: WorkspaceSearchResult;
  }>();
  private matchRowCache = new WeakMap<WorkspaceSearchResult, {
    row: HTMLElement;
    replace?: HTMLButtonElement;
  }>();

  constructor(options: WorkspaceSearchOptions, ports: WorkspaceSearchPorts) {
    this.options = options;
    this.ports = ports;
    this.bar = document.createElement("div");
    this.bar.className = "ws-search";
    this.bar.hidden = true;
    const header = this.buildHeader();
    const row = this.buildInputRow();
    this.searchInput = row.querySelector("input")!;
    this.replaceToggle = row.querySelector(".ws-replace-toggle")!;
    this.replaceRow = this.buildReplaceRow();
    this.replaceRow.hidden = true;
    this.replaceInput = this.replaceRow.querySelector("input")!;
    this.summary = document.createElement("div");
    this.summary.className = "ws-summary";
    this.summary.hidden = true;
    this.searchStop = header.querySelector(".ws-stop")!;
    this.bar.append(header, row, this.replaceRow, this.summary);
    this.searchInput.setAttribute("aria-label", "ファイルツリー検索");
    this.replaceInput.setAttribute("aria-label", "ファイルツリー置換");
    this.syncSearchInput = addSearchInputActions(this.searchInput, error => this.reportUiError(error));
    addSearchInputActions(this.replaceInput, error => this.reportUiError(error));
    this.searchInput.addEventListener("input", () => this.queueSearch());
    this.searchInput.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        this.queueSearch(0);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (this.moveSelection(event.key === "ArrowUp" ? -1 : 1)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
    });
    this.bar.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        this.close();
      }
    });
  }

  get opened(): boolean {
    return this.isOpen;
  }

  // 結果ツリーを出すべきか (検索中か、結果が確定しているか)
  get showing(): boolean {
    return this.folderRoot !== null && this.isOpen && this.state.outcome !== null;
  }

  setFolderRoot(folderRoot: string | null) {
    if (folderRoot === this.folderRoot) {
      if (folderRoot === null) {
        this.isOpen = false;
        this.bar.hidden = true;
      } else {
        this.bar.hidden = !this.isOpen;
      }
      return;
    }
    this.openRequest++;
    this.pendingOpenPrevious = undefined;
    const wasHidden = this.folderRoot === null;
    if (this.folderRoot && this.state.outcome === "searching") this.stop();
    else {
      this.searchGen++;
      window.clearTimeout(this.searchTimer);
    }
    if (folderRoot === null && this.folderRoot !== null) this.hiddenPattern = this.state.pattern;
    this.folderRoot = folderRoot;
    this.viewState = createSearchViewState();
    this.clearRenderCache();
    if (folderRoot && wasHidden) {
      this.viewState.pattern = this.hiddenPattern;
      this.hiddenPattern = "";
    }
    this.isOpen = false;
    this.bar.hidden = true;
    if (folderRoot) {
      this.searchInput.value = this.state.pattern;
      this.syncSearchInput();
    }
    this.ports.onViewChange();
  }

  open(focus = true) {
    if (this.folderRoot === null) return;
    if (this.isOpen) {
      if (focus) {
        this.focusSearch();
        this.searchInput.select();
      }
      return;
    }
    this.isOpen = true;
    this.bar.hidden = false;
    this.searchInput.value = this.state.pattern;
    this.syncSearchInput();
    this.syncTargetToggles();
    this.ports.onViewChange();
    if (focus) {
      this.focusSearch();
      this.searchInput.select();
    }
  }

  close() {
    if (!this.isOpen) return;
    const hadFocus = this.bar.contains(document.activeElement);
    const hadResults = this.state.outcome !== null;
    this.openRequest++;
    this.pendingOpenPrevious = undefined;
    this.searchGen++;
    window.clearTimeout(this.searchTimer);
    if (this.running) this.cancelRunningSearch();
    this.state.outcome = null;
    this.state.partial = [];
    this.state.selected = null;
    this.state.collapseByDefault = false;
    this.state.collapsed.clear();
    this.state.collapseTouched = false;
    this.searchStop.hidden = true;
    this.summary.hidden = true;
    this.summary.replaceChildren();
    this.isOpen = false;
    this.bar.hidden = true;
    if (hadResults) this.ports.onClear?.();
    this.ports.onViewChange();
    this.ports.onClose?.(hadFocus);
  }

  focusSearch() {
    if (this.folderRoot !== null && this.isOpen) this.searchInput.focus();
  }

  resetViewState(options = this.options) {
    this.openRequest++;
    this.pendingOpenPrevious = undefined;
    if (this.folderRoot && this.state.outcome === "searching") this.stop();
    else {
      this.searchGen++;
      window.clearTimeout(this.searchTimer);
      if (this.running) this.cancelRunningSearch();
    }
    this.viewState = createSearchViewState();
    this.clearRenderCache();
    this.options = clampSearchOptions(options);
    this.syncTargetToggles();
    this.hiddenPattern = "";
    this.isOpen = false;
    this.searchInput.value = "";
    this.syncSearchInput();
    this.searchStop.hidden = true;
    this.summary.hidden = true;
    this.bar.hidden = true;
    this.ports.onViewChange();
  }

  captureViewState(): WorkspaceSearchViewState | null {
    if (!this.folderRoot) return null;
    if (this.state.outcome === "searching") this.stop();
    const state = this.state;
    return {
      open: this.isOpen,
      pattern: state.pattern,
      options: cloneSearchOptions(this.options),
      outcome: cloneSearchOutcome(state.outcome),
      partial: state.partial.map(cloneSearchResult),
      selected: state.selected,
      collapseByDefault: state.collapseByDefault,
      collapsed: [...state.collapsed],
      collapseTouched: state.collapseTouched,
    };
  }

  restoreViewState(snapshot: WorkspaceSearchViewState) {
    if (!this.folderRoot) return;
    this.openRequest++;
    this.pendingOpenPrevious = undefined;
    this.searchGen++;
    window.clearTimeout(this.searchTimer);
    if (this.running) this.cancelRunningSearch();
    const outcome = cloneSearchOutcome(snapshot.outcome);
    const partial = snapshot.partial.map(cloneSearchResult);
    this.viewState = {
      pattern: snapshot.pattern,
      outcome,
      partial,
      selected: snapshot.selected,
      collapseByDefault: snapshot.collapseByDefault,
      collapsed: new Set(snapshot.collapsed),
      collapseTouched: snapshot.collapseTouched,
    };
    this.clearRenderCache();
    this.options = clampSearchOptions(snapshot.options);
    this.syncTargetToggles();
    this.searchInput.value = snapshot.pattern;
    this.syncSearchInput();
    this.searchStop.hidden = true;
    this.summary.hidden = outcome === null;
    if (this.state.selected && !this.shownResults().some((result) => searchResultKey(result) === this.state.selected)) {
      this.state.selected = null;
    }
    this.isOpen = snapshot.open ?? (outcome !== null);
    this.bar.hidden = !this.isOpen;
    this.ports.onViewChange();
  }

  // 未保存の本文は backend のフォルダ検索から見えないため再走査しない。
  // 編集範囲だけを既存結果へ反映し、後続一致の位置を現バッファに合わせる。
  refreshAfterDocumentChange(relPath: string, edits: EditManyItem[]) {
    if (!this.folderRoot || !this.state.pattern || !relPath || !edits.length) return;
    this.openRequest++;
    if (this.state.outcome === "searching") this.stop();
    const normalizedRelPath = relPath.replace(/\\/g, "/");
    const update = (results: WorkspaceSearchResult[]) => results.flatMap((result) =>
      result.rel_path.replace(/\\/g, "/") !== normalizedRelPath || result.is_filename
        ? [result]
        : adjustResultAfterEdits(result, edits)
    );
    this.state.partial = update(this.state.partial);
    if (this.state.outcome && typeof this.state.outcome === "object") {
      this.state.outcome = { ...this.state.outcome, results: update(this.state.outcome.results) };
    }
    if (this.state.selected && !this.shownResults().some((result) => searchResultKey(result) === this.state.selected)) {
      this.state.selected = null;
    }
    this.clearRenderCache();
    this.ports.onViewChange();
  }

  private get state(): SearchViewState {
    const root = this.folderRoot;
    if (!root) throw new Error("フォルダ検索の対象がありません");
    return this.viewState;
  }

  // ---- 検索バー ----
  private buildHeader(): HTMLElement {
    const header = document.createElement("div");
    header.className = "ws-header";
    const title = document.createElement("span");
    title.className = "ws-title";
    title.textContent = "検索";
    const scope = document.createElement("span");
    scope.className = "ws-toggles";
    scope.append(...SCOPE_TOGGLES.map(([icon, key]) => this.targetToggle(icon, key)));
    const stop = iconButton("ws-stop", "⏹", "検索を中止");
    stop.hidden = true;
    stop.addEventListener("click", () => this.stop());
    const refresh = iconButton("ws-refresh", "🔄", "同じ条件で検索し直す");
    refresh.addEventListener("click", () => this.queueSearch(0));
    const clear = iconButton("ws-clear", "✕", "検索をクリア");
    clear.addEventListener("click", () => this.clear());
    const settings = iconButton("ws-settings", "⚙", "検索の設定");
    settings.addEventListener("click", () => this.openSettings());
    header.append(title, scope, stop, refresh, clear, settings);
    return header;
  }

  private buildInputRow(): HTMLElement {
    const row = document.createElement("div");
    row.className = "ws-search-row";
    const replaceToggle = iconButton("ws-replace-toggle", CHEVRON_RIGHT, "置換欄の表示切替");
    replaceToggle.setAttribute("aria-expanded", "false");
    replaceToggle.addEventListener("click", () => this.toggleReplace());
    const input = document.createElement("input");
    input.placeholder = "検索";
    input.spellcheck = false;
    const toggles = document.createElement("span");
    toggles.className = "ws-toggles";
    toggles.append(...MATCH_TOGGLES.map(([icon, key]) => this.targetToggle(icon, key)));
    row.append(replaceToggle, input, toggles);
    return row;
  }

  private toggleReplace() {
    this.replaceVisible = !this.replaceVisible;
    this.replaceRow.hidden = !this.replaceVisible;
    this.replaceToggle.textContent = this.replaceVisible ? CHEVRON_DOWN : CHEVRON_RIGHT;
    this.replaceToggle.setAttribute("aria-expanded", String(this.replaceVisible));
    if (this.replaceVisible) this.replaceInput.focus();
    this.ports.onViewChange();
  }

  private buildReplaceRow(): HTMLElement {
    const row = document.createElement("div");
    row.className = "ws-replace-row";
    const input = document.createElement("input");
    input.placeholder = "置換後";
    input.spellcheck = false;
    const hint = document.createElement("span");
    hint.className = "ws-replace-hint";
    hint.textContent = "一致行の置換";
    row.append(input, hint);
    return row;
  }

  private targetToggle(icon: string, key: ToggleKey): HTMLButtonElement {
    const button = iconButton("ws-toggle", icon, optionTitle(key));
    button.classList.toggle("on", this.options[key]);
    button.addEventListener("click", () => {
      const next = { ...this.options };
      next[key] = !next[key];
      this.options = clampSearchOptions(next);
      this.syncTargetToggles();
      this.commitOptions();
    });
    this.toggleButtons.set(key, button);
    return button;
  }

  setSearchOptions(options: WorkspaceSearchOptions) {
    this.options = clampSearchOptions(options);
    this.syncTargetToggles();
    if (!this.folderRoot || !this.isOpen) {
      return;
    }
    if (this.showing && this.searchInput.value) this.queueSearch(0);
    else this.ports.onViewChange();
  }

  private openSettings() {
    const opened = this.options;
    openSearchSettings(this.options, {
      onChange: (options) => {
        this.options = options;
        this.ports.onOptionsChange(options);
        this.syncTargetToggles();
      },
      // 何も変えずに閉じたなら検索し直さない。走査中なら結果がそこで捨てられる
      onClose: () => {
        if (!sameSearchOptions(opened, this.options)) this.commitOptions();
      },
    });
  }

  private syncTargetToggles() {
    for (const [key, button] of this.toggleButtons) button.classList.toggle("on", this.options[key]);
  }

  private commitOptions() {
    this.ports.onOptionsChange(this.options);
    if (this.searchInput.value) this.queueSearch(0);
    else this.ports.onViewChange();
  }

  private queueSearch(delay = 150) {
    if (!this.folderRoot || !this.isOpen) return;
    const pat = this.searchInput.value;
    this.state.pattern = pat;
    this.state.selected = null;
    this.openRequest++;
    const gen = ++this.searchGen;
    window.clearTimeout(this.searchTimer);
    // 条件が1つでも変われば最初から引き直す (前回の結果は再利用しない)。
    // 世代が変わった時点で走行中の結果は捨てると決まっているので、その場で止める。
    // 放っておくと走り切るまで次が始まらず、その間の途中経過も世代違いで捨てられて
    // 画面が空のまま待たされる。
    if (this.running) this.cancelRunningSearch();
    if (!pat) {
      this.setOutcome(null);
      this.ports.onClear?.();
      return;
    }
    this.setOutcome("searching");
    this.searchTimer = window.setTimeout(() => {
      void this.run(gen, pat, this.options).catch((error) => this.reportUiError(error));
    }, delay);
  }

  // 走査量は無制限が既定なので、待たされたら止められる必要がある
  private stop() {
    this.searchGen++; // 世代を進めれば、走行中の結果も待機中の要求も捨てられる
    window.clearTimeout(this.searchTimer);
    if (this.running) this.cancelRunningSearch(); // 走っていないなら止めるものがない
    // すでに届いた結果は有用なので、停止しても表示したままにする。
    this.setOutcome("stopped");
  }

  private clear(focus = true) {
    this.stop();
    this.openRequest++;
    this.setOutcome(null);
    this.searchInput.value = "";
    this.syncSearchInput();
    this.state.pattern = "";
    this.state.selected = null;
    if (focus) this.searchInput.focus();
    this.ports.onClear?.();
  }

  private cancelRunningSearch() {
    const searchId = this.runningSearchId;
    if (searchId === null) return;
    try {
      void Promise.resolve(this.ports.onCancel(searchId)).catch((error) => {
        void this.reportCancelError(error);
      });
    } catch (error) {
      void this.reportCancelError(error);
    }
  }

  private async reportCancelError(error: unknown) {
    try {
      if (this.ports.onCancelError) await this.ports.onCancelError(error);
      else await this.ports.onError(error);
    } catch (reportError) {
      console.error("検索中止エラーを表示できませんでした", reportError);
    }
  }

  // 検索中に backend から届いた途中経過。世代が変わっていれば捨てる
  // (打ち切った検索の取りこぼしが次の検索の結果に混ざらないようにする)。
  acceptBatch(searchId: number, results: WorkspaceSearchResult[]) {
    if (searchId !== this.searchGen || this.folderRoot === null || this.state.outcome !== "searching") return;
    this.state.partial.push(...results);
    this.autoCollapse(this.state.partial);
    // backend が送出間隔を制限するため、ここで同じ待機を重ねない。
    this.ports.onViewChange();
  }

  // 件数が多いときはファイル一覧を先に見せる (中身は必要な分だけ開く)。
  // ただし利用者が畳み方を触ったあとは、途中経過が届くたびに上書きしない
  private autoCollapse(results: WorkspaceSearchResult[]) {
    if (this.state.collapseTouched) return;
    this.state.collapseByDefault = results.length > AUTO_COLLAPSE_MATCHES;
    this.state.collapsed.clear();
  }

  private clearRenderCache() {
    this.sectionedCache = null;
    this.groupRowCache.clear();
  }

  private setOutcome(outcome: SearchState) {
    this.state.outcome = outcome;
    this.searchStop.hidden = outcome !== "searching";
    if (outcome !== "stopped") this.state.partial = [];
    if (outcome === null) this.summary.hidden = true;
    if (outcome === "searching") this.state.collapseTouched = false; // 新しい検索の始まり
    if (outcome === "searching" || outcome === null) this.clearRenderCache();
    else if (outcome !== "stopped") this.sectionedCache = null;
    if (outcome && outcome !== "searching" && outcome !== "stopped") this.autoCollapse(outcome.results);
    this.ports.onViewChange();
  }

  collapseAllGroups() {
    if (!this.shownResults().length) return;
    this.state.collapseTouched = true;
    this.state.collapseByDefault = true;
    this.state.collapsed.clear();
    this.ports.onViewChange();
  }

  expandAllGroups() {
    if (!this.shownResults().length) return;
    this.state.collapseTouched = true;
    this.state.collapseByDefault = false;
    this.state.collapsed.clear();
    this.ports.onViewChange();
  }

  // いま画面に出ている結果。検索中は届いた分、確定後は確定結果
  private shownResults(): WorkspaceSearchResult[] {
    if (this.state.outcome === "searching" || this.state.outcome === "stopped") return this.state.partial;
    return this.state.outcome?.results ?? [];
  }

  private isCollapsed(relPath: string): boolean {
    return this.state.collapsed.has(relPath) !== this.state.collapseByDefault;
  }

  // 新しい検索を開始すると backend 側が前の走査をキャンセルする。
  // 古い Promise の完了を待つと、キャンセル失敗時に新しい条件まで永久に待たされる。
  private async run(gen: number, pat: string, options: WorkspaceSearchOptions) {
    if (gen !== this.searchGen) return; // 待っている間にまた条件が変わった
    let run: Promise<WorkspaceSearchOutcome> | null = null;
    try {
      run = this.ports.onSearch(pat, options, gen);
      this.running = run;
      this.runningSearchId = gen;
      const outcome = await run;
      if (gen === this.searchGen) this.setOutcome(outcome);
    } catch (error) {
      if (gen !== this.searchGen) return;
      this.setOutcome(null);
      try {
        await this.ports.onError(error);
      } catch (reportError) {
        console.error("検索エラーを表示できませんでした", reportError);
      }
    } finally {
      if (this.running === run) {
        this.running = null;
        this.runningSearchId = null;
      }
    }
  }

  // ---- 結果ツリー (ファイル見出し + その下に一致行) ----
  moveSelection(direction: -1 | 1): boolean {
    if (!this.showing) return false;
    const matches = this.visibleMatches();
    if (!matches.length) return false;
    const current = this.state.selected === null
      ? -1
      : matches.findIndex((match) => searchResultKey(match) === this.state.selected);
    const nextIndex = current < 0
      ? (direction > 0 ? 0 : matches.length - 1)
      : Math.max(0, Math.min(matches.length - 1, current + direction));
    const nextMatch = matches[nextIndex];
    const nextKey = searchResultKey(nextMatch);
    if (nextKey !== this.state.selected) {
      const previous = this.pendingOpenPrevious !== undefined ? this.pendingOpenPrevious : this.state.selected;
      this.pendingOpenPrevious = previous;
      this.state.selected = nextKey;
      this.ports.onViewChange();
      this.invokeOpen(nextMatch, false, previous);
    }
    this.ports.onFocusResults?.();
    return true;
  }

  private currentSectioned(): SectionedSearchResults | null {
    if (this.state.outcome === "searching" || this.state.outcome === "stopped") {
      return this.state.partial.length ? this.sectionedResults("partial", this.state.partial) : null;
    }
    if (!this.state.outcome || this.state.outcome.pattern_error) return null;
    return this.sectionedResults("outcome", this.state.outcome.results);
  }

  private visibleMatches(): WorkspaceSearchResult[] {
    const sectioned = this.currentSectioned();
    if (!sectioned) return [];
    const matches: WorkspaceSearchResult[] = [];
    let rendered = 0;

    if (sectioned.fileNameEntries.length) {
      rendered++; // セクション見出し
      for (const entry of sectioned.fileNameEntries) {
        if (rendered >= MAX_RENDERED_ROWS) return matches;
        if (entry.kind === "single") {
          matches.push(entry.match);
          rendered++;
          continue;
        }
        rendered++; // グループ親行
        if (this.isCollapsed(fileNameGroupKey(entry.dirPath))) continue;
        for (const match of entry.matches) {
          if (rendered >= MAX_RENDERED_ROWS) return matches;
          matches.push(match);
          rendered++;
        }
      }
    }

    if (sectioned.contentGroups.length) {
      if (rendered >= MAX_RENDERED_ROWS) return matches;
      rendered++; // セクション見出し
      for (const group of sectioned.contentGroups) {
        if (rendered >= MAX_RENDERED_ROWS) break;
        rendered++;
        if (this.isCollapsed(group.relPath)) continue;
        for (const match of group.matches) {
          if (rendered >= MAX_RENDERED_ROWS) return matches;
          matches.push(match);
          rendered++;
        }
      }
    }
    return matches;
  }

  renderTree(): DocumentFragment {
    return this.state.outcome === "searching" || this.state.outcome === "stopped" ? this.searchingTree() : this.resultTree();
  }

  // 検索中の途中経過 (確定結果と同じ並びで、届いた分だけを見せる)
  private searchingTree(): DocumentFragment {
    const frag = document.createDocumentFragment();
    if (!this.state.partial.length) {
      this.summary.hidden = true;
      frag.appendChild(searchingRow(this.state.outcome === "stopped"));
      return frag;
    }
    const sectioned = this.sectionedResults("partial", this.state.partial);
    this.summary.hidden = false;
    this.summary.replaceChildren(
      countRow(`${sectioned.uniqueFileCount.toLocaleString()} 個のファイルに ${this.state.partial.length.toLocaleString()} 件 (${this.state.outcome === "stopped" ? "検索を中止" : "検索中"})`)
    );
    const container = document.createElement("div");
    container.className = "ws-results";
    this.appendSections(container, sectioned);
    container.appendChild(searchingRow(this.state.outcome === "stopped"));
    frag.appendChild(container);
    return frag;
  }

  private resultTree(): DocumentFragment {
    const outcome = this.state.outcome as WorkspaceSearchOutcome;
    // 確定結果も途中経過と同じ関数に通す。backend の返す順は走査順で、並びは表示の都合
    const sectioned = this.sectionedResults("outcome", outcome.results);
    this.renderSummary(outcome, sectioned.uniqueFileCount);

    const frag = document.createDocumentFragment();
    if (outcome.pattern_error) {
      // 正規表現を打っている途中は必ず壊れる。エラーとして黙らせず、理由だけ出す
      frag.appendChild(warning(outcome.pattern_error));
      return frag;
    }
    if (!sectioned.fileNameEntries.length && !sectioned.contentGroups.length) {
      frag.appendChild(emptyNotice(searchScopeSummary(this.options, outcome.file_name_match_mode)));
      return frag;
    }
    const container = document.createElement("div");
    container.className = "ws-results";
    this.appendSections(container, sectioned);
    frag.appendChild(container);
    return frag;
  }

  // 同一ソースの開閉・選択変更では再計算を省き、検索中の追加バッチは Trie で O(N * L) 更新する
  private sectionedResults(mode: "partial" | "outcome", source: WorkspaceSearchResult[]): SectionedSearchResults {
    const scoreOrder = isScoreOrderMode(this.options);
    const cache = this.sectionedCache;
    if (
      cache &&
      cache.mode === mode &&
      cache.sourceRef === source &&
      cache.scoreOrder === scoreOrder &&
      cache.processedCount === source.length
    ) {
      return cache.sectioned;
    }
    const sectioned = sectionSearchResults(source, this.options);
    this.sectionedCache = {
      mode,
      sourceRef: source,
      processedCount: source.length,
      scoreOrder,
      sectioned,
    };
    return sectioned;
  }

  private appendSections(parent: HTMLElement, sectioned: SectionedSearchResults) {
    let rendered = 0;
    let truncated = false;

    if (sectioned.fileNameEntries.length) {
      parent.appendChild(sectionHeader(`ファイル名一致 (${sectioned.fileNameCount.toLocaleString()}件)`));
      rendered++;
      for (const entry of sectioned.fileNameEntries) {
        if (rendered >= MAX_RENDERED_ROWS) {
          truncated = true;
          break;
        }
        if (entry.kind === "single") {
          parent.appendChild(this.fileNameSingleRow(entry));
          rendered++;
          continue;
        }
        parent.appendChild(this.fileNameGroupRow(entry));
        rendered++;
        if (this.isCollapsed(fileNameGroupKey(entry.dirPath))) continue;
        for (const match of entry.matches) {
          if (rendered >= MAX_RENDERED_ROWS) {
            truncated = true;
            break;
          }
          parent.appendChild(this.fileNameChildRow(entry.dirPath, match));
          rendered++;
        }
        if (truncated) break;
      }
    }

    if (!truncated && sectioned.contentGroups.length) {
      if (rendered >= MAX_RENDERED_ROWS) {
        truncated = true;
      } else {
        parent.appendChild(sectionHeader(`文章内一致 (${sectioned.contentMatchCount.toLocaleString()}件)`));
        rendered++;
        for (const group of sectioned.contentGroups) {
          if (rendered >= MAX_RENDERED_ROWS) {
            truncated = true;
            break;
          }
          parent.appendChild(this.groupRow(group));
          rendered++;
          if (this.isCollapsed(group.relPath)) continue;
          for (const match of group.matches) {
            if (rendered >= MAX_RENDERED_ROWS) {
              truncated = true;
              break;
            }
            parent.appendChild(this.matchRow(match));
            rendered++;
          }
          if (truncated) break;
        }
      }
    }

    if (truncated) {
      parent.appendChild(warning(
        `画面に出せるのはここまで (${rendered.toLocaleString()} 行)。折りたたむか条件を絞れば残りも見られる`
      ));
    }
  }

  private renderSummary(outcome: WorkspaceSearchOutcome, fileCount: number) {
    const summary = this.summary;
    summary.hidden = false;
    summary.replaceChildren();
    if (outcome.pattern_error) return; // 件数を出す段階に達していない
    summary.appendChild(countRow(
      outcome.results.length
        ? `${fileCount.toLocaleString()} 個のファイルに ${outcome.results.length.toLocaleString()} 件の結果`
        : `${outcome.scanned_files.toLocaleString()} 個のファイルを調べて 0 件`
    ));
    // 上限で切ったなら必ず言う。黙って減らすのがいちばん困る
    if (outcome.hit_file_limit) summary.appendChild(warning("最大ファイル数で列挙を打ち切った"));
    if (outcome.hit_result_limit) summary.appendChild(warning("最大結果数で検索を打ち切った"));
    if (outcome.skipped_files) {
      summary.appendChild(warning(
        `${outcome.skipped_files.toLocaleString()} 件のファイルを読み取れず、完全には検索できなかった`
      ));
    }
  }

  resultFilePaths(): string[] {
    const sectioned = this.sectionedCache?.sectioned;
    if (!sectioned) return [];
    const seen = new Set<string>();
    const paths: string[] = [];
    const add = (relPath: string) => {
      if (!seen.has(relPath)) {
        seen.add(relPath);
        paths.push(relPath);
      }
    };
    for (const entry of sectioned.fileNameEntries) {
      if (entry.kind === "single") add(entry.relPath);
      else for (const match of entry.matches) add(match.rel_path);
    }
    for (const group of sectioned.contentGroups) add(group.relPath);
    return paths;
  }

  private groupTitle(relPath: string): string {
    const modified = this.ports.getModified?.(relPath);
    return modified != null ? `${relPath}\n更新日時: ${formatTreeModified(modified)}` : relPath;
  }

  private syncMetadataSpans(relPath: string, modifiedEl: HTMLElement, sizeEl: HTMLElement) {
    const showModified = this.ports.getShowModified?.() ?? false;
    const showSize = this.ports.getShowSize?.() ?? false;
    modifiedEl.hidden = !showModified;
    sizeEl.hidden = !showSize;
    if (showModified) {
      const modified = this.ports.getModified?.(relPath);
      modifiedEl.textContent = modified != null ? formatTreeModified(modified) : "";
    } else {
      modifiedEl.textContent = "";
    }
    if (showSize) {
      const size = this.ports.getSize?.(relPath);
      sizeEl.textContent = size != null ? formatFileSize(size) : "";
    } else {
      sizeEl.textContent = "";
    }
  }

  private toggleCollapse(key: string) {
    this.state.collapseTouched = true;
    // 集合が持つのは「既定と逆にするキー」。既定へ戻すなら取り除く
    if (this.state.collapsed.has(key)) this.state.collapsed.delete(key);
    else this.state.collapsed.add(key);
    this.ports.onViewChange();
    this.ports.onFocusResults?.();
  }

  private createMetadataSpans(relPath: string): [HTMLElement, HTMLElement] {
    const modified = document.createElement("span");
    modified.className = "ws-meta ws-meta-modified";
    const size = document.createElement("span");
    size.className = "ws-meta ws-meta-size";
    this.syncMetadataSpans(relPath, modified, size);
    return [modified, size];
  }

  private fileNameGroupRow(entry: FileNameGroupEntry): HTMLElement {
    const key = fileNameGroupKey(entry.dirPath);
    const collapsed = this.isCollapsed(key);
    const div = document.createElement("div");
    div.className = "ws-group ws-filename-group";
    const twisty = document.createElement("span");
    twisty.className = "ws-twisty";
    twisty.textContent = collapsed ? "›" : "⌄";
    const dir = document.createElement("span");
    dir.className = "ws-file";
    dir.textContent = `${entry.dirPath}/`;
    const spacer = document.createElement("span");
    spacer.className = "ws-dir";
    const count = document.createElement("span");
    count.className = "ws-count";
    count.textContent = String(entry.matches.length);
    div.append(twisty, dir, spacer, count);
    div.title = `${entry.dirPath}/ (${entry.matches.length}件)`;
    div.addEventListener("click", () => this.toggleCollapse(key));
    return div;
  }

  private fileNameSingleRow(entry: FileNameSingleEntry): HTMLElement {
    const selected = this.state.selected === searchResultKey(entry.match);
    const div = document.createElement("div");
    div.className = `ws-match ws-filename-single${selected ? " sel" : ""}`;
    const prefixLen = filenamePreviewPrefixLength(entry.match);
    const fileStart = entry.dirPath ? entry.dirPath.length + 1 : 0;
    const name = document.createElement("span");
    name.className = "ws-file";
    name.appendChild(highlightedPreview(
      entry.fileName,
      shiftHighlights(entry.match.highlights, prefixLen + fileStart, [...entry.fileName].length)
    ));
    const dir = document.createElement("span");
    dir.className = "ws-dir";
    if (entry.dirPath) {
      dir.appendChild(highlightedPreview(
        entry.dirPath,
        shiftHighlights(entry.match.highlights, prefixLen, [...entry.dirPath].length)
      ));
    }
    const [modified, size] = this.createMetadataSpans(entry.relPath);
    div.append(name, dir, modified, size);
    div.title = this.groupTitle(entry.relPath);
    div.addEventListener("click", () => this.invokeOpen(entry.match, false));
    this.bindOpen(div, () => entry.match);
    return div;
  }

  private fileNameChildRow(groupDirPath: string, match: WorkspaceSearchResult): HTMLElement {
    const selected = this.state.selected === searchResultKey(match);
    const div = document.createElement("div");
    div.className = `ws-match ws-filename-child${selected ? " sel" : ""}`;
    const prefixLen = filenamePreviewPrefixLength(match);
    const trimPrefix = `${groupDirPath}/`;
    const subPath = match.rel_path.startsWith(trimPrefix) ? match.rel_path.slice(trimPrefix.length) : match.rel_path;
    const subStart = match.rel_path.startsWith(trimPrefix) ? trimPrefix.length : 0;
    const name = document.createElement("span");
    name.className = "ws-file";
    name.appendChild(highlightedPreview(
      subPath,
      shiftHighlights(match.highlights, prefixLen + subStart, [...subPath].length)
    ));
    const spacer = document.createElement("span");
    spacer.className = "ws-dir";
    const [modified, size] = this.createMetadataSpans(match.rel_path);
    div.append(name, spacer, modified, size);
    div.title = this.groupTitle(match.rel_path);
    div.addEventListener("click", () => this.invokeOpen(match, false));
    this.bindOpen(div, () => match);
    return div;
  }

  private groupRow(group: ResultGroup): HTMLElement {
    const collapsed = this.isCollapsed(group.relPath);
    const title = this.groupTitle(group.relPath);
    const cached = this.groupRowCache.get(group.relPath);
    if (cached) {
      cached.firstMatch = group.matches[0];
      cached.twisty.textContent = collapsed ? "›" : "⌄";
      cached.count.textContent = String(group.matches.length);
      cached.row.title = title;
      this.syncMetadataSpans(group.relPath, cached.modified, cached.size);
      return cached.row;
    }
    const div = document.createElement("div");
    div.className = "ws-group";
    const twisty = document.createElement("span");
    twisty.className = "ws-twisty";
    twisty.textContent = collapsed ? "›" : "⌄";
    const name = document.createElement("span");
    name.className = "ws-file";
    name.textContent = group.fileName;
    const dir = document.createElement("span");
    dir.className = "ws-dir";
    dir.textContent = group.dirPath;
    const [modified, size] = this.createMetadataSpans(group.relPath);
    const count = document.createElement("span");
    count.className = "ws-count";
    count.textContent = String(group.matches.length);
    div.append(twisty, name, dir, modified, size, count);
    div.title = title;
    const entry = { row: div, twisty, count, modified, size, firstMatch: group.matches[0] };
    div.addEventListener("click", () => this.toggleCollapse(group.relPath));
    this.bindOpen(div, () => entry.firstMatch);
    this.groupRowCache.set(group.relPath, entry);
    return div;
  }

  private matchRow(match: WorkspaceSearchResult): HTMLElement {
    const selected = this.state.selected === searchResultKey(match);
    const cached = this.matchRowCache.get(match);
    if (cached) {
      cached.row.classList.toggle("sel", selected);
      if (cached.replace) cached.replace.hidden = !this.replaceVisible;
      return cached.row;
    }
    const div = document.createElement("div");
    div.className = `ws-match${selected ? " sel" : ""}`;
    const mark = document.createElement("span");
    mark.className = "ws-line";
    mark.textContent = match.is_filename ? "名" : String(match.line + 1);
    const preview = document.createElement("span");
    preview.className = "ws-preview";
    preview.appendChild(highlightedPreview(match.preview, match.highlights));
    div.append(mark, preview);
    let replace: HTMLButtonElement | undefined;
    if (!match.is_filename) {
      replace = document.createElement("button");
      replace.className = "ws-replace-button";
      replace.type = "button";
      replace.textContent = "置換";
      replace.title = "この一致だけ置換";
      replace.hidden = !this.replaceVisible;
      replace.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void this.invokeReplace(match);
      });
      div.appendChild(replace);
    }
    div.title = match.preview;
    div.addEventListener("click", () => this.invokeOpen(match, false));
    this.bindOpen(div, () => match);
    this.matchRowCache.set(match, { row: div, replace });
    return div;
  }

  private async invokeReplace(match: WorkspaceSearchResult) {
    if (this.replacementInProgress) return;
    this.replacementInProgress = true;
    this.openRequest++; // 置換開始前の「開く」完了を無効化する
    try {
      const replaced = await this.ports.onReplace(match, this.replaceInput.value);
      if (replaced === false) return;
      // 未保存の本文はディスク検索で戻せない。onReplace 側の編集通知で
      // 既存結果を補正済みなので、ここで古いディスク内容を検索し直さない。
    } catch (error) {
      await this.reportUiError(error);
    } finally {
      this.replacementInProgress = false;
    }
  }

  private invokeOpen(match: WorkspaceSearchResult, newTab: boolean, optimisticPrevious?: string | null) {
    const request = ++this.openRequest;
    const key = searchResultKey(match);
    const optimistic = optimisticPrevious !== undefined;
    if (!optimistic) this.pendingOpenPrevious = undefined;
    const query: SearchHighlightQuery = {
      pat: this.state.pattern,
      matchCase: this.options.match_case,
      useRegex: this.options.use_regex,
      wholeWord: this.options.whole_word,
    };
    const rollbackSelection = () => {
      if (!optimistic || request !== this.openRequest) return;
      this.pendingOpenPrevious = undefined;
      if (this.state.selected !== key) return;
      this.state.selected = optimisticPrevious;
      this.ports.onViewChange();
    };
    try {
      void Promise.resolve(this.ports.onOpen(match, newTab, query))
        .then((opened) => {
          if (request === this.openRequest) this.pendingOpenPrevious = undefined;
          if (opened === false) {
            rollbackSelection();
            return;
          }
          if (request !== this.openRequest) return;
          if (this.state.selected !== key) {
            this.state.selected = key;
            this.ports.onViewChange();
          }
        })
        .catch((error) => {
          rollbackSelection();
          return this.reportUiError(error);
        });
    } catch (error) {
      rollbackSelection();
      void this.reportUiError(error);
    }
  }

  private async reportUiError(error: unknown) {
    try {
      await this.ports.onError(error);
    } catch (reportError) {
      console.error("検索結果を開けませんでした", reportError);
    }
  }

  // ホイールクリックと右クリックは、どちらの行でも「新規タブで開く」入口になる
  private bindOpen(row: HTMLElement, getMatch: () => WorkspaceSearchResult) {
    row.addEventListener("auxclick", (e) => {
      if (!isMiddleClick(e)) return;
      e.preventDefault();
      this.invokeOpen(getMatch(), true);
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const match = getMatch();
      this.ports.onContextMenu(e.clientX, e.clientY, {
        relPath: match.rel_path,
        isDir: false,
        goto: searchResultGoto(match),
      });
    });
  }
}

function createSearchViewState(): SearchViewState {
  return {
    pattern: "",
    outcome: null,
    partial: [],
    selected: null,
    collapseByDefault: false,
    collapsed: new Set(),
    collapseTouched: false,
  };
}

function cloneSearchOptions(options: WorkspaceSearchOptions): WorkspaceSearchOptions {
  return clampSearchOptions({
    ...options,
    exclude_dirs: [...options.exclude_dirs],
    exclude_globs: [...options.exclude_globs],
  });
}

function cloneSearchResult(result: WorkspaceSearchResult): WorkspaceSearchResult {
  return {
    ...result,
    highlights: result.highlights.map(([start, length]) => [start, length]),
  };
}

function cloneSearchOutcome(outcome: SearchState): WorkspaceSearchOutcome | "stopped" | null {
  if (outcome === null || outcome === "stopped") return outcome;
  if (outcome === "searching") return "stopped";
  return {
    ...outcome,
    results: outcome.results.map(cloneSearchResult),
  };
}

const FILENAME_PREVIEW_PREFIX = "ファイル名: ";

function filenamePreviewPrefixLength(match: Pick<WorkspaceSearchResult, "preview">): number {
  return match.preview.startsWith(FILENAME_PREVIEW_PREFIX) ? FILENAME_PREVIEW_PREFIX.length : 0;
}

function fileNameGroupKey(dirPath: string): string {
  return `fn-group:${dirPath}`;
}

function sectionHeader(text: string): HTMLElement {
  const div = document.createElement("div");
  div.className = "ws-section-header";
  div.textContent = text;
  return div;
}

function shiftHighlights(highlights: [number, number][], offset: number, maxLen: number): [number, number][] {
  if (!highlights.length || maxLen <= 0) return [];
  const out: [number, number][] = [];
  for (const [start, length] of highlights) {
    const s = Math.max(0, start - offset);
    const e = Math.min(maxLen, start + length - offset);
    if (e > s) out.push([s, e - s]);
  }
  return out;
}

function searchResultKey(result: Pick<WorkspaceSearchResult, "rel_path" | "line" | "col" | "is_filename">): string {
  return `${result.rel_path}\u0000${result.line}\u0000${result.col}\u0000${result.is_filename ? "name" : "text"}`;
}

function searchingRow(stopped: boolean): HTMLElement {
  const div = document.createElement("div");
  div.className = "ws-empty";
  if (!stopped) {
    div.textContent = "検索中…";
    return div;
  }
  const title = document.createElement("div");
  title.textContent = "検索を中止しました";
  const detail = document.createElement("div");
  detail.className = "ws-empty-detail";
  detail.textContent = "検索を中止したため、ここまでに見つかった途中結果だけを表示しています。";
  div.append(title, detail);
  return div;
}

function countRow(text: string): HTMLElement {
  const div = document.createElement("div");
  div.textContent = text;
  return div;
}

function warning(text: string): HTMLElement {
  const div = document.createElement("div");
  div.className = "ws-warning";
  div.textContent = text;
  return div;
}

function emptyNotice(detail: string): HTMLElement {
  const empty = document.createElement("div");
  empty.className = "ws-empty";
  const title = document.createElement("div");
  title.textContent = "見つかりません";
  const excluded = document.createElement("div");
  excluded.className = "ws-empty-detail";
  excluded.textContent = detail;
  empty.append(title, excluded);
  return empty;
}

function adjustResultAfterEdits(result: WorkspaceSearchResult, edits: EditManyItem[]): WorkspaceSearchResult[] {
  let current: WorkspaceSearchResult | null = result;
  const ordered = [...edits].sort((a, b) => comparePos(b.start, a.start));
  for (const edit of ordered) {
    if (!current) break;
    current = adjustResultAfterEdit(current, edit);
  }
  return current ? [current] : [];
}

function adjustResultAfterEdit(result: WorkspaceSearchResult, edit: EditManyItem): WorkspaceSearchResult | null {
  const length = result.highlights[0]?.[1] ?? 0;
  const start = { line: result.line, col: result.col };
  const end = { line: result.line, col: result.col + length };
  const insertion = comparePos(edit.start, edit.end) === 0;
  const overlaps = insertion
    ? comparePos(start, edit.start) < 0 && comparePos(edit.start, end) < 0
    : comparePos(start, edit.end) < 0 && comparePos(edit.start, end) < 0;
  if (overlaps || (!length && comparePos(start, edit.start) === 0 && !insertion)) return null;
  if (comparePos(start, edit.end) < 0) return result;
  const mapped = mapPositionAfterEdit(start, edit);
  return { ...result, line: mapped.line, col: mapped.col };
}

function mapPositionAfterEdit(pos: { line: number; col: number }, edit: EditManyItem) {
  if (comparePos(pos, edit.start) < 0) return pos;
  const replacementLines = edit.text.split("\n");
  const replacementEnd = replacementLines.length === 1
    ? { line: edit.start.line, col: edit.start.col + [...replacementLines[0]].length }
    : {
      line: edit.start.line + replacementLines.length - 1,
      col: [...replacementLines[replacementLines.length - 1]].length,
    };
  if (comparePos(pos, edit.end) >= 0) {
    if (pos.line === edit.end.line) {
      return { line: replacementEnd.line, col: replacementEnd.col + pos.col - edit.end.col };
    }
    return {
      line: pos.line + replacementEnd.line - edit.end.line,
      col: pos.col,
    };
  }
  return replacementEnd;
}
