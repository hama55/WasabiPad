import { describe, expect, it } from "vitest";
import {
  decodeHostToViewerMessage,
  decodeViewerToHostMessage,
  INLINE_PREVIEW_MESSAGES,
} from "./inline-preview-protocol";

describe("Feature: inline-preview-protocol デコーダの型検証", () => {
  // Feature: inline-preview-protocol デコーダの型検証
  // Scenario: 正常な HostToViewerMessage と ViewerToHostMessage をデコードできる
  // Given: SETTINGS_MESSAGE・CLEAR_MESSAGE・CSV_EDIT_MESSAGE・MATH_CONTEXT_MENU_MESSAGE の正当なペイロード
  // When: decodeHostToViewerMessage / decodeViewerToHostMessage を呼ぶ
  // Then: 各メッセージが判別ユニオンとして正しくデコードされる
  it("Scenario: decodes valid HostToViewerMessage and ViewerToHostMessage payloads", () => {
    const settingsMsg = decodeHostToViewerMessage({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: { fontFamily: "monospace", fontSize: 16, markdownSoftBreaks: false, previewCacheDirectory: null },
    });
    expect(settingsMsg).toEqual({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: { fontFamily: "monospace", fontSize: 16, markdownSoftBreaks: false, previewCacheDirectory: null },
    });

    const clearMsg = decodeHostToViewerMessage({
      type: INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE,
      render_id: "r-1",
    });
    expect(clearMsg).toEqual({ type: INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE, render_id: "r-1" });

    const csvEdit = decodeViewerToHostMessage({
      type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE,
      token: 3,
      row: "a,b",
      line: 1,
      start: 0,
      end: 1,
      text: "x",
    });
    expect(csvEdit).toEqual({
      type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE,
      token: 3,
      row: "a,b",
      line: 1,
      start: 0,
      end: 1,
      text: "x",
    });

    const mathMenu = decodeViewerToHostMessage({
      type: INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE,
      latex: "x^2",
      x: 10,
      y: 20,
    });
    expect(mathMenu).toEqual({
      type: INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE,
      latex: "x^2",
      x: 10,
      y: 20,
    });
  });

  // Feature: inline-preview-protocol デコーダの型検証
  // Scenario: 不正な型のフィールドや欠損値を含むメッセージは null として破棄する
  // Given: fontSize が文字列・x が NaN・未知 type・不正 CSV 範囲のメッセージ
  // When: decodeHostToViewerMessage / decodeViewerToHostMessage を呼ぶ
  // Then: いずれも null を返す
  it("Scenario: rejects malformed or unknown messages with null", () => {
    expect(decodeHostToViewerMessage(null)).toBeNull();
    expect(decodeHostToViewerMessage({ type: "unknown-msg" })).toBeNull();
    expect(decodeHostToViewerMessage({
      type: INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE,
      settings: { fontSize: "20" },
    })).toBeNull();
    expect(decodeHostToViewerMessage({
      type: INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE,
    })).toBeNull();

    expect(decodeViewerToHostMessage({
      type: INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE,
      latex: "x^2",
      x: Number.NaN,
      y: 10,
    })).toBeNull();
    expect(decodeViewerToHostMessage({
      type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE,
      row: "ab",
      line: 0,
      start: 3,
      end: 1,
      text: "x",
    })).toBeNull();
  });

  // Feature: 区切り文字メッセージの collapseDelimiters デコード
  // Scenario: 正常な boolean と省略時は通過し、非 boolean は null で拒否する
  // Given: DELIMITER_MESSAGE / DELIMITER_CHANGE_MESSAGE の各種 collapseDelimiters 値
  // When: decodeHostToViewerMessage / decodeViewerToHostMessage を呼ぶ
  // Then: boolean と省略は受理し、非 boolean は null を返す
  it("Scenario: DELIMITER系メッセージのcollapseDelimitersを型検証する", () => {
    expect(decodeHostToViewerMessage({
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
      delimiter: "\\t",
      collapseDelimiters: true,
    })).toEqual({
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
      delimiter: "\\t",
      collapseDelimiters: true,
    });
    expect(decodeHostToViewerMessage({
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
      delimiter: ",",
    })).toEqual({
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
      delimiter: ",",
    });
    expect(decodeHostToViewerMessage({
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE,
      delimiter: ",",
      collapseDelimiters: "yes",
    })).toBeNull();

    expect(decodeViewerToHostMessage({
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE,
      delimiter: "\\t",
      collapseDelimiters: false,
    })).toEqual({
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE,
      delimiter: "\\t",
      collapseDelimiters: false,
    });
    expect(decodeViewerToHostMessage({
      type: INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE,
      delimiter: "\\t",
      collapseDelimiters: 1,
    })).toBeNull();
  });
});
