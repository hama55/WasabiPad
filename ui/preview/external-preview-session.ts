import * as api from "../api";
import type { DocumentController } from "../document/document-controller";
import { classificationPathOf, documentPathOf, type DocumentSession } from "../document/session";
import type { TabManager } from "../document/tabs";
import type { VirtualEditor } from "../editor/editor";
import { flushSettings, getSetting, setSetting } from "../settings/settings";
import {
  externalPreviewAdapterForPath,
  externalPreviewOutputMode,
  parseExternalPreviewArguments,
  previewSelectionForAdapter,
  type ExternalPreviewAdapter,
} from "./external-preview-adapter-model";
import { createExternalPreviewOutputLifecycle } from "./preview-replacement";
import type { InlinePreview } from "./inline-preview";
import { isCurrentPreviewDocument, type PreviewDocument } from "./preview-layout";
import { viewerFormatForAutomaticPreview } from "../viewer/viewer-formats";
import type { Sidebar } from "../workspace/sidebar";

export type ManagedPreviewDocument = PreviewDocument & {
  externalAdapter?: ExternalPreviewAdapter;
  rangeReset?: boolean;
  binaryMemory?: boolean;
};

export interface ExternalPreviewSessionDeps {
  getDoc: () => DocumentController;
  getTabs: () => TabManager | undefined;
  getEditor: () => VirtualEditor;
  getInlinePreview: () => InlinePreview;
  getSidebar: () => Sidebar | undefined;
  confirmMessage: (title: string, message: string, okLabel: string) => Promise<boolean>;
  setExternalPreviewLog: (detail: string | null) => void;
  notify: (text: string) => void;
  getPreviewDocument: () => ManagedPreviewDocument | null;
  getRequestGeneration: () => number;
  isReplacing: () => boolean;
  externalPreviewInputPath: (session: Readonly<DocumentSession>) => string | null;
}

export interface ExternalPreviewPrepareResult {
  status: "ready" | "aborted";
  outputPath?: string;
  sourceKind?: api.ExternalPreviewSourceKind;
  resolvedFormat?: api.ViewerFormat;
}

