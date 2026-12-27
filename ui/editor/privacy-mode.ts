import type { Pos } from "../api";
import {
  DEFAULT_PRIVACY_MASK_FULL_WIDTH,
  DEFAULT_PRIVACY_MASK_HALF_WIDTH,
  isValidPrivacyMaskChar,
  isValidPrivacyVisibleRadius,
  MAX_PRIVACY_VISIBLE_RADIUS,
  MIN_PRIVACY_VISIBLE_RADIUS,
  PRIVACY_VISIBLE_RADIUS,
  type PrivacyMaskOptions,
} from "../shared/privacy-mode-config";

export {
  DEFAULT_PRIVACY_MASK_FULL_WIDTH,
  DEFAULT_PRIVACY_MASK_HALF_WIDTH,
  isValidPrivacyMaskChar,
  isValidPrivacyVisibleRadius,
  MAX_PRIVACY_VISIBLE_RADIUS,
  MIN_PRIVACY_VISIBLE_RADIUS,
  PRIVACY_VISIBLE_RADIUS,
  type PrivacyMaskOptions,
};

export interface PrivacyMaskContext {
  carets: readonly Pos[];
  selection: { start: Pos; end: Pos } | null;
  block: { first: number; last: number; left: number; right: number } | null;
}

function isFullWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f)
    || (cp >= 0x2600 && cp <= 0x27bf)
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3041 && cp <= 0x33ff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe6f)
    || (cp >= 0xff01 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function visibleRangesForLine(
  lineIndex: number,
  lineCharLen: number,
  ctx: PrivacyMaskContext,
  visibleRadius: number,
): [number, number][] {
  const ranges: [number, number][] = [];
  for (const caret of ctx.carets) {
    if (caret.line !== lineIndex) continue;
    const start = Math.max(0, caret.col - visibleRadius);
    const end = Math.min(lineCharLen, caret.col + visibleRadius);
    if (start < end) ranges.push([start, end]);
  }
  if (ctx.selection) {
    const { start, end } = ctx.selection;
    if (lineIndex >= start.line && lineIndex <= end.line) {
      const from = lineIndex === start.line ? start.col : 0;
      const to = lineIndex === end.line ? end.col : lineCharLen;
      if (from < to) ranges.push([Math.max(0, from), Math.min(lineCharLen, to)]);
    }
  }
  if (ctx.block && lineIndex >= ctx.block.first && lineIndex <= ctx.block.last) {
    const from = Math.max(0, ctx.block.left);
    const to = Math.min(lineCharLen, ctx.block.right);
    if (from < to) ranges.push([from, to]);
  }
  return ranges;
}

function pickMaskChar(chars: readonly string[], lineIndex: number, col: number, seed: number): string {
  if (chars.length === 1) return chars[0];
  let h = (
    Math.imul(lineIndex + 1, 0x9e3779b1)
    ^ Math.imul(col + 1, 0x85ebca77)
    ^ Math.imul((seed | 0) + 1, 0xc2b2ae3d)
  ) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h = (h ^ (h >>> 12)) >>> 0;
  return chars[h % chars.length];
}

export function maskLineForPrivacy(
  text: string,
  lineIndex: number,
  ctx: PrivacyMaskContext,
  options: PrivacyMaskOptions = {},
): string {
  if (!text) return text;
  const visibleRadius = isValidPrivacyVisibleRadius(options.visibleRadius)
    ? options.visibleRadius
    : PRIVACY_VISIBLE_RADIUS;
  const maskFullWidth = isValidPrivacyMaskChar(options.maskFullWidth)
    ? options.maskFullWidth
    : DEFAULT_PRIVACY_MASK_FULL_WIDTH;
  const maskHalfWidth = isValidPrivacyMaskChar(options.maskHalfWidth)
    ? options.maskHalfWidth
    : DEFAULT_PRIVACY_MASK_HALF_WIDTH;
  const fullWidthChars = Array.from(maskFullWidth);
  const halfWidthChars = Array.from(maskHalfWidth);
  const randomSeed = typeof options.randomSeed === "number" && Number.isFinite(options.randomSeed)
    ? options.randomSeed
    : 0;
  const chars = Array.from(text);
  const ranges = visibleRangesForLine(lineIndex, chars.length, ctx, visibleRadius);
  let out = "";
  for (let col = 0; col < chars.length; col += 1) {
    const ch = chars[col];
    if (ch === " " || ch === "\t" || ch === "\u3000") {
      out += ch;
      continue;
    }
    let visible = false;
    for (const [start, end] of ranges) {
      if (col >= start && col < end) {
        visible = true;
        break;
      }
    }
    if (visible) {
      out += ch;
    } else {
      const cp = ch.codePointAt(0) ?? 0;
      const pool = isFullWidthCodePoint(cp) ? fullWidthChars : halfWidthChars;
      out += pickMaskChar(pool, lineIndex, col, randomSeed);
    }
  }
  return out;
}
