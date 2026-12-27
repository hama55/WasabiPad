import type { Pos, TextDiffResult, ViewerFormat, ViewerPayload, ViewerSelection } from "../api";
import type { ExternalPreviewSourceKind } from "../generated/ExternalPreviewSourceKind";
import {
  EXTERNAL_PREFERENCE_READY,
  EXTERNAL_PREFERENCE_RESULT,
  isExternalPreferenceRequest,
  type ExternalPreferenceRequest,
  type ExternalPreferenceResult,
} from "./external-preview-preferences";
import {
  EXTERNAL_SOURCE_NAVIGATION_RESULT,
  isExternalSourceNavigationRequest,
  type ExternalSourceNavigationRequest,
} from "./external-source-navigation";
import { isViewerFormat, type EnabledStandardPreviews } from "./viewer-formats";
import { isViewerPayload, isViewerSelection } from "./viewer-payload";

export type ViewerSelectionWithCaret = ViewerSelection & { caret?: Pos };

export const INLINE_PREVIEW_MESSAGES = {
  READY_MESSAGE: "wasabipad-viewer-ready",
  PREVIEW_STATUS_MESSAGE: "wasabipad-viewer-external-status",
  PAYLOAD_MESSAGE: "wasabipad-viewer-payload",
  // Confirms viewer DOM commit only; external iframe load does not certify HTML semantics.
  DISPLAY_COMMITTED_MESSAGE: "wasabipad-viewer-display-committed",
  DISPLAY_FAILED_MESSAGE: "wasabipad-viewer-display-failed",
  CLEAR_MESSAGE: "wasabipad-viewer-clear",
  CLEARED_MESSAGE: "wasabipad-viewer-cleared",
  FORMAT_CHANGE_MESSAGE: "wasabipad-viewer-format-change",
  HTML_MODE_CHANGE_MESSAGE: "wasabipad-viewer-html-mode-change",
  DELIMITER_MESSAGE: "wasabipad-viewer-delimiter",
  DELIMITER_CHANGE_MESSAGE: "wasabipad-viewer-delimiter-change",
  OPEN_DELIMITER_MESSAGE: "wasabipad-viewer-open-delimiter",
  CSV_EDIT_MESSAGE: "wasabipad-viewer-csv-edit",
  CSV_EDIT_STATE_MESSAGE: "wasabipad-viewer-csv-edit-state",
  CSV_SAVE_MESSAGE: "wasabipad-viewer-csv-save",
  MARKDOWN_EDIT_STATE_MESSAGE: "wasabipad-viewer-markdown-edit-state",
  MARKDOWN_COMMAND_MESSAGE: "wasabipad-viewer-markdown-command",
  MARKDOWN_SAVE_MESSAGE: "wasabipad-viewer-markdown-save",
  SETTINGS_MESSAGE: "wasabipad-viewer-settings",
  MATH_CONTEXT_MENU_MESSAGE: "wasabipad-viewer-math-context-menu",
  FONT_CHANGE_MESSAGE: "wasabipad-viewer-font-change",
  FULLSCREEN_CHANGE_MESSAGE: "wasabipad-viewer-fullscreen-change",
  FULLSCREEN_STATE_MESSAGE: "wasabipad-viewer-fullscreen-state",
  EXPAND_PREVIEW_MESSAGE: "wasabipad-viewer-expand-preview",
  VISIBILITY_MESSAGE: "wasabipad-viewer-visibility",
  CLOSE_MESSAGE: "wasabipad-viewer-close",
  REFRESH_MESSAGE: "wasabipad-viewer-refresh",
  OUTPUT_FOLDER_STATE_MESSAGE: "wasabipad-viewer-output-folder-state",
  REVEAL_OUTPUT_MESSAGE: "wasabipad-viewer-reveal-output",
  EXTERNAL_SAVE_STATE_MESSAGE: "wasabipad-viewer-external-save-state",
  SAVE_EXTERNAL_PREVIEW_MESSAGE: "wasabipad-viewer-save-external-preview",
  GIT_OPEN_FILE_MESSAGE: "wasabipad-viewer-git-open-file",
  GIT_FILE_STATE_MESSAGE: "wasabipad-viewer-git-file-state",
  GIT_DIRTY_STATE_MESSAGE: "wasabipad-viewer-git-dirty-state",
  FOCUS_CLOSE_MESSAGE: "wasabipad-viewer-focus-close",
  SELECTION_CHANGE_MESSAGE: "wasabipad-viewer-selection-change",
  MARKDOWN_LINK_MESSAGE: "wasabipad-viewer-markdown-link",
  MARKDOWN_FRAGMENT_MESSAGE: "wasabipad-viewer-markdown-fragment",
  FIND_MESSAGE: "wasabipad-viewer-find",
  FOCUS_MESSAGE: "wasabipad-viewer-focus",
  BLUR_MESSAGE: "wasabipad-viewer-blur",
  USER_ACTIVITY_MESSAGE: "wasabipad-viewer-user-activity",
} as const;

