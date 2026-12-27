// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { buildEditorContextMenuItems } from "./editor-context-menu";
import { MENU_LABELS } from "../shared/menu-labels";

function baseContext() {
  return {
    pos: { line: 0, col: 0 },
    readOnly: false,
    externalFilePath: "C:\\work\\memo.md",
    registeredCommandPath: "C:\\work\\memo.md",
    hasSelection: true,
    isMultiLineLinearSelection: true,
    hasDiagramSupport: true,
    registeredCommandPorts: {
      promptFields: vi.fn(),
      runExternalCommand: vi.fn(),
      openCommandOutputPreview: vi.fn(),
      writeClipboardText: vi.fn(),
    },
    dispatch: (_msg: string, op: () => void | Promise<unknown>) => { void op(); },
    revealInExplorer: vi.fn(),
    openInNewTab: vi.fn(),
    openInNewWindow: vi.fn(),
    openAs: vi.fn(),
    openExternally: vi.fn(),
    togglePreview: vi.fn(),
    undo: vi.fn().mockResolvedValue(undefined),
    copy: vi.fn().mockResolvedValue(undefined),
    paste: vi.fn().mockResolvedValue(undefined),
    deleteSelection: vi.fn().mockResolvedValue(undefined),
    selectAll: vi.fn().mockResolvedValue(undefined),
    insertText: vi.fn().mockResolvedValue(undefined),
    editLinePrefixes: vi.fn().mockResolvedValue(undefined),
    editDiagramAt: vi.fn().mockResolvedValue(undefined),
    getSelectedText: vi.fn().mockResolvedValue("abc"),
    getLinearSelectedText: vi.fn().mockResolvedValue("abc"),
  };
}

describe("Feature: エディタのコンテキストメニュー構築", () => {
  // Given: 保存済みの編集可能文書で複数行選択・図サポートあり
  // When: buildEditorContextMenuItems を呼ぶ
  // Then: ファイル操作・編集・行頭一括編集・図編集・プレビュー・外部アプリが含まれる
  it("Scenario: 保存済み編集可能文書では全項目を正しい構成で並べる", () => {
    const items = buildEditorContextMenuItems(baseContext());
    const labels = items.map((item) => item.label);
    expect(labels).toContain(MENU_LABELS.explorer);
    expect(labels).toContain("元に戻す");
    expect(labels).toContain("行頭の一括編集");
    expect(labels).toContain("図を編集");
    expect(labels).toContain("プレビュー");
    expect(labels).toContain(MENU_LABELS.external);
  });

  // Given: 閲覧専用文書
  // When: buildEditorContextMenuItems を呼ぶ
  // Then: 編集系・行頭一括編集・図編集・登録文字列追加は含まれずコピーとすべて選択は含まれる
  it("Scenario: 閲覧専用文書では編集項目・行頭一括編集・図編集を除外する", () => {
    const items = buildEditorContextMenuItems({ ...baseContext(), readOnly: true });
    const labels = items.map((item) => item.label);
    expect(labels).toContain("コピー");
    expect(labels).toContain("すべて選択");
    expect(labels).not.toContain("元に戻す");
    expect(labels).not.toContain("貼り付け");
    expect(labels).not.toContain("行頭の一括編集");
    expect(labels).not.toContain("図を編集");
    expect(labels).not.toContain("選択範囲を登録文字列に追加");
  });
});
