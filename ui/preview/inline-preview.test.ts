// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { ViewerFormat } from "../api";
import { InlinePreview, INLINE_PREVIEW_MESSAGES } from "./inline-preview";
import { createExternalPreviewOutputLifecycle } from "./preview-replacement";
import { resolveAssetPath } from "../shared/viewer-assets";
import { LiveViewers } from "../editor/live-viewers";

const { setInlinePreviewFocusMock } = vi.hoisted(() => ({
  setInlinePreviewFocusMock: vi.fn(async () => undefined),
}));

vi.mock("../api", () => ({ setInlinePreviewFocus: setInlinePreviewFocusMock }));

function mount(
  onFormatChange?: (format: ViewerFormat) => void,
  onFontFamilyChange?: (family: string) => void,
  onError?: (error: unknown) => void | Promise<void>,
  onFullscreenChange?: () => void | Promise<void>,
  onSelectionChange?: (selection: { start: { line: number; col: number }; end: { line: number; col: number } }) =>
    void | Promise<void>,
  onMarkdownLink?: (href: string, newTab: boolean) => void | Promise<void>,
) {
  const host = document.createElement("div");
  host.appendChild(document.createElement("iframe"));
  document.body.appendChild(host);
  const onAvailabilityChange = vi.fn();
  const preview = new InlinePreview(host, {
    onAvailabilityChange,
    onFormatChange,
    onFontFamilyChange,
    onFullscreenChange,
    onSelectionChange,
    onMarkdownLink,
    onError,
  });
  return { host, preview, onAvailabilityChange };
}

