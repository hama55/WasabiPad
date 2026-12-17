// 設定の永続化 (保存先は core/src/settings.rs が決める)。
// UI から同期的に読めるよう、起動時に一度だけ読み込んでメモリへ載せる。
// 配色モードだけは localStorage に残す (ウィンドウ間の即時同期を storage イベントに任せるため)。
import { parseExternalPreviewPreferences } from "../preview/external-preview-preferences";
import type { ViewerFormat, WorkspaceSearchOptions } from "../api";
import { loadSettings as loadSettingsJson, updateSetting } from "../api";
import { clampSearchOptions, DEFAULT_SEARCH_OPTIONS } from "../workspace/workspace-search-options";
import { normalizeStoredTabs, type StoredTabs } from "../document/stored-tabs";
import { DEFAULT_EDITOR_CONFIG } from "../editor/editor-config";
import { DEFAULT_INDENT_SIZE, INDENT_SIZES, isValidFontSize } from "./font-controls";
import { isRegisteredCommand, normalizeRegisteredCommand, type RegisteredCommand } from "./registered-command-model";
import { GIT_PREVIEW_MIN_RATIO, GIT_PREVIEW_MAX_RATIO, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH, isPreviewPlacement, type PreviewPlacement, type PreviewOpenPlacement } from "../preview/preview-layout";
import { parseExternalPreviewAdapters, type ExternalPreviewAdapter } from "../preview/external-preview-adapter-model";
import {
  AUTO_OPEN_STANDARD_PREVIEW_FORMATS,
  DEFAULT_AUTO_OPEN_STANDARD_PREVIEWS,
  DEFAULT_ENABLED_STANDARD_PREVIEWS,
  STANDARD_PREVIEW_FORMATS,
  type AutoOpenStandardPreviewFormat,
} from "../viewer/viewer-formats";

export type { RegisteredCommand } from "./registered-command-model";
export type { ExternalPreviewAdapter } from "../preview/external-preview-adapter-model";

export const DEFAULT_MARKDOWN_LINE_HEIGHT = 1.65;
export const MIN_MARKDOWN_LINE_HEIGHT = 1.4;
export const MAX_MARKDOWN_LINE_HEIGHT = 2;
export const DEFAULT_SQLITE_PREVIEW_ROWS = 100;
export const MAX_PASTED_IMAGE_WIDTH = 10000;

export function isValidPastedImageWidth(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_PASTED_IMAGE_WIDTH;
}

export function isValidSqlitePreviewRows(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

export function isValidMarkdownLineHeight(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
    && value >= MIN_MARKDOWN_LINE_HEIGHT && value <= MAX_MARKDOWN_LINE_HEIGHT;
}

export interface Settings {
  indentSize: number;
  sidebarWidth: number;
  treeShowModified: boolean;
  treeShowSize: boolean;
  treeAutoFitWidth: boolean;
  fontFamily: string;
  fontSize: number;
  pastedImageWidthEnabled: boolean;
  pastedImageWidth: number;
  previewFontSize: number;
  previewOpenPlacement: PreviewOpenPlacement;
  previewLastPlacement: PreviewPlacement;
  previewRightRatio: number;
  previewVerticalRatio: number;
  markdownSoftBreaks: boolean;
  markdownLineHeight: number;
  markdownHeadingUnderlines: boolean;
  markdownMathEnabled: boolean;
  markdownMathAiCopyRecoveryEnabled: boolean;
  sqlitePreviewRows: number;
  gitPreviewRatio: number;
  enabledStandardPreviews: Record<ViewerFormat, boolean>;
  autoOpenStandardPreviews: Record<AutoOpenStandardPreviewFormat, boolean>;
  previewCacheDirectory: string | null;
  externalPreviewTemporaryDirectory: string | null;
  externalPreviewTemporaryDirectories: string[];
  defaultSaveDirectory: string | null;
  registeredStrings: string[];
  registeredCommands: RegisteredCommand[];
  externalPreviewAdapters: ExternalPreviewAdapter[];
  externalPreviewAdapterSelections: Record<string, string>;
  externalPreviewPreferences: Record<string, boolean>;
  trustedExternalPreviewAdapterIds: string[];
  // null は「未設定」。既定値は ui/workspace-search-options.ts だけが持つ
  workspaceSearchOptions: WorkspaceSearchOptions | null;
  openTabs: StoredTabs;
}

type UserSettingKey = Exclude<keyof Settings, "openTabs">;

// Rust 側 (core/src/settings.rs) の認可スキーマと Settings のキー名ドリフトをコンパイル時に検出する。
type AssertSubset<Sub extends Super, Super> = Sub;
type _AuthorizedSettingKeysMatch = AssertSubset<
  keyof import("../generated/AuthorizedSettingsSnapshot").AuthorizedSettingsSnapshot,
  keyof Settings
>;
void (null as unknown as _AuthorizedSettingKeysMatch);

const DEFAULT_USER_SETTINGS: Pick<Settings, UserSettingKey> = {
  indentSize: DEFAULT_INDENT_SIZE,
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  treeShowModified: false,
  treeShowSize: false,
  treeAutoFitWidth: false,
  fontFamily: DEFAULT_EDITOR_CONFIG.fontFamily,
  fontSize: DEFAULT_EDITOR_CONFIG.fontSize,
  pastedImageWidthEnabled: true,
  pastedImageWidth: 900,
  previewFontSize: DEFAULT_EDITOR_CONFIG.fontSize,
  previewOpenPlacement: "right",
  previewLastPlacement: "right",
  previewRightRatio: 0.5,
  previewVerticalRatio: 0.5,
  markdownSoftBreaks: true,
  markdownLineHeight: DEFAULT_MARKDOWN_LINE_HEIGHT,
  markdownHeadingUnderlines: false,
  markdownMathEnabled: true,
  markdownMathAiCopyRecoveryEnabled: true,
  sqlitePreviewRows: DEFAULT_SQLITE_PREVIEW_ROWS,
  gitPreviewRatio: 0.4,
  enabledStandardPreviews: { ...DEFAULT_ENABLED_STANDARD_PREVIEWS },
  autoOpenStandardPreviews: { ...DEFAULT_AUTO_OPEN_STANDARD_PREVIEWS },
  previewCacheDirectory: null,
  externalPreviewTemporaryDirectory: null,
  externalPreviewTemporaryDirectories: [],
  defaultSaveDirectory: null,
  registeredStrings: [],
  registeredCommands: [],
  externalPreviewAdapters: [],
  externalPreviewAdapterSelections: {},
  externalPreviewPreferences: {},
  trustedExternalPreviewAdapterIds: [],
  workspaceSearchOptions: null,
};

const DEFAULTS: Settings = {
  ...DEFAULT_USER_SETTINGS,
  openTabs: { tabs: [], activeId: null },
};

export const SIDEBAR_MAX_WIDTH = 640;

export function clampSidebarWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULTS.sidebarWidth;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(value)));
}

