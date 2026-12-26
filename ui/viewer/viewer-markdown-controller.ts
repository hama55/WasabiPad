import { openExternalUrl, readArchiveAsset, readDiagramAsset } from "../api";
import { createDiagramAssetReader, isDiagramSvgPath } from "../shared/diagram-asset-reader";
import { composeDiagramPreview } from "../shared/diagram-assets";
import { comparePos } from "../shared/pos";
import { imageMimeType } from "../shared/image-formats";
import {
  INLINE_PREVIEW_MESSAGES,
  type HostToViewerMessage,
  type PreviewEditCommand,
  type PreviewScrollMode,
  type ViewerToHostMessage,
} from "../shared/inline-preview-protocol";
import { getSetting } from "../settings/settings";
import { isValidMarkdownLineHeight } from "../settings/settings-schema";
import { resolveArchiveAssetEntry, resolveAssetPath } from "../shared/viewer-assets";
import type { ViewerActiveSession, ViewerRenderState, ViewerSessionHost } from "./viewer-controller";
import { createViewerCopyLatexMenuItem } from "./viewer-context-menu";
import { markImageLoadFailure } from "./viewer-image";
import {
  imageUrlFromPathWithCacheBust,
  imageUrlFromText,
  type ArchiveAssetSession,
} from "./viewer-image-source";
import {
  applyMarkdownHeadingUnderlinesMessage,
  applyMarkdownHeadingUnderlinesToRoot,
  handleMarkdownLinkClick,
  markdownPositionFromPoint,
  renderMarkdownOverlay,
  scrollMarkdownFragment,
  scrollMarkdownOverlayCaret,
  type MarkdownOverlayCaretRect,
} from "./viewer-markdown";
import { scheduleMarkdownImageLoads } from "./viewer-markdown-images";
import { MARKDOWN_IMAGE_SOURCE_ATTRIBUTE, renderMarkdownDocument } from "./viewer-markdown-renderer";
import type { ViewerSelectionWithCaret } from "./viewer-selection";

export interface ViewerMarkdownControllerHost extends ViewerSessionHost {
  readonly isInlineViewer: boolean;
  readonly contextMenu: HTMLElement;
  readonly domSignal: AbortSignal;
  readonly archiveAssetSession: ArchiveAssetSession;
  getCurrentState(): ViewerRenderState;
  setCurrentSelection(selection: ViewerSelectionWithCaret | null): void;
  postToParent(message: ViewerToHostMessage): void;
  runOperation(title: string, operation: () => void | Promise<unknown>): void;
  renderCurrentViewer(): Promise<boolean>;
  retainAssetUrl(url: string, generation: number): boolean;
  releaseAssetUrl(url: string): void;
  revokeStaleArchiveAssets(generation: number): void;
  waitForImageLayout(image: HTMLImageElement): Promise<boolean>;
}

export interface ViewerMarkdownController {
  initializeStyles(): void;
  prepareForPayload(
    nextState: ViewerRenderState,
    previousState: ViewerRenderState,
    formatChanged: boolean,
    sourceChanged: boolean,
    nextEditToken?: number,
    nextEditable?: boolean,
  ): { handledIncrementally: boolean };
  render(text: string, state: ViewerRenderState): Promise<boolean>;
  onPublished(state: ViewerRenderState): void;
  onMessage(data: HostToViewerMessage): boolean;
  onClear(): void;
  isInlineEditable(): boolean;
  handleContextMenu(event: MouseEvent, target: Element): boolean;
}

function imageIsNearViewport(image: HTMLImageElement): boolean {
  const rect = image.getBoundingClientRect();
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  const margin = Math.max(viewportHeight, 800);
  return rect.top <= viewportHeight + margin && rect.bottom >= -margin;
}

