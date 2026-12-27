// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import * as api from "../api";
import type { BmNode } from "../api";
import * as promptModule from "../shared/prompt";
import { FavBar, type BookmarkStore } from "./favbar";
import { MENU_ICON } from "../shared/menu-icons";

function mount(
  initial: BmNode[] = [],
  storeOverrides: Partial<BookmarkStore> = {},
  onError: (error: unknown) => Promise<void> = async () => {},
) {
  document.body.innerHTML = `<div id="favbar"></div><div id="dropdown" hidden></div>`;
  const saved: BmNode[][] = [];
  const store: BookmarkStore = {
    load: async () => initial,
    save: async (nodes) => { saved.push(structuredClone(nodes)); },
    isDirectory: async (path) => !path.split("/").pop()!.includes("."),
    ...storeOverrides,
  };
  const opened: { path: string; newTab: boolean; favoriteLabel?: string }[] = [];
  const openedInNewWindow: string[] = [];
  const addedGroups: { path: string; kind: "file" | "folder"; favoriteLabel?: string }[][] = [];
  const renamed: { path: string; oldName: string; newName: string }[] = [];
  const removed: { path: string; name: string }[][] = [];
  const favbar = new FavBar(
    document.getElementById("favbar")!,
    {
      onOpen: (path, newTab, favoriteLabel) => { opened.push({ path, newTab, favoriteLabel }); },
      onOpenInNewWindow: (path) => { openedInNewWindow.push(path); },
      onAddGroupToTabs: (items) => addedGroups.push(items),
      onFavoriteRenamed: (path, oldName, newName) => renamed.push({ path, oldName, newName }),
      onFavoritesRemoved: (items) => removed.push(items),
      revealInExplorer: (path, isDir) => api.revealInExplorer(path, isDir),
      onError,
      currentFile: () => "C:/work/memo.txt",
    },
    store
  );
  return { favbar, saved, opened, openedInNewWindow, addedGroups, renamed, removed };
}

// jsdom は elementFromPoint / レイアウトを持たないので、落とし先とその矩形を差し替える
function dragOnto(from: HTMLElement, to: HTMLElement, ratio: number) {
  const rect = { left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20 };
  to.getBoundingClientRect = () => ({ ...rect, x: 0, y: 0, toJSON: () => "" });
  document.elementFromPoint = () => to;
  const at = (type: string, x: number) =>
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: rect.height * ratio });
  from.dispatchEvent(at("pointerdown", 0));
  window.dispatchEvent(at("pointermove", rect.width * ratio));
  window.dispatchEvent(at("pointerup", rect.width * ratio));
}

