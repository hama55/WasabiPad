import type { EditManyItem, Pos } from "../api";
import { charLen, comparePos as cmpPos } from "./editor-math";

export type LinePrefixAction = "number" | "dash" | "bullet" | "remove";

export interface LineRange {
  first: number;
  last: number;
}

export interface LinePrefixPlan {
  edits: EditManyItem[];
  fromLine: number;
  primaryIndex: number;
  nextAnchor: Pos;
  nextCaret: Pos;
}

const REMOVE_PREFIX_RE = /^(?:\d+[.)][ \t\u3000]+|[-*+][ \t\u3000]+|・[ \t\u3000]*)/;
const LEADING_INDENT_RE = /^[ \t]*/;

export function selectedMultiLineRange(anchor: Pos, caret: Pos): LineRange | null {
  const [start, end] = cmpPos(anchor, caret) <= 0 ? [anchor, caret] : [caret, anchor];
  if (start.line === end.line) return null;
  const last = end.col === 0 ? end.line - 1 : end.line;
  if (last <= start.line) return null;
  return { first: start.line, last };
}

function adjustPos(pos: Pos, editsByLine: Map<number, { col: number; delta: number }>, preferAfterInsert: boolean): Pos {
  const change = editsByLine.get(pos.line);
  if (!change) return { ...pos };
  if (change.delta >= 0) {
    if (pos.col > change.col || (preferAfterInsert && pos.col === change.col)) {
      return { line: pos.line, col: pos.col + change.delta };
    }
    return { ...pos };
  }
  if (pos.col <= change.col) return { ...pos };
  return { line: pos.line, col: Math.max(change.col, pos.col + change.delta) };
}

export function planLinePrefixEdit(
  anchor: Pos,
  caret: Pos,
  lines: string[],
  range: LineRange,
  action: LinePrefixAction,
): LinePrefixPlan | null {
  const edits: EditManyItem[] = [];
  const editsByLine = new Map<number, { col: number; delta: number }>();
  let sequence = 1;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = range.first + i;
    const text = lines[i] ?? "";
    if (text.trim().length === 0) continue;

    const indentMatch = LEADING_INDENT_RE.exec(text);
    const indentStr = indentMatch ? indentMatch[0] : "";
    const indentCol = indentStr.length;

    if (action === "remove") {
      const rest = text.slice(indentStr.length);
      const prefixMatch = REMOVE_PREFIX_RE.exec(rest);
      if (!prefixMatch) continue;
      const removeCols = charLen(prefixMatch[0]);
      edits.push({
        start: { line: lineNumber, col: indentCol },
        end: { line: lineNumber, col: indentCol + removeCols },
        text: "",
      });
      editsByLine.set(lineNumber, { col: indentCol, delta: -removeCols });
    } else {
      const prefix = action === "number"
        ? `${sequence}. `
        : action === "dash"
          ? "- "
          : "・";
      if (action === "number") sequence += 1;
      edits.push({
        start: { line: lineNumber, col: indentCol },
        end: { line: lineNumber, col: indentCol },
        text: prefix,
      });
      editsByLine.set(lineNumber, { col: indentCol, delta: charLen(prefix) });
    }
  }

  if (edits.length === 0) return null;

  const anchorBeforeCaret = cmpPos(anchor, caret) <= 0;
  const nextAnchor = adjustPos(anchor, editsByLine, !anchorBeforeCaret);
  const nextCaret = adjustPos(caret, editsByLine, anchorBeforeCaret);

  return {
    edits,
    fromLine: edits[0].start.line,
    primaryIndex: edits.length - 1,
    nextAnchor,
    nextCaret,
  };
}