export function createExternalPreviewSession(deps: ExternalPreviewSessionDeps) {
  const confirmedExistingPreviewHtmlPaths = new Set<string>();
  const outputLifecycle = createExternalPreviewOutputLifecycle(cleanupOutput);
  let requestId: string | null = null;
  let refreshPending = false;
  let displayedSource: string | null = null;
  let displayedKind: api.ExternalPreviewSourceKind | null = null;
  let saving = false;

  function cleanupOutput(path: string | null) {
    if (!path) return;
    void api.externalPreviewCleanup(path).catch((error) => {
      console.warn("外部プレビューの一時生成物を削除できませんでした", error);
    });
  }

  function cancelPendingRequest() {
    const oldRequestId = requestId;
    requestId = null;
    if (!oldRequestId) return;
    void api.externalPreviewCancel(oldRequestId).catch((error) => {
      console.warn("外部プレビューの実行を取り消せませんでした", error);
    });
  }

  function clearDisplayedOutput() {
    displayedSource = null;
    displayedKind = null;
    saving = false;
    deps.getInlinePreview()?.setExternalOutputPath(null);
    deps.getInlinePreview()?.setExternalSaveState(null, false);
    outputLifecycle.replaceDisplayedOutput(null);
  }

  function clearOutput() {
    cancelPendingRequest();
    deps.getInlinePreview()?.setPreviewStatus(null);
    clearDisplayedOutput();
  }

  async function prepareExternalOutput(params: {
    session: Readonly<DocumentSession>;
    document: ManagedPreviewDocument;
    externalAdapter: ExternalPreviewAdapter;
    keepCurrentUntilOpened: boolean;
    isCurrentRequest: () => boolean;
    restoreAfterDecline: () => void;
  }): Promise<ExternalPreviewPrepareResult> {
    const {
      session,
      document,
      externalAdapter,
      keepCurrentUntilOpened,
      isCurrentRequest,
      restoreAfterDecline,
    } = params;
    const inlinePreview = deps.getInlinePreview();
    const editor = deps.getEditor();
    const inputPath = deps.externalPreviewInputPath(session);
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
    if (!isCurrentRequest()) return { status: "aborted" };

    let generatedOutputPath: string;
    let resolvedExternalKind: api.ExternalPreviewSourceKind;

    if (resolved) {
      resolvedExternalKind = resolved.kind;
      if (resolved.kind === "sibling" && externalAdapter.outputFormat === "html") {
        const existingKey = resolved.outputPath.replaceAll("/", "\\").toLowerCase();
        if (!confirmedExistingPreviewHtmlPaths.has(existingKey)) {
          const approved = await deps.confirmMessage(
            "既存の外部HTMLプレビューの表示確認",
            "同じフォルダにある既存のHTMLファイルを外部プレビューとして表示します。このHTML内のスクリプトが実行されます。信頼できるファイルの場合だけ続行してください。\n\n"
              + "ファイル: " + resolved.outputPath,
            "信頼して表示",
          );
          if (!approved || !isCurrentRequest()) {
            restoreAfterDecline();
            return { status: "aborted" };
          }
          confirmedExistingPreviewHtmlPaths.add(existingKey);
        }
      }
      generatedOutputPath = resolved.outputPath;
      const navigateSource = await editor.createExternalSourceNavigator(() =>
        document.ownerTabId === (deps.getTabs()?.state.activeId ?? null)
        && document.path === documentPathOf(deps.getDoc().current));
      if (!isCurrentRequest()) return { status: "aborted" };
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
        const approved = await deps.confirmMessage(
          "外部プレビューの実行確認",
          "実行を許可すると、実行ファイルまたは引数を編集するまで確認を省略します。信頼できる場合だけ続行してください。\n\n"
            + "実行ファイル: " + externalAdapter.command + "\n引数: " + externalAdapter.args,
          "信頼して実行",
        );
        if (!approved || !isCurrentRequest() || !isSelectedAdapterCurrent()) {
          restoreAfterDecline();
          return { status: "aborted" };
        }
        setSetting("trustedExternalPreviewAdapterIds", [
          ...getSetting("trustedExternalPreviewAdapterIds"),
          externalAdapter.id,
        ]);
        await flushSettings();
        if (!isCurrentRequest() || !isSelectedAdapterCurrent()) {
          restoreAfterDecline();
          return { status: "aborted" };
        }
      }
      inlinePreview.setPreviewStatus({
        kind: "external",
        message: outputLifecycle.displayedOutputPath() ? "更新中…" : "変換中…",
        busy: true,
      });
      const currentRequestId = window.crypto.randomUUID();
      requestId = currentRequestId;
      const navigateSource = await editor.createExternalSourceNavigator(() =>
        document.ownerTabId === (deps.getTabs()?.state.activeId ?? null)
        && document.path === documentPathOf(deps.getDoc().current));
      if (!isCurrentRequest()) return { status: "aborted" };
      generatedOutputPath = await api.externalPreviewGenerate(
        {
          adapterId: externalAdapter.id,
          inputPath,
          executable: externalAdapter.command,
          args: parsedArgs,
          outputFormat: externalAdapter.outputFormat,
          outputMode: externalPreviewOutputMode(externalAdapter),
          requestId: currentRequestId,
          workRoot: getSetting("externalPreviewTemporaryDirectory"),
        },
        outputLifecycle.displayedOutputPath(),
      );
      if (requestId === currentRequestId) requestId = null;
      if (!isCurrentRequest()) {
        outputLifecycle.discardGeneratedOutput(
          generatedOutputPath,
          inlinePreview.mayReferenceExternalOutputPath(generatedOutputPath),
        );
        return { status: "aborted" };
      }
      inlinePreview.setExternalSourceNavigator(generatedOutputPath, navigateSource);
    }

    deps.setExternalPreviewLog(null);
    inlinePreview.setPreviewStatus({ message: "読み込み中…", busy: true });
    return {
      status: "ready",
      outputPath: generatedOutputPath,
      sourceKind: resolvedExternalKind,
      resolvedFormat: externalAdapter.outputFormat === "svg" ? "image" : "html",
    };
  }

  async function saveCurrentExternalPreview() {
    if (saving || deps.isReplacing() || refreshPending) return;
    const opened = deps.getPreviewDocument();
    const adapter = opened?.externalAdapter;
    const outputPath = outputLifecycle.displayedOutputPath();
    const doc = deps.getDoc();
    const tabs = deps.getTabs()!;
    const inlinePreview = deps.getInlinePreview();
    const inputPath = deps.externalPreviewInputPath(doc.current);
    if (!opened || !adapter || !outputPath || !inputPath
      || displayedKind !== "temporary"
      || !isCurrentPreviewDocument(opened, tabs.state.activeId, documentPathOf(doc.current))) return;

    const saveGeneration = deps.getRequestGeneration();
    const isSameSaveTarget = () => saveGeneration === deps.getRequestGeneration()
      && deps.getPreviewDocument() === opened
      && displayedKind === "temporary"
      && outputLifecycle.displayedOutputPath() === outputPath
      && deps.externalPreviewInputPath(doc.current) === inputPath;

    saving = true;
    inlinePreview.setExternalSaveState("temporary", true);
    try {
      let outcome = await api.externalPreviewSave(inputPath, outputPath, adapter.outputFormat, false);
      if (!isSameSaveTarget()) return;
      if (outcome.kind === "overwriterequired") {
        const approved = await deps.confirmMessage(
          "保存済み外部プレビューの上書き確認",
          "すでに保存済み外部プレビューが存在します。上書き保存しますか？\n\n保存先: " + outcome.directory_path,
          "上書き保存",
        );
        if (!approved || !isSameSaveTarget()) return;
        outcome = await api.externalPreviewSave(inputPath, outputPath, adapter.outputFormat, true);
        if (!isSameSaveTarget()) return;
      }
      if (outcome.kind === "saved") {
        displayedKind = "saved";
        outputLifecycle.adoptSavedOutputPath(outcome.output_path);
        inlinePreview.promoteSavedExternalOutputPath(outputPath, outcome.output_path);
        if (doc.current.folderRoot) void deps.getSidebar()?.refreshFolderEntries();
        deps.notify("外部プレビューを保存しました");
      }
    } finally {
      saving = false;
      if (saveGeneration === deps.getRequestGeneration() && deps.getPreviewDocument() === opened) {
        inlinePreview.setExternalSaveState(displayedKind, false);
      }
    }
  }

  async function refreshExternalPreview(
    reopen: (
      session: Readonly<DocumentSession>,
      path: string,
      format: api.ViewerFormat,
      adapter: ExternalPreviewAdapter,
    ) => void,
  ) {
    if (deps.isReplacing() || refreshPending) return;
    const opened = deps.getPreviewDocument();
    const adapter = opened?.externalAdapter;
    const doc = deps.getDoc();
    const tabs = deps.getTabs()!;
    if (!opened || !adapter
      || !isCurrentPreviewDocument(opened, tabs.state.activeId, documentPathOf(doc.current))) return;

    const refreshGeneration = deps.getRequestGeneration();
    refreshPending = true;
    try {
      if (doc.current.dirty) {
        const save = await deps.confirmMessage(
          "外部プレビューを更新",
          "未保存の編集を保存してからプレビューを更新しますか？",
          "保存して更新",
        );
        if (!save || deps.getPreviewDocument() !== opened || refreshGeneration !== deps.getRequestGeneration()) return;
        if (!await doc.save() || doc.current.dirty) return;
      }

      if (refreshGeneration !== deps.getRequestGeneration() || deps.getPreviewDocument() !== opened
        || !isCurrentPreviewDocument(opened, tabs.state.activeId, documentPathOf(doc.current))) return;
      reopen(doc.current, documentPathOf(doc.current), opened.format, adapter);
    } finally {
      refreshPending = false;
    }
  }

  return {
    outputLifecycle,
    cancelPendingRequest,
    clearDisplayedOutput,
    clearOutput,
    prepareExternalOutput,
    saveCurrentExternalPreview,
    refreshExternalPreview,
    getDisplayedSource: () => displayedSource,
    setDisplayedSource: (source: string | null) => { displayedSource = source; },
    getDisplayedKind: () => displayedKind,
    setDisplayedKind: (kind: api.ExternalPreviewSourceKind | null) => { displayedKind = kind; },
    isSaving: () => saving,
    isRefreshPending: () => refreshPending,
    clearRequestIdIfMatches: (id: string | null) => {
      if (id && requestId === id) requestId = null;
    },
    getRequestId: () => requestId,
    resetDisplayedStateOnClear: () => {
      displayedSource = null;
      displayedKind = null;
      saving = false;
    },
  };
}
