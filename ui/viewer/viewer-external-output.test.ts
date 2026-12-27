// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockConvertFileSrc } from "@tauri-apps/api/mocks";
import {
  bindExternalSourceNavigation,
  bindExternalPreviewPreferences,
  commitTrustedExternalHtmlPreview,
  createTrustedExternalHtmlPreview,
  resolveExternalOutputSource,
} from "./viewer-external-output";
import { INLINE_PREVIEW_MESSAGES } from "../shared/inline-preview-protocol";

beforeEach(() => mockConvertFileSrc("windows"));

describe("Feature: trusted external preview output", () => {
  // Feature: 外部プレビュー生成物のURL変換
  // Scenario: HTML出力を登録済み wasabi-ext: スコープURLへ変換する
  // Given: 空白と`#`を含むHTMLのWindows絶対パスと登録済みプレビューIDがある
  // When: 外部出力のsource情報を解決する
  // Then: wasabi-ext: の専用URLへ変換し、相対資産用の階層を保ってHTML形式として返す
  it("Scenario: resolves an HTML output path to a scoped wasabi-ext URL", () => {
    const id = "835b41d8-d3a4-40af-979c-e9feb50e9ee2";
    expect(resolveExternalOutputSource("C:\\work\\score #1.HTML", id)).toEqual({
      format: "html",
      mimeType: "text/html",
      url: `http://wasabi-ext.localhost/${id}/score%20%231.HTML`,
    });
    expect(new URL("assets/theme.css", resolveExternalOutputSource("C:\\work\\index.html", id).url).href)
      .toBe(`http://wasabi-ext.localhost/${id}/assets/theme.css`);
    expect(() => resolveExternalOutputSource("C:\\work\\index.html"))
      .toThrow("外部HTMLプレビューIDが空です");
  });

  // Given: UNC上のSVG出力の絶対パスがある
  // When: 外部出力のsource情報を解決する
  // Then: UNCパスをTauri asset URLへ渡し、画像MIMEを返す
  it("Scenario: resolves an SVG output path for the existing image display", () => {
    expect(resolveExternalOutputSource("\\\\server\\share\\score.svg")).toEqual({
      format: "svg",
      mimeType: "image/svg+xml",
      url: "http://asset.localhost/%2F%2Fserver%2Fshare/score.svg",
    });
  });

  // Feature: メモリ出力方式の外部プレビューURL変換
  // Scenario: wasabi-mem:// の HTML および SVG を wasabi-ext: スコープURLへ解決する
  // Given: wasabi-mem://<req>/index.html と wasabi-mem://<req>/index.svg および登録済みプレビューID
  // When: resolveExternalOutputSource を呼ぶ
  // Then: HTML・SVG とも asset: ではなく wasabi-ext: スコープURLへ変換される
  it("Scenario: resolves in-memory HTML and SVG outputs to scoped wasabi-ext URLs", () => {
    const id = "835b41d8-d3a4-40af-979c-e9feb50e9ee2";
    expect(resolveExternalOutputSource("wasabi-mem://req-1/index.html", id)).toEqual({
      format: "html",
      mimeType: "text/html",
      url: `http://wasabi-ext.localhost/${id}/index.html`,
    });
    expect(resolveExternalOutputSource("wasabi-mem://req-2/index.svg", id)).toEqual({
      format: "svg",
      mimeType: "image/svg+xml",
      url: `http://wasabi-ext.localhost/${id}/index.svg`,
    });
  });

  // Feature: 外部プレビュー生成物の形式検証
  // Scenario: HTMLだけをtrusted HTML iframeへ渡す
  // Given: HTML出力の絶対パスと登録済みプレビューIDがある
  // When: trusted HTMLプレビューを生成する
  // Then: iframeはwasabi-ext:専用URLを参照し、同一オリジン許可を付けない
  it("Scenario: creates a scoped wasabi-ext iframe without same-origin permission", () => {
    const id = "835b41d8-d3a4-40af-979c-e9feb50e9ee2";
    const { wrapper, frame } = createTrustedExternalHtmlPreview("C:\\work\\score.html", id);

    expect(wrapper.className).toBe("viewer-html-wrap");
    expect(frame.className).toBe("viewer-html");
    expect(frame.src).toBe(`http://wasabi-ext.localhost/${id}/score.html`);
    expect(frame.hasAttribute("srcdoc")).toBe(false);
    expect(frame.getAttribute("sandbox")).toContain("allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-popups");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-popups-to-escape-sandbox");
    expect(frame.referrerPolicy).toBe("no-referrer");
    expect(frame.allow).toBe("autoplay; midi");
  });

  // Given: SVG出力の絶対パスがある
  // When: trusted HTMLプレビューを生成する
  // Then: HTML専用経路として診断する
  it("Scenario: rejects SVG output in the HTML DOM helper", () => {
    expect(() => createTrustedExternalHtmlPreview("C:\\work\\score.svg", "835b41d8-d3a4-40af-979c-e9feb50e9ee2"))
      .toThrow("HTML出力ではありません");
  });

  // Feature: 外部プレビューのiframe置換
  // Scenario: iframeのload通知後に表示を確定するがHTMLの意味的成功とはみなさない
  // Given: 旧生成物が表示され、runnerが通常ファイルと確認した新しいHTMLを読み込み中である
  // When: ブラウザーからiframeのload通知を受け取る
  // Then: DOM置換を確定するが、HTMLの意味やアプリ固有の動作は検証しない
  it("Scenario: displays a new trusted iframe only after its load event", async () => {
    const content = document.createElement("section");
    const oldWrapper = document.createElement("div");
    oldWrapper.dataset.output = "old";
    content.appendChild(oldWrapper);
    const wrapper = document.createElement("div");
    const frame = document.createElement("iframe");
    wrapper.appendChild(frame);

    const opening = commitTrustedExternalHtmlPreview(content, wrapper, frame, () => true);
    expect(content.firstElementChild).toBe(oldWrapper);
    expect(wrapper.classList.contains("viewer-pending")).toBe(true);

    frame.dispatchEvent(new Event("load"));

    expect(await opening).toBe(true);
    expect(content.children).toHaveLength(1);
    expect(content.firstElementChild).toBe(wrapper);
    expect(wrapper.classList.contains("viewer-pending")).toBe(false);
  });

  // Feature: 外部HTMLプレビューの完了通知契約
  // Scenario: 表示確定通知をHTMLの意味的成功と混同しない
  // Given: 外部HTMLのiframe load通知は失敗遷移でも発火し得る
  // When: WasabiPadが相関付き表示確定通知を送る
  // Then: 通知名はDOM表示確定を表し、HTML内容の検証を意味しない
  it("Scenario: names the acknowledgement as a display commit, not semantic HTML success", () => {
    expect(INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE)
      .toBe("wasabipad-viewer-display-committed");
  });

  // Feature: 外部プレビューのiframe置換
  // Scenario: 添付資産の遅延読込を固定時間で失敗扱いしない
  // Given: 新しい外部HTMLのiframeが2秒を超えて読み込み中である
  // When: 遅れてload通知を受け取る
  // Then: 途中でタイムアウトせず、新しいiframeへ切り替える
  it("Scenario: keeps waiting for a valid iframe load beyond two seconds", async () => {
    vi.useFakeTimers();
    try {
      const content = document.createElement("section");
      const oldWrapper = document.createElement("div");
      content.appendChild(oldWrapper);
      const wrapper = document.createElement("div");
      const frame = document.createElement("iframe");
      wrapper.appendChild(frame);
      let resolved = false;
      const opening = commitTrustedExternalHtmlPreview(
        content,
        wrapper,
        frame,
        () => true,
        new AbortController().signal,
      ).then((result) => {
        resolved = true;
        return result;
      });

      await vi.advanceTimersByTimeAsync(2500);
      expect(resolved).toBe(false);
      expect(content.firstElementChild).toBe(oldWrapper);

      frame.dispatchEvent(new Event("load"));

      expect(await opening).toBe(true);
      expect(content.firstElementChild).toBe(wrapper);
    } finally {
      vi.useRealTimers();
    }
  });

  // Feature: 外部プレビューのiframe置換
  // Scenario: 後続renderまたはviewer破棄で保留中のload待ちを解除する
  // Given: 新しい外部HTMLのiframeがload待ちである
  // When: 対応するrenderがabortされる
  // Then: 保留中iframeを破棄し、旧表示を保持してfalseで終了する
  it("Scenario: cancels the iframe load wait when its render is aborted", async () => {
    const content = document.createElement("section");
    const oldWrapper = document.createElement("div");
    content.appendChild(oldWrapper);
    const wrapper = document.createElement("div");
    const frame = document.createElement("iframe");
    wrapper.appendChild(frame);
    const controller = new AbortController();

    let resolved = false;
    const opening = commitTrustedExternalHtmlPreview(
      content,
      wrapper,
      frame,
      () => true,
      controller.signal,
    ).then((result) => {
      resolved = true;
      return result;
    });
    controller.abort();
    await expect(opening).resolves.toBe(false);
    frame.dispatchEvent(new Event("load"));

    expect(resolved).toBe(true);
    expect(content.firstElementChild).toBe(oldWrapper);
    expect(wrapper.isConnected).toBe(false);
  });

  // Feature: 外部プレビューのiframe置換
  // Scenario: 読込中に要求が失効したら旧出力を維持する
  // Given: 旧生成物が表示され、新しいiframeのload待ちである
  // When: load後に要求世代が古いと判定される
  // Then: 新iframeを破棄し、旧表示を維持する
  it("Scenario: keeps the old output when the iframe request becomes stale", async () => {
    const content = document.createElement("section");
    const oldWrapper = document.createElement("div");
    content.appendChild(oldWrapper);
    const wrapper = document.createElement("div");
    const frame = document.createElement("iframe");
    wrapper.appendChild(frame);
    let current = true;

    const opening = commitTrustedExternalHtmlPreview(content, wrapper, frame, () => current);
    current = false;
    frame.dispatchEvent(new Event("load"));

    expect(await opening).toBe(false);
    expect(content.firstElementChild).toBe(oldWrapper);
    expect(wrapper.isConnected).toBe(false);
  });

  // Feature: 外部プレビューのiframe置換タイムアウト保護
  // Scenario: iframeがload/errorを発火しない場合、上限タイムアウトで失敗扱いにして旧表示を保つ
  // Given: 旧生成物が表示され、新しいiframeがloadもerrorも発火しない
  // When: 注入した上限タイムアウト（100ms）が経過する
  // Then: falseで解決し、保留中iframeを破棄して旧表示を維持する
  it("Scenario: times out and rolls back when the iframe never emits load or error", async () => {
    vi.useFakeTimers();
    try {
      const content = document.createElement("section");
      const oldWrapper = document.createElement("div");
      content.appendChild(oldWrapper);
      const wrapper = document.createElement("div");
      const frame = document.createElement("iframe");
      wrapper.appendChild(frame);

      const opening = commitTrustedExternalHtmlPreview(
        content,
        wrapper,
        frame,
        () => true,
        new AbortController().signal,
        100,
      );

      await vi.advanceTimersByTimeAsync(100);
      await expect(opening).resolves.toBe(false);
      expect(content.firstElementChild).toBe(oldWrapper);
      expect(wrapper.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // Feature: 外部プレビュー生成物の悪い入力診断
  // Scenario: 相対パスや未対応拡張子を拒否する
  // Given: 外部出力の候補パスがある
  // When: source情報を解決する
  // Then: 何が不正か分かるエラーを返す
  it.each([
    ["", "絶対パスが空です"],
    ["score.html", "絶対パスではありません"],
    ["C:\\work\\score.txt", "HTMLまたはSVGではありません"],
  ])("Scenario: diagnoses invalid output path %j", (path, message) => {
    expect(() => resolveExternalOutputSource(path)).toThrow(message);
  });
});

// Feature: 外部プレビューから入力元文書への位置移動要求
it("Scenario: current opaque iframe alone can request source navigation and closes with its display", () => {
  // Given: 現在の表示に結び付いた外部iframe
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const relay = vi.fn();
  const controller = new AbortController();
  bindExternalSourceNavigation(frame, "render-1", relay, controller.signal);
  const data = { type: "wasabipad-external-source-navigation", request_id: 1, offset: 4, end_offset: 6, source_hash: "a".repeat(64) };
  // When: 偽window、正規window、破棄済みwindowから同じ要求
  window.dispatchEvent(new MessageEvent("message", { source: window, origin: "null", data }));
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "null", data }));
  controller.abort();
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "null", data }));
  // Then: 正規表示の要求だけを、その表示IDとともに中継
  expect(relay.mock.calls).toEqual([[{ ...data, render_id: "render-1" }]]);
  frame.remove();
});

