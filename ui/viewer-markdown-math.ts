import katex from "katex";
import { remark } from "remark";
import remarkGfm from "remark-gfm";

export interface MarkdownMathSpan {
  start: number;
  end: number;
  latex: string;
  displayMode: boolean;
  source: "standard" | "ai-recovery";
}

export interface ProtectedRange {
  start: number;
  end: number;
}

export interface LeafBlock {
  start: number;
  end: number;
  isParagraph: boolean;
  inBlockquote: boolean;
  protectedRanges: ProtectedRange[];
}

export interface MarkdownMathExtractOptions {
  mathEnabled: boolean;
  aiCopyRecoveryEnabled: boolean;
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

const LATEX_SYMBOL_MAP: Record<string, readonly string[]> = {
  // Greek lowercase
  alpha: ["α"],
  beta: ["β"],
  gamma: ["γ"],
  delta: ["δ"],
  epsilon: ["ϵ", "ε"],
  varepsilon: ["ε", "ϵ"],
  zeta: ["ζ"],
  eta: ["η"],
  theta: ["θ"],
  vartheta: ["ϑ", "θ"],
  iota: ["ι"],
  kappa: ["κ"],
  lambda: ["λ"],
  mu: ["μ"],
  nu: ["ν"],
  xi: ["ξ"],
  pi: ["π"],
  varpi: ["ϖ", "π"],
  rho: ["ρ"],
  varrho: ["ϱ", "ρ"],
  sigma: ["σ"],
  varsigma: ["ς", "σ"],
  tau: ["τ"],
  upsilon: ["υ"],
  phi: ["ϕ", "φ"],
  varphi: ["φ", "ϕ"],
  chi: ["χ"],
  psi: ["ψ"],
  omega: ["ω"],
  // Greek uppercase
  Gamma: ["Γ"],
  Delta: ["Δ"],
  Theta: ["Θ"],
  Lambda: ["Λ"],
  Xi: ["Ξ"],
  Pi: ["Π"],
  Sigma: ["Σ"],
  Upsilon: ["Υ"],
  Phi: ["Φ"],
  Psi: ["Ψ"],
  Omega: ["Ω"],
  // Dots & operators & relations
  cdots: ["⋯", "...", "…"],
  ldots: ["…", "..."],
  dots: ["…", "⋯", "..."],
  vdots: ["⋮"],
  ddots: ["⋱"],
  times: ["×"],
  cdot: ["⋅", "·"],
  div: ["÷"],
  pm: ["±"],
  mp: ["∓"],
  le: ["≤"],
  leq: ["≤"],
  ge: ["≥"],
  geq: ["≥"],
  ne: ["≠"],
  neq: ["≠"],
  approx: ["≈"],
  equiv: ["≡"],
  sim: ["∼", "~"],
  simeq: ["≃"],
  cong: ["≅"],
  propto: ["∝"],
  to: ["→"],
  rightarrow: ["→"],
  leftarrow: ["←"],
  leftrightarrow: ["↔"],
  Rightarrow: ["⇒"],
  Leftarrow: ["⇐"],
  Leftrightarrow: ["⇔"],
  mapsto: ["↦"],
  infty: ["∞"],
  int: ["∫"],
  iint: ["∬"],
  iiint: ["∭"],
  oint: ["∮"],
  sum: ["∑"],
  prod: ["∏"],
  partial: ["∂"],
  nabla: ["∇"],
  in: ["∈"],
  notin: ["∉"],
  subset: ["⊂"],
  subseteq: ["⊆"],
  supset: ["⊃"],
  supseteq: ["⊇"],
  cup: ["∪"],
  cap: ["∩"],
  emptyset: ["∅"],
  varnothing: ["∅"],
  forall: ["∀"],
  exists: ["∃"],
  neg: ["¬"],
  land: ["∧"],
  lor: ["∨"],
  angle: ["∠"],
  perp: ["⊥"],
  parallel: ["∥"],
  circ: ["∘"],
  deg: ["°"],
  hbar: ["ℏ"],
  ell: ["ℓ"],
  Re: ["ℜ", "Re"],
  Im: ["ℑ", "Im"],
  // Standard functions
  sin: ["sin"],
  cos: ["cos"],
  tan: ["tan"],
  cot: ["cot"],
  sec: ["sec"],
  csc: ["csc"],
  arcsin: ["arcsin"],
  arccos: ["arccos"],
  arctan: ["arctan"],
  sinh: ["sinh"],
  cosh: ["cosh"],
  tanh: ["tanh"],
  log: ["log"],
  ln: ["ln"],
  exp: ["exp"],
  lim: ["lim"],
  sup: ["sup"],
  inf: ["inf"],
  max: ["max"],
  min: ["min"],
  det: ["det"],
  dim: ["dim"],
  ker: ["ker"],
  arg: ["arg"],
  gcd: ["gcd"],
  mod: ["mod"],
  // Spacing commands (consume nothing in visual)
  quad: [""],
  qquad: [""],
  enspace: [""],
  thinspace: [""],
  medspace: [""],
  thickspace: [""],
  negthinspace: [""],
  nonumber: [""],
  notag: [""],
  limits: [""],
  nolimits: [""],
  displaystyle: [""],
  textstyle: [""],
  scriptstyle: [""],
};

const FRAC_COMMANDS = new Set(["frac", "dfrac", "tfrac", "cfrac", "binom", "dbinom", "tbinom"]);
const UNARY_WRAPPER_COMMANDS = new Set([
  "mathcal",
  "mathbb",
  "mathbf",
  "mathrm",
  "mathit",
  "mathsf",
  "mathtt",
  "mathfrak",
  "mathscr",
  "boldsymbol",
  "bm",
  "text",
  "textbf",
  "textit",
  "textrm",
  "operatorname",
  "hat",
  "widehat",
  "bar",
  "tilde",
  "widetilde",
  "vec",
  "dot",
  "ddot",
  "overline",
  "underline",
  "overbrace",
  "underbrace",
  "boxed",
  "cancel",
  "phantom",
]);
const DELIM_SIZING_COMMANDS = new Set([
  "left",
  "right",
  "big",
  "Big",
  "bigg",
  "Bigg",
  "bigl",
  "bigr",
  "Bigl",
  "Bigr",
  "biggl",
  "biggr",
  "Biggl",
  "Biggr",
]);

const SINGLE_LETTER_BOUNDARY_RE = /[\s、。，．「『（【([<」』）】)\]>,.;:!?！？・：；\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z"));
}

function isAsciiAlnum(ch: string | undefined): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch);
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
          isParagraph: node.type === "paragraph",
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
            source: "standard",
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
            source: "standard",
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
            source: "standard",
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
                source: "standard",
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

