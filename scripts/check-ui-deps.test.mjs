import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkUiDeps } from "./check-ui-deps.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs = [];

function createFixture(files) {
  const root = mkdtempSync(join(tmpdir(), "wasabipad-ui-deps-"));
  tempDirs.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("check-ui-deps", () => {
  // Feature: UI 依存方向と循環参照の自動検査
  // Scenario: 許可された一方向レイヤーのみの構成は通過する
  // Given: foundation -> shared -> settings -> document/editor/viewer -> workspace/preview -> app の一方向依存のみを持つ UI ツリー
  // When: checkUiDeps を実行する
  // Then: エラーなく通過し、検証対象ファイル数を返す
  it("allows strictly unidirectional layered imports", () => {
    const root = createFixture({
      "ui/api.ts": "export const invoke = () => {};\n",
      "ui/shared/util.ts": "import { invoke } from '../api';\nexport const u = invoke;\n",
      "ui/settings/s.ts": "import { u } from '../shared/util';\nexport const s = u;\n",
      "ui/editor/e.ts": "import { s } from '../settings/s';\nexport const e = s;\n",
      "ui/viewer/v.ts": "import { s } from '../settings/s';\nexport const v = s;\n",
      "ui/preview/p.ts": "import { v } from '../viewer/v';\nexport const p = v;\n",
      "ui/main.ts": "import { e } from './editor/e';\nimport { p } from './preview/p';\nconsole.log(e, p);\n",
    });

    const result = checkUiDeps(root);
    expect(result.fileCount).toBe(7);
  });

  // Feature: UI 依存方向と循環参照の自動検査
  // Scenario: 禁止方向のクロスドメイン import (type-only / re-export / dynamic import 含む) を file:line 付きで拒否する
  // Given: editor -> viewer の type import、settings -> preview の re-export、viewer -> editor の dynamic import を含む UI ツリー
  // When: checkUiDeps を実行する
  // Then: 3件すべての禁止クロスドメイン import を file:line 付きでエラー報告する
  it("rejects forbidden cross-domain type-only, re-export, and dynamic imports with file:line", () => {
    const root = createFixture({
      "ui/viewer/v.ts": "export type V = string;\nexport async function load() { return import('../editor/e'); }\n",
      "ui/editor/e.ts": "import type { V } from '../viewer/v';\nexport const x: V = 'ok';\n",
      "ui/preview/p.ts": "export const p = 1;\n",
      "ui/settings/s.ts": "export { p } from '../preview/p';\n",
    });

    expect(() => checkUiDeps(root)).toThrow(/ui\/editor\/e\.ts:1 -> ui\/viewer\/v\.ts/);
    expect(() => checkUiDeps(root)).toThrow(/ui\/viewer\/v\.ts:2 -> ui\/editor\/e\.ts/);
    expect(() => checkUiDeps(root)).toThrow(/ui\/settings\/s\.ts:1 -> ui\/preview\/p\.ts/);
  });

  // Feature: UI 依存方向と循環参照の自動検査
  // Scenario: 同一ドメイン内のファイル循環 (A <-> B) を SCC 検出で拒否する
  // Given: preview/a.ts と preview/b.ts が相互に import している UI ツリー
  // When: checkUiDeps を実行する
  // Then: 循環依存エラーを返す
  it("detects intra-domain circular dependencies via SCC", () => {
    const root = createFixture({
      "ui/preview/a.ts": "import { b } from './b';\nexport const a = () => b;\n",
      "ui/preview/b.ts": "import { a } from './a';\nexport const b = () => a;\n",
    });

    expect(() => checkUiDeps(root)).toThrow(/Circular dependency detected/);
  });

  // Feature: UI 依存方向と循環参照の自動検査
  // Scenario: 未登録の ui/ サブディレクトリ追加を明示エラーで検出する
  // Given: 許可テーブルに未登録の ui/rogue/x.ts を含む UI ツリー
  // When: checkUiDeps を実行する
  // Then: Unregistered UI domain エラーを返す
  it("rejects unregistered ui subdirectories", () => {
    const root = createFixture({
      "ui/rogue/x.ts": "export const x = 1;\n",
    });

    expect(() => checkUiDeps(root)).toThrow(/Unregistered UI domain for file: ui\/rogue\/x\.ts/);
  });

  // Feature: UI 依存方向と循環参照の自動検査
  // Scenario: package.json の build スクリプトに check:deps が含まれている
  // Given: リポジトリ直下の package.json
  // When: scripts.check:deps と scripts.build を確認する
  // Then: check:deps が定義され、build パイプラインに組み込まれている
  it("wires check:deps into package.json build script", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(pkg.scripts["check:deps"]).toBe("node scripts/check-ui-deps.mjs");
    expect(pkg.scripts.build).toContain("npm run check:deps");
  });
});
