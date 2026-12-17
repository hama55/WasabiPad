import { ViewportMetrics } from "../shared/viewport-metrics";
import {
  BINARY_SIGNATURES,
  BINARY_SIGNATURE_CATEGORY_LABELS,
  filterSignatures,
  scanBinarySignatures,
  type BinarySignatureCategory,
  type BinarySignatureSpec,
  type DetectedSignature,
} from "./binary-signatures";

export const BINARY_BYTES_PER_LINE = 16;
const DEFAULT_ROW_HEIGHT = 20;
const DEFAULT_PAGE_BYTES = 64 * 1024;
const MAX_CACHED_PAGES = 16;
const OVERSCAN_LINES = 6;

export type BinarySearchMode = "ascii" | "hex";

export interface BinaryHexLine {
  offsetText: string;
  hexText: string;
  asciiText: string;
}

export interface BinaryByteSource {
  readonly isMemory: boolean;
  probe(): Promise<{ totalBytes: number }>;
  read(offset: number, length: number): Promise<Uint8Array>;
  search(needle: Uint8Array, fromOffset: number, forward: boolean): Promise<number | null>;
  updateText?(text: string): void;
}

export interface IpcBinarySourcePorts {
  probe: () => Promise<{ totalBytes: number }>;
  readChunk: (offset: number, length: number) => Promise<ArrayBuffer>;
  search?: (needle: Uint8Array, fromOffset: number, forward: boolean) => Promise<number | null>;
}

export interface BinaryPreviewController {
  load(): Promise<void>;
  updateText(text: string): boolean;
  focusSearch(): void;
  dispose(): void;
}

export function binaryLineCount(totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Math.ceil(totalBytes / BINARY_BYTES_PER_LINE);
}

export function offsetHexDigits(totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 8;
  const maxOffset = Math.max(0, totalBytes - 1);
  return Math.max(8, maxOffset.toString(16).length);
}

export function formatBinaryHexLine(
  bytes: Uint8Array,
  offset: number,
  digits = 8,
): BinaryHexLine {
  const offsetText = Math.max(0, offset).toString(16).toUpperCase().padStart(digits, "0");
  const hexParts: string[] = [];
  let asciiText = "";
  const count = Math.min(BINARY_BYTES_PER_LINE, bytes.length);
  for (let i = 0; i < BINARY_BYTES_PER_LINE; i += 1) {
    if (i === 8) hexParts.push("");
    if (i < count) {
      const byte = bytes[i];
      hexParts.push(byte.toString(16).toUpperCase().padStart(2, "0"));
      asciiText += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".";
    } else {
      hexParts.push("  ");
    }
  }
  return {
    offsetText,
    hexText: hexParts.join(" "),
    asciiText,
  };
}

export function parseBinarySearchQuery(
  query: string,
  mode: BinarySearchMode,
): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
  if (mode === "ascii") {
    if (query.length === 0) return { ok: false, error: "" };
    return { ok: true, bytes: new TextEncoder().encode(query) };
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) return { ok: false, error: "" };
  const cleaned = trimmed
    .replace(/0x/gi, "")
    .replace(/[\s\-:]/g, "");
  if (cleaned.length === 0 || cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    return { ok: false, error: "16進バイト列は偶数桁の 0-9 / A-F で入力してください" };
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return { ok: true, bytes: out };
}

export function findBytesInBuffer(
  haystack: Uint8Array,
  needle: Uint8Array,
  fromOffset: number,
  forward: boolean,
): number | null {
  const nLen = needle.length;
  const hLen = haystack.length;
  if (nLen === 0 || nLen > hLen) return null;

  const matchesAt = (pos: number): boolean => {
    for (let j = 0; j < nLen; j += 1) {
      if (haystack[pos + j] !== needle[j]) return false;
    }
    return true;
  };

  if (forward) {
    const start = Math.max(0, Math.min(hLen, fromOffset));
    for (let i = start; i <= hLen - nLen; i += 1) {
      if (matchesAt(i)) return i;
    }
    const wrapLimit = Math.min(start, hLen - nLen + 1);
    for (let i = 0; i < wrapLimit; i += 1) {
      if (matchesAt(i)) return i;
    }
    return null;
  }

  const maxStart = Math.min(hLen - nLen, Math.max(-1, fromOffset));
  for (let i = maxStart; i >= 0; i -= 1) {
    if (matchesAt(i)) return i;
  }
  for (let i = hLen - nLen; i > maxStart; i -= 1) {
    if (matchesAt(i)) return i;
  }
  return null;
}

