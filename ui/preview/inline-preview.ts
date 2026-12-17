import { EXTERNAL_SOURCE_NAVIGATION_RESULT, isExternalSourceNavigationRequest, type ExternalSourceNavigator } from "./external-source-navigation";
import { EXTERNAL_PREFERENCE_READY, EXTERNAL_PREFERENCE_RESULT, isExternalPreferenceRequest } from "./external-preview-preferences";
import { setInlinePreviewFocus } from "../api";
import type { TextDiffResult, ViewerFormat, ViewerPayload, ViewerSelection } from "../api";
import { runAsyncBoundary } from "../shared/async-boundary";
import { isViewerFormat, type EnabledStandardPreviews } from "../viewer/viewer-formats";
import { isViewerSelection } from "../viewer/viewer-payload";
import { isMemoryExternalOutputPath } from "../viewer/viewer-external-output";
import { INLINE_PREVIEW_MESSAGES, isPreviewEditCommand, type PreviewEditCommand, type PreviewScrollMode } from "./inline-preview-protocol";
import type { ExternalPreviewHeaderSourceKind, PreviewStatus } from "./inline-preview-protocol";
import type { ViewerSelectionWithCaret } from "../viewer/viewer-selection";
import { DEFAULT_CSV_DELIMITER } from "../viewer/viewer-delimiter";

const {
  READY_MESSAGE,
  PAYLOAD_MESSAGE,
  DISPLAY_COMMITTED_MESSAGE,
  DISPLAY_FAILED_MESSAGE,
  CLEAR_MESSAGE,
  CLEARED_MESSAGE,
  FORMAT_CHANGE_MESSAGE,
  DELIMITER_MESSAGE,
  FONT_MESSAGE,
  FONT_SIZE_MESSAGE,
  MARKDOWN_SOFT_BREAKS_MESSAGE,
  MARKDOWN_LINE_HEIGHT_MESSAGE,
  MARKDOWN_HEADING_UNDERLINES_MESSAGE,
  STANDARD_PREVIEWS_MESSAGE,
  PREVIEW_CACHE_DIRECTORY_MESSAGE,
  FONT_CHANGE_MESSAGE,
  FULLSCREEN_CHANGE_MESSAGE,
  FULLSCREEN_STATE_MESSAGE,
  MARKDOWN_FRAGMENT_MESSAGE,
} = INLINE_PREVIEW_MESSAGES;

export const DEFAULT_VIEWER_ACK_TIMEOUT_MS = 5000;

interface PendingExternalOpen {
  renderId: string;
  label: string;
  payload: ViewerPayload;
  isCurrentRequest: () => boolean;
  resolve: (label: string | null) => void;
  cancelled?: boolean;
  rollbackRenderId?: string;
  rollbackTimer?: number;
  resolveCancellation?: () => void;
  rejectCancellation?: (error: Error) => void;
  cancellation?: Promise<void>;
}

export interface InlinePreviewPorts {
  ackTimeoutMs?: number;
  onAvailabilityChange?: (available: boolean, label: string) => void;
  onFormatChange?: (format: ViewerFormat) => void;
  onHtmlModeChange?: (dynamic: boolean) => void;
  onDelimiterChange?: (delimiter: string) => void;
  canEditCsv?: () => boolean;
  onCsvEdit?: (row: string, line: number, start: number, end: number, text: string) => Promise<void>;
  onCsvSave?: () => void | Promise<void>;
  canEditMarkdown?: () => boolean;
  onMarkdownCommand?: (command: PreviewEditCommand) => void | Promise<void>;
  onMarkdownSave?: (saveAs: boolean) => void | Promise<void>;
  onFontFamilyChange?: (family: string) => void;
  onFullscreenChange?: () => void | Promise<void>;
  onClose?: (returnFocus: boolean) => void | Promise<void>;
  onRefresh?: () => void | Promise<void>;
  onRevealExternalOutput?: () => void | Promise<void>;
  onSaveExternalPreview?: () => void | Promise<void>;
  onGitOpenFile?: (path: string, commit: string, file: string) => void | Promise<void>;
  onSelectionChange?: (selection: ViewerSelectionWithCaret) => void | Promise<void>;
  onMarkdownLink?: (href: string, newTab: boolean) => void | Promise<void>;
  onMathContextMenu?: (latex: string, clientX: number, clientY: number) => void;
  onExternalOutputReleased?: (path: string) => void | Promise<void>;
  onExternalPreference?: (key: string, value: boolean | undefined, isCurrent: () => boolean) => Promise<boolean | null>;
  onFocusChange?: (focused: boolean) => void;
  onError?: (error: unknown) => void | Promise<void>;
}

