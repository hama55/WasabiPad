import { EXTERNAL_SOURCE_NAVIGATION_RESULT, isExternalSourceNavigationRequest, type ExternalSourceNavigator } from "../shared/external-source-navigation";
import { EXTERNAL_PREFERENCE_READY, EXTERNAL_PREFERENCE_RESULT, isExternalPreferenceRequest } from "../shared/external-preview-preferences";
import { setInlinePreviewFocus } from "../api";
import type { TextDiffResult, ViewerFormat, ViewerPayload, ViewerSelection } from "../api";
import { runAsyncBoundary } from "../shared/async-boundary";
import type { EnabledStandardPreviews } from "../shared/viewer-formats";
import { isMemoryExternalOutputPath } from "../viewer/viewer-external-output";
import {
  decodeViewerToHostMessage,
  INLINE_PREVIEW_MESSAGES,
  type ExternalPreviewHeaderSourceKind,
  type HostToViewerMessage,
  type PreviewEditCommand,
  type PreviewScrollMode,
  type PreviewStatus,
  type ViewerSettingsPatch,
} from "../shared/inline-preview-protocol";
import type { ViewerSelectionWithCaret } from "../viewer/viewer-selection";
import { DEFAULT_CSV_DELIMITER } from "../shared/viewer-delimiter";
import { comparablePath } from "../shared/path";

const {
  READY_MESSAGE,
  PAYLOAD_MESSAGE,
  DISPLAY_COMMITTED_MESSAGE,
  DISPLAY_FAILED_MESSAGE,
  CLEAR_MESSAGE,
  CLEARED_MESSAGE,
  FORMAT_CHANGE_MESSAGE,
  DELIMITER_MESSAGE,
  SETTINGS_MESSAGE,
  FONT_CHANGE_MESSAGE,
  FULLSCREEN_CHANGE_MESSAGE,
  FULLSCREEN_STATE_MESSAGE,
  MARKDOWN_FRAGMENT_MESSAGE,
} = INLINE_PREVIEW_MESSAGES;

export const DEFAULT_VIEWER_ACK_TIMEOUT_MS = 5000;
export const DEFAULT_EXTERNAL_OPEN_TIMEOUT_MS = 15_000;

interface PendingExternalOpen {
  renderId: string;
  label: string;
  payload: ViewerPayload;
  isCurrentRequest: () => boolean;
  resolve: (label: string | null) => void;
  openTimer?: number;
  cancelled?: boolean;
  rollbackRenderId?: string;
  rollbackTimer?: number;
  resolveCancellation?: () => void;
  rejectCancellation?: (error: Error) => void;
  cancellation?: Promise<void>;
}

export interface InlinePreviewPorts {
  ackTimeoutMs?: number;
  externalOpenTimeoutMs?: number;
  onAvailabilityChange?: (available: boolean, label: string) => void;
  onFormatChange?: (format: ViewerFormat) => void;
  onHtmlModeChange?: (dynamic: boolean) => void;
  onDelimiterChange?: (delimiter: string, collapseDelimiters?: boolean) => void;
  canEditCsv?: () => boolean;
  onCsvEdit?: (row: string, line: number, start: number, end: number, text: string) => Promise<void>;
  onCsvSave?: () => void | Promise<void>;
  canEditMarkdown?: () => boolean;
  onMarkdownCommand?: (command: PreviewEditCommand) => void | Promise<void>;
  onMarkdownSave?: (saveAs: boolean) => void | Promise<void>;
  onFontFamilyChange?: (family: string) => void;
  onFullscreenChange?: () => void | Promise<void>;
  onExpandPreview?: () => void | Promise<void>;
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
  onUserActivity?: () => void;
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
  private collapseDelimiters = false;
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
  private enabledStandardPreviews: EnabledStandardPreviews | null = null;
  private previewCacheDirectory: string | null | undefined = undefined;
  private readonly ackTimeoutMs: number;
  private readonly externalOpenTimeoutMs: number;
  private fullscreen = false;
  private canExpand = false;
  private visible = true;
  private pendingMarkdownFragment: string | null = null;
  private pendingDiffTargetPath: string | null = null;
  private pendingDiffDocError: TextDiffResult | null = null;
  private previewFocused = false;
  private gitFileAvailable = false;
  private gitFileStateSourcePath: string | null = null;
  private gitDirtyFiles: string[] = [];