export function createMemoryBinarySource(initialText: string): BinaryByteSource {
  const encoder = new TextEncoder();
  let bytes = encoder.encode(initialText);
  return {
    isMemory: true,
    async probe() {
      return { totalBytes: bytes.length };
    },
    async read(offset: number, length: number) {
      if (offset >= bytes.length || length <= 0) return new Uint8Array(0);
      return bytes.subarray(offset, Math.min(bytes.length, offset + length));
    },
    async search(needle: Uint8Array, fromOffset: number, forward: boolean) {
      return findBytesInBuffer(bytes, needle, fromOffset, forward);
    },
    updateText(text: string) {
      bytes = encoder.encode(text);
    },
  };
}

export function createIpcBinarySource(
  ports: IpcBinarySourcePorts,
  pageBytes = DEFAULT_PAGE_BYTES,
): BinaryByteSource {
  const alignedPage = Math.max(
    BINARY_BYTES_PER_LINE,
    Math.floor(pageBytes / BINARY_BYTES_PER_LINE) * BINARY_BYTES_PER_LINE,
  );
  const cache = new Map<number, Uint8Array>();
  const inflight = new Map<number, Promise<Uint8Array>>();
  let totalBytes = 0;

  const touchCache = (pageStart: number, data: Uint8Array) => {
    cache.delete(pageStart);
    cache.set(pageStart, data);
    while (cache.size > MAX_CACHED_PAGES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const loadPage = async (pageStart: number): Promise<Uint8Array> => {
    const cached = cache.get(pageStart);
    if (cached) {
      touchCache(pageStart, cached);
      return cached;
    }
    const existing = inflight.get(pageStart);
    if (existing) return existing;
    const reqLength = totalBytes > 0 ? Math.min(alignedPage, Math.max(0, totalBytes - pageStart)) : alignedPage;
    if (reqLength <= 0) return new Uint8Array(0);
    const pending = ports.readChunk(pageStart, reqLength)
      .then((buffer) => {
        const view = new Uint8Array(buffer);
        touchCache(pageStart, view);
        return view;
      })
      .finally(() => {
        inflight.delete(pageStart);
      });
    inflight.set(pageStart, pending);
    return pending;
  };

  return {
    isMemory: false,
    async probe() {
      cache.clear();
      inflight.clear();
      const info = await ports.probe();
      totalBytes = Math.max(0, info.totalBytes);
      return { totalBytes };
    },
    async read(offset: number, length: number) {
      if (offset < 0 || length <= 0 || offset >= totalBytes) return new Uint8Array(0);
      const end = Math.min(totalBytes, offset + length);
      const result = new Uint8Array(end - offset);
      let cursor = offset;
      while (cursor < end) {
        const pageStart = Math.floor(cursor / alignedPage) * alignedPage;
        const page = await loadPage(pageStart);
        const pageOffset = cursor - pageStart;
        const copyLen = Math.min(end - cursor, Math.max(0, page.length - pageOffset));
        if (copyLen <= 0) break;
        result.set(page.subarray(pageOffset, pageOffset + copyLen), cursor - offset);
        cursor += copyLen;
      }
      return cursor === end ? result : result.subarray(0, cursor - offset);
    },
    async search(needle: Uint8Array, fromOffset: number, forward: boolean) {
      if (!ports.search) return null;
      return ports.search(needle, fromOffset, forward);
    },
  };
}

function formatByteCount(totalBytes: number): string {
  return `${totalBytes.toLocaleString("ja-JP")} バイト`;
}

function appendHighlightedSpan(
  container: HTMLElement,
  text: string,
  highlightStart: number,
  highlightEnd: number,
) {
  if (highlightStart >= highlightEnd || highlightEnd <= 0 || highlightStart >= text.length) {
    container.textContent = text;
    return;
  }
  const s = Math.max(0, highlightStart);
  const e = Math.min(text.length, highlightEnd);
  if (s > 0) container.append(document.createTextNode(text.slice(0, s)));
  const mark = document.createElement("mark");
  mark.className = "binary-match";
  mark.textContent = text.slice(s, e);
  container.append(mark);
  if (e < text.length) container.append(document.createTextNode(text.slice(e)));
}

function hexCharStart(byteIndex: number): number {
  return byteIndex * 3 + (byteIndex >= 8 ? 1 : 0);
}

export function createBinaryPreviewController(
  host: HTMLElement,
  summary: HTMLElement,
  source: BinaryByteSource,
): BinaryPreviewController {
  let disposed = false;
  let renderGeneration = 0;
  let searchGeneration = 0;
  let scanGeneration = 0;
  let totalBytes = 0;
  let totalLines = 0;
  let hexDigits = 8;
  let rowHeight = DEFAULT_ROW_HEIGHT;
  let lastRangeKey = "";
  let scrollRaf = 0;
  let activeMatch: { start: number; end: number } | null = null;
  let detectedSignatures: DetectedSignature[] = [];
  let sigTab: "detected" | "all" = "detected";
  let selectedSigId: string | null = null;
  let selectedSigHitIndex = 0;

  const root = document.createElement("div");
  root.className = "binary-preview";

  const toolbar = document.createElement("div");
  toolbar.className = "binary-toolbar";

  const modeSelect = document.createElement("select");
  modeSelect.className = "binary-search-mode";
  modeSelect.setAttribute("aria-label", "検索モード");
  for (const [value, label] of [["ascii", "ASCII"], ["hex", "Hex"]] as const) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    modeSelect.append(opt);
  }

  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "binary-search-input";
  searchInput.placeholder = "ASCII検索 (Enterで次へ)";
  searchInput.setAttribute("aria-label", "バイナリ検索");
  searchInput.spellcheck = false;

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "binary-search-prev";
  prevBtn.textContent = "▲";
  prevBtn.title = "前へ (Shift+Enter)";

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "binary-search-next";
  nextBtn.textContent = "▼";
  nextBtn.title = "次へ (Enter)";

  const searchStatus = document.createElement("span");
  searchStatus.className = "binary-search-status";
  searchStatus.setAttribute("aria-live", "polite");

  const sigToggleBtn = document.createElement("button");
  sigToggleBtn.type = "button";
  sigToggleBtn.className = "binary-sig-toggle";
  sigToggleBtn.textContent = "シグネチャ";
  sigToggleBtn.title = "ファイルシグネチャ一覧の表示切替";
  sigToggleBtn.setAttribute("aria-pressed", "true");

  toolbar.append(modeSelect, searchInput, prevBtn, nextBtn, searchStatus, sigToggleBtn);

  const body = document.createElement("div");
  body.className = "binary-body";

  const viewport = document.createElement("div");
  viewport.className = "binary-viewport";
  const header = document.createElement("div");
  header.className = "binary-header";
  const spacer = document.createElement("div");
  spacer.className = "binary-spacer";
  const linesHost = document.createElement("div");
  linesHost.className = "binary-lines";
  spacer.append(linesHost);
  viewport.append(header, spacer);

  const sigPanel = document.createElement("aside");
  sigPanel.className = "binary-sig-panel";
  sigPanel.setAttribute("aria-label", "バイナリシグネチャ");

  const sigTabs = document.createElement("div");
  sigTabs.className = "binary-sig-tabs";
  const detectedTabBtn = document.createElement("button");
  detectedTabBtn.type = "button";
  detectedTabBtn.className = "binary-sig-tab is-active";
  detectedTabBtn.textContent = "検出 (0)";
  const allTabBtn = document.createElement("button");
  allTabBtn.type = "button";
  allTabBtn.className = "binary-sig-tab";
  allTabBtn.textContent = "全一覧";
  sigTabs.append(detectedTabBtn, allTabBtn);

  const sigControls = document.createElement("div");
  sigControls.className = "binary-sig-controls";
  const sigFilterInput = document.createElement("input");
  sigFilterInput.type = "text";
  sigFilterInput.className = "binary-sig-filter";
  sigFilterInput.placeholder = "名前 / Hex で絞込";
  sigFilterInput.setAttribute("aria-label", "シグネチャ絞り込み");
  const sigCategorySelect = document.createElement("select");
  sigCategorySelect.className = "binary-sig-category";
  sigCategorySelect.setAttribute("aria-label", "シグネチャカテゴリ");
  sigCategorySelect.hidden = true;
  const allCatOpt = document.createElement("option");
  allCatOpt.value = "all";
  allCatOpt.textContent = "全カテゴリ";
  sigCategorySelect.append(allCatOpt);
  for (const [cat, label] of Object.entries(BINARY_SIGNATURE_CATEGORY_LABELS) as [BinarySignatureCategory, string][]) {
    const opt = document.createElement("option");
    opt.value = cat;
    opt.textContent = label;
    sigCategorySelect.append(opt);
  }
  sigControls.append(sigFilterInput, sigCategorySelect);

  const sigList = document.createElement("div");
  sigList.className = "binary-sig-list";

  sigPanel.append(sigTabs, sigControls, sigList);
  body.append(viewport, sigPanel);
  root.append(toolbar, body);
  host.replaceChildren(root);

  const metrics = new ViewportMetrics(
    () => {
      const headerHeight = header.offsetHeight || 0;
      const rawHeight = viewport.clientHeight > 0 ? viewport.clientHeight - headerHeight : rowHeight * 24;
      const clientHeight = Math.max(rowHeight, rawHeight);
      const maxScroll = Math.max(0, metrics.scrollHeight - clientHeight);
      return { clientHeight, maxScroll };
    },
    rowHeight,
  );

  const updateHeader = () => {
    const offsetLabel = "OFFSET".padEnd(hexDigits, " ");
    const hexHeader = "00 01 02 03 04 05 06 07  08 09 0A 0B 0C 0D 0E 0F";
    const asciiLabel = "ASCII".padEnd(BINARY_BYTES_PER_LINE, " ");
    header.textContent = `${offsetLabel}  ${hexHeader}  ${asciiLabel}`;
  };

  const renderError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    summary.textContent = "バイナリプレビューを読み込めませんでした";
    summary.classList.add("warning");
    const box = document.createElement("div");
    box.className = "viewer-error";
    const text = document.createElement("p");
    text.textContent = `バイナリプレビューを読み込めませんでした: ${message}`;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "再読み込み";
    retry.addEventListener("click", () => { void load(); });
    box.append(text, retry);
    host.replaceChildren(box);
  };

  const renderVisibleRange = async (force = false) => {
    if (disposed) return;
    if (totalLines === 0) {
      lastRangeKey = "empty";
      spacer.style.height = "auto";
      linesHost.style.transform = "";
      const empty = document.createElement("div");
      empty.className = "binary-empty";
      empty.textContent = "空のファイルです (0 バイト)";
      linesHost.replaceChildren(empty);
      summary.textContent = "0 バイト";
      summary.classList.remove("warning");
      return;
    }

    const firstVisible = metrics.pxToLine(viewport.scrollTop);
    const visibleCount = metrics.visibleRows();
    const startLine = Math.max(0, firstVisible - OVERSCAN_LINES);
    const endLine = Math.min(totalLines, firstVisible + visibleCount + OVERSCAN_LINES);
    const matchKey = activeMatch ? `${activeMatch.start}-${activeMatch.end}` : "";
    const rangeKey = `${totalBytes}:${startLine}:${endLine}:${matchKey}`;
    if (!force && rangeKey === lastRangeKey) return;

    const generation = ++renderGeneration;
    const offset = startLine * BINARY_BYTES_PER_LINE;
    const length = (endLine - startLine) * BINARY_BYTES_PER_LINE;
    try {
      const chunk = await source.read(offset, length);
      if (disposed || generation !== renderGeneration) return;

      lastRangeKey = rangeKey;
      const topPx = metrics.scaleMode
        ? viewport.scrollTop + (startLine - firstVisible) * rowHeight
        : startLine * rowHeight;
      linesHost.style.transform = `translateY(${Math.max(0, Math.floor(topPx))}px)`;

      const fragment = document.createDocumentFragment();
      for (let lineIndex = startLine; lineIndex < endLine; lineIndex += 1) {
        const localStart = (lineIndex - startLine) * BINARY_BYTES_PER_LINE;
        const slice = chunk.subarray(localStart, Math.min(chunk.length, localStart + BINARY_BYTES_PER_LINE));
        if (slice.length === 0) break;
        const lineByteStart = lineIndex * BINARY_BYTES_PER_LINE;
        const lineByteEnd = lineByteStart + slice.length;
        const formatted = formatBinaryHexLine(slice, lineByteStart, hexDigits);
        const row = document.createElement("div");
        row.className = "binary-line";
        row.style.height = `${rowHeight}px`;
        row.style.lineHeight = `${rowHeight}px`;

        const offsetSpan = document.createElement("span");
        offsetSpan.className = "binary-offset";
        offsetSpan.textContent = formatted.offsetText;

        const sep1 = document.createTextNode("  ");

        const hexSpan = document.createElement("span");
        hexSpan.className = "binary-hex";

        const sep2 = document.createTextNode("  ");

        const asciiSpan = document.createElement("span");
        asciiSpan.className = "binary-ascii";

        if (activeMatch && activeMatch.start < lineByteEnd && activeMatch.end > lineByteStart) {
          const overlapStart = Math.max(0, activeMatch.start - lineByteStart);
          const overlapEnd = Math.min(slice.length, activeMatch.end - lineByteStart);
          const hexStart = hexCharStart(overlapStart);
          const hexEnd = hexCharStart(overlapEnd - 1) + 2;
          appendHighlightedSpan(hexSpan, formatted.hexText, hexStart, hexEnd);
          appendHighlightedSpan(asciiSpan, formatted.asciiText, overlapStart, overlapEnd);
        } else {
          hexSpan.textContent = formatted.hexText;
          asciiSpan.textContent = formatted.asciiText;
        }

        row.append(offsetSpan, sep1, hexSpan, sep2, asciiSpan);
        fragment.append(row);
      }
      linesHost.replaceChildren(fragment);

      const shownStart = firstVisible + 1;
      const shownEnd = Math.min(totalLines, firstVisible + visibleCount);
      summary.textContent = `${shownStart.toLocaleString("ja-JP")}〜${shownEnd.toLocaleString("ja-JP")} / ${totalLines.toLocaleString("ja-JP")} 行 (${formatByteCount(totalBytes)})`;
      summary.classList.remove("warning");
    } catch (error) {
      if (disposed || generation !== renderGeneration) return;
      renderError(error);
    }
  };

  const formatOffsetHex = (offset: number) =>
    `0x${offset.toString(16).toUpperCase().padStart(hexDigits, "0")}`;

  const highlightAndScroll = async (offset: number, length: number, statusLabel: string) => {
    activeMatch = { start: offset, end: offset + length };
    searchStatus.classList.remove("error");
    searchStatus.textContent = statusLabel;
    const targetLine = Math.floor(offset / BINARY_BYTES_PER_LINE);
    const contextLine = Math.max(0, targetLine - Math.floor(metrics.visibleRows() / 3));
    viewport.scrollTop = metrics.lineToPx(contextLine);
    await renderVisibleRange(true);
  };

  const selectSignature = async (spec: BinarySignatureSpec, detected?: DetectedSignature) => {
    if (disposed) return;
    if (detected && detected.offsets.length > 0) {
      if (selectedSigId === spec.id) {
        selectedSigHitIndex = (selectedSigHitIndex + 1) % detected.offsets.length;
      } else {
        selectedSigId = spec.id;
        selectedSigHitIndex = 0;
      }
      const offset = detected.offsets[selectedSigHitIndex];
      const countSuffix = detected.offsets.length > 1
        ? ` (${selectedSigHitIndex + 1}/${detected.offsets.length})`
        : "";
      renderSignatureList();
      await highlightAndScroll(offset, spec.bytes.length, `${spec.name}: ${formatOffsetHex(offset)}${countSuffix}`);
      return;
    }

    const generation = ++searchGeneration;
    searchStatus.classList.remove("error");
    searchStatus.textContent = `${spec.name} を検索中...`;
    const fromOffset = selectedSigId === spec.id && activeMatch ? activeMatch.start + 1 : 0;
    selectedSigId = spec.id;
    renderSignatureList();
    try {
      const found = await source.search(new Uint8Array(spec.bytes), fromOffset, true);
      if (disposed || generation !== searchGeneration) return;
      if (found === null) {
        activeMatch = null;
        searchStatus.textContent = `${spec.name}: 一致なし`;
        await renderVisibleRange(true);
        return;
      }
      await highlightAndScroll(found, spec.bytes.length, `${spec.name}: ${formatOffsetHex(found)}`);
    } catch (error) {
      if (disposed || generation !== searchGeneration) return;
      const message = error instanceof Error ? error.message : String(error);
      searchStatus.textContent = `検索エラー: ${message}`;
      searchStatus.classList.add("error");
    }
  };

  const renderSignatureList = () => {
    detectedTabBtn.textContent = `検出 (${detectedSignatures.length})`;
    detectedTabBtn.classList.toggle("is-active", sigTab === "detected");
    allTabBtn.classList.toggle("is-active", sigTab === "all");
    sigCategorySelect.hidden = sigTab !== "all";

    const detectedById = new Map(detectedSignatures.map((d) => [d.spec.id, d]));
    const query = sigFilterInput.value;
    const category = sigTab === "all" ? (sigCategorySelect.value as BinarySignatureCategory | "all") : "all";
    const sourceSpecs = sigTab === "detected"
      ? detectedSignatures.map((d) => d.spec)
      : BINARY_SIGNATURES;
    const filtered = filterSignatures(sourceSpecs, query, category);

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "binary-sig-empty";
      empty.textContent = sigTab === "detected"
        ? (detectedSignatures.length === 0 ? "既知のシグネチャは検出されませんでした" : "条件に一致する項目がありません")
        : "条件に一致する項目がありません";
      sigList.replaceChildren(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const spec of filtered) {
      const detected = detectedById.get(spec.id);
      const item = document.createElement("button");
      item.type = "button";
      item.className = "binary-sig-item";
      if (selectedSigId === spec.id) item.classList.add("is-selected");
      item.title = spec.description;

      const head = document.createElement("span");
      head.className = "binary-sig-head";
      const name = document.createElement("span");
      name.className = "binary-sig-name";
      name.textContent = spec.name;
      head.append(name);

      if (detected) {
        const badge = document.createElement("span");
        badge.className = "binary-sig-badge";
        const firstHex = detected.offsets[0].toString(16).toUpperCase().padStart(Math.min(hexDigits, 8), "0");
        badge.textContent = detected.offsets.length > 1
          ? `${detected.offsets.length}件`
          : `0x${firstHex}`;
        head.append(badge);
      }

      const hex = document.createElement("span");
      hex.className = "binary-sig-hex";
      hex.textContent = spec.hexLabel;

      item.append(head, hex);
      item.addEventListener("click", () => { void selectSignature(spec, detected); });
      frag.append(item);
    }
    sigList.replaceChildren(frag);
  };

  sigToggleBtn.addEventListener("click", () => {
    sigPanel.hidden = !sigPanel.hidden;
    sigToggleBtn.setAttribute("aria-pressed", String(!sigPanel.hidden));
  });
  detectedTabBtn.addEventListener("click", () => {
    sigTab = "detected";
    renderSignatureList();
  });
  allTabBtn.addEventListener("click", () => {
    sigTab = "all";
    renderSignatureList();
  });
  sigFilterInput.addEventListener("input", () => renderSignatureList());
  sigCategorySelect.addEventListener("change", () => renderSignatureList());

  const runSearch = async (forward: boolean) => {
    if (disposed) return;
    const mode = modeSelect.value as BinarySearchMode;
    const parsed = parseBinarySearchQuery(searchInput.value, mode);
    if (!parsed.ok) {
      activeMatch = null;
      searchStatus.textContent = parsed.error;
      searchStatus.classList.toggle("error", parsed.error.length > 0);
      await renderVisibleRange(true);
      return;
    }
    searchStatus.classList.remove("error");
    searchStatus.textContent = "検索中...";
    const generation = ++searchGeneration;

    let fromOffset: number;
    if (activeMatch) {
      if (forward) {
        fromOffset = activeMatch.start + 1;
      } else {
        fromOffset = activeMatch.start > 0 ? activeMatch.start - 1 : Math.max(0, totalBytes - 1);
      }
    } else {
      const currentLine = metrics.pxToLine(viewport.scrollTop);
      fromOffset = forward
        ? currentLine * BINARY_BYTES_PER_LINE
        : Math.max(0, totalBytes - 1);
    }

    try {
      const found = await source.search(parsed.bytes, fromOffset, forward);
      if (disposed || generation !== searchGeneration) return;
      if (found === null) {
        activeMatch = null;
        searchStatus.textContent = "見つかりません";
        await renderVisibleRange(true);
        return;
      }
      await highlightAndScroll(found, parsed.bytes.length, `一致: ${formatOffsetHex(found)}`);
    } catch (error) {
      if (disposed || generation !== searchGeneration) return;
      const message = error instanceof Error ? error.message : String(error);
      searchStatus.textContent = `検索エラー: ${message}`;
      searchStatus.classList.add("error");
    }
  };

  modeSelect.addEventListener("change", () => {
    searchInput.placeholder = modeSelect.value === "hex"
      ? "Hex検索 例: FF D8 FF (Enterで次へ)"
      : "ASCII検索 (Enterで次へ)";
    activeMatch = null;
    searchStatus.textContent = "";
    searchStatus.classList.remove("error");
    void renderVisibleRange(true);
  });

  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void runSearch(!event.shiftKey);
    } else if (event.key === "Escape") {
      event.preventDefault();
      activeMatch = null;
      searchStatus.textContent = "";
      searchStatus.classList.remove("error");
      void renderVisibleRange(true);
    }
  });

  prevBtn.addEventListener("click", () => { void runSearch(false); });
  nextBtn.addEventListener("click", () => { void runSearch(true); });

  const onScroll = () => {
    if (disposed) return;
    if (scrollRaf) return;
    scrollRaf = window.requestAnimationFrame(() => {
      scrollRaf = 0;
      void renderVisibleRange();
    });
  };
  viewport.addEventListener("scroll", onScroll, { passive: true });

  const resizeObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => { void renderVisibleRange(); })
    : null;
  resizeObserver?.observe(viewport);

  let loadGeneration = 0;

  const load = async () => {
    if (disposed) return;
    const myLoadGen = ++loadGeneration;
    host.replaceChildren(root);
    summary.classList.remove("warning");
    summary.textContent = "読み込み中...";
    try {
      const info = await source.probe();
      if (disposed || myLoadGen !== loadGeneration) return;
      totalBytes = Math.max(0, info.totalBytes);
      totalLines = binaryLineCount(totalBytes);
      hexDigits = offsetHexDigits(totalBytes);
      metrics.lineCount = Math.max(1, totalLines);
      spacer.style.height = totalLines > 0 ? `${metrics.scrollHeight}px` : "auto";
      updateHeader();
      await renderVisibleRange(true);
      const myScanGen = ++scanGeneration;
      detectedSignatures = [];
      selectedSigId = null;
      selectedSigHitIndex = 0;
      renderSignatureList();
      void scanBinarySignatures(source, totalBytes).then((found) => {
        if (disposed || myScanGen !== scanGeneration) return;
        detectedSignatures = found;
        renderSignatureList();
      }).catch((error) => {
        if (disposed || myScanGen !== scanGeneration) return;
        console.error("バイナリシグネチャの検出に失敗しました", error);
      });
    } catch (error) {
      if (disposed || myLoadGen !== loadGeneration) return;
      renderError(error);
    }
  };

  const updateText = (text: string): boolean => {
    if (disposed || !source.isMemory || !source.updateText) return false;
    source.updateText(text);
    activeMatch = null;
    void load();
    return true;
  };

  const focusSearch = () => {
    if (disposed) return;
    searchInput.focus();
    searchInput.select();
  };

  const dispose = () => {
    disposed = true;
    loadGeneration++;
    renderGeneration++;
    searchGeneration++;
    scanGeneration++;
    if (scrollRaf) {
      window.cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    viewport.removeEventListener("scroll", onScroll);
    resizeObserver?.disconnect();
  };

  return { load, updateText, focusSearch, dispose };
}
