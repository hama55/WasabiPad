// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { FindBar } from "./findbar";

describe("Feature: FindBar", () => {
  // Given: 開いている検索バー
  // When: 正規表現・単語単位を選び「全て」を押す
  // Then: ▼の右隣から同じ条件で文書全体の一覧を開く
  it("Scenario: 全て検索へ選択した一致条件を渡す", async () => {
    const host = document.createElement("div");
    const onAll = vi.fn(async () => {});
    const bar = new FindBar(host, async () => true, async () => 0, async () => 0, async () => true,
      () => {}, async () => {}, undefined, onAll);
    bar.open("foo\\d+");
    host.querySelector<HTMLInputElement>(".ve-find-regex input")!.click();
    host.querySelector<HTMLInputElement>(".ve-find-word input")!.click();
    const all = host.querySelector<HTMLButtonElement>(".ve-find-all")!;
    expect(host.querySelector(".ve-find-next")!.nextElementSibling).toBe(all);
    all.click();
    await vi.waitFor(() => expect(onAll).toHaveBeenCalledWith({ pat: "foo\\d+", matchCase: false, useRegex: true, wholeWord: true }));
  });
  // Feature: エディタ置換操作
  // Scenario: 置換操作を意味の広い順に表示する
  // Given: 閉じたFindBarを持つエディタホスト
  // When: 検索バーを開く
  // Then: 置換、選択のみ、全置換の順に表示する
  it("Scenario: 置換ボタンを置換範囲の順に表示する", () => {
    const host = document.createElement("div");
    const bar = new FindBar(host, async () => true, async () => 0, async () => 0, async () => true, () => {}, async () => {});
    bar.open("");

    expect([...host.querySelectorAll<HTMLButtonElement>(".ve-rep-actions button")].map((button) => button.textContent))
      .toEqual(["置換", "選択のみ", "全置換"]);
  });

  // Feature: エディタ検索バーの一行置換操作
  // Scenario: 検索バーを開くと置換欄と置換操作を常時表示する
  // Given: 閉じたFindBarを持つエディタホスト
  // When: 検索バーを開く
  // Then: 検索と置換の操作を一つの行で利用でき、置換欄の開閉ボタンは表示されない
  it("Scenario: 検索バーを開くと置換欄を同じ行へ常時表示する", () => {
    const host = document.createElement("div");
    const bar = new FindBar(host, async () => true, async () => 0, async () => 0, async () => true, () => {}, async () => {});
    bar.open("");
    const rows = host.querySelectorAll(".ve-find-row");
    const row = rows[0];

    expect(rows).toHaveLength(1);
    expect(row.querySelector(".ve-find-toggle")).toBeNull();
    expect(row.querySelector(".ve-find-in")).not.toBeNull();
    expect(row.querySelector(".ve-find-prev")).not.toBeNull();
    expect(row.querySelector(".ve-find-next")).not.toBeNull();
    expect(row.querySelector(".ve-find-status")).not.toBeNull();
    expect(row.querySelector(".ve-rep-in")).not.toBeNull();
    expect(row.querySelector(".ve-rep-next")).not.toBeNull();
    expect(row.querySelector(".ve-rep-all")).not.toBeNull();
    expect(row.querySelector(".ve-find-close")).not.toBeNull();
  });

  // Feature: エディタ検索記法ヘルプ
  // Scenario: ?ボタンを検索の次へ操作の隣に置く
  // Given: エディタ検索バーが開いている
  // When: 次へボタンとヘルプボタンの順を調べる
  // Then: ヘルプボタンは▼ボタンの直後に並ぶ
  it("Scenario: ?ボタンを▼ボタンの右隣へ置く", () => {
    const host = document.createElement("div");
    const bar = new FindBar(host, async () => true, async () => 0, async () => 0, async () => true, () => {}, async () => {});
    bar.open("");

    expect([...host.querySelectorAll(".ve-find-next, .ve-find-help")].map((button) => button.className))
      .toEqual(["ve-find-next", "ve-find-help"]);
  });

  // Feature: エディタ検索・置換ヘルプ
  // Scenario: ?ボタンでオプションと操作・入力記法・制約を説明する
  // Given: エディタ検索バーが開いている
  // When: ?ヘルプを押す
  // Then: 各条件・操作・入力例と検索／置換の制約を説明する
  it("Scenario: ?ボタンから検索記法ヘルプを開く", () => {
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const bar = new FindBar(host, async () => true, async () => 0, async () => 0, async () => true, () => {}, async () => {});
    bar.open("");

    host.querySelector<HTMLButtonElement>(".ve-find-help")!.click();

    const message = document.querySelector<HTMLElement>(".pf-message")!;
    expect(message.textContent).toContain("\\n");
    expect(message.textContent).toContain("\\t");
    expect(message.textContent).toContain("\\\\");
    expect(message.textContent).toContain("同じ入力欄にフォーカス");
    for (const explanation of ["Aa", "ab", ".*", "大文字小文字", "単語単位", "正規表現", "Shift+Enter", "全て", "選択のみ", "全置換", "完全に収まる", "対象範囲を保持", "未保存", "両方オフ", "$1", "削除", "右クリック", "×"]) {
      expect(message.textContent).toContain(explanation);
    }
    document.querySelector<HTMLButtonElement>(".pf-ok")!.click();
  });

  // Feature: エディタ検索バーの占有表示
  // Scenario: 検索バーを開いている間は本文レイアウトが検索バー領域を確保する
  // Given: 閉じたFindBarを持つエディタホスト
  // When: 検索バーを開いて閉じる
  // Then: ホストの占有表示クラスが開閉に合わせて切り替わる
  it("Scenario: 検索バー表示中だけ本文領域を押し下げる", () => {
    const host = document.createElement("div");
    const bar = new FindBar(host, async () => true, async () => 0, async () => 0, async () => true, () => {}, async () => {});

    bar.open("");
    expect(host.classList.contains("ve-search-open")).toBe(true);
    expect(host.querySelector<HTMLElement>(".ve-find")?.hidden).toBe(false);
    expect(host.classList.contains("ve-search-with-rep")).toBe(false);

    bar.close();
    expect(host.classList.contains("ve-search-open")).toBe(false);
    expect(host.classList.contains("ve-search-with-rep")).toBe(false);
    expect(host.querySelector<HTMLElement>(".ve-find")?.hidden).toBe(true);
  });

  // Feature: 入力時点での本文検索
  // Scenario: 検索欄へ1文字入力した時点で最初の一致を検索する
  // Given: 開いているFindBarと検索処理
  // When: 検索欄へnを1文字入力する
  // Then: Enterを待たず前方検索を1回実行する
  it("Scenario: 検索欄へ1文字入力した時点で検索する", async () => {
    const onFind = vi.fn(async () => true);
    const host = document.createElement("div");
    const bar = new FindBar(host, onFind, async () => 0, async () => 0, async () => true, () => {}, async () => {});
    bar.open("");
    const input = host.querySelector<HTMLInputElement>(".ve-find-in")!;

    input.value = "n";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(onFind).toHaveBeenCalledWith("n", true, false, false, false));
  });

  // Feature: 非同期の検索・置換操作
  // Scenario: 置換を連打してもクリック順に直列化する
  // Given: 1回目の置換が未完了で、2回目の結果を待つFindBarがある
  // When: 置換を2回クリックし、1回目を解決する
  // Then: 2回目は1回目の完了後にだけ実行される
  it("Scenario: 非同期の検索・置換操作をクリック順に直列化する", async () => {
    let releaseFirst!: (found: boolean) => void;
    const first = new Promise<boolean>((resolve) => { releaseFirst = resolve; });
    const replaceNext = vi.fn()
      .mockReturnValueOnce(first)
      .mockResolvedValue(true);
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const bar = new FindBar(
      host,
      async () => true,
      async () => 0,
      async () => 0,
      replaceNext,
      () => {},
      async () => {},
    );
    bar.open("");
    host.querySelector<HTMLInputElement>(".ve-find-in")!.value = "needle";

    host.querySelector<HTMLButtonElement>(".ve-rep-next")!.click();
    host.querySelector<HTMLButtonElement>(".ve-rep-next")!.click();
    await vi.waitFor(() => expect(replaceNext).toHaveBeenCalledTimes(1));
    releaseFirst(true);
    await vi.waitFor(() => expect(replaceNext).toHaveBeenCalledTimes(2));

    expect(replaceNext).toHaveBeenCalledTimes(2);
  });

  // Feature: 巨大ファイル向け FindBar 制御
  // Scenario: isHuge 時は入力を 200ms デバウンスし、Enter は即実行、検索中の Esc/停止ボタンでキャンセルしバーを保持する
  // Given: isHuge=true の FindBar と未解決の onFind モック
  // When: 検索欄に "ab" と連続入力し、Enter で即検索開始後に Esc を押す
  // Then: 連続入力はデバウンス中は発火せず、Enter で即実行され、検索中の Esc は onCancelFind を呼んでステータスを「検索を中止」にしバーを閉じない
  it("Scenario: isHuge 時は入力デバウンス・Enter即実行・検索中Escキャンセルでバーを閉じない", async () => {
    vi.useFakeTimers();
    try {
      const onFind = vi.fn().mockImplementation(() => new Promise<boolean>(() => {}));
      const onDone = vi.fn();
      const onCancelFind = vi.fn();
      const host = document.createElement("div");
      document.body.replaceChildren(host);
      const bar = new FindBar(
        host,
        onFind,
        async () => 0,
        async () => 0,
        async () => false,
        onDone,
        async () => {},
        undefined,
        undefined,
        onCancelFind,
      );
      bar.setHuge(true);
      bar.open("");
      const input = host.querySelector<HTMLInputElement>(".ve-find-in")!;

      input.value = "a";
      input.dispatchEvent(new Event("input"));
      input.value = "ab";
      input.dispatchEvent(new Event("input"));
      expect(onFind).not.toHaveBeenCalled();

      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(onFind).toHaveBeenCalledTimes(1);
      expect(host.querySelector<HTMLButtonElement>(".ve-find-stop")!.hidden).toBe(false);

      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(onCancelFind).toHaveBeenCalledTimes(1);
      expect(onDone).not.toHaveBeenCalled();
      expect(host.querySelector<HTMLElement>(".ve-find")!.hidden).toBe(false);
      expect(host.querySelector<HTMLElement>(".ve-find-status")!.textContent).toBe("検索を中止");
      expect(host.querySelector<HTMLButtonElement>(".ve-find-stop")!.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // Feature: 検索バー表示状態の通知と検索中の即時クローズ
  // Scenario: 検索バーの開閉でonVisibilityChangeが発火し、検索実行中でもcloseで即中止して閉じる
  // Given: onVisibilityChangeとonCancelFindを接続したFindBar
  // When: openを2回呼び、検索実行中にcloseを呼ぶ
  // Then: open時は最初の1回だけtrueが通知され、close時は検索が中止されて非表示になりfalseが通知される
  it("Scenario: 表示状態変化を通知し検索中でもcloseで即中止して閉じる", () => {
    const onFind = vi.fn().mockImplementation(() => new Promise<boolean>(() => {}));
    const onDone = vi.fn();
    const onCancelFind = vi.fn();
    const onVisibilityChange = vi.fn();
    const host = document.createElement("div");
    const bar = new FindBar(
      host,
      onFind,
      async () => 0,
      async () => 0,
      async () => false,
      onDone,
      async () => {},
      undefined,
      undefined,
      onCancelFind,
      onVisibilityChange,
    );

    expect(bar.showing).toBe(false);
    bar.open("foo");
    expect(bar.showing).toBe(true);
    bar.open("bar");
    expect(onVisibilityChange.mock.calls).toEqual([[true]]);

    const input = host.querySelector<HTMLInputElement>(".ve-find-in")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onFind).toHaveBeenCalledTimes(1);

    bar.close();
    expect(bar.showing).toBe(false);
    expect(onCancelFind).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onVisibilityChange.mock.calls).toEqual([[true], [false]]);
  });

  // Feature: エディタ検索バーのフォーカス復帰
  // Scenario: 検索バー表示中の focusFindInput は検索語とステータスを保ち検索欄を全選択する
  // Given: 検索バーが開いており検索語 "alpha" とステータス "3 件" が表示されている
  // When: 置換欄へフォーカス後に focusFindInput() を呼ぶ
  // Then: .ve-find-in へフォーカスして全選択され、検索語とステータスが維持され onInitialQuery は呼ばれない
  it("Scenario: focusFindInputは検索語とステータスを保ったまま検索欄へフォーカスし全選択する", () => {
    const onInitialQuery = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    try {
      const bar = new FindBar(
        host,
        async () => true,
        async () => 0,
        async () => 0,
        async () => false,
        () => {},
        async () => {},
        onInitialQuery,
      );
      bar.open("alpha");
      bar.setProgress("3 件");
      onInitialQuery.mockClear();

      const findIn = host.querySelector<HTMLInputElement>(".ve-find-in")!;
      const repIn = host.querySelector<HTMLInputElement>(".ve-rep-in")!;
      repIn.focus();
      bar.focusFindInput();

      expect(document.activeElement).toBe(findIn);
      expect(findIn.value).toBe("alpha");
      expect(findIn.selectionStart).toBe(0);
      expect(findIn.selectionEnd).toBe(5);
      expect(host.querySelector(".ve-find-status")?.textContent).toBe("3 件");
      expect(onInitialQuery).not.toHaveBeenCalled();
    } finally {
      host.remove();
    }
  });
});
