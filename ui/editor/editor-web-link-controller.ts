import { charToU16 } from "../shared/text-offset";
import type { LineCache } from "./line-cache";
import {
  computeWebLinkButtonPosition,
  extractWebLinks,
  mergeVisualRowRects,
  WEB_LINK_HIDE_DELAY_MS,
  type WebLinkRect,
  type WebLinkSpan,
} from "./web-link";

export interface EditorWebLinkHost {
  readonly host: HTMLElement;
  readonly scroll: HTMLElement;
  readonly inner: HTMLElement;
  readonly lineCache: Pick<LineCache, "peek">;
  readonly lineCount: number;
  readonly wrap: boolean;
  readonly scaleMode: boolean;
  readonly lineHeight: number;
  readonly viewTopLine: number;
  lineElem(line: number): HTMLElement | null;
  isSuppressed(): boolean;
  openExternalUrl(url: string): Promise<void>;
  dispatch(message: string, operation: () => void | Promise<unknown>): void;
}

interface ActiveWebLink {
  line: number;
  lineText: string;
  startCol: number;
  endCol: number;
  rowIndex: number;
  url: string;
}

export class EditorWebLinkController {
  private readonly host: EditorWebLinkHost;
  private readonly linkLayer: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly listeners = new AbortController();
  private active: ActiveWebLink | null = null;
  private pointerInButton = false;
  private hideTimer: number | undefined;
  private cache: { line: number; text: string; links: WebLinkSpan[] } | null = null;

