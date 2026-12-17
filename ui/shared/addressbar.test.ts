// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import indexHtml from "../../index.html?raw";
import { AddressBar, pathSegments } from "./addressbar";

function addressBarFixture() {
  const host = document.createElement("div");
  host.innerHTML = [
    "addressbar", "addressbar-breadcrumb",
    "addressbar-fav", "addressbar-save", "addressbar-save-as", "addressbar-new",
    "addressbar-find", "addressbar-open", "addressbar-settings",
  ].map((id) => id === "addressbar" ? `<input id="${id}">` : `<button id="${id}"></button>`).join("");
  const ports = {
    onOpen: vi.fn(),
    onSave: vi.fn(),
    onSaveAs: vi.fn(),
    onNew: vi.fn(),
    onFind: vi.fn(),
    onPick: vi.fn(),
    onFavorite: vi.fn(),
    onSettings: vi.fn(),
  };
  return { host, ports };
}

describe("Feature: pathSegments", () => {
  // Given: 入力が `C:\work\notes\memo.txt`
  // When: `pathSegments` を呼ぶ
  // Then: `C:`→`C:\`、`work`→`C:\work`、`notes`→`C:\work\notes`、`memo.txt`→`C:\work\notes\memo.txt` の4 crumb
  it("Scenario: makes every crumb an openable absolute path", () => {
    expect(pathSegments("C:\\work\\notes\\memo.txt")).toEqual([
      { label: "C:", path: "C:\\" },
      { label: "work", path: "C:\\work" },
      { label: "notes", path: "C:\\work\\notes" },
      { label: "memo.txt", path: "C:\\work\\notes\\memo.txt" },
    ]);
  });

  // Given: 入力が `C:/work/memo.txt`
  // When: `pathSegments` の各 `path` を取得
  // Then: [`C:\\`, `C:\\work`, `C:\\work\\memo.txt`]
  it("Scenario: accepts forward slashes as separators", () => {
    expect(pathSegments("C:/work/memo.txt").map((s) => s.path)).toEqual([
      "C:\\", "C:\\work", "C:\\work\\memo.txt",
    ]);
  });

  // Given: 入力が空文字と `memo.txt`
  // When: `pathSegments` を呼ぶ
  // Then: それぞれ `[{label:"",path:""}]`、`[{label:"memo.txt",path:"memo.txt"}]`
  it("Scenario: leaves non-drive paths as a single crumb", () => {
    expect(pathSegments("")).toEqual([{ label: "", path: "" }]);
    expect(pathSegments("memo.txt")).toEqual([{ label: "memo.txt", path: "memo.txt" }]);
  });
});

