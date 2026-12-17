// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  applyDocumentLoadProgress,
  applyDocumentSaveProgress,
  documentLoadProgressMessage,
  documentSaveProgressMessage,
} from "./document-load-progress";

describe("Feature: document load progress", () => {
  // Given: 進捗率が表示範囲を超えている
  // When: 読み込み進捗メッセージを作る
  // Then: 0〜100%へ丸めた表示になる
  it("Scenario: 読み込み進捗率を安全な表示範囲へ丸める", () => {
    expect(documentLoadProgressMessage({ percent: 101.4 })).toBe("読み込み中… 100%");
    expect(documentLoadProgressMessage({ percent: -2 })).toBe("読み込み中… 0%");
  });

  // Given: 読み込み表示がすでに終了している
  // When: 遅れて届いた進捗イベントを適用する
  // Then: 表示を再表示せず、メッセージも変更しない
  it("Scenario: 終了後の遅延進捗は読み込み表示を再表示しない", () => {
    const loading = document.createElement("div");
    loading.hidden = true;
    const message = document.createElement("span");
    message.textContent = "完了";

    expect(applyDocumentLoadProgress(loading, message, { percent: 50 })).toBe(false);
    expect(loading.hidden).toBe(true);
    expect(message.textContent).toBe("完了");
  });
});

describe("Feature: document save progress", () => {
  // Given: 保存中の書き出しフェーズとディスク反映フェーズの進捗通知
  // When: 保存進捗メッセージを作る
  // Then: 書き出し中は 0〜99% のパーセント表示、ディスク反映中は専用メッセージになる
  it("Scenario: 保存フェーズに応じた進捗メッセージを返す", () => {
    expect(documentSaveProgressMessage({ percent: 42, phase: "writing" })).toBe("保存中… 42%");
    expect(documentSaveProgressMessage({ percent: 120, phase: "writing" })).toBe("保存中… 99%");
    expect(documentSaveProgressMessage({ percent: 99, phase: "syncing" })).toBe("保存中… 99%（ディスク反映中…）");
  });

  // Given: 保存中オーバーレイが表示されている、またはすでに非表示になっている
  // When: applyDocumentSaveProgress で進捗を適用する
  // Then: 表示中だけメッセージを更新し、非表示時は再表示しない
  it("Scenario: 表示中の保存オーバーレイだけを更新する", () => {
    const loading = document.createElement("div");
    const message = document.createElement("span");
    loading.hidden = false;
    message.textContent = "保存中…";

    expect(applyDocumentSaveProgress(loading, message, { percent: 65, phase: "writing" })).toBe(true);
    expect(message.textContent).toBe("保存中… 65%");

    loading.hidden = true;
    expect(applyDocumentSaveProgress(loading, message, { percent: 99, phase: "syncing" })).toBe(false);
    expect(message.textContent).toBe("保存中… 65%");
  });
});
