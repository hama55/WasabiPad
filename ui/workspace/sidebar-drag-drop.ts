import { runAsyncBoundary } from "../shared/async-boundary";
import { isArchiveEntryPath } from "../shared/archive-path";
import { isDescendantPath } from "../shared/path";
import type { ContextTarget } from "./context-target";
import type { FileTreeDropRequest, FileTreeDropResult } from "./file-tree-drop";

export interface DragRowLike {
  kind: string;
  relPath: string;
}

interface PointerDrag {
  sourceRelPaths: string[];
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  moved: boolean;
  targetRelDir: string | null;
  cleanup: () => void;
}

const DRAG_SCROLL_EDGE = 40;
const DRAG_SCROLL_STEP = 12;
const DRAG_SCROLL_INTERVAL = 16;

export interface SidebarDragDropDeps {
  host: HTMLElement;
  tree: HTMLElement;
  getRows: () => readonly DragRowLike[];
  isSelected: (relPath: string) => boolean;
  getSelectedTargets: () => ContextTarget[];
  isMovable: (row: DragRowLike) => boolean;
  focusTree: () => void;
  setSuppressRowClick: (value: boolean) => void;
  onDropEntries: (request: FileTreeDropRequest) => Promise<FileTreeDropResult>;
  onUndoLastDrop: () => Promise<boolean>;
  reportTreeError: (error: unknown) => Promise<void>;
}

export class SidebarDragDropController {
  private dropTarget: HTMLElement | null = null;
  private pointerDrag: PointerDrag | null = null;
  private dragScrollTimer: number | null = null;
  private entryMoveInProgress = false;
  private managedDropUndo = false;

  constructor(private readonly deps: SidebarDragDropDeps) {}

  clearDropUndo() {
    this.managedDropUndo = false;
  }

  hasActiveOrUndoableDrop(): boolean {
    return this.managedDropUndo || this.entryMoveInProgress;
  }

  private dragSources(row: DragRowLike): string[] {
    const candidates = this.deps.isSelected(row.relPath)
      ? this.deps.getSelectedTargets()
      : [{ relPath: row.relPath, isDir: row.kind === "dir" }];
    const result: ContextTarget[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const comparable = candidate.relPath.replace(/\\/g, "/").toLocaleLowerCase("en-US");
      if (!comparable || seen.has(comparable)) continue;
      seen.add(comparable);
      if (result.some((parent) => parent.isDir && isDescendantPath(candidate.relPath, parent.relPath))) continue;
      for (let i = result.length - 1; i >= 0; i--) {
        if (candidate.isDir && isDescendantPath(result[i].relPath, candidate.relPath)) result.splice(i, 1);
      }
      result.push(candidate);
    }
    return result.map((candidate) => candidate.relPath);
  }

  private canDrop(sourceRelPaths: string[] | null, targetRelDir: string): sourceRelPaths is string[] {
    if (!sourceRelPaths?.length) return false;
    const target = targetRelDir.replace(/\\/g, "/").replace(/\/$/, "");
    return sourceRelPaths.every((sourceRelPath) => {
      if (isArchiveEntryPath(sourceRelPath)) return false;
      const source = sourceRelPath.replace(/\\/g, "/").replace(/\/$/, "");
      return !target || (source !== target && !target.startsWith(`${source}/`));
    });
  }

  private setDropTarget(target: HTMLElement) {
    if (this.dropTarget === target) return;
    this.clearDropTarget();
    this.dropTarget = target;
    target.classList.add("fv-drop-target");
  }

  private clearDropTarget(target?: HTMLElement) {
    if (target && this.dropTarget !== target) return;
    this.dropTarget?.classList.remove("fv-drop-target");
    this.dropTarget = null;
  }

  clearDragState() {
    this.pointerDrag?.cleanup();
    this.pointerDrag = null;
    this.clearDropTarget();
    this.deps.host.classList.remove("fv-drop-root");
    this.deps.host.classList.remove("fv-dragging");
    document.body.classList.remove("fv-dragging");
  }

