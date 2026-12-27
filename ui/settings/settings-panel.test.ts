// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import packageInfo from "../../package.json";
import { releaseTag } from "../../version-policy.mjs";
import { APP_NAME } from "../app-config";
import type { Settings } from "./settings";
import { DEFAULT_AUTO_OPEN_STANDARD_PREVIEWS, DEFAULT_ENABLED_STANDARD_PREVIEWS } from "../shared/viewer-formats";
import {
  createSettingsOpener,
  openSettingsModal,
  returnToSettings,
  type SettingsModalState,
  type SettingsPanelPorts,
} from "./settings-panel";

function makePorts(
  initial: Partial<Settings> = {},
  pickExternalPreviewTemporaryDirectory: NonNullable<SettingsPanelPorts["pickExternalPreviewTemporaryDirectory"]>
    = vi.fn(async () => null),
): SettingsPanelPorts {
  const values: Settings = {
    indentSize: 8,
    sidebarWidth: 220,
    treeShowModified: false,
    treeShowSize: false,
    treeAutoFitWidth: false,
    fontFamily: 'Consolas, "MS Gothic", monospace',
    fontSize: 14,
    pastedImageWidthEnabled: true,
    pastedImageWidth: 900,
    privacyVisibleRadius: 10,
    privacyMaskFullWidth: "・",
    privacyMaskHalfWidth: ":",
    previewFontSize: 14,
    previewOpenPlacement: "right",
    previewLastPlacement: "right",
    previewRightRatio: 0.5,
    previewVerticalRatio: 0.5,
    markdownSoftBreaks: true,
    markdownLineHeight: 1.65,
    markdownHeadingUnderlines: false,
    markdownMathEnabled: true,
    sqlitePreviewRows: 100,
    gitPreviewRatio: 0.3,
    enabledStandardPreviews: { ...DEFAULT_ENABLED_STANDARD_PREVIEWS },
    autoOpenStandardPreviews: { ...DEFAULT_AUTO_OPEN_STANDARD_PREVIEWS },
    previewCacheDirectory: null,
    externalPreviewTemporaryDirectory: null,
    externalPreviewTemporaryDirectories: [],
    defaultSaveDirectory: null,
    confidentialArchiveAutoCloseMinutes: 60,
    registeredStrings: [],
    registeredCommands: [],
    externalPreviewAdapters: [],
    externalPreviewAdapterSelections: {},
    externalPreviewPreferences: {},
    trustedExternalPreviewAdapterIds: [],
    workspaceSearchOptions: null,
    openTabs: { tabs: [], activeId: null },
    ...initial,
  };
  const setSetting = vi.fn(<K extends keyof Settings>(key: K, value: Settings[K]) => {
    values[key] = value;
  });
  return {
    getTheme: () => "dark",
    setTheme: vi.fn(),
    getSetting: <K extends keyof Settings>(key: K) => values[key],
    setSetting,
    pickExternalPreviewTemporaryDirectory,
    flushSettings: vi.fn(async () => {}),
    openSearchSettings: vi.fn(),
    openRegisteredString: vi.fn(),
    openRegisteredCommand: vi.fn(),
    openExternalPreviewAdapter: vi.fn(),
    confirmReset: vi.fn(async () => true),
    resetSettings: vi.fn(),
  };
}

async function answerConfirmation(approved: boolean): Promise<void> {
  const message = document.querySelector<HTMLElement>(".pf-message")!;
  const button = approved ? ".pf-ok" : ".pf-cancel";
  message.parentElement!.querySelector<HTMLButtonElement>(button)!.click();
  await Promise.resolve();
}