describe("Feature: inline preview", () => {
  it("Scenario: セル編集の連打を抑え、保存は確定を待つ", async () => {
    // Given: 編集できるCSVプレビュー
    const host = document.createElement("div");
    const frame = host.appendChild(document.createElement("iframe"));
    document.body.append(host);
    let finishEdit!: () => void;
    const commit = new Promise<void>((resolve) => { finishEdit = resolve; });
    const onCsvEdit = vi.fn(() => commit);
    const saved = vi.fn();
    const preview = new InlinePreview(host, {
      onAvailabilityChange: vi.fn(),
      canEditCsv: () => true,
      onCsvEdit,
      onCsvSave: async () => {
        await preview.waitForCsvEdit();
        saved();
      },
    });
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const send = (data: Record<string, unknown>) => window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin, data,
    }));
    send({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
    await preview.open("csv", "a,", null);
    const token = post.mock.calls.map(([message]) => message)
      .filter((message) => message.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1).csv_edit_token;
    const edit = { type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE, token, row: "a,", line: 0, start: 2, end: 2, text: "b" };
    // When: Enterを連打し、確定が終わる前に保存する
    send(edit);
    send(edit);
    send({ type: INLINE_PREVIEW_MESSAGES.CSV_SAVE_MESSAGE, token });
    // Then: 編集は1回だけ処理され、確定後に保存される
    expect(onCsvEdit).toHaveBeenCalledOnce();
    expect(saved).not.toHaveBeenCalled();
    finishEdit();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    host.remove();
  });

  // Feature: プレビュー再開時の消去
  // Given: 同じ文書のプレビューを閉じて再開する
  // When: 消去付きで表示データを再送する
  // Then: 本文消去の後に現在のデータだけを再送する
  it("Scenario: 再開するときも前の描画を消してから再送する", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    await preview.open("markdown", "current document", null);
    post.mockClear();
    preview.resend(true);
    const messages = post.mock.calls.map(([message]) => message);
    const clearIndex = messages.findIndex(message => message.type === INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE);
    const payloadIndex = messages.findIndex(message => message.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE);
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(payloadIndex).toBeGreaterThan(clearIndex);
    expect(messages[payloadIndex].payload.text).toBe("current document");
    host.remove();
  });
  // Feature: プレビュー開始前の消去
  // Given: 前の標準プレビューの本文がビューアに表示されている
  // When: 表示を消して新しい読み込み状態を開く
  // Then: 待機表示より先に本文消去を送り、古い本文を再送しない
  it("Scenario: 標準プレビューの前の本文を消してから待機する", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    await preview.open("markdown", "old document", null);
    post.mockClear();
    const clearing = preview.clear();
    preview.setPreviewStatus({ kind: "standard", message: "読み込み中…", busy: true });
    await clearing;
    const messages = post.mock.calls.map(([message]) => message);
    const clearIndex = messages.findIndex(message => message.type === INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE);
    const statusIndex = messages.findIndex(message => message.status?.busy);
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(clearIndex).toBeLessThan(statusIndex);
    expect(messages.some(message => message.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)).toBe(false);
    expect(host.hidden).toBe(false);
    host.remove();
  });
  // Feature: 外部プレビュー生成物のフォルダ操作
  // Given: 出力準備中と表示確定済みの生成物がある
  // When: ビューアがフォルダ操作を通知し、その後表示を閉じる
  // Then: 表示確定後だけ操作を受け付け、準備中のパスで有効化せず、閉じると解除する
  it("Scenario: 表示確定した生成物だけフォルダ操作を許可する", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onRevealExternalOutput = vi.fn();
    const preview = new InlinePreview(host, { onRevealExternalOutput });
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const receive = (data: unknown, source = frame.contentWindow) => window.dispatchEvent(new MessageEvent("message", {
      source, origin: window.location.origin, data,
    }));
    const reveal = { type: INLINE_PREVIEW_MESSAGES.REVEAL_OUTPUT_MESSAGE, path: "C:/untrusted" };
    preview.setPreviewStatus({ message: "変換中…", busy: true });
    preview.setPendingExternalOutputPath("C:/temp/new/index.html");
    receive(reveal);
    expect(onRevealExternalOutput).not.toHaveBeenCalled();
    preview.setExternalOutputPath("C:/temp/old/index.html");
    receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
    expect(post).toHaveBeenCalledWith({ type: INLINE_PREVIEW_MESSAGES.OUTPUT_FOLDER_STATE_MESSAGE, available: true }, window.location.origin);
    receive(reveal, window);
    expect(onRevealExternalOutput).not.toHaveBeenCalled();
    receive(reveal);
    expect(onRevealExternalOutput).toHaveBeenCalledWith();
    preview.setPendingExternalOutputPath("C:/temp/new/index.html");
    receive(reveal);
    expect(onRevealExternalOutput).toHaveBeenCalledTimes(2);
    await preview.clear();
    receive(reveal);
    expect(onRevealExternalOutput).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledWith({ type: INLINE_PREVIEW_MESSAGES.OUTPUT_FOLDER_STATE_MESSAGE, available: false }, window.location.origin);
    host.remove();
  });
  // Feature: プレビュー枠の先行表示
  // Given: 標準プレビューの本文取得が終わらない
  // When: 枠を開いて本文を取得し、途中で閉じる
  // Then: 本文未到着でも待機枠が可視になり、閉じた後に本文が届いても再表示しない
  it("Scenario: 本文取得中に待機枠を表示し閉鎖後の完了を無視する", async () => {
    const { host, preview } = mount();
    let finishText!: (text: string) => void;
    const pendingText = new Promise<string>((resolve) => { finishText = resolve; });
    const viewers = new LiveViewers({
      wholeRange: async () => ({ start: { line: 0, col: 0 }, end: { line: 1, col: 0 } }),
      textInRange: () => pendingText,
      openViewer: (...args) => preview.open(...args),
      updateViewer: async () => true,
    });
    preview.setPreviewStatus({ message: "読み込み中…", busy: true, kind: "standard" });
    const opened = viewers.open("markdown", null, { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } });
    await Promise.resolve();
    expect(host.hidden).toBe(false);
    viewers.invalidatePendingOpens();
    await preview.clear();
    finishText("# late");
    expect(await opened).toBeNull();
    expect(host.hidden).toBe(true);
    host.remove();
  });
  // Feature: 貼り付け画像の即時プレビュー
  // Given: txt・md・任意拡張子の文書と、文書画像フォルダの相対参照がある
  // When: 保存せず初回プレビュー、連続貼り付け、別フォルダの文書のプレビューを行う
  // Then: 各payloadの参照元から現在の文書の画像を解決でき、前の文書の場所を引き継がない
  it.each(["txt", "md", "custom"])("Scenario: %s文書の貼り付け画像を現在の文書から解決する", async (extension) => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    const first = '<img src="image_markdown/memo/pasted-image.png" alt="貼り付け画像" width="900">';
    const second = '<img src="image_markdown/memo/pasted-image-2.png" alt="貼り付け画像" width="900">';
    const payload = () => post.mock.calls.filter(([message]) => message.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)![0].payload;

    preview.setSourcePath(`C:\\work\\notes\\memo.${extension}`);
    const label = await preview.open("markdown", first, null);
    expect(payload().source_path).toBe(`C:\\work\\notes\\memo.${extension}`);
    expect(payload().text).toBe(first);
    expect(resolveAssetPath(payload().source_path, "image_markdown/memo/pasted-image.png"))
      .toBe("C:\\work\\notes\\image_markdown\\memo\\pasted-image.png");

    preview.update(label!, `${first}\n${second}`, null);
    expect(payload().text).toBe(`${first}\n${second}`);
    expect(resolveAssetPath(payload().source_path, "image_markdown/memo/pasted-image-2.png"))
      .toBe("C:\\work\\notes\\image_markdown\\memo\\pasted-image-2.png");

    preview.setSourcePath(`D:\\other\\memo.${extension}`);
    await preview.open("markdown", first, null);
    expect(payload().source_path).toBe(`D:\\other\\memo.${extension}`);
    expect(resolveAssetPath(payload().source_path, "image_markdown/memo/pasted-image.png"))
      .toBe("D:\\other\\image_markdown\\memo\\pasted-image.png");
    host.remove();
  });
  // Given: Git表示の所有tokenと同じパスの古いtokenがある
  // When: 古い世代と正規世代から新規タブ要求を受ける
  // Then: 正規世代のファイル要求だけを親画面へ渡す
  it("Scenario: Git新規タブ要求は表示世代を照合する", async () => {
    const host = document.createElement("div");
    host.append(document.createElement("iframe"));
    document.body.append(host);
    const onGitOpenFile = vi.fn();
    const preview = new InlinePreview(host, { onGitOpenFile });
    preview.setSourcePath("C:/repo/.git");
    await preview.open("git", JSON.stringify({ token: "new", state: null }), null);
    const frame = host.querySelector("iframe")!;
    const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: window.location.origin, data }));
    receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
    const request = { type: INLINE_PREVIEW_MESSAGES.GIT_OPEN_FILE_MESSAGE, path: "C:/repo/.git", commit: "a".repeat(40), file: "note.txt" };
    receive({ ...request, token: "old" });
    expect(onGitOpenFile).not.toHaveBeenCalled();
    receive({ ...request, token: "new" });
    expect(onGitOpenFile).toHaveBeenCalledWith("C:/repo/.git", request.commit, "note.txt");
    receive({ ...request, token: "new", file: "../secret" });
    expect(onGitOpenFile).toHaveBeenCalledTimes(1);
  });
  // Given: 外部HTMLが表示され、消去確認は遅れて届く
  // When: 同じ消去要求を二回行い、その完了を待ってから待機画面を開く
  // Then: 同じ消去待ちを再利用し、古いcloseが新しい待機画面を消さない
  it("Scenario: 外部出力の消去完了を待ってから再開できる", async () => {
    const { host, preview, onAvailabilityChange } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin, data,
    }));
    receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
    const opened = preview.open("html", "", null, "C:\\temp\\old.html");
    const render = post.mock.calls.find(([message]) => message.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)![0];
    receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: render.render_id });
    await opened;
    let finished = false;
    const cleared = preview.clear();
    expect(cleared).toBeInstanceOf(Promise);
    expect(preview.clear()).toBe(cleared);
    const reopening = cleared.then(() => {
      finished = true;
      preview.setPreviewStatus({ message: "変換中…", busy: true });
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    const clear = post.mock.calls.find(([message]) => message.type === INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE)![0];
    receive({ type: INLINE_PREVIEW_MESSAGES.CLEARED_MESSAGE, render_id: clear.render_id });
    await reopening;
    expect(host.hidden).toBe(false);
    expect(onAvailabilityChange).toHaveBeenLastCalledWith(true, expect.any(String));
    expect(post).toHaveBeenLastCalledWith({
      type: INLINE_PREVIEW_MESSAGES.PREVIEW_STATUS_MESSAGE,
      status: { message: "変換中…", busy: true },
    }, window.location.origin);
  });
  // Given: 外部変換を開始したが、出力もビューアの準備通知もまだない
  // When: 本体が変換中の状態を通知し、その後ビューアが準備完了する
  // Then: 出力を偽装せずパネルを開き、状態を準備完了後にも伝える
  it("Scenario: 外部変換の完了前に待機画面を開く", () => {
    const { host, preview, onAvailabilityChange } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    preview.setPreviewStatus({ message: "変換中…", busy: true });
    expect(onAvailabilityChange).toHaveBeenCalledWith(true, expect.any(String));
    expect(host.hidden).toBe(false);
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    expect(post).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.PREVIEW_STATUS_MESSAGE,
      status: { message: "変換中…", busy: true },
    }, window.location.origin);
    expect(post.mock.calls.some(([message]) => message.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)).toBe(false);
  });
  // Given: 生成中のパネルが開いている
  // When: 状態を更新し、生成を取り消して画面を消す
  // Then: 開く通知を重複させず、待機状態とパネルを消す
  it("Scenario: 状態更新でパネルを重複して開かず閉じる時に待機表示を消す", async () => {
    const { host, preview, onAvailabilityChange } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    preview.setPreviewStatus({ message: "実行確認待ち…", busy: true });
    preview.setPreviewStatus({ message: "変換中…", busy: true });
    expect(onAvailabilityChange.mock.calls.filter(([available]) => available)).toHaveLength(1);
    preview.clear();
    await Promise.resolve();
    expect(host.hidden).toBe(true);
    expect(post).toHaveBeenCalledWith({ type: INLINE_PREVIEW_MESSAGES.PREVIEW_STATUS_MESSAGE, status: null }, window.location.origin);
  });
  // Given: 準備済みの動画プレビュー
  // When: 一時退避と閉じる操作を通知する
  // Then: 配置変更では停止通知せず、退避は位置保持、閉じるは位置リセットを通知する
  it.each(["video", "git"] as const)("Scenario: %sの非表示理由をviewerへ伝える", async (format) => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    await preview.open(format, "", null);
    post.mockClear();
    preview.setVisibility(true);
    expect(post).not.toHaveBeenCalled();
    preview.setVisibility(false);
    expect(post).toHaveBeenLastCalledWith({
      type: INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE, visible: false, reset: false,
    }, window.location.origin);
    preview.setVisibility(false, true);
    expect(post).toHaveBeenLastCalledWith({
      type: INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE, visible: false, reset: true,
    }, window.location.origin);
  });
  // Given: 動画を表示中で、切替先の外部プレビュー表示完了を待つ
  // When: 文書切替開始時に動画を停止する
  // Then: 新表示の完了通知より前に旧動画を停止して先頭へ戻す通知が届く
  it("Scenario: 次の外部プレビューの表示待ちでも旧動画を停止する", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin, data,
    }));
    receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
    await preview.open("video", "", null);
    post.mockClear();
    preview.setVisibility(false, true);
    let finished = false;
    const pending = preview.open("html", "", null, "C:\\temp\\output.html").then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(post.mock.calls[0][0]).toEqual({
      type: INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE, visible: false, reset: true,
    });
    const render = post.mock.calls.find(([message]) => message.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)![0];
    receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: render.render_id });
    await pending;
    expect(finished).toBe(true);
  });
  // Given: 外部プレビュー更新の通知先がある
  // When: 正規frameと別frameが更新操作を通知する
  // Then: 正規frameだけが既存の更新経路へ届く
  it("Scenario: 外部プレビューの更新操作を親へ通知する", () => {
    const host = document.createElement("div");
    host.appendChild(document.createElement("iframe"));
    document.body.appendChild(host);
    const onRefresh = vi.fn();
    new InlinePreview(host, { onRefresh });
    const data = { type: INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE };
    window.dispatchEvent(new MessageEvent("message", { source: window, origin: window.location.origin, data }));
    expect(onRefresh).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent("message", {
      source: host.querySelector("iframe")!.contentWindow, origin: window.location.origin, data,
    }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });
  // Given: iframeの準備が終わる前にキーボードで開く
  // When: 閉じるボタンへのfocusを要求し、ready通知を受ける
  // Then: ready前は送らず、ready後に同一originへ1回だけfocus通知する
  it("Scenario: iframe準備後に閉じるボタンへフォーカスする", () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    preview.focusCloseButton();
    expect(post).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    const focusCalls = post.mock.calls.filter(([message]) => message.type === INLINE_PREVIEW_MESSAGES.FOCUS_CLOSE_MESSAGE);
    expect(focusCalls).toEqual([[{ type: INLINE_PREVIEW_MESSAGES.FOCUS_CLOSE_MESSAGE }, window.location.origin]]);
  });
  // Given: プレビューiframeと、閉じる通知の受け口がある
  // When: 正規frameが閉じる操作を通知し、別frameも同じ通知を送る
  // Then: 正規frameからの通知だけ既存の閉じる経路へ渡す
  it("Scenario: ツールバーの閉じる操作を親へ通知する", () => {
    const host = document.createElement("div");
    host.appendChild(document.createElement("iframe"));
    document.body.appendChild(host);
    const onClose = vi.fn();
    new InlinePreview(host, { onClose });
    const frame = host.querySelector("iframe")!;
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.CLOSE_MESSAGE, return_focus: true },
    }));
    expect(onClose).toHaveBeenCalledExactlyOnceWith(true);
    window.dispatchEvent(new MessageEvent("message", {
      source: window, origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.CLOSE_MESSAGE, return_focus: true },
    }));
    expect(onClose).toHaveBeenCalledOnce();
  });
  // Feature: インラインプレビューのネイティブ検索抑止
  // Scenario: プレビューiframeのフォーカスをネイティブ境界へ通知する
  // Given: インラインプレビューのiframe
  // When: iframeへフォーカスしてから外す
  // Then: WebView2の検索抑止状態が追随する
  it("Scenario: inline preview focus controls native search suppression", () => {
    const { host } = mount();
    const frame = host.querySelector("iframe")!;

    frame.dispatchEvent(new Event("focus"));
    frame.dispatchEvent(new Event("blur"));

    expect(setInlinePreviewFocusMock).toHaveBeenNthCalledWith(1, true);
    expect(setInlinePreviewFocusMock).toHaveBeenNthCalledWith(2, false);
  });

  // Given: 右側プレビューが空のホスト
  // When: Markdownビューを開いてからCSVビューへ切り替え、古いビューを閉じる
  // Then: 新しいビューは表示されたままで、古い終了通知が新しいビューを隠さない
  it("Scenario: keeps only the latest preview active", async () => {
    const { host, preview, onAvailabilityChange } = mount();

    const first = await preview.open("markdown", "# first", null);
    const second = await preview.open("csv", "a,b", null);
    await preview.close(first!);

    expect(host.hidden).toBe(false);
    expect(onAvailabilityChange).toHaveBeenLastCalledWith(true, second);

    await preview.close(second!);
    expect(host.hidden).toBe(true);
    expect(onAvailabilityChange).toHaveBeenLastCalledWith(false, second);
  });

  // Feature: 外部プレビューの取消と生成物寿命
  // Scenario: rollbackを確認できない間は候補出力を参照中として保持する
  // Given: 旧HTMLが表示され、新しいHTMLへの置換が保留されている
  // When: 旧表示へのrollbackが失敗し、後のretryでは成功する
  // Then: 失敗時は候補をcleanupせず、成功確認後にだけ解放する
  it("Scenario: preserves a pending output when rollback fails and releases it after a confirmed retry", async () => {
    const host = document.createElement("div");
    const frame = document.createElement("iframe");
    host.appendChild(frame);
    document.body.appendChild(host);
    const cleanedPaths: string[] = [];
    const outputLifecycle = createExternalPreviewOutputLifecycle((path) => cleanedPaths.push(path));
    const oldPath = "C:\\Temp\\WasabiPad\\rollback\\old.html";
    const pendingPath = "C:\\Temp\\WasabiPad\\rollback\\pending.html";
    let preview!: InlinePreview;
    preview = new InlinePreview(host, {
      onExternalOutputReleased: (path) => outputLifecycle.discardGeneratedOutput(
        path,
        preview.mayReferenceExternalOutputPath(path),
      ),
    });
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    const lastPayload = () => postMessage.mock.calls
      .map(([message]) => message as { type?: string; render_id?: string; payload?: { external_output_path: string | null } })
      .filter((message) => message.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)
      .at(-1);
    const notify = (type: string, renderId: string) => window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type, render_id: renderId },
    }));
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    const oldOpening = preview.open("html", "old", null, oldPath);
    await vi.waitFor(() => expect(lastPayload()?.render_id).toEqual(expect.any(String)));
    notify(INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, lastPayload()!.render_id!);
    expect(await oldOpening).not.toBeNull();
    outputLifecycle.replaceDisplayedOutput(oldPath);

    const pendingOpening = preview.open("html", "new", null, pendingPath);
    await vi.waitFor(() => expect(lastPayload()?.payload?.external_output_path).toBe(pendingPath));
    const cancellation = preview.cancelPendingExternalOpen();
    const rollbackRenderId = lastPayload()!.render_id!;
    notify(INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE, rollbackRenderId);

    await expect(cancellation).rejects.toThrow("rollback");
    expect(await pendingOpening).toBeNull();
    expect(preview.mayReferenceExternalOutputPath(pendingPath)).toBe(true);
    outputLifecycle.discardGeneratedOutput(pendingPath, preview.mayReferenceExternalOutputPath(pendingPath));
    expect(outputLifecycle.displayedOutputPath()).toBe(oldPath);
    expect(cleanedPaths).toEqual([]);

    const retry = preview.cancelPendingExternalOpen();
    const retryRenderId = lastPayload()!.render_id!;
    notify(INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, retryRenderId);
    await retry;

    expect(preview.mayReferenceExternalOutputPath(oldPath)).toBe(true);
    expect(preview.mayReferenceExternalOutputPath(pendingPath)).toBe(false);
    expect(cleanedPaths).toEqual([pendingPath]);
  });

  // Given: 現在のプレビューが開いている
  // When: 古いラベルで更新してから現在のラベルで更新する
  // Then: 古い更新は拒否し、現在の更新だけを受け付ける
  it("Scenario: rejects updates for a closed preview", async () => {
    const { preview } = mount();
    const label = await preview.open("markdown", "# memo", null);

    expect(await preview.update("old-preview", "old", null)).toBe(false);
    expect(await preview.update(label!, "new", null)).toBe(true);
  });

  // Given: 右側プレビューが表示形式の選択を持つ
  // When: CSVを選択した通知を親へ送る
  // Then: 親側の形式切替処理へCSVが渡る
  it("Scenario: forwards the selected preview format", () => {
    const onFormatChange = vi.fn();
    const { host } = mount(onFormatChange);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.FORMAT_CHANGE_MESSAGE, format: "csv" },
    }));

    expect(onFormatChange).toHaveBeenCalledWith("csv");
  });

  // Given: 右側プレビューが表示形式の選択を持つ
  // When: 未登録の形式（unknown）を選択した通知を親へ送る
  // Then: 親側の形式切替処理を呼ばない
  it("Scenario: ignores an unregistered preview format", () => {
    const onFormatChange = vi.fn();
    const { host } = mount(onFormatChange);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.FORMAT_CHANGE_MESSAGE, format: "unknown" },
    }));

    expect(onFormatChange).not.toHaveBeenCalled();
  });

  // Given: 同じiframeのsourceでもoriginが異なる通知
  // When: CSV形式切替を通知する
  // Then: 親の形式切替ポートへ渡さない
  it("Scenario: ignores preview messages from another origin", () => {
    const onFormatChange = vi.fn();
    const { host } = mount(onFormatChange);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: "https://untrusted.example",
      data: { type: INLINE_PREVIEW_MESSAGES.FORMAT_CHANGE_MESSAGE, format: "csv" },
    }));

    expect(onFormatChange).not.toHaveBeenCalled();
  });

  // Given: エディタがプレビューのフォントファミリーを設定する前にビューを開いている
  // When: iframeの準備完了通知を受け取る
  // Then: 保留していたフォントファミリーをプレビューへ送る
  it("Scenario: sends a queued font family after the iframe is ready", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    await preview.open("markdown", "# memo", null);
    preview.setFontFamily("Meiryo, sans-serif");

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: expect.objectContaining({ fontFamily: "Meiryo, sans-serif" }),
    }, window.location.origin);
  });

  // Given: エディタがMarkdown通常改行設定を変更している
  // When: iframeの準備完了通知を受け取る
  // Then: 保留していた設定をプレビューへ送る
  it("Scenario: sends a queued Markdown soft-break setting after the iframe is ready", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    await preview.open("markdown", "first\nsecond", null);
    preview.setMarkdownSoftBreaks(false);

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: expect.objectContaining({ markdownSoftBreaks: false }),
    }, window.location.origin);
  });

  // Given: iframeの準備完了後にMarkdownプレビューを表示している
  // When: Markdown通常改行設定を変更する
  // Then: 設定変更を待たせずプレビューへ送る
  it("Scenario: sends a Markdown soft-break setting change immediately", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    await preview.open("markdown", "first\nsecond", null);
    postMessage.mockClear();

    preview.setMarkdownSoftBreaks(false);

    expect(postMessage).toHaveBeenLastCalledWith({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: { markdownSoftBreaks: false },
    }, window.location.origin);
  });

  // Given: エディタがMarkdown行間設定を変更している
  // When: iframeの準備完了通知を受け取る
  // Then: 保留していた行間設定をプレビューへ送る
  it("Scenario: sends a queued Markdown line-height setting after the iframe is ready", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    await preview.open("markdown", "first\nsecond", null);
    preview.setMarkdownLineHeight(1.8);

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: expect.objectContaining({ markdownLineHeight: 1.8 }),
    }, window.location.origin);
  });

  // Given: エディタがMarkdown見出し下線設定を変更している
  // When: iframeの準備完了通知を受け取る
  // Then: 保留していた見出し下線設定をプレビューへ送る
  it("Scenario: sends a queued Markdown heading underline setting after the iframe is ready", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    await preview.open("markdown", "# heading", null);
    preview.setMarkdownHeadingUnderlines(true);

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: expect.objectContaining({ markdownHeadingUnderlines: true }),
    }, window.location.origin);
  });

  // Given: アーカイブ内Markdownの本文と、画像解決に必要なアーカイブ情報を設定している
  // When: プレビューを開いてiframeの準備完了通知を受け取る
  // Then: アーカイブパスとエントリ名をビューへ渡す
  it("Scenario: forwards archive context with the preview payload", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    preview.setSourcePath("C:\\work\\data.zip", "C:\\work\\data.zip", "docs/readme.md");
    await preview.open("markdown", "![shot](image.png)", null);

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE,
      payload: expect.objectContaining({
        archive_path: "C:\\work\\data.zip",
        archive_entry: "docs/readme.md",
      }),
    }), window.location.origin);
  });

  // Feature: 指定形式の画像プレビュー
  // Scenario: 実パスと有効拡張子を別々にビューへ渡す
  // Given: 実ファイル`photo.bin`をsvgとして表示している
  // When: インラインプレビューを開いて準備完了通知を受け取る
  // Then: 読込用の実パスを変えず、有効拡張子svgもペイロードへ含める
  it("Scenario: forwards the effective extension without changing the real path", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    preview.setSourcePath("C:\\work\\photo.bin", null, null, "svg");
    await preview.open("image", "<svg></svg>", null);

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE,
      payload: expect.objectContaining({
        source_path: "C:\\work\\photo.bin",
        effective_extension: "svg",
      }),
    }), window.location.origin);
  });

  // Feature: プレビュー本文の初回描画
  // Scenario: ビューア準備後に付随設定を本文より先に同期する
  // Given: ビューアiframeが準備完了している
  // When: 各形式の文書をプレビューへ開く
  // Then: 区切り設定の同期が本文payloadより先に送られ、本文描画を中断しない
  it.each(["markdown", "html", "csv", "image", "pdf", "sqlite", "office"] as ViewerFormat[])(
    "Scenario: %s本文の初回描画を付随設定が中断しない",
    async (format) => {
      const { host, preview } = mount();
      const frame = host.querySelector("iframe")!;
      const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");

      window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow,
        origin: window.location.origin,
        data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
      }));
      await preview.open(format, "preview body", null);

      const types = postMessage.mock.calls.map(([message]) => (message as { type: string }).type);
      const delimiterIndex = types.indexOf(INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE);
      const payloadIndex = types.indexOf(INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE);
      expect(delimiterIndex).toBeGreaterThanOrEqual(0);
      expect(payloadIndex).toBeGreaterThanOrEqual(0);
      expect(delimiterIndex).toBeLessThan(payloadIndex);
    },
  );

  // Given: インラインプレビューがフォント変更を通知する
  // When: フォントファミリー変更メッセージを受け取る
  // Then: 親の共通設定更新ポートへ値を渡す
  it("Scenario: forwards a preview font family change to the parent", () => {
    const onFontFamilyChange = vi.fn();
    const { host } = mount(undefined, onFontFamilyChange);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.FONT_CHANGE_MESSAGE, family: "Meiryo, sans-serif" },
    }));

    expect(onFontFamilyChange).toHaveBeenCalledWith("Meiryo, sans-serif");
  });

  // Given: 右側プレビューのタイトルバーに全画面ボタンがある
  // When: 全画面切替通知を受け取る
  // Then: 親の全画面切替ポートへ渡す
  it("Scenario: forwards a preview fullscreen change", () => {
    const onFullscreenChange = vi.fn();
    const { host } = mount(undefined, undefined, undefined, onFullscreenChange);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_CHANGE_MESSAGE },
    }));

    expect(onFullscreenChange).toHaveBeenCalledOnce();
  });

  // Given: プレビュー内でテキスト選択位置が通知される
  // When: 正しい形式の選択位置を受け取る
  // Then: エディタ同期用ポートへそのまま渡す
  it("Scenario: forwards a preview selection change", () => {
    const onSelectionChange = vi.fn();
    const { host } = mount(undefined, undefined, undefined, undefined, onSelectionChange);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: {
        type: INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE,
        selection: { start: { line: 2, col: 3 }, end: { line: 2, col: 5 } },
      },
    }));

    expect(onSelectionChange).toHaveBeenCalledWith({
      start: { line: 2, col: 3 },
      end: { line: 2, col: 5 },
    });
  });

  // Feature: Markdownリンクの新規タブ通知
  // Scenario: MarkdownビューからCtrl+クリックされたローカルリンクを親へ渡す
  // Given: インラインプレビューのMarkdownリンク通知ポート
  // When: iframeからMarkdownリンクメッセージを受け取る
  // Then: hrefと新規タブ指定を親ポートへ渡す
  it("Scenario: forwards a Markdown link new-tab request", () => {
    const onMarkdownLink = vi.fn();
    const { host } = mount(undefined, undefined, undefined, undefined, undefined, onMarkdownLink);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: {
        type: INLINE_PREVIEW_MESSAGES.MARKDOWN_LINK_MESSAGE,
        href: "../manual.md#install",
        newTab: true,
      },
    }));

    expect(onMarkdownLink).toHaveBeenCalledWith("../manual.md#install", true);
  });

  // Given: Markdownプレビューが開いている
  // When: 親がfragment移動を要求する
  // Then: iframeへfragment移動メッセージを送る
  it("Scenario: Markdown fragment移動をプレビューへ送る", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    await preview.open("markdown", "# install", null);
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    preview.setMarkdownFragment("install");

    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.MARKDOWN_FRAGMENT_MESSAGE,
      fragment: "install",
    }, window.location.origin);
  });

  // Given: 次に開くMarkdownビューへfragment移動を予約する
  // When: 新しいプレビューを開く
  // Then: 新しいpayloadに対してfragment移動を通知する
  it("Scenario: 新しいMarkdownプレビューへfragment移動を予約する", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    preview.setMarkdownFragment("install");
    await preview.open("markdown", "# install", null);
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.MARKDOWN_FRAGMENT_MESSAGE,
      fragment: "install",
    }, window.location.origin);
  });

  // Given: インラインプレビューの文字サイズを変更する
  // When: iframeの準備完了通知を受け取る
  // Then: 保留していた文字サイズをプレビューへ送る
  it("Scenario: sends a queued preview font size after the iframe is ready", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    await preview.open("markdown", "# memo", null);
    preview.setFontSize(20);

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: expect.objectContaining({ fontSize: 20 }),
    }, window.location.origin);
  });

  // Given: iframeから負の行番号を含む選択通知が届く
  // When: selection-changeメッセージを処理する
  // Then: 不正な座標はエディタ同期ポートへ渡さない
  it("Scenario: ignores invalid preview selections", () => {
    const onSelectionChange = vi.fn();
    const { host } = mount(undefined, undefined, undefined, undefined, onSelectionChange);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: {
        type: INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE,
        selection: { start: { line: -1, col: 0 }, end: { line: 0, col: 1 } },
      },
    }));

    expect(onSelectionChange).not.toHaveBeenCalled();
  });

  // Given: iframeが準備完了している
  // When: 親から全画面状態を設定する
  // Then: タイトルバーへ全画面状態を送る
  it("Scenario: sends the preview fullscreen state to the viewer", () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    preview.setFullscreen(true);

    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE,
      fullscreen: true,
    }, window.location.origin);
  });

  // Given: SQLiteプレビューの内容がiframeへ表示されている
  // When: 親画面で全画面状態だけを切り替える
  // Then: SQLite payloadを再送せず、既存ビューアの状態を維持する
  it("Scenario: fullscreen change does not resend the preview payload", async () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    await preview.open("sqlite", "", null);
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    postMessage.mockClear();

    preview.setFullscreen(true);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({
      type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE,
      fullscreen: true,
    }, window.location.origin);
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE }),
      window.location.origin,
    );
  });

  // Given: iframeが準備完了していて、全画面状態がすでに同期済み
  // When: 同じ全画面状態をもう一度設定する
  // Then: 内容の再送信を発生させない
  it("Scenario: ignores an unchanged preview fullscreen state", () => {
    const { host, preview } = mount();
    const frame = host.querySelector("iframe")!;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));
    postMessage.mockClear();
    preview.setFullscreen(false);

    expect(postMessage).not.toHaveBeenCalled();
  });

  // Given: 親への形式切替ポートが例外を投げる
  // When: iframeから形式切替通知を受け取る
  // Then: messageイベントから例外を漏らさずエラーポートへ通知する
  it("Scenario: reports preview message callback failures", async () => {
    const onError = vi.fn();
    const onFormatChange = vi.fn(() => { throw new Error("format failed"); });
    const { host } = mount(onFormatChange, undefined, onError);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.FORMAT_CHANGE_MESSAGE, format: "csv" },
    }));

    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
  });

  // Given: 親の選択位置同期ポートが例外を投げる
  // When: iframeから正しい選択通知を受け取る
  // Then: messageイベントから例外を漏らさずエラーポートへ通知する
  it("Scenario: reports preview selection callback failures", async () => {
    const onError = vi.fn();
    const onSelectionChange = vi.fn(() => { throw new Error("selection failed"); });
    const { host } = mount(undefined, undefined, onError, undefined, onSelectionChange);
    const frame = host.querySelector("iframe")!;

    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: {
        type: INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE,
        selection: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
      },
    }));

    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
  });

  // Feature: プレビューエラー通知の境界
  // Scenario: エラー通知ポート自身がrejectする
  // Given: 形式変更ポートとエラー通知ポートがともに失敗する
  // When: iframeから形式切替通知を受け取る
  // Then: 二次エラーをconsoleへ出し、未処理rejectを発生させない
  it("Scenario: エラー通知ポートの失敗も吸収する", async () => {
    const onError = vi.fn(async () => { throw new Error("report failed"); });
    const onFormatChange = vi.fn(() => { throw new Error("format failed"); });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { host } = mount(onFormatChange, undefined, onError);
      const frame = host.querySelector("iframe")!;

      window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow,
        origin: window.location.origin,
        data: { type: INLINE_PREVIEW_MESSAGES.FORMAT_CHANGE_MESSAGE, format: "csv" },
      }));

      await vi.waitFor(() => expect(consoleError).toHaveBeenCalledWith(
        "プレビュー通知のエラー表示に失敗しました",
        expect.any(Error),
      ));
    } finally {
      consoleError.mockRestore();
    }
  });
});

