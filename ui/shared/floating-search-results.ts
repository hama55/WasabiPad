import { createMenuIcon, MENU_ICON } from "./menu-icons";

const DEFAULT_PANEL_WIDTH = 560;
const DEFAULT_PANEL_HEIGHT = 340;
const MIN_PANEL_HEIGHT = 140;
const PANEL_EDGE_MARGIN = 8;
const PANEL_CHROME_HEIGHT = 36; // ヘッダ 32px + 上下枠線・余白

export interface FloatingPanelVerticalBounds {
  minTop: number;
  maxBottom: number;
}

export interface FloatingSearchResultsOptions {
  classPrefix: string;
  ariaLabel: string;
  title?: string;
  multiSelect?: boolean;
  onExpandAll?: () => void;
  onCollapseAll?: () => void;
  onStop?: () => void;
  onClose?: () => void;
  onScroll?: () => void;
  onKeyDown?: (event: KeyboardEvent) => void;
}

export class FloatingSearchResultsPanel {
  readonly root = document.createElement("section");
  readonly status = document.createElement("span");
  readonly selectionStatus = document.createElement("span");
  readonly expandAllButton = document.createElement("button");
  readonly collapseAllButton = document.createElement("button");
  readonly stopButton = document.createElement("button");
  readonly list = document.createElement("div");
  readonly spacer = document.createElement("div");
  readonly rows = document.createElement("div");
  private stopDrag: (() => void) | undefined;
  private initialMinTop = 8;
  private verticalBounds: FloatingPanelVerticalBounds | null = null;
  private userResized = false;

  constructor(private options: FloatingSearchResultsOptions) {
    const p = options.classPrefix;
    this.root.className = p;
    this.root.setAttribute("aria-label", options.ariaLabel);
    this.root.hidden = true;

    const header = document.createElement("header");
    header.className = `${p}-header`;
    header.tabIndex = 0;
    header.setAttribute("aria-label", "検索結果パネルの位置");
    const title = document.createElement("span");
    title.textContent = options.title ?? "検索結果";
    this.status.className = `${p}-status`;
    this.status.setAttribute("role", "status");
    this.selectionStatus.className = `${p}-selection`;
    this.selectionStatus.hidden = true;
    this.expandAllButton.type = "button";
    this.expandAllButton.className = `${p}-group-action ${p}-expand-all`;
    this.expandAllButton.title = "すべて開く";
    this.expandAllButton.setAttribute("aria-label", this.expandAllButton.title);
    this.expandAllButton.textContent = "⊞";
    this.expandAllButton.hidden = true;
    this.expandAllButton.addEventListener("click", () => {
      this.options.onExpandAll?.();
      this.list.focus({ preventScroll: true });
    });

    this.collapseAllButton.type = "button";
    this.collapseAllButton.className = `${p}-group-action ${p}-collapse-all`;
    this.collapseAllButton.title = "すべて折りたたむ";
    this.collapseAllButton.setAttribute("aria-label", this.collapseAllButton.title);
    this.collapseAllButton.textContent = "⊟";
    this.collapseAllButton.hidden = true;
    this.collapseAllButton.addEventListener("click", () => {
      this.options.onCollapseAll?.();
      this.list.focus({ preventScroll: true });
    });

    this.stopButton.type = "button";
    this.stopButton.className = `${p}-stop`;
    this.stopButton.title = "検索を中止";
    this.stopButton.setAttribute("aria-label", this.stopButton.title);
    this.stopButton.textContent = "⏹";
    this.stopButton.hidden = true;
    this.stopButton.addEventListener("click", () => this.options.onStop?.());
    const close = document.createElement("button");
    close.type = "button";
    close.className = `${p}-close`;
    close.title = "検索結果を閉じる";
    close.setAttribute("aria-label", close.title);
    close.append(createMenuIcon(MENU_ICON.close));
    close.addEventListener("click", () => this.close());
    header.append(
      title,
      this.status,
      this.selectionStatus,
      this.collapseAllButton,
      this.expandAllButton,
      this.stopButton,
      close,
    );

    this.list.className = `${p}-list`;
    this.list.tabIndex = 0;
    this.list.setAttribute("role", "listbox");
    if (options.multiSelect) this.list.setAttribute("aria-multiselectable", "true");
    this.list.setAttribute("aria-label", "一致箇所");
    this.spacer.className = `${p}-spacer`;
    this.rows.className = `${p}-rows`;
    this.list.append(this.spacer, this.rows);

    const resize = document.createElement("div");
    resize.className = `${p}-resize`;
    resize.tabIndex = 0;
    resize.setAttribute("role", "separator");
    resize.setAttribute("aria-label", "検索結果パネルのサイズ");
    this.root.append(header, this.list, resize);

    header.addEventListener("pointerdown", event => {
      if (!(event.target as Element).closest("button")) this.drag(event, false);
    });
    resize.addEventListener("pointerdown", event => this.drag(event, true));

    const arrows = (event: KeyboardEvent, resizing: boolean) => {
      const dx = event.key === "ArrowRight" ? 10 : event.key === "ArrowLeft" ? -10 : 0;
      const dy = event.key === "ArrowDown" ? 10 : event.key === "ArrowUp" ? -10 : 0;
      if (!dx && !dy) return;
      event.preventDefault();
      if (resizing) this.userResized = true;
      const box = this.box();
      this.place(
        box.left + (resizing ? 0 : dx),
        box.top + (resizing ? 0 : dy),
        box.width + (resizing ? dx : 0),
        box.height + (resizing ? dy : 0),
      );
    };
    header.addEventListener("keydown", event => { if (event.target === header) arrows(event, false); });
    resize.addEventListener("keydown", event => arrows(event, true));

    for (const edge of ["top", "bottom"] as const) {
      const handle = document.createElement("div");
      handle.className = `${p}-resize-${edge}`;
      handle.tabIndex = 0;
      handle.setAttribute("role", "separator");
      handle.setAttribute("aria-label", edge === "top" ? "検索結果パネルの上辺" : "検索結果パネルの下辺");
      handle.addEventListener("pointerdown", event => this.drag(event, edge));
      handle.addEventListener("keydown", event => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        this.userResized = true;
        this.resizeHeight(this.box(), event.key === "ArrowUp" ? -10 : 10, edge);
      });
      this.root.append(handle);
    }

