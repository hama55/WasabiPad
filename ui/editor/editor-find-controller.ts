import type * as api from "../api";
import type { Pos } from "../api";
import { comparePos as cmp } from "../shared/pos";
import { transformTrackedRange } from "../shared/viewer-range";
import { planMatchReplaceEdits } from "./editor-edit-plan";
import { findForward } from "./editor-find-loop";
import { findProgressPercent, unescapePattern } from "./editor-math";
import type { EditorMutationController } from "./editor-mutation";
import type { FindBar } from "./findbar";
import type { EditorSearchResults } from "./editor-search-results";
import type { LineCache } from "./line-cache";
import type { Selection } from "./selection";

export interface FindMatchState {
  start: Pos;
  end: Pos;
  pat: string;
  matchCase: boolean;
  useRegex: boolean;
  wholeWord: boolean;
}

export interface ReplacementSelectionState {
  start: Pos;
  end: Pos;
  backwards: boolean;
}

export interface EditorFindContext {
  doc: api.DocumentClient;
  sel: Selection;
  lineCache: LineCache;
  findBar: FindBar;
  findResults: EditorSearchResults;
  mutation: EditorMutationController;
  getLineCount: () => number;
  getDocumentGeneration: () => number;
  isReadOnly: () => boolean;
  isHuge: () => boolean;
  isBusy: () => boolean;
  setBusy: (busy: boolean) => void;
  getFindGen: () => number;
  nextFindGen: () => number;
  getLastFindMatch: () => FindMatchState | null;
  setLastFindMatch: (match: FindMatchState | null) => void;
  nextDocFindSeq: () => number;
  getActiveDocFindId: () => number;
  setActiveDocFindId: (id: number) => void;
  cancelActiveDocFind: () => void;
  setFindHighlightQuery: (pat: string, matchCase: boolean, useRegex: boolean, wholeWord: boolean) => void;
  hasPanelSelection: () => boolean;
  getReplacementSelection: () => ReplacementSelectionState | null;
  applyResult: (result: api.EditResult, fromLine: number, edits?: api.EditManyItem[]) => void;
  selectAndCenter: (start: Pos, end: Pos, focus?: boolean) => void;
  ensureVisible: () => void;
  render: () => void;
  notifyCursor: () => void;
  onError: (title: string, error: unknown) => Promise<void>;
  confirmMessage: (title: string, message: string, okLabel: string, cancelLabel?: string) => Promise<boolean>;
}

const FIND_BUDGET = 20_000;
const REPLACE_BUDGET = 2_000;
const REPLACE_WARN_THRESHOLD = 5_000;

