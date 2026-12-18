export type TreeSortColumn = "name" | "modified" | "size";
export type TreeSortDirection = "asc" | "desc";

export interface TreeSortState {
  column: TreeSortColumn;
  direction: TreeSortDirection;
}

export const DEFAULT_TREE_SORT: TreeSortState = {
  column: "name",
  direction: "asc",
};

export interface SortableTreeRow {
  label: string;
  relPath: string;
  depth: number;
  kind: "dir" | "file" | "archive" | "archiveDir" | "archiveEntry";
  isLink?: boolean;
}

export interface TreeSortMetadata {
  size: number;
  modified: number | null;
  incomplete?: boolean;
  is_link?: boolean;
}

export function isTreeSortState(value: unknown): value is TreeSortState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const validColumn = candidate.column === "name" || candidate.column === "modified" || candidate.column === "size";
  const validDirection = candidate.direction === "asc" || candidate.direction === "desc";
  return validColumn && validDirection;
}

export function nextTreeSort(current: Readonly<TreeSortState>, clicked: TreeSortColumn): TreeSortState {
  if (current.column === clicked) {
    return { column: clicked, direction: current.direction === "asc" ? "desc" : "asc" };
  }
  return { column: clicked, direction: clicked === "name" ? "asc" : "desc" };
}

