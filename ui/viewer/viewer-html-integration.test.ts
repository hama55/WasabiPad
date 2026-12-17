// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import viewerHtml from "../../viewer.html?raw";
import { INLINE_PREVIEW_MESSAGES as messages } from "../preview/inline-preview-protocol";
import type { ViewerPayload } from "../api";
import { installDomStubs } from "../shared/test-doubles";

const invokeMock = vi.fn(async (cmd: string, _args?: Record<string, unknown>) => {
  if (cmd === "load_settings") return "{}";
  return undefined;
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
  convertFileSrc: (path: string, protocol = "asset") =>
    `http://${protocol}.localhost/${encodeURIComponent(path)}`,
}));
installDomStubs();

function send(data: unknown) {
  window.dispatchEvent(new MessageEvent("message", {
    source: window.parent,
    origin: window.location.origin,
    data,
  }));
}

async function flushRender() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function dispatchPendingFrameLoad() {
  const frames = document.querySelectorAll<HTMLIFrameElement>("iframe.viewer-html");
  const last = frames[frames.length - 1];
  last?.dispatchEvent(new Event("load"));
}

const basePayload: ViewerPayload = {
  format: "html",
  text: "<!doctype html><p>hello</p>",
  selection: null,
  source_path: "C:\\work\\site\\index.html",
  effective_extension: null,
  archive_path: null,
  archive_entry: null,
  external_output_path: null,
  window_title: null,
  command_output: null,
};

describe("Feature: HTMLプレビューのアーカイブ隔離と動的HTMLライフサイクル", () => {
  beforeAll(async () => {
    document.documentElement.innerHTML = viewerHtml.replace(/<!doctype html>/i, "");
    window.history.replaceState(null, "", "/viewer.html?inline=1");
    await import("../viewer");
  });

  beforeEach(() => {
    invokeMock.mockClear();
  });

  afterAll(() => {
    window.dispatchEvent(new Event("beforeunload"));
    vi.restoreAllMocks();
  });

  // Scenario: アーカイブ内HTMLの静的プレビューにはbaseタグを埋め込まずbase-uriをnoneにする
  // Given: archive_path を持つ HTML ペイロード
  // When: 静的HTMLとしてプレビューを描画する
  // Then: iframe.srcdoc に <base が含まれず base-uri 'none' になる
  it("Scenario: アーカイブ内HTMLの静的プレビューにはbaseタグを埋め込まずbase-uriをnoneにする", async () => {
    send({
      type: messages.PAYLOAD_MESSAGE,
      payload: {
        ...basePayload,
        source_path: "C:\\work\\pack.zip",
        archive_path: "C:\\work\\pack.zip",
        archive_entry: "index.html",
      },
      dynamic_html: false,
    });
    await flushRender();
    dispatchPendingFrameLoad();
    await flushRender();

    const frame = document.querySelector<HTMLIFrameElement>("iframe.viewer-html")!;
    expect(frame).not.toBeNull();
    expect(frame.srcdoc).not.toContain("<base ");
    expect(frame.srcdoc).toContain("base-uri 'none'");
  });

  // Scenario: 動的HTML表示中に後続レンダーが未コミットで中断しても旧wasabi-htmlを解放せず別形式コミット時に解放する
  // Given: 動的 HTML がコミットされ register_html_preview が呼ばれている
  // When: 別フォーマット（CSV）へ切り替えてコミット完了する
  // Then: 切替前の登録IDに対して release_html_preview がコミット後に1回だけ呼ばれる
  it("Scenario: 動的HTMLのwasabi-html登録をコミット後解放で管理し状態競合を防ぐ", async () => {
    send({
      type: messages.PAYLOAD_MESSAGE,
      payload: { ...basePayload },
      dynamic_html: true,
    });
    await flushRender();
    dispatchPendingFrameLoad();
    await flushRender();

    const registerCall = invokeMock.mock.calls.find(([cmd]) => cmd === "register_html_preview");
    expect(registerCall).toBeDefined();
    const registeredId = (registerCall![1] as { id: string }).id;
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === "release_html_preview"),
    ).toHaveLength(0);
    expect(document.getElementById("viewer-html-mode")?.getAttribute("aria-pressed")).toBe("true");

    // 次の動的HTML切替が登録エラーで失敗しても、旧IDは解放されず aria-pressed="true" を維持する
    invokeMock.mockRejectedValueOnce(new Error("register failed"));
    send({
      type: messages.PAYLOAD_MESSAGE,
      payload: { ...basePayload, source_path: "C:\\work\\site\\broken.html" },
      dynamic_html: true,
    });
    await flushRender();
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === "release_html_preview"),
    ).toHaveLength(0);
    expect(document.getElementById("viewer-html-mode")?.getAttribute("aria-pressed")).toBe("true");

    // 静的HTMLへ切替コミットすると旧IDが1回だけ解放される
    send({
      type: messages.PAYLOAD_MESSAGE,
      payload: { ...basePayload },
      dynamic_html: false,
    });
    await flushRender();
    dispatchPendingFrameLoad();
    await flushRender();
    const releaseCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === "release_html_preview");
    expect(releaseCalls).toHaveLength(1);
    expect(releaseCalls[0][1]).toEqual({ id: registeredId });
    expect(document.getElementById("viewer-html-mode")?.getAttribute("aria-pressed")).toBe("false");
  });

  // Given: HTML文書をSafe HTML表示で読み込む
  // When: Safe HTML表示とFull HTML表示を切り替える
  // Then: トリガー表記はHTML (Safe)/HTML (Full)、切替ボタンはFull表示/Safeに戻すになる
  it("Scenario: Safe HTML表示とFull HTML表示でトリガーと切替ボタンの表記を切り替える", async () => {
    send({
      type: messages.PAYLOAD_MESSAGE,
      payload: { ...basePayload },
      dynamic_html: false,
    });
    await flushRender();
    dispatchPendingFrameLoad();
    await flushRender();

    const modeButton = document.getElementById("viewer-html-mode")!;
    const trigger = document.querySelector(".viewer-format-trigger")!;
    expect(modeButton.textContent).toBe("Full表示");
    expect(trigger.textContent).toBe("HTML (Safe) ▾");

    send({
      type: messages.PAYLOAD_MESSAGE,
      payload: { ...basePayload },
      dynamic_html: true,
    });
    await flushRender();
    dispatchPendingFrameLoad();
    await flushRender();

    expect(modeButton.textContent).toBe("Safeに戻す");
    expect(trigger.textContent).toBe("HTML (Full) ▾");
  });
});