// Feature: 本体は表示世代に対応する入力元だけへ移動する
it("Scenario: external source requests are bound to the committed render and output", async () => {
  // Given: 同じ外部ファイルを表示する二つの世代
  const { host, preview } = mount();
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: window.location.origin, data }));
  receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
  const navigate = vi.fn(async () => null);
  preview.setExternalSourceNavigator("C:\\work\\score.html", navigate);
  const opening = preview.open("html", "source", null, "C:\\work\\score.html");
  const message = post.mock.calls.filter(([m]) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)![0];
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: message.render_id });
  const label = await opening;
  const request = { type: "wasabipad-external-source-navigation", render_id: message.render_id, request_id: 1, offset: 2, source_hash: "a".repeat(64) };
  // When: 古い世代と有効な世代から要求し、閉じた後にも要求
  receive({ ...request, render_id: "old" });
  receive(request);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(post.mock.calls.some(([m]) => m.type === "wasabipad-external-source-navigation-result" && m.reason === null)).toBe(true);
  await preview.close(label!, true);
  receive(request);
  await new Promise(resolve => setTimeout(resolve, 0));
  // Then: 表示中の入力元の要求一回だけを受理
  expect(navigate).toHaveBeenCalledTimes(1);
  host.remove();
});

// Feature: 音符からの位置移動で演奏中の外部HTMLを再読込しない
it("Scenario: selection and editor text updates preserve the external output iframe", async () => {
  // Given: 確定済みの外部HTML表示
  const { host, preview } = mount();
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: window.location.origin, data }));
  receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
  const opening = preview.open("html", "saved", null, "C:\\work\\score.html");
  const render = post.mock.calls.filter(([m]) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)![0];
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: render.render_id });
  const label = await opening;
  post.mockClear();
  // When: 音符クリックで選択が更新され、さらに本文が編集される
  await preview.update(label!, "saved", { start: {line:0,col:1}, end:{line:0,col:1} });
  await preview.update(label!, "edited", null);
  // Then: 表示中の外部HTMLを再生成・再読込せず、演奏を維持
  expect(post.mock.calls.filter(([m]) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)).toEqual([]);
  await preview.close(label!, true); host.remove();
});

