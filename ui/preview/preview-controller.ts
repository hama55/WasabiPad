import { join as joinPath } from "@tauri-apps/api/path";
import { writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import * as api from "../api";
import { isArchiveEntryPath } from "../workspace/archive-path";
import type { DocumentController } from "../document/document-controller";
import type { EditingSurfaceHost } from "../editor/editing-surface-host";
import type { EditorPorts } from "../editor/editor";
import {
  externalPreviewAdapterForPath,
  externalPreviewOutputMode,
  parseExternalPreviewArguments,
  previewSelectionForAdapter,
  type ExternalPreviewAdapter,
} from "./external-preview-adapter-model";
import { isArchiveFormat } from "../generated/Protocol";
import type { InlinePreviewPorts } from "./inline-preview";
import { MAX_TEXT_IN_RANGE_BYTES } from "../editor/line-cache";
import { markdownLinkActionOf } from "./markdown-link-navigation";
import { showMenu } from "../shared/menu";
import { MENU_ICON } from "../shared/menu-icons";
import { basename } from "../shared/path";
import {
  effectivePreviewFormat,
  isCurrentPreviewDocument,
  resolvePreviewPlacement,
  shouldKeepPreviewFullscreen,
  shouldReopenBinaryPreviewOnSourceChange,
  shouldResendPreviewOnRestore,
  type PreviewDocument,
  type PreviewPlacement,
} from "./preview-layout";
import {
  createExternalPreviewOutputLifecycle,
  createPreviewReplacementLifecycle,
} from "./preview-replacement";
import {
  createRegisteredCommandMenu,
  type RegisteredCommandMenuPorts,
} from "../settings/registered-command-menu";
import {
  classificationPathOf,
  documentPathOf,
  isFolderDraftInfo,
  type DocumentSession,
} from "../document/session";
import { flushSettings, getSetting, setSetting } from "../settings/settings";
import type { TabManager } from "../document/tabs";
import {
  isAssetViewerFormat,
  isStandardPreviewAutoOpenEnabled,
  isStandardPreviewEnabled,
  resolvePreviewToggleTarget,
  resolveSqlitePreviewAction,
  sourcePathForViewer,
  viewerFormatForAutomaticPreview,
  viewerFormatSpec,
  type EnabledStandardPreviews,
  type SqlitePreviewFallback,
} from "../viewer/viewer-formats";
import type { GitPreviewTarget } from "../viewer/viewer-git";
import type { WorkspaceHost } from "../workspace/workspace-host";

export interface PreviewLayoutState {
  available: boolean;
  collapsed: boolean;
  privacyMode: boolean;
  fullscreen: boolean;
  placement: PreviewPlacement;
  rightRatio: number;
  verticalRatio: number;
}

export interface OpenPreviewFormatOptions {
  sqliteMismatch?: SqlitePreviewFallback;
  keepPreviewRange?: boolean;
  keepCurrentUntilOpened?: boolean;
  errorTitle?: string;
  externalAdapter?: ExternalPreviewAdapter;
  placement?: PreviewPlacement;
  diffTargetPath?: string | null;
  diffDocError?: api.TextDiffResult | null;
}

export interface PreviewControllerHost {
  getDoc: () => DocumentController;
  getTabs: () => TabManager | undefined;
  getEditor: () => EditingSurfaceHost["editor"];
  getInlinePreview: () => EditingSurfaceHost["preview"];
  getEditingStatusbar: () => EditingSurfaceHost["statusbar"];
  getSidebar: () => WorkspaceHost["sidebar"] | undefined;
  registeredCommandPorts: RegisteredCommandMenuPorts;
  runBackground: (
    title: string,
    operation: () => void | Promise<unknown>,
    onError?: (error: unknown) => void | Promise<void>,
  ) => void;
  reportBackgroundError: (title: string, error: unknown) => Promise<void>;
  saveCurrentDocument: (saveAs?: boolean) => Promise<boolean>;
  openPathInTabs: (path: string, newTab?: boolean) => Promise<boolean>;
  revealInExplorer: (path: string, isDir: boolean) => Promise<void>;
  confirmMessage: (title: string, message: string, okLabel: string, cancelLabel?: string) => Promise<boolean>;
  setExternalPreviewLog: (log: string | null) => void;
  notify: (message: string) => void;
  updatePreviewVisibility: () => void;
  isPreviewShown: () => boolean;
  focusPreviewOpenButton: (placement: PreviewPlacement) => void;
}

export interface PreviewController {
  inlinePreviewPorts: InlinePreviewPorts;
  openViewer: EditorPorts["openViewer"];
  getLayoutState: () => PreviewLayoutState;
  setPrivacyMode: (on: boolean) => void;
  setLayout: (layout: { placement: PreviewPlacement; rightRatio: number; verticalRatio: number }) => void;
  setRatio: (placement: PreviewPlacement, ratio: number) => void;
  isBlockingLoadingPreview: () => boolean;
  isInlineSearchablePreviewActive: () => boolean;
  handleEnabledStandardPreviewsChange: (enabled: EnabledStandardPreviews) => void;
  clearPreview: (session: Readonly<DocumentSession>) => void;
  clearExternalPreviewOutput: () => void;
  openPreviewFormat: (
    session: Readonly<DocumentSession>,
    path: string,
    format: api.ViewerFormat,
    fragment?: string | null,
    options?: OpenPreviewFormatOptions,
  ) => void;
  openGitPreview: (relPath: string) => Promise<void>;
  navigateTreeEntry: (relPath: string, openAs?: api.OpenAs) => Promise<boolean>;
  syncPreviewDocument: (session: Readonly<DocumentSession>, force?: boolean, fragment?: string | null) => void;
  openPreview: (placement?: PreviewPlacement) => void;
  closePreview: (returnFocusToOpenButton?: boolean) => void;
  onDocumentChanged: (session: Readonly<DocumentSession>, keepViewers?: boolean, fragment?: string | null) => void;
  onTabsChanged: (tabIds: readonly string[]) => void;
  getGitPreviewPath: () => string | null;
  resetGitPreview: () => void;
  restoreGitPreview: (path: string, session: Readonly<DocumentSession>) => void;
}

export function isBinaryMemorySource(session: Readonly<DocumentSession>): boolean {
  if (session.dirty) return true;
  if (session.archivePath !== null || session.archiveEntry !== null) return false;
  if (session.savePath !== null) return false;
  if (isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot })) return true;
  return !session.readOnly || !session.displayPath;
}

export function externalPreviewInputPath(session: Readonly<DocumentSession>): string | null {
  if (!session.savePath || session.archivePath !== null || session.archiveEntry !== null) return null;
  if (isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot })) return null;
  return session.savePath;
}

