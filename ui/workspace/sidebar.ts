import type { EditManyItem, FolderEntry, WorkspaceSearchOptions, WorkspaceSearchResult } from "../api";
import {
  WorkspaceSearchPanel,
  type WorkspaceSearchPorts,
  type WorkspaceSearchViewState,
} from "./workspace-search-panel";
import { archiveEntryPath, splitArchiveEntryPath } from "../shared/archive-path";
import type { ContextTarget } from "./context-target";
import { iconButton } from "../shared/icon-button";
import { getSetting, setSetting } from "../settings/settings";
import type { TreeMetadata } from "../api";
import { runAsyncBoundary } from "../shared/async-boundary";
import {
  comparableDocumentPath,
  isSameOrDescendantDocumentPath,
  joinWindowsRoot,
  parentRelPath,
} from "../shared/path";
import { pathSegments, type BreadcrumbSegment } from "../shared/addressbar";
import type { FileTreeDropRequest, FileTreeDropResult } from "./file-tree-drop";
import { clampSearchOptions, type SearchHighlightQuery } from "../shared/workspace-search-options";
import {
  DEFAULT_TREE_SORT,
  nextTreeSort,
  normalizeTreeSortForColumns,
  sortTreeRows,
  type TreeSortColumn,
  type TreeSortState,
} from "../shared/tree-sort";
import { SidebarDragDropController } from "./sidebar-drag-drop";
import { SidebarMetadataController } from "./sidebar-metadata-controller";
import {
  buildFolderTreeFragment,
  isExpandable,
  isGitRow,
  isMovable,
  type SidebarRow as Row,
  type SidebarRowKind as RowKind,
} from "./sidebar-tree-renderer";
export type { ContextTarget } from "./context-target";
export type SidebarFileCommand = "copy" | "cut" | "paste" | "rename" | "delete" | "undo" | "redo";

// フォルダ/ZIP/Excelのエントリ名 ("sub/a.txt" 形式) からツリーを構築して表示。
// 実データは backend が保持し、選択時に relPath を親へ通知するだけ。
// 検索の窓と結果は WorkspaceSearchPanel が持ち、ここは置き場を貸すだけ。
//
// zip/xlsx/xls は "archive" 種別の葉として表示し、中身は展開ボタンを押すまで取得しない。
// 展開後に挿入される内部フォルダ行は "archiveDir"、葉は "archiveEntry"
// (相対パスは "アーカイブのrelPath::エントリ名")。