export class InlinePreview {
  private readonly frame: HTMLIFrameElement;
  private dynamicHtml = false;
  private payload: ViewerPayload | null = null;
  private label = "";
  private nextLabel = 0;
  private nextRenderId = 0;
  private ready = false;
  private activeRenderId: string | null = null;
  private pendingResendRenderIds = new Map<string, number>();
  private lastCommittedRender = 0;
  private sourceNavigationGeneration = 0;
  private externalSourceNavigators = new Map<string, ExternalSourceNavigator>();
  private previewStatus: PreviewStatus | null = null;
  private pendingCloseFocus = false;
  private pendingExternalOpen: PendingExternalOpen | null = null;
  private pendingClearAcks = new Map<string, () => void>();
  private clearing: Promise<void> | null = null;
  private sourcePath: string | null = null;
  private effectiveExtension: string | null = null;
  private archivePath: string | null = null;
  private archiveEntry: string | null = null;
  private externalOutputPath: string | null = null;
  private outputFolderAvailable = false;
  private externalSourceKind: ExternalPreviewHeaderSourceKind | null = null;
  private externalSaving = false;
  private delimiter = DEFAULT_CSV_DELIMITER;
  private pendingCsvEdit: Promise<void> | null = null;
  private editedCsvPayload: ViewerPayload | null = null;
  private csvEditToken = 0;
  private csvTokenPayload: ViewerPayload | null = null;
  private markdownEditToken = 0;
  private pendingScrollMode: PreviewScrollMode | undefined = undefined;
  private fontFamily: string | null = null;
  private fontSize: number | null = null;
  private markdownSoftBreaks = true;
  private markdownLineHeight: number | null = null;
  private markdownHeadingUnderlines: boolean | null = null;
  private markdownMathEnabled = true;
  private markdownMathAiCopyRecoveryEnabled = true;
  private enabledStandardPreviews: EnabledStandardPreviews | null = null;
  private previewCacheDirectory: string | null | undefined = undefined;
  private readonly ackTimeoutMs: number;
  private fullscreen = false;
  private visible = true;
  private pendingMarkdownFragment: string | null = null;
  private pendingDiffTargetPath: string | null = null;
  private pendingDiffDocError: TextDiffResult | null = null;
  private previewFocused = false;