// Feature: 外部HTMLの要求は公開契約の型だけを受理
it.each([
  { offset: -1 }, { offset: 1.5 }, { offset: Infinity }, { source_hash: "wrong" },
  { request_id: -1 }, { request_id: "1" }, { offset: undefined }, { type: "unknown" },
  { end_offset: -1 }, { end_offset: 1 }, { end_offset: 2.5 }, { end_offset: null }, { end_offset: Infinity }, { offset: null, end_offset: 2 },
])("Scenario: ignores malformed external source request %j", bad => {
  // Given: 表示中の正規iframeからの不正payload
  const frame = document.createElement("iframe"); document.body.append(frame);
  const relay = vi.fn(); const controller = new AbortController();
  bindExternalSourceNavigation(frame, "render", relay, controller.signal);
  // When: 境界外の値を送る
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "null",
    data: { type: "wasabipad-external-source-navigation", request_id: 0, offset: 2, source_hash: "a".repeat(64), ...bad } }));
  // Then: 本体へ渡さない
  expect(relay).not.toHaveBeenCalled(); controller.abort(); frame.remove();
});


// Feature: opaque外部HTMLの設定保存境界
it("Scenario: external preferences use a committed host handshake and validate both message directions", () => {
  // Given: opaque childと表示世代に結び付いた設定bridge
  const frame = document.createElement("iframe"); document.body.append(frame);
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const relay = vi.fn(); const controller = new AbortController();
  bindExternalPreviewPreferences(frame, "render-1", relay, controller.signal);
  const child = (data: unknown, source: MessageEventSource | null = frame.contentWindow) =>
    window.dispatchEvent(new MessageEvent("message", { source, origin: "null", data }));
  const host = (data: unknown, origin = window.location.origin, source: MessageEventSource | null = window.parent) =>
    window.dispatchEvent(new MessageEvent("message", { source, origin, data }));
  const ready = { type: "wasabipad-external-preference-ready", render_id: "render-1" };
  const request = { type: "wasabipad-external-preference-request", request_id: 0, key: "display.option" };
  try {
    // When: host確定前・不正host・確定後・遅延child・再loadの順でhandshakeする
    child({ type: ready.type }); child(request);
    host({ ...ready, render_id: "old" }); host(ready, "https://foreign.invalid");
    host(ready, window.location.origin, frame.contentWindow);
    expect(post).not.toHaveBeenCalled(); expect(relay).not.toHaveBeenCalled();
    host(ready);
    child({ type: ready.type });
    frame.dispatchEvent(new Event("load"));
    expect(post.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ type: ready.type }, "*"]));
    // Then: 正規childのGET/SETだけを、自己申告の世代を捨てて中継する
    child(request, window);
    child({ ...request, render_id: "forged" });
    child({ ...request, request_id: 1, value: false });
    expect(relay.mock.calls).toEqual([
      [{ ...request, render_id: "render-1" }],
      [{ ...request, request_id: 1, value: false, render_id: "render-1" }],
    ]);
    const result = { type: "wasabipad-external-preference-result", render_id: "render-1",
      request_id: 0, key: request.key, value: true, reason: null };
    const prior = post.mock.calls.length;
    host(result, window.location.origin, frame.contentWindow);
    host(result, "https://foreign.invalid"); host({ ...result, render_id: "old" });
    for (const bad of [{ value: "true" }, { reason: undefined }, { request_id: -1 }, { key: "Bad Key" }]) host({ ...result, ...bad });
    expect(post.mock.calls).toHaveLength(prior);
    host(result);
    expect(post.mock.calls.at(-1)).toEqual([{ type: result.type, request_id: 0, key: request.key, value: true, reason: null }, "*"]);
    controller.abort();
    const count = post.mock.calls.length;
    child(request); host(result); frame.dispatchEvent(new Event("load"));
    expect(relay).toHaveBeenCalledTimes(2); expect(post.mock.calls).toHaveLength(count);
  } finally { controller.abort(); frame.remove(); }
});

