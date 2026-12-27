import type { PrivacyMaskOptions } from "../shared/privacy-mode-config";
import { resolvePreviewPlacement, type PreviewPlacement } from "../shared/preview-layout";
import { getSetting, subscribeSetting, type ConfidentialArchiveAutoCloseMinutes } from "./settings";
import type { EnabledStandardPreviews } from "../shared/viewer-formats";

export interface SettingsUiSyncPorts {
  setSidebarWidth: (width: number) => void;
  restoreEditorFont: (family: string, size: number, changed?: "family" | "size" | "both") => void;
  setIndent: (size: number) => void;
  setPrivacyMaskOptions?: (options: PrivacyMaskOptions) => void;
  setPreviewFontFamily: (family: string) => void;
  setPreviewFontSize: (size: number) => void;
  setMarkdownSoftBreaks: (enabled: boolean) => void;
  setMarkdownLineHeight: (value: number) => void;
  setMarkdownHeadingUnderlines: (enabled: boolean) => void;
  setMarkdownMathEnabled?: (enabled: boolean) => void;
  setEnabledStandardPreviews?: (enabled: EnabledStandardPreviews) => void;
  setPreviewCacheDirectory: (directory: string | null) => void;
  setConfidentialArchiveAutoCloseMinutes?: (minutes: ConfidentialArchiveAutoCloseMinutes) => void;
  syncSidebar?: () => void;
  setPreviewLayout: (layout: {
    placement: PreviewPlacement;
    rightRatio: number;
    verticalRatio: number;
  }) => void;
  updatePreviewVisibility: () => void;
}

function syncPrivacyMaskOptions(ports: SettingsUiSyncPorts): void {
  ports.setPrivacyMaskOptions?.({
    visibleRadius: getSetting("privacyVisibleRadius"),
    maskFullWidth: getSetting("privacyMaskFullWidth"),
    maskHalfWidth: getSetting("privacyMaskHalfWidth"),
  });
}

function syncPreviewLayout(ports: SettingsUiSyncPorts): void {
  ports.setPreviewLayout({
    placement: resolvePreviewPlacement(
      getSetting("previewOpenPlacement"),
      getSetting("previewLastPlacement"),
    ),
    rightRatio: getSetting("previewRightRatio"),
    verticalRatio: getSetting("previewVerticalRatio"),
  });
  ports.updatePreviewVisibility();
}

/**
 * 現在のアプリ設定を UI 全体へ一括同期する SSoT。
 * 起動時および「設定を初期化」直後の両方から呼ぶ。
 */
export function applyUserSettingsToUi(ports: SettingsUiSyncPorts): void {
  ports.setSidebarWidth(getSetting("sidebarWidth"));
  ports.restoreEditorFont(getSetting("fontFamily"), getSetting("fontSize"), "both");
  ports.setIndent(getSetting("indentSize"));
  syncPrivacyMaskOptions(ports);
  ports.setPreviewFontFamily(getSetting("fontFamily"));
  ports.setPreviewFontSize(getSetting("previewFontSize"));
  ports.setMarkdownSoftBreaks(getSetting("markdownSoftBreaks"));
  ports.setMarkdownLineHeight(getSetting("markdownLineHeight"));
  ports.setMarkdownHeadingUnderlines(getSetting("markdownHeadingUnderlines"));
  ports.setMarkdownMathEnabled?.(getSetting("markdownMathEnabled"));
  ports.setEnabledStandardPreviews?.(getSetting("enabledStandardPreviews"));
  ports.setPreviewCacheDirectory(getSetting("previewCacheDirectory"));
  ports.setConfidentialArchiveAutoCloseMinutes?.(getSetting("confidentialArchiveAutoCloseMinutes"));
  ports.syncSidebar?.();
  syncPreviewLayout(ports);
}

/**
 * 設定ストアの変更を UI ポートへ自動反映する購読を張る。
 * 返却する解除関数で一括アンサブスクライブできる。
 */
export function bindUserSettingsToUi(ports: SettingsUiSyncPorts): () => void {
  const unsubscribers = [
    subscribeSetting("fontFamily", (family) => {
      ports.restoreEditorFont(family, getSetting("fontSize"), "family");
      ports.setPreviewFontFamily(family);
    }),
    subscribeSetting("fontSize", (size) => {
      ports.restoreEditorFont(getSetting("fontFamily"), size, "size");
    }),
    subscribeSetting("indentSize", (size) => ports.setIndent(size)),
    subscribeSetting("privacyVisibleRadius", () => syncPrivacyMaskOptions(ports)),
    subscribeSetting("privacyMaskFullWidth", () => syncPrivacyMaskOptions(ports)),
    subscribeSetting("privacyMaskHalfWidth", () => syncPrivacyMaskOptions(ports)),
    subscribeSetting("previewFontSize", (size) => ports.setPreviewFontSize(size)),
    subscribeSetting("markdownSoftBreaks", (enabled) => ports.setMarkdownSoftBreaks(enabled)),
    subscribeSetting("markdownLineHeight", (value) => ports.setMarkdownLineHeight(value)),
    subscribeSetting("markdownHeadingUnderlines", (enabled) => ports.setMarkdownHeadingUnderlines(enabled)),
    subscribeSetting("markdownMathEnabled", (enabled) => ports.setMarkdownMathEnabled?.(enabled)),
    subscribeSetting("enabledStandardPreviews", (enabled) => ports.setEnabledStandardPreviews?.(enabled)),
    subscribeSetting("previewCacheDirectory", (directory) => ports.setPreviewCacheDirectory(directory)),
    subscribeSetting("confidentialArchiveAutoCloseMinutes", (minutes) =>
      ports.setConfidentialArchiveAutoCloseMinutes?.(minutes)),
    subscribeSetting("sidebarWidth", (width) => ports.setSidebarWidth(width)),
    subscribeSetting("treeShowModified", () => ports.syncSidebar?.()),
    subscribeSetting("treeShowSize", () => ports.syncSidebar?.()),
    subscribeSetting("treeAutoFitWidth", () => ports.syncSidebar?.()),
    subscribeSetting("workspaceSearchOptions", () => ports.syncSidebar?.()),
    subscribeSetting("previewOpenPlacement", () => syncPreviewLayout(ports)),
    subscribeSetting("previewLastPlacement", () => syncPreviewLayout(ports)),
    subscribeSetting("previewRightRatio", () => syncPreviewLayout(ports)),
    subscribeSetting("previewVerticalRatio", () => syncPreviewLayout(ports)),
  ];
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