function parsePreviewRatio(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1 ? value : 0.5;
}

let cache: Settings = { ...DEFAULTS };
const queuedSaves = new Map<keyof Settings, string>();
let draining: Promise<void> | null = null;
const saveErrors = new Map<keyof Settings, unknown>();

async function drainQueuedSaves(): Promise<void> {
  while (queuedSaves.size > 0) {
    const next = queuedSaves.entries().next();
    if (next.done) break;
    const [key, valueJson] = next.value;
    queuedSaves.delete(key);
    try {
      await updateSetting(key, valueJson);
      saveErrors.delete(key);
    } catch (error) {
      saveErrors.set(key, error);
      console.error("設定を保存できませんでした", error);
    }
  }
}

function startDrain(): void {
  if (draining) return;
  const run = drainQueuedSaves().finally(() => {
    if (draining === run) draining = null;
    if (queuedSaves.size > 0) startDrain();
  });
  draining = run;
}

// 手で編集されうるファイルなので、型が合わない項目は既定値へ落とす
export function parseSettings(text: string): Settings {
  return parseSettingsResult(text).settings;
}

export interface SettingsParseResult {
  settings: Settings;
  corrupted: boolean;
  legacyExternalPreviewAdapters?: boolean;
}

export function parseSettingsResult(text: string): SettingsParseResult {
  let value: Partial<Settings>;
  try {
    value = JSON.parse(text) as Partial<Settings>;
  } catch {
    return { settings: { ...DEFAULTS }, corrupted: true };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { settings: { ...DEFAULTS }, corrupted: true };
  }
  const rawExternalAdapters = value.externalPreviewAdapters;
  const legacyExternalPreviewAdapters = Array.isArray(rawExternalAdapters)
    && rawExternalAdapters.some((item) => typeof item === "object" && item !== null
      && !Array.isArray(item) && !("id" in item));
  const externalPreviewAdapters = legacyExternalPreviewAdapters
    ? []
    : parseExternalPreviewAdapters(rawExternalAdapters);
  const externalPreviewTemporaryDirectory = typeof value.externalPreviewTemporaryDirectory === "string"
    && value.externalPreviewTemporaryDirectory.trim().length > 0
    ? value.externalPreviewTemporaryDirectory
    : null;
  const externalPreviewTemporaryDirectories = [...new Set([
    ...(Array.isArray(value.externalPreviewTemporaryDirectories)
      ? value.externalPreviewTemporaryDirectories.filter((path): path is string =>
        typeof path === "string" && path.trim().length > 0)
      : []),
    ...(externalPreviewTemporaryDirectory ? [externalPreviewTemporaryDirectory] : []),
  ])];
  const settings: Settings = {
    indentSize: typeof value.indentSize === "number" && INDENT_SIZES.includes(value.indentSize as typeof INDENT_SIZES[number])
      ? value.indentSize
      : DEFAULTS.indentSize,
    sidebarWidth: clampSidebarWidth(value.sidebarWidth),
    treeShowModified: value.treeShowModified === true,
    treeShowSize: value.treeShowSize === true,
    treeAutoFitWidth: value.treeAutoFitWidth === true,
    previewOpenPlacement: value.previewOpenPlacement === "last" || isPreviewPlacement(value.previewOpenPlacement)
      ? value.previewOpenPlacement : DEFAULTS.previewOpenPlacement,
    previewLastPlacement: isPreviewPlacement(value.previewLastPlacement)
      ? value.previewLastPlacement : DEFAULTS.previewLastPlacement,
    previewRightRatio: parsePreviewRatio(value.previewRightRatio),
    previewVerticalRatio: parsePreviewRatio(value.previewVerticalRatio),
    gitPreviewRatio: typeof value.gitPreviewRatio === "number" && Number.isFinite(value.gitPreviewRatio)
      && value.gitPreviewRatio >= GIT_PREVIEW_MIN_RATIO && value.gitPreviewRatio <= GIT_PREVIEW_MAX_RATIO ? value.gitPreviewRatio : DEFAULTS.gitPreviewRatio,
    fontFamily: typeof value.fontFamily === "string" && value.fontFamily.length > 0
      ? value.fontFamily
      : DEFAULTS.fontFamily,
    fontSize: isValidFontSize(value.fontSize)
      ? value.fontSize
      : DEFAULTS.fontSize,
    previewFontSize: isValidFontSize(value.previewFontSize)
      ? value.previewFontSize
      : isValidFontSize(value.fontSize) ? value.fontSize : DEFAULTS.previewFontSize,
    pastedImageWidthEnabled: typeof value.pastedImageWidthEnabled === "boolean"
      ? value.pastedImageWidthEnabled : DEFAULTS.pastedImageWidthEnabled,
    pastedImageWidth: isValidPastedImageWidth(value.pastedImageWidth)
      ? value.pastedImageWidth : DEFAULTS.pastedImageWidth,
    markdownSoftBreaks: typeof value.markdownSoftBreaks === "boolean"
      ? value.markdownSoftBreaks
      : DEFAULTS.markdownSoftBreaks,
    markdownLineHeight: isValidMarkdownLineHeight(value.markdownLineHeight)
      ? value.markdownLineHeight
      : DEFAULTS.markdownLineHeight,
    markdownHeadingUnderlines: typeof value.markdownHeadingUnderlines === "boolean"
      ? value.markdownHeadingUnderlines
      : DEFAULTS.markdownHeadingUnderlines,
    markdownMathEnabled: typeof value.markdownMathEnabled === "boolean"
      ? value.markdownMathEnabled
      : DEFAULTS.markdownMathEnabled,
    markdownMathAiCopyRecoveryEnabled: typeof value.markdownMathAiCopyRecoveryEnabled === "boolean"
      ? value.markdownMathAiCopyRecoveryEnabled
      : DEFAULTS.markdownMathAiCopyRecoveryEnabled,
    sqlitePreviewRows: isValidSqlitePreviewRows(value.sqlitePreviewRows)
      ? value.sqlitePreviewRows
      : DEFAULTS.sqlitePreviewRows,
    enabledStandardPreviews: parseEnabledStandardPreviews(value.enabledStandardPreviews),
    autoOpenStandardPreviews: parseAutoOpenStandardPreviews(value.autoOpenStandardPreviews),
    previewCacheDirectory: typeof value.previewCacheDirectory === "string" && value.previewCacheDirectory.trim().length > 0
      ? value.previewCacheDirectory
      : DEFAULTS.previewCacheDirectory,
    externalPreviewTemporaryDirectory,
    externalPreviewTemporaryDirectories,
    defaultSaveDirectory: typeof value.defaultSaveDirectory === "string" ? value.defaultSaveDirectory : null,
    registeredStrings: Array.isArray(value.registeredStrings)
      ? value.registeredStrings.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [],
    registeredCommands: Array.isArray(value.registeredCommands)
      ? value.registeredCommands
        .filter(isRegisteredCommand)
        .map(normalizeRegisteredCommand)
      : [],
    externalPreviewAdapters,
    externalPreviewPreferences: parseExternalPreviewPreferences(value.externalPreviewPreferences),
    externalPreviewAdapterSelections: parseExternalPreviewAdapterSelections(
      value.externalPreviewAdapterSelections,
      externalPreviewAdapters,
    ),
    trustedExternalPreviewAdapterIds: Array.isArray(value.trustedExternalPreviewAdapterIds)
      ? [...new Set(value.trustedExternalPreviewAdapterIds.filter((id): id is string =>
        typeof id === "string" && externalPreviewAdapters.some((adapter) => adapter.id === id),
      ))]
      : [],
    workspaceSearchOptions:
      typeof value.workspaceSearchOptions === "object" && value.workspaceSearchOptions !== null
        ? value.workspaceSearchOptions
        : null,
    openTabs: normalizeStoredTabs(value.openTabs) ?? DEFAULTS.openTabs,
  };
  return { settings, corrupted: false, ...(legacyExternalPreviewAdapters ? { legacyExternalPreviewAdapters: true } : {}) };
}

