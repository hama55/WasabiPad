import type { CommandOutputPreviewState, TextDiffResult, ViewerFormat, ViewerPayload } from "../api";
import { classificationPathForSource } from "../shared/archive-path";
import type {
  ExternalPreviewHeaderSourceKind,
  PreviewScrollMode,
  PreviewStatus,
  ViewerSelectionWithCaret,
} from "../shared/inline-preview-protocol";
import { viewerFormatSpec } from "../shared/viewer-formats";
import type { ViewerRenderState } from "./viewer-controller";

export function classificationSourceOf(state: ViewerRenderState): string | null {
  return classificationPathForSource(
    state.archiveEntry ?? state.sourcePath,
    state.archiveEntry !== null,
    state.effectiveExtension,
    "source",
  );
}

export function viewerRenderStateOf(
  payload: ViewerPayload,
  renderId?: string,
  nextDynamicHtml = false,
  diffTargetPath?: string | null,
  diffDocError?: TextDiffResult | null,
  scrollMode?: PreviewScrollMode,
): ViewerRenderState {
  return {
    format: payload.format,
    text: payload.text,
    selection: payload.selection as ViewerSelectionWithCaret | null,
    sourcePath: payload.source_path,
    effectiveExtension: payload.effective_extension,
    archivePath: payload.archive_path,
    archiveEntry: payload.archive_entry,
    externalOutputPath: payload.external_output_path ?? null,
    windowTitle: payload.window_title ?? null,
    commandOutput: payload.command_output ?? null,
    renderId,
    dynamicHtml: nextDynamicHtml,
    diffTargetPath,
    diffDocError,
    scrollMode,
  };
}

export interface ViewerHtmlModeElements {
  htmlModeButton: HTMLButtonElement | null;
  formatButtons: HTMLElement;
}

export interface ViewerStatusElements extends ViewerHtmlModeElements {
  previewKind: HTMLElement | null;
  externalSavedBadge: HTMLElement;
  externalSaveButton: HTMLButtonElement;
  previewStatusBanner: HTMLElement;
  previewRefreshButton: HTMLButtonElement;
  outputFolderButton: HTMLButtonElement;
}

export interface ViewerStatusSnapshot {
  isInlineViewer: boolean;
  currentFormat: ViewerFormat;
  currentExternalOutputPath: string | null;
  currentCommandOutput: CommandOutputPreviewState | null;
  dynamicHtml: boolean;
  outputFolderAvailable: boolean;
  externalSourceKind: ExternalPreviewHeaderSourceKind | null;
  externalSaving: boolean;
  previewStatus: PreviewStatus | null;
}

export function syncHtmlModeButton(
  elements: ViewerHtmlModeElements,
  currentFormat: ViewerFormat,
  currentExternalOutputPath: string | null,
  dynamicHtml: boolean,
): void {
  const { htmlModeButton, formatButtons } = elements;
  if (!htmlModeButton) return;
  htmlModeButton.hidden = currentFormat !== "html" || currentExternalOutputPath !== null;
  htmlModeButton.textContent = dynamicHtml ? "Safeに戻す" : "Full表示";
  htmlModeButton.setAttribute("aria-pressed", String(dynamicHtml));
  if (!htmlModeButton.hidden) {
    const trigger = formatButtons.querySelector(".viewer-format-trigger");
    if (trigger) trigger.textContent = `${dynamicHtml ? "HTML (Full)" : viewerFormatSpec("html").title} ▾`;
  }
}

export function syncPreviewStatus(
  elements: ViewerStatusElements,
  snapshot: ViewerStatusSnapshot,
): void {
  const {
    isInlineViewer,
    currentFormat,
    currentExternalOutputPath,
    currentCommandOutput,
    dynamicHtml,
    outputFolderAvailable,
    externalSourceKind,
    externalSaving,
    previewStatus,
  } = snapshot;
  syncHtmlModeButton(elements, currentFormat, currentExternalOutputPath, dynamicHtml);
  const external = previewStatus ? previewStatus.kind !== "standard" : !!currentExternalOutputPath;
  const externalError = previewStatus?.error === true;
  const externalBusy = previewStatus?.busy === true;
  if (elements.previewKind) {
    elements.previewKind.textContent = currentCommandOutput
      ? "コマンド出力プレビュー"
      : external
        ? "外部プレビュー"
        : "標準プレビュー";
  }
  elements.externalSavedBadge.hidden = !isInlineViewer || !external || externalSourceKind !== "saved";
  elements.externalSaveButton.hidden = !isInlineViewer || !external;
  elements.externalSaveButton.disabled = !isInlineViewer
    || !external
    || externalSourceKind !== "temporary"
    || externalBusy
    || externalError
    || externalSaving;
  elements.previewStatusBanner.hidden = previewStatus === null;
  elements.previewStatusBanner.textContent = previewStatus?.message ?? "";
  elements.previewRefreshButton.disabled = previewStatus?.busy ?? false;
  elements.previewRefreshButton.hidden = !isInlineViewer || (!external && currentFormat !== "video" && currentFormat !== "git");
  const refreshLabel = external ? "外部プレビューを更新" : currentFormat === "git" ? "Git履歴を更新" : "動画プレビューを更新";
  elements.previewRefreshButton.title = refreshLabel;
  elements.previewRefreshButton.setAttribute("aria-label", refreshLabel);
  elements.outputFolderButton.hidden = !isInlineViewer || !external;
  elements.outputFolderButton.disabled = !outputFolderAvailable;
}
