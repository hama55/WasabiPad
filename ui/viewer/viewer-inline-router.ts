import type { TextDiffResult, ViewerPayload } from "../api";
import {
  INLINE_PREVIEW_MESSAGES,
  type ExternalPreviewHeaderSourceKind,
  type HostToViewerMessage,
  type PreviewScrollMode,
  type PreviewStatus,
  type ViewerToHostMessage,
} from "../shared/inline-preview-protocol";
import {
  DEFAULT_ENABLED_STANDARD_PREVIEWS,
  type EnabledStandardPreviews,
} from "../shared/viewer-formats";
import type { ViewerRenderState, ViewerSessionManager } from "./viewer-controller";
import { syncViewerFormatButtons } from "./viewer-format-buttons";
import { classificationSourceOf } from "./viewer-status-sync";

export interface ViewerInlineRouterDeps {
  content: HTMLElement;
  summary: HTMLElement;
  formatButtons: HTMLElement;
  previewCloseButton: HTMLButtonElement;
  previewRefreshButton: HTMLButtonElement;
  externalSavedBadge: HTMLElement;
  externalSaveButton: HTMLButtonElement;
  sessions: ViewerSessionManager;
  beginRender: () => number;
  finishRender: (generation: number) => void;
  revokeArchiveAssetUrls: () => void;
  clearCachedAssets: () => void;
  onResetState?: () => void;
  onCsvClear: () => void;
  onMarkdownClear: () => void;
  onMarkdownMessage: (message: HostToViewerMessage) => boolean;
  onCsvMessage: (message: HostToViewerMessage) => void;
  setOutputFolderAvailable: (available: boolean) => void;
  setExternalSaveState: (sourceKind: ExternalPreviewHeaderSourceKind | null, saving: boolean) => void;
  setPreviewStatus: (status: PreviewStatus | null) => void;
  setPreviewVisible: (visible: boolean) => void;
  setPreviewCacheDirectory: (directory: string | null) => void;
  setEnabledStandardPreviews: (enabled: EnabledStandardPreviews) => void;
  setGitFileState?: (state: { sourcePath: string | null; available: boolean }) => void;
  isGitFileAvailable?: () => boolean;
  getCurrentState: () => ViewerRenderState;
  syncPreviewStatus: () => void;
  applyFontFamily: (family: string, persist: boolean) => void;
  applyFontSize: (size: number, persist: boolean) => void;
  setFullscreenButton: (fullscreen: boolean, canExpand?: boolean) => void;
  renderPayload: (
    payload: ViewerPayload,
    requireLoadedOutput?: boolean,
    renderId?: string,
    inlineHtmlMode?: boolean,
    nextCsvEditToken?: number,
    diffTargetPath?: string | null,
    diffDocError?: TextDiffResult | null,
    nextMarkdownEditToken?: number,
    nextMarkdownEditable?: boolean,
    scrollMode?: PreviewScrollMode,
  ) => Promise<boolean>;
  postToParent: (message: ViewerToHostMessage) => void;
  runViewerOperation: (titleText: string, operation: () => void | Promise<unknown>) => void;
}