  constructor(
    private host: HTMLElement,
    private ports: InlinePreviewPorts = {},
  ) {
    this.ackTimeoutMs =
      ports.ackTimeoutMs !== undefined && Number.isFinite(ports.ackTimeoutMs) && ports.ackTimeoutMs >= 0
        ? ports.ackTimeoutMs
        : DEFAULT_VIEWER_ACK_TIMEOUT_MS;
    this.externalOpenTimeoutMs =
      ports.externalOpenTimeoutMs !== undefined
      && Number.isFinite(ports.externalOpenTimeoutMs)
      && ports.externalOpenTimeoutMs >= 0
        ? ports.externalOpenTimeoutMs
        : DEFAULT_EXTERNAL_OPEN_TIMEOUT_MS;
    this.frame = host.querySelector<HTMLIFrameElement>("iframe") ?? document.createElement("iframe");
    if (!this.frame.parentElement) host.appendChild(this.frame);
    this.frame.title = "プレビュー";
    this.frame.src = new URL("/viewer.html?inline=1", window.location.href).toString();
    this.frame.addEventListener("pointerdown", () => this.setPreviewFocused(true));
    this.frame.addEventListener("focus", () => this.setPreviewFocused(true));
    this.frame.addEventListener("blur", () => this.setPreviewFocused(false));
    window.addEventListener("message", (event) => {
      if (event.source !== this.frame.contentWindow || event.origin !== window.location.origin) return;
      const message = decodeViewerToHostMessage(event.data);
      if (!message) return;
      if (isExternalPreferenceRequest(message)) {
        const renderId = message.render_id;
        const path = this.payload?.external_output_path;
        const current = () => renderId === this.activeRenderId
          && !!path && this.payload?.external_output_path === path && !this.pendingExternalOpen && !this.clearing;
        if (!current()) return;
        this.notifyPort(async () => {
          let value: boolean | null = null;
          let reason: string | null = null;
          try {
            if (!this.ports.onExternalPreference) throw new Error("Preference persistence unavailable");
            value = await this.ports.onExternalPreference(message.key, message.value, current);
          } catch {
            reason = "外部プレビューの表示設定を保存できませんでした。";
          }
          if (!current()) return;
          this.postToViewer({
            type: EXTERNAL_PREFERENCE_RESULT,
            render_id: renderId,
            request_id: message.request_id,
            key: message.key,
            value,
            reason,
          });
        });
        return;
      }
      if (isExternalSourceNavigationRequest(message)) {
        const renderId = message.render_id;
        const path = this.payload?.external_output_path;
        if (renderId !== this.activeRenderId || !path || this.pendingExternalOpen || this.clearing) return;
        const generation = ++this.sourceNavigationGeneration;
        const current = () => generation === this.sourceNavigationGeneration && !!path && this.payload?.external_output_path === path
          && renderId === this.activeRenderId && !this.pendingExternalOpen && !this.clearing;
        if (!current()) return;
        const navigate = path ? this.externalSourceNavigators.get(path) : undefined;
        this.notifyPort(async () => {
          const reason = navigate ? await navigate(message, current) : "元ソースの位置を特定できません。";
          if (!current()) return;
          this.postToViewer({
            type: EXTERNAL_SOURCE_NAVIGATION_RESULT,
            render_id: renderId,
            request_id: message.request_id,
            reason,
          });
        });
        return;
      }
      switch (message.type) {
        case INLINE_PREVIEW_MESSAGES.GIT_OPEN_FILE_MESSAGE: {
          if (this.payload?.format !== "git" || message.path !== this.payload.source_path
            || !message.file || /[\\:\0]/.test(message.file) || message.file.startsWith("/")
            || message.file.split("/").some((part: string) => part === ".." || part === "." || part === ".git")
            || !(message.commit === "worktree" || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(message.commit))) return;
          let token: unknown;
          let mode: unknown;
          try {
            const parsed = JSON.parse(this.payload.text) as { token?: unknown; mode?: unknown };
            token = parsed.token;
            mode = parsed.mode;
          } catch { return; }
          if (mode === "file" || typeof token !== "string" || message.token !== token) return;
          this.notifyPort(() => this.ports.onGitOpenFile?.(message.path, message.commit, message.file));
          return;
        }
        case READY_MESSAGE:
          this.ready = true;
          if (this.pendingExternalOpen && !this.pendingExternalOpen.cancelled) this.sendPendingExternalOpen();
          else this.send();
          this.sendPreviewStatus();
          this.sendOutputFolderState();
          this.sendExternalSaveState();
          this.sendGitFileState();
          this.sendGitDirtyFiles();
          if (this.pendingCloseFocus) this.focusCloseButton();
          return;
        case DISPLAY_COMMITTED_MESSAGE:
        case DISPLAY_FAILED_MESSAGE:
          this.handleExternalRenderResult(
            message.render_id,
            message.type === DISPLAY_COMMITTED_MESSAGE,
          );
          if (message.type === DISPLAY_COMMITTED_MESSAGE && this.activeRenderId === message.render_id
            && this.payload?.external_output_path && !this.pendingExternalOpen && !this.clearing) {
            this.postToViewer({
              type: EXTERNAL_PREFERENCE_READY,
              render_id: this.activeRenderId,
            });
          }
          return;
        case CLEARED_MESSAGE:
          if (this.pendingExternalOpen?.rollbackRenderId === message.render_id) {
            this.handleExternalRenderResult(message.render_id, true);
            return;
          }
          this.pendingClearAcks.get(message.render_id)?.();
          this.pendingClearAcks.delete(message.render_id);
          return;
        case FORMAT_CHANGE_MESSAGE:
          this.notifyPort(() => this.ports.onFormatChange?.(message.format));
          return;
        case INLINE_PREVIEW_MESSAGES.DELIMITER_CHANGE_MESSAGE:
          this.notifyPort(() => this.ports.onDelimiterChange?.(message.delimiter, message.collapseDelimiters ?? false));
          return;
        case INLINE_PREVIEW_MESSAGES.CSV_EDIT_MESSAGE: {
          const payload = this.payload;
          if (!this.clearing && !this.pendingCsvEdit && payload?.format === "csv" && !payload.external_output_path
            && payload === this.csvTokenPayload && message.token === this.csvEditToken
            && this.editedCsvPayload !== payload && this.ports.onCsvEdit
            && this.ports.canEditCsv?.()) {
            const edit = this.ports.onCsvEdit(message.row, message.line, message.start, message.end, message.text).then(() => {
              this.editedCsvPayload = payload;
            }).finally(() => {
              this.pendingCsvEdit = null;
            });
            this.pendingCsvEdit = edit;
            this.notifyPort(() => edit);
          }
          return;
        }
        case INLINE_PREVIEW_MESSAGES.CSV_SAVE_MESSAGE:
          if (!this.clearing && this.payload?.format === "csv" && this.payload === this.csvTokenPayload
            && message.token === this.csvEditToken
            && !this.payload.external_output_path && this.ports.canEditCsv?.()) {
            this.notifyPort(() => this.ports.onCsvSave?.());
          }
          return;
        case INLINE_PREVIEW_MESSAGES.MARKDOWN_COMMAND_MESSAGE:
          if (!this.clearing && this.payload?.format === "markdown" && !this.payload.external_output_path
            && message.token === this.markdownEditToken
            && this.ports.onMarkdownCommand
            && this.ports.canEditMarkdown?.()) {
            this.notifyPort(() => this.ports.onMarkdownCommand?.(message.command));
          }
          return;
        case INLINE_PREVIEW_MESSAGES.MARKDOWN_SAVE_MESSAGE:
          if (!this.clearing && this.payload?.format === "markdown" && !this.payload.external_output_path
            && message.token === this.markdownEditToken
            && this.ports.canEditMarkdown?.()) {
            this.notifyPort(() => this.ports.onMarkdownSave?.(message.saveAs));
          }
          return;
        case FONT_CHANGE_MESSAGE:
          this.notifyPort(() => this.ports.onFontFamilyChange?.(message.family));
          return;
        case FULLSCREEN_CHANGE_MESSAGE:
          this.notifyPort(() => this.ports.onFullscreenChange?.());
          return;
        case INLINE_PREVIEW_MESSAGES.EXPAND_PREVIEW_MESSAGE:
          this.notifyPort(() => this.ports.onExpandPreview?.());
          return;
        case INLINE_PREVIEW_MESSAGES.CLOSE_MESSAGE:
          this.notifyPort(() => this.ports.onClose?.(message.return_focus));
          return;
        case INLINE_PREVIEW_MESSAGES.REFRESH_MESSAGE:
          this.notifyPort(() => this.ports.onRefresh?.());
          return;
        case INLINE_PREVIEW_MESSAGES.HTML_MODE_CHANGE_MESSAGE:
          if (!this.clearing && this.payload?.format === "html" && !this.payload.external_output_path) {
            this.dynamicHtml = message.dynamic;
            this.ports.onHtmlModeChange?.(this.dynamicHtml);
          }
          return;
        case INLINE_PREVIEW_MESSAGES.REVEAL_OUTPUT_MESSAGE:
          if (this.outputFolderAvailable && !this.clearing && this.previewStatus?.kind !== "standard") {
            this.notifyPort(() => this.ports.onRevealExternalOutput?.());
          }
          return;
        case INLINE_PREVIEW_MESSAGES.SAVE_EXTERNAL_PREVIEW_MESSAGE:
          if (!this.clearing
            && this.externalSourceKind === "temporary"
            && !this.externalSaving
            && !this.previewStatus?.busy
            && !this.previewStatus?.error
            && this.previewStatus?.kind !== "standard") {
            this.notifyPort(() => this.ports.onSaveExternalPreview?.());
          }
          return;
        case INLINE_PREVIEW_MESSAGES.SELECTION_CHANGE_MESSAGE:
          this.notifyPort(() => this.ports.onSelectionChange?.(message.selection));
          return;
        case INLINE_PREVIEW_MESSAGES.MARKDOWN_LINK_MESSAGE:
          this.notifyPort(() => this.ports.onMarkdownLink?.(message.href, message.newTab));
          return;
        case INLINE_PREVIEW_MESSAGES.MATH_CONTEXT_MENU_MESSAGE: {
          const rect = this.frame.getBoundingClientRect();
          this.notifyPort(() => this.ports.onMathContextMenu?.(
            message.latex,
            rect.left + message.x,
            rect.top + message.y,
          ));
          return;
        }
        case INLINE_PREVIEW_MESSAGES.FOCUS_MESSAGE:
          this.setPreviewFocused(true);
          return;
        case INLINE_PREVIEW_MESSAGES.BLUR_MESSAGE:
          this.setPreviewFocused(false);
          return;
        case INLINE_PREVIEW_MESSAGES.USER_ACTIVITY_MESSAGE:
          this.notifyPort(() => this.ports.onUserActivity?.());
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

  setDelimiter(delimiter: string, collapseDelimiters = this.collapseDelimiters) {
    this.delimiter = delimiter;
    this.collapseDelimiters = collapseDelimiters;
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
    this.sendSettingsPatch({ fontFamily: family });
  }

  setFontSize(size: number) {
    this.fontSize = size;
    this.sendSettingsPatch({ fontSize: size });
  }

  setMarkdownSoftBreaks(enabled: boolean) {
    this.markdownSoftBreaks = enabled;
    this.sendSettingsPatch({ markdownSoftBreaks: enabled });
  }

  setMarkdownLineHeight(value: number) {
    this.markdownLineHeight = value;
    this.sendSettingsPatch({ markdownLineHeight: value });
  }

  setMarkdownHeadingUnderlines(enabled: boolean) {
    this.markdownHeadingUnderlines = enabled;
    this.sendSettingsPatch({ markdownHeadingUnderlines: enabled });
  }

  setMarkdownMathEnabled(enabled: boolean) {
    this.markdownMathEnabled = enabled;
    this.sendSettingsPatch({ markdownMathEnabled: this.markdownMathEnabled });
  }

  setEnabledStandardPreviews(enabled: EnabledStandardPreviews) {
    this.enabledStandardPreviews = { ...enabled };
    this.sendSettingsPatch({ enabledStandardPreviews: this.enabledStandardPreviews });
  }

  setPreviewCacheDirectory(directory: string | null) {
    this.previewCacheDirectory = directory && directory.trim().length > 0 ? directory : null;
    this.sendSettingsPatch({ previewCacheDirectory: this.previewCacheDirectory });
  }

  setFullscreen(fullscreen: boolean, canExpand = false) {
    const nextCanExpand = fullscreen && canExpand;
    if (this.fullscreen === fullscreen && this.canExpand === nextCanExpand) return;
    this.fullscreen = fullscreen;
    this.canExpand = nextCanExpand;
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
        pending.openTimer = window.setTimeout(() => {
          pending.openTimer = undefined;
          if (this.pendingExternalOpen !== pending || pending.cancelled || pending.rollbackRenderId) return;
          this.pendingExternalOpen = null;
          pending.resolve(null);
          this.releasePendingExternalOutput(pending);
        }, this.externalOpenTimeoutMs);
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

  setGitFileAvailable(available: boolean, sourcePath: string | null) {
    if (this.gitFileAvailable === available && this.gitFileStateSourcePath === sourcePath) return;
    this.gitFileAvailable = available;
    this.gitFileStateSourcePath = sourcePath;
    this.sendGitFileState();
  }

  setGitDirtyFiles(dirtyFiles: string[]) {
    if (dirtyFiles.length === this.gitDirtyFiles.length
      && dirtyFiles.every((item, index) => item === this.gitDirtyFiles[index])) {
      return;
    }
    this.gitDirtyFiles = [...dirtyFiles];
    this.sendGitDirtyFiles();
  }

  private sendGitFileState() {
    if (!this.ready) return;
    this.postToViewer({
      type: INLINE_PREVIEW_MESSAGES.GIT_FILE_STATE_MESSAGE,
      available: this.gitFileAvailable,
      sourcePath: this.gitFileStateSourcePath,
    });
  }

  private sendGitDirtyFiles() {
    if (!this.ready) return;
    this.postToViewer({
      type: INLINE_PREVIEW_MESSAGES.GIT_DIRTY_STATE_MESSAGE,
      dirtyFiles: this.gitDirtyFiles,
    });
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
    this.gitDirtyFiles = [];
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

  async clearConfidentialPreview(): Promise<void> {
    this.sourcePath = null;
    this.archivePath = null;
    this.archiveEntry = null;
    this.effectiveExtension = null;
    if (this.label || this.pendingExternalOpen) {
      await this.clear();
      return;
    }
    if (this.ready) {
      await this.clearViewerAndWait();
    }
  }

  async clearIfArchiveIn(archivePaths: readonly string[]): Promise<void> {
    if (archivePaths.length === 0) return;
    const targetSet = new Set(archivePaths.map(comparablePath));
    const currentArchive = this.archivePath ?? this.payload?.archive_path ?? null;
    if (currentArchive && targetSet.has(comparablePath(currentArchive))) {
      await this.clearConfidentialPreview();
      return;
    }
    if (!this.label && !this.pendingExternalOpen && this.ready) {
      await this.clearViewerAndWait();
    }
  }

  cancelPendingExternalOpen(restoreCurrent = true): Promise<void> {
    const pending = this.pendingExternalOpen;
    if (!pending) return Promise.resolve();
    if (pending.cancellation) return pending.cancellation;
    const target = this.frame.contentWindow;
    if (!this.ready || !target) {
      this.clearPendingOpenTimer(pending);
      this.clearPendingRollbackTimer(pending);
      this.pendingExternalOpen = null;
      pending.resolve(null);
      this.releasePendingExternalOutput(pending);
      return Promise.resolve();
    }

    pending.cancelled = true;
    this.clearPendingOpenTimer(pending);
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
    const patch: ViewerSettingsPatch = {
      markdownSoftBreaks: this.markdownSoftBreaks,
      markdownMathEnabled: this.markdownMathEnabled,
      ...(this.fontFamily !== null ? { fontFamily: this.fontFamily } : {}),
      ...(this.fontSize !== null ? { fontSize: this.fontSize } : {}),
      ...(this.markdownLineHeight !== null ? { markdownLineHeight: this.markdownLineHeight } : {}),
      ...(this.markdownHeadingUnderlines !== null
        ? { markdownHeadingUnderlines: this.markdownHeadingUnderlines }
        : {}),
      ...(this.enabledStandardPreviews !== null
        ? { enabledStandardPreviews: this.enabledStandardPreviews }
        : {}),
      ...(this.previewCacheDirectory !== undefined
        ? { previewCacheDirectory: this.previewCacheDirectory }
        : {}),
    };
    this.sendSettingsPatch(patch);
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
      collapseDelimiters: this.collapseDelimiters,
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
    this.sendVisibilityFor(payload);
    if (payload.format === "git") {
      this.sendGitDirtyFiles();
    }
    if (payload.source_path !== null
      && this.gitFileStateSourcePath !== null
      && comparablePath(payload.source_path) === comparablePath(this.gitFileStateSourcePath)) {
      this.sendGitFileState();
    }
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

  private clearPendingOpenTimer(pending: PendingExternalOpen) {
    if (pending.openTimer !== undefined) {
      window.clearTimeout(pending.openTimer);
      pending.openTimer = undefined;
    }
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
    this.clearPendingOpenTimer(pending);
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
    this.clearPendingOpenTimer(pending);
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
    this.clearPendingOpenTimer(pending);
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
      this.clearPendingOpenTimer(pending);
      this.clearPendingRollbackTimer(pending);
      this.pendingExternalOpen = null;
      pending.resolve(null);
      return;
    }
    if (!pending.isCurrentRequest()) {
      this.notifyPort(() => this.cancelPendingExternalOpen());
      return;
    }
    this.clearPendingOpenTimer(pending);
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

  private postToViewer(message: HostToViewerMessage) {
    this.frame.contentWindow?.postMessage(message, window.location.origin);
  }

  private sendFullscreenState() {
    if (!this.ready) return;
    this.postToViewer({
      type: FULLSCREEN_STATE_MESSAGE,
      fullscreen: this.fullscreen,
      ...(this.canExpand ? { canExpand: true } : {}),
    });
  }

  private sendSettingsPatch(settings: ViewerSettingsPatch) {
    if (!this.ready) return;
    this.postToViewer({
      type: SETTINGS_MESSAGE,
      settings,
    });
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

export { INLINE_PREVIEW_MESSAGES } from "../shared/inline-preview-protocol";