export function createEditorFindController(ctx: EditorFindContext) {
  async function doFind(
    pat: string,
    forward: boolean,
    matchCase: boolean,
    useRegex = false,
    wholeWord = false,
  ): Promise<boolean> {
    if (ctx.isBusy()) return false;
    ctx.cancelActiveDocFind();
    const myGen = ctx.nextFindGen();
    const previousMatch = ctx.getLastFindMatch();
    const p = useRegex ? pat : unescapePattern(pat);
    ctx.setFindHighlightQuery(p, matchCase, useRegex, wholeWord);
    ctx.findResults.refresh({ pat: p, matchCase, useRegex, wholeWord }, ctx.isHuge() ? 350 : 80);
    ctx.setLastFindMatch(null);
    if (!p) return false;
    const selectionIsPrevious = previousMatch
      && cmp(ctx.sel.anchor, previousMatch.start) === 0
      && cmp(ctx.sel.caret, previousMatch.end) === 0;
    const refiningCurrent = forward && selectionIsPrevious
      && (
        previousMatch.pat !== p
        || previousMatch.matchCase !== matchCase
        || previousMatch.useRegex !== useRegex
        || previousMatch.wholeWord !== wholeWord
      );
    let from = forward ? (refiningCurrent ? previousMatch.start : ctx.sel.norm()[1]) : ctx.sel.norm()[0];
    if (!refiningCurrent && selectionIsPrevious && cmp(previousMatch.start, previousMatch.end) === 0) {
      const length = await ctx.lineCache.lineLength(from.line);
      if (myGen !== ctx.getFindGen()) return false;
      const lineCount = ctx.getLineCount();
      if (forward) {
        from = from.col < length
          ? { ...from, col: from.col + 1 }
          : from.line + 1 < lineCount ? { line: from.line + 1, col: 0 } : { line: 0, col: 0 };
      } else {
        from = from.col > 0
          ? { ...from, col: from.col - 1 }
          : {
              line: (from.line + lineCount - 1) % lineCount,
              col: await ctx.lineCache.lineLength((from.line + lineCount - 1) % lineCount),
            };
      }
      if (myGen !== ctx.getFindGen()) return false;
    }
    if (ctx.doc.docFind) {
      const searchId = ctx.nextDocFindSeq();
      ctx.setActiveDocFindId(searchId);
      const outcome = await ctx.doc.docFind(p, from, forward, matchCase, useRegex, wholeWord, true, searchId);
      if (ctx.getActiveDocFindId() === searchId) ctx.setActiveDocFindId(0);
      if (myGen !== ctx.getFindGen() || outcome.kind === "Cancelled") return false;
      if (outcome.kind !== "Found") {
        ctx.setLastFindMatch(null);
        return false;
      }
      ctx.findBar.setProgress("");
      ctx.selectAndCenter(outcome.start, outcome.end, false);
      ctx.setLastFindMatch({ start: outcome.start, end: outcome.end, pat: p, matchCase, useRegex, wholeWord });
      return true;
    }
    if (!forward) {
      const r = await ctx.doc.find(p, from, false, matchCase, useRegex, wholeWord);
      if (myGen !== ctx.getFindGen()) return false;
      if (!r) {
        ctx.setLastFindMatch(null);
        return false;
      }
      ctx.selectAndCenter(r.start, r.end, false);
      ctx.setLastFindMatch({ start: r.start, end: r.end, pat: p, matchCase, useRegex, wholeWord });
      return true;
    }
    const outcome = await findForward(
      ctx.doc,
      p,
      from,
      matchCase,
      FIND_BUDGET,
      () => myGen === ctx.getFindGen(),
      (cursor) => ctx.findBar.setProgress(
        `検索中… ${findProgressPercent(cursor, from.line, ctx.getLineCount())}%`,
      ),
      useRegex,
      wholeWord,
    );
    if (myGen !== ctx.getFindGen()) return false;
    if (!outcome || outcome.kind !== "Found") {
      ctx.setLastFindMatch(null);
      return false;
    }
    ctx.findBar.setProgress("");
    ctx.selectAndCenter(outcome.start, outcome.end, false);
    ctx.setLastFindMatch({ start: outcome.start, end: outcome.end, pat: p, matchCase, useRegex, wholeWord });
    return true;
  }

  async function doReplaceNext(
    pat: string,
    rep: string,
    matchCase: boolean,
    useRegex = false,
    wholeWord = false,
  ): Promise<boolean> {
    if (ctx.isBusy()) return false;
    if (ctx.isReadOnly()) return doFind(pat, true, matchCase, useRegex, wholeWord);
    const p = useRegex ? pat : unescapePattern(pat);
    if (!p) return false;
    const generation = ctx.getDocumentGeneration();
    const m = ctx.getLastFindMatch();
    if (
      m && m.pat === p && m.matchCase === matchCase && m.useRegex === useRegex && m.wholeWord === wholeWord
      && cmp(ctx.sel.anchor, m.start) === 0 && cmp(ctx.sel.caret, m.end) === 0
    ) {
      const r = unescapePattern(rep);
      const replaced = await ctx.mutation.enqueue(async (isCurrent) => {
        if (!isCurrent() || ctx.isReadOnly() || ctx.isBusy()) return false;
        if (
          ctx.getLastFindMatch() !== m
          || cmp(ctx.sel.anchor, m.start) !== 0
          || cmp(ctx.sel.caret, m.end) !== 0
        ) return false;
        const res = await ctx.doc.edit(m.start, m.end, ctx.sel.caret, r, false);
        if (!isCurrent()) return false;
        ctx.setLastFindMatch(null);
        ctx.applyResult(res, m.start.line, [{ start: m.start, end: m.end, text: r }]);
        if (cmp(m.start, m.end) === 0) {
          ctx.setLastFindMatch({ ...m, start: { ...ctx.sel.caret }, end: { ...ctx.sel.caret } });
        }
        ctx.ensureVisible();
        ctx.render();
        ctx.notifyCursor();
        return true;
      }, false);
      if (!replaced || generation !== ctx.getDocumentGeneration()) return false;
    }
    if (generation !== ctx.getDocumentGeneration()) return false;
    return doFind(pat, true, matchCase, useRegex, wholeWord);
  }

  async function doReplaceSelection(
    pat: string,
    rep: string,
    matchCase: boolean,
    useRegex = false,
    wholeWord = false,
  ): Promise<number> {
    if (ctx.isReadOnly() || ctx.isBusy()) return 0;
    const usePanel = ctx.hasPanelSelection();
    const selection = ctx.getReplacementSelection();
    if (!usePanel && !selection) return 0;
    const p = useRegex ? pat : unescapePattern(pat);
    if (!p) return 0;
    const r = unescapePattern(rep);

    return ctx.mutation.enqueue(async (isCurrent) => {
      if (!isCurrent() || ctx.isReadOnly() || ctx.isBusy()) return 0;
      const maxSelectionReplaceMatches = 50_000;
      if (ctx.hasPanelSelection()) {
        const panelQuery = ctx.findResults.currentQuery;
        if (
          !panelQuery
          || panelQuery.pat !== p
          || panelQuery.matchCase !== matchCase
          || panelQuery.useRegex !== useRegex
          || panelQuery.wholeWord !== wholeWord
        ) {
          return 0;
        }
        const selectedMatches = ctx.findResults.selectedMatches();
        if (selectedMatches.length > maxSelectionReplaceMatches) {
          await ctx.onError(
            "選択範囲の置換を実行できませんでした",
            "選択範囲内の一致件数が上限（50,000件）を超えています。すべて置換を使用してください",
          );
          return 0;
        }
        const edits = planMatchReplaceEdits(selectedMatches, r);
        if (edits.length === 0) return 0;
        ctx.setBusy(true);
        try {
          const primaryIndex = edits.length - 1;
          const result = await ctx.doc.editMany(edits, ctx.sel.caret, primaryIndex);
          if (!isCurrent()) return 0;
          ctx.findResults.clearSelection();
          ctx.applyResult(
            { caret: result.carets[primaryIndex] ?? ctx.sel.caret, line_count: result.line_count },
            edits[0].start.line,
            edits,
          );
          ctx.ensureVisible();
          ctx.render();
          ctx.notifyCursor();
          return edits.length;
        } finally {
          ctx.setBusy(false);
        }
      }
      if (usePanel || !selection) return 0;
      const { start, end, backwards } = selection;
      ctx.setBusy(true);
      try {
        const matches = await ctx.doc.findAllInRange(
          p,
          start.line,
          end.line + 1,
          matchCase,
          useRegex,
          wholeWord,
          maxSelectionReplaceMatches + 1,
        );
        if (!isCurrent()) return 0;
        if (matches.length > maxSelectionReplaceMatches) {
          await ctx.onError(
            "選択範囲の置換を実行できませんでした",
            "選択範囲内の一致件数が上限（50,000件）を超えています。すべて置換を使用してください",
          );
          return 0;
        }
        const edits = planMatchReplaceEdits(
          matches.filter((match) => cmp(match.start, start) >= 0 && cmp(match.end, end) <= 0),
          r,
        );
        if (edits.length === 0) return 0;
        const primaryIndex = edits.length - 1;
        const result = await ctx.doc.editMany(edits, ctx.sel.caret, primaryIndex);
        if (!isCurrent()) return 0;
        const updated = transformTrackedRange({ start, end }, edits);
        ctx.applyResult(
          { caret: result.carets[primaryIndex] ?? ctx.sel.caret, line_count: result.line_count },
          start.line,
          edits,
        );
        ctx.sel.anchor = backwards ? updated.end : updated.start;
        ctx.sel.caret = backwards ? updated.start : updated.end;
        ctx.ensureVisible();
        ctx.render();
        ctx.notifyCursor();
        return edits.length;
      } finally {
        ctx.setBusy(false);
      }
    }, 0);
  }

  async function doReplaceAll(
    pat: string,
    rep: string,
    matchCase: boolean,
    useRegex = false,
    wholeWord = false,
  ): Promise<number> {
    if (ctx.isReadOnly() || ctx.isBusy()) return 0;
    const p = useRegex ? pat : unescapePattern(pat);
    if (!p) return 0;
    const r = unescapePattern(rep);
    return ctx.mutation.enqueue(async (isCurrent) => {
      if (!isCurrent() || ctx.isReadOnly() || ctx.isBusy()) return 0;
      ctx.setBusy(true);
      try {
        let warned = false;
        for (;;) {
          if (!isCurrent()) return 0;
          const res = await ctx.doc.replaceAllChunk(p, r, matchCase, REPLACE_BUDGET, useRegex, wholeWord);
          if (!isCurrent()) return 0;
          if (!warned && !res.done && res.count >= REPLACE_WARN_THRESHOLD) {
            warned = true;
            const cont = await ctx.confirmMessage(
              "すべて置換",
              `既に${res.count}件置換しています。続行しますか？`,
              "続行",
              "中止",
            );
            if (!isCurrent()) return 0;
            if (!cont) {
              const fin = await ctx.doc.replaceAllCancel();
              if (!isCurrent()) return 0;
              ctx.applyResult(fin, 0);
              ctx.ensureVisible();
              ctx.render();
              ctx.notifyCursor();
              return res.count;
            }
          }
          if (res.done) {
            if (res.count > 0) {
              ctx.applyResult({ caret: res.caret, line_count: res.line_count }, 0);
              ctx.ensureVisible();
              ctx.render();
              ctx.notifyCursor();
            }
            return res.count;
          }
        }
      } finally {
        ctx.setBusy(false);
      }
    }, 0);
  }

  return {
    doFind,
    doReplaceNext,
    doReplaceSelection,
    doReplaceAll,
  };
}