// --- AI Copy-Paste Duplicated Math Recovery ---

interface MatchResult {
  latexEnd: number;
  hasTexSyntax: boolean;
  hasVisualNormalization: boolean;
}

function matchLatexToVisual(
  text: string,
  visStart: number,
  latexStart: number,
  segEnd: number,
): MatchResult | null {
  const visual = text.slice(visStart, latexStart);
  if (visual.length === 0) return null;
  if (isWhitespace(visual[0]) || isWhitespace(visual[visual.length - 1])) return null;

  let hasTexSyntax = false;
  let hasVisualNormalization = false;
  let vIdx = 0;
  let p = latexStart;

  const consumeVisualLiteral = (expected: string): boolean => {
    if (expected.length === 0) return true;
    if (visual.startsWith(expected, vIdx)) {
      vIdx += expected.length;
      return true;
    }
    return false;
  };

  const consumeVisualChar = (latexChar: string): boolean => {
    if (vIdx >= visual.length) return false;
    const vc = visual[vIdx];
    if (vc === latexChar) {
      vIdx += 1;
      return true;
    }
    if (latexChar === "-" && vc === "\u2212") {
      vIdx += 1;
      hasVisualNormalization = true;
      return true;
    }
    if (latexChar === "'" && vc === "\u2032") {
      vIdx += 1;
      hasVisualNormalization = true;
      return true;
    }
    return false;
  };

  const skipLatexSpaces = () => {
    while (p < segEnd && (text[p] === " " || text[p] === "\t")) p += 1;
  };

  const consumeGroupOrAtom = (depth: number): boolean => {
    if (depth > 16) return false;
    skipLatexSpaces();
    if (p >= segEnd) return false;
    if (text[p] === "{") {
      p += 1;
      while (p < segEnd && text[p] !== "}") {
        if (!consumeOneToken(depth + 1)) return false;
      }
      if (p >= segEnd || text[p] !== "}") return false;
      p += 1;
      return true;
    }
    return consumeOneToken(depth + 1);
  };

  const readBracedText = (): string | null => {
    skipLatexSpaces();
    if (p >= segEnd || text[p] !== "{") return null;
    const start = p + 1;
    let close = start;
    while (close < segEnd && text[close] !== "}") close += 1;
    if (close >= segEnd) return null;
    const content = text.slice(start, close);
    p = close + 1;
    return content;
  };

  const consumeOneToken = (depth: number): boolean => {
    if (depth > 16 || p >= segEnd) return false;
    const ch = text[p];

    if (ch === " " || ch === "\t") {
      p += 1;
      return true;
    }
    if (ch === "\r" || ch === "\n") return false;

    if (ch === "_" || ch === "^") {
      hasTexSyntax = true;
      p += 1;
      return consumeGroupOrAtom(depth + 1);
    }

    if (ch === "{") {
      hasTexSyntax = true;
      p += 1;
      while (p < segEnd && text[p] !== "}") {
        if (!consumeOneToken(depth + 1)) return false;
      }
      if (p >= segEnd || text[p] !== "}") return false;
      p += 1;
      return true;
    }

    if (ch === "}") return false;

    if (ch === "\\") {
      if (p + 1 >= segEnd) return false;
      const next = text[p + 1];
      if (!isAsciiLetter(next)) {
        // Escaped symbol or spacing command like \, \; \! \{ \} \\
        hasTexSyntax = true;
        p += 2;
        if (next === "," || next === ";" || next === ":" || next === "!" || next === " " || next === "\\") {
          return true;
        }
        if (next === "|") {
          return consumeVisualLiteral("∥") || consumeVisualLiteral("|");
        }
        return consumeVisualChar(next);
      }
      let cmdEnd = p + 1;
      while (cmdEnd < segEnd && isAsciiLetter(text[cmdEnd])) cmdEnd += 1;
      const cmd = text.slice(p + 1, cmdEnd);
      p = cmdEnd;
      hasTexSyntax = true;

      if (cmd === "begin") {
        const env = readBracedText();
        if (!env) return false;
        const endToken = `\\end{${env}}`;
        while (p < segEnd && !text.startsWith(endToken, p)) {
          if (text[p] === "&") {
            p += 1;
            continue;
          }
          if (text.startsWith("\\\\", p)) {
            p += 2;
            continue;
          }
          if (!consumeOneToken(depth + 1)) return false;
        }
        if (!text.startsWith(endToken, p)) return false;
        p += endToken.length;
        return true;
      }

      if (FRAC_COMMANDS.has(cmd)) {
        return consumeGroupOrAtom(depth + 1) && consumeGroupOrAtom(depth + 1);
      }

      if (cmd === "sqrt") {
        skipLatexSpaces();
        if (p < segEnd && text[p] === "[") {
          p += 1;
          while (p < segEnd && text[p] !== "]") {
            if (!consumeOneToken(depth + 1)) return false;
          }
          if (p >= segEnd || text[p] !== "]") return false;
          p += 1;
        }
        if (vIdx < visual.length && visual[vIdx] === "√") {
          vIdx += 1;
        }
        return consumeGroupOrAtom(depth + 1);
      }

      if (UNARY_WRAPPER_COMMANDS.has(cmd)) {
        return consumeGroupOrAtom(depth + 1);
      }

      if (DELIM_SIZING_COMMANDS.has(cmd)) {
        skipLatexSpaces();
        if (p >= segEnd) return false;
        if (text[p] === ".") {
          p += 1;
          return true;
        }
        return consumeOneToken(depth + 1);
      }

      const mapped = LATEX_SYMBOL_MAP[cmd];
      if (mapped) {
        for (const candidate of mapped) {
          if (consumeVisualLiteral(candidate)) return true;
        }
        return false;
      }
      return false;
    }

    p += 1;
    return consumeVisualChar(ch);
  };

  while (vIdx < visual.length && p < segEnd) {
    if (!consumeOneToken(0)) return null;
  }

  if (vIdx !== visual.length) return null;

  // Consume any trailing zero-width LaTeX closing/sizing tokens only if they don't consume visual.
  return { latexEnd: p, hasTexSyntax, hasVisualNormalization };
}