// Feature: 更新失敗後も有効な旧表示から移動できる
it.each(["open", "resend", "overlap", "mixed"])("Scenario: failed external %s retains the committed source navigation", async action => {
  // Given: 有効な旧表示とその入力元
  const {host,preview}=mount(); const frame=host.querySelector('iframe')!;
  const post=vi.spyOn(frame.contentWindow!,'postMessage');
  const receive=(data:unknown)=>window.dispatchEvent(new MessageEvent('message',{source:frame.contentWindow,origin:window.location.origin,data}));
  const render=()=>post.mock.calls.filter(([m])=>m.type===INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)![0].render_id;
  receive({type:INLINE_PREVIEW_MESSAGES.READY_MESSAGE});
  const navigate=vi.fn(async()=>null); preview.setExternalSourceNavigator('C:\\work\\old.html',navigate);
  const opening=preview.open('html','source',null,'C:\\work\\old.html'); const oldId=render();
  receive({type:INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE,render_id:oldId}); const label=await opening;
  // When: 新しい表示への置換に失敗後、旧表示から要求
  let displayedId = oldId;
  if (action === 'open') {
    const replacement=preview.open('html','source',null,'C:\\work\\new.html');
    receive({type:INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,render_id:render()}); expect(await replacement).toBeNull();
  } else if (action === 'resend') {
    preview.resend(); receive({type:INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,render_id:render()});
  } else if (action === 'mixed') {
    preview.resend(); displayedId = render();
    const replacement=preview.open('html','source',null,'C:\\work\\new.html'); const failedId=render();
    receive({type:INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE,render_id:displayedId});
    receive({type:INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,render_id:failedId});
    expect(await replacement).toBeNull();
  } else {
    preview.resend(); displayedId = render();
    preview.resend(); const failedId = render();
    receive({type:INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE,render_id:displayedId});
    receive({type:INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,render_id:failedId});
  }
  receive({type:'wasabipad-external-source-navigation',render_id:displayedId,request_id:1,source_hash:'a'.repeat(64),offset:1});
  await new Promise(resolve=>setTimeout(resolve,0));
  // Then: 本文無変更の旧表示の要求を有効として扱う
  expect(navigate).toHaveBeenCalledTimes(1);
  await preview.close(label!,true);host.remove();
});


