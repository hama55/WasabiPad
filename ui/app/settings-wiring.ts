import * as api from "../api";
import { joinPath, openDialog, tempDir } from "../platform";
import { promptExternalPreviewAdapter } from "../preview/external-preview-adapter-dialog";
import { computeExternalPreviewSettingsUpdate } from "../preview/external-preview-settings-sync";
import type { PreviewController } from "../preview/preview-controller";
import {
  promptRegisteredCommand,
  saveRegisteredCommand,
  type RegisteredCommandMenuPorts,
} from "../settings/registered-command-menu";
import type { CommandValueKind, RegisteredCommand } from "../settings/registered-commands";
import { promptAndSaveRegisteredString } from "../settings/registered-string-dialog";
import {
  flushSettings,
  getSetting,
  loadSearchOptions,
  resetUserSettings,
  saveSearchOptions,
  setSetting,
  type ConfidentialArchiveAutoCloseMinutes,
} from "../settings/settings";
import {
  createSettingsOpener,
  openSettingsModal,
  returnToSettings,
  type SettingsModalState,
  type SettingsPanelPorts,
} from "../settings/settings-panel";
import { applyUserSettingsToUi, bindUserSettingsToUi, type SettingsUiSyncPorts } from "../settings/settings-sync";
import { applyTheme, normalizeTheme, THEME_STORAGE_KEY } from "../settings/theme";
import type { ExternalPreviewAdapter } from "../shared/external-preview-adapter-model";
import { confirmMessage, promptFields } from "../shared/prompt";
import { openSearchSettings as openSearchSettingsDialog } from "../workspace/search-settings-dialog";
import type { EditingSurfaceHost } from "./editing-surface-host";
import type { WorkspaceHost } from "./workspace-host";

export interface SettingsWiringDeps {
  setSidebarWidth: (width: unknown) => void;
  restoreEditorFont: (family: string, size: number, changed?: "family" | "size" | "both") => void;
  getEditor: () => EditingSurfaceHost["editor"];
  getInlinePreview: () => EditingSurfaceHost["preview"];
  getEditingStatusbar: () => EditingSurfaceHost["statusbar"];
  getSidebar: () => WorkspaceHost["sidebar"] | undefined;
  preview: PreviewController;
  setConfidentialArchiveAutoCloseMinutes?: (minutes: ConfidentialArchiveAutoCloseMinutes) => void;
  updatePreviewVisibility: () => void;
  registeredCommandPorts: RegisteredCommandMenuPorts;
  runBackground: (title: string, operation: () => void | Promise<unknown>) => void;
  reportBackgroundError: (title: string, error: unknown) => Promise<void>;
}

export interface SettingsWiring {
  settingsUiPorts: SettingsUiSyncPorts;
  settingsPorts: SettingsPanelPorts;
  openSettings: () => void;
  dispose: () => void;
}

