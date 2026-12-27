import * as api from "../api";
import type { Pos } from "../api";
import { comparePos as cmp } from "./editor-math";
import {
  autoCloseMarkdownFence,
  markdownEmptyListPrefix,
  markdownLineHasStructure,
  newlineWithMarkdownContinuation,
  newlineWithLeadingTabs,
  planLineIndent,
  planLineUnindent,
  selectedLineRangeForUnindent,
} from "./editor-edit-plan";
import { LineCache } from "./line-cache";
import { planLinePrefixEdit, selectedMultiLineRange, type LinePrefixAction } from "./line-prefix";
import { blockRangeForLine, Selection } from "./selection";

export interface EditorMutationPorts {
  doc: api.DocumentClient;
  selection: Selection;
  lineCache: LineCache;
  lineCount: () => number;
  getGeneration: () => number;
  isReadOnly: () => boolean;
  isMarkdown: () => boolean;
  applyResult: (result: api.EditResult, fromLine: number, edits?: api.EditManyItem[]) => void;
  renderAfterEdit: () => Promise<void>;
}

// 文書編集の直列化とUndo単位を担当する。DOM・IME・メニューには依存しない。
export class EditorMutationController {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private ports: EditorMutationPorts) {}

  private runRaw<T>(operation: () => Promise<T>): Promise<T> {
    const promise = this.chain.then(operation);
    this.chain = promise.catch(() => {});
    return promise;
  }

  enqueue<T>(operation: (isCurrent: () => boolean) => Promise<T>, fallback: T): Promise<T> {
    const generation = this.ports.getGeneration();
    const isCurrent = () => generation === this.ports.getGeneration();
    return this.runRaw(async () => {
      if (!isCurrent()) return fallback;
      return operation(isCurrent);
    });
  }

  private run(operation: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    return this.enqueue(async (isCurrent) => {
      if (!isCurrent() || this.ports.isReadOnly()) return;
      await operation(isCurrent);
    }, undefined);
  }

  private markdownEnabled(): boolean {
    return this.ports.isMarkdown();
  }

  private async markdownFenceStateBefore(line: number, isCurrent: () => boolean) {
    if (line <= 0) return null;
    const state = await this.ports.doc.markdownFenceStateBefore(line);
    return isCurrent() ? state : null;
  }

  private async blockEdits(text: string, isCurrent: () => boolean): Promise<api.EditManyItem[] | null> {
    const block = this.ports.selection.blockBounds();
    if (!block) return [];
    const edits: api.EditManyItem[] = [];
    for (let line = block.first; line <= block.last; line += 1) {
      const value = await this.ports.lineCache.line(line);
      if (!isCurrent()) return null;
      const range = blockRangeForLine(value, block);
      if (text || range.start < range.end) {
        edits.push({
          start: { line, col: range.start },
          end: { line, col: range.end },
          text,
        });
      }
    }
    return edits;
  }

  private async blockPasteEdits(rows: string[], isCurrent: () => boolean): Promise<api.EditManyItem[] | null> {
    const selection = this.ports.selection;
    const block = selection.blockBounds();
    const firstLine = block?.first ?? selection.caret.line;
    const left = block?.left ?? selection.caret.col;
    const edits: api.EditManyItem[] = [];
    for (let index = 0; index < rows.length; index += 1) {
      const line = firstLine + index;
      if (line >= this.ports.lineCount()) break;
      const value = await this.ports.lineCache.line(line);
      if (!isCurrent()) return null;
      const range = blockRangeForLine(value, {
        left,
        right: block && index <= block.last - block.first ? block.right : left,
      });
      if (rows[index] || range.start < range.end) {
        edits.push({
          start: { line, col: range.start },
          end: { line, col: range.end },
          text: rows[index],
        });
      }
    }
    return edits;
  }

  private async applyBlockEdits(
    edits: api.EditManyItem[],
    fromLine: number,
    isCurrent: () => boolean,
    preferredPrimaryIndex?: number,
  ): Promise<void> {
    if (!isCurrent() || this.ports.isReadOnly()) return;
    const selection = this.ports.selection;
    if (!edits.length) {
      selection.block = null;
      selection.anchor = selection.caret;
      await this.ports.renderAfterEdit();
      return;
    }
    const primaryIndex = preferredPrimaryIndex ?? Math.max(
      0,
      edits.findIndex((edit) => edit.start.line === selection.caret.line),
    );
    const result = await this.ports.doc.editMany(edits, selection.caret, primaryIndex);
    if (!isCurrent()) return;
    const caret = result.carets[primaryIndex] ?? selection.caret;
    this.ports.applyResult({ caret, line_count: result.line_count }, fromLine, edits);
    selection.block = null;
    selection.secondary = result.carets.filter((_, index) => index !== primaryIndex);
    selection.anchor = caret;
    selection.caret = caret;
    await this.ports.renderAfterEdit();
  }

  private async insertTextInRun(text: string, isCurrent: () => boolean): Promise<void> {
    const selection = this.ports.selection;
    if (selection.blockBounds()) {
      const edits = await this.blockEdits(text, isCurrent);
      if (!edits || !isCurrent()) return;
      await this.applyBlockEdits(edits, edits[0]?.start.line ?? selection.caret.line, isCurrent);
      return;
    }
    if (selection.secondary.length) {
      selection.multiCaretX = null;
      const carets = selection.all();
      const edits = carets.map((pos) => ({ start: pos, end: pos, text }));
      const fromLine = Math.min(...carets.map((pos) => pos.line));
      const result = await this.ports.doc.editMany(edits, selection.caret, 0);
      if (!isCurrent()) return;
      this.ports.applyResult(
        { caret: result.carets[0], line_count: result.line_count },
        fromLine,
        edits,
      );
      selection.caret = result.carets[0];
      selection.anchor = selection.caret;
      selection.secondary = result.carets.slice(1);
      await this.ports.renderAfterEdit();
      return;
    }
    await this.insertSelectionText(text, isCurrent);
  }

  insertText(text: string): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run((isCurrent) => this.insertTextInRun(text, isCurrent));
  }

  private async insertSelectionText(text: string, isCurrent: () => boolean): Promise<void> {
    const selection = this.ports.selection;
    const [start, end] = selection.norm();
    let inserted = text;
    let caret: Pos | null = null;
    if (this.markdownEnabled()) {
      const line = await this.ports.lineCache.line(start.line);
      if (!isCurrent()) return;
      const candidate = autoCloseMarkdownFence(line, start.col, end.col, text, null);
      if (candidate) {
        const fenceState = await this.markdownFenceStateBefore(start.line, isCurrent);
        if (!isCurrent()) return;
        const fence = autoCloseMarkdownFence(line, start.col, end.col, text, fenceState);
        if (fence) {
          inserted = fence.text;
          caret = { line: start.line + fence.caretLineOffset, col: fence.caretCol };
        }
      }
    }
    if (!isCurrent() || this.ports.isReadOnly()) return;
    const coalesce = !selection.hasSel() && inserted.length === 1 && inserted !== "\n" && inserted !== "\t";
    const result = await this.ports.doc.edit(start, end, selection.caret, inserted, coalesce);
    if (!isCurrent()) return;
    this.ports.applyResult(
      { caret: caret ?? result.caret, line_count: result.line_count },
      start.line,
      [{ start, end, text: inserted }],
    );
    await this.ports.renderAfterEdit();
  }

  pasteBlock(rows: string[]): Promise<void> {
    if (this.ports.isReadOnly() || !rows.length) return Promise.resolve();
    return this.run(async (isCurrent) => {
      const selection = this.ports.selection;
      if (!selection.blockBounds() && (selection.secondary.length || selection.hasSel())) {
        await this.insertTextInRun(rows.join("\n"), isCurrent);
        return;
      }
      const edits = await this.blockPasteEdits(rows, isCurrent);
      if (!edits || !isCurrent()) return;
      const block = selection.blockBounds();
      await this.applyBlockEdits(
        edits,
        edits[0]?.start.line ?? selection.caret.line,
        isCurrent,
        block ? undefined : Math.max(0, edits.length - 1),
      );
    });
  }

  insertNewlineWithIndent(): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run(async (isCurrent) => {
      if (this.ports.selection.secondary.length) {
        await this.insertTextInRun("\n", isCurrent);
        return;
      }
      const [start, end] = this.ports.selection.norm();
      const line = await this.ports.lineCache.line(start.line);
      if (!isCurrent()) return;
      const markdown = this.markdownEnabled();
      const fenceState = markdown && (line.startsWith(" ") || markdownLineHasStructure(line))
        ? await this.markdownFenceStateBefore(start.line, isCurrent)
        : null;
      if (!isCurrent() || this.ports.isReadOnly()) return;
      const emptyListPrefix = markdown && !fenceState ? markdownEmptyListPrefix(line) : null;
      const atLineEnd = start.line === end.line
        && start.col === end.col
        && start.col === [...line].length;
      const editStart = emptyListPrefix !== null && atLineEnd
        ? { line: start.line, col: [...emptyListPrefix].length }
        : start;
      const editEnd = emptyListPrefix !== null && atLineEnd
        ? { line: start.line, col: [...line].length }
        : end;
      const text = emptyListPrefix !== null && atLineEnd
        ? ""
        : markdown
          ? newlineWithMarkdownContinuation(line, fenceState)
          : newlineWithLeadingTabs(line);
      const result = await this.ports.doc.edit(
        editStart,
        editEnd,
        this.ports.selection.caret,
        text,
        false,
      );
      if (!isCurrent()) return;
      this.ports.applyResult(result, start.line, [{ start: editStart, end: editEnd, text }]);
      await this.ports.renderAfterEdit();
    });
  }

  indentSelection(): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run(async (isCurrent) => {
      const selection = this.ports.selection;
      if (selection.blockBounds() || selection.secondary.length) {
        await this.insertTextInRun("\t", isCurrent);
        return;
      }
      const lineLength = selection.anchor.line === selection.caret.line && selection.hasSel()
        ? await this.ports.lineCache.lineLength(selection.caret.line)
        : undefined;
      if (!isCurrent() || this.ports.isReadOnly()) return;
      const plan = planLineIndent(selection.anchor, selection.caret, lineLength);
      if (!plan) return this.insertSelectionText("\t", isCurrent);
      const caret = { ...selection.caret };
      const result = await this.ports.doc.editMany(plan.edits, caret, plan.primaryIndex);
      if (!isCurrent()) return;
      this.ports.applyResult(
        { caret: plan.nextCaret, line_count: result.line_count },
        plan.fromLine,
        plan.edits,
      );
      selection.anchor = plan.nextAnchor;
      selection.caret = plan.nextCaret;
      await this.ports.renderAfterEdit();
    });
  }

  unindentSelection(): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run(async (isCurrent) => {
      const selection = this.ports.selection;
      const block = selection.blockBounds();
      const range = block
        ? { first: block.first, last: block.last }
        : selectedLineRangeForUnindent(selection.anchor, selection.caret);
      const lines: string[] = [];
      for (let line = range.first; line <= range.last; line += 1) {
        lines.push(await this.ports.lineCache.line(line));
        if (!isCurrent()) return;
      }
      if (!isCurrent() || this.ports.isReadOnly()) return;
      const plan = planLineUnindent(selection.anchor, selection.caret, lines, range);
      if (!plan) return;
      const result = await this.ports.doc.editMany(plan.edits, selection.caret, plan.primaryIndex);
      if (!isCurrent()) return;
      this.ports.applyResult(
        { caret: plan.nextCaret, line_count: result.line_count },
        plan.fromLine,
        plan.edits,
      );
      selection.anchor = plan.nextAnchor;
      selection.caret = plan.nextCaret;
      await this.ports.renderAfterEdit();
    });
  }

  editLinePrefixes(action: LinePrefixAction): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run(async (isCurrent) => {
      const selection = this.ports.selection;
      if (selection.blockBounds()) return;
      const range = selectedMultiLineRange(selection.anchor, selection.caret);
      if (!range) return;
      const lines: string[] = [];
      for (let line = range.first; line <= range.last; line += 1) {
        lines.push(await this.ports.lineCache.line(line));
        if (!isCurrent()) return;
      }
      if (!isCurrent() || this.ports.isReadOnly()) return;
      const plan = planLinePrefixEdit(selection.anchor, selection.caret, lines, range, action);
      if (!plan) return;
      const result = await this.ports.doc.editMany(plan.edits, selection.caret, plan.primaryIndex);
      if (!isCurrent()) return;
      this.ports.applyResult(
        { caret: plan.nextCaret, line_count: result.line_count },
        plan.fromLine,
        plan.edits,
      );
      selection.anchor = plan.nextAnchor;
      selection.caret = plan.nextCaret;
      await this.ports.renderAfterEdit();
    });
  }

  private async deleteSelInRun(isCurrent: () => boolean): Promise<void> {
    if (this.ports.selection.blockBounds()) {
      const edits = await this.blockEdits("", isCurrent);
      if (!edits || !isCurrent()) return;
      await this.applyBlockEdits(edits, edits[0]?.start.line ?? this.ports.selection.caret.line, isCurrent);
      return;
    }
    const [start, end] = this.ports.selection.norm();
    const result = await this.ports.doc.edit(
      start,
      end,
      this.ports.selection.caret,
      "",
      false,
    );
    if (!isCurrent()) return;
    this.ports.applyResult(result, start.line, [{ start, end, text: "" }]);
    await this.ports.renderAfterEdit();
  }

  deleteSel(): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run((isCurrent) => this.deleteSelInRun(isCurrent));
  }

  backspace(): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run(async (isCurrent) => {
      if (this.ports.selection.hasSel()) {
        await this.deleteSelInRun(isCurrent);
        return;
      }
      const caret = this.ports.selection.caret;
      let start: Pos;
      if (caret.col > 0) start = { line: caret.line, col: caret.col - 1 };
      else if (caret.line > 0) {
        start = {
          line: caret.line - 1,
          col: await this.ports.lineCache.lineLength(caret.line - 1),
        };
        if (!isCurrent() || this.ports.isReadOnly()) return;
      } else {
        return;
      }
      const result = await this.ports.doc.edit(start, caret, caret, "", false);
      if (!isCurrent()) return;
      this.ports.applyResult(result, start.line, [{ start, end: caret, text: "" }]);
      await this.ports.renderAfterEdit();
    });
  }

  deleteForward(): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run(async (isCurrent) => {
      if (this.ports.selection.hasSel()) {
        await this.deleteSelInRun(isCurrent);
        return;
      }
      const caret = this.ports.selection.caret;
      const length = await this.ports.lineCache.lineLength(caret.line);
      if (!isCurrent() || this.ports.isReadOnly()) return;
      let end: Pos;
      if (caret.col < length) end = { line: caret.line, col: caret.col + 1 };
      else if (caret.line + 1 < this.ports.lineCount()) end = { line: caret.line + 1, col: 0 };
      else return;
      const result = await this.ports.doc.edit(caret, end, caret, "", false);
      if (!isCurrent()) return;
      this.ports.applyResult(result, caret.line, [{ start: caret, end, text: "" }]);
      await this.ports.renderAfterEdit();
    });
  }

  undo(redo: boolean): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    return this.run(async (isCurrent) => {
      const result = redo ? await this.ports.doc.redo() : await this.ports.doc.undo();
      if (!result || !isCurrent()) return;
      this.ports.applyResult(result, 0);
      this.ports.selection.secondary = [];
      this.ports.selection.block = null;
      this.ports.selection.multiCaretX = null;
      await this.ports.renderAfterEdit();
    });
  }

  moveSelection(start: Pos, end: Pos, target: Pos, copy: boolean): Promise<void> {
    if (this.ports.isReadOnly()) return Promise.resolve();
    if (cmp(target, start) >= 0 && cmp(target, end) <= 0) return Promise.resolve();
    return this.run(async (isCurrent) => {
      const text = await this.ports.lineCache.textInRange(start, end);
      if (!isCurrent() || this.ports.isReadOnly()) return;
      let result: api.EditResult;
      let edits: api.EditManyItem[];
      let fromLine: number;
      if (copy) {
        edits = [{ start: target, end: target, text }];
        result = await this.ports.doc.edit(target, target, target, text, false);
        fromLine = target.line;
      } else {
        // editManyは開始位置の降順で適用されるため、targetは削除前の座標。
        edits = [
          { start, end, text: "" },
          { start: target, end: target, text },
        ];
        const many = await this.ports.doc.editMany(edits, target, 1);
        result = { caret: many.carets[1] ?? target, line_count: many.line_count };
        fromLine = Math.min(start.line, target.line);
      }
      if (!isCurrent()) return;
      this.ports.applyResult(result, fromLine, edits);
      await this.ports.renderAfterEdit();
    });
  }
}
