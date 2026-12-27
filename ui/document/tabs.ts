import type { ClosedConfidentialArchives, OpenAs, Pos, WindowRequest } from "../api";
import type { SaveDiscardLabels } from "../shared/prompt";
import type { DocumentSession } from "./session";
import { DOCUMENT_NOT_FOUND } from "./document-controller";
import { isArchiveFormat } from "../generated/Protocol";
import { cloneEditorViewState, type EditorViewState } from "../shared/editor-view-state";
import {
  basename,
  comparableDocumentPath,
  comparablePath,
  joinWindowsRoot,
  rebaseDocumentPath,
  rebaseWindowsPath,
  type PathRebase,
} from "../shared/path";
import { splitArchiveEntryPath } from "../shared/archive-path";
import { TabBarView, type TabDropSpot } from "./tab-view";
import type { RegisteredCommandMenuPorts } from "../settings/registered-command-menu";
import type { SidebarViewState } from "../shared/workspace-view-state";
import {
  NavigationHistory,
  type NavigationEntry,
  type NavigationState,
  sameNavigationLink,
} from "./navigation-history";
export { isStoredTab, isStoredTabs, type StoredTab, type StoredTabs } from "../shared/stored-tabs";
import { isFavoriteLabel, type StoredTab, type StoredTabs } from "../shared/stored-tabs";
import type { TreeSortState } from "../shared/tree-sort";
import type { SearchHighlightQuery } from "../shared/workspace-search-options";
import { DEFAULT_MEMO_STEM, DEFAULT_MEMO_EXTENSION, fileNameOf } from "../shared/memo-name";

export interface TabConfidentialArchivePort {
  listPaths: () => Promise<string[]>;
  close: (paths: string[] | null) => Promise<ClosedConfidentialArchives>;
}

export interface TabConfidentialArchiveTimeoutHooks {
  clearActiveSelection: () => void;
  collapseArchives: (relPaths: string[]) => void;
}

export interface TabDocumentPort {
  readonly current: Readonly<DocumentSession>;
  confirmDiscard: (onProceed?: () => void | Promise<void>, labels?: SaveDiscardLabels) => Promise<boolean>;
  openPath: (path: string, confirm?: boolean, openAs?: OpenAs, signal?: AbortSignal) => Promise<boolean>;
  selectEntry: (relPath: string, openAs?: OpenAs, signal?: AbortSignal) => Promise<boolean>;
  openTabPath?: (path: string, openAs: OpenAs | undefined, signal: AbortSignal) => Promise<boolean>;
  selectTabEntry?: (relPath: string, openAs: OpenAs | undefined, signal: AbortSignal) => Promise<boolean>;
  showMissingDocument?: (path: string) => void;
  newFile: (confirm?: boolean, draftDirectory?: string | null, draftSavePath?: string | null) => Promise<void>;
  goTo: (position: Pos) => void;
  captureViewState: () => EditorViewState;
  restoreViewState: (state: EditorViewState) => Promise<void>;
  save: () => Promise<boolean>;
}

export interface TabWorkspaceStatePort {
  capture: () => TabWorkspaceState | null;
  reset: () => void;
  restore: (state: TabWorkspaceState | null) => void | Promise<void>;
  isLinkPath?: (relPath: string) => boolean;
}

export type TabWorkspaceState = SidebarViewState & { gitPreviewPath?: string | null };

export interface TabFindHighlightPort {
  capture: () => SearchHighlightQuery | null;
  restore: (query: SearchHighlightQuery | null) => void;
}

interface TabPorts {
  onChange: (state: StoredTabs) => void;
  onMissingDocument?: (path: string) => void;
  cancelDocumentOpen?: () => Promise<void>;
  confidentialArchive?: TabConfidentialArchivePort;
  workspace?: TabWorkspaceStatePort;
  findHighlight?: TabFindHighlightPort;
  onError?: (error: unknown, message?: string) => void | Promise<void>;
  onDetach?: (request: WindowRequest) => Promise<boolean>;
  onOpenInNewWindow?: (request: WindowRequest) => Promise<boolean>;
  defaultMemoDirectory?: () => Promise<string>;
  defaultSaveDirectory?: () => Promise<string>;
  nextMemoPath?: (directory: string, stem: string, extension: string) => Promise<string>;
  onHistoryChange?: (state: NavigationState) => void;
  onPrivacyModeChange?: (on: boolean) => void;
  onAddFavorite?: (path: string) => void | Promise<unknown>;
  promptTabRename?: (tab: StoredTab) => Promise<string | null> | string | null;
  revealInExplorer?: (path: string, isDir: boolean) => void | Promise<unknown>;
}

