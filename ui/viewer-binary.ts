import { ViewportMetrics } from "./viewport-metrics";

export const BINARY_BYTES_PER_LINE = 16;
const DEFAULT_ROW_HEIGHT = 20;
const DEFAULT_PAGE_BYTES = 64 * 1024;
const MAX_CACHED_PAGES = 16;
const OVERSCAN_LINES = 6;

export interface BinaryHexLine {
  offsetText: string;
  hexText: string;
  asciiText: string;
}

export interface BinaryByteSource {
  readonly isMemory: boolean;
  probe(): Promise<{ totalBytes: number }>;
  read(offset: number, length: number): Promise<Uint8Array>;
  updateText?(text: string): void;
}

export interface IpcBinarySourcePorts {
  probe: () => Promise<{ totalBytes: number }>;
  readChunk: (offset: number, length: number) => Promise<ArrayBuffer>;
}

export interface BinaryPreviewController {
  load(): Promise<void>;
  updateText(text: string): boolean;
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
    updateText(text: string) {
      bytes = encoder.encode(text);
    },
  };
}

export function createIpcBinarySource(
  ports: IpcBinarySourcePorts,
  pageBytes = DEFAULT_PAGE_BYTES,
): BinaryByteSource {
  const alignedPage = Math.max(BINARY_BYTES_PER_LINE, Math.floor(pageBytes / BINARY_BYTES_PER_LINE) * BINARY_BYTES_PER_LINE);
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
  };
}

function formatByteCount(totalBytes: number): string {
  return `${totalBytes.toLocaleString("ja-JP")} バイト`;
}

export function createBinaryPreviewController(
  host: HTMLElement,
  summary: HTMLElement,
  source: BinaryByteSource,
): BinaryPreviewController {
  let disposed = false;
  let renderGeneration = 0;
  let totalBytes = 0;
  let totalLines = 0;
  let hexDigits = 8;
  let rowHeight = DEFAULT_ROW_HEIGHT;
  let lastRangeKey = "";
  let scrollRaf = 0;

  const root = document.createElement("div");
  root.className = "binary-preview";
  const header = document.createElement("div");
  header.className = "binary-header";
  const viewport = document.createElement("div");
  viewport.className = "binary-viewport";
  const spacer = document.createElement("div");
  spacer.className = "binary-spacer";
  const linesHost = document.createElement("div");
  linesHost.className = "binary-lines";
  spacer.append(linesHost);
  viewport.append(spacer);
  root.append(header, viewport);
  host.replaceChildren(root);

  const metrics = new ViewportMetrics(
    () => {
      const clientHeight = viewport.clientHeight > 0 ? viewport.clientHeight : rowHeight * 24;
      const maxScroll = Math.max(0, metrics.scrollHeight - clientHeight);
      return { clientHeight, maxScroll };
    },
    rowHeight,
  );

  const updateHeader = () => {
    const offsetLabel = "OFFSET".padEnd(hexDigits, " ");
    const hexHeader = "00 01 02 03 04 05 06 07  08 09 0A 0B 0C 0D 0E 0F";
    header.textContent = `${offsetLabel}  ${hexHeader}  ASCII`;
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
    const rangeKey = `${totalBytes}:${startLine}:${endLine}`;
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
        const formatted = formatBinaryHexLine(slice, lineIndex * BINARY_BYTES_PER_LINE, hexDigits);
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
        hexSpan.textContent = formatted.hexText;

        const sep2 = document.createTextNode("  ");

        const asciiSpan = document.createElement("span");
        asciiSpan.className = "binary-ascii";
        asciiSpan.textContent = formatted.asciiText;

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

  const load = async () => {
    if (disposed) return;
    host.replaceChildren(root);
    summary.classList.remove("warning");
    summary.textContent = "読み込み中...";
    try {
      const info = await source.probe();
      if (disposed) return;
      totalBytes = Math.max(0, info.totalBytes);
      totalLines = binaryLineCount(totalBytes);
      hexDigits = offsetHexDigits(totalBytes);
      metrics.lineCount = Math.max(1, totalLines);
      spacer.style.height = totalLines > 0 ? `${metrics.scrollHeight}px` : "auto";
      updateHeader();
      await renderVisibleRange(true);
    } catch (error) {
      if (disposed) return;
      renderError(error);
    }
  };

  const updateText = (text: string): boolean => {
    if (disposed || !source.isMemory || !source.updateText) return false;
    source.updateText(text);
    void load();
    return true;
  };

  const dispose = () => {
    disposed = true;
    renderGeneration++;
    if (scrollRaf) {
      window.cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    viewport.removeEventListener("scroll", onScroll);
    resizeObserver?.disconnect();
  };

  return { load, updateText, dispose };
}
