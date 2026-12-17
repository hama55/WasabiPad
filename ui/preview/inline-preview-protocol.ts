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
  FONT_MESSAGE: "wasabipad-viewer-font",
  FONT_SIZE_MESSAGE: "wasabipad-viewer-font-size",
  MARKDOWN_SOFT_BREAKS_MESSAGE: "wasabipad-viewer-markdown-soft-breaks",
  MARKDOWN_LINE_HEIGHT_MESSAGE: "wasabipad-viewer-markdown-line-height",
  MARKDOWN_HEADING_UNDERLINES_MESSAGE: "wasabipad-viewer-markdown-heading-underlines",
  MARKDOWN_MATH_MESSAGE: "wasabipad-viewer-markdown-math",
  MATH_CONTEXT_MENU_MESSAGE: "wasabipad-viewer-math-context-menu",
  STANDARD_PREVIEWS_MESSAGE: "wasabipad-viewer-standard-previews",
  PREVIEW_CACHE_DIRECTORY_MESSAGE: "wasabipad-viewer-preview-cache-directory",
  FONT_CHANGE_MESSAGE: "wasabipad-viewer-font-change",
  FULLSCREEN_CHANGE_MESSAGE: "wasabipad-viewer-fullscreen-change",
  FULLSCREEN_STATE_MESSAGE: "wasabipad-viewer-fullscreen-state",
  VISIBILITY_MESSAGE: "wasabipad-viewer-visibility",
  CLOSE_MESSAGE: "wasabipad-viewer-close",
  REFRESH_MESSAGE: "wasabipad-viewer-refresh",
  OUTPUT_FOLDER_STATE_MESSAGE: "wasabipad-viewer-output-folder-state",
  REVEAL_OUTPUT_MESSAGE: "wasabipad-viewer-reveal-output",
  EXTERNAL_SAVE_STATE_MESSAGE: "wasabipad-viewer-external-save-state",
  SAVE_EXTERNAL_PREVIEW_MESSAGE: "wasabipad-viewer-save-external-preview",
  GIT_OPEN_FILE_MESSAGE: "wasabipad-viewer-git-open-file",
  FOCUS_CLOSE_MESSAGE: "wasabipad-viewer-focus-close",
  SELECTION_CHANGE_MESSAGE: "wasabipad-viewer-selection-change",
  MARKDOWN_LINK_MESSAGE: "wasabipad-viewer-markdown-link",
  MARKDOWN_FRAGMENT_MESSAGE: "wasabipad-viewer-markdown-fragment",
  FIND_MESSAGE: "wasabipad-viewer-find",
  FOCUS_MESSAGE: "wasabipad-viewer-focus",
  BLUR_MESSAGE: "wasabipad-viewer-blur",
} as const;

export type InlinePreviewMessageType =
  (typeof INLINE_PREVIEW_MESSAGES)[keyof typeof INLINE_PREVIEW_MESSAGES];

const KNOWN_INLINE_PREVIEW_MESSAGE_TYPES = new Set<string>(
  Object.values(INLINE_PREVIEW_MESSAGES),
);

export type InlinePreviewEnvelope<T extends InlinePreviewMessageType = InlinePreviewMessageType> = {
  readonly type: T;
  readonly [key: string]: unknown;
};

/** 親ウィンドウ ↔ インラインビューア iframe 間の postMessage 封筒を検証・デコードする。 */
export function decodeInlinePreviewEnvelope(data: unknown): InlinePreviewEnvelope | null {
  if (!data || typeof data !== "object") return null;
  const candidate = data as Record<string, unknown>;
  if (typeof candidate.type !== "string" || !KNOWN_INLINE_PREVIEW_MESSAGE_TYPES.has(candidate.type)) {
    return null;
  }
  return candidate as InlinePreviewEnvelope;
}

import type { ExternalPreviewSourceKind } from "../generated/ExternalPreviewSourceKind";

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