export type InlinePreviewMessageType =
  (typeof INLINE_PREVIEW_MESSAGES)[keyof typeof INLINE_PREVIEW_MESSAGES];

export type ExternalPreviewHeaderSourceKind = ExternalPreviewSourceKind;

export interface PreviewStatus {
  message: string;
  busy: boolean;
  kind?: "standard" | "external";
  error?: boolean;
}

export type PreviewScrollMode = "nearest" | "center" | "none";

export type PreviewMoveDirection =
  | "left"
  | "right"
  | "up"
  | "down"
  | "lineStart"
  | "lineEnd"
  | "docStart"
  | "docEnd"
  | "pageUp"
  | "pageDown";

export type PreviewEditCommand =
  | { kind: "insertText"; text: string }
  | { kind: "backspace" }
  | { kind: "delete" }
  | { kind: "enter" }
  | { kind: "tab"; shift?: boolean }
  | { kind: "move"; direction: PreviewMoveDirection; extend?: boolean; word?: boolean }
  | { kind: "selectAll" }
  | { kind: "undo" }
  | { kind: "redo" }
  | { kind: "copy" }
  | { kind: "cut" }
  | { kind: "pasteText"; text: string }
  | { kind: "pasteImage"; bytes: number[]; mimeType: string }
  | { kind: "pasteFromClipboard" }
  | { kind: "toggleTask"; line: number; col: number; checked: boolean };

export interface ViewerSettingsPatch {
  fontFamily?: string;
  fontSize?: number;
  markdownSoftBreaks?: boolean;
  markdownLineHeight?: number;
  markdownHeadingUnderlines?: boolean;
  markdownMathEnabled?: boolean;
  enabledStandardPreviews?: Partial<EnabledStandardPreviews>;
  previewCacheDirectory?: string | null;
}

export type HostToViewerMessage =
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE;
      payload: ViewerPayload;
      csv_edit_token?: number;
      markdown_edit_token?: number;
      markdown_editable?: boolean;
      scroll_mode?: PreviewScrollMode;
      dynamic_html?: boolean;
      diff_target_path?: string;
      diff_doc_error?: TextDiffResult;
      render_id?: string;
    }
  | { type: typeof INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE; render_id: string }
  | { type: typeof INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE; settings: ViewerSettingsPatch }
  | { type: typeof INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE; fullscreen: boolean; canExpand?: boolean }
  | { type: typeof INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE; visible: boolean; reset: boolean }
  | { type: typeof INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE; delimiter: string; collapseDelimiters?: boolean }
  | { type: typeof INLINE_PREVIEW_MESSAGES.OPEN_DELIMITER_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.CSV_EDIT_STATE_MESSAGE; editable: boolean }
  | { type: typeof INLINE_PREVIEW_MESSAGES.MARKDOWN_EDIT_STATE_MESSAGE; editable: boolean }
  | { type: typeof INLINE_PREVIEW_MESSAGES.MARKDOWN_FRAGMENT_MESSAGE; fragment: string }
  | { type: typeof INLINE_PREVIEW_MESSAGES.PREVIEW_STATUS_MESSAGE; status: PreviewStatus | null }
  | { type: typeof INLINE_PREVIEW_MESSAGES.OUTPUT_FOLDER_STATE_MESSAGE; available: boolean }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.EXTERNAL_SAVE_STATE_MESSAGE;
      sourceKind: ExternalPreviewHeaderSourceKind | null;
      saving: boolean;
    }
  | { type: typeof INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.FOCUS_CLOSE_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.FIND_MESSAGE }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.GIT_FILE_STATE_MESSAGE;
      available: boolean;
      sourcePath: string | null;
    }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.GIT_DIRTY_STATE_MESSAGE;
      dirtyFiles: string[];
    }
  | { type: typeof EXTERNAL_PREFERENCE_READY; render_id: string }
  | (ExternalPreferenceResult & { render_id: string })
  | {
      type: typeof EXTERNAL_SOURCE_NAVIGATION_RESULT;
      render_id: string;
      request_id: number;
      reason: string | null;
    };

