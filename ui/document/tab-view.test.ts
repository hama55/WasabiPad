// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { RegisteredCommandMenuPorts } from "../settings/registered-command-menu";
import { TabBarView } from "./tab-view";

function makePorts() {
  const writeClipboardText = vi.fn(async (_text: string) => {});
  const registeredCommandPorts: RegisteredCommandMenuPorts = {
    promptFields: vi.fn(async () => null as string[] | null),
    runExternalCommand: vi.fn(async () => {}),
    writeClipboardText,
  };
  return {
    onActivate: vi.fn(),
    onClose: vi.fn(),
    onNewBlank: vi.fn(),
    onKeepOnly: vi.fn(),
    onCloseRight: vi.fn(),
    onCloseSaved: vi.fn(),
    onMove: vi.fn(),
    onDetach: vi.fn(),
    onOpenInNewWindow: vi.fn(),
    onAddFavorite: vi.fn(),
    onRenameTab: vi.fn(),
    onError: vi.fn(),
    revealInExplorer: vi.fn(),
    writeClipboardText,
    registeredCommandPorts,
  };
}

describe("Feature: TabBarView", () => {
  // Given: activeなファイルタブと非activeなフォルダタブ
  // When: TabBarViewへ状態を描画する
  // Then: active状態・未保存表示・タブ種別アイコン・新規タブボタンを表示する
  it("Scenario: タブバーの表示状態をDOMへ反映する", () => {
    const host = document.createElement("div");
    const ports = makePorts();
    const view = new TabBarView(host, ports);

    view.render({
      tabs: [
        { id: "file", path: "C:/memo.md", kind: "file", label: "memo.md" },
        { id: "folder", path: "C:/docs", kind: "folder", label: "docs" },
      ],
      activeId: "file",
      dirty: true,
    });

    expect(host.querySelectorAll(".doc-tab")).toHaveLength(2);
    expect(host.querySelector(".doc-tab[data-tab-id='file']")?.classList.contains("active")).toBe(true);
    expect(host.querySelector("[data-tab-id='file'] .doc-tab-label")?.textContent).toBe("● memo.md");
    expect(host.querySelector("[data-tab-id='folder'] .doc-tab-icon")?.textContent).toBe("📁");
    expect(host.querySelector(".doc-tab-add")?.getAttribute("aria-label")).toBe("新規タブ");
  });

  // Feature: 同一パスのタブ表示
  // Scenario: 同じパスのタブを表示順の連番で区別する
  // Given: 大文字小文字だけが異なる同一パスの2タブがある
  // When: 2タブ目をactiveかつ未保存として描画する
  // Then: 基本名と`(2)`を表示し、StoredTabのlabelは変更しない
  it("Scenario: 同一パスの重複タブを表示上の連番で区別する", () => {
    const host = document.createElement("div");
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    const tabs = [
      { id: "first", path: "C:/memo.md", kind: "file" as const, label: "memo.md" },
      { id: "second", path: "c:/MEMO.md", kind: "file" as const, label: "memo.md" },
    ];

    view.render({ tabs, activeId: "second", dirty: true });

    expect([...host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((label) => label.textContent))
      .toEqual(["memo.md", "● memo.md (2)"]);
    expect(tabs.map((tab) => tab.label)).toEqual(["memo.md", "memo.md"]);
  });

  // Given: 描画済みのタブ
  // When: タブを中クリックする
  // Then: タブのパスをエクスプローラで開く操作だけを親へ通知する
  it("Scenario: 中クリックをエクスプローラ表示へ委譲する", async () => {
    const host = document.createElement("div");
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "file", path: "C:/memo.md", kind: "file", label: "memo.md" }],
      activeId: "file",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("auxclick", {
      button: 1, bubbles: true, cancelable: true,
    }));

    await vi.waitFor(() => expect(ports.revealInExplorer).toHaveBeenCalledWith("C:/memo.md", false));
    expect(ports.onClose).not.toHaveBeenCalled();
    expect(ports.onActivate).not.toHaveBeenCalled();
  });

  // Given: フォルダタブを描画し、エクスプローラ表示が失敗する
  // When: タブを中クリックする
  // Then: イベントを抑止し、フォルダ指定で呼び出し、失敗を通知する
  it("Scenario: フォルダの中クリック失敗を通知する", async () => {
    const host = document.createElement("div");
    const ports = makePorts();
    const error = new Error("explorer failed");
    ports.revealInExplorer.mockRejectedValue(error);
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "folder", path: "C:/docs", kind: "folder", label: "docs" }],
      activeId: "folder",
      dirty: false,
    });

    const event = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(event);

    await vi.waitFor(() => expect(ports.onError).toHaveBeenCalledWith(error, "エクスプローラで開けませんでした"));
    expect(event.defaultPrevented).toBe(true);
    expect(ports.revealInExplorer).toHaveBeenCalledWith("C:/docs", true);
  });

  // Given: パスを持つファイルタブを表示している
  // When: タブの右クリックメニューから新規ウィンドウで開く
  // Then: 現在のタブ情報を新規ウィンドウ操作へ渡す
  it("Scenario: タブを新規ウィンドウで開く", async () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.append(dropdown);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "file", path: "C:/memo.md", kind: "file", label: "memo.md" }],
      activeId: "file",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "新規ウィンドウで開く")!.click();

    await vi.waitFor(() => expect(ports.onOpenInNewWindow).toHaveBeenCalledWith(expect.objectContaining({
      id: "file",
      path: "C:/memo.md",
    })));
  });

  // Feature: タブ右クリックメニューのパスコピー
  // Scenario: ファイルタブの絶対パスをクリップボードへコピーする
  // Given: writeClipboardTextが接続されたC:/work/memo.mdのファイルタブを表示している
  // When: タブの右クリックメニューで「パスをコピー」を実行する
  // Then: 既存項目の順序を保ったまま、C:/work/memo.mdをクリップボード境界へ渡す
  it("Scenario: ファイルタブの絶対パスをコピーする", async () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "file", path: "C:/work/memo.md", kind: "file", label: "memo.md" }],
      activeId: "file",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));

    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-label")].map((item) => item.textContent)).toEqual([
      "エクスプローラで開く",
      "新規ウィンドウで開く",
      "コマンドを登録...",
      "パスをコピー",
      "お気に入りに追加",
      "タブ名を変更...",
      "閉じる",
      "ほかのタブを閉じる",
      "右側のタブを閉じる",
      "保存済みのタブを閉じる",
    ]);
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "パスをコピー")!.click();

    await vi.waitFor(() => expect(ports.writeClipboardText).toHaveBeenCalledWith("C:/work/memo.md"));
  });

  // Feature: タブ右クリックメニューのパスコピー
  // Scenario: フォルダタブの絶対パスをクリップボードへコピーする
  // Given: writeClipboardTextが接続されたC:/work/docsのフォルダタブを表示している
  // When: タブの右クリックメニューで「パスをコピー」を実行する
  // Then: C:/work/docsをクリップボード境界へ渡す
  it("Scenario: フォルダタブの絶対パスをコピーする", async () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "folder", path: "C:/work/docs", kind: "folder", label: "docs" }],
      activeId: "folder",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "パスをコピー")!.click();

    await vi.waitFor(() => expect(ports.writeClipboardText).toHaveBeenCalledWith("C:/work/docs"));
  });

  // Feature: タブ右クリックメニューのパスコピー
  // Scenario: 無題タブではパスコピーを表示しない
  // Given: パスを持たない無題タブを表示している
  // When: 無題タブの右クリックメニューを開く
  // Then: 「パスをコピー」は表示されない
  it("Scenario: 無題タブではパスコピーを表示しない", () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "blank", path: null, kind: "blank", label: "無題" }],
      activeId: "blank",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));

    expect(dropdown.textContent).not.toContain("パスをコピー");
  });

  // Feature: タブ右クリックメニューのパスコピー
  // Scenario: クリップボード書き込み失敗をタブ操作の非同期境界で通知する
  // Given: ファイルタブとwriteClipboardTextがあり、書き込みがError("clipboard failed")でrejectする
  // When: 「パスをコピー」を実行する
  // Then: パスコピー専用のエラー文言と元のErrorをonErrorへ渡す
  it("Scenario: パスコピーの非同期失敗を通知する", async () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const error = new Error("clipboard failed");
    ports.writeClipboardText.mockRejectedValueOnce(error);
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "file", path: "C:/work/memo.md", kind: "file", label: "memo.md" }],
      activeId: "file",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "パスをコピー")!.click();

    await vi.waitFor(() => expect(ports.onError).toHaveBeenCalledWith(error, "パスをコピーできませんでした"));
  });

  // Feature: タブ右クリックメニューのグループ
  // Scenario: Explorerの直下へ区切り線を置く
  // Given: パスを持つファイルタブを表示している
  // When: タブの右クリックメニューを開く
  // Then: 最初の区切り線はExplorerの直後に表示される
  it("Scenario: タブメニューでもExplorerを単独の先頭グループにする", () => {
    const host = document.createElement("div");
    document.body.replaceChildren();
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.append(dropdown);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "file", path: "C:/memo.md", kind: "file", label: "memo.md" }],
      activeId: "file",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));

    const firstSeparator = dropdown.querySelector<HTMLElement>(".dd-sep");
    expect(firstSeparator?.previousElementSibling?.textContent).toBe("エクスプローラで開く");
  });

  // Feature: タブドラッグの中断後始末
  // Scenario: ドラッグ中に pointercancel または blur が起きてもゴーストとリスナーを確実に解除する
  // Given: タブをドラッグ開始してゴースト要素が表示されている
  // When: window に pointercancel または blur イベントが発生し、その後 pointerup が届く
  // Then: ゴースト要素が除去され、移動や切り離しコールバックは呼ばれない
  it.each(["pointercancel", "blur"] as const)(
    "Scenario: タブドラッグ中に %s が起きるとゴーストとリスナーを後始末する",
    (cancelEvent) => {
      const host = document.createElement("div");
      document.body.replaceChildren(host);
      const ports = makePorts();
      const view = new TabBarView(host, ports);
      view.render({
        tabs: [
          { id: "a", path: "C:/a.txt", kind: "file", label: "a.txt" },
          { id: "b", path: "C:/b.txt", kind: "file", label: "b.txt" },
        ],
        activeId: "a",
        dirty: false,
      });

      const origElementFromPoint = document.elementFromPoint;
      document.elementFromPoint = vi.fn(() => null);
      try {
        const tab = host.querySelector<HTMLElement>(".doc-tab")!;
        tab.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 10, clientY: 10, bubbles: true }));
        window.dispatchEvent(new MouseEvent("pointermove", { clientX: 40, clientY: 10 }));
        expect(document.querySelector(".doc-tab-ghost")).not.toBeNull();

        window.dispatchEvent(new Event(cancelEvent));
        expect(document.querySelector(".doc-tab-ghost")).toBeNull();

        window.dispatchEvent(new MouseEvent("pointerup", { clientX: -10, clientY: -10 }));
        expect(ports.onMove).not.toHaveBeenCalled();
        expect(ports.onDetach).not.toHaveBeenCalled();
      } finally {
        document.elementFromPoint = origElementFromPoint;
      }
    },
  );

  // Feature: タブ右クリックメニューのお気に入り追加
  // Scenario: ファイルタブとフォルダタブでお気に入りに追加を表示しパスを渡す
  // Given: onAddFavorite が接続されたファイルタブとフォルダタブを表示している
  // When: それぞれの右クリックメニューで「お気に入りに追加」をクリックする
  // Then: それぞれの tab.path で onAddFavorite が呼ばれる
  it("Scenario: ファイルタブとフォルダタブからパスをお気に入り追加へ渡す", async () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [
        { id: "file", path: "C:/work/memo.md", kind: "file", label: "memo.md" },
        { id: "folder", path: "C:/work/docs", kind: "folder", label: "docs" },
      ],
      activeId: "file",
      dirty: false,
    });

    host.querySelector<HTMLElement>("[data-tab-id='file']")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "お気に入りに追加")!.click();
    await vi.waitFor(() => expect(ports.onAddFavorite).toHaveBeenCalledWith("C:/work/memo.md"));

    host.querySelector<HTMLElement>("[data-tab-id='folder']")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "お気に入りに追加")!.click();
    await vi.waitFor(() => expect(ports.onAddFavorite).toHaveBeenCalledWith("C:/work/docs"));
  });

  // Feature: タブ右クリックメニューのお気に入り追加
  // Scenario: 未保存タブと＋タブではお気に入りに追加を表示しない
  // Given: path が null の未保存タブ（draftSavePath なし／あり）を表示している
  // When: それぞれのタブの右クリックメニューを開く
  // Then: 「お気に入りに追加」は表示されない
  it("Scenario: 未保存タブと＋タブではお気に入りに追加を表示しない", () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [
        { id: "blank", path: null, kind: "blank", label: "無題" },
        { id: "plus", path: null, kind: "blank", label: "無題", draftSavePath: "C:/work/new.txt" },
      ],
      activeId: "blank",
      dirty: false,
    });

    for (const id of ["blank", "plus"]) {
      host.querySelector<HTMLElement>(`[data-tab-id='${id}']`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      expect(dropdown.textContent).not.toContain("お気に入りに追加");
    }
  });

  // Feature: タブ右クリックメニューのお気に入り追加
  // Scenario: お気に入り追加の非同期失敗をエラー境界で通知する
  // Given: onAddFavorite が Error("save failed") で reject するファイルタブ
  // When: 「お気に入りに追加」を実行する
  // Then: onError に元の Error と専用メッセージが渡される
  it("Scenario: お気に入り追加の非同期失敗を通知する", async () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const error = new Error("save failed");
    ports.onAddFavorite.mockRejectedValueOnce(error);
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "file", path: "C:/work/memo.md", kind: "file", label: "memo.md" }],
      activeId: "file",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "お気に入りに追加")!.click();

    await vi.waitFor(() => expect(ports.onError).toHaveBeenCalledWith(error, "お気に入りに追加できませんでした"));
  });

  // Feature: お気に入りタブ名の表示
  // Scenario: favoriteLabelがあるタブは重複番号と未保存マークを付けて表示しlabel自体は変更しない
  // Given: 同一パス C:/memo.md の2タブに favoriteLabel: "仕事" があり、2つ目が active かつ dirty
  // When: TabBarView.render とドラッグ開始を行う
  // Then: 表示ラベルは ["仕事", "● 仕事 (2)"]、ドラッグゴーストは "仕事"、label は "memo.md" のまま、title はパス
  it("Scenario: favoriteLabelを重複番号・未保存マーク・ゴーストへ反映しlabelとtitleを保つ", () => {
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    const tabs = [
      { id: "first", path: "C:/memo.md", kind: "file" as const, label: "memo.md", favoriteLabel: "仕事" },
      { id: "second", path: "c:/MEMO.md", kind: "file" as const, label: "memo.md", favoriteLabel: "仕事" },
    ];

    view.render({ tabs, activeId: "second", dirty: true });

    expect([...host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((el) => el.textContent))
      .toEqual(["仕事", "● 仕事 (2)"]);
    expect(tabs.map((tab) => tab.label)).toEqual(["memo.md", "memo.md"]);
    expect(host.querySelector<HTMLElement>("[data-tab-id='first']")?.title).toBe("C:/memo.md");

    const origElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => null);
    try {
      const first = host.querySelector<HTMLElement>("[data-tab-id='first']")!;
      first.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 10, clientY: 10, bubbles: true }));
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 40, clientY: 10 }));
      expect(document.querySelector(".doc-tab-ghost")?.textContent).toBe("仕事");
      window.dispatchEvent(new Event("blur"));
    } finally {
      document.elementFromPoint = origElementFromPoint;
    }
  });

  // Feature: お気に入りタブ名の表示
  // Scenario: 通常タブとお気に入りタブが同一パスで並ぶ場合もパス基準で連番を振る
  // Given: 同一パス C:/memo.md の通常タブとお気に入りタブ
  // When: TabBarView.render を呼ぶ
  // Then: 表示ラベルは ["memo.md", "仕事 (2)"]
  it("Scenario: 通常タブとお気に入りタブの重複にもパス基準で連番を振る", () => {
    const host = document.createElement("div");
    const ports = makePorts();
    const view = new TabBarView(host, ports);

    view.render({
      tabs: [
        { id: "first", path: "C:/memo.md", kind: "file", label: "memo.md" },
        { id: "second", path: "C:/memo.md", kind: "file", label: "memo.md", favoriteLabel: "仕事" },
      ],
      activeId: "first",
      dirty: false,
    });

    expect([...host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((el) => el.textContent))
      .toEqual(["memo.md", "仕事 (2)"]);
  });

  // Feature: タブ右クリックメニューのタブ名変更
  // Scenario: ファイル・フォルダ・無題・お気に入り由来すべてのタブで「タブ名を変更...」を表示しonRenameTabへIDを渡す
  // Given: onRenameTab が接続された4種別のタブを表示している
  // When: それぞれの右クリックメニューから「タブ名を変更...」をクリックする
  // Then: 各タブの id で onRenameTab が呼ばれる
  it("Scenario: 全種別のタブの右クリックメニューからタブ名変更を実行できる", async () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [
        { id: "file", path: "C:/work/memo.md", kind: "file", label: "memo.md" },
        { id: "folder", path: "C:/work/docs", kind: "folder", label: "docs" },
        { id: "blank", path: null, kind: "blank", label: "無題" },
        { id: "fav", path: "C:/work/fav.md", kind: "file", label: "fav.md", favoriteLabel: "お気に入り" },
      ],
      activeId: "file",
      dirty: false,
    });

    for (const id of ["file", "folder", "blank", "fav"]) {
      host.querySelector<HTMLElement>(`[data-tab-id='${id}']`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      const item = [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
        .find((el) => el.textContent === "タブ名を変更...");
      expect(item).toBeTruthy();
      item!.click();
      await vi.waitFor(() => expect(ports.onRenameTab).toHaveBeenCalledWith(id));
    }
  });

  // Feature: 手動タブ名の表示優先順位
  // Scenario: customLabelはfavoriteLabelとlabelより優先され、titleは元パスを維持する
  // Given: favoriteLabelとcustomLabelの両方を持つタブ
  // When: TabBarView.render を呼ぶ
  // Then: 表示ラベルは customLabel になり、title は元パスのまま
  it("Scenario: customLabelをfavoriteLabelやlabelより優先して表示する", () => {
    const host = document.createElement("div");
    const ports = makePorts();
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [
        { id: "t1", path: "C:/memo.md", kind: "file", label: "memo.md", favoriteLabel: "仕事", customLabel: "緊急対応" },
      ],
      activeId: "t1",
      dirty: false,
    });

    expect(host.querySelector<HTMLElement>(".doc-tab-label")?.textContent).toBe("緊急対応");
    expect(host.querySelector<HTMLElement>("[data-tab-id='t1']")?.title).toBe("C:/memo.md");
  });

  // Feature: タブ右クリックメニューのタブ名変更
  // Scenario: タブ名変更の非同期失敗をエラー境界で通知する
  // Given: onRenameTab が reject するタブ
  // When: 「タブ名を変更...」を実行する
  // Then: onError に元の Error と専用メッセージが渡される
  it("Scenario: タブ名変更の非同期失敗を通知する", async () => {
    const host = document.createElement("div");
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    const ports = makePorts();
    const error = new Error("rename failed");
    ports.onRenameTab.mockRejectedValueOnce(error);
    const view = new TabBarView(host, ports);
    view.render({
      tabs: [{ id: "file", path: "C:/work/memo.md", kind: "file", label: "memo.md" }],
      activeId: "file",
      dirty: false,
    });

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "タブ名を変更...")!.click();

    await vi.waitFor(() => expect(ports.onError).toHaveBeenCalledWith(error, "タブ名を変更できませんでした"));
  });
});
