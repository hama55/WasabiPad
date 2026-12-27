import type { Pos } from "../api";
import { isEditorViewState, type EditorViewState } from "./editor-view-state";
import { isTreeSortState, type TreeSortState } from "./tree-sort";

export interface StoredTab {
  id: string;
  path: string | null;
  kind: "file" | "folder" | "blank";
  label: string;
  favoriteLabel?: string;
  customLabel?: string;
  draftDirectory?: string;
  draftSavePath?: string | null;
  goto?: Pos;
  fragment?: string;
  viewState?: EditorViewState;
  selectedRelPath?: string;
  selectedLine?: number;
  fileTreeWidth?: number;
  fileTreeSort?: TreeSortState;
  privacyMode?: boolean;
}

export interface StoredTabs {
  tabs: StoredTab[];
  activeId: string | null;
}

function isPos(value: unknown): value is Pos {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Pos>;
  return typeof candidate.line === "number"
    && Number.isInteger(candidate.line)
    && candidate.line >= 0
    && typeof candidate.col === "number"
    && Number.isInteger(candidate.col)
    && candidate.col >= 0;
}

export function isFavoriteLabel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isCustomLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isStoredTab(value: unknown): value is StoredTab {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<StoredTab>;
  return typeof candidate.id === "string"
    && (typeof candidate.path === "string" || candidate.path === null)
    && (candidate.kind === "file" || candidate.kind === "folder" || candidate.kind === "blank")
    && typeof candidate.label === "string"
    && (!("favoriteLabel" in candidate) || candidate.favoriteLabel === undefined || isFavoriteLabel(candidate.favoriteLabel))
    && (!("customLabel" in candidate) || candidate.customLabel === undefined || isCustomLabel(candidate.customLabel))
    && (!("draftDirectory" in candidate) || candidate.draftDirectory === undefined || typeof candidate.draftDirectory === "string")
    && (candidate.draftSavePath === undefined || candidate.draftSavePath === null || typeof candidate.draftSavePath === "string")
    && (!("goto" in candidate) || candidate.goto === undefined || isPos(candidate.goto))
    && (!("fragment" in candidate) || candidate.fragment === undefined || typeof candidate.fragment === "string")
    && (!("selectedRelPath" in candidate) || candidate.selectedRelPath === undefined || typeof candidate.selectedRelPath === "string")
    && (!("selectedLine" in candidate) || candidate.selectedLine === undefined
      || (typeof candidate.selectedLine === "number" && Number.isInteger(candidate.selectedLine) && candidate.selectedLine >= 0))
    && (!("fileTreeWidth" in candidate) || candidate.fileTreeWidth === undefined
      || (typeof candidate.fileTreeWidth === "number" && Number.isFinite(candidate.fileTreeWidth)))
    && (!("fileTreeSort" in candidate) || candidate.fileTreeSort === undefined || isTreeSortState(candidate.fileTreeSort))
    && (!("privacyMode" in candidate) || candidate.privacyMode === undefined || typeof candidate.privacyMode === "boolean")
    && (!("viewState" in candidate) || candidate.viewState === undefined || isEditorViewState(candidate.viewState));
}

export function isStoredTabs(value: unknown): value is StoredTabs {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<StoredTabs>;
  return Array.isArray(candidate.tabs)
    && candidate.tabs.every(isStoredTab)
    && (typeof candidate.activeId === "string" || candidate.activeId === null);
}

export function normalizeStoredTabs(value: unknown): StoredTabs | null {
  if (isStoredTabs(value)) return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const candidate = value as Partial<StoredTabs>;
  if (!Array.isArray(candidate.tabs)
    || (typeof candidate.activeId !== "string" && candidate.activeId !== null)) return null;
  const tabs = candidate.tabs.map((tab) => {
    if (isStoredTab(tab)) return tab;
    if (typeof tab !== "object" || tab === null || Array.isArray(tab)) return null;
    const cleaned = { ...(tab as Record<string, unknown>) };
    if ("fileTreeWidth" in cleaned && cleaned.fileTreeWidth !== undefined
      && !(typeof cleaned.fileTreeWidth === "number" && Number.isFinite(cleaned.fileTreeWidth))) {
      delete cleaned.fileTreeWidth;
    }
    if ("fileTreeSort" in cleaned && cleaned.fileTreeSort !== undefined && !isTreeSortState(cleaned.fileTreeSort)) {
      delete cleaned.fileTreeSort;
    }
    if ("privacyMode" in cleaned && cleaned.privacyMode !== undefined && typeof cleaned.privacyMode !== "boolean") {
      delete cleaned.privacyMode;
    }
    if ("favoriteLabel" in cleaned && cleaned.favoriteLabel !== undefined && !isFavoriteLabel(cleaned.favoriteLabel)) {
      delete cleaned.favoriteLabel;
    }
    if ("customLabel" in cleaned && cleaned.customLabel !== undefined && !isCustomLabel(cleaned.customLabel)) {
      delete cleaned.customLabel;
    }
    return isStoredTab(cleaned) ? cleaned : null;
  });
  return tabs.every((tab): tab is StoredTab => tab !== null)
    ? { tabs, activeId: candidate.activeId }
    : null;
}