  constructor(
    private host: HTMLElement,
    private ports: InlinePreviewPorts = {},
  ) {
    this.ackTimeoutMs =
      ports.ackTimeoutMs !== undefined && Number.isFinite(ports.ackTimeoutMs) && ports.ackTimeoutMs >= 0
        ? ports.ackTimeoutMs
        : DEFAULT_VIEWER_ACK_TIMEOUT_MS;
    this.frame = host.querySelector<HTMLIFrameElement>("iframe") ?? document.createElement("iframe");
    if (!this.frame.parentElement) host.appendChild(this.frame);
    this.frame.title = "プレビュー";
    this.frame.src = new URL("/viewer.html?inline=1", window.location.href).toString();
    this.frame.addEventListener("pointerdown", () => this.setPreviewFocused(true));
    this.frame.addEventListener("focus", () => this.setPreviewFocused(true));
    this.frame.addEventListener("blur", () => this.setPreviewFocused(false));
    window.addEventListener("message", (event) => {
      if (event.source !== this.frame.contentWindow || event.origin !== window.location.origin) return;
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.GIT_OPEN_FILE_MESSAGE) {
        const data = event.data;
        if (this.payload?.format !== "git" || data.path !== this.payload.source_path || typeof data.file !== "string"
          || !data.file || /[\\:\0]/.test(data.file) || data.file.startsWith("/") || data.file.split("/").some((part: string) => part === ".." || part === "." || part === ".git")
          || typeof data.commit !== "string" || !(data.commit === "worktree" || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(data.commit))) return;
        let token: unknown;
        try { token = JSON.parse(this.payload.text).token; } catch { return; }
        if (typeof token !== "string" || data.token !== token) return;
        this.notifyPort(() => this.ports.onGitOpenFile?.(data.path, data.commit, data.file));
        return;
      }
      if (isExternalPreferenceRequest(event.data)) {
        const data = event.data;
        const renderId = (data as { render_id?: unknown }).render_id;
        const path = this.payload?.external_output_path;
        const current = () => typeof renderId === "string" && renderId === this.activeRenderId
          && !!path && this.payload?.external_output_path === path && !this.pendingExternalOpen && !this.clearing;
        if (!current()) return;
        this.notifyPort(async () => {
          let value: boolean | null = null;
          let reason: string | null = null;
          try {
            if (!this.ports.onExternalPreference) throw new Error("Preference persistence unavailable");
            value = await this.ports.onExternalPreference(data.key, data.value, current);
          } catch {
            reason = "外部プレビューの表示設定を保存できませんでした。";
          }
          if (!current()) return;
          this.frame.contentWindow?.postMessage({ type: EXTERNAL_PREFERENCE_RESULT,
            render_id: renderId, request_id: data.request_id, key: data.key, value, reason }, window.location.origin);
        });
        return;
      }
      if (isExternalSourceNavigationRequest(event.data)) {
        const renderId = (event.data as { render_id?: unknown }).render_id;
        if (typeof renderId !== "string") return;
        const data = event.data;
        const path = this.payload?.external_output_path;
        if (renderId !== this.activeRenderId || !path || this.pendingExternalOpen || this.clearing) return;
        const generation = ++this.sourceNavigationGeneration;
        const current = () => generation === this.sourceNavigationGeneration && !!path && this.payload?.external_output_path === path
          && renderId === this.activeRenderId && !this.pendingExternalOpen && !this.clearing;
        if (!current()) return;
        const navigate = path ? this.externalSourceNavigators.get(path) : undefined;
        this.notifyPort(async () => {
          const reason = navigate ? await navigate(data, current) : "元ソースの位置を特定できません。";
          if (!current()) return;
          this.frame.contentWindow?.postMessage({ type: EXTERNAL_SOURCE_NAVIGATION_RESULT,
            render_id: renderId, request_id: data.request_id, reason }, window.location.origin);
        });
        return;
      }
      if (event.data?.type === READY_MESSAGE) {
        this.ready = true;
        if (this.pendingExternalOpen && !this.pendingExternalOpen.cancelled) this.sendPendingExternalOpen();
        else this.send();
        this.sendPreviewStatus();
        this.sendOutputFolderState();
        this.sendExternalSaveState();
        if (this.pendingCloseFocus) this.focusCloseButton();
        return;
      }
      if (event.data?.type === DISPLAY_COMMITTED_MESSAGE || event.data?.type === DISPLAY_FAILED_MESSAGE) {
        if (typeof event.data.render_id !== "string") return;
        this.handleExternalRenderResult(
          event.data.render_id,
          event.data.type === DISPLAY_COMMITTED_MESSAGE,
        );
        if (event.data.type === DISPLAY_COMMITTED_MESSAGE && this.activeRenderId === event.data.render_id
          && this.payload?.external_output_path && !this.pendingExternalOpen && !this.clearing) {
          this.frame.contentWindow?.postMessage({ type: EXTERNAL_PREFERENCE_READY,
            render_id: this.activeRenderId }, window.location.origin);
        }
        return;
      }
      if (event.data?.type === CLEARED_MESSAGE) {
        if (typeof event.data.render_id !== "string") return;
        if (this.pendingExternalOpen?.rollbackRenderId === event.data.render_id) {
          this.handleExternalRenderResult(event.data.render_id, true);
          return;
        }
        this.pendingClearAcks.get(event.data.render_id)?.();
        this.pendingClearAcks.delete(event.data.render_id);
        return;
      }
      if (event.data?.type === FORMAT_CHANGE_MESSAGE) {
        if (isViewerFormat(event.data.format)) {
          this.notifyPort(() => this.ports.onFormatChange?.(event.data.format));
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE) {
        if (typeof event.data.delimiter === "string") {
          this.notifyPort(() => this.ports.onDelimiterChange?.(event.data.delimiter));
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE) {
        const { token, row, line, start, end, text } = event.data;
        const payload = this.payload;
        if (!this.clearing && !this.pendingCsvEdit && payload?.format === "csv" && !payload.external_output_path
          && payload === this.csvTokenPayload && token === this.csvEditToken
          && this.editedCsvPayload !== payload && this.ports.onCsvEdit
          && this.ports.canEditCsv?.()
          && typeof row === "string" && typeof text === "string"
          && [line, start, end].every((value) => Number.isSafeInteger(value) && value >= 0)
          && start <= end && end <= row.length) {
          const edit = this.ports.onCsvEdit(row, line, start, end, text).then(() => {
            this.editedCsvPayload = payload;
          }).finally(() => {
            this.pendingCsvEdit = null;
          });
          this.pendingCsvEdit = edit;
          this.notifyPort(() => edit);
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.CSV_SAVE_MESSAGE) {
        if (!this.clearing && this.payload?.format === "csv" && this.payload === this.csvTokenPayload
          && event.data.token === this.csvEditToken
          && !this.payload.external_output_path && this.ports.canEditCsv?.()) {
          this.notifyPort(() => this.ports.onCsvSave?.());
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.MARKDOWN_COMMAND_MESSAGE) {
        if (!this.clearing && this.payload?.format === "markdown" && !this.payload.external_output_path
          && event.data.token === this.markdownEditToken
          && this.ports.onMarkdownCommand
          && this.ports.canEditMarkdown?.()
          && isPreviewEditCommand(event.data.command)) {
          this.notifyPort(() => this.ports.onMarkdownCommand?.(event.data.command));
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.MARKDOWN_SAVE_MESSAGE) {
        if (!this.clearing && this.payload?.format === "markdown" && !this.payload.external_output_path
          && event.data.token === this.markdownEditToken
          && typeof event.data.saveAs === "boolean"
          && this.ports.canEditMarkdown?.()) {
          this.notifyPort(() => this.ports.onMarkdownSave?.(event.data.saveAs));
        }
        return;
      }
      if (event.data?.type === FONT_CHANGE_MESSAGE) {
        if (typeof event.data.family === "string" && event.data.family.trim()) {
          this.notifyPort(() => this.ports.onFontFamilyChange?.(event.data.family));
        }
        return;
      }
      if (event.data?.type === FULLSCREEN_CHANGE_MESSAGE) {
        this.notifyPort(() => this.ports.onFullscreenChange?.());
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.CLOSE_MESSAGE) {
        if (typeof event.data.return_focus === "boolean") {
          this.notifyPort(() => this.ports.onClose?.(event.data.return_focus));
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE) {
        this.notifyPort(() => this.ports.onRefresh?.());
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.HTML_MODE_CHANGE_MESSAGE) {
        if (!this.clearing && this.payload?.format === "html" && !this.payload.external_output_path
          && typeof event.data.dynamic === "boolean") {
          this.dynamicHtml = event.data.dynamic;
          this.ports.onHtmlModeChange?.(this.dynamicHtml);
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.REVEAL_OUTPUT_MESSAGE) {
        if (this.outputFolderAvailable && !this.clearing && this.previewStatus?.kind !== "standard") {
          this.notifyPort(() => this.ports.onRevealExternalOutput?.());
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.SAVE_EXTERNAL_PREVIEW_MESSAGE) {
        if (!this.clearing
          && this.externalSourceKind === "temporary"
          && !this.externalSaving
          && !this.previewStatus?.busy
          && !this.previewStatus?.error
          && this.previewStatus?.kind !== "standard") {
          this.notifyPort(() => this.ports.onSaveExternalPreview?.());
        }
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE) {
        if (!isViewerSelection(event.data.selection)) return;
        this.notifyPort(() => this.ports.onSelectionChange?.(event.data.selection));
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.MARKDOWN_LINK_MESSAGE) {
        if (typeof event.data.href !== "string" || typeof event.data.newTab !== "boolean") return;
        this.notifyPort(() => this.ports.onMarkdownLink?.(event.data.href, event.data.newTab));
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE) {
        if (
          typeof event.data.latex !== "string"
          || event.data.latex.length === 0
          || typeof event.data.x !== "number"
          || typeof event.data.y !== "number"
          || !Number.isFinite(event.data.x)
          || !Number.isFinite(event.data.y)
        ) {
          return;
        }
        const rect = this.frame.getBoundingClientRect();
        this.notifyPort(() => this.ports.onMathContextMenu?.(
          event.data.latex,
          rect.left + event.data.x,
          rect.top + event.data.y,
        ));
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.FOCUS_MESSAGE) {
        this.setPreviewFocused(true);
        return;
      }
      if (event.data?.type === INLINE_PREVIEW_MESSAGES.BLUR_MESSAGE) {
        this.setPreviewFocused(false);
        return;
      }
    });
  }

  setExternalSourceNavigator(path: string, navigate: ExternalSourceNavigator) {
    for (const previous of this.externalSourceNavigators.keys()) {
      if (previous !== this.payload?.external_output_path) this.externalSourceNavigators.delete(previous);
    }
    this.externalSourceNavigators.set(path, navigate);
  }

  setHtmlMode(dynamic: boolean) {
    this.dynamicHtml = dynamic;
  }

  setSourcePath(
    path: string | null,
    archivePath: string | null = null,
    archiveEntry: string | null = null,
    effectiveExtension: string | null = null,
  ) {
    this.sourcePath = path;
    this.archivePath = archivePath;
    this.archiveEntry = archiveEntry;
    this.effectiveExtension = effectiveExtension;
  }

  setPreviewStatus(status: PreviewStatus | null) {
    this.previewStatus = status;
    if (status && !this.label) {
      this.label = `inline-preview-${++this.nextLabel}`;
      this.host.hidden = false;
      this.notifyPort(() => this.ports.onAvailabilityChange?.(true, this.label));
    }
    this.sendPreviewStatus();
  }

  private sendPreviewStatus() {
    if (!this.ready) return;
    this.frame.contentWindow?.postMessage({
      type: INLINE_PREVIEW_MESSAGES.PREVIEW_STATUS_MESSAGE,
      status: this.previewStatus,
    }, window.location.origin);
  }

  focusCloseButton() {
    this.pendingCloseFocus = !this.ready;
    if (this.ready) this.frame.contentWindow?.postMessage({ type: INLINE_PREVIEW_MESSAGES.FOCUS_CLOSE_MESSAGE }, window.location.origin);
  }

  triggerFind() {
    if (this.ready) this.frame.contentWindow?.postMessage({ type: INLINE_PREVIEW_MESSAGES.FIND_MESSAGE }, window.location.origin);
  }

  setExternalOutputPath(path: string | null) {
    this.externalOutputPath = path;
    this.outputFolderAvailable = path !== null && !isMemoryExternalOutputPath(path);
    this.sendOutputFolderState();
    if (path !== null || !this.payload || this.payload.external_output_path === null) return;
    this.payload = { ...this.payload, external_output_path: null };
    this.send();
  }

  private sendOutputFolderState() {
    if (!this.ready) return;
    this.frame.contentWindow?.postMessage({
      type: INLINE_PREVIEW_MESSAGES.OUTPUT_FOLDER_STATE_MESSAGE,
      available: this.outputFolderAvailable,
    }, window.location.origin);
  }

  setExternalSaveState(sourceKind: ExternalPreviewHeaderSourceKind | null, saving = false) {
    this.externalSourceKind = sourceKind;
    this.externalSaving = saving;
    this.sendExternalSaveState();
  }

  promoteSavedExternalOutputPath(oldTempPath: string, savedPath: string) {
    this.externalOutputPath = savedPath;
    if (this.payload?.external_output_path === oldTempPath) {
      this.payload = { ...this.payload, external_output_path: savedPath };
    }
    const navigator = this.externalSourceNavigators.get(oldTempPath);
    if (navigator) {
      this.externalSourceNavigators.delete(oldTempPath);
      this.externalSourceNavigators.set(savedPath, navigator);
    }
    this.setExternalSaveState("saved", false);
  }

  private sendExternalSaveState() {
    if (!this.ready) return;
    this.frame.contentWindow?.postMessage({
      type: INLINE_PREVIEW_MESSAGES.EXTERNAL_SAVE_STATE_MESSAGE,
      sourceKind: this.externalSourceKind,
      saving: this.externalSaving,
    }, window.location.origin);
  }

  setPendingExternalOutputPath(path: string | null) {
    this.externalOutputPath = path;
  }

  mayReferenceExternalOutputPath(path: string) {
    return this.payload?.external_output_path === path
      || this.pendingExternalOpen?.payload.external_output_path === path;
  }

  setDelimiter(delimiter: string) {
    this.delimiter = delimiter;
    this.send();
  }

  openDelimiter() {
    if (this.ready) this.frame.contentWindow?.postMessage(
      { type: INLINE_PREVIEW_MESSAGES.OPEN_DELIMITER_MESSAGE }, window.location.origin,
    );
  }

  waitForCsvEdit() {
    return this.pendingCsvEdit;
  }

  syncCsvEditState() {
    if (!this.ready || this.payload?.format !== "csv") return;
    this.frame.contentWindow?.postMessage({
      type: INLINE_PREVIEW_MESSAGES.CSV_EDIT_STATE_MESSAGE,
      editable: !this.payload.external_output_path && this.ports.canEditCsv?.() === true,
    }, window.location.origin);
  }

  setFontFamily(family: string) {
    this.fontFamily = family;
    this.sendFontFamily();
  }

  setFontSize(size: number) {
    this.fontSize = size;
    this.sendFontSize();
  }

  setMarkdownSoftBreaks(enabled: boolean) {
    this.markdownSoftBreaks = enabled;
    this.sendMarkdownSoftBreaks();
  }

  setMarkdownLineHeight(value: number) {
    this.markdownLineHeight = value;
    this.sendMarkdownLineHeight();
  }

  setMarkdownHeadingUnderlines(enabled: boolean) {
    this.markdownHeadingUnderlines = enabled;
    this.sendMarkdownHeadingUnderlines();
  }

  setMarkdownMathEnabled(enabled: boolean) {
    this.markdownMathEnabled = enabled;
    this.sendMarkdownMath();
  }

  setMarkdownMathAiCopyRecoveryEnabled(enabled: boolean) {
    this.markdownMathAiCopyRecoveryEnabled = enabled;
    this.sendMarkdownMath();
  }

  setEnabledStandardPreviews(enabled: EnabledStandardPreviews) {
    this.enabledStandardPreviews = { ...enabled };
    this.sendEnabledStandardPreviews();
  }

  setPreviewCacheDirectory(directory: string | null) {
    this.previewCacheDirectory = directory && directory.trim().length > 0 ? directory : null;
    this.sendPreviewCacheDirectory();
  }

  setFullscreen(fullscreen: boolean) {
    if (this.fullscreen === fullscreen) return;
    this.fullscreen = fullscreen;
    this.sendFullscreenState();
  }

  setVisibility(visible: boolean, reset = false) {
    if (this.visible === visible && !reset) return;
    this.visible = visible;
    this.sendVisibility(reset);
  }

  private sendVisibility(reset = false) {
    if (!this.payload) return;
    this.sendVisibilityFor(this.payload, reset);
  }

  private sendVisibilityFor(payload: ViewerPayload, reset = false) {
    if (!this.ready || (payload.format !== "video" && payload.format !== "git")) return;
    this.frame.contentWindow?.postMessage({
      type: INLINE_PREVIEW_MESSAGES.VISIBILITY_MESSAGE,
      visible: this.visible,
      reset,
    }, window.location.origin);
  }

  setMarkdownFragment(fragment: string) {
    this.pendingMarkdownFragment = fragment;
    this.send();
  }

  setDiffInitialState(targetPath: string | null, docError: TextDiffResult | null = null) {
    this.pendingDiffTargetPath = targetPath;
    this.pendingDiffDocError = docError;
  }

  async open(
    format: ViewerFormat,
    text: string,
    selection: ViewerSelection | null,
    externalOutputPath?: string | null,
    isCurrentRequest: () => boolean = () => true,
  ): Promise<string | null> {
    const label = `inline-preview-${++this.nextLabel}`;
    const payload = this.createPayload(format, text, selection, externalOutputPath);
    const superseded = this.detachPendingExternalOpen();
    if (payload.external_output_path !== null || (this.payload?.external_output_path ?? null) !== null) {
      return new Promise((resolve) => {
        const pending: PendingExternalOpen = {
          renderId: `inline-preview-render-${++this.nextRenderId}`,
          label,
          payload,
          isCurrentRequest,
          resolve,
        };
        this.pendingExternalOpen = pending;
        if (superseded) this.releasePendingExternalOutput(superseded);
        if (this.ready) this.sendPendingExternalOpen();
      });
    }
    this.label = label;
    this.payload = payload;
    this.markdownEditToken++;
    this.activeRenderId = null;
    this.pendingResendRenderIds.clear();
    this.externalOutputPath = null;
    if (superseded) this.releasePendingExternalOutput(superseded);
    this.host.hidden = false;
    this.notifyPort(() => this.ports.onAvailabilityChange?.(true, label));
    this.send();
    return label;
  }

  refreshGit() {
    this.frame.contentWindow?.postMessage({ type: INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE }, window.location.origin);
  }

  async update(
    label: string,
    text: string,
    selection: ViewerSelection | null,
    scrollMode?: PreviewScrollMode,
  ): Promise<boolean> {
    if (!this.payload || label !== this.label) return false;
    const currentPayload = this.payload;
    this.payload = {
      ...this.createPayload(currentPayload.format, text, selection),
      source_path: currentPayload.source_path,
      effective_extension: currentPayload.effective_extension,
      archive_path: currentPayload.archive_path,
      archive_entry: currentPayload.archive_entry,
      external_output_path: currentPayload.external_output_path,
    };
    this.pendingScrollMode = scrollMode;
    // External output changes only on explicit regeneration; caret sync must not restart it.
    if (!currentPayload.external_output_path) this.send();
    return true;
  }

  syncMarkdownEditState() {
    if (!this.ready || !this.payload) return;
    const editable = this.payload.format === "markdown"
      && !this.payload.external_output_path
      && this.ports.canEditMarkdown?.() === true;
    this.frame.contentWindow?.postMessage({
      type: INLINE_PREVIEW_MESSAGES.MARKDOWN_EDIT_STATE_MESSAGE,
      editable,
    }, window.location.origin);
  }

  async close(label: string, viewerAlreadyCleared = false): Promise<void> {
    if (label !== this.label) return;
    if (this.pendingExternalOpen) {
      await this.cancelPendingExternalOpen(false);
      viewerAlreadyCleared = true;
    } else if (!viewerAlreadyCleared && this.payload?.external_output_path) {
      await this.clearViewerAndWait();
    } else if (!viewerAlreadyCleared && this.ready) {
      void this.clearViewerAndWait();
    }
    if (label !== this.label) return;
    this.setPreviewFocused(false);
    this.setVisibility(false, true);
    this.payload = null;
    this.activeRenderId = null;
    for (const ack of [...this.pendingClearAcks.values()]) ack();
    this.pendingResendRenderIds.clear();
    this.externalSourceNavigators.clear();
    this.outputFolderAvailable = false;
    this.sendOutputFolderState();
    this.externalSourceKind = null;
    this.externalSaving = false;
    this.sendExternalSaveState();
    this.setPreviewStatus(null);
    this.label = "";
    this.pendingMarkdownFragment = null;
    this.pendingDiffTargetPath = null;
    this.pendingDiffDocError = null;
    this.host.hidden = true;
    this.notifyPort(() => this.ports.onAvailabilityChange?.(false, label));
  }

  clear(): Promise<void> {
    if (this.clearing) return this.clearing;
    const label = this.label;
    if (!label && !this.pendingExternalOpen) return Promise.resolve();
    const clearing = (async () => {
      let viewerAlreadyCleared = false;
      const cancelledPending = this.pendingExternalOpen;
      if (cancelledPending) {
        await this.cancelPendingExternalOpen(false);
        viewerAlreadyCleared = true;
        if (this.pendingExternalOpen && this.pendingExternalOpen !== cancelledPending) return;
      }
      if (label && label === this.label) await this.close(label, viewerAlreadyCleared);
    })().catch((error) => this.reportPortError(error)).finally(() => {
      if (this.clearing === clearing) this.clearing = null;
    });
    this.clearing = clearing;
    return clearing;
  }

  cancelPendingExternalOpen(restoreCurrent = true): Promise<void> {
    const pending = this.pendingExternalOpen;
    if (!pending) return Promise.resolve();
    if (pending.cancellation) return pending.cancellation;
    const target = this.frame.contentWindow;
    if (!this.ready || !target) {
      this.clearPendingRollbackTimer(pending);
      this.pendingExternalOpen = null;
      pending.resolve(null);
      this.releasePendingExternalOutput(pending);
      return Promise.resolve();
    }

    pending.cancelled = true;
    const rollbackRenderId = `inline-preview-render-${++this.nextRenderId}`;
    pending.rollbackRenderId = rollbackRenderId;
    const restoring = restoreCurrent && this.payload !== null;
    pending.cancellation = new Promise<void>((resolve, reject) => {
      pending.resolveCancellation = resolve;
      pending.rejectCancellation = reject;
    });
    this.clearPendingRollbackTimer(pending);
    pending.rollbackTimer = window.setTimeout(() => {
      pending.rollbackTimer = undefined;
      if (this.pendingExternalOpen !== pending || pending.rollbackRenderId !== rollbackRenderId) return;
      if (restoring) {
        this.failPendingRollback(pending, new Error("External preview rollback timed out"));
      } else {
        this.completePendingRollback(pending, rollbackRenderId);
      }
    }, this.ackTimeoutMs);
    try {
      if (restoring) {
        this.sendPayload(this.payload!, rollbackRenderId);
      } else {
        target.postMessage({
          type: CLEAR_MESSAGE,
          render_id: rollbackRenderId,
        }, window.location.origin);
      }
    } catch (error) {
      if (restoring) {
        this.failPendingRollback(
          pending,
          error instanceof Error ? error : new Error(String(error)),
        );
      } else {
        this.completePendingRollback(pending, rollbackRenderId);
      }
    }
    return pending.cancellation;
  }

  resend(clearContent = false) {
    if (clearContent) void this.clearViewerAndWait();
    this.send();
  }

  private setPreviewFocused(focused: boolean) {
    if (this.previewFocused === focused) return;
    this.previewFocused = focused;
    this.notifyPort(() => setInlinePreviewFocus(focused));
    this.notifyPort(() => this.ports.onFocusChange?.(focused));
  }

  private createPayload(
    format: ViewerFormat,
    text: string,
    selection: ViewerSelection | null,
    externalOutputPath = this.externalOutputPath,
  ): ViewerPayload {
    return {
      format,
      text,
      selection,
      source_path: this.sourcePath,
      effective_extension: this.effectiveExtension,
      archive_path: this.archivePath,
      archive_entry: this.archiveEntry,
      external_output_path: externalOutputPath,
      window_title: null,
      command_output: null,
    };
  }

  private sendSettings() {
    this.sendFullscreenState();
    this.sendMarkdownSoftBreaks();
    this.sendMarkdownLineHeight();
    this.sendMarkdownHeadingUnderlines();
    this.sendMarkdownMath();
    this.sendEnabledStandardPreviews();
    this.sendPreviewCacheDirectory();
  }

  private postPayload(payload: ViewerPayload, renderId?: string) {
    const target = this.frame.contentWindow;
    if (!target) return;
    // 区切り文字の変更は、現在のビューがCSVなら再描画を開始する。
    // 本文を先に送ると、その再描画が非同期の本文描画を中断するため、
    // 付随設定を先に同期してから本文を送る。
    target.postMessage({
      type: DELIMITER_MESSAGE,
      delimiter: this.delimiter,
    }, window.location.origin);
    const editablePayload = payload.format === "csv" && !payload.external_output_path;
    if (editablePayload && this.csvTokenPayload !== payload) {
      this.csvTokenPayload = payload;
      this.csvEditToken++;
    }
    const isDiffPayload = payload.format === "diff" && !payload.external_output_path;
    const isMarkdownPayload = payload.format === "markdown" && !payload.external_output_path;
    const markdownEditable = isMarkdownPayload && this.ports.canEditMarkdown?.() === true;
    const scrollMode = this.pendingScrollMode;
    this.pendingScrollMode = undefined;
    const diffTargetPath = isDiffPayload ? this.pendingDiffTargetPath : null;
    const diffDocError = isDiffPayload ? this.pendingDiffDocError : null;
    target.postMessage({
      type: PAYLOAD_MESSAGE,
      payload,
      ...(editablePayload ? { csv_edit_token: this.csvEditToken } : {}),
      ...(isMarkdownPayload ? { markdown_edit_token: this.markdownEditToken, markdown_editable: markdownEditable } : {}),
      ...(scrollMode ? { scroll_mode: scrollMode } : {}),
      ...(this.dynamicHtml && payload.format === "html" && !payload.external_output_path ? { dynamic_html: true } : {}),
      ...(diffTargetPath !== null ? { diff_target_path: diffTargetPath } : {}),
      ...(diffDocError !== null ? { diff_doc_error: diffDocError } : {}),
      ...(renderId ? { render_id: renderId } : {}),
    }, window.location.origin);
    this.pendingDiffTargetPath = null;
    this.pendingDiffDocError = null;
    if (payload === this.payload) {
      this.syncCsvEditState();
      this.syncMarkdownEditState();
    }
    if (this.pendingMarkdownFragment !== null && payload.format === "markdown" && !payload.external_output_path) {
      target.postMessage({
        type: MARKDOWN_FRAGMENT_MESSAGE,
        fragment: this.pendingMarkdownFragment,
      }, window.location.origin);
      this.pendingMarkdownFragment = null;
    }
    this.sendFontFamily();
    this.sendFontSize();
    this.sendVisibilityFor(payload);
  }

  private send() {
    if (!this.ready) return;
    this.sendSettings();
    const pending = this.pendingExternalOpen;
    const payload = pending
      ? pending.cancelled ? this.payload : pending.payload
      : this.payload;
    if (!payload) return;
    let renderId = pending?.rollbackRenderId ?? (pending && !pending.cancelled ? pending.renderId : undefined);
    if (!pending && payload.external_output_path) {
      renderId = `inline-preview-render-${++this.nextRenderId}`;
      this.pendingResendRenderIds.set(renderId, this.nextRenderId);
    }
    this.postPayload(payload, renderId);
  }

  private sendPendingExternalOpen() {
    const pending = this.pendingExternalOpen;
    if (!pending || pending.cancelled || pending.rollbackRenderId) return;
    this.sendPayload(pending.payload, pending.renderId);
  }

  private sendPayload(payload: ViewerPayload, renderId: string) {
    if (!this.ready) return;
    this.sendSettings();
    this.postPayload(payload, renderId);
  }

  private clearPendingRollbackTimer(pending: PendingExternalOpen) {
    if (pending.rollbackTimer !== undefined) {
      window.clearTimeout(pending.rollbackTimer);
      pending.rollbackTimer = undefined;
    }
  }

  private detachPendingExternalOpen(): PendingExternalOpen | null {
    const pending = this.pendingExternalOpen;
    if (!pending) return null;
    this.pendingExternalOpen = null;
    this.clearPendingRollbackTimer(pending);
    const resolveCancellation = pending.resolveCancellation;
    pending.cancellation = undefined;
    pending.resolveCancellation = undefined;
    pending.rejectCancellation = undefined;
    pending.rollbackRenderId = undefined;
    pending.resolve(null);
    resolveCancellation?.();
    return pending;
  }

  private completePendingRollback(pending: PendingExternalOpen, renderId: string) {
    this.clearPendingRollbackTimer(pending);
    pending.rollbackRenderId = undefined;
    this.activeRenderId = renderId;
    this.lastCommittedRender = this.nextRenderId;
    this.pendingResendRenderIds.clear();
    this.pendingExternalOpen = null;
    const resolveCancellation = pending.resolveCancellation;
    pending.cancellation = undefined;
    pending.resolveCancellation = undefined;
    pending.rejectCancellation = undefined;
    pending.resolve(null);
    resolveCancellation?.();
    this.releasePendingExternalOutput(pending);
  }

  private failPendingRollback(pending: PendingExternalOpen, error: Error) {
    this.clearPendingRollbackTimer(pending);
    pending.rollbackRenderId = undefined;
    pending.cancellation = undefined;
    pending.resolveCancellation = undefined;
    const rejectCancellation = pending.rejectCancellation;
    pending.rejectCancellation = undefined;
    pending.resolve(null);
    rejectCancellation?.(error);
  }

  private handleExternalRenderResult(renderId: string, displayCommitted: boolean) {
    const generation = this.pendingResendRenderIds.get(renderId);
    if (generation !== undefined) {
      this.pendingResendRenderIds.delete(renderId);
      if (displayCommitted && generation > this.lastCommittedRender) {
        this.activeRenderId = renderId;
        this.lastCommittedRender = generation;
      }
      return;
    }
    const pending = this.pendingExternalOpen;
    if (!pending) return;
    if (pending.rollbackRenderId === renderId) {
      if (!displayCommitted) {
        this.failPendingRollback(pending, new Error("External preview rollback was not confirmed"));
        return;
      }
      this.completePendingRollback(pending, renderId);
      return;
    }
    if (pending.renderId !== renderId || pending.cancelled || pending.rollbackRenderId) return;
    if (!displayCommitted) {
      this.clearPendingRollbackTimer(pending);
      this.pendingExternalOpen = null;
      pending.resolve(null);
      return;
    }
    if (!pending.isCurrentRequest()) {
      this.notifyPort(() => this.cancelPendingExternalOpen());
      return;
    }
    this.clearPendingRollbackTimer(pending);
    this.activeRenderId = pending.renderId;
    this.lastCommittedRender = this.nextRenderId;
    this.pendingResendRenderIds.clear();
    this.payload = pending.payload;
    this.label = pending.label;
    this.externalOutputPath = pending.payload.external_output_path;
    this.host.hidden = false;
    this.pendingExternalOpen = null;
    if (pending.payload.format === "csv" && !pending.payload.external_output_path) {
      this.syncCsvEditState();
    }
    this.notifyPort(() => this.ports.onAvailabilityChange?.(true, pending.label));
    pending.resolve(pending.label);
  }

  private releasePendingExternalOutput(pending: PendingExternalOpen) {
    const path = pending.payload.external_output_path;
    if (path && !this.mayReferenceExternalOutputPath(path)) {
      this.notifyPort(() => this.ports.onExternalOutputReleased?.(path));
    }
  }

  private clearViewerAndWait(): Promise<void> {
    const target = this.frame.contentWindow;
    if (!this.ready || !target) return Promise.resolve();
    const renderId = `inline-preview-render-${++this.nextRenderId}`;
    return new Promise((resolve) => {
      let settled = false;
      let timer: number | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timer = undefined;
        }
        this.pendingClearAcks.delete(renderId);
        resolve();
      };
      this.pendingClearAcks.set(renderId, finish);
      timer = window.setTimeout(finish, this.ackTimeoutMs);
      try {
        target.postMessage({
          type: CLEAR_MESSAGE,
          render_id: renderId,
        }, window.location.origin);
      } catch {
        finish();
      }
    });
  }

  private sendFullscreenState() {
    if (!this.ready) return;
    this.frame.contentWindow?.postMessage({
      type: FULLSCREEN_STATE_MESSAGE,
      fullscreen: this.fullscreen,
    }, window.location.origin);
  }

  private sendFontFamily() {
    if (!this.ready || !this.fontFamily) return;
    this.frame.contentWindow?.postMessage({
      type: FONT_MESSAGE,
      family: this.fontFamily,
    }, window.location.origin);
  }

  private sendFontSize() {
    if (!this.ready || this.fontSize === null) return;
    this.frame.contentWindow?.postMessage({
      type: FONT_SIZE_MESSAGE,
      size: this.fontSize,
    }, window.location.origin);
  }

  private sendMarkdownSoftBreaks() {
    if (!this.ready) return;
    this.frame.contentWindow?.postMessage({
      type: MARKDOWN_SOFT_BREAKS_MESSAGE,
      enabled: this.markdownSoftBreaks,
    }, window.location.origin);
  }

  private sendMarkdownLineHeight() {
    if (!this.ready || this.markdownLineHeight === null) return;
    this.frame.contentWindow?.postMessage({
      type: MARKDOWN_LINE_HEIGHT_MESSAGE,
      lineHeight: this.markdownLineHeight,
    }, window.location.origin);
  }

  private sendMarkdownHeadingUnderlines() {
    if (!this.ready || this.markdownHeadingUnderlines === null) return;
    this.frame.contentWindow?.postMessage({
      type: MARKDOWN_HEADING_UNDERLINES_MESSAGE,
      enabled: this.markdownHeadingUnderlines,
    }, window.location.origin);
  }

  private sendMarkdownMath() {
    if (!this.ready) return;
    this.frame.contentWindow?.postMessage({
      type: INLINE_PREVIEW_MESSAGES.MARKDOWN_MATH_MESSAGE,
      mathEnabled: this.markdownMathEnabled,
      aiCopyRecoveryEnabled: this.markdownMathAiCopyRecoveryEnabled,
    }, window.location.origin);
  }

  private sendEnabledStandardPreviews() {
    if (!this.ready || this.enabledStandardPreviews === null) return;
    this.frame.contentWindow?.postMessage({
      type: STANDARD_PREVIEWS_MESSAGE,
      enabled: this.enabledStandardPreviews,
    }, window.location.origin);
  }

  private sendPreviewCacheDirectory() {
    if (!this.ready || this.previewCacheDirectory === undefined) return;
    this.frame.contentWindow?.postMessage({
      type: PREVIEW_CACHE_DIRECTORY_MESSAGE,
      directory: this.previewCacheDirectory,
    }, window.location.origin);
  }

  private notifyPort(operation: () => void | Promise<unknown>) {
    runAsyncBoundary(operation, (error) => this.reportPortError(error));
  }

  private reportPortError(error: unknown) {
    if (!this.ports.onError) {
      console.error("プレビュー通知の処理に失敗しました", error);
      return;
    }
    try {
      void Promise.resolve(this.ports.onError(error)).catch((reportError) => {
        console.error("プレビュー通知のエラー表示に失敗しました", reportError);
      });
    } catch (reportError) {
      console.error("プレビュー通知のエラー表示に失敗しました", reportError);
    }
  }
}

export { INLINE_PREVIEW_MESSAGES } from "./inline-preview-protocol";
