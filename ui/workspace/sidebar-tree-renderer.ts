import type { TreeMetadata } from "../api";
import { isFindShortcut } from "../shared/commands";
import { runAsyncBoundary } from "../shared/async-boundary";
import { formatFileSize, formatTreeModifiedParts } from "../shared/format";
import { preventMiddleClickDefault } from "../shared/interaction-constants";
import { isGitPreviewPath } from "../shared/viewer-formats";
import { sizeBarPercent, type TreeSortColumn, type TreeSortState } from "../shared/tree-sort";

export type SidebarRowKind = "dir" | "file" | "archive" | "archiveDir" | "archiveEntry";

export interface SidebarRow {
  label: string;
  relPath: string;
  depth: number;
  kind: SidebarRowKind;
  expanded: boolean;
  childrenLoaded: boolean;
  isLink?: boolean;
  linkTarget?: string;
}

export const ROW_GLYPHS: Record<SidebarRowKind, [string, string]> = {
  dir: ["📁", "🗂️"],
  archive: ["›", "⌄"],
  archiveDir: ["📁", "🗂️"],
  file: ["📄", "📄"],
  archiveEntry: ["", ""],
};

export function isExpandable(row: SidebarRow): boolean {
  return row.kind === "dir" || row.kind === "archive" || row.kind === "archiveDir";
}

export function isMovable(row: SidebarRow): boolean {
  return !!row.relPath && (row.kind === "dir" || row.kind === "file" || row.kind === "archive");
}

export function isGitRow(row: SidebarRow): boolean {
  return (row.kind === "file" || row.kind === "dir") && isGitPreviewPath(row.relPath);
}

export interface FolderTreeRenderOptions {
  viewKind: "folder" | "archive" | null;
  rows: SidebarRow[];
  visibleIndices: number[];
  metadata: ReadonlyMap<string, TreeMetadata>;
  selected: ReadonlySet<string>;
  renamingRelPath: string | null;
  showModified: boolean;
  showSize: boolean;
  sort: TreeSortState;
  isCut?: (relPath: string) => boolean;
  isRowClickSuppressed: () => boolean;
  onToggleSort: (column: TreeSortColumn) => void;
  onBeginPointerDrag: (row: SidebarRow, event: PointerEvent) => void;
  onFocusWorkspaceSearch: () => void;
  onFinishRename: (relPath: string, value: string, cancel: boolean) => void;
  onFocusTree: () => void;
  onSelectWithModifier: (row: SidebarRow, range: boolean, additive: boolean) => void;
  onActivateRow: (row: SidebarRow, newTab: boolean) => void;
  onRowContextMenu: (row: SidebarRow, clientX: number, clientY: number) => void;
  onError: (error: unknown) => Promise<void>;
}

export function buildColumnHeader(
  sort: TreeSortState,
  showModified: boolean,
  showSize: boolean,
  onToggleSort: (column: TreeSortColumn) => void,
): HTMLElement {
  const header = document.createElement("div");
  header.className = "fv-header";
  header.setAttribute("role", "row");
  const makeColumn = (column: TreeSortColumn, label: string, className: string) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `fv-header-col ${className}`;
    button.dataset.sortColumn = column;
    const active = sort.column === column;
    if (active) {
      button.setAttribute("aria-sort", sort.direction === "asc" ? "ascending" : "descending");
      button.dataset.sortDir = sort.direction;
    }
    const text = document.createElement("span");
    text.textContent = label;
    button.appendChild(text);
    if (active) {
      const indicator = document.createElement("span");
      indicator.className = "fv-header-indicator";
      indicator.setAttribute("aria-hidden", "true");
      indicator.textContent = sort.direction === "asc" ? "▲" : "▼";
      button.appendChild(indicator);
    }
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onToggleSort(column);
    });
    return button;
  };
  header.appendChild(makeColumn("name", "名前", "fv-header-name"));
  if (showModified || showSize) {
    const meta = document.createElement("div");
    meta.className = "fv-header-meta";
    if (showModified) meta.appendChild(makeColumn("modified", "更新日時", "fv-header-modified"));
    if (showSize) meta.appendChild(makeColumn("size", "サイズ", "fv-header-size"));
    header.appendChild(meta);
  }
  return header;
}