export function normalizeTreeSortForColumns(
  sort: Readonly<TreeSortState>,
  showModified: boolean,
  showSize: boolean,
): TreeSortState {
  if ((sort.column === "modified" && !showModified) || (sort.column === "size" && !showSize)) {
    return { ...DEFAULT_TREE_SORT };
  }
  return { column: sort.column, direction: sort.direction };
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function compareCodePoints(a: string, b: string): number {
  const ac = [...a];
  const bc = [...b];
  const len = Math.min(ac.length, bc.length);
  for (let i = 0; i < len; i++) {
    const diff = (ac[i].codePointAt(0) ?? 0) - (bc[i].codePointAt(0) ?? 0);
    if (diff !== 0) return diff;
  }
  return ac.length - bc.length;
}

export function naturalNameCompare(a: string, b: string): number {
  const ac = [...a.toLowerCase()];
  const bc = [...b.toLowerCase()];
  let ai = 0;
  let bi = 0;

  while (ai < ac.length && bi < bc.length) {
    if (isAsciiDigit(ac[ai]) && isAsciiDigit(bc[bi])) {
      let aEnd = ai;
      while (aEnd < ac.length && isAsciiDigit(ac[aEnd])) aEnd++;
      let bEnd = bi;
      while (bEnd < bc.length && isAsciiDigit(bc[bEnd])) bEnd++;

      const an = ac.slice(ai, aEnd).join("");
      const bn = bc.slice(bi, bEnd).join("");
      const av = an.replace(/^0+/, "") || "0";
      const bv = bn.replace(/^0+/, "") || "0";

      if (av.length !== bv.length) return av.length - bv.length;
      if (av !== bv) return av < bv ? -1 : 1;
      if (an.length !== bn.length) return an.length - bn.length;

      ai = aEnd;
      bi = bEnd;
      continue;
    }

    const diff = (ac[ai].codePointAt(0) ?? 0) - (bc[bi].codePointAt(0) ?? 0);
    if (diff !== 0) return diff;
    ai++;
    bi++;
  }

  return ac.length - bc.length;
}

export function compareNaturalNamesWithTieBreak(a: string, b: string): number {
  const natural = naturalNameCompare(a, b);
  return natural !== 0 ? natural : compareCodePoints(a, b);
}

interface SubtreeNode<T extends SortableTreeRow> {
  row: T;
  dirChildren: SubtreeNode<T>[];
  opaqueDescendants: T[];
}

function parseSubtrees<T extends SortableTreeRow>(
  rows: readonly T[],
  startIndex: number,
  targetDepth: number,
): { nodes: SubtreeNode<T>[]; nextIndex: number } {
  const nodes: SubtreeNode<T>[] = [];
  let i = startIndex;

  while (i < rows.length && rows[i].depth === targetDepth) {
    const row = rows[i++];
    if (row.kind === "dir") {
      if (i < rows.length && rows[i].depth > targetDepth) {
        const childResult = parseSubtrees(rows, i, rows[i].depth);
        nodes.push({ row, dirChildren: childResult.nodes, opaqueDescendants: [] });
        i = childResult.nextIndex;
      } else {
        nodes.push({ row, dirChildren: [], opaqueDescendants: [] });
      }
    } else {
      const opaqueDescendants: T[] = [];
      while (i < rows.length && rows[i].depth > targetDepth) {
        opaqueDescendants.push(rows[i++]);
      }
      nodes.push({ row, dirChildren: [], opaqueDescendants });
    }
  }

  return { nodes, nextIndex: i };
}

function numericSortValue(
  row: SortableTreeRow,
  column: "modified" | "size",
  metadata: ReadonlyMap<string, TreeSortMetadata>,
): number | null {
  const meta = metadata.get(row.relPath);
  if (!meta || meta.incomplete) return null;
  if (column === "size") {
    if (meta.is_link || row.isLink) return null;
    return meta.size;
  }
  if (meta.modified == null) return null;
  return meta.modified;
}

function compareFolderSiblings(
  a: SortableTreeRow,
  b: SortableTreeRow,
  sort: Readonly<TreeSortState>,
  metadata: ReadonlyMap<string, TreeSortMetadata>,
): number {
  const aIsDir = a.kind === "dir";
  const bIsDir = b.kind === "dir";
  if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;

  if (sort.column === "name") {
    const natural = naturalNameCompare(a.label, b.label);
    if (natural !== 0) return sort.direction === "asc" ? natural : -natural;
    return compareCodePoints(a.label, b.label);
  }

  if (sort.column === "size" && aIsDir && bIsDir) {
    return compareNaturalNamesWithTieBreak(a.label, b.label);
  }

  const aVal = numericSortValue(a, sort.column, metadata);
  const bVal = numericSortValue(b, sort.column, metadata);
  if (aVal === null || bVal === null) {
    if (aVal !== bVal) return aVal === null ? 1 : -1;
    return compareNaturalNamesWithTieBreak(a.label, b.label);
  }
  if (aVal !== bVal) {
    return sort.direction === "asc" ? aVal - bVal : bVal - aVal;
  }
  return compareNaturalNamesWithTieBreak(a.label, b.label);
}

function flattenSorted<T extends SortableTreeRow>(
  nodes: SubtreeNode<T>[],
  sort: Readonly<TreeSortState>,
  metadata: ReadonlyMap<string, TreeSortMetadata>,
  out: T[],
): void {
  nodes.sort((a, b) => compareFolderSiblings(a.row, b.row, sort, metadata));
  for (const node of nodes) {
    out.push(node.row);
    if (node.dirChildren.length > 0) {
      flattenSorted(node.dirChildren, sort, metadata, out);
    } else if (node.opaqueDescendants.length > 0) {
      for (const descendant of node.opaqueDescendants) {
        out.push(descendant);
      }
    }
  }
}

export function sortTreeRows<T extends SortableTreeRow>(
  rows: readonly T[],
  sort: Readonly<TreeSortState>,
  metadata: ReadonlyMap<string, TreeSortMetadata>,
): T[] {
  if (rows.length <= 1) return rows.slice();
  const baseDepth = rows[0].depth;
  const { nodes } = parseSubtrees(rows, 0, baseDepth);
  const out: T[] = [];
  flattenSorted(nodes, sort, metadata, out);
  return out;
}

export function sizeBarPercent(size: number, minSize: number, maxSize: number): number {
  if (minSize === 0 && maxSize === 0) return 0;
  if (minSize === maxSize) return 50;
  const minLog = Math.log1p(minSize);
  const maxLog = Math.log1p(maxSize);
  const denom = maxLog - minLog;
  if (denom <= 0) return 50;
  const pct = ((Math.log1p(size) - minLog) / denom) * 100;
  return Math.max(0, Math.min(100, pct));
}
