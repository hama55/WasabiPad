import { charLen } from "./editor-math";

export interface EditorImeHost {
  readonly host: HTMLElement;
  readonly scroll: HTMLElement;
  readonly inner: HTMLElement;
  readonly hScroll: HTMLElement;
  readonly hScrollSpacer: HTMLElement;
  readonly caretEl: HTMLElement;
  readonly input: HTMLTextAreaElement;
  readonly wrap: boolean;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly paddingLeft: number;
  readonly maxWidth: number;
  readonly caret: { line: number; col: number };
  displayLineText(line: number): string;
  lineElem(line: number): HTMLElement | null;
  colToX(lineEl: HTMLElement, text: string, col: number): number;
  setHorizontalScroll(left: number): void;
  insertText(text: string): Promise<void>;
  updateWidth(): void;
  syncImeAnchor(): void;
  syncCaretVisibility(): void;
  dispatch(message: string, operation: () => void | Promise<unknown>): void;
  reportActionError(message: string, error: unknown): Promise<void>;
}

export class EditorImeController {
  composing = false;
  private blurTimer: number | undefined;
  private blurPending = false;

  constructor(private readonly host: EditorImeHost) {}

  onCompositionStart(): void {
    this.composing = true;
    this.host.input.classList.add("ime"); // 変換中は textarea を可視化
    this.host.syncImeAnchor();
    this.host.caretEl.classList.remove("on");
  }

  onCompositionEnd(): void {
    this.finishComposition();
    if (this.blurPending && this.blurTimer === undefined) {
      this.blurTimer = window.setTimeout(() => this.blurAfterGeometry(), 0);
    }
  }

  onBlur(): void {
    window.clearTimeout(this.blurTimer);
    this.blurTimer = undefined;
    this.blurPending = false;
    if (this.composing || this.host.input.value) this.finishComposition();
  }

  scheduleBlurAfterGeometry(): void {
    window.clearTimeout(this.blurTimer);
    this.blurTimer = undefined;
    if (document.activeElement !== this.host.input) {
      this.blurPending = false;
      return;
    }
    this.blurPending = true;
    this.blurTimer = window.setTimeout(() => this.blurAfterGeometry(), 50);
  }

  private blurAfterGeometry(): void {
    this.blurTimer = undefined;
    if (!this.blurPending || this.composing || document.activeElement !== this.host.input) return;
    this.blurPending = false;
    this.host.input.blur();
  }

  onInput(e: InputEvent): void {
    if (this.composing || e.isComposing) {
      this.ensureCompositionVisible();
      this.host.syncImeAnchor();
      return;
    }
    this.host.dispatch("入力を反映できませんでした", () => this.flushInput());
  }

  async flushInput(): Promise<void> {
    const value = this.host.input.value;
    this.host.input.value = "";
    if (!value) return;
    try {
      await this.host.insertText(value);
    } catch (error) {
      // IPC失敗でtextareaを空にしたままにすると、未保存の入力だけが失われる。
      this.host.input.value = value + this.host.input.value;
      throw error;
    }
  }

  finishComposition(): void {
    const committed = this.host.input.value;
    const overlay = committed ? this.showCommitOverlay(committed) : null;
    this.composing = false;
    this.host.input.classList.remove("ime");
    this.host.input.style.removeProperty("width");
    this.host.input.style.removeProperty("height");
    this.host.input.style.removeProperty("text-indent");
    this.host.input.style.removeProperty("--ime-indent");
    if (!committed) this.host.updateWidth();
    this.host.syncCaretVisibility();
    void this.flushInput()
      .catch((error) => this.host.reportActionError("入力を反映できませんでした", error))
      .finally(() => overlay?.remove());
  }

  resizeInput(): void {
    const input = this.host.input;
    const scroll = this.host.scroll;
    const left = Number.parseFloat(input.style.left) || scroll.offsetLeft + this.host.paddingLeft;
    const viewportRight = scroll.offsetLeft + scroll.clientWidth;
    const available = Math.max(4, viewportRight - left - 4);
    if (this.host.wrap) {
      const indent = Number.parseFloat(input.style.textIndent) || 0;
      // 入力欄の不透明背景は変換中文字列の範囲だけに置き、右側の既存文を隠さない。
      const contentWidth = Math.max(4, this.measureInputText() + 2);
      input.style.width = `${Math.min(available, indent + contentWidth)}px`;
      input.style.height = "1px";
      const height = Math.max(this.host.lineHeight, input.scrollHeight);
      input.style.height = `${Math.min(Math.max(this.host.lineHeight, scroll.clientHeight), height)}px`;
      return;
    }
    input.style.width = "4px";
    input.style.width = `${Math.min(available, Math.max(4, input.scrollWidth + 2))}px`;
  }

  private showCommitOverlay(text: string): HTMLElement {
    const overlay = document.createElement("div");
    overlay.className = "ve-ime-commit";
    overlay.textContent = text;
    overlay.style.top = this.host.input.style.top;
    overlay.style.left = this.host.input.style.left;
    overlay.style.width = this.host.input.style.width;
    overlay.style.height = this.host.input.style.height;
    overlay.style.textIndent = this.host.input.style.textIndent;
    overlay.style.setProperty("--ime-indent", this.host.input.style.getPropertyValue("--ime-indent"));
    if (this.host.wrap) overlay.classList.add("wrap");
    this.host.host.appendChild(overlay);
    return overlay;
  }

  private ensureCompositionVisible(): void {
    if (this.host.wrap) return;
    const caret = this.host.caret;
    const line = this.host.displayLineText(caret.line);
    const lineEl = this.host.lineElem(caret.line);
    if (!lineEl) return;
    const caretX = this.host.colToX(lineEl, line, caret.col);
    const inputWidth = Math.max(this.measureInputText(), this.host.input.scrollWidth) + 2;
    const right = caretX + inputWidth;
    const width = Math.max(this.host.maxWidth, right + 20);
    this.host.inner.style.width = `${width}px`;
    const viewportDifference = this.host.hScroll.clientWidth - this.host.scroll.clientWidth;
    this.host.hScrollSpacer.style.width = `${Math.max(0, width + viewportDifference)}px`;
    if (right > this.host.scroll.scrollLeft + this.host.scroll.clientWidth - 20) {
      this.host.setHorizontalScroll(right - this.host.scroll.clientWidth + 20);
    }
  }

  private measureInputText(): number {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return charLen(this.host.input.value) * this.host.fontSize;
    context.font = `${this.host.fontSize}px ${this.host.fontFamily}`;
    return Math.max(...this.host.input.value.split("\n").map((line) => context.measureText(line).width), 0);
  }

  dispose(): void {
    window.clearTimeout(this.blurTimer);
    this.blurTimer = undefined;
  }
}