    this.root.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); this.close(); return; }
      if (event.defaultPrevented) return;
      if (event.target instanceof Node && this.list.contains(event.target)) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        this.list.focus({ preventScroll: true });
        this.options.onKeyDown?.(event);
      }
    });
    this.list.addEventListener("scroll", () => this.options.onScroll?.());
    this.list.addEventListener("keydown", event => this.options.onKeyDown?.(event));
  }

  get showing() { return !this.root.hidden; }

  setSearching(active: boolean) {
    this.stopButton.hidden = !active;
  }

  setGroupControlsVisible(visible: boolean) {
    const show = visible && Boolean(this.options.onExpandAll || this.options.onCollapseAll);
    this.expandAllButton.hidden = !show;
    this.collapseAllButton.hidden = !show;
  }

  setSelectionCount(count: number) {
    if (count > 0) {
      this.selectionStatus.textContent = `${count.toLocaleString()}件選択`;
      this.selectionStatus.hidden = false;
    } else {
      this.selectionStatus.textContent = "";
      this.selectionStatus.hidden = true;
    }
  }

  open(belowSearchBar = 0, verticalBounds?: FloatingPanelVerticalBounds) {
    const wasShowing = this.showing;
    if (!this.root.isConnected) document.body.append(this.root);
    this.root.hidden = false;
    this.initialMinTop = Math.max(PANEL_EDGE_MARGIN, belowSearchBar);
    this.verticalBounds = verticalBounds ?? null;
    if (!wasShowing) {
      this.userResized = false;
      this.root.style.height = `${DEFAULT_PANEL_HEIGHT}px`;
      if (!this.root.style.top) {
        const minTop = this.verticalBounds ? Math.max(PANEL_EDGE_MARGIN, this.verticalBounds.minTop) : this.initialMinTop;
        const defaultTop = this.verticalBounds
          ? Math.min(window.innerHeight - PANEL_EDGE_MARGIN, this.verticalBounds.maxBottom) - DEFAULT_PANEL_HEIGHT
          : window.innerHeight - (DEFAULT_PANEL_HEIGHT + 24);
        this.root.style.top = `${Math.max(minTop, defaultTop)}px`;
      }
    }
    window.addEventListener("resize", this.clamp);
    const box = this.box();
    this.place(box.left, box.top, box.width, box.height);
  }

  fitHeightToContent(contentHeight: number) {
    if (!this.showing || this.userResized) return;
    const desiredHeight = Math.max(DEFAULT_PANEL_HEIGHT, Math.ceil(contentHeight) + PANEL_CHROME_HEIGHT);
    const minTop = this.verticalBounds ? Math.max(PANEL_EDGE_MARGIN, this.verticalBounds.minTop) : this.initialMinTop;
    const maxBottom = this.verticalBounds
      ? Math.min(window.innerHeight - PANEL_EDGE_MARGIN, this.verticalBounds.maxBottom)
      : window.innerHeight - PANEL_EDGE_MARGIN;
    const availableHeight = Math.max(MIN_PANEL_HEIGHT, maxBottom - minTop);
    const targetHeight = Math.min(desiredHeight, availableHeight);
    const box = this.box();
    const nextHeight = targetHeight > box.height || box.height > availableHeight ? targetHeight : box.height;
    const nextTop = box.top + nextHeight > maxBottom
      ? Math.max(minTop, maxBottom - nextHeight)
      : box.top;
    if (nextHeight === box.height && nextTop === box.top) return;
    this.place(box.left, nextTop, box.width, nextHeight);
  }

  close() {
    this.root.hidden = true;
    window.removeEventListener("resize", this.clamp);
    this.stopDrag?.();
    this.options.onClose?.();
  }

  dispose() {
    this.close();
    this.root.remove();
  }

  private box() {
    return {
      left: Number.parseFloat(this.root.style.left) || Math.max(PANEL_EDGE_MARGIN, window.innerWidth - 584),
      top: Number.parseFloat(this.root.style.top) || 100,
      width: Number.parseFloat(this.root.style.width) || DEFAULT_PANEL_WIDTH,
      height: Number.parseFloat(this.root.style.height) || DEFAULT_PANEL_HEIGHT,
    };
  }

  private place(left: number, top: number, width: number, height: number) {
    const maxWidth = Math.max(1, window.innerWidth - 16);
    const maxHeight = Math.max(1, window.innerHeight - 16);
    width = Math.min(maxWidth, Math.max(Math.min(280, maxWidth), width));
    height = Math.min(maxHeight, Math.max(Math.min(140, maxHeight), height));
    Object.assign(this.root.style, {
      left: `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`,
      top: `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`,
      width: `${width}px`,
      height: `${height}px`,
    });
    this.options.onScroll?.();
  }

  private clamp = () => {
    const box = this.box();
    this.place(box.left, box.top, box.width, box.height);
  };

  private resizeHeight(box: ReturnType<FloatingSearchResultsPanel["box"]>, delta: number, edge: "top" | "bottom") {
    const minHeight = Math.min(140, Math.max(1, window.innerHeight - 16));
    if (edge === "top") {
      delta = Math.max(8 - box.top, Math.min(delta, box.height - minHeight));
      this.place(box.left, box.top + delta, box.width, box.height - delta);
    } else {
      const height = Math.max(minHeight, Math.min(box.height + delta, window.innerHeight - box.top - 8));
      this.place(box.left, box.top, box.width, height);
    }
  }

  private drag(event: PointerEvent, resizing: boolean | "top" | "bottom") {
    if (event.button !== 0) return;
    event.preventDefault();
    if (resizing) this.userResized = true;
    this.stopDrag?.();
    const box = this.box();
    const move = (next: PointerEvent) => {
      const dx = next.clientX - event.clientX;
      const dy = next.clientY - event.clientY;
      if (resizing === "top" || resizing === "bottom") {
        this.resizeHeight(box, dy, resizing);
        return;
      }
      this.place(
        box.left + (resizing ? 0 : dx),
        box.top + (resizing ? 0 : dy),
        box.width + (resizing ? dx : 0),
        box.height + (resizing ? dy : 0),
      );
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      this.stopDrag = undefined;
    };
    this.stopDrag = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
  }
}
