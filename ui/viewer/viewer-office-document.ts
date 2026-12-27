import type {
  OfficeBlock,
  OfficeNoteItem,
  OfficeTableRow,
  OfficeTextRun,
  OfficeWordDocument,
} from "../api";
import { isAllowedOfficeExternalUrl, type OfficeRenderHost } from "./viewer-office-helpers";

export function appendRuns(
  host: OfficeRenderHost,
  parent: HTMLElement,
  runs: readonly OfficeTextRun[],
  signal: AbortSignal = host.listeners.signal,
): void {
  for (const run of runs) {
    if (!run.text && !run.noteRef) continue;
    if (run.text) {
      let node: HTMLElement | Text = document.createTextNode(run.text);
      if (run.bold || run.italic || run.underline || run.strike) {
        const span = document.createElement("span");
        span.textContent = run.text;
        if (run.bold) span.classList.add("office-bold");
        if (run.italic) span.classList.add("office-italic");
        if (run.underline) span.classList.add("office-underline");
        if (run.strike) span.classList.add("office-strike");
        node = span;
      }
      if (isAllowedOfficeExternalUrl(run.linkUrl)) {
        const href = run.linkUrl.trim();
        const anchor = document.createElement("a");
        anchor.href = href;
        anchor.className = "office-link";
        anchor.rel = "noopener noreferrer";
        anchor.appendChild(node);
        anchor.addEventListener("click", (event) => {
          event.preventDefault();
          void host.ports.openExternalUrl(href).catch(() => {});
        }, { signal });
        parent.appendChild(anchor);
      } else {
        parent.appendChild(node);
      }
    }
    if (run.noteRef) {
      const sup = document.createElement("sup");
      sup.className = "office-note-ref";
      sup.dataset.officeIgnoreSearch = "true";
      sup.textContent = run.noteRef;
      parent.appendChild(sup);
    }
  }
}

export function renderBlocks(
  host: OfficeRenderHost,
  container: HTMLElement,
  blocks: readonly OfficeBlock[],
  sessionId: string,
  generation: number,
  targetPrefix?: string,
  signal: AbortSignal = host.listeners.signal,
): void {
  let orderedCounter = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const blockTarget = targetPrefix ? `${targetPrefix}:b${i}` : undefined;
    if (block.kind !== "listItem" || !block.ordered) orderedCounter = 0;
    if (block.kind === "heading") {
      const level = Math.min(6, Math.max(1, block.level));
      const h = document.createElement(`h${level}`);
      h.className = "office-heading";
      if (blockTarget) h.dataset.searchTarget = blockTarget;
      appendRuns(host, h, block.runs, signal);
      container.appendChild(h);
    } else if (block.kind === "paragraph") {
      const p = document.createElement("p");
      p.className = "office-paragraph";
      if (blockTarget) p.dataset.searchTarget = blockTarget;
      appendRuns(host, p, block.runs, signal);
      container.appendChild(p);
    } else if (block.kind === "listItem") {
      const item = document.createElement("div");
      item.className = `office-list-item ${block.ordered ? "office-list-ordered" : "office-list-bullet"}`;
      item.style.paddingLeft = `${Math.min(8, block.level) * 18 + 16}px`;
      const marker = document.createElement("span");
      marker.className = "office-list-marker";
      marker.dataset.officeIgnoreSearch = "true";
      marker.textContent = block.ordered ? `${++orderedCounter}.` : "•";
      const body = document.createElement("span");
      if (blockTarget) body.dataset.searchTarget = blockTarget;
      appendRuns(host, body, block.runs, signal);
      item.append(marker, body);
      container.appendChild(item);
    } else if (block.kind === "table") {
      renderTable(host, container, block.rows, sessionId, generation, blockTarget, signal);
    } else if (block.kind === "image") {
      const figure = document.createElement("figure");
      figure.className = "office-image-wrap";
      const placeholder = document.createElement("div");
      placeholder.className = "office-image-placeholder";
      placeholder.textContent = block.alt ? `画像読込中: ${block.alt}` : "画像読込中…";
      const img = document.createElement("img");
      img.className = "office-image";
      img.alt = block.alt;
      img.hidden = true;
      figure.append(placeholder, img);
      container.appendChild(figure);
      host.queueMediaLoad(img, placeholder, sessionId, block.mediaId, block.mimeType, generation);
    } else if (block.kind === "unsupported") {
      const box = document.createElement("div");
      box.className = "office-unsupported";
      box.textContent = block.label;
      container.appendChild(box);
    }
  }
};

