// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const { updateSetting } = vi.hoisted(() => ({
  updateSetting: vi.fn(async () => {}),
}));
vi.mock("../api", () => ({
  loadSettings: async () => "{}",
  updateSetting,
}));

import { hideMenu, showMenu } from "../shared/menu";
import { promptFields as promptFieldsImpl } from "../shared/prompt";
import {
  createRegisteredCommandMenu,
  promptRegisteredCommand,
  saveRegisteredCommand,
  type RegisteredCommandMenuServices,
} from "./registered-command-menu";
import { commandsForKind } from "./registered-commands";
import { initSettings } from "./settings";
import { MENU_ICON } from "../shared/menu-icons";

describe("Feature: shared registered-command context menu", () => {
  beforeEach(async () => {
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown);
    hideMenu();
    updateSetting.mockReset();
    updateSetting.mockResolvedValue(undefined);
    await initSettings();
  });

  // Given: 設定モーダルから開くファイル用の登録コマンドダイアログ
  // When: 共通ダイアログへ対象種別だけを渡す
  // Then: 右クリックと同じ入力欄と確認用プレビューを表示し、設定からも登録値を受け取れる
  it("Scenario: 対象種別を指定して登録コマンドダイアログを開く", async () => {
    const promptFields = vi.fn(async (...args: Parameters<typeof promptFieldsImpl>) => {
      expect(args[0]).toBe("コマンドを登録");
      expect(args[1][0].value).toBe("ファイル用コマンド");
      expect(args[1][1].label).toContain("{file}=対象ファイル");
      expect(args[2]).toEqual(expect.objectContaining({
        preview: expect.objectContaining({ label: "実行文字列（確認用）" }),
      }));
      return ["VS Code", "code {file}"];
    });

    await expect(promptRegisteredCommand(
      { promptFields, runExternalCommand: vi.fn(async () => {}) },
      "コマンドを登録",
      "file",
    )).resolves.toEqual({ label: "VS Code", prefix: "", command: "code {file}" });
  });

  // Given: ファイル用の登録コマンドを保存済み
  // When: 共通保存処理へ編集値を渡す
  // Then: 同じ種別の既存項目を更新し、設定保存を完了する
  it("Scenario: 共通登録コマンド保存処理で既存項目を更新する", async () => {
    await saveRegisteredCommand("file", { label: "Editor", prefix: "", command: "code {file}" });
    const previous = commandsForKind()[0];

    await saveRegisteredCommand("file", {
      label: "VS Code", prefix: "cmd.exe /D /C", command: "code --reuse-window {file}",
    }, previous);

    expect(commandsForKind()).toEqual([{
      label: "VS Code", prefix: "cmd.exe /D /C", command: "code --reuse-window {file}",
    }]);
  });

  // Given: memo.mdを対象にし、選択文字列を現在値として返す共通メニューと入力値
  // When: 「コマンドを登録...」で登録した後、複数行の選択文字列を変更して登録コマンドを実行する
  // Then: 登録時の入力欄は1つの広いコマンド欄で通常文字列とURL用文字列を示し、実行時は最新の選択文字列をURL用に変換し、対象パスは変えない
  it("Scenario: メモビューとフォルダビューで共有するメニューはURL用対象値を差し替える", async () => {
    let selected = "https://first.example";
    const promptFields = vi.fn(async (...args: Parameters<typeof promptFieldsImpl>) => {
      const fields = args[1];
      expect(fields).toHaveLength(5);
      expect(fields[0].label).toBe("表示名");
      expect(fields[1].label).toBe("出力モード");
      expect(fields[4].multiline).toBe(true);
      return ["Browser", "default", "html", "memory", "open {string_in_url}"];
    });
    const runExternalCommand = vi.fn(async () => {});
    const run = vi.fn<RegisteredCommandMenuServices["run"]>((_title, operation) => {
      void operation();
    });
    const services = { promptFields, runExternalCommand, run } satisfies RegisteredCommandMenuServices;
    const target = {
      path: "C:\\work\\memo.md",
      value: () => selected,
      valueKind: "string" as const,
    };
    const dropdown = document.getElementById("dropdown")!;

    showMenu(0, 0, [createRegisteredCommandMenu(target, services)]);
    expect(dropdown.querySelector(`.dd-item .${MENU_ICON.command}`)).not.toBeNull();
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "コマンドを登録...")!.click();
    await vi.waitFor(() => expect(commandsForKind("string")).toHaveLength(1));
    expect(commandsForKind("string")[0]).toMatchObject({ prefix: "", command: "open {string_in_url}" });

    selected = "line 1 & line 2\nnext";
    showMenu(0, 0, [createRegisteredCommandMenu(target, services)]);
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "登録コマンド ▸")!.click();
    expect([...dropdown.querySelectorAll<HTMLElement>(".dd-submenu .dd-item")]
      .every((item) => item.querySelector(".menu-icon, .fav-icon"))).toBe(true);
    dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item")!.click();

    await vi.waitFor(() => expect(runExternalCommand).toHaveBeenCalledWith({
      prefix: "",
      command: "open {string_in_url}",
      value: selected,
      valueKind: "string",
      path: target.path,
    }));
    expect(promptFields).toHaveBeenCalledOnce();
  });

  // Given: 複数行の選択文字列と`{copy_string_clipboard}`を含む登録コマンド
  // When: 登録コマンドを実行する
  // Then: 実行前に元の文字列をOSクリップボードへコピーし、登録済みテンプレートと値をバックエンドへ渡す
  it("Scenario: 登録コマンドが選択文字列をクリップボード経由で渡す", async () => {
    const selected = "line 1\nline 2";
    const promptFields = vi.fn(async () => ["Filter", "default", "html", "memory", "filter {copy_string_clipboard}"]);
    const writeClipboardText = vi.fn(async () => {});
    const runExternalCommand = vi.fn(async () => {});
    const run = vi.fn<RegisteredCommandMenuServices["run"]>((_title, operation) => {
      void operation();
    });
    const services = { promptFields, runExternalCommand, run, writeClipboardText } satisfies RegisteredCommandMenuServices;
    const target = {
      path: "C:\\work\\memo.md",
      value: () => selected,
      valueKind: "string" as const,
    };
    const dropdown = document.getElementById("dropdown")!;

    showMenu(0, 0, [createRegisteredCommandMenu(target, services)]);
    dropdown.querySelector<HTMLElement>(".dd-item")!.click();
    await vi.waitFor(() => expect(commandsForKind("string")).toHaveLength(1));

    showMenu(0, 0, [createRegisteredCommandMenu(target, services)]);
    dropdown.querySelector<HTMLElement>(".dd-item")!.click();
    dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item")!.click();

    await vi.waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith(selected));
    await vi.waitFor(() => expect(runExternalCommand).toHaveBeenCalledWith({
      prefix: "",
      command: "filter {copy_string_clipboard}",
      value: selected,
      valueKind: "string",
      path: target.path,
    }));
  });

  // Given: シェル経由の登録コマンドと `&` を含むファイル名
  // When: 登録コマンドをクリックして確認ダイアログでキャンセル/承認する
  // Then: キャンセル時は実行せず、承認時のみ実行する
  it("Scenario: シェルメタ文字を含む対象ファイルでは実行前に確認モーダルを挟む", async () => {
    await saveRegisteredCommand("file", { label: "Shell", prefix: "cmd.exe /D /C", command: "echo {file}" });
    const confirmMessage = vi.fn(async () => false);
    const runExternalCommand = vi.fn(async () => {});
    const run = vi.fn<RegisteredCommandMenuServices["run"]>((_title, operation) => {
      void operation();
    });
    const services = {
      promptFields: vi.fn(async () => null),
      confirmMessage,
      runExternalCommand,
      run,
    } satisfies RegisteredCommandMenuServices;
    const dropdown = document.getElementById("dropdown")!;

    showMenu(0, 0, [createRegisteredCommandMenu("C:\\work\\a & calc.txt", services)]);
    dropdown.querySelector<HTMLElement>(".dd-item")!.click();
    dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item")!.click();

    await vi.waitFor(() => expect(confirmMessage).toHaveBeenCalledOnce());
    expect(runExternalCommand).not.toHaveBeenCalled();

    confirmMessage.mockResolvedValueOnce(true);
    showMenu(0, 0, [createRegisteredCommandMenu("C:\\work\\a & calc.txt", services)]);
    dropdown.querySelector<HTMLElement>(".dd-item")!.click();
    dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item")!.click();

    await vi.waitFor(() => expect(runExternalCommand).toHaveBeenCalledWith({
      prefix: "cmd.exe /D /C",
      command: "echo {file}",
      value: "C:\\work\\a & calc.txt",
      valueKind: "file",
      path: "C:\\work\\a & calc.txt",
    }));
  });

  // Feature: コマンド出力プレビュー（文字列用登録コマンド拡張）
  // Scenario: プレビュー対応コマンド実行時にシェル確認なしでopenCommandOutputPreviewへ委譲する
  // Given: outputPreview=true の文字列用登録コマンドとシェル特殊文字を含む数式文字列
  // When: 登録コマンドメニューから該当コマンドをクリックする
  // Then: confirmMessageは呼ばれず、openCommandOutputPreviewに{string}値・出力形式・出力方式が渡される
  it("Scenario: コマンド出力プレビュー有効コマンドは確認なしで専用プレビュー起動へ渡す", async () => {
    await saveRegisteredCommand("string", {
      label: "グラフ表示",
      prefix: "",
      command: "node cli.js --expr {string}",
      outputPreview: true,
      outputFormat: "html",
      outputMode: "memory",
    });
    const confirmMessage = vi.fn(async () => false);
    const runExternalCommand = vi.fn(async () => {});
    const openCommandOutputPreview = vi.fn(async () => "viewer-1");
    const run = vi.fn<RegisteredCommandMenuServices["run"]>((_title, operation) => {
      void operation();
    });
    const services = {
      promptFields: vi.fn(),
      confirmMessage,
      runExternalCommand,
      openCommandOutputPreview,
      run,
    } satisfies RegisteredCommandMenuServices;
    const dropdown = document.getElementById("dropdown")!;

    showMenu(0, 0, [createRegisteredCommandMenu({
      path: "C:\\work\\laplace.md",
      value: "V(t)=V_0 e^{-t/RC} & | $",
      valueKind: "string",
    }, services)]);
    dropdown.querySelector<HTMLElement>(".dd-item")!.click();
    dropdown.querySelector<HTMLElement>(".dd-submenu .dd-item")!.click();

    await vi.waitFor(() => expect(openCommandOutputPreview).toHaveBeenCalledWith({
      label: "グラフ表示",
      prefix: "",
      command: "node cli.js --expr {string}",
      value: "V(t)=V_0 e^{-t/RC} & | $",
      outputFormat: "html",
      outputMode: "memory",
      workingDirectory: "C:\\work",
      workRoot: null,
    }));
    expect(confirmMessage).not.toHaveBeenCalled();
    expect(runExternalCommand).not.toHaveBeenCalled();
  });
});
