// 設定の永続化 (保存先は core/src/settings.rs が決める)。
// UI から同期的に読めるよう、起動時に一度だけ読み込んでメモリへ載せる。
// 配色モードだけは localStorage に残す (ウィンドウ間の即時同期を storage イベントに任せるため)。
import type { WorkspaceSearchOptions } from "../api";
import { loadSettings as loadSettingsJson, updateSetting } from "../api";
import { clampSearchOptions, DEFAULT_SEARCH_OPTIONS } from "../shared/workspace-search-options";
import {
  DEFAULT_USER_SETTINGS,
  DEFAULTS,
  parseSettingsResult,
  type Settings,
  type UserSettingKey,
} from "./settings-schema";

export * from "./settings-schema";
export { SIDEBAR_MAX_WIDTH, clampSidebarWidth } from "../shared/preview-layout";
export type { RegisteredCommand } from "./registered-command-model";
export type { ExternalPreviewAdapter } from "../shared/external-preview-adapter-model";

export type SettingListener<K extends keyof Settings> = (
  value: Settings[K],
  previous: Settings[K],
) => void;

let cache: Settings = structuredClone(DEFAULTS);
const queuedSaves = new Map<keyof Settings, string>();
let draining: Promise<void> | null = null;
const saveErrors = new Map<keyof Settings, unknown>();
const listeners = new Map<keyof Settings, Set<(value: unknown, previous: unknown) => void>>();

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
      try {
        await flushSettings();
      } catch (migrationError) {
        console.error("レガシー外部プレビュー設定の移行保存に失敗しました", migrationError);
        warning = migrationError;
        shouldWarn = true;
      }
    }
    if (parsed.corrupted) {
      warning = new Error("設定JSONが壊れているため、既定値を使用しました");
      shouldWarn = true;
      console.error("設定JSONが壊れているため、既定値を使用しました");
    }
  } catch (error) {
    console.error("設定を読み込めませんでした", error);
    cache = structuredClone(DEFAULTS);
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

export function subscribeSetting<K extends keyof Settings>(
  key: K,
  listener: SettingListener<K>,
): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  const wrapped = listener as (value: unknown, previous: unknown) => void;
  set.add(wrapped);
  return () => {
    const current = listeners.get(key);
    if (!current) return;
    current.delete(wrapped);
    if (current.size === 0) listeners.delete(key);
  };
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  const previous = cache[key];
  cache = { ...cache, [key]: value };
  queuedSaves.set(key, JSON.stringify(value));
  startDrain();
  if (!Object.is(previous, value)) {
    const set = listeners.get(key);
    if (set) {
      for (const listener of [...set]) {
        listener(value, previous);
      }
    }
  }
}

// アプリ設定だけを既定値へ戻す。openTabs は作業再開に必要なセッション状態なので触らない。
export function resetUserSettings(): void {
  for (const key of Object.keys(DEFAULT_USER_SETTINGS) as UserSettingKey[]) {
    if (key === "externalPreviewTemporaryDirectories") continue;
    resetUserSetting(key);
  }
}

function resetUserSetting<K extends UserSettingKey>(key: K): void {
  setSetting(key, structuredClone(DEFAULT_USER_SETTINGS[key]) as Settings[K]);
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