export function renderTable(
  host: OfficeRenderHost,
  container: HTMLElement,
  rows: readonly OfficeTableRow[],
  sessionId: string,
  generation: number,
  targetPrefix?: string,
  signal: AbortSignal = host.listeners.signal,
): void {
  const wrap = document.createElement("div");
  wrap.className = "office-table-wrap";
  const table = document.createElement("table");
  table.className = "office-table";
  const tbody = document.createElement("tbody");
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    const tr = document.createElement("tr");
    for (let c = 0; c < row.cells.length; c += 1) {
      const cell = row.cells[c];
      const td = document.createElement(cell.isHeader || row.isHeader ? "th" : "td");
      if (cell.colspan > 1) td.colSpan = cell.colspan;
      if (cell.rowspan > 1) td.rowSpan = cell.rowspan;
      const cellPrefix = targetPrefix ? `${targetPrefix}:r${r}:c${c}` : undefined;
      renderBlocks(host, td, cell.blocks, sessionId, generation, cellPrefix, signal);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  container.appendChild(wrap);
};

export function renderNotesSection(
  host: OfficeRenderHost,
  container: HTMLElement,
  title: string,
  notes: readonly OfficeNoteItem[],
  sessionId: string,
  generation: number,
  noteKind: "footnote" | "endnote",
): void {
  if (notes.length === 0) return;
  const section = document.createElement("section");
  section.className = "office-notes-section";
  const h = document.createElement("h2");
  h.className = "office-notes-title";
  h.textContent = title;
  section.appendChild(h);
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    const item = document.createElement("div");
    item.className = "office-note-item";
    const label = document.createElement("div");
    label.className = "office-note-label";
    label.textContent = note.label;
    const body = document.createElement("div");
    body.className = "office-note-body";
    renderBlocks(host, body, note.blocks, sessionId, generation, `word:${noteKind}:${i}`);
    item.append(label, body);
    section.appendChild(item);
  }
  container.appendChild(section);
};

export function renderWord(
  host: OfficeRenderHost,
  doc: OfficeWordDocument,
  warnings: readonly string[],
  sessionId: string,
  generation: number,
): void {
  const contentArea = host.buildShell("word");
  const viewport = document.createElement("div");
  viewport.className = "office-word-viewport";

  const article = document.createElement("article");
  article.className = "office-word office-word-page";
  const layout = doc.pageLayout;
  if (layout) {
    article.style.setProperty("--office-page-width", `${layout.widthPx}px`);
    article.style.setProperty("--office-page-min-height", `${layout.heightPx}px`);
    article.style.setProperty("--office-page-pad-top", `${layout.marginTopPx}px`);
    article.style.setProperty("--office-page-pad-right", `${layout.marginRightPx}px`);
    article.style.setProperty("--office-page-pad-bottom", `${layout.marginBottomPx}px`);
    article.style.setProperty("--office-page-pad-left", `${layout.marginLeftPx}px`);
  }

  host.appendWarnings(article, warnings);
  if (doc.blocks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "office-empty";
    empty.textContent = "表示できる本文がありません";
    article.appendChild(empty);
  } else {
    renderBlocks(host, article, doc.blocks, sessionId, generation, "word:body");
  }
  renderNotesSection(host, article, "脚注", doc.footnotes, sessionId, generation, "footnote");
  renderNotesSection(host, article, "文末脚注", doc.endnotes, sessionId, generation, "endnote");
  viewport.appendChild(article);
  contentArea.replaceChildren(viewport);
  host.summary.classList.remove("warning");
  host.summary.textContent = `Word (${doc.blocks.length}要素)`;
};
