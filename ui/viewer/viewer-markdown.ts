import type { Pos, ViewerSelection } from "../api";
import {
  INLINE_PREVIEW_MESSAGES,
  type HostToViewerMessage,
  type PreviewScrollMode,
} from "../shared/inline-preview-protocol";
import {
  isExternalMarkdownLink,
  isLocalMarkdownLinkCandidate,
  isSameDocumentMarkdownLink,
  markdownFragmentOf,
} from "../shared/viewer-assets";
import { scrollViewerCaret } from "./viewer-scroll";
import {
  MARKDOWN_SOURCE_OFFSET_END,
  MARKDOWN_SOURCE_OFFSET_START,
  markdownDisplayOffsetForSourceOffset,
  markdownSourceOffsetAtPosition,
  markdownSourceOffsetForDisplayOffset,
  markdownSourcePositionAtOffset,
} from "./viewer-markdown-source-map";
import type { ViewerSelectionWithCaret } from "./viewer-selection";

const IMG_ATTRIBUTES = ["src", "alt", "title", "width", "height"];
const ANCHOR_ATTRIBUTES = ["id", "name"];

type SafeAnchor = HTMLAnchorElement | HTMLSpanElement;

export function applyMarkdownHeadingUnderlinesToRoot(root: HTMLElement, enabled: boolean): boolean {
  root.classList.toggle("markdown-heading-underlines", enabled);
  return enabled;
}

export function applyMarkdownHeadingUnderlinesMessage(
  root: HTMLElement,
  current: boolean,
  message: HostToViewerMessage | unknown,
): boolean {
  if (!message || typeof message !== "object") return current;
  const candidate = message as { type?: unknown; settings?: { markdownHeadingUnderlines?: unknown } };
  if (candidate.type !== INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE) return current;
  const enabled = candidate.settings?.markdownHeadingUnderlines;
  if (typeof enabled !== "boolean" || enabled === current) return current;
  return applyMarkdownHeadingUnderlinesToRoot(root, enabled);
}

function isSafeAnchor(node: Node): node is SafeAnchor {
  return (node instanceof HTMLAnchorElement || node instanceof HTMLSpanElement)
    && node.children.length === 0;
}

export function renderRawHtml(raw: string, escape: (text: string) => string): string {
  // template の中身は不活性なので、この時点で画像取得もハンドラ実行も起きない
  const template = document.createElement("template");
  template.innerHTML = raw.trim();
  const nodes = [...template.content.childNodes];
  if (!nodes.length || nodes.some((node) => {
    if (node.nodeType === Node.TEXT_NODE) return !!node.textContent?.trim();
    return !(node instanceof HTMLImageElement || node instanceof HTMLBRElement || isSafeAnchor(node));
  })) return escape(raw);
  return nodes
    .filter((node): node is HTMLImageElement | HTMLBRElement | SafeAnchor =>
      node instanceof HTMLImageElement || node instanceof HTMLBRElement || isSafeAnchor(node),
    )
    .map((node) => {
      if (node instanceof HTMLBRElement) return "<br>";
      const allowed = isSafeAnchor(node) ? ANCHOR_ATTRIBUTES : IMG_ATTRIBUTES;
      for (const name of node.getAttributeNames()) {
        if (!allowed.includes(name.toLowerCase())) node.removeAttribute(name);
      }
      return node.outerHTML;
    })
    .join("\n");
}

export function markdownHeadingSlug(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/gu, "-");
}

export const MARKDOWN_CLOBBER_PREFIX = "user-content-";

export function scrollMarkdownFragment(article: HTMLElement, fragment: string): boolean {
  let target: HTMLElement | undefined = article;
  if (fragment) {
    const candidates = [...article.querySelectorAll<HTMLElement>("[id], [name]")];
    const prefixed = `${MARKDOWN_CLOBBER_PREFIX}${fragment}`;
    target = candidates.find((element) => element.id === prefixed || element.getAttribute("name") === prefixed)
      ?? candidates.find((element) => element.id === fragment || element.getAttribute("name") === fragment);
  }
  if (!target) return false;
  target.scrollIntoView?.({ block: "start", inline: "nearest" });
  return true;
}

export function markdownHighlightTargets(sourceElements: HTMLElement[]): HTMLElement[] {
  return sourceElements.filter((element) => !element.querySelector("[data-source-start]"));
}