describe("Feature: settings modal", () => {
  afterEach(() => document.body.replaceChildren());

  // Feature: デフォルトの保存フォルダ
  // Scenario: 起動パスの代わりに＋ボタン用の保存先を設定する
  // Given: 設定画面と未指定の保存先
  // When: 保存先を入力し、その後空欄へ戻す
  // Then: 入力を保存し、空欄はWindowsのドキュメントを使う未指定値に戻す
  it("Scenario: デフォルトの保存フォルダを変更して既定に戻せる", () => {
    const ports = makePorts();
    openSettingsModal(ports);
    expect(document.querySelector('[data-setting="startup-path"]')).toBeNull();
    const input = document.querySelector<HTMLInputElement>('[data-setting="default-save-directory"]')!;
    expect(input.closest("label")!.textContent).toContain("デフォルトの保存フォルダ");
    expect(input.placeholder).toContain("ドキュメント");
    input.value = "  C:\\memos  ";
    input.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenLastCalledWith("defaultSaveDirectory", "C:\\memos");
    input.value = "  ";
    input.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenLastCalledWith("defaultSaveDirectory", null);
  });

  // Given: 貼り付け画像の表示幅は900pxで幅指定が有効
  // When: 上限を変更し、不正な値を入力し、幅指定を無効・有効へ切り替える
  // Then: 有効値だけを保存し、無効中は数値欄を無効化して直前の値を保持する
  it("Scenario: エディタ設定で貼り付け画像の表示幅を変更する", () => {
    const ports = makePorts();
    openSettingsModal(ports);
    const section = document.querySelector('#settings-editor')!;
    const enabled = section.querySelector<HTMLInputElement>('[data-setting="pasted-image-width-enabled"]')!;
    const width = section.querySelector<HTMLInputElement>('[data-setting="pasted-image-width"]')!;
    expect(enabled.checked).toBe(true);
    expect(width.value).toBe("900");
    expect(width.min).toBe("1");
    expect(width.max).toBe("10000");
    for (const valid of [1, 10000, 1200]) {
      width.value = String(valid);
      width.dispatchEvent(new Event("change"));
      expect(ports.setSetting).toHaveBeenLastCalledWith("pastedImageWidth", valid);
    }
    vi.mocked(ports.setSetting).mockClear();
    for (const invalid of ["", "0", "-1", "1.5", "10001"]) {
      width.value = invalid;
      width.dispatchEvent(new Event("change"));
      expect(width.value).toBe("1200");
    }
    expect(ports.setSetting).not.toHaveBeenCalled();
    enabled.checked = false;
    enabled.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenLastCalledWith("pastedImageWidthEnabled", false);
    expect(width.disabled).toBe(true);
    enabled.checked = true;
    enabled.dispatchEvent(new Event("change"));
    expect(width.disabled).toBe(false);
    expect(width.value).toBe("1200");
  });

  // Given: 初期設定は右固定
  // When: プレビュー設定から配置オプションを変更する
  // Then: 4つの選択肢があり、選択を通常の設定保存へ渡す
  it("Scenario: 方向未指定のプレビュー配置を設定から選ぶ", () => {
    const ports = makePorts();
    openSettingsModal(ports);
    const select = document.querySelector<HTMLSelectElement>('[data-setting="preview-open-placement"]')!;
    expect(select.value).toBe("right");
    expect(Array.from(select.options, (option) => option.textContent))
      .toEqual(["右固定", "上固定", "下固定", "最後に選んだ方向"]);
    for (const value of ["top", "bottom", "last", "right"]) {
      select.value = value;
      select.dispatchEvent(new Event("change"));
      expect(ports.setSetting).toHaveBeenLastCalledWith("previewOpenPlacement", value);
    }
  });

  // Feature: 外部プレビューの設定画面
  // Scenario: 一覧から追加・削除の操作を各portへ委譲する
  // Given: 外部プレビューが1件登録されている
  // When: 追加と削除を操作し、削除確認をキャンセルしてから承認する
  // Then: キャンセル中は保持し、承認後だけ削除される
  it("Scenario: 外部プレビュー一覧を編集する", async () => {
    const adapter = {
      id: "addon-1",
      name: "ABC preview",
      extensions: ["abc"],
      command: "renderer",
      args: "{file} {output}",
      outputFormat: "html" as const,
      preferExternal: false,
    };
    const ports = makePorts({ externalPreviewAdapters: [adapter] });
    openSettingsModal(ports);

    const group = document.querySelector<HTMLElement>('[data-setting-group="external-preview-adapters"]')!;
    expect(group.querySelector("h3")?.textContent).toBe("外部プレビュー");
    expect(group.querySelector('[data-external-preview-row]')?.textContent).toContain("ABC preview — .abc → renderer");
    expect(group.querySelector<HTMLButtonElement>('[data-action="edit-external-preview-adapter"]')?.title)
      .toBe("外部プレビューを編集");
    const add = group.querySelector<HTMLButtonElement>('[data-action="add-external-preview-adapter"]')!;
    expect(add.title).toBe("外部プレビューを追加");
    add.click();
    expect(ports.openExternalPreviewAdapter).toHaveBeenCalledOnce();

    const remove = group.querySelector<HTMLButtonElement>('[data-action="delete-external-preview-adapter"]')!;
    expect(remove.title).toBe("外部プレビューを削除");
    remove.click();
    expect(document.querySelector<HTMLElement>(".pf-message")?.textContent)
      .toContain(".abc の外部プレビュー設定を削除しますか？");
    await answerConfirmation(false);
    expect(ports.getSetting("externalPreviewAdapters")).toHaveLength(1);
    remove.click();
    await answerConfirmation(true);
    expect(ports.setSetting).toHaveBeenCalledWith("externalPreviewAdapters", []);
    expect(group.querySelector('[data-external-preview-row]')).toBeNull();
  });

  // Feature: 外部プレビュー一時保存先
  // Scenario: 設定画面から場所を選び、掃除履歴を保存してから表示を更新する
  // Given: 既定の外部プレビュー一時保存先が表示されている
  // When: 利用者が別のフォルダを選ぶ
  // Then: 履歴と現在の保存先を保存し、設定画面に選択先を表示する
  it("Scenario: 外部プレビュー一時保存先を変更する", async () => {
    const picker = vi.fn(async () => "D:\\WasabiPad\\preview-jobs");
    const ports = makePorts({}, picker);
    openSettingsModal(ports);

    const field = document.querySelector<HTMLElement>(
      '[data-setting-group="external-preview-temporary-directory"]',
    )!;
    const previewSection = document.querySelector<HTMLElement>('[data-settings-section="プレビュー"]')!;
    const externalPreviewSection = document.querySelector<HTMLElement>('[data-settings-section="外部プレビュー"]')!;
    expect(previewSection.contains(field)).toBe(false);
    expect(externalPreviewSection.contains(field)).toBe(true);
    expect(field.classList.contains("settings-list-row")).toBe(true);
    expect([...field.children].map((child) => child.tagName)).toEqual(["SPAN", "SPAN", "BUTTON"]);
    expect(field.querySelector('[data-setting="external-preview-temporary-directory"]')?.textContent)
      .toBe("%TEMP%\\WasabiPad\\external-preview");
    field.querySelector<HTMLButtonElement>("button")!.click();

    await vi.waitFor(() => expect(
      field.querySelector('[data-setting="external-preview-temporary-directory"]')?.textContent,
    ).toBe("D:\\WasabiPad\\preview-jobs"));
    expect(ports.setSetting).toHaveBeenNthCalledWith(
      1,
      "externalPreviewTemporaryDirectories",
      ["D:\\WasabiPad\\preview-jobs"],
    );
    expect(ports.setSetting).toHaveBeenNthCalledWith(
      2,
      "externalPreviewTemporaryDirectory",
      "D:\\WasabiPad\\preview-jobs",
    );
    expect(ports.flushSettings).toHaveBeenCalledOnce();
  });

  // Feature: 外部プレビューの過去の一時保存先
  // Scenario: 保存先を変更しても以前の掃除対象を履歴に残す
  // Given: 以前の保存先が掃除履歴にあり、現在の保存先として選ばれている
  // When: 別の保存先を選ぶ
  // Then: 現在の保存先は変わり、以前と新しい場所の両方が保存される
  it("Scenario: 保存先の変更後も以前の保存先を掃除履歴に残す", async () => {
    const oldDirectory = "C:\\WasabiPad\\old-preview-jobs";
    const newDirectory = "D:\\WasabiPad\\new-preview-jobs";
    const ports = makePorts({
      externalPreviewTemporaryDirectory: oldDirectory,
      externalPreviewTemporaryDirectories: [oldDirectory],
    }, vi.fn(async () => newDirectory));
    openSettingsModal(ports);

    const field = document.querySelector<HTMLElement>(
      '[data-setting-group="external-preview-temporary-directory"]',
    )!;
    field.querySelector<HTMLButtonElement>("button")!.click();
    await vi.waitFor(() => expect(ports.getSetting("externalPreviewTemporaryDirectory")).toBe(newDirectory));

    expect(ports.setSetting).toHaveBeenCalledWith(
      "externalPreviewTemporaryDirectories",
      [oldDirectory, newDirectory],
    );
  });

  // Given: 設定モーダルを開く処理と閉じる処理を注入する
  // When: ギア相当の開閉処理を開く・閉じる・再表示の順に呼ぶ
  // Then: 同じモーダルを閉じ、閉じた後だけ新しいモーダルを開く
  it("Scenario: 設定ギアは全設定モーダルを開閉できる", () => {
    const close = vi.fn();
    const onClose: (() => void)[] = [];
    const open = vi.fn((closed: () => void) => {
      onClose.push(closed);
      return { close };
    });
    const toggle = createSettingsOpener(open);

    toggle();
    toggle();
    expect(open).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();

    onClose[0]();
    toggle();
    expect(open).toHaveBeenCalledTimes(2);
  });

  // Given: 設定画面から開いた子ダイアログと、設定画面を再表示する処理がある
  // When: 子ダイアログの処理が完了する
  // Then: 設定画面を再表示する
  it("Scenario: 子ダイアログを閉じると設定画面へ戻る", async () => {
    const reopen = vi.fn();

    await returnToSettings(async () => {}, reopen);

    expect(reopen).toHaveBeenCalledOnce();
  });

  // Given: 設定モーダルを任意の位置までスクロールしている
  // When: 子ダイアログを開くために設定モーダルを閉じ、同じ位置で再表示する
  // Then: 設定モーダルのスクロール位置を保持する
  it("Scenario: 子ダイアログから設定画面へ戻ると編集位置を保持する", () => {
    const closedStates: SettingsModalState[] = [];
    const modal = openSettingsModal(makePorts(), (state) => closedStates.push(state));
    const content = document.querySelector<HTMLElement>(".settings-content")!;
    Object.defineProperty(content, "scrollTop", { configurable: true, writable: true, value: 320 });

    modal.close();

    expect(closedStates[0].scrollTop).toBe(320);
    expect(closedStates[0].activeSectionId).toBe("settings-general");
    openSettingsModal(makePorts(), undefined, closedStates[0]);

    expect(document.querySelector<HTMLElement>(".settings-content")!.scrollTop).toBe(320);
    expect(document.querySelector<HTMLButtonElement>('[data-settings-tab="一般"]')!
      .getAttribute("aria-selected")).toBe("true");
  });

  // Given: 現在のアプリ設定
  // When: 詳細設定を開く
  // Then: カテゴリと既存設定の管理項目を表示する
  it("Scenario: 設定をカテゴリ別に管理する", () => {
    const ports = makePorts();

    openSettingsModal(ports);

    expect(document.querySelector(".settings-box")).not.toBeNull();
    expect(document.querySelector("[data-settings-section=一般]")).not.toBeNull();
    expect(document.querySelector("[data-settings-section=エディタ]")).not.toBeNull();
    expect(document.querySelector("[data-settings-section=プレビュー]")).not.toBeNull();
    expect(document.querySelector("[data-settings-section=検索]")).not.toBeNull();
    expect(document.querySelector("[data-settings-section=登録文字列]")).not.toBeNull();
    expect(document.querySelector("[data-settings-section='登録コマンド（ファイル）']")).not.toBeNull();
    expect(document.querySelector("[data-settings-section='登録コマンド（選択文字列）']")).not.toBeNull();
    expect(document.querySelector('[data-setting="default-save-directory"]')).not.toBeNull();
    expect(document.querySelector('[data-setting="markdown-line-height"]')).not.toBeNull();
    expect(document.querySelector('[data-setting="markdown-heading-underlines"]')).not.toBeNull();
    expect(document.querySelector('[data-setting="sqlite-preview-rows"]')).not.toBeNull();
    expect(document.querySelector(".settings-reset")).not.toBeNull();
  });

  // Given: 現在のアプリ設定
  // When: 設定モーダルを開く
  // Then: 左側に縦タブを表示し、右側のセクションを一般からAboutの順に表示する
  it("Scenario: 設定カテゴリを縦タブで選択でき、Aboutを最後に表示する", () => {
    openSettingsModal(makePorts());

    const tabList = document.querySelector<HTMLElement>(".settings-tabs")!;
    const tabs = [...tabList.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const content = document.querySelector<HTMLElement>(".settings-content")!;
    const sections = [...content.querySelectorAll<HTMLElement>("[data-settings-section]")];

    expect(tabList.getAttribute("role")).toBe("tablist");
    expect(tabList.getAttribute("aria-orientation")).toBe("vertical");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "一般",
      "エディタ",
      "プレビュー",
      "外部プレビュー",
      "検索",
      "登録文字列",
      "登録コマンド（ファイル）",
      "登録コマンド（選択文字列）",
      "About",
    ]);
    expect(sections.map((section) => section.dataset.settingsSection)).toEqual([
      "一般",
      "エディタ",
      "プレビュー",
      "外部プレビュー",
      "検索",
      "登録文字列",
      "登録コマンド（ファイル）",
      "登録コマンド（選択文字列）",
      "About",
    ]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");

    const about = sections.at(-1)!;
    expect(about.textContent).toContain(APP_NAME);
    expect(about.querySelector('[data-about-value="version"]')?.textContent)
      .toBe(releaseTag(packageInfo.version));
  });

  // Given: 複雑な設定を含む現在のアプリ設定
  // When: 設定モーダルを開く
  // Then: 詳細編集ではなく、既存ダイアログを開く入口を表示する
  it("Scenario: 複雑な設定は編集ボタンから既存ダイアログを開く", () => {
    const ports = makePorts({
      registeredStrings: ["one"],
      registeredCommands: [{ label: "Editor", prefix: "", command: "code {file}" }],
    });

    openSettingsModal(ports);

    const search = document.querySelector<HTMLElement>('[data-setting-group="workspace-search"]')!;
    const strings = document.querySelector<HTMLElement>('[data-setting-group="registered-strings"]')!;
    const fileCommands = document.querySelector<HTMLElement>('[data-setting-group="registered-commands-file"]')!;
    const stringCommands = document.querySelector<HTMLElement>('[data-setting-group="registered-commands-string"]')!;
    expect(search.querySelector('[data-action="edit-search-settings"]')).not.toBeNull();
    expect(search.querySelector(".ss-columns")).toBeNull();
    expect(strings.querySelector('[data-action="add-registered-string"]')).not.toBeNull();
    expect(strings.querySelector('[data-action="edit-registered-string"]')).not.toBeNull();
    expect(fileCommands.querySelector('[data-action="add-registered-command-file"]')).not.toBeNull();
    expect(stringCommands.querySelector('[data-action="add-registered-command-string"]')).not.toBeNull();
    expect(fileCommands.querySelector('[data-action="edit-registered-command"]')).not.toBeNull();
    expect(stringCommands.querySelector('[data-action="edit-registered-command"]')).toBeNull();
    expect(fileCommands.querySelector('[data-setting^="registered-command-"]')).toBeNull();
  });

  // Given: 登録文字列とファイル用・文字列用コマンドが設定済み
  // When: 設定画面の追加・編集・削除操作を表示する
  // Then: 右クリックメニューと同じアイコンと記号を表示する
  it("Scenario: 登録項目の操作表示を右クリックメニューと揃える", () => {
    const ports = makePorts({
      registeredStrings: ["one"],
      registeredCommands: [
        { label: "Editor", prefix: "", command: "code {file}" },
        { label: "Browser", prefix: "", command: "open {string}", valueKind: "string" },
      ],
    });
    openSettingsModal(ports);

    const strings = document.querySelector<HTMLElement>('[data-setting-group="registered-strings"]')!;
    expect(strings.querySelector('[data-action="add-registered-string"] .menu-icon-registered-string')).not.toBeNull();
    expect(strings.querySelector('[data-action="add-registered-string"]')?.textContent).toBe("登録文字列を追加");
    expect(strings.querySelector('[data-action="edit-registered-string"]')?.textContent).toBe("⚙");
    expect(strings.querySelector('[data-action="delete-registered-string"]')?.textContent).toBe("×");

    expect(strings.lastElementChild).toBe(strings.querySelector('[data-action="add-registered-string"]'));

    const fileCommands = document.querySelector<HTMLElement>('[data-setting-group="registered-commands-file"]')!;
    const stringCommands = document.querySelector<HTMLElement>('[data-setting-group="registered-commands-string"]')!;
    for (const [kind, group] of [["file", fileCommands], ["string", stringCommands]] as const) {
      expect(group.querySelector(`[data-action="add-registered-command-${kind}"] .menu-icon-command`)).not.toBeNull();
      expect(group.querySelector('[data-action^="add-registered-command-"]')?.textContent).toBe("コマンドを登録...");
      expect(group.querySelector('[data-action="edit-registered-command"]')?.textContent).toBe("⚙");
      expect(group.querySelector('[data-action="delete-registered-command"]')?.textContent).toBe("×");
      expect(group.lastElementChild).toBe(group.querySelector(`[data-action="add-registered-command-${kind}"]`));
    }
  });

  // Given: 設定モーダルを開いている
  // When: 検索設定の編集ボタンを押す
  // Then: 親モーダルを閉じて検索設定ダイアログの入口へ委譲する
  it("Scenario: 検索設定の編集入口をportへ委譲する", () => {
    const ports = makePorts();
    openSettingsModal(ports);

    document.querySelector<HTMLButtonElement>('[data-action="edit-search-settings"]')!.click();

    expect(ports.openSearchSettings).toHaveBeenCalledOnce();
    expect(document.querySelector(".settings-box")).toBeNull();
  });

  // Given: 登録文字列と登録コマンドが設定済み
  // When: 登録文字列の編集と登録コマンドの編集を選ぶ
  // Then: 種別と対象をportへ渡して親モーダルを閉じる
  it("Scenario: 登録項目の編集入口をportへ委譲する", () => {
    const command = { label: "Editor", prefix: "", command: "code {file}" };
    const ports = makePorts({ registeredStrings: ["one"], registeredCommands: [command] });
    openSettingsModal(ports);

    document.querySelector<HTMLButtonElement>('[data-action="edit-registered-string"]')!.click();
    expect(ports.openRegisteredString).toHaveBeenCalledWith("one");
    expect(document.querySelector(".settings-box")).toBeNull();

    openSettingsModal(ports);
    document.querySelector<HTMLButtonElement>('[data-action="edit-registered-command"]')!.click();
    expect(ports.openRegisteredCommand).toHaveBeenCalledWith("file", command);
    expect(document.querySelector(".settings-box")).toBeNull();
  });

  // Given: 登録設定を開いている
  // When: 登録文字列とファイル用・文字列用コマンドの追加入口を選ぶ
  // Then: 対応するダイアログのportへ委譲する
  it("Scenario: 登録項目の追加入口をportへ委譲する", () => {
    const ports = makePorts();
    openSettingsModal(ports);

    document.querySelector<HTMLButtonElement>('[data-action="add-registered-string"]')!.click();
    expect(ports.openRegisteredString).toHaveBeenCalledWith(undefined);

    openSettingsModal(ports);
    document.querySelector<HTMLButtonElement>('[data-action="add-registered-command-file"]')!.click();
    expect(ports.openRegisteredCommand).toHaveBeenCalledWith("file", undefined);

    openSettingsModal(ports);
    document.querySelector<HTMLButtonElement>('[data-action="add-registered-command-string"]')!.click();
    expect(ports.openRegisteredCommand).toHaveBeenCalledWith("string", undefined);
  });

  // Given: 設定モーダルを開いている
  // When: プレビュータブをクリックする
  // Then: 対応する設定セクションへスクロールし、タブを選択状態にする
  it("Scenario: タブクリックで対応セクションへ移動する", () => {
    openSettingsModal(makePorts());

    const content = document.querySelector<HTMLElement>(".settings-content")!;
    const preview = document.querySelector<HTMLElement>('[data-settings-section="プレビュー"]')!;
    const scrollIntoView = vi.fn();
    Object.defineProperty(preview, "scrollIntoView", { configurable: true, value: scrollIntoView });

    document.querySelector<HTMLButtonElement>('[data-settings-tab="プレビュー"]')!.click();

    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(preview.id).toBeTruthy();
    expect(content.getAttribute("aria-activedescendant")).toBe(preview.id);
    expect(document.querySelector<HTMLButtonElement>('[data-settings-tab="プレビュー"]')!
      .getAttribute("aria-selected")).toBe("true");
  });

  // Given: 設定セクションがスクロール領域内に並んでいる
  // When: 検索セクションが先頭に近づくまで設定領域をスクロールする
  // Then: 対応する検索タブを選択状態にする
  it("Scenario: スクロール位置に応じて選択中タブを追従させる", () => {
    openSettingsModal(makePorts());

    const content = document.querySelector<HTMLElement>(".settings-content")!;
    const sections = [...content.querySelectorAll<HTMLElement>("[data-settings-section]")];
    const searchIndex = sections.findIndex((section) => section.dataset.settingsSection === "検索");
    vi.spyOn(content, "getBoundingClientRect").mockReturnValue({ top: 100, bottom: 500 } as DOMRect);
    sections.forEach((section, index) => {
      vi.spyOn(section, "getBoundingClientRect").mockReturnValue({
        top: index < searchIndex ? -500 + index * 100 : index === searchIndex ? 105 : 700 + index * 100,
        bottom: index < searchIndex ? -400 + index * 100 : index === searchIndex ? 300 : 900 + index * 100,
      } as DOMRect);
    });

    content.dispatchEvent(new Event("scroll"));

    expect(document.querySelector<HTMLButtonElement>('[data-settings-tab="検索"]')!
      .getAttribute("aria-selected")).toBe("true");
    expect(content.getAttribute("aria-activedescendant"))
      .toBe(document.querySelector<HTMLElement>('[data-settings-section="検索"]')!.id);
  });

  // Given: Markdown通常改行設定を有効にした現在のアプリ設定
  // When: 詳細設定のプレビュー項目を開いて切り替える
  // Then: 設定を保存し、表示中のプレビューへ即時反映する
  it("Scenario: Markdown通常改行をプレビュー設定から切り替える", () => {
    const ports = makePorts();
    openSettingsModal(ports);

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    const input = previewSection.querySelector<HTMLInputElement>('[data-setting="markdown-soft-breaks"]')!;
    expect(input.type).toBe("checkbox");
    expect(input.checked).toBe(true);
    input.click();

    expect(ports.setSetting).toHaveBeenCalledWith("markdownSoftBreaks", false);
    expect(document.querySelector(".settings-box")).not.toBeNull();
  });

  // Given: Markdown行間1.65の現在のアプリ設定
  // When: プレビュー設定の行間を1.8へ変更する
  // Then: 設定を保存し、表示中のプレビューへ即時反映する
  it("Scenario: Markdown行間をプレビュー設定から変更する", () => {
    const ports = makePorts();
    openSettingsModal(ports);

    const input = document.querySelector<HTMLInputElement>('[data-setting="markdown-line-height"]')!;
    expect(input.type).toBe("number");
    expect(input.min).toBe("1.4");
    expect(input.max).toBe("2");
    expect(input.step).toBe("0.05");
    input.value = "1.8";
    input.dispatchEvent(new Event("change"));

    expect(ports.setSetting).toHaveBeenCalledWith("markdownLineHeight", 1.8);
  });

  // Given: SQLiteプレビュー行数100の現在のアプリ設定
  // When: 設定画面で上限なしの1000000行へ変更する
  // Then: その値を設定ストアへ保存し、入力要素にmax属性を付けない
  it("Scenario: SQLiteプレビュー行数を上限なしで変更する", () => {
    const ports = makePorts();
    openSettingsModal(ports);

    const input = document.querySelector<HTMLInputElement>('[data-setting="sqlite-preview-rows"]')!;
    expect(input.type).toBe("number");
    expect(input.min).toBe("1");
    expect(input.max).toBe("");
    input.value = "1000000";
    input.dispatchEvent(new Event("change"));

    expect(ports.setSetting).toHaveBeenCalledWith("sqlitePreviewRows", 1000000);
  });

  // Given: Markdown見出し下線を無効にした現在のアプリ設定
  // When: プレビュー設定の見出し下線を有効にする
  // Then: 設定を保存し、表示中のプレビューへ即時反映する
  it("Scenario: Markdown見出し下線をプレビュー設定から切り替える", () => {
    const ports = makePorts();
    openSettingsModal(ports);

    const input = document.querySelector<HTMLInputElement>('[data-setting="markdown-heading-underlines"]')!;
    expect(input.type).toBe("checkbox");
    expect(input.checked).toBe(false);
    input.click();

    expect(ports.setSetting).toHaveBeenCalledWith("markdownHeadingUnderlines", true);
  });

  // Feature: 登録コマンドの設定画面
  // Scenario: 登録コマンドの同じ種類の順序をD&Dで変更する
  // Given: ファイル用2件と文字列用1件の登録コマンドがある
  // When: ファイル用の2件目を1件目へドロップする
  // Then: 種類別の順序を設定ストアへ即時保存する
  it("Scenario: 登録コマンドを設定画面で並べ替える", () => {
    const ports = makePorts({
      registeredCommands: [
        { label: "Editor", prefix: "", command: "code {file}" },
        { label: "Browser", prefix: "", command: "open {string}", valueKind: "string" },
        { label: "Notepad", prefix: "", command: "notepad {file}" },
      ],
    });
    openSettingsModal(ports);

    const section = document.querySelector<HTMLElement>("[data-settings-section='登録コマンド（ファイル）']")!;
    const first = section.querySelector<HTMLElement>('[data-command-index="0"]')!;
    const second = section.querySelector<HTMLElement>('[data-command-index="2"]')!;
    second.dispatchEvent(new Event("dragstart", { bubbles: true }));
    first.dispatchEvent(new Event("drop", { bubbles: true }));

    expect(ports.getSetting("registeredCommands")).toEqual([
      { label: "Notepad", prefix: "", command: "notepad {file}" },
      { label: "Browser", prefix: "", command: "open {string}", valueKind: "string" },
      { label: "Editor", prefix: "", command: "code {file}" },
    ]);
  });

  // Feature: 登録コマンドの設定画面
  // Scenario: 登録コマンドを上下矢印で移動する
  // Given: 同じ種類の登録コマンドが2件ある
  // When: 2件目の上矢印を押す
  // Then: 同じ種類の登録順だけを入れ替えて保存する
  it("Scenario: 登録コマンドを上下矢印で並べ替える", () => {
    const ports = makePorts({
      registeredCommands: [
        { label: "Editor", prefix: "", command: "code {file}" },
        { label: "Notepad", prefix: "", command: "notepad {file}" },
      ],
    });
    openSettingsModal(ports);

    document.querySelector<HTMLButtonElement>(
      '[data-action="move-registered-command-up"][data-command-index="1"]',
    )!.click();

    expect(ports.getSetting("registeredCommands")).toEqual([
      { label: "Notepad", prefix: "", command: "notepad {file}" },
      { label: "Editor", prefix: "", command: "code {file}" },
    ]);
  });

  // Given: ファイル用1件、文字列用2件、ファイル用1件の登録コマンドがある
  // When: ファイル用の先頭を削除してから、文字列用の2件目を上へ移動し、1件目の削除を承認する
  // Then: 別種別の削除で配列位置が変わっても対象コマンドを正しく操作する
  it("Scenario: 種類の異なるコマンド削除後も別一覧の操作対象を維持する", async () => {
    const ports = makePorts({
      registeredCommands: [
        { label: "Editor", prefix: "", command: "code {file}" },
        { label: "Browser", prefix: "", command: "open {string}", valueKind: "string" },
        { label: "Terminal", prefix: "", command: "wt {string}", valueKind: "string" },
        { label: "Notepad", prefix: "", command: "notepad {file}" },
      ],
    });
    openSettingsModal(ports);

    const fileCommands = document.querySelector<HTMLElement>('[data-setting-group="registered-commands-file"]')!;
    const stringCommands = document.querySelector<HTMLElement>('[data-setting-group="registered-commands-string"]')!;
    fileCommands.querySelector<HTMLButtonElement>('[data-action="delete-registered-command"][data-command-index="0"]')!.click();
    await answerConfirmation(true);
    stringCommands.querySelector<HTMLButtonElement>('[data-action="move-registered-command-up"][data-command-index="1"]')!.click();
    stringCommands.querySelector<HTMLButtonElement>('[data-action="delete-registered-command"][data-command-index="1"]')!.click();
    await answerConfirmation(true);

    expect(ports.getSetting("registeredCommands")).toEqual([
      { label: "Terminal", prefix: "", command: "wt {string}", valueKind: "string" },
      { label: "Notepad", prefix: "", command: "notepad {file}" },
    ]);
  });

  // Feature: 外部プレビューキャッシュ保存場所の設定画面
  // Scenario: プレビュー設定に現在のキャッシュ保存場所を表示する
  // Given: プレビューキャッシュ保存場所が `D:\\WasabiPad\\preview-cache` に設定されている
  // When: 設定モーダルのプレビューカテゴリを開く
  // Then: 現在の保存場所を確認できる
  it("Scenario: プレビューキャッシュ保存場所を表示する", () => {
    openSettingsModal(makePorts({ previewCacheDirectory: "D:\\WasabiPad\\preview-cache" }));

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    expect(previewSection.querySelector('[data-setting="preview-cache-directory"]')?.textContent)
      .toBe("D:\\WasabiPad\\preview-cache");
  });

  // Given: プレビューキャッシュ保存場所の設定を表示している
  // When: 設定画面の「?」をクリックする
  // Then: キャッシュを使う場面と対象外の場面を説明モーダルで表示する
  it("Scenario: プレビューキャッシュ保存場所の説明を表示する", () => {
    openSettingsModal(makePorts());

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    const help = previewSection.querySelector<HTMLButtonElement>('[data-action="show-preview-cache-help"]')!;

    help.click();

    const message = document.querySelector<HTMLElement>(".pf-message")!;
    expect(message.textContent).toContain("画像プレビュー");
    expect(message.textContent).toContain("アーカイブ内画像");
    expect(message.textContent).toContain("Markdown本文内のローカル画像");
    expect(message.textContent).toContain("PDF");
    expect(message.textContent).toContain("パスワード付き7z");
    expect(message.textContent).toContain("サイズや更新日時");
    message.parentElement!.querySelector<HTMLButtonElement>(".pf-ok")!.click();
    expect(document.querySelector(".pf-message")).toBeNull();
  });

  // Feature: 外部プレビューキャッシュ保存場所の設定画面
  // Scenario: 未設定時にもバックエンドが使う実際の場所と使用量を確認する
  // Given: 設定は未指定で、バックエンドが既定キャッシュ情報を返す
  // When: 設定モーダルのプレビューカテゴリを開く
  // Then: 実際の保存先と使用量を表示する
  it("Scenario: 既定のプレビューキャッシュ場所と使用量を表示する", async () => {
    const getPreviewCacheInfo = vi.fn(async () => ({
      directory: "C:\\Users\\test\\AppData\\Local\\WasabiPad\\.wasabipad-preview-cache",
      bytes: 1024 * 1024,
    }));
    const ports = Object.assign(makePorts(), { getPreviewCacheInfo });
    openSettingsModal(ports as SettingsPanelPorts);

    await vi.waitFor(() => {
      const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
      expect(previewSection.querySelector('[data-setting="preview-cache-directory"]')?.textContent)
        .toBe("C:\\Users\\test\\AppData\\Local\\WasabiPad\\.wasabipad-preview-cache");
      expect(previewSection.querySelector('[data-setting="preview-cache-size"]')?.textContent)
        .toBe("使用量: 1.0 MB");
    });
  });

  // Given: 保存場所は未指定で、バックエンドが実際の既定場所を返す
  // When: 既定場所の取得中に「保存場所を変更」ボタンを押す
  // Then: 表示中の既定場所からフォルダ選択ダイアログを開く
  it("Scenario: 未設定のプレビューキャッシュ選択を表示中の既定場所から開く", async () => {
    const defaultDirectory = "C:\\Users\\test\\AppData\\Local\\WasabiPad\\.wasabipad-preview-cache";
    const getPreviewCacheInfo = vi.fn(async () => ({ directory: defaultDirectory, bytes: 0 }));
    const pickPreviewCacheDirectory = vi.fn(() => null);
    const ports = Object.assign(makePorts(), { getPreviewCacheInfo, pickPreviewCacheDirectory });
    openSettingsModal(ports as SettingsPanelPorts);

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    previewSection.querySelector<HTMLButtonElement>('[data-action="pick-preview-cache-directory"]')!.click();

    await vi.waitFor(() => expect(pickPreviewCacheDirectory).toHaveBeenCalledWith(defaultDirectory));
  });

  // Given: 保存場所の既定値の取得に失敗している
  // When: 「保存場所を変更」ボタンを押す
  // Then: 既定値なしでフォルダ選択ダイアログを開く
  it("Scenario: プレビューキャッシュ場所の確認に失敗しても選択を続ける", async () => {
    const getPreviewCacheInfo = vi.fn(async () => {
      throw new Error("info unavailable");
    });
    const pickPreviewCacheDirectory = vi.fn(() => null);
    const ports = Object.assign(makePorts(), { getPreviewCacheInfo, pickPreviewCacheDirectory });
    openSettingsModal(ports as SettingsPanelPorts);

    document.querySelector<HTMLButtonElement>('[data-action="pick-preview-cache-directory"]')!.click();

    await vi.waitFor(() => expect(pickPreviewCacheDirectory).toHaveBeenCalledWith(undefined));
  });

  // Given: 保存場所の既定値を取得中である
  // When: 「保存場所を変更」ボタンを連続して押す
  // Then: フォルダ選択ダイアログを一度だけ開く
  it("Scenario: プレビューキャッシュ場所の選択を連続実行しない", async () => {
    const defaultDirectory = "C:\\Users\\test\\AppData\\Local\\WasabiPad\\.wasabipad-preview-cache";
    let resolveInfo: ((info: { directory: string; bytes: number }) => void) | undefined;
    const getPreviewCacheInfo = vi.fn(() => new Promise<{ directory: string; bytes: number }>((resolve) => {
      resolveInfo = resolve;
    }));
    const pickPreviewCacheDirectory = vi.fn(() => null);
    const ports = Object.assign(makePorts(), { getPreviewCacheInfo, pickPreviewCacheDirectory });
    openSettingsModal(ports as SettingsPanelPorts);

    const pick = document.querySelector<HTMLButtonElement>('[data-action="pick-preview-cache-directory"]')!;
    pick.click();
    pick.click();
    resolveInfo!({ directory: defaultDirectory, bytes: 0 });

    await vi.waitFor(() => expect(pickPreviewCacheDirectory).toHaveBeenCalledOnce());
  });

  // Given: 設定済みの保存場所を作成中である
  // When: 「保存場所を変更」ボタンを押す
  // Then: 保存場所の準備完了後に現在のフォルダから選択を始める
  it("Scenario: 設定済みプレビューキャッシュ場所の準備完了を待つ", async () => {
    const currentDirectory = "D:\\WasabiPad\\preview-cache";
    let resolveInfo: ((info: { directory: string; bytes: number }) => void) | undefined;
    const getPreviewCacheInfo = vi.fn(() => new Promise<{ directory: string; bytes: number }>((resolve) => {
      resolveInfo = resolve;
    }));
    const pickPreviewCacheDirectory = vi.fn(() => null);
    const ports = Object.assign(makePorts({ previewCacheDirectory: currentDirectory }), {
      getPreviewCacheInfo,
      pickPreviewCacheDirectory,
    });
    openSettingsModal(ports as SettingsPanelPorts);

    document.querySelector<HTMLButtonElement>('[data-action="pick-preview-cache-directory"]')!.click();
    expect(pickPreviewCacheDirectory).not.toHaveBeenCalled();
    resolveInfo!({ directory: `${currentDirectory}\\.wasabipad-preview-cache`, bytes: 0 });

    await vi.waitFor(() => expect(pickPreviewCacheDirectory).toHaveBeenCalledWith(currentDirectory));
  });

  // Feature: 外部プレビューキャッシュ保存場所の設定画面
  // Scenario: 選択した保存場所だけをSettingsへ保存する
  // Given: フォルダ選択portが `D:\\WasabiPad\\preview-cache` を返す
  // When: 保存場所の選択ボタンを押す
  // Then: 選択した場所を`previewCacheDirectory`として保存する
  it("Scenario: プレビューキャッシュ保存場所を選択して保存する", async () => {
    const selectedDirectory = "D:\\WasabiPad\\preview-cache";
    const pickPreviewCacheDirectory = vi.fn(() => selectedDirectory);
    const ports = Object.assign(makePorts({ previewCacheDirectory: null }), { pickPreviewCacheDirectory });
    openSettingsModal(ports as SettingsPanelPorts);

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    previewSection.querySelector<HTMLButtonElement>('[data-action="pick-preview-cache-directory"]')!.click();

    await vi.waitFor(() => expect(ports.setSetting).toHaveBeenCalledWith(
      "previewCacheDirectory",
      selectedDirectory,
    ));
    expect(previewSection.querySelector('[data-setting="preview-cache-directory"]')?.textContent)
      .toBe(selectedDirectory);
  });

  // Given: プレビューキャッシュ保存場所が `D:\\WasabiPad\\preview-cache` に設定されている
  // When: 「保存場所を変更」ボタンを押す
  // Then: フォルダ選択ダイアログを現在の保存場所から開く
  it("Scenario: プレビューキャッシュ保存場所の選択を現在のフォルダから開く", () => {
    const currentDirectory = "D:\\WasabiPad\\preview-cache";
    const pickPreviewCacheDirectory = vi.fn(() => null);
    const ports = Object.assign(makePorts({ previewCacheDirectory: currentDirectory }), {
      pickPreviewCacheDirectory,
    });
    openSettingsModal(ports as SettingsPanelPorts);

    document.querySelector<HTMLButtonElement>('[data-action="pick-preview-cache-directory"]')!.click();

    expect(pickPreviewCacheDirectory).toHaveBeenCalledWith(currentDirectory);
  });

  // Feature: 外部プレビューキャッシュ保存場所の設定画面
  // Scenario: キャッシュ全削除を注入したportへ委譲する
  // Given: キャッシュ全削除portが利用できる
  // When: プレビュー設定のキャッシュ全削除ボタンを押す
  // Then: キャッシュ全削除portを呼び出す
  it("Scenario: プレビューキャッシュを全削除する", () => {
    const clearPreviewCache = vi.fn();
    const ports = Object.assign(makePorts(), { clearPreviewCache });
    openSettingsModal(ports as SettingsPanelPorts);

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    previewSection.querySelector<HTMLButtonElement>('[data-action="clear-preview-cache"]')!.click();

    expect(clearPreviewCache).toHaveBeenCalledOnce();
  });

  // Given: 設定モーダルを開いている
  // When: 検索設定の編集ボタンを押す
  // Then: 既存の検索設定ダイアログのportへ委譲する
  it("Scenario: 検索設定を既存ダイアログで編集する", () => {
    const ports = makePorts();
    openSettingsModal(ports);

    document.querySelector<HTMLButtonElement>('[data-action="edit-search-settings"]')!.click();

    expect(ports.openSearchSettings).toHaveBeenCalledOnce();
  });

  // Given: 詳細設定のエディタ文字サイズを20へ変更している
  // When: 同じ入力欄へ不正な値を入力する
  // Then: 直近の保存値20へ戻す
  it("Scenario: 不正な文字サイズ入力は直近の値へ戻す", () => {
    const ports = makePorts();
    openSettingsModal(ports);
    const input = document.querySelector<HTMLInputElement>('[data-setting="font-size"]')!;

    input.value = "20";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.value = "invalid";
    input.dispatchEvent(new Event("change", { bubbles: true }));

    expect(input.value).toBe("20");
    expect(ports.setSetting).toHaveBeenCalledWith("fontSize", 20);
  });

  // Given: 詳細設定を開いている
  // When: 初期化を承認する
  // Then: アプリ設定の初期化処理を呼び出す
  it("Scenario: 初期化の確認後にアプリ設定だけを戻す", async () => {
    const ports = makePorts();
    openSettingsModal(ports);

    document.querySelector<HTMLButtonElement>(".settings-reset")!.click();
    await vi.waitFor(() => expect(ports.resetSettings).toHaveBeenCalledOnce());

    expect(ports.confirmReset).toHaveBeenCalledOnce();
  });

  // Given: 登録文字列と登録コマンドが詳細設定に表示されている
  // When: 登録一覧から項目を削除し、1件は確認をキャンセルする
  // Then: キャンセル中は保持し、承認した項目だけを設定ストアから削除する
  it("Scenario: 登録項目を設定モーダルから削除する", async () => {
    const ports = makePorts({
      registeredStrings: ["one", "two"],
      registeredCommands: [{ label: "Editor", prefix: "", command: "code {file}" }],
    });
    openSettingsModal(ports);

    const strings = document.querySelector<HTMLElement>('[data-setting-group="registered-strings"]')!;
    const commands = document.querySelector<HTMLElement>('[data-setting-group="registered-commands-file"]')!;
    const firstString = strings.querySelector<HTMLButtonElement>('[title="登録文字列を削除"]')!;
    firstString.click();
    expect(document.querySelector<HTMLElement>(".pf-message")?.textContent).toContain("「one」を削除しますか？");
    await answerConfirmation(false);
    expect(ports.getSetting("registeredStrings")).toEqual(["one", "two"]);
    firstString.click();
    await answerConfirmation(true);
    strings.querySelector<HTMLButtonElement>('[title="登録文字列を削除"]')!.click();
    await answerConfirmation(true);
    commands.querySelector<HTMLButtonElement>('[title="このコマンドの登録を解除"]')!.click();
    await answerConfirmation(true);

    expect(ports.setSetting).toHaveBeenCalledWith("registeredStrings", ["two"]);
    expect(ports.setSetting).toHaveBeenCalledWith("registeredStrings", []);
    expect(ports.setSetting).toHaveBeenCalledWith("registeredCommands", []);
  });

  // Feature: プレビューキャッシュ保存場所変更の原子性と通知
  // Scenario: 保存場所変更中は全削除ボタンを抑止し flushSettings 完了後に applyPreviewCacheDirectory を呼ぶ
  // Given: flushSettings が保留中の設定モーダル
  // When: 「保存場所を変更」で新しいフォルダを選択し、flushSettings 完了前後の状態を確認する
  // Then: 完了前は全削除ボタンが無効かつ applyPreviewCacheDirectory 未呼出、完了後に有効化され新パスで通知される
  it("Scenario: プレビューキャッシュ保存場所変更中は全削除を抑止し保存完了後に反映通知する", async () => {
    let resolveFlush: (() => void) | undefined;
    const flushSettings = vi.fn(() => new Promise<void>((resolve) => { resolveFlush = resolve; }));
    const pickPreviewCacheDirectory = vi.fn(() => "D:\\cache-new");
    const ports = Object.assign(makePorts({ previewCacheDirectory: "D:\\cache-old" }), {
      flushSettings,
      pickPreviewCacheDirectory,
      clearPreviewCache: vi.fn(),
    });
    openSettingsModal(ports as SettingsPanelPorts);

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    const pick = previewSection.querySelector<HTMLButtonElement>('[data-action="pick-preview-cache-directory"]')!;
    const clear = previewSection.querySelector<HTMLButtonElement>('[data-action="clear-preview-cache"]')!;
    pick.click();

    await vi.waitFor(() => expect(flushSettings).toHaveBeenCalledOnce());
    expect(clear.disabled).toBe(true);
    expect(previewSection.querySelector('[data-setting="preview-cache-directory"]')?.textContent).toBe("D:\\cache-old");

    resolveFlush!();
    await vi.waitFor(() => expect(previewSection.querySelector('[data-setting="preview-cache-directory"]')?.textContent).toBe("D:\\cache-new"));
    expect(clear.disabled).toBe(false);
  });

  // Feature: プレビューキャッシュ保存場所変更の原子性と通知
  // Scenario: flushSettings 失敗時にメモリ上の previewCacheDirectory を旧値へロールバックする
  // Given: 現在値 D:\cache-old で flushSettings が reject する設定モーダル
  // When: 「保存場所を変更」で D:\cache-new を選択する
  // Then: setSetting("previewCacheDirectory", "D:\\cache-old") で復元し、applyPreviewCacheDirectory は呼ばれず表示も旧値を保つ
  it("Scenario: プレビューキャッシュ保存場所の保存失敗時に旧値へロールバックする", async () => {
    const flushSettings = vi.fn(async () => { throw new Error("disk full"); });
    const getPreviewCacheInfo = vi.fn(async () => ({ directory: "D:\\cache-old", bytes: 10 }));
    const pickPreviewCacheDirectory = vi.fn(() => "D:\\cache-new");
    const ports = Object.assign(makePorts({ previewCacheDirectory: "D:\\cache-old" }), {
      flushSettings,
      pickPreviewCacheDirectory,
      getPreviewCacheInfo,
    });
    openSettingsModal(ports as SettingsPanelPorts);
    await vi.waitFor(() => expect(getPreviewCacheInfo).toHaveBeenCalledTimes(1));

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    previewSection.querySelector<HTMLButtonElement>('[data-action="pick-preview-cache-directory"]')!.click();

    await vi.waitFor(() => expect(ports.setSetting).toHaveBeenLastCalledWith(
      "previewCacheDirectory",
      "D:\\cache-old",
    ));
    expect(getPreviewCacheInfo).toHaveBeenCalledTimes(1);
    expect(previewSection.querySelector('[data-setting="preview-cache-directory"]')?.textContent)
      .toBe("D:\\cache-old");
  });
});


