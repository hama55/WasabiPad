import type { EditManyItem, FolderEntry, WorkspaceSearchOptions, WorkspaceSearchResult } from "../api";
import {
  WorkspaceSearchPanel,
  type WorkspaceSearchPorts,
  type WorkspaceSearchViewState,
} from "./workspace-search-panel";
import { archiveEntryPath, isArchiveEntryPath, splitArchiveEntryPath } from "./archive-path";
import type { ContextTarget } from "./context-target";
import { preventMiddleClickDefault } from "../shared/interaction-constants";
import { iconButton } from "../shared/icon-button";
import { getSetting, setSetting } from "../settings/settings";
import type { TreeMetadata } from "../api";
import { runAsyncBoundary } from "../shared/async-boundary";
import {
  comparableDocumentPath,
  isDescendantPath,
  isSameOrDescendantDocumentPath,
  joinWindowsRoot,
} from "../shared/path";
import { pathSegments, type BreadcrumbSegment } from "../shared/addressbar";
import type { FileTreeDropRequest, FileTreeDropResult } from "./file-tree-drop";
import { clampSearchOptions } from "./workspace-search-options";
import { isFindShortcut } from "../editor/commands";
import { formatTreeModifiedParts } from "../shared/format";
import { isGitPreviewPath } from "../viewer/viewer-formats";
import {
  DEFAULT_TREE_SORT,
  nextTreeSort,
  normalizeTreeSortForColumns,
  sizeBarPercent,
  sortTreeRows,
  type TreeSortColumn,
  type TreeSortState,
} from "./tree-sort";
export type { ContextTarget } from "./context-target";
export type SidebarFileCommand = "copy" | "cut" | "paste" | "rename" | "delete" | "undo" | "redo";

// フォルダ/ZIP/Excelのエントリ名 ("sub/a.txt" 形式) からツリーを構築して表示。
// 実データは backend が保持し、選択時に relPath を親へ通知するだけ。
// 検索の窓と結果は WorkspaceSearchPanel が持ち、ここは置き場を貸すだけ。
//
// zip/xlsx/xls は "archive" 種別の葉として表示し、中身は展開ボタンを押すまで取得しない。
// 展開後に挿入される内部フォルダ行は "archiveDir"、葉は "archiveEntry"
// (相対パスは "アーカイブのrelPath::エントリ名")。
type RowKind = "dir" | "file" | "archive" | "archiveDir" | "archiveEntry";

interface Row {
  label: string;
  relPath: string; // フォルダルートからの相対パス ("sub" や "sub/a.txt")、archive内は "data.zip::Sheet1" 形式
  depth: number;
  kind: RowKind;
  expanded: boolean;
  childrenLoaded: boolean; // dir/archive の子一覧を取得済みか
  isLink?: boolean;
  linkTarget?: string;
}