// Feature: 外部表示設定の公開契約は1件の真偽値だけを受理する
it.each([
  { request_id: -1 }, { request_id: 1.5 }, { request_id: "0" }, { request_id: Infinity },
  { key: "" }, { key: "Bad Key" }, { key: "../private_key" }, { key: "x".repeat(129) },
  { value: undefined }, { value: null }, { value: "true" }, { value: 1 }, { type: "unknown" },
])("Scenario: rejects malformed external preference request %j", bad => {
  // Given: host確定済みの正規opaque child
  const frame = document.createElement("iframe"); document.body.append(frame);
  const relay = vi.fn(); const controller = new AbortController();
  bindExternalPreviewPreferences(frame, "render", relay, controller.signal);
  window.dispatchEvent(new MessageEvent("message", { source: window.parent, origin: window.location.origin,
    data: { type: "wasabipad-external-preference-ready", render_id: "render" } }));
  try {
    // When: request ID・key・valueが契約外の要求を送る
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "null",
      data: { type: "wasabipad-external-preference-request", request_id: 0, key: "display.option", ...bad } }));
    // Then: hostへの設定要求に変換しない
    expect(relay).not.toHaveBeenCalled();
  } finally { controller.abort(); frame.remove(); }
});

// Feature: 外部HTML子フレームからのメッセージは opaque origin ("null") のみ受理する
// Scenario: frame.contentWindow 由来でも origin が "null" 以外ならナビゲーション・設定要求を拒否する
// Given: bindExternalSourceNavigation と bindExternalPreviewPreferences を接続した iframe
// When: source が frame.contentWindow かつ origin が "https://evil.example" の MessageEvent を送る
// Then: どちらの relay も呼ばれない
it("Scenario: rejects non-opaque origin messages even when source matches frame.contentWindow", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const navRelay = vi.fn();
  const prefRelay = vi.fn();
  const controller = new AbortController();
  bindExternalSourceNavigation(frame, "render-origin", navRelay, controller.signal);
  bindExternalPreviewPreferences(frame, "render-origin", prefRelay, controller.signal);
  window.dispatchEvent(new MessageEvent("message", {
    source: window.parent,
    origin: window.location.origin,
    data: { type: "wasabipad-external-preference-ready", render_id: "render-origin" },
  }));
  try {
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: "https://evil.example",
      data: {
        type: "wasabipad-external-source-navigation",
        request_id: 1,
        offset: 0,
        source_hash: "a".repeat(64),
      },
    }));
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      origin: "https://evil.example",
      data: {
        type: "wasabipad-external-preference-request",
        request_id: 1,
        key: "display.option",
        value: true,
      },
    }));
    expect(navRelay).not.toHaveBeenCalled();
    expect(prefRelay).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    frame.remove();
  }
});