describe("Feature: FavBar", () => {
  // Given: 注入ストアが`memo.txt`を返し、保存結果を記録する
  // When: `init()`後に`addExternal("C:/work/notes/")`
  // Then: 保存1回、kindが`file,directory`、button数2
  it("Scenario: 保存も読込みも注入されたストアだけを使う", async () => {
    const { favbar, saved } = mount([{ kind: "file", name: "memo.txt", path: "C:/memo.txt" }]);
    await favbar.init();
    expect(document.querySelectorAll("#favbar button")).toHaveLength(1);

    await favbar.addExternal("C:/work/notes/");
    expect(saved).toHaveLength(1);
    expect(saved[0].map((node) => node.kind)).toEqual(["file", "directory"]);
    expect(document.querySelectorAll("#favbar button")).toHaveLength(2);
  });

  // Given: 現在ファイルが`C:/work/memo.txt`、お気に入り空
  // When: `init()`後に`addCurrent()`
  // Then: `{kind:"file",name:"memo.txt",path:"C:/work/memo.txt"}`を保存
  it("Scenario: 現在のファイルを追加すると末尾の区切りを落とす", async () => {
    const { favbar, saved } = mount([]);
    await favbar.init();
    await favbar.addCurrent();
    expect(saved[0]).toEqual([{ kind: "file", name: "memo.txt", path: "C:/work/memo.txt" }]);
  });

  // Given: 初回saveが`disk full`で失敗し、次回saveは成功する
  // When: 失敗追加後に`C:/success.txt`を追加
  // Then: 保存内容は`base,success.txt`、button数2
  it("Scenario: 保存失敗した追加を次の成功操作へ混入させない", async () => {
    const persisted: BmNode[][] = [];
    const save = vi.fn()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockImplementationOnce(async (nodes: BmNode[]) => {
        persisted.push(structuredClone(nodes));
      });
    const { favbar } = mount(
      [{ kind: "file", name: "base", path: "C:/base.txt" }],
      { save },
    );
    await favbar.init();

    await expect(favbar.addExternal("C:/failed.txt")).rejects.toThrow("disk full");
    await favbar.addExternal("C:/success.txt");

    expect(persisted[0].map((node) => node.name)).toEqual(["base", "success.txt"]);
    expect(document.querySelectorAll("#favbar button")).toHaveLength(2);
  });

  // Given: お気に入りが`a`,`b`の順
  // When: `a`を`b`の末尾へドラッグ
  // Then: 保存順が`b,a`
  it("Scenario: ドラッグで並べ替えできる", async () => {
    const { favbar, saved } = mount([
      { kind: "file", name: "a", path: "C:/a.txt" },
      { kind: "file", name: "b", path: "C:/b.txt" },
    ]);
    await favbar.init();
    const [a, b] = document.querySelectorAll<HTMLButtonElement>("#favbar button");
    dragOnto(a, b, 0.9);
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].map((node) => node.name)).toEqual(["b", "a"]);
  });

  // Given: お気に入りが`a`だけ
  // When: `a`自身へドラッグ後にクリック
  // Then: 保存も`onOpen`も発生しない
  it("Scenario: ドラッグ直後のクリックは開かない", async () => {
    const { favbar, saved, opened } = mount([{ kind: "file", name: "a", path: "C:/a.txt" }]);
    await favbar.init();
    const a = document.querySelector<HTMLButtonElement>("#favbar button")!;
    dragOnto(a, a, 0.4);
    a.click();
    expect(saved).toEqual([]);
    expect(opened).toEqual([]);
  });

  // Given: お気に入りのドラッグ中でゴースト要素が表示されている
  // When: OSから pointercancel を受け取る
  // Then: ドラッグ状態、ゴースト、windowイベントを後始末する
  it("Scenario: pointercancel時にドラッグを後始末する", async () => {
    const { favbar } = mount([{ kind: "file", name: "a", path: "C:/a.txt" }]);
    await favbar.init();
    const a = document.querySelector<HTMLButtonElement>("#favbar button")!;
    a.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 20, clientY: 0 }));
    expect(document.querySelector(".fav-ghost")).not.toBeNull();

    window.dispatchEvent(new Event("pointercancel"));

    expect(document.querySelector(".fav-ghost")).toBeNull();
  });

  // Given: お気に入りのドラッグ中でゴースト要素が表示されている
  // When: ウィンドウのblurを受け取る
  // Then: ドラッグ状態とゴーストを後始末する
  it("Scenario: window blur時にドラッグを後始末する", async () => {
    const { favbar } = mount([{ kind: "file", name: "a", path: "C:/a.txt" }]);
    await favbar.init();
    const a = document.querySelector<HTMLButtonElement>("#favbar button")!;
    a.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 20, clientY: 0 }));
    expect(document.querySelector(".fav-ghost")).not.toBeNull();

    window.dispatchEvent(new Event("blur"));

    expect(document.querySelector(".fav-ghost")).toBeNull();
  });

  // Given: 空group`g`とfile`a`がトップレベルにある
  // When: `a`をgroup中央へドラッグ
  // Then: `g.children`に`a`が入り、トップレベルから外れる
  it("Scenario: グループの中央へ落とすと子になる", async () => {
    const { favbar, saved } = mount([
      { kind: "group", name: "g", children: [] },
      { kind: "file", name: "a", path: "C:/a.txt" },
    ]);
    await favbar.init();
    const [group, file] = document.querySelectorAll<HTMLButtonElement>("#favbar button");
    dragOnto(file, group, 0.5);
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual([
      { kind: "group", name: "g", children: [{ kind: "file", name: "a", path: "C:/a.txt" }] },
    ]);
  });

  // Given: `memo.txt`がお気に入りにある
  // When: buttonをクリック
  // Then: `onOpen("C:/memo.txt", true)`を呼ぶ
  it("Scenario: 左クリックは新規タブで開く", async () => {
    const { favbar, opened } = mount([{ kind: "file", name: "memo.txt", path: "C:/memo.txt" }]);
    await favbar.init();
    document.querySelector<HTMLButtonElement>("#favbar button")!.click();
    expect(opened).toEqual([{ path: "C:/memo.txt", newTab: true, favoriteLabel: "memo.txt" }]);
  });

  // Given: お気に入りバーが初期化されている
  // When: dispose()後にバーの空白を右クリックする
  // Then: 解除済みのイベントからメニューを開かない
  it("Scenario: disposeでお気に入りバーのイベントを解除する", async () => {
    const { favbar } = mount([]);
    await favbar.init();
    const host = document.getElementById("favbar")!;
    favbar.dispose();

    host.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));

    expect(document.getElementById("dropdown")!.hidden).toBe(true);
  });

  // Given: group直下にfile`a`とdirectory`src`、nested groupに`b`がある
  // When: groupのコンテキストメニューから一括追加
  // Then: `a`と`src`だけをタブ追加
  it("Scenario: グループ直下の項目だけをタブへ一括追加する", async () => {
    const { favbar, addedGroups } = mount([{
      kind: "group",
      name: "work",
      children: [
        { kind: "file", name: "a", path: "C:/a.txt" },
        { kind: "directory", name: "src", path: "C:/src" },
        { kind: "group", name: "nested", children: [
          { kind: "file", name: "b", path: "C:/b.txt" },
        ] },
      ],
    }]);
    await favbar.init();
    document.querySelector<HTMLButtonElement>("#favbar button")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true })
    );
    expect([...document.querySelectorAll("#dropdown .dd-label")].map((label) => label.textContent))
      .toEqual(["直下の項目をタブに一括追加", "パスを追加...", "グループを追加...", "移動 ▸", "削除"]);
    expect(document.querySelectorAll("#dropdown .dd-sep")).toHaveLength(3);
    const groupIcons = [
      ["直下の項目をタブに一括追加", MENU_ICON.addGroupTabs],
      ["パスを追加...", MENU_ICON.addPath],
      ["グループを追加...", MENU_ICON.addGroup],
      ["移動 ▸", MENU_ICON.move],
      ["削除", MENU_ICON.delete],
    ] as const;
    for (const [label, icon] of groupIcons) {
      const menuItem = [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
        .find((element) => element.textContent === label);
      expect(menuItem?.querySelector(`.${icon}`), label).not.toBeNull();
    }
    const item = [...document.querySelectorAll<HTMLElement>("#dropdown > div")]
      .find((element) => element.textContent === "直下の項目をタブに一括追加")!;
    item.click();

    expect(addedGroups).toEqual([[
      { path: "C:/a.txt", kind: "file", favoriteLabel: "a" },
      { path: "C:/src", kind: "folder", favoriteLabel: "src" },
    ]]);
  });

  // Given: file`memo.txt`とdirectory`docs`がある
  // When: 各Explorer項目をクリック
  // Then: デフォルト設定項目なし、`reveal`にfile=`false`、directory=`true`
  it("Scenario: お気に入りのファイルとフォルダをExplorerで開き、デフォルト設定項目を表示しない", async () => {
    const reveal = vi.spyOn(api, "revealInExplorer").mockResolvedValue();
    try {
      const { favbar } = mount([
        { kind: "file", name: "memo.txt", path: "C:/memo.txt" },
        { kind: "directory", name: "docs", path: "C:/docs" },
      ]);
      await favbar.init();
      const buttons = document.querySelectorAll<HTMLButtonElement>("#favbar button");

      buttons[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      expect([...document.querySelectorAll("#dropdown .dd-label")].map((label) => label.textContent))
      .toEqual(["エクスプローラで開く", "新規タブで開く", "新規ウィンドウで開く", "編集...", "移動 ▸", "削除"]);
      expect(document.querySelectorAll("#dropdown .dd-sep")).toHaveLength(3);
      const firstSeparator = document.querySelector<HTMLElement>("#dropdown .dd-sep");
      expect(firstSeparator?.previousElementSibling?.textContent).toBe("エクスプローラで開く");
      expect(firstSeparator?.nextElementSibling?.textContent).toBe("新規タブで開く");
      const itemIcons = [
        ["エクスプローラで開く", MENU_ICON.explorer],
        ["新規タブで開く", MENU_ICON.newTab],
        ["新規ウィンドウで開く", MENU_ICON.newWindow],
        ["編集...", MENU_ICON.rename],
        ["移動 ▸", MENU_ICON.move],
        ["削除", MENU_ICON.delete],
      ] as const;
      for (const [label, icon] of itemIcons) {
        const menuItem = [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
          .find((element) => element.textContent === label);
        expect(menuItem?.querySelector(`.${icon}`), label).not.toBeNull();
      }
      expect([...document.querySelectorAll("#dropdown .dd-label")].map((label) => label.textContent))
        .not.toContain("デフォルトに設定");
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
        .find((item) => item.textContent === "エクスプローラで開く")?.click();

      buttons[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
        .find((item) => item.textContent === "エクスプローラで開く")?.click();
      await vi.waitFor(() => expect(reveal).toHaveBeenCalledTimes(2));

      expect(reveal).toHaveBeenNthCalledWith(1, "C:/memo.txt", false);
      expect(reveal).toHaveBeenNthCalledWith(2, "C:/docs", true);
    } finally {
      reveal.mockRestore();
    }
  });

  // Given: お気に入りのExplorer起動が Error("explorer failed") で失敗する
  // When: ファイルのコンテキストメニューから「エクスプローラで開く」を実行する
  // Then: onErrorへ失敗したErrorを渡す
  it("Scenario: お気に入りのExplorer起動失敗をエラー通知する", async () => {
    const reveal = vi.spyOn(api, "revealInExplorer").mockRejectedValueOnce(new Error("explorer failed"));
    const onError = vi.fn(async () => {});
    try {
      const { favbar } = mount([
        { kind: "file", name: "memo.txt", path: "C:/memo.txt" },
      ], {}, onError);
      await favbar.init();
      document.querySelector<HTMLButtonElement>("#favbar button")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true }),
      );
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
        .find((item) => item.textContent === "エクスプローラで開く")?.click();

      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
    } finally {
      reveal.mockRestore();
    }
  });

  // Feature: お気に入りグループの項目右クリック時の表示維持
  // Scenario: グループ内の項目を右クリックしても開いていたグループメニューを維持し、操作後に両方閉じる
  // Given: お気に入りグループ「仕事」の中に `a.txt` と `b.txt` がある
  // When: グループを開いて `a.txt` を右クリックし、コンテキストメニューから「新規タブで開く」を実行する
  // Then: 右クリック直後はグループメニューの項目が残ったままコンテキストメニューが重なり、操作実行後は両方閉じる
  it("Scenario: グループ内項目の右クリックでグループメニューを閉じずにコンテキストメニューを重ねる", async () => {
    const { favbar, opened } = mount([
      {
        kind: "group",
        name: "仕事",
        children: [
          { kind: "file", name: "a.txt", path: "C:/work/a.txt" },
          { kind: "file", name: "b.txt", path: "C:/work/b.txt" },
        ],
      },
    ]);
    await favbar.init();

    document.querySelector<HTMLButtonElement>("#favbar button")!.click();
    const dropdown = document.getElementById("dropdown")!;
    const groupItemA = [...dropdown.querySelectorAll<HTMLElement>(":scope > .dd-item")]
      .find((item) => item.textContent === "a.txt")!;
    groupItemA.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));

    expect(dropdown.hidden).toBe(false);
    expect([...dropdown.querySelectorAll<HTMLElement>(":scope > .dd-item")].map((item) => item.textContent))
      .toEqual(["a.txt", "b.txt"]);
    const contextMenu = dropdown.querySelector<HTMLElement>(".dd-context-menu");
    expect(contextMenu).not.toBeNull();
    const openNewTab = [...contextMenu!.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "新規タブで開く");
    expect(openNewTab).toBeDefined();

    openNewTab!.click();

    expect(opened).toEqual([{ path: "C:/work/a.txt", newTab: true, favoriteLabel: "a.txt" }]);
    expect(dropdown.hidden).toBe(true);
    expect(dropdown.childElementCount).toBe(0);
  });

  // Feature: お気に入りからタブを開く際の登録名引き渡し
  // Scenario: 左クリック・中クリック・グループ子項目クリック・右クリック新規タブで登録名を渡す
  // Given: お気に入り "仕事メモ" とグループ内 "資料" がある
  // When: 各操作を実行する
  // Then: いずれも onOpen の第3引数に登録名が渡される
  it("Scenario: すべての開く経路でお気に入りの登録名を渡す", async () => {
    const { favbar, opened } = mount([
      { kind: "file", name: "仕事メモ", path: "C:/work/memo.txt" },
      {
        kind: "group",
        name: "g",
        children: [{ kind: "directory", name: "資料", path: "C:/work/docs" }],
      },
    ]);
    await favbar.init();
    const [fileBtn, groupBtn] = document.querySelectorAll<HTMLButtonElement>("#favbar button");

    fileBtn.click();
    fileBtn.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true }));
    groupBtn.click();
    [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
      .find((el) => el.textContent === "資料")!.click();

    expect(opened).toEqual([
      { path: "C:/work/memo.txt", newTab: true, favoriteLabel: "仕事メモ" },
      { path: "C:/work/memo.txt", newTab: true, favoriteLabel: "仕事メモ" },
      { path: "C:/work/docs", newTab: true, favoriteLabel: "資料" },
    ]);
  });

  // Feature: お気に入り編集・削除のタブ追従通知
  // Scenario: 表示名変更・パス変更・単体削除・グループ削除の保存成功後にのみ通知する
  // Given: 単体項目とネストグループを持つお気に入りがある
  // When: 編集（名前変更・パス変更・保存失敗）と削除（グループ削除・保存失敗）を実行する
  // Then: 保存成功時のみ適切なコールバックが呼ばれ、失敗時は呼ばれない
  it("Scenario: お気に入りの編集・削除の保存成功後にのみタブ追従通知する", async () => {
    const promptSpy = vi.spyOn(promptModule, "promptFields");
    try {
      let shouldFailSave = false;
      const { favbar, renamed, removed } = mount([
        { kind: "file", name: "旧名", path: "C:/work/a.txt" },
        {
          kind: "group",
          name: "g",
          children: [
            { kind: "file", name: "子1", path: "C:/work/c1.txt" },
            { kind: "group", name: "sub", children: [{ kind: "directory", name: "子2", path: "C:/work/c2" }] },
          ],
        },
      ], {
        save: async () => {
          if (shouldFailSave) throw new Error("save failed");
        },
      });
      await favbar.init();

      // 保存失敗時は通知しない
      shouldFailSave = true;
      promptSpy.mockResolvedValueOnce(["失敗名", "C:/work/a.txt"]);
      document.querySelectorAll<HTMLButtonElement>("#favbar button")[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")].find((el) => el.textContent === "編集...")!.click();
      await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 0));
      expect(renamed).toEqual([]);

      // 表示名変更成功（表記差の同一パス）
      shouldFailSave = false;
      promptSpy.mockResolvedValueOnce(["新名", "c:/WORK/a.txt"]);
      document.querySelectorAll<HTMLButtonElement>("#favbar button")[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")].find((el) => el.textContent === "編集...")!.click();
      await vi.waitFor(() => expect(renamed).toEqual([{ path: "C:/work/a.txt", oldName: "旧名", newName: "新名" }]));

      // パス変更成功 → 旧パス・旧名の解除通知
      promptSpy.mockResolvedValueOnce(["新名", "C:/work/b.txt"]);
      document.querySelectorAll<HTMLButtonElement>("#favbar button")[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")].find((el) => el.textContent === "編集...")!.click();
      await vi.waitFor(() => expect(removed).toEqual([[{ path: "c:/WORK/a.txt", name: "新名" }]]));

      // グループ削除成功 → 全子孫を解除通知
      document.querySelectorAll<HTMLButtonElement>("#favbar button")[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")].find((el) => el.textContent === "削除")!.click();
      await vi.waitFor(() => expect(removed).toHaveLength(2));
      expect(removed[1]).toEqual([
        { path: "C:/work/c1.txt", name: "子1" },
        { path: "C:/work/c2", name: "子2" },
      ]);
    } finally {
      promptSpy.mockRestore();
    }
  });
});