function parseEnabledStandardPreviews(value: unknown): Record<ViewerFormat, boolean> {
  const result = { ...DEFAULT_ENABLED_STANDARD_PREVIEWS } as Record<ViewerFormat, boolean>;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return result;
  const record = value as Record<string, unknown>;
  for (const format of STANDARD_PREVIEW_FORMATS) {
    if (typeof record[format] === "boolean") {
      result[format] = record[format];
    }
  }
  return result;
}

function parseAutoOpenStandardPreviews(value: unknown): Record<AutoOpenStandardPreviewFormat, boolean> {
  const result = { ...DEFAULT_AUTO_OPEN_STANDARD_PREVIEWS } as Record<AutoOpenStandardPreviewFormat, boolean>;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return result;
  const record = value as Record<string, unknown>;
  for (const format of AUTO_OPEN_STANDARD_PREVIEW_FORMATS) {
    if (typeof record[format] === "boolean") {
      result[format] = record[format];
    }
  }
  return result;
}

function parseExternalPreviewAdapterSelections(
  value: unknown,
  adapters: readonly ExternalPreviewAdapter[],
): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([extension, id]) => {
    const normalizedExtension = extension.trim().replace(/^\.+/, "").toLowerCase();
    return typeof id === "string" && adapters.some((adapter) =>
      adapter.id === id && adapter.extensions.includes(normalizedExtension),
    ) ? [[normalizedExtension, id] as const] : [];
  }));
}

