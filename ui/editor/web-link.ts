import { u16ToChar } from "../shared/text-offset";
import { isExternalMarkdownLink } from "../shared/viewer-assets";

export const MAX_WEB_LINK_LINE_CHARS = 50_000;
export const WEB_LINK_HIDE_DELAY_MS = 250;
export const WEB_LINK_BTN_GAP_PX = 2;
export const WEB_LINK_BTN_EDGE_PAD_PX = 4;

export interface WebLinkSpan {
  url: string;
  startCol: number;
  endCol: number;
}

export interface WebLinkRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface WebLinkButtonPosition {
  left: number;
  top: number;
  placement: "above" | "below";
}

const STOP_CHARS = new Set([
  "<", ">", '"', "`",
  "「", "」", "『", "』", "【", "】", "（", "）", "、", "。",
]);

const TRAILING_TRIM_CHARS = new Set([
  ".", ",", ":", ";", "!", "?", "、", "。", "'", '"', ">", "」",
]);

function isWhitespaceOrControl(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 0x1f || code === 0x7f) return true;
  return /\s/.test(ch);
}

function countChar(text: string, target: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === target) count++;
  }
  return count;
}

export function extractWebLinks(line: string): WebLinkSpan[] {
  if (!line || line.length > MAX_WEB_LINK_LINE_CHARS) return [];

  const schemeRe = /https?:\/\//gi;
  const results: WebLinkSpan[] = [];
  let match: RegExpExecArray | null;

  while ((match = schemeRe.exec(line)) !== null) {
    const startU16 = match.index;
    if (startU16 > 0 && /[A-Za-z0-9]/.test(line[startU16 - 1])) continue;

    const bodyStartU16 = startU16 + match[0].length;
    let endU16 = bodyStartU16;
    let parenDepth = 0;
    let bracketDepth = 0;

    while (endU16 < line.length) {
      const ch = line[endU16];
      if (isWhitespaceOrControl(ch) || STOP_CHARS.has(ch)) break;
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (ch === "[") {
        bracketDepth++;
      } else if (ch === "]") {
        if (bracketDepth === 0) break;
        bracketDepth--;
      }
      endU16++;
    }

    if (endU16 > schemeRe.lastIndex) {
      schemeRe.lastIndex = endU16;
    }

    while (endU16 > bodyStartU16) {
      const last = line[endU16 - 1];
      if (TRAILING_TRIM_CHARS.has(last)) {
        endU16--;
        continue;
      }
      if (last === ")") {
        const slice = line.slice(bodyStartU16, endU16);
        if (countChar(slice, "(") < countChar(slice, ")")) {
          endU16--;
          continue;
        }
      }
      if (last === "]") {
        const slice = line.slice(bodyStartU16, endU16);
        if (countChar(slice, "[") < countChar(slice, "]")) {
          endU16--;
          continue;
        }
      }
      break;
    }

    if (endU16 <= bodyStartU16) continue;
    const url = line.slice(startU16, endU16);
    if (!isExternalMarkdownLink(url)) continue;
    if (/^https?:\/\/\.*([/?#]|$)/i.test(url)) continue;

    results.push({
      url,
      startCol: u16ToChar(line, startU16),
      endCol: u16ToChar(line, endU16),
    });
  }

  return results;
}

export function mergeVisualRowRects(
  rects: ArrayLike<DOMRectReadOnly | WebLinkRect>,
  lineHeight: number,
): WebLinkRect[] {
  const valid: WebLinkRect[] = [];
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (r.width > 0 && r.height > 0) {
      valid.push({
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      });
    }
  }
  if (valid.length <= 1) return valid;

  valid.sort((a, b) => a.top - b.top || a.left - b.left);
  const threshold = Math.max(1, lineHeight / 2);
  const merged: WebLinkRect[] = [valid[0]];

  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i];
    const prev = merged[merged.length - 1];
    if (Math.abs(cur.top - prev.top) < threshold) {
      const left = Math.min(prev.left, cur.left);
      const top = Math.min(prev.top, cur.top);
      const right = Math.max(prev.right, cur.right);
      const bottom = Math.max(prev.bottom, cur.bottom);
      merged[merged.length - 1] = {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
      };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export function computeWebLinkButtonPosition(
  anchor: WebLinkRect,
  viewport: WebLinkRect,
  buttonSize: { width: number; height: number },
  gap = WEB_LINK_BTN_GAP_PX,
  edgePad = WEB_LINK_BTN_EDGE_PAD_PX,
): WebLinkButtonPosition {
  const topAbove = anchor.top - buttonSize.height - gap;
  const topBelow = anchor.bottom + gap;

  let top: number;
  let placement: "above" | "below";

  if (topAbove >= viewport.top) {
    top = topAbove;
    placement = "above";
  } else if (topBelow + buttonSize.height <= viewport.bottom) {
    top = topBelow;
    placement = "below";
  } else if (anchor.top - viewport.top >= viewport.bottom - anchor.bottom) {
    top = Math.max(viewport.top, topAbove);
    placement = "above";
  } else {
    top = Math.min(viewport.bottom - buttonSize.height, topBelow);
    placement = "below";
  }

  const visLeft = Math.max(viewport.left, anchor.left);
  let left: number;
  if (viewport.width >= buttonSize.width + edgePad * 2) {
    left = Math.max(
      viewport.left + edgePad,
      Math.min(visLeft, viewport.right - buttonSize.width - edgePad),
    );
  } else {
    left = Math.max(
      viewport.left,
      Math.min(visLeft, viewport.right - buttonSize.width),
    );
  }

  return {
    left: Math.round(left),
    top: Math.round(top),
    placement,
  };
}
