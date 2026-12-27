// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { syncHtmlModeButton, syncPreviewStatus, type ViewerStatusElements } from "./viewer-status-sync";

function makeElements(): ViewerStatusElements {
  const formatButtons = document.createElement("div");
  const trigger = document.createElement("button");
  trigger.className = "viewer-format-trigger";
  formatButtons.appendChild(trigger);
  return {
    htmlModeButton: document.createElement("button"),
    formatButtons,
    previewKind: document.createElement("span"),
    externalSavedBadge: document.createElement("span"),
    externalSaveButton: document.createElement("button"),
    previewStatusBanner: document.createElement("div"),
    previewRefreshButton: document.createElement("button"),
    outputFolderButton: document.createElement("button"),
  };
}

describe("Feature: viewer-status-sync", () => {
  // Feature: ビューアのツールバーステータス同期
  // Scenario: 外部プレビュー・動画・Git・コマンド出力の種別に応じて更新ボタンと保存ボタンの活性状態を制御する
  // Given: ビューアのヘッダDOM要素群
  // When: syncPreviewStatus を外部プレビュー(一時出力)・動画・標準Markdown・コマンド出力の状態で呼ぶ
  // Then: 種別ラベル・更新ボタン・保存ボタン・保存済みバッジの表示/活性状態が仕様通りに切り替わる
  it("Scenario: プレビュー種別に応じて種別ラベルとボタン表示を切り替える", () => {
    const el = makeElements();

    syncPreviewStatus(el, {
      isInlineViewer: true,
      currentFormat: "html",
      currentExternalOutputPath: "C:\\tmp\\out.html",
      currentCommandOutput: null,
      dynamicHtml: false,
      outputFolderAvailable: true,
      externalSourceKind: "temporary",
      externalSaving: false,
      previewStatus: { kind: "external", message: "生成済み", busy: false },
    });
    expect(el.previewKind?.textContent).toBe("外部プレビュー");
    expect(el.previewRefreshButton.hidden).toBe(false);
    expect(el.externalSaveButton.hidden).toBe(false);
    expect(el.externalSaveButton.disabled).toBe(false);
    expect(el.externalSavedBadge.hidden).toBe(true);
    expect(el.outputFolderButton.hidden).toBe(false);
    expect(el.outputFolderButton.disabled).toBe(false);

    syncPreviewStatus(el, {
      isInlineViewer: true,
      currentFormat: "video",
      currentExternalOutputPath: null,
      currentCommandOutput: null,
      dynamicHtml: false,
      outputFolderAvailable: false,
      externalSourceKind: null,
      externalSaving: false,
      previewStatus: null,
    });
    expect(el.previewKind?.textContent).toBe("標準プレビュー");
    expect(el.previewRefreshButton.hidden).toBe(false);
    expect(el.previewRefreshButton.title).toBe("動画プレビューを更新");
    expect(el.externalSaveButton.hidden).toBe(true);

    syncPreviewStatus(el, {
      isInlineViewer: true,
      currentFormat: "markdown",
      currentExternalOutputPath: null,
      currentCommandOutput: { status: "loading", command_label: "Plot" },
      dynamicHtml: false,
      outputFolderAvailable: false,
      externalSourceKind: null,
      externalSaving: false,
      previewStatus: null,
    });
    expect(el.previewKind?.textContent).toBe("コマンド出力プレビュー");
    expect(el.previewRefreshButton.hidden).toBe(true);
  });

  // Feature: HTML Safe/Full 切替ボタン同期
  // Scenario: 標準HTMLプレビュー時のみボタンを表示し、Full状態に応じてラベルとaria-pressedを更新する
  // Given: htmlModeButton と formatButtons(.viewer-format-trigger)
  // When: syncHtmlModeButton を HTML(Safe) / HTML(Full) / Markdown で呼ぶ
  // Then: HTML時のみ表示され、トリガ文言とaria-pressedが同期する
  it("Scenario: HTML Safe/Full ボタンの表示とaria-pressedを同期する", () => {
    const el = makeElements();
    syncHtmlModeButton(el, "html", null, false);
    expect(el.htmlModeButton?.hidden).toBe(false);
    expect(el.htmlModeButton?.textContent).toBe("Full表示");
    expect(el.htmlModeButton?.getAttribute("aria-pressed")).toBe("false");

    syncHtmlModeButton(el, "html", null, true);
    expect(el.htmlModeButton?.textContent).toBe("Safeに戻す");
    expect(el.htmlModeButton?.getAttribute("aria-pressed")).toBe("true");
    expect(el.formatButtons.querySelector(".viewer-format-trigger")?.textContent).toBe("HTML (Full) ▾");

    syncHtmlModeButton(el, "markdown", null, false);
    expect(el.htmlModeButton?.hidden).toBe(true);
  });
});
