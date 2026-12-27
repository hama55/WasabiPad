import type { TreeMetadata } from "../api";
import { isArchiveEntryPath } from "../shared/archive-path";
import type { SidebarRow } from "./sidebar-tree-renderer";

export interface SidebarMetadataHost {
  readonly viewKind: "folder" | "archive" | null;
  readonly showModified: boolean;
  readonly showSize: boolean;
  readonly renamingRelPath: string | null;
  readonly rows: SidebarRow[];
  readonly isSearchPanelShowing: boolean;
  getVisibleRows(): SidebarRow[];
  getSearchResultFilePaths(): string[];
  fetchFolderMetadata?: (paths: string[], includeCounts: boolean) => Promise<TreeMetadata[]>;
  onTreeMetadataUpdated(): void;
  onSearchMetadataUpdated(): void;
}

export class SidebarMetadataController {
  readonly entries = new Map<string, TreeMetadata>();
  private generation = 0;
  private searchGeneration = -1;
  private searchRequested = new Set<string>();
  private running: number | null = null;
  private pending = false;
  private refreshAll = false;

  constructor(private readonly host: SidebarMetadataHost) {}

  reset(): void {
    this.generation++;
    this.entries.clear();
  }

  bumpGeneration(): void {
    this.generation++;
  }

  prune(keep: (relPath: string) => boolean): void {
    for (const path of this.entries.keys()) {
      if (!keep(path)) this.entries.delete(path);
    }
  }

  refresh(refreshAll = false): void {
    this.refreshAll ||= refreshAll;
    this.pending = this.host.showModified || this.host.showSize;
    void this.loadMetadata();
  }

  private async loadMetadata(): Promise<void> {
    if (
      this.running === this.generation
      || !this.pending
      || !this.host.fetchFolderMetadata
      || this.host.viewKind !== "folder"
    ) {
      return;
    }
    this.running = this.generation;
    this.pending = false;
    const generation = this.generation;
    const refreshAll = this.refreshAll;
    this.refreshAll = false;
    const sourceRows = refreshAll ? this.host.getVisibleRows() : this.host.rows;
    const showAny = this.host.showModified || this.host.showSize;
    const candidates = sourceRows.filter((row) =>
      (row.kind === "file" || row.kind === "archive" || (row.kind === "dir" && showAny))
      && (refreshAll || !this.entries.has(row.relPath))
    );
    const pathsToLoad = candidates.map((row) => row.relPath);
    try {
      await this.fetchBatches(
        pathsToLoad,
        this.host.showSize,
        generation,
        (batch, values) => {
          let changed = false;
          batch.forEach((path, i) => {
            const value = values[i];
            const previous = this.entries.get(path);
            if (
              value
              && (
                !previous
                || value.size !== previous.size
                || value.modified !== previous.modified
                || value.incomplete !== previous.incomplete
                || value.is_link !== previous.is_link
                || value.child_count !== previous.child_count
              )
            ) {
              this.entries.set(path, value);
              changed = true;
            }
          });
          return changed;
        },
        (batch) => {
          let changed = false;
          batch.forEach((path) => {
            if (!this.entries.get(path)?.incomplete) {
              this.entries.set(path, { size: 0, modified: null, incomplete: true, is_link: false });
              changed = true;
            }
          });
          return changed;
        },
        () => this.host.onTreeMetadataUpdated(),
      );
    } finally {
      if (this.running === generation) this.running = null;
      void this.loadMetadata();
    }
  }

  async loadSearchMetadata(): Promise<void> {
    if (!this.host.isSearchPanelShowing || this.host.viewKind !== "folder" || !this.host.fetchFolderMetadata) {
      return;
    }
    if (this.searchGeneration !== this.generation) {
      this.searchRequested.clear();
      this.searchGeneration = this.generation;
    }
    const generation = this.generation;
    const pathsToLoad = this.host.getSearchResultFilePaths().filter((path) =>
      !isArchiveEntryPath(path) && !this.entries.has(path) && !this.searchRequested.has(path)
    );
    if (!pathsToLoad.length) return;
    for (const path of pathsToLoad) this.searchRequested.add(path);
    await this.fetchBatches(
      pathsToLoad,
      false,
      generation,
      (batch, values) => {
        let changed = false;
        batch.forEach((path, index) => {
          const value = values[index];
          if (value) {
            this.entries.set(path, value);
            if (value.modified != null || value.size != null) changed = true;
          }
        });
        return changed;
      },
      null,
      () => this.host.onSearchMetadataUpdated(),
    );
  }

  private async fetchBatches(
    pathsToLoad: string[],
    includeCounts: boolean,
    generation: number,
    applyValues: (batch: string[], values: TreeMetadata[]) => boolean,
    onError: ((batch: string[]) => boolean) | null,
    onChanged: () => void,
  ): Promise<void> {
    const fetchFolderMetadata = this.host.fetchFolderMetadata;
    if (!fetchFolderMetadata) return;
    for (let i = 0; i < pathsToLoad.length; i += 64) {
      if (generation !== this.generation) break;
      const batch = pathsToLoad.slice(i, i + 64);
      let changed = false;
      try {
        const values = await fetchFolderMetadata(batch, includeCounts);
        if (generation !== this.generation) break;
        changed = applyValues(batch, values);
      } catch {
        if (generation !== this.generation) break;
        changed = onError ? onError(batch) : false;
      }
      if (changed && !this.host.renamingRelPath) onChanged();
    }
  }
}
