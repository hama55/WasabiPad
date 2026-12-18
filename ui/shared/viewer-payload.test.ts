import { describe, expect, it } from "vitest";
import { isViewerPayload } from "./viewer-payload";

describe("Feature: viewer payload validation", () => {
  // Given: 形式・本文・選択範囲・各パスが揃ったviewer payload
  // When: `isViewerPayload`を呼ぶ
  // Then: 有効なpayloadとして受け入れる
  it("Scenario: accepts a complete viewer payload", () => {
    expect(isViewerPayload({
      format: "markdown",
      text: "# memo",
      selection: { start: { line: 0, col: 0 }, end: { line: 0, col: 4 } },
      source_path: "C:\\work\\memo.md",
      effective_extension: null,
      archive_path: null,
      archive_entry: null,
    })).toBe(true);
  });

  // Given: 未登録形式（unknown）または不正な選択位置を含むpayload
  // When: `isViewerPayload`を呼ぶ
  // Then: iframeからの描画入力として受け入れない
  it("Scenario: rejects malformed viewer payloads before state mutation", () => {
    const base = {
      format: "markdown",
      text: "# memo",
      selection: null,
      source_path: null,
      effective_extension: null,
      archive_path: null,
      archive_entry: null,
    };
    expect(isViewerPayload({ ...base, format: "unknown" })).toBe(false);
    expect(isViewerPayload({
      ...base,
      selection: { start: { line: -1, col: 0 }, end: { line: 0, col: 0 } },
    })).toBe(false);
    expect(isViewerPayload({ ...base, archive_path: 42 })).toBe(false);
  });

  // Feature: コマンド出力プレビューのViewerPayload検証
  // Scenario: loading / ready / error 各状態と不正なcommand_outputを検証する
  // Given: window_title と command_output を持つ有効・無効なpayload
  // When: isViewerPayload を呼ぶ
  // Then: 正しい状態構造のみ受け入れ、不正なstatusや欠落フィールドは拒否する
  it("Scenario: コマンド出力プレビューのViewerPayloadを検証する", () => {
    const base = {
      format: "html",
      text: "",
      selection: null,
      source_path: null,
      effective_extension: null,
      archive_path: null,
      archive_entry: null,
      external_output_path: null,
      window_title: "グラフ — V(t)=V_0 e^{-t/RC}",
    };
    expect(isViewerPayload({
      ...base,
      command_output: { status: "loading", command_label: "グラフ" },
    })).toBe(true);
    expect(isViewerPayload({
      ...base,
      external_output_path: "wasabi-mem://cmd-1/index.html",
      command_output: { status: "ready", command_label: "グラフ", output_format: "html" },
    })).toBe(true);
    expect(isViewerPayload({
      ...base,
      command_output: { status: "error", command_label: "グラフ", message: "failed", stderr: "err", stdout: null },
    })).toBe(true);
    expect(isViewerPayload({
      ...base,
      command_output: { status: "invalid", command_label: "グラフ" },
    })).toBe(false);
  });
});