describe("Feature: AddressBar breadcrumbs", () => {
  // Scenario: 仮保存パスは開かず、編集した別パスは従来どおり開く
  // Given: 未保存文書の仮保存パスを表示している
  // When: 未変更Enter・末尾パンくず操作、その後別パスを入力してEnter
  // Then: 未作成ファイルは開かず、入力された別パスだけ開く
  it("Scenario: 仮保存パスを実ファイルとして開かない", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render("C:\\notes\\memo.txt", null, true);
    addressbar.edit();
    const input = host.querySelector<HTMLInputElement>("#addressbar")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb")[2].click();
    expect(ports.onOpen).not.toHaveBeenCalled();
    input.value = "C:\\other";
    input.dispatchEvent(new Event("blur"));
    addressbar.edit();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(ports.onOpen).toHaveBeenCalledExactlyOnceWith("C:\\other");
    addressbar.render("C:\\notes\\memo.txt");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(ports.onOpen).toHaveBeenLastCalledWith("C:\\notes\\memo.txt");
  });
  // Given: `C:\\work\\memo.txt`を入力欄に入力したAddressBar
  // When: Enterを押す
  // Then: 入力欄のパスは現在タブ用の開く通知だけを送る
  it("Scenario: 入力欄のEnterは現在タブで開く", () => {
    const { host, ports } = addressBarFixture();
    new AddressBar(host, ports);
    const input = host.querySelector<HTMLInputElement>("#addressbar")!;
    input.value = "C:\\work\\memo.txt";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect(ports.onOpen.mock.calls).toEqual([["C:\\work\\memo.txt"]]);
  });

  // Feature: フォルダタブのルート表示
  // Scenario: 深い階層のファイルを表示してもフォルダタブのルートを強調する
  // Given: `C:\\work`をルートとするフォルダタブで`C:\\work\\notes\\memo.txt`を表示している
  // When: アドレスバーのパンくずを描画する
  // Then: `C:\\work`だけがルートとして強調され、通常クリックは現在タブで開く
  it("Scenario: フォルダタブのルートをパンくずで強調する", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render("C:\\work\\notes\\memo.txt", "C:\\work");

    const crumbs = host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb");
    expect(crumbs[1].classList.contains("addressbar-crumb-root")).toBe(true);
    expect(crumbs[1].getAttribute("aria-current")).toBe("location");
    expect([...crumbs].filter((crumb) => crumb.classList.contains("addressbar-crumb-root"))).toHaveLength(1);

    crumbs[1].click();

    expect(ports.onOpen).toHaveBeenCalledWith("C:\\work", false);
  });

  // Feature: フォルダタブのパンくず操作
  // Scenario: フォルダタブルート以外のパンくずを通常クリックする
  // Given: `C:\\work`をルートとするフォルダタブで深いファイルを表示している
  // When: `notes`のパンくずをクリックする
  // Then: 対象フォルダを新規タブ指定で開く通知を送る
  it("Scenario: フォルダタブルート以外のパンくずを新規タブで開く", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render("C:\\work\\notes\\memo.txt", "C:\\work");

    host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb")[2].click();

    expect(ports.onOpen.mock.calls).toEqual([["C:\\work\\notes", true]]);
  });

  // Feature: 単独ファイルタブのパンくず表示
  // Scenario: フォルダタブルートがないファイルを表示する
  // Given: 単独ファイルタブで`C:\\work\\memo.txt`を表示している
  // When: アドレスバーのパンくずを描画する
  // Then: ルート強調を表示しない
  it("Scenario: 単独ファイルタブではルートを強調しない", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render("C:\\work\\memo.txt");

    expect(host.querySelector(".addressbar-crumb-root")).toBeNull();
  });

  // Given: `C:\\work\\memo.txt` を表示中のAddressBar
  // When: `work` のパンくずをホイールボタンでクリックする
  // Then: 対象パスと新規タブ指定を `onOpen` に通知し、既定動作を抑止する
  it("Scenario: ホイールクリックしたパンくずを新規タブで開く", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render("C:\\work\\memo.txt");

    const crumb = host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb")[1];
    const event = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
    crumb.dispatchEvent(event);

    expect(ports.onOpen).toHaveBeenCalledTimes(1);
    expect(ports.onOpen).toHaveBeenCalledWith("C:\\work", true);
    expect(event.defaultPrevented).toBe(true);
  });

  // Given: `C:\\work\\memo.txt` を表示中のAddressBar
  // When: `work` のパンくずを通常クリックする
  // Then: 新規タブ用の開く通知だけを1回送り、既定動作は維持する
  it("Scenario: 通常クリックしたパンくずを新規タブで開く", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render("C:\\work\\memo.txt");

    const crumb = host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb")[1];
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    crumb.dispatchEvent(event);

    expect(ports.onOpen).toHaveBeenCalledTimes(1);
    expect(ports.onOpen.mock.calls).toEqual([["C:\\work", true]]);
    expect(event.defaultPrevented).toBe(false);
  });

  // Given: AddressBarとお気に入り追加ボタンを生成する
  // When: アドレスバー左横のお気に入り追加ボタンをクリックする
  // Then: 現在パスの追加処理をportへ1回委譲する
  it("Scenario: お気に入り追加ボタンのクリックを委譲する", () => {
    const { host, ports } = addressBarFixture();
    new AddressBar(host, ports);

    host.querySelector<HTMLButtonElement>("#addressbar-fav")!.click();

    expect(ports.onFavorite).toHaveBeenCalledOnce();
  });

  // Given: AddressBarと設定ギアを生成する
  // When: アドレスバー右側の設定ギアをクリックする
  // Then: 設定入口の処理をportへ1回委譲する
  it("Scenario: 設定ギアのクリックを委譲する", () => {
    const { host, ports } = addressBarFixture();
    new AddressBar(host, ports);

    host.querySelector<HTMLButtonElement>("#addressbar-settings")!.click();

    expect(ports.onSettings).toHaveBeenCalledOnce();
  });

  // Given: ドライブ直下/末尾/非ドライブ形式のパンくず
  // When: 指定位置を通常クリックする
  // Then: どのパスでも新規タブ指定で対象パスを通知する
  it.each([
    ["C:\\work\\memo.txt", 0, "C:\\"],
    ["C:\\work\\memo.txt", 2, "C:\\work\\memo.txt"],
    ["memo.txt", 0, "memo.txt"],
  ] as const)("Scenario: path=%s のcrumbを新規タブで開く", (path, index, expected) => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render(path);

    host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb")[index].click();

    expect(ports.onOpen.mock.calls).toEqual([[expected, true]]);
  });

  // Given: `C:\\work\\memo.txt` を表示中のAddressBar
  // When: パンくずへホイールボタン以外のauxclickを送る
  // Then: 新規タブ通知も既定動作の抑止も行わない
  // Examples: button = 0, 2, 3, 4
  it.each([0, 2, 3, 4])("Scenario: button=%s はホイールクリックとして扱わない", (button) => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render("C:\\work\\memo.txt");

    const crumb = host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb")[1];
    const event = new MouseEvent("auxclick", { button, bubbles: true, cancelable: true });
    crumb.dispatchEvent(event);

    expect(ports.onOpen).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  // Feature: リンク経由パスの論理パンくず表示と実パス編集
  // Scenario: リンク経由ファイル表示時は論理パンくずとリンク印を表示し、編集・コピー・クリックは実パスを使う
  // Given: フォルダタブのルート C:\Work\ProjA 内の docs.lnk (リンク先 D:\Shared\Specs) 配下 api\design.md の論理セグメントを渡す
  // When: パンくずを描画し、各セグメントをクリックし、編集モードから Escape/blur で戻る
  // Then: パンくずに docs.lnk ↗ と実パスツールチップが表示され、ルートクリックは現在タブ・リンク/配下クリックは実パス新規タブ、入力欄は実パス、Escape/blur後も論理パンくずが維持される
  it("Scenario: 論理パンくずを表示し、クリック・編集は実パスを扱いEscape後も論理パンくずを維持する", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    const segments = [
      { label: "C:", path: "C:\\" },
      { label: "Work", path: "C:\\Work" },
      { label: "ProjA", path: "C:\\Work\\ProjA" },
      { label: "docs.lnk", path: "D:\\Shared\\Specs", isLink: true, targetPath: "D:\\Shared\\Specs", openInNewTab: true },
      { label: "api", path: "D:\\Shared\\Specs\\api", openInNewTab: true },
      { label: "design.md", path: "D:\\Shared\\Specs\\api\\design.md", openInNewTab: true },
    ];
    addressbar.render("D:\\Shared\\Specs\\api\\design.md", "C:\\Work\\ProjA", false, segments);

    expect(addressbar.path).toBe("D:\\Shared\\Specs\\api\\design.md");
    const crumbs = host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb");
    expect(crumbs).toHaveLength(6);
    expect(crumbs[2].classList.contains("addressbar-crumb-root")).toBe(true);
    expect(crumbs[3].textContent).toContain("docs.lnk");
    expect(crumbs[3].querySelector(".addressbar-crumb-link")?.textContent).toBe("↗");
    expect(crumbs[3].title).toBe("D:\\Shared\\Specs");

    crumbs[2].click();
    crumbs[3].click();
    crumbs[4].click();
    expect(ports.onOpen.mock.calls).toEqual([
      ["C:\\Work\\ProjA", false],
      ["D:\\Shared\\Specs", true],
      ["D:\\Shared\\Specs\\api", true],
    ]);

    // 編集モードから Escape で戻っても論理パンくずが潰れない
    addressbar.edit();
    const input = host.querySelector<HTMLInputElement>("#addressbar")!;
    expect(input.value).toBe("D:\\Shared\\Specs\\api\\design.md");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    const crumbsAfterEsc = host.querySelectorAll<HTMLButtonElement>(".addressbar-crumb");
    expect(crumbsAfterEsc).toHaveLength(6);
    expect(crumbsAfterEsc[3].querySelector(".addressbar-crumb-link")?.textContent).toBe("↗");
  });

  // Feature: アドレスバーの引用符付き入力と仮保存パス抑止
  // Scenario: 引用符付きパスをEnterで開くとき、空引用符と引用符付き仮保存パスは抑止し、通常パスは解決側へ渡す
  // Given: アドレスバー入力欄に `"C:\Work\memo.txt"`、 `""`、 `"C:\Users\me\Documents\無題.txt"` を入力する
  // When: Enterキーを押す
  // Then: 通常パスは1度だけ引用符除去されるようそのまま onOpen へ渡され、空引用符や引用符付き仮保存パスは開かない
  it("Scenario: 引用符付き入力で空引用符と仮保存パスを抑止する", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    addressbar.render("C:\\Users\\me\\Documents\\無題.txt", null, true);

    const input = host.querySelector<HTMLInputElement>("#addressbar")!;
    input.value = '  "C:\\Work\\memo.txt"  ';
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(ports.onOpen).toHaveBeenCalledWith('"C:\\Work\\memo.txt"');

    ports.onOpen.mockClear();
    input.value = '""';
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(ports.onOpen).not.toHaveBeenCalled();

    input.value = '"C:\\Users\\me\\Documents\\無題.txt"';
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(ports.onOpen).not.toHaveBeenCalled();
  });

});

