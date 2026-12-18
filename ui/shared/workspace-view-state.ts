import type { WorkspaceSearchOptions, WorkspaceSearchOutcome, WorkspaceSearchResult } from "../api";
import type { TreeSortState } from "./tree-sort";

export interface WorkspaceSearchViewState {
  open?: boolean;
  pattern: string;
  options: WorkspaceSearchOptions;
  outcome: WorkspaceSearchOutcome | "stopped" | null;
  partial: WorkspaceSearchResult[];
  selected: string | null;
  collapseByDefault: boolean;
  collapsed: string[];
  collapseTouched: boolean;
}

export interface SidebarViewState {
  kind: "folder" | "archive" | null;
  expandedRelPaths: string[];
  search: WorkspaceSearchViewState | null;
  fileTreeWidth?: number;
  fileTreeSort?: TreeSortState;
}