export function buildFolderTreeFragment(options: FolderTreeRenderOptions): DocumentFragment {
  const frag = document.createDocumentFragment();
  const rows = document.createElement("div");
  rows.className = "fv-folder-rows";
  if (options.viewKind === "folder") {
    rows.appendChild(buildColumnHeader(options.sort, options.showModified, options.showSize, options.onToggleSort));
  }
  const groups = new Map<string, { oldest: number; newest: number; minSize: number; maxSize: number }>();
  for (const i of options.visibleIndices) {
    const row = options.rows[i];
    const value = options.metadata.get(row.relPath);
    if (!value || value.incomplete) continue;
    const parent = row.relPath.replace(/[\\/][^\\/]*$/, "");
    const key = parent === row.relPath ? "" : parent;
    const group = groups.get(key) ?? { oldest: Infinity, newest: -Infinity, minSize: Infinity, maxSize: -Infinity };
    if (value.modified != null) {
      group.oldest = Math.min(group.oldest, value.modified);
      group.newest = Math.max(group.newest, value.modified);
    }
    if (row.kind !== "dir" && !value.is_link && !row.isLink) {
      group.minSize = Math.min(group.minSize, value.size);
      group.maxSize = Math.max(group.maxSize, value.size);
    }
    groups.set(key, group);
  }
  for (const i of options.visibleIndices) {
    const r = options.rows[i];
    const div = document.createElement("div");
    div.className = "fv-row"
      + (options.selected.has(r.relPath) ? " sel" : "")
      + (options.isCut?.(r.relPath) ? " fv-cut" : "")
      + (isMovable(r) ? " fv-draggable" : "");
    div.dataset.relPath = r.relPath;
    div.style.paddingLeft = `${r.depth * 14 + 4}px`;
    if (isMovable(r)) {
      div.addEventListener("pointerdown", (event) => options.onBeginPointerDrag(r, event));
    }

    const arrow = document.createElement("span");
    arrow.className = "fv-arrow";
    arrow.textContent = ROW_GLYPHS[r.kind][r.expanded ? 1 : 0];
    div.appendChild(arrow);
    if (options.renamingRelPath === r.relPath) {
      const input = document.createElement("input");
      input.className = "fv-rename-input";
      input.dataset.relPath = r.relPath;
      input.value = r.label;
      input.spellcheck = false;
      input.addEventListener("click", (event) => event.stopPropagation());
      input.addEventListener("pointerdown", (event) => event.stopPropagation());
      input.addEventListener("keydown", (event) => {
        if (isFindShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
          options.onFocusWorkspaceSearch();
          return;
        }
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          options.onFinishRename(r.relPath, input.value, false);
        } else if (event.key === "Escape") {
          event.preventDefault();
          options.onFinishRename(r.relPath, input.value, true);
        }
      });
      div.appendChild(input);
    } else {
      if (r.isLink) div.classList.add("fv-link");
      div.title = r.isLink && r.linkTarget ? `${r.label} → ${r.linkTarget}` : r.label;
      const name = document.createElement("span");
      name.className = "fv-name";
      if (r.isLink) {
        name.append(document.createTextNode(r.label));
        const badge = document.createElement("span");
        badge.className = "fv-link-badge";
        badge.setAttribute("aria-hidden", "true");
        badge.textContent = "↗";
        name.appendChild(badge);
      } else {
        name.textContent = r.label;
      }
      div.appendChild(name);
      if (
        options.viewKind === "folder"
        && r.kind !== "archiveDir"
        && r.kind !== "archiveEntry"
        && (options.showModified || options.showSize)
      ) {
        const metadata = options.metadata.get(r.relPath);
        const details = document.createElement("span");
        details.className = "fv-metadata";
        const status = !metadata ? "集計中…" : metadata.incomplete ? "一部取得不可" : null;
        const parent = r.relPath.replace(/[\\/][^\\/]*$/, "");
        const group = groups.get(parent === r.relPath ? "" : parent);
        if (options.showModified) {
          const modified = document.createElement("span");
          modified.className = "fv-modified";
          if (status) modified.textContent = status;
          else if (metadata?.modified != null) {
            const { date: dateText, time: timeText } = formatTreeModifiedParts(metadata.modified);
            const datePart = document.createElement("span");
            datePart.className = "fv-modified-date";
            datePart.textContent = dateText;
            const timePart = document.createElement("span");
            timePart.className = "fv-modified-time";
            timePart.textContent = timeText;
            const value = document.createElement("span");
            value.className = "fv-modified-value";
            value.append(datePart, document.createTextNode(" "), timePart);
            modified.append(value);
          }
          if (!status && metadata?.modified != null && group) {
            const millisecondsPerDay = 86_400_000;
            const range = Math.log1p((group.newest - group.oldest) / millisecondsPerDay);
            const age = Math.log1p((group.newest - metadata.modified) / millisecondsPerDay);
            modified.style.setProperty("--bar-width", `${range === 0 ? 100 : age / range * 100}%`);
          }
          details.append(modified);
        }
        if (options.showSize) {
          const size = document.createElement("span");
          size.className = "fv-size";
          size.textContent = r.kind === "dir"
            ? metadata?.child_count == null ? "—" : metadata.child_count >= 100 ? "100件以上" : `${metadata.child_count}件`
            : status ?? (metadata?.is_link ? "—" : formatFileSize(metadata!.size));
          if (
            r.kind !== "dir"
            && !status
            && metadata
            && !metadata.is_link
            && !r.isLink
            && group
            && group.minSize <= group.maxSize
          ) {
            size.style.setProperty("--bar-width", `${sizeBarPercent(metadata.size, group.minSize, group.maxSize)}%`);
          }
          details.append(size);
        }
        div.appendChild(details);
      }
    }

    div.addEventListener("click", (e) => {
      if (options.isRowClickSuppressed()) return;
      options.onFocusTree();
      if (e.ctrlKey || e.shiftKey) {
        options.onSelectWithModifier(r, e.shiftKey, e.ctrlKey);
        return;
      }
      runAsyncBoundary(
        () => options.onActivateRow(r, false),
        options.onError,
      );
    });
    div.addEventListener("mousedown", preventMiddleClickDefault);
    div.addEventListener("auxclick", (e) => {
      if (!preventMiddleClickDefault(e)) return;
      runAsyncBoundary(
        () => options.onActivateRow(r, true),
        options.onError,
      );
    });
    if (r.kind !== "archiveEntry" && r.kind !== "archiveDir") {
      // archiveEntry/archiveDir はアーカイブ内の仮想エントリなので、実ファイル向けの
      // 名前変更/エクスプローラ表示メニューの対象にしない
      div.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        options.onRowContextMenu(r, e.clientX, e.clientY);
      });
    }
    rows.appendChild(div);
  }
  frag.appendChild(rows);
  const bottomPadding = document.createElement("div");
  bottomPadding.className = "fv-tree-bottom-padding";
  bottomPadding.setAttribute("aria-hidden", "true");
  frag.appendChild(bottomPadding);
  if (options.rows.some(isMovable)) {
    const rootDrop = document.createElement("div");
    rootDrop.className = "fv-root-drop";
    rootDrop.textContent = "↥ フォルダ直下へ移動";
    frag.appendChild(rootDrop);
  }
  return frag;
}