// Feature: 外部表示設定は表示世代と保存完了に結び付く
it("Scenario: committed external render alone saves preferences and receives the persisted result", async () => {
  // Given: 保存処理の完了を待てる外部プレビュー
  const host = document.createElement("div");
  host.append(document.createElement("iframe")); document.body.append(host);
  let finishSave!: (value: boolean) => void;
  const onExternalPreference = vi.fn((_key: string, _value: boolean | undefined, _current: () => boolean) => new Promise<boolean>(resolve => { finishSave = resolve; }));
  const preview = new InlinePreview(host, { onExternalPreference });
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const receive = (data: unknown, source: MessageEventSource | null = frame.contentWindow, origin = window.location.origin) =>
    window.dispatchEvent(new MessageEvent("message", { source, origin, data }));
  receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
  const opening = preview.open("html", "source", null, "C:/work/score.html");
  const renderId = post.mock.calls.filter(([m]) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)![0].render_id;
  const request = { type: "wasabipad-external-preference-request", render_id: renderId,
    request_id: 0, key: "wasabipad.music-preview.chord-keyboard-diagrams", value: true };
  receive(request);
  expect(onExternalPreference).not.toHaveBeenCalled();
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: renderId });
  const label = await opening;
  expect(post.mock.calls.some(([m]) => m.type === "wasabipad-external-preference-ready" && m.render_id === renderId)).toBe(true);
  const results = () => post.mock.calls.filter(([m]) => m.type === "wasabipad-external-preference-result").map(([m]) => m);
  // When: 不正な送信元や古い世代を経由してから、有効な設定要求を送る
  receive(request, window);
  receive(request, frame.contentWindow, "https://foreign.invalid");
  receive({ ...request, render_id: "old" });
  receive(request);
  await vi.waitFor(() => expect(onExternalPreference).toHaveBeenCalledOnce());
  expect(results()).toEqual([]);
  const current = onExternalPreference.mock.calls[0][2];
  expect(current()).toBe(true);
  finishSave(true);
  // Then: 保存完了後だけ結果を返し、保存失敗と閉じた後の要求も区別する
  await vi.waitFor(() => expect(results()).toEqual([{ type: "wasabipad-external-preference-result",
    render_id: renderId, request_id: 0, key: request.key, value: true, reason: null }]));
  onExternalPreference.mockRejectedValueOnce(new Error("save failed"));
  receive({ ...request, request_id: 1, value: false });
  await vi.waitFor(() => expect(results().at(-1)).toMatchObject({ request_id: 1, value: null, reason: expect.any(String) }));
  await preview.close(label!, true);
  expect(current()).toBe(false);
  receive({ ...request, request_id: 2 });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(onExternalPreference).toHaveBeenCalledTimes(2);
  host.remove();
});

