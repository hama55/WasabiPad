import { joinPath, writeClipboardText } from "../platform";
import * as api from "../api";
import {
  externalPreviewAdapterForPath,
  previewSelectionForAdapter,
} from "../shared/external-preview-adapter-model";
import { createExternalPreviewSession } from "./external-preview-session";
import { isArchiveFormat } from "../generated/Protocol";
import type { InlinePreviewPorts } from "./inline-preview";
import { markdownLinkActionOf } from "./markdown-link-navigation";
import { showMenu } from "../shared/menu";
import { MENU_ICON } from "../shared/menu-icons";
import { basename, comparablePath, isDescendantPath, parentDirectory } from "../shared/path";
import {
  effectivePreviewFormat,
  isCurrentPreviewDocument,
  resolvePreviewPlacement,
  shouldKeepPreviewFullscreen,
  shouldReopenBinaryPreviewOnSourceChange,
  shouldResendPreviewOnRestore,
  type PreviewPlacement,
} from "../shared/preview-layout";
import {
  createPreviewReplacementLifecycle,
} from "./preview-replacement";
import { createRegisteredCommandMenu } from "../settings/registered-command-menu";
import {
  classificationPathOf,
  documentPathOf,
  isFolderDraftInfo,
  type DocumentSession,
} from "../document/session";
import { flushSettings, getSetting, setSetting } from "../settings/settings";
import {
  isAssetViewerFormat,
  isGitPreviewPath,
  isStandardPreviewAutoOpenEnabled,
  isStandardPreviewEnabled,
  resolvePreviewToggleTarget,
  resolveSqlitePreviewAction,
  sourcePathForViewer,
  viewerFormatForAutomaticPreview,
  viewerFormatSpec,
  type EnabledStandardPreviews,
} from "../shared/viewer-formats";
import type { GitPreviewMode, GitPreviewPayloadData, GitPreviewTarget } from "../viewer/viewer-git";
import type {
  ManagedPreviewDocument,
  OpenPreviewFormatOptions,
  PreviewController,
  PreviewControllerHost,
  PreviewDocumentPort,
  PreviewEditorPort,
  PreviewInlineSurfacePort,
  PreviewLayoutState,
  PreviewTabsPort,
} from "./preview-ports";

export type {
  ManagedPreviewDocument,
  OpenPreviewFormatOptions,
  PreviewController,
  PreviewControllerHost,
  PreviewDocumentPort,
  PreviewEditorPort,
  PreviewInlineSurfacePort,
  PreviewLayoutState,
  PreviewTabsPort,
};

import {
  BLOCKING_LOADING_FORMATS,
  INLINE_SEARCHABLE_FORMATS,
  diffDocumentUnavailableError,
  externalPreviewInputPath,
  isAutoPreviewUnsupported,
  isBinaryMemorySource,
  resolvePreviewSource,
  sqlitePreviewSourcePath,
} from "./preview-format-rules";

export {
  diffDocumentUnavailableError,
  externalPreviewInputPath,
  isBinaryMemorySource,
  sqlitePreviewSourcePath,
};

