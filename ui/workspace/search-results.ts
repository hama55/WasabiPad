import type { Pos, WorkspaceSearchOptions, WorkspaceSearchResult } from "../api";

// 検索結果をファイル単位のツリーへ組み直す。表示の都合しか知らない純関数として
// 切り出し、DOM を作る Sidebar から独立してテストできるようにする。

export interface ResultGroup {
  relPath: string;
  fileName: string;
  dirPath: string; // ルートからの親フォルダ ("" ならルート直下)
  matches: WorkspaceSearchResult[];
}

export interface FileNameSingleEntry {
  kind: "single";
  relPath: string;
  fileName: string;
  dirPath: string;
  match: WorkspaceSearchResult;
  maxScore: number;
}

export interface FileNameGroupEntry {
  kind: "group";
  dirPath: string;
  matches: WorkspaceSearchResult[];
  maxScore: number;
}

export type FileNameEntry = FileNameSingleEntry | FileNameGroupEntry;

export interface SectionedSearchResults {
  fileNameEntries: FileNameEntry[];
  fileNameCount: number;
  contentGroups: ResultGroup[];
  contentMatchCount: number;
  uniqueFileCount: number;
}

// ファイル名一致は本文の位置を持たない。検索結果を開く入口が増えても、
// 本文へ飛べる結果だけを同じ規則で判定する。
export function searchResultGoto(result: Pick<WorkspaceSearchResult, "is_filename" | "line" | "col">): Pos | undefined {
  return result.is_filename ? undefined : { line: result.line, col: result.col };
}

// 結果の並びはここだけが決める (途中経過も確定結果も同じ関数を通す)。
// 途中経過は走査順で届くので UI 側の並べ替えは避けられない。backend でも並べると
// 同じ規則が2実装になり、片方だけ直したときに検索が終わった瞬間に並びが飛ぶ。
export function isScoreOrderMode(
  options: Pick<WorkspaceSearchOptions, "search_file_names" | "search_contents">
): boolean {
  return options.search_file_names && !options.search_contents;
}

export function compareSearchResults(
  a: WorkspaceSearchResult,
  b: WorkspaceSearchResult,
  scoreOrder: boolean
): number {
  if (scoreOrder) {
    return b.score - a.score || compare(a.rel_path, b.rel_path);
  }
  const kindA = a.is_filename ? 0 : 1;
  const kindB = b.is_filename ? 0 : 1;
  return compare(a.rel_path, b.rel_path) || kindA - kindB || a.line - b.line || a.col - b.col;
}

export function sortResults(
  results: WorkspaceSearchResult[],
  options: Pick<WorkspaceSearchOptions, "search_file_names" | "search_contents">
): WorkspaceSearchResult[] {
  const sorted = [...results];
  const scoreOrder = isScoreOrderMode(options);
  sorted.sort((a, b) => compareSearchResults(a, b, scoreOrder));
  return sorted;
}

// localeCompare は言語設定で並びが変わる。環境によらず同じ並びにするため素の大小比較
export const compareRelPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compare = compareRelPath;

// パス順に並んでいるため、隣り合う同じパスをまとめるだけでよい
export function groupResults(results: WorkspaceSearchResult[]): ResultGroup[] {
  const groups: ResultGroup[] = [];
  for (const result of results) {
    const last = groups[groups.length - 1];
    if (last?.relPath === result.rel_path) {
      last.matches.push(result);
      continue;
    }
    const cut = result.rel_path.lastIndexOf("/");
    groups.push({
      relPath: result.rel_path,
      fileName: result.rel_path.slice(cut + 1),
      dirPath: cut < 0 ? "" : result.rel_path.slice(0, cut),
      matches: [result],
    });
  }
  return groups;
}

interface DirTrieNode {
  path: string;
  children: Map<string, DirTrieNode>;
  directMatches: WorkspaceSearchResult[];
}

function splitRelPath(relPath: string): { fileName: string; dirPath: string } {
  const cut = relPath.lastIndexOf("/");
  return {
    fileName: relPath.slice(cut + 1),
    dirPath: cut < 0 ? "" : relPath.slice(0, cut),
  };
}

