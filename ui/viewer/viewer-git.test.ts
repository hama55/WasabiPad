// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGitPreviewController, resetGitDiffPreviewViewState } from "./viewer-git";
import { createDiffPreviewController, resetDiffPreviewViewState } from "./viewer-diff";
import type { GitHistory, TextDiffResult } from "../api";

const viewerCss = readFileSync(resolve(process.cwd(), "ui/viewer.css"), "utf8");

function makeAddedDiff(line: string, extra?: Partial<TextDiffResult>): TextDiffResult {
  return {
    status: "ok",
    message: null,
    addedLines: 1,
    removedLines: 0,
    changeCount: 1,
    fallback: false,
    hunks: [{
      leftStart: 1,
      leftCount: 0,
      rightStart: 1,
      rightCount: 1,
      rows: [{ kind: "added", leftLine: null, rightLine: 1, text: line, changeGroup: 0 }],
    }],
    ...extra,
  };
}

const commitA = "a".repeat(40);
const commitB = "b".repeat(40);
function history(ids = [commitA], branch: string | null = "main"): GitHistory {
  return { head: ids[0] ?? null, branch, commits: ids.map(oid => ({ oid, author: "Author", date: "2026-10-04T12:00:00+09:00", message: oid === commitA ? "first" : "second" })), hasMore: false };
}
function mount(
  overrides: Partial<Parameters<typeof createGitPreviewController>[3]> = {},
  options?: Parameters<typeof createGitPreviewController>[4],
) {
  const host = document.createElement("div");
  const ports = {
    branches: vi.fn(async () => []), worktreeFiles: vi.fn(async () => []), worktreeDiff: vi.fn(async () => makeAddedDiff("saved")),
    history: vi.fn(async () => history()),
    files: vi.fn(async () => [{ path: "one.txt", oldPath: null, status: "M" }, { path: "two.txt", oldPath: null, status: "A" }]),
    diff: vi.fn(async (_path: string, _commit: string, file: string, _fullContext: boolean) => makeAddedDiff(file)),
    getRatio: () => 0.3, saveRatio: vi.fn(), ...overrides,
  };
  const controller = createGitPreviewController(host, document.createElement("span"), "C:/repo/.git", ports, options);
  return { host, ports, controller };
}
const fileButton = (host: HTMLElement, file: string) => host.querySelector<HTMLButtonElement>(`button[data-file="${file}"]`)!;