it("Scenario: replacing an external output suppresses an old pending preference response", async () => {
  // Given: 旧出力からの読み込み要求がまだ完了していない
  const host = document.createElement("div");
  host.append(document.createElement("iframe")); document.body.append(host);
  let finishRead!: (value: boolean | null) => void;
  const onExternalPreference = vi.fn((_key: string, _value: boolean | undefined, _current: () => boolean) => new Promise<boolean | null>(resolve => { finishRead = resolve; }));
  const preview = new InlinePreview(host, { onExternalPreference });
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow, origin: window.location.origin, data }));
  const render = () => post.mock.calls.filter(([m]) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)![0].render_id;
  receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
  const first = preview.open("html", "first", null, "C:/work/first.html");
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: render() });
  await first;
  receive({ type: "wasabipad-external-preference-request", render_id: render(), request_id: 1, key: "display.option" });
  await vi.waitFor(() => expect(onExternalPreference).toHaveBeenCalledOnce());
  expect(onExternalPreference.mock.calls[0][1]).toBeUndefined();
  // When: 別出力への置換が確定してから旧要求が完了する
  const second = preview.open("html", "second", null, "C:/work/second.html");
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: render() });
  const label = await second;
  finishRead(null);
  await new Promise(resolve => setTimeout(resolve, 0));
  // Then: 新しい表示へ旧要求の結果を返さない
  expect(post.mock.calls.filter(([m]) => m.type === "wasabipad-external-preference-result")).toEqual([]);
  await preview.close(label!, true); host.remove();
});

// Feature: インラインプレビューの保存操作と昇格
// Scenario: 層1表示中のみ保存通知を中継し、保存後はリロードせず参照とナビゲータを切り替える
// Given: 一時生成物を表示し setExternalSourceNavigator 登録済みの InlinePreview
// When: 保存通知送信 → promoteSavedExternalOutputPath → 保存済み状態で保存通知送信を行う
// Then: 層1の非ビジー/非エラー時のみ onSaveExternalPreview が呼ばれ、昇格後は PAYLOAD_MESSAGE を再送せず保存済み状態では無視される
it("Scenario: forwards save requests only for temporary outputs and promotes path without reloading", async () => {
  const host = document.createElement("div");
  host.append(document.createElement("iframe"));
  document.body.append(host);
  const onSaveExternalPreview = vi.fn();
  const navigate = vi.fn(async () => null);
  const preview = new InlinePreview(host, { onSaveExternalPreview });
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data,
  }));
  const payloadCount = () => post.mock.calls.filter(([m]) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).length;
  const latestRenderId = () => post.mock.calls
    .filter(([m]) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)
    .at(-1)![0].render_id;

  receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
  const tempPath = "C:/Temp/job-1/index.html";
  const savedPath = "C:/Docs/song.abc.wasabi-preview/index.html";
  preview.setExternalSourceNavigator(tempPath, navigate);
  const opening = preview.open("html", "preview", null, tempPath);
  const renderId = latestRenderId();
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: renderId });
  const label = await opening;

  // 層1状態では保存通知が中継される
  preview.setExternalSaveState("temporary", false);
  receive({ type: INLINE_PREVIEW_MESSAGES.SAVE_EXTERNAL_PREVIEW_MESSAGE });
  expect(onSaveExternalPreview).toHaveBeenCalledTimes(1);

  // 保存昇格後は PAYLOAD_MESSAGE を再送せず、新パスでナビゲータが使える
  const beforePromotePayloads = payloadCount();
  preview.promoteSavedExternalOutputPath(tempPath, savedPath);
  expect(payloadCount()).toBe(beforePromotePayloads);
  expect(preview.mayReferenceExternalOutputPath(savedPath)).toBe(true);

  receive({
    type: "wasabipad-external-source-navigation",
    render_id: renderId,
    request_id: 1,
    source_hash: "a".repeat(64),
    offset: 0,
    end_offset: 3,
  });
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());

  // 保存済み状態では保存通知は無視される
  receive({ type: INLINE_PREVIEW_MESSAGES.SAVE_EXTERNAL_PREVIEW_MESSAGE });
  expect(onSaveExternalPreview).toHaveBeenCalledTimes(1);

  await preview.close(label!, true);
  host.remove();
});

// Feature: インラインプレビューのプレビューキャッシュ保存先同期
// Scenario: setPreviewCacheDirectory が READY 後および変更時に iframe へ通知される
// Given: READY_MESSAGE 受信済みの InlinePreview
// When: setPreviewCacheDirectory("D:\\cache-new") に続けて setPreviewCacheDirectory(null) を呼ぶ
// Then: PREVIEW_CACHE_DIRECTORY_MESSAGE が新パスと null で postMessage される
it("Scenario: syncs previewCacheDirectory changes to the inline viewer iframe", () => {
  const host = document.createElement("div");
  host.append(document.createElement("iframe"));
  document.body.append(host);
  const preview = new InlinePreview(host);
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
  }));

  preview.setPreviewCacheDirectory("D:\\cache-new");
  preview.setPreviewCacheDirectory(null);

  const cacheMessages = post.mock.calls
    .map(([message]) => message)
    .filter((message) => message.type === INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE
      && "previewCacheDirectory" in message.settings);
  expect(cacheMessages).toEqual([
    { type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE, settings: { previewCacheDirectory: "D:\\cache-new" } },
    { type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE, settings: { previewCacheDirectory: null } },
  ]);
  host.remove();
});

