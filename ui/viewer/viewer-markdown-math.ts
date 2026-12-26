import katex from "katex";
import { remark } from "remark";
import remarkGfm from "remark-gfm";

export interface MarkdownMathSpan {
  start: number;
  end: number;
  latex: string;
  displayMode: boolean;
}

export interface ProtectedRange {
  start: number;
  end: number;
}

export interface LeafBlock {
  start: number;
  end: number;
  inBlockquote: boolean;
  protectedRanges: ProtectedRange[];
}

export interface MarkdownMathExtractOptions {
  mathEnabled: boolean;
}

type MdastNode = {
  type: string;
  url?: string;
  position?: {
    start: { offset?: number };
    end: { offset?: number };
  };
  children?: MdastNode[];
};

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\u00a0";
}

function countPrecedingBackslashes(text: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) count += 1;
  return count;
}

function isEscaped(text: string, index: number): boolean {
  return countPrecedingBackslashes(text, index) % 2 === 1;
}

function stripBlockquotePrefix(raw: string, inBlockquote: boolean): string {
  if (!inBlockquote) return raw;
  return raw.replace(/(^|\r?\n)[ \t]*>[ \t]?/g, "$1");
}

function mergeRanges(ranges: ProtectedRange[]): ProtectedRange[] {
  if (ranges.length <= 1) return ranges.slice();
  const sorted = ranges.slice().sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ProtectedRange[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.start <= prev.end) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function subtractProtectedRanges(
  blockStart: number,
  blockEnd: number,
  protectedRanges: ProtectedRange[],
): ProtectedRange[] {
  const merged = mergeRanges(
    protectedRanges
      .map((r) => ({ start: Math.max(blockStart, r.start), end: Math.min(blockEnd, r.end) }))
      .filter((r) => r.end > r.start),
  );
  const result: ProtectedRange[] = [];
  let cursor = blockStart;
  for (const range of merged) {
    if (range.start > cursor) result.push({ start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < blockEnd) result.push({ start: cursor, end: blockEnd });
  return result;
}

export function collectMarkdownMathTargets(source: string): LeafBlock[] {
  const tree = remark().use(remarkGfm, { singleTilde: false }).parse(source) as unknown as MdastNode;
  const blocks: LeafBlock[] = [];

  const collectProtectedInLeaf = (node: MdastNode, out: ProtectedRange[]) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === "inlineCode" || node.type === "html" || node.type === "image" || node.type === "imageReference") {
      if (start !== undefined && end !== undefined && end > start) out.push({ start, end });
      return;
    }
    if (node.type === "link" && start !== undefined && end !== undefined && end > start) {
      const raw = source.slice(start, end);
      if (/^(?:https?:\/\/|mailto:|www\.)/i.test(raw) || raw.startsWith("<")) {
        out.push({ start, end });
        return;
      }
      // Protect the URL destination part `](...)` while allowing math inside link text.
      const lastChild = node.children?.[node.children.length - 1];
      const labelEnd = lastChild?.position?.end.offset;
      if (labelEnd !== undefined && labelEnd < end) {
        out.push({ start: labelEnd, end });
      }
    }
    for (const child of node.children ?? []) {
      collectProtectedInLeaf(child, out);
    }
  };

  const walk = (node: MdastNode, inBlockquote: boolean) => {
    if (node.type === "code" || node.type === "html" || node.type === "definition") return;
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined && end > start) {
        const protectedRanges: ProtectedRange[] = [];
        collectProtectedInLeaf(node, protectedRanges);
        blocks.push({
          start,
          end,
          inBlockquote,
          protectedRanges: mergeRanges(protectedRanges),
        });
      }
      return;
    }
    const nextBq = inBlockquote || node.type === "blockquote";
    for (const child of node.children ?? []) {
      walk(child, nextBq);
    }
  };

  walk(tree, false);
  return blocks;
}

