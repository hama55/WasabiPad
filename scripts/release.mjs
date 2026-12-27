import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { read, releaseTag, root, VERSION_PATTERN, workspaceVersion as defaultWorkspaceVersion } from "./version.mjs";

const npm = "npm";
const VERSION_FILES = [
  "Cargo.toml",
  "Cargo.lock",
  "package.json",
  "package-lock.json",
  "src-tauri/tauri.conf.json",
];

function resolveNpmCli() {
  if (process.env.npm_execpath?.endsWith(".js") && existsSync(process.env.npm_execpath)) {
    return process.env.npm_execpath;
  }
  const candidates = [
    resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    resolve(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error("npm-cli.js が見つかりません。");
  return found;
}

function defaultRun(command, args) {
  // Windowsのnpm.cmdをシェル経由で起動せず、nodeでnpm-cli.jsを直接実行してコマンドインジェクションを防ぐ。
  const execCommand = command === npm ? process.execPath : command;
  const execArgs = command === npm ? [resolveNpmCli(), ...args] : args;
  execFileSync(execCommand, execArgs, {
    cwd: root,
    stdio: "inherit",
    shell: false,
    env: { ...process.env, GIT_PAGER: "cat" },
  });
}

function defaultOutput(command, args) {
  return execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();
}

function writeWorkspaceVersion(version) {
  const cargo = read("Cargo.toml");
  const updated = cargo.replace(
    /(\[workspace\.package\][\s\S]*?^version\s*=\s*")[^"]+("\s*$)/m,
    (_match, prefix, suffix) => `${prefix}${version}${suffix}`
  );
  if (updated === cargo) throw new Error("Cargo.toml [workspace.package].version を更新できませんでした。");
  writeFileSync(resolve(root, "Cargo.toml"), updated);
}

export function runRelease(version, deps = {}) {
  if (!VERSION_PATTERN.test(version ?? "")) {
    throw new Error("Usage: npm run release -- <major.minor.patch>");
  }

  const tag = releaseTag(version);
  const run = deps.run ?? defaultRun;
  const output = deps.output ?? defaultOutput;
  const workspaceVersion = deps.workspaceVersion ?? defaultWorkspaceVersion;
  const setWorkspaceVersion = deps.setWorkspaceVersion ?? (() => writeWorkspaceVersion(version));

  if (output("git", ["status", "--porcelain"])) {
    throw new Error("作業ツリーが変更されています。リリース前にコミットまたは退避してください。");
  }
  const branch = output("git", ["branch", "--show-current"]);
  if (!branch) throw new Error("detached HEAD ではリリースできません。");
  if (workspaceVersion() === version) throw new Error(`${tag} はすでにプロジェクト内バージョンです。`);
  if (output("git", ["tag", "--list", tag])) throw new Error(`${tag} はすでに存在します。`);
  if (output("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`])) {
    throw new Error(`${tag} はすでにリモート origin に存在します。`);
  }

  // 版番号ファイルを書き換える前に生成物・フォーマット・ビルド・テスト・lintを検証し、失敗時の作業ツリー汚染を防ぐ。
  run(npm, ["run", "check:generated"]);
  run("cargo", ["fmt", "--all", "--", "--check"]);
  run(npm, ["run", "build"]);
  run("cargo", ["test", "--workspace", "--locked"]);
  run("cargo", ["clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"]);

  let committed = false;
  try {
    setWorkspaceVersion();
    run(process.execPath, ["scripts/sync-version.mjs"]);
    run(process.execPath, ["scripts/check-release-version.mjs", tag]);
    run("git", ["diff", "--check"]);
    run("git", ["add", ...VERSION_FILES]);
    run("git", ["commit", "-m", `chore: release ${tag}`]);
    committed = true;
  } catch (error) {
    if (!committed) {
      try {
        run("git", ["checkout", "HEAD", "--", ...VERSION_FILES]);
      } catch {
        // ロールバック失敗で元のエラーを隠さない
      }
    }
    throw error;
  }

  run("git", ["tag", "-a", tag, "-m", `Release ${tag}`]);
  run("git", ["push", "origin", branch]);
  run("git", ["push", "origin", tag]);
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  runRelease(process.argv[2]);
}
