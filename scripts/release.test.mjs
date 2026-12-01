import { describe, expect, it, vi } from "vitest";
import { runRelease } from "./release.mjs";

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
  // Then: 事前検証後にバージョン更新・ビルド・コミット・タグ作成・push を順に実行する
  it("Scenario: runs preconditions before mutation and pushes branch and tag", () => {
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

    expect(steps.slice(0, 6)).toEqual([
      "output:status --porcelain",
      "output:branch --show-current",
      "output:tag --list v1.9.4",
      "output:ls-remote --tags origin refs/tags/v1.9.4",
      "run:run check:generated",
      "setWorkspaceVersion",
    ]);
    expect(steps.slice(-2)).toEqual([
      "run:push origin main",
      "run:push origin v1.9.4",
    ]);
  });

  // Feature: release Rust verification gate
  // Scenario: runs cargo test and clippy after build and before git diff/commit/tag/push
  // Given: 作業ツリーがクリーンで有効なブランチにおりローカル・リモート共にタグが存在しない
  // When: リリーススクリプトを実行する
  // Then: npm run build の後かつ git diff/add/commit/tag/push の前に cargo test と cargo clippy -D warnings を順に実行する
  it("Scenario: runs cargo test and clippy after build and before git commit/tag/push", () => {
    const calls = [];
    const output = vi.fn((_cmd, args) => (args[0] === "branch" ? "main" : ""));
    const run = vi.fn((cmd, args) => {
      calls.push([cmd, args]);
    });

    runRelease("1.9.4", {
      run,
      output,
      workspaceVersion: () => "1.9.3",
      setWorkspaceVersion: vi.fn(),
    });

    const buildIndex = calls.findIndex(([, args]) => args.join(" ") === "run build");
    const cargoTestIndex = calls.findIndex(
      ([cmd, args]) => cmd === "cargo" && args.join(" ") === "test --workspace --locked",
    );
    const cargoClippyIndex = calls.findIndex(
      ([cmd, args]) =>
        cmd === "cargo"
        && args.join(" ") === "clippy --workspace --all-targets --locked -- -D warnings",
    );
    const diffCheckIndex = calls.findIndex(
      ([cmd, args]) => cmd === "git" && args.join(" ") === "diff --check",
    );

    expect(buildIndex).toBeGreaterThanOrEqual(0);
    expect(cargoTestIndex).toBeGreaterThan(buildIndex);
    expect(cargoClippyIndex).toBeGreaterThan(cargoTestIndex);
    expect(diffCheckIndex).toBeGreaterThan(cargoClippyIndex);
  });

  // Feature: release Rust verification gate
  // Scenario: aborts before git commit, tag, and push when cargo clippy fails
  // Given: cargo clippy がエラーを返す状態
  // When: リリーススクリプトを実行する
  // Then: 例外で中断し、git add / commit / tag / push は一度も呼ばれない
  it("Scenario: aborts before git commit, tag, and push when cargo clippy fails", () => {
    const calls = [];
    const output = vi.fn((_cmd, args) => (args[0] === "branch" ? "main" : ""));
    const run = vi.fn((cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "cargo" && args[0] === "clippy") {
        throw new Error("clippy failed");
      }
    });

    expect(() =>
      runRelease("1.9.4", {
        run,
        output,
        workspaceVersion: () => "1.9.3",
        setWorkspaceVersion: vi.fn(),
      }),
    ).toThrow("clippy failed");

    const mutatingGit = calls.filter(
      ([cmd, args]) => cmd === "git" && ["add", "commit", "tag", "push"].includes(args[0]),
    );
    expect(mutatingGit).toEqual([]);
  });
});
