// エディタ上部を一行占有する検索/置換バー。実際の検索は backend 全体走査へ委譲。
import { showMessage } from "../shared/prompt";
import { addSearchInputActions } from "../shared/search-input-actions";
import { optionTitle, type SearchHighlightQuery } from "../shared/workspace-search-options";
import { unescapePattern } from "./editor-math";

const SEARCH_HELP = String.raw`検索条件
Aa：大文字小文字を区別する。オフなら ABC と abc も一致する。
ab：単語単位で検索する。例：cat は scatter の一部には一致しない。
.*：正規表現で検索する。例：foo.* は foo から同じ行の残りに一致する。
3つの条件は組み合わせ可能。入力や条件を変えると検索が更新される。不正な正規表現は検索バーに理由を表示する。

移動・一覧
▼／検索欄のEnter：次の一致へ移動。
▲／検索欄のShift+Enter：前の一致へ移動。
全て：未保存の編集も含む、現在の文書全体の一致一覧を開く。
検索・置換欄のEsc／✕：検索バーを閉じる（検索中は1回目のEscで検索を中止）。

置換
置換：検索で見つけた一致を選択中なら置換して次へ進む。それ以外は次の一致を探す。
選択のみ：全て検索パネルが開いていて選択項目があるときはその選択項目を一括置換する。それ以外は本文で選んだ範囲に完全に収まる一致だけ一括置換する。検索・置換欄へ移動しても対象範囲を保持する。本文で選び直すと対象範囲を更新する。選択がなければ使えない。
全置換：現在の文書全体を置換する。
置換欄が空なら一致文字列を削除する。検索欄が空なら置換しない。

入力記法・制約
通常検索（.*オフ）と置換欄では次の記法を使える。
\n：改行。例：foo\nbar は foo と次の行の bar。
\t：タブ。例：名前\t値 はタブ区切り。
\\：バックスラッシュ。例：C:\\work は C:\work。
改行をまたぐ検索は .* と ab が両方オフの場合だけ使える。
正規表現の検索欄は正規表現として解釈し、検索対象は行内だけ。
置換欄は正規表現オンでも上の記法を解釈する。$1 などのキャプチャ参照は展開せず、その文字を挿入する。

入力欄の操作
各入力欄の×：その欄を消去して同じ入力欄にフォーカスを戻す。検索欄を消すと強調表示と一致一覧も解除する。
右クリック：切り取り・コピー・貼り付け・全選択。貼り付けは入力欄の選択範囲を置き換える。`;

const HUGE_FIND_DEBOUNCE_MS = 200;

export class FindBar {
  private root: HTMLElement;
  private findIn: HTMLInputElement;
  private repIn: HTMLInputElement;
  private caseChk: HTMLInputElement;
  private regexChk: HTMLInputElement;
  private wordChk: HTMLInputElement;
  private syncFindInput: () => void;
  private status: HTMLElement;
  private stopBtn: HTMLButtonElement;
  private isHuge = false;
  private searching = false;
  private debounceTimer: number | undefined;
  private onFind: (pat: string, forward: boolean, matchCase: boolean, useRegex: boolean, wholeWord: boolean) => Promise<boolean>;
  private onReplaceAll: (pat: string, rep: string, matchCase: boolean, useRegex: boolean, wholeWord: boolean) => Promise<number>;
  private onReplaceNext: (pat: string, rep: string, matchCase: boolean, useRegex: boolean, wholeWord: boolean) => Promise<boolean>;
  private onReplaceSelection: (pat: string, rep: string, matchCase: boolean, useRegex: boolean, wholeWord: boolean) => Promise<number>;
  private onDone: () => void;
  private onError: (message: string, error: unknown) => void | Promise<void>;
  private onInitialQuery?: (pat: string, matchCase: boolean, useRegex: boolean, wholeWord: boolean) => void;
  private onCancelFind?: () => void;
  private onVisibilityChange?: (open: boolean) => void;
  private running: Promise<void> = Promise.resolve();
  private findRequest = 0;

