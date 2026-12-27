import { describe, expect, it } from "vitest";
import { isStoredTab, isStoredTabs, normalizeStoredTabs } from "./stored-tabs";

const tab = (overrides: Record<string, unknown> = {}) => ({
  id: "tab-1",
  path: "memo.txt",
  kind: "file",
  label: "memo",
  ...overrides,
});

describe("Feature: 保存タブの検証", () => {
  // Scenario: 仮保存パスの状態を検証して再開タブ全体の破損を防ぐ
  // Given: ＋由来・取得失敗・従来タブと不正な候補の保存データ
  // When: 保存タブを検証する
  // Then: 文字列・null・未指定だけ受理する
  it("Scenario: 仮保存パスの型を検証する", () => {
    for (const draftSavePath of ["C:\\notes\\memo.txt", null, undefined]) {
      expect(isStoredTab(tab({ path: null, kind: "blank", draftSavePath }))).toBe(true);
    }
    for (const draftSavePath of [42, true, {}]) {
      expect(isStoredTab(tab({ path: null, kind: "blank", draftSavePath }))).toBe(false);
    }
  });
  // Given: 必須項目と任意の位置情報を持つStoredTab
  // When: isStoredTabを呼ぶ
  // Then: 正しいタブだけを受理する
  it("Scenario: 正しいStoredTabを受理する", () => {
    expect(isStoredTab(tab({
      draftDirectory: "C:\\Users\\sample\\Desktop",
      goto: { line: 2, col: 3 },
      selectedRelPath: "memo.txt",
      selectedLine: 2,
      fileTreeWidth: 280,
    }))).toBe(true);
  });

  // Given: goto、selectedLine、kindが不正なStoredTab
  // When: isStoredTabを呼ぶ
  // Then: 不正なタブを拒否する
  it("Scenario: 整数でない位置や未知のkindを拒否する", () => {
    expect(isStoredTab(tab({ goto: { line: -1, col: 0 } }))).toBe(false);
    expect(isStoredTab(tab({ draftDirectory: 1 }))).toBe(false);
    expect(isStoredTab(tab({ selectedLine: Number.NaN }))).toBe(false);
    expect(isStoredTab(tab({ fileTreeWidth: "280" }))).toBe(false);
    expect(isStoredTab(tab({ kind: "unknown" }))).toBe(false);
  });

  // Given: 再開タブの一つに不正なfileTreeWidthやfileTreeSortがある
  // When: normalizeStoredTabsを呼ぶ
  // Then: 不正な項目だけを捨て、有効な項目とタブ自体は保持する
  it("Scenario: 不正なタブ別幅だけを除去して再開タブを保持する", () => {
    expect(normalizeStoredTabs({
      tabs: [
        tab({ fileTreeWidth: "280" }),
        tab({ id: "tab-2", fileTreeWidth: 320 }),
      ],
      activeId: "tab-1",
    })).toEqual({
      tabs: [
        tab(),
        tab({ id: "tab-2", fileTreeWidth: 320 }),
      ],
      activeId: "tab-1",
    });
  });

  // Feature: タブ別ソート設定の保存検証
  // Scenario: 正当なfileTreeSortを受理し、不正なfileTreeSortだけを除去する
  // Given: 有効なfileTreeSortと不正なfileTreeSort（有効なfileTreeWidth併存）
  // When: isStoredTabとnormalizeStoredTabsを呼ぶ
  // Then: 有効値を受理し、不正なfileTreeSortだけを除去してfileTreeWidthは残す
  it("Scenario: fileTreeSortを検証し不正値のみを個別除去する", () => {
    expect(isStoredTab(tab({ kind: "folder", fileTreeSort: { column: "size", direction: "desc" } }))).toBe(true);
    expect(isStoredTab(tab({ kind: "folder", fileTreeSort: { column: "invalid", direction: "desc" } }))).toBe(false);
    expect(normalizeStoredTabs({
      tabs: [
        tab({ kind: "folder", fileTreeWidth: 300, fileTreeSort: { column: "invalid", direction: "desc" } }),
        tab({ id: "tab-2", kind: "folder", fileTreeWidth: "bad", fileTreeSort: { column: "modified", direction: "asc" } }),
      ],
      activeId: "tab-1",
    })).toEqual({
      tabs: [
        tab({ kind: "folder", fileTreeWidth: 300 }),
        tab({ id: "tab-2", kind: "folder", fileTreeSort: { column: "modified", direction: "asc" } }),
      ],
      activeId: "tab-1",
    });
  });

  // Given: 有効なタブ配列と無効なactiveId
  // When: isStoredTabsを呼ぶ
  // Then: activeIdの型も含めて全体を検証する
  it("Scenario: StoredTabs全体の構造を検証する", () => {
    expect(isStoredTabs({ tabs: [tab()], activeId: "tab-1" })).toBe(true);
    expect(isStoredTabs({ tabs: [tab({ id: 1 })], activeId: "tab-1" })).toBe(false);
    expect(isStoredTabs({ tabs: [tab()], activeId: 1 })).toBe(false);
  });

  // Feature: プライバシーモードのタブ単位保存検証
  // Scenario: 有効なbooleanのprivacyModeを受理し、不正な値だけを個別除去する
  // Given: privacyMode が true / false / undefined / "invalid" のタブ
  // When: isStoredTab と normalizeStoredTabs を呼ぶ
  // Then: boolean と undefined のみ受理し、不正な privacyMode は除去して他項目を保持する
  it("Scenario: privacyModeを検証し不正値のみを個別除去する", () => {
    expect(isStoredTab(tab({ privacyMode: true }))).toBe(true);
    expect(isStoredTab(tab({ privacyMode: false }))).toBe(true);
    expect(isStoredTab(tab({ privacyMode: undefined }))).toBe(true);
    expect(isStoredTab(tab({ privacyMode: "on" }))).toBe(false);
    expect(normalizeStoredTabs({
      tabs: [
        tab({ privacyMode: "on" }),
        tab({ id: "tab-2", privacyMode: true }),
      ],
      activeId: "tab-1",
    })).toEqual({
      tabs: [
        tab(),
        tab({ id: "tab-2", privacyMode: true }),
      ],
      activeId: "tab-1",
    });
  });

  // Feature: お気に入りタブ名の保存検証
  // Scenario: 有効なfavoriteLabelを受理し、不正なfavoriteLabelだけを個別除去する
  // Given: favoriteLabel が "仕事メモ" / undefined / "" / 123 のタブデータ
  // When: isStoredTab と normalizeStoredTabs を呼ぶ
  // Then: 非空文字列と undefined のみ受理し、"" と 123 は favoriteLabel だけを除去して他項目とタブを保持する
  it("Scenario: favoriteLabelを検証し不正値のみを個別除去する", () => {
    expect(isStoredTab(tab({ favoriteLabel: "仕事メモ" }))).toBe(true);
    expect(isStoredTab(tab({ favoriteLabel: undefined }))).toBe(true);
    expect(isStoredTab(tab({ favoriteLabel: "" }))).toBe(false);
    expect(isStoredTab(tab({ favoriteLabel: 123 }))).toBe(false);
    expect(normalizeStoredTabs({
      tabs: [
        tab({ favoriteLabel: "" }),
        tab({ id: "tab-2", favoriteLabel: 123, fileTreeWidth: 280 }),
        tab({ id: "tab-3", favoriteLabel: "仕事メモ" }),
      ],
      activeId: "tab-1",
    })).toEqual({
      tabs: [
        tab(),
        tab({ id: "tab-2", fileTreeWidth: 280 }),
        tab({ id: "tab-3", favoriteLabel: "仕事メモ" }),
      ],
      activeId: "tab-1",
    });
  });

  // Feature: 手動タブ名の保存検証
  // Scenario: 有効なcustomLabelを受理し、不正なcustomLabelだけを個別除去する
  // Given: customLabel が "作業中" / undefined / "" / "   " / 123 のタブデータ
  // When: isStoredTab と normalizeStoredTabs を呼ぶ
  // Then: 空白以外の文字を含む文字列と undefined のみ受理し、不正値だけ除去して他項目とタブを保持する
  it("Scenario: customLabelを検証し不正値のみを個別除去する", () => {
    expect(isStoredTab(tab({ customLabel: "作業中" }))).toBe(true);
    expect(isStoredTab(tab({ customLabel: undefined }))).toBe(true);
    expect(isStoredTab(tab({ customLabel: "" }))).toBe(false);
    expect(isStoredTab(tab({ customLabel: "   " }))).toBe(false);
    expect(isStoredTab(tab({ customLabel: 123 }))).toBe(false);
    expect(normalizeStoredTabs({
      tabs: [
        tab({ customLabel: "" }),
        tab({ id: "tab-2", customLabel: "   ", fileTreeWidth: 280 }),
        tab({ id: "tab-3", customLabel: 123 }),
        tab({ id: "tab-4", customLabel: "作業中" }),
      ],
      activeId: "tab-1",
    })).toEqual({
      tabs: [
        tab(),
        tab({ id: "tab-2", fileTreeWidth: 280 }),
        tab({ id: "tab-3" }),
        tab({ id: "tab-4", customLabel: "作業中" }),
      ],
      activeId: "tab-1",
    });
  });
});