const newId = () => `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

function sameTabPath(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  return comparablePath(a) === comparablePath(b);
}

function archiveScopeOf(relPath: string): string {
  return comparablePath(splitArchiveEntryPath(relPath)?.archiveRelPath ?? relPath);
}

function cloneFindHighlightQuery(query: SearchHighlightQuery | null): SearchHighlightQuery | null {
  return query ? { ...query } : null;
}

type NavigationRun<T> = {
  proceeded: boolean;
  result?: T;
  before: StoredTabs | null;
  previous: NavigationEntry | null;
};

export class TabManager {
  private tabs: StoredTab[] = [];
  private activeId = "";
  private workspaceStates = new Map<string, { path: string | null; state: TabWorkspaceState }>();
  private findHighlightStates = new Map<string, { path: string | null; query: SearchHighlightQuery | null }>();
  private transitionTarget: string | null = null;
  private loadingActive = false;
  private missingTabId: string | null = null;
  private missingSession: Readonly<DocumentSession> | null = null;
  private interruptedTabId: string | null = null;
  private pendingTabOpen: AbortController | null = null;
  private activeSwitch: Promise<boolean> | null = null;
  private activeNavigation: Promise<boolean> | null = null;
  private cancellingOpen: Promise<void> | null = null;
  private activationRequest = 0;
  private navigationRequest = 0;
  private navigationInProgress = false;
  private navigationBusy = false;
  private navigationHistory = new Map<string, NavigationHistory>();
  private openAsStates = new Map<string, {
    relPath: string;
    openAs?: OpenAs;
    // アーカイブ内項目を復元する際に必要な、書庫側の明示形式。
    archiveOpenAs?: OpenAs;
  }>();
  private static readonly MAX_CLOSED_TABS = 50;
  private closedTabs: { tab: StoredTab; index: number; replacementId?: string }[] = [];
  private view: TabBarView;
  private newMemoPending = Promise.resolve();
  private cursorPersistTimer: ReturnType<typeof setTimeout> | null = null;
  private initialized = false;
  private initializing = false;

  constructor(
    host: HTMLElement,
    private doc: TabDocumentPort,
    private ports: TabPorts,
    registeredCommandPorts: RegisteredCommandMenuPorts,
  ) {
    this.view = new TabBarView(host, {
      onActivate: (id) => this.activate(id),
      onClose: (id) => this.close(id),
      onNewBlank: () => this.newDefaultMemo(),
      onKeepOnly: (id) => this.keepOnly(id),
      onCloseRight: (id) => this.closeRight(id),
      onCloseSaved: (id) => this.closeSaved(id),
      onMove: (sourceId, spot) => this.moveTab(sourceId, spot),
      onDetach: (id) => this.detachTab(id),
      onOpenInNewWindow: ports.onOpenInNewWindow
        ? (tab) => this.openTabInNewWindow(tab)
        : undefined,
      onAddFavorite: ports.onAddFavorite,
      onRenameTab: ports.promptTabRename ? (id) => this.renameTabByPrompt(id) : undefined,
      onError: (error, message) => this.reportError(error, message),
      revealInExplorer: ports.revealInExplorer,
      registeredCommandPorts,
    });
  }

  get state(): StoredTabs {
    return {
      tabs: this.tabs.map((tab) => ({
        ...tab,
        fileTreeSort: tab.fileTreeSort ? { ...tab.fileTreeSort } : undefined,
        viewState: tab.viewState ? cloneEditorViewState(tab.viewState) : undefined,
      })),
      activeId: this.activeId || null,
    };
  }

  async init(
    stored: StoredTabs,
    initialPath: string | null,
    initialGoto?: Pos,
    initialSelectedRelPath?: string,
    initialViewState?: EditorViewState,
  ) {
    this.initialized = false;
    this.initializing = true;
    try {
      this.cancelScheduledCursorPersist();
      this.navigationHistory.clear();
      this.openAsStates.clear();
      this.closedTabs = [];
      this.workspaceStates.clear();
      this.findHighlightStates.clear();
      const initialTab = stored.tabs.length || initialPath
        ? this.link(initialPath, initialPath ? initialGoto : undefined)
        : await this.blankTab(null);
      initialTab.selectedRelPath = initialSelectedRelPath;
      initialTab.viewState = initialViewState;
      this.tabs = stored.tabs.length ? stored.tabs.map((tab) => ({ ...tab })) : [initialTab];
      const drafts = this.tabs.filter((tab) => tab.kind === "blank" && tab.draftSavePath !== undefined);
      for (const tab of drafts) tab.draftSavePath = null;
      for (const tab of drafts) {
        tab.draftDirectory ??= await this.resolveDefaultSaveDirectory() ?? undefined;
        tab.draftSavePath = await this.nextDraftSavePath(tab.draftDirectory ?? null);
      }
      const incoming = initialPath && stored.tabs.length ? this.link(initialPath, initialGoto) : null;
      if (incoming) {
        incoming.selectedRelPath = initialSelectedRelPath;
        incoming.viewState = initialViewState;
      }
      if (incoming) this.tabs.push(incoming);
      this.activeId = incoming?.id ?? (stored.activeId && this.tabs.some((tab) => tab.id === stored.activeId)
        ? stored.activeId
        : this.tabs[0].id);
      this.initialized = true;
      this.render();
      await this.loadActive(true, false);
      const currentWorkspace = this.ports.workspace?.capture();
      if ((this.active()?.fileTreeWidth !== undefined || this.active()?.fileTreeSort !== undefined)
        && currentWorkspace && currentWorkspace.kind !== null) {
        await this.restoreWorkspacePreferences();
      }
      this.renderAndPersist();
    } finally {
      this.initializing = false;
    }
  }

  syncFileTreeSort(sort: TreeSortState) {
    if (this.transitionTarget || this.loadingActive || this.navigationInProgress) return;
    const tab = this.active();
    if (!tab || tab.kind !== "folder") return;
    if (tab.fileTreeSort?.column === sort.column && tab.fileTreeSort?.direction === sort.direction) return;
    tab.fileTreeSort = { ...sort };
    this.persist();
  }

  syncPrivacyMode(on: boolean) {
    const tab = this.active();
    if (!tab) return;
    if (Boolean(tab.privacyMode) === on) return;
    if (on) {
      tab.privacyMode = true;
    } else {
      delete tab.privacyMode;
    }
    this.persist();
  }

  syncActive(session: Readonly<DocumentSession>) {
    const tab = this.active();
    if (!tab || tab.id === this.interruptedTabId) return;
    if (tab.id === this.missingTabId) {
      if (session === this.missingSession || (!session.folderRoot && !session.displayPath)) return;
      this.missingTabId = null;
      this.missingSession = null;
    }
    const nextPath = session.folderRoot ?? session.savePath ?? (session.readOnly ? session.displayPath : null);
    if (!sameTabPath(tab.path, nextPath)) {
      delete tab.favoriteLabel;
      if (tab.path !== null) delete tab.customLabel;
    }
    tab.path = nextPath;
    tab.kind = session.folderRoot ? "folder" : tab.path ? "file" : "blank";
    tab.label = tab.kind === "blank" ? "無題" : basename(tab.path!);
    if (tab.kind !== "blank") {
      delete tab.draftDirectory;
      delete tab.draftSavePath;
    }
    tab.selectedRelPath = session.selectedRelPath || undefined;
    if (tab.kind !== "folder" || !tab.selectedRelPath) delete tab.selectedLine;
    // セッション変更通知はタブ切替処理の途中でも届く。ここでDOMを作り直すと、
    // 選択元のクリック処理がまだ継続中なのに操作対象だけが差し替わる。
    if (this.transitionTarget || this.navigationInProgress) return;
    this.renderAndPersist();
  }

  showMissingDocument(path: string) {
    const tab = this.active();
    if (!tab) return;
    this.missingTabId = tab.id;
    this.missingSession = this.doc.current;
    this.doc.showMissingDocument?.(path);
    this.ports.onMissingDocument?.(path);
  }

  rebasePaths({ oldAbsolute, newAbsolute, oldRelPath, newRelPath }: PathRebase) {
    let changed = false;
    for (const tab of this.tabs) {
      if (tab.path) {
        const rebased = rebaseWindowsPath(tab.path, oldAbsolute, newAbsolute);
        if (rebased && rebased !== tab.path) {
          if (!sameTabPath(tab.path, rebased)) delete tab.favoriteLabel;
          tab.path = rebased;
          tab.label = basename(rebased);
          changed = true;
        }
      }
      if (tab.selectedRelPath && oldRelPath) {
        const rebased = rebaseDocumentPath(tab.selectedRelPath, oldRelPath, newRelPath);
        if (rebased !== null && rebased !== tab.selectedRelPath) {
          tab.selectedRelPath = rebased;
          const openAsState = this.openAsStates.get(tab.id);
          if (openAsState) openAsState.relPath = rebased;
          changed = true;
        }
      }
    }
    const rebaseSavedPath = (saved: { path: string | null }) => {
      if (saved.path === null) return;
      const rebased = rebaseWindowsPath(saved.path, oldAbsolute, newAbsolute);
      if (!rebased || rebased === saved.path) return;
      saved.path = rebased;
      changed = true;
    };
    for (const saved of this.workspaceStates.values()) rebaseSavedPath(saved);
    for (const saved of this.findHighlightStates.values()) rebaseSavedPath(saved);
    if (changed) this.renderAndPersist();
  }

  syncCursor(line: number) {
    if (this.transitionTarget || this.loadingActive || this.navigationInProgress) return;
    const tab = this.active();
    if (!tab || tab.kind !== "folder" || !tab.selectedRelPath) return;
    const selectedLine = Math.max(0, Math.floor(line));
    if (tab.selectedLine === selectedLine) return;
    tab.selectedLine = selectedLine;
    this.scheduleCursorPersist();
  }

  takeActiveFragment(): string | null {
    const tab = this.active();
    if (!tab || tab.fragment === undefined) return null;
    const fragment = tab.fragment;
    delete tab.fragment;
    this.persist();
    return fragment;
  }

  async newBlank() {
    await this.addAndActivate(await this.blankTab());
  }

  private queueNewMemo<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.newMemoPending.then(operation);
    this.newMemoPending = run.then(() => {}, () => {});
    return run;
  }

  private newDefaultMemo(): Promise<void> {
    return this.queueNewMemo(async () => {
      const directory = await this.resolveDefaultSaveDirectory();
      const tab = this.link(null, undefined, directory);
      tab.draftSavePath = await this.nextDraftSavePath(directory);
      await this.addAndActivate(tab);
    });
  }

  private async resolveDefaultSaveDirectory(): Promise<string | null> {
    try {
      return await this.ports.defaultSaveDirectory?.() ?? null;
    } catch {
      // 保存先を取得できなくても入力を開始し、保存時に別の場所を選べる。
      return null;
    }
  }

  private async nextDraftSavePath(directory: string | null): Promise<string | null> {
    if (!directory || !this.ports.nextMemoPath) return null;
    try {
      const reserved = new Set(this.tabs.flatMap((tab) => tab.draftSavePath ? [comparablePath(tab.draftSavePath)] : []));
      const first = await this.ports.nextMemoPath(directory, DEFAULT_MEMO_STEM, DEFAULT_MEMO_EXTENSION);
      if (!reserved.has(comparablePath(first))) return first;
      const firstNumber = Number(basename(first).slice(DEFAULT_MEMO_STEM.length, -DEFAULT_MEMO_EXTENSION.length - 1));
      const startNumber = Number.isFinite(firstNumber) && firstNumber >= 0 ? firstNumber + 1 : 1;
      for (let number = startNumber, attempts = 0; attempts < 100; number++, attempts++) {
        const stem = `${DEFAULT_MEMO_STEM}${number}`;
        const candidate = joinWindowsRoot(directory.replace(/[\\/]+$/, ""), fileNameOf({ stem, extension: DEFAULT_MEMO_EXTENSION }));
        if (reserved.has(comparablePath(candidate))) continue;
        // 番号付きstemの衝突ではmemo11等が返るため、要求した候補そのものが空いているかを調べる。
        const available = await this.ports.nextMemoPath(directory, stem, DEFAULT_MEMO_EXTENSION);
        if (comparablePath(available) === comparablePath(candidate)) return candidate;
      }
      return null;
    } catch {
      return null;
    }
  }

  async open(path: string, goto?: Pos): Promise<boolean> {
    const normalizedPath = comparablePath(path);
    const existing = this.tabs.find((tab) => tab.path != null && comparablePath(tab.path) === normalizedPath);
    if (existing) {
      if (goto) existing.goto = goto;
      else delete existing.goto;
      const wasActive = existing.id === this.activeId;
      let activated: boolean;
      try {
        activated = await this.activate(existing.id);
      } catch (error) {
        delete existing.goto;
        throw error;
      }
      if (!activated) {
        delete existing.goto;
        return false;
      }
      // activate() は既にactiveなtabでは即時終了するため、その経路だけは
      // loadActive()に任せず、要求した飛び先をここで消費する。
      if (wasActive && this.activeId === existing.id && goto) {
        try {
          this.doc.goTo(goto);
        } finally {
          delete existing.goto;
        }
      }
      return true;
    }
    return this.addAndActivate(this.link(path, goto));
  }

  async openInNewTab(path: string, goto?: Pos, favoriteLabel?: string): Promise<boolean> {
    return this.addAndActivate(this.link(path, goto, undefined, undefined, favoriteLabel));
  }

  async openCurrentAs(openAs: OpenAs): Promise<boolean> {
    const tab = this.active();
    if (!tab?.path) return false;
    const selectedRelPath = this.doc.current.selectedRelPath || tab.selectedRelPath || "";
    if (tab.kind === "folder") {
      if (!selectedRelPath) return false;
      return this.navigateEntry(selectedRelPath, openAs);
    }
    // 直接開いたアーカイブの内部項目は、物理アーカイブをテキストとして
    // 開き直さず、現在の書庫を保持したまま項目だけ読み直す。
    if (this.doc.current.archivePath && selectedRelPath) {
      const remembered = this.openAsStates.get(this.activeId);
      return this.runNavigationCommand(() =>
        this.navigateCurrent(async () => {
          const opened = await this.doc.selectEntry(selectedRelPath, openAs);
          if (!opened) return false;
          this.openAsStates.set(this.activeId, {
            relPath: selectedRelPath,
            openAs,
            ...(isArchiveFormat(openAs)
              ? { archiveOpenAs: openAs }
              : remembered?.archiveOpenAs
                ? { archiveOpenAs: remembered.archiveOpenAs }
                : {}),
          });
          return true;
        })
      );
    }
    return this.runNavigationCommand(() =>
      this.navigateCurrent(async () => {
        const opened = await this.doc.openPath(tab.path!, false, openAs);
        if (!opened) return false;
        if (selectedRelPath && !await this.doc.selectEntry(selectedRelPath, openAs)) return false;
        this.openAsStates.set(this.activeId, { relPath: selectedRelPath, openAs });
        return true;
      })
    );
  }

  async openCurrentInNewTab(): Promise<boolean> {
    const current = this.active();
    const path = this.doc.current.savePath ?? this.doc.current.displayPath;
    if (!current?.path || !path) return false;
    // ファイルツリーのホイールクリックと同じく、表示中の実ファイルを
    // ルートにしたタブを開く。アーカイブ内項目でも物理アーカイブを使い、
    // フォルダタブや内部相対パスを複製しない。
    return this.openInNewTab(path);
  }

  async openMarkdownLink(path: string, sourceTabId: string | null, fragment: string | null): Promise<boolean> {
    const anchorId = sourceTabId ?? this.activeId;
    return this.addAndActivateAfter(
      this.link(path, undefined, undefined, fragment ?? undefined),
      anchorId,
    );
  }

  addLinks(items: { path: string; kind: "file" | "folder"; favoriteLabel?: string }[]) {
    if (this.initializing && !this.initialized) return;
    const known = new Set(this.tabs.flatMap((tab) =>
      tab.path ? [comparablePath(tab.path)] : []
    ));
    for (const item of items) {
      const key = comparablePath(item.path);
      if (known.has(key)) continue;
      const tab = this.link(item.path, undefined, undefined, undefined, item.favoriteLabel);
      tab.kind = item.kind;
      this.tabs.push(tab);
      known.add(key);
    }
    this.renderAndPersist();
  }

  renameFavoriteTabs(path: string, oldName: string, newName: string) {
    if (!isFavoriteLabel(newName) || oldName === newName) return;
    let changed = false;
    for (const tab of this.tabs) {
      if (tab.path !== null && sameTabPath(tab.path, path) && tab.favoriteLabel === oldName) {
        tab.favoriteLabel = newName;
        changed = true;
      }
    }
    if (changed) this.renderAndPersist();
  }

  clearFavoriteTabs(items: { path: string; name: string }[]) {
    if (items.length === 0) return;
    let changed = false;
    for (const tab of this.tabs) {
      if (tab.path === null || tab.favoriteLabel === undefined) continue;
      if (items.some((item) => sameTabPath(tab.path, item.path) && tab.favoriteLabel === item.name)) {
        delete tab.favoriteLabel;
        changed = true;
      }
    }
    if (changed) this.renderAndPersist();
  }

  renameTab(id: string, name: string | null) {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab) return;
    const trimmed = name?.trim() ?? "";
    const next = trimmed.length > 0 ? trimmed : undefined;
    if (tab.customLabel === next) return;
    if (next === undefined) delete tab.customLabel;
    else tab.customLabel = next;
    this.renderAndPersist();
  }

  private async renameTabByPrompt(id: string) {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab || !this.ports.promptTabRename) return;
    const result = await this.ports.promptTabRename({ ...tab });
    if (result === null) return;
    this.renameTab(id, result);
  }

  async activate(id: string): Promise<boolean> {
    if (this.initializing && !this.initialized) return false;
    const request = ++this.activationRequest;
    if (this.cancellingOpen || id !== this.activeId) await this.interruptTabOpen();
    if (request !== this.activationRequest) return false;
    if (this.navigationBusy || this.transitionTarget) return false;
    if (id === this.activeId && id !== this.interruptedTabId) return true;
    const activation = this.activateTab(id);
    this.activeSwitch = activation;
    try {
      return await activation;
    } finally {
      if (this.activeSwitch === activation) this.activeSwitch = null;
    }
  }

  private async interruptTabOpen() {
    if (this.cancellingOpen) return this.cancellingOpen;
    const pending = this.pendingTabOpen;
    if (!pending || !this.ports.cancelDocumentOpen) return;
    const operation = this.activeSwitch ?? this.activeNavigation;
    if (this.loadingActive) this.interruptedTabId = this.activeId;
    this.pendingTabOpen = null;
    const cancel = this.ports.cancelDocumentOpen();
    pending.abort();
    const cancellation = Promise.allSettled([cancel, operation]).then(() => {});
    this.cancellingOpen = cancellation;
    try {
      await cancellation;
    } finally {
      this.cancellingOpen = null;
    }
  }

  private async pendingDocumentLoad(load: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
    const pending = new AbortController();
    this.pendingTabOpen = pending;
    try {
      return await load(pending.signal);
    } finally {
      if (this.pendingTabOpen === pending) this.pendingTabOpen = null;
    }
  }

  private async activateTab(id: string): Promise<boolean> {
    this.transitionTarget = id;
    let proceeded: boolean;
    try {
      this.rememberActiveView();
      this.persist();
      proceeded = await this.confirmAndLeaveActiveTab(() => this.switchTo(id), false);
    } catch (error) {
      this.transitionTarget = null;
      this.render();
      throw error;
    }
    if (!proceeded) {
      this.transitionTarget = null;
      this.render();
    }
    return this.activeId === id;
  }

  private pruneFolderTabArchives(
    tab: StoredTab,
    archiveRelPaths: readonly string[],
    clearedActiveDoc: boolean,
  ): boolean {
    const relSet = new Set(archiveRelPaths.map(comparableDocumentPath));
    const entryMatches = (relPath: string | undefined) => {
      if (!relPath) return false;
      const scope = splitArchiveEntryPath(relPath)?.archiveRelPath ?? relPath;
      return relSet.has(comparableDocumentPath(scope));
    };
    const ws = this.workspaceStates.get(tab.id);
    if (ws && relSet.size > 0) {
      ws.state = {
        ...ws.state,
        expandedRelPaths: ws.state.expandedRelPaths.filter((item) => !relSet.has(comparableDocumentPath(item))),
      };
    }
    const clearSelection = clearedActiveDoc || entryMatches(tab.selectedRelPath);
    if (clearSelection) {
      delete tab.selectedRelPath;
      delete tab.selectedLine;
      delete tab.viewState;
      this.openAsStates.delete(tab.id);
    }
    return clearSelection;
  }

  private async confirmAndLeaveActiveTab(
    onTransition: () => Promise<boolean | void>,
    rememberInsideCallback = true,
  ): Promise<boolean> {
    const confidentialPaths = await this.ports.confidentialArchive?.listPaths() ?? [];
    const leavingTab = this.active();
    const closeLeavingTab = Boolean(
      leavingTab
      && leavingTab.kind === "file"
      && leavingTab.path
      && confidentialPaths.some((path) => sameTabPath(path, leavingTab.path)),
    );
    const leavingDocIsConfidential = closeLeavingTab || Boolean(
      this.doc.current.archivePath
      && confidentialPaths.some((path) => sameTabPath(path, this.doc.current.archivePath)),
    );
    const labels: SaveDiscardLabels | undefined = leavingDocIsConfidential
      ? { saveLabel: "保存する", discardLabel: "破棄して閉じる" }
      : undefined;

    return this.doc.confirmDiscard(async () => {
      if (rememberInsideCallback) this.rememberActiveView();
      let closedConfidential: ClosedConfidentialArchives | null = null;
      if (confidentialPaths.length > 0 && this.ports.confidentialArchive) {
        closedConfidential = await this.ports.confidentialArchive.close(confidentialPaths);
      }
      if (closeLeavingTab && leavingTab) {
        const leavingIndex = this.tabs.findIndex((item) => item.id === leavingTab.id);
        if (leavingIndex >= 0) {
          const snapshot = this.state.tabs[leavingIndex];
          this.recordClosedTabs({ tab: snapshot, index: leavingIndex });
          this.tabs.splice(leavingIndex, 1);
          this.workspaceStates.delete(leavingTab.id);
          this.findHighlightStates.delete(leavingTab.id);
          this.openAsStates.delete(leavingTab.id);
          this.navigationHistory.delete(leavingTab.id);
        }
      } else if (leavingTab?.kind === "folder" && closedConfidential) {
        this.pruneFolderTabArchives(
          leavingTab,
          closedConfidential.workspaceRelPaths,
          closedConfidential.clearedActiveDoc,
        );
      }
      await onTransition();
    }, labels);
  }

  async applyConfidentialArchiveTimeout(
    closed: ClosedConfidentialArchives,
    hooks: TabConfidentialArchiveTimeoutHooks,
  ): Promise<void> {
    if (closed.archivePaths.length === 0) return;
    await this.interruptTabOpen();
    const matchesClosed = (path: string | null) =>
      path !== null && closed.archivePaths.some((target) => sameTabPath(target, path));

    const snapshots = this.state.tabs;
    let activeRemoved = false;
    let removedActiveIndex = 0;
    const kept: StoredTab[] = [];
    this.tabs.forEach((tab, index) => {
      if (tab.kind === "file" && matchesClosed(tab.path)) {
        if (tab.id === this.activeId) {
          activeRemoved = true;
          removedActiveIndex = index;
        }
        this.recordClosedTabs({ tab: snapshots[index], index });
        this.workspaceStates.delete(tab.id);
        this.findHighlightStates.delete(tab.id);
        this.openAsStates.delete(tab.id);
        this.navigationHistory.delete(tab.id);
      } else {
        kept.push(tab);
      }
    });
    this.tabs = kept;

    if (activeRemoved) {
      if (this.tabs.length === 0) {
        const replacement = await this.blankTab(null);
        this.tabs = [replacement];
        this.activeId = replacement.id;
        this.ports.onPrivacyModeChange?.(false);
        await this.doc.newFile(false, replacement.draftDirectory ?? null);
        this.ports.findHighlight?.restore(null);
      } else {
        this.activateTabAfterRemoval(removedActiveIndex);
        await this.loadActive();
      }
    } else {
      const activeTab = this.active();
      if (activeTab?.kind === "folder") {
        hooks.collapseArchives(closed.workspaceRelPaths);
        const cleared = this.pruneFolderTabArchives(
          activeTab,
          closed.workspaceRelPaths,
          closed.clearedActiveDoc,
        );
        if (cleared) hooks.clearActiveSelection();
      }
    }
    this.renderAndPersist();
  }

  navigatePath(path: string): Promise<boolean> {
    return this.runNavigationCommand(() =>
      this.navigateCurrent(async () => {
        const succeeded = this.ports.cancelDocumentOpen
          ? await this.pendingDocumentLoad(signal => this.doc.openPath(path, false, undefined, signal))
          : await this.doc.openPath(path, false);
        if (succeeded) this.openAsStates.delete(this.activeId);
        return succeeded;
      }),
      { interruptible: true },
    );
  }

  navigateEntry(relPath: string, openAs?: OpenAs): Promise<boolean> {
    const rememberedOpenAs = this.openAsStates.get(this.activeId);
    const directArchive = !this.doc.current.folderRoot && !!this.doc.current.archivePath;
    const sameArchive = directArchive || (
      !!rememberedOpenAs
      && archiveScopeOf(rememberedOpenAs.relPath) === archiveScopeOf(relPath)
    );
    const inheritedOpenAs = rememberedOpenAs
      && isArchiveFormat(rememberedOpenAs.openAs)
      && sameArchive
      ? rememberedOpenAs.openAs
      : undefined;
    const inheritedArchiveOpenAs = sameArchive
      ? rememberedOpenAs?.archiveOpenAs
        ?? (rememberedOpenAs && isArchiveFormat(rememberedOpenAs.openAs)
          ? rememberedOpenAs.openAs
          : undefined)
      : undefined;
    const requestedOpenAs = openAs ?? inheritedOpenAs;
    const selectionOpenAs = requestedOpenAs ?? inheritedArchiveOpenAs;
    // 同じファイルを検索結果から再度選んだだけなら、再読込も確認も不要。
    // dirty と編集中のバッファを維持したまま、呼び出し側が一致位置を扱う。
    // ただし別ファイルの読み込みが進行中なら中断してから元の選択中文書へ留まる。
    if (!requestedOpenAs && this.doc.current.folderRoot
      && comparableDocumentPath(this.doc.current.selectedRelPath) === comparableDocumentPath(relPath)) {
      if (this.cancellingOpen || this.pendingTabOpen) {
        return this.interruptTabOpen().then(() => true);
      }
      return Promise.resolve(true);
    }
    return this.runNavigationCommand(() =>
      this.navigateCurrent(async () => {
        const succeeded = this.ports.cancelDocumentOpen
          ? await this.pendingDocumentLoad(signal => this.doc.selectEntry(relPath, selectionOpenAs, signal))
          : (await (selectionOpenAs
            ? this.doc.selectEntry(relPath, selectionOpenAs)
            : this.doc.selectEntry(relPath))) === true;
        if (!succeeded) return false;
        if (requestedOpenAs) {
          this.openAsStates.set(this.activeId, {
            relPath,
            openAs: requestedOpenAs,
            ...(inheritedArchiveOpenAs
              ? { archiveOpenAs: inheritedArchiveOpenAs }
              : requestedOpenAs && isArchiveFormat(requestedOpenAs)
                ? { archiveOpenAs: requestedOpenAs }
                : {}),
          });
        } else if (inheritedArchiveOpenAs) {
          // 内部項目の形式指定がない場合も、偽装書庫の物理形式だけは
          // 次回のタブ切替で再利用できるように保持する。
          this.openAsStates.set(this.activeId, {
            relPath,
            archiveOpenAs: inheritedArchiveOpenAs,
          });
        } else this.openAsStates.delete(this.activeId);
        return true;
      }),
      { interruptible: true },
    );
  }

  goBack(): Promise<boolean> {
    return this.runNavigationCommand(() => this.travel("back"));
  }

  goForward(): Promise<boolean> {
    return this.runNavigationCommand(() => this.travel("forward"));
  }

  private async runNavigationCommand(
    operation: () => Promise<boolean>,
    options: { interruptible?: boolean } = {},
  ): Promise<boolean> {
    const request = ++this.navigationRequest;
    if (options.interruptible && (this.cancellingOpen || this.pendingTabOpen)) {
      await this.interruptTabOpen();
    }
    if (request !== this.navigationRequest) return false;
    if (this.navigationBusy || this.transitionTarget) return false;
    this.navigationBusy = true;
    const navigation = operation().finally(() => {
      this.navigationBusy = false;
      this.activeNavigation = null;
    });
    this.activeNavigation = navigation;
    return navigation;
  }

  private async switchTo(id: string) {
    try {
      await this.commitTransition(async () => {
        this.activeId = id;
        return this.loadActive(false);
      });
    } finally {
      if (this.transitionTarget === id) this.transitionTarget = null;
    }
  }

  private async navigateCurrent(operation: () => Promise<boolean>): Promise<boolean> {
    if (!this.active()) return false;
    const wasInterrupted = this.interruptedTabId === this.activeId;
    const run = await this.runDocumentNavigation(async () => {
      const succeeded = await operation();
      if (!succeeded) {
        if (wasInterrupted) {
          this.interruptedTabId = null;
          const active = this.active();
          if (active?.kind === "folder" && active.path) {
            this.showMissingDocument(active.path);
          } else {
            await this.doc.newFile(false, null, null);
          }
        }
        return { succeeded: false, current: null };
      }
      if (this.interruptedTabId === this.activeId) this.interruptedTabId = null;
      this.syncActive(this.doc.current);
      await this.restoreWorkspacePreferences();
      return { succeeded: true, current: this.currentNavigationEntry() };
    });
    const succeeded = run.result?.succeeded === true;
    if (run.proceeded && succeeded && run.previous && run.result?.current
      && !sameNavigationLink(run.previous, run.result.current)) {
      this.clearActiveViewState();
      this.historyFor(this.activeId).record(run.previous);
      this.persist();
      this.render();
    }
    return succeeded;
  }

  private async travel(direction: "back" | "forward"): Promise<boolean> {
    const tab = this.active();
    if (!tab) return false;
    const history = this.historyFor(tab.id);
    const target = history.target(direction);
    if (!target) return false;

    const previousFavoriteLabel = tab.favoriteLabel;
    const previousCustomLabel = tab.customLabel;
    const run = await this.runDocumentNavigation(async () => {
      if (!await this.loadNavigationEntry(target)) return { succeeded: false };
      this.syncActive(this.doc.current);
      return { succeeded: true };
    });

    if (!run.proceeded || run.result?.succeeded !== true) {
      if (run.proceeded && run.before) await this.restoreTabsSafely(run.before);
      this.render();
      return false;
    }
    history.complete(direction, run.previous);
    if (this.active()?.favoriteLabel !== previousFavoriteLabel
      || this.active()?.customLabel !== previousCustomLabel) this.renderAndPersist();
    else this.render();
    return true;
  }

  private async runDocumentNavigation<T>(
    operation: (previous: NavigationEntry | null) => Promise<T>,
  ): Promise<NavigationRun<T>> {
    let before: StoredTabs | null = null;
    let result: T | undefined;
    let previous: NavigationEntry | null = null;
    try {
      const proceeded = await this.doc.confirmDiscard(async () => {
        this.rememberActiveView();
        before = this.state;
        previous = this.currentNavigationEntry();
        this.navigationInProgress = true;
        try {
          result = await operation(previous);
        } finally {
          this.navigationInProgress = false;
        }
      });
      return { proceeded, result, before, previous };
    } catch (error) {
      if (before) await this.restoreTabsSafely(before);
      this.render();
      throw error;
    }
  }

  private async loadNavigationEntry(entry: NavigationEntry): Promise<boolean> {
    const tab = this.active();
    if (!tab) return false;
    if (!sameTabPath(tab.path, entry.path)) {
      delete tab.favoriteLabel;
      if (tab.path !== null) delete tab.customLabel;
    }
    tab.path = entry.path;
    tab.kind = entry.kind;
    tab.label = basename(entry.path);
    delete tab.goto;
    delete tab.viewState;
    if (entry.selectedRelPath) {
      tab.selectedRelPath = entry.selectedRelPath;
      tab.selectedLine = entry.line;
    } else {
      delete tab.selectedRelPath;
      delete tab.selectedLine;
    }
    this.ports.workspace?.reset();
    if (!await this.doc.openPath(entry.path, false)) return false;
    if (entry.kind === "folder" && entry.selectedRelPath
      && (await this.doc.selectEntry(entry.selectedRelPath)) !== true) return false;
    // 履歴には形式指定を保存しない。移動に成功した時点で、通常の拡張子へ戻す。
    this.openAsStates.delete(tab.id);
    this.doc.goTo({ line: entry.line, col: 0 });
    await this.restoreWorkspacePreferences();
    return true;
  }

  private currentNavigationEntry(): NavigationEntry | null {
    const tab = this.active();
    if (!tab?.path || tab.kind === "blank") return null;
    const line = tab.kind === "folder" && tab.selectedRelPath
      ? tab.selectedLine ?? tab.viewState?.caret.line ?? 0
      : tab.viewState?.caret.line ?? 0;
    return {
      path: tab.path,
      kind: tab.kind,
      selectedRelPath: tab.selectedRelPath,
      line: Math.max(0, Math.floor(line)),
    };
  }

  private clearActiveViewState() {
    const tab = this.active();
    if (!tab) return;
    delete tab.viewState;
    delete tab.selectedLine;
  }

  private historyFor(id: string): NavigationHistory {
    let history = this.navigationHistory.get(id);
    if (!history) {
      history = new NavigationHistory();
      this.navigationHistory.set(id, history);
    }
    return history;
  }

  async close(id: string) {
    if (id === this.activeId) await this.interruptTabOpen();
    if (this.navigationBusy || this.transitionTarget) return;
    if (this.tabs.length === 1) {
      if (id !== this.activeId) return;
      this.transitionTarget = id;
      try {
        this.rememberActiveView();
        const confidentialPaths = await this.ports.confidentialArchive?.listPaths() ?? [];
        if (id === this.activeId && !(await this.doc.confirmDiscard())) return;
        if (confidentialPaths.length > 0 && this.ports.confidentialArchive) {
          await this.ports.confidentialArchive.close(confidentialPaths);
        }
        if (this.tabs.length !== 1 || this.tabs[0].id !== id) return;
        this.syncActive(this.doc.current);
        const closed = { tab: this.state.tabs[0], index: 0 };
        const replacement = await this.blankTab(null);
        if (this.tabs.length !== 1 || this.tabs[0].id !== id) return;
        this.workspaceStates.delete(id);
        this.findHighlightStates.delete(id);
        await this.commitTransition(async () => {
          this.tabs = [replacement];
          this.activeId = this.tabs[0].id;
          this.ports.onPrivacyModeChange?.(false);
          await this.doc.newFile(false, replacement.draftDirectory ?? null);
          this.ports.findHighlight?.restore(null);
        });
        this.recordClosedTabs({ ...closed, replacementId: replacement.id });
      } finally {
        if (this.transitionTarget === id) this.transitionTarget = null;
      }
      return;
    }
    const initialIndex = this.tabs.findIndex((tab) => tab.id === id);
    if (initialIndex < 0) return;
    if (id === this.activeId) {
      this.transitionTarget = id;
      try {
        this.rememberActiveView();
        const confidentialPaths = await this.ports.confidentialArchive?.listPaths() ?? [];
        if (!(await this.doc.confirmDiscard())) return;
        if (confidentialPaths.length > 0 && this.ports.confidentialArchive) {
          await this.ports.confidentialArchive.close(confidentialPaths);
        }
        const currentIndex = this.tabs.findIndex((tab) => tab.id === id);
        if (currentIndex < 0) return;
        this.syncActive(this.doc.current);
        const closed = { tab: this.state.tabs[currentIndex], index: currentIndex };
        this.workspaceStates.delete(id);
        this.findHighlightStates.delete(id);
        await this.commitTransition(async () => {
          const removeIndex = this.tabs.findIndex((tab) => tab.id === id);
          if (removeIndex < 0) return false;
          this.tabs.splice(removeIndex, 1);
          this.activateTabAfterRemoval(removeIndex);
          await this.loadActive();
          return true;
        });
        this.recordClosedTabs(closed);
      } finally {
        if (this.transitionTarget === id) this.transitionTarget = null;
      }
    } else {
      const closed = { tab: this.state.tabs[initialIndex], index: initialIndex };
      this.workspaceStates.delete(id);
      this.findHighlightStates.delete(id);
      this.tabs.splice(initialIndex, 1);
      this.renderAndPersist();
      this.recordClosedTabs(closed);
    }
  }

  reopenLastClosed(): Promise<boolean> {
    return this.queueNewMemo(() => this.restoreLastClosed());
  }

  private async restoreLastClosed(): Promise<boolean> {
    if (this.initializing && !this.initialized) return false;
    const closed = this.closedTabs.at(-1);
    if (!closed || this.navigationBusy || this.transitionTarget) return false;
    this.transitionTarget = closed.tab.id;
    let reopened = false;
    try {
      await this.confirmAndLeaveActiveTab(async () => {
        reopened = await this.commitTransition(async () => {
          const tab = {
            ...closed.tab,
            viewState: closed.tab.viewState ? cloneEditorViewState(closed.tab.viewState) : undefined,
          };
          delete tab.fileTreeWidth;
          delete tab.fileTreeSort;
          if (tab.draftSavePath && this.tabs.some((other) => other.draftSavePath
            && comparablePath(other.draftSavePath) === comparablePath(tab.draftSavePath!))) {
            tab.draftSavePath = await this.nextDraftSavePath(tab.draftDirectory ?? null);
          }
          const replacementIndex = closed.replacementId
            ? this.tabs.findIndex((candidate) => candidate.id === closed.replacementId && candidate.kind === "blank")
            : -1;
          if (replacementIndex >= 0) this.tabs.splice(replacementIndex, 1);
          this.tabs.splice(Math.min(closed.index, this.tabs.length), 0, tab);
          this.activeId = tab.id;
          return this.loadActive(false);
        });
      });
      if (reopened) {
        const closedIndex = this.closedTabs.indexOf(closed);
        if (closedIndex >= 0) this.closedTabs.splice(closedIndex, 1);
      }
      return reopened;
    } finally {
      if (this.transitionTarget === closed.tab.id) this.transitionTarget = null;
    }
  }

  async saveForExit(onProceed: () => void | Promise<void> = () => {}): Promise<boolean> {
    return this.doc.confirmDiscard(async () => {
      if (this.initialized) {
        this.rememberActiveView();
        this.persist();
      }
      await onProceed();
    });
  }

  private async addAndActivate(
    tab: StoredTab,
  ): Promise<boolean> {
    return this.addAndActivateWith(tab, (tabs) => {
      tabs.push(tab);
      return true;
    });
  }

  private async addAndActivateAfter(tab: StoredTab, sourceTabId: string): Promise<boolean> {
    return this.addAndActivateWith(tab, (tabs) => {
      const sourceIndex = tabs.findIndex((candidate) => candidate.id === sourceTabId);
      if (sourceIndex < 0) return false;
      tabs.splice(sourceIndex + 1, 0, tab);
      return true;
    });
  }

  private async addAndActivateWith(
    tab: StoredTab,
    insert: (tabs: StoredTab[]) => boolean,
  ): Promise<boolean> {
    if (this.initializing && !this.initialized) return false;
    if (this.cancellingOpen || this.pendingTabOpen) await this.interruptTabOpen();
    if (this.navigationBusy || this.transitionTarget) return false;
    this.transitionTarget = tab.id;
    let activated = false;
    try {
      const proceeded = await this.confirmAndLeaveActiveTab(async () => {
        activated = await this.commitTransition(async () => {
          if (!insert(this.tabs)) return false;
          this.activeId = tab.id;
          return this.loadActive(false);
        });
      });
      return proceeded && activated;
    } finally {
      if (this.transitionTarget === tab.id) this.transitionTarget = null;
    }
  }

  private async commitTransition(operation: () => Promise<boolean | void>): Promise<boolean> {
    const before = this.state;
    const interruptedBefore = this.interruptedTabId !== null && this.interruptedTabId === before.activeId;
    const rollback = async () => {
      if (interruptedBefore) {
        this.tabs = before.tabs;
        this.activeId = before.activeId ?? before.tabs[0]?.id ?? "";
        this.interruptedTabId = before.activeId;
        await this.doc.newFile(false, null, null);
      } else {
        await this.restoreTabsSafely(before);
      }
      this.render();
    };
    try {
      if (await operation() === false) {
        await rollback();
        return false;
      }
    } catch (error) {
      await rollback();
      throw error;
    }
    this.renderAndPersist();
    return true;
  }

  private async restoreTabs(before: StoredTabs) {
    this.tabs = before.tabs;
    this.activeId = before.activeId ?? before.tabs[0]?.id ?? "";
    if (this.activeId) await this.loadActive();
  }

  private async restoreTabsSafely(before: StoredTabs) {
    try {
      await this.restoreTabs(before);
    } catch (error) {
      console.error("元のタブへ復帰できませんでした", error);
      await this.reportError(error, "タブを元に戻せませんでした");
    }
  }

  private async loadActive(fallbackToBlank = true, restoreWorkspace = true): Promise<boolean> {
    this.loadingActive = true;
    this.missingTabId = null;
    this.missingSession = null;
    this.interruptedTabId = null;
    try {
      const tab = this.active()!;
      this.ports.onPrivacyModeChange?.(Boolean(tab.privacyMode));
      const rememberedRelPath = tab.selectedRelPath;
      const rememberedOpenAs = this.openAsStates.get(tab.id);
      const rememberedFormatApplies = rememberedOpenAs
        && comparableDocumentPath(rememberedOpenAs.relPath) === comparableDocumentPath(rememberedRelPath ?? "");
      const openAs = rememberedFormatApplies
        ? rememberedOpenAs.openAs
        : undefined;
      const archiveOpenAs = rememberedFormatApplies
        ? rememberedOpenAs.archiveOpenAs
          ?? (isArchiveFormat(rememberedOpenAs.openAs) ? rememberedOpenAs.openAs : undefined)
        : undefined;
      const rememberedViewState = tab.viewState ? cloneEditorViewState(tab.viewState) : undefined;
      const rememberedLine = tab.selectedLine ?? (tab.kind === "folder" ? rememberedViewState?.caret.line : undefined);
      let selectionRestored = false;
      this.ports.workspace?.reset();
      if (tab.path) {
        const pathOpenAs = tab.kind === "file" && rememberedRelPath
          ? archiveOpenAs
          : tab.kind === "file"
            ? openAs
            : undefined;
        let opened: boolean;
        const pending = new AbortController();
        this.pendingTabOpen = pending;
        try {
          opened = this.doc.openTabPath
            ? await this.doc.openTabPath(tab.path, pathOpenAs, pending.signal)
            : pathOpenAs !== undefined
              ? await this.doc.openPath(tab.path, false, pathOpenAs)
              : await this.doc.openPath(tab.path, false);
        } catch (error) {
          if (pending.signal.aborted) return true;
          if (error !== DOCUMENT_NOT_FOUND) throw error;
          this.missingTabId = tab.id;
          await this.doc.newFile(false, null, null);
          this.showMissingDocument(tab.path!);
          return true;
        } finally {
          if (this.pendingTabOpen === pending) this.pendingTabOpen = null;
        }
        if (pending.signal.aborted) return true;
        if (!opened) {
          if (!fallbackToBlank) return false;
          tab.path = null;
          tab.kind = "blank";
          tab.label = "無題";
          delete tab.favoriteLabel;
          delete tab.customLabel;
          await this.doc.newFile(false, tab.draftDirectory ?? null);
        } else if (rememberedRelPath) {
          try {
            // フォルダを再オープンした直後は書庫側の指定がまだDocへ届いていない。
            // 偽装拡張子の書庫でも、まずコンテナを明示形式で選択してから
            // 内部項目の指定形式を適用する。
            let archiveReady = true;
            const archiveEntry = splitArchiveEntryPath(rememberedRelPath);
            if (tab.kind === "folder" && archiveOpenAs && archiveEntry) {
              const archiveRelPath = archiveEntry.archiveRelPath;
              if ((await this.doc.selectEntry(archiveRelPath, archiveOpenAs)) !== true) {
                archiveReady = false;
              }
            }
            if (archiveReady) {
              let cancelled = false;
              selectionRestored = (await (this.doc.selectTabEntry
                ? this.pendingDocumentLoad(async signal => {
                  const selected = await this.doc.selectTabEntry!(rememberedRelPath, openAs, signal);
                  cancelled = signal.aborted;
                  return selected;
                })
                : openAs
                  ? this.doc.selectEntry(rememberedRelPath, openAs)
                  : this.doc.selectEntry(rememberedRelPath))) === true;
              if (cancelled) {
                tab.selectedRelPath = rememberedRelPath;
                return true;
              }
            }
          } catch (error) {
            if (error === DOCUMENT_NOT_FOUND) {
              const isLink = tab.kind === "folder" && (
                this.ports.workspace?.isLinkPath?.(rememberedRelPath)
                || /(?:^|[/\\])[^/\\]+\.lnk(?:$|[/\\])/i.test(rememberedRelPath)
              );
              if (isLink) {
                delete tab.selectedRelPath;
                delete tab.selectedLine;
                delete tab.viewState;
                this.persist();
                await this.reportError(new Error(`リンク先が見つからないため元フォルダへ戻りました: ${rememberedRelPath}`));
              } else {
                tab.selectedRelPath = rememberedRelPath;
                this.showMissingDocument(joinWindowsRoot(tab.path!, rememberedRelPath));
                return true;
              }
            } else {
              // 一時的なIPC失敗で復元情報を消すと、次回タブ切替でも再試行できない。
              await this.reportError(error);
            }
          }
          // 選択に失敗しても記録は保持する。項目削除と一時的な読込失敗を区別できないため、
          // 次回タブを開いたときに再試行できる状態を優先する。
        }
        const selectedLine = rememberedLine;
        if (opened && tab.goto) {
          this.doc.goTo(tab.goto);
          delete tab.goto;
        } else if (opened && tab.kind === "folder" && selectionRestored && tab.selectedRelPath) {
          if (rememberedViewState) {
            await this.doc.restoreViewState(rememberedViewState);
            tab.selectedLine = rememberedViewState.caret.line;
            delete tab.viewState;
          } else if (selectedLine !== undefined) {
            tab.selectedLine = selectedLine;
            this.doc.goTo({ line: selectedLine, col: 0 });
          }
        } else if (opened && tab.kind !== "folder" && tab.viewState) {
          await this.doc.restoreViewState(tab.viewState);
        }
      } else {
        if (tab.draftSavePath !== undefined) {
          await this.doc.newFile(false, tab.draftDirectory ?? null, tab.draftSavePath);
        } else {
          await this.doc.newFile(false, tab.draftDirectory ?? null);
        }
        if (tab.viewState) await this.doc.restoreViewState(tab.viewState);
      }
      const findHighlightState = this.findHighlightStates.get(tab.id);
      this.ports.findHighlight?.restore(
        findHighlightState && sameTabPath(findHighlightState.path, tab.path)
          ? cloneFindHighlightQuery(findHighlightState.query)
          : null,
      );
      if (restoreWorkspace) {
        const workspaceState = this.workspaceStates.get(tab.id);
        if (workspaceState && sameTabPath(workspaceState.path, tab.path)) {
          await this.ports.workspace?.restore(workspaceState.state);
        } else {
          await this.restoreWorkspacePreferences();
        }
      }
      return true;
    } finally {
      this.loadingActive = false;
    }
  }

  private rememberActiveView() {
    this.syncActive(this.doc.current);
    const tab = this.active();
    if (!tab || tab.id === this.missingTabId || tab.id === this.interruptedTabId) return;
    const view = this.doc.captureViewState();
    if (tab.kind === "folder") {
      if (tab.selectedRelPath) {
        tab.selectedLine = view.caret.line;
        tab.viewState = view;
      } else {
        delete tab.selectedLine;
        delete tab.viewState;
      }
    } else {
      tab.viewState = view;
    }
    const workspaceState = this.ports.workspace?.capture() ?? null;
    if (workspaceState?.kind !== null && workspaceState?.fileTreeWidth !== undefined) {
      tab.fileTreeWidth = workspaceState.fileTreeWidth;
    }
    if (workspaceState?.kind === "folder" && workspaceState.fileTreeSort) {
      tab.fileTreeSort = { ...workspaceState.fileTreeSort };
    } else if (workspaceState && workspaceState.kind !== "folder") {
      delete tab.fileTreeSort;
    }
    if (!workspaceState || workspaceState.kind === null) {
      this.workspaceStates.delete(tab.id);
    } else {
      this.workspaceStates.set(tab.id, { path: tab.path, state: workspaceState });
    }
    const findHighlight = this.ports.findHighlight?.capture();
    if (findHighlight === undefined) this.findHighlightStates.delete(tab.id);
    else this.findHighlightStates.set(tab.id, {
      path: tab.path,
      query: cloneFindHighlightQuery(findHighlight),
    });
  }

  private async restoreWorkspacePreferences() {
    const workspace = this.ports.workspace;
    if (!workspace) return;
    const current = workspace.capture();
    const active = this.active();
    const width = current && current.kind !== null ? active?.fileTreeWidth : undefined;
    const sort = current && current.kind === "folder" ? active?.fileTreeSort : undefined;
    if (width === undefined && sort === undefined) {
      await workspace.restore(null);
      return;
    }
    await workspace.restore({
      kind: null,
      expandedRelPaths: [],
      search: null,
      ...(width !== undefined ? { fileTreeWidth: width } : {}),
      ...(sort !== undefined ? { fileTreeSort: { ...sort } } : {}),
    });
  }

  private active() {
    return this.tabs.find((tab) => tab.id === this.activeId);
  }

  private async blankTab(source: StoredTab | null = this.active() ?? null): Promise<StoredTab> {
    const draftDirectory = source?.kind === "folder" && source.path
      ? source.path
      : await this.resolveDefaultMemoDirectory();
    return this.link(null, undefined, draftDirectory);
  }

  private async resolveDefaultMemoDirectory(): Promise<string | null> {
    try {
      return await this.ports.defaultMemoDirectory?.() ?? null;
    } catch (error) {
      await this.reportError(error, "新規メモの既定保存先を取得できませんでした");
      return null;
    }
  }

  private link(
    path: string | null,
    goto?: Pos,
    draftDirectory?: string | null,
    fragment?: string,
    favoriteLabel?: string,
  ): StoredTab {
    return {
      id: newId(),
      path,
      kind: path ? "file" : "blank",
      label: path ? basename(path) : "無題",
      ...(path && isFavoriteLabel(favoriteLabel) ? { favoriteLabel } : {}),
      ...(draftDirectory ? { draftDirectory } : {}),
      goto,
      ...(fragment !== undefined ? { fragment } : {}),
    };
  }

  private render() {
    this.pruneNavigationHistories();
    this.view.render({ tabs: this.tabs, activeId: this.activeId || null, dirty: this.doc.current.dirty });
    const history = this.navigationHistory.get(this.activeId);
    this.ports.onHistoryChange?.(history?.state ?? { canGoBack: false, canGoForward: false });
  }

  private renderAndPersist() {
    this.render();
    this.persist();
  }

  private pruneNavigationHistories() {
    const ids = new Set(this.tabs.map((tab) => tab.id));
    for (const id of this.navigationHistory.keys()) {
      if (!ids.has(id)) this.navigationHistory.delete(id);
    }
    for (const id of this.openAsStates.keys()) {
      if (!ids.has(id)) this.openAsStates.delete(id);
    }
  }

  private async keepOnly(id: string) {
    if (!this.tabs.some((tab) => tab.id === id)) return;
    if (!await this.activate(id)) return;
    if (this.navigationBusy || this.transitionTarget) return;
    if (this.activeId !== id || !this.tabs.some((tab) => tab.id === id)) return;
    this.closeMatchingTabs((tab) => tab.id !== id);
  }

  private async closeRight(id: string) {
    const initialIndex = this.tabs.findIndex((tab) => tab.id === id);
    if (initialIndex < 0) return;
    const activeIndex = this.tabs.findIndex((tab) => tab.id === this.activeId);
    if (activeIndex > initialIndex && !await this.activate(id)) return;
    if (this.navigationBusy || this.transitionTarget) return;
    const currentIndex = this.tabs.findIndex((tab) => tab.id === id);
    if (currentIndex < 0) return;
    const currentActiveIndex = this.tabs.findIndex((tab) => tab.id === this.activeId);
    if (currentActiveIndex > currentIndex) return;
    this.closeMatchingTabs((_tab, candidateIndex) => candidateIndex > currentIndex);
  }

  private async closeSaved(keepId: string) {
    if (this.navigationBusy || this.transitionTarget) return;
    this.closeMatchingTabs((tab) => tab.id !== keepId && tab.id !== this.activeId && tab.kind !== "blank");
  }

  private closeMatchingTabs(remove: (tab: StoredTab, index: number) => boolean) {
    const snapshots = this.state.tabs;
    const kept: StoredTab[] = [];
    const closed: { tab: StoredTab; index: number }[] = [];
    this.tabs.forEach((tab, index) => {
      if (remove(tab, index)) {
        this.workspaceStates.delete(tab.id);
        this.findHighlightStates.delete(tab.id);
        closed.push({ tab: snapshots[index], index });
      }
      else kept.push(tab);
    });
    this.tabs = kept;
    this.recordClosedTabs(...closed);
    this.renderAndPersist();
  }

  private recordClosedTabs(...entries: { tab: StoredTab; index: number; replacementId?: string }[]) {
    if (entries.length === 0) return;
    this.closedTabs.push(...entries);
    if (this.closedTabs.length > TabManager.MAX_CLOSED_TABS) {
      this.closedTabs.splice(0, this.closedTabs.length - TabManager.MAX_CLOSED_TABS);
    }
  }

  private cancelScheduledCursorPersist() {
    if (this.cursorPersistTimer !== null) {
      clearTimeout(this.cursorPersistTimer);
      this.cursorPersistTimer = null;
    }
  }

  private scheduleCursorPersist() {
    this.cancelScheduledCursorPersist();
    this.cursorPersistTimer = setTimeout(() => {
      this.cursorPersistTimer = null;
      this.persist();
    }, 300);
  }

  private persist() {
    this.cancelScheduledCursorPersist();
    this.ports.onChange(this.state);
  }

  private moveTab(sourceId: string, spot: TabDropSpot | null) {
    if (this.navigationBusy || this.transitionTarget) return;
    if (!spot || spot.targetId === sourceId) return;
    const source = this.tabs.findIndex((tab) => tab.id === sourceId);
    if (source < 0) return;
    const [tab] = this.tabs.splice(source, 1);
    const target = spot.targetId === null
      ? this.tabs.length
      : this.tabs.findIndex((item) => item.id === spot.targetId) + (spot.after ? 1 : 0);
    this.tabs.splice(Math.max(0, target), 0, tab);
    this.renderAndPersist();
  }

  private async reportError(error: unknown, message = "タブを操作できませんでした") {
    try {
      await this.ports.onError?.(error, message);
    } catch (reportError) {
      console.error(`${message}のエラーを表示できませんでした`, reportError);
    }
  }

  private async detachTab(id: string) {
    if (id === this.activeId) await this.interruptTabOpen();
    if (this.navigationBusy || this.transitionTarget) return;
    if (!this.tabs.some((tab) => tab.id === id)) return;
    this.transitionTarget = id;
    try {
      const wasActive = id === this.activeId;
      const confidentialPaths = wasActive ? await this.ports.confidentialArchive?.listPaths() ?? [] : [];
      if (wasActive && !(await this.doc.confirmDiscard())) return;
      if (wasActive) this.rememberActiveView();
      const tab = this.tabs.find((item) => item.id === id);
      if (!tab || !this.ports.onDetach || !await this.ports.onDetach({
        secondary: true,
        path: tab.path,
        goto: tab.viewState ? null : tab.goto ?? null,
        selectedRelPath: tab.selectedRelPath ?? null,
        viewState: tab.viewState ?? null,
      })) return;
      if (wasActive && confidentialPaths.length > 0 && this.ports.confidentialArchive) {
        await this.ports.confidentialArchive.close(confidentialPaths);
      }
      const removeIndex = this.tabs.findIndex((item) => item.id === id);
      if (removeIndex < 0) return;
      const stillActive = id === this.activeId;
      if (!stillActive) {
        this.workspaceStates.delete(id);
        this.findHighlightStates.delete(id);
        this.tabs.splice(removeIndex, 1);
        this.renderAndPersist();
        return;
      }
      if (this.tabs.length === 1) {
        const replacement = await this.blankTab(null);
        if (this.tabs.length !== 1 || this.tabs[0].id !== id) return;
        const committed = await this.commitTransition(async () => {
          this.tabs = [replacement];
          this.activeId = replacement.id;
          this.ports.onPrivacyModeChange?.(false);
          await this.doc.newFile(false, replacement.draftDirectory ?? null);
          this.ports.findHighlight?.restore(null);
        });
        if (committed) {
          this.workspaceStates.delete(id);
          this.findHighlightStates.delete(id);
        }
      } else {
        const committed = await this.commitTransition(async () => {
          const currentIndex = this.tabs.findIndex((item) => item.id === id);
          if (currentIndex < 0) return false;
          this.tabs.splice(currentIndex, 1);
          this.activateTabAfterRemoval(currentIndex);
          await this.loadActive();
          return true;
        });
        if (committed) {
          this.workspaceStates.delete(id);
          this.findHighlightStates.delete(id);
        }
      }
    } finally {
      if (this.transitionTarget === id) this.transitionTarget = null;
    }
  }

  private activateTabAfterRemoval(index: number) {
    this.activeId = this.tabs[Math.max(0, index - 1)].id;
  }

  private openTabInNewWindow(tab: StoredTab) {
    return this.ports.onOpenInNewWindow?.({
      secondary: true,
      path: tab.path,
      goto: tab.viewState ? null : tab.goto ?? null,
      selectedRelPath: tab.selectedRelPath ?? null,
      viewState: tab.viewState ?? null,
    });
  }
}
