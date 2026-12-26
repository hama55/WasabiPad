// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSearchResults } from "./editor-search-results";
import type { FindResult } from "../api";

const query = { pat: "foo", matchCase: false, useRegex: false, wholeWord: false };
const hit = (line: number): FindResult => ({ start: { line, col: 0 }, end: { line, col: 3 } });
beforeEach(() => document.body.replaceChildren());

describe("Feature: エディタ検索結果パネル", () => {
  it("Scenario: 上下の辺をドラッグして反対側を固定したまま高さを変える", () => {
    // Given: 開いた結果パネル
    const panel = new EditorSearchResults({ search: async () => [], line: async () => "", select: vi.fn() });
    panel.open(query);
    const root = document.querySelector<HTMLElement>(".editor-search-results")!;
    const top = Number.parseFloat(root.style.top);
    const pointer = (type: string, y: number) => new MouseEvent(type, { button: 0, clientY: y, bubbles: true });
    // When: 上辺を40px上へドラッグする
    root.querySelector(".editor-search-results-resize-top")!.dispatchEvent(pointer("pointerdown", top));
    window.dispatchEvent(pointer("pointermove", top - 40));
    window.dispatchEvent(pointer("pointerup", top - 40));
    // Then: 下辺を維持して高さだけ増える
    expect(Number.parseFloat(root.style.top)).toBe(top - 40);
    expect(root.style.height).toBe("380px");
    // When: 下辺を10px下へドラッグする
    root.querySelector(".editor-search-results-resize-bottom")!.dispatchEvent(pointer("pointerdown", top + 340));
    window.dispatchEvent(pointer("pointermove", top + 350));
    window.dispatchEvent(pointer("pointerup", top + 350));
    // Then: 上辺を維持して高さだけ増える
    expect(Number.parseFloat(root.style.top)).toBe(top - 40);
    expect(root.style.height).toBe("390px");
    panel.close();
  });
  it("Scenario: 一覧の連続キー移動でフォーカスを維持する", async () => {
    // Given: 2件の一致がある結果一覧
    const panel = new EditorSearchResults({ search: async () => [hit(0), hit(1)], line: async () => "foo", select: vi.fn() });
    panel.open(query);
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(2));
    const list = document.querySelector<HTMLElement>(".editor-search-results-list")!;
    // When: 一覧にフォーカスして連続して下へ移動する
    list.focus();
    for (let index = 0; index < 2; index++) {
      list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector('[aria-selected="true"] .editor-search-result-position')?.textContent).toBe(`${index + 1}`));
      // Then: 再描画しても一覧のフォーカスを維持する
      expect(document.activeElement).toBe(list);
    }
    expect(document.querySelector<HTMLButtonElement>(".editor-search-result")!.tabIndex).toBe(-1);
    panel.close();
  });
  // Given: 検索が未完了のパネル
  // When: 条件を変えて新しい検索が完了した後に古い検索が完了する
  // Then: 新しい条件の結果を維持する
  it("Scenario: 古い検索の遅延結果を破棄する", async () => {
    let finish!: (matches: FindResult[]) => void;
    const search = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([hit(1)]);
    const panel = new EditorSearchResults({ search, line: async line => line === 1 ? "bar" : "foo", select: vi.fn() });
    panel.open(query);
    await vi.waitFor(() => expect(search).toHaveBeenCalledOnce());
    panel.refresh({ ...query, pat: "bar" }, 0);
    await vi.waitFor(() => expect(document.querySelector(".editor-search-result")?.textContent).toContain("bar"));
    finish([hit(0)]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.querySelector(".editor-search-result")!.textContent).toContain("bar");
    panel.close();
  });

  // Given: 一致が5000箇所ある本文
  // When: 結果一覧を末尾までスクロールする
  // Then: 全件数を示し、末尾へ到達でき、画面外の行を大量描画しない
  it("Scenario: 多数の一致も末尾まで一覧表示する", async () => {
    const select = vi.fn();
    const panel = new EditorSearchResults({ search: async () => Array.from({ length: 5000 }, (_, i) => hit(i)), line: async () => "foo", select });
    panel.open(query);
    await vi.waitFor(() => expect(document.querySelector(".editor-search-results-status")!.textContent).toBe("5,000件"));
    const list = document.querySelector<HTMLElement>(".editor-search-results-list")!;
    list.scrollTop = 4990 * 26;
    list.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(12));
    const rows = document.querySelectorAll<HTMLButtonElement>(".editor-search-result");
    rows[rows.length - 1].click();
    expect(select).toHaveBeenCalledWith(hit(4999), query);
    panel.close();
  });

  // Given: 開いた結果パネルと入力欄のフォーカス
  // When: キーボードで移動・サイズ変更して閉じる
  // Then: 開く操作がフォーカスを奪わず、寸法変更が有効になる
  it("Scenario: フォーカスを奪わず移動とサイズ変更ができる", () => {
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    const panel = new EditorSearchResults({ search: async () => [], line: async () => "", select: vi.fn() });
    panel.open(query);
    expect(document.activeElement).toBe(input);
    const root = document.querySelector<HTMLElement>(".editor-search-results")!;
    const before = Number.parseFloat(root.style.left);
    root.querySelector("header")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(Number.parseFloat(root.style.left)).toBe(before - 10);
    root.querySelector(".editor-search-results-resize")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(root.style.width).toBe("570px");
    panel.close();
    expect(root.hidden).toBe(true);
  });

  // Feature: 巨大ファイル全て検索パネルのストリーミング表示
  // Scenario: バッチ途中経過の即時表示、完了時の確定反映、中止ボタン、および preview 付きヒットでの line() 呼び出し回避
  // Given: searchAll と cancelSearch を持つ EditorSearchResults
  // When: 検索実行中に DocSearchAllBatch を受信し、その後 DocSearchAllOutcome を完了させる
  // Then: バッチ受信時点で即座に仮件数と preview を line() IPC なしで描画し、完了後は確定結果で上書きされる
  it("Scenario: ストリーミングバッチ表示と preview 同期描画および中止ボタン動作", async () => {
    let resolveSearch!: (outcome: {
      search_id: number;
      hits: Array<{ start: { line: number; col: number }; end: { line: number; col: number }; preview: string; highlight: [number, number] }>;
      total_found: number;
      truncated: boolean;
      cancelled: boolean;
      pattern_error: string | null;
      scanned_bytes: number;
      total_bytes: number;
    }) => void;
    const lineSpy = vi.fn().mockResolvedValue("should-not-be-called");
    const cancelSpy = vi.fn();
    const searchAll = vi.fn().mockImplementation(() => new Promise(resolve => { resolveSearch = resolve; }));
    const panel = new EditorSearchResults({
      search: async () => [],
      searchAll,
      cancelSearch: cancelSpy,
      line: lineSpy,
      select: vi.fn(),
    });
    panel.open(query);
    await vi.waitFor(() => expect(searchAll).toHaveBeenCalledOnce());
    const searchId = searchAll.mock.calls[0][1] as number;
    const stopBtn = document.querySelector<HTMLButtonElement>(".editor-search-results-stop")!;
    expect(stopBtn.hidden).toBe(false);

    panel.acceptBatch({
      search_id: searchId,
      hits: [{ start: { line: 10, col: 4 }, end: { line: 10, col: 7 }, preview: "abc foo def", highlight: [4, 3] }],
      total_found: 1,
      scanned_bytes: 500,
      total_bytes: 1000,
    });
    await vi.waitFor(() => expect(document.querySelector(".editor-search-results-status")!.textContent).toBe("検索中… 1件 (50%)"));
    expect(document.querySelector(".editor-search-result mark")!.textContent).toBe("foo");
    expect(lineSpy).not.toHaveBeenCalled();

    stopBtn.click();
    expect(cancelSpy).toHaveBeenCalledWith(searchId);

    resolveSearch({
      search_id: searchId,
      hits: [
        { start: { line: 10, col: 4 }, end: { line: 10, col: 7 }, preview: "abc foo def", highlight: [4, 3] },
        { start: { line: 20, col: 0 }, end: { line: 20, col: 3 }, preview: "foo bar", highlight: [0, 3] },
      ],
      total_found: 2,
      truncated: false,
      cancelled: true,
      pattern_error: null,
      scanned_bytes: 500,
      total_bytes: 1000,
    });
    await vi.waitFor(() => expect(document.querySelector(".editor-search-results-status")!.textContent).toBe("2件 (検索を中止)"));
    expect(stopBtn.hidden).toBe(true);
    expect(lineSpy).not.toHaveBeenCalled();
    panel.close();
  });

  // Feature: エディタ検索結果パネルの複数選択
  // Scenario: Ctrl+クリック・Shift+クリック・Shift+矢印・Ctrl+Aで複数選択でき、複数選択中は本文ジャンプしない
  // Given: 4件の一致がある結果パネル
  // When: 通常クリック、Ctrl+クリック、Shift+クリック、Shift+ArrowDown、Ctrl+A、clearSelection を順に実行する
  // Then: 選択集合とヘッダ選択件数表示が期待通り更新され、複数選択操作では ports.select が呼ばれない
  it("Scenario: Shift/Ctrlクリックとキーボードで複数選択し本文ジャンプせずに選択件数を表示する", async () => {
    const matches = [
      { start: { line: 0, col: 0 }, end: { line: 0, col: 3 } },
      { start: { line: 1, col: 0 }, end: { line: 1, col: 3 } },
      { start: { line: 2, col: 0 }, end: { line: 2, col: 3 } },
      { start: { line: 3, col: 0 }, end: { line: 3, col: 3 } },
    ];
    const select = vi.fn();
    const onSelectionChange = vi.fn();
    const panel = new EditorSearchResults({
      search: async () => matches,
      line: async () => "foo",
      select,
      onSelectionChange,
    });
    panel.open(query);
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(4));

    const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".editor-search-result")];
    const selectionBadge = document.querySelector<HTMLElement>(".editor-search-results-selection")!;
    const list = document.querySelector<HTMLElement>(".editor-search-results-list")!;
    expect(list.getAttribute("aria-multiselectable")).toBe("true");

    // 通常クリック: 1件選択 + 本文ジャンプ
    rows()[0].click();
    expect(select).toHaveBeenCalledTimes(1);
    expect(panel.selectionCount).toBe(1);
    expect(selectionBadge.hidden).toBe(false);
    expect(selectionBadge.textContent).toBe("1件選択");

    // Ctrl+クリック: トグル追加（本文ジャンプしない）
    rows()[2].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    expect(select).toHaveBeenCalledTimes(1);
    expect(panel.selectedMatches()).toEqual([matches[0], matches[2]]);
    expect(selectionBadge.textContent).toBe("2件選択");

    // Ctrl+クリック再押下: トグル解除
    rows()[2].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    expect(panel.selectedMatches()).toEqual([matches[0]]);
    expect(selectionBadge.textContent).toBe("1件選択");

    // Shift+クリック: アンカー(index 2)からindex 3へ範囲選択、続けてindex 1へ伸縮
    rows()[3].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(panel.selectedMatches()).toEqual([matches[2], matches[3]]);
    expect(select).toHaveBeenCalledTimes(1);

    rows()[1].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(panel.selectedMatches()).toEqual([matches[1], matches[2]]);
    expect(select).toHaveBeenCalledTimes(1);

    // Shift+ArrowUp: アンカー(index 2)を維持したままindex 0まで拡張
    list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", shiftKey: true, bubbles: true }));
    expect(panel.selectedMatches()).toEqual([matches[0], matches[1], matches[2]]);
    expect(select).toHaveBeenCalledTimes(1);

    // Ctrl+A: 全選択
    list.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true }));
    expect(panel.selectedMatches()).toEqual(matches);
    expect(selectionBadge.textContent).toBe("4件選択");
    expect(select).toHaveBeenCalledTimes(1);

    // clearSelection: 全解除
    panel.clearSelection();
    expect(panel.selectionCount).toBe(0);
    expect(selectionBadge.hidden).toBe(true);
    expect(onSelectionChange).toHaveBeenLastCalledWith(0);

    panel.close();
  });

  // Feature: エディタ検索結果パネルの同一行グループ化と一括開閉
  // Scenario: 同一行の複数一致はグループにまとめ、単独一致には列番号を付けず、一括開閉とグループ選択ができる
  // Given: 行0に2件、行1に1件、行2に2件の一致がある検索結果
  // When: パネルを開き、グループ親行を選択し、すべて開く・すべて折りたたむボタンを押す
  // Then: 単独一致は行番号のみ、グループ親行は全一致ハイライトと件数を示し、親行選択で配下全一致が選択され、展開時のみ子行に列番号が表示される
  it("Scenario: 同一行の複数一致をグループ化し、単独行は列番号なし・一括開閉・グループ選択ができる", async () => {
    const matches: FindResult[] = [
      { start: { line: 0, col: 0 }, end: { line: 0, col: 3 } },
      { start: { line: 0, col: 8 }, end: { line: 0, col: 11 } },
      { start: { line: 1, col: 4 }, end: { line: 1, col: 7 } },
      { start: { line: 2, col: 1 }, end: { line: 2, col: 4 } },
      { start: { line: 2, col: 6 }, end: { line: 2, col: 9 } },
    ];
    const lines = ["foo bar foo", "xxx foo yyy", "afoo bfoo"];
    const select = vi.fn();
    const panel = new EditorSearchResults({
      search: async () => matches,
      line: async (line) => lines[line] ?? "",
      select,
    });
    panel.open(query);
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(3));

    const expandAll = document.querySelector<HTMLButtonElement>(".editor-search-results-expand-all")!;
    const collapseAll = document.querySelector<HTMLButtonElement>(".editor-search-results-collapse-all")!;
    expect(expandAll.hidden).toBe(false);
    expect(collapseAll.hidden).toBe(false);

    // 初期状態はグループ折りたたみ: 3行（行1グループ、行2単独、行3グループ）
    const initialRows = [...document.querySelectorAll<HTMLButtonElement>(".editor-search-result")];
    expect(initialRows[0].classList.contains("editor-search-result-group")).toBe(true);
    expect(initialRows[0].querySelector(".editor-search-result-position")!.textContent).toBe("1");
    expect(initialRows[0].querySelector(".editor-search-result-count")!.textContent).toBe("(2)");
    expect(initialRows[0].querySelectorAll("mark")).toHaveLength(2);

    // 単独一致には列番号なし
    expect(initialRows[1].classList.contains("editor-search-result-group")).toBe(false);
    expect(initialRows[1].querySelector(".editor-search-result-position")!.textContent).toBe("2");

    // グループ親行クリックで配下2件が選択され、グループ展開される
    initialRows[0].click();
    expect(panel.selectedMatches()).toEqual([matches[0], matches[1]]);
    expect(select).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(5));

    const afterGroupClick = [...document.querySelectorAll<HTMLButtonElement>(".editor-search-result")];
    expect(afterGroupClick[1].classList.contains("editor-search-result-child")).toBe(true);
    expect(afterGroupClick[1].querySelector(".editor-search-result-position")!.textContent).toBe("列 1");
    expect(afterGroupClick[2].querySelector(".editor-search-result-position")!.textContent).toBe("列 9");

    // 子行クリックで該当箇所へジャンプ
    afterGroupClick[2].click();
    expect(select).toHaveBeenCalledWith(matches[1], query);

    // すべて開く・すべて折りたたむ押下後もフォーカスが一覧へ戻り、ボタン並びは ⊟ → ⊞
    const list = document.querySelector<HTMLElement>(".editor-search-results-list")!;
    expandAll.click();
    expect(document.activeElement).toBe(list);
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(7));

    collapseAll.click();
    expect(document.activeElement).toBe(list);
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(3));

    const groupButtons = [...document.querySelectorAll<HTMLButtonElement>(".editor-search-results-group-action")];
    expect(groupButtons.map((btn) => btn.textContent)).toEqual(["⊟", "⊞"]);

    panel.close();
  });

  // Feature: エディタ検索結果パネル内フォーカス時の上下キー移動
  // Scenario: パネル内のボタンにフォーカスがある状態で上下キーを押すと検索結果一覧を上下移動する
  // Given: 2件の一致がある結果パネルで、ヘッダ内の閉じるボタンにフォーカスがある
  // When: 閉じるボタン上で ArrowDown、続けて ArrowUp を押す
  // Then: フォーカスが一覧へ移り、一致行が順に選択される
  it("Scenario: パネル内ボタンにフォーカスがあっても上下キーで結果一覧を上下移動する", async () => {
    const panel = new EditorSearchResults({
      search: async () => [hit(0), hit(1)],
      line: async () => "foo",
      select: vi.fn(),
    });
    panel.open(query);
    await vi.waitFor(() => expect(document.querySelectorAll(".editor-search-result")).toHaveLength(2));

    const closeBtn = document.querySelector<HTMLButtonElement>(".editor-search-results-close")!;
    const list = document.querySelector<HTMLElement>(".editor-search-results-list")!;
    closeBtn.focus();

    closeBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(list);
    await vi.waitFor(() => expect(document.querySelector('[aria-selected="true"] .editor-search-result-position')?.textContent).toBe("1"));

    list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('[aria-selected="true"] .editor-search-result-position')?.textContent).toBe("2"));

    list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('[aria-selected="true"] .editor-search-result-position')?.textContent).toBe("1"));

    panel.close();
  });

  // Feature: エディタ検索結果パネルの初期縦幅自動拡張
  // Scenario: 結果が既定高さに収まらないときは検索バー下からエディタ下端の範囲を上限として縦に広げ、手動リサイズ後は上書きしない
  // Given: 検索バー下端が 80px、エディタ下端が 680px（最大高さ 600px）の画面で 20件・50件の結果を開く
  // When: 20件（必要高さ 556px）と 50件（上限 600px 超過）をそれぞれ開き、さらに手動リサイズ後に再検索する
  // Then: 20件時は 556px へ自動拡張、50件時は上限 600px・top 80px へ拡張され、手動リサイズ後は自動上書きされない
  it("Scenario: 収まりきらない結果は検索バー下〜エディタ下端を上限に自動拡張し手動リサイズ後は維持する", async () => {
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
    try {
      let count = 20;
      const panel = new EditorSearchResults({
        search: async () => Array.from({ length: count }, (_, i) => hit(i)),
        line: async () => "foo",
        select: vi.fn(),
      });
      panel.open(query, 80, { minTop: 80, maxBottom: 680 });
      await vi.waitFor(() => expect(document.querySelector(".editor-search-results-status")!.textContent).toBe("20件"));
      const root = document.querySelector<HTMLElement>(".editor-search-results")!;
      // 20 * 26 + 36 = 556px、下端 680 に収まるよう top は 124px へ引き上げられる
      expect(Number.parseFloat(root.style.height)).toBe(556);
      expect(Number.parseFloat(root.style.top)).toBe(124);

      // 50件: 上限 600px (680 - 80) でクランプされ、top は検索バー下端 80px まで
      count = 50;
      panel.refresh(query, 0);
      await vi.waitFor(() => expect(document.querySelector(".editor-search-results-status")!.textContent).toBe("50件"));
      expect(Number.parseFloat(root.style.height)).toBe(600);
      expect(Number.parseFloat(root.style.top)).toBe(80);

      // 手動リサイズ（下辺キー操作で 10px 縮小 → 590px）の後は再検索しても自動拡張されない
      root.querySelector(".editor-search-results-resize-bottom")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      expect(Number.parseFloat(root.style.height)).toBe(590);

      count = 60;
      panel.refresh(query, 0);
      await vi.waitFor(() => expect(document.querySelector(".editor-search-results-status")!.textContent).toBe("60件"));
      expect(Number.parseFloat(root.style.height)).toBe(590);

      // 閉じて少ない結果（3件）で開き直すと既定高さ 340px へリセットされる
      panel.close();
      count = 3;
      panel.open(query, 80, { minTop: 80, maxBottom: 680 });
      await vi.waitFor(() => expect(document.querySelector(".editor-search-results-status")!.textContent).toBe("3件"));
      expect(Number.parseFloat(root.style.height)).toBe(340);

      panel.close();
    } finally {
      Object.defineProperty(window, "innerHeight", { value: origInnerHeight, configurable: true });
    }
  });

  // Feature: エディタ検索結果パネル上の Ctrl+F
  // Scenario: 検索結果パネルの一覧フォーカス中に Ctrl+F を押してもエディタ本文へフォーカスを奪わない
  // Given: 一致行が表示された検索結果パネルの一覧にフォーカスがある
  // When: Ctrl+F（bubbles: true, cancelable: true）を発火する
  // Then: onFocusEditor は呼ばれず、イベントはキャンセルされないままバブリングする
  it("Scenario: 一覧フォーカス中のCtrl+Fは本文へフォーカスを奪わずバブリングさせる", async () => {
    const onFocusEditor = vi.fn();
    const panel = new EditorSearchResults({
      search: async () => [hit(0)],
      line: async () => "foo",
      select: vi.fn(),
      onFocusEditor,
    });
    try {
      panel.open(query, 80);
      await vi.waitFor(() => expect(document.querySelector(".editor-search-results-status")!.textContent).toBe("1件"));
      const list = document.querySelector<HTMLElement>(".editor-search-results-list")!;
      list.focus();

      const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
      list.dispatchEvent(event);

      expect(onFocusEditor).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    } finally {
      panel.close();
    }
  });

  // Feature: EditorSearchResults.dispose (M-10)
  // Scenario: dispose() で進行中検索を中断しパネル DOM を破棄する
  // Given: 検索結果パネルが document.body にマウントされている
  // When: panel.dispose() を呼ぶ
  // Then: パネル DOM が document.body から除去される
  it("Scenario: dispose() でパネル DOM を document.body から除去する", () => {
    const panel = new EditorSearchResults({
      search: async () => [hit(0)],
      line: async () => "foo",
      select: vi.fn(),
    });
    panel.open(query, 80);
    expect(document.querySelector(".editor-search-results")).not.toBeNull();
    panel.dispose();
    expect(document.querySelector(".editor-search-results")).toBeNull();
  });
});
