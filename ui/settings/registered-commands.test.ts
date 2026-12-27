import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api", () => ({
  loadSettings: async () => "{}",
  updateSetting: vi.fn(async () => {}),
}));

import { initSettings } from "./settings";
import {
  isRegisteredCommand,
  validateCommandOutputPreviewTemplate,
} from "./registered-command-model";
import {
  addRegisteredCommand,
  commandLineForValue,
  commandRequiresShellConfirmation,
  commandsForKind,
  removeRegisteredCommand,
  updateRegisteredCommands,
  updateRegisteredCommand,
} from "./registered-commands";

describe("Feature: registered commands", () => {
  beforeEach(() => initSettings());

  // Given: prefixと`{file}`付きcommandを用意
  // When: `commandLineForValue`を呼ぶ
  // Then: prefix連結、対象pathだけ生値で置換
  it("Scenario: プレフィックスを連結し、対象ファイルを指定した場所だけ生値で置換する", () => {
    expect(commandLineForValue("cmd.exe /D /C", "powershell.exe -File {file}", "C:\\work\\page.ps1"))
      .toBe("cmd.exe /D /C powershell.exe -File C:\\work\\page.ps1");
    expect(commandLineForValue("", "powershell.exe", "C:\\work\\page.ps1"))
      .toBe("powershell.exe");
  });

  // Given: 実行ファイルpathに空白があり、prefixなし
  // When: `{file}`を置換
  // Then: 実行ファイルと対象pathをそれぞれ登録値のまま出力
  it("Scenario: 実行ファイルはプレフィックスなしで対象ファイルを渡す", () => {
    expect(commandLineForValue(
      "",
      '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" {file}',
      "C:\\work\\index.html",
    )).toBe('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" C:\\work\\index.html');
  });

  // Given: valueKind=`string`、`{string}`または`{file}`を含むcommand
  // When: 文字列値で置換
  // Then: `{string}`だけ生値で置換し、`{file}`は残す
  it("Scenario: メモビューは対象文字列用プレースホルダだけを置換する", () => {
    expect(commandLineForValue("", "open {string}", "https://example.com", "string"))
      .toBe("open https://example.com");
    expect(commandLineForValue("", "open {file}", "https://example.com", "string"))
      .toBe("open {file}");
  });

  // Given: 値に引用符・末尾`\`・改行・`$&`がある
  // When: 文字列placeholderを置換
  // Then: 各文字を保持した引用符なしcommandを生成
  it("Scenario: 対象値の引用符・改行・末尾バックスラッシュを保持する", () => {
    expect(commandLineForValue("", "open {string}", "a\"b\\", "string"))
      .toBe('open a"b\\');
    expect(commandLineForValue("", "open {string}", "line1\nline2", "string"))
      .toBe("open line1\nline2");
    expect(commandLineForValue("", "open {string}", "a$&b", "string"))
      .toBe("open a$&b");
  });

  // Given: 複数行の対象文字列と1行化・クリップボード用placeholderを含むcommand
  // When: `commandLineForValue`を呼ぶ
  // Then: `{string_one_line}`は改行をスペースへ変換し、`{copy_string_clipboard}`は空文字へ置換する
  it("Scenario: 改行を安全に1行化し、クリップボードplaceholderをコマンドから外す", () => {
    const value = "line 1\r\nline 2\nline 3\rline 4";

    expect(commandLineForValue("", "open {string_one_line}", value, "string"))
      .toBe("open line 1 line 2 line 3 line 4");
    expect(commandLineForValue("", "open {copy_string_clipboard}", value, "string"))
      .toBe("open ");
  });

  // Given: 改行とURL上で予約される`&`を含む選択文字列
  // When: `{string_in_url}`を置換する
  // Then: 選択文字列全体をURLクエリ値としてパーセントエンコードする
  it("Scenario: URL用プレースホルダーは複数行の選択文字列をエンコードする", () => {
    expect(commandLineForValue(
      'cmd.exe /D /C start ""',
      "https://translate.google.com/?op=translate^&sl=en^&tl=ja^&text={string_in_url}",
      "line 1 & line 2\nnext",
      "string",
    )).toBe(
      'cmd.exe /D /C start "" https://translate.google.com/?op=translate^&sl=en^&tl=ja^&text=line%201%20%26%20line%202%0Anext',
    );
  });

  // Given: HTML用とtxt用の登録コマンドを用意し、HTML用を同じ内容で重複登録する
  // When: 異なる拡張子のpathからcommand一覧を取得
  // Then: 拡張子に関係なく同じ一覧を返し、同じ内容は1件にまとめる
  it("Scenario: 登録コマンドを全拡張子のファイルで共通利用する", () => {
    addRegisteredCommand({ label: "Chrome", prefix: "", command: "chrome {file}" });
    addRegisteredCommand({ label: "Chrome", prefix: "", command: "chrome {file}" });
    addRegisteredCommand({ label: "メモ帳", prefix: "", command: "notepad {file}" });

    const expected = [
      { label: "Chrome", prefix: "", command: "chrome {file}" },
      { label: "メモ帳", prefix: "", command: "notepad {file}" },
    ];
    expect(commandsForKind()).toEqual(expected);
  });

  // Given: file用とstring用のcommandを登録
  // When: kindなし/kind=`string`で取得
  // Then: それぞれ対応する1件だけ返す
  it("Scenario: ファイル用と文字列用の共通登録コマンドを混同しない", () => {
    addRegisteredCommand({ label: "Chrome", prefix: "", command: "chrome {file}" });
    addRegisteredCommand({
      label: "Browser",
      prefix: "",
      command: "open {string}",
      valueKind: "string",
    });

    expect(commandsForKind()).toEqual([
      { label: "Chrome", prefix: "", command: "chrome {file}" },
    ]);
    expect(commandsForKind("string")).toEqual([
      { label: "Browser", prefix: "", command: "open {string}", valueKind: "string" },
    ]);
  });

  // Given: Chromeと別アプリを登録
  // When: Chromeをremove
  // Then: 別アプリだけ残る
  it("Scenario: 登録解除は対象の1件だけを削除する", () => {
    addRegisteredCommand({ label: "Chrome", prefix: "", command: "chrome {file}" });
    addRegisteredCommand({ label: "別アプリ", prefix: "", command: "other {file}" });

    removeRegisteredCommand(commandsForKind()[0]);

    expect(commandsForKind()).toEqual([
      { label: "別アプリ", prefix: "", command: "other {file}" },
    ]);
  });

  // Given: Chrome commandを登録済み
  // When: label/prefix/commandを更新
  // Then: 更新後のChrome Dev定義を返す
  it("Scenario: 登録コマンドの表示名と本文を更新する", () => {
    addRegisteredCommand({ label: "Chrome", prefix: "", command: "chrome {file}" });
    const command = commandsForKind()[0];

    updateRegisteredCommand(command, { label: "Chrome Dev", prefix: "cmd.exe /D /C", command: "chrome --incognito {file}" });

    expect(commandsForKind()).toEqual([
      { label: "Chrome Dev", prefix: "cmd.exe /D /C", command: "chrome --incognito {file}" },
    ]);
  });

  // Given: 同じ種類で内容が重なる2件の登録コマンドがある
  // When: 1件目を空欄または2件目と同じ表示名へ更新する
  // Then: 無効な編集結果や重複は保存候補にならない
  it("Scenario: 登録コマンド編集時に空欄と重複を保存しない", () => {
    const commands = [
      { label: "Editor", prefix: "", command: "code {file}" },
      { label: "Notepad", prefix: "", command: "code {file}" },
    ];

    expect(updateRegisteredCommands(commands, commands[0], {
      label: "   ", prefix: "", command: "code {file}",
    })).toBeNull();
    expect(updateRegisteredCommands(commands, commands[0], {
      label: "Notepad", prefix: "", command: "code {file}",
    })).toBeNull();
  });

  // Given: 対象文字列に `{string}` や `{string_one_line}` リテラルが含まれる
  // When: 複数プレースホルダを持つテンプレートへ単一パス置換する
  // Then: 置換後の文字列が別プレースホルダとして二重置換されない
  it("Scenario: 置換値に含まれるプレースホルダ文字列を二重展開しない", () => {
    expect(commandLineForValue("", "open {string_one_line} {string}", "a\n{string}", "string"))
      .toBe("open a {string} a\n{string}");
    expect(commandLineForValue("", "open {string_in_url} {string_one_line}", "{string_one_line}", "string"))
      .toBe("open %7Bstring_one_line%7D {string_one_line}");
  });

  // Feature: 文字列用登録コマンドへのコマンド出力プレビュー設定追加と後方互換性
  // Scenario: 出力方式別のテンプレート検証とシェル実行ファイル拒否を検証する
  // Given: memory / file 出力の各種コマンドテンプレートと旧設定互換オブジェクト
  // When: validateCommandOutputPreviewTemplate と isRegisteredCommand を呼ぶ
  // Then: {string}必須、memory時は{output}禁止、file時は{output}必須、シェル直接指定は拒否される
  it("Scenario: コマンド出力プレビューのテンプレート検証と後方互換性を満たす", () => {
    expect(validateCommandOutputPreviewTemplate("node cli.js --expr {string}", "memory")).toBeNull();
    expect(validateCommandOutputPreviewTemplate("node cli.js --expr {string} --out {output}", "file")).toBeNull();
    expect(validateCommandOutputPreviewTemplate("node cli.js --expr {string} --out {output}", "memory")).not.toBeNull();
    expect(validateCommandOutputPreviewTemplate("node cli.js --expr {string}", "file")).not.toBeNull();
    expect(validateCommandOutputPreviewTemplate("node cli.js --out {output}", "file")).not.toBeNull();
    expect(validateCommandOutputPreviewTemplate("cmd.exe /c echo {string}", "memory")).not.toBeNull();
    expect(validateCommandOutputPreviewTemplate("powershell -Command {string}", "memory")).not.toBeNull();
    expect(isRegisteredCommand({ label: "旧コマンド", command: "open {string}", valueKind: "string" })).toBe(true);
    expect(isRegisteredCommand({
      label: "グラフ",
      command: "node cli.js --expr {string}",
      valueKind: "string",
      outputPreview: true,
      outputFormat: "html",
      outputMode: "memory",
    })).toBe(true);
  });

  // Given: シェル経由コマンドと直接実行コマンド、およびメタ文字を含む値
  // When: commandRequiresShellConfirmation を判定する
  // Then: シェルコマンドかつメタ文字含む生値置換時のみ確認を要求する
  it("Scenario: シェルコマンドへのメタ文字置換のみ確認を要求する", () => {
    expect(commandRequiresShellConfirmation("cmd.exe /D /C", "echo {file}", "C:\\work\\a & calc.txt", "file")).toBe(true);
    expect(commandRequiresShellConfirmation("cmd.exe /D /C", "echo {file}", "C:\\work\\memo.txt", "file")).toBe(false);
    expect(commandRequiresShellConfirmation("", "notepad.exe {file}", "C:\\work\\a & calc.txt", "file")).toBe(false);
    expect(commandRequiresShellConfirmation("cmd.exe /D /C", 'start "" https://example.com/?q={string_in_url}', "a & b", "string")).toBe(true);
    expect(commandRequiresShellConfirmation("cmd.exe /D /C", 'start "" https://example.com/?q={string_in_url}', "hello", "string")).toBe(false);
    // PowerShell / cmd 共通のメタ文字 (; $ ` ' ! ( ) { } # @) でも確認を要求する
    for (const ch of [";", "$", "`", "'", "!", "(", ")", "{", "}", "#", "@"]) {
      expect(commandRequiresShellConfirmation("powershell.exe -Command", "echo {string}", `val${ch}x`, "string")).toBe(true);
    }
    // 拡張されたシェル・スクリプトホスト実行ファイルも確認対象とする
    for (const exe of ["wscript.exe", "cscript.exe", "mshta.exe", "bash.exe", "wsl.exe", "wt.exe", "run.ps1", "run.vbs"]) {
      expect(commandRequiresShellConfirmation("", `${exe} {file}`, "C:\\work\\a(b).txt", "file")).toBe(true);
    }
  });

  // Feature: 登録コマンドの{string}末尾改行除去
  // Scenario: 末尾に改行を含む選択文字列を{string}に展開し、シェル確認からも除外する
  // Given: 末尾に\r\nを含むパス文字列と、途中に\nを含む複数行文字列
  // When: commandLineForValue / commandRequiresShellConfirmation を呼ぶ
  // Then: {string}は末尾改行のみ除去され、途中改行は維持されて確認対象となる
  it("Scenario: {string}は末尾の連続改行のみ除去し、途中改行は保持する", () => {
    expect(commandLineForValue("", 'powershell "{string}"', "C:\\work\\release.ps1\r\n", "string"))
      .toBe('powershell "C:\\work\\release.ps1"');
    expect(commandLineForValue("", "open {string}", "line1\nline2\r\n", "string"))
      .toBe("open line1\nline2");
    expect(commandRequiresShellConfirmation("powershell", '"{string}"', "C:\\work\\release.ps1\r\n", "string"))
      .toBe(false);
    expect(commandRequiresShellConfirmation("powershell", '"{string}"', "line1\nline2", "string"))
      .toBe(true);
  });
});