export type ViewerToHostMessage =
  | { type: typeof INLINE_PREVIEW_MESSAGES.READY_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE; render_id: string }
  | { type: typeof INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE; render_id: string }
  | { type: typeof INLINE_PREVIEW_MESSAGES.CLEARED_MESSAGE; render_id: string }
  | { type: typeof INLINE_PREVIEW_MESSAGES.FORMAT_CHANGE_MESSAGE; format: ViewerFormat }
  | { type: typeof INLINE_PREVIEW_MESSAGES.HTML_MODE_CHANGE_MESSAGE; dynamic: boolean }
  | { type: typeof INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE; delimiter: string; collapseDelimiters?: boolean }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE;
      token?: number;
      row: string;
      line: number;
      start: number;
      end: number;
      text: string;
    }
  | { type: typeof INLINE_PREVIEW_MESSAGES.CSV_SAVE_MESSAGE; token?: number }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.MARKDOWN_COMMAND_MESSAGE;
      token: number;
      command: PreviewEditCommand;
    }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.MARKDOWN_SAVE_MESSAGE;
      token: number;
      saveAs: boolean;
    }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE;
      latex: string;
      x: number;
      y: number;
    }
  | { type: typeof INLINE_PREVIEW_MESSAGES.FONT_CHANGE_MESSAGE; family: string }
  | { type: typeof INLINE_PREVIEW_MESSAGES.FULLSCREEN_CHANGE_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.EXPAND_PREVIEW_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.CLOSE_MESSAGE; return_focus: boolean }
  | { type: typeof INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.REVEAL_OUTPUT_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.SAVE_EXTERNAL_PREVIEW_MESSAGE }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.GIT_OPEN_FILE_MESSAGE;
      token: string;
      path: string;
      commit: string;
      file: string;
    }
  | {
      type: typeof INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE;
      selection: ViewerSelectionWithCaret;
    }
  | { type: typeof INLINE_PREVIEW_MESSAGES.MARKDOWN_LINK_MESSAGE; href: string; newTab: boolean }
  | { type: typeof INLINE_PREVIEW_MESSAGES.FOCUS_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.BLUR_MESSAGE }
  | { type: typeof INLINE_PREVIEW_MESSAGES.USER_ACTIVITY_MESSAGE }
  | (ExternalPreferenceRequest & { render_id: string })
  | (ExternalSourceNavigationRequest & { render_id: string });

const PREVIEW_MOVE_DIRECTIONS = new Set<string>([
  "left", "right", "up", "down", "lineStart", "lineEnd", "docStart", "docEnd", "pageUp", "pageDown",
]);

export function isPreviewEditCommand(value: unknown): value is PreviewEditCommand {
  if (!value || typeof value !== "object") return false;
  const command = value as Record<string, unknown>;
  switch (command.kind) {
    case "insertText":
    case "pasteText":
      return typeof command.text === "string";
    case "backspace":
    case "delete":
    case "enter":
    case "selectAll":
    case "undo":
    case "redo":
    case "copy":
    case "cut":
    case "pasteFromClipboard":
      return true;
    case "tab":
      return command.shift === undefined || typeof command.shift === "boolean";
    case "move":
      return typeof command.direction === "string"
        && PREVIEW_MOVE_DIRECTIONS.has(command.direction)
        && (command.extend === undefined || typeof command.extend === "boolean")
        && (command.word === undefined || typeof command.word === "boolean");
    case "pasteImage":
      return typeof command.mimeType === "string"
        && command.mimeType.startsWith("image/")
        && Array.isArray(command.bytes)
        && command.bytes.length > 0
        && command.bytes.length <= 25 * 1024 * 1024
        && command.bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
    case "toggleTask":
      return Number.isInteger(command.line) && (command.line as number) >= 0
        && Number.isInteger(command.col) && (command.col as number) >= 0
        && typeof command.checked === "boolean";
    default:
      return false;
  }
}

