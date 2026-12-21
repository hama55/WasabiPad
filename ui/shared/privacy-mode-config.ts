export const PRIVACY_VISIBLE_RADIUS = 10;
export const MIN_PRIVACY_VISIBLE_RADIUS = 0;
export const MAX_PRIVACY_VISIBLE_RADIUS = 50;
export const DEFAULT_PRIVACY_MASK_FULL_WIDTH = "・";
export const DEFAULT_PRIVACY_MASK_HALF_WIDTH = ":";

export interface PrivacyMaskOptions {
  visibleRadius?: number;
  maskFullWidth?: string;
  maskHalfWidth?: string;
  randomSeed?: number;
}

export function isValidPrivacyVisibleRadius(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= MIN_PRIVACY_VISIBLE_RADIUS
    && value <= MAX_PRIVACY_VISIBLE_RADIUS;
}

export function isValidPrivacyMaskChar(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const chars = Array.from(value);
  if (chars.length === 0) return false;
  for (const ch of chars) {
    if (/\s/.test(ch)) return false;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return false;
  }
  return true;
}