interface AiCandidate {
  start: number;
  end: number;
  latex: string;
  tier: "clear" | "simple-expr" | "single-letter";
  blockIndex: number;
}

function isSimpleExpr(latex: string): boolean {
  if (latex.length < 3) return false;
  const hasLetter = /[A-Za-zα-ωΑ-Ω]/.test(latex);
  if (!hasLetter) return false;
  const hasOperator = /[=<>+\-*/≤≥≠≈→×]/.test(latex);
  const hasCall = /[A-Za-z]\([^)]+\)/.test(latex);
  return hasOperator || hasCall;
}

function isSingleLetterBoundary(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  return SINGLE_LETTER_BOUNDARY_RE.test(ch);
}

function scanAiRecoveryInSegment(
  source: string,
  segStart: number,
  segEnd: number,
  blockIndex: number,
  out: AiCandidate[],
): void {
  // Split by newlines so visual duplication never crosses lines.
  let lineStart = segStart;
  while (lineStart < segEnd) {
    let lineEnd = lineStart;
    while (lineEnd < segEnd && source[lineEnd] !== "\n" && source[lineEnd] !== "\r") {
      lineEnd += 1;
    }

    let pos = lineStart;
    while (pos < lineEnd) {
      if (isWhitespace(source[pos])) {
        pos += 1;
        continue;
      }

      // Check ASCII word/alnum boundary on left for non-whitespace starts.
      const prevChar = pos > lineStart ? source[pos - 1] : undefined;
      if (isAsciiAlnum(prevChar)) {
        pos += 1;
        continue;
      }

      // 1) Try clear / simple-expr duplicated LaTeX starting at `pos`.
      let bestMatch: { end: number; latex: string; tier: "clear" | "simple-expr" } | null = null;
      const firstChar = source[pos];
      // Visual prefix cannot contain whitespace (prevents cross-equation runaway on same line).
      let maxVisEnd = pos + 1;
      while (maxVisEnd < lineEnd && !isWhitespace(source[maxVisEnd])) {
        maxVisEnd += 1;
      }

      for (let split = pos + 1; split < maxVisEnd; split += 1) {
        const sc = source[split];
        if (sc !== "\\" && sc !== "{" && sc !== firstChar && !(firstChar === "\u2212" && sc === "-")) {
          continue;
        }
        const matched = matchLatexToVisual(source, pos, split, lineEnd);
        if (!matched) continue;
        const afterChar = matched.latexEnd < lineEnd ? source[matched.latexEnd] : undefined;
        if (isAsciiAlnum(afterChar)) continue;
        const latex = source.slice(split, matched.latexEnd).trim();
        if (latex.length === 0) continue;

        if (matched.hasTexSyntax || matched.hasVisualNormalization) {
          if (!bestMatch || matched.latexEnd > bestMatch.end) {
            bestMatch = { end: matched.latexEnd, latex, tier: "clear" };
          }
        } else if (isSimpleExpr(latex)) {
          if (!bestMatch || (bestMatch.tier !== "clear" && matched.latexEnd > bestMatch.end)) {
            bestMatch = { end: matched.latexEnd, latex, tier: "simple-expr" };
          }
        }
      }

      if (bestMatch) {
        out.push({
          start: pos,
          end: bestMatch.end,
          latex: bestMatch.latex,
          tier: bestMatch.tier,
          blockIndex,
        });
        pos = bestMatch.end;
        continue;
      }

      // 2) Try Tier 3 single-letter duplication (e.g. `抵抗 RR`, `固有値 ss で`)
      if (
        pos + 1 < lineEnd
        && isAsciiLetter(source[pos])
        && source[pos + 1] === source[pos]
        && source[pos - 1] !== source[pos]
        && source[pos + 2] !== source[pos]
        && isSingleLetterBoundary(prevChar)
        && isSingleLetterBoundary(pos + 2 < lineEnd ? source[pos + 2] : undefined)
      ) {
        out.push({
          start: pos,
          end: pos + 2,
          latex: source[pos],
          tier: "single-letter",
          blockIndex,
        });
        pos += 2;
        continue;
      }

      pos += 1;
    }

    // Advance past newline
    if (lineEnd < segEnd && source[lineEnd] === "\r" && lineEnd + 1 < segEnd && source[lineEnd + 1] === "\n") {
      lineStart = lineEnd + 2;
    } else {
      lineStart = lineEnd + 1;
    }
  }
}