function isPreviewStatus(value: unknown): value is PreviewStatus {
  if (!value || typeof value !== "object") return false;
  const s = value as Record<string, unknown>;
  return typeof s.message === "string"
    && typeof s.busy === "boolean"
    && (s.kind === undefined || s.kind === "standard" || s.kind === "external")
    && (s.error === undefined || typeof s.error === "boolean");
}

function isViewerSettingsPatch(value: unknown): value is ViewerSettingsPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  if (p.fontFamily !== undefined && typeof p.fontFamily !== "string") return false;
  if (p.fontSize !== undefined && (typeof p.fontSize !== "number" || !Number.isFinite(p.fontSize))) return false;
  if (p.markdownSoftBreaks !== undefined && typeof p.markdownSoftBreaks !== "boolean") return false;
  if (p.markdownLineHeight !== undefined && (typeof p.markdownLineHeight !== "number" || !Number.isFinite(p.markdownLineHeight))) return false;
  if (p.markdownHeadingUnderlines !== undefined && typeof p.markdownHeadingUnderlines !== "boolean") return false;
  if (p.markdownMathEnabled !== undefined && typeof p.markdownMathEnabled !== "boolean") return false;
  if (p.enabledStandardPreviews !== undefined && (typeof p.enabledStandardPreviews !== "object" || p.enabledStandardPreviews === null || Array.isArray(p.enabledStandardPreviews))) return false;
  if (p.previewCacheDirectory !== undefined && p.previewCacheDirectory !== null && typeof p.previewCacheDirectory !== "string") return false;
  return true;
}

function decodeDelimiterFields(
  c: Record<string, unknown>,
): { delimiter: string; collapseDelimiters?: boolean } | null {
  if (typeof c.delimiter !== "string") return null;
  if (c.collapseDelimiters !== undefined && typeof c.collapseDelimiters !== "boolean") return null;
  return {
    delimiter: c.delimiter,
    ...(c.collapseDelimiters !== undefined ? { collapseDelimiters: c.collapseDelimiters } : {}),
  };
}

