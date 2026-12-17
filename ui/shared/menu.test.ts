// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMenuController, showContextMenu, showMenu } from "./menu";
import { MENU_ICON } from "./menu-icons";

describe("Feature: menu", () => {
  beforeEach(() => {
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
  });

  // Given: dropdownが空、親「その他」と子「削除」がある
  // When: 親→子の順にクリック
  // Then: 子表示中は親を保持し、確定後にaction1回・dropdown非表示・子要素0
  it("Scenario: 親メニューを残したままサブメニューを表示し、確定時に閉じる", () => {
    const action = vi.fn();
    const dropdown = document.getElementById("dropdown")!;

    showMenu(0, 0, [{
      label: "その他",
      iconClass: MENU_ICON.more,
      sub: [{ label: "削除", iconClass: MENU_ICON.delete, action }],
    }]);

    dropdown.querySelector<HTMLElement>(".dd-item")!.click();

    expect(dropdown.hidden).toBe(false);
    expect(dropdown.querySelector<HTMLElement>(":scope > .dd-item")?.textContent).toBe("その他 ▸");
    expect(dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item")?.textContent).toBe("削除");

    dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item")!.click();

    expect(action).toHaveBeenCalledOnce();
    expect(dropdown.hidden).toBe(true);
    expect(dropdown.childElementCount).toBe(0);
  });

  // Given: Explorerアイコンを指定したメニュー項目がある
  // When: 共有メニューを表示する
  // Then: アイコン要素がラベルの先頭に装飾用として生成される
  it("Scenario: MenuItemのアイコンを装飾要素として描画する", () => {
    showMenu(0, 0, [{ label: "エクスプローラで開く", iconClass: MENU_ICON.explorer, action: vi.fn() }]);

    const label = document.querySelector<HTMLElement>(".dd-label")!;
    const icon = label.firstElementChild as HTMLElement;
    expect(icon.classList.contains("menu-icon")).toBe(true);
    expect(icon.classList.contains(MENU_ICON.explorer)).toBe(true);
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(label.textContent).toBe("エクスプローラで開く");
  });

  // Given: A→A-1、B→B-1の深いsubmenuがある
  // When: A表示後にBへ切替
  // Then: B-1を表示し、A-1を破棄
  it("Scenario: 深いサブメニューを別項目へ切り替えると古い子孫を破棄する", () => {
    showMenu(0, 0, [{
      label: "親",
      iconClass: MENU_ICON.more,
      sub: [
        { label: "A", iconClass: MENU_ICON.more, sub: [{ label: "A-1", iconClass: MENU_ICON.delete, action: vi.fn() }] },
        { label: "B", iconClass: MENU_ICON.more, sub: [{ label: "B-1", iconClass: MENU_ICON.delete, action: vi.fn() }] },
      ],
    }]);
    const dropdown = document.getElementById("dropdown")!;

    dropdown.querySelector<HTMLElement>(":scope > .dd-item")!.click();
    const firstSubmenu = dropdown.querySelector<HTMLElement>(".dd-submenu")!;
    firstSubmenu.querySelector<HTMLElement>(".dd-item")!.click();
    expect(dropdown.querySelectorAll<HTMLElement>(".dd-submenu")[1].querySelector<HTMLElement>(".dd-item")?.textContent).toBe("A-1");

    firstSubmenu.querySelectorAll<HTMLElement>(".dd-item")[1].click();

    expect(dropdown.querySelectorAll<HTMLElement>(".dd-submenu")[1].querySelector<HTMLElement>(".dd-item")?.textContent).toBe("B-1");
    expect(dropdown.textContent).not.toContain("A-1");
  });

  // Given: contextmenu handlerが`context menu failed`をthrowする
  // When: contextmenuイベントをdispatch
  // Then: dispatchはthrowせず、console.errorにメッセージとError
  it("Scenario: コンテキストメニューの同期例外をイベントの外へ漏らさない", () => {
    const error = new Error("context menu failed");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      showMenu(0, 0, [{
        label: "項目",
        iconClass: MENU_ICON.more,
        action: vi.fn(),
        onContextMenu: () => { throw error; },
      }]);
      const item = document.querySelector<HTMLElement>(".dd-item")!;

      expect(() => item.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))).not.toThrow();
      expect(log).toHaveBeenCalledWith("メニュー操作に失敗しました", error);
    } finally {
      log.mockRestore();
    }
  });

  // Given: メニュー項目のactionが同期例外と非同期例外を発生させる
  // When: それぞれのメニュー項目をクリックする
  // Then: 共通の非同期境界から両方の例外を通知する
  it("Scenario: メニューactionの同期・非同期例外を共通境界から通知する", async () => {
    const syncError = new Error("sync action failed");
    const asyncError = new Error("async action failed");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      showMenu(0, 0, [{
        label: "同期",
        iconClass: MENU_ICON.more,
        action: () => { throw syncError; },
      }]);
      document.querySelector<HTMLElement>(".dd-item")!.click();
      expect(log).toHaveBeenCalledWith("メニュー操作に失敗しました", syncError);

      showMenu(0, 0, [{
        label: "非同期",
        iconClass: MENU_ICON.more,
        action: async () => { throw asyncError; },
      }]);
      document.querySelector<HTMLElement>(".dd-item")!.click();
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith("メニュー操作に失敗しました", asyncError));
    } finally {
      log.mockRestore();
    }
  });

  // Feature: メニュー上の重ね合わせコンテキストメニュー
  // Scenario: 既存メニューを開いたまま別レイヤーでコンテキストメニューを表示し、項目確定で両方閉じる
  // Given: ルートメニューに「項目A」が表示されている
  // When: showContextMenuでコンテキストメニューを開き、その中の「削除」をクリックする
  // Then: 表示中はルートメニューが残ったまま重なり、クリック後はactionが1回呼ばれて両方閉じる
  it("Scenario: showContextMenuは親メニューを閉じずに重なり、操作確定で両方閉じる", () => {
    const action = vi.fn();
    const dropdown = document.getElementById("dropdown")!;
    showMenu(0, 0, [{ label: "項目A", iconClass: MENU_ICON.more, action: vi.fn() }]);

    showContextMenu(10, 10, [{ label: "削除", iconClass: MENU_ICON.delete, action }]);

    expect(dropdown.querySelector<HTMLElement>(":scope > .dd-item")?.textContent).toBe("項目A");
    const ctxItem = dropdown.querySelector<HTMLElement>(".dd-context-menu .dd-item");
    expect(ctxItem?.textContent).toBe("削除");

    ctxItem!.click();
    expect(action).toHaveBeenCalledOnce();
    expect(dropdown.hidden).toBe(true);
    expect(dropdown.childElementCount).toBe(0);
  });

  // Feature: 注入ルートによるメニュー独立制御
  // Scenario: createMenuControllerで任意のルート要素に描画しdisposeでwindowリスナを解除する
  // Given: #dropdown ではない任意の customRoot 要素で生成した MenuController
  // When: showMenu で表示し、外側 mousedown で閉じ、再表示後に dispose を呼ぶ
  // Then: customRoot に描画され、外側クリックで閉じ、dispose 後は DOM 破棄とリスナ解除が完了する
  it("Scenario: renders into an injected root element and cleans up listeners on dispose", () => {
    const customRoot = document.createElement("div");
    document.body.append(customRoot);
    const menu = createMenuController(customRoot);

    menu.showMenu(10, 20, [{ label: "独立項目", iconClass: MENU_ICON.more, action: vi.fn() }]);
    expect(customRoot.hidden).toBe(false);
    expect(customRoot.querySelector(".dd-item")?.textContent).toBe("独立項目");

    window.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(customRoot.hidden).toBe(true);

    menu.showMenu(10, 20, [{ label: "再表示", iconClass: MENU_ICON.more, action: vi.fn() }]);
    menu.dispose();
    expect(customRoot.hidden).toBe(true);
    expect(customRoot.childElementCount).toBe(0);
  });
});
