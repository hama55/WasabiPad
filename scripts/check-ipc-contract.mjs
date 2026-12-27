import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractTauriCommands, rustFiles } from "./sync-ipc.mjs";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

function fail(message) {
  throw new Error(`IPC contract mismatch: ${message}`);
}

function names(pattern, source) {
  return [...source.matchAll(pattern)].map((match) => match[1]);
}

function assertSameSet(label, expected, actual) {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missing = [...expectedSet].filter((name) => !actualSet.has(name));
  const extra = [...actualSet].filter((name) => !expectedSet.has(name));
  if (missing.length || extra.length) {
    fail(`${label}; missing=[${missing.join(", ")}], extra=[${extra.join(", ")}]`);
  }
}

export function assertProtocolLabelKeys(encodingValues, eolVariants, protocol) {
  assertSameSet("Protocol encodingLabels keys", encodingValues, Object.keys(protocol?.encodingLabels ?? {}));
  assertSameSet("Protocol eolLabels keys", eolVariants, Object.keys(protocol?.eolLabels ?? {}));
}

export function blockAfter(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) fail(`cannot find ${marker}`);
  const open = source.indexOf("{", start);
  if (open < 0) fail(`cannot find block after ${marker}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];

    if (char === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }

    if (char === "/" && next === "*") {
      let commentDepth = 1;
      i += 2;
      while (i < source.length && commentDepth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          commentDepth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          commentDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      i -= 1;
      continue;
    }

    if (
      char === "r"
      && (next === '"' || next === "#")
      && (
        i === open
        || !/[A-Za-z0-9_]/.test(source[i - 1])
        || ((source[i - 1] === "b" || source[i - 1] === "c")
          && (i - 1 === open || !/[A-Za-z0-9_]/.test(source[i - 2])))
      )
    ) {
      let hashes = 0;
      let j = i + 1;
      while (source[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const closing = `"${"#".repeat(hashes)}`;
        const end = source.indexOf(closing, j + 1);
        if (end < 0) fail(`unterminated raw string in block after ${marker}`);
        i = end + closing.length - 1;
        continue;
      }
    }

    if (char === '"') {
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === '"') break;
        i += 1;
      }
      continue;
    }

    if (char === "'") {
      if (next === "\\" && i + 3 < source.length && source[i + 3] === "'") {
        i += 3;
        continue;
      }
      if (next && next !== "'" && next !== "\\" && source[i + 2] === "'") {
        i += 2;
        continue;
      }
    }

    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    if (depth === 0) return source.slice(open + 1, i);
  }
  fail(`unterminated block after ${marker}`);
}

function matchingDelimiter(source, open, opening, closing) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = open; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"') {
      quote = char;
      continue;
    }
    if (char === opening) depth += 1;
    if (char === closing) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  fail(`unterminated ${opening}${closing} block`);
}

function splitTopLevel(source) {
  const parts = [];
  let start = 0;
  let angle = 0;
  let round = 0;
  let square = 0;
  let curly = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"') {
      quote = char;
      continue;
    }
    if (char === "<") angle += 1;
    else if (char === ">") angle = Math.max(0, angle - 1);
    else if (char === "(") round += 1;
    else if (char === ")") round -= 1;
    else if (char === "[") square += 1;
    else if (char === "]") square -= 1;
    else if (char === "{") curly += 1;
    else if (char === "}") curly -= 1;
    else if (char === "," && angle === 0 && round === 0 && square === 0 && curly === 0) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts;
}

export function rustCommandParameters(record) {
  const { name: command, source, paramOpenOffset } = record;
  const open = paramOpenOffset;
  if (open < 0 || source[open] !== "(") fail(`cannot find Rust command ${command}`);
  const close = matchingDelimiter(source, open, "(", ")");
  return splitTopLevel(source.slice(open + 1, close))
    .map((parameter) => parameter.trim())
    .filter(Boolean)
    .map((parameter) => {
      const separator = parameter.indexOf(":");
      if (separator < 0) fail(`cannot parse ${command} parameter ${parameter}`);
      return {
        name: parameter.slice(0, separator).trim().replace(/^mut\s+/, ""),
        type: parameter.slice(separator + 1).trim(),
      };
    });
}

export function parseGenerateHandlerCommands(mainSource) {
  const handlerBlock = mainSource.match(/tauri::generate_handler!\[([\s\S]*?)\]\)/)?.[1];
  if (!handlerBlock) fail("cannot find tauri command handler registration");
  const stripped = handlerBlock.replace(/\/\/[^\r\n]*/g, "");
  const handler = stripped
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split("::").pop().trim());
  if (handler.length !== new Set(handler).size) {
    fail("duplicate command registration in tauri::generate_handler!");
  }
  return handler;
}