function findUnescapedDelimiter(
  source: string,
  from: number,
  end: number,
  delimiter: string,
  allowNewline: boolean,
): number {
  let i = from;
  while (i + delimiter.length <= end) {
    const ch = source[i];
    if (!allowNewline && (ch === "\n" || ch === "\r")) return -1;
    if (source.startsWith(delimiter, i) && !isEscaped(source, i)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function hasUnbalancedClosingBracket(text: string): boolean {
  let paren = 0;
  let brace = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") {
      paren -= 1;
      if (paren < 0) return true;
    } else if (ch === "{") brace += 1;
    else if (ch === "}") {
      brace -= 1;
      if (brace < 0) return true;
    }
  }
  return brace !== 0;
}

function extractStandardMathInSegment(
  source: string,
  segStart: number,
  segEnd: number,
  inBlockquote: boolean,
): MarkdownMathSpan[] {
  const spans: MarkdownMathSpan[] = [];
  let i = segStart;

  while (i < segEnd) {
    if (source.startsWith("$$", i) && !isEscaped(source, i)) {
      const close = findUnescapedDelimiter(source, i + 2, segEnd, "$$", true);
      if (close > i + 2) {
        const rawInner = stripBlockquotePrefix(source.slice(i + 2, close), inBlockquote).trim();
        if (rawInner.length > 0) {
          spans.push({
            start: i,
            end: close + 2,
            latex: rawInner,
            displayMode: true,
          });
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (source.startsWith("\\[", i) && !isEscaped(source, i)) {
      const close = findUnescapedDelimiter(source, i + 2, segEnd, "\\]", true);
      if (close > i + 2) {
        const rawInner = stripBlockquotePrefix(source.slice(i + 2, close), inBlockquote).trim();
        if (rawInner.length > 0) {
          spans.push({
            start: i,
            end: close + 2,
            latex: rawInner,
            displayMode: true,
          });
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (source.startsWith("\\(", i) && !isEscaped(source, i)) {
      const close = findUnescapedDelimiter(source, i + 2, segEnd, "\\)", true);
      if (close > i + 2) {
        const rawInner = stripBlockquotePrefix(source.slice(i + 2, close), inBlockquote).trim();
        if (rawInner.length > 0) {
          spans.push({
            start: i,
            end: close + 2,
            latex: rawInner,
            displayMode: false,
          });
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (source[i] === "$" && !isEscaped(source, i)) {
      const prevChar = i > segStart ? source[i - 1] : undefined;
      const nextChar = i + 1 < segEnd ? source[i + 1] : undefined;
      if (nextChar !== "$" && !isAsciiDigit(prevChar) && !isWhitespace(nextChar)) {
        const close = findUnescapedDelimiter(source, i + 1, segEnd, "$", false);
        if (close !== -1 && !(close + 1 < segEnd && source[close + 1] === "$")) {
          const beforeClose = source[close - 1];
          const afterClose = close + 1 < segEnd ? source[close + 1] : undefined;
          if (!isWhitespace(beforeClose) && !isAsciiDigit(afterClose)) {
            const rawInner = source.slice(i + 1, close).trim();
            if (rawInner.length > 0 && !hasUnbalancedClosingBracket(rawInner)) {
              spans.push({
                start: i,
                end: close + 1,
                latex: rawInner,
                displayMode: false,
              });
              i = close + 1;
              continue;
            }
          }
        }
      }
    }

    i += 1;
  }

  return spans;
}

export function extractMarkdownMathSpans(
  source: string,
  leafBlocks: readonly LeafBlock[],
  options: MarkdownMathExtractOptions,
): MarkdownMathSpan[] {
  if (!options.mathEnabled) return [];

  const spans: MarkdownMathSpan[] = [];
  for (const block of leafBlocks) {
    const unprotected = subtractProtectedRanges(block.start, block.end, block.protectedRanges);
    for (const seg of unprotected) {
      spans.push(...extractStandardMathInSegment(source, seg.start, seg.end, block.inBlockquote));
    }
  }

  return spans.sort((a, b) => a.start - b.start);
}

export function extractMarkdownMathFromSource(
  source: string,
  options: MarkdownMathExtractOptions,
): MarkdownMathSpan[] {
  if (!options.mathEnabled) return [];
  const leafBlocks = collectMarkdownMathTargets(source);
  return extractMarkdownMathSpans(source, leafBlocks, options);
}

export function buildMaskedMarkdownSource(source: string, spans: readonly MarkdownMathSpan[]): string {
  if (spans.length === 0) return source;
  const chars = source.split("");
  for (const span of spans) {
    let atLineStart = span.start === 0 || source[span.start - 1] === "\n" || source[span.start - 1] === "\r";
    for (let i = span.start; i < span.end; i += 1) {
      const ch = chars[i];
      if (ch === "\r" || ch === "\n") {
        atLineStart = true;
        continue;
      }
      // Preserve blockquote line-leading `> ` markers so remark keeps the blockquote intact.
      if (atLineStart && (ch === ">" || ch === " " || ch === "\t")) {
        if (ch === ">") atLineStart = false;
        continue;
      }
      atLineStart = false;
      chars[i] = "\u00a7";
    }
  }
  return chars.join("");
}

export function renderMarkdownMathElements(container: ParentNode): void {
  const elements = container.querySelectorAll<HTMLElement>("[data-math-latex]");
  for (const element of elements) {
    const latex = element.getAttribute("data-math-latex") ?? "";
    const displayMode = element.getAttribute("data-math-display") === "block";
    element.classList.add(
      "viewer-markdown-math",
      displayMode ? "viewer-markdown-math-display" : "viewer-markdown-math-inline",
    );
    try {
      katex.render(latex, element, {
        displayMode,
        throwOnError: false,
        trust: false,
        output: "html",
        strict: "ignore",
        maxSize: 20,
      });
    } catch {
      element.classList.add("viewer-markdown-math-error");
      element.textContent = latex;
    }
  }
}