describe("Feature: Git履歴プレビュー画面", () => {
  beforeEach(() => {
    resetGitDiffPreviewViewState();
    resetDiffPreviewViewState();
  });
  // Given: detached HEADから別ブランチの履歴を閲覧した
  // When: ブランチ一覧の現在の作業HEADを選ぶ
  // Then: detached HEADの履歴へ戻れる
  it("Scenario: detached HEADを一覧から再選択できる", async () => {
    const { host, controller } = mount({ history: async (_path, head) => history([head ?? commitA], null), branches: async () => [{ name: "other", oid: commitB, remote: false }] });
    await controller.load();
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="閲覧ブランチを選択"]')!;
    trigger.click();
    await vi.waitFor(() => expect(host.querySelector('[data-branch="other"]')).not.toBeNull());
    host.querySelector<HTMLButtonElement>('[data-branch="other"]')!.click();
    await vi.waitFor(() => expect(trigger.textContent).toContain("other"));
    trigger.click();
    await vi.waitFor(() => expect(host.querySelector('[data-branch="current-head"]')).not.toBeNull());
    host.querySelector<HTMLButtonElement>('[data-branch="current-head"]')!.click();
    await vi.waitFor(() => expect(trigger.textContent).toContain("detached HEAD"));
    expect(host.querySelector(`details[data-commit="${commitA}"]`)).not.toBeNull();
    controller.dispose();
  });
  // Given: ブランチ一覧を開いた後に更新を開始した
  // When: 更新待ち中に古い候補を押す
  // Then: 閲覧対象を変更せず更新完了まで待つ
  it("Scenario: 更新中のブランチ候補を操作不可にする", async () => {
    const { host, ports, controller } = mount({ branches: async () => [{ name: "other", oid: commitB, remote: false }] });
    await controller.load();
    host.querySelector<HTMLButtonElement>('[aria-label="閲覧ブランチを選択"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[data-branch="other"]')).not.toBeNull());
    let resolve!: (value: GitHistory) => void;
    vi.mocked(ports.history).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const pending = controller.refresh();
    host.querySelector<HTMLButtonElement>('[data-branch="other"]')!.click();
    expect(host.querySelector(".git-branch-panel")!.hasAttribute("inert")).toBe(true);
    resolve(history());
    await pending;
    expect(host.querySelector('[aria-label="閲覧ブランチを選択"]')!.textContent).toContain("main");
    controller.dispose();
  });
  // Given: 現在mainで別ブランチの履歴が取得できる
  // When: ブランチ一覧からotherを選ぶ
  // Then: otherの履歴へ切り替わり未コミット対象はmainのままになる
  it("Scenario: 閲覧ブランチだけを切り替える", async () => {
    const { host, controller } = mount({ branches: async () => [{ name: "other", oid: commitB, remote: false }], history: async (_path, head) => history(head === commitB ? [commitB] : [commitA]) });
    await controller.load();
    host.querySelector<HTMLButtonElement>('[aria-label="閲覧ブランチを選択"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[data-branch="other"]')).not.toBeNull());
    host.querySelector<HTMLButtonElement>('[data-branch="other"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[aria-label="閲覧ブランチを選択"]')!.textContent).toContain("other"));
    expect(host.querySelector('summary')!.textContent).toContain("main");
    expect(host.querySelector('details[data-commit] summary')!.textContent).toContain("未コミット");
    expect(host.querySelector(`details[data-commit="${commitB}"]`)).not.toBeNull();
    controller.dispose();
  });
  // Given: 現在の作業ファイルに未コミット変更がある
  // When: Gitプレビューを開く
  // Then: 未コミット欄がブランチ名の上に開き保存済み差分を表示する
  it("Scenario: 未コミット変更を先頭に表示する", async () => {
    const { host, controller } = mount({ worktreeFiles: async () => [{ path: "saved.txt", status: "M", oldPath: null }] });
    await controller.load();
    expect(host.querySelector('details[data-commit="worktree"]')?.hasAttribute("open")).toBe(true);
    expect(host.querySelector(".git-diff")!.textContent).toContain("+saved");
    expect(host.querySelector(".git-history")!.firstElementChild?.textContent).toContain("未コミット");
    controller.dispose();
  });
  // Given: 履歴更新が完了していない
  // When: 旧一覧のファイルを選ぼうとする
  // Then: 更新中は一覧を操作不可にし、完了後に再開する
  it("Scenario: 更新中の旧一覧の操作を抑止する", async () => {
    let resolve!: (value: GitHistory) => void;
    const { host, ports, controller } = mount();
    await controller.load();
    vi.mocked(ports.history).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const updating = controller.refresh();
    expect(host.querySelector(".git-commits")!.hasAttribute("inert")).toBe(true);
    fileButton(host, "two.txt").click();
    expect(ports.diff).toHaveBeenCalledTimes(1);
    resolve(history());
    await updating;
    expect(host.querySelector(".git-commits")!.hasAttribute("inert")).toBe(false);
    controller.dispose();
  });
  // Given: 100件目を選択していて同じブランチへ新しいコミットが追加された
  // When: 更新で選択コミットが101件目へ移る
  // Then: 次ページも読み込み選択を保持する
  it("Scenario: 更新で次ページへ移った選択コミットを保持する", async () => {
    const ids = Array.from({ length: 100 }, (_, index) => (index + 1).toString(16).padStart(40, "0"));
    const selected = ids[99];
    const read = vi.fn(async (_path: string, _head: string | null, offset: number) => ({ ...history(offset ? [selected] : [commitA, ...ids.slice(0, 99)]), head: commitA, hasMore: offset === 0 }));
    const { host, ports, controller } = mount({ history: async () => history(ids) });
    await controller.load();
    const details = host.querySelector<HTMLDetailsElement>(`details[data-commit="${selected}"]`)!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    await vi.waitFor(() => expect(details.querySelector("button")).not.toBeNull());
    details.querySelector<HTMLButtonElement>('button[data-file="two.txt"]')!.click();
    await vi.waitFor(() => expect(details.querySelector('[aria-pressed="true"]')).not.toBeNull());
    ports.history = read;
    await controller.refresh();
    expect(read).toHaveBeenLastCalledWith("C:/repo/.git", commitA, 100);
    expect(host.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!.dataset.commit).toBe(selected);
    controller.dispose();
  });
  // Given: 100件を超える履歴
  // When: 追加読込後に101件目を選び、画面を作り直す
  // Then: 固定HEADで続きを読み、新しい画面は先頭から表示する
  it("Scenario: 追加読込後も再表示では初期状態へ戻る", async () => {
    const ids = Array.from({ length: 101 }, (_, index) => (index + 1).toString(16).padStart(40, "0"));
    const read = vi.fn(async (_path: string, _head: string | null, offset: number) => ({ ...history(ids.slice(offset, offset + 100)), head: ids[0], hasMore: offset === 0 }));
    const first = mount({ history: read });
    await first.controller.load();
    first.host.querySelector<HTMLButtonElement>('[data-action="git-more"]')!.click();
    await vi.waitFor(() => expect(first.host.querySelectorAll(".git-commits details[data-commit]")).toHaveLength(101));
    expect(read).toHaveBeenLastCalledWith("C:/repo/.git", ids[0], 100);
    const details = first.host.querySelector<HTMLDetailsElement>(`details[data-commit="${ids[100]}"]`)!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    await vi.waitFor(() => expect(details.querySelector("button[data-file]")).not.toBeNull());
    details.querySelector<HTMLButtonElement>('button[data-file="two.txt"]')!.click();
    await vi.waitFor(() => expect(first.host.querySelector(".git-diff")?.textContent).toContain("+two.txt"));
    first.controller.dispose();
    const restored = mount({ history: read });
    await restored.controller.load();
    const selected = restored.host.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!;
    expect(selected.dataset.commit).toBe(ids[0]);
    expect(selected.dataset.file).toBe("one.txt");
    expect(restored.host.querySelectorAll(".git-commits details[data-commit]")).toHaveLength(100);
    restored.controller.dispose();
  });
  // Given: ファイル差分を読取中のプレビュー
  // When: 閉じてから読取が完了し、再び開く
  // Then: 閉じた後の結果を反映せず、再表示で選択ファイルを読み直す
  it("Scenario: 閉じると読取を失効し再表示で閲覧を再開する", async () => {
    let resolve!: (value: TextDiffResult) => void;
    let pending = false;
    const { host, controller } = mount({ diff: async () => pending ? new Promise(done => { resolve = done; }) : makeAddedDiff("current") });
    await controller.load();
    pending = true;
    fileButton(host, "two.txt").click();
    controller.setVisible(false);
    resolve(makeAddedDiff("late result"));
    await Promise.resolve();
    expect(host.querySelector(".git-diff")!.textContent).not.toContain("late result");
    pending = false;
    controller.setVisible(true);
    await vi.waitFor(() => expect(host.querySelector(".git-diff")!.textContent).toContain("current"));
    expect(fileButton(host, "one.txt").getAttribute("aria-pressed")).toBe("true");
    controller.dispose();
  });
  // Given: 複数コミットと選択済み差分
  // When: 別コミットを展開・折りたたみする
  // Then: 複数を展開でき下段の差分はファイル選択まで変わらない
  it("Scenario: コミット展開だけでは差分を切り替えない", async () => {
    const { host, controller } = mount({ history: async () => history([commitA, commitB]) });
    await controller.load();
    const previous = host.querySelector(".git-diff")!.textContent;
    const details = host.querySelector<HTMLDetailsElement>(`details[data-commit="${commitB}"]`)!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    await vi.waitFor(() => expect(details.querySelector("button[data-file]")).not.toBeNull());
    expect(host.querySelector<HTMLDetailsElement>(`details[data-commit="${commitA}"]`)!.open).toBe(true);
    details.open = false;
    details.dispatchEvent(new Event("toggle"));
    expect(host.querySelector(".git-diff")!.textContent).toBe(previous);
    controller.dispose();
  });

  // Given: 二番目の変更ファイルを選択しスクロールした画面
  // When: 更新し、画面を作り直す
  // Then: 更新では選択を維持し、新しい画面では閲覧状態を復元しない
  it("Scenario: 更新では保持し再表示では閲覧状態を復元しない", async () => {
    const { host, controller } = mount();
    await controller.load();
    fileButton(host, "two.txt").click();
    await vi.waitFor(() => expect(host.querySelector(".git-diff")!.textContent).toContain("two.txt"));
    const upper = host.querySelector<HTMLElement>(".git-history")!;
    const lower = host.querySelector<HTMLElement>(".git-diff .diff-body")!;
    upper.scrollTop = 75;
    lower.scrollTop = 120;
    upper.dispatchEvent(new Event("scroll"));
    lower.dispatchEvent(new Event("scroll"));
    await controller.refresh();
    expect(fileButton(host, "two.txt").getAttribute("aria-pressed")).toBe("true");
    expect(upper.scrollTop).toBe(75);
    expect(lower.scrollTop).toBe(120);
    controller.dispose();
    const restored = mount();
    await restored.controller.load();
    expect(fileButton(restored.host, "one.txt").getAttribute("aria-pressed")).toBe("true");
    expect(restored.host.querySelector<HTMLElement>(".git-diff .diff-body")!.scrollTop).toBe(0);
    restored.controller.dispose();
  });

  // Given: 履歴を表示したあと別ブランチへ切り替わる
  // When: 更新する
  // Then: 新ブランチの先頭コミットと最初のファイルへ切り替える
  it("Scenario: ブランチ変更は先頭の選択へ戻す", async () => {
    let current = history();
    const { host, controller } = mount({ history: async () => current });
    await controller.load();
    fileButton(host, "two.txt").click();
    await vi.waitFor(() => expect(fileButton(host, "two.txt").getAttribute("aria-pressed")).toBe("true"));
    current = history([commitB], "other");
    await controller.refresh();
    expect(host.querySelector(".git-history")!.textContent).toContain("other");
    expect(fileButton(host, "one.txt").dataset.commit).toBe(commitB);
    expect(fileButton(host, "one.txt").getAttribute("aria-pressed")).toBe("true");
    controller.dispose();
  });

  // Given: 別ファイルの差分読取が遅れている
  // When: ファイルを再選択して古い読取が最後に完了する
  // Then: 最後に選んだファイルの差分が維持される
  it("Scenario: 連続選択で古い差分を反映しない", async () => {
    let resolveOld!: (value: TextDiffResult) => void;
    let delay = false;
    const { host, controller } = mount({ diff: async (_path, _commit, file) => delay && file === "one.txt"
      ? new Promise(resolve => { resolveOld = resolve; }) : makeAddedDiff(file) });
    await controller.load();
    delay = true;
    fileButton(host, "one.txt").click();
    fileButton(host, "two.txt").click();
    await vi.waitFor(() => expect(host.querySelector(".git-diff")!.textContent).toContain("two.txt"));
    resolveOld(makeAddedDiff("old"));
    await Promise.resolve();
    expect(host.querySelector(".git-diff")!.textContent).not.toContain("old");
    controller.dispose();
  });

  // Given: 閲覧中のバイナリ・大きな差分・空履歴・Git未導入
  // When: 表示を要求する
  // Then: 内容を推測せず理由またはフォールバックを明示する
  it("Scenario: バイナリ・省略・空・エラーを明示する", async () => {
    const binary = mount({ diff: async () => ({ status: "notText", message: "バイナリファイルが変更されています。", addedLines: 0, removedLines: 0, changeCount: 0, fallback: false, hunks: [] }) });
    await binary.controller.load();
    expect(binary.host.textContent).toContain("バイナリファイルが変更");
    binary.controller.dispose();
    const large = mount({ diff: async () => makeAddedDiff("some", { fallback: true }) });
    await large.controller.load();
    expect(large.host.textContent).toContain("簡易比較");
    large.controller.dispose();
    const empty = mount({ history: async () => history([]) });
    await empty.controller.load();
    expect(empty.host.textContent).toContain("コミットがありません");
    empty.controller.dispose();
    const missing = mount({ history: async () => { throw new Error("Git が見つかりません"); } });
    await missing.controller.load();
    expect(missing.host.querySelector("[role=alert]")!.textContent).toContain("Git が見つかりません");
    missing.controller.dispose();
  });

  // Feature: Git履歴プレビュー左右分割リサイズ
  // Scenario: 分割位置はキーボードの左右矢印で調整して保存できる
  // Given: 左30%の左右分割
  // When: 境界をキーボードで右・左・上・下へ操作する
  // Then: 左右矢印のみ比率を調整して保存し、上下矢印は無視する
  it("Scenario: 分割位置はキーボードでも調整して保存できる", () => {
    const { host, ports, controller } = mount();
    const separator = host.querySelector<HTMLElement>("[role=separator]")!;
    const root = host.querySelector<HTMLElement>(".git-preview")!;
    expect(separator.getAttribute("aria-orientation")).toBe("vertical");
    expect(separator.getAttribute("aria-label")).toBe("Gitプレビュー履歴ペインの幅");
    separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(ports.saveRatio).toHaveBeenCalledWith(0.35);
    expect(separator.getAttribute("aria-valuenow")).toBe("35");
    expect(root.style.gridTemplateColumns).toBe("minmax(0, 0.35fr) 6px minmax(0, 0.65fr)");
    separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(ports.saveRatio).toHaveBeenCalledWith(0.3);
    expect(separator.getAttribute("aria-valuenow")).toBe("30");
    (ports.saveRatio as ReturnType<typeof vi.fn>).mockClear();
    separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(ports.saveRatio).not.toHaveBeenCalled();
    expect(separator.getAttribute("aria-valuenow")).toBe("30");
    controller.dispose();
  });
  // Feature: Git履歴プレビュー初期表示
  // Scenario: 未コミット0件の初回は未コミット欄と最新コミットを左ペインに展開し右ペインに差分を表示する
  // Given: mainの履歴と変更ファイルがあり、未コミットは0件
  // When: Gitプレビューを開く
  // Then: 左右分割（左30%）で未コミット欄（「変更なし」）と最新コミットを展開し、右ペインに最初の差分を表示する
  it("Scenario: 初回は未コミット0件でも未コミット欄と最新コミットを左右分割で表示する", async () => {
    const host = document.createElement("div");
    const controller = createGitPreviewController(host, document.createElement("span"), "C:/repo/.git", {
      branches: async () => [], worktreeFiles: async () => [], worktreeDiff: async () => makeAddedDiff(""),
      history: async () => ({ head: "a".repeat(40), branch: "main", commits: [{ oid: "a".repeat(40), author: "Author", date: "2026-10-04T12:00:00+09:00", message: "first" }], hasMore: false }),
      files: async () => [{ path: "note.txt", oldPath: null, status: "A" }],
      diff: async () => makeAddedDiff("hello"),
      getRatio: () => 0.3, saveRatio: vi.fn(),
    });
    await controller.load();
    const root = host.querySelector<HTMLElement>(".git-preview")!;
    expect(root.style.gridTemplateColumns).toBe("minmax(0, 0.3fr) 6px minmax(0, 0.7fr)");
    expect(root.style.gridTemplateRows).toBe("");
    const worktree = host.querySelector<HTMLDetailsElement>('details[data-commit="worktree"]')!;
    expect(worktree.open).toBe(true);
    expect(worktree.textContent).toContain("変更なし");
    expect(host.querySelector(".git-history")?.textContent).toContain("main");
    expect(host.querySelector<HTMLDetailsElement>(".git-commits details[data-commit]")?.open).toBe(true);
    expect(host.querySelector(".git-diff")?.textContent).toContain("hello");
    expect(host.querySelector(".git-diff .diff-line.is-added .diff-text")?.textContent).toBe("hello");
    expect(host.querySelector("[role=separator]")).not.toBeNull();
    controller.dispose();
  });

  // Feature: Git履歴プレビュー下側差分の差分プレビュー機能統一
  // Scenario: Unified/Side by Side切替、差分のみ/全文切替、▲▼ジャンプが使え、左右入替はなく、表示状態は差分プレビューと独立する
  // Given: 変更箇所が2つあるGit履歴プレビュー
  // When: Side by Side切替・全文切替・▼ジャンプを行い、別で標準差分プレビューを開く
  // Then: 左右入替ボタンはなく、Side by Side描画・fullContext=true再取得・変更箇所ハイライトが動作し、標準差分プレビューはUnified・差分のみのまま独立する
  it("Scenario: Git下側差分でDiff同等機能が動作し表示状態が差分プレビューと独立する", async () => {
    const twoChanges: TextDiffResult = {
      status: "ok",
      message: null,
      addedLines: 2,
      removedLines: 1,
      changeCount: 2,
      fallback: false,
      hunks: [{
        leftStart: 1,
        leftCount: 2,
        rightStart: 1,
        rightCount: 3,
        rows: [
          { kind: "removed", leftLine: 1, rightLine: null, text: "old1", changeGroup: 0 },
          { kind: "added", leftLine: null, rightLine: 1, text: "new1", changeGroup: 0 },
          { kind: "context", leftLine: 2, rightLine: 2, text: "same", changeGroup: null },
          { kind: "added", leftLine: null, rightLine: 3, text: "new2", changeGroup: 1 },
        ],
      }],
    };
    const { host, ports, controller } = mount({ diff: vi.fn(async () => twoChanges) });
    await controller.load();

    expect(host.querySelector('[data-diff-action="swap"]')).toBeNull();
    expect(host.querySelector('[data-diff-summary]')?.textContent).toBe("+2 -1 (2箇所)");

    host.querySelector<HTMLButtonElement>('[data-diff-action="layout-sbs"]')!.click();
    expect(host.querySelector(".git-diff .diff-table.is-sbs")).not.toBeNull();

    host.querySelector<HTMLButtonElement>('[data-diff-action="toggle-context"]')!.click();
    await vi.waitFor(() => expect(ports.diff).toHaveBeenLastCalledWith("C:/repo/.git", commitA, "one.txt", true));

    host.querySelector<HTMLButtonElement>('[data-diff-action="next"]')!.click();
    expect(host.querySelector('[data-change-group="0"]')?.classList.contains("is-active-change")).toBe(true);
    host.querySelector<HTMLButtonElement>('[data-diff-action="next"]')!.click();
    expect(host.querySelector('[data-change-group="1"]')?.classList.contains("is-active-change")).toBe(true);

    const diffHost = document.createElement("div");
    const diffCtrl = createDiffPreviewController(diffHost, document.createElement("span"), {
      pickTargetFile: async () => null,
      computeDiff: async () => twoChanges,
    }, { docText: "a", docLabel: "a.txt", defaultDir: null });
    expect(diffHost.querySelector<HTMLButtonElement>('[data-diff-action="layout-unified"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(diffHost.querySelector<HTMLButtonElement>('[data-diff-action="toggle-context"]')?.getAttribute("aria-pressed")).toBe("false");
    diffCtrl.dispose();
    controller.dispose();
  });

  // Feature: Gitプレビュー再描画時のリスナー解放とフォーカス保護
  // Scenario: 再描画時に旧ブランチボタンのリスナーが解除され、パネル未表示時の load/setVisible(false) でフォーカスを奪わない
  // Given: 他の入力要素にフォーカスがある Git プレビュー
  // When: load() および setVisible(false) を呼び、さらにブランチ一覧を開いて検索入力で再描画する
  // Then: パネル未表示の load/setVisible(false) では他要素のフォーカスが維持され、再描画で破棄された旧ブランチボタンをクリックしても load が発火しない
  it("Scenario: 再描画で旧ブランチリスナーを解放し、パネル未表示時にフォーカスを奪わない", async () => {
    const externalInput = document.createElement("input");
    document.body.append(externalInput);
    const { host, ports, controller } = mount({
      branches: vi.fn(async () => [
        { name: "main", oid: commitA, current: true, remote: false },
        { name: "feat", oid: commitB, current: false, remote: false },
      ]),
    });
    document.body.append(host);
    try {
      externalInput.focus();
      expect(document.activeElement).toBe(externalInput);

      await controller.load();
      expect(document.activeElement).toBe(externalInput);

      controller.setVisible(false);
      expect(document.activeElement).toBe(externalInput);
      controller.setVisible(true);
      const branchBtn = host.querySelector<HTMLButtonElement>('button[aria-label="閲覧ブランチを選択"]')!;
      await vi.waitFor(() => expect(branchBtn.disabled).toBe(false));

      // ブランチパネルを開いて旧ボタン参照を取得し、検索入力で再描画
      branchBtn.click();
      await vi.waitFor(() => expect(host.querySelectorAll(".git-branch-panel button").length).toBeGreaterThan(0));
      const staleBranchBtn = host.querySelector<HTMLButtonElement>(".git-branch-panel button")!;

      const searchInput = host.querySelector<HTMLInputElement>('.git-branch-panel input[type="search"]')!;
      searchInput.value = "main";
      searchInput.dispatchEvent(new Event("input"));

      const historyCallsBefore = (ports.history as ReturnType<typeof vi.fn>).mock.calls.length;
      staleBranchBtn.click();
      await Promise.resolve();
      expect((ports.history as ReturnType<typeof vi.fn>).mock.calls.length).toBe(historyCallsBefore);
    } finally {
      controller.dispose();
      host.remove();
      externalInput.remove();
    }
  });

  // Feature: Git履歴プレビューの未コミット初期展開
  // Scenario: 空リポジトリでも未コミット欄を初期展開し「変更なし」を表示する
  // Given: 未コミット0件かつコミット0件
  // When: Gitプレビューを読み込む
  // Then: 未コミット欄が開いて「変更なし」を表示し、履歴欄は「コミットがありません」になる
  it("Scenario: 空リポジトリでも未コミット欄を初期展開し変更なしを表示する", async () => {
    const { host, controller } = mount({ history: async () => history([]), worktreeFiles: async () => [] });
    await controller.load();
    const worktree = host.querySelector<HTMLDetailsElement>('details[data-commit="worktree"]')!;
    expect(worktree.open).toBe(true);
    expect(worktree.textContent).toContain("変更なし");
    expect(host.querySelector(".git-commits")?.textContent).toContain("コミットがありません");
    controller.dispose();
  });

  // Feature: Git履歴プレビューの未コミット初期展開
  // Scenario: ブランチ切替時は未コミット件数に関わらず未コミットと最新コミットを展開する
  // Examples: 未コミット0件 / 未コミット1件以上
  // Given: mainで未コミット欄を手動で閉じた状態、otherブランチ（commitB）がある
  // When: ブランチ一覧からotherを選択する
  // Then: 未コミット欄とcommitBの両方が展開され、右ペインにcommitBの1件目差分を表示する
  it.each([
    { label: "0件", worktreeFiles: [] as { path: string; oldPath: null; status: string }[], expectedText: "変更なし" },
    { label: "1件以上", worktreeFiles: [{ path: "dirty.txt", oldPath: null, status: "M" }], expectedText: "dirty.txt" },
  ])("Scenario: ブランチ切替時は未コミット$labelでも未コミットと最新コミットを展開する", async ({ worktreeFiles, expectedText }) => {
    const { host, controller } = mount({
      branches: async () => [{ name: "other", oid: commitB, remote: false }],
      worktreeFiles: async () => worktreeFiles,
      history: async (_path, head) => head === commitB ? history([commitB], "other") : history([commitA], "main"),
      files: async (_path, commit) => [{ path: commit === commitB ? "other-file.txt" : "main-file.txt", oldPath: null, status: "M" }],
    });
    await controller.load();
    const worktree = host.querySelector<HTMLDetailsElement>('details[data-commit="worktree"]')!;
    worktree.open = false;
    worktree.dispatchEvent(new Event("toggle"));
    host.querySelector<HTMLButtonElement>('button[aria-label="閲覧ブランチを選択"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('button[data-branch="other"]')).not.toBeNull());
    host.querySelector<HTMLButtonElement>('button[data-branch="other"]')!.click();
    await vi.waitFor(() => expect(host.querySelector(".git-diff")?.textContent).toContain("other-file.txt"));
    expect(worktree.open).toBe(true);
    expect(worktree.textContent).toContain(expectedText);
    expect(host.querySelector<HTMLDetailsElement>(`details[data-commit="${commitB}"]`)?.open).toBe(true);
    controller.dispose();
  });

  // Feature: Git履歴プレビューの未コミット初期展開
  // Scenario: 外部ブランチ変更の更新時は閉じた未コミット欄を再展開する
  // Given: main（未コミット0件）で未コミット欄を手動で閉じた状態
  // When: 外部操作でotherブランチへ切り替わった状態でrefresh()する
  // Then: 未コミット欄とother最新コミットが展開される
  it("Scenario: 外部ブランチ変更の更新時は閉じた未コミット欄を再展開する", async () => {
    let current = history([commitA], "main");
    const { host, controller } = mount({
      worktreeFiles: async () => [],
      history: async () => current,
      files: async (_path, commit) => [{ path: commit === commitB ? "other-file.txt" : "main-file.txt", oldPath: null, status: "M" }],
    });
    await controller.load();
    const worktree = host.querySelector<HTMLDetailsElement>('details[data-commit="worktree"]')!;
    worktree.open = false;
    worktree.dispatchEvent(new Event("toggle"));
    current = history([commitB], "other");
    await controller.refresh();
    expect(worktree.open).toBe(true);
    expect(worktree.textContent).toContain("変更なし");
    expect(host.querySelector<HTMLDetailsElement>(`details[data-commit="${commitB}"]`)?.open).toBe(true);
    expect(host.querySelector(".git-diff")?.textContent).toContain("other-file.txt");
    controller.dispose();
  });

  // Feature: Git履歴プレビューの未コミット初期展開
  // Scenario: 再表示すると手動で閉じた未コミット欄が初期展開に戻る
  // Given: 初回表示（未コミット0件）後に未コミット欄を手動で閉じた状態
  // When: setVisible(false) の後に setVisible(true) で再表示する
  // Then: 未コミット欄と最新コミットが再び初期展開され、右ペインに差分を表示する
  it("Scenario: 再表示すると手動で閉じた未コミット欄が初期展開に戻る", async () => {
    const { host, ports, controller } = mount({ worktreeFiles: async () => [] });
    await controller.load();
    const worktree = host.querySelector<HTMLDetailsElement>('details[data-commit="worktree"]')!;
    worktree.open = false;
    worktree.dispatchEvent(new Event("toggle"));
    const historyCallsBefore = (ports.history as ReturnType<typeof vi.fn>).mock.calls.length;
    controller.setVisible(false);
    controller.setVisible(true);
    await vi.waitFor(() => {
      expect((ports.history as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(historyCallsBefore);
      expect(worktree.open).toBe(true);
    });
    expect(worktree.textContent).toContain("変更なし");
    expect(host.querySelector<HTMLDetailsElement>(`details[data-commit="${commitA}"]`)?.open).toBe(true);
    expect(host.querySelector(".git-diff")?.textContent).toContain("one.txt");
    controller.dispose();
  });

  // Feature: Git履歴プレビューの未コミット初期展開
  // Scenario: 更新ボタン押下時は未コミット欄の手動開閉を維持する
  // Given: 同一ブランチで未コミット欄を手動で閉じた状態
  // When: refresh() を実行する
  // Then: 手動で閉じた未コミット欄は閉じたまま維持される
  it("Scenario: 更新ボタン押下時は未コミット欄の手動閉を維持する", async () => {
    const { host, controller } = mount({ worktreeFiles: async () => [] });
    await controller.load();
    const worktree = host.querySelector<HTMLDetailsElement>('details[data-commit="worktree"]')!;
    worktree.open = false;
    worktree.dispatchEvent(new Event("toggle"));
    await controller.refresh();
    expect(worktree.open).toBe(false);
    controller.dispose();
  });

  // Feature: Git履歴プレビュー左右分割リサイズ
  // Scenario: 分割比率はセパレータの左右境界値でクランプされる
  // Given: 左比率0.15または0.85のGitプレビュー
  // When: 境界外方向へArrowLeftまたはArrowRightを押す
  // Then: 0.15〜0.85の範囲にクランプして保存する
  it("Scenario: 分割比率はセパレータの左右境界値でクランプされる", () => {
    const min = mount({ getRatio: () => 0.15 });
    min.host.querySelector("[role=separator]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(min.ports.saveRatio).toHaveBeenCalledWith(0.15);
    expect(min.host.querySelector("[role=separator]")!.getAttribute("aria-valuenow")).toBe("15");
    min.controller.dispose();

    const max = mount({ getRatio: () => 0.85 });
    max.host.querySelector("[role=separator]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(max.ports.saveRatio).toHaveBeenCalledWith(0.85);
    expect(max.host.querySelector("[role=separator]")!.getAttribute("aria-valuenow")).toBe("85");
    max.controller.dispose();
  });

  // Feature: Git履歴プレビュー左右分割リサイズ
  // Scenario: セパレータの左右ドラッグで比率を調整しpointerup時に保存する
  // Given: 幅1000pxのGitプレビュー（左端100px、初期比率0.3）
  // When: セパレータをpointerdown→clientX=550へpointermove→pointerupする
  // Then: 移動中は0.45fr/0.55frに更新され保存されず、pointerupで0.45が保存される
  it("Scenario: セパレータの左右ドラッグで比率を調整しpointerup時に保存する", () => {
    const { host, ports, controller } = mount();
    const root = host.querySelector<HTMLElement>(".git-preview")!;
    const separator = host.querySelector<HTMLElement>("[role=separator]")!;
    root.getBoundingClientRect = () => ({ left: 100, right: 1100, top: 0, bottom: 600, width: 1000, height: 600, x: 100, y: 0, toJSON: () => ({}) });
    let captured = false;
    separator.setPointerCapture = () => { captured = true; };
    separator.hasPointerCapture = () => captured;
    separator.releasePointerCapture = () => { captured = false; };
    const PointerEventCtor = window.PointerEvent ?? MouseEvent;
    separator.dispatchEvent(new PointerEventCtor("pointerdown", { button: 0, clientX: 400, bubbles: true }));
    separator.dispatchEvent(new PointerEventCtor("pointermove", { clientX: 550, clientY: 999, bubbles: true }));
    expect(root.style.gridTemplateColumns).toBe("minmax(0, 0.45fr) 6px minmax(0, 0.55fr)");
    expect(ports.saveRatio).not.toHaveBeenCalled();
    separator.dispatchEvent(new PointerEventCtor("pointerup", { clientX: 550, bubbles: true }));
    expect(ports.saveRatio).toHaveBeenCalledTimes(1);
    expect(ports.saveRatio).toHaveBeenCalledWith(0.45);
    controller.dispose();
  });

  // Feature: Git履歴プレビュー左右分割リサイズ
  // Scenario: 履歴ペイン内の左右矢印は詳細開閉のみ行い分割比率を変更しない
  // Given: 履歴ペイン内の未コミットsummaryにフォーカスがある
  // When: ArrowLeft と ArrowRight を順に押す
  // Then: 未コミット欄の開閉だけが切り替わり、分割比率は変更・保存されない
  it("Scenario: 履歴ペイン内の左右矢印は詳細開閉のみ行い分割比率を変更しない", async () => {
    const { host, ports, controller } = mount({ worktreeFiles: async () => [] });
    await controller.load();
    const worktree = host.querySelector<HTMLDetailsElement>('details[data-commit="worktree"]')!;
    const summaryEl = worktree.querySelector("summary")!;
    summaryEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(worktree.open).toBe(false);
    summaryEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(worktree.open).toBe(true);
    expect(ports.saveRatio).not.toHaveBeenCalled();
    expect(host.querySelector("[role=separator]")!.getAttribute("aria-valuenow")).toBe("30");
    controller.dispose();
  });

  // Feature: Git履歴プレビュー左右分割レイアウト
  // Scenario: 狭い幅でも自動上下フォールバックせず左右分割を維持する
  // Given: 左右分割のGitプレビューとviewer.css
  // When: 初期描画とCSS定義を確認する
  // Then: gridTemplateColumnsのみ設定され、.git-previewは1行グリッド・min-width:0、.git-separatorはew-resizeを持つ
  it("Scenario: 狭い幅でも自動上下フォールバックせず左右分割を維持する", () => {
    const { host, controller } = mount();
    const root = host.querySelector<HTMLElement>(".git-preview")!;
    expect(root.style.gridTemplateColumns).toBe("minmax(0, 0.3fr) 6px minmax(0, 0.7fr)");
    expect(root.style.gridTemplateRows).toBe("");
    expect(viewerCss).toMatch(/\.git-preview\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\)/);
    expect(viewerCss).toMatch(/\.git-preview\s*\{[^}]*min-width:\s*0/);
    expect(viewerCss).toMatch(/\.git-separator\s*\{[^}]*cursor:\s*ew-resize/);
    controller.dispose();
  });

  // Feature: Gitプレビューの選択コミットUI
  // Scenario: チェックボックス選択・全解除・Ctrl+Enter送信・成功後リフレッシュと最新コミット展開が動作する
  // Given: 未コミット変更2件 (a.txt, b.txt) を持つリポジトリモードのGitプレビュー
  // When: b.txtのチェックを外してメッセージを入力しCtrl+Enterでコミットする
  // Then: a.txt のみがcommitへ送信され、成功後にメッセージがクリアされてリフレッシュされる
  it("Scenario: 選択ファイルのみをコミットし成功後にメッセージクリアとリフレッシュを行う", async () => {
    const commitC = "c".repeat(40);
    let committed = false;
    const commitMock = vi.fn(async () => {
      committed = true;
      return { oid: commitC, branch: "main", committedFiles: ["a.txt"] };
    });
    const { host, controller } = mount({
      worktreeFiles: async () => committed ? [] : [
        { path: "a.txt", oldPath: null, status: "M", worktreeStatus: "M" },
        { path: "b.txt", oldPath: null, status: "A", worktreeStatus: "?" },
      ],
      history: async () => committed ? history([commitC, commitA]) : history([commitA]),
      files: async (_p, oid) => oid === commitC ? [{ path: "a.txt", oldPath: null, status: "M" }] : [{ path: "one.txt", oldPath: null, status: "M" }],
      commit: commitMock,
    });
    await controller.load();

    const panel = host.querySelector<HTMLElement>("[data-git-commit-panel]")!;
    const textarea = host.querySelector<HTMLTextAreaElement>(".git-commit-message")!;
    const submitBtn = host.querySelector<HTMLButtonElement>('[data-action="git-commit"]')!;
    const checkB = host.querySelector<HTMLInputElement>('input[data-commit-check="b.txt"]')!;

    expect(panel.hidden).toBe(false);
    expect(submitBtn.textContent).toBe("コミット (2件)");
    expect(submitBtn.disabled).toBe(true);

    checkB.checked = false;
    checkB.dispatchEvent(new Event("change", { bubbles: true }));
    expect(submitBtn.textContent).toBe("コミット (1件)");

    textarea.value = "fix a\n\ndetails";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(submitBtn.disabled).toBe(false);

    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    await vi.waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock).toHaveBeenCalledWith("C:/repo/.git", ["a.txt"], "fix a\n\ndetails");
    await vi.waitFor(() => expect(panel.hidden).toBe(true));
    expect(textarea.value).toBe("");
    expect(host.querySelector<HTMLDetailsElement>(`details[data-commit="${commitC}"]`)?.open).toBe(true);
    controller.dispose();
  });

  // Feature: Gitプレビューのコミット制約と未保存警告・エラー保持
  // Scenario: 競合・detached HEADではコミット無効、未保存警告はライブ更新、エラー時は入力メッセージを保持する
  // Given: 未コミット変更があるGitプレビュー
  // When: 未保存通知・エラー発生・競合状態・detached HEAD状態をそれぞれ検証する
  // Then: 適切な警告/無効理由が表示され、エラー時も入力メッセージは消えない
  it("Scenario: 未保存警告のライブ更新・エラー時メッセージ保持・競合とdetached HEADでの無効化を行う", async () => {
    const commitMock = vi.fn(async () => { throw new Error("user.name is not set"); });
    const { host, controller } = mount({
      worktreeFiles: async () => [{ path: "a.txt", oldPath: null, status: "M", worktreeStatus: "M" }],
      commit: commitMock,
    });
    await controller.load();

    const warning = host.querySelector<HTMLElement>(".git-commit-warning")!;
    expect(warning.hidden).toBe(true);
    controller.setDirtyFiles(["C:/repo/a.txt"]);
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain("a.txt");

    const textarea = host.querySelector<HTMLTextAreaElement>(".git-commit-message")!;
    const submitBtn = host.querySelector<HTMLButtonElement>('[data-action="git-commit"]')!;
    textarea.value = "keep me";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    submitBtn.click();
    await vi.waitFor(() => expect(host.querySelector<HTMLElement>(".git-commit-error")!.hidden).toBe(false));
    expect(textarea.value).toBe("keep me");
    expect(host.querySelector<HTMLElement>(".git-commit-error")!.textContent).toContain("user.name");
    controller.dispose();

    const conflict = mount({
      worktreeFiles: async () => [{ path: "a.txt", oldPath: null, status: "U" }],
      commit: vi.fn(),
    });
    await conflict.controller.load();
    const conflictBtn = conflict.host.querySelector<HTMLButtonElement>('[data-action="git-commit"]')!;
    const conflictText = conflict.host.querySelector<HTMLTextAreaElement>(".git-commit-message")!;
    conflictText.value = "try commit";
    conflictText.dispatchEvent(new Event("input", { bubbles: true }));
    expect(conflictBtn.disabled).toBe(true);
    expect(conflict.host.querySelector<HTMLElement>(".git-commit-blocker")!.textContent).toContain("競合");
    conflict.controller.dispose();

    const detached = mount({
      history: async () => history([commitA], null),
      worktreeFiles: async () => [{ path: "a.txt", oldPath: null, status: "M", worktreeStatus: "M" }],
      commit: vi.fn(),
    });
    await detached.controller.load();
    const detachedText = detached.host.querySelector<HTMLTextAreaElement>(".git-commit-message")!;
    detachedText.value = "try commit";
    detachedText.dispatchEvent(new Event("input", { bubbles: true }));
    expect(detached.host.querySelector<HTMLButtonElement>('[data-action="git-commit"]')!.disabled).toBe(true);
    expect(detached.host.querySelector<HTMLElement>(".git-commit-blocker")!.textContent).toContain("detached HEAD");
    detached.controller.dispose();
  });

  // Feature: ファイル単体Gitプレビュー
  // Scenario: 1階層コミット一覧でリネーム前パスを使って差分表示し、チェックボックス無しで単体コミットできる
  // Given: old.md から new.md へリネームされた履歴と未コミット変更を持つファイル単体Gitプレビュー
  // When: 初期表示・過去コミット選択・単体コミットを実行する
  // Then: 過去コミットのold.mdパスで差分を取得し、単体コミット成功後に新コミットを選択表示する
  it("Scenario: ファイル単体モードで1階層履歴・リネーム追従差分・単体コミットが動作する", async () => {
    const commitNew = "d".repeat(40);
    let committed = false;
    const fileCommitDiff = vi.fn(async (_p: string, _head: string | null, _c: string, filePath: string) => makeAddedDiff(filePath));
    const fileWorktreeDiff = vi.fn(async () => makeAddedDiff("worktree-edit"));
    const commitFile = vi.fn(async () => {
      committed = true;
      return { oid: commitNew, branch: "main", committedFiles: ["docs/new.md"] };
    });
    const { host, controller } = mount(
      {
        worktreeFiles: async () => committed ? [] : [{ path: "docs/new.md", oldPath: null, status: "M", worktreeStatus: "M" }],
        fileHistory: async () => ({
          head: committed ? commitNew : commitB,
          branch: "main",
          commits: committed
            ? [
              { oid: commitNew, author: "Author", date: "2026-12-27", message: "single commit", filePath: "docs/new.md", oldPath: null, status: "M" },
              { oid: commitB, author: "Author", date: "2026-10-05", message: "rename", filePath: "docs/new.md", oldPath: "docs/old.md", status: "R" },
              { oid: commitA, author: "Author", date: "2026-10-04", message: "init", filePath: "docs/old.md", oldPath: null, status: "A" },
            ]
            : [
              { oid: commitB, author: "Author", date: "2026-10-05", message: "rename", filePath: "docs/new.md", oldPath: "docs/old.md", status: "R" },
              { oid: commitA, author: "Author", date: "2026-10-04", message: "init", filePath: "docs/old.md", oldPath: null, status: "A" },
            ],
          hasMore: false,
        }),
        fileWorktreeDiff,
        fileCommitDiff,
        commitFile,
      },
      {
        mode: "file",
        repoRoot: "C:/repo",
        fileTarget: { repoRoot: "C:/repo", filePath: "C:/repo/docs/new.md", relPath: "docs/new.md" },
      },
    );
    await controller.load();

    // No checkboxes in file mode
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    expect(host.querySelectorAll(".git-commits-flat .git-flat-row")).toHaveLength(2);
    expect(fileWorktreeDiff).toHaveBeenCalledTimes(1);

    // Click pre-rename commit row -> requests diff with old path
    const oldRow = host.querySelector<HTMLButtonElement>(`button[data-commit="${commitA}"]`)!;
    oldRow.click();
    await vi.waitFor(() => expect(fileCommitDiff).toHaveBeenCalledWith("C:/repo/docs/new.md", commitB, commitA, "docs/old.md", false));

    // Commit single file
    const textarea = host.querySelector<HTMLTextAreaElement>(".git-commit-message")!;
    const submitBtn = host.querySelector<HTMLButtonElement>('[data-action="git-commit"]')!;
    expect(submitBtn.textContent).toBe("このファイルをコミット");
    textarea.value = "single commit";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    submitBtn.click();
    await vi.waitFor(() => expect(commitFile).toHaveBeenCalledWith("C:/repo/docs/new.md", "single commit"));
    await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>(`button[data-commit="${commitNew}"]`)?.classList.contains("selected")).toBe(true));
    controller.dispose();
  });
});