  constructor(host: EditorWebLinkHost) {
    this.host = host;
    this.linkLayer = document.createElement("div");
    this.linkLayer.className = "ve-link-layer";
    this.linkLayer.setAttribute("aria-hidden", "true");

    const linesLayer = this.host.inner.querySelector(".ve-lines");
    if (linesLayer) {
      linesLayer.after(this.linkLayer);
    } else {
      this.host.inner.appendChild(this.linkLayer);
    }

    this.button = document.createElement("button");
    this.button.type = "button";
    this.button.className = "ve-link-btn";
    this.button.tabIndex = -1;
    this.button.hidden = true;
    this.button.textContent = "リンクを開く";
    this.host.host.appendChild(this.button);

    const signal = this.listeners.signal;
    this.host.scroll.addEventListener("mousemove", (e) => this.onScrollMouseMove(e), { signal });
    this.host.scroll.addEventListener("mouseleave", () => {
      if (!this.pointerInButton) this.scheduleHide();
    }, { signal });
    this.button.addEventListener("mouseenter", () => {
      if (this.host.isSuppressed()) {
        this.hide();
        return;
      }
      this.pointerInButton = true;
      this.cancelHideTimer();
    }, { signal });
    this.button.addEventListener("mouseleave", () => {
      this.pointerInButton = false;
      this.scheduleHide();
    }, { signal });
    this.button.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    }, { signal });
    this.button.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!this.active || this.host.isSuppressed()) {
        this.hide();
        return;
      }
      const url = this.active.url;
      this.hide();
      this.host.dispatch("既定のブラウザで開けませんでした", () => this.host.openExternalUrl(url));
    }, { signal });
  }

  hide() {
    this.cancelHideTimer();
    this.pointerInButton = false;
    this.active = null;
    this.linkLayer.replaceChildren();
    this.button.hidden = true;
    this.button.removeAttribute("title");
    this.button.removeAttribute("aria-label");
    delete this.button.dataset.placement;
  }

  invalidate() {
    this.cache = null;
    this.hide();
  }

  syncAfterRender() {
    if (!this.active) return;
    if (this.host.isSuppressed()) {
      this.hide();
      return;
    }
    const lineEl = this.host.lineElem(this.active.line);
    if (!lineEl || lineEl.textContent !== this.active.lineText) {
      this.hide();
    }
  }

  dispose() {
    this.hide();
    this.cache = null;
    this.listeners.abort();
    this.linkLayer.remove();
    this.button.remove();
  }

  private scheduleHide() {
    if (!this.active || this.hideTimer !== undefined) return;
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = undefined;
      this.hide();
    }, WEB_LINK_HIDE_DELAY_MS);
  }

  private cancelHideTimer() {
    if (this.hideTimer !== undefined) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = undefined;
    }
  }

  private onScrollMouseMove(e: MouseEvent) {
    if (this.host.isSuppressed() || (e.buttons & 1) !== 0) {
      this.hide();
      return;
    }

    const scrollRect = this.host.scroll.getBoundingClientRect();
    const clientW = this.host.scroll.clientWidth;
    const clientH = this.host.scroll.clientHeight;
    if (
      e.clientX < scrollRect.left
      || e.clientY < scrollRect.top
      || e.clientX - scrollRect.left >= clientW
      || e.clientY - scrollRect.top >= clientH
    ) {
      if (!this.pointerInButton) this.scheduleHide();
      return;
    }

    const hitTarget = this.resolveLineTarget(e, scrollRect);
    if (!hitTarget) {
      if (!this.pointerInButton) this.scheduleHide();
      return;
    }

    const { lineIndex, lineEl } = hitTarget;
    const raw = this.host.lineCache.peek(lineIndex);
    if (raw === undefined) {
      if (!this.pointerInButton) this.scheduleHide();
      return;
    }

    const links = this.getLineLinks(lineIndex, raw);
    if (links.length === 0) {
      if (!this.pointerInButton) this.scheduleHide();
      return;
    }

    const node = lineEl.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE || node.textContent !== raw) {
      if (!this.pointerInButton) this.scheduleHide();
      return;
    }

    const lineHeight = this.host.lineHeight;
    for (const link of links) {
      const range = document.createRange();
      range.setStart(node, charToU16(raw, link.startCol));
      range.setEnd(node, charToU16(raw, link.endCol));
      const mergedRows = mergeVisualRowRects(range.getClientRects(), lineHeight);
      const rowIndex = mergedRows.findIndex((row) => {
        const vPad = Math.max(0, (lineHeight - row.height) / 2);
        return (
          e.clientX >= row.left
          && e.clientX <= row.right
          && e.clientY >= row.top - vPad
          && e.clientY <= row.bottom + vPad
        );
      });
      if (rowIndex >= 0) {
        this.show(lineIndex, raw, link, mergedRows, rowIndex, scrollRect);
        return;
      }
    }

    if (!this.pointerInButton) this.scheduleHide();
  }

  private resolveLineTarget(e: MouseEvent, scrollRect: DOMRect): { lineIndex: number; lineEl: HTMLElement } | null {
    if (this.host.wrap) {
      const targetEl = e.target instanceof Element ? e.target.closest<HTMLElement>(".ve-line") : null;
      const lineEl = targetEl ?? document.elementFromPoint?.(e.clientX, e.clientY)?.closest<HTMLElement>(".ve-line") ?? null;
      if (!lineEl) return null;
      const lineIndex = Number(lineEl.dataset.line);
      if (!Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex >= this.host.lineCount) return null;
      return { lineIndex, lineEl };
    }

    const rel = e.clientY - scrollRect.top;
    const lineHeight = this.host.lineHeight;
    if (lineHeight <= 0) return null;
    const lineIndex = this.host.scaleMode
      ? this.host.viewTopLine + Math.floor(rel / lineHeight)
      : Math.floor((rel + this.host.scroll.scrollTop) / lineHeight);
    if (lineIndex < 0 || lineIndex >= this.host.lineCount) return null;
    const lineEl = this.host.lineElem(lineIndex);
    if (!lineEl) return null;
    return { lineIndex, lineEl };
  }

  private getLineLinks(line: number, text: string): WebLinkSpan[] {
    if (this.cache && this.cache.line === line && this.cache.text === text) {
      return this.cache.links;
    }
    const links = extractWebLinks(text);
    this.cache = { line, text, links };
    return links;
  }

  private show(
    line: number,
    lineText: string,
    link: WebLinkSpan,
    mergedRows: WebLinkRect[],
    rowIndex: number,
    scrollRect: DOMRect,
  ) {
    this.cancelHideTimer();
    if (
      this.active
      && this.active.line === line
      && this.active.lineText === lineText
      && this.active.startCol === link.startCol
      && this.active.endCol === link.endCol
      && this.active.rowIndex === rowIndex
      && !this.button.hidden
    ) {
      return;
    }

    const hostRect = this.host.host.getBoundingClientRect();
    const vpWidth = this.host.scroll.clientWidth;
    const vpHeight = this.host.scroll.clientHeight;
    if (vpWidth <= 0 || vpHeight <= 0) {
      this.hide();
      return;
    }

    const innerRect = this.host.inner.getBoundingClientRect();
    const frag = document.createDocumentFragment();
    for (const row of mergedRows) {
      const hl = document.createElement("div");
      hl.className = "ve-link-hl";
      hl.style.left = `${row.left - innerRect.left}px`;
      hl.style.top = `${row.top - innerRect.top}px`;
      hl.style.width = `${Math.max(2, row.width)}px`;
      hl.style.height = `${Math.max(1, row.height)}px`;
      frag.appendChild(hl);
    }
    this.linkLayer.replaceChildren(frag);

    const anchorRow = mergedRows[rowIndex];
    const anchor: WebLinkRect = {
      left: anchorRow.left - hostRect.left,
      top: anchorRow.top - hostRect.top,
      right: anchorRow.right - hostRect.left,
      bottom: anchorRow.bottom - hostRect.top,
      width: anchorRow.width,
      height: anchorRow.height,
    };
    const vpLeft = scrollRect.left - hostRect.left;
    const vpTop = scrollRect.top - hostRect.top;
    const viewport: WebLinkRect = {
      left: vpLeft,
      top: vpTop,
      right: vpLeft + vpWidth,
      bottom: vpTop + vpHeight,
      width: vpWidth,
      height: vpHeight,
    };

    this.button.title = link.url;
    this.button.setAttribute("aria-label", `リンクを開く: ${link.url}`);
    this.button.style.left = "0px";
    this.button.style.top = "0px";
    this.button.hidden = false;

    const btnRect = this.button.getBoundingClientRect();
    const pos = computeWebLinkButtonPosition(anchor, viewport, {
      width: btnRect.width > 0 ? btnRect.width : 84,
      height: btnRect.height > 0 ? btnRect.height : 22,
    });
    this.button.style.left = `${pos.left}px`;
    this.button.style.top = `${pos.top}px`;
    this.button.dataset.placement = pos.placement;

    this.active = {
      line,
      lineText,
      startCol: link.startCol,
      endCol: link.endCol,
      rowIndex,
      url: link.url,
    };
  }
}
