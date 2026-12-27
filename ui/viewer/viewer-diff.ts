import type { DiffHunk, DiffRow, TextDiffResult } from "../api";
import { basename } from "../shared/path";

export type DiffLayoutMode = "unified" | "side-by-side";

export interface DiffViewStateStore {
  getLayout: () => DiffLayoutMode;
  setLayout: (layout: DiffLayoutMode) => void;
  getFullContext: () => boolean;
  setFullContext: (fullContext: boolean) => void;
  reset: () => void;
}

export function createDiffViewStateStore(): DiffViewStateStore {
  let layout: DiffLayoutMode = "unified";
  let fullContext = false;
  return {
    getLayout: () => layout,
    setLayout: (next) => { layout = next; },
    getFullContext: () => fullContext,
    setFullContext: (next) => { fullContext = next; },
    reset: () => {
      layout = "unified";
      fullContext = false;
    },
  };
}

export interface DiffPreviewPorts {
  pickTargetFile: (defaultDir: string | null) => Promise<string | null>;
  computeDiff: (
    docText: string,
    targetPath: string,
    fullContext: boolean,
    swapSides: boolean,
  ) => Promise<TextDiffResult>;
}

export interface DiffPreviewOptions {
  docText: string;
  docLabel: string;
  defaultDir: string | null;
  initialTargetPath?: string | null;
  initialDocError?: TextDiffResult | null;
}

export interface DiffPreviewController {
  updateText(nextText: string, docLabel?: string, docError?: TextDiffResult | null): void;
  setTargetPath(targetPath: string | null, docError?: TextDiffResult | null): void;
  dispose(): void;
}

export interface SideBySidePair {
  left: DiffRow | null;
  right: DiffRow | null;
  changeGroup: number | null;
}

// アプリ起動中の一時状態（設定には永続化しない）
const diffPreviewViewState = createDiffViewStateStore();

export function resetDiffPreviewViewState(): void {
  diffPreviewViewState.reset();
}

export function pairSideBySideRows(rows: readonly DiffRow[]): SideBySidePair[] {
  const pairs: SideBySidePair[] = [];
  let index = 0;
  while (index < rows.length) {
    const row = rows[index];
    if (row.kind === "context") {
      pairs.push({ left: row, right: row, changeGroup: null });
      index += 1;
      continue;
    }
    const removed: DiffRow[] = [];
    const added: DiffRow[] = [];
    const group = row.changeGroup;
    while (index < rows.length && rows[index].kind === "removed") {
      removed.push(rows[index]);
      index += 1;
    }
    while (index < rows.length && rows[index].kind === "added") {
      added.push(rows[index]);
      index += 1;
    }
    const count = Math.max(removed.length, added.length);
    for (let i = 0; i < count; i += 1) {
      pairs.push({
        left: removed[i] ?? null,
        right: added[i] ?? null,
        changeGroup: removed[i]?.changeGroup ?? added[i]?.changeGroup ?? group,
      });
    }
  }
  return pairs;
}

function formatHunkHeader(hunk: DiffHunk): string {
  return `@@ -${hunk.leftStart},${hunk.leftCount} +${hunk.rightStart},${hunk.rightCount} @@`;
}

function createButton(label: string, action: string, title?: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "diff-btn";
  button.dataset.diffAction = action;
  button.textContent = label;
  if (title) button.title = title;
  return button;
}

export interface DiffColumnLabels {
  leftTitle: string;
  rightTitle: string;
}

export interface DiffResultViewOptions {
  state: DiffViewStateStore;
  leftControls?: HTMLElement;
  showSwapButton?: boolean;
  onSwap?: () => void;
  onFullContextChange?: (fullContext: boolean) => void;
  onSummaryChange?: (text: string) => void;
  renderEmpty?: () => Node;
}

export interface DiffResultView {
  readonly root: HTMLElement;
  readonly body: HTMLElement;
  setHasTarget: (hasTarget: boolean) => void;
  setLoading: (loading: boolean, message?: string) => void;
  setSwapState: (swapped: boolean) => void;
  setResult: (result: TextDiffResult | null, labels?: DiffColumnLabels | null) => void;
  setEmptyText: (text: string) => void;
  render: () => void;
  dispose: () => void;
}