export function markdownBlockSelected(selection: ViewerSelection | null, start: number, end: number): boolean {
  if (!selection) return false;
  const { start: selectionStart, end: selectionEnd } = selection;
  const lastSelectedLine = selectionStart.line === selectionEnd.line && selectionStart.col === selectionEnd.col
    ? selectionEnd.line
    : selectionEnd.line - Number(selectionEnd.col === 0);
  return start <= lastSelectedLine && end > selectionStart.line;
}

export interface MarkdownCaretTarget {
  kind: "text" | "br" | "img" | "math" | "block" | "empty-article";
  element: HTMLElement;
  textNode: Text | null;
  displayOffset: number;
  sourceOffset: number;
  onSyntax: boolean;
}

export function isAtomicMarkdownElement(element: Element): boolean {
  return element.tagName === "IMG" || element.hasAttribute("data-math-latex");
}

export interface MarkdownOverlayCaretRect {
  x: number;
  y: number;
  height: number;
  onSyntax: boolean;
  anchorElement: HTMLElement;
}

function firstTextNode(element: HTMLElement): Text | null {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const node = walker.nextNode();
  return node instanceof Text ? node : null;
}

function lineBoundsOfSource(source: string, line: number): { start: number; end: number } {
  const start = markdownSourceOffsetAtPosition(source, { line, col: 0 });
  const nextLineStart = markdownSourceOffsetAtPosition(source, { line: line + 1, col: 0 });
  let end = nextLineStart;
  if (end > start && source[end - 1] === "\n") end--;
  if (end > start && source[end - 1] === "\r") end--;
  return { start, end: Math.max(start, end) };
}

function caretPositionOf(selection: ViewerSelectionWithCaret | null): Pos | null {
  if (!selection) return null;
  return selection.caret ?? selection.end;
}

export function resolveMarkdownCaretTarget(
  article: HTMLElement,
  sourceText: string,
  selection: ViewerSelectionWithCaret | null,
): MarkdownCaretTarget | null {
  const caret = caretPositionOf(selection);
  if (!caret) return null;
  const sourceOffset = markdownSourceOffsetAtPosition(sourceText, caret);
  const lineBounds = lineBoundsOfSource(sourceText, caret.line);

  const mappedElements = [...article.querySelectorAll<HTMLElement>(
    `[${MARKDOWN_SOURCE_OFFSET_START}][${MARKDOWN_SOURCE_OFFSET_END}]`,
  )].filter((element) => {
    const start = Number(element.getAttribute(MARKDOWN_SOURCE_OFFSET_START));
    const end = Number(element.getAttribute(MARKDOWN_SOURCE_OFFSET_END));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return false;
    if (element.tagName === "BR" || isAtomicMarkdownElement(element)) return true;
    return firstTextNode(element) !== null;
  });

  type Candidate = {
    element: HTMLElement;
    kind: "text" | "br" | "img" | "math";
    start: number;
    end: number;
    textNode: Text | null;
    displayLength: number;
    distance: number;
    sameLine: boolean;
    inside: boolean;
  };

  let best: Candidate | null = null;
  for (const element of mappedElements) {
    const start = Number(element.getAttribute(MARKDOWN_SOURCE_OFFSET_START));
    const end = Number(element.getAttribute(MARKDOWN_SOURCE_OFFSET_END));
    const kind: "text" | "br" | "img" | "math" = element.tagName === "BR"
      ? "br"
      : element.hasAttribute("data-math-latex")
        ? "math"
        : element.tagName === "IMG"
          ? "img"
          : "text";
    const textNode = kind === "text" ? firstTextNode(element) : null;
    const displayLength = textNode?.length ?? 0;
    const distance = sourceOffset < start ? start - sourceOffset : sourceOffset > end ? sourceOffset - end : 0;
    const sameLine = start <= lineBounds.end && end >= lineBounds.start;
    const inside = sourceOffset >= start && sourceOffset <= end;
    const candidate: Candidate = { element, kind, start, end, textNode, displayLength, distance, sameLine, inside };
    if (!best) {
      best = candidate;
      continue;
    }
    if (candidate.inside !== best.inside) {
      if (candidate.inside) best = candidate;
      continue;
    }
    if (candidate.sameLine !== best.sameLine) {
      if (candidate.sameLine) best = candidate;
      continue;
    }
    if (candidate.distance < best.distance) {
      best = candidate;
      continue;
    }
    if (candidate.distance === best.distance && candidate.kind === "text" && best.kind !== "text") {
      best = candidate;
    }
  }

  const blockElements = [...article.querySelectorAll<HTMLElement>("[data-source-start][data-source-end]")];
  const containingBlock = blockElements
    .filter((element) => {
      const start = Number(element.dataset.sourceStart);
      const end = Number(element.dataset.sourceEnd);
      return Number.isFinite(start) && Number.isFinite(end) && start <= caret.line && caret.line < end;
    })
    .at(-1);

  if (best) {
    if (containingBlock && !best.sameLine && !containingBlock.contains(best.element)) {
      return {
        kind: "block",
        element: containingBlock,
        textNode: null,
        displayOffset: 0,
        sourceOffset,
        onSyntax: true,
      };
    }
    const displayOffset = best.kind === "text"
      ? markdownDisplayOffsetForSourceOffset(best.start, best.end, best.displayLength, sourceOffset)
      : sourceOffset <= best.start
        ? 0
        : 1;
    const nonLinearInterior = best.kind === "text"
      && best.end - best.start !== best.displayLength
      && sourceOffset > best.start
      && sourceOffset < best.end;
    const onSyntax = !best.inside || nonLinearInterior || (best.kind !== "text" && sourceOffset > best.start && sourceOffset < best.end);
    return {
      kind: best.kind,
      element: best.element,
      textNode: best.textNode,
      displayOffset,
      sourceOffset,
      onSyntax,
    };
  }

  if (containingBlock) {
    return {
      kind: "block",
      element: containingBlock,
      textNode: null,
      displayOffset: 0,
      sourceOffset,
      onSyntax: true,
    };
  }

  return {
    kind: "empty-article",
    element: article,
    textNode: null,
    displayOffset: 0,
    sourceOffset,
    onSyntax: sourceText.length > 0,
  };
}