export function createViewerInlineMessageRouter(deps: ViewerInlineRouterDeps) {
  return function handleInlineMessage(data: HostToViewerMessage): void {
    switch (data.type) {
      case INLINE_PREVIEW_MESSAGES.OUTPUT_FOLDER_STATE_MESSAGE:
        deps.setOutputFolderAvailable(data.available);
        deps.syncPreviewStatus();
        return;
      case INLINE_PREVIEW_MESSAGES.EXTERNAL_SAVE_STATE_MESSAGE:
        deps.setExternalSaveState(data.sourceKind, data.saving);
        deps.syncPreviewStatus();
        return;
      case INLINE_PREVIEW_MESSAGES.PREVIEW_STATUS_MESSAGE:
        deps.setPreviewStatus(data.status);
        deps.syncPreviewStatus();
        return;
      case INLINE_PREVIEW_MESSAGES.GIT_FILE_STATE_MESSAGE:
        deps.setGitFileState?.({ sourcePath: data.sourcePath, available: data.available });
        return;
      case INLINE_PREVIEW_MESSAGES.GIT_DIRTY_STATE_MESSAGE:
        deps.sessions.current()?.setDirtyFiles?.(data.dirtyFiles);
        return;
      case INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE:
        deps.setPreviewVisible(data.visible);
        deps.sessions.current()?.setVisible?.(data.visible, data.reset);
        return;
      case INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE: {
        const active = deps.sessions.current();
        if (active?.refresh) deps.runViewerOperation("Git履歴を更新できませんでした", () => active.refresh!());
        return;
      }
      case INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE: {
        const renderId = data.render_id;
        if (renderId !== undefined) {
          deps.runViewerOperation("ビューを更新できませんでした", async () => {
            try {
              const rendered = await deps.renderPayload(
                data.payload,
                true,
                renderId,
                data.dynamic_html === true,
                data.csv_edit_token,
                data.diff_target_path,
                data.diff_doc_error,
                data.markdown_edit_token,
                data.markdown_editable,
                data.scroll_mode,
              );
              deps.postToParent({
                type: rendered
                  ? INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE
                  : INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,
                render_id: renderId,
              });
            } catch (error) {
              deps.postToParent({
                type: INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE,
                render_id: renderId,
              });
              throw error;
            }
          });
          return;
        }
        deps.runViewerOperation("ビューを更新できませんでした", () =>
          deps.renderPayload(
            data.payload,
            false,
            undefined,
            data.dynamic_html === true,
            data.csv_edit_token,
            data.diff_target_path,
            data.diff_doc_error,
            data.markdown_edit_token,
            data.markdown_editable,
            data.scroll_mode,
          ));
        return;
      }
      case INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE: {
        const generation = deps.beginRender();
        deps.sessions.disposeActive();
        deps.revokeArchiveAssetUrls();
        deps.clearCachedAssets();
        deps.onResetState?.();
        deps.onCsvClear();
        deps.onMarkdownClear();
        deps.content.replaceChildren();
        deps.previewRefreshButton.hidden = true;
        deps.setExternalSaveState(null, false);
        deps.externalSavedBadge.hidden = true;
        deps.externalSaveButton.hidden = true;
        deps.externalSaveButton.disabled = true;
        deps.summary.classList.remove("warning");
        deps.summary.textContent = "";
        deps.finishRender(generation);
        deps.postToParent({
          type: INLINE_PREVIEW_MESSAGES.CLEARED_MESSAGE,
          render_id: data.render_id,
        });
        return;
      }
      case INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE: {
        deps.onMarkdownMessage(data);
        const patch = data.settings;
        if (patch.previewCacheDirectory !== undefined) {
          deps.setPreviewCacheDirectory(
            patch.previewCacheDirectory && patch.previewCacheDirectory.trim().length > 0
              ? patch.previewCacheDirectory
              : null,
          );
        }
        if (patch.enabledStandardPreviews !== undefined) {
          const enabled: EnabledStandardPreviews = {
            ...DEFAULT_ENABLED_STANDARD_PREVIEWS,
            ...patch.enabledStandardPreviews,
          };
          deps.setEnabledStandardPreviews(enabled);
          const state = deps.getCurrentState();
          syncViewerFormatButtons(
            deps.formatButtons,
            state.format,
            classificationSourceOf(state),
            state.archivePath !== null || state.archiveEntry !== null,
            enabled,
            deps.isGitFileAvailable?.() ?? false,
          );
        }
        if (patch.fontFamily !== undefined) deps.applyFontFamily(patch.fontFamily, false);
        if (patch.fontSize !== undefined) deps.applyFontSize(patch.fontSize, false);
        return;
      }
      case INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE:
        deps.setFullscreenButton(data.fullscreen, data.canExpand === true);
        return;
      case INLINE_PREVIEW_MESSAGES.FOCUS_CLOSE_MESSAGE:
        deps.previewCloseButton.focus();
        return;
      case INLINE_PREVIEW_MESSAGES.FIND_MESSAGE:
        deps.sessions.current()?.openFind?.();
        return;
      default:
        if (deps.onMarkdownMessage(data)) return;
        deps.onCsvMessage(data);
    }
  };
}