// Feature: インラインプレビューの表示切替整合
// Scenario: 外部プレビュー保留中に通常プレビューを開くと古い外部要求を破棄する
// Given: 外部 HTML を open() して DISPLAY_COMMITTED_MESSAGE 未到着の保留状態である
// When: 通常 Markdown を開き、その後古い外部 render_id の DISPLAY_COMMITTED_MESSAGE を受信する
// Then: 古い外部 open() は null で解決・解放され、通常プレビューが送信・維持される
it("Scenario: supersedes pending external open when switching to a standard preview", async () => {
  const host = document.createElement("div");
  host.append(document.createElement("iframe"));
  document.body.append(host);
  const onExternalOutputReleased = vi.fn();
  const preview = new InlinePreview(host, { onExternalOutputReleased });
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data,
  }));
  receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });

  const pendingPath = "C:\\temp\\pending.html";
  const pendingOpen = preview.open("html", "ext", null, pendingPath);
  const externalRenderId = post.mock.calls
    .map(([m]) => m)
    .filter((m) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)
    .at(-1)!.render_id;

  const standardLabel = await preview.open("markdown", "# fresh", null, null);
  expect(await pendingOpen).toBeNull();
  expect(onExternalOutputReleased).toHaveBeenCalledWith(pendingPath);

  const latestPayload = post.mock.calls
    .map(([m]) => m)
    .filter((m) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)
    .at(-1)!;
  expect(latestPayload.payload.format).toBe("markdown");
  expect(latestPayload.payload.text).toBe("# fresh");

  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: externalRenderId });
  expect(await preview.update(standardLabel!, "# updated", null)).toBe(true);

  await preview.close(standardLabel!, true);
  host.remove();
});

// Feature: インラインプレビューの消去・取消タイムアウト
// Scenario: contentWindow が null でも clear と cancelPendingExternalOpen がハングしない
// Given: 外部プレビュー表示中または保留中の InlinePreview で contentWindow が null になる
// When: clear() および cancelPendingExternalOpen() を呼ぶ
// Then: 即時解決して host.hidden が true になり後続の clear() も詰まらない
it("Scenario: resolves clear and cancelPendingExternalOpen immediately when contentWindow is null", async () => {
  const host = document.createElement("div");
  host.append(document.createElement("iframe"));
  document.body.append(host);
  const preview = new InlinePreview(host);
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data,
  }));
  receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });

  const opening = preview.open("html", "committed", null, "C:\\temp\\committed.html");
  const renderId = post.mock.calls.map(([m]) => m).filter((m) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)!.render_id;
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: renderId });
  await opening;

  const pending = preview.open("html", "ext", null, "C:\\temp\\pending.html");
  Object.defineProperty(frame, "contentWindow", { value: null, configurable: true });
  await preview.cancelPendingExternalOpen(true);
  expect(await pending).toBeNull();

  await preview.clear();
  await preview.clear();
  expect(host.hidden).toBe(true);
  host.remove();
});

// Feature: インラインプレビューの消去・取消タイムアウト
// Scenario: iframe から CLEARED_MESSAGE が返らなくてもタイムアウト後に clear が完了する
// Given: ackTimeoutMs=200 で外部 HTML を確定表示している InlinePreview
// When: clear() を呼び応答なしで 200ms 進める
// Then: タイムアウトで clear() が完了し host.hidden === true になり後続の遅延 CLEARED_MESSAGE も安全に無視される
it("Scenario: completes clear after ack timeout when viewer never replies with CLEARED_MESSAGE", async () => {
  vi.useFakeTimers();
  try {
    const host = document.createElement("div");
    host.append(document.createElement("iframe"));
    document.body.append(host);
    const preview = new InlinePreview(host, { ackTimeoutMs: 200 });
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data,
    }));
    receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });

    const opening = preview.open("html", "ext", null, "C:\\temp\\ext.html");
    const renderId = post.mock.calls.map(([m]) => m).filter((m) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)!.render_id;
    receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: renderId });
    await opening;

    let cleared = false;
    const clearing = preview.clear().then(() => { cleared = true; });
    const clearRenderId = post.mock.calls.map(([m]) => m).filter((m) => m.type === INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE).at(-1)!.render_id;
    await Promise.resolve();
    expect(cleared).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    await clearing;
    expect(cleared).toBe(true);
    expect(host.hidden).toBe(true);

    receive({ type: INLINE_PREVIEW_MESSAGES.CLEARED_MESSAGE, render_id: clearRenderId });
    host.remove();
  } finally {
    vi.useRealTimers();
  }
});

// Feature: インラインプレビューの消去・取消タイムアウト
// Scenario: ロールバック復元応答が欠落してもタイムアウトで reject し強制 clear で解放できる
// Given: ackTimeoutMs=200 で旧外部 HTML を確定表示し新外部 HTML が保留中の InlinePreview
// When: cancelPendingExternalOpen(true) を呼び応答なしで 200ms 進め、その後 clear() を実行する
// Then: 復元待ちはタイムアウト reject しつつ pending を保持し、後続 clear() のタイムアウトで解放・閉鎖できる
it("Scenario: rejects rollback restore on timeout while preserving path until forced clear completes", async () => {
  vi.useFakeTimers();
  try {
    const host = document.createElement("div");
    host.append(document.createElement("iframe"));
    document.body.append(host);
    const onExternalOutputReleased = vi.fn();
    const preview = new InlinePreview(host, { ackTimeoutMs: 200, onExternalOutputReleased });
    const frame = host.querySelector("iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data,
    }));
    receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });

    const first = preview.open("html", "old", null, "C:\\temp\\old.html");
    const firstId = post.mock.calls.map(([m]) => m).filter((m) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE).at(-1)!.render_id;
    receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: firstId });
    await first;

    const second = preview.open("html", "new", null, "C:\\temp\\pending.html");
    const cancelling = preview.cancelPendingExternalOpen(true);
    const rejection = expect(cancelling).rejects.toThrow("External preview rollback timed out");
    await vi.advanceTimersByTimeAsync(200);
    await rejection;
    expect(await second).toBeNull();
    expect(preview.mayReferenceExternalOutputPath("C:\\temp\\pending.html")).toBe(true);

    const clearing = preview.clear();
    await vi.advanceTimersByTimeAsync(200);
    await clearing;
    expect(host.hidden).toBe(true);
    expect(onExternalOutputReleased).toHaveBeenCalledWith("C:\\temp\\pending.html");
    host.remove();
  } finally {
    vi.useRealTimers();
  }
});

// Feature: プレビュー送信契約の統一
// Scenario: CSV・動的HTML・動画・Markdown へのロールバック復元時に付随設定とトークンが欠落しない
// Given: 全画面・Markdown設定済みで編集可能 CSV、動的 HTML、動画をそれぞれ表示中に外部 HTML を保留させる
// When: cancelPendingExternalOpen(true) でロールバック送信する
// Then: CSV の csv_edit_token・CSV_EDIT_STATE、動的 HTML の dynamic_html、動画の VISIBILITY、Markdown 設定がすべて送信される
it("Scenario: preserves csv edit token, dynamic html flag, visibility, and markdown settings on rollback", async () => {
  const host = document.createElement("div");
  host.append(document.createElement("iframe"));
  document.body.append(host);
  const onCsvEdit = vi.fn(async () => {});
  const preview = new InlinePreview(host, { canEditCsv: () => true, onCsvEdit });
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data,
  }));
  receive({ type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE });
  preview.setFullscreen(true);
  preview.setMarkdownSoftBreaks(false);
  preview.setMarkdownLineHeight(1.8);
  preview.setMarkdownHeadingUnderlines(true);

  // 1) 編集可能 CSV のロールバック
  const csvLabel = await preview.open("csv", "a,b\n1,2", null, null);
  const ext1 = preview.open("html", "ext", null, "C:\\temp\\ext1.html");
  post.mockClear();
  const cancel1 = preview.cancelPendingExternalOpen(true);
  const csvRollbackCalls = post.mock.calls.map(([m]) => m);
  const csvRollbackPayload = csvRollbackCalls.find((m) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)!;
  expect(typeof csvRollbackPayload.csv_edit_token).toBe("number");
  expect(csvRollbackCalls).toContainEqual({
    type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_STATE_MESSAGE,
    editable: true,
  });
  expect(csvRollbackCalls.some((m) => m.type === INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE)).toBe(true);
  expect(csvRollbackCalls.some((m) => m.type === INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE
    && "markdownSoftBreaks" in m.settings
    && "markdownLineHeight" in m.settings
    && "markdownHeadingUnderlines" in m.settings)).toBe(true);
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: csvRollbackPayload.render_id });
  await cancel1;
  await ext1;
  receive({
    type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE,
    token: csvRollbackPayload.csv_edit_token,
    row: "1,2",
    line: 1,
    start: 0,
    end: 1,
    text: "9",
  });
  await vi.waitFor(() => expect(onCsvEdit).toHaveBeenCalledOnce());
  await preview.close(csvLabel!, true);

  // 2) 動的 HTML のロールバック
  preview.setHtmlMode(true);
  const htmlLabel = await preview.open("html", "<p>dyn</p>", null, null);
  const ext2 = preview.open("html", "ext", null, "C:\\temp\\ext2.html");
  post.mockClear();
  const cancel2 = preview.cancelPendingExternalOpen(true);
  const htmlRollbackPayload = post.mock.calls
    .map(([m]) => m)
    .find((m) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)!;
  expect(htmlRollbackPayload.dynamic_html).toBe(true);
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: htmlRollbackPayload.render_id });
  await cancel2;
  await ext2;
  await preview.close(htmlLabel!, true);

  // 3) 動画のロールバック
  preview.setVisibility(true, true);
  const videoLabel = await preview.open("video", "", null, null);
  const ext3 = preview.open("html", "ext", null, "C:\\temp\\ext3.html");
  post.mockClear();
  const cancel3 = preview.cancelPendingExternalOpen(true);
  const videoCalls = post.mock.calls.map(([m]) => m);
  expect(videoCalls.some((m) => m.type === INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE)).toBe(true);
  const videoRollbackPayload = videoCalls.find((m) => m.type === INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE)!;
  receive({ type: INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE, render_id: videoRollbackPayload.render_id });
  await cancel3;
  await ext3;
  await preview.close(videoLabel!, true);

  host.remove();
});