// フォルダパス単位の最長共通フォルダ（最大公約数）で1階層グループ化する。
// パス Trie をボトムアップ走査することで O(N * L) で処理し、サブグループを作らない。
export function groupFileNameResults(
  results: WorkspaceSearchResult[],
  scoreOrder: boolean
): FileNameEntry[] {
  if (!results.length) return [];
  const root: DirTrieNode = { path: "", children: new Map(), directMatches: [] };
  for (const match of results) {
    const { dirPath } = splitRelPath(match.rel_path);
    if (!dirPath) {
      root.directMatches.push(match);
      continue;
    }
    let node = root;
    let prefix = "";
    for (const segment of dirPath.split("/")) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      let child = node.children.get(segment);
      if (!child) {
        child = { path: prefix, children: new Map(), directMatches: [] };
        node.children.set(segment, child);
      }
      node = child;
    }
    node.directMatches.push(match);
  }

  const entries: FileNameEntry[] = [];

  const collect = (node: DirTrieNode, isRoot: boolean): WorkspaceSearchResult[] => {
    const pool: WorkspaceSearchResult[] = [...node.directMatches];
    for (const child of node.children.values()) {
      const remaining = collect(child, false);
      if (remaining.length) pool.push(...remaining);
    }
    if (isRoot) {
      for (const match of pool) {
        const { fileName, dirPath } = splitRelPath(match.rel_path);
        entries.push({
          kind: "single",
          relPath: match.rel_path,
          fileName,
          dirPath,
          match,
          maxScore: match.score,
        });
      }
      return [];
    }
    if (pool.length >= 2) {
      pool.sort((a, b) => compareSearchResults(a, b, scoreOrder));
      let maxScore = pool[0].score;
      for (let i = 1; i < pool.length; i++) {
        if (pool[i].score > maxScore) maxScore = pool[i].score;
      }
      entries.push({
        kind: "group",
        dirPath: node.path,
        matches: pool,
        maxScore,
      });
      return [];
    }
    return pool;
  };

  collect(root, true);

  const entryKey = (entry: FileNameEntry) => (entry.kind === "group" ? `${entry.dirPath}/` : entry.relPath);
  entries.sort((a, b) =>
    scoreOrder
      ? b.maxScore - a.maxScore || compare(entryKey(a), entryKey(b))
      : compare(entryKey(a), entryKey(b))
  );
  return entries;
}

export function sectionSearchResults(
  results: WorkspaceSearchResult[],
  options: Pick<WorkspaceSearchOptions, "search_file_names" | "search_contents">
): SectionedSearchResults {
  const scoreOrder = isScoreOrderMode(options);
  const fileNameMatches: WorkspaceSearchResult[] = [];
  const contentMatches: WorkspaceSearchResult[] = [];
  const uniqueFiles = new Set<string>();
  for (const result of results) {
    uniqueFiles.add(result.rel_path);
    if (result.is_filename) fileNameMatches.push(result);
    else contentMatches.push(result);
  }
  const fileNameEntries = groupFileNameResults(fileNameMatches, scoreOrder);
  contentMatches.sort((a, b) => compareSearchResults(a, b, false));
  const contentGroups = groupResults(contentMatches);
  return {
    fileNameEntries,
    fileNameCount: fileNameMatches.length,
    contentGroups,
    contentMatchCount: contentMatches.length,
    uniqueFileCount: uniqueFiles.size,
  };
}

const SURROGATE_RE = /[\uD800-\uDFFF]/;

// backend が返す範囲は char 単位。サロゲートペアがない文字列 (大半) は
// UTF-16 index と一致するため slice で高速に切る。サロゲートペア含有時のみ配列展開する。
export function highlightedPreview(
  preview: string,
  highlights: [number, number][]
): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (highlights.length === 0) {
    frag.append(preview);
    return frag;
  }
  if (!SURROGATE_RE.test(preview)) {
    let at = 0;
    for (const [start, length] of highlights) {
      if (start < at || start >= preview.length) continue;
      if (start > at) frag.append(preview.slice(at, start));
      const mark = document.createElement("mark");
      mark.textContent = preview.slice(start, start + length);
      frag.append(mark);
      at = start + length;
    }
    if (at < preview.length) frag.append(preview.slice(at));
    return frag;
  }
  const chars = [...preview];
  let at = 0;
  for (const [start, length] of highlights) {
    if (start < at || start >= chars.length) continue; // 壊れた範囲は無視して素で出す
    frag.append(chars.slice(at, start).join(""));
    const mark = document.createElement("mark");
    mark.textContent = chars.slice(start, start + length).join("");
    frag.append(mark);
    at = start + length;
  }
  frag.append(chars.slice(at).join(""));
  return frag;
}