/** 親ウィンドウ → インラインビューア iframe の postMessage を検証・デコードする。 */
export function decodeHostToViewerMessage(data: unknown): HostToViewerMessage | null {
  if (!data || typeof data !== "object") return null;
  const c = data as Record<string, unknown>;
  if (typeof c.type !== "string") return null;
  switch (c.type) {
    case INLINE_PREVIEW_MESSAGES.PAYLOAD_MESSAGE:
      if (!isViewerPayload(c.payload)) return null;
      return {
        type: c.type,
        payload: c.payload,
        ...(typeof c.csv_edit_token === "number" ? { csv_edit_token: c.csv_edit_token } : {}),
        ...(typeof c.markdown_edit_token === "number" ? { markdown_edit_token: c.markdown_edit_token } : {}),
        ...(typeof c.markdown_editable === "boolean" ? { markdown_editable: c.markdown_editable } : {}),
        ...(c.scroll_mode === "nearest" || c.scroll_mode === "center" || c.scroll_mode === "none"
          ? { scroll_mode: c.scroll_mode }
          : {}),
        ...(typeof c.dynamic_html === "boolean" ? { dynamic_html: c.dynamic_html } : {}),
        ...(typeof c.diff_target_path === "string" ? { diff_target_path: c.diff_target_path } : {}),
        ...(c.diff_doc_error && typeof c.diff_doc_error === "object"
          ? { diff_doc_error: c.diff_doc_error as TextDiffResult }
          : {}),
        ...(typeof c.render_id === "string" ? { render_id: c.render_id } : {}),
      };
    case INLINE_PREVIEW_MESSAGES.CLEAR_MESSAGE:
      return typeof c.render_id === "string" ? { type: c.type, render_id: c.render_id } : null;
    case INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE:
      return isViewerSettingsPatch(c.settings) ? { type: c.type, settings: c.settings } : null;
    case INLINE_PREVIEW_MESSAGES.FULLSCREEN_STATE_MESSAGE:
      return typeof c.fullscreen === "boolean"
        && (c.canExpand === undefined || typeof c.canExpand === "boolean")
        ? {
            type: c.type,
            fullscreen: c.fullscreen,
            ...(typeof c.canExpand === "boolean" ? { canExpand: c.canExpand } : {}),
          }
        : null;
    case INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE:
      return typeof c.visible === "boolean" && typeof c.reset === "boolean"
        ? { type: c.type, visible: c.visible, reset: c.reset }
        : null;
    case INLINE_PREVIEW_MESSAGES.DELIMITER_MESSAGE: {
      const fields = decodeDelimiterFields(c);
      return fields ? { type: c.type, ...fields } : null;
    }
    case INLINE_PREVIEW_MESSAGES.OPEN_DELIMITER_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.FOCUS_CLOSE_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.FIND_MESSAGE:
      return { type: c.type };
    case INLINE_PREVIEW_MESSAGES.CSV_EDIT_STATE_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.MARKDOWN_EDIT_STATE_MESSAGE:
      return typeof c.editable === "boolean" ? { type: c.type, editable: c.editable } : null;
    case INLINE_PREVIEW_MESSAGES.MARKDOWN_FRAGMENT_MESSAGE:
      return typeof c.fragment === "string" ? { type: c.type, fragment: c.fragment } : null;
    case INLINE_PREVIEW_MESSAGES.PREVIEW_STATUS_MESSAGE:
      return c.status === null || isPreviewStatus(c.status)
        ? { type: c.type, status: c.status }
        : null;
    case INLINE_PREVIEW_MESSAGES.OUTPUT_FOLDER_STATE_MESSAGE:
      return typeof c.available === "boolean" ? { type: c.type, available: c.available } : null;
    case INLINE_PREVIEW_MESSAGES.GIT_FILE_STATE_MESSAGE:
      return typeof c.available === "boolean" && (c.sourcePath === null || typeof c.sourcePath === "string")
        ? { type: c.type, available: c.available, sourcePath: c.sourcePath }
        : null;
    case INLINE_PREVIEW_MESSAGES.GIT_DIRTY_STATE_MESSAGE:
      return Array.isArray(c.dirtyFiles) && c.dirtyFiles.every((item) => typeof item === "string")
        ? { type: c.type, dirtyFiles: c.dirtyFiles }
        : null;
    case INLINE_PREVIEW_MESSAGES.EXTERNAL_SAVE_STATE_MESSAGE:
      return (c.sourceKind === null || c.sourceKind === "saved" || c.sourceKind === "temporary" || c.sourceKind === "sibling")
        && typeof c.saving === "boolean"
        ? { type: c.type, sourceKind: c.sourceKind, saving: c.saving }
        : null;
    case EXTERNAL_PREFERENCE_READY:
      return typeof c.render_id === "string" ? { type: c.type, render_id: c.render_id } : null;
    case EXTERNAL_PREFERENCE_RESULT:
      return typeof c.render_id === "string"
        && typeof c.request_id === "number"
        && typeof c.key === "string"
        && (c.value === null || typeof c.value === "boolean")
        && (c.reason === null || typeof c.reason === "string")
        ? {
            type: c.type,
            render_id: c.render_id,
            request_id: c.request_id,
            key: c.key,
            value: c.value,
            reason: c.reason,
          }
        : null;
    case EXTERNAL_SOURCE_NAVIGATION_RESULT:
      return typeof c.render_id === "string"
        && typeof c.request_id === "number"
        && (c.reason === null || typeof c.reason === "string")
        ? { type: c.type, render_id: c.render_id, request_id: c.request_id, reason: c.reason }
        : null;
    default:
      return null;
  }
}