export function createViewerMarkdownController(host: ViewerMarkdownControllerHost): ViewerMarkdownController {
  let softBreaks = getSetting("markdownSoftBreaks");
  let lineHeight = getSetting("markdownLineHeight");
  let headingUnderlines = getSetting("markdownHeadingUnderlines");
  let mathEnabled = getSetting("markdownMathEnabled");
  let editable = false;
  let editToken: number | undefined;
  let pendingFragment: string | null = null;
  let readyForFragment = false;
  let composing = false;
  let overlayEl: HTMLDivElement | null = null;
  let caretRect: MarkdownOverlayCaretRect | null = null;
  let focused = false;
  let dragging = false;

  const markdownInput = document.createElement("textarea");
  markdownInput.className = "viewer-markdown-input";
  markdownInput.spellcheck = false;
  markdownInput.setAttribute("autocapitalize", "off");
  markdownInput.setAttribute("aria-label", "Markdown編集入力");
  markdownInput.hidden = true;
  host.content.parentElement?.append(markdownInput);

  function isInlineEditable(): boolean {
    const state = host.getCurrentState();
    return host.isInlineViewer && state.format === "markdown" && !state.externalOutputPath && editable;
  }

  function sendCommand(command: PreviewEditCommand) {
    if (!isInlineEditable() || editToken === undefined) return;
    host.postToParent({
      type: INLINE_PREVIEW_MESSAGES.MARKDOWN_COMMAND_MESSAGE,
      token: editToken,
      command,
    });
  }

  function syncImeAnchor() {
    if (!isInlineEditable() || !caretRect) {
      markdownInput.hidden = true;
      markdownInput.classList.remove("ime");
      return;
    }
    markdownInput.hidden = false;
    const x = caretRect.x - host.content.scrollLeft + host.content.offsetLeft;
    const y = caretRect.y - host.content.scrollTop + host.content.offsetTop;
    const maxLeft = Math.max(host.content.offsetLeft, host.content.offsetLeft + host.content.clientWidth - 24);
    const maxTop = Math.max(host.content.offsetTop, host.content.offsetTop + host.content.clientHeight - caretRect.height);
    const clampedX = Math.max(host.content.offsetLeft, Math.min(x, maxLeft));
    const clampedY = Math.max(host.content.offsetTop, Math.min(y, maxTop));
    markdownInput.style.left = `${clampedX}px`;
    markdownInput.style.top = `${clampedY}px`;
    markdownInput.style.height = `${caretRect.height}px`;
    if (composing) {
      const computed = window.getComputedStyle(caretRect.anchorElement);
      markdownInput.style.fontFamily = computed.fontFamily;
      markdownInput.style.fontSize = computed.fontSize;
      markdownInput.style.fontWeight = computed.fontWeight;
      markdownInput.style.lineHeight = computed.lineHeight;
      const availWidth = Math.max(48, host.content.offsetLeft + host.content.clientWidth - clampedX - 8);
      markdownInput.style.width = `${availWidth}px`;
    } else {
      markdownInput.style.width = "4px";
    }
  }

  function updateOverlayOnly(
    article: HTMLElement,
    text: string,
    selection: ViewerSelectionWithCaret | null,
    scrollMode: PreviewScrollMode,
  ) {
    if (!overlayEl || !host.content.contains(overlayEl)) {
      overlayEl = document.createElement("div");
      overlayEl.className = "viewer-markdown-overlay";
      overlayEl.setAttribute("aria-hidden", "true");
      host.content.append(overlayEl);
    }
    caretRect = renderMarkdownOverlay(
      article,
      overlayEl,
      host.content,
      text,
      selection,
      focused || document.activeElement === markdownInput,
    );
    scrollMarkdownOverlayCaret(host.content, caretRect, scrollMode);
    syncImeAnchor();
  }

  function applyLineHeight(value: number) {
    lineHeight = value;
    document.documentElement.style.setProperty("--markdown-line-height", String(value));
  }

  function applyHeadingUnderlines(enabled: boolean) {
    headingUnderlines = applyMarkdownHeadingUnderlinesToRoot(document.documentElement, enabled);
  }

  function hideOverlayAndInput() {
    overlayEl = null;
    caretRect = null;
    dragging = false;
    composing = false;
    markdownInput.hidden = true;
    markdownInput.classList.remove("ime");
  }

  async function loadArchiveImages(
    article: HTMLElement,
    generation: number,
    sourcePath: string | null,
    archivePath: string | null,
    archiveEntry: string | null,
  ) {
    const images = [...article.querySelectorAll<HTMLImageElement>("img")];
    await scheduleMarkdownImageLoads(images, async (image) => {
      let archiveUrl: string | null = null;
      let keepArchiveUrl = false;
      try {
        if (generation !== host.getRenderGeneration()) return;
        const src = image.getAttribute(MARKDOWN_IMAGE_SOURCE_ATTRIBUTE)
          ?? image.getAttribute("src")
          ?? "";
        if ((sourcePath || (archivePath && archiveEntry)) && isDiagramSvgPath(src)) {
          const readImage = createDiagramAssetReader(
            { sourcePath: sourcePath ?? archivePath!, archivePath, archiveEntry },
            { readLocal: readDiagramAsset, readArchive: readArchiveAsset },
          );
          const bytes = await readImage(src);
          const preview = await composeDiagramPreview(new TextDecoder().decode(bytes), (relative) => readImage(relative, src));
          if (!preview) throw new Error("図の編集情報がありません");
          if (generation !== host.getRenderGeneration()) return;
          archiveUrl = imageUrlFromText(preview.svg, "image/svg+xml");
          if (!host.retainAssetUrl(archiveUrl, generation)) { archiveUrl = null; return; }
          image.src = archiveUrl;
          if (preview.missing.length) image.title = "背景画像が見つからないか、読み込めません";
          if (!await host.waitForImageLayout(image)) {
            if (generation === host.getRenderGeneration()) markImageLoadFailure(image);
            return;
          }
          keepArchiveUrl = true;
          return;
        }
        const entry = resolveArchiveAssetEntry(archiveEntry, src);
        if (archivePath && archiveEntry && entry) {
          archiveUrl = await host.archiveAssetSession.imageUrlFromArchive(archivePath, entry, imageMimeType(src));
          if (!host.retainAssetUrl(archiveUrl, generation)) {
            archiveUrl = null;
            return;
          }
          image.src = archiveUrl;
          const ready = await host.waitForImageLayout(image);
          if (!ready) {
            if (generation === host.getRenderGeneration()) markImageLoadFailure(image);
            return;
          }
          keepArchiveUrl = true;
          return;
        }
        const resolved = resolveAssetPath(sourcePath, src);
        if (resolved && generation === host.getRenderGeneration()) {
          image.src = imageUrlFromPathWithCacheBust(resolved, generation);
          if (!await host.waitForImageLayout(image) && generation === host.getRenderGeneration()) {
            markImageLoadFailure(image);
          }
        } else if (src && generation === host.getRenderGeneration()) {
          if (/^(?:https?:|data:|blob:)/i.test(src)) {
            image.src = src;
          } else {
            markImageLoadFailure(image);
          }
        }
      } catch {
        if (generation !== host.getRenderGeneration()) return;
        markImageLoadFailure(image);
      } finally {
        if (archiveUrl && (!keepArchiveUrl || generation !== host.getRenderGeneration())) {
          host.releaseAssetUrl(archiveUrl);
        }
      }
    }, { isPriority: imageIsNearViewport });
  }

  host.content.addEventListener("click", (event) => {
    const state = host.getCurrentState();
    if (state.format !== "markdown" || host.content.classList.contains("viewer-loading")) return;
    handleMarkdownLinkClick(event, {
      content: host.content,
      currentSourcePath: state.sourcePath,
      currentArchivePath: state.archivePath,
      isInlineViewer: host.isInlineViewer,
      onOpenExternal: (href) => {
        host.runOperation("既定のブラウザで開けませんでした", () => openExternalUrl(href));
      },
      onPostInlineLink: (href) => {
        host.postToParent({
          type: INLINE_PREVIEW_MESSAGES.MARKDOWN_LINK_MESSAGE,
          href,
          newTab: true,
        });
      },
    });
  }, { signal: host.domSignal });

  host.content.addEventListener("scroll", () => {
    if (host.getCurrentState().format === "markdown") syncImeAnchor();
  }, { signal: host.domSignal });

  host.content.addEventListener("click", (event) => {
    if (!isInlineEditable() || !(event.target instanceof Element)) return;
    const checkbox = event.target.closest<HTMLInputElement>("input.viewer-markdown-task");
    if (!checkbox) return;
    const line = Number(checkbox.dataset.taskLine);
    const col = Number(checkbox.dataset.taskCol);
    if (!Number.isInteger(line) || !Number.isInteger(col)) return;
    event.preventDefault();
    sendCommand({ kind: "toggleTask", line, col, checked: checkbox.checked });
  }, { signal: host.domSignal });

  host.content.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || !isInlineEditable()) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input.viewer-markdown-task")) return;
    if (target?.closest("a") && (event.ctrlKey || event.metaKey)) return;
    const article = host.content.querySelector<HTMLElement>("article");
    if (!article) return;
    const rect = host.content.getBoundingClientRect();
    if (event.clientX >= rect.left + host.content.clientWidth || event.clientY >= rect.top + host.content.clientHeight) return;
    event.preventDefault();
    focused = true;
    markdownInput.hidden = false;
    markdownInput.focus({ preventScroll: true });
    const state = host.getCurrentState();
    const startPos = markdownPositionFromPoint(article, state.text, event.clientX, event.clientY);
    if (!startPos) return;
    const anchorPos = event.shiftKey && state.selection
      ? (state.selection.caret && comparePos(state.selection.caret, state.selection.start) === 0
        ? state.selection.end
        : state.selection.start)
      : startPos;
    const applyDragPos = (pos: { line: number; col: number }) => {
      const [s, e] = comparePos(anchorPos, pos) <= 0 ? [anchorPos, pos] : [pos, anchorPos];
      const nextSel: ViewerSelectionWithCaret = comparePos(s, e) === 0
        ? { start: s, end: e }
        : { start: s, end: e, caret: pos };
      host.setCurrentSelection(nextSel);
      updateOverlayOnly(article, host.getCurrentState().text, nextSel, "none");
      host.postToParent({
        type: INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE,
        selection: nextSel,
      });
    };
    applyDragPos(startPos);
    dragging = true;
    let dragRafId: number | null = null;
    let pendingMove: { clientX: number; clientY: number } | null = null;
    const flushMove = () => {
      dragRafId = null;
      if (!dragging || !pendingMove) return;
      const { clientX, clientY } = pendingMove;
      pendingMove = null;
      const pos = markdownPositionFromPoint(article, host.getCurrentState().text, clientX, clientY);
      if (pos) applyDragPos(pos);
    };
    const onMove = (moveEvent: MouseEvent) => {
      if (!dragging) return;
      pendingMove = { clientX: moveEvent.clientX, clientY: moveEvent.clientY };
      if (dragRafId === null) {
        dragRafId = window.requestAnimationFrame(flushMove);
      }
    };
    const onUp = () => {
      dragging = false;
      pendingMove = null;
      if (dragRafId !== null) {
        window.cancelAnimationFrame(dragRafId);
        dragRafId = null;
      }
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
  }, { signal: host.domSignal });

  markdownInput.addEventListener("focus", () => {
    focused = true;
    const article = host.content.querySelector<HTMLElement>("article");
    const state = host.getCurrentState();
    if (article && state.format === "markdown") {
      updateOverlayOnly(article, state.text, state.selection, "none");
    }
  }, { signal: host.domSignal });

  markdownInput.addEventListener("blur", () => {
    focused = false;
    composing = false;
    markdownInput.classList.remove("ime");
    markdownInput.value = "";
    const article = host.content.querySelector<HTMLElement>("article");
    const state = host.getCurrentState();
    if (article && state.format === "markdown") {
      updateOverlayOnly(article, state.text, state.selection, "none");
    }
  }, { signal: host.domSignal });

  markdownInput.addEventListener("compositionstart", () => {
    if (!isInlineEditable()) return;
    composing = true;
    markdownInput.classList.add("ime");
    syncImeAnchor();
  }, { signal: host.domSignal });

  markdownInput.addEventListener("compositionend", (event) => {
    composing = false;
    markdownInput.classList.remove("ime");
    const text = markdownInput.value || event.data || "";
    markdownInput.value = "";
    syncImeAnchor();
    if (text) sendCommand({ kind: "insertText", text });
  }, { signal: host.domSignal });

  markdownInput.addEventListener("input", (event) => {
    if (!isInlineEditable()) {
      markdownInput.value = "";
      return;
    }
    if (composing || (event as InputEvent).isComposing) {
      syncImeAnchor();
      return;
    }
    const text = markdownInput.value;
    markdownInput.value = "";
    if (text) sendCommand({ kind: "insertText", text });
  }, { signal: host.domSignal });

  markdownInput.addEventListener("paste", (event) => {
    if (!isInlineEditable()) return;
    event.preventDefault();
    const clipboard = event.clipboardData;
    const text = clipboard?.getData("text/plain") ?? "";
    if (text) {
      sendCommand({ kind: "pasteText", text });
      return;
    }
    const imageItem = clipboard?.items
      ? [...clipboard.items].find((item) => item.type.startsWith("image/"))
      : undefined;
    const file = imageItem?.getAsFile();
    if (file) {
      const capturedToken = editToken;
      const capturedSourcePath = host.getCurrentState().sourcePath;
      if (capturedToken === undefined) return;
      void file.arrayBuffer().then((buffer) => {
        if (
          host.domSignal.aborted
          || editToken !== capturedToken
          || host.getCurrentState().sourcePath !== capturedSourcePath
        ) {
          return;
        }
        sendCommand({
          kind: "pasteImage",
          bytes: Array.from(new Uint8Array(buffer)),
          mimeType: file.type || "image/png",
        });
      }).catch((error) => {
        if (
          !host.domSignal.aborted
          && editToken === capturedToken
          && host.getCurrentState().sourcePath === capturedSourcePath
        ) {
          console.error("貼り付け画像の読み込みに失敗しました", error);
        }
      });
      return;
    }
    sendCommand({ kind: "pasteFromClipboard" });
  }, { signal: host.domSignal });

  markdownInput.addEventListener("keydown", (event) => {
    if (!isInlineEditable() || composing || event.isComposing) return;
    const ctrl = event.ctrlKey || event.metaKey;
    const shift = event.shiftKey;
    if (ctrl && !event.altKey) {
      switch (event.key.toLowerCase()) {
        case "s":
          event.preventDefault();
          if (editToken !== undefined) {
            host.postToParent({
              type: INLINE_PREVIEW_MESSAGES.MARKDOWN_SAVE_MESSAGE,
              token: editToken,
              saveAs: shift,
            });
          }
          return;
        case "z": event.preventDefault(); sendCommand({ kind: shift ? "redo" : "undo" }); return;
        case "y": event.preventDefault(); sendCommand({ kind: "redo" }); return;
        case "a": event.preventDefault(); sendCommand({ kind: "selectAll" }); return;
        case "c": event.preventDefault(); sendCommand({ kind: "copy" }); return;
        case "x": event.preventDefault(); sendCommand({ kind: "cut" }); return;
        case "v": return;
        case "arrowleft": event.preventDefault(); sendCommand({ kind: "move", direction: "left", extend: shift, word: true }); return;
        case "arrowright": event.preventDefault(); sendCommand({ kind: "move", direction: "right", extend: shift, word: true }); return;
        case "home": event.preventDefault(); sendCommand({ kind: "move", direction: "docStart", extend: shift }); return;
        case "end": event.preventDefault(); sendCommand({ kind: "move", direction: "docEnd", extend: shift }); return;
      }
      return;
    }
    if (event.altKey) return;
    switch (event.key) {
      case "ArrowLeft": event.preventDefault(); sendCommand({ kind: "move", direction: "left", extend: shift }); break;
      case "ArrowRight": event.preventDefault(); sendCommand({ kind: "move", direction: "right", extend: shift }); break;
      case "ArrowUp": event.preventDefault(); sendCommand({ kind: "move", direction: "up", extend: shift }); break;
      case "ArrowDown": event.preventDefault(); sendCommand({ kind: "move", direction: "down", extend: shift }); break;
      case "Home": event.preventDefault(); sendCommand({ kind: "move", direction: "lineStart", extend: shift }); break;
      case "End": event.preventDefault(); sendCommand({ kind: "move", direction: "lineEnd", extend: shift }); break;
      case "PageUp": event.preventDefault(); sendCommand({ kind: "move", direction: "pageUp", extend: shift }); break;
      case "PageDown": event.preventDefault(); sendCommand({ kind: "move", direction: "pageDown", extend: shift }); break;
      case "Backspace": event.preventDefault(); sendCommand({ kind: "backspace" }); break;
      case "Delete": event.preventDefault(); sendCommand({ kind: "delete" }); break;
      case "Enter": event.preventDefault(); sendCommand({ kind: "enter" }); break;
      case "Tab": event.preventDefault(); sendCommand({ kind: "tab", shift }); break;
    }
  }, { signal: host.domSignal });

  function handleContextMenu(event: MouseEvent, target: Element): boolean {
    const state = host.getCurrentState();
    if (state.format !== "markdown" || state.externalOutputPath) return false;
    const mathEl = target.closest<HTMLElement>("[data-math-latex]");
    const latex = mathEl?.getAttribute("data-math-latex");
    if (!latex) return false;
    event.preventDefault();
    if (host.isInlineViewer) {
      host.postToParent({
        type: INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE,
        latex,
        x: event.clientX,
        y: event.clientY,
      });
    } else {
      host.contextMenu.replaceChildren();
      const copyBtn = createViewerCopyLatexMenuItem(() => {
        host.contextMenu.hidden = true;
        void navigator.clipboard?.writeText(latex);
      });
      host.contextMenu.appendChild(copyBtn);
      host.contextMenu.hidden = false;
      host.contextMenu.style.left = "0";
      host.contextMenu.style.top = "0";
      const rect = host.contextMenu.getBoundingClientRect();
      host.contextMenu.style.left = `${Math.min(event.clientX, window.innerWidth - rect.width - 4)}px`;
      host.contextMenu.style.top = `${Math.min(event.clientY, window.innerHeight - rect.height - 4)}px`;
    }
    return true;
  }

  const session: ViewerActiveSession = {
    id: "markdown",
    suppressDomSelectionSync: () => isInlineEditable(),
    handleContextMenu,
    dispose: () => {
      hideOverlayAndInput();
      readyForFragment = false;
      pendingFragment = null;
    },
  };

  return {
    initializeStyles() {
      applyLineHeight(lineHeight);
      applyHeadingUnderlines(headingUnderlines);
    },
    prepareForPayload(nextState, previousState, formatChanged, sourceChanged, nextEditToken, nextEditable) {
      const prevEditable = editable;
      if (nextEditToken !== undefined) editToken = nextEditToken;
      if (nextEditable !== undefined) editable = nextEditable;
      if (nextState.format !== "markdown" || nextState.externalOutputPath) {
        hideOverlayAndInput();
      }
      const existingArticle = !formatChanged && !sourceChanged
        && nextState.format === "markdown"
        && !nextState.externalOutputPath
        && nextState.text === previousState.text
        && prevEditable === editable
        ? host.content.querySelector<HTMLElement>("article")
        : null;
      if (existingArticle) {
        updateOverlayOnly(existingArticle, nextState.text, nextState.selection, nextState.scrollMode ?? "nearest");
        return { handledIncrementally: true };
      }
      return { handledIncrementally: false };
    },
    async render(text: string, state: ViewerRenderState): Promise<boolean> {
      const generation = host.beginRender();
      const previousReadyForFragment = readyForFragment;
      const previousPendingFragment = pendingFragment;
      let committed = false;
      try {
        const sourcePath = state.sourcePath;
        const archivePath = state.archivePath;
        const archiveEntry = state.archiveEntry;
        const selection = state.selection;
        readyForFragment = false;
        const initialFragment = pendingFragment;
        pendingFragment = null;
        const prevScrollTop = host.content.scrollTop;
        const prevScrollLeft = host.content.scrollLeft;
        const { article } = renderMarkdownDocument(text, selection, {
          sourcePath,
          archivePath,
          breaks: softBreaks,
          isInlineViewer: host.isInlineViewer,
          inlineEditable: host.isInlineViewer && editable,
          mathEnabled,
        });
        if (generation !== host.getRenderGeneration()) {
          article.remove();
          return false;
        }
        article.classList.remove("viewer-pending");
        const overlay = document.createElement("div");
        overlay.className = "viewer-markdown-overlay";
        overlay.setAttribute("aria-hidden", "true");
        overlayEl = overlay;
        host.content.replaceChildren(article, overlay);
        host.content.scrollTop = prevScrollTop;
        host.content.scrollLeft = prevScrollLeft;
        host.sessions.commit(session);
        host.revokeStaleArchiveAssets(generation);
        host.summary.classList.remove("warning");
        host.summary.title = "";
        host.summary.textContent = `${text.length.toLocaleString()}文字`;
        caretRect = renderMarkdownOverlay(
          article,
          overlay,
          host.content,
          text,
          selection,
          focused || document.activeElement === markdownInput,
        );
        scrollMarkdownOverlayCaret(host.content, caretRect, state.scrollMode ?? "nearest");
        syncImeAnchor();
        const fragment = pendingFragment ?? initialFragment;
        if (fragment !== null) {
          scrollMarkdownFragment(article, fragment);
          pendingFragment = null;
        }
        readyForFragment = true;
        committed = true;
        void loadArchiveImages(article, generation, sourcePath, archivePath, archiveEntry)
          .catch((error) => {
            if (generation === host.getRenderGeneration()) {
              console.error("Markdown画像の読み込みに失敗しました", error);
            }
          });
        return true;
      } finally {
        if (!committed && generation === host.getRenderGeneration()) {
          readyForFragment = previousReadyForFragment;
          pendingFragment = previousPendingFragment;
        }
        host.finishRender(generation);
      }
    },
    onPublished(state: ViewerRenderState) {
      readyForFragment = state.format === "markdown" ? readyForFragment : false;
      if (state.format !== "markdown") pendingFragment = null;
    },
    onMessage(data: HostToViewerMessage): boolean {
      const state = host.getCurrentState();
      if (data.type === INLINE_PREVIEW_MESSAGES.MARKDOWN_FRAGMENT_MESSAGE) {
        const fragment = data.fragment;
        pendingFragment = fragment;
        if (!host.content.classList.contains("viewer-loading")
          && state.format === "markdown" && readyForFragment) {
          const article = host.content.querySelector<HTMLElement>("article");
          if (article) {
            scrollMarkdownFragment(article, fragment);
            pendingFragment = null;
          }
        }
        return true;
      }
      if (data.type === INLINE_PREVIEW_MESSAGES.SETTINGS_MESSAGE) {
        const patch = data.settings;
        let needsRerender = false;
        if (patch.markdownSoftBreaks !== undefined && softBreaks !== patch.markdownSoftBreaks) {
          softBreaks = patch.markdownSoftBreaks;
          if (state.format === "markdown") needsRerender = true;
        }
        if (patch.markdownLineHeight !== undefined
          && isValidMarkdownLineHeight(patch.markdownLineHeight)
          && lineHeight !== patch.markdownLineHeight) {
          applyLineHeight(patch.markdownLineHeight);
        }
        if (patch.markdownHeadingUnderlines !== undefined) {
          headingUnderlines = applyMarkdownHeadingUnderlinesMessage(
            document.documentElement,
            headingUnderlines,
            data,
          );
        }
        const nextMath = patch.markdownMathEnabled ?? mathEnabled;
        if (mathEnabled !== nextMath) {
          mathEnabled = nextMath;
          if (state.format === "markdown" && !state.externalOutputPath) needsRerender = true;
        }
        if (needsRerender) {
          host.runOperation("ビューを更新できませんでした", host.renderCurrentViewer);
        }
        return false;
      }
      if (data.type === INLINE_PREVIEW_MESSAGES.MARKDOWN_EDIT_STATE_MESSAGE) {
        const nextEditable = data.editable;
        if (editable !== nextEditable) {
          editable = nextEditable;
          if (state.format === "markdown" && !state.externalOutputPath) {
            host.runOperation("ビューを更新できませんでした", host.renderCurrentViewer);
          } else {
            syncImeAnchor();
          }
        }
        return true;
      }
      return false;
    },
    onClear() {
      session.dispose();
      editToken = undefined;
      editable = false;
    },
    isInlineEditable,
    handleContextMenu,
  };
}
