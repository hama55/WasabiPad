import type {
  ExcelSheetMeta,
  OfficeExcelSheetChunk,
  OfficeKind,
  OfficePreview,
  OfficeSearchOutcome,
  OfficeSearchQuery,
} from "../api";
import { charToU16 } from "../shared/text-offset";

export interface OfficePreviewPorts {
  readPreview: (
    path: string | null,
    archivePath: string | null,
    archiveEntry: string | null,
    effectiveExtension: string | null,
    cacheDirectory?: string | null,
  ) => Promise<OfficePreview>;
  readSheetRange: (
    sessionId: string,
    sheetIndex: number,
    rowStart: number,
    rowCount: number,
    colStart: number,
    colCount: number,
  ) => Promise<OfficeExcelSheetChunk>;
  readMedia: (sessionId: string, mediaId: string) => Promise<ArrayBuffer>;
  searchOffice?: (sessionId: string, query: OfficeSearchQuery) => Promise<OfficeSearchOutcome>;
  releaseSession: (sessionId: string) => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
  createObjectUrl?: (bytes: Uint8Array, mimeType: string) => string;
  revokeObjectUrl?: (url: string) => void;
}

export const EXCEL_PAGE_ROWS = 200;
export const EXCEL_PAGE_COLS = 100;
export const EXCEL_DEFAULT_COL_PX = 100;
export const EXCEL_MIN_COL_PX = 36;
export const EXCEL_MAX_COL_PX = 800;
export const EXCEL_AUTO_MIN_PX = 48;
export const EXCEL_AUTO_MAX_PX = 480;
export const PPT_BASE_STAGE_WIDTH = 960;

export interface ExcelNavigator {
  getActiveSheetIndex: () => number;
  ensureCellVisible: (sheetIndex: number, row: number, col: number) => Promise<boolean>;
}

export interface OfficeRenderHost {
  readonly summary: HTMLElement;
  readonly listeners: AbortController;
  readonly ports: OfficePreviewPorts;
  isDisposed: () => boolean;
  isStale: (generation: number) => boolean;
  getActiveSessionId: () => string | null;
  buildShell: (kind: OfficeKind, extraControls?: HTMLElement) => HTMLElement;
  appendWarnings: (container: HTMLElement, warnings: readonly string[]) => void;
  renderError: (message: string) => void;
  resetMediaLoads: () => void;
  queueMediaLoad: (
    img: HTMLImageElement,
    placeholder: HTMLElement,
    sessionId: string,
    mediaId: string,
    mimeType: string,
    generation: number,
  ) => void;
  reapplyHighlights: (scrollToActive?: boolean) => void;
  onExcelSheetChanged: () => void;
  setExcelNavigator: (navigator: ExcelNavigator | null) => void;
  setResizeObserver: (observer: ResizeObserver | null) => void;
}

export function isAllowedOfficeExternalUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}

export function excelColumnLabel(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function sheetVisibilitySuffix(visibility: ExcelSheetMeta["visibility"]): string {
  if (visibility === "hidden") return " (非表示)";
  if (visibility === "veryHidden") return " (非表示:詳細)";
  return "";
}

let cachedMeasureCtx: CanvasRenderingContext2D | null = null;

export function measureTextWidth(text: string): number {
  try {
    if (!cachedMeasureCtx) {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.font = "12px sans-serif";
        cachedMeasureCtx = ctx;
      }
    }
    if (cachedMeasureCtx) {
      return cachedMeasureCtx.measureText(text).width;
    }
  } catch {
    // jsdom fallback
  }
  return Array.from(text).length * 8;
}

export function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

export function unwrapSearchHighlights(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>("mark.office-search-hit").forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    mark.replaceWith(document.createTextNode(mark.textContent ?? ""));
    parent.normalize();
  });
  root.querySelectorAll(".office-excel-cell-hit, .office-excel-cell-hit-active").forEach((el) => {
    el.classList.remove("office-excel-cell-hit", "office-excel-cell-hit-active");
  });
}

function isIgnoredForSearch(node: Node, stopAt: HTMLElement): boolean {
  let cur = node.parentElement;
  while (cur && cur !== stopAt) {
    if (cur.dataset.officeIgnoreSearch === "true") return true;
    cur = cur.parentElement;
  }
  return false;
}

export function highlightCharRange(
  root: HTMLElement,
  charStart: number,
  charLen: number,
  active: boolean,
): HTMLElement | null {
  if (charLen <= 0) return null;
  const charEnd = charStart + charLen;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: { node: Text; startU16: number; endU16: number }[] = [];
  let cursor = 0;
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    if (!isIgnoredForSearch(textNode, root)) {
      const value = textNode.nodeValue ?? "";
      const nodeChars = Array.from(value).length;
      const nodeEnd = cursor + nodeChars;
      if (nodeEnd > charStart && cursor < charEnd) {
        const localStart = Math.max(0, charStart - cursor);
        const localEnd = Math.min(nodeChars, charEnd - cursor);
        segments.push({
          node: textNode,
          startU16: charToU16(value, localStart),
          endU16: charToU16(value, localEnd),
        });
      }
      cursor = nodeEnd;
      if (cursor >= charEnd) break;
    }
    current = walker.nextNode();
  }
  let firstMark: HTMLElement | null = null;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg.endU16 <= seg.startU16) continue;
    let targetNode = seg.node;
    if (seg.endU16 < targetNode.length) {
      targetNode.splitText(seg.endU16);
    }
    if (seg.startU16 > 0) {
      targetNode = targetNode.splitText(seg.startU16);
    }
    const mark = document.createElement("mark");
    mark.className = active ? "office-search-hit office-search-hit-active" : "office-search-hit";
    targetNode.parentNode?.insertBefore(mark, targetNode);
    mark.appendChild(targetNode);
    firstMark = mark;
  }
  return firstMark;
}
