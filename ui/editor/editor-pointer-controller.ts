import type * as api from "../api";
import type { Pos } from "../api";
import { Selection } from "./selection";
import { LineCache } from "./line-cache";
import { charLen, comparePos as cmp, u16ToChar, wordBounds } from "./editor-math";
import { selectedMultiLineRange, type LinePrefixAction } from "./line-prefix";
import { showEditorContextMenu } from "./editor-context-menu";
import type { RegisteredCommandMenuPorts } from "../settings/registered-command-menu";

export interface EditorPointerHost {
  readonly scroll: HTMLElement;
  readonly inner: HTMLElement;
  readonly gutter: HTMLElement;
  readonly sel: Selection;
  readonly lineCache: LineCache;
  readonly lineCount: number;
  readonly documentGeneration: number;
  readonly contentRevision: number;
  readonly busy: boolean;
  readonly readOnly: boolean;
  readonly wrap: boolean;
  readonly scaleMode: boolean;
  readonly lineHeight: number;
  readonly viewTopLine: number;
  readonly topLineF: number;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly ctrlDown: boolean;
  readonly externalFilePath: string | null;
  readonly registeredCommandPath: string | null;
  readonly hasDiagramSupport: boolean;
  readonly registeredCommandPorts: RegisteredCommandMenuPorts;
  readonly revealInExplorer?: (path: string, isDir: boolean) => void | Promise<unknown>;
  readonly openInNewTab?: () => void | Promise<unknown>;
  readonly openInNewWindow?: (path: string) => void | Promise<unknown>;
  readonly openAs?: (openAs: api.OpenAs) => void | Promise<unknown>;
  readonly openExternally: (path: string) => void | Promise<unknown>;
  readonly togglePreview: () => void;
  setScrollbarDragging(dragging: boolean): void;
  getDragCleanup(): (() => void) | null;
  setDragCleanup(cleanup: (() => void) | null): void;
  setFont(fontFamily: string, fontSize: number, changed: "family" | "size" | "both"): void;
  scrollWrapBy(deltaPx: number): void;
  setTopLine(line: number): void;
  pageRows(): number;
  schedule(): void;
  focus(): void;
  render(): void;
  syncCaretVisibility(): void;
  notifyCursor(): void;
  showDragCaret(pos: Pos): void;
  clearDragCaret(): void;
  moveSelection(start: Pos, end: Pos, target: Pos, copy: boolean): Promise<void>;
  moveTo(pos: Pos, extend: boolean): void;
  displayLineText(line: number): string;
  lineElem(line: number): HTMLElement | null;
  xToCol(lineEl: HTMLElement, text: string, x: number): number;
  posFromPoint(cx: number, cy: number): Pos | null;
  undo(redo: boolean): Promise<void>;
  copy(cut: boolean): Promise<void>;
  paste(): Promise<void>;
  deleteSel(): Promise<void>;
  selectAll(): Promise<void>;
  insertText(text: string): Promise<void>;
  editLinePrefixes(action: LinePrefixAction): Promise<void>;
  editDiagramAt(target: Pos): Promise<void>;
  blockText(generation: number, revision: number): Promise<string | null>;
  dispatch(message: string, operation: () => void | Promise<unknown>): void;
  reportActionError(message: string, error: unknown): Promise<void>;
}

export class EditorPointerController {
  constructor(private readonly host: EditorPointerHost) {}