export function diffDocumentUnavailableError(session: Readonly<DocumentSession>): api.TextDiffResult | null {
  if (session.isBinary || (session.archivePath !== null && !isArchiveEntryPath(session.selectedRelPath))) {
    return {
      status: "notText",
      message: "選択中文書はテキストではないため比較できません。",
      addedLines: 0,
      removedLines: 0,
      changeCount: 0,
      fallback: false,
      hunks: [],
    };
  }
  if (session.isHuge || session.byteLen > MAX_TEXT_IN_RANGE_BYTES) {
    return {
      status: "tooLarge",
      message: "選択中文書が上限 (20 MiB) を超えているため比較できません。",
      addedLines: 0,
      removedLines: 0,
      changeCount: 0,
      fallback: false,
      hunks: [],
    };
  }
  return null;
}

export function sqlitePreviewSourcePath(session: Readonly<DocumentSession>): string | null {
  if (session.archivePath !== null || session.archiveEntry !== null) return null;
  if (isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot })) return null;
  return sourcePathForViewer("sqlite", session.savePath, session.displayPath);
}

export function createPreviewController(host: PreviewControllerHost): PreviewController {
  let previewAvailable = false;
  let previewCollapsed = false;
  let privacyMode = false;
  let previewFullscreen = false;
  let previewFullscreenTabId: string | null = null;
  const confirmedExistingPreviewHtmlPaths = new Set<string>();
  let previewPlacement = resolvePreviewPlacement(getSetting("previewOpenPlacement"), getSetting("previewLastPlacement"));
  let previewRightRatio = getSetting("previewRightRatio");
  let previewVerticalRatio = getSetting("previewVerticalRatio");

  let previewDocument: (PreviewDocument & { externalAdapter?: ExternalPreviewAdapter; rangeReset?: boolean; binaryMemory?: boolean }) | null = null;
  const dynamicHtmlByTab = new Map<string, string | null>();
  let gitPreviewTarget: (GitPreviewTarget & { token: string }) | null = null;
  let gitSelectionGeneration = 0;
  let previewRequestGeneration = 0;
  const previewReplacementLifecycle = createPreviewReplacementLifecycle();
  const externalPreviewOutputLifecycle = createExternalPreviewOutputLifecycle(cleanupExternalPreviewOutput);
  let externalPreviewRequestId: string | null = null;
  let openingPreviewRequestGeneration: number | null = null;
  let externalPreviewRefreshPending = false;
  let displayedExternalPreviewSource: string | null = null;
  let displayedExternalPreviewKind: api.ExternalPreviewSourceKind | null = null;
  let externalPreviewSaving = false;
  let pendingPreviewClear: Promise<void> = Promise.resolve();

  function cleanupExternalPreviewOutput(path: string | null) {
    if (!path) return;
    void api.externalPreviewCleanup(path).catch((error) => {
      console.warn("外部プレビューの一時生成物を削除できませんでした", error);
    });
  }

  function cancelPendingExternalPreviewRequest() {
    const oldRequestId = externalPreviewRequestId;
    externalPreviewRequestId = null;
    if (!oldRequestId) return;
    void api.externalPreviewCancel(oldRequestId).catch((error) => {
      console.warn("外部プレビューの実行を取り消せませんでした", error);
    });
  }

  function clearDisplayedExternalPreviewOutput() {
    displayedExternalPreviewSource = null;
    displayedExternalPreviewKind = null;
    externalPreviewSaving = false;
    host.getInlinePreview()?.setExternalOutputPath(null);
    host.getInlinePreview()?.setExternalSaveState(null, false);
    externalPreviewOutputLifecycle.replaceDisplayedOutput(null);
  }

  function clearExternalPreviewOutput() {
    cancelPendingExternalPreviewRequest();
    openingPreviewRequestGeneration = null;
    host.getInlinePreview()?.setPreviewStatus(null);
    clearDisplayedExternalPreviewOutput();
  }

  function invalidatePreviewRequest(clearSelection = true) {
    previewRequestGeneration++;
    clearExternalPreviewOutput();
    if (!clearSelection) return;
    previewDocument = null;
    host.getEditingStatusbar().setPreviewFormat(null);
  }

  function clearPreview(session: Readonly<DocumentSession>) {
    const inlinePreview = host.getInlinePreview();
    const retiredOutputPath = externalPreviewOutputLifecycle.displayedOutputPath();
    previewReplacementLifecycle.finish(previewRequestGeneration);
    previewRequestGeneration++;
    openingPreviewRequestGeneration = null;
    cancelPendingExternalPreviewRequest();
    inlinePreview.setPreviewStatus(null);
    inlinePreview.setPendingExternalOutputPath(null);
    inlinePreview.setSourcePath(null, session.archivePath, session.archiveEntry);
    previewDocument = null;
    previewFullscreen = false;
    previewFullscreenTabId = null;
    host.getEditingStatusbar().setPreviewFormat(null);
    pendingPreviewClear = inlinePreview.clear().then(() => {
      if (retiredOutputPath && externalPreviewOutputLifecycle.displayedOutputPath() === retiredOutputPath
        && !inlinePreview.mayReferenceExternalOutputPath(retiredOutputPath)) clearDisplayedExternalPreviewOutput();
    });
    if (!previewAvailable) clearDisplayedExternalPreviewOutput();
  }

  function handleEnabledStandardPreviewsChange(enabled: EnabledStandardPreviews) {
    host.getInlinePreview().setEnabledStandardPreviews(enabled);
    if (previewDocument && !previewDocument.externalAdapter && !isStandardPreviewEnabled(previewDocument.format, enabled)) {
      if (previewDocument.format === "git") gitPreviewTarget = null;
      clearPreview(host.getDoc().current);
      void host.getEditor().cancelPendingTextViewerOpens();
      host.updatePreviewVisibility();
    }
  }

  function selectPreviewPlacement(placement?: PreviewPlacement) {
    previewPlacement = placement ?? resolvePreviewPlacement(getSetting("previewOpenPlacement"), getSetting("previewLastPlacement"));
    if (getSetting("previewLastPlacement") !== previewPlacement) setSetting("previewLastPlacement", previewPlacement);
  }

  function closePreview(returnFocusToOpenButton = false) {
    if (!host.isPreviewShown()) return;
    const editor = host.getEditor();
    const doc = host.getDoc();
    ++gitSelectionGeneration;
    if (editor.resetPreviewRange() && previewDocument) previewDocument.rangeReset = true;
    if (previewReplacementLifecycle.isReplacing() || externalPreviewRefreshPending) {
      clearPreview(doc.current);
      host.runBackground("プレビューの表示待ちを取り消せませんでした", () => editor.cancelPendingTextViewerOpens());
    }
    if (gitPreviewTarget && previewReplacementLifecycle.isReplacing()) clearPreview(doc.current);
    previewCollapsed = true;
    if (gitPreviewTarget) {
      gitPreviewTarget.collapsed = true;
      invalidatePreviewRequest(false);
      host.runBackground("プレビューの表示待ちを取り消せませんでした", () => editor.cancelPendingTextViewerOpens());
    }
    previewFullscreen = false;
    previewFullscreenTabId = null;
    host.updatePreviewVisibility();
    if (returnFocusToOpenButton) {
      host.focusPreviewOpenButton(previewPlacement);
    }
  }

  function openPreview(placement?: PreviewPlacement) {
    if (host.isPreviewShown()) {
      if (!placement || placement === previewPlacement) { closePreview(); return; }
      selectPreviewPlacement(placement);
      host.updatePreviewVisibility();
      return;
    }
    if (privacyMode) return;
    const doc = host.getDoc();
    if (previewDocument && !previewDocument.externalAdapter
      && (previewDocument.format === "markdown" || previewDocument.format === "csv" || previewDocument.format === "html" || previewDocument.format === "binary")) {
      openPreviewFormat(doc.current, previewDocument.path, previewDocument.format, null, { placement });
      return;
    }
    if (previewDocument?.rangeReset) {
      openPreviewFormat(doc.current, previewDocument.path, previewDocument.format, null, { keepPreviewRange: true, placement, externalAdapter: previewDocument.externalAdapter });
      return;
    }
    if (gitPreviewTarget && (!previewAvailable || previewDocument?.format !== "git")) {
      gitPreviewTarget.collapsed = false;
      openPreviewFormat(doc.current, gitPreviewTarget.path, "git", null, { placement });
      return;
    }
    if (!previewAvailable) {
      const session = doc.current;
      const path = documentPathOf(session);
      const classificationPath = classificationPathOf(session);
      const enabledStandardPreviews = getSetting("enabledStandardPreviews");
      const standardFormat = viewerFormatForAutomaticPreview(
        classificationPath,
        enabledStandardPreviews,
        session.isBinary,
      );
      const adapter = externalPreviewAdapterForPath(
        classificationPath,
        getSetting("externalPreviewAdapters"),
        getSetting("externalPreviewAdapterSelections"),
      );
      const selection = previewSelectionForAdapter(adapter, standardFormat !== null);
      if (adapter && selection === "external" && externalPreviewInputPath(session)) {
        openPreviewFormat(
          session,
          path,
          adapter.outputFormat === "svg" ? "image" : "html",
          null,
          { sqliteMismatch: "clear", externalAdapter: adapter, placement },
        );
        return;
      }
      const resolved = resolvePreviewToggleTarget(classificationPath, enabledStandardPreviews, session.isBinary);
      if (resolved.format) {
        openPreviewFormat(session, path, resolved.format, null, { placement });
      } else if (resolved.disabledReasonFormat) {
        host.getEditingStatusbar().notify(`${viewerFormatSpec(resolved.disabledReasonFormat).settingsLabel} プレビューは設定で無効になっています`);
      }
      return;
    }
    selectPreviewPlacement(placement);
    previewCollapsed = false;
    if (gitPreviewTarget) gitPreviewTarget.collapsed = false;
    host.updatePreviewVisibility();
    if (shouldResendPreviewOnRestore(previewDocument?.format ?? null)) host.getInlinePreview().resend(true);
  }

  function openPreviewFormat(
    session: Readonly<DocumentSession>,
    path: string,
    format: api.ViewerFormat,
    fragment: string | null = null,
    options: OpenPreviewFormatOptions = {},
  ) {
    const inlinePreview = host.getInlinePreview();
    const editor = host.getEditor();
    const editingStatusbar = host.getEditingStatusbar();
    const {
      sqliteMismatch = "markdown",
      keepPreviewRange = false,
      keepCurrentUntilOpened = false,
      errorTitle = "ビューを表示できませんでした",
      externalAdapter,
    } = options;
    if (externalAdapter && previewReplacementLifecycle.isReplacing()
      && previewDocument?.externalAdapter?.id === externalAdapter.id
      && isCurrentPreviewDocument(previewDocument, host.getTabs()?.state.activeId ?? null, path)) return;
    const sourceSelection = editor.captureViewState();
    if (options.placement || !previewAvailable || previewCollapsed) {
      selectPreviewPlacement(options.placement);
    }
    openingPreviewRequestGeneration = null;
    cancelPendingExternalPreviewRequest();
    const previousPreviewDocument = keepCurrentUntilOpened ? previewDocument : null;
    const document: PreviewDocument & { externalAdapter?: ExternalPreviewAdapter; binaryMemory?: boolean } = {
      ownerTabId: host.getTabs()?.state.activeId ?? null,
      path,
      format,
    };
    if (externalAdapter) document.externalAdapter = externalAdapter;
    const requestGeneration = ++previewRequestGeneration;
    const pendingViewerOpenCancellation = previewReplacementLifecycle.begin(
      requestGeneration,
      async () => {
        await pendingPreviewClear;
        await editor.cancelPendingTextViewerOpens();
      },
    );
    const pendingContentClear = keepCurrentUntilOpened ? Promise.resolve() : inlinePreview.clear();
    const isCurrentRequest = () => requestGeneration === previewRequestGeneration
      && document.ownerTabId === (host.getTabs()?.state.activeId ?? null)
      && document.path === (format === "git" ? gitPreviewTarget?.path : documentPathOf(host.getDoc().current));
    previewDocument = document;
    openingPreviewRequestGeneration = requestGeneration;
    const initialStatus = {
      kind: externalAdapter ? "external" : "standard",
      message: externalAdapter
        ? keepCurrentUntilOpened && externalPreviewOutputLifecycle.displayedOutputPath()
          ? getSetting("trustedExternalPreviewAdapterIds").includes(externalAdapter.id)
            ? "更新中…"
            : "実行確認待ち…"
          : "読み込み中…"
        : "読み込み中…",
      busy: true,
    } as const;
    inlinePreview.setPreviewStatus(initialStatus);
    previewCollapsed = false;
    host.updatePreviewVisibility();
    const restoreAfterDecline = () => {
      if (!isCurrentRequest()) return;
      previewDocument = previousPreviewDocument;
      inlinePreview.setPreviewStatus(displayedExternalPreviewSource
        ? { kind: "external", busy: false, message: displayedExternalPreviewSource }
        : null);
      inlinePreview.setExternalSaveState(displayedExternalPreviewKind, externalPreviewSaving);
      if (!previousPreviewDocument) clearPreview(session);
    };
    host.runBackground(errorTitle, async () => {
      const started = performance.now();
      let requestId: string | null = null;
      let generatedOutputPath: string | null = null;
      let resolvedExternalKind: api.ExternalPreviewSourceKind = "temporary";
      let displayAttemptFailed = false;
      try {
        await pendingViewerOpenCancellation;
        await pendingContentClear;
        if (!isCurrentRequest()) return;
        if (!keepCurrentUntilOpened) clearDisplayedExternalPreviewOutput();
        inlinePreview.setPreviewStatus(initialStatus);
        let resolvedFormat = format;
        let effectiveExtension = session.effectiveExtension;
        if (externalAdapter) {
          const inputPath = externalPreviewInputPath(session);
          if (!inputPath) throw new Error("外部プレビューは保存済みの通常ファイルだけに対応しています");
          const parsedArgs = parseExternalPreviewArguments(externalAdapter.args);
          const resolved = keepCurrentUntilOpened
            ? null
            : await api.externalPreviewResolve({
              adapterId: externalAdapter.id,
              inputPath,
              executable: externalAdapter.command,
              args: parsedArgs,
              outputFormat: externalAdapter.outputFormat,
              outputMode: externalPreviewOutputMode(externalAdapter),
            });
          if (!isCurrentRequest()) return;
          if (resolved) {
            resolvedExternalKind = resolved.kind;
            if (resolved.kind === "sibling" && externalAdapter.outputFormat === "html") {
              const existingKey = resolved.outputPath.replaceAll("/", "\\").toLowerCase();
              if (!confirmedExistingPreviewHtmlPaths.has(existingKey)) {
                const approved = await host.confirmMessage(
                  "既存の外部HTMLプレビューの表示確認",
                  "同じフォルダにある既存のHTMLファイルを外部プレビューとして表示します。このHTML内のスクリプトが実行されます。信頼できるファイルの場合だけ続行してください。\n\n"
                    + "ファイル: " + resolved.outputPath,
                  "信頼して表示",
                );
                if (!approved || !isCurrentRequest()) {
                  restoreAfterDecline();
                  return;
                }
                confirmedExistingPreviewHtmlPaths.add(existingKey);
              }
            }
            generatedOutputPath = resolved.outputPath;
            const navigateSource = await editor.createExternalSourceNavigator(() =>
              document.ownerTabId === (host.getTabs()?.state.activeId ?? null)
              && document.path === documentPathOf(host.getDoc().current));
            if (!isCurrentRequest()) return;
            inlinePreview.setExternalSourceNavigator(generatedOutputPath, navigateSource);
          } else {
            resolvedExternalKind = "temporary";
            if (!getSetting("trustedExternalPreviewAdapterIds").includes(externalAdapter.id)) {
              inlinePreview.setPreviewStatus({ kind: "external", message: "実行確認待ち…", busy: true });
              const isSelectedAdapterCurrent = () => {
                const classificationPath = classificationPathOf(session);
                const selectedAdapter = externalPreviewAdapterForPath(
                  classificationPath,
                  getSetting("externalPreviewAdapters"),
                  getSetting("externalPreviewAdapterSelections"),
                );
                return selectedAdapter !== null
                  && selectedAdapter.id === externalAdapter.id
                  && selectedAdapter.command === externalAdapter.command
                  && selectedAdapter.args === externalAdapter.args
                  && previewSelectionForAdapter(
                    selectedAdapter,
                    viewerFormatForAutomaticPreview(classificationPath) !== null,
                  ) === "external";
              };
              const approved = await host.confirmMessage(
                "外部プレビューの実行確認",
                "実行を許可すると、実行ファイルまたは引数を編集するまで確認を省略します。信頼できる場合だけ続行してください。\n\n"
                  + "実行ファイル: " + externalAdapter.command + "\n引数: " + externalAdapter.args,
                "信頼して実行",
              );
              if (!approved || !isCurrentRequest() || !isSelectedAdapterCurrent()) {
                restoreAfterDecline();
                return;
              }
              setSetting("trustedExternalPreviewAdapterIds", [
                ...getSetting("trustedExternalPreviewAdapterIds"),
                externalAdapter.id,
              ]);
              await flushSettings();
              if (!isCurrentRequest() || !isSelectedAdapterCurrent()) {
                restoreAfterDecline();
                return;
              }
            }
            inlinePreview.setPreviewStatus({
              kind: "external",
              message: externalPreviewOutputLifecycle.displayedOutputPath() ? "更新中…" : "変換中…",
              busy: true,
            });
            requestId = window.crypto.randomUUID();
            externalPreviewRequestId = requestId;
            const navigateSource = await editor.createExternalSourceNavigator(() =>
              document.ownerTabId === (host.getTabs()?.state.activeId ?? null)
              && document.path === documentPathOf(host.getDoc().current));
            if (!isCurrentRequest()) return;
            generatedOutputPath = await api.externalPreviewGenerate(
              {
                adapterId: externalAdapter.id,
                inputPath,
                executable: externalAdapter.command,
                args: parsedArgs,
                outputFormat: externalAdapter.outputFormat,
                outputMode: externalPreviewOutputMode(externalAdapter),
                requestId,
                workRoot: getSetting("externalPreviewTemporaryDirectory"),
              },
              externalPreviewOutputLifecycle.displayedOutputPath(),
            );
            if (externalPreviewRequestId === requestId) externalPreviewRequestId = null;
            if (!isCurrentRequest()) {
              externalPreviewOutputLifecycle.discardGeneratedOutput(
                generatedOutputPath,
                inlinePreview.mayReferenceExternalOutputPath(generatedOutputPath),
              );
              return;
            }
            inlinePreview.setExternalSourceNavigator(generatedOutputPath, navigateSource);
          }
          host.setExternalPreviewLog(null);
          inlinePreview.setPreviewStatus({ message: "読み込み中…", busy: true });
          resolvedFormat = externalAdapter.outputFormat === "svg" ? "image" : "html";
          effectiveExtension = null;
        }
        if (format === "sqlite") {
          const action = await resolveSqlitePreviewAction(
            sqlitePreviewSourcePath(session),
            sqliteMismatch,
            api.probeSqlitePreview,
          );
          if (!isCurrentRequest()) return;
          if (action === "keep") {
            previewDocument = previousPreviewDocument;
            inlinePreview.setPreviewStatus(null);
            return;
          }
          if (action === "clear") {
            clearPreview(session);
            return;
          }
          if (action === "markdown") {
            if (!isStandardPreviewEnabled("markdown", getSetting("enabledStandardPreviews"))) {
              clearPreview(session);
              editingStatusbar.notify(`${viewerFormatSpec("markdown").settingsLabel} プレビューは設定で無効になっています`);
              return;
            }
            resolvedFormat = action;
            document.format = action;
            effectiveExtension = null;
          }
        }
        if (!isCurrentRequest()) return;
        const binaryMemory = resolvedFormat === "binary" && isBinaryMemorySource(session);
        if (resolvedFormat === "binary") document.binaryMemory = binaryMemory;
        inlinePreview.setHtmlMode(document.ownerTabId !== null
          && dynamicHtmlByTab.get(document.ownerTabId) === document.path);
        const diffFolderDraft = resolvedFormat === "diff"
          && isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot });
        inlinePreview.setDiffInitialState(
          resolvedFormat === "diff" ? (options.diffTargetPath ?? null) : null,
          resolvedFormat === "diff" ? (options.diffDocError ?? diffDocumentUnavailableError(session)) : null,
        );
        inlinePreview.setSourcePath(
          resolvedFormat === "git"
            ? path
            : binaryMemory || diffFolderDraft
              ? null
              : sourcePathForViewer(resolvedFormat, session.savePath, session.displayPath),
          resolvedFormat === "git" || binaryMemory ? null : session.archivePath,
          resolvedFormat === "git" || binaryMemory ? null : session.archiveEntry,
          resolvedFormat === "git" || binaryMemory ? null : effectiveExtension,
        );
        inlinePreview.setPendingExternalOutputPath(generatedOutputPath);
        openingPreviewRequestGeneration = requestGeneration;
        const openedLabel = await editor.openTextViewer(
          resolvedFormat,
          keepPreviewRange,
          resolvedFormat === "sqlite",
          true,
          generatedOutputPath,
          isCurrentRequest,
          sourceSelection,
          binaryMemory,
        );
        if (!isCurrentRequest()) {
          if (generatedOutputPath) {
            externalPreviewOutputLifecycle.discardGeneratedOutput(
              generatedOutputPath,
              inlinePreview.mayReferenceExternalOutputPath(generatedOutputPath),
            );
          }
          return;
        }
        if (openedLabel === null || !previewReplacementLifecycle.isActive(openedLabel)) {
          if (externalAdapter) {
            displayAttemptFailed = true;
            throw new Error("外部プレビューの表示を完了できませんでした");
          }
          throw new Error("プレビューの表示を完了できませんでした");
        }

        if (!isCurrentRequest()) return;
        if (generatedOutputPath) {
          if (!externalPreviewOutputLifecycle.replaceDisplayedOutput(generatedOutputPath, isCurrentRequest)) {
            externalPreviewOutputLifecycle.discardGeneratedOutput(
              generatedOutputPath,
              inlinePreview.mayReferenceExternalOutputPath(generatedOutputPath),
            );
            return;
          }
          displayedExternalPreviewKind = resolvedExternalKind;
          inlinePreview.setExternalOutputPath(generatedOutputPath);
          inlinePreview.setExternalSaveState(resolvedExternalKind, false);
        } else {
          clearDisplayedExternalPreviewOutput();
        }
        previewDocument = document;
        if (resolvedFormat === "git" && gitPreviewTarget?.collapsed) {
          previewCollapsed = true;
          host.updatePreviewVisibility();
        }
        displayedExternalPreviewSource = generatedOutputPath && resolvedExternalKind === "sibling"
          ? `同じフォルダの ${basename(generatedOutputPath)} を表示中` : null;
        inlinePreview.setPreviewStatus(displayedExternalPreviewSource
          ? { kind: "external", busy: false, message: displayedExternalPreviewSource }
          : null);
        editingStatusbar.setPreviewFormat(resolvedFormat);
        inlinePreview.syncCsvEditState();
        if (fragment !== null && resolvedFormat === "markdown") inlinePreview.setMarkdownFragment(fragment);
      } catch (error) {
        if (requestId && externalPreviewRequestId === requestId) cancelPendingExternalPreviewRequest();
        if (generatedOutputPath) {
          if (displayAttemptFailed && resolvedExternalKind === "temporary"
            && generatedOutputPath !== externalPreviewOutputLifecycle.displayedOutputPath()) {
            void api.externalPreviewDiscard(generatedOutputPath).catch((discardError) => {
              console.warn("表示に失敗した外部プレビューの一時生成物を削除できませんでした", discardError);
            });
          } else {
            externalPreviewOutputLifecycle.discardGeneratedOutput(
              generatedOutputPath,
              inlinePreview.mayReferenceExternalOutputPath(generatedOutputPath),
            );
          }
        }
        throw error;
      } finally {
        performance.measure(externalAdapter ? "wasabipad: external preview" : "wasabipad: standard preview", {
          start: started, end: performance.now(),
        });
        if (isCurrentRequest()) inlinePreview.setPendingExternalOutputPath(externalPreviewOutputLifecycle.displayedOutputPath());
        previewReplacementLifecycle.finish(requestGeneration);
        if (openingPreviewRequestGeneration === requestGeneration) openingPreviewRequestGeneration = null;
        if (requestId && externalPreviewRequestId === requestId) externalPreviewRequestId = null;
      }
    }, async (error) => {
      if (!isCurrentRequest()) return;
      const detail = error instanceof Error ? error.message : String(error);
      if (!externalAdapter) {
        previewDocument = previousPreviewDocument ?? document;
        inlinePreview.setPreviewStatus({
          kind: previousPreviewDocument?.externalAdapter && externalPreviewOutputLifecycle.displayedOutputPath()
            ? "external" : "standard",
          message: "読み込み失敗: " + detail, busy: false,
        });
        await host.reportBackgroundError(errorTitle, error);
        return;
      }
      host.setExternalPreviewLog(detail);
      inlinePreview.setPreviewStatus({
        kind: "external",
        message: [displayedExternalPreviewSource,
          "変換失敗: " + detail + "\n「更新」から再試行できます。ログは上部の「実行ログ」から確認できます。"]
          .filter(Boolean).join("\n"),
        busy: false,
        error: true,
      });
    });
  }

  async function openGitPreview(relPath: string) {
    const enabledStandardPreviews = getSetting("enabledStandardPreviews");
    if (!isStandardPreviewEnabled("git", enabledStandardPreviews)) {
      host.getEditingStatusbar().notify(`${viewerFormatSpec("git").settingsLabel} プレビューは設定で無効になっています`);
      return;
    }
    const generation = ++gitSelectionGeneration;
    const session = host.getDoc().current;
    if (!session.folderRoot) return;
    const tabs = host.getTabs();
    const owner = tabs?.state.activeId;
    const documentPath = documentPathOf(session);
    const path = await joinPath(session.folderRoot, relPath);
    if (generation !== gitSelectionGeneration || host.getTabs()?.state.activeId !== owner || documentPathOf(host.getDoc().current) !== documentPath) return;
    const autoOpen = isStandardPreviewAutoOpenEnabled(
      "git",
      enabledStandardPreviews,
      getSetting("autoOpenStandardPreviews"),
    );
    if (!autoOpen) {
      gitPreviewTarget = { path, documentPath, collapsed: true, token: window.crypto.randomUUID() };
      clearPreview(session);
      previewCollapsed = true;
      host.updatePreviewVisibility();
      return;
    }
    if (gitPreviewTarget?.path === path) {
      gitPreviewTarget.collapsed = false;
      if (!host.isPreviewShown()) openPreview();
      return;
    }
    gitPreviewTarget = { path, documentPath, collapsed: false, token: window.crypto.randomUUID() };
    openPreviewFormat(session, path, "git");
  }

  async function navigateTreeEntry(relPath: string, openAs?: api.OpenAs) {
    ++gitSelectionGeneration;
    const target = gitPreviewTarget;
    const tabs = host.getTabs()!;
    const owner = tabs.state.activeId;
    const opened = await tabs.navigateEntry(relPath, openAs);
    if (opened && target && owner === tabs.state.activeId && gitPreviewTarget === target) {
      gitPreviewTarget = null;
      syncPreviewDocument(host.getDoc().current, true);
    }
    return opened;
  }

  function syncPreviewDocument(session: Readonly<DocumentSession>, force = false, fragment: string | null = null) {
    const path = documentPathOf(session);
    const activeTabId = host.getTabs()?.state.activeId ?? null;
    const enabledStandardPreviews = getSetting("enabledStandardPreviews");
    const autoOpenStandardPreviews = getSetting("autoOpenStandardPreviews");
    if (gitPreviewTarget) {
      if (!isStandardPreviewEnabled("git", enabledStandardPreviews)) {
        gitPreviewTarget = null;
      } else if (gitPreviewTarget.documentPath === path) {
        if (!gitPreviewTarget.collapsed && !isCurrentPreviewDocument(previewDocument, activeTabId, gitPreviewTarget.path)) {
          openPreviewFormat(session, gitPreviewTarget.path, "git");
        }
        return;
      } else {
        gitPreviewTarget = null;
      }
    }
    if (previewDocument?.format === "video" && !isCurrentPreviewDocument(previewDocument, activeTabId, path)) {
      host.getInlinePreview().setVisibility(false, true);
    }
    const classificationPath = classificationPathOf(session);
    const enabledStandardFormat = viewerFormatForAutomaticPreview(
      classificationPath,
      enabledStandardPreviews,
      session.isBinary,
    );
    const explicitFormatOpen = session.effectiveExtension !== null && !isArchiveFormat(session.effectiveExtension);
    const standardFormat = explicitFormatOpen
      ? enabledStandardFormat
      : viewerFormatForAutomaticPreview(
        classificationPath,
        enabledStandardPreviews,
        session.isBinary,
        autoOpenStandardPreviews,
      );
    if (
      (standardFormat === "csv" || standardFormat === "markdown" || standardFormat === "html")
      && (session.isHuge || session.byteLen > 10 * 1024 * 1024)
    ) {
      clearPreview(session);
      return;
    }
    if (standardFormat === "video" && (session.archivePath !== null || session.archiveEntry !== null)) {
      clearPreview(session);
      return;
    }
    const externalAdapter = externalPreviewAdapterForPath(
      classificationPath,
      getSetting("externalPreviewAdapters"),
      getSetting("externalPreviewAdapterSelections"),
    );
    const externalSelection = previewSelectionForAdapter(externalAdapter, enabledStandardFormat !== null);
    if (previewAvailable
      && externalAdapter
      && externalSelection === "external"
      && externalPreviewInputPath(session)) {
      if (!force && isCurrentPreviewDocument(previewDocument, activeTabId, path)) return;
      openPreviewFormat(
        session,
        path,
        externalAdapter.outputFormat === "svg" ? "image" : "html",
        fragment,
        { sqliteMismatch: "clear", externalAdapter },
      );
      return;
    }
    const format = effectivePreviewFormat(
      path,
      standardFormat,
      activeTabId,
      previewDocument,
    );
    if (previewFullscreen && !shouldKeepPreviewFullscreen(
      previewFullscreenTabId,
      activeTabId,
      format !== null,
    )) {
      previewFullscreen = false;
      previewFullscreenTabId = null;
    }
    const isAssetPreview = isAssetViewerFormat(format);
    if (format === "sqlite" && !sqlitePreviewSourcePath(session)) {
      clearPreview(session);
      return;
    }
    const binarySourceChanged = shouldReopenBinaryPreviewOnSourceChange(
      format,
      previewDocument,
      isBinaryMemorySource(session),
      previewCollapsed || privacyMode,
    );
    if (!force && !binarySourceChanged && isCurrentPreviewDocument(previewDocument, activeTabId, path) && (!isAssetPreview || format === "video")) return;
    if (!format) {
      clearPreview(session);
      return;
    }
    openPreviewFormat(session, path, format, fragment, {
      sqliteMismatch: format === "sqlite" ? "clear" : "markdown",
    });
  }

  async function saveCurrentExternalPreview() {
    if (externalPreviewSaving || previewReplacementLifecycle.isReplacing() || externalPreviewRefreshPending) return;
    const opened = previewDocument;
    const adapter = opened?.externalAdapter;
    const outputPath = externalPreviewOutputLifecycle.displayedOutputPath();
    const doc = host.getDoc();
    const tabs = host.getTabs()!;
    const inlinePreview = host.getInlinePreview();
    const inputPath = externalPreviewInputPath(doc.current);
    if (!opened || !adapter || !outputPath || !inputPath
      || displayedExternalPreviewKind !== "temporary"
      || !isCurrentPreviewDocument(opened, tabs.state.activeId, documentPathOf(doc.current))) return;

    const saveGeneration = previewRequestGeneration;
    const isSameSaveTarget = () => saveGeneration === previewRequestGeneration
      && previewDocument === opened
      && displayedExternalPreviewKind === "temporary"
      && externalPreviewOutputLifecycle.displayedOutputPath() === outputPath
      && externalPreviewInputPath(doc.current) === inputPath;

    externalPreviewSaving = true;
    inlinePreview.setExternalSaveState("temporary", true);
    try {
      let outcome = await api.externalPreviewSave(inputPath, outputPath, adapter.outputFormat, false);
      if (!isSameSaveTarget()) return;
      if (outcome.kind === "overwriterequired") {
        const approved = await host.confirmMessage(
          "保存済み外部プレビューの上書き確認",
          "すでに保存済み外部プレビューが存在します。上書き保存しますか？\n\n保存先: " + outcome.directory_path,
          "上書き保存",
        );
        if (!approved || !isSameSaveTarget()) return;
        outcome = await api.externalPreviewSave(inputPath, outputPath, adapter.outputFormat, true);
        if (!isSameSaveTarget()) return;
      }
      if (outcome.kind === "saved") {
        displayedExternalPreviewKind = "saved";
        externalPreviewOutputLifecycle.adoptSavedOutputPath(outcome.output_path);
        inlinePreview.promoteSavedExternalOutputPath(outputPath, outcome.output_path);
        if (doc.current.folderRoot) void host.getSidebar()?.refreshFolderEntries();
        host.notify("外部プレビューを保存しました");
      }
    } finally {
      externalPreviewSaving = false;
      if (saveGeneration === previewRequestGeneration && previewDocument === opened) {
        inlinePreview.setExternalSaveState(displayedExternalPreviewKind, false);
      }
    }
  }

  async function refreshExternalPreview() {
    if (previewReplacementLifecycle.isReplacing() || externalPreviewRefreshPending) return;
    const opened = previewDocument;
    const adapter = opened?.externalAdapter;
    const doc = host.getDoc();
    const tabs = host.getTabs()!;
    if (!opened || !adapter
      || !isCurrentPreviewDocument(opened, tabs.state.activeId, documentPathOf(doc.current))) return;

    const refreshGeneration = previewRequestGeneration;
    externalPreviewRefreshPending = true;
    try {
      if (doc.current.dirty) {
        const save = await host.confirmMessage(
          "外部プレビューを更新",
          "未保存の編集を保存してからプレビューを更新しますか？",
          "保存して更新",
        );
        if (!save || previewDocument !== opened || refreshGeneration !== previewRequestGeneration) return;
        if (!await doc.save() || doc.current.dirty) return;
      }

      if (refreshGeneration !== previewRequestGeneration || previewDocument !== opened
        || !isCurrentPreviewDocument(opened, tabs.state.activeId, documentPathOf(doc.current))) return;
      openPreviewFormat(doc.current, documentPathOf(doc.current), opened.format, null, {
        keepPreviewRange: true,
        keepCurrentUntilOpened: true,
        errorTitle: "外部プレビューを更新できませんでした",
        externalAdapter: adapter,
      });
    } finally {
      externalPreviewRefreshPending = false;
    }
  }

  const inlinePreviewPorts: InlinePreviewPorts = {
    onClose: closePreview,
    onHtmlModeChange: (dynamic) => {
      const opened = previewDocument;
      const owner = host.getTabs()?.state.activeId;
      if (!opened || !owner || previewReplacementLifecycle.isReplacing()
        || !isCurrentPreviewDocument(opened, owner, documentPathOf(host.getDoc().current))) return;
      if (dynamic) dynamicHtmlByTab.set(owner, opened.path);
      else dynamicHtmlByTab.delete(owner);
    },
    onRevealExternalOutput: () => host.runBackground("生成結果のフォルダを開けませんでした", async () => {
      const path = externalPreviewOutputLifecycle.displayedOutputPath();
      if (!previewDocument?.externalAdapter || !path) return;
      await host.revealInExplorer(path, false);
    }),
    onRefresh: () => host.runBackground("プレビューを更新できませんでした", () => {
      if (previewDocument?.format === "git") host.getInlinePreview().refreshGit();
      else if (previewDocument?.format === "video") host.getInlinePreview().resend();
      else return refreshExternalPreview();
      return undefined;
    }),
    onGitOpenFile: (path, commit, file) => host.runBackground("現在の作業ファイルを開けませんでした", async () => {
      const target = gitPreviewTarget;
      const tabs = host.getTabs()!;
      const owner = tabs.state.activeId;
      if (!target || target.path !== path) return;
      const generation = gitSelectionGeneration;
      const currentPath = await api.resolveGitWorktreeFile(path, commit, file);
      if (gitPreviewTarget !== target || tabs.state.activeId !== owner || generation !== gitSelectionGeneration) return;
      await tabs.openInNewTab(currentPath);
    }),
    onAvailabilityChange: (available, label) => {
      if (available) {
        previewReplacementLifecycle.onAvailable(
          label,
          openingPreviewRequestGeneration,
          invalidatePreviewRequest,
        );
      } else {
        const isActiveView = previewReplacementLifecycle.onUnavailable(
          label,
          previewRequestGeneration,
          invalidatePreviewRequest,
        );
        if (!isActiveView) return;
      }
      previewAvailable = available;
      if (available && !privacyMode) previewCollapsed = false;
      host.updatePreviewVisibility();
    },
    onExternalOutputReleased: (path) => externalPreviewOutputLifecycle.discardGeneratedOutput(path),
    onExternalPreference: async (key, value, isCurrent) => {
      if (!isCurrent()) return null;
      if (value === undefined) {
        await flushSettings();
        const preferences = getSetting("externalPreviewPreferences");
        return Object.hasOwn(preferences, key) ? preferences[key] : null;
      }
      setSetting("externalPreviewPreferences", { ...getSetting("externalPreviewPreferences"), [key]: value });
      await flushSettings();
      return value;
    },
    onFormatChange: (format) => {
      if (!isStandardPreviewEnabled(format, getSetting("enabledStandardPreviews"))) {
        host.getEditingStatusbar().notify(`${viewerFormatSpec(format).settingsLabel} プレビューは設定で無効になっています`);
        return;
      }
      const session = host.getDoc().current;
      openPreviewFormat(
        session,
        documentPathOf(session),
        format,
        null,
        { sqliteMismatch: "keep", keepPreviewRange: true, errorTitle: "ビューを切り替えられませんでした" },
      );
    },
    onDelimiterChange: (delimiter) => host.getInlinePreview().setDelimiter(delimiter),
    canEditCsv: () => !host.getDoc().current.readOnly && previewDocument?.format === "csv"
      && isCurrentPreviewDocument(previewDocument, host.getTabs()?.state.activeId ?? null, documentPathOf(host.getDoc().current)),
    onCsvEdit: async (row, line, start, end, text) => {
      const target = previewDocument;
      if (!await host.getEditor().editCsvCell(row, line, start, end, text, () => target === previewDocument
        && isCurrentPreviewDocument(target, host.getTabs()?.state.activeId ?? null, documentPathOf(host.getDoc().current)))) {
        throw new Error("元の文書が変更されました。セルを選び直してください。");
      }
    },
    onCsvSave: () => host.runBackground("保存できませんでした", () => host.saveCurrentDocument()),
    canEditMarkdown: () => !host.getDoc().current.readOnly
      && previewDocument?.format === "markdown"
      && !previewDocument.externalAdapter
      && isCurrentPreviewDocument(previewDocument, host.getTabs()?.state.activeId ?? null, documentPathOf(host.getDoc().current)),
    onMarkdownCommand: (command) =>
      host.runBackground("編集を反映できませんでした", () => host.getEditor().executePreviewCommand(command)),
    onMarkdownSave: (saveAs) =>
      host.runBackground("保存できませんでした", () => host.saveCurrentDocument(saveAs)),
    onFocusChange: (focused) => host.getEditor().setPreviewFocused(focused),
    onFontFamilyChange: (family) => host.getEditor().setFont(family, getSetting("fontSize"), "family"),
    onSelectionChange: (selection) =>
      host.runBackground("エディタの位置を同期できませんでした", () =>
        previewDocument?.format === "markdown" && !previewDocument.externalAdapter
          ? host.getEditor().applyPreviewSelection(selection)
          : host.getEditor().goToPreview(selection)),
    onMarkdownLink: (href, newTab) => {
      const tabs = host.getTabs()!;
      const sourceTabId = previewDocument?.ownerTabId ?? tabs?.state.activeId ?? null;
      return host.runBackground(
        "Markdownリンクを開けませんでした",
        async () => {
          const doc = host.getDoc();
          const sourcePath = previewDocument?.ownerTabId === sourceTabId
            ? sourcePathForViewer(previewDocument.format, doc.current.savePath, doc.current.displayPath)
            : doc.current.savePath;
          const action = markdownLinkActionOf(sourcePath, href, newTab);
          if (action.kind === "external") {
            await api.openExternalUrl(action.href);
            return;
          }
          if (action.kind === "unchanged") return;
          if (action.kind === "unresolved") throw new Error(action.message);
          if (!action.newTab) {
            if (!await host.openPathInTabs(action.path, false)) {
              throw new Error("リンク先ファイルが見つかりません");
            }
            return;
          }
          if (!await tabs.openMarkdownLink(action.path, sourceTabId, action.fragment)) {
            throw new Error("リンク先ファイルが見つかりません");
          }
        },
      );
    },
    onFullscreenChange: () => {
      previewFullscreen = !previewFullscreen;
      previewFullscreenTabId = previewFullscreen ? host.getTabs()?.state.activeId ?? null : null;
      if (previewFullscreen) previewCollapsed = false;
      host.updatePreviewVisibility();
    },
    onMathContextMenu: (latex, clientX, clientY) => {
      const mathCommandServices = {
        ...host.registeredCommandPorts,
        run: (title: string, operation: () => void | Promise<unknown>) => {
          void host.runBackground(title, operation);
        },
      };
      const commandItem = createRegisteredCommandMenu(
        { path: host.getDoc().current.savePath ?? "", value: latex, valueKind: "string" },
        mathCommandServices,
      );
      showMenu(clientX, clientY, [
        {
          label: "LaTeXソースをコピー",
          iconClass: MENU_ICON.copy,
          action: () => {
            void host.runBackground("LaTeXソースをコピーできませんでした", () => writeClipboardText(latex));
          },
        },
        { ...commandItem, sep: true },
      ]);
    },
    onSaveExternalPreview: () => host.runBackground("外部プレビューを保存できませんでした", () => saveCurrentExternalPreview()),
    onError: (error) => host.reportBackgroundError("プレビュー通知を処理できませんでした", error),
  };

  const openViewer: EditorPorts["openViewer"] = async (
    format,
    text,
    selection,
    sqliteHeaderChecked = false,
    externalOutputPath,
    isCurrentRequest = () => true,
  ) => {
    if (openingPreviewRequestGeneration === null && (!previewAvailable || previewCollapsed)) selectPreviewPlacement();
    const doc = host.getDoc();
    const inlinePreview = host.getInlinePreview();
    const session = doc.current;
    const path = documentPathOf(session);
    const ownerTabId = host.getTabs()?.state.activeId ?? null;
    if (format === "git") {
      if (!gitPreviewTarget || !isCurrentRequest()) return null;
      text = JSON.stringify({ token: gitPreviewTarget.token });
      selection = null;
    }
    if (format === "video") {
      if (session.archivePath !== null || session.archiveEntry !== null) return null;
      inlinePreview.setSourcePath(sourcePathForViewer(format, session.savePath, session.displayPath));
    }
    let sqliteRequestGeneration = previewRequestGeneration;
    const isCurrentSqliteRequest = () => sqliteRequestGeneration === previewRequestGeneration
      && ownerTabId === (host.getTabs()?.state.activeId ?? null)
      && path === documentPathOf(host.getDoc().current)
      && isCurrentRequest();
    if (format === "sqlite") {
      const sourcePath = sqlitePreviewSourcePath(session);
      if (!sourcePath) throw new Error("SQLiteプレビューには実ファイルのパスが必要です");
      if (!sqliteHeaderChecked) {
        sqliteRequestGeneration = ++previewRequestGeneration;
        const action = await resolveSqlitePreviewAction(sourcePath, "keep", api.probeSqlitePreview);
        if (action !== "sqlite" || !isCurrentSqliteRequest()) return null;
      } else if (!isCurrentSqliteRequest()) {
        return null;
      }
      inlinePreview.setSourcePath(
        sourcePath,
        session.archivePath,
        session.archiveEntry,
        session.effectiveExtension,
      );
    }
    if (format === "markdown" && openingPreviewRequestGeneration === null) {
      inlinePreview.setSourcePath(
        sourcePathForViewer(format, session.savePath, session.displayPath),
        session.archivePath,
        session.archiveEntry,
        session.effectiveExtension,
      );
    }
    const label = await inlinePreview.open(format, text, selection, externalOutputPath, isCurrentRequest);
    if (!isCurrentRequest()) return null;
    host.getEditingStatusbar().setPreviewFormat(format);
    if (format === "sqlite" && isCurrentSqliteRequest()) {
      previewDocument = { ownerTabId, path, format };
    } else if (openingPreviewRequestGeneration === null
      && isCurrentPreviewDocument(previewDocument, ownerTabId, path)) {
      previewDocument.format = format;
      delete previewDocument.rangeReset;
    } else if (label && openingPreviewRequestGeneration === null
      && ownerTabId === (host.getTabs()?.state.activeId ?? null) && path === documentPathOf(host.getDoc().current)) {
      previewDocument = { ownerTabId, path, format };
    }
    inlinePreview.syncCsvEditState();
    return label;
  };

  return {
    inlinePreviewPorts,
    openViewer,
    getLayoutState: () => ({
      available: previewAvailable,
      collapsed: previewCollapsed,
      privacyMode,
      fullscreen: previewFullscreen,
      placement: previewPlacement,
      rightRatio: previewRightRatio,
      verticalRatio: previewVerticalRatio,
    }),
    setPrivacyMode: (on) => {
      privacyMode = on;
      host.updatePreviewVisibility();
    },
    setLayout: (layout) => {
      previewPlacement = layout.placement;
      previewRightRatio = layout.rightRatio;
      previewVerticalRatio = layout.verticalRatio;
    },
    setRatio: (placement, ratio) => {
      if (placement === "right") previewRightRatio = ratio;
      else previewVerticalRatio = ratio;
      host.updatePreviewVisibility();
    },
    isBlockingLoadingPreview: () => previewDocument?.format === "video" || previewDocument?.format === "git",
    isInlineSearchablePreviewActive: () => !!previewDocument
      && !previewDocument.externalAdapter
      && (previewDocument.format === "office" || previewDocument.format === "binary"),
    handleEnabledStandardPreviewsChange,
    clearPreview,
    clearExternalPreviewOutput,
    openPreviewFormat,
    openGitPreview,
    navigateTreeEntry,
    syncPreviewDocument,
    openPreview,
    closePreview,
    onDocumentChanged: (session, keepViewers = false, fragment = null) => {
      const owner = host.getTabs()?.state.activeId;
      if (owner && dynamicHtmlByTab.get(owner) !== documentPathOf(session)) dynamicHtmlByTab.delete(owner);
      syncPreviewDocument(session, !keepViewers, fragment);
    },
    onTabsChanged: (tabIds) => {
      for (const owner of dynamicHtmlByTab.keys()) {
        if (!tabIds.includes(owner)) dynamicHtmlByTab.delete(owner);
      }
    },
    getGitPreviewPath: () => gitPreviewTarget?.path ?? null,
    resetGitPreview: () => {
      ++gitSelectionGeneration;
      gitPreviewTarget = null;
    },
    restoreGitPreview: (path, session) => {
      const enabled = getSetting("enabledStandardPreviews");
      if (!isStandardPreviewEnabled("git", enabled)) return;
      const autoOpenGit = isStandardPreviewAutoOpenEnabled(
        "git",
        enabled,
        getSetting("autoOpenStandardPreviews"),
      );
      gitPreviewTarget = {
        path,
        documentPath: documentPathOf(session),
        collapsed: !autoOpenGit,
        token: window.crypto.randomUUID(),
      };
      if (autoOpenGit) openPreviewFormat(session, gitPreviewTarget.path, "git");
    },
  };
}