function firstUsableRect(rects: DOMRectList | readonly DOMRect[], fallback: DOMRect | null): DOMRect | null {
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i];
    if (rect.height > 0 || rect.width > 0) return rect;
  }
  return fallback && (fallback.height > 0 || fallback.width > 0) ? fallback : null;
}

function rangeBoundingRect(range: Range): DOMRect | null {
  return typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
}

function computedLineHeight(element: HTMLElement): number {
  const style = window.getComputedStyle(element);
  const parsed = Number.parseFloat(style.lineHeight);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  const fontSize = Number.parseFloat(style.fontSize);
  return Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.5 : 20;
}

export function measureMarkdownCaretRect(
  article: HTMLElement,
  content: HTMLElement,
  sourceText: string,
  selection: ViewerSelectionWithCaret | null,
): MarkdownOverlayCaretRect | null {
  const target = resolveMarkdownCaretTarget(article, sourceText, selection);
  if (!target) return null;
  const contentRect = content.getBoundingClientRect();
  const toContentCoord = (left: number, top: number, height: number): MarkdownOverlayCaretRect => ({
    x: Math.max(0, left - contentRect.left - content.clientLeft + content.scrollLeft),
    y: Math.max(0, top - contentRect.top - content.clientTop + content.scrollTop),
    height: Math.max(12, height),
    onSyntax: target.onSyntax,
    anchorElement: target.element,
  });

  if (target.kind === "text" && target.textNode) {
    const safeOffset = Math.max(0, Math.min(target.textNode.length, target.displayOffset));
    const range = document.createRange();
    range.setStart(target.textNode, safeOffset);
    range.collapse(true);
    const rect = firstUsableRect(range.getClientRects?.() ?? [], rangeBoundingRect(range));
    if (rect) return toContentCoord(rect.left, rect.top, rect.height || computedLineHeight(target.element));
    const spanRect = target.element.getBoundingClientRect();
    const x = safeOffset === 0 ? spanRect.left : spanRect.right;
    return toContentCoord(x, spanRect.top, spanRect.height || computedLineHeight(target.element));
  }

  if (target.kind === "img" || target.kind === "math") {
    const boxTarget = target.kind === "math"
      ? (target.element.querySelector<HTMLElement>(".katex") ?? target.element)
      : target.element;
    const rect = boxTarget.getBoundingClientRect();
    const x = target.displayOffset === 0 ? rect.left : rect.right;
    return toContentCoord(x, rect.top, rect.height || computedLineHeight(target.element));
  }

  if (target.kind === "br") {
    const range = document.createRange();
    range.setStartBefore(target.element);
    range.collapse(true);
    const rect = firstUsableRect(range.getClientRects?.() ?? [], rangeBoundingRect(range));
    const lineHeight = computedLineHeight(target.element.parentElement ?? article);
    if (rect) {
      const top = target.displayOffset > 0 ? rect.bottom : rect.top;
      const parentRect = (target.element.parentElement ?? article).getBoundingClientRect();
      const left = target.displayOffset > 0 ? parentRect.left : rect.left;
      return toContentCoord(left, top, rect.height || lineHeight);
    }
  }

  const elemRect = target.element.getBoundingClientRect();
  const style = window.getComputedStyle(target.element);
  const padLeft = Number.parseFloat(style.paddingLeft) || 0;
  const padTop = Number.parseFloat(style.paddingTop) || 0;
  const checkbox = target.element.tagName === "LI"
    ? target.element.querySelector<HTMLInputElement>(":scope > input.viewer-markdown-task, :scope > p > input.viewer-markdown-task")
    : null;
  const left = checkbox ? checkbox.getBoundingClientRect().right + 6 : elemRect.left + padLeft;
  return toContentCoord(left, elemRect.top + padTop, computedLineHeight(target.element));
}

