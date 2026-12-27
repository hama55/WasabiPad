import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadSettingsMock, updateSettingMock } = vi.hoisted(() => ({
  loadSettingsMock: vi.fn(async () => "{}"),
  updateSettingMock: vi.fn(async () => {}),
}));
vi.mock("../api", () => ({
  loadSettings: loadSettingsMock,
  updateSetting: updateSettingMock,
}));

import {
  flushSettings,
  getSetting,
  initSettings,
  parseSettings,
  parseSettingsResult,
  resetUserSettings,
  setSetting,
  subscribeSetting,
} from "./settings";

describe("Feature: settings", () => {
  // Scenario: ツリー幅の自動調整設定を復元する
  // Given: 自動調整は未設定または保存済み
  // When: 設定を読み込む
  // Then: 未設定はオフ、保存済みの真偽値を復元する
  it("Scenario: 自動幅の設定を復元する", () => {
    expect(parseSettings("{}").treeAutoFitWidth).toBe(false);
    expect(parseSettings('{"treeAutoFitWidth":true}').treeAutoFitWidth).toBe(true);
    expect(parseSettings('{"treeAutoFitWidth":"true"}').treeAutoFitWidth).toBe(false);
  });
  // Scenario: ファイルツリーの表示項目を保存して復元する
  // Given: 初期状態は両方オフ
  // When: 両項目をオンにして保存済み設定を読み直す
  // Then: それぞれオンを復元する
  it("Scenario: ファイルツリーの表示設定を復元する", async () => {
    expect(parseSettings("{}").treeShowModified).toBe(false);
    expect(parseSettings("{}").treeShowSize).toBe(false);
    setSetting("treeShowModified", true);
    setSetting("treeShowSize", true);
    await flushSettings();
    expect(updateSettingMock).toHaveBeenCalledWith("treeShowModified", "true");
    expect(updateSettingMock).toHaveBeenCalledWith("treeShowSize", "true");
    expect(parseSettings('{"treeShowModified":true,"treeShowSize":true}').treeShowSize).toBe(true);
    setSetting("treeShowModified", false);
    setSetting("treeShowSize", false);
  });
  // Scenario: 旧起動パスを保存先へ流用しない
  // Given: 旧起動パスと、新しい保存先の有無が異なる設定
  // When: 設定を読み込む
  // Then: 新しい保存先だけを復元し、旧起動パスは無視する
  it("Scenario: 旧起動パスをデフォルト保存先へ移行しない", () => {
    expect(parseSettings(JSON.stringify({ startupPath: "C:\\old.txt" })).defaultSaveDirectory).toBeNull();
    expect(parseSettings(JSON.stringify({ defaultSaveDirectory: "C:\\notes" })).defaultSaveDirectory).toBe("C:\\notes");
    expect(parseSettings(JSON.stringify({ defaultSaveDirectory: 42 })).defaultSaveDirectory).toBeNull();
  });
  // Given: 貼り付け画像の幅指定と表示幅の上限が保存されている、または未設定・不正値である
  // When: 設定を保存して再読込する
  // Then: 有効な値を復元し、未設定・不正値は幅指定あり・900pxへ戻す
  it("Scenario: 貼り付け画像の表示幅を保存し検証する", async () => {
    expect(parseSettings("{}").pastedImageWidthEnabled).toBe(true);
    expect(parseSettings("{}").pastedImageWidth).toBe(900);
    setSetting("pastedImageWidthEnabled", false);
    setSetting("pastedImageWidth", 1200);
    await flushSettings();
    expect(updateSettingMock).toHaveBeenCalledWith("pastedImageWidthEnabled", "false");
    expect(updateSettingMock).toHaveBeenCalledWith("pastedImageWidth", "1200");
    loadSettingsMock.mockResolvedValue(JSON.stringify({ pastedImageWidthEnabled: false, pastedImageWidth: 1200 }));
    await initSettings();
    expect(getSetting("pastedImageWidthEnabled")).toBe(false);
    expect(getSetting("pastedImageWidth")).toBe(1200);
    for (const width of [1, 900, 10000]) {
      expect(parseSettings(JSON.stringify({ pastedImageWidth: width })).pastedImageWidth).toBe(width);
    }
    for (const width of [0, -1, 1.5, 10001, "900", null]) {
      expect(parseSettings(JSON.stringify({ pastedImageWidth: width, pastedImageWidthEnabled: "false" })).pastedImageWidth).toBe(900);
      expect(parseSettings(JSON.stringify({ pastedImageWidthEnabled: "false" })).pastedImageWidthEnabled).toBe(true);
    }
    resetUserSettings();
    expect(getSetting("pastedImageWidthEnabled")).toBe(true);
    expect(getSetting("pastedImageWidth")).toBe(900);
    await flushSettings();
  });
  // Given: Gitプレビューの分割比率が保存されている
  // When: 保存・再読込し、境界値と不正値を読み込む
  // Then: 15〜85%を復元し、不正値と未設定は30%へ戻る
  it("Scenario: Gitプレビューの分割比率を保存し検証する", async () => {
    setSetting("gitPreviewRatio", 0.6);
    await flushSettings();
    expect(updateSettingMock).toHaveBeenCalledWith("gitPreviewRatio", "0.6");
    for (const ratio of [0.15, 0.4, 0.6, 0.85]) {
      expect(parseSettings(JSON.stringify({ gitPreviewRatio: ratio })).gitPreviewRatio).toBe(ratio);
    }
    for (const ratio of [0.14, 0.86, "0.4", null, Infinity, NaN]) {
      expect(parseSettings(JSON.stringify({ gitPreviewRatio: ratio })).gitPreviewRatio).toBe(0.3);
    }
    expect(parseSettings("{}").gitPreviewRatio).toBe(0.3);
  });
  // Given: 初回設定、または保存済みの配置・分割比率がある
  // When: 読み込み・更新・再読み込みを行う
  // Then: 初回は右固定と半分、不正値は既定へ戻り、保存済み値は復元する
  it("Scenario: プレビュー配置と寸法を再起動後も記憶する", async () => {
    expect(getSetting("previewOpenPlacement")).toBe("right");
    expect(getSetting("previewRightRatio")).toBe(0.5);
    expect(getSetting("previewVerticalRatio")).toBe(0.5);
    setSetting("previewOpenPlacement", "last");
    setSetting("previewLastPlacement", "bottom");
    setSetting("previewRightRatio", 0.4);
    setSetting("previewVerticalRatio", 0.6);
    await flushSettings();
    expect(updateSettingMock).toHaveBeenCalledWith("previewVerticalRatio", "0.6");
    const restored = parseSettings(JSON.stringify({
      previewOpenPlacement: "last", previewLastPlacement: "bottom",
      previewRightRatio: 0.4, previewVerticalRatio: 0.6,
    }));
    expect(restored.previewLastPlacement).toBe("bottom");
    expect(restored.previewOpenPlacement).toBe("last");
    expect(restored.previewRightRatio).toBe(0.4);
    expect(restored.previewVerticalRatio).toBe(0.6);
    const invalid = parseSettings(JSON.stringify({
      previewOpenPlacement: "left", previewLastPlacement: 3,
      previewRightRatio: -1, previewVerticalRatio: 2,
    }));
    expect(invalid.previewOpenPlacement).toBe("right");
    expect(invalid.previewLastPlacement).toBe("right");
    expect(invalid.previewRightRatio).toBe(0.5);
    expect(invalid.previewVerticalRatio).toBe(0.5);
  });
  beforeEach(async () => {
    loadSettingsMock.mockReset();
    loadSettingsMock.mockResolvedValue("{}");
    updateSettingMock.mockReset();
    updateSettingMock.mockResolvedValue(undefined);
    await initSettings();
  });

  // Given: `"{ not json"` と `"[]"` を入力する
  // When: `parseSettings`を呼ぶ
  // Then: `indentSize`は8、`registeredStrings`は空配列
  it("Scenario: 壊れたJSONは既定値として扱う", () => {
    expect(parseSettings("{ not json").indentSize).toBe(8);
    expect(parseSettings("[]").registeredStrings).toEqual([]);
    expect(parseSettingsResult("[]").corrupted).toBe(true);
  });

  // Given: 設定ファイルがJSONとして壊れている
  // When: 起動時の設定初期化を行う
  // Then: 既定値へ戻し、破損を警告する
  it("Scenario: 起動時の設定JSON破損を警告する", async () => {
    loadSettingsMock.mockResolvedValueOnce("{ not json");
    const warning = vi.fn();

    await initSettings(warning);

    expect(getSetting("indentSize")).toBe(8);
    expect(warning).toHaveBeenCalledWith(expect.objectContaining({
      message: "設定JSONが壊れているため、既定値を使用しました",
    }));
  });

  // Feature: 旧外部プレビュー設定の移行
  // Scenario: IDのない旧形式設定を読み込まない
  // Given: IDのない旧形式の外部プレビュー設定が保存されている
  // When: 起動時の設定初期化を行う
  // Then: 旧設定を空にして保存し、外部プログラムを実行しない
  it("Scenario: 旧形式の外部プレビュー設定を削除する", async () => {
    loadSettingsMock.mockResolvedValueOnce(JSON.stringify({
      externalPreviewAdapters: [{
        extensions: ["abc"],
        command: "renderer",
        args: "{file} {output}",
        outputFormat: "html",
        preferExternal: false,
      }],
    }));

    await initSettings();

    expect(getSetting("externalPreviewAdapters")).toEqual([]);
    expect(updateSettingMock).toHaveBeenCalledWith("externalPreviewAdapters", "[]");
  });

  // Given: `indentSize:"4"`、`defaultSaveDirectory`、不正要素を含む`registeredStrings`を保存
  // When: `parseSettings`を呼ぶ
  // Then: `indentSize`は8、`defaultSaveDirectory`は維持、`registeredStrings`は`["ok"]`
  it("Scenario: 型の合わない項目だけ既定値へ落とす", () => {
    const settings = parseSettings(
      JSON.stringify({ indentSize: "4", defaultSaveDirectory: "C:\\memo.txt", registeredStrings: ["ok", 42, ""] })
    );
    expect(settings.indentSize).toBe(8);
    expect(settings.defaultSaveDirectory).toBe("C:\\memo.txt");
    expect(settings.registeredStrings).toEqual(["ok"]);
  });

  // Given: 旧形式の拡張子・空ラベル・不正`valueKind`を含む登録コマンド4件
  // When: `parseSettings`を呼ぶ
  // Then: 有効な2件だけを拡張子なしの共通コマンドとして復元
  it("Scenario: 旧形式の登録コマンドを全拡張子共通へ移行する", () => {
    const settings = parseSettings(JSON.stringify({
      registeredCommands: [
        { extension: ".HTML", label: " Chrome ", command: " C:\\chrome.exe {file} " },
        { extension: ".md", label: "Browser", command: " open {string} ", valueKind: "string" },
        { extension: ".txt", label: "", prefix: "ignored", command: "ignored" },
        { extension: ".js", label: "Invalid", prefix: "", command: "open", valueKind: "other" },
      ],
    }));
    expect(settings.registeredCommands).toEqual([
      { label: "Chrome", prefix: "", command: "C:\\chrome.exe {file}" },
      { label: "Browser", prefix: "", command: "open {string}", valueKind: "string" },
    ]);
  });

  // Given: `indentSize`に4または3を指定
  // When: `parseSettings`を呼ぶ
  // Then: 4は復元し、3は8にする
  it("Scenario: インデント幅はUIと同じ候補だけ復元する", () => {
    expect(parseSettings(JSON.stringify({ indentSize: 4 })).indentSize).toBe(4);
    expect(parseSettings(JSON.stringify({ indentSize: 3 })).indentSize).toBe(8);
  });

  // Feature: サイドバー幅の設定
  // Scenario: 保存済みの幅を復元し、不安全な値は画面に収まる範囲へ丸める
  // Given: 正常値・小さすぎる値・大きすぎる値を設定ファイルへ保存する
  // When: `parseSettings`を呼ぶ
  // Then: 正常値は維持し、範囲外は安全な境界値へ戻す
  it("Scenario: サイドバー幅を安全に復元する", () => {
    expect(parseSettings(JSON.stringify({ sidebarWidth: 360 })).sidebarWidth).toBe(360);
    expect(parseSettings(JSON.stringify({ sidebarWidth: 1 })).sidebarWidth).toBe(120);
    expect(parseSettings(JSON.stringify({ sidebarWidth: 9999 })).sidebarWidth).toBe(640);
    expect(parseSettings("{}").sidebarWidth).toBe(220);
  });

  // Given: 有効なフォント設定と空文字/小数サイズの設定
  // When: `parseSettings`を呼ぶ
  // Then: 有効値は復元し、不正値は既定フォントと14に戻す
  it("Scenario: フォント設定を復元し、不正な値は既定値へ戻す", () => {
    const saved = parseSettings(JSON.stringify({ fontFamily: "Meiryo, sans-serif", fontSize: 16 }));
    expect(saved.fontFamily).toBe("Meiryo, sans-serif");
    expect(saved.fontSize).toBe(16);
    expect(saved.previewFontSize).toBe(16);

    const invalid = parseSettings(JSON.stringify({ fontFamily: "", fontSize: 12.5 }));
    expect(invalid.fontFamily).toBe('Consolas, "MS Gothic", monospace');
    expect(invalid.fontSize).toBe(14);
    expect(invalid.previewFontSize).toBe(14);
  });

  // Given: Markdownの通常改行設定が未設定・`false`・不正値として保存されている
  // When: `parseSettings`を呼ぶ
  // Then: 既定値は有効、明示したbooleanだけ復元し、不正値は既定値へ戻す
  it("Scenario: Markdown通常改行設定を安全に復元する", () => {
    expect(parseSettings("{}").markdownSoftBreaks).toBe(true);
    expect(parseSettings(JSON.stringify({ markdownSoftBreaks: false })).markdownSoftBreaks).toBe(false);
    expect(parseSettings(JSON.stringify({ markdownSoftBreaks: "false" })).markdownSoftBreaks).toBe(true);
  });

  // Given: Markdown行間が未設定・有効値・範囲外として保存されている
  // When: `parseSettings`を呼ぶ
  // Then: 既定値は1.65、有効値は復元し、範囲外は既定値へ戻す
  it("Scenario: Markdown行間設定を安全に復元する", () => {
    expect(parseSettings("{}").markdownLineHeight).toBe(1.65);
    expect(parseSettings(JSON.stringify({ markdownLineHeight: 1.9 })).markdownLineHeight).toBe(1.9);
    expect(parseSettings(JSON.stringify({ markdownLineHeight: 1.39 })).markdownLineHeight).toBe(1.65);
    expect(parseSettings(JSON.stringify({ markdownLineHeight: 2.01 })).markdownLineHeight).toBe(1.65);
    expect(parseSettings(JSON.stringify({ markdownLineHeight: "1.8" })).markdownLineHeight).toBe(1.65);
  });

  // Given: Markdown見出し下線設定が未設定・有効値・不正値として保存されている
  // When: `parseSettings`を呼ぶ
  // Then: 既定値は無効、有効なbooleanだけ復元し、不正値は無効へ戻す
  it("Scenario: Markdown見出し下線設定を安全に復元する", () => {
    expect(parseSettings("{}").markdownHeadingUnderlines).toBe(false);
    expect(parseSettings(JSON.stringify({ markdownHeadingUnderlines: true })).markdownHeadingUnderlines).toBe(true);
    expect(parseSettings(JSON.stringify({ markdownHeadingUnderlines: "true" })).markdownHeadingUnderlines).toBe(false);
  });

  // Feature: Markdown数式表示
  // Scenario: 数式表示設定の既定値・明示値・不正値を安全に復元する
  // Given: markdownMathEnabledが未設定・false・不正値として保存されている
  // When: `parseSettings`を呼ぶ
  // Then: 既定値はtrue、明示したbooleanだけ復元し、不正値はtrueへ戻す
  it("Scenario: Markdown数式表示設定を安全に復元する", () => {
    const defaults = parseSettings("{}");
    expect(defaults.markdownMathEnabled).toBe(true);
    expect("markdownMathAiCopyRecoveryEnabled" in defaults).toBe(false);

    const disabled = parseSettings(JSON.stringify({
      markdownMathEnabled: false,
    }));
    expect(disabled.markdownMathEnabled).toBe(false);

    const invalid = parseSettings(JSON.stringify({
      markdownMathEnabled: "false",
    }));
    expect(invalid.markdownMathEnabled).toBe(true);
  });

  // Given: SQLiteプレビュー行数が未設定・大きな正整数・0・小数として保存されている
  // When: `parseSettings`を呼ぶ
  // Then: 既定値100、大きな正整数を復元し、不正値は既定値へ戻す
  it("Scenario: SQLiteプレビュー行数を上限なしで安全に復元する", () => {
    expect(parseSettings("{}").sqlitePreviewRows).toBe(100);
    expect(parseSettings(JSON.stringify({ sqlitePreviewRows: 1000000 })).sqlitePreviewRows).toBe(1000000);
    expect(parseSettings(JSON.stringify({ sqlitePreviewRows: 0 })).sqlitePreviewRows).toBe(100);
    expect(parseSettings(JSON.stringify({ sqlitePreviewRows: 1.5 })).sqlitePreviewRows).toBe(100);
    expect(parseSettings(JSON.stringify({ sqlitePreviewRows: "100" })).sqlitePreviewRows).toBe(100);
  });

  // Given: エディタ用サイズ16とプレビュー用サイズ20を保存
  // When: `parseSettings`を呼ぶ
  // Then: それぞれのサイズを独立して復元する
  it("Scenario: エディタとプレビューの文字サイズを別々に復元する", () => {
    const saved = parseSettings(JSON.stringify({ fontSize: 16, previewFontSize: 20 }));
    expect(saved.fontSize).toBe(16);
    expect(saved.previewFontSize).toBe(20);
  });

  // Feature: 拡張子別連携設定の削除
  // Scenario: 旧設定キーを含む設定JSONを復元する
  // Given: 旧版のexternalEditorCommandsとexternalPreviewCommandsが保存されている
  // When: parseSettingsを呼ぶ
  // Then: 旧設定は読み込まず、現在の登録コマンドだけを復元する
  it("Scenario: 旧版の拡張子別連携設定を無視する", () => {
    const settings = parseSettings(JSON.stringify({
      externalEditorCommands: { txt: [{ name: "メモ帳", command: "notepad {file}" }] },
      externalPreviewCommands: { image: "viewer {file}" },
      registeredCommands: [{ label: "メモ帳", command: "notepad {file}" }],
    }));

    expect(settings.registeredCommands).toEqual([
      { label: "メモ帳", prefix: "", command: "notepad {file}" },
    ]);
    expect(settings).not.toHaveProperty("externalEditorCommands");
    expect(settings).not.toHaveProperty("externalPreviewCommands");
  });

  // Feature: 外部プレビューキャッシュ保存場所の設定
  // Scenario: 未設定はバックエンド既定場所として復元し、保存済みの場所は保持する
  // Given: プレビューキャッシュ保存場所が未設定または `D:\\WasabiPad\\preview-cache` として保存されている
  // When: `parseSettings`を呼ぶ
  // Then: 未設定は`null`、保存済みの場所は同じ文字列になる
  it("Scenario: プレビューキャッシュ保存場所を復元する", () => {
    expect(parseSettings("{}").previewCacheDirectory).toBeNull();
    expect(parseSettings(JSON.stringify({ previewCacheDirectory: "D:\\WasabiPad\\preview-cache" }))
      .previewCacheDirectory).toBe("D:\\WasabiPad\\preview-cache");
  });

  // Feature: 外部プレビュー一時保存先
  // Scenario: 現在の保存先と過去に使った保存先を復元する
  // Given: 外部プレビュー一時保存先と、型の異なる要素を含む履歴が保存されている
  // When: `parseSettings`を呼ぶ
  // Then: 現在の場所を保持し、有効な履歴だけを重複なしで復元する
  it("Scenario: 外部プレビュー一時保存先と履歴を復元する", () => {
    const settings = parseSettings(JSON.stringify({
      externalPreviewTemporaryDirectory: "D:\\WasabiPad\\preview-jobs",
      externalPreviewTemporaryDirectories: [
        "C:\\old-preview-jobs",
        "D:\\WasabiPad\\preview-jobs",
        "C:\\old-preview-jobs",
        42,
        "",
      ],
    }));

    expect(settings.externalPreviewTemporaryDirectory).toBe("D:\\WasabiPad\\preview-jobs");
    expect(settings.externalPreviewTemporaryDirectories)
      .toEqual(["C:\\old-preview-jobs", "D:\\WasabiPad\\preview-jobs"]);
  });

  // Feature: 外部プレビューキャッシュ保存場所の設定
  // Scenario: 不正な保存場所は未設定へ戻す
  // Given: 数値・空文字・配列をプレビューキャッシュ保存場所として保存する
  // When: `parseSettings`を呼ぶ
  // Then: どの値も`null`として復元する
  it("Scenario: 不正なプレビューキャッシュ保存場所を無効化する", () => {
    expect(parseSettings(JSON.stringify({ previewCacheDirectory: 42 })).previewCacheDirectory).toBeNull();
    expect(parseSettings(JSON.stringify({ previewCacheDirectory: "" })).previewCacheDirectory).toBeNull();
    expect(parseSettings(JSON.stringify({ previewCacheDirectory: [] })).previewCacheDirectory).toBeNull();
  });

  // Given: フォント・デフォルト保存先・登録項目を変更し、再開タブも保存済み
  // When: アプリ設定だけを初期化する
  // Then: ユーザー設定は既定値へ戻り、再開タブは保持する
  it("Scenario: アプリ設定の初期化はセッション状態を保持する", async () => {
    const openTabs = {
      tabs: [{ id: "tab-1", path: "memo.txt", kind: "file" as const, label: "memo" }],
      activeId: "tab-1",
    };
    setSetting("openTabs", openTabs);
    setSetting("fontSize", 20);
    setSetting("markdownSoftBreaks", false);
    setSetting("markdownLineHeight", 1.9);
    setSetting("markdownHeadingUnderlines", true);
    setSetting("sqlitePreviewRows", 250);
    setSetting("defaultSaveDirectory", "C:\\work");
    setSetting("registeredStrings", ["snippet"]);
    await flushSettings();
    updateSettingMock.mockClear();

    resetUserSettings();
    await flushSettings();

    expect(getSetting("fontSize")).toBe(14);
    expect(getSetting("markdownSoftBreaks")).toBe(true);
    expect(getSetting("markdownLineHeight")).toBe(1.65);
    expect(getSetting("markdownHeadingUnderlines")).toBe(false);
    expect(getSetting("sqlitePreviewRows")).toBe(100);
    expect(getSetting("defaultSaveDirectory")).toBeNull();
    expect(getSetting("registeredStrings")).toEqual([]);
    expect(getSetting("openTabs")).toEqual(openTabs);
    expect(updateSettingMock).not.toHaveBeenCalledWith("openTabs", expect.anything());
  });

  // Feature: 外部プレビューキャッシュ保存場所の設定
  // Scenario: アプリ設定の初期化でプレビューキャッシュ保存場所を既定値へ戻す
  // Given: プレビューキャッシュ保存場所を `D:\\WasabiPad\\preview-cache` へ変更している
  // When: アプリ設定だけを初期化する
  // Then: 保存場所は`null`へ戻り、その値を保存する
  it("Scenario: 設定初期化でプレビューキャッシュ保存場所を戻す", async () => {
    setSetting("previewCacheDirectory", "D:\\WasabiPad\\preview-cache");
    await flushSettings();
    updateSettingMock.mockClear();

    resetUserSettings();
    await flushSettings();

    expect(getSetting("previewCacheDirectory")).toBeNull();
    expect(updateSettingMock).toHaveBeenCalledWith("previewCacheDirectory", "null");
  });

  // Feature: 外部プレビュー一時保存先の後始末
  // Scenario: アプリ設定を初期化しても、以前の保存先の掃除履歴を残す
  // Given: 外部プレビューで使用した場所が履歴にある
  // When: アプリ設定だけを初期化する
  // Then: 現在の保存先は既定へ戻るが、過去の場所は掃除履歴に残る
  it("Scenario: 設定初期化後も外部プレビュー保存先の掃除履歴を保持する", async () => {
    setSetting("externalPreviewTemporaryDirectory", "D:\\WasabiPad\\preview-jobs");
    setSetting("externalPreviewTemporaryDirectories", ["D:\\WasabiPad\\preview-jobs"]);
    await flushSettings();

    resetUserSettings();
    await flushSettings();

    expect(getSetting("externalPreviewTemporaryDirectory")).toBeNull();
    expect(getSetting("externalPreviewTemporaryDirectories")).toEqual(["D:\\WasabiPad\\preview-jobs"]);
  });

  // Given: プレビュー用文字サイズを20へ変更する
  // When: 設定保存をflushする
  // Then: エディタ用`fontSize`とは別のキーへ保存する
  it("Scenario: プレビュー文字サイズは専用キーへ保存する", async () => {
    setSetting("previewFontSize", 20);

    await flushSettings();

    expect(updateSettingMock).toHaveBeenCalledWith("previewFontSize", "20");
  });

  // Given: Markdown通常改行を無効にする
  // When: 設定保存をflushする
  // Then: 専用キーへboolean値を保存する
  it("Scenario: Markdown通常改行設定は専用キーへ保存する", async () => {
    setSetting("markdownSoftBreaks", false);

    await flushSettings();

    expect(updateSettingMock).toHaveBeenCalledWith("markdownSoftBreaks", "false");
  });

  // Given: Markdown行間を1.8へ変更する
  // When: 設定保存をflushする
  // Then: 専用キーへ数値を保存する
  it("Scenario: Markdown行間設定は専用キーへ保存する", async () => {
    setSetting("markdownLineHeight", 1.8);

    await flushSettings();

    expect(updateSettingMock).toHaveBeenCalledWith("markdownLineHeight", "1.8");
  });

  // Given: Markdown見出し下線を有効にする
  // When: 設定保存をflushする
  // Then: 専用キーへboolean値を保存する
  it("Scenario: Markdown見出し下線設定は専用キーへ保存する", async () => {
    setSetting("markdownHeadingUnderlines", true);

    await flushSettings();

    expect(updateSettingMock).toHaveBeenCalledWith("markdownHeadingUnderlines", "true");
  });

  // Given: `workspaceSearchOptions`未設定または`{ max_files: 5 }`
  // When: `parseSettings`を呼ぶ
  // Then: 未設定は`null`、設定済みは同じオブジェクトを返す
  it("Scenario: 未設定のフォルダ検索オプションは null のまま返す", () => {
    expect(parseSettings("{}").workspaceSearchOptions).toBeNull();
    expect(parseSettings(JSON.stringify({ workspaceSearchOptions: { max_files: 5 } })).workspaceSearchOptions)
      .toEqual({ max_files: 5 });
  });

  // Given: `goto:{ line: 1 }`を持つStoredTab
  // When: `parseSettings`を呼ぶ
  // Then: `openTabs.tabs`は空配列
  it("Scenario: 不正なStoredTab.gotoを復元しない", () => {
    const settings = parseSettings(JSON.stringify({
      openTabs: {
        tabs: [{ id: "tab-1", path: "memo.txt", kind: "file", label: "memo", goto: { line: 1 } }],
        activeId: "tab-1",
      },
    }));

    expect(settings.openTabs.tabs).toEqual([]);
  });

  // Given: `openTabs`の一つに不正なfileTreeWidthがある
  // When: `parseSettings`を呼ぶ
  // Then: タブを保持し、幅だけを未設定へ戻す
  it("Scenario: 不正なタブ別幅だけを既定扱いへ戻す", () => {
    const settings = parseSettings(JSON.stringify({
      openTabs: {
        tabs: [{ id: "tab-1", path: "memo.txt", kind: "file", label: "memo", fileTreeWidth: "wide" }],
        activeId: "tab-1",
      },
    }));

    expect(settings.openTabs).toEqual({
      tabs: [{ id: "tab-1", path: "memo.txt", kind: "file", label: "memo" }],
      activeId: "tab-1",
    });
  });

  // Given: `openTabs`保存は`"openTabs failed"`で失敗し、次の保存は成功
  // When: 2キーを設定して`flushSettings`を呼ぶ
  // Then: 失敗理由をrejectし、保存mockは2回呼ぶ
  it("Scenario: 先行保存の失敗を後続成功で握り潰さない", async () => {
    updateSettingMock
      .mockRejectedValueOnce(new Error("openTabs failed"))
      .mockResolvedValueOnce(undefined);

    setSetting("openTabs", { tabs: [], activeId: null });
    setSetting("indentSize", 4);

    await expect(flushSettings()).rejects.toThrow("openTabs failed");
    expect(updateSettingMock).toHaveBeenCalledTimes(2);
  });

  // Given: `indentSize`を4へ保存後8へ上書きし、初回保存だけ失敗
  // When: `flushSettings`を呼ぶ
  // Then: `undefined`でresolveする
  it("Scenario: 失敗したキーを再保存できればflushを成功扱いに戻す", async () => {
    updateSettingMock
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce(undefined);

    setSetting("indentSize", 4);
    setSetting("indentSize", 8);

    await expect(flushSettings()).resolves.toBeUndefined();
  });

  // Given: 保存mockが`undefined`をreject
  // When: `indentSize`を4にして`flushSettings`を呼ぶ
  // Then: `undefined`のままrejectする
  it("Scenario: undefinedの保存失敗もflushSettingsで通知する", async () => {
    updateSettingMock.mockRejectedValueOnce(undefined);
    setSetting("indentSize", 4);

    await expect(flushSettings()).rejects.toBeUndefined();
  });

  // Feature: 設定保存のflush
  // Scenario: flush中に新しい設定保存が追加される
  // Given: 最初の保存が未解決
  // When: flushSettingsを開始してから別の設定を変更する
  // Then: 後から追加された保存も完了してからflushする
  it("Scenario: flush中に追加された設定保存も待つ", async () => {
    let releaseFirst!: () => void;
    updateSettingMock.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve; }));

    setSetting("indentSize", 4);
    const flushing = flushSettings();
    await vi.waitFor(() => expect(updateSettingMock).toHaveBeenCalledOnce());
    setSetting("fontSize", 16);
    releaseFirst();

    await flushing;
    expect(updateSettingMock).toHaveBeenCalledTimes(2);
  });

  // Given: 共通名の外部表示設定が未設定か、保存済みの真偽値がある
  // When: 保存・再読込し、不正なkeyや真偽値以外を読み込む
  // Then: 形式やadapterに依存せず有効な真偽値だけを復元する
  it("Scenario: 外部プレビューの真偽値表示設定を保存し検証する", async () => {
    const key = "wasabipad.music-preview.chord-keyboard-diagrams";
    expect(parseSettings("{}").externalPreviewPreferences).toEqual({});
    setSetting("externalPreviewPreferences", { [key]: true });
    await flushSettings();
    expect(updateSettingMock).toHaveBeenCalledWith("externalPreviewPreferences", JSON.stringify({ [key]: true }));
    loadSettingsMock.mockResolvedValue(JSON.stringify({ externalPreviewPreferences: { [key]: false } }));
    await initSettings();
    expect(getSetting("externalPreviewPreferences")).toEqual({ [key]: false });
    const longest = "x".repeat(128);
    expect(parseSettings(JSON.stringify({ externalPreviewPreferences: {
      [key]: false, [longest]: true, "Bad Key": true, other: "true", "": true, ["x".repeat(129)]: true,
    } })).externalPreviewPreferences).toEqual({ [key]: false, [longest]: true });
    for (const value of [null, [], true, "true"]) {
      expect(parseSettings(JSON.stringify({ externalPreviewPreferences: value })).externalPreviewPreferences).toEqual({});
    }
    resetUserSettings();
    expect(getSetting("externalPreviewPreferences")).toEqual({});
    await flushSettings();
  });

  // Feature: 同一設定キーの未送信更新コアレス
  // Scenario: 送信待機中に同一キーを複数回更新すると最新値だけ1回送信する
  // Given: 最初の setSetting("sidebarWidth", 200) の updateSetting が未解決である
  // When: 完了前に 210, 220, 230 を連続更新し、最初の保存を解決して flushSettings() する
  // Then: updateSetting は 200 と 230 の計2回だけ呼ばれ、中間値 210, 220 は送信されない
  it("Scenario: 送信待機中の同一キー連続更新を最新値へコアレスする", async () => {
    let releaseFirst!: () => void;
    updateSettingMock.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve; }));

    setSetting("sidebarWidth", 200);
    await vi.waitFor(() => expect(updateSettingMock).toHaveBeenCalledOnce());
    setSetting("sidebarWidth", 210);
    setSetting("sidebarWidth", 220);
    setSetting("sidebarWidth", 230);
    releaseFirst();

    await flushSettings();
    expect(updateSettingMock).toHaveBeenCalledTimes(2);
    expect(updateSettingMock).toHaveBeenNthCalledWith(1, "sidebarWidth", "200");
    expect(updateSettingMock).toHaveBeenNthCalledWith(2, "sidebarWidth", "230");
  });

  // Feature: 標準プレビューON/OFF設定の永続化と後方互換
  // Scenario: 未設定や部分欠損・不正値を含む設定JSONから安全に全11種を復元する
  // Given: enabledStandardPreviews が未指定または一部のみ記載・不正型を含む設定JSON
  // When: parseSettings を呼ぶ
  // Then: 未指定・不正型は true にフォールバックし、明示された boolean は保持する
  it("Scenario: enabledStandardPreviewsの欠損と不正値を既定値trueで補完する", () => {
    const empty = parseSettings("{}");
    expect(Object.values(empty.enabledStandardPreviews).every((v) => v === true)).toBe(true);
    expect(Object.keys(empty.enabledStandardPreviews)).toHaveLength(11);
    expect(empty.enabledStandardPreviews.diff).toBe(true);

    const partial = parseSettings(JSON.stringify({
      enabledStandardPreviews: { pdf: false, binary: "invalid", unknown: false },
    }));
    expect(partial.enabledStandardPreviews.pdf).toBe(false);
    expect(partial.enabledStandardPreviews.binary).toBe(true);
    expect(partial.enabledStandardPreviews.markdown).toBe(true);
    expect("unknown" in partial.enabledStandardPreviews).toBe(false);
  });

  // Feature: 標準プレビュー自動表示設定の永続化と後方互換
  // Scenario: autoOpenStandardPreviews の欠損や不正値を既定値 true で補完し diff を含めない
  // Given: autoOpenStandardPreviews が未指定または部分欠損・不正型を含む設定JSON
  // When: parseSettings を呼ぶ
  // Then: 10種すべてが復元され、未指定・不正型は true、diff や未知キーは除外される
  it("Scenario: autoOpenStandardPreviewsの欠損と不正値を既定値trueで補完する", () => {
    const empty = parseSettings("{}");
    expect(Object.values(empty.autoOpenStandardPreviews).every((v) => v === true)).toBe(true);
    expect(Object.keys(empty.autoOpenStandardPreviews)).toHaveLength(10);
    expect("diff" in empty.autoOpenStandardPreviews).toBe(false);

    const partial = parseSettings(JSON.stringify({
      autoOpenStandardPreviews: { markdown: false, git: false, binary: "bad", diff: false },
    }));
    expect(partial.autoOpenStandardPreviews.markdown).toBe(false);
    expect(partial.autoOpenStandardPreviews.git).toBe(false);
    expect(partial.autoOpenStandardPreviews.binary).toBe(true);
    expect("diff" in partial.autoOpenStandardPreviews).toBe(false);
  });

  // Feature: 設定ストアの購読通知
  // Scenario: setSettingで値が変化した時だけ購読者へ通知し解除後は呼ばれない
  // Given: fontSize の購読リスナを登録した設定ストア
  // When: 同じ値・異なる値・解除後の値で setSetting を呼ぶ
  // Then: 同値では未呼出、変化時は (newValue, previousValue) で通知され、解除後は呼ばれない
  it("Scenario: setSettingで値が変化した時だけ購読者へ通知し解除後は呼ばない", async () => {
    await initSettings();
    const initial = getSetting("fontSize");
    const listener = vi.fn();
    const unsubscribe = subscribeSetting("fontSize", listener);

    setSetting("fontSize", initial);
    expect(listener).not.toHaveBeenCalled();

    setSetting("fontSize", 18);
    expect(listener).toHaveBeenCalledWith(18, initial);

    unsubscribe();
    setSetting("fontSize", 20);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  // Feature: 設定ストアの購読通知
  // Scenario: resetUserSettingsで既定値と異なる項目だけ購読者へ通知される
  // Given: markdownSoftBreaks=false に変更し購読リスナを登録した状態
  // When: resetUserSettings を実行する
  // Then: 変更されていた項目だけ既定値で通知される
  it("Scenario: resetUserSettingsで既定値へ戻った項目だけ購読通知される", async () => {
    await initSettings();
    setSetting("markdownSoftBreaks", false);
    const softBreaksListener = vi.fn();
    const indentListener = vi.fn();
    const unsub1 = subscribeSetting("markdownSoftBreaks", softBreaksListener);
    const unsub2 = subscribeSetting("indentSize", indentListener);
    try {
      resetUserSettings();
      expect(softBreaksListener).toHaveBeenCalledWith(true, false);
      expect(indentListener).not.toHaveBeenCalled();
    } finally {
      unsub1();
      unsub2();
    }
  });

  // Feature: 既定値の深い複製とレガシー移行失敗時の設定保護 (M-12)
  // Scenario: parseSettingsResult の破損フォールバックと resetUserSettings は既定値オブジェクトを参照共有しない
  // Given: 破損JSONのパース結果と resetUserSettings() 後の設定値
  // When: 返された配列・オブジェクトを破壊的に変更してから再度パース/リセットする
  // Then: DEFAULTS が汚染されず常にクリーンな既定値が返る
  it("Scenario: 破損フォールバックと resetUserSettings が既定値を深く複製し汚染しない", async () => {
    const broken = parseSettingsResult("{invalid");
    expect(broken.corrupted).toBe(true);
    broken.settings.registeredStrings.push("polluted");
    broken.settings.autoOpenStandardPreviews.markdown = false;

    const fresh = parseSettingsResult("{invalid");
    expect(fresh.settings.registeredStrings).toEqual([]);
    expect(fresh.settings.autoOpenStandardPreviews.markdown).toBe(true);

    await initSettings();
    resetUserSettings();
    getSetting("registeredStrings").push("mutated-after-reset");
    getSetting("autoOpenStandardPreviews").markdown = false;

    resetUserSettings();
    expect(getSetting("registeredStrings")).toEqual([]);
    expect(getSetting("autoOpenStandardPreviews").markdown).toBe(true);
  });

  // Scenario: initSettings のレガシー外部プレビュー移行保存が失敗しても他の読み込み済み設定を保持する
  // Given: fontSize=22 とレガシー形式の externalPreviewAdapters を持つ設定JSONがあり、updateSetting が失敗する
  // When: initSettings(onWarning) を実行する
  // Then: onWarning が呼ばれるが、fontSize=22 は既定値で上書きされず保持される
  it("Scenario: レガシー移行の flushSettings 失敗時に他の読み込み済み設定を消失させない", async () => {
    loadSettingsMock.mockResolvedValueOnce(JSON.stringify({
      fontSize: 22,
      externalPreviewAdapters: [{ label: "legacy", command: "tool.exe" }],
    }));
    updateSettingMock.mockRejectedValueOnce(new Error("disk full"));
    const onWarning = vi.fn();

    await initSettings(onWarning);

    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(getSetting("fontSize")).toBe(22);
    expect(getSetting("externalPreviewAdapters")).toEqual([]);
  });

});