export function findBackendMarkerSource(backendFiles, pattern, label) {
  const matches = backendFiles.filter(({ source }) => pattern.test(source));
  if (matches.length === 0) fail(`cannot find ${label}`);
  if (matches.length > 1) {
    fail(`multiple definitions of ${label}: ${matches.map((m) => m.filePath).join(", ")}`);
  }
  return matches[0].source;
}

export function findViewerLabelPrefix(backendFiles) {
  const viewerLabelSource = findBackendMarkerSource(backendFiles, /\bfn\s+viewer_label\s*\(/, "fn viewer_label");
  const prefix = blockAfter(viewerLabelSource, "fn viewer_label").match(/format!\("([\w-]+)-\{\}"/)?.[1];
  if (!prefix) fail("cannot find viewer window label prefix");
  return prefix;
}

function invokeArgumentKeys(source, command) {
  const call = source.match(new RegExp(`invoke(?:<[^;()]+>)?\\(\\s*IPC_COMMANDS\\.${camelCase(command)}\\b`));
  if (!call) fail(`cannot find TypeScript invoke ${command}`);
  let comma = call.index + call[0].length;
  while (/\s/.test(source[comma] ?? "")) comma += 1;
  if (source[comma] !== ",") return [];
  let open = comma + 1;
  while (/\s/.test(source[open] ?? "")) open += 1;
  if (source[open] !== "{") return [];
  const close = matchingDelimiter(source, open, "{", "}");
  return splitTopLevel(source.slice(open + 1, close))
    .map((property) => property.trim())
    .filter(Boolean)
    .map((property) => property.match(/^(?:\.\.\.)?([A-Za-z_$][\w$]*)/)?.[1])
    .filter(Boolean);
}

function tsUnion(typeName, source) {
  const match = source.match(new RegExp(`export type ${typeName} = ([^;]+);`));
  if (!match) fail(`cannot find TypeScript union ${typeName}`);
  return names(/"([^"]+)"/g, match[1]);
}

export function rustStructFields(source, structName) {
  return names(/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(\w+):/gm, blockAfter(source, `struct ${structName} {`));
}

function generatedStructFields(typeName) {
  const source = read(`ui/generated/${typeName}.ts`);
  const body = source.match(new RegExp(`export type ${typeName} = \\{([\\s\\S]*?)\\};`))?.[1];
  if (body === undefined) fail(`cannot find generated struct ${typeName}`);
  return names(/(?:^|,)\s*(\w+)\??\s*:/g, body);
}

function camelCase(value) {
  return value.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
}

export function checkIpcContract() {
  const backendFiles = rustFiles(resolve(root, "src-tauri/src")).map((filePath) => ({
    filePath,
    source: read(filePath),
  }));
  const mainRs = read("src-tauri/src/lib.rs");
  const documentTypes = read("core/src/document_types.rs");
  const fileio = read("core/src/encoding.rs");
  const frontend = read("ui/api.ts");
  const folder = read("core/src/folder.rs");
  const gitPreview = read("core/src/git_preview.rs");
  const sqlitePreview = read("core/src/sqlite_preview.rs");
  const binaryPreview = read("core/src/binary_preview.rs");
  const diffPreview = read("core/src/diff_preview.rs");
  const officePreview = read("core/src/office_preview/mod.rs");
  const workspaceSearch = read("core/src/workspace_search.rs");
  const generatedFileNameMatchMode = read("ui/generated/FileNameMatchMode.ts");
  const generatedEncoding = read("ui/generated/Encoding.ts");
  const generatedEol = read("ui/generated/Eol.ts");
  const generatedDocKind = read("ui/generated/DocKind.ts");
  const generatedViewerFormat = read("ui/generated/ViewerFormat.ts");
  const generatedIpcCommands = read("ui/generated/IpcCommands.ts");
  const protocol = JSON.parse(read("shared/protocol.json"));
  const capabilities = JSON.parse(read("src-tauri/capabilities/default.json"));
  const viewerCapabilities = JSON.parse(read("src-tauri/capabilities/viewer.json"));

  const commandRecords = extractTauriCommands(backendFiles);
  const commands = commandRecords.map((record) => record.name);
  const handler = parseGenerateHandlerCommands(mainRs);
  assertSameSet("Tauri command registration", commands, handler);
  if (!generatedIpcCommands.startsWith("// This file was generated from src-tauri/src")) {
    fail("IpcCommands.ts must be generated from Rust command definitions");
  }
  const generatedCommandNames = names(/^\s+\w+:\s+"([^"]+)",$/gm, generatedIpcCommands);
  const generatedCommandKeys = names(/^\s+(\w+):\s+"[^"]+",$/gm, generatedIpcCommands);
  assertSameSet("generated IPC command names", commands, generatedCommandNames);
  assertSameSet("generated IPC command keys", commands.map(camelCase), generatedCommandKeys);
  assertSameSet("TypeScript IPC command bindings", generatedCommandKeys, names(/IPC_COMMANDS\.(\w+)/g, frontend));

  // Tauri は Rust の引数名を camelCase のIPCキーとして受け取る。名前だけの集合を
  // 照合すると edit の caret_before/caretBefore のような実行時だけの破綻を見逃す。
  for (const record of commandRecords) {
    const expected = rustCommandParameters(record)
      .filter(({ type }) => !/\b(?:State|AppHandle|Window|WebviewWindow)\b/.test(type))
      .map(({ name }) => camelCase(name));
    assertSameSet(`${record.name} argument keys`, expected, invokeArgumentKeys(frontend, record.name));
  }

  const encodingBlock = blockAfter(fileio, "pub enum EncodingId");
  const encodingValues = names(/#\[serde\(rename = "([^"]+)"\)\]/g, encodingBlock);
  assertSameSet("Encoding wire values", encodingValues, tsUnion("Encoding", generatedEncoding));

  const eolVariants = names(/^\s*(\w+),\s*$/gm, blockAfter(fileio, "pub enum Eol"))
    .map((name) => name.toLowerCase());
  assertSameSet("EOL wire values", eolVariants, tsUnion("Eol", generatedEol));

  assertProtocolLabelKeys(encodingValues, eolVariants, protocol);

  const docKinds = names(/^\s*(\w+),\s*$/gm, blockAfter(documentTypes, "pub enum DocKind"))
    .map((name) => name.toLowerCase());
  assertSameSet("document kind wire values", docKinds, tsUnion("DocKind", generatedDocKind));

  const viewerFormatSource = findBackendMarkerSource(
    backendFiles,
    /\b(?:pub(?:\s*\([^)]*\))?\s+)?enum\s+ViewerFormat\s*\{/,
    "enum ViewerFormat",
  );
  const viewerFormats = names(/#\[serde\(rename = "([^"]+)"\)\]/g, blockAfter(viewerFormatSource, "enum ViewerFormat"));
  assertSameSet("viewer format wire values", viewerFormats, tsUnion("ViewerFormat", generatedViewerFormat));

  const fileNameMatchModes = names(/^\s*(\w+),\s*$/gm, blockAfter(workspaceSearch, "pub enum FileNameMatchMode"))
    .map((name) => name.toLowerCase());
  assertSameSet(
    "file name match mode wire values",
    fileNameMatchModes,
    tsUnion("FileNameMatchMode", generatedFileNameMatchMode)
  );

  for (const file of readdirSync(resolve(root, "ui/generated")).filter((name) => name.endsWith(".ts"))) {
    const source = read(`ui/generated/${file}`);
    const expectedPrefix = file === "IpcCommands.ts"
      ? "// This file was generated from src-tauri/src"
      : file === "Protocol.ts"
        ? "// This file was generated from shared/protocol.json"
        : "// This file was generated by [ts-rs]";
    if (!source.startsWith(expectedPrefix)) {
      fail(`${file} must have a valid generated header`);
    }
  }

  // 選択肢は ui/statusbar.ts が READ_ENCODINGS/INDENT_SIZES から生成する。
  // HTML に複製を置かないことで、値の追加漏れを tsc と型から検出できるようにする。

  // 検索途中経過の送出頻度は backend が単独で管理する。UI は届いた batch を描く。
  // 送出上限だけは DOM 上限を超えないことを検証する。
  const progressMax = Number(workspaceSearch.match(/PROGRESS_MAX: usize = ([\d_]+);/)?.[1]?.replace(/_/g, ""));
  const maxRenderedRows = Number(read("ui/workspace/workspace-search-panel.ts").match(/MAX_RENDERED_ROWS = ([\d_]+);/)?.[1]?.replace(/_/g, ""));
  if (!progressMax || !maxRenderedRows || progressMax > maxRenderedRows) {
    fail(`search progress cap exceeds rendered rows; core=${progressMax}, ui=${maxRenderedRows}`);
  }

  const backendStructSource = (structName) =>
    findBackendMarkerSource(
      backendFiles,
      new RegExp(`\\b(?:pub(?:\\s*\\([^)]*\\))?\\s+)?struct\\s+${structName}\\s*\\{`),
      `struct ${structName}`,
    );

  // Rust DTO から生成した型のフィールド集合を確認する。生成物のヘッダだけを確認すると、
  // 古い生成物を残したままでも通るため、追加・改名・削除の取りこぼしをここで止める。
  const settingsRs = read("core/src/settings.rs");
  const externalCommand = read("core/src/external_command.rs");
  const externalPreviewTypes = read("external_preview_runner/src/types.rs");
  const wireStructs = [
    [settingsRs, "AuthorizedSettingsSnapshot", "AuthorizedSettingsSnapshot", true],
    [settingsRs, "AuthorizedExternalPreviewAdapter", "AuthorizedExternalPreviewAdapter", true],
    [settingsRs, "AuthorizedRegisteredCommand", "AuthorizedRegisteredCommand", true],
    [documentTypes, "DocInfo", "DocInfo"],
    [documentTypes, "ClosedConfidentialArchives", "ClosedConfidentialArchives", true],
    [documentTypes, "DocumentSaveProgress", "DocumentSaveProgress"],
    [documentTypes, "PosC", "Pos"],
    [documentTypes, "EditResult", "EditResult"],
    [documentTypes, "EditManyItem", "EditManyItem"],
    [documentTypes, "EditManyResult", "EditManyResult"],
    [documentTypes, "FindResult", "FindResult"],
    [documentTypes, "DocSearchHit", "DocSearchHit"],
    [documentTypes, "DocFindProgress", "DocFindProgress"],
    [documentTypes, "DocSearchAllBatch", "DocSearchAllBatch"],
    [documentTypes, "DocSearchAllOutcome", "DocSearchAllOutcome"],
    [documentTypes, "FindCursor", "FindCursor"],
    [documentTypes, "WorkspaceSearchResult", "WorkspaceSearchResult"],
    [documentTypes, "ReplaceChunkResult", "ReplaceChunkResult"],
    [documentTypes, "MarkdownFenceState", "MarkdownFenceState"],
    [documentTypes, "ExternalMergeContextLine", "ExternalMergeContextLine"],
    [documentTypes, "ExternalMergeChange", "ExternalMergeChange"],
    [documentTypes, "ExternalMergePreview", "ExternalMergePreview"],
    [folder, "FolderEntry", "FolderEntry"],
    [folder, "TreeMetadata", "TreeMetadata"],
    [gitPreview, "GitBranch", "GitBranch", true],
    [gitPreview, "GitCommit", "GitCommit", true],
    [gitPreview, "GitHistory", "GitHistory", true],
    [gitPreview, "GitChangedFile", "GitChangedFile", true],
    [gitPreview, "GitFileDiff", "GitFileDiff", true],
    [gitPreview, "GitCommitResult", "GitCommitResult", true],
    [gitPreview, "GitFileTarget", "GitFileTarget", true],
    [gitPreview, "GitFileCommit", "GitFileCommit", true],
    [gitPreview, "GitFileHistory", "GitFileHistory", true],
    [sqlitePreview, "SqliteObject", "SqliteObject", true],
    [sqlitePreview, "SqlitePreview", "SqlitePreview", true],
    [binaryPreview, "BinaryPreviewInfo", "BinaryPreviewInfo", true],
    [diffPreview, "DiffRow", "DiffRow", true],
    [diffPreview, "DiffHunk", "DiffHunk", true],
    [diffPreview, "TextDiffResult", "TextDiffResult", true],
    [externalPreviewTypes, "ExternalPreviewResolveRequest", "ExternalPreviewResolveRequest", true],
    [externalPreviewTypes, "ExternalPreviewResolved", "ExternalPreviewResolved", true],
    [externalPreviewTypes, "ExternalPreviewRequest", "ExternalPreviewRequest", true],
    [externalCommand, "ExternalCommandRequest", "ExternalCommandRequest", true],
    [workspaceSearch, "SearchOptions", "WorkspaceSearchOptions"],
    [workspaceSearch, "WorkspaceSearchOutcome", "WorkspaceSearchOutcome"],
    [backendStructSource("ViewerPayload"), "ViewerPayload", "ViewerPayload"],
    [backendStructSource("ViewerSelection"), "ViewerSelection", "ViewerSelection"],
    [backendStructSource("CommandOutputPreviewRequest"), "CommandOutputPreviewRequest", "CommandOutputPreviewRequest", true],
    [backendStructSource("EditorViewState"), "EditorViewState", "EditorViewState", true],
    [backendStructSource("WindowRequest"), "WindowRequest", "WindowRequest", true],
    [backendStructSource("WorkspaceSearchBatch"), "WorkspaceSearchBatch", "WorkspaceSearchBatch"],
    [backendStructSource("PreviewCacheInfo"), "PreviewCacheInfo", "PreviewCacheInfo", true],
    [backendStructSource("DocumentLoadProgress"), "DocumentLoadProgress", "DocumentLoadProgress", true],
    [officePreview, "OfficePreview", "OfficePreview", true],
    [officePreview, "WordPageLayout", "WordPageLayout", true],
    [officePreview, "OfficeWordDocument", "OfficeWordDocument", true],
    [officePreview, "OfficeExcelWorkbook", "OfficeExcelWorkbook", true],
    [officePreview, "OfficeExcelSheetChunk", "OfficeExcelSheetChunk", true],
    [officePreview, "OfficePowerPointPresentation", "OfficePowerPointPresentation", true],
    [officePreview, "OfficeSlideBounds", "OfficeSlideBounds", true],
    [officePreview, "OfficeSlideElement", "OfficeSlideElement", true],
    [officePreview, "OfficeSlide", "OfficeSlide", true],
    [officePreview, "OfficeSearchQuery", "OfficeSearchQuery", true],
    [officePreview, "OfficeSearchMatch", "OfficeSearchMatch", true],
    [officePreview, "OfficeSearchOutcome", "OfficeSearchOutcome", true],
    [officePreview, "ExcelSheetMeta", "ExcelSheetMeta", true],
    [officePreview, "ExcelRow", "ExcelRow", true],
    [officePreview, "ExcelCell", "ExcelCell", true],
    [officePreview, "ExcelMergeRange", "ExcelMergeRange", true],
    [officePreview, "OfficeTableRow", "OfficeTableRow", true],
    [officePreview, "OfficeTableCell", "OfficeTableCell", true],
    [officePreview, "OfficeTextRun", "OfficeTextRun", true],
    [officePreview, "OfficeNoteItem", "OfficeNoteItem", true],
  ];
  for (const [source, structName, typeName, renameAll] of wireStructs) {
    const fields = rustStructFields(source, structName);
    const wireFields = renameAll ? fields.map(camelCase) : fields;
    assertSameSet(`${structName} generated wire fields`, wireFields, generatedStructFields(typeName));
  }

  const readEncodingBlock = frontend.match(/export const READ_ENCODINGS = \[([^\]]+)\]/)?.[1];
  if (!readEncodingBlock) fail("cannot find READ_ENCODINGS");
  const readEncodings = names(/"([^"]+)"/g, readEncodingBlock);
  const unsupportedReadEncodings = readEncodings.filter((encoding) => !encodingValues.includes(encoding));
  if (unsupportedReadEncodings.length) {
    fail(`read encodings are not save encodings; unsupported=[${unsupportedReadEncodings.join(", ")}]`);
  }
  // ビューのウィンドウは動的生成のため、ラベル接頭辞が capability の許可パターンと外れると
  // 権限を失ったまま静かに開いてしまう
  const viewerLabelPrefix = findViewerLabelPrefix(backendFiles);
  if (!capabilities.windows.includes("main") || capabilities.windows.includes(`${viewerLabelPrefix}-*`)) {
    fail(`main window capability must target only main; windows=[${capabilities.windows.join(", ")}]`);
  }
  if (!viewerCapabilities.windows.includes(`${viewerLabelPrefix}-*`) || viewerCapabilities.windows.includes("main")) {
    fail(`viewer window capability; label prefix=${viewerLabelPrefix}-, windows=[${viewerCapabilities.windows.join(", ")}]`);
  }
  const forbiddenViewerPermissions = viewerCapabilities.permissions.filter((permission) =>
    /^(?:dialog:|clipboard-manager:|core:path:)/.test(permission)
  );
  if (forbiddenViewerPermissions.length) {
    fail(`viewer capability grants forbidden permissions: [${forbiddenViewerPermissions.join(", ")}]`);
  }

  console.log(`IPC contract OK: ${commands.length} commands, wire enums, and structs match.`);
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  checkIpcContract();
}
