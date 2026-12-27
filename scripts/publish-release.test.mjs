import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishRelease, releaseAssets } from "./publish-release.mjs";

const tempDirs = [];

function createReleaseDir(files) {
  const dir = mkdtempSync(join(tmpdir(), "wasabipad-publish-release-"));
  tempDirs.push(dir);
  for (const file of files) {
    writeFileSync(join(dir, file), "");
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Feature: GitHubリリース公開の再試行", () => {
  // Scenario: 既存リリースへのasset uploadが一時的に503になる
  // Given: リリースは既に存在し、最初のuploadだけが503で失敗する
  // When: 同じタグとassetで公開処理を実行する
  // Then: リリースを作り直さず、uploadを待機後に再試行して成功する
  it("Scenario: 一時的なupload失敗を既存リリースへ再試行する", async () => {
    const calls = [];
    let uploadAttempts = 0;
    const run = vi.fn((args) => {
      calls.push(args);
      if (args[1] === "upload" && uploadAttempts++ === 0) {
        throw new Error("503 Service Unavailable");
      }
    });
    const sleep = vi.fn(async () => {});

    await publishRelease("v1.5.2", ["wasabipad.exe", "setup.exe"], { run, sleep });

    expect(calls.filter((args) => args[1] === "create")).toHaveLength(0);
    expect(calls.filter((args) => args[1] === "upload")).toHaveLength(2);
    expect(calls.filter((args) => args[1] === "edit")).toHaveLength(1);
    expect(sleep).toHaveBeenCalledOnce();
  });

  // Scenario: タグのリリースがまだ存在しない
  // Given: release viewだけがnot foundで失敗する
  // When: 公開処理を実行する
  // Then: リリースを1回作成してからassetをuploadする
  it("Scenario: 未作成のリリースを作成してassetを公開する", async () => {
    const calls = [];
    const run = vi.fn((args) => {
      calls.push(args);
      if (args[1] === "view") throw new Error("release not found");
    });

    await publishRelease("v1.5.2", ["wasabipad.exe", "setup.exe"], {
      run,
      sleep: async () => {},
    });

    expect(calls.map((args) => args[1])).toEqual(["view", "create", "upload", "edit"]);
  });

  // Scenario: asset uploadが再試行しても成功しない
  // Given: uploadが毎回失敗するdraftリリース
  // When: 設定回数まで公開処理を再試行する
  // Then: エラーを返し、不完全なリリースを公開しない
  it("Scenario: assetを揃えられないリリースはdraftのまま残す", async () => {
    const run = vi.fn((args) => {
      if (args[1] === "upload") throw new Error("503 Service Unavailable");
    });

    await expect(publishRelease("v1.5.2", ["wasabipad.exe", "setup.exe"], {
      run,
      sleep: async () => {},
      attempts: 2,
    })).rejects.toThrow("503 Service Unavailable");

    expect(run.mock.calls.filter(([args]) => args[1] === "upload")).toHaveLength(2);
    expect(run.mock.calls.filter(([args]) => args[1] === "edit")).toHaveLength(0);
  });
});

describe("Feature: リリースassetのバージョン一致検証", () => {
  // Scenario: タグ由来バージョンと一致するインストーラが1個存在する
  // Given: releaseディレクトリにwasabipad.exeとタグ一致の*-setup.exeがある
  // When: releaseAssets(tag) を呼び出す
  // Then: wasabipad.exe と該当インストーラのパスを返す
  it.each([
    ["v1.5.2", "WasabiPad_1.5.2_x64-setup.exe"],
    ["v1.5.2-rc.1", "WasabiPad_1.5.2-rc.1_x64-setup.exe"],
  ])("Scenario: タグ %s と一致するインストーラ %s を受け入れる", (tag, installer) => {
    const releaseDir = createReleaseDir(["wasabipad.exe", installer]);
    expect(releaseAssets(tag, { releaseDir })).toEqual([
      join(releaseDir, "wasabipad.exe"),
      join(releaseDir, installer),
    ]);
  });

  // Scenario: 古い版やプリリリース不一致のインストーラが残っている
  // Given: releaseディレクトリにタグと異なるバージョンの*-setup.exeがある
  // When: releaseAssets(tag) を呼び出す
  // Then: バージョン不一致エラーで公開を中止する
  it.each([
    ["v1.5.2", "WasabiPad_1.5.1_x64-setup.exe"],
    ["v1.5.2", "WasabiPad_1.5.2-rc.1_x64-setup.exe"],
    ["v1.5.2-rc.1", "WasabiPad_1.5.2_x64-setup.exe"],
  ])("Scenario: タグ %s と一致しないインストーラ %s を拒否する", (tag, installer) => {
    const releaseDir = createReleaseDir(["wasabipad.exe", installer]);
    expect(() => releaseAssets(tag, { releaseDir })).toThrow(
      `setup.exeのバージョンがタグ ${tag} と一致しません: ${installer}`,
    );
  });

  // Scenario: setup.exe が存在しないか複数存在する
  // Given: releaseディレクトリにsetup.exeが0個または2個ある
  // When: releaseAssets(tag) を呼び出す
  // Then: 検出数エラーで公開を中止する
  it("Scenario: setup.exeが1個でない場合は拒否する", () => {
    const emptyDir = createReleaseDir(["wasabipad.exe"]);
    expect(() => releaseAssets("v1.5.2", { releaseDir: emptyDir })).toThrow("setup.exeは1個必要です。検出数: 0");

    const multiDir = createReleaseDir([
      "wasabipad.exe",
      "WasabiPad_1.5.2_x64-setup.exe",
      "WasabiPad_1.5.1_x64-setup.exe",
    ]);
    expect(() => releaseAssets("v1.5.2", { releaseDir: multiDir })).toThrow("setup.exeは1個必要です。検出数: 2");
  });
});