const DIFF_PAGE_ROWS = 500;

export function createDiffResultView(
  host: HTMLElement,
  options: DiffResultViewOptions,
): DiffResultView {
  let disposed = false;
  let hasTarget = false;
  let loading = false;
  let loadingMessage = "差分を計算しています...";
  let emptyText = "差分はありません。";
  let swapped = false;
  let lastResult: TextDiffResult | null = null;
  let cachedSbsHunks: { hunk: DiffHunk; pairs: SideBySidePair[] }[] | null = null;
  let columnLabels: DiffColumnLabels | null = null;
  let activeChangeIndex = -1;
  let renderedRowLimit = DIFF_PAGE_ROWS;
  let hasMoreRows = false;
  let activeTable: HTMLDivElement | null = null;
  let activeLoadMoreEl: HTMLDivElement | null = null;
  let renderedRowCount = 0;
  let renderedHunkIndex = 0;
  let renderedItemIndex = 0;
  let totalDiffRows = 0;

  const root = document.createElement("div");
  root.className = "diff-preview";

  const toolbar = document.createElement("div");
  toolbar.className = "diff-toolbar";

  const rightControls = document.createElement("div");
  rightControls.className = "diff-toolbar-group";
  let swapBtn: HTMLButtonElement | null = null;
  if (options.showSwapButton) {
    swapBtn = createButton("左右入替", "swap", "比較の左右を入れ替え");
    swapBtn.addEventListener("click", () => options.onSwap?.());
    rightControls.append(swapBtn);
  }
  const unifiedBtn = createButton("Unified", "layout-unified", "縦1列表示");
  const sbsBtn = createButton("Side by Side", "layout-sbs", "左右2列表示");
  const contextBtn = createButton("差分のみ", "toggle-context", "差分のみ / 全文表示を切替");
  const diffSummaryEl = document.createElement("span");
  diffSummaryEl.className = "diff-summary";
  diffSummaryEl.dataset.diffSummary = "";
  const prevBtn = createButton("▲", "prev", "前の差分へ移動");
  prevBtn.classList.add("diff-nav-btn");
  const nextBtn = createButton("▼", "next", "次の差分へ移動");
  nextBtn.classList.add("diff-nav-btn");
  rightControls.append(unifiedBtn, sbsBtn, contextBtn, diffSummaryEl, prevBtn, nextBtn);

  if (options.leftControls) {
    toolbar.append(options.leftControls, rightControls);
  } else {
    toolbar.append(rightControls);
  }

  const columnsBar = document.createElement("div");
  columnsBar.className = "diff-columns-bar";
  columnsBar.hidden = true;

  const body = document.createElement("div");
  body.className = "diff-body";

  root.append(toolbar, columnsBar, body);
  host.replaceChildren(root);

  function renderColumnsBar() {
    if (!hasTarget || !columnLabels) {
      columnsBar.hidden = true;
      return;
    }
    const leftSpan = document.createElement("span");
    leftSpan.className = "diff-col-label is-left";
    leftSpan.textContent = `左(-): ${columnLabels.leftTitle}`;
    const rightSpan = document.createElement("span");
    rightSpan.className = "diff-col-label is-right";
    rightSpan.textContent = `右(+): ${columnLabels.rightTitle}`;
    columnsBar.classList.toggle("is-sbs", options.state.getLayout() === "side-by-side");
    columnsBar.replaceChildren(leftSpan, rightSpan);
    columnsBar.hidden = false;
  }

  function syncToolbarState() {
    const layout = options.state.getLayout();
    const fullContext = options.state.getFullContext();

    if (swapBtn) {
      swapBtn.disabled = !hasTarget || loading;
      swapBtn.setAttribute("aria-pressed", String(swapped));
    }

    unifiedBtn.setAttribute("aria-pressed", String(layout === "unified"));
    unifiedBtn.classList.toggle("is-active", layout === "unified");
    sbsBtn.setAttribute("aria-pressed", String(layout === "side-by-side"));
    sbsBtn.classList.toggle("is-active", layout === "side-by-side");

    contextBtn.textContent = fullContext ? "全文" : "差分のみ";
    contextBtn.setAttribute("aria-pressed", String(fullContext));
    contextBtn.classList.toggle("is-active", fullContext);

    const changeCount = lastResult?.status === "ok" ? lastResult.changeCount : 0;
    const canJump = hasTarget && !loading && changeCount > 0;
    prevBtn.disabled = !canJump;
    nextBtn.disabled = !canJump;

    let summaryText = "";
    if (!hasTarget) {
      columnsBar.hidden = true;
    } else if (loading) {
      summaryText = "比較中...";
    } else if (!lastResult) {
      columnsBar.hidden = true;
    } else if (lastResult.status !== "ok") {
      summaryText = "比較不可";
      columnsBar.hidden = true;
    } else if (lastResult.changeCount === 0) {
      summaryText = "差分はありません";
      renderColumnsBar();
    } else {
      summaryText = `+${lastResult.addedLines} -${lastResult.removedLines} (${lastResult.changeCount}箇所)`;
      renderColumnsBar();
    }
    diffSummaryEl.textContent = summaryText;
    options.onSummaryChange?.(summaryText);
  }

  function getSbsHunks(result: TextDiffResult): { hunk: DiffHunk; pairs: SideBySidePair[] }[] {
    if (!cachedSbsHunks) {
      cachedSbsHunks = result.hunks.map((hunk) => ({ hunk, pairs: pairSideBySideRows(hunk.rows) }));
    }
    return cachedSbsHunks;
  }

  function appendLoadMoreButton(table: HTMLElement, remaining: number) {
    const more = document.createElement("div");
    more.className = "diff-load-more";
    const btn = createButton(`さらに表示（残り ${remaining.toLocaleString("ja-JP")} 行）`, "load-more");
    btn.addEventListener("click", () => {
      renderedRowLimit += DIFF_PAGE_ROWS;
      appendMoreRows();
    });
    more.appendChild(btn);
    table.appendChild(more);
    activeLoadMoreEl = more;
  }

  function appendUnifiedChunk(result: TextDiffResult, target: HTMLElement | DocumentFragment) {
    const fullContext = options.state.getFullContext();
    while (renderedHunkIndex < result.hunks.length && renderedRowCount < renderedRowLimit) {
      const hunk = result.hunks[renderedHunkIndex];
      if (renderedItemIndex === 0 && !fullContext) {
        const header = document.createElement("div");
        header.className = "diff-hunk-header";
        header.textContent = formatHunkHeader(hunk);
        target.appendChild(header);
      }
      while (renderedItemIndex < hunk.rows.length && renderedRowCount < renderedRowLimit) {
        const row = hunk.rows[renderedItemIndex];
        renderedItemIndex += 1;
        renderedRowCount += 1;
        const lineEl = document.createElement("div");
        lineEl.className = `diff-line is-${row.kind}`;
        if (row.changeGroup !== null) {
          lineEl.dataset.changeGroup = String(row.changeGroup);
          if (row.changeGroup === activeChangeIndex) lineEl.classList.add("is-active-change");
        }
        const leftNum = document.createElement("span");
        leftNum.className = "diff-ln";
        leftNum.textContent = row.leftLine !== null ? String(row.leftLine) : "";
        const rightNum = document.createElement("span");
        rightNum.className = "diff-ln";
        rightNum.textContent = row.rightLine !== null ? String(row.rightLine) : "";
        const marker = document.createElement("span");
        marker.className = "diff-marker";
        marker.textContent = row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " ";
        const text = document.createElement("span");
        text.className = "diff-text";
        text.textContent = row.text;
        lineEl.append(leftNum, rightNum, marker, text);
        target.appendChild(lineEl);
      }
      if (renderedItemIndex >= hunk.rows.length) {
        renderedHunkIndex += 1;
        renderedItemIndex = 0;
      }
    }
  }

  function appendUnifiedTable(result: TextDiffResult, frag: DocumentFragment) {
    const table = document.createElement("div");
    table.className = "diff-table is-unified";
    totalDiffRows = result.hunks.reduce((acc, hunk) => acc + hunk.rows.length, 0);
    renderedRowCount = 0;
    renderedHunkIndex = 0;
    renderedItemIndex = 0;
    activeTable = table;
    activeLoadMoreEl = null;
    appendUnifiedChunk(result, table);
    hasMoreRows = renderedRowCount < totalDiffRows;
    if (hasMoreRows) appendLoadMoreButton(table, totalDiffRows - renderedRowCount);
    frag.appendChild(table);
  }

  function createSbsCell(row: DiffRow | null, side: "left" | "right"): HTMLDivElement {
    const cell = document.createElement("div");
    cell.className = `diff-sbs-cell ${row ? `is-${row.kind}` : "is-empty-cell"}`;
    const num = document.createElement("span");
    num.className = "diff-ln";
    const lineNo = side === "left" ? row?.leftLine : row?.rightLine;
    num.textContent = lineNo != null ? String(lineNo) : "";
    const marker = document.createElement("span");
    marker.className = "diff-marker";
    marker.textContent = side === "left"
      ? (row?.kind === "removed" ? "-" : " ")
      : (row?.kind === "added" ? "+" : " ");
    const text = document.createElement("span");
    text.className = "diff-text";
    text.textContent = row?.text ?? "";
    cell.append(num, marker, text);
    return cell;
  }

  function appendSideBySideChunk(result: TextDiffResult, target: HTMLElement | DocumentFragment) {
    const fullContext = options.state.getFullContext();
    const hunkPairs = getSbsHunks(result);
    while (renderedHunkIndex < hunkPairs.length && renderedRowCount < renderedRowLimit) {
      const { hunk, pairs } = hunkPairs[renderedHunkIndex];
      if (renderedItemIndex === 0 && !fullContext) {
        const header = document.createElement("div");
        header.className = "diff-hunk-header";
        header.textContent = formatHunkHeader(hunk);
        target.appendChild(header);
      }
      while (renderedItemIndex < pairs.length && renderedRowCount < renderedRowLimit) {
        const pair = pairs[renderedItemIndex];
        renderedItemIndex += 1;
        renderedRowCount += 1;
        const rowEl = document.createElement("div");
        rowEl.className = "diff-sbs-row";
        if (pair.changeGroup !== null) {
          rowEl.dataset.changeGroup = String(pair.changeGroup);
          if (pair.changeGroup === activeChangeIndex) rowEl.classList.add("is-active-change");
        }
        rowEl.append(createSbsCell(pair.left, "left"), createSbsCell(pair.right, "right"));
        target.appendChild(rowEl);
      }
      if (renderedItemIndex >= pairs.length) {
        renderedHunkIndex += 1;
        renderedItemIndex = 0;
      }
    }
  }

  function appendSideBySideTable(result: TextDiffResult, frag: DocumentFragment) {
    const table = document.createElement("div");
    table.className = "diff-table is-sbs";
    const hunkPairs = getSbsHunks(result);
    totalDiffRows = hunkPairs.reduce((acc, item) => acc + item.pairs.length, 0);
    renderedRowCount = 0;
    renderedHunkIndex = 0;
    renderedItemIndex = 0;
    activeTable = table;
    activeLoadMoreEl = null;
    appendSideBySideChunk(result, table);
    hasMoreRows = renderedRowCount < totalDiffRows;
    if (hasMoreRows) appendLoadMoreButton(table, totalDiffRows - renderedRowCount);
    frag.appendChild(table);
  }

  function appendMoreRows() {
    if (!activeTable || !body.contains(activeTable) || !lastResult || lastResult.status !== "ok") {
      renderBody();
      return;
    }
    activeLoadMoreEl?.remove();
    activeLoadMoreEl = null;
    const frag = document.createDocumentFragment();
    if (options.state.getLayout() === "side-by-side") {
      appendSideBySideChunk(lastResult, frag);
    } else {
      appendUnifiedChunk(lastResult, frag);
    }
    activeTable.appendChild(frag);
    hasMoreRows = renderedRowCount < totalDiffRows;
    if (hasMoreRows) appendLoadMoreButton(activeTable, totalDiffRows - renderedRowCount);
  }

  function renderBody() {
    syncToolbarState();
    activeTable = null;
    activeLoadMoreEl = null;
    hasMoreRows = false;
    const frag = document.createDocumentFragment();

    if (!hasTarget) {
      if (options.renderEmpty) {
        frag.appendChild(options.renderEmpty());
      } else if (emptyText) {
        const empty = document.createElement("div");
        empty.className = "diff-empty";
        empty.textContent = emptyText;
        frag.appendChild(empty);
      }
      body.replaceChildren(frag);
      return;
    }

    if (loading) {
      const empty = document.createElement("div");
      empty.className = "diff-empty";
      empty.textContent = loadingMessage;
      frag.appendChild(empty);
      body.replaceChildren(frag);
      return;
    }

    if (!lastResult) {
      body.replaceChildren();
      return;
    }

    if (lastResult.status !== "ok") {
      const notice = document.createElement("div");
      notice.className = "diff-notice is-error";
      notice.textContent = lastResult.message ?? "ファイルを比較できませんでした。";
      frag.appendChild(notice);
      body.replaceChildren(frag);
      return;
    }

    if (lastResult.fallback) {
      const banner = document.createElement("div");
      banner.className = "diff-notice is-warning";
      banner.textContent = "差分が大きいため簡易比較で表示しています。";
      frag.appendChild(banner);
    }

    if (lastResult.hunks.length === 0 || (lastResult.changeCount === 0 && !options.state.getFullContext())) {
      const empty = document.createElement("div");
      empty.className = "diff-empty";
      empty.textContent = "差分はありません。";
      frag.appendChild(empty);
      body.replaceChildren(frag);
      return;
    }

    if (options.state.getLayout() === "side-by-side") {
      appendSideBySideTable(lastResult, frag);
    } else {
      appendUnifiedTable(lastResult, frag);
    }
    body.replaceChildren(frag);
  }

  function ensureChangeGroupRendered(changeIndex: number) {
    if (!lastResult || lastResult.status !== "ok" || changeIndex < 0) return;
    let index = 0;
    const isSbs = options.state.getLayout() === "side-by-side";
    const groups = isSbs
      ? getSbsHunks(lastResult).map((item) => item.pairs)
      : lastResult.hunks.map((hunk) => hunk.rows);
    for (const items of groups) {
      for (const item of items) {
        index += 1;
        if (item.changeGroup === changeIndex) {
          if (index > renderedRowLimit) {
            renderedRowLimit = Math.ceil(index / DIFF_PAGE_ROWS) * DIFF_PAGE_ROWS;
            appendMoreRows();
          }
          return;
        }
      }
    }
  }

  function applyActiveChangeHighlight(scroll: boolean) {
    if (activeChangeIndex >= 0 && hasMoreRows) {
      ensureChangeGroupRendered(activeChangeIndex);
    }
    body.querySelectorAll<HTMLElement>(".is-active-change").forEach((el) => {
      el.classList.remove("is-active-change");
    });
    if (activeChangeIndex < 0) return;
    const targets = body.querySelectorAll<HTMLElement>(`[data-change-group="${activeChangeIndex}"]`);
    targets.forEach((el) => el.classList.add("is-active-change"));
    if (scroll && targets.length > 0 && typeof targets[0].scrollIntoView === "function") {
      targets[0].scrollIntoView({ block: "center" });
    }
  }

  function jumpChange(delta: 1 | -1) {
    const count = lastResult?.status === "ok" ? lastResult.changeCount : 0;
    if (count <= 0) return;
    if (activeChangeIndex < 0) {
      activeChangeIndex = delta > 0 ? 0 : count - 1;
    } else {
      activeChangeIndex = (activeChangeIndex + delta + count) % count;
    }
    applyActiveChangeHighlight(true);
  }

  unifiedBtn.addEventListener("click", () => {
    if (options.state.getLayout() === "unified") return;
    options.state.setLayout("unified");
    renderBody();
  });
  sbsBtn.addEventListener("click", () => {
    if (options.state.getLayout() === "side-by-side") return;
    options.state.setLayout("side-by-side");
    renderBody();
  });
  contextBtn.addEventListener("click", () => {
    const next = !options.state.getFullContext();
    options.state.setFullContext(next);
    if (options.onFullContextChange) {
      options.onFullContextChange(next);
    } else {
      renderBody();
    }
  });
  prevBtn.addEventListener("click", () => jumpChange(-1));
  nextBtn.addEventListener("click", () => jumpChange(1));

  const onBodyScroll = () => {
    if (disposed || !hasMoreRows) return;
    if (body.scrollTop + body.clientHeight >= body.scrollHeight - 240) {
      renderedRowLimit += DIFF_PAGE_ROWS;
      appendMoreRows();
    }
  };
  body.addEventListener("scroll", onBodyScroll, { passive: true });

  return {
    root,
    body,
    setHasTarget(next: boolean) {
      hasTarget = next;
    },
    setLoading(next: boolean, message?: string) {
      loading = next;
      if (message !== undefined) loadingMessage = message;
    },
    setSwapState(next: boolean) {
      swapped = next;
    },
    setResult(result: TextDiffResult | null, labels: DiffColumnLabels | null = null) {
      lastResult = result;
      cachedSbsHunks = null;
      columnLabels = labels;
      activeChangeIndex = -1;
      renderedRowLimit = DIFF_PAGE_ROWS;
    },
    setEmptyText(text: string) {
      emptyText = text;
    },
    render: renderBody,
    dispose() {
      disposed = true;
      body.removeEventListener("scroll", onBodyScroll);
      host.replaceChildren();
    },
  };
}