export async function initSettings(
  onWarning?: (error: unknown) => void | Promise<void>,
): Promise<void> {
  let shouldWarn = false;
  let warning: unknown;
  try {
    const parsed = parseSettingsResult(await loadSettingsJson());
    cache = parsed.settings;
    if (parsed.legacyExternalPreviewAdapters) {
      setSetting("externalPreviewAdapters", []);
      await flushSettings();
    }
    if (parsed.corrupted) {
      warning = new Error("設定JSONが壊れているため、既定値を使用しました");
      shouldWarn = true;
      console.error("設定JSONが壊れているため、既定値を使用しました");
    }
  } catch (error) {
    console.error("設定を読み込めませんでした", error);
    cache = { ...DEFAULTS };
    warning = error;
    shouldWarn = true;
  }
  queuedSaves.clear();
  draining = null;
  saveErrors.clear();
  if (shouldWarn) await onWarning?.(warning);
}

export function getSetting<K extends keyof Settings>(key: K): Settings[K] {
  return cache[key];
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  cache = { ...cache, [key]: value };
  queuedSaves.set(key, JSON.stringify(value));
  startDrain();
}

// アプリ設定だけを既定値へ戻す。openTabs は作業再開に必要なセッション状態なので触らない。
export function resetUserSettings(): void {
  for (const key of Object.keys(DEFAULT_USER_SETTINGS) as UserSettingKey[]) {
    if (key === "externalPreviewTemporaryDirectories") continue;
    resetUserSetting(key);
  }
}

function resetUserSetting<K extends UserSettingKey>(key: K): void {
  const value = key === "enabledStandardPreviews"
    ? { ...DEFAULT_ENABLED_STANDARD_PREVIEWS }
    : DEFAULT_USER_SETTINGS[key];
  setSetting(key, value as Settings[K]);
}

export async function flushSettings(): Promise<void> {
  while (draining) {
    await draining;
  }
  const firstError = saveErrors.values().next();
  if (!firstError.done) {
    saveErrors.clear();
    throw firstError.value;
  }
}

// 検索条件は手で編集されうるファイルに載るので、既定値で埋めてから丸める
export function loadSearchOptions(): WorkspaceSearchOptions {
  const stored = getSetting("workspaceSearchOptions");
  if (!stored) return { ...DEFAULT_SEARCH_OPTIONS };
  return clampSearchOptions({ ...DEFAULT_SEARCH_OPTIONS, ...stored });
}

export function saveSearchOptions(options: WorkspaceSearchOptions): void {
  setSetting("workspaceSearchOptions", options);
}
