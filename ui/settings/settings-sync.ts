import { resolvePreviewPlacement, type PreviewPlacement } from "../preview/preview-layout";
import { getSetting } from "./settings";
import type { EnabledStandardPreviews } from "../viewer/viewer-formats";

export interface SettingsUiSyncPorts {
  setSidebarWidth: (width: number) => void;
  restoreEditorFont: (family: string, size: number) => void;
  setIndent: (size: number) => void;
  setPreviewFontFamily: (family: string) => void;
  setPreviewFontSize: (size: number) => void;
  setMarkdownSoftBreaks: (enabled: boolean) => void;
  setMarkdownLineHeight: (value: number) => void;
  setMarkdownHeadingUnderlines: (enabled: boolean) => void;
  setMarkdownMathEnabled?: (enabled: boolean) => void;
  setMarkdownMathAiCopyRecoveryEnabled?: (enabled: boolean) => void;
  setEnabledStandardPreviews?: (enabled: EnabledStandardPreviews) => void;
  setPreviewCacheDirectory: (directory: string | null) => void;
  syncSidebar?: () => void;
  setPreviewLayout: (layout: {
    placement: PreviewPlacement;
    rightRatio: number;
    verticalRatio: number;
  }) => void;
  updatePreviewVisibility: () => void;
}

/**
 * 現在のアプリ設定を UI 全体へ一括同期する SSoT。
 * 起動時および「設定を初期化」直後の両方から呼ぶ。
 */
export function applyUserSettingsToUi(ports: SettingsUiSyncPorts): void {
  ports.setSidebarWidth(getSetting("sidebarWidth"));
  ports.restoreEditorFont(getSetting("fontFamily"), getSetting("fontSize"));
  ports.setIndent(getSetting("indentSize"));
  ports.setPreviewFontFamily(getSetting("fontFamily"));
  ports.setPreviewFontSize(getSetting("previewFontSize"));
  ports.setMarkdownSoftBreaks(getSetting("markdownSoftBreaks"));
  ports.setMarkdownLineHeight(getSetting("markdownLineHeight"));
  ports.setMarkdownHeadingUnderlines(getSetting("markdownHeadingUnderlines"));
  ports.setMarkdownMathEnabled?.(getSetting("markdownMathEnabled"));
  ports.setMarkdownMathAiCopyRecoveryEnabled?.(getSetting("markdownMathAiCopyRecoveryEnabled"));
  ports.setEnabledStandardPreviews?.(getSetting("enabledStandardPreviews"));
  ports.setPreviewCacheDirectory(getSetting("previewCacheDirectory"));
  ports.syncSidebar?.();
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