/** インラインビューア iframe → 親ウィンドウの postMessage を検証・デコードする。 */
export function decodeViewerToHostMessage(data: unknown): ViewerToHostMessage | null {
  if (!data || typeof data !== "object") return null;
  if (isExternalPreferenceRequest(data)) {
    const renderId = (data as { render_id?: unknown }).render_id;
    return typeof renderId === "string" ? { ...data, render_id: renderId } : null;
  }
  if (isExternalSourceNavigationRequest(data)) {
    const renderId = (data as { render_id?: unknown }).render_id;
    return typeof renderId === "string" ? { ...data, render_id: renderId } : null;
  }
  const c = data as Record<string, unknown>;
  if (typeof c.type !== "string") return null;
  switch (c.type) {
    case INLINE_PREVIEW_MESSAGES.READY_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.FULLSCREEN_CHANGE_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.EXPAND_PREVIEW_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.REVEAL_OUTPUT_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.SAVE_EXTERNAL_PREVIEW_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.FOCUS_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.BLUR_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.USER_ACTIVITY_MESSAGE:
      return { type: c.type };
    case INLINE_PREVIEW_MESSAGES.DISPLAY_COMMITTED_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.DISPLAY_FAILED_MESSAGE:
    case INLINE_PREVIEW_MESSAGES.CLEARED_MESSAGE:
      return typeof c.render_id === "string" ? { type: c.type, render_id: c.render_id } : null;
    case INLINE_PREVIEW_MESSAGES.FORMAT_CHANGE_MESSAGE:
      return isViewerFormat(c.format) ? { type: c.type, format: c.format } : null;
    case INLINE_PREVIEW_MESSAGES.HTML_MODE_CHANGE_MESSAGE:
      return typeof c.dynamic === "boolean" ? { type: c.type, dynamic: c.dynamic } : null;
    case INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE: {
      const fields = decodeDelimiterFields(c);
      return fields ? { type: c.type, ...fields } : null;
    }
    case INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE:
      return (c.token === undefined || typeof c.token === "number")
        && typeof c.row === "string"
        && typeof c.text === "string"
        && typeof c.line === "number" && Number.isSafeInteger(c.line) && c.line >= 0
        && typeof c.start === "number" && Number.isSafeInteger(c.start) && c.start >= 0
        && typeof c.end === "number" && Number.isSafeInteger(c.end) && c.end >= 0
        && c.start <= c.end && c.end <= c.row.length
        ? {
            type: c.type,
            ...(c.token !== undefined ? { token: c.token } : {}),
            row: c.row,
            line: c.line,
            start: c.start,
            end: c.end,
            text: c.text,
          }
        : null;
    case INLINE_PREVIEW_MESSAGES.CSV_SAVE_MESSAGE:
      return c.token === undefined || typeof c.token === "number"
        ? { type: c.type, ...(c.token !== undefined ? { token: c.token } : {}) }
        : null;
    case INLINE_PREVIEW_MESSAGES.MARKDOWN_COMMAND_MESSAGE:
      return typeof c.token === "number" && isPreviewEditCommand(c.command)
        ? { type: c.type, token: c.token, command: c.command }
        : null;
    case INLINE_PREVIEW_MESSAGES.MARKDOWN_SAVE_MESSAGE:
      return typeof c.token === "number" && typeof c.saveAs === "boolean"
        ? { type: c.type, token: c.token, saveAs: c.saveAs }
        : null;
    case INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE:
      return typeof c.latex === "string"
        && c.latex.length > 0
        && typeof c.x === "number" && Number.isFinite(c.x)
        && typeof c.y === "number" && Number.isFinite(c.y)
        ? { type: c.type, latex: c.latex, x: c.x, y: c.y }
        : null;
    case INLINE_PREVIEW_MESSAGES.FONT_CHANGE_MESSAGE:
      return typeof c.family === "string" && c.family.trim().length > 0
        ? { type: c.type, family: c.family }
        : null;
    case INLINE_PREVIEW_MESSAGES.CLOSE_MESSAGE:
      return typeof c.return_focus === "boolean"
        ? { type: c.type, return_focus: c.return_focus }
        : null;
    case INLINE_PREVIEW_MESSAGES.GIT_OPEN_FILE_MESSAGE:
      return typeof c.token === "string"
        && typeof c.path === "string"
        && typeof c.commit === "string"
        && typeof c.file === "string"
        ? { type: c.type, token: c.token, path: c.path, commit: c.commit, file: c.file }
        : null;
    case INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE:
      return isViewerSelection(c.selection)
        ? { type: c.type, selection: c.selection }
        : null;
    case INLINE_PREVIEW_MESSAGES.MARKDOWN_LINK_MESSAGE:
      return typeof c.href === "string" && typeof c.newTab === "boolean"
        ? { type: c.type, href: c.href, newTab: c.newTab }
        : null;
    default:
      return null;
  }
}
