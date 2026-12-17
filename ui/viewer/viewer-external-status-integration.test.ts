// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import viewerHtml from "../../viewer.html?raw";
import { INLINE_PREVIEW_MESSAGES as messages } from "../preview/inline-preview-protocol";
import { installDomStubs } from "../shared/test-doubles";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => "{}"),
  convertFileSrc: (path: string) => `http://asset.localhost/${encodeURIComponent(path)}`,
}));
installDomStubs();

function send(status: { message: string; busy: boolean; kind?: "standard" | "external" } | null) {
  window.dispatchEvent(new MessageEvent("message", {
    source: window.parent, origin: window.location.origin,
    data: { type: messages.PREVIEW_STATUS_MESSAGE, status },
  }));
}

describe("Feature: 外部プレビューの待機と失敗表示", () => {
  beforeAll(async () => {
    document.documentElement.innerHTML = viewerHtml.replace(/<!doctype html>/i, "");
    window.history.replaceState(null, "", "/viewer.html?inline=1");
    await import("../viewer");
  });
  afterAll(() => {
    window.dispatchEvent(new Event("beforeunload"));
    vi.restoreAllMocks();
  });

  // Given: 通常表示のプレビューがある
  // When: プレビューを全画面表示する
  // Then: 復元ボタンに縮小アイコンと操作名が表示される
  it("Scenario: 全画面の復元操作に縮小アイコンを表示する", () => {
    window.dispatchEvent(new MessageEvent("message", {
      source: window.parent, origin: window.location.origin,
      data: { type: messages.FULLSCREEN_STATE_MESSAGE, fullscreen: true },
    }));
    const button = document.querySelector<HTMLButtonElement>("#viewer-fullscreen")!;
    expect(button.getAttribute("aria-label")).toBe("元の表示に戻す");
    expect(button.querySelector("svg")).not.toBeNull();
    window.dispatchEvent(new MessageEvent("message", {
      source: window.parent, origin: window.location.origin,
      data: { type: messages.FULLSCREEN_STATE_MESSAGE, fullscreen: false },
    }));
    expect(button.querySelector("svg")).toBeNull();
  });

  // Feature: 新しいプレビューの読み込み前の消去
  // Given: 以前の本文が表示されている
  // When: 本文を消去してから新しい読み込み状態を通知する
  // Then: 待機中・失敗時とも以前の本文を表示しない
  it("Scenario: 以前の内容をまっさらにしてから読み込み中を表示する", async () => {
    const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
      source: window.parent, origin: window.location.origin, data,
    }));
    receive({ type: messages.PAYLOAD_MESSAGE, payload: {
      format: "csv", text: "old document", selection: null,
      source_path: null, effective_extension: null, archive_path: null, archive_entry: null, external_output_path: null,
    } });
    await vi.waitFor(() => expect(document.querySelector("#viewer-content")?.textContent).toContain("old document"));
    receive({ type: messages.CLEAR_MESSAGE, render_id: "new-opening" });
    send({ kind: "standard", message: "読み込み中…", busy: true });
    expect(document.querySelector("#viewer-content")?.childElementCount).toBe(0);
    expect(document.querySelector("#viewer-external-status")?.textContent).toBe("読み込み中…");
    send({ kind: "standard", message: "読み込み失敗", busy: false });
    expect(document.querySelector("#viewer-content")?.childElementCount).toBe(0);
    send(null);
  });

  // Feature: 標準プレビューの待機表示
  // Given: 本文の準備が終わっていない標準プレビュー
  // When: 読み込み中の状態を通知する
  // Then: 標準の種別を保って待機を表示し、外部用の更新を表示しない
  it("Scenario: 標準の待機表示を外部プレビューとして扱わない", () => {
    send({ message: "読み込み中…", busy: true, kind: "standard" });
    expect(document.querySelector("#viewer-preview-kind")?.textContent).toBe("標準プレビュー");
    expect(document.querySelector("#viewer-external-status")?.textContent).toBe("読み込み中…");
    expect(document.querySelector<HTMLButtonElement>("#viewer-refresh")!.hidden).toBe(true);
    send(null);
  });

  // Feature: 標準プレビューの読み込み失敗
  // Given: 本文を読み込み中の標準プレビュー
  // When: 読み込みに失敗した状態を受け取る
  // Then: 理由を表示して待機を解除し、外部プレビューの操作は表示しない
  it("Scenario: 標準の読み込み失敗で待機を解除し理由を残す", () => {
    send({ message: "読み込み中…", busy: true, kind: "standard" });
    send({ message: "読み込み失敗: ファイルを読めません", busy: false, kind: "standard" });
    expect(document.querySelector("#viewer-external-status")?.textContent).toBe("読み込み失敗: ファイルを読めません");
    expect(document.querySelector("#viewer-preview-kind")?.textContent).toBe("標準プレビュー");
    const refresh = document.querySelector<HTMLButtonElement>("#viewer-refresh")!;
    expect(refresh.disabled).toBe(false);
    expect(refresh.hidden).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("#viewer-output-folder")!.hidden).toBe(true);
    send(null);
  });

  // Given: 生成物がまだない外部プレビュー
  // When: 変換中から失敗へ移り、利用者が更新する
  // Then: 待機中は更新を禁止し、失敗の理由と再試行操作を画面に残す
  it("Scenario: 初回失敗でも既存の更新から再試行できる", () => {
    const refresh = document.querySelector<HTMLButtonElement>("#viewer-refresh")!;
    const post = vi.spyOn(window.parent, "postMessage");
    send({ message: "変換中…", busy: true });
    expect(document.querySelector("#viewer-external-status")?.textContent).toBe("変換中…");
    expect(refresh.hidden).toBe(false);
    expect(refresh.disabled).toBe(true);
    refresh.click();
    expect(post).not.toHaveBeenCalledWith({ type: messages.REFRESH_MESSAGE }, window.location.origin);
    send({ message: "変換失敗: 入力を確認して", busy: false });
    expect(refresh.disabled).toBe(false);
    expect(document.querySelector("#viewer-external-status")?.textContent).toContain("入力を確認して");
    refresh.click();
    expect(post).toHaveBeenCalledWith({ type: messages.REFRESH_MESSAGE }, window.location.origin);
    send(null);
    expect(document.querySelector<HTMLElement>("#viewer-external-status")?.hidden).toBe(true);
  });

  // Feature: 外部プレビュー生成物のフォルダを開く
  // Given: 初回生成中は結果がなく、成功後の更新中には旧結果が残る
  // When: 表示済み生成物の有無と生成状態を通知する
  // Then: 初回は無効、成功後は更新中・失敗時にも有効で、標準では隠す
  it("Scenario: 表示済みの結果があるときだけ生成フォルダを開ける", () => {
    const folder = document.querySelector<HTMLButtonElement>("#viewer-output-folder")!;
    const post = vi.spyOn(window.parent, "postMessage");
    const availability = (available: boolean) => window.dispatchEvent(new MessageEvent("message", {
      source: window.parent, origin: window.location.origin,
      data: { type: "wasabipad-viewer-output-folder-state", available },
    }));
    send({ message: "変換中…", busy: true });
    expect(folder).not.toBeNull();
    expect(folder.hidden).toBe(false);
    expect(folder.disabled).toBe(true);
    folder.click();
    expect(post).not.toHaveBeenCalledWith({ type: "wasabipad-viewer-reveal-output" }, window.location.origin);
    send({ message: "変換失敗", busy: false });
    expect(folder.disabled).toBe(true);
    availability(true);
    send({ message: "更新中…", busy: true });
    expect(folder.disabled).toBe(false);
    folder.click();
    expect(post).toHaveBeenCalledWith({ type: "wasabipad-viewer-reveal-output" }, window.location.origin);
    send({ message: "更新失敗", busy: false });
    expect(folder.disabled).toBe(false);
    send({ message: "読み込み失敗: 標準への切替失敗", busy: false, kind: "external" });
    expect(document.querySelector("#viewer-preview-kind")?.textContent).toBe("外部プレビュー");
    expect(folder.hidden).toBe(false);
    expect(folder.disabled).toBe(false);
    send({ message: "読み込み中…", busy: true, kind: "standard" });
    expect(folder.hidden).toBe(true);
    availability(false);
    send(null);
  });

  // Feature: プレビューヘッダーの保存ボタンと保存済みバッジ
  // Scenario: 表示種別・変換中・エラー状態に応じて保存ボタン有効状態と保存済みバッジを切り替える
  // Given: インラインモードの viewer.ts
  // When: temporary・saved・sibling・busy・error・saving・標準プレビューを順に通知する
  // Then: 保存ボタンは temporary && !busy && !error && !saving のみ有効、保存済みバッジは saved 表示中のみ可視になる
  it("Scenario: 保存ボタン有効状態と保存済みバッジを状態に応じて切り替える", () => {
    const saveButton = document.querySelector<HTMLButtonElement>("#viewer-external-save")!;
    const savedBadge = document.querySelector<HTMLElement>("#viewer-external-saved-badge")!;
    const post = vi.spyOn(window.parent, "postMessage");
    const setSaveState = (sourceKind: "temporary" | "saved" | "sibling" | null, saving = false) =>
      window.dispatchEvent(new MessageEvent("message", {
        source: window.parent,
        origin: window.location.origin,
        data: { type: messages.EXTERNAL_SAVE_STATE_MESSAGE, sourceKind, saving },
      }));

    // 層1 (temporary) 表示中
    send({ message: "", busy: false, kind: "external" });
    setSaveState("temporary", false);
    expect(saveButton.hidden).toBe(false);
    expect(saveButton.disabled).toBe(false);
    expect(savedBadge.hidden).toBe(true);
    saveButton.click();
    expect(post).toHaveBeenCalledWith({ type: messages.SAVE_EXTERNAL_PREVIEW_MESSAGE }, window.location.origin);

    // 保存中・変換中・エラー中は無効
    setSaveState("temporary", true);
    expect(saveButton.disabled).toBe(true);
    setSaveState("temporary", false);
    send({ message: "更新中…", busy: true, kind: "external" });
    expect(saveButton.disabled).toBe(true);
    send({ message: "変換失敗", busy: false, kind: "external", error: true } as never);
    expect(saveButton.disabled).toBe(true);

    // 保存済み (saved) 表示中はバッジ可視・保存ボタン無効
    send({ message: "", busy: false, kind: "external" });
    setSaveState("saved", false);
    expect(savedBadge.hidden).toBe(false);
    expect(saveButton.hidden).toBe(false);
    expect(saveButton.disabled).toBe(true);

    // 同フォルダ (sibling) 表示中はバッジ非表示・保存ボタン無効
    setSaveState("sibling", false);
    expect(savedBadge.hidden).toBe(true);
    expect(saveButton.disabled).toBe(true);

    // 標準プレビュー時はどちらも非表示
    send({ message: "読み込み中…", busy: true, kind: "standard" });
    expect(savedBadge.hidden).toBe(true);
    expect(saveButton.hidden).toBe(true);
    setSaveState(null, false);
    send(null);
  });
});