export function createPreviewController(host: PreviewControllerHost): PreviewController {
  let previewAvailable = false;
  let previewCollapsed = false;
  let privacyMode = false;
  let previewFullscreen = false;
  let previewFullscreenTabId: string | null = null;
  let previewPlacement = resolvePreviewPlacement(getSetting("previewOpenPlacement"), getSetting("previewLastPlacement"));
  let previewRightRatio = getSetting("previewRightRatio");
  let previewVerticalRatio = getSetting("previewVerticalRatio");

  let previewDocument: ManagedPreviewDocument | null = null;
  const dynamicHtmlByTab = new Map<string, string | null>();
  let gitPreviewTarget: (GitPreviewTarget & { token: string }) | null = null;
  let gitSelectionGeneration = 0;
  let gitFileProbeGeneration = 0;
  let probedGitFileSourcePath: string | null = null;
  let activeGitFileContext: (api.GitFileTarget & { filePath: string }) | null = null;
  let fileGitPreviewToken: string | null = null;
  let lastSyncedSession: Readonly<DocumentSession> | null = null;
  let previewRequestGeneration = 0;

  function collectWindowDirtyPaths(session: Readonly<DocumentSession>): string[] {
    return session.dirty && session.savePath && session.archivePath === null && session.archiveEntry === null
      ? [session.savePath]
      : [];
  }

  function scopedDirtyFiles(
    session: Readonly<DocumentSession>,
    mode: GitPreviewMode,
    repoRoot: string | null,
    filePath: string | null,
  ): string[] {
    const dirty = collectWindowDirtyPaths(session);
    if (dirty.length === 0) return [];
    if (mode === "file") {
      if (!filePath) return [];
      const target = comparablePath(filePath);
      return dirty.filter((p) => comparablePath(p) === target);
    }
    if (!repoRoot) return [];
    const normalizedRoot = comparablePath(repoRoot);
    return dirty.filter((p) => comparablePath(p) === normalizedRoot || isDescendantPath(p, repoRoot));
  }

  function syncGitDirtyState(session: Readonly<DocumentSession>) {
    const inlinePreview = host.getInlinePreview();
    if (gitPreviewTarget && previewDocument?.format === "git" && previewDocument.gitMode !== "file") {
      inlinePreview.setGitDirtyFiles?.(
        scopedDirtyFiles(session, "repo", parentDirectory(gitPreviewTarget.path), null),
      );
      return;
    }
    if (previewDocument?.format === "git" && previewDocument.gitMode === "file" && activeGitFileContext) {
      inlinePreview.setGitDirtyFiles?.(
        scopedDirtyFiles(session, "file", activeGitFileContext.repoRoot, activeGitFileContext.filePath),
      );
      return;
    }
    inlinePreview.setGitDirtyFiles?.([]);
  }

  function probeGitFileContext(session: Readonly<DocumentSession>, force = false) {
    const inlinePreview = host.getInlinePreview();
    const candidatePath = session.savePath;
    if (
      !candidatePath
      || session.archivePath !== null
      || session.archiveEntry !== null
      || isFolderDraftInfo({ path: session.displayPath, folder_root: session.folderRoot })
      || isGitPreviewPath(candidatePath)
      || !isStandardPreviewEnabled("git", getSetting("enabledStandardPreviews"))
    ) {
      gitFileProbeGeneration++;
      probedGitFileSourcePath = null;
      activeGitFileContext = null;
      inlinePreview.setGitFileAvailable?.(false, null);
      return;
    }
    if (!force && probedGitFileSourcePath !== null && comparablePath(probedGitFileSourcePath) === comparablePath(candidatePath)) {
      inlinePreview.setGitFileAvailable?.(activeGitFileContext !== null, candidatePath);
      return;
    }
    const probeGen = ++gitFileProbeGeneration;
    const ownerTabId = host.getTabs()?.state.activeId ?? null;
    probedGitFileSourcePath = candidatePath;
    activeGitFileContext = null;
    inlinePreview.setGitFileAvailable?.(false, candidatePath);
    if (typeof api.resolveGitFileTarget !== "function") return;
    void api.resolveGitFileTarget(candidatePath).then((target) => {
      if (
        probeGen !== gitFileProbeGeneration
        || ownerTabId !== (host.getTabs()?.state.activeId ?? null)
        || !host.getDoc().current.savePath
        || comparablePath(host.getDoc().current.savePath!) !== comparablePath(candidatePath)
      ) {
        return;
      }
      activeGitFileContext = target ? { ...target, filePath: candidatePath } : null;
      inlinePreview.setGitFileAvailable?.(activeGitFileContext !== null, candidatePath);
    }).catch(() => {
      if (probeGen !== gitFileProbeGeneration) return;
      activeGitFileContext = null;
      inlinePreview.setGitFileAvailable?.(false, candidatePath);
    });
  }
  const previewReplacementLifecycle = createPreviewReplacementLifecycle();
  let openingPreviewRequestGeneration: number | null = null;
  let pendingPreviewClear: Promise<void> = Promise.resolve();

  const externalSession = createExternalPreviewSession({
    getDoc: () => host.getDoc(),
    getTabs: () => host.getTabs(),
    getEditor: () => host.getEditor(),
    getInlinePreview: () => host.getInlinePreview(),
    refreshWorkspaceFolder: host.refreshWorkspaceFolder,
    confirmMessage: (title, message, okLabel) => host.confirmMessage(title, message, okLabel),
    setExternalPreviewLog: (detail) => host.setExternalPreviewLog(detail),
    notify: (text) => host.notify(text),
    getPreviewDocument: () => previewDocument,
    getRequestGeneration: () => previewRequestGeneration,
    isReplacing: () => previewReplacementLifecycle.isReplacing(),
    externalPreviewInputPath,
  });
  const externalPreviewOutputLifecycle = externalSession.outputLifecycle;

  function cancelPendingExternalPreviewRequest() {
    externalSession.cancelPendingRequest();
  }

  function clearDisplayedExternalPreviewOutput() {
    externalSession.clearDisplayedOutput();
  }

  function clearExternalPreviewOutput() {
    openingPreviewRequestGeneration = null;
    externalSession.clearOutput();
  }

  function invalidatePreviewRequest(clearSelection = true) {
    previewRequestGeneration++;
    clearExternalPreviewOutput();
    if (!clearSelection) return;
    previewDocument = null;
    host.setStatusbarPreviewFormat(null);
  }

  function exitPreviewFullscreen() {
    if (!previewFullscreen) return;
    previewFullscreen = false;
    previewFullscreenTabId = null;
    host.onFullscreenExit?.();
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
    exitPreviewFullscreen();
    host.setStatusbarPreviewFormat(null);
    pendingPreviewClear = inlinePreview.clear().then(() => {
      if (retiredOutputPath && externalPreviewOutputLifecycle.displayedOutputPath() === retiredOutputPath
        && !inlinePreview.mayReferenceExternalOutputPath(retiredOutputPath)) clearDisplayedExternalPreviewOutput();
    });
    if (!previewAvailable) clearDisplayedExternalPreviewOutput();
  }

  function handleEnabledStandardPreviewsChange(enabled: EnabledStandardPreviews) {
    host.getInlinePreview().setEnabledStandardPreviews(enabled);
    if (!isStandardPreviewEnabled("git", enabled)) {
      gitFileProbeGeneration++;
      probedGitFileSourcePath = null;
      activeGitFileContext = null;
      host.getInlinePreview().setGitFileAvailable?.(false, null);
    } else if (lastSyncedSession) {
      probeGitFileContext(lastSyncedSession, true);
    }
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
    const externalPreviewRefreshPending = externalSession.isRefreshPending();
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
    exitPreviewFullscreen();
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
      openPreviewFormat(doc.current, gitPreviewTarget.path, "git", null, { placement, gitMode: "repo" });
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
        host.notifyStatusbar(`${viewerFormatSpec(resolved.disabledReasonFormat).settingsLabel} プレビューは設定で無効になっています`);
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
    const isRepoGit = format === "git" && options.gitMode !== "file" && gitPreviewTarget?.path === path;
    const gitMode: GitPreviewMode | undefined = format === "git" ? (isRepoGit ? "repo" : "file") : undefined;
    const document: ManagedPreviewDocument = {
      ownerTabId: host.getTabs()?.state.activeId ?? null,
      path,
      format,
      ...(gitMode ? { gitMode } : {}),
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
      && document.path === (isRepoGit ? gitPreviewTarget?.path : documentPathOf(host.getDoc().current));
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
      const displayedSource = externalSession.getDisplayedSource();
      inlinePreview.setPreviewStatus(displayedSource
        ? { kind: "external", busy: false, message: displayedSource }
        : null);
      inlinePreview.setExternalSaveState(externalSession.getDisplayedKind(), externalSession.isSaving());
      if (!previousPreviewDocument) clearPreview(session);
    };
    host.runBackground(errorTitle, async () => {
      const started = performance.now();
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
          const prepared = await externalSession.prepareExternalOutput({
            session,
            document,
            externalAdapter,
            keepCurrentUntilOpened,
            isCurrentRequest,
            restoreAfterDecline,
          });
          if (prepared.status !== "ready" || !prepared.outputPath || !prepared.sourceKind || !prepared.resolvedFormat) {
            return;
          }
          generatedOutputPath = prepared.outputPath;
          resolvedExternalKind = prepared.sourceKind;
          resolvedFormat = prepared.resolvedFormat;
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
              host.notifyStatusbar(`${viewerFormatSpec("markdown").settingsLabel} プレビューは設定で無効になっています`);
              return;
            }
            resolvedFormat = action;
            document.format = action;
            effectiveExtension = null;
          }
        }
        if (!isCurrentRequest()) return;
        const resolvedSource = resolvePreviewSource(
          resolvedFormat,
          session,
          path,
          effectiveExtension,
          document.gitMode ?? "repo",
        );
        const binaryMemory = resolvedSource.binaryMemory;
        if (resolvedFormat === "binary") document.binaryMemory = binaryMemory;
        inlinePreview.setHtmlMode(document.ownerTabId !== null
          && dynamicHtmlByTab.get(document.ownerTabId) === document.path);
        inlinePreview.setDiffInitialState(
          resolvedFormat === "diff" ? (options.diffTargetPath ?? null) : null,
          resolvedFormat === "diff" ? (options.diffDocError ?? diffDocumentUnavailableError(session)) : null,
        );
        inlinePreview.setSourcePath(
          resolvedSource.sourcePath,
          resolvedSource.archivePath,
          resolvedSource.archiveEntry,
          resolvedSource.effectiveExtension,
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
          externalSession.setDisplayedKind(resolvedExternalKind);
          inlinePreview.setExternalOutputPath(generatedOutputPath);
          inlinePreview.setExternalSaveState(resolvedExternalKind, false);
        } else {
          clearDisplayedExternalPreviewOutput();
        }
        previewDocument = document;
        if (resolvedFormat === "git" && document.gitMode === "repo" && gitPreviewTarget?.collapsed) {
          previewCollapsed = true;
          host.updatePreviewVisibility();
        }
        syncGitDirtyState(session);
        const nextDisplayedSource = generatedOutputPath && resolvedExternalKind === "sibling"
          ? `同じフォルダの ${basename(generatedOutputPath)} を表示中` : null;
        externalSession.setDisplayedSource(nextDisplayedSource);
        inlinePreview.setPreviewStatus(nextDisplayedSource
          ? { kind: "external", busy: false, message: nextDisplayedSource }
          : null);
        host.setStatusbarPreviewFormat(resolvedFormat);
        inlinePreview.syncCsvEditState();
        if (fragment !== null && resolvedFormat === "markdown") inlinePreview.setMarkdownFragment(fragment);
      } catch (error) {
        if (externalSession.getRequestId()) cancelPendingExternalPreviewRequest();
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
        externalSession.clearRequestIdIfMatches(externalSession.getRequestId());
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
        message: [externalSession.getDisplayedSource(),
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
      host.notifyStatusbar(`${viewerFormatSpec("git").settingsLabel} プレビューは設定で無効になっています`);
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
    openPreviewFormat(session, path, "git", null, { gitMode: "repo" });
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
    lastSyncedSession = session;
    const path = documentPathOf(session);
    const activeTabId = host.getTabs()?.state.activeId ?? null;
    const enabledStandardPreviews = getSetting("enabledStandardPreviews");
    const autoOpenStandardPreviews = getSetting("autoOpenStandardPreviews");
    if (gitPreviewTarget) {
      if (!isStandardPreviewEnabled("git", enabledStandardPreviews)) {
        gitPreviewTarget = null;
      } else if (gitPreviewTarget.documentPath === path) {
        if (previewFullscreen && previewFullscreenTabId !== activeTabId) {
          exitPreviewFullscreen();
          host.updatePreviewVisibility();
        }
        if (!gitPreviewTarget.collapsed && !isCurrentPreviewDocument(previewDocument, activeTabId, gitPreviewTarget.path)) {
          openPreviewFormat(session, gitPreviewTarget.path, "git", null, { gitMode: "repo" });
        }
        syncGitDirtyState(session);
        return;
      } else {
        gitPreviewTarget = null;
      }
    }
    probeGitFileContext(session);
    if (previewDocument?.format === "git") syncGitDirtyState(session);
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
    if (isAutoPreviewUnsupported(standardFormat, session)) {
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
      if (previewFullscreen && previewFullscreenTabId !== activeTabId) {
        exitPreviewFullscreen();
        if (!force && isCurrentPreviewDocument(previewDocument, activeTabId, path)) {
          host.updatePreviewVisibility();
        }
      }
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
      exitPreviewFullscreen();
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
    return externalSession.saveCurrentExternalPreview();
  }

  async function refreshExternalPreview() {
    return externalSession.refreshExternalPreview((session, path, format, adapter) => {
      openPreviewFormat(session, path, format, null, {
        keepPreviewRange: true,
        keepCurrentUntilOpened: true,
        errorTitle: "外部プレビューを更新できませんでした",
        externalAdapter: adapter,
      });
    });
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
      if (previewDocument?.gitMode !== "repo") return;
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
        host.notifyStatusbar(`${viewerFormatSpec(format).settingsLabel} プレビューは設定で無効になっています`);
        return;
      }
      const session = host.getDoc().current;
      if (format === "git") {
        if (
          !session.savePath
          || session.archivePath !== null
          || session.archiveEntry !== null
          || isGitPreviewPath(session.savePath)
          || !activeGitFileContext
          || comparablePath(activeGitFileContext.filePath) !== comparablePath(session.savePath)
        ) {
          host.notifyStatusbar("このファイルではGitプレビューを表示できません");
          return;
        }
        fileGitPreviewToken = window.crypto.randomUUID();
        openPreviewFormat(
          session,
          documentPathOf(session),
          "git",
          null,
          { gitMode: "file", keepPreviewRange: true, errorTitle: "Gitプレビューを表示できませんでした" },
        );
        return;
      }
      openPreviewFormat(
        session,
        documentPathOf(session),
        format,
        null,
        { sqliteMismatch: "keep", keepPreviewRange: true, errorTitle: "ビューを切り替えられませんでした" },
      );
    },
    onDelimiterChange: (delimiter, collapseDelimiters) => host.getInlinePreview().setDelimiter(delimiter, collapseDelimiters),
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
    onUserActivity: () => host.onUserActivity?.(),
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
      if (previewFullscreen) {
        exitPreviewFullscreen();
      } else {
        previewFullscreen = true;
        previewFullscreenTabId = host.getTabs()?.state.activeId ?? null;
        previewCollapsed = false;
      }
      host.updatePreviewVisibility();
    },
    onExpandPreview: () => host.onExpandPreview?.(),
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

  const openViewer: PreviewController["openViewer"] = async (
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
      if (!isCurrentRequest()) return null;
      if (previewDocument?.gitMode === "file") {
        if (
          !activeGitFileContext
          || !fileGitPreviewToken
          || !session.savePath
          || comparablePath(activeGitFileContext.filePath) !== comparablePath(session.savePath)
        ) {
          return null;
        }
        const payloadData: GitPreviewPayloadData = {
          token: fileGitPreviewToken,
          mode: "file",
          gitPath: activeGitFileContext.gitDirPath,
          repoRoot: activeGitFileContext.repoRoot,
          filePath: activeGitFileContext.filePath,
          relPath: activeGitFileContext.relPath,
          dirtyFiles: scopedDirtyFiles(session, "file", activeGitFileContext.repoRoot, activeGitFileContext.filePath),
        };
        text = JSON.stringify(payloadData);
        selection = null;
      } else {
        if (!gitPreviewTarget) return null;
        const repoRoot = parentDirectory(gitPreviewTarget.path);
        const payloadData: GitPreviewPayloadData = {
          token: gitPreviewTarget.token,
          mode: "repo",
          gitPath: gitPreviewTarget.path,
          ...(repoRoot ? { repoRoot } : {}),
          dirtyFiles: scopedDirtyFiles(session, "repo", repoRoot, null),
        };
        text = JSON.stringify(payloadData);
        selection = null;
      }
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
    host.setStatusbarPreviewFormat(format);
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
    isBlockingLoadingPreview: () => previewDocument !== null && BLOCKING_LOADING_FORMATS.has(previewDocument.format),
    isInlineSearchablePreviewActive: () => !!previewDocument
      && !previewDocument.externalAdapter
      && INLINE_SEARCHABLE_FORMATS.has(previewDocument.format),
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
    onDocumentSaved: (session) => {
      lastSyncedSession = session;
      probeGitFileContext(session, true);
      if (previewDocument?.format === "git" && host.isPreviewShown() && session.savePath) {
        if (previewDocument.gitMode === "file") {
          if (activeGitFileContext && comparablePath(activeGitFileContext.filePath) === comparablePath(session.savePath)) {
            host.getInlinePreview().refreshGit();
          }
        } else if (gitPreviewTarget) {
          const repoRoot = parentDirectory(gitPreviewTarget.path);
          if (repoRoot && (comparablePath(session.savePath) === comparablePath(repoRoot) || isDescendantPath(session.savePath, repoRoot))) {
            host.getInlinePreview().refreshGit();
          }
        }
      }
      syncGitDirtyState(session);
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
      if (autoOpenGit) openPreviewFormat(session, gitPreviewTarget.path, "git", null, { gitMode: "repo" });
    },
  };
}