export function extractMarkdownMathSpans(
  source: string,
  leafBlocks: readonly LeafBlock[],
  options: MarkdownMathExtractOptions,
): MarkdownMathSpan[] {
  if (!options.mathEnabled) return [];

  const standardSpans: MarkdownMathSpan[] = [];
  const aiCandidates: AiCandidate[] = [];

  for (let blockIndex = 0; blockIndex < leafBlocks.length; blockIndex += 1) {
    const block = leafBlocks[blockIndex];
    const unprotected = subtractProtectedRanges(block.start, block.end, block.protectedRanges);

    const blockStandard: MarkdownMathSpan[] = [];
    for (const seg of unprotected) {
      blockStandard.push(...extractStandardMathInSegment(source, seg.start, seg.end, block.inBlockquote));
    }
    standardSpans.push(...blockStandard);

    if (options.aiCopyRecoveryEnabled) {
      const remaining = subtractProtectedRanges(
        block.start,
        block.end,
        [...block.protectedRanges, ...blockStandard.map((s) => ({ start: s.start, end: s.end }))],
      );
      for (const seg of remaining) {
        scanAiRecoveryInSegment(source, seg.start, seg.end, blockIndex, aiCandidates);
      }
    }
  }

  const clearCount = aiCandidates.filter((c) => c.tier === "clear").length;
  const acceptedAi = aiCandidates.filter((c) => c.tier !== "single-letter" || clearCount >= 1);

  // Determine displayMode for accepted AI-recovered spans:
  // If a paragraph contains only a single AI-recovered span (and whitespace), treat as displayMode: true.
  const aiCountByBlock = new Map<number, number>();
  for (const cand of acceptedAi) {
    aiCountByBlock.set(cand.blockIndex, (aiCountByBlock.get(cand.blockIndex) ?? 0) + 1);
  }

  const aiSpans: MarkdownMathSpan[] = acceptedAi.map((cand) => {
    const block = leafBlocks[cand.blockIndex];
    let displayMode = false;
    if (block.isParagraph && aiCountByBlock.get(cand.blockIndex) === 1) {
      const before = source.slice(block.start, cand.start).trim();
      const after = source.slice(cand.end, block.end).trim();
      if (before.length === 0 && after.length === 0) {
        displayMode = true;
      }
    }
    return {
      start: cand.start,
      end: cand.end,
      latex: cand.latex,
      displayMode,
      source: "ai-recovery",
    };
  });

  return [...standardSpans, ...aiSpans].sort((a, b) => a.start - b.start);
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
      });
    } catch {
      element.classList.add("viewer-markdown-math-error");
      element.textContent = latex;
    }
  }
}
