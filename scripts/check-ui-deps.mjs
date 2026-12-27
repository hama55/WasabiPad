import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const ALLOWED_DOMAIN_DEPS = Object.freeze({
  foundation: [],
  shared: ["foundation"],
  settings: ["foundation", "shared"],
  document: ["foundation", "shared", "settings"],
  editor: ["foundation", "shared", "settings"],
  viewer: ["foundation", "shared", "settings"],
  workspace: ["foundation", "shared", "settings", "document"],
  preview: ["foundation", "shared", "settings", "document", "viewer"],
  app: ["foundation", "shared", "settings", "document", "editor", "viewer", "workspace", "preview"],
});

const FOUNDATION_FILES = new Set(["api.ts", "platform.ts", "app-config.ts"]);
const APP_ROOT_FILES = new Set(["main.ts", "viewer.ts"]);
const EXCLUDED_FILES = new Set(["editor/fake-document.ts", "shared/test-doubles.ts"]);

function toPosix(path) {
  return path.replace(/\\/g, "/");
}

function collectUiTsFiles(uiDir) {
  const results = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      const rel = toPosix(relative(uiDir, full));
      if (entry.isDirectory()) {
        if (rel === "generated") continue;
        walk(full);
      } else if (entry.isFile()) {
        if (!rel.endsWith(".ts")) continue;
        if (rel.endsWith(".d.ts") || rel.endsWith(".test.ts")) continue;
        if (EXCLUDED_FILES.has(rel)) continue;
        results.push(rel);
      }
    }
  };
  walk(uiDir);
  results.sort();
  return results;
}

export function domainOf(relPath) {
  const normalized = toPosix(relPath);
  if (!normalized.includes("/")) {
    if (FOUNDATION_FILES.has(normalized)) return "foundation";
    if (APP_ROOT_FILES.has(normalized)) return "app";
    return null;
  }
  const top = normalized.split("/")[0];
  if (Object.prototype.hasOwnProperty.call(ALLOWED_DOMAIN_DEPS, top) && top !== "foundation") {
    return top;
  }
  return null;
}

function extractSpecifiers(relPath, content) {
  const sourceFile = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specifiers = [];
  const record = (node, specifier) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    specifiers.push({ specifier, line: line + 1 });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      record(node, node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function resolveRelativeTarget(uiDir, fromRel, specifier) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return { kind: "external" };
  }
  const cleanSpec = specifier.split("?")[0];
  if (/\.(css|json|mjs|svg|png|html)$/i.test(cleanSpec)) {
    return { kind: "asset" };
  }
  const fromAbs = resolve(uiDir, fromRel);
  const baseAbs = resolve(dirname(fromAbs), cleanSpec);
  const relFromUi = toPosix(relative(uiDir, baseAbs));
  if (relFromUi.startsWith("../") || relFromUi === "..") {
    return { kind: "outside-ui" };
  }
  if (relFromUi === "generated" || relFromUi.startsWith("generated/")) {
    return { kind: "generated" };
  }

  const candidates = cleanSpec.endsWith(".ts")
    ? [baseAbs]
    : [`${baseAbs}.ts`, `${baseAbs}.tsx`, resolve(baseAbs, "index.ts")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { kind: "ui", rel: toPosix(relative(uiDir, candidate)) };
    }
  }
  return { kind: "missing", specifier };
}

function findStronglyConnectedComponents(nodes, adjacency) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];

  const strongConnect = (v) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = adjacency.get(v) ?? [];
    for (const { to } of neighbors) {
      if (!indices.has(to)) {
        strongConnect(to);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(to)));
      } else if (onStack.has(to)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(to)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1) {
        cycles.push(component.sort());
      } else if (neighbors.some((edge) => edge.to === v)) {
        cycles.push([v]);
      }
    }
  };

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }
  return cycles;
}

export function checkUiDeps(rootDir = defaultRoot) {
  const uiDir = resolve(rootDir, "ui");
  if (!existsSync(uiDir)) {
    throw new Error(`UI directory not found: ${uiDir}`);
  }
  const files = collectUiTsFiles(uiDir);
  const errors = [];
  const adjacency = new Map();

  for (const rel of files) {
    const fromDomain = domainOf(rel);
    if (!fromDomain) {
      errors.push(`Unregistered UI domain for file: ui/${rel}`);
      continue;
    }
    const allowed = new Set(ALLOWED_DOMAIN_DEPS[fromDomain]);
    const content = readFileSync(resolve(uiDir, rel), "utf8");
    const specifiers = extractSpecifiers(rel, content);
    const edges = [];
    for (const { specifier, line } of specifiers) {
      const resolved = resolveRelativeTarget(uiDir, rel, specifier);
      if (resolved.kind === "missing") {
        errors.push(`Unresolved relative import: ui/${rel}:${line} -> "${specifier}"`);
        continue;
      }
      if (resolved.kind !== "ui") continue;

      const toRel = resolved.rel;
      const toDomain = domainOf(toRel);
      if (!toDomain) {
        errors.push(`Import targets unregistered UI domain: ui/${rel}:${line} -> ui/${toRel}`);
        continue;
      }
      if (fromDomain !== toDomain && !allowed.has(toDomain)) {
        errors.push(
          `Forbidden cross-domain import (${fromDomain} -> ${toDomain}): ui/${rel}:${line} -> ui/${toRel}`,
        );
      }
      edges.push({ to: toRel, line });
    }
    adjacency.set(rel, edges);
  }

  const cycles = findStronglyConnectedComponents(files, adjacency);
  for (const component of cycles) {
    const memberSet = new Set(component);
    const cycleEdges = [];
    for (const file of component) {
      for (const edge of adjacency.get(file) ?? []) {
        if (memberSet.has(edge.to)) {
          cycleEdges.push(`ui/${file}:${edge.line} -> ui/${edge.to}`);
        }
      }
    }
    errors.push(`Circular dependency detected (${component.map((f) => `ui/${f}`).join(" <-> ")}): ${cycleEdges.join("; ")}`);
  }

  if (errors.length > 0) {
    throw new Error(`UI dependency check failed (${errors.length} issue(s)):\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  }
  return { fileCount: files.length };
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const { fileCount } = checkUiDeps();
  console.log(`UI dependency check OK: ${fileCount} files verified (strict DAG, 0 cycles).`);
}