import type { SidebarViewState } from "../shared/workspace-view-state";
export type { SidebarViewState };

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
  private readonly dragDrop: SidebarDragDropController;
  private suppressRowClick = false;
  private workspaceRoot: string | null = null;
  private viewKind: SidebarViewState["kind"] = null;
  private defaultSearchOptions: WorkspaceSearchOptions;
  private renamingRelPath: string | null = null;
  private readonly metadataController: SidebarMetadataController;
  private get metadata(): Map<string, TreeMetadata> {
    return this.metadataController.entries;
  }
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
    const sidebar = this;
    this.metadataController = new SidebarMetadataController({
      get viewKind() { return sidebar.viewKind; },
      get showModified() { return sidebar.showModified; },
      get showSize() { return sidebar.showSize; },
      get renamingRelPath() { return sidebar.renamingRelPath; },
      get rows() { return sidebar.rows; },
      get isSearchPanelShowing() { return sidebar.panel.showing; },
      getVisibleRows: () => this.visible().map((i) => this.rows[i]),
      getSearchResultFilePaths: () => this.panel.resultFilePaths(),
      fetchFolderMetadata: this.onFolderMetadata,
      onTreeMetadataUpdated: () => {
        if (this.viewKind === "folder" && this.sort.column !== "name") {
          this.rows = sortTreeRows(this.rows, this.sort, this.metadata);
        }
        this.render();
      },
      onSearchMetadataUpdated: () => {
        if (this.panel.showing) this.render();
      },
    });
    this.panel = new WorkspaceSearchPanel(searchOptions, {
      onSearch: ports.onSearch,
      onCancel: ports.onCancel,
      onCancelError: ports.onCancelError,
      onError: ports.onError,
      onOpen: (result, newTab, query) => {
        if (newTab) return ports.onOpen(result, newTab, query);
        return this.openSearchResult(result, query, ports.onOpen);
      },
      onReplace: ports.onReplace,
      onClear: ports.onClear,
      onClose: (hadFocus) => {
        if (hadFocus) this.focusTree();
      },
      onFocusResults: () => {
        this.focusTree();
        this.tree.querySelector<HTMLElement>(".ws-match.sel")?.scrollIntoView?.({ block: "nearest" });
      },
      onOptionsChange: (options) => {
        this.defaultSearchOptions = clampSearchOptions(options);
        ports.onOptionsChange(options);
      },
      onContextMenu: (x, y, target) => this.onContextMenu(x, y, target, [target]),
      getModified: (relPath) => this.metadata.get(relPath)?.modified ?? null,
      getSize: (relPath) => this.metadata.get(relPath)?.size ?? null,
      getShowModified: () => this.showModified,
      getShowSize: () => this.showSize,
      onViewChange: () => this.render(),
    });
    this.tree = document.createElement("div");
    this.tree.className = "fv-tree";
    this.dragDrop = new SidebarDragDropController({
      host: this.host,
      tree: this.tree,
      getRows: () => this.rows,
      isSelected: (relPath) => this.selected.has(relPath),
      getSelectedTargets: () => this.selectedTargets(),
      isMovable: (row) => isMovable(row as Row),
      focusTree: () => this.focusTree(),
      setSuppressRowClick: (value) => { this.suppressRowClick = value; },
      onDropEntries: (request) => this.onDropEntries(request),
      onUndoLastDrop: () => this.onUndoLastDrop(),
      reportTreeError: (error) => this.reportTreeError(error),
    });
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
    this.host.addEventListener("mousedown", (event) => this.dragDrop.onBackButton(event), true);
    this.host.addEventListener("auxclick", (event) => this.dragDrop.onBackButton(event), true);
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
      this.dragDrop.clearDropUndo();
      this.sort = { ...DEFAULT_TREE_SORT };
    }
    this.workspaceRoot = folderRoot;
    this.metadataController.reset();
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
      // 未展開のアーカイブ（パスワード付き機密アーカイブ含む）は検索結果復元時に自動展開しない。
      const archiveRow = this.findRowByRelPath(archiveRelPath);
      if (!archiveRow || archiveRow.kind !== "archive" || !archiveRow.childrenLoaded) {
        return Promise.resolve(false);
      }
      const key = `archive:${archiveRelPath.toLowerCase()}`;
      const names = existence.get(key) ?? this.onExpandArchive(archiveRelPath)
        .then((entries) => new Set(entries.map(normalizeRelPath)))
        .catch(() => new Set<string>());
      existence.set(key, names);
      return names.then((available) => available.has(entryName));
    }

    const parent = parentRelPath(normalized);
    const name = normalized.slice(parent ? parent.length + 1 : 0);
    const key = `folder:${parent.toLowerCase()}`;
    const names = existence.get(key) ?? this.onExpandFolder(parent)
      .then((entries) => new Set(entries.map((entry) => pathKey(entry.name))))
      .catch(() => new Set<string>());
    existence.set(key, names);
    return names.then((available) => available.has(pathKey(name)));
  }

  refreshFileOperationState() {
    this.render();
  }

  clearFolderMoveUndo() {
    this.dragDrop.clearDropUndo();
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
    this.metadataController.reset();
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
    this.metadataController.prune((path) => currentRows.has(path) && oldByPath.get(path)?.kind === currentRows.get(path)?.kind);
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
    this.metadataController.reset();
    this.dragDrop.clearDropUndo();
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
    this.metadataController.refresh(refreshAll);
  }

  private loadSearchMetadata() {
    void this.metadataController.loadSearchMetadata();
  }

  // 直接開いた (フォルダ非経由の) zip/xlsx/xls 自身を、展開前の単一行として表示する。
  setArchiveRoot(displayName: string) {
    this.viewKind = "archive";
    this.renamingRelPath = null;
    this.selectionRequest++;
    this.refreshRequest++;
    this.treeStructureGeneration++;
    this.invalidateOpenRequests();
    this.dragDrop.clearDropUndo();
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
    if (this.panel.showing) {
      if (!relDir) this.panel.expandAllGroups();
      return;
    }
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

  // 指定されたアーカイブ相対パスを折りたたみ、展開済みの子行と読込済みフラグを破棄する。
  // 再展開時にバックエンドへ一覧再取得（パスワード再入力）を走らせるために使う。
  collapseAndUnloadArchives(archiveRelPaths: readonly string[]): boolean {
    if (archiveRelPaths.length === 0) return false;
    const targetSet = new Set(archiveRelPaths.map(comparableDocumentPath));
    let changed = false;
    for (let i = 0; i < this.rows.length; i += 1) {
      const row = this.rows[i];
      if (row.kind !== "archive" || !targetSet.has(comparableDocumentPath(row.relPath))) continue;
      const hadExpandedOrLoaded = row.expanded || row.childrenLoaded;
      this.expansionRevision.set(row, (this.expansionRevision.get(row) ?? 0) + 1);
      row.expanded = false;
      row.childrenLoaded = false;
      let end = i + 1;
      while (end < this.rows.length && this.rows[end].depth > row.depth) end += 1;
      if (end > i + 1) {
        this.rows.splice(i + 1, end - (i + 1));
        changed = true;
      } else if (hadExpandedOrLoaded) {
        changed = true;
      }
    }
    if (!changed) return false;
    const isInsideTarget = (path: string) => {
      const parsed = splitArchiveEntryPath(path);
      return parsed !== null && targetSet.has(comparableDocumentPath(parsed.archiveRelPath));
    };
    if (this.sel && isInsideTarget(this.sel)) this.sel = "";
    for (const path of [...this.selected]) {
      if (isInsideTarget(path)) this.selected.delete(path);
    }
    if (this.selectionAnchor && isInsideTarget(this.selectionAnchor)) {
      this.selectionAnchor = null;
    }
    this.selectionRequest++;
    this.treeStructureGeneration++;
    this.render();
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
    this.createActions.hidden = false;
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

  private applyMetadataDisplay(showModified: boolean, showSize: boolean) {
    this.metadataController.bumpGeneration();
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
    if (!this.autoFit) return;
    const rows = this.tree.querySelector<HTMLElement>(this.panel.showing ? ".ws-results" : ".fv-folder-rows");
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

  private async openSearchResult(
    result: WorkspaceSearchResult,
    query: SearchHighlightQuery,
    openResult: WorkspaceSearchPorts["onOpen"],
  ): Promise<void | boolean> {
    const request = ++this.openRequest;
    this.keyboardFocusRequests.add(request);
    this.keyboardFocusLock = true;
    this.focusTree();
    try {
      return await openResult(result, false, query);
    } finally {
      if (this.keyboardFocusLock) this.focusTree();
      this.keyboardFocusRequests.delete(request);
      if (!this.keyboardFocusRequests.size) this.keyboardFocusLock = false;
    }
  }

  private onTreeKeyDown(event: KeyboardEvent) {
    if (isUndoShortcut(event) && this.dragDrop.hasActiveOrUndoableDrop()) {
      event.preventDefault();
      event.stopPropagation();
      void this.dragDrop.undoLastFolderMove();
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
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (this.panel.showing) {
      if (this.panel.moveSelection(event.key === "ArrowUp" ? -1 : 1)) {
        event.preventDefault();
      }
      return;
    }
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

  private beginPointerDrag(row: Row, event: PointerEvent) {
    this.dragDrop.beginPointerDrag(row, event);
  }

  // ---- フォルダ/アーカイブのツリー ----
  private activateRow(r: Row, newTab: boolean) {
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
  }

  private folderTree(): DocumentFragment {
    return buildFolderTreeFragment({
      viewKind: this.viewKind,
      rows: this.rows,
      visibleIndices: this.visible(),
      metadata: this.metadata,
      selected: this.selected,
      renamingRelPath: this.renamingRelPath,
      showModified: this.showModified,
      showSize: this.showSize,
      sort: this.sort,
      isCut: this.isCut,
      isRowClickSuppressed: () => this.suppressRowClick,
      onToggleSort: (column) => this.toggleSort(column),
      onBeginPointerDrag: (row, event) => this.beginPointerDrag(row, event),
      onFocusWorkspaceSearch: () => this.focusWorkspaceSearch(),
      onFinishRename: (relPath, value, cancel) => this.finishRename(relPath, value, cancel),
      onFocusTree: () => this.focusTree(),
      onSelectWithModifier: (row, range, additive) => this.selectWithModifier(row, range, additive),
      onActivateRow: (row, newTab) => this.activateRow(row, newTab),
      onRowContextMenu: (row, clientX, clientY) => {
        if (!this.selected.has(row.relPath)) {
          this.sel = row.relPath;
          this.selected = new Set([row.relPath]);
          this.selectionAnchor = row.relPath;
          this.render();
        }
        this.onContextMenu(
          clientX,
          clientY,
          { relPath: row.relPath, isDir: row.kind === "dir" },
          this.contextMenuTargets(),
        );
      },
      onError: (error) => this.reportTreeError(error),
    });
  }

  dispose(): void {
    this.dragDrop.clearDragState();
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