  constructor(
    private host: HTMLElement,
    onFind: FindBar["onFind"],
    onReplaceAll: FindBar["onReplaceAll"],
    onReplaceSelection: FindBar["onReplaceSelection"],
    onReplaceNext: FindBar["onReplaceNext"],
    onDone: () => void,
    onError: (message: string, error: unknown) => void | Promise<void>,
    onInitialQuery?: FindBar["onInitialQuery"],
    private onFindAll?: (query: SearchHighlightQuery) => Promise<void>,
    onCancelFind?: () => void,
    onVisibilityChange?: (open: boolean) => void,
    private onQueryChange?: (query: SearchHighlightQuery) => void,
  ) {
    this.onFind = onFind;
    this.onReplaceAll = onReplaceAll;
    this.onReplaceNext = onReplaceNext;
    this.onDone = onDone;
    this.onError = onError;
    this.onInitialQuery = onInitialQuery;
    this.onReplaceSelection = onReplaceSelection;
    this.onCancelFind = onCancelFind;
    this.onVisibilityChange = onVisibilityChange;

    this.root = document.createElement("div");
    this.root.className = "ve-find";
    this.root.hidden = true;
    this.root.innerHTML = `
      <div class="ve-find-row">
        <input class="ve-find-in" placeholder="検索" aria-label="検索" spellcheck="false" />
        <span class="ve-find-options">
          <label class="ve-find-case"><input type="checkbox" /> Aa</label>
          <label class="ve-find-word"><input type="checkbox" /> ab</label>
          <label class="ve-find-regex"><input type="checkbox" /> .*</label>
        </span>
        <button class="ve-find-prev" title="前へ (Shift+Enter)">▲</button>
        <button class="ve-find-next" title="次へ (Enter)">▼</button>
        <button class="ve-find-all" type="button" title="全て検索">全て</button>
        <button class="ve-find-help" type="button" title="検索・置換のヘルプ" aria-label="検索・置換のヘルプ">?</button>
        <span class="ve-find-status-wrap">
          <span class="ve-find-status"></span>
          <button class="ve-find-stop" type="button" title="検索を中止 (Esc)" aria-label="検索を中止" hidden>⏹</button>
        </span>
        <input class="ve-rep-in" placeholder="置換" aria-label="置換" spellcheck="false" />
        <div class="ve-rep-actions"><button class="ve-rep-next">置換</button><button class="ve-rep-selection" disabled>選択のみ</button><button class="ve-rep-all">全置換</button></div>
        <button class="ve-find-close" title="閉じる (Esc)">✕</button>
      </div>`;
    host.appendChild(this.root);

    this.findIn = this.root.querySelector(".ve-find-in")!;
    this.repIn = this.root.querySelector(".ve-rep-in")!;
    this.caseChk = this.root.querySelector(".ve-find-case input")!;
    this.regexChk = this.root.querySelector(".ve-find-regex input")!;
    this.wordChk = this.root.querySelector(".ve-find-word input")!;
    this.status = this.root.querySelector(".ve-find-status")!;
    this.stopBtn = this.root.querySelector(".ve-find-stop")!;
    this.stopBtn.addEventListener("click", () => this.cancelActiveFind(true));
    for (const [selector, key] of [["case", "match_case"], ["word", "whole_word"], ["regex", "use_regex"]] as const) {
      const label = this.root.querySelector<HTMLElement>(`.ve-find-${selector}`)!;
      label.title = optionTitle(key);
      label.querySelector("input")!.setAttribute("aria-label", optionTitle(key));
    }
    this.syncFindInput = addSearchInputActions(this.findIn, error => this.reportError("入力を編集できませんでした", error));
    this.findIn.parentElement!.classList.add("ve-find-field");
    addSearchInputActions(this.repIn, error => this.reportError("入力を編集できませんでした", error));
    this.repIn.parentElement!.classList.add("ve-rep-field");

    this.findIn.addEventListener("input", () => this.scheduleFind(true));
    this.root.querySelector(".ve-find-help")!.addEventListener("click", () => {
      void showMessage("エディタ検索・置換ヘルプ", SEARCH_HELP, "閉じる", "pf-help-box");
    });
    this.findIn.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.runFind(!e.shiftKey);
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (this.searching) {
          this.cancelActiveFind(true);
        } else {
          this.close();
        }
      }
    });
    this.caseChk.addEventListener("change", () => this.scheduleFind(true));
    this.regexChk.addEventListener("change", () => this.scheduleFind(true));
    this.wordChk.addEventListener("change", () => this.scheduleFind(true));
    this.repIn.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (this.searching) this.cancelActiveFind(true);
        else this.close();
      }
    });
    this.root.querySelector(".ve-find-next")!.addEventListener("click", () => this.runFind(true));
    this.root.querySelector(".ve-find-prev")!.addEventListener("click", () => this.runFind(false));
    this.root.querySelector(".ve-find-all")!.addEventListener("click", () => this.run(async () => { await this.onFindAll?.(this.query); }));
    this.root.querySelector(".ve-find-close")!.addEventListener("click", () => this.close());
    this.root.querySelector(".ve-rep-all")!.addEventListener("click", () => this.run(() => this.replaceAll()));
    this.root.querySelector(".ve-rep-selection")!.addEventListener("click", () => this.run(() => this.replaceSelection()));
    this.root.querySelector(".ve-rep-next")!.addEventListener("click", () => this.run(() => this.replaceNext()));
  }

  setHuge(huge: boolean) {
    this.isHuge = huge;
  }

  get showing(): boolean {
    return !this.root.hidden;
  }

  open(initial: string) {
    const wasHidden = this.root.hidden;
    this.host.classList.add("ve-search-open");
    this.root.hidden = false;
    if (initial) this.findIn.value = initial;
    this.syncFindInput();
    this.status.textContent = "";
    this.onInitialQuery?.(this.findIn.value, ...this.options);
    this.findIn.focus();
    this.findIn.select();
    if (wasHidden) this.onVisibilityChange?.(true);
  }

  /** 検索語や検索結果パネルを保持したまま検索入力欄へフォーカスし全選択する。 */
  focusFindInput(): void {
    if (this.root.hidden) {
      this.open("");
      return;
    }
    this.findIn.focus();
    this.findIn.select();
  }

  close() {
    const wasShowing = !this.root.hidden;
    window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    this.findRequest++;
    this.setSearching(false);
    this.onCancelFind?.();
    this.host.classList.remove("ve-search-open");
    this.root.hidden = true;
    this.onDone();
    if (wasShowing) this.onVisibilityChange?.(false);
  }

  setProgress(text: string) {
    this.status.textContent = text;
    this.status.title = text;
  }

  setSelectionAvailable(available: boolean) {
    this.root.querySelector<HTMLButtonElement>(".ve-rep-selection")!.disabled = !available;
  }

  private setSearching(active: boolean) {
    this.searching = active;
    this.stopBtn.hidden = !active;
  }

  private cancelActiveFind(showCancelledStatus: boolean) {
    window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    this.findRequest++;
    this.setSearching(false);
    this.onCancelFind?.();
    if (showCancelledStatus) {
      this.setProgress("検索を中止");
      this.findIn.focus();
    }
  }

  private scheduleFind(forward: boolean) {
    window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    if (!this.isHuge) {
      this.runFind(forward);
      return;
    }
    if (this.searching) {
      this.findRequest++;
      this.setSearching(false);
      this.onCancelFind?.();
    }
    if (!this.findIn.value) {
      this.runFind(forward);
      return;
    }
    this.onQueryChange?.(this.query);
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = undefined;
      this.runFind(forward);
    }, HUGE_FIND_DEBOUNCE_MS);
  }

  private get options(): [boolean, boolean, boolean] {
    return [this.caseChk.checked, this.regexChk.checked, this.wordChk.checked];
  }

  get query(): SearchHighlightQuery {
    const [matchCase, useRegex, wholeWord] = this.options;
    return { pat: useRegex ? this.findIn.value : unescapePattern(this.findIn.value), matchCase, useRegex, wholeWord };
  }

  private async next(forward: boolean) {
    window.clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    const request = ++this.findRequest;
    const pat = this.findIn.value;
    if (!pat) {
      this.setSearching(false);
      await this.onFind("", forward, ...this.options);
      if (request === this.findRequest) this.status.textContent = "";
      return;
    }
    // 後方検索やチャンク検索の最初のIPC往復中は無反応に見えるため、開始直後に表示する
    // (チャンク検索が進捗を報告し始めればこの文言は setProgress() で上書きされる)。
    this.setSearching(true);
    this.status.textContent = "検索中…";
    let ok: boolean;
    try {
      ok = await this.onFind(pat, forward, ...this.options);
    } catch (error) {
      if (request !== this.findRequest) return;
      this.setSearching(false);
      throw error;
    }
    if (request !== this.findRequest) return;
    this.setSearching(false);
    this.status.textContent = ok ? "" : "見つかりません";
  }

  private runFind(forward: boolean) {
    void this.next(forward)
      .catch((error) => this.reportError("検索・置換を実行できませんでした", error));
  }

  private async replaceAll() {
    const pat = this.findIn.value;
    if (!pat) return;
    const n = await this.onReplaceAll(pat, this.repIn.value, ...this.options);
    this.status.textContent = `${n}件置換`;
  }

  private async replaceSelection() {
    const pat = this.findIn.value;
    if (!pat) return;
    const n = await this.onReplaceSelection(pat, this.repIn.value, ...this.options);
    this.status.textContent = `${n}件置換`;
  }

  private async replaceNext() {
    const pat = this.findIn.value;
    if (!pat) return;
    const ok = await this.onReplaceNext(pat, this.repIn.value, ...this.options);
    this.status.textContent = ok ? "" : "見つかりません";
  }

  private run(operation: () => Promise<void>) {
    this.running = this.running
      .catch(() => {})
      .then(operation)
      .catch((error) => this.reportError("検索・置換を実行できませんでした", error));
  }

  private async reportError(message: string, error: unknown) {
    if (String(error).includes("検索パターンが不正")) {
      this.setProgress(String(error));
      return;
    }
    this.status.textContent = "操作に失敗しました";
    try {
      await this.onError(message, error);
    } catch (reportError) {
      console.error("検索エラーを表示できませんでした", reportError);
    }
  }
}