// Feature: プレビュー上の数式右クリック連携
// Scenario: iframeからのMATH_CONTEXT_MENU_MESSAGEをiframe座標補正してonMathContextMenuへ渡す
// Given: left=100, top=50 に配置された InlinePreview iframe と onMathContextMenu コールバック
// When: iframe から latex="\\frac{1}{s-a}", x=20, y=30 の MATH_CONTEXT_MENU_MESSAGE を受信する
// Then: onMathContextMenu が ("\\frac{1}{s-a}", 120, 80) で呼ばれる
it("Scenario: 数式右クリック通知をiframe座標補正して親へ渡す", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const onMathContextMenu = vi.fn();
  const preview = new InlinePreview(host, { onMathContextMenu });
  const frame = host.querySelector("iframe")!;
  frame.getBoundingClientRect = () => ({
    left: 100, top: 50, right: 500, bottom: 450, width: 400, height: 400, x: 100, y: 50, toJSON: () => ({}),
  });

  window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data: {
      type: INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE,
      latex: "\\frac{1}{s-a}",
      x: 20,
      y: 30,
    },
  }));

  expect(onMathContextMenu).toHaveBeenCalledWith("\\frac{1}{s-a}", 120, 80);
  void preview;
  host.remove();
});

// Feature: インラインプレビューの連続区切り文字同期
// Scenario: DELIMITER_CHANGE_MESSAGE の collapseDelimiters を親へ渡し、再送時にも維持する
// Given: ready 済みの InlinePreview
// When: iframe から DELIMITER_CHANGE_MESSAGE を受け取り setDelimiter で更新する
// Then: onDelimiterChange("\\t", true) が呼ばれ、以降の DELIMITER_MESSAGE でも collapseDelimiters: true が送信される
it("Scenario: DELIMITER_CHANGE_MESSAGEのcollapseDelimitersを中継し再送時も維持する", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const onDelimiterChange = vi.fn();
  const preview = new InlinePreview(host, { onDelimiterChange });
  const frame = host.querySelector("iframe")!;
  const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
  await preview.open("csv", "a\t\tb", null);
  window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
  }));

  window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data: {
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE,
      delimiter: "\\t",
      collapseDelimiters: true,
    },
  }));
  expect(onDelimiterChange).toHaveBeenCalledWith("\\t", true);

  postMessage.mockClear();
  preview.setDelimiter("\\t", true);
  expect(postMessage).toHaveBeenCalledWith({
    type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
    delimiter: "\\t",
    collapseDelimiters: true,
  }, window.location.origin);

  postMessage.mockClear();
  preview.setDelimiter(",");
  expect(postMessage).toHaveBeenCalledWith({
    type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
    delimiter: ",",
    collapseDelimiters: true,
  }, window.location.origin);
  host.remove();
});

// Feature: プレビュー全画面時のさらに拡大メッセージ送受信
// Scenario: FULLSCREEN_STATE_MESSAGE の canExpand と EXPAND_PREVIEW_MESSAGE を送受信する
// Given: ready 済みの InlinePreview と onExpandPreview ポート
// When: setFullscreen(true, true) / setFullscreen(true, false) と iframe からの EXPAND_PREVIEW_MESSAGE を処理する
// Then: canExpand=true 送信・変化再送(省略)・onExpandPreview 呼出が期待どおり動作する
it("Scenario: canExpand付き全画面状態とさらに拡大通知を送受信する", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const onExpandPreview = vi.fn();
  const preview = new InlinePreview(host, { onExpandPreview });
  const frame = host.querySelector("iframe")!;
  const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
  window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
  }));

  postMessage.mockClear();
  preview.setFullscreen(true, true);
  expect(postMessage).toHaveBeenCalledWith({
    type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE,
    fullscreen: true,
    canExpand: true,
  }, window.location.origin);

  postMessage.mockClear();
  preview.setFullscreen(true, false);
  expect(postMessage).toHaveBeenCalledWith({
    type: INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE,
    fullscreen: true,
  }, window.location.origin);

  window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data: { type: INLINE_PREVIEW_MESSAGES.EXPAND_PREVIEW_MESSAGE },
  }));
  expect(onExpandPreview).toHaveBeenCalledOnce();
  host.remove();
});

// Feature: 機密アーカイブ自動クローズとインラインプレビュー連携
// Scenario: iframe からの操作通知を親へ転送し、clearIfArchiveIn は該当アーカイブのみクリアして通常文書は維持する
// Given: インラインプレビューが通常文書（archive_path=null）を表示中
// When: USER_ACTIVITY_MESSAGE を受信し、さらに別アーカイブパスで clearIfArchiveIn を呼ぶ
// Then: onUserActivity が呼ばれ、通常文書のプレビューには CLEAR_MESSAGE を送らない
it("Scenario: USER_ACTIVITY_MESSAGE を転送し、clearIfArchiveIn で通常文書プレビューを誤消去しない", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const onUserActivity = vi.fn();
  const preview = new InlinePreview(host, { onUserActivity });
  const frame = host.querySelector("iframe")!;
  const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
  await preview.open("markdown", "# normal", null);
  window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
  }));

  window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow,
    origin: window.location.origin,
    data: { type: INLINE_PREVIEW_MESSAGES.USER_ACTIVITY_MESSAGE },
  }));
  expect(onUserActivity).toHaveBeenCalledOnce();

  postMessage.mockClear();
  await preview.clearIfArchiveIn(["C:\\vault\\secret.7z"]);
  expect(postMessage).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE }),
    window.location.origin,
  );
  host.remove();
});

// Feature: 外部HTMLプレビュー表示待ちのタイムアウト保護
// Scenario: ビューアがDISPLAY_COMMITTED/FAILEDを返さない場合、externalOpenTimeoutMs超過でnull解決しリソース解放する
// Given: externalOpenTimeoutMs=100 と onExternalOutputReleased を設定した InlinePreview
// When: 外部HTMLの open() を開始し、応答を返さずに 100ms 経過させる
// Then: open() が null で解決して永続ロックせず、onExternalOutputReleased が呼ばれる
it("Scenario: 外部HTMLプレビューのopen待ちがタイムアウトしたらnullで解除し外部出力を解放する", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.append(host);
  try {
    const onExternalOutputReleased = vi.fn();
    const preview = new InlinePreview(host, {
      externalOpenTimeoutMs: 100,
      onExternalOutputReleased,
    });
    const frame = host.querySelector("iframe")!;
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: window.location.origin,
      data: { type: INLINE_PREVIEW_MESSAGES.READY_MESSAGE },
    }));

    const opening = preview.open("html", "source", null, "C:\\work\\hung.html");
    await vi.advanceTimersByTimeAsync(100);

    await expect(opening).resolves.toBeNull();
    expect(onExternalOutputReleased).toHaveBeenCalledWith("C:\\work\\hung.html");
  } finally {
    host.remove();
    vi.useRealTimers();
  }
});