  beginPointerDrag(row: DragRowLike, event: PointerEvent) {
    if (!this.deps.isMovable(row) || event.button !== 0 || event.isPrimary === false) return;
    const sourceRelPaths = this.dragSources(row);
    if (!sourceRelPaths.length) return;
    this.deps.focusTree();
    this.clearDragState();
    const onMove = (move: PointerEvent) => this.updatePointerDrag(move);
    const onEnd = (end: PointerEvent) => {
      this.pointerDrag?.cleanup();
      this.finishPointerDrag(end);
    };
    const onCancel = () => this.clearDragState();
    const onBlur = () => this.clearDragState();
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onBlur);
      this.stopDragAutoScroll();
    };
    this.pointerDrag = {
      sourceRelPaths,
      startX: event.clientX,
      startY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      moved: false,
      targetRelDir: null,
      cleanup,
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
  }

  private startDragAutoScroll() {
    if (this.dragScrollTimer !== null) return;
    this.dragScrollTimer = window.setInterval(
      () => this.autoScrollDuringDrag(),
      DRAG_SCROLL_INTERVAL,
    );
  }

  private stopDragAutoScroll() {
    if (this.dragScrollTimer === null) return;
    window.clearInterval(this.dragScrollTimer);
    this.dragScrollTimer = null;
  }

  private autoScrollDuringDrag() {
    const drag = this.pointerDrag;
    if (!drag?.moved) return;
    const rect = this.deps.tree.getBoundingClientRect();
    const maxScrollTop = Math.max(0, this.deps.tree.scrollHeight - this.deps.tree.clientHeight);
    if (!maxScrollTop) return;
    const delta = drag.clientY < rect.top + DRAG_SCROLL_EDGE
      ? -DRAG_SCROLL_STEP
      : drag.clientY > rect.bottom - DRAG_SCROLL_EDGE
        ? DRAG_SCROLL_STEP
        : 0;
    if (!delta) return;
    const previous = this.deps.tree.scrollTop;
    this.deps.tree.scrollTop = Math.max(0, Math.min(maxScrollTop, previous + delta));
    if (this.deps.tree.scrollTop !== previous) {
      this.updateDropTarget(drag.clientX, drag.clientY, drag.sourceRelPaths);
    }
  }

  private updatePointerDrag(event: PointerEvent) {
    const drag = this.pointerDrag;
    if (!drag) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
    drag.clientX = event.clientX;
    drag.clientY = event.clientY;
    drag.moved = true;
    event.preventDefault();
    document.body.classList.add("fv-dragging");
    this.deps.host.classList.add("fv-dragging");
    if (this.dragScrollTimer === null) this.startDragAutoScroll();
    this.updateDropTarget(event.clientX, event.clientY, drag.sourceRelPaths);
  }

  private updateDropTarget(x: number, y: number, sourceRelPaths: string[]) {
    const drag = this.pointerDrag;
    if (!drag) return;
    const target = this.pointerDropTarget(x, y, sourceRelPaths);
    drag.targetRelDir = target?.relPath ?? null;
    if (!target) {
      this.clearDropTarget();
      this.deps.host.classList.remove("fv-drop-root");
    } else if (target.element === this.deps.tree) {
      this.clearDropTarget();
      this.deps.host.classList.add("fv-drop-root");
    } else {
      this.deps.host.classList.remove("fv-drop-root");
      this.setDropTarget(target.element);
    }
  }

  private pointerDropTarget(x: number, y: number, sourceRelPaths: string[]): { relPath: string; element: HTMLElement } | null {
    const element = document.elementFromPoint(x, y);
    if (!(element instanceof Element)) return null;
    const rowElement = element.closest<HTMLElement>(".fv-row");
    const row = rowElement && this.deps.tree.contains(rowElement)
      ? this.deps.getRows().find((candidate) => candidate.kind === "dir" && candidate.relPath === rowElement.dataset.relPath)
      : undefined;
    if (row && rowElement && this.canDrop(sourceRelPaths, row.relPath)) return { relPath: row.relPath, element: rowElement };
    if (rowElement) return null;
    if (this.deps.host.contains(element) && !element.closest(".fv-toolbar, .ws-search, .fv-header") && this.canDrop(sourceRelPaths, "")) {
      return { relPath: "", element: this.deps.tree };
    }
    return null;
  }

  private finishPointerDrag(event: PointerEvent) {
    const drag = this.pointerDrag;
    if (!drag) return;
    if (drag.moved) this.updatePointerDrag(event);
    const targetRelDir = drag.targetRelDir;
    const shouldMove = drag.moved && targetRelDir !== null;
    this.clearDragState();
    if (!shouldMove) return;
    event.preventDefault();
    this.deps.setSuppressRowClick(true);
    window.setTimeout(() => { this.deps.setSuppressRowClick(false); }, 0);
    this.dropEntry({
      sourceRelPaths: drag.sourceRelPaths,
      targetRelDir,
      mode: event.ctrlKey ? "copy" : "move",
    });
  }

  private dropEntry(request: FileTreeDropRequest) {
    if (this.entryMoveInProgress) return;
    this.entryMoveInProgress = true;
    runAsyncBoundary(
      async () => {
        try {
          const result = await this.deps.onDropEntries(request);
          this.managedDropUndo = result.undoable;
        } finally {
          this.entryMoveInProgress = false;
        }
      },
      (error) => this.deps.reportTreeError(error),
    );
  }

  onBackButton(event: MouseEvent) {
    if (event.button !== 3 || (!this.managedDropUndo && !this.entryMoveInProgress)) return;
    event.preventDefault();
    event.stopPropagation();
    void this.undoLastFolderMove();
  }

  async undoLastFolderMove(): Promise<boolean> {
    if (!this.managedDropUndo || this.entryMoveInProgress) return false;
    this.entryMoveInProgress = true;
    try {
      const undone = await this.deps.onUndoLastDrop();
      if (undone) this.managedDropUndo = false;
      return undone;
    } catch (error) {
      await this.deps.reportTreeError(error);
      return false;
    } finally {
      this.entryMoveInProgress = false;
    }
  }
}
