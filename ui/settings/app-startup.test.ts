import { describe, expect, it, vi } from "vitest";
import { runAppStartup, type AppStartupPorts } from "./app-startup";

describe("Feature: アプリ起動順序の保証", () => {
  // Feature: アプリ起動順序の保証
  // Scenario: TabManager をウィンドウ表示前に生成し、表示後にタブ復元・お気に入り読込の順で初期化する
  // Given: 各ステップの呼び出し順を記録する AppStartupPorts
  // When: runAppStartup(ports) を実行する
  // Then: createTabs → syncWindowState → showWindow → initTabs → initFavbar → bindPostStartupListeners → finish の順に実行される
  it("Scenario: creates tabs before showing window and initializes tabs before favbar", async () => {
    const order: string[] = [];
    const ports: AppStartupPorts = {
      createTabs: () => { order.push("createTabs"); },
      syncWindowState: async () => { order.push("syncWindowState"); },
      showWindow: async () => { order.push("showWindow"); },
      initTabs: async () => { order.push("initTabs"); },
      initFallbackTabs: async () => { order.push("initFallbackTabs"); },
      initFavbar: async () => { order.push("initFavbar"); },
      bindPostStartupListeners: async () => { order.push("bindPostStartupListeners"); },
      finish: () => { order.push("finish"); },
      reportError: vi.fn(async () => {}),
    };

    await runAppStartup(ports);

    expect(order).toEqual([
      "createTabs",
      "syncWindowState",
      "showWindow",
      "initTabs",
      "initFavbar",
      "bindPostStartupListeners",
      "finish",
    ]);
    expect(ports.reportError).not.toHaveBeenCalled();
  });

  // Feature: アプリ起動順序の保証
  // Scenario: タブ復元が失敗しても空タブへフォールバックしお気に入り読込とリスナ登録を継続する
  // Given: initTabs が reject する AppStartupPorts
  // When: runAppStartup(ports) を実行する
  // Then: エラー報告後に initFallbackTabs が呼ばれ、initFavbar / bindPostStartupListeners / finish まで完走する
  it("Scenario: falls back to blank tabs when initTabs fails and completes startup", async () => {
    const order: string[] = [];
    const reportError = vi.fn(async (title: string) => { order.push(`error:${title}`); });
    const ports: AppStartupPorts = {
      createTabs: () => { order.push("createTabs"); },
      syncWindowState: async () => { order.push("syncWindowState"); },
      showWindow: async () => { order.push("showWindow"); },
      initTabs: async () => {
        order.push("initTabs");
        throw new Error("corrupted tabs");
      },
      initFallbackTabs: async () => { order.push("initFallbackTabs"); },
      initFavbar: async () => { order.push("initFavbar"); },
      bindPostStartupListeners: async () => { order.push("bindPostStartupListeners"); },
      finish: () => { order.push("finish"); },
      reportError,
    };

    await runAppStartup(ports);

    expect(order).toEqual([
      "createTabs",
      "syncWindowState",
      "showWindow",
      "initTabs",
      "error:タブを復元できませんでした",
      "initFallbackTabs",
      "initFavbar",
      "bindPostStartupListeners",
      "finish",
    ]);
  });
});