export interface SidebarViewState {
  kind: "folder" | "archive" | null;
  expandedRelPaths: string[];
  search: WorkspaceSearchViewState | null;
  fileTreeWidth?: number;
  fileTreeSort?: TreeSortState;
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

function formatFileSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString(undefined, { maximumFractionDigits: unit === 0 ? 0 : 1 })} ${units[unit]}`;
}

// 行頭の記号 [閉じているとき, 開いているとき]。種別を足したらここも足りなくなる
// (Record なので、足し忘れは型が落とす)。
const ROW_GLYPHS: Record<RowKind, [string, string]> = {
  dir: ["📁", "🗂️"],
  archive: ["›", "⌄"],
  archiveDir: ["📁", "🗂️"],
  file: ["📄", "📄"],
  archiveEntry: ["", ""],
};

// サイドバーが外界へ出す依頼。IPC も文書状態もここより先は知らない。
// 検索の依頼 (onSearch / onCancel / onOpen / onOptionsChange) は
// WorkspaceSearchPanel のもので、ここはそのまま素通しする。
export interface SidebarPorts extends Omit<WorkspaceSearchPorts, "onViewChange" | "onContextMenu" | "getModified"> {
  onSelect: (relPath: string, newTab: boolean) => void | Promise<boolean | void>;
  onClearSelection?: () => boolean | Promise<boolean>;
  onGitPreview?: (relPath: string) => void | Promise<void>;
  onContextMenu: (x: number, y: number, target: ContextTarget | null, selected?: ContextTarget[]) => void;
  onFileCommand?: (command: SidebarFileCommand, selected: ContextTarget[]) => void | Promise<void>;
  onRenameEntry?: (relPath: string, newName: string) => void | Promise<void>;
  isCut?: (relPath: string) => boolean;
  onExpandArchive: (relPath: string) => Promise<string[]>;
  onExpandFolder: (relDir: string) => Promise<FolderEntry[]>;
  onFolderMetadata?: (paths: string[], includeCounts: boolean) => Promise<TreeMetadata[]>;
  onAutoFitChange?: (enabled: boolean, width: number) => void;
  onSortChange?: (sort: TreeSortState) => void;
  onDropEntries: (request: FileTreeDropRequest) => Promise<FileTreeDropResult>;
  onUndoLastDrop: () => Promise<boolean>;
  onTreeError: (error: unknown) => Promise<void>;
  onExpandedLinkLost?: (collapsedRelPaths: string[]) => void;
}

export class Sidebar {
  private host: HTMLElement;
  private tree: HTMLElement;
  private createActions: HTMLElement;
  private panel: WorkspaceSearchPanel;
  private rows: Row[] = [];
  private expansionRevision = new WeakMap<Row, number>();
  private sel: string | null = null; // 選択中の relPath
  private selected = new Set<string>();
  private selectionAnchor: string | null = null;
  private selectionRequest = 0;
  private openRequest = 0;
  private pendingOpenPrevious: string | null | undefined = undefined;
  private refreshRequest = 0;
  private treeStructureGeneration = 0;
  private activeTreeOps = 0;
  private keyboardFocusLock = false;
  private keyboardFocusRequests = new Set<number>();
  private readonly domListeners = new AbortController();
  private onSelect: (relPath: string, newTab: boolean) => void | Promise<boolean | void>;
  private onGitPreview?: SidebarPorts["onGitPreview"];
  private onContextMenu: (x: number, y: number, target: ContextTarget | null, selected?: ContextTarget[]) => void;
  private onFileCommand?: (command: SidebarFileCommand, selected: ContextTarget[]) => void | Promise<void>;
  private onRenameEntry?: (relPath: string, newName: string) => void | Promise<void>;
  private isCut?: (relPath: string) => boolean;
  private onExpandArchive: (relPath: string) => Promise<string[]>;
  private onExpandFolder: (relDir: string) => Promise<FolderEntry[]>;
  private onDropEntries: (request: FileTreeDropRequest) => Promise<FileTreeDropResult>;
  private onUndoLastDrop: () => Promise<boolean>;
  private onTreeError: (error: unknown) => Promise<void>;
  private onExpandedLinkLost?: SidebarPorts["onExpandedLinkLost"];
  private dropTarget: HTMLElement | null = null;
  private pointerDrag: PointerDrag | null = null;
  private suppressRowClick = false;
  private managedDropUndo = false;
  private entryMoveInProgress = false;
  private workspaceRoot: string | null = null;
  private viewKind: SidebarViewState["kind"] = null;
  private defaultSearchOptions: WorkspaceSearchOptions;
  private dragScrollTimer: number | null = null;
  private renamingRelPath: string | null = null;
  private metadata = new Map<string, TreeMetadata>();
  private metadataGeneration = 0;
  private searchMetadataGeneration = -1;
  private searchMetadataRequested = new Set<string>();
  private metadataRunning: number | null = null;
  private metadataPending = false;
  private metadataRefreshAll = false;
  private showModified = getSetting("treeShowModified");
  private showSize = getSetting("treeShowSize");
  private showModifiedInput!: HTMLInputElement;
  private showSizeInput!: HTMLInputElement;
  private onFolderMetadata?: SidebarPorts["onFolderMetadata"];
  private onAutoFitChange?: SidebarPorts["onAutoFitChange"];
  private onSortChange?: SidebarPorts["onSortChange"];
  private searchToggleButton: HTMLButtonElement;
  private sort: TreeSortState = { ...DEFAULT_TREE_SORT };
  private autoFit = getSetting("treeAutoFitWidth");
  private autoFitInput: HTMLInputElement;

  constructor(host: HTMLElement, ports: SidebarPorts, searchOptions: WorkspaceSearchOptions) {
    this.host = host;
    this.defaultSearchOptions = clampSearchOptions(searchOptions);
    this.onSelect = ports.onSelect;
    this.onGitPreview = ports.onGitPreview;
    this.onContextMenu = ports.onContextMenu;
    this.onFileCommand = ports.onFileCommand;
    this.onRenameEntry = ports.onRenameEntry;
    this.isCut = ports.isCut;
    this.onExpandArchive = ports.onExpandArchive;
    this.onExpandFolder = ports.onExpandFolder;
    this.onFolderMetadata = ports.onFolderMetadata;
    this.onAutoFitChange = ports.onAutoFitChange;
    this.onSortChange = ports.onSortChange;
    this.onDropEntries = ports.onDropEntries;
    this.onUndoLastDrop = ports.onUndoLastDrop;
    this.onTreeError = ports.onTreeError;
    this.onExpandedLinkLost = ports.onExpandedLinkLost;
    this.panel = new WorkspaceSearchPanel(searchOptions, {
      onSearch: ports.onSearch,
      onCancel: ports.onCancel,
      onCancelError: ports.onCancelError,
      onError: ports.onError,
      onOpen: ports.onOpen,
      onReplace: ports.onReplace,
      onClear: ports.onClear,
      onClose: (hadFocus) => {
        if (hadFocus) this.focusTree();
      },
      onOptionsChange: (options) => {
        this.defaultSearchOptions = clampSearchOptions(options);
        ports.onOptionsChange(options);
      },
      onContextMenu: (x, y, target) => this.onContextMenu(x, y, target, [target]),
      getModified: (relPath) => this.metadata.get(relPath)?.modified ?? null,
      onViewChange: () => this.render(),
    });
    this.tree = document.createElement("div");
    this.tree.className = "fv-tree";
    this.syncAutoFitClass();
    this.tree.tabIndex = 0;
    this.tree.addEventListener("keydown", (event) => this.onTreeKeyDown(event));
    this.tree.addEventListener("click", (event) => {
      const target = event.target;
      if (this.panel.showing || this.renamingRelPath || !(target instanceof Element)
        || !(target === this.tree || target.matches(".fv-folder-rows, .fv-tree-bottom-padding"))) return;
      const request = ++this.selectionRequest;
      this.invalidateOpenRequests();
      runAsyncBoundary(async () => {
        if (ports.onClearSelection && !await ports.onClearSelection()) return;
        if (request !== this.selectionRequest) return;
        this.sel = null;
        this.selected.clear();
        this.selectionAnchor = null;
        this.render();
      }, (error) => this.reportTreeError(error));
    });
    this.host.addEventListener("mousedown", (event) => this.onBackButton(event), true);
    this.host.addEventListener("auxclick", (event) => this.onBackButton(event), true);
    document.addEventListener("pointerdown", (event) => {
      if (!this.keyboardFocusLock) return;
      const target = event.target;
      if (!(target instanceof Node) || !this.tree.contains(target)) this.keyboardFocusLock = false;
    }, { capture: true, signal: this.domListeners.signal });
    const toolbar = document.createElement("div");
    toolbar.className = "fv-toolbar";
    const runToolbarAction = (operation: () => void | Promise<unknown>) => runAsyncBoundary(
      operation,
      (error) => this.reportTreeError(error),
    );
    const fold = iconButton("fv-fold", "⊟", "すべて折りたたむ");
    fold.addEventListener("click", () => runToolbarAction(() => this.collapseAll()));
    const unfold = iconButton("fv-unfold", "⊞", "すべて開く");
    unfold.addEventListener("click", () => runToolbarAction(() => this.expandAllFolder("")));
    this.searchToggleButton = iconButton("fv-search-toggle", "🔍", "ファイルツリー検索");
    this.searchToggleButton.hidden = true;
    this.searchToggleButton.setAttribute("aria-expanded", "false");
    this.searchToggleButton.addEventListener("click", () => runToolbarAction(() => this.toggleWorkspaceSearch()));
    toolbar.append(fold, unfold, this.searchToggleButton);
    this.createActions = document.createElement("div");
    this.createActions.className = "fv-create-actions";
    for (const [label, key] of [["更新日時", "treeShowModified"], ["サイズ", "treeShowSize"]] as const) {
      const wrapper = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.setAttribute("aria-label", label);
      input.checked = getSetting(key);
      if (key === "treeShowModified") this.showModifiedInput = input;
      else this.showSizeInput = input;
      input.addEventListener("change", () => {
        setSetting(key, input.checked);
        this.applyMetadataDisplay(getSetting("treeShowModified"), getSetting("treeShowSize"));
      });
      wrapper.append(input, document.createTextNode(label));
      this.createActions.append(wrapper);
    }
    const fitLabel = document.createElement("label");
    this.autoFitInput = document.createElement("input");
    this.autoFitInput.type = "checkbox";
    this.autoFitInput.setAttribute("aria-label", "幅を自動調整");
    this.autoFitInput.checked = this.autoFit;
    this.autoFitInput.addEventListener("change", () => this.setAutoFit(this.autoFitInput.checked));
    fitLabel.append(this.autoFitInput, document.createTextNode("幅を自動調整"));
    this.createActions.append(fitLabel);
    this.host.append(toolbar, this.panel.bar, this.tree, this.createActions);
    this.host.addEventListener("contextmenu", (e) => {
      if (e.target !== this.host && e.target !== this.tree
        && !(e.target instanceof Element && (e.target.closest(".fv-tree-bottom-padding") || e.target.matches(".fv-folder-rows")))) return;
      e.preventDefault();
      this.onContextMenu(e.clientX, e.clientY, null, []);
    });
  }

  setWorkspaceSearch(folderRoot: string | null) {
    this.selectionRequest++;
    this.refreshRequest++;
    this.treeStructureGeneration++;
    this.invalidateOpenRequests();
    if (folderRoot !== this.workspaceRoot) {
      this.managedDropUndo = false;
      this.sort = { ...DEFAULT_TREE_SORT };
    }
    this.workspaceRoot = folderRoot;
    this.metadataGeneration++;
    this.metadata.clear();
    this.viewKind = folderRoot === null ? null : "folder";
    this.panel.setFolderRoot(folderRoot);
  }

  focusWorkspaceSearch() {
    if (this.viewKind !== "folder") return;
    this.panel.open(true);
  }

  private toggleWorkspaceSearch() {
    if (this.viewKind !== "folder") return;
    if (this.panel.opened) this.panel.close();
    else this.panel.open(true);
  }

  refreshWorkspaceSearch(relPath: string, edits: EditManyItem[]) {
    this.panel.refreshAfterDocumentChange(relPath, edits);
  }

  setSearchOptions(options: WorkspaceSearchOptions) {
    this.defaultSearchOptions = clampSearchOptions(options);
    this.panel.setSearchOptions(options);
  }

  captureViewState(): SidebarViewState {
    return {
      kind: this.viewKind,
      expandedRelPaths: this.rows.filter((row) => isExpandable(row) && row.expanded).map((row) => row.relPath),
      search: this.viewKind === "folder" ? this.panel.captureViewState() : null,
      ...(this.viewKind === "folder" ? { fileTreeSort: { ...this.sort } } : {}),
    };
  }

  resetViewState() {
    this.selectionRequest++;
    this.refreshRequest++;
    this.treeStructureGeneration++;
    this.invalidateOpenRequests();
    this.panel.resetViewState(this.defaultSearchOptions);
    this.sort = { ...DEFAULT_TREE_SORT };
    this.workspaceRoot = null;
    this.viewKind = null;
    this.rows = [];
    this.sel = null;
    this.selected.clear();
    this.selectionAnchor = null;
    this.render();
  }

  async restoreViewState(state: SidebarViewState | null): Promise<void> {
    if (!state) return;
    if (this.viewKind === "folder") {
      if (state.fileTreeSort) {
        const normalized = normalizeTreeSortForColumns(state.fileTreeSort, this.showModified, this.showSize);
        this.sort = normalized;
        this.rows = sortTreeRows(this.rows, this.sort, this.metadata);
        if (normalized.column !== state.fileTreeSort.column || normalized.direction !== state.fileTreeSort.direction) {
          this.onSortChange?.({ ...this.sort });
        }
      } else if (state.kind === "folder") {
        this.sort = { ...DEFAULT_TREE_SORT };
        this.rows = sortTreeRows(this.rows, this.sort, this.metadata);
      }
    }
    if (state.kind === null || state.kind !== this.viewKind) {
      if (this.viewKind === "folder") this.render();
      return;
    }
    const request = ++this.selectionRequest;
    const paths = [...state.expandedRelPaths].sort((a, b) => pathDepth(a) - pathDepth(b));
    this.activeTreeOps++;
    try {
      for (const relPath of paths) {
        if (request !== this.selectionRequest) return;
        const row = this.rows.find((candidate) => candidate.relPath === relPath);
        if (!row || !isExpandable(row)) continue;
        const revision = this.expansionRevision.get(row) ?? 0;
        let loaded = false;
        try {
          loaded = await this.ensureChildrenLoaded(row, request);
        } catch {
          row.expanded = false;
          row.childrenLoaded = false;
          continue;
        }
        if (request !== this.selectionRequest) return;
        if (!loaded) continue;
        if ((this.expansionRevision.get(row) ?? 0) === revision && !row.expanded) {
          row.expanded = true;
          this.treeStructureGeneration++;
        }
      }
      if (state.kind === "folder" && state.search) {
        const search = await this.filterSearchViewState(state.search, request);
        if (request !== this.selectionRequest || !search) return;
        this.panel.restoreViewState(search);
      }
      if (request === this.selectionRequest) this.render();
    } finally {
      this.activeTreeOps--;
    }
  }

  private async filterSearchViewState(
    snapshot: WorkspaceSearchViewState,
    request: number,
  ): Promise<WorkspaceSearchViewState | null> {
    const existence = new Map<string, Promise<Set<string>>>();
    const filter = async (results: WorkspaceSearchResult[]): Promise<WorkspaceSearchResult[] | null> => {
      const kept: WorkspaceSearchResult[] = [];
      for (const result of results) {
        if (request !== this.selectionRequest) return null;
        if (await this.searchResultExists(result.rel_path, existence)) kept.push(result);
      }
      return kept;
    };

    const partial = await filter(snapshot.partial);
    if (!partial) return null;
    let outcome = snapshot.outcome;
    if (outcome && typeof outcome === "object") {
      const results = await filter(outcome.results);
      if (!results) return null;
      outcome = { ...outcome, results };
    }
    return { ...snapshot, outcome, partial };
  }

  private searchResultExists(
    relPath: string,
    existence: Map<string, Promise<Set<string>>>,
  ): Promise<boolean> {
    const normalized = normalizeRelPath(relPath);
    if (!normalized) return Promise.resolve(false);
    const archive = splitArchiveEntryPath(normalized);
    if (archive) {
      const archiveRelPath = normalizeRelPath(archive.archiveRelPath);
      const entryName = normalizeRelPath(archive.entryName);
      if (!archiveRelPath || !entryName) return Promise.resolve(false);
      const key = `archive:${archiveRelPath.toLowerCase()}`;
      const names = existence.get(key) ?? this.onExpandArchive(archiveRelPath)
        .then((entries) => new Set(entries.map(normalizeRelPath)));
      existence.set(key, names);
      return names.then((available) => available.has(entryName));
    }

    const parent = parentRelPath(normalized);
    const name = normalized.slice(parent ? parent.length + 1 : 0);
    const key = `folder:${parent.toLowerCase()}`;
    const names = existence.get(key) ?? this.onExpandFolder(parent)
      .then((entries) => new Set(entries.map((entry) => pathKey(entry.name))));
    existence.set(key, names);
    return names.then((available) => available.has(pathKey(name)));
  }

  refreshFileOperationState() {
    this.render();
  }

  clearFolderMoveUndo() {
    this.managedDropUndo = false;
  }

  acceptSearchBatch(searchId: number, results: WorkspaceSearchResult[]) {
    this.panel.acceptBatch(searchId, results);
  }

  // "sub/a.txt" 形式の名前一覧からディレクトリ見出し+葉の行を組み立てる。
  // relPrefix はアーカイブ内エントリの親パス。直接開いた書庫では空文字。
  private buildRows(names: string[], depth: number, relPrefix: string, leafKindOf: (name: string) => RowKind): Row[] {
    const rows: Row[] = [];
    const relPathOf = (name: string) => archiveEntryPath(relPrefix, name);
    let prevDirs: string[] = [];
    names.forEach((name) => {
      const parts = name.split("/");
      const dirs = parts.slice(0, -1);
      // 直前と共通の親ディレクトリはスキップし、新規分だけ見出し行を挿入
      let common = 0;
      while (common < dirs.length && common < prevDirs.length && dirs[common] === prevDirs[common]) common++;
      for (let d = common; d < dirs.length; d++) {
        rows.push({
          label: dirs[d],
          relPath: relPathOf(dirs.slice(0, d + 1).join("/")),
          depth: depth + d,
          kind: "archiveDir",
          expanded: false,
          childrenLoaded: true,
        });
      }
      rows.push({
        label: parts[parts.length - 1],
        relPath: relPathOf(name),
        depth: depth + dirs.length,
        kind: leafKindOf(name),
        expanded: false,
        childrenLoaded: false,
      });
      prevDirs = dirs;
    });
    return rows;
  }

  // フォルダの直下だけを表示する。ファイルは自動選択しない。
  setEntries(entries: FolderEntry[]) {
    this.viewKind = "folder";
    this.renamingRelPath = null;
    this.selectionRequest++;
    this.refreshRequest++;
    this.treeStructureGeneration++;
    this.invalidateOpenRequests();
    this.metadataGeneration++;
    this.metadata.clear();
    this.rows = sortTreeRows(this.folderRows(entries, 0, ""), this.sort, this.metadata);
    this.refreshMetadata();
    this.sel = null;
    this.selected.clear();
    this.selectionAnchor = null;
    this.render();
  }

  async refreshFolderEntries() {
    if (this.renamingRelPath || this.activeTreeOps > 0 || this.viewKind !== "folder") return;
    const request = ++this.refreshRequest;
    const structureGen = this.treeStructureGeneration;
    const oldRows = [...this.rows];
    const oldTreeState = oldRows.map(row => ({ expanded: row.expanded, childrenLoaded: row.childrenLoaded }));
    const oldByPath = new Map(oldRows.map((row) => [row.relPath, row]));
    const archiveChildren = new Map<string, Row[]>();
    for (let i = 0; i < oldRows.length; i++) {
      const row = oldRows[i];
      if (row.kind !== "archive" || !row.childrenLoaded) continue;
      const children: Row[] = [];
      for (let j = i + 1; j < oldRows.length && oldRows[j].depth > row.depth; j++) children.push(oldRows[j]);
      archiveChildren.set(row.relPath, children);
    }

    const lostLinks: string[] = [];
    const rebuild = async (entries: FolderEntry[], depth: number, parent: string): Promise<Row[]> => {
      const rows = sortTreeRows(this.folderRows(entries, depth, parent), this.sort, this.metadata);
      const groups = await Promise.all(rows.map(async (row) => {
        const old = oldByPath.get(row.relPath);
        if (!old || old.kind !== row.kind) return [row];
        row.expanded = old.expanded;
        row.childrenLoaded = old.childrenLoaded;
        if (row.kind === "dir" && row.childrenLoaded) {
          try {
            const children = await this.onExpandFolder(row.relPath);
            return [row, ...await rebuild(children, depth + 1, row.relPath)];
          } catch {
            row.expanded = false;
            row.childrenLoaded = false;
            if (row.isLink) lostLinks.push(row.relPath);
            return [row];
          }
        }
        if (row.kind === "archive" && row.childrenLoaded) return [row, ...(archiveChildren.get(row.relPath) ?? [])];
        return [row];
      }));
      return groups.flat();
    };

    const rows = await rebuild(await this.onExpandFolder(""), 0, "");
    if (
      request !== this.refreshRequest
      || structureGen !== this.treeStructureGeneration
      || this.activeTreeOps > 0
      || this.viewKind !== "folder"
      || this.renamingRelPath
      || this.rows.length !== oldRows.length
      || oldRows.some((row, i) => this.rows[i] !== row || row.expanded !== oldTreeState[i].expanded || row.childrenLoaded !== oldTreeState[i].childrenLoaded)
    ) return;
    const changed = rows.length !== oldRows.length || rows.some((row, i) => {
      const old = oldRows[i];
      return !old
        || row.relPath !== old.relPath
        || row.kind !== old.kind
        || row.depth !== old.depth
        || row.label !== old.label
        || row.expanded !== old.expanded
        || row.childrenLoaded !== old.childrenLoaded
        || Boolean(row.isLink) !== Boolean(old.isLink)
        || row.linkTarget !== old.linkTarget;
    });
    if (changed) this.rows = rows;
    const currentRows = new Map(rows.map(row => [row.relPath, row]));
    for (const path of this.metadata.keys()) {
      if (!currentRows.has(path) || oldByPath.get(path)?.kind !== currentRows.get(path)?.kind) this.metadata.delete(path);
    }
    this.refreshMetadata(true);
    const available = new Set(this.rows.map((row) => row.relPath));
    this.selected = new Set([...this.selected].filter((path) => available.has(path)));
    if (this.sel && !available.has(this.sel)) this.sel = null;
    if (this.selectionAnchor && !available.has(this.selectionAnchor)) this.selectionAnchor = null;
    if (changed) this.render();
    if (lostLinks.length > 0) this.onExpandedLinkLost?.(lostLinks);
  }

  setArchiveEntries(names: string[]) {
    this.viewKind = "archive";
    this.renamingRelPath = null;
    this.selectionRequest++;
    this.refreshRequest++;
    this.treeStructureGeneration++;
    this.invalidateOpenRequests();
    this.metadataGeneration++;
    this.metadata.clear();
    this.managedDropUndo = false;
    this.rows = this.buildRows(names, 0, "", () => "archiveEntry");
    this.sel = null;
    this.selected.clear();
    this.selectionAnchor = null;
    this.render();
  }

  private folderRows(entries: FolderEntry[], depth: number, parent: string): Row[] {
    return entries.map((entry) => ({
      label: entry.name,
      relPath: parent ? `${parent}/${entry.name}` : entry.name,
      depth,
      kind: entry.is_dir ? "dir" : entry.is_archive ? "archive" : "file",
      expanded: false,
      childrenLoaded: false,
      isLink: Boolean(entry.is_link),
      linkTarget: entry.link_target,
    }));
  }

  private findRowByRelPath(relPath: string): Row | undefined {
    const target = relPath.toLowerCase();
    return this.rows.find((row) => row.relPath.toLowerCase() === target);
  }

  hasLinkInPath(relPath: string): boolean {
    const normalized = normalizeRelPath(splitArchiveEntryPath(relPath)?.archiveRelPath ?? relPath);
    if (!normalized) return false;
    const parts = normalized.split("/");
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (this.findRowByRelPath(prefix)?.isLink) return true;
    }
    return false;
  }

  resolveRealPath(relPath: string): string | null {
    if (!this.workspaceRoot) return null;
    const archive = splitArchiveEntryPath(relPath);
    const normalized = normalizeRelPath(archive ? archive.archiveRelPath : relPath);
    if (!normalized) return this.workspaceRoot;
    const parts = normalized.split("/");
    let current = this.workspaceRoot;
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const row = this.findRowByRelPath(prefix);
      if (row?.isLink) {
        if (!row.linkTarget) return null;
        current = row.linkTarget;
      } else {
        current = joinWindowsRoot(current, part);
      }
    }
    return current;
  }

  resolveEntryRealPath(relPath: string): string | null {
    if (!this.workspaceRoot) return null;
    const normalized = normalizeRelPath(relPath);
    if (!normalized) return this.workspaceRoot;
    const parts = normalized.split("/");
    const last = parts.pop()!;
    const parentRel = parts.join("/");
    const parentReal = parentRel ? this.resolveRealPath(parentRel) : this.workspaceRoot;
    if (!parentReal) return null;
    return joinWindowsRoot(parentReal, last);
  }

  buildBreadcrumbSegments(folderRoot: string, relPath: string, realPath?: string): BreadcrumbSegment[] {
    const baseSegments = pathSegments(folderRoot);
    const archive = splitArchiveEntryPath(relPath);
    const normalized = normalizeRelPath(archive ? archive.archiveRelPath : relPath);
    if (!normalized) return baseSegments;
    const parts = normalized.split("/");
    let current = folderRoot;
    let prefix = "";
    let passedLink = false;
    const extra: BreadcrumbSegment[] = [];
    parts.forEach((part, index) => {
      prefix = prefix ? `${prefix}/${part}` : part;
      const row = this.findRowByRelPath(prefix);
      const isLast = index + 1 === parts.length;
      if (row?.isLink) {
        passedLink = true;
        const target = row.linkTarget ?? (isLast && realPath ? realPath : joinWindowsRoot(current, part));
        current = target;
        extra.push({
          label: part,
          path: target,
          isLink: true,
          targetPath: target,
          openInNewTab: true,
        });
      } else {
        current = isLast && realPath && passedLink ? realPath : joinWindowsRoot(current, part);
        extra.push({
          label: part,
          path: current,
          openInNewTab: true,
        });
      }
    });
    return [...baseSegments, ...extra];
  }

  private refreshMetadata(refreshAll = false) {
    this.metadataRefreshAll ||= refreshAll;
    this.metadataPending = this.showModified || this.showSize;
    void this.loadMetadata();
  }

  private async loadMetadata() {
    if (this.metadataRunning === this.metadataGeneration || !this.metadataPending || !this.onFolderMetadata || this.viewKind !== "folder") return;
    this.metadataRunning = this.metadataGeneration;
    this.metadataPending = false;
    const generation = this.metadataGeneration;
    const refreshAll = this.metadataRefreshAll;
    this.metadataRefreshAll = false;
    const sourceRows = refreshAll ? this.visible().map(i => this.rows[i]) : this.rows;
    const candidates = sourceRows.filter(row => (row.kind === "file" || row.kind === "archive" || (row.kind === "dir" && (this.showModified || this.showSize))) && (refreshAll || !this.metadata.has(row.relPath)));
    const pathsToLoad = candidates.map(row => row.relPath);
    try {
      await this.fetchMetadataBatches(
        pathsToLoad,
        this.showSize,
        generation,
        (batch, values) => {
          let changed = false;
          batch.forEach((path, i) => {
            const value = values[i];
            const previous = this.metadata.get(path);
            if (value && (!previous || value.size !== previous.size || value.modified !== previous.modified || value.incomplete !== previous.incomplete || value.is_link !== previous.is_link || value.child_count !== previous.child_count)) {
              this.metadata.set(path, value);
              changed = true;
            }
          });
          return changed;
        },
        (batch) => {
          let changed = false;
          batch.forEach((path) => {
            if (!this.metadata.get(path)?.incomplete) {
              this.metadata.set(path, { size: 0, modified: null, incomplete: true, is_link: false });
              changed = true;
            }
          });
          return changed;
        },
        () => {
          if (this.viewKind === "folder" && this.sort.column !== "name") {
            this.rows = sortTreeRows(this.rows, this.sort, this.metadata);
          }
          this.render();
        },
      );
    } finally {
      if (this.metadataRunning === generation) this.metadataRunning = null;
      void this.loadMetadata();
    }
  }

  private async fetchMetadataBatches(
    pathsToLoad: string[],
    includeCounts: boolean,
    generation: number,
    applyValues: (batch: string[], values: TreeMetadata[]) => boolean,
    onError: ((batch: string[]) => boolean) | null,
    onChanged: () => void,
  ) {
    if (!this.onFolderMetadata) return;
    for (let i = 0; i < pathsToLoad.length; i += 64) {
      if (generation !== this.metadataGeneration) break;
      const batch = pathsToLoad.slice(i, i + 64);
      let changed = false;
      try {
        const values = await this.onFolderMetadata(batch, includeCounts);
        if (generation !== this.metadataGeneration) break;
        changed = applyValues(batch, values);
      } catch {
        if (generation !== this.metadataGeneration) break;
        changed = onError ? onError(batch) : false;
      }
      if (changed && !this.renamingRelPath) onChanged();
    }
  }

  private async loadSearchMetadata() {
    if (!this.panel.showing || this.viewKind !== "folder" || !this.onFolderMetadata) return;
    if (this.searchMetadataGeneration !== this.metadataGeneration) {
      this.searchMetadataRequested.clear();
      this.searchMetadataGeneration = this.metadataGeneration;
    }
    const generation = this.metadataGeneration;
    const pathsToLoad = this.panel.resultFilePaths().filter((path) =>
      !isArchiveEntryPath(path) && !this.metadata.has(path) && !this.searchMetadataRequested.has(path)
    );
    if (!pathsToLoad.length) return;
    for (const path of pathsToLoad) this.searchMetadataRequested.add(path);
    await this.fetchMetadataBatches(
      pathsToLoad,
      false,
      generation,
      (batch, values) => {
        let changed = false;
        batch.forEach((path, index) => {
          const value = values[index];
          if (value) {
            this.metadata.set(path, value);
            if (value.modified != null) changed = true;
          }
        });
        return changed;
      },
      null,
      () => {
        if (this.panel.showing) this.render();
      },
    );
  }

  // 直接開いた (フォルダ非経由の) zip/xlsx/xls 自身を、展開前の単一行として表示する。
  setArchiveRoot(displayName: string) {
    this.viewKind = "archive";
    this.renamingRelPath = null;
    this.selectionRequest++;
    this.refreshRequest++;
    this.treeStructureGeneration++;
    this.invalidateOpenRequests();
    this.managedDropUndo = false;
    this.rows = [{ label: displayName, relPath: "", depth: 0, kind: "archive", expanded: false, childrenLoaded: false }];
    this.sel = null;
    this.selected.clear();
    this.selectionAnchor = null;
    this.render();
  }

  select(relPath: string) {
    this.renamingRelPath = null;
    this.selectionRequest++;
    this.sel = relPath;
    this.selected = new Set([relPath]);
    this.selectionAnchor = relPath;
    this.render();
  }



  async expandAllFolder(relDir: string) {
    if (this.panel.showing) return;
    const row = relDir
      ? this.rows.find((candidate) => candidate.kind === "dir" && candidate.relPath === relDir)
      : undefined;
    if (relDir && !row) return;
    const request = ++this.selectionRequest;
    const start = row ? this.rows.indexOf(row) : 0;
    this.activeTreeOps++;
    try {
      for (let i = start; i < this.rows.length; i++) {
        const current = this.rows[i];
        if (row && current !== row && current.depth <= row.depth) break;
        if (!isExpandable(current)) continue;
        if (!await this.ensureChildrenLoaded(current, request)) return;
        if (request !== this.selectionRequest) return;
        if (!current.expanded) {
          current.expanded = true;
          this.treeStructureGeneration++;
        }
      }
      if (request === this.selectionRequest) this.render();
    } catch (error) {
      if (request === this.selectionRequest) this.render();
      throw error;
    } finally {
      this.activeTreeOps--;
    }
  }

  private async ensureParentFoldersExpanded(relPath: string, request: number): Promise<boolean> {
    const parts = relPath.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      if (request !== this.selectionRequest) return false;
      const parent = parts.slice(0, depth).join("/");
      const row = this.rows.find((candidate) => candidate.kind === "dir" && candidate.relPath === parent);
      if (!row) return false;
      if (!row.childrenLoaded) await this.expandFolderRow(row, request);
      else if (!row.expanded) {
        if (request !== this.selectionRequest) return false;
        row.expanded = true;
        this.treeStructureGeneration++;
        this.render();
      }
    }
    return request === this.selectionRequest;
  }

  // 新規作成/リネーム/複製後、相対パスから対象ファイル行を再選択する (無ければ何もしない)。
  // タブ復帰時は深い階層がまだ展開されていないため、必要な親だけ非同期で開く。
  async selectByRelPath(relPath: string) {
    return this.selectByRelPaths([relPath]);
  }

  async selectByRelPaths(relPaths: readonly string[]) {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const relPath of relPaths) {
      if (!relPath || seen.has(relPath)) continue;
      seen.add(relPath);
      unique.push(relPath);
    }
    if (!unique.length) return;
    this.renamingRelPath = null;
    const request = ++this.selectionRequest;
    if (this.panel.showing) {
      this.sel = unique[0];
      this.selected = new Set(unique);
      this.selectionAnchor = unique[unique.length - 1];
      return;
    }
    this.activeTreeOps++;
    try {
      for (const relPath of unique) {
        if (!await this.ensureParentFoldersExpanded(relPath, request)) {
          if (request !== this.selectionRequest) return;
        }
      }
      if (request !== this.selectionRequest) return;
      const targetSet = new Set(unique);
      const matched = this.rows.filter((candidate) => candidate.kind !== "dir" && targetSet.has(candidate.relPath));
      if (!matched.length) return;
      this.sel = matched[0].relPath;
      this.selected = new Set(matched.map((row) => row.relPath));
      this.selectionAnchor = matched[matched.length - 1].relPath;
      this.render();
    } finally {
      this.activeTreeOps--;
    }
  }

  private async expandArchiveRow(r: Row) {
    const request = this.selectionRequest;
    const revision = this.expansionRevision.get(r) ?? 0;
    const expanded = !r.expanded;
    this.activeTreeOps++;
    try {
      if (expanded && !await this.ensureChildrenLoaded(r, request)) return;
      if (request !== this.selectionRequest) return;
      if ((this.expansionRevision.get(r) ?? 0) !== revision) return;
      r.expanded = expanded;
      this.treeStructureGeneration++;
      this.render();
    } finally {
      this.activeTreeOps--;
    }
  }

  private async expandFolderRow(r: Row, request = this.selectionRequest) {
    const revision = this.expansionRevision.get(r) ?? 0;
    const expanded = !r.expanded;
    this.activeTreeOps++;
    try {
      if (expanded && !await this.ensureChildrenLoaded(r, request)) return;
      if (request !== this.selectionRequest) return;
      if ((this.expansionRevision.get(r) ?? 0) !== revision) return;
      r.expanded = expanded;
      this.treeStructureGeneration++;
      this.render();
    } finally {
      this.activeTreeOps--;
    }
  }

  private async ensureChildrenLoaded(r: Row, request: number): Promise<boolean> {
    if (r.childrenLoaded) return request === this.selectionRequest;
    const children = r.kind === "dir"
      ? sortTreeRows(this.folderRows(await this.onExpandFolder(r.relPath), r.depth + 1, r.relPath), this.sort, this.metadata)
      : r.kind === "archive"
        ? this.buildRows(await this.onExpandArchive(r.relPath), r.depth + 1, r.relPath, () => "archiveEntry")
        : [];
    if (request !== this.selectionRequest) return false;
    const index = this.rows.indexOf(r);
    if (index < 0) return false;
    if (r.childrenLoaded) return true;
    this.rows.splice(index + 1, 0, ...children);
    r.childrenLoaded = true;
    this.treeStructureGeneration++;
    if (r.kind === "dir") this.refreshMetadata();
    return true;
  }

  private collapseAll() {
    if (this.panel.showing) {
      this.panel.collapseAllGroups();
      return;
    }
    const previousSelection = this.sel;
    this.selectionRequest++;
    this.treeStructureGeneration++;
    this.rows.forEach((row) => {
      if (isExpandable(row)) row.expanded = false;
    });
    const nextSelection = this.nearestVisibleAncestor(previousSelection);
    const selectionChanged = nextSelection !== previousSelection;
    if (selectionChanged) {
      this.sel = nextSelection;
      this.selected = nextSelection ? new Set([nextSelection]) : new Set();
      this.selectionAnchor = nextSelection;
    }
    this.render();
    if (selectionChanged) this.focusTree();
  }

  private nearestVisibleAncestor(relPath: string | null): string | null {
    if (!relPath) return relPath;
    const selectedIndex = this.rows.findIndex((row) => row.relPath === relPath);
    if (selectedIndex < 0) return relPath;
    const visible = new Set(this.visible());
    if (visible.has(selectedIndex)) return relPath;
    const selected = this.rows[selectedIndex];
    for (let index = selectedIndex - 1; index >= 0; index--) {
      if (!visible.has(index)) continue;
      const candidate = this.rows[index];
      if (candidate.depth < selected.depth && isAncestorRelPath(candidate.relPath, selected.relPath)) {
        return candidate.relPath;
      }
    }
    return null;
  }

  private visible(): number[] {
    const out: number[] = [];
    let hideDeeper = -1; // 折りたたみ中: この深さより深い行を隠す
    this.rows.forEach((r, i) => {
      if (hideDeeper >= 0) {
        if (r.depth > hideDeeper) return;
        hideDeeper = -1;
      }
      out.push(i);
      if (isExpandable(r) && !r.expanded) hideDeeper = r.depth;
    });
    return out;
  }

  // ツリーの置き場は1つ。検索中と検索後は結果を出し、それ以外はフォルダを出す
  private render() {
    const isFolder = this.viewKind === "folder";
    const searchOpen = isFolder && this.panel.opened;
    this.searchToggleButton.hidden = !isFolder;
    this.searchToggleButton.classList.toggle("on", searchOpen);
    this.searchToggleButton.setAttribute("aria-expanded", String(searchOpen));
    const scrollTop = this.tree.scrollTop;
    const scrollLeft = this.tree.scrollLeft;
    this.createActions.hidden = this.panel.showing;
    this.tree.replaceChildren(this.panel.showing ? this.panel.renderTree() : this.folderTree());
    if (this.panel.showing) void this.loadSearchMetadata();
    this.tree.scrollTop = scrollTop;
    this.tree.scrollLeft = this.autoFit ? 0 : scrollLeft;
    if (this.autoFit) this.fitWidth();
  }

  private syncAutoFitClass() {
    this.tree.classList.toggle("fv-auto-fit", this.autoFit);
  }

  private toggleSort(column: TreeSortColumn) {
    if (this.viewKind !== "folder") return;
    this.sort = nextTreeSort(this.sort, column);
    this.treeStructureGeneration++;
    this.rows = sortTreeRows(this.rows, this.sort, this.metadata);
    this.onSortChange?.({ ...this.sort });
    this.render();
  }

  private buildColumnHeader(): HTMLElement {
    const header = document.createElement("div");
    header.className = "fv-header";
    header.setAttribute("role", "row");
    const makeColumn = (column: TreeSortColumn, label: string, className: string) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `fv-header-col ${className}`;
      button.dataset.sortColumn = column;
      const active = this.sort.column === column;
      if (active) {
        button.setAttribute("aria-sort", this.sort.direction === "asc" ? "ascending" : "descending");
        button.dataset.sortDir = this.sort.direction;
      }
      const text = document.createElement("span");
      text.textContent = label;
      button.appendChild(text);
      if (active) {
        const indicator = document.createElement("span");
        indicator.className = "fv-header-indicator";
        indicator.setAttribute("aria-hidden", "true");
        indicator.textContent = this.sort.direction === "asc" ? "▲" : "▼";
        button.appendChild(indicator);
      }
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        this.toggleSort(column);
      });
      return button;
    };
    header.appendChild(makeColumn("name", "名前", "fv-header-name"));
    if (this.showModified || this.showSize) {
      const meta = document.createElement("div");
      meta.className = "fv-header-meta";
      if (this.showModified) meta.appendChild(makeColumn("modified", "更新日時", "fv-header-modified"));
      if (this.showSize) meta.appendChild(makeColumn("size", "サイズ", "fv-header-size"));
      header.appendChild(meta);
    }
    return header;
  }

  private applyMetadataDisplay(showModified: boolean, showSize: boolean) {
    this.metadataGeneration++;
    this.showModified = showModified;
    this.showSize = showSize;
    this.showModifiedInput.checked = showModified;
    this.showSizeInput.checked = showSize;
    const normalized = normalizeTreeSortForColumns(this.sort, showModified, showSize);
    if (normalized.column !== this.sort.column || normalized.direction !== this.sort.direction) {
      this.sort = normalized;
      this.treeStructureGeneration++;
      if (this.viewKind === "folder") this.rows = sortTreeRows(this.rows, this.sort, this.metadata);
      this.onSortChange?.({ ...this.sort });
    }
    this.refreshMetadata(this.showSize);
    this.render();
  }

  private applyAutoFit(enabled: boolean) {
    this.autoFit = enabled;
    this.autoFitInput.checked = enabled;
    this.syncAutoFitClass();
    if (enabled) {
      this.tree.scrollLeft = 0;
      this.fitWidth();
    } else {
      this.onAutoFitChange?.(false, 0);
    }
  }

  setAutoFit(enabled: boolean) {
    setSetting("treeAutoFitWidth", enabled);
    this.applyAutoFit(enabled);
  }

  syncDisplaySettings() {
    const showModified = getSetting("treeShowModified");
    const showSize = getSetting("treeShowSize");
    const autoFit = getSetting("treeAutoFitWidth");
    const metadataChanged = this.showModified !== showModified || this.showSize !== showSize;
    const autoFitChanged = this.autoFit !== autoFit;
    this.showModifiedInput.checked = showModified;
    this.showSizeInput.checked = showSize;
    this.autoFitInput.checked = autoFit;
    if (autoFitChanged) {
      this.autoFit = autoFit;
      this.syncAutoFitClass();
      if (autoFit) this.tree.scrollLeft = 0;
    } else {
      this.syncAutoFitClass();
    }
    if (metadataChanged) {
      this.applyMetadataDisplay(showModified, showSize);
    }
    if (autoFitChanged) {
      if (autoFit) {
        if (!metadataChanged) this.fitWidth();
      } else {
        this.onAutoFitChange?.(false, 0);
      }
    }
  }

  fitWidth() {
    if (!this.autoFit || this.panel.showing) return;
    const rows = this.tree.querySelector<HTMLElement>(".fv-folder-rows");
    if (!rows) return;
    const previous = rows.style.minWidth;
    this.tree.classList.remove("fv-auto-fit");
    rows.style.minWidth = "0";
    let width: number;
    try {
      width = Math.ceil(rows.getBoundingClientRect().width) + 18;
    } finally {
      rows.style.minWidth = previous;
      this.syncAutoFitClass();
    }
    this.onAutoFitChange?.(true, width);
  }

  private invalidateOpenRequests() {
    this.openRequest++;
    this.pendingOpenPrevious = undefined;
  }

  private requestSelection(relPath: string, newTab: boolean) {
    try {
      const row = this.rows.find(row => row.relPath === relPath);
      if (row && isGitRow(row) && this.onGitPreview) return Promise.resolve(this.onGitPreview(relPath));
      return Promise.resolve(this.onSelect(relPath, newTab));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private focusTree() {
    try {
      this.tree.focus();
    } catch (error) {
      void this.reportTreeError(error);
    }
  }

  private restoreSelection(previous: string | null, current: string, request: number) {
    if (request !== this.openRequest || this.sel !== current) return;
    this.sel = previous;
    this.selected = previous ? new Set([previous]) : new Set();
    this.selectionAnchor = previous;
    try {
      this.render();
    } catch (error) {
      void this.reportTreeError(error);
    }
  }

  private openFileRow(r: Row, keepFocus = false) {
    const previous = this.pendingOpenPrevious !== undefined ? this.pendingOpenPrevious : this.sel;
    this.pendingOpenPrevious = previous;
    const request = ++this.openRequest;
    try {
      this.sel = r.relPath;
      this.selected = new Set([r.relPath]);
      this.selectionAnchor = r.relPath;
      this.render();
    } catch (error) {
      this.pendingOpenPrevious = undefined;
      this.sel = previous;
      this.selected = previous ? new Set([previous]) : new Set();
      this.selectionAnchor = previous;
      void this.reportTreeError(error);
      this.focusTree();
      return;
    }
    const opening = this.requestSelection(r.relPath, false);
    if (keepFocus) {
      this.keyboardFocusRequests.add(request);
      this.keyboardFocusLock = true;
      this.focusTree();
    }
    void opening
      .then((opened) => {
        if (request === this.openRequest) this.pendingOpenPrevious = undefined;
        if (opened === false) this.restoreSelection(previous, r.relPath, request);
      })
      .catch((error) => {
        if (request === this.openRequest) this.pendingOpenPrevious = undefined;
        this.restoreSelection(previous, r.relPath, request);
        return this.reportTreeError(error);
      })
      .finally(() => {
        if (keepFocus) {
          if (this.keyboardFocusLock) this.focusTree();
          this.keyboardFocusRequests.delete(request);
          if (!this.keyboardFocusRequests.size) this.keyboardFocusLock = false;
        } else if (request === this.openRequest) {
          this.focusTree();
        }
      });
  }

  private onTreeKeyDown(event: KeyboardEvent) {
    if (isUndoShortcut(event) && (this.managedDropUndo || this.entryMoveInProgress)) {
      event.preventDefault();
      event.stopPropagation();
      void this.undoLastFolderMove();
      return;
    }
    const command = fileCommandForEvent(event);
    if (command === "rename" && this.beginRename()) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (command && this.onFileCommand) {
      event.preventDefault();
      event.stopPropagation();
      runAsyncBoundary(
        () => this.onFileCommand!(command, this.selectedTargets()),
        (error) => this.reportTreeError(error),
      );
      return;
    }
    if (isSelectAllShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      this.selectAllVisible();
      return;
    }
    if (this.panel.showing || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    // folderTree() と同じ表示行を使う。折りたたみ済みフォルダの子行はここに入らない。
    const visible = this.visible();
    if (!visible.length) return;
    event.preventDefault();
    const direction = event.key === "ArrowUp" ? -1 : 1;
    const current = this.sel === null ? -1 : visible.findIndex((index) => this.rows[index].relPath === this.sel);
    const next = nextKeyboardFileIndex(visible, this.rows, current, direction);
    if (next === null) return;
    const row = this.rows[next];
    if (row.relPath === this.sel) return;
    this.openFileRow(row, true);
    this.tree.querySelector<HTMLElement>(".fv-row.sel")?.scrollIntoView?.({ block: "nearest" });
  }

  private selectAllVisible() {
    const rows = this.visible()
      .map((index) => this.rows[index])
      .filter((row) => !!row.relPath && row.kind !== "archiveEntry" && row.kind !== "archiveDir");
    this.selected = new Set(rows.map((row) => row.relPath));
    this.sel = rows.find((row) => row.relPath === this.sel)?.relPath ?? rows[0]?.relPath ?? null;
    this.selectionAnchor = this.sel;
    this.render();
  }

  private beginRename(): boolean {
    if (!this.workspaceRoot || !this.onRenameEntry || this.selected.size !== 1) return false;
    const relPath = [...this.selected][0];
    const row = this.rows.find((candidate) => candidate.relPath === relPath);
    if (!row || !row.relPath || row.kind === "archiveEntry" || row.kind === "archiveDir") return false;
    this.renamingRelPath = row.relPath;
    this.render();
    const input = this.tree.querySelector<HTMLInputElement>(".fv-rename-input");
    if (!input) return false;
    input.focus();
    const extension = row.label.lastIndexOf(".");
    const selectionEnd = extension > 0 ? extension : row.label.length;
    input.setSelectionRange(0, selectionEnd);
    return true;
  }

  private finishRename(relPath: string, value: string, cancel: boolean) {
    if (this.renamingRelPath !== relPath) return;
    const row = this.rows.find((candidate) => candidate.relPath === relPath);
    this.renamingRelPath = null;
    if (this.viewKind === "folder" && this.sort.column !== "name") {
      this.rows = sortTreeRows(this.rows, this.sort, this.metadata);
    }
    this.render();
    if (cancel || !row) return;
    const newName = value.trim();
    if (!newName || newName === row.label || !this.onRenameEntry) return;
    runAsyncBoundary(
      () => this.onRenameEntry!(relPath, newName),
      (error) => this.reportTreeError(error),
    );
  }

  private selectWithModifier(row: Row, range: boolean, additive: boolean) {
    if (!row.relPath) return;
    const visibleRows = this.visible()
      .map((index) => this.rows[index])
      .filter((candidate) => !!candidate.relPath);
    const rowIndex = visibleRows.findIndex((candidate) => candidate.relPath === row.relPath);
    if (rowIndex < 0) return;
    if (range && this.selectionAnchor) {
      const anchorIndex = visibleRows.findIndex((candidate) => candidate.relPath === this.selectionAnchor);
      if (anchorIndex >= 0) {
        const [start, end] = anchorIndex <= rowIndex
          ? [anchorIndex, rowIndex]
          : [rowIndex, anchorIndex];
        this.selected = new Set(visibleRows.slice(start, end + 1).map((candidate) => candidate.relPath));
      } else {
        this.selected = new Set([row.relPath]);
      }
    } else if (additive) {
      const next = new Set(this.selected);
      if (next.has(row.relPath)) next.delete(row.relPath);
      else next.add(row.relPath);
      this.selected = next;
    } else {
      this.selected = new Set([row.relPath]);
    }
    this.sel = this.selected.has(row.relPath) ? row.relPath : [...this.selected].at(-1) ?? null;
    this.selectionAnchor = row.relPath;
    this.render();
  }

  private selectedTargets(): ContextTarget[] {
    return this.rows
      .filter((row) => this.selected.has(row.relPath) && row.kind !== "archiveEntry" && row.kind !== "archiveDir")
      .map((row) => ({ relPath: row.relPath, isDir: row.kind === "dir" }));
  }

  private contextMenuTargets(): ContextTarget[] {
    return this.rows
      .filter((row) => this.selected.has(row.relPath))
      .map((row) => ({ relPath: row.relPath, isDir: row.kind === "dir" || row.kind === "archiveDir" }));
  }

  private dragSources(row: Row): string[] {
    const candidates = this.selected.has(row.relPath)
      ? this.selectedTargets()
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

  private clearDragState() {
    this.pointerDrag?.cleanup();
    this.pointerDrag = null;
    this.clearDropTarget();
    this.host.classList.remove("fv-drop-root");
    this.host.classList.remove("fv-dragging");
    document.body.classList.remove("fv-dragging");
  }

  private beginPointerDrag(row: Row, event: PointerEvent) {
    if (!isMovable(row) || event.button !== 0 || event.isPrimary === false) return;
    const sourceRelPaths = this.dragSources(row);
    if (!sourceRelPaths.length) return;
    this.focusTree();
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
    const rect = this.tree.getBoundingClientRect();
    const maxScrollTop = Math.max(0, this.tree.scrollHeight - this.tree.clientHeight);
    if (!maxScrollTop) return;
    const delta = drag.clientY < rect.top + DRAG_SCROLL_EDGE
      ? -DRAG_SCROLL_STEP
      : drag.clientY > rect.bottom - DRAG_SCROLL_EDGE
        ? DRAG_SCROLL_STEP
        : 0;
    if (!delta) return;
    const previous = this.tree.scrollTop;
    this.tree.scrollTop = Math.max(0, Math.min(maxScrollTop, previous + delta));
    if (this.tree.scrollTop !== previous) {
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
    this.host.classList.add("fv-dragging");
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
      this.host.classList.remove("fv-drop-root");
    } else if (target.element === this.tree) {
      this.clearDropTarget();
      this.host.classList.add("fv-drop-root");
    } else {
      this.host.classList.remove("fv-drop-root");
      this.setDropTarget(target.element);
    }
  }

  private pointerDropTarget(x: number, y: number, sourceRelPaths: string[]): { relPath: string; element: HTMLElement } | null {
    const element = document.elementFromPoint(x, y);
    if (!(element instanceof Element)) return null;
    const rowElement = element.closest<HTMLElement>(".fv-row");
    const row = rowElement && this.tree.contains(rowElement)
      ? this.rows.find((candidate) => candidate.kind === "dir" && candidate.relPath === rowElement.dataset.relPath)
      : undefined;
    if (row && rowElement && this.canDrop(sourceRelPaths, row.relPath)) return { relPath: row.relPath, element: rowElement };
    if (rowElement) return null;
    if (this.host.contains(element) && !element.closest(".fv-toolbar, .ws-search, .fv-header") && this.canDrop(sourceRelPaths, "")) {
      return { relPath: "", element: this.tree };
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
    this.suppressRowClick = true;
    window.setTimeout(() => { this.suppressRowClick = false; }, 0);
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
          const result = await this.onDropEntries(request);
          this.managedDropUndo = result.undoable;
        } finally {
          this.entryMoveInProgress = false;
        }
      },
      (error) => this.reportTreeError(error),
    );
  }

  private onBackButton(event: MouseEvent) {
    if (event.button !== 3 || (!this.managedDropUndo && !this.entryMoveInProgress)) return;
    event.preventDefault();
    event.stopPropagation();
    void this.undoLastFolderMove();
  }

  private async undoLastFolderMove(): Promise<boolean> {
    if (!this.managedDropUndo || this.entryMoveInProgress) return false;
    this.entryMoveInProgress = true;
    try {
      const undone = await this.onUndoLastDrop();
      if (undone) this.managedDropUndo = false;
      return undone;
    } catch (error) {
      await this.reportTreeError(error);
      return false;
    } finally {
      this.entryMoveInProgress = false;
    }
  }

  // ---- フォルダ/アーカイブのツリー ----
  private folderTree(): DocumentFragment {
    const frag = document.createDocumentFragment();
    const rows = document.createElement("div");
    rows.className = "fv-folder-rows";
    if (this.viewKind === "folder") rows.appendChild(this.buildColumnHeader());
    const groups = new Map<string, { oldest: number; newest: number; minSize: number; maxSize: number }>();
    for (const i of this.visible()) {
      const row = this.rows[i];
      const value = this.metadata.get(row.relPath);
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
    for (const i of this.visible()) {
      const r = this.rows[i];
      const div = document.createElement("div");
      div.className = "fv-row"
        + (this.selected.has(r.relPath) ? " sel" : "")
        + (this.isCut?.(r.relPath) ? " fv-cut" : "")
        + (isMovable(r) ? " fv-draggable" : "");
      div.dataset.relPath = r.relPath;
      div.style.paddingLeft = `${r.depth * 14 + 4}px`;
      if (isMovable(r)) {
        div.addEventListener("pointerdown", (event) => this.beginPointerDrag(r, event));
      }

      const arrow = document.createElement("span");
      arrow.className = "fv-arrow";
      arrow.textContent = ROW_GLYPHS[r.kind][r.expanded ? 1 : 0];
      div.appendChild(arrow);
      if (this.renamingRelPath === r.relPath) {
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
            this.focusWorkspaceSearch();
            return;
          }
          event.stopPropagation();
          if (event.key === "Enter") {
            event.preventDefault();
            this.finishRename(r.relPath, input.value, false);
          } else if (event.key === "Escape") {
            event.preventDefault();
            this.finishRename(r.relPath, input.value, true);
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
        if (this.viewKind === "folder" && r.kind !== "archiveDir" && r.kind !== "archiveEntry" && (this.showModified || this.showSize)) {
          const metadata = this.metadata.get(r.relPath);
          const details = document.createElement("span");
          details.className = "fv-metadata";
          const status = !metadata ? "集計中…" : metadata.incomplete ? "一部取得不可" : null;
          const parent = r.relPath.replace(/[\\/][^\\/]*$/, "");
          const group = groups.get(parent === r.relPath ? "" : parent);
          if (this.showModified) {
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
          if (this.showSize) {
            const size = document.createElement("span");
            size.className = "fv-size";
            size.textContent = r.kind === "dir"
              ? metadata?.child_count == null ? "—" : metadata.child_count >= 100 ? "100件以上" : `${metadata.child_count}件`
              : status ?? (metadata?.is_link ? "—" : formatFileSize(metadata!.size));
            if (r.kind !== "dir" && !status && metadata && !metadata.is_link && !r.isLink && group && group.minSize <= group.maxSize) {
              size.style.setProperty("--bar-width", `${sizeBarPercent(metadata.size, group.minSize, group.maxSize)}%`);
            }
            details.append(size);
          }
          div.appendChild(details);
        }
      }

      const activate = (newTab: boolean) => {
        if (newTab && r.kind !== "archiveEntry" && r.kind !== "archiveDir") {
          this.sel = r.relPath;
          this.selected = new Set([r.relPath]);
          this.selectionAnchor = r.relPath;
          this.render();
          void this.requestSelection(r.relPath, true).catch((error) => this.reportTreeError(error));
          return;
        }
        if (isExpandable(r)) this.expansionRevision.set(r, (this.expansionRevision.get(r) ?? 0) + 1);
        if (r.kind === "dir") {
          this.sel = r.relPath;
          this.selected = new Set([r.relPath]);
          this.selectionAnchor = r.relPath;
          void this.expandFolderRow(r).catch((error) => this.reportTreeError(error));
          if (isGitRow(r)) void this.requestSelection(r.relPath, false).catch((error) => this.reportTreeError(error));
        } else if (r.kind === "archive") {
          void this.expandArchiveRow(r).catch((error) => this.reportTreeError(error));
        } else if (r.kind === "archiveDir") {
          r.expanded = !r.expanded;
          this.render();
        } else {
          this.openFileRow(r);
        }
      };
      div.addEventListener("click", (e) => {
        if (this.suppressRowClick) return;
        this.focusTree();
        if (e.ctrlKey || e.shiftKey) {
          this.selectWithModifier(r, e.shiftKey, e.ctrlKey);
          return;
        }
        runAsyncBoundary(
          () => activate(false),
          (error) => this.reportTreeError(error),
        );
      });
      div.addEventListener("mousedown", preventMiddleClickDefault);
      div.addEventListener("auxclick", (e) => {
        if (!preventMiddleClickDefault(e)) return;
        runAsyncBoundary(
          () => activate(true),
          (error) => this.reportTreeError(error),
        );
      });
      if (r.kind !== "archiveEntry" && r.kind !== "archiveDir") {
        // archiveEntry/archiveDir はアーカイブ内の仮想エントリなので、実ファイル向けの
        // 名前変更/エクスプローラ表示メニューの対象にしない
        div.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!this.selected.has(r.relPath)) {
            this.sel = r.relPath;
            this.selected = new Set([r.relPath]);
            this.selectionAnchor = r.relPath;
            this.render();
          }
          this.onContextMenu(
            e.clientX,
            e.clientY,
            { relPath: r.relPath, isDir: r.kind === "dir" },
            this.contextMenuTargets(),
          );
        });
      }
      rows.appendChild(div);
    }
    frag.appendChild(rows);
    const bottomPadding = document.createElement("div");
    bottomPadding.className = "fv-tree-bottom-padding";
    bottomPadding.setAttribute("aria-hidden", "true");
    frag.appendChild(bottomPadding);
    if (this.rows.some(isMovable)) {
      const rootDrop = document.createElement("div");
      rootDrop.className = "fv-root-drop";
      rootDrop.textContent = "↥ フォルダ直下へ移動";
      frag.appendChild(rootDrop);
    }
    return frag;
  }

  dispose(): void {
    this.domListeners.abort();
  }

  private async reportTreeError(error: unknown) {
    try {
      await this.onTreeError(error);
    } catch (reportError) {
      console.error("ツリー展開エラーを表示できませんでした", reportError);
    }
  }
}

function isExpandable(row: Row): boolean {
  return row.kind === "dir" || row.kind === "archive" || row.kind === "archiveDir";
}

function pathDepth(relPath: string): number {
  return relPath ? relPath.split("/").length : 0;
}

function nextKeyboardFileIndex(
  visible: readonly number[],
  rows: readonly Row[],
  current: number,
  direction: -1 | 1,
): number | null {
  let cursor = current < 0 ? (direction > 0 ? -1 : visible.length) : current;
  for (;;) {
    cursor += direction;
    if (cursor < 0 || cursor >= visible.length) return null;
    const row = rows[visible[cursor]];
    if (row.kind === "file" || row.kind === "archiveEntry" || isGitRow(row)) return visible[cursor];
  }
}

function isMovable(row: Row): boolean {
  return !!row.relPath && (row.kind === "dir" || row.kind === "file" || row.kind === "archive");
}

function isGitRow(row: Row): boolean {
  return (row.kind === "file" || row.kind === "dir") && isGitPreviewPath(row.relPath);
}

function parentRelPath(relPath: string): string {
  const path = normalizeRelPath(relPath);
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function isAncestorRelPath(ancestor: string, descendant: string): boolean {
  return comparableDocumentPath(ancestor) !== comparableDocumentPath(descendant)
    && isSameOrDescendantDocumentPath(descendant, ancestor);
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/\/$/, "");
}

function pathKey(relPath: string): string {
  return comparableDocumentPath(relPath);
}

function fileCommandForEvent(event: KeyboardEvent): SidebarFileCommand | null {
  if (event.altKey || event.metaKey) return null;
  if (event.ctrlKey) {
    switch (event.key.toLowerCase()) {
      case "c": return "copy";
      case "x": return "cut";
      case "v": return "paste";
      case "z": return "undo";
      case "y": return "redo";
      default: return null;
    }
  }
  if (event.key === "F2") return "rename";
  if (event.key === "Delete") return "delete";
  return null;
}

function isSelectAllShortcut(event: KeyboardEvent): boolean {
  return event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
    && event.key.toLowerCase() === "a";
}

function isUndoShortcut(event: KeyboardEvent): boolean {
  return event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "z";
}
