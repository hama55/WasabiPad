import type { DiffHunk, DiffRow, TextDiffResult } from "./api";
import { basename } from "./path";

export type DiffLayoutMode = "unified" | "side-by-side";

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
}

export interface DiffPreviewController {
  updateText(nextText: string, docLabel?: string): void;
  dispose(): void;
}

export interface SideBySidePair {
  left: DiffRow | null;
  right: DiffRow | null;
  changeGroup: number | null;
}

// アプリ起動中の一時状態（設定には永続化しない）
let sessionLayout: DiffLayoutMode = "unified";
let sessionFullContext = false;

export function resetDiffPreviewViewState(): void {
  sessionLayout = "unified";
  sessionFullContext = false;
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
  let targetPath: string | null = null;
  let swapSides = false;
  let lastResult: TextDiffResult | null = null;
  let activeChangeIndex = -1;
  let generation = 0;
  let loading = false;

  const root = document.createElement("div");
  root.className = "diff-preview";

  const toolbar = document.createElement("div");
  toolbar.className = "diff-toolbar";

  const leftControls = document.createElement("div");
  leftControls.className = "diff-toolbar-group";
  const pickBtn = createButton("ファイル選択", "pick", "比較先ファイルを選択");
  const targetNameEl = document.createElement("span");
  targetNameEl.className = "diff-target-name";
  targetNameEl.dataset.diffTarget = "";
  const reloadBtn = createButton("再読込", "reload", "比較先ファイルを再読込");
  const clearBtn = createButton("クリア", "clear", "比較先ファイルを解除");
  leftControls.append(pickBtn, targetNameEl, reloadBtn, clearBtn);

  const rightControls = document.createElement("div");
  rightControls.className = "diff-toolbar-group";
  const swapBtn = createButton("左右入替", "swap", "比較の左右を入れ替え");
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
  rightControls.append(swapBtn, unifiedBtn, sbsBtn, contextBtn, diffSummaryEl, prevBtn, nextBtn);

  toolbar.append(leftControls, rightControls);

  const columnsBar = document.createElement("div");
  columnsBar.className = "diff-columns-bar";
  columnsBar.hidden = true;

  const body = document.createElement("div");
  body.className = "diff-body";

  root.append(toolbar, columnsBar, body);
  contentEl.replaceChildren(root);

  function syncToolbarState() {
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
    swapBtn.disabled = !hasTarget || loading;
    swapBtn.setAttribute("aria-pressed", String(swapSides));

    unifiedBtn.setAttribute("aria-pressed", String(sessionLayout === "unified"));
    unifiedBtn.classList.toggle("is-active", sessionLayout === "unified");
    sbsBtn.setAttribute("aria-pressed", String(sessionLayout === "side-by-side"));
    sbsBtn.classList.toggle("is-active", sessionLayout === "side-by-side");

    contextBtn.textContent = sessionFullContext ? "全文" : "差分のみ";
    contextBtn.setAttribute("aria-pressed", String(sessionFullContext));
    contextBtn.classList.toggle("is-active", sessionFullContext);

    const changeCount = lastResult?.status === "ok" ? lastResult.changeCount : 0;
    const canJump = hasTarget && !loading && changeCount > 0;
    prevBtn.disabled = !canJump;
    nextBtn.disabled = !canJump;

    if (!hasTarget) {
      diffSummaryEl.textContent = "";
      summaryEl.textContent = "";
      columnsBar.hidden = true;
    } else if (loading) {
      diffSummaryEl.textContent = "比較中...";
      summaryEl.textContent = "比較中...";
    } else if (!lastResult) {
      diffSummaryEl.textContent = "";
      summaryEl.textContent = "";
      columnsBar.hidden = true;
    } else if (lastResult.status !== "ok") {
      diffSummaryEl.textContent = "比較不可";
      summaryEl.textContent = "比較不可";
      columnsBar.hidden = true;
    } else if (lastResult.changeCount === 0) {
      diffSummaryEl.textContent = "差分はありません";
      summaryEl.textContent = "差分はありません";
      renderColumnsBar();
    } else {
      const text = `+${lastResult.addedLines} -${lastResult.removedLines} (${lastResult.changeCount}箇所)`;
      diffSummaryEl.textContent = text;
      summaryEl.textContent = text;
      renderColumnsBar();
    }
  }

  function renderColumnsBar() {
    if (!targetPath) {
      columnsBar.hidden = true;
      return;
    }
    const targetName = basename(targetPath);
    const leftTitle = swapSides ? `${docLabel}（選択中文書）` : `${targetName}（比較先）`;
    const rightTitle = swapSides ? `${targetName}（比較先）` : `${docLabel}（選択中文書）`;
    const leftSpan = document.createElement("span");
    leftSpan.className = "diff-col-label is-left";
    leftSpan.textContent = `左(-): ${leftTitle}`;
    const rightSpan = document.createElement("span");
    rightSpan.className = "diff-col-label is-right";
    rightSpan.textContent = `右(+): ${rightTitle}`;
    columnsBar.classList.toggle("is-sbs", sessionLayout === "side-by-side");
    columnsBar.replaceChildren(leftSpan, rightSpan);
    columnsBar.hidden = false;
  }

  const DIFF_PAGE_ROWS = 500;
  let renderedRowLimit = DIFF_PAGE_ROWS;
  let hasMoreRows = false;

  function appendLoadMoreButton(table: HTMLElement, remaining: number) {
    const more = document.createElement("div");
    more.className = "diff-load-more";
    const btn = createButton(`さらに表示（残り ${remaining.toLocaleString("ja-JP")} 行）`, "load-more");
    btn.addEventListener("click", () => {
      renderedRowLimit += DIFF_PAGE_ROWS;
      renderBody();
    });
    more.appendChild(btn);
    table.appendChild(more);
  }

  function appendUnifiedTable(result: TextDiffResult, frag: DocumentFragment) {
    const table = document.createElement("div");
    table.className = "diff-table is-unified";
    let rendered = 0;
    let total = 0;
    for (const hunk of result.hunks) {
      total += hunk.rows.length;
    }
    hasMoreRows = total > renderedRowLimit;
    outer: for (const hunk of result.hunks) {
      if (rendered >= renderedRowLimit) {
        break outer;
      }
      if (!sessionFullContext) {
        const header = document.createElement("div");
        header.className = "diff-hunk-header";
        header.textContent = formatHunkHeader(hunk);
        table.appendChild(header);
      }
      for (const row of hunk.rows) {
        if (rendered >= renderedRowLimit) {
          break outer;
        }
        rendered += 1;
        const lineEl = document.createElement("div");
        lineEl.className = `diff-line is-${row.kind}`;
        if (row.changeGroup !== null) {
          lineEl.dataset.changeGroup = String(row.changeGroup);
          if (row.changeGroup === activeChangeIndex) {
            lineEl.classList.add("is-active-change");
          }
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
        table.appendChild(lineEl);
      }
    }
    if (hasMoreRows) {
      appendLoadMoreButton(table, total - rendered);
    }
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

  function appendSideBySideTable(result: TextDiffResult, frag: DocumentFragment) {
    const table = document.createElement("div");
    table.className = "diff-table is-sbs";
    const hunkPairs = result.hunks.map((hunk) => ({ hunk, pairs: pairSideBySideRows(hunk.rows) }));
    const total = hunkPairs.reduce((acc, item) => acc + item.pairs.length, 0);
    let rendered = 0;
    hasMoreRows = total > renderedRowLimit;
    outer: for (const { hunk, pairs } of hunkPairs) {
      if (rendered >= renderedRowLimit) {
        break outer;
      }
      if (!sessionFullContext) {
        const header = document.createElement("div");
        header.className = "diff-hunk-header";
        header.textContent = formatHunkHeader(hunk);
        table.appendChild(header);
      }
      for (const pair of pairs) {
        if (rendered >= renderedRowLimit) {
          break outer;
        }
        rendered += 1;
        const rowEl = document.createElement("div");
        rowEl.className = "diff-sbs-row";
        if (pair.changeGroup !== null) {
          rowEl.dataset.changeGroup = String(pair.changeGroup);
          if (pair.changeGroup === activeChangeIndex) {
            rowEl.classList.add("is-active-change");
          }
        }
        rowEl.append(createSbsCell(pair.left, "left"), createSbsCell(pair.right, "right"));
        table.appendChild(rowEl);
      }
    }
    if (hasMoreRows) {
      appendLoadMoreButton(table, total - rendered);
    }
    frag.appendChild(table);
  }

  function renderBody() {
    syncToolbarState();
    const frag = document.createDocumentFragment();

    if (!targetPath) {
      const empty = document.createElement("div");
      empty.className = "diff-empty";
      const msg = document.createElement("p");
      msg.textContent = "比較先ファイルを選択してください。";
      const action = createButton("比較先ファイルを選択", "pick-empty");
      action.addEventListener("click", () => { void handlePick(); });
      empty.append(msg, action);
      frag.appendChild(empty);
      body.replaceChildren(frag);
      return;
    }

    if (loading) {
      const empty = document.createElement("div");
      empty.className = "diff-empty";
      empty.textContent = "差分を計算しています...";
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

    if (lastResult.hunks.length === 0 || (lastResult.changeCount === 0 && !sessionFullContext)) {
      const empty = document.createElement("div");
      empty.className = "diff-empty";
      empty.textContent = "差分はありません。";
      frag.appendChild(empty);
      body.replaceChildren(frag);
      return;
    }

    if (sessionLayout === "side-by-side") {
      appendSideBySideTable(lastResult, frag);
    } else {
      appendUnifiedTable(lastResult, frag);
    }
    body.replaceChildren(frag);
  }

  function ensureChangeGroupRendered(changeIndex: number) {
    if (!lastResult || lastResult.status !== "ok" || changeIndex < 0) return;
    let index = 0;
    for (const hunk of lastResult.hunks) {
      const items = sessionLayout === "side-by-side" ? pairSideBySideRows(hunk.rows) : hunk.rows;
      for (const item of items) {
        index += 1;
        if (item.changeGroup === changeIndex) {
          if (index > renderedRowLimit) {
            renderedRowLimit = Math.ceil(index / DIFF_PAGE_ROWS) * DIFF_PAGE_ROWS;
            renderBody();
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

  async function runDiff() {
    if (disposed || !targetPath) return;
    const currentGen = ++generation;
    const currentTarget = targetPath;
    loading = true;
    renderBody();
    try {
      const result = await ports.computeDiff(docText, currentTarget, sessionFullContext, swapSides);
      if (disposed || currentGen !== generation) return;
      lastResult = result;
      activeChangeIndex = -1;
      renderedRowLimit = DIFF_PAGE_ROWS;
    } catch (error) {
      if (disposed || currentGen !== generation) return;
      lastResult = {
        status: "readError",
        message: error instanceof Error ? error.message : String(error),
        addedLines: 0,
        removedLines: 0,
        changeCount: 0,
        fallback: false,
        hunks: [],
      };
      activeChangeIndex = -1;
    } finally {
      if (!disposed && currentGen === generation) {
        loading = false;
        renderBody();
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
    lastResult = null;
    activeChangeIndex = -1;
    loading = false;
    renderBody();
  });
  swapBtn.addEventListener("click", () => {
    swapSides = !swapSides;
    void runDiff();
  });
  unifiedBtn.addEventListener("click", () => {
    if (sessionLayout === "unified") return;
    sessionLayout = "unified";
    renderBody();
  });
  sbsBtn.addEventListener("click", () => {
    if (sessionLayout === "side-by-side") return;
    sessionLayout = "side-by-side";
    renderBody();
  });
  contextBtn.addEventListener("click", () => {
    sessionFullContext = !sessionFullContext;
    if (targetPath) {
      void runDiff();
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
      renderBody();
    }
  };
  body.addEventListener("scroll", onBodyScroll, { passive: true });

  renderBody();

  return {
    updateText(nextText: string, nextDocLabel?: string) {
      if (disposed) return;
      const changed = nextText !== docText || (nextDocLabel !== undefined && nextDocLabel !== docLabel);
      docText = nextText;
      if (nextDocLabel !== undefined) docLabel = nextDocLabel;
      if (changed && targetPath) {
        void runDiff();
      } else if (changed) {
        renderBody();
      }
    },
    dispose() {
      disposed = true;
      generation += 1;
      body.removeEventListener("scroll", onBodyScroll);
      summaryEl.textContent = "";
      contentEl.replaceChildren();
    },
  };
}
