import { describe, expect, it, vi } from "vitest";
import { openFilesInDiff } from "./diff-launcher";
import { initialSession, type DocumentSession } from "../document/session";

function makeSession(selectedRelPath: string): DocumentSession {
  return {
    ...initialSession(),
    displayPath: `C:\\work\\${selectedRelPath}`,
    savePath: `C:\\work\\${selectedRelPath}`,
    folderRoot: "C:\\work",
    selectedRelPath,
  };
}

describe("Feature: ツリー選択からのDiff起動", () => {
  // Feature: ツリー選択からのDiff起動
  // Scenario: 第1ファイル切替中にタブが変わったらDiff起動を中断する
  // Given: navigateTreeEntry の実行中に activeTabId が tab-1 から tab-2 へ切り替わる
  // When: openFilesInDiff("a.txt", "b.txt", ports) を呼ぶ
  // Then: setDiffTargetEntry も openDiffPreview も呼ばれない
  it("Scenario: aborts diff launch if active tab changes during navigation", async () => {
    let activeTabId: string | null = "tab-1";
    const setDiffTargetEntry = vi.fn(async () => "C:\\work\\b.txt");
    const openDiffPreview = vi.fn();

    await openFilesInDiff("a.txt", "b.txt", {
      isDiffEnabled: () => true,
      getActiveTabId: () => activeTabId,
      getCurrentSession: () => makeSession("a.txt"),
      navigateTreeEntry: async () => {
        activeTabId = "tab-2";
        return true;
      },
      setDiffTargetEntry,
      openDiffPreview,
    });

    expect(setDiffTargetEntry).not.toHaveBeenCalled();
    expect(openDiffPreview).not.toHaveBeenCalled();
  });

  // Feature: ツリー選択からのDiff起動
  // Scenario: タブと選択ファイルが維持されたとき第2ファイルを比較先にしてDiffを開く
  // Given: activeTabId と selectedRelPath が一致したまま遷移とターゲット設定が成功する
  // When: openFilesInDiff("a.txt", "b.txt", ports) を呼ぶ
  // Then: openDiffPreview が対象セッションと比較先パスで呼ばれる
  it("Scenario: opens diff preview when navigation and target resolution stay current", async () => {
    const session = makeSession("a.txt");
    const openDiffPreview = vi.fn();

    await openFilesInDiff("a.txt", "b.txt", {
      isDiffEnabled: () => true,
      getActiveTabId: () => "tab-1",
      getCurrentSession: () => session,
      navigateTreeEntry: async () => true,
      setDiffTargetEntry: async () => "C:\\work\\b.txt",
      openDiffPreview,
    });

    expect(openDiffPreview).toHaveBeenCalledWith(session, "a.txt", "C:\\work\\b.txt");
  });
});