describe("Feature: AddressBar layout", () => {
  // Given: the application's topbar markup
  // When: the address bar child order is inspected
  // Then: the favorite button is immediately to the left of the address bar and
  // the settings button is immediately to the right
  it("Scenario: places the favorite button beside the address bar", () => {
    const page = new DOMParser().parseFromString(indexHtml, "text/html");
    const topbar = page.querySelector("#topbar")!;
    const children = [...topbar.children].map((child) => child.id);
    const favoriteIndex = children.indexOf("addressbar-fav");
    const shellIndex = children.indexOf("addressbar-shell");
    const settingsIndex = children.indexOf("addressbar-settings");

    expect(favoriteIndex).toBe(shellIndex - 1);
    expect(settingsIndex).toBe(shellIndex + 1);
    expect(page.querySelector<HTMLButtonElement>("#addressbar-settings")?.getAttribute("aria-label"))
      .toBe("設定");
    expect(page.querySelector("#addressbar-back")).toBeNull();
    expect(page.querySelector("#addressbar-forward")).toBeNull();
    expect(page.querySelector<HTMLButtonElement>("#addressbar-find")?.getAttribute("aria-pressed"))
      .toBe("false");
  });

  // Feature: アドレスバー検索ボタンのON/OFF状態表示
  // Scenario: 検索バーの開閉に応じて虫眼鏡ボタンのアクティブ表示を切り替える
  // Given: 初期状態のAddressBar
  // When: setFindActive(true) と setFindActive(false) を順に呼ぶ
  // Then: #addressbar-find の .on クラスと aria-pressed が同期して切り替わる
  it("Scenario: setFindActiveで検索ボタンのアクティブ表示を切り替える", () => {
    const { host, ports } = addressBarFixture();
    const addressbar = new AddressBar(host, ports);
    const findBtn = host.querySelector<HTMLButtonElement>("#addressbar-find")!;

    addressbar.setFindActive(true);
    expect(findBtn.classList.contains("on")).toBe(true);
    expect(findBtn.getAttribute("aria-pressed")).toBe("true");

    addressbar.setFindActive(false);
    expect(findBtn.classList.contains("on")).toBe(false);
    expect(findBtn.getAttribute("aria-pressed")).toBe("false");
  });
});