export function createSettingsWiring(deps: SettingsWiringDeps): SettingsWiring {
  applyTheme();
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY) applyTheme(event.newValue);
  };
  window.addEventListener("storage", onStorage);

  const settingsUiPorts: SettingsUiSyncPorts = {
    setSidebarWidth: deps.setSidebarWidth,
    restoreEditorFont: deps.restoreEditorFont,
    setIndent: (size) => {
      deps.getEditor().setTabSize(deps.getEditingStatusbar().setIndent(size));
    },
    setPrivacyMaskOptions: (options) => {
      deps.getEditor().setPrivacyMaskOptions(options);
    },
    setPreviewFontFamily: (family) => deps.getInlinePreview().setFontFamily(family),
    setPreviewFontSize: (size) => deps.getInlinePreview().setFontSize(size),
    setMarkdownSoftBreaks: (enabled) => deps.getInlinePreview().setMarkdownSoftBreaks(enabled),
    setMarkdownLineHeight: (value) => deps.getInlinePreview().setMarkdownLineHeight(value),
    setMarkdownHeadingUnderlines: (enabled) => deps.getInlinePreview().setMarkdownHeadingUnderlines(enabled),
    setMarkdownMathEnabled: (enabled) => deps.getInlinePreview().setMarkdownMathEnabled(enabled),
    setEnabledStandardPreviews: deps.preview.handleEnabledStandardPreviewsChange,
    setPreviewCacheDirectory: (directory) => deps.getInlinePreview().setPreviewCacheDirectory(directory),
    setConfidentialArchiveAutoCloseMinutes: deps.setConfidentialArchiveAutoCloseMinutes,
    syncSidebar: () => {
      deps.getSidebar()?.setSearchOptions(loadSearchOptions());
      deps.getSidebar()?.syncDisplaySettings();
    },
    setPreviewLayout: deps.preview.setLayout,
    updatePreviewVisibility: deps.updatePreviewVisibility,
  };

  applyUserSettingsToUi(settingsUiPorts);
  const unbindUserSettings = bindUserSettingsToUi(settingsUiPorts);

  let settingsModalState: SettingsModalState | undefined;
  let openSettings: () => void = () => {};

  function runSettingsChild(title: string, operation: () => void | Promise<void>) {
    void deps.runBackground(title, () => returnToSettings(operation, openSettings));
  }

  function openRegisteredStringSettings(current?: string) {
    runSettingsChild("登録文字列を保存できませんでした", () =>
      promptAndSaveRegisteredString(promptFields, current));
  }

  function openRegisteredCommandSettings(kind: CommandValueKind, current?: RegisteredCommand) {
    runSettingsChild("登録コマンドを保存できませんでした", async () => {
      const value = await promptRegisteredCommand(
        deps.registeredCommandPorts,
        current === undefined ? "コマンドを登録" : "登録コマンドを編集",
        kind,
        current,
      );
      if (!value) return;
      await saveRegisteredCommand(kind, value, current);
    });
  }

  function openExternalPreviewAdapterSettings(current?: ExternalPreviewAdapter, onSaved?: () => void) {
    deps.runBackground("外部プレビューを保存できませんでした", async () => {
      const value = await promptExternalPreviewAdapter({ promptFields }, current);
      if (!value) return;
      const update = computeExternalPreviewSettingsUpdate(current, value, {
        adapters: getSetting("externalPreviewAdapters"),
        selections: getSetting("externalPreviewAdapterSelections"),
        trustedIds: getSetting("trustedExternalPreviewAdapterIds"),
      });
      if (update.selections) setSetting("externalPreviewAdapterSelections", update.selections);
      if (update.trustedIds) setSetting("trustedExternalPreviewAdapterIds", update.trustedIds);
      setSetting("externalPreviewAdapters", update.adapters);
      await flushSettings();
      onSaved?.();
    });
  }

  function openSearchSettingsFromSettings() {
    openSearchSettingsDialog(loadSearchOptions(), {
      onChange: (options) => {
        saveSearchOptions(options);
        deps.getSidebar()?.setSearchOptions(options);
      },
      onClose: openSettings,
    });
  }

  const settingsPorts: SettingsPanelPorts = {
    getTheme: () => normalizeTheme(document.documentElement.getAttribute("data-theme")),
    setTheme: applyTheme,
    getSetting,
    setSetting,
    pickPreviewCacheDirectory: async (defaultPath?: string) => {
      try {
        const selected = await openDialog({ directory: true, multiple: false, defaultPath });
        return typeof selected === "string" ? selected : null;
      } catch (error) {
        await deps.reportBackgroundError("プレビューキャッシュ保存場所を選べませんでした", error);
        return null;
      }
    },
    pickExternalPreviewTemporaryDirectory: async (defaultPath?: string) => {
      try {
        const initialPath = defaultPath ?? await joinPath(await tempDir(), "WasabiPad", "external-preview");
        const selected = await openDialog({ directory: true, multiple: false, defaultPath: initialPath });
        return typeof selected === "string" ? selected : null;
      } catch (error) {
        await deps.reportBackgroundError("外部プレビュー一時ファイル保存先を選べませんでした", error);
        return null;
      }
    },
    flushSettings: async () => {
      try {
        await flushSettings();
      } catch (error) {
        await deps.reportBackgroundError("外部プレビュー一時保存先を保存できませんでした", error);
        throw error;
      }
    },
    clearPreviewCache: async () => {
      try {
        await api.clearPreviewCache(getSetting("previewCacheDirectory"));
      } catch (error) {
        await deps.reportBackgroundError("プレビューキャッシュを削除できませんでした", error);
      }
    },
    getPreviewCacheInfo: async () => {
      try {
        return await api.getPreviewCacheInfo(getSetting("previewCacheDirectory"));
      } catch (error) {
        console.error("プレビューキャッシュの情報を取得できませんでした", error);
        return null;
      }
    },
    openSearchSettings: openSearchSettingsFromSettings,
    openRegisteredString: openRegisteredStringSettings,
    openRegisteredCommand: openRegisteredCommandSettings,
    openExternalPreviewAdapter: openExternalPreviewAdapterSettings,
    confirmReset: () => confirmMessage(
      "設定を初期化",
      "アプリ設定を初期値へ戻します。再開タブは保持されます。",
      "初期化",
    ),
    resetSettings: () => {
      resetUserSettings();
      applyTheme("dark");
      applyUserSettingsToUi(settingsUiPorts);
    },
  };

  openSettings = createSettingsOpener((onClose) => {
    const initialState = settingsModalState;
    settingsModalState = undefined;
    return openSettingsModal(settingsPorts, (state) => {
      settingsModalState = state;
      onClose();
    }, initialState);
  });

  return {
    settingsUiPorts,
    settingsPorts,
    openSettings,
    dispose: () => {
      window.removeEventListener("storage", onStorage);
      unbindUserSettings();
    },
  };
}