  onWheel(e: WheelEvent): void {
    if (e.ctrlKey) {
      e.preventDefault();
      if (e.deltaY) this.host.setFont(this.host.fontFamily, this.host.fontSize + (e.deltaY < 0 ? 1 : -1), "size");
      return;
    }
    if (this.host.wrap) {
      e.preventDefault();
      if (e.deltaX) this.host.scroll.scrollLeft += e.deltaX;
      const pages = Math.max(1, this.host.scroll.clientHeight - this.host.lineHeight);
      const deltaPx = e.deltaMode === 1 ? e.deltaY * this.host.lineHeight
        : e.deltaMode === 2 ? e.deltaY * pages
        : e.deltaY;
      if (deltaPx) {
        const limited = Math.max(-this.host.scroll.clientHeight, Math.min(this.host.scroll.clientHeight, deltaPx));
        this.host.scrollWrapBy(limited);
        this.host.schedule();
      }
      return;
    }
    if (!this.host.scaleMode) return;
    e.preventDefault();
    if (e.deltaX) this.host.scroll.scrollLeft += e.deltaX;
    let deltaLines: number;
    if (e.deltaMode === 1) deltaLines = e.deltaY;
    else if (e.deltaMode === 2) deltaLines = e.deltaY * this.host.pageRows();
    else deltaLines = e.deltaY / this.host.lineHeight;
    if (!deltaLines) return;
    this.host.setTopLine(this.host.topLineF + deltaLines);
    this.host.schedule();
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0 || this.host.busy) return;
    const rect = this.host.scroll.getBoundingClientRect();
    if (e.clientX - rect.left >= this.host.scroll.clientWidth) {
      this.host.setScrollbarDragging(true);
      return;
    }
    if (e.clientY - rect.top >= this.host.scroll.clientHeight) return;
    const pos = this.host.posFromPoint(e.clientX, e.clientY);
    if (!pos) return;
    e.preventDefault();
    this.host.focus();
    if (e.altKey) {
      this.handleAltDrag(e, pos);
      return;
    }
    if (!this.host.readOnly && this.host.sel.hasSel()) {
      const [s, end] = this.host.sel.norm();
      if (cmp(pos, s) >= 0 && cmp(pos, end) < 0) {
        this.handleSelectionDrag(e, pos, s, end);
        return;
      }
    }
    if (e.detail === 2) {
      const text = this.host.lineCache.peek(pos.line) ?? "";
      const bounds = wordBounds(text, pos.col);
      if (bounds) {
        this.host.moveTo({ line: pos.line, col: bounds.start }, false);
        this.host.moveTo({ line: pos.line, col: bounds.end }, true);
      }
      return;
    }
    this.host.moveTo(pos, e.shiftKey);
    this.host.getDragCleanup()?.();
    const move = (ev: MouseEvent) => {
      const hit = document.elementFromPoint?.(ev.clientX, ev.clientY);
      const p = hit?.closest(".ve-gutter")
        ? { line: this.lineFromGutterY(ev.clientY), col: 0 }
        : this.host.posFromPoint(ev.clientX, ev.clientY);
      if (p) this.host.moveTo(p, true);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", cancel);
      if (this.host.getDragCleanup() === cleanup) this.host.setDragCleanup(null);
    };
    const up = () => cleanup();
    const cancel = () => cleanup();
    this.host.setDragCleanup(cleanup);
    window.addEventListener("blur", cancel);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  private handleAltDrag(e: MouseEvent, pos: Pos): void {
    const base = this.host.sel.all().map((item) => ({ ...item }));
    const origin = { ...pos };
    const baseLines = [...new Set(base.map((item) => item.line))];
    const existingColumn = baseLines.length > 1
      && base.every((item) => item.col === base[0].col);
    const baseColumn = existingColumn ? base[0].col : origin.col;
    const update = (ev: MouseEvent) => {
      const end = this.host.posFromPoint(ev.clientX, ev.clientY);
      if (!end) return;
      const blockLines = existingColumn
        ? [...baseLines, origin.line, end.line]
        : [origin.line, end.line];
      const first = Math.min(...blockLines);
      const last = Math.max(...blockLines);
      if (baseColumn !== end.col) {
        this.host.sel.setBlock(
          { line: first, col: baseColumn },
          { line: last, col: end.col },
        );
      } else {
        const lo = Math.min(origin.line, end.line);
        const hi = Math.max(origin.line, end.line);
        const added: Pos[] = [];
        for (let line = lo; line <= hi; line++) {
          const raw = this.host.lineCache.peek(line);
          if (raw !== undefined) added.push(this.posFromLineAndX(line, ev.clientX, this.host.displayLineText(line)));
        }
        const primary = added.find((item) => item.line === end.line) ?? origin;
        const unique = [...base, ...added].filter(
          (item, index, items) => items.findIndex((candidate) => cmp(candidate, item) === 0) === index
        );
        this.host.sel.block = null;
        this.host.sel.caret = primary;
        this.host.sel.anchor = primary;
        this.host.sel.secondary = unique.filter((item) => cmp(item, primary) !== 0);
      }
      this.host.sel.multiCaretX = null;
      this.host.sel.clearGoal();
      this.host.render();
      this.host.syncCaretVisibility();
      this.host.notifyCursor();
    };
    update(e);
    this.host.getDragCleanup()?.();
    const move = (ev: MouseEvent) => update(ev);
    const cleanup = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", cancel);
      if (this.host.getDragCleanup() === cleanup) this.host.setDragCleanup(null);
    };
    const cancel = () => {
      cleanup();
      this.host.syncCaretVisibility();
    };
    const up = () => {
      cleanup();
      this.host.syncCaretVisibility();
    };
    this.host.setDragCleanup(cleanup);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    window.addEventListener("blur", cancel);
  }

  private handleSelectionDrag(e: MouseEvent, pos: Pos, s: Pos, end: Pos): void {
    const startX = e.clientX;
    const startY = e.clientY;
    const originalAnchor = { ...this.host.sel.anchor };
    const originalCaret = { ...this.host.sel.caret };
    let copy = this.isCtrlPressed(e);
    let dragging = false;
    let drop: Pos | null = null;
    const updateSelectionDrag = (ev: MouseEvent) => {
      if (!dragging && (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3)) {
        dragging = true;
      }
      if (!dragging) return;
      const next = this.host.posFromPoint(ev.clientX, ev.clientY);
      if (!next) return;
      drop = next;
      copy = this.isCtrlPressed(ev);
      this.host.showDragCaret(next);
    };
    const cleanupSelectionDrag = () => {
      window.removeEventListener("mousemove", updateSelectionDrag);
      window.removeEventListener("mouseup", upSelection);
      window.removeEventListener("blur", cancelSelectionDrag);
      if (this.host.getDragCleanup() === cleanupSelectionDrag) this.host.setDragCleanup(null);
      this.host.clearDragCaret();
    };
    const cancelSelectionDrag = () => {
      cleanupSelectionDrag();
    };
    const upSelection = (ev: MouseEvent) => {
      try {
        updateSelectionDrag(ev);
        if (dragging) {
          if (!drop || (cmp(drop, s) >= 0 && cmp(drop, end) <= 0)) {
            this.host.sel.anchor = originalAnchor;
            this.host.sel.caret = originalCaret;
            this.host.render();
            this.host.notifyCursor();
            return;
          }
          void this.host.moveSelection(s, end, drop, copy)
            .catch((error) => this.host.reportActionError("選択範囲を移動またはコピーできませんでした", error));
        } else {
          this.host.moveTo(pos, false);
        }
      } catch (error) {
        void this.host.reportActionError("選択範囲を移動またはコピーできませんでした", error);
      } finally {
        cleanupSelectionDrag();
      }
    };
    this.host.setDragCleanup(cleanupSelectionDrag);
    window.addEventListener("mousemove", updateSelectionDrag);
    window.addEventListener("mouseup", upSelection);
    window.addEventListener("blur", cancelSelectionDrag);
  }

  private isCtrlPressed(e: MouseEvent): boolean {
    return e.ctrlKey || e.getModifierState("Control") || this.host.ctrlDown;
  }

  posFromPoint(cx: number, cy: number): Pos | null {
    const hit = document.elementFromPoint?.(cx, cy);
    if (hit?.closest(".ve-gutter")) return null;
    if (this.host.wrap) {
      const target = hit?.closest<HTMLElement>(".ve-line");
      if (!target?.dataset.line) {
        const line = this.host.lineCount - 1;
        const text = this.host.lineCache.peek(line) ?? "";
        return { line, col: charLen(text) };
      }
      const line = Number(target.dataset.line);
      const point = document.caretPositionFromPoint?.(cx, cy);
      const text = this.host.displayLineText(line);
      if (point?.offsetNode === target.firstChild) {
        return { line, col: u16ToChar(text, point.offset) };
      }
      const legacy = (document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      }).caretRangeFromPoint?.(cx, cy);
      if (legacy?.startContainer === target.firstChild) {
        return { line, col: u16ToChar(text, legacy.startOffset) };
      }
      return { line, col: this.posFromLineAndX(line, cx, text).col };
    }
    const rect = this.host.scroll.getBoundingClientRect();
    const rel = cy - rect.top;
    const line = this.host.scaleMode
      ? this.host.viewTopLine + Math.floor(rel / this.host.lineHeight)
      : Math.floor((rel + this.host.scroll.scrollTop) / this.host.lineHeight);
    const clamped = Math.max(0, Math.min(this.host.lineCount - 1, line));
    const s = this.host.lineCache.peek(clamped) !== undefined ? this.host.displayLineText(clamped) : undefined;
    return this.posFromLineAndX(clamped, cx, s);
  }

  private posFromLineAndX(line: number, cx: number, s: string | undefined): Pos {
    if (s === undefined) return { line, col: 0 };
    const lineEl = this.host.lineElem(line);
    if (!lineEl) return { line, col: 0 };
    const lr = lineEl.getBoundingClientRect();
    const col = this.host.xToCol(lineEl, s, cx - lr.left);
    return { line, col: Math.max(0, Math.min(charLen(s), col)) };
  }

  onContextMenu(e: MouseEvent, pos = this.host.posFromPoint(e.clientX, e.clientY)): void {
    e.preventDefault();
    if (pos && !this.host.sel.contains(pos)) this.host.moveTo(pos, false);
    this.host.focus();
    const [start, end] = this.host.sel.norm();
    const generation = this.host.documentGeneration;
    const revision = this.host.contentRevision;
    showEditorContextMenu({
      clientX: e.clientX,
      clientY: e.clientY,
      pos,
      readOnly: this.host.readOnly,
      externalFilePath: this.host.externalFilePath,
      registeredCommandPath: this.host.registeredCommandPath,
      hasSelection: this.host.sel.hasSel(),
      isMultiLineLinearSelection: !this.host.sel.blockBounds() && Boolean(selectedMultiLineRange(this.host.sel.anchor, this.host.sel.caret)),
      hasDiagramSupport: this.host.hasDiagramSupport,
      registeredCommandPorts: this.host.registeredCommandPorts,
      dispatch: (message, operation) => this.host.dispatch(message, operation),
      revealInExplorer: this.host.revealInExplorer,
      openInNewTab: this.host.openInNewTab,
      openInNewWindow: this.host.openInNewWindow,
      openAs: this.host.openAs,
      openExternally: this.host.openExternally,
      togglePreview: this.host.togglePreview,
      undo: (redo) => this.host.undo(redo),
      copy: (cut) => this.host.copy(cut),
      paste: () => this.host.paste(),
      deleteSelection: async () => { if (this.host.sel.hasSel()) await this.host.deleteSel(); },
      selectAll: () => this.host.selectAll(),
      insertText: (text) => this.host.insertText(text),
      editLinePrefixes: (action) => this.host.editLinePrefixes(action),
      editDiagramAt: (target) => this.host.editDiagramAt(target),
      getSelectedText: async () => (this.host.sel.blockBounds()
        ? (await this.host.blockText(generation, revision)) ?? ""
        : this.host.lineCache.textInRange(start, end)),
      getLinearSelectedText: () => this.host.lineCache.textInRange(start, end),
    });
  }

  onGutterContextMenu(e: MouseEvent): void {
    this.onContextMenu(e, { line: this.lineFromGutterY(e.clientY), col: 0 });
  }

  lineFromGutterY(cy: number): number {
    if (this.host.wrap) {
      for (const line of this.host.inner.querySelectorAll<HTMLElement>(".ve-line")) {
        const rect = line.getBoundingClientRect();
        if (cy >= rect.top && cy < rect.bottom) return Number(line.dataset.line);
      }
    }
    const rect = this.host.gutter.getBoundingClientRect();
    const rel = cy - rect.top;
    const line = this.host.scaleMode
      ? this.host.viewTopLine + Math.floor(rel / this.host.lineHeight)
      : Math.floor((rel + this.host.scroll.scrollTop) / this.host.lineHeight);
    return Math.max(0, Math.min(this.host.lineCount - 1, line));
  }

  onGutterMouseDown(e: MouseEvent): void {
    if (e.button !== 0 || this.host.busy) return;
    this.host.getDragCleanup()?.();
    e.preventDefault();
    this.host.focus();
    const generation = this.host.documentGeneration;
    const clicked = this.lineFromGutterY(e.clientY);
    const startLine = e.shiftKey ? this.host.sel.anchor.line : clicked;
    let revision = 0;
    const move = (ev: MouseEvent) => {
      if (generation !== this.host.documentGeneration) {
        cleanup();
        return;
      }
      const hit = document.elementFromPoint?.(ev.clientX, ev.clientY);
      if (!hit || !this.host.scroll.contains(hit) || hit.closest(".ve-gutter")) {
        update(this.lineFromGutterY(ev.clientY));
      } else {
        const pos = this.host.posFromPoint(ev.clientX, ev.clientY);
        if (pos) update(pos.line, pos);
      }
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", cancel);
      if (this.host.getDragCleanup() === cleanup) this.host.setDragCleanup(null);
    };
    const cancel = () => cleanup();
    const up = () => cleanup();
    this.host.setDragCleanup(cleanup);
    const update = (line: number, pos: Pos | null = null) => {
      if (generation !== this.host.documentGeneration) {
        cleanup();
        return;
      }
      const current = ++revision;
      const contentRev = this.host.contentRevision;
      this.host.dispatch("行選択を更新できませんでした", async () => {
        const wholeLines = !pos || pos.line === startLine;
        const lo = wholeLines ? Math.min(startLine, line) : startLine;
        const hi = wholeLines ? Math.max(startLine, line) : startLine;
        const end = hi + 1 < this.host.lineCount
          ? { line: hi + 1, col: 0 }
          : { line: hi, col: await this.host.lineCache.lineLength(hi) };
        if (current !== revision || generation !== this.host.documentGeneration || contentRev !== this.host.contentRevision) return;
        this.host.sel.anchor = wholeLines || pos!.line > startLine ? { line: lo, col: 0 } : end;
        this.host.moveTo(wholeLines ? end : pos!, true);
      });
    };
    update(clicked);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    window.addEventListener("blur", cancel);
  }
}