export function createDiffPreviewController(
  contentEl: HTMLElement,
  summaryEl: HTMLElement,
  ports: DiffPreviewPorts,
  options: DiffPreviewOptions,
): DiffPreviewController {
  let disposed = false;
  let docText = options.docText;
  let docLabel = options.docLabel;
  const defaultDir = options.defaultDir;
  let targetPath: string | null = options.initialTargetPath ?? null;
  let docError: TextDiffResult | null = options.initialDocError ?? null;
  let swapSides = false;
  let generation = 0;
  let loading = false;

  const leftControls = document.createElement("div");
  leftControls.className = "diff-toolbar-group";
  const pickBtn = createButton("ファイル選択", "pick", "比較先ファイルを選択");
  const targetNameEl = document.createElement("span");
  targetNameEl.className = "diff-target-name";
  targetNameEl.dataset.diffTarget = "";
  const reloadBtn = createButton("再読込", "reload", "比較先ファイルを再読込");
  const clearBtn = createButton("クリア", "clear", "比較先ファイルを解除");
  leftControls.append(pickBtn, targetNameEl, reloadBtn, clearBtn);

  function syncLeftControls() {
    const hasTarget = targetPath !== null;
    if (targetPath) {
      targetNameEl.textContent = basename(targetPath);
      targetNameEl.title = targetPath;
      targetNameEl.classList.remove("is-empty");
    } else {
      targetNameEl.textContent = "比較先ファイル未選択";
      targetNameEl.title = "";
      targetNameEl.classList.add("is-empty");
    }
    reloadBtn.disabled = !hasTarget || loading;
    clearBtn.disabled = !hasTarget;
  }

  function currentColumnLabels(): DiffColumnLabels | null {
    if (!targetPath) return null;
    const targetName = basename(targetPath);
    return {
      leftTitle: swapSides ? `${docLabel}（選択中文書）` : `${targetName}（比較先）`,
      rightTitle: swapSides ? `${targetName}（比較先）` : `${docLabel}（選択中文書）`,
    };
  }

  const view = createDiffResultView(contentEl, {
    state: diffPreviewViewState,
    leftControls,
    showSwapButton: true,
    onSwap: () => {
      swapSides = !swapSides;
      view.setSwapState(swapSides);
      void runDiff();
    },
    onFullContextChange: () => {
      if (targetPath) {
        void runDiff();
      } else {
        view.render();
      }
    },
    onSummaryChange: (text) => {
      summaryEl.textContent = text;
    },
    renderEmpty: () => {
      const empty = document.createElement("div");
      empty.className = "diff-empty";
      const msg = document.createElement("p");
      msg.textContent = "比較先ファイルを選択してください。";
      const action = createButton("比較先ファイルを選択", "pick-empty");
      action.addEventListener("click", () => { void handlePick(); });
      empty.append(msg, action);
      return empty;
    },
  });

  async function runDiff() {
    if (disposed || !targetPath) return;
    if (docError) {
      generation += 1;
      loading = false;
      syncLeftControls();
      view.setHasTarget(true);
      view.setLoading(false);
      view.setResult(docError, null);
      view.render();
      return;
    }
    const currentGen = ++generation;
    const currentTarget = targetPath;
    loading = true;
    syncLeftControls();
    view.setHasTarget(true);
    view.setLoading(true);
    view.render();
    try {
      const result = await ports.computeDiff(
        docText,
        currentTarget,
        diffPreviewViewState.getFullContext(),
        swapSides,
      );
      if (disposed || currentGen !== generation) return;
      view.setResult(result, currentColumnLabels());
    } catch (error) {
      if (disposed || currentGen !== generation) return;
      view.setResult({
        status: "readError",
        message: error instanceof Error ? error.message : String(error),
        addedLines: 0,
        removedLines: 0,
        changeCount: 0,
        fallback: false,
        hunks: [],
      }, null);
    } finally {
      if (!disposed && currentGen === generation) {
        loading = false;
        syncLeftControls();
        view.setLoading(false);
        view.render();
      }
    }
  }

  async function handlePick() {
    if (disposed) return;
    const picked = await ports.pickTargetFile(defaultDir);
    if (disposed || !picked) return;
    targetPath = picked;
    await runDiff();
  }

  pickBtn.addEventListener("click", () => { void handlePick(); });
  reloadBtn.addEventListener("click", () => { void runDiff(); });
  clearBtn.addEventListener("click", () => {
    generation += 1;
    targetPath = null;
    loading = false;
    syncLeftControls();
    view.setHasTarget(false);
    view.setLoading(false);
    view.setResult(null, null);
    view.render();
  });

  syncLeftControls();
  view.render();
  if (targetPath) void runDiff();

  return {
    updateText(nextText: string, nextDocLabel?: string, nextDocError?: TextDiffResult | null) {
      if (disposed) return;
      const errorChanged = nextDocError !== undefined && nextDocError !== docError;
      const changed = nextText !== docText || (nextDocLabel !== undefined && nextDocLabel !== docLabel) || errorChanged;
      docText = nextText;
      if (nextDocLabel !== undefined) docLabel = nextDocLabel;
      if (nextDocError !== undefined) docError = nextDocError;
      if (changed && targetPath) {
        void runDiff();
      } else if (changed) {
        syncLeftControls();
        view.render();
      }
    },
    setTargetPath(nextTargetPath: string | null, nextDocError?: TextDiffResult | null) {
      if (disposed) return;
      if (nextDocError !== undefined) docError = nextDocError;
      targetPath = nextTargetPath;
      if (targetPath) {
        void runDiff();
      } else {
        generation += 1;
        loading = false;
        syncLeftControls();
        view.setHasTarget(false);
        view.setLoading(false);
        view.setResult(null, null);
        view.render();
      }
    },
    dispose() {
      disposed = true;
      generation += 1;
      summaryEl.textContent = "";
      view.dispose();
    },
  };
}
