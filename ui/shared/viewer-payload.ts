import type { ViewerPayload, ViewerSelection } from "../api";
import { isViewerFormat } from "./viewer-formats";

function isPosition(value: unknown): value is { line: number; col: number } {
  if (typeof value !== "object" || value === null) return false;
  const position = value as { line?: unknown; col?: unknown };
  return Number.isInteger(position.line) && Number.isInteger(position.col)
    && (position.line as number) >= 0 && (position.col as number) >= 0;
}

export function isViewerSelection(value: unknown): value is ViewerSelection & { caret?: { line: number; col: number } } {
  if (typeof value !== "object" || value === null) return false;
  const selection = value as { start?: unknown; end?: unknown; caret?: unknown };
  return isPosition(selection.start)
    && isPosition(selection.end)
    && (selection.caret === undefined || isPosition(selection.caret));
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isCommandOutputPreviewState(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const state = value as { status?: unknown; command_label?: unknown; output_format?: unknown; message?: unknown; stderr?: unknown; stdout?: unknown };
  if (typeof state.command_label !== "string") return false;
  if (state.status === "loading") return true;
  if (state.status === "ready") return state.output_format === "html" || state.output_format === "svg";
  if (state.status === "error") {
    return typeof state.message === "string"
      && (state.stderr === undefined || isNullableString(state.stderr))
      && (state.stdout === undefined || isNullableString(state.stdout));
  }
  return false;
}

export function isViewerPayload(value: unknown): value is ViewerPayload {
  if (typeof value !== "object" || value === null) return false;
  const payload = value as Partial<ViewerPayload>;
  return isViewerFormat(payload.format)
    && typeof payload.text === "string"
    && (payload.selection === null || isViewerSelection(payload.selection))
    && isNullableString(payload.source_path)
    && isNullableString(payload.effective_extension)
    && isNullableString(payload.archive_path)
    && isNullableString(payload.archive_entry)
    && (payload.external_output_path === undefined || isNullableString(payload.external_output_path))
    && (payload.window_title === undefined || isNullableString(payload.window_title))
    && (payload.command_output === undefined || payload.command_output === null || isCommandOutputPreviewState(payload.command_output));
}
