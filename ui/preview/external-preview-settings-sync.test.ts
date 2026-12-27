import { describe, expect, it } from "vitest";
import { computeExternalPreviewSettingsUpdate } from "./external-preview-settings-sync";
import type { ExternalPreviewAdapter } from "../shared/external-preview-adapter-model";

describe("Feature: 外部プレビューアダプタ設定更新の整合性", () => {
  const baseAdapter: ExternalPreviewAdapter = {
    id: "abc",
    name: "ABC",
    extensions: [".abc", ".abx"],
    command: "C:\\tools\\abc.exe",
    args: "{file} {output}",
    outputFormat: "html",
    outputMode: "file",
    preferExternal: false,
  };

  it("Scenario: 実行コマンドや引数を変更すると信頼済みIDから失効し、削除された拡張子選択も掃除する", () => {
    // Given: 信頼済みかつ .abc / .abx に割り当てられたアダプタ
    const next: ExternalPreviewAdapter = {
      ...baseAdapter,
      extensions: [".abc"],
      args: "--safe {file} {output}",
    };

    // When: 設定差分を計算する
    const update = computeExternalPreviewSettingsUpdate(baseAdapter, next, {
      adapters: [baseAdapter],
      selections: { ".abc": "abc", ".abx": "abc", ".md": "other" },
      trustedIds: ["abc", "other"],
    });

    // Then: .abx の選択が消え、abc が信頼済みIDから外れる
    expect(update.selections).toEqual({ ".abc": "abc", ".md": "other" });
    expect(update.trustedIds).toEqual(["other"]);
    expect(update.adapters).toEqual([next]);
  });

  it("Scenario: 名前や拡張子だけの変更では信頼済みIDを維持する", () => {
    // Given: コマンド・引数・出力モードが変わらない更新
    const next: ExternalPreviewAdapter = {
      ...baseAdapter,
      name: "ABC Renamed",
    };

    // When: 設定差分を計算する
    const update = computeExternalPreviewSettingsUpdate(baseAdapter, next, {
      adapters: [baseAdapter],
      selections: { ".abc": "abc" },
      trustedIds: ["abc"],
    });

    // Then: trustedIds の更新は発生しない
    expect(update.trustedIds).toBeUndefined();
    expect(update.adapters).toEqual([next]);
  });
});