export function renderMarkdownOverlay(
  article: HTMLElement,
  overlay: HTMLElement,
  content: HTMLElement,
  sourceText: string,
  selection: ViewerSelectionWithCaret | null,
  focused: boolean,
): MarkdownOverlayCaretRect | null {
  overlay.replaceChildren();
  if (!selection) return null;

  const contentRect = content.getBoundingClientRect();
  const startOffset = markdownSourceOffsetAtPosition(sourceText, selection.start);
  const endOffset = markdownSourceOffsetAtPosition(sourceText, selection.end);
  const hasSelection = startOffset !== endOffset;
  if (hasSelection) {
    const selStart = Math.min(startOffset, endOffset);
    const selEnd = Math.max(startOffset, endOffset);
    const mapped = article.querySelectorAll<HTMLElement>(
      `[${MARKDOWN_SOURCE_OFFSET_START}][${MARKDOWN_SOURCE_OFFSET_END}]`,
    );
    const fragment = document.createDocumentFragment();
    for (const element of mapped) {
      const spanStart = Number(element.getAttribute(MARKDOWN_SOURCE_OFFSET_START));
      const spanEnd = Number(element.getAttribute(MARKDOWN_SOURCE_OFFSET_END));
      if (!Number.isFinite(spanStart) || !Number.isFinite(spanEnd) || spanEnd <= selStart || spanStart >= selEnd) {
        continue;
      }
      if (isAtomicMarkdownElement(element)) {
        const boxTarget = element.hasAttribute("data-math-latex")
          ? (element.querySelector<HTMLElement>(".katex") ?? element)
          : element;
        const rect = boxTarget.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const box = document.createElement("div");
          box.className = "viewer-markdown-selection-rect";
          box.style.left = `${rect.left - contentRect.left - content.clientLeft + content.scrollLeft}px`;
          box.style.top = `${rect.top - contentRect.top - content.clientTop + content.scrollTop}px`;
          box.style.width = `${rect.width}px`;
          box.style.height = `${rect.height}px`;
          fragment.append(box);
        }
        continue;
      }
      const textNode = firstTextNode(element);
      if (!textNode || !textNode.length) continue;
      const localStart = markdownDisplayOffsetForSourceOffset(spanStart, spanEnd, textNode.length, Math.max(selStart, spanStart));
      const localEnd = markdownDisplayOffsetForSourceOffset(spanStart, spanEnd, textNode.length, Math.min(selEnd, spanEnd));
      if (localEnd <= localStart) continue;
      const range = document.createRange();
      range.setStart(textNode, localStart);
      range.setEnd(textNode, localEnd);
      const rects = range.getClientRects?.();
      const fallbackRect = rangeBoundingRect(range);
      const list = rects && rects.length ? [...rects] : (fallbackRect ? [fallbackRect] : []);
      for (const rect of list) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        const box = document.createElement("div");
        box.className = "viewer-markdown-selection-rect";
        box.style.left = `${rect.left - contentRect.left - content.clientLeft + content.scrollLeft}px`;
        box.style.top = `${rect.top - contentRect.top - content.clientTop + content.scrollTop}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
        fragment.append(box);
      }
    }
    overlay.append(fragment);
  }

  const caretRect = measureMarkdownCaretRect(article, content, sourceText, selection);
  if (!caretRect) return null;
  const caretEl = document.createElement("div");
  caretEl.className = "viewer-markdown-caret-overlay on";
  if (!focused) caretEl.classList.add("is-inactive");
  if (caretRect.onSyntax) {
    caretEl.classList.add("is-syntax");
    caretEl.dataset.syntaxCaret = "true";
  }
  caretEl.style.left = `${caretRect.x}px`;
  caretEl.style.top = `${caretRect.y}px`;
  caretEl.style.height = `${caretRect.height}px`;
  overlay.append(caretEl);
  return caretRect;
}

export function markdownPositionFromPoint(
  article: HTMLElement,
  sourceText: string,
  clientX: number,
  clientY: number,
): Pos | null {
  const hitElement = typeof document.elementFromPoint === "function"
    ? document.elementFromPoint(clientX, clientY)
    : null;
  const hitAtomic = hitElement?.closest<HTMLElement>(
    `img[${MARKDOWN_SOURCE_OFFSET_START}][${MARKDOWN_SOURCE_OFFSET_END}], [data-math-latex][${MARKDOWN_SOURCE_OFFSET_START}][${MARKDOWN_SOURCE_OFFSET_END}]`,
  );
  if (hitAtomic && article.contains(hitAtomic)) {
    const start = Number(hitAtomic.getAttribute(MARKDOWN_SOURCE_OFFSET_START));
    const end = Number(hitAtomic.getAttribute(MARKDOWN_SOURCE_OFFSET_END));
    if (Number.isFinite(start) && Number.isFinite(end)) {
      const boxTarget = hitAtomic.hasAttribute("data-math-latex")
        ? (hitAtomic.querySelector<HTMLElement>(".katex") ?? hitAtomic)
        : hitAtomic;
      const rect = boxTarget.getBoundingClientRect();
      const offset = clientX < rect.left + rect.width / 2 ? start : end;
      return markdownSourcePositionAtOffset(sourceText, offset);
    }
  }

  const mapped = [...article.querySelectorAll<HTMLElement>(
    `[${MARKDOWN_SOURCE_OFFSET_START}][${MARKDOWN_SOURCE_OFFSET_END}]`,
  )];
  let bestSpan: { element: HTMLElement; start: number; end: number; textNode: Text | null; dy: number; dx: number } | null = null;
  for (const element of mapped) {
    const start = Number(element.getAttribute(MARKDOWN_SOURCE_OFFSET_START));
    const end = Number(element.getAttribute(MARKDOWN_SOURCE_OFFSET_END));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const atomic = isAtomicMarkdownElement(element);
    const textNode = atomic || element.tagName === "BR" ? null : firstTextNode(element);
    if (!atomic && !textNode) continue;
    const rect = element.getBoundingClientRect();
    if (rect.height === 0 && rect.width === 0) continue;
    const dy = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    const dx = clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
    if (!bestSpan || dy < bestSpan.dy || (dy === bestSpan.dy && dx < bestSpan.dx)) {
      bestSpan = { element, start, end, textNode, dy, dx };
    }
  }
  if (!bestSpan) {
    return { line: 0, col: 0 };
  }
  if (isAtomicMarkdownElement(bestSpan.element) || !bestSpan.textNode) {
    const boxTarget = bestSpan.element.hasAttribute("data-math-latex")
      ? (bestSpan.element.querySelector<HTMLElement>(".katex") ?? bestSpan.element)
      : bestSpan.element;
    const rect = boxTarget.getBoundingClientRect();
    const offset = clientX < rect.left + rect.width / 2 ? bestSpan.start : bestSpan.end;
    return markdownSourcePositionAtOffset(sourceText, offset);
  }
  const textNode = bestSpan.textNode;
  const len = textNode.length;
  const bestOffset = findNearestTextOffset(textNode, clientX, clientY);
  const sourceOffset = markdownSourceOffsetForDisplayOffset(bestSpan.start, bestSpan.end, len, bestOffset);
  return markdownSourcePositionAtOffset(sourceText, sourceOffset);
}

function caretOffsetFromDocumentPoint(textNode: Text, clientX: number, clientY: number): number | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node | null; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos && pos.offsetNode === textNode) return Math.max(0, Math.min(textNode.length, pos.offset));
  }
  if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range && range.startContainer === textNode) return Math.max(0, Math.min(textNode.length, range.startOffset));
  }
  return null;
}

function findNearestTextOffset(textNode: Text, clientX: number, clientY: number): number {
  const nativeOffset = caretOffsetFromDocumentPoint(textNode, clientX, clientY);
  if (nativeOffset !== null) return nativeOffset;

  const len = textNode.length;
  if (len === 0) return 0;
  const range = document.createRange();
  const rectAt = (offset: number): DOMRect | null => {
    range.setStart(textNode, offset);
    range.collapse(true);
    return firstUsableRect(range.getClientRects?.() ?? [], rangeBoundingRect(range));
  };
  const distOf = (rect: DOMRect): number => {
    const dy = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    const dx = Math.abs(clientX - rect.left);
    return dy * 1000 + dx;
  };

  let lo = 0;
  let hi = len;
  let bestOffset = 0;
  let bestDist = Infinity;
  const consider = (offset: number, rect: DOMRect | null) => {
    if (!rect) return;
    const dist = distOf(rect);
    if (dist < bestDist) {
      bestDist = dist;
      bestOffset = offset;
    }
  };

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = rectAt(mid);
    if (!rect) break;
    consider(mid, rect);
    if (clientY < rect.top || (clientY <= rect.bottom && clientX < rect.left)) {
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  for (const candidate of [lo - 1, lo, hi, hi + 1]) {
    if (candidate >= 0 && candidate <= len) {
      consider(candidate, rectAt(candidate));
    }
  }
  return bestOffset;
}

export function scrollMarkdownOverlayCaret(
  content: HTMLElement,
  caretRect: MarkdownOverlayCaretRect | null,
  scrollMode: PreviewScrollMode = "nearest",
) {
  if (!caretRect || scrollMode === "none") return;
  const viewHeight = content.clientHeight;
  const viewWidth = content.clientWidth;
  if (viewHeight <= 0) {
    caretRect.anchorElement.scrollIntoView?.({
      block: scrollMode === "center" ? "center" : "nearest",
      inline: "nearest",
    });
    return;
  }
  const margin = 16;
  if (scrollMode === "center") {
    content.scrollTop = Math.max(0, caretRect.y + caretRect.height / 2 - viewHeight / 2);
  } else {
    if (caretRect.y < content.scrollTop) {
      content.scrollTop = Math.max(0, caretRect.y - margin);
    } else if (caretRect.y + caretRect.height > content.scrollTop + viewHeight) {
      content.scrollTop = Math.max(0, caretRect.y + caretRect.height - viewHeight + margin);
    }
  }
  if (viewWidth > 0) {
    if (caretRect.x < content.scrollLeft) {
      content.scrollLeft = Math.max(0, caretRect.x - margin);
    } else if (caretRect.x > content.scrollLeft + viewWidth) {
      content.scrollLeft = Math.max(0, caretRect.x - viewWidth + margin);
    }
  }
}

export function scrollMarkdownCaret(
  sourceElements: HTMLElement[],
  selection: ViewerSelection | null,
  scrollMode: PreviewScrollMode = "nearest",
) {
  if (scrollMode === "none") return;
  scrollViewerCaret(sourceElements, selection, (element) => ({
    start: Number(element.dataset.sourceStart),
    end: Number(element.dataset.sourceEnd),
  }), scrollMode === "center" ? "center" : "nearest");
}

export interface MarkdownLinkClickContext {
  content: HTMLElement;
  currentSourcePath: string | null;
  currentArchivePath: string | null;
  isInlineViewer: boolean;
  onOpenExternal: (href: string) => void;
  onPostInlineLink: (href: string) => void;
}

export function handleMarkdownLinkClick(event: MouseEvent, context: MarkdownLinkClickContext) {
  const target = event.target instanceof Element ? event.target : null;
  const link = target?.closest<HTMLAnchorElement>("a");
  const href = link?.getAttribute("href");
  if (href === null || href === undefined) return;
  event.preventDefault();
  if (!href) return;
  const fragment = markdownFragmentOf(href);
  if (fragment !== null && isSameDocumentMarkdownLink(context.currentSourcePath, href)) {
    if (context.isInlineViewer && !event.ctrlKey && !event.metaKey) return;
    const article = context.content.querySelector<HTMLElement>("article");
    if (article) scrollMarkdownFragment(article, fragment);
    return;
  }
  if (!event.ctrlKey && !event.metaKey) return;
  const external = isExternalMarkdownLink(href);
  if (!context.isInlineViewer) {
    if (!external) return;
    context.onOpenExternal(href);
    return;
  }
  if (context.currentArchivePath && !external) return;
  if (!external && !isLocalMarkdownLinkCandidate(href)) return;
  context.onPostInlineLink(href);
}
