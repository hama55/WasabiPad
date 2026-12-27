import { DEFAULT_FONT_FAMILY } from "../shared/editor-config";

export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 72;
export const INDENT_SIZES = [2, 4, 8] as const;
export const DEFAULT_INDENT_SIZE = 8;

export function isValidFontSize(size: unknown): size is number {
  return typeof size === "number" && Number.isInteger(size) && size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE;
}

export const FONT_FAMILIES = [
  DEFAULT_FONT_FAMILY,
  "Cascadia Mono, \"MS Gothic\", monospace",
  "\"MS Gothic\", monospace",
  "\"Yu Gothic UI\", sans-serif",
  "Meiryo, sans-serif",
  "\"BIZ UDPGothic\", sans-serif",
];

export function clampFontSize(size: number): number {
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, size));
}
