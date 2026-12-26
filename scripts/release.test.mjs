import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { runRelease } from "./release.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("Feature: release preconditions", () => {
  // Given: 作業ツリーはクリーンだが detached HEAD の状態にある
  // When: リリーススクリプトを実行する
  // Then: ファイル変更・コミット・タグ作成の前にエラーで失敗する
  it("Scenario: rejects detached HEAD before mutating files or creating commits", () => {
    const setWorkspaceVersion = vi.fn();
    const run = vi.fn();
    const output = vi.fn((_cmd, args) => {
      if (args[0] === "status") return "";
      if (args[0] === "branch") return "";
      return "";
    });

    expect(() =>
      runRelease("1.9.4", {
        run,
        output,
        workspaceVersion: () => "1.9.3",
        setWorkspaceVersion,
      })
    ).toThrow("detached HEAD ではリリースできません。");

    expect(setWorkspaceVersion).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  // Given: ローカルにはタグが存在しないがリモート origin に同名タグが存在する
  // When: リリーススクリプトを実行する
  // Then: ファイル変更・コミット・タグ作成の前にエラーで失敗する
  it("Scenario: rejects existing remote tag before mutating files or creating commits", () => {
    const setWorkspaceVersion = vi.fn();
    const run = vi.fn();
    const output = vi.fn((_cmd, args) => {
      if (args[0] === "status") return "";
      if (args[0] === "branch") return "main";
      if (args[0] === "tag") return "";
      if (args[0] === "ls-remote") return "abc123\trefs/tags/v1.9.4";
      return "";
    });

    expect(() =>
      runRelease("1.9.4", {
        run,
        output,
        workspaceVersion: () => "1.9.3",
        setWorkspaceVersion,
      })
    ).toThrow("v1.9.4 はすでにリモート origin に存在します。");

    expect(setWorkspaceVersion).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  // Given: 作業ツリーがクリーンで有効なブランチにおりローカル・リモート共にタグが存在しない
  // When: リリーススクリプトを実行する
  // Then: 事前検証（生成物・cargo fmt・build・cargo test・cargo clippy）を版番号更新前に完了し、その後にバージョン同期・コミット・タグ作成・push を順に実行する
  it("Scenario: runs all verification gates before version mutation and pushes branch and tag", () => {
    const steps = [];
    const output = vi.fn((_cmd, args) => {
      steps.push(`output:${args.join(" ")}`);
      if (args[0] === "branch") return "main";
      return "";
    });
    const run = vi.fn((_cmd, args) => {
      steps.push(`run:${args.join(" ")}`);
    });
    const setWorkspaceVersion = vi.fn(() => {
      steps.push("setWorkspaceVersion");
    });

    runRelease("1.9.4", {
      run,
      output,
      workspaceVersion: () => "1.9.3",
      setWorkspaceVersion,
    });

    expect(steps.slice(0, 10)).toEqual([
      "output:status --porcelain",
      "output:branch --show-current",
      "output:tag --list v1.9.4",
      "output:ls-remote --tags origin refs/tags/v1.9.4",
      "run:run check:generated",
      "run:fmt --all -- --check",
      "run:run build",
      "run:test --workspace --locked",
      "run:clippy --workspace --all-targets --locked -- -D warnings",
      "setWorkspaceVersion",
    ]);
    expect(steps.slice(-2)).toEqual([
      "run:push origin main",
      "run:push origin v1.9.4",
    ]);
  });

  // Feature: release Rust verification gate
  // Scenario: aborts before mutating version files when cargo fmt or clippy fails
  // Given: cargo fmt または cargo clippy がエラーを返す状態
  // When: リリーススクリプトを実行する
  // Then: 版番号ファイルを変更せず、git add / commit / tag / push も呼ばれない
  it.each([
    ["fmt", "fmt failed"],
    ["clippy", "clippy failed"],
  ])("Scenario: aborts before mutating files when cargo %s fails", (subcommand, message) => {
    const calls = [];
    const setWorkspaceVersion = vi.fn();
    const output = vi.fn((_cmd, args) => (args[0] === "branch" ? "main" : ""));
    const run = vi.fn((cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "cargo" && args[0] === subcommand) {
        throw new Error(message);
      }
    });

    expect(() =>
      runRelease("1.9.4", {
        run,
        output,
        workspaceVersion: () => "1.9.3",
        setWorkspaceVersion,
      }),
    ).toThrow(message);

    expect(setWorkspaceVersion).not.toHaveBeenCalled();
    const mutatingGit = calls.filter(
      ([cmd, args]) => cmd === "git" && ["add", "commit", "tag", "push"].includes(args[0]),
    );
    expect(mutatingGit).toEqual([]);
  });

  // Feature: release version rollback
  // Scenario: rolls back version files when sync-version fails before commit
  // Given: 事前検証は通過したが版番号同期処理がコミット前に失敗する
  // When: リリーススクリプトを実行する
  // Then: git checkout HEAD -- <版番号ファイル群> で作業ツリーとステージを復旧し、commit/tag/push は呼ばれない
  it("Scenario: rolls back version files when post-mutation step fails before commit", () => {
    const calls = [];
    const output = vi.fn((_cmd, args) => (args[0] === "branch" ? "main" : ""));
    const run = vi.fn((cmd, args) => {
      calls.push([cmd, args]);
      if (args[0] === "scripts/sync-version.mjs") {
        throw new Error("sync failed");
      }
    });

    expect(() =>
      runRelease("1.9.4", {
        run,
        output,
        workspaceVersion: () => "1.9.3",
        setWorkspaceVersion: vi.fn(),
      }),
    ).toThrow("sync failed");

    expect(calls).toContainEqual([
      "git",
      ["checkout", "HEAD", "--", "Cargo.toml", "Cargo.lock", "package.json", "package-lock.json", "src-tauri/tauri.conf.json"],
    ]);
    const mutatingGit = calls.filter(
      ([cmd, args]) => cmd === "git" && ["commit", "tag", "push"].includes(args[0]),
    );
    expect(mutatingGit).toEqual([]);
  });

  // Feature: release script safety & CI parity
  // Scenario: avoids shell: true and aligns cargo fmt check with release workflow
  // Given: scripts/release.mjs と .github/workflows/release.yml
  // When: 実装とワークフロー定義を検査する
  // Then: shell: true を使用せず、release.yml でも rustfmt コンポーネントと cargo fmt --check を実行する
  it("Scenario: avoids shell: true and enforces cargo fmt in release workflow", () => {
    const releaseScript = read("scripts/release.mjs");
    expect(releaseScript).not.toMatch(/shell\s*:\s*(?:true|command\s*===)/);

    const releaseWorkflow = read(".github/workflows/release.yml");
    expect(releaseWorkflow).toContain("components: rustfmt, clippy");
    expect(releaseWorkflow).toContain("cargo fmt --all -- --check");
  });
});
