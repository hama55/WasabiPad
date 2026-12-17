import { describe, expect, it, vi } from "vitest";
import { promptExternalPreviewAdapter } from "./external-preview-adapter-dialog";
import type { promptFields as promptFieldsImpl } from "../shared/prompt";

describe("Feature: external preview adapter dialog", () => {
  // Feature: 外部プレビューの登録
  // Scenario: 入力値を正規化して保存用の設定へ変換する
  // Given: 名前・拡張子・実行コマンド・生成形式・優先順位が入力される
  // When: アダプタ設定ダイアログを確定する
  // Then: 拡張子と実行プログラムが正規化され、他の値が保持される
  it("Scenario: 登録値を保存用の形へ正規化する", async () => {
    const promptFields = vi.fn(async (..._args: Parameters<typeof promptFieldsImpl>) => [
      "ABC preview",
      ".ABC, abc, .mid",
      '  "C:\\Program Files\\renderer.exe" --input "{file}" --output \'{output}\'  ',
      "html",
      "file",
      "external",
    ]);

    const result = await promptExternalPreviewAdapter({ promptFields });

    expect(result).toEqual(expect.objectContaining({
      name: "ABC preview",
      extensions: ["abc", "mid"],
      command: "C:\\Program Files\\renderer.exe",
      args: '--input "{file}" --output \'{output}\'',
      outputFormat: "html",
      preferExternal: true,
    }));
    expect(result?.id).toBeTruthy();
    expect(promptFields).toHaveBeenCalledOnce();
    expect(promptFields.mock.calls[0][0]).toBe("外部プレビューを追加");
    expect(promptFields.mock.calls[0][1]).toHaveLength(6);
    expect(promptFields.mock.calls[0][1][4].options).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: "file" }),
      expect.objectContaining({ value: "memory" }),
    ]));
    expect(promptFields.mock.calls[0][1][5].options).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "外部プレビューを優先" }),
    ]));
    expect(promptFields.mock.calls[0][2]).toEqual(expect.objectContaining({
      preview: expect.objectContaining({ label: "実行文字列（確認用）" }),
    }));
  });

  // Feature: 外部プレビューのメモリ出力方式登録
  // Scenario: メモリ出力方式を選ぶと {file} のみで登録でき、{output} を含むとバリデーションエラーになる
  // Given: 出力方式に memory を選んだ入力値
  // When: アダプタ設定ダイアログを確定し、validate を検証する
  // Then: outputMode="memory" で正規化され、{output} を含むコマンドは拒否される
  it("Scenario: メモリ出力方式を選択して登録できる", async () => {
    const promptFields = vi.fn(async (..._args: Parameters<typeof promptFieldsImpl>) => [
      "Mem preview",
      ".abc",
      'renderer.exe "{file}"',
      "svg",
      "memory",
      "standard",
    ]);

    const result = await promptExternalPreviewAdapter({ promptFields });

    expect(result).toEqual(expect.objectContaining({
      name: "Mem preview",
      extensions: ["abc"],
      command: "renderer.exe",
      args: '"{file}"',
      outputFormat: "svg",
      outputMode: "memory",
      preferExternal: false,
    }));
    const cmdField = promptFields.mock.calls[0][1][2];
    expect(cmdField.validate?.('renderer.exe "{file}" "{output}"', ["", "", "", "svg", "memory", "standard"]))
      .toContain("{output}");
    expect(cmdField.validate?.('renderer.exe "{file}"', ["", "", "", "svg", "memory", "standard"]))
      .toBeNull();
  });

  // Feature: 外部プレビューの登録境界
  // Scenario: 必須プレースホルダーがない入力を保存しない
  // Given: `{output}`だけを含む引数が返される
  // When: アダプタ設定ダイアログを確定する
  // Then: 不正な設定は破棄される
  it("Scenario: 入力ファイルを渡さない設定を拒否する", async () => {
    const promptFields = vi.fn(async (..._args: Parameters<typeof promptFieldsImpl>) => [
      "ABC preview",
      "abc",
      "renderer {output}",
      "svg",
      "file",
      "standard",
    ]);

    await expect(promptExternalPreviewAdapter({ promptFields })).resolves.toBeNull();
  });

  // Given: ダイアログがキャンセルされる
  // When: アダプタ設定ダイアログを閉じる
  // Then: 設定変更なしでnullを返す
  it("Scenario: キャンセルは設定を変更しない", async () => {
    const promptFields = vi.fn(async (..._args: Parameters<typeof promptFieldsImpl>) => null);

    await expect(promptExternalPreviewAdapter({ promptFields })).resolves.toBeNull();
  });
});