describe("Feature: 標準プレビューのON/OFFチェックボックスと外部プレビュー選択肢の連動", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });
  // Scenario: プレビュー設定でPDFをOFFにすると設定が保存され、外部プレビュータブの表記が「標準プレビュー（無効）」になる
  // Given: .pdf向け外部プレビューアダプタが登録された設定モーダル
  // When: プレビューセクションでPDFチェックボックスをOFFにする
  // Then: enabledStandardPreviews.pdfがfalseで保存・適用され、.pdfの外部プレビュー選択肢が「標準プレビュー（無効）」へ更新される
  it("Scenario: 標準プレビューチェックボックス変更が保存と外部プレビュー表記へ連動する", () => {
    const ports = makePorts({
      externalPreviewAdapters: [{
        id: "ext-pdf",
        name: "ExtPDF",
        extensions: ["pdf"],
        command: "extpdf.exe",
        args: "{input}",
        outputFormat: "html",
        preferExternal: false,
      }],
    });
    openSettingsModal(ports as SettingsPanelPorts);

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    const checkboxes = previewSection.querySelectorAll<HTMLInputElement>('input[data-setting^="standard-preview-"]');
    expect(checkboxes).toHaveLength(11);
    expect([...checkboxes].every((c) => c.checked)).toBe(true);

    const extOption = document.querySelector<HTMLOptionElement>('[data-external-preview-selection="pdf"] select option[value=""]')!;
    expect(extOption.textContent).toBe("標準プレビュー");

    const pdfCheckbox = previewSection.querySelector<HTMLInputElement>('input[data-setting="standard-preview-pdf"]')!;
    pdfCheckbox.checked = false;
    pdfCheckbox.dispatchEvent(new Event("change"));

    expect(ports.setSetting).toHaveBeenCalledWith(
      "enabledStandardPreviews",
      expect.objectContaining({ pdf: false, binary: true }),
    );
    expect(extOption.textContent).toBe("標準プレビュー（無効）");
  });

  // Feature: 標準プレビューの自動表示チェックボックスと使用チェックボックスの連動
  // Scenario: 差分以外の10種に自動表示チェックボックスを表示し、使用OFF時は無効化する
  // Given: 初期設定の設定モーダル
  // When: markdownの自動表示をOFFにし、さらにgitの使用をOFFにする
  // Then: autoOpenStandardPreviews.markdown が false で保存され、git の自動表示チェックボックスが disabled になる
  it("Scenario: 標準プレビューの自動表示チェックボックスを保存し使用OFFと連動する", () => {
    const ports = makePorts();
    openSettingsModal(ports as SettingsPanelPorts);

    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    const autoBoxes = previewSection.querySelectorAll<HTMLInputElement>('input[data-setting^="auto-open-standard-preview-"]');
    expect(autoBoxes).toHaveLength(10);
    expect([...autoBoxes].every((c) => c.checked && !c.disabled)).toBe(true);
    expect(previewSection.querySelector('input[data-setting="auto-open-standard-preview-diff"]')).toBeNull();

    const mdAuto = previewSection.querySelector<HTMLInputElement>('input[data-setting="auto-open-standard-preview-markdown"]')!;
    mdAuto.checked = false;
    mdAuto.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenCalledWith(
      "autoOpenStandardPreviews",
      expect.objectContaining({ markdown: false, git: true }),
    );

    const gitEnable = previewSection.querySelector<HTMLInputElement>('input[data-setting="standard-preview-git"]')!;
    const gitAuto = previewSection.querySelector<HTMLInputElement>('input[data-setting="auto-open-standard-preview-git"]')!;
    gitEnable.checked = false;
    gitEnable.dispatchEvent(new Event("change"));
    expect(gitAuto.disabled).toBe(true);
  });

  // Feature: Markdown数式表示
  // Scenario: プレビュー設定でMarkdown数式表示を切り替え、AIコピペ自動復元チェックボックスは表示しない
  // Given: 初期設定でmarkdownMathEnabledがtrue
  // When: チェックボックスをオフ→オンにする
  // Then: 各変更がsetSettingへ通知され、AIコピペ自動復元チェックボックスは存在しない
  it("Scenario: プレビュー設定でMarkdown数式表示を切り替える", () => {
    const ports = makePorts();
    openSettingsModal(ports);
    const previewSection = document.querySelector<HTMLElement>("[data-settings-section=プレビュー]")!;
    const mathBox = previewSection.querySelector<HTMLInputElement>('[data-setting="markdown-math-enabled"]')!;
    const aiBox = previewSection.querySelector<HTMLInputElement>('[data-setting="markdown-math-ai-copy-recovery-enabled"]');
    expect(mathBox.checked).toBe(true);
    expect(aiBox).toBeNull();

    mathBox.checked = false;
    mathBox.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenCalledWith("markdownMathEnabled", false);

    mathBox.checked = true;
    mathBox.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenCalledWith("markdownMathEnabled", true);
  });

  // Feature: プライバシーモード設定UI
  // Scenario: エディタカテゴリで表示文字数と全角・半角隠蔽文字を変更し、不正な隠蔽文字は拒否して直前値を維持する
  // Given: 初期値 (radius=10, fullWidth='・', halfWidth=':') で設定モーダルを開く
  // When: 表示文字数に 5、全角に 'a b' (不正)、全角に '■●' (有効)、半角に '*#' (有効) を入力して change を発火する
  // Then: 有効値のみ setSetting に渡され、不正値時は直前の有効値へ戻る
  it("Scenario: エディタ設定でプライバシーモードの表示文字数と隠蔽文字を検証・保存する", () => {
    const ports = makePorts();
    openSettingsModal(ports);
    const editorSection = document.getElementById("settings-editor")!;
    const radiusInput = editorSection.querySelector<HTMLInputElement>('[data-setting="privacy-visible-radius"]')!;
    const fullInput = editorSection.querySelector<HTMLInputElement>('[data-setting="privacy-mask-full-width"]')!;
    const halfInput = editorSection.querySelector<HTMLInputElement>('[data-setting="privacy-mask-half-width"]')!;

    radiusInput.value = "";
    radiusInput.dispatchEvent(new Event("change"));
    expect(ports.setSetting).not.toHaveBeenCalledWith("privacyVisibleRadius", 0);
    expect(radiusInput.value).toBe("10");

    radiusInput.value = "5";
    radiusInput.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenCalledWith("privacyVisibleRadius", 5);

    fullInput.value = "a b";
    fullInput.dispatchEvent(new Event("change"));
    expect(ports.setSetting).not.toHaveBeenCalledWith("privacyMaskFullWidth", "a b");
    expect(fullInput.value).toBe("・");
    expect(fullInput.validity.customError).toBe(false);

    fullInput.value = "■●";
    fullInput.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenCalledWith("privacyMaskFullWidth", "■●");

    halfInput.value = "*#";
    halfInput.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenCalledWith("privacyMaskHalfWidth", "*#");
  });

  // Feature: 機密アーカイブ自動クローズ設定UI
  // Scenario: 一般カテゴリに候補ドロップダウンが表示され、選択変更で即時保存される
  // Given: 既定値 60 分で設定モーダルを開く
  // When: 一般セクションのドロップダウン選択肢を確認し、15分（"15"）および無効（"0"）を選択する
  // Then: 6件の候補（無効/5/15/30/60/120分）が並び、選択値が setSetting へ渡される
  it("Scenario: 一般設定に機密アーカイブ自動クローズの候補ドロップダウンを表示して変更できる", () => {
    const ports = makePorts();
    openSettingsModal(ports);
    const generalSection = document.getElementById("settings-general")!;
    const select = generalSection.querySelector<HTMLSelectElement>(
      '[data-setting="confidential-archive-auto-close-minutes"]',
    )!;

    expect(select).not.toBeNull();
    expect(select.value).toBe("60");
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([
      ["0", "無効"],
      ["5", "5分"],
      ["15", "15分"],
      ["30", "30分"],
      ["60", "60分"],
      ["120", "120分"],
    ]);

    select.value = "15";
    select.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenCalledWith("confidentialArchiveAutoCloseMinutes", 15);

    select.value = "0";
    select.dispatchEvent(new Event("change"));
    expect(ports.setSetting).toHaveBeenCalledWith("confidentialArchiveAutoCloseMinutes", 0);
  });
});
