// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

// 検索窓は IPC も設定の保存先も知らない (条件は渡されたものを使う) ため、
// ./api のモックは要らない。要るようになったら依存が逆流している。
import { WorkspaceSearchPanel, type WorkspaceSearchPorts } from "./workspace-search-panel";
import { CHEVRON_DOWN, CHEVRON_RIGHT } from "../shared/icon-button";
import type { WorkspaceSearchOptions, WorkspaceSearchOutcome, WorkspaceSearchResult } from "../api";
import { DEFAULT_SEARCH_OPTIONS } from "../shared/workspace-search-options";

const hit = (
  rel_path: string,
  line: number,
  preview: string,
  highlights: [number, number][] = []
): WorkspaceSearchResult => ({
  rel_path,
  line,
  col: 0,
  preview,
  highlights,
  is_filename: false,
  score: 0,
});

const outcome = (
  results: WorkspaceSearchResult[],
  extra: Partial<WorkspaceSearchOutcome> = {}
): WorkspaceSearchOutcome => ({
  results,
  scanned_files: results.length,
  hit_file_limit: false,
  hit_result_limit: false,
  skipped_files: 0,
  pattern_error: null,
  file_name_match_mode: "fuzzy",
  ...extra,
});

describe("Feature: WorkspaceSearchPanel", () => {
  let mounted: WorkspaceSearchPanel; // 途中経過を流し込むために直近の実体を握っておく

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  function mount(
    onSearch: WorkspaceSearchPorts["onSearch"] = async () => outcome([]),
    onOpen: WorkspaceSearchPorts["onOpen"] = () => {},
    onCancel: WorkspaceSearchPorts["onCancel"] = () => {},
    onError: WorkspaceSearchPorts["onError"] = async () => {},
    onCancelError: WorkspaceSearchPorts["onCancelError"] = undefined,
    onReplace: WorkspaceSearchPorts["onReplace"] = () => {},
    onClear: () => void = () => {},
    options: {
      open?: boolean;
      onClose?: (hadFocus: boolean) => void;
      onFocusResults?: () => void;
      getModified?: WorkspaceSearchPorts["getModified"];
      getSize?: WorkspaceSearchPorts["getSize"];
      getShowModified?: WorkspaceSearchPorts["getShowModified"];
      getShowSize?: WorkspaceSearchPorts["getShowSize"];
    } = {},
  ) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const tree = document.createElement("div"); // 結果の置き場は呼び出し側が用意する
    const panel = (mounted = new WorkspaceSearchPanel({ ...DEFAULT_SEARCH_OPTIONS }, {
      onSearch,
      onCancel,
      onCancelError,
      onError,
      onOpen,
      onReplace,
      onClear,
      onClose: options.onClose,
      onFocusResults: options.onFocusResults,
      getModified: options.getModified,
      getSize: options.getSize,
      getShowModified: options.getShowModified,
      getShowSize: options.getShowSize,
      onContextMenu: () => {},
      onOptionsChange: () => {},
      onViewChange: () => {
        tree.replaceChildren(...(panel.showing ? [panel.renderTree()] : []));
      },
    }));
    host.append(panel.bar, tree);
    panel.setFolderRoot("C:\\workspace");
    if (options.open !== false) panel.open(false);
    return host;
  }

  async function search(host: HTMLElement, pattern: string) {
    const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
    input.value = pattern;
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(150);
  }

  const text = (host: HTMLElement, selector: string) => host.querySelector(selector)?.textContent ?? "";

  // Given: ファイルツリー検索の一致を表示している
  // When: 入力欄内の消去ボタンを押す
  // Then: 結果を解除し、本文側の強調解除も通知する
  it("Scenario: 検索欄の消去で結果と本文強調を解除する", async () => {
    vi.useFakeTimers();
    const onClear = vi.fn();
    const host = mount(async () => outcome([hit("a.txt", 0, "foo")]), undefined, undefined, undefined, undefined, undefined, onClear);
    await search(host, "foo");
    host.querySelector<HTMLButtonElement>(".ws-search-row .search-input-clear")!.click();
    expect(host.querySelector<HTMLInputElement>(".ws-search-row input")!.value).toBe("");
    expect(host.querySelectorAll(".ws-match")).toHaveLength(0);
    expect(onClear).toHaveBeenCalledOnce();
  });

  // Given: 既定設定で C:\workspace を検索ルートにし、onSearch が空の outcome を返す
  // When: 検索語 missing を入力して検索する
  // Then: empty に「見つかりません」、説明に「バイナリファイル」「.git / .svn / node_modules」「*.min.js」が表示され、MB超と件目以降は表示されない
  it("Scenario: 検索結果がない場合に現在の検索条件を表示する", async () => {
    vi.useFakeTimers();
    const host = mount();
    await search(host, "missing");

    expect(text(host, ".ws-empty")).toContain("見つかりません");
    expect(text(host, ".ws-empty-detail")).toContain("バイナリファイル");
    expect(text(host, ".ws-empty-detail")).toContain(".git / .svn / node_modules");
    expect(text(host, ".ws-empty-detail")).toContain("*.min.js");
    expect(text(host, ".ws-empty-detail")).toContain("\n");
    // 既定は無制限なので、サイズや件数を対象外として読み上げてはいけない
    expect(text(host, ".ws-empty-detail")).not.toContain("MB超");
    expect(text(host, ".ws-empty-detail")).not.toContain("件目以降");
  });

  // Given: 本文一致が1件あるフォルダ検索
  // When: 置換欄のChevronを開閉する
  // Then: 置換欄と一致行の置換ボタンを同じ状態で表示切替する
  it("Scenario: 置換欄の開閉に一致行の置換ボタンを連動させる", async () => {
    vi.useFakeTimers();
    const host = mount(async () => outcome([hit("a.txt", 0, "needle", [[0, 6]])]));
    await search(host, "needle");
    const toggle = host.querySelector<HTMLButtonElement>(".ws-replace-toggle")!;
    const replaceRow = host.querySelector<HTMLElement>(".ws-replace-row")!;

    expect(toggle.textContent).toBe(CHEVRON_RIGHT);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(replaceRow.hidden).toBe(true);
    expect(host.querySelector<HTMLButtonElement>(".ws-replace-button")?.hidden).toBe(true);

    toggle.click();

    expect(toggle.textContent).toBe(CHEVRON_DOWN);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(replaceRow.hidden).toBe(false);
    expect(host.querySelector<HTMLButtonElement>(".ws-replace-button")?.hidden).toBe(false);
  });

  // Given: onSearch が非同期に Error("IPC disconnected") を reject し、onError を spy する
  // When: needle を検索する
  // Then: onError は1回呼ばれ、停止ボタンは hidden=true、empty 要素は存在しない
  it("Scenario: 検索失敗時は検索中表示を解除してエラーを渡す", async () => {
    vi.useFakeTimers();
    const onError = vi.fn(async () => {});
    const host = mount(async () => { throw new Error("IPC disconnected"); }, () => {}, () => {}, onError);

    await search(host, "needle");

    expect(onError).toHaveBeenCalledOnce();
    expect(host.querySelector<HTMLButtonElement>(".ws-stop")?.hidden).toBe(true);
    expect(host.querySelector(".ws-empty")).toBeNull();
  });

  // Given: core/src/a.rs の line0/line4 と b.txt の line9 に needle の一致結果を返す
  // When: needle を検索する
  // Then: file 見出しは ["b.txt","a.rs"]、a.rs の dir は core/src、件数は2、match は3個、summary は「2 個のファイルに 3 件の結果」、mark は needle
  it("Scenario: 結果をファイル単位のツリーにまとめ、一致箇所を強調する", async () => {
    vi.useFakeTimers();
    const host = mount(async () => outcome([
      hit("core/src/a.rs", 0, "let x = needle;", [[8, 6]]),
      hit("core/src/a.rs", 4, "needle again", [[0, 6]]),
      hit("b.txt", 9, "a needle here", [[2, 6]]),
    ]));
    await search(host, "needle");

    const groups = [...host.querySelectorAll(".ws-group")];
    // 見出しはパス順 ("b.txt" < "core/src/a.rs")。backend の返す順には依らない
    expect(groups.map((group) => group.querySelector(".ws-file")?.textContent)).toEqual(["b.txt", "a.rs"]);
    expect(groups[1].querySelector(".ws-dir")?.textContent).toBe("core/src");
    expect(groups[1].querySelector(".ws-count")?.textContent).toBe("2");
    expect(host.querySelectorAll(".ws-match")).toHaveLength(3);
    expect(text(host, ".ws-summary")).toContain("2 個のファイルに 3 件の結果");
    expect(host.querySelector(".ws-match mark")?.textContent).toBe("needle");
  });

  // Given: a.txt と b.txt に各1件の needle 結果がある
  // When: 検索後に最初の .ws-group をクリックする
  // Then: クリックしたファイルの一致行だけが畳まれ、全体の .ws-match は1個
  it("Scenario: 見出しのクリックでその ファイルの一致行だけを畳む", async () => {
    vi.useFakeTimers();
    const host = mount(async () => outcome([
      hit("a.txt", 0, "needle"),
      hit("b.txt", 0, "needle"),
    ]));
    await search(host, "needle");

    host.querySelector<HTMLElement>(".ws-group")!.click();
    expect(host.querySelectorAll(".ws-match")).toHaveLength(1);
  });

  // Given: a.txt line3 の1件を返し、onOpen が newTab の真偽値を記録する
  // When: 一般クリック後に button=1 の auxclick を同じ match へ送る
  // Then: onOpen に渡る newTab は [false,true]
  it("Scenario: ホイールクリックは別ウィンドウで開く依頼になる", async () => {
    vi.useFakeTimers();
    const opened: boolean[] = [];
    const host = mount(
      async () => outcome([hit("a.txt", 3, "needle")]),
      (_result, newTab) => { opened.push(newTab); }
    );
    await search(host, "needle");

    const match = host.querySelector<HTMLElement>(".ws-match")!;
    match.click();
    match.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true }));
    expect(opened).toEqual([false, true]);
  });

  // Feature: フォルダ検索結果を開いたエディタの一致強調
  // Scenario: 検索結果を開くときに現在の検索条件を渡す
  // Given: 大文字小文字を区別する正規表現 need.le で a.txt の本文一致を表示している
  // When: 検索結果の本文行を通常クリックする
  // Then: onOpen は元の結果・newTab=false・検索語と一致条件のスナップショットを渡す
  it("Scenario: 本文一致のクリックは検索条件を失わずメモビューへ開く依頼を出す", async () => {
    vi.useFakeTimers();
    const result = hit("a.txt", 19, "needle");
    const onOpen = vi.fn();
    const host = mount(async () => outcome([result]), onOpen);
    const toggles = [...host.querySelectorAll<HTMLButtonElement>(".ws-toggle")];
    toggles.find((button) => button.textContent === "Aa")!.click();
    toggles.find((button) => button.textContent === ".*")!.click();
    await search(host, "need.le");

    host.querySelector<HTMLElement>(".ws-match")!.click();

    expect(onOpen).toHaveBeenCalledWith(result, false, {
      pat: "need.le",
      matchCase: true,
      useRegex: true,
      wholeWord: false,
    });
  });

  // Feature: フォルダ検索の置換
  // Scenario: 一致行を1件置換する
  // Given: a.txt の本文一致と置換後文字列を表示している
  // When: 一致行の「置換」を押す
  // Then: onReplace に検索結果と置換後文字列を渡す
  it("Scenario: 検索結果の一致単位で置換を依頼する", async () => {
    vi.useFakeTimers();
    const result = hit("a.txt", 2, "before needle after", [[7, 6]]);
    const onReplace = vi.fn(async () => true);
    const host = mount(async () => outcome([result]), () => {}, () => {}, async () => {}, undefined, onReplace);
    await search(host, "needle");
    const replacement = host.querySelector<HTMLInputElement>(".ws-replace-row input")!;
    replacement.value = "wasabi";
    host.querySelector<HTMLButtonElement>(".ws-replace-toggle")!.click();

    host.querySelector<HTMLButtonElement>(".ws-replace-button")!.click();

    expect(onReplace).toHaveBeenCalledWith(result, "wasabi");
  });

  // Scenario: ファイル名だけが一致する
  // Given: ファイル名一致の検索結果を表示している
  // When: 結果行を描画する
  // Then: 本文を持たないため置換ボタンを出さない
  it("Scenario: ファイル名一致は置換対象にしない", async () => {
    vi.useFakeTimers();
    const result = { ...hit("needle.txt", 0, "needle.txt"), is_filename: true };
    const host = mount(async () => outcome([result]));
    await search(host, "needle");

    expect(host.querySelector(".ws-replace-button")).toBeNull();
  });

  // Scenario: 置換ボタンを完了前に連打する
  // Given: 1件目の置換依頼が完了待ち
  // When: 同じ一致の置換ボタンをもう一度押す
  // Then: 同じ位置への置換依頼は1回だけになる
  it("Scenario: 置換中の連打は二重置換しない", async () => {
    vi.useFakeTimers();
    const result = hit("a.txt", 2, "before needle after", [[7, 6]]);
    let completeReplace!: (result: boolean) => void;
    const onReplace = vi.fn(() => new Promise<boolean>((resolve) => { completeReplace = resolve; }));
    const host = mount(async () => outcome([result]), () => {}, () => {}, async () => {}, undefined, onReplace);
    await search(host, "needle");
    const replace = host.querySelector<HTMLButtonElement>(".ws-replace-button")!;

    replace.click();
    replace.click();

    expect(onReplace).toHaveBeenCalledOnce();
    completeReplace(true);
    await vi.runAllTimersAsync();
  });

  // Scenario: 同じ行の前側を短く置換する
  // Given: `aa aa` の前後2件を検索している
  // When: 前側を1文字へ置換し、編集通知を受ける
  // Then: ディスクを再検索せず、後側だけを補正後の列で開く
  it("Scenario: 置換後も後続一致を補正済み位置で開く", async () => {
    vi.useFakeTimers();
    const first = hit("a.txt", 0, "aa aa", [[0, 2]]);
    const second = { ...hit("a.txt", 0, "aa aa", [[3, 2]]), col: 3 };
    const onSearch = vi.fn(async () => outcome([first, second]));
    const onOpen = vi.fn();
    const onReplace = vi.fn(async () => {
      mounted.refreshAfterDocumentChange("a.txt", [{
        start: { line: 0, col: 0 },
        end: { line: 0, col: 2 },
        text: "x",
      }]);
      return true;
    });
    const host = mount(onSearch, onOpen, () => {}, async () => {}, undefined, onReplace);
    await search(host, "aa");

    host.querySelector<HTMLButtonElement>(".ws-replace-button")!.click();
    await Promise.resolve();
    await Promise.resolve();
    const match = host.querySelector<HTMLElement>(".ws-match")!;
    match.click();

    expect(onSearch).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ rel_path: "a.txt", line: 0, col: 2 }),
      false,
      expect.anything(),
    );
  });

  // Feature: 編集後のフォルダ検索位置
  // Scenario: 一致より前に文字を挿入する
  // Given: folder search が a.txt の先頭一致を表示している
  // When: 一致より前へ2文字挿入した編集を通知する
  // Then: 同じ検索結果の列を2文字分ずらして開く
  it("Scenario: 本文編集後は検索結果の列をずらす", async () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    const host = mount(async () => outcome([hit("a.txt", 0, "needle", [[0, 6]])]), onOpen);
    await search(host, "needle");

    mounted.refreshAfterDocumentChange("a.txt", [{
      start: { line: 0, col: 0 },
      end: { line: 0, col: 0 },
      text: "xx",
    }]);
    host.querySelector<HTMLElement>(".ws-match")!.click();

    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ line: 0, col: 2 }),
      false,
      expect.anything(),
    );
  });

  // Given: a.txt と b.txt に各1件の検索結果がある
  // When: a.txt の検索結果、続けて b.txt の検索結果を開く
  // Then: 最後に開いた b.txt の行だけが選択済みの色用クラスを持つ
  it("Scenario: 開いた検索結果を選択済みとして表示する", async () => {
    vi.useFakeTimers();
    const host = mount(async () => outcome([
      hit("a.txt", 0, "needle"),
      hit("b.txt", 0, "needle"),
    ]));
    await search(host, "needle");

    host.querySelectorAll<HTMLElement>(".ws-match")[0].click();
    await Promise.resolve();
    expect(host.querySelectorAll<HTMLElement>(".ws-match")[0].classList.contains("sel")).toBe(true);

    host.querySelectorAll<HTMLElement>(".ws-match")[1].click();
    await Promise.resolve();
    const matches = host.querySelectorAll<HTMLElement>(".ws-match");
    expect(matches[0].classList.contains("sel")).toBe(false);
    expect(matches[1].classList.contains("sel")).toBe(true);
  });

  // Given: a.txt の開く処理だけが保留され、b.txt はすぐ成功する
  // When: a.txt、続けて b.txt を開き、最後に a.txt の処理を解決する
  // Then: 遅れて完了した古い処理で b.txt の選択色を巻き戻さない
  it("Scenario: 古い検索結果の遅延完了で選択状態を巻き戻さない", async () => {
    vi.useFakeTimers();
    let releaseA!: (opened: boolean) => void;
    const onOpen: WorkspaceSearchPorts["onOpen"] = (result) => result.rel_path === "a.txt"
      ? new Promise<boolean>((resolve) => { releaseA = resolve; })
      : Promise.resolve(true);
    const host = mount(async () => outcome([
      hit("a.txt", 0, "a needle"),
      hit("b.txt", 0, "b needle"),
    ]), onOpen);
    await search(host, "needle");

    host.querySelectorAll<HTMLElement>(".ws-match")[0].click();
    host.querySelectorAll<HTMLElement>(".ws-match")[1].click();
    await Promise.resolve();
    await Promise.resolve();
    expect(host.querySelector(".ws-match.sel")?.textContent).toContain("b needle");

    releaseA(true);
    await Promise.resolve();
    expect(host.querySelector(".ws-match.sel")?.textContent).toContain("b needle");
  });

  // Given: a.txt の検索結果があり、開く処理が false を返す
  // When: 検索結果を開く
  // Then: 開けなかった行は選択済み色にならない
  it("Scenario: 開けなかった検索結果を選択済みにしない", async () => {
    vi.useFakeTimers();
    const onOpen = vi.fn(async () => false);
    const host = mount(async () => outcome([hit("a.txt", 0, "needle")]), onOpen);
    await search(host, "needle");

    host.querySelector<HTMLElement>(".ws-match")!.click();
    await Promise.resolve();

    expect(host.querySelector(".ws-match.sel")).toBeNull();
  });

  // Given: a.txt の検索結果があり、開く処理が reject する
  // When: 検索結果を開く
  // Then: 選択済み色を付けず、onErrorへ失敗を渡す
  it("Scenario: 検索結果を開く処理の例外を通知する", async () => {
    vi.useFakeTimers();
    const error = new Error("open failed");
    const onOpen = vi.fn(async () => { throw error; });
    const onError = vi.fn(async () => {});
    const host = mount(async () => outcome([hit("a.txt", 0, "needle")]), onOpen, () => {}, onError);
    await search(host, "needle");

    host.querySelector<HTMLElement>(".ws-match")!.click();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(error));

    expect(host.querySelector(".ws-match.sel")).toBeNull();
  });

  // Given: needle の a.txt 結果を選択済みにしている
  // When: 新しい検索語 needles で検索し直す
  // Then: 前の検索結果の選択済み色を残さない
  it("Scenario: 新しい検索条件では前の選択状態を破棄する", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const host = mount(async () => outcome([hit(calls++ === 0 ? "a.txt" : "b.txt", 0, "needle")]));
    await search(host, "needle");
    host.querySelector<HTMLElement>(".ws-match")!.click();
    await Promise.resolve();
    expect(host.querySelector(".ws-match.sel")).not.toBeNull();

    await search(host, "needles");

    expect(host.querySelector(".ws-match.sel")).toBeNull();
  });

  // Given: a.txt の結果があり、hit_file_limit=true と hit_result_limit=true
  // When: needle を検索する
  // Then: warning は ["最大ファイル数で列挙を打ち切った","最大結果数で検索を打ち切った"]
  it("Scenario: 上限で打ち切ったことを黙らずに表示する", async () => {
    vi.useFakeTimers();
    const host = mount(async () => outcome([hit("a.txt", 0, "needle")], {
      hit_file_limit: true,
      hit_result_limit: true,
    }));
    await search(host, "needle");

    const warnings = [...host.querySelectorAll(".ws-warning")].map((el) => el.textContent);
    expect(warnings).toEqual(["最大ファイル数で列挙を打ち切った", "最大結果数で検索を打ち切った"]);
  });

  // Given: 本文検索中に2ファイルを読み取れなかった結果
  // When: 検索結果を表示する
  // Then: 部分検索だったことを件数付きで警告する
  it("Scenario: 読み取れなかったファイルを黙らずに表示する", async () => {
    vi.useFakeTimers();
    const host = mount(async () => outcome([hit("a.txt", 0, "needle")], { skipped_files: 2 }));
    await search(host, "needle");

    expect([...host.querySelectorAll(".ws-warning")].map((el) => el.textContent)).toEqual([
      "2 件のファイルを読み取れず、完全には検索できなかった",
    ]);
  });

  // Given: onSearch が未解決Promiseのまま走査中になり、onCancel が回数を増やす
  // When: needle を検索し、needles に変更し、さらに .ws-toggle をクリックする
  // Then: cancel 回数は順に 0→1→2
  it("Scenario: 条件を変えたら走行中の検索を止める", async () => {
    vi.useFakeTimers();
    let cancels = 0;
    const host = mount(
      () => new Promise<WorkspaceSearchOutcome>(() => {}), // 走査中のまま止めておく
      () => {},
      () => { cancels += 1; }
    );
    await search(host, "needle");
    expect(cancels).toBe(0);

    // 1文字足す / トグルを触る、どちらも走行中の検索を捨てると決めた瞬間
    await search(host, "needles");
    expect(cancels).toBe(1);
    host.querySelector<HTMLButtonElement>(".ws-toggle")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(cancels).toBe(2);
  });

  // Given: 1回目の検索は停止まで未解決、onCancel が1回目を解決し、2回目は a.txt の1件を返す
  // When: needle 検索後に Aa トグルをクリックして150ms進める
  // Then: 検索呼出しは2回、1回目の match_case は false、2回目は true、summary は「1 件の結果」
  it("Scenario: 条件が変わったら、走行中のものを畳んでから新しい条件で引き直す", async () => {
    vi.useFakeTimers();
    const calls: WorkspaceSearchOptions[] = [];
    let stopFirst: () => void = () => {};
    const host = mount(
      (_pat, options) => {
        calls.push(options);
        if (calls.length > 1) return Promise.resolve(outcome([hit("a.txt", 0, "needle")]));
        // 1本目は中止されるまで終わらない (backend の走査に相当)
        return new Promise<WorkspaceSearchOutcome>((resolve) => {
          stopFirst = () => resolve(outcome([]));
        });
      },
      () => {},
      () => stopFirst()
    );
    await search(host, "needle");
    expect(calls).toHaveLength(1);
    expect(calls[0].match_case).toBe(false);

    host.querySelector<HTMLButtonElement>(".ws-search-row .ws-toggle")!.click(); // Aa
    await vi.advanceTimersByTimeAsync(150);

    expect(calls).toHaveLength(2);
    expect(calls[1].match_case, "新しい条件で最初から引き直す").toBe(true);
    expect(text(host, ".ws-summary")).toContain("1 件の結果");
  });

  // Given: 1回目の onSearch は未解決、2回目は needles の a.txt 1件を返し、onCancel は Error("cancel failed") を投げる
  // When: needle、続けて needles を検索する
  // Then: 呼出し語は ["needle","needles"]、summary は「1 件の結果」
  it("Scenario: 取消に失敗しても新しい条件の検索を古いPromise待ちにしない", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const host = mount(
      (pat) => {
        calls.push(pat);
        return calls.length === 1
          ? new Promise<WorkspaceSearchOutcome>(() => {})
          : Promise.resolve(outcome([hit("a.txt", 0, "needles")]));
      },
      () => {},
      async () => { throw new Error("cancel failed"); },
    );

    await search(host, "needle");
    await search(host, "needles");

    expect(calls).toEqual(["needle", "needles"]);
    expect(text(host, ".ws-summary")).toContain("1 件の結果");
  });

  // Given: needle の検索が未完了のまま、現在の searchId に a.txt の途中結果を受け取っている
  // When: 設定を開いて何も変更せず OK を押す
  // Then: 表示中の group は1個のまま、検索呼出し回数は1回
  it("Scenario: 検索の設定を何も変えずに閉じても、走査中の結果を捨てない", async () => {
    vi.useFakeTimers();
    let searchId = 0;
    let calls = 0;
    const host = mount((_pat, _options, id) => {
      searchId = id;
      calls += 1;
      return new Promise<WorkspaceSearchOutcome>(() => {}); // 走査中のまま止めておく
    });
    await search(host, "needle");
    mounted.acceptBatch(searchId, [hit("a.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(host.querySelectorAll(".ws-group")).toHaveLength(1);

    host.querySelector<HTMLButtonElement>(".ws-settings")!.click();
    document.querySelector<HTMLButtonElement>(".ss-box .pf-ok")!.click();
    await vi.advanceTimersByTimeAsync(150);

    expect(host.querySelectorAll(".ws-group")).toHaveLength(1);
    expect(calls, "条件が同じなら検索し直さない").toBe(1);
  });

  // Given: needle を現在の検索条件で検索している
  // When: 外部から検索条件を既定値へ差し替える
  // Then: 表示中の検索を新しい条件で引き直す
  it("Scenario: 外部から差し替えた検索条件を現在の検索へ反映する", async () => {
    vi.useFakeTimers();
    const calls: WorkspaceSearchOptions[] = [];
    const host = mount(async (_pat, options) => {
      calls.push(options);
      return outcome([]);
    });
    await search(host, "needle");

    mounted.setSearchOptions({ ...DEFAULT_SEARCH_OPTIONS, match_case: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(calls.at(-1)?.match_case).toBe(true);
    const toggles = host.querySelectorAll<HTMLButtonElement>(".ws-toggle");
    expect(toggles[0].classList.contains("on")).toBe(true);
    expect(toggles[2].classList.contains("on")).toBe(true);
  });

  // Given: needle の検索後にフォルダ検索の表示を閉じている
  // When: 非表示中に検索条件を差し替えてから同じフォルダを再表示し、検索パネルを開いて Enter を押す
  // Then: 再展開しただけでは自動再検索せず、Enter 押下で新しい条件の検索を実行する
  it("Scenario: 非表示中の検索条件変更を再表示後の検索へ反映する", async () => {
    vi.useFakeTimers();
    const calls: WorkspaceSearchOptions[] = [];
    const host = mount(async (_pat, options) => {
      calls.push(options);
      return outcome([]);
    });
    await search(host, "needle");
    expect(calls).toHaveLength(1);
    mounted.setFolderRoot(null);

    mounted.setSearchOptions({ ...DEFAULT_SEARCH_OPTIONS, match_case: true });
    mounted.setFolderRoot("C:\\workspace");
    mounted.open(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toHaveLength(1);

    const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);

    expect(calls).toHaveLength(2);
    expect(calls.at(-1)?.match_case).toBe(true);
  });

  // Given: 未完了検索があり、searchId に a.txt の途中結果を受け取っている
  // When: 停止ボタンをクリックする
  // Then: onCancel は searchId を渡して1回呼ばれ、group は1個、summary に「検索を中止」、empty に「検索を中止しました」が表示される
  it("Scenario: 検索を中止しても、届いていた結果は残す", async () => {
    vi.useFakeTimers();
    let searchId = 0;
    const onCancel = vi.fn();
    const host = mount((_pat, _options, id) => {
      searchId = id;
      return new Promise<WorkspaceSearchOutcome>(() => {});
    }, () => {}, onCancel);
    await search(host, "needle");
    mounted.acceptBatch(searchId, [hit("a.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);

    host.querySelector<HTMLButtonElement>(".ws-stop")!.click();

    expect(onCancel).toHaveBeenCalledOnce();
    expect(onCancel).toHaveBeenCalledWith(searchId);
    expect(host.querySelectorAll(".ws-group")).toHaveLength(1);
    expect(text(host, ".ws-summary")).toContain("検索を中止");
    expect(text(host, ".ws-empty")).toContain("検索を中止しました");
  });

  // Feature: ファイルツリー検索の中止理由表示
  // Scenario: 中止後に表示している結果が途中結果だけだと説明する
  // Given: 未完了検索に a.txt の途中結果があり、検索結果欄に「検索を中止しました」が表示されている
  // When: 検索結果欄の中止メッセージを確認する
  // Then: 検索を中止したことと、ここまでの途中結果だけを表示していることが説明される
  it("Scenario: 中止理由と途中結果であることを結果欄に説明する", async () => {
    vi.useFakeTimers();
    let searchId = 0;
    const host = mount((_pat, _options, id) => {
      searchId = id;
      return new Promise<WorkspaceSearchOutcome>(() => {});
    });
    await search(host, "needle");
    mounted.acceptBatch(searchId, [hit("a.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);

    host.querySelector<HTMLButtonElement>(".ws-stop")!.click();

    expect(text(host, ".ws-empty-detail")).toBe(
      "検索を中止したため、ここまでに見つかった途中結果だけを表示しています。"
    );
  });

  // Feature: タブ別ファイルツリー検索状態
  // Scenario: 表示部品を別のフォルダへ切り替えても検索状態を共有しない
  // Given: C:\workspace で needle の a.txt 1件を表示している
  // When: folder root を C:\other→C:\workspace→null→C:\workspace と切り替える
  // Then: 切り替え先の検索結果と検索入力は初期状態になる
  it("Scenario: フォルダ切替時に検索状態を共有しない", async () => {
    vi.useFakeTimers();
    const host = mount(async () => outcome([hit("a.txt", 0, "needle")]));
    await search(host, "needle");

    mounted.setFolderRoot("C:\\other");
    expect(host.querySelectorAll(".ws-group")).toHaveLength(0);

    mounted.setFolderRoot("C:\\workspace");
    expect(host.querySelectorAll(".ws-group")).toHaveLength(0);
    expect(host.querySelector<HTMLInputElement>(".ws-search-row input")?.value).toBe("");

    mounted.setFolderRoot(null);
    mounted.setFolderRoot("C:\\workspace");
    expect(host.querySelectorAll(".ws-group")).toHaveLength(0);
  });

  // Feature: タブ別ファイルツリー検索状態
  // Scenario: 完全な検索結果表示状態を取得して復元する
  // Given: needle の検索結果と検索結果グループの折りたたみ状態が表示されている
  // When: 検索表示状態を取得し、表示をリセットしてから復元する
  // Then: 検索語、完全な結果データ、メタ情報、折りたたみ状態が戻る
  it("Scenario: 完全な検索結果表示状態をリセット後に復元する", async () => {
    vi.useFakeTimers();
    const result = hit("a.txt", 3, "a needle here", [[2, 6]]);
    const host = mount(async () => outcome([result], {
      scanned_files: 42,
      skipped_files: 2,
      hit_file_limit: true,
      hit_result_limit: true,
      pattern_error: null,
      file_name_match_mode: "strict",
    }));
    await search(host, "needle");
    host.querySelector<HTMLElement>(".ws-group")!.click();

    const saved = mounted.captureViewState()!;
    mounted.resetViewState();
    mounted.restoreViewState(saved);

    expect(host.querySelector<HTMLInputElement>(".ws-search-row input")?.value).toBe("needle");
    expect(host.querySelectorAll(".ws-group")).toHaveLength(1);
    expect(host.querySelectorAll(".ws-match")).toHaveLength(0);
    expect(host.querySelector(".ws-summary")?.textContent).toContain("1 個のファイルに 1 件の結果");
    expect(mounted.captureViewState()).toEqual(saved);
  });

  // Feature: タブ別ファイルツリー検索状態
  // Scenario: 検索実行中にタブを切り替えるため確定済み部分結果を停止状態で保存する
  // Given: 検索中に a.txt の途中結果が1件届いている
  // When: 検索表示状態を取得する
  // Then: 検索は停止され、部分結果と stopped 状態が保存される
  it("Scenario: 検索中の取得で部分結果を停止状態として保存する", async () => {
    vi.useFakeTimers();
    let searchId = 0;
    const onCancel = vi.fn();
    const host = mount((_pat, _options, id) => {
      searchId = id;
      return new Promise<WorkspaceSearchOutcome>(() => {});
    }, () => {}, onCancel);
    await search(host, "needle");
    mounted.acceptBatch(searchId, [hit("a.txt", 0, "needle", [[0, 6]])]);

    const saved = mounted.captureViewState()!;

    expect(onCancel).toHaveBeenCalledWith(searchId);
    expect(saved.outcome).toBe("stopped");
    expect(saved.partial).toHaveLength(1);
    expect(saved.partial[0]).toEqual(expect.objectContaining({
      rel_path: "a.txt",
      line: 0,
      col: 0,
      preview: "needle",
      highlights: [[0, 6]],
    }));
  });

  // Given: 未完了検索があり、a.txt の途中結果を受け取っている
  // When: クリアボタンをクリックする
  // Then: group は0個、検索入力の value は空文字
  it("Scenario: 検索をクリアしたら、停止済みの結果も消す", async () => {
    vi.useFakeTimers();
    let searchId = 0;
    const host = mount((_pat, _options, id) => {
      searchId = id;
      return new Promise<WorkspaceSearchOutcome>(() => {});
    });
    await search(host, "needle");
    mounted.acceptBatch(searchId, [hit("a.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);

    host.querySelector<HTMLButtonElement>(".ws-clear")!.click();

    expect(host.querySelectorAll(".ws-group")).toHaveLength(0);
    expect(host.querySelector<HTMLInputElement>(".ws-search-row input")?.value).toBe("");
  });

  // Given: 検索Promiseが未解決のまま needle を検索中
  // When: 停止ボタンをクリックする
  // Then: empty に「検索を中止しました」が表示され、「検索中」は含まれず、停止ボタンは hidden=true
  it("Scenario: 結果が届く前に中止しても、中止状態を表示する", async () => {
    vi.useFakeTimers();
    const host = mount(() => new Promise<WorkspaceSearchOutcome>(() => {}));
    await search(host, "needle");

    host.querySelector<HTMLButtonElement>(".ws-stop")!.click();

    expect(text(host, ".ws-empty")).toContain("検索を中止しました");
    expect(text(host, ".ws-empty")).not.toContain("検索中");
    expect(host.querySelector<HTMLButtonElement>(".ws-stop")?.hidden).toBe(true);
  });

  // Given: 未完了検索に a.txt の表示済み結果があり、onCancel が同期的に Error("cancel IPC failed") を投げる
  // When: 停止ボタンをクリックする
  // Then: onCancelErrorへ失敗を渡し、group は1個のまま、empty に「検索を中止しました」が表示される
  it("Scenario: 中止通知が同期失敗しても、表示済みの結果を保持する", async () => {
    vi.useFakeTimers();
    let searchId = 0;
    const onCancel = vi.fn(() => { throw new Error("cancel IPC failed"); });
    const onCancelError = vi.fn(async () => {});
    const host = mount((_pat, _options, id) => {
      searchId = id;
      return new Promise<WorkspaceSearchOutcome>(() => {});
    }, () => {}, onCancel, async () => {}, onCancelError);
    await search(host, "needle");
    mounted.acceptBatch(searchId, [hit("a.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);

    host.querySelector<HTMLButtonElement>(".ws-stop")!.click();

    expect(onCancel).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(onCancelError).toHaveBeenCalledWith(expect.any(Error)));
    expect(host.querySelectorAll(".ws-group")).toHaveLength(1);
    expect(text(host, ".ws-empty")).toContain("検索を中止しました");
  });

  // Given: onSearch が同期的に Error("IPC setup failed") を投げ、onError を spy する
  // When: needle の検索開始を実行する
  // Then: onError は1回、停止ボタンは hidden=true、empty 要素は存在しない
  it("Scenario: 検索開始の同期失敗でも、検索中の表示を残さない", async () => {
    vi.useFakeTimers();
    const onError = vi.fn(async () => {});
    const host = mount(() => { throw new Error("IPC setup failed"); }, () => {}, () => {}, onError);

    await search(host, "needle");

    expect(onError).toHaveBeenCalledOnce();
    expect(host.querySelector<HTMLButtonElement>(".ws-stop")?.hidden).toBe(true);
    expect(host.querySelector(".ws-empty")).toBeNull();
  });

  // Given: 未完了検索に a.txt と b.txt の途中結果があり、完了関数 finish を保持している
  // When: 全体を畳み、c.txt の途中結果を受け取り、最後に a.txt/b.txt の確定結果で finish する
  // Then: 畳み込み直後・c.txt 到着後・確定後の .ws-match は常に0個で、group は2個のまま
  it("Scenario: 検索中でも折りたたみを操作でき、途中経過の到着で戻されない", async () => {
    vi.useFakeTimers();
    let searchId = 0;
    let finish: (found: WorkspaceSearchOutcome) => void = () => {};
    const host = mount((_pat, _options, id) => {
      searchId = id;
      return new Promise<WorkspaceSearchOutcome>((resolve) => { finish = resolve; });
    });
    await search(host, "needle");
    mounted.acceptBatch(searchId, [hit("a.txt", 0, "needle"), hit("b.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(host.querySelectorAll(".ws-match")).toHaveLength(2);

    mounted.collapseAllGroups();
    expect(host.querySelectorAll(".ws-match")).toHaveLength(0);
    expect(host.querySelectorAll(".ws-group")).toHaveLength(2);

    mounted.collapseAllGroups();
    expect(host.querySelectorAll(".ws-match")).toHaveLength(0);

    // 続きが届いても畳んだままにする (押した直後に開き直されない)
    mounted.acceptBatch(searchId, [hit("c.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(host.querySelectorAll(".ws-match")).toHaveLength(0);

    // 確定しても手で決めた状態を保つ
    finish(outcome([hit("a.txt", 0, "needle"), hit("b.txt", 0, "needle")]));
    await vi.advanceTimersByTimeAsync(0);
    expect(host.querySelectorAll(".ws-match")).toHaveLength(0);
  });

  // Given: 未完了検索で z.txt、a.txt の順に途中結果を受け取り、確定時は z.txt、b.txt を返す
  // When: 途中結果を描画し、旧 searchId の m.txt を送り、確定結果を描画する
  // Then: 途中表示は ["a.txt","z.txt"] で「検索中」、旧結果 m.txt は混ざらず2ファイル、確定表示は ["b.txt","z.txt"] で「検索中」を含まない
  it("Scenario: 途中経過も確定結果も、届いた順ではなく同じ規則で並べる", async () => {
    vi.useFakeTimers();
    let searchId = 0;
    let finish: (found: WorkspaceSearchOutcome) => void = () => {};
    const host = mount((_pat, _options, id) => {
      searchId = id;
      return new Promise<WorkspaceSearchOutcome>((resolve) => { finish = resolve; });
    });
    await search(host, "needle");

    // 届いた順ではなく、確定結果と同じ並びで見せる (終わった瞬間に並びが飛ばないように)
    mounted.acceptBatch(searchId, [hit("z.txt", 0, "needle")]);
    mounted.acceptBatch(searchId, [hit("a.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);
    expect([...host.querySelectorAll(".ws-file")].map((el) => el.textContent)).toEqual([
      "a.txt",
      "z.txt",
    ]);
    expect(text(host, ".ws-summary")).toContain("検索中");

    // 打ち切った検索の取りこぼしが混ざってはいけない
    mounted.acceptBatch(searchId - 1, [hit("m.txt", 0, "needle")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(host.querySelectorAll(".ws-file")).toHaveLength(2);

    // 確定結果は走査順で届く。並べるのは表示側の仕事なので、ここでも並べ直す
    finish(outcome([hit("z.txt", 0, "needle"), hit("b.txt", 0, "needle")]));
    await vi.advanceTimersByTimeAsync(0);
    expect([...host.querySelectorAll(".ws-file")].map((el) => el.textContent)).toEqual([
      "b.txt",
      "z.txt",
    ]);
    expect(text(host, ".ws-summary")).not.toContain("検索中");
  });

  // Given: missing 検索の設定ダイアログを開き、.git の除外ボタンだけを解除する
  // When: OK を押して150ms進める
  // Then: 最新検索の exclude_dirs は .git を含まず node_modules を含み、empty-detail に .git は表示されない
  it("Scenario: 設定ダイアログでの除外フォルダの変更が検索条件と説明に反映される", async () => {
    vi.useFakeTimers();
    const calls: WorkspaceSearchOptions[] = [];
    const host = mount(async (_pat, options) => {
      calls.push(options);
      return outcome([]);
    });
    await search(host, "missing");

    host.querySelector<HTMLButtonElement>(".ws-settings")!.click();
    const row = [...document.querySelectorAll(".ss-dir-row")]
      .find((el) => el.querySelector("span")?.textContent === ".git")!;
    row.querySelector("button")!.click();
    document.querySelector<HTMLButtonElement>(".ss-box .pf-ok")!.click();
    await vi.advanceTimersByTimeAsync(150);

    expect(calls.at(-1)?.exclude_dirs).not.toContain(".git");
    expect(calls.at(-1)?.exclude_dirs).toContain("node_modules");
    expect(text(host, ".ws-empty-detail")).not.toContain(".git");
  });

  // Given: 初回検索条件が match_case=false、whole_word=false、use_regex=false で、トグル表示が ["名","文","Aa","ab",".*"]
  // When: Aa と .* をクリックして150ms進める
  // Then: 最新条件は match_case=true、use_regex=true、whole_word=false、Aa は on、ab は off
  it("Scenario: 入力欄のトグルが検索条件へそのまま渡る", async () => {
    vi.useFakeTimers();
    const calls: WorkspaceSearchOptions[] = [];
    const host = mount(async (_pat, options) => {
      calls.push(options);
      return outcome([]);
    });
    await search(host, "missing");
    expect(calls.at(-1)).toMatchObject({ match_case: false, whole_word: false, use_regex: false });

    const toggles = [...host.querySelectorAll<HTMLButtonElement>(".ws-toggle")];
    // 「どこを探すか」はヘッダ、「どう当てるか」は入力欄の中
    expect(toggles.map((button) => button.textContent)).toEqual(["名", "文", "Aa", "ab", ".*"]);
    const byLabel = (label: string) => toggles.find((button) => button.textContent === label)!;
    byLabel("Aa").click();
    byLabel(".*").click();
    await vi.advanceTimersByTimeAsync(150);
    expect(calls.at(-1)).toMatchObject({ match_case: true, use_regex: true, whole_word: false });
    expect(byLabel("Aa").classList.contains("on")).toBe(true);
    expect(byLabel("ab").classList.contains("on")).toBe(false);
  });

  // Given: onSearch が pattern_error="検索パターンが不正: unclosed group" の空 outcome を返す
  // When: 正規表現として need( を検索する
  // Then: warning に unclosed group が表示され、empty はなく、summary は空文字
  it("Scenario: 正規表現が壊れている間は件数ではなく理由を出す", async () => {
    vi.useFakeTimers();
    const host = mount(async () => outcome([], { pattern_error: "検索パターンが不正: unclosed group" }));
    await search(host, "need(");

    expect(text(host, ".ws-warning")).toContain("unclosed group");
    expect(host.querySelector(".ws-empty")).toBeNull();
    expect(text(host, ".ws-summary")).toBe("");
  });

  // Feature: ファイルツリー検索パネルの開閉トグル
  // Scenario: 初期状態は閉じており、閉じたときは検索語と設定を保持して通常ツリーへ戻し、再展開時は待機する
  // Given: フォルダを開いた直後の検索パネル
  // When: パネルを開いて検索し、close() で閉じてから再度 open() し、Enter で検索する
  // Then: 初期状態は非表示、close で結果終了・入力保持、再 open で自動検索せず待機し Enter で実行される
  it("Scenario: 初期閉・閉時入力保持・再展開時待機・Enter実行のトグル動作を行う", async () => {
    vi.useFakeTimers();
    const onSearch = vi.fn(async () => outcome([hit("a.txt", 0, "needle")]));
    const onClear = vi.fn();
    const host = mount(onSearch, () => {}, () => {}, async () => {}, undefined, () => {}, onClear, { open: false });

    expect(mounted.opened).toBe(false);
    expect(mounted.bar.hidden).toBe(true);

    mounted.open(true);
    expect(mounted.opened).toBe(true);
    expect(mounted.bar.hidden).toBe(false);

    await search(host, "needle");
    expect(mounted.showing).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(1);

    mounted.close();
    expect(mounted.opened).toBe(false);
    expect(mounted.bar.hidden).toBe(true);
    expect(mounted.showing).toBe(false);
    expect(onClear).toHaveBeenCalledTimes(1);

    mounted.open(false);
    await vi.advanceTimersByTimeAsync(200);
    const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
    expect(input.value).toBe("needle");
    expect(mounted.showing).toBe(false);
    expect(onSearch).toHaveBeenCalledTimes(1);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onSearch).toHaveBeenCalledTimes(2);
    expect(mounted.showing).toBe(true);
  });

  // Feature: ファイルツリー検索パネルの Esc 閉じ
  // Scenario: 検索欄フォーカス中に Esc を押すと検索を中止してパネルを閉じ onClose(true) を通知する
  // Given: 検索実行中で検索欄にフォーカスがある
  // When: Escape キーを押す
  // Then: 検索がキャンセルされパネルが閉じ onClose(true) が呼ばれる
  it("Scenario: 検索欄で Esc を押すと検索を中止して閉じ onClose(true) を呼ぶ", async () => {
    vi.useFakeTimers();
    const onCancel = vi.fn();
    const onClose = vi.fn();
    const host = mount(
      () => new Promise<WorkspaceSearchOutcome>(() => {}),
      () => {},
      onCancel,
      async () => {},
      undefined,
      () => {},
      () => {},
      { onClose },
    );
    await search(host, "needle");
    const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
    input.focus();

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(mounted.opened).toBe(false);
    expect(mounted.bar.hidden).toBe(true);
    expect(onClose).toHaveBeenCalledWith(true);
  });

  // Feature: 途中結果の増分更新と描画キャッシュ
  // Scenario: 複数バッチ受信後の選択操作やグループ開閉で並び・選択・展開状態が保たれ既存DOM要素が再利用される
  // Given: 検索中に2回のバッチで複数ファイルの検索結果を受け取る
  // When: 結果行クリックで選択変更し、さらにグループ開閉と置換欄表示切替を行う
  // Then: 並び順・件数・選択状態(.sel)・置換ボタン表示が正しく同期され、既存の .ws-group / .ws-match 要素が再利用される
  it("Scenario: 複数バッチ後の選択変更やグループ開閉で既存DOM要素を再利用する", async () => {
    vi.useFakeTimers();
    let resolveSearch!: (outcome: WorkspaceSearchOutcome) => void;
    let activeSearchId = 0;
    const host = mount(
      (_pat, _opts, searchId) => {
        activeSearchId = searchId;
        return new Promise<WorkspaceSearchOutcome>((resolve) => {
          resolveSearch = resolve;
        });
      },
      async () => true,
    );
    await search(host, "needle");

    const hitB = hit("b.txt", 3, "b needle");
    const hitA2 = hit("a.txt", 5, "a second needle");
    const hitA1 = hit("a.txt", 1, "a first needle");
    mounted.acceptBatch(activeSearchId, [hitB, hitA2]);
    mounted.acceptBatch(activeSearchId, [hitA1]);

    const firstGroups = [...host.querySelectorAll<HTMLElement>(".ws-group")];
    const firstMatches = [...host.querySelectorAll<HTMLElement>(".ws-match")];
    expect(firstGroups.map((el) => el.querySelector(".ws-file")?.textContent)).toEqual(["a.txt", "b.txt"]);
    expect(firstMatches.map((el) => el.querySelector(".ws-line")?.textContent)).toEqual(["2", "6", "4"]);

    const groupA = firstGroups[0];
    const matchA1 = firstMatches[0];
    const matchB = firstMatches[2];

    // 結果行クリックで選択変更（再描画後も同じ DOM 要素が再利用される）
    matchA1.click();
    await Promise.resolve();
    expect(host.querySelectorAll(".ws-match")[0]).toBe(matchA1);
    expect(matchA1.classList.contains("sel")).toBe(true);
    expect(host.querySelectorAll(".ws-group")[0]).toBe(groupA);

    // グループ a.txt を折りたたんで再展開しても b.txt と a.txt の DOM 要素が再利用される
    groupA.click();
    expect(host.querySelectorAll(".ws-match")).toHaveLength(1);
    expect(host.querySelectorAll(".ws-match")[0]).toBe(matchB);
    groupA.click();
    expect(host.querySelectorAll(".ws-match")).toHaveLength(3);
    expect(host.querySelectorAll(".ws-match")[0]).toBe(matchA1);

    // 置換欄を開くと再利用中の行の置換ボタンも同期して表示される
    host.querySelector<HTMLButtonElement>(".ws-replace-toggle")!.click();
    expect(matchA1.querySelector<HTMLButtonElement>(".ws-replace-button")?.hidden).toBe(false);

    // 完了時も正しく最終結果へ切り替わる
    resolveSearch({
      results: [hitB, hitA2, hitA1],
      scanned_files: 2,
      skipped_files: 0,
      hit_file_limit: false,
      hit_result_limit: false,
      pattern_error: null,
      file_name_match_mode: "fuzzy",
    });
    await Promise.resolve();
    expect(host.querySelector(".ws-summary")?.textContent).toContain("2 個のファイルに 3 件の結果");
  });

  // Scenario: 検索欄で ArrowDown / ArrowUp を押すと表示中の検索結果一覧を上下移動して開く
  // Given: 2ファイル計3件の検索結果が表示されている
  // When: 検索欄で ArrowDown を押し、moveSelection(1)・グループ折りたたみ・moveSelection(1)・moveSelection(-1) を行う
  // Then: 表示中の .ws-match を順に選択して onOpen と onFocusResults が呼ばれ、折りたたみ配下はスキップされる
  it("Scenario: 検索欄や一覧からの上下移動で表示中の検索結果を順に選択して開く", async () => {
    vi.useFakeTimers();
    const hitA1 = hit("a.txt", 1, "needle a1");
    const hitA2 = hit("a.txt", 4, "needle a2");
    const hitB1 = hit("b.txt", 2, "needle b1");
    const onOpen = vi.fn();
    const onFocusResults = vi.fn();
    const host = mount(
      async () => outcome([hitA1, hitA2, hitB1]),
      onOpen,
      () => {},
      async () => {},
      undefined,
      () => {},
      () => {},
      { onFocusResults },
    );
    await search(host, "needle");

    const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
    input.focus();
    const downEvent = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    input.dispatchEvent(downEvent);
    await Promise.resolve();

    expect(downEvent.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenLastCalledWith(hitA1, false, expect.objectContaining({ pat: "needle" }));
    expect(onFocusResults).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll(".ws-match")[0].classList.contains("sel")).toBe(true);

    // 2件目へ移動
    expect(mounted!.moveSelection(1)).toBe(true);
    await Promise.resolve();
    expect(onOpen).toHaveBeenLastCalledWith(hitA2, false, expect.objectContaining({ pat: "needle" }));
    expect(host.querySelectorAll(".ws-match")[1].classList.contains("sel")).toBe(true);

    // グループ a.txt を折りたたむと b.txt のみが移動対象になる
    host.querySelectorAll<HTMLElement>(".ws-group")[0].click();
    expect(onFocusResults).toHaveBeenCalledTimes(3);
    expect(mounted!.moveSelection(1)).toBe(true);
    await Promise.resolve();
    expect(onOpen).toHaveBeenLastCalledWith(hitB1, false, expect.objectContaining({ pat: "needle" }));
    expect(host.querySelectorAll(".ws-match")[0].classList.contains("sel")).toBe(true);

    // 末尾からさらに下を押しても同じ選択のまま再オープンしない
    const callsBeforeBoundary = onOpen.mock.calls.length;
    expect(mounted!.moveSelection(1)).toBe(true);
    await Promise.resolve();
    expect(onOpen).toHaveBeenCalledTimes(callsBeforeBoundary);
  });

  // Feature: ファイル名一致と文章内一致の分離・グループ化・メタデータ表示
  // Scenario: 上にファイル名一致（単独は1行・共通フォルダはグループ）、下に文章内一致を表示し、上下キーで連続移動でき、ファイル名行にのみ更新日時・サイズを表示する
  // Given: ファイル名一致3件（docs/spec/a.md, docs/spec/b.md, readme.md）と文章内一致1件（src/app.ts）およびメタデータ表示ON
  // When: 検索を実行し、ArrowDown で連続移動する
  // Then: セクション見出しが2つ表示され、単独ファイル名一致はネストなし、共通フォルダはグループ化され、ファイル名行にだけメタデータが出て、上下キーで全4件を連続移動できる
  it("Scenario: ファイル名一致を上・文章内一致を下へ分離し、連続移動とファイル名行へのメタデータ表示ができる", async () => {
    vi.useFakeTimers();
    const fnA: WorkspaceSearchResult = {
      rel_path: "docs/spec/a.md",
      line: 0,
      col: 0,
      preview: "ファイル名: docs/spec/a.md",
      highlights: [[17, 1]],
      is_filename: true,
      score: 10,
    };
    const fnB: WorkspaceSearchResult = {
      rel_path: "docs/spec/b.md",
      line: 0,
      col: 0,
      preview: "ファイル名: docs/spec/b.md",
      highlights: [[17, 1]],
      is_filename: true,
      score: 10,
    };
    const fnRoot: WorkspaceSearchResult = {
      rel_path: "readme.md",
      line: 0,
      col: 0,
      preview: "ファイル名: readme.md",
      highlights: [[7, 6]],
      is_filename: true,
      score: 10,
    };
    const bodyHit = hit("src/app.ts", 4, "hello readme");
    const onOpen = vi.fn();
    const host = mount(
      async () => outcome([bodyHit, fnB, fnRoot, fnA]),
      onOpen,
      () => {},
      async () => {},
      undefined,
      () => {},
      () => {},
      {
        getModified: () => Date.UTC(2026, 0, 2, 3, 4),
        getSize: () => 2048,
        getShowModified: () => true,
        getShowSize: () => true,
      },
    );
    await search(host, "readme");

    const headers = [...host.querySelectorAll<HTMLElement>(".ws-section-header")].map((el) => el.textContent);
    expect(headers).toEqual(["ファイル名一致 (3件)", "文章内一致 (1件)"]);

    // グループ親行（フォルダ）にはメタデータなし、単独行・子行・文章内一致のファイル見出しにはメタデータあり
    expect(host.querySelectorAll(".ws-filename-group .ws-meta")).toHaveLength(0);
    expect(host.querySelectorAll(".ws-filename-single .ws-meta-size")[0]?.textContent).toBe("2 KB");
    expect(host.querySelectorAll(".ws-filename-child .ws-meta-size")[0]?.textContent).toBe("2 KB");
    expect(host.querySelectorAll(".ws-group:not(.ws-filename-group) .ws-meta-size")[0]?.textContent).toBe("2 KB");
    // 本文一致行自体にはメタデータなし
    expect(host.querySelectorAll(".ws-match:not(.ws-filename-single):not(.ws-filename-child) .ws-meta")).toHaveLength(0);

    // 上下キーで ファイル名一致3件 → 文章内一致1件 へ連続移動できる
    const openedPaths: string[] = [];
    for (let i = 0; i < 4; i++) {
      expect(mounted!.moveSelection(1)).toBe(true);
      await Promise.resolve();
      const lastCall = onOpen.mock.calls[onOpen.mock.calls.length - 1][0] as WorkspaceSearchResult;
      openedPaths.push(lastCall.rel_path);
    }
    expect(openedPaths).toEqual(["docs/spec/a.md", "docs/spec/b.md", "readme.md", "src/app.ts"]);
  });
});
