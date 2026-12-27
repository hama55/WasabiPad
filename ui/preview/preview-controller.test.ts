// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { DocumentSession } from "../document/session";
import {
  createPreviewController,
  diffDocumentUnavailableError,
  externalPreviewInputPath,
  isBinaryMemorySource,
  sqlitePreviewSourcePath,
  type PreviewControllerHost,
} from "./preview-controller";

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(async (...parts: string[]) => parts.join("\\")),
}));

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn(async () => {}),
}));

vi.mock("../settings/settings", () => ({
  getSetting: vi.fn((key: string) => {
    switch (key) {
      case "previewOpenPlacement": return "last";
      case "previewLastPlacement": return "right";
      case "previewRightRatio": return 0.5;
      case "previewVerticalRatio": return 0.5;
      case "enabledStandardPreviews":
        return { markdown: true, csv: true, html: true, image: true, video: true, pdf: true, office: true, sqlite: true, binary: true, diff: true, git: true };
      case "autoOpenStandardPreviews":
        return { markdown: true, csv: true, html: true, image: true, video: true, pdf: true, office: true, sqlite: true, binary: true, diff: true, git: true };
      case "externalPreviewAdapters": return [];
      case "externalPreviewAdapterSelections": return {};
      case "trustedExternalPreviewAdapterIds": return [];
      case "externalPreviewPreferences": return {};
      default: return undefined;
    }
  }),
  setSetting: vi.fn(),
  flushSettings: vi.fn(async () => {}),
}));

function createSession(overrides: Partial<DocumentSession> = {}): DocumentSession {
  return {
    savePath: "C:\\work\\note.md",
    displayPath: "C:\\work\\note.md",
    folderRoot: null,
    selectedRelPath: "",
    archivePath: null,
    archiveEntry: null,
    dirty: false,
    readOnly: false,
    isBinary: false,
    isHuge: false,
    byteLen: 100,
    effectiveExtension: null,
    ...overrides,
  } as DocumentSession;
}

function createHost(session: DocumentSession, overrides: Partial<PreviewControllerHost> = {}) {
  let shown = false;
  const inlinePreview = {
    clear: vi.fn(async () => {}),
    setPreviewStatus: vi.fn(),
    setPendingExternalOutputPath: vi.fn(),
    setSourcePath: vi.fn(),
    setExternalOutputPath: vi.fn(),
    setExternalSaveState: vi.fn(),
    setEnabledStandardPreviews: vi.fn(),
    setHtmlMode: vi.fn(),
    setDiffInitialState: vi.fn(),
    setVisibility: vi.fn(),
    syncCsvEditState: vi.fn(),
    setMarkdownFragment: vi.fn(),
    mayReferenceExternalOutputPath: vi.fn(() => false),
    resend: vi.fn(),
    refreshGit: vi.fn(),
    setGitFileAvailable: vi.fn(),
    setGitDirtyFiles: vi.fn(),
    open: vi.fn(async () => "inline-1"),
  };
  const editor = {
    captureViewState: vi.fn(() => null),
    cancelPendingTextViewerOpens: vi.fn(async () => {}),
    resetPreviewRange: vi.fn(() => false),
    openTextViewer: vi.fn(async () => "inline-1"),
    setPreviewFocused: vi.fn(),
    setFont: vi.fn(),
  };
  const statusbar = {
    setPreviewFormat: vi.fn(),
    notify: vi.fn(),
  };
  const host: PreviewControllerHost = {
    getDoc: () => ({ current: session } as never),
    getTabs: () => ({ state: { activeId: "tab-1" } } as never),
    getEditor: () => editor as never,
    getInlinePreview: () => inlinePreview as never,
    setStatusbarPreviewFormat: statusbar.setPreviewFormat,
    notifyStatusbar: statusbar.notify,
    registeredCommandPorts: {
      promptFields: vi.fn(),
      confirmMessage: vi.fn(async () => true),
      runExternalCommand: vi.fn(),
      openCommandOutputPreview: vi.fn(),
      writeClipboardText: vi.fn(),
    } as never,
    runBackground: (_title, op) => { void op(); },
    reportBackgroundError: vi.fn(async () => {}),
    saveCurrentDocument: vi.fn(async () => true),
    openPathInTabs: vi.fn(async () => true),
    revealInExplorer: vi.fn(async () => {}),
    confirmMessage: vi.fn(async () => true),
    setExternalPreviewLog: vi.fn(),
    notify: vi.fn(),
    updatePreviewVisibility: vi.fn(),
    isPreviewShown: () => shown,
    focusPreviewOpenButton: vi.fn(),
    ...overrides,
  };
  return {
    host,
    inlinePreview,
    editor,
    statusbar,
    setShown: (value: boolean) => { shown = value; },
  };
}

describe("Feature: プレビュー状態コントローラ", () => {
  // Feature: プレビュー状態コントローラ
  // Scenario: プライバシーモード中は開く操作を無視してプレビューを開かない
  //   Given プライバシーモードが有効になっている
  //   When openPreview を呼ぶ
  //   Then editor.openTextViewer は呼ばれず collapsed 状態のまま維持される
  it("Scenario: プライバシーモード中は開く操作を無視してプレビューを開かない", () => {
    const { host, editor } = createHost(createSession());
    const controller = createPreviewController(host);

    controller.setPrivacyMode(true);
    controller.openPreview("right");

    expect(controller.getLayoutState().privacyMode).toBe(true);
    expect(editor.openTextViewer).not.toHaveBeenCalled();
  });

  // Feature: プレビュー状態コントローラ
  // Scenario: プレビュー表示中に別配置を指定すると再読込せず配置だけ切り替える
  //   Given プレビューが右配置で表示中である
  //   When openPreview("bottom") を呼ぶ
  //   Then placement が bottom に更新され updatePreviewVisibility が呼ばれるが再送はしない
  it("Scenario: プレビュー表示中に別配置を指定すると再読込せず配置だけ切り替える", () => {
    const { host, inlinePreview, setShown } = createHost(createSession());
    setShown(true);
    const controller = createPreviewController(host);

    controller.openPreview("bottom");

    expect(controller.getLayoutState().placement).toBe("bottom");
    expect(host.updatePreviewVisibility).toHaveBeenCalledTimes(1);
    expect(inlinePreview.resend).not.toHaveBeenCalled();
  });

  // Feature: プレビュー状態コントローラ
  // Scenario: 明示的に閉じると全画面解除・折りたたみ・フォーカス復帰を行う
  //   Given プレビューが全画面で表示されている
  //   When closePreview(true) を呼ぶ
  //   Then collapsed=true, fullscreen=false となり開くボタンへフォーカスを戻す
  it("Scenario: 明示的に閉じると全画面解除・折りたたみ・フォーカス復帰を行う", () => {
    const { host, setShown } = createHost(createSession());
    setShown(true);
    const controller = createPreviewController(host);

    controller.inlinePreviewPorts.onFullscreenChange?.();
    expect(controller.getLayoutState().fullscreen).toBe(true);

    controller.closePreview(true);

    expect(controller.getLayoutState().collapsed).toBe(true);
    expect(controller.getLayoutState().fullscreen).toBe(false);
    expect(host.focusPreviewOpenButton).toHaveBeenCalledWith("right");
  });

  // Feature: プレビュー状態コントローラ
  // Scenario: セッション種別に応じたバイナリ/外部/SQLite/Diff判定ヘルパが一貫して動作する
  //   Given 通常ファイル・未保存編集・アーカイブ・巨大ファイルのセッションがある
  //   When 判定ヘルパを呼ぶ
  //   Then 各セッション種別に応じた正しい結果を返す
  it("Scenario: セッション種別に応じたバイナリ/外部/SQLite/Diff判定ヘルパが一貫して動作する", () => {
    const saved = createSession();
    const dirty = createSession({ dirty: true });
    const archived = createSession({ archivePath: "C:\\a.zip", archiveEntry: "x.txt", selectedRelPath: "a.zip::x.txt" });
    const huge = createSession({ isHuge: true });

    expect(isBinaryMemorySource(saved)).toBe(false);
    expect(isBinaryMemorySource(dirty)).toBe(true);
    expect(externalPreviewInputPath(saved)).toBe("C:\\work\\note.md");
    expect(externalPreviewInputPath(archived)).toBeNull();
    expect(sqlitePreviewSourcePath(archived)).toBeNull();
    expect(diffDocumentUnavailableError(saved)).toBeNull();
    expect(diffDocumentUnavailableError(huge)?.status).toBe("tooLarge");
  });

  // Feature: プレビュー全画面終了の統一通知とさらに拡大中継
  // Scenario: 全画面解除・closePreview・clearPreview・タブ切替の各経路で onFullscreenExit を1回だけ呼ぶ
  // Given: onFullscreenExit と onExpandPreview を接続した PreviewController
  // When: 全画面ONの後に各終了経路を実行し、また onExpandPreview を呼ぶ
  // Then: 各終了経路で onFullscreenExit が1回だけ呼ばれ、onExpandPreview が中継される
  it("Scenario: 全画面終了の全経路でonFullscreenExitを1回だけ呼びonExpandPreviewを中継する", () => {
    let activeTabId = "tab-1";
    const onFullscreenExit = vi.fn();
    const onExpandPreview = vi.fn();
    const session = createSession();
    const { host, setShown } = createHost(session, {
      onFullscreenExit,
      onExpandPreview,
      getTabs: () => ({
        state: { activeId: activeTabId, tabs: [] },
        openMarkdownLink: vi.fn(async () => true),
        navigateEntry: vi.fn(async () => true),
      }) as unknown as ReturnType<PreviewControllerHost["getTabs"]>,
    });
    setShown(true);
    const controller = createPreviewController(host);

    controller.inlinePreviewPorts.onExpandPreview?.();
    expect(onExpandPreview).toHaveBeenCalledOnce();

    // 1. onFullscreenChange による解除
    controller.inlinePreviewPorts.onFullscreenChange?.();
    controller.inlinePreviewPorts.onFullscreenChange?.();
    expect(onFullscreenExit).toHaveBeenCalledTimes(1);

    // 2. closePreview による解除
    controller.inlinePreviewPorts.onFullscreenChange?.();
    controller.closePreview(false);
    expect(onFullscreenExit).toHaveBeenCalledTimes(2);

    // 3. clearPreview による解除
    controller.inlinePreviewPorts.onFullscreenChange?.();
    controller.clearPreview(session);
    expect(onFullscreenExit).toHaveBeenCalledTimes(3);

    // 4. 別タブへの切替による解除
    controller.inlinePreviewPorts.onFullscreenChange?.();
    activeTabId = "tab-2";
    controller.syncPreviewDocument(createSession({ savePath: "C:\\work\\other.md", displayPath: "C:\\work\\other.md" }));
    expect(onFullscreenExit).toHaveBeenCalledTimes(4);
  });

  // Feature: ファイル単体Gitプレビューの保存時リフレッシュ
  // Scenario: 保存通知 onDocumentSaved でGitプレビュー表示中に対象リポジトリ配下なら refreshGit と未保存状態同期を呼ぶ
  // Given: リポジトリGitプレビューが表示中の PreviewController
  // When: リポジトリ配下のファイル保存で onDocumentSaved を呼ぶ
  // Then: refreshGit が呼ばれ、setGitDirtyFiles で未保存一覧が更新される
  it("Scenario: 保存時にGitプレビュー表示中なら自動リフレッシュと未保存状態同期を行う", async () => {
    const refreshGit = vi.fn();
    const setGitDirtyFiles = vi.fn();
    const setGitFileAvailable = vi.fn();
    const session = createSession({
      savePath: "C:\\repo\\docs\\note.md",
      displayPath: "C:\\repo\\docs\\note.md",
      folderRoot: "C:\\repo",
      dirty: false,
    });
    let controller!: ReturnType<typeof createPreviewController>;
    const pendingBg: Promise<unknown>[] = [];
    const { host, setShown } = createHost(session, {
      runBackground: (_title, operation) => {
        pendingBg.push(Promise.resolve().then(operation));
      },
      getEditor: () => ({
        captureViewState: vi.fn(() => null),
        cancelPendingTextViewerOpens: vi.fn(async () => {}),
        resetPreviewRange: vi.fn(() => false),
        openTextViewer: vi.fn(async () => {
          controller.inlinePreviewPorts.onAvailabilityChange?.(true, "inline-1");
          return "inline-1";
        }),
        setPreviewFocused: vi.fn(),
        setFont: vi.fn(),
      }) as unknown as ReturnType<PreviewControllerHost["getEditor"]>,
      getInlinePreview: () => ({
        clear: vi.fn(async () => {}),
        open: vi.fn(async () => "inline-1"),
        resend: vi.fn(),
        refreshGit,
        setGitFileAvailable,
        setGitDirtyFiles,
        syncCsvEditState: vi.fn(),
        setPreviewStatus: vi.fn(),
        setPendingExternalOutputPath: vi.fn(),
        setSourcePath: vi.fn(),
        setExternalOutputPath: vi.fn(),
        setExternalSaveState: vi.fn(),
        setEnabledStandardPreviews: vi.fn(),
        setHtmlMode: vi.fn(),
        setDiffInitialState: vi.fn(),
        setVisibility: vi.fn(),
        setDelimiter: vi.fn(),
        setMarkdownFragment: vi.fn(),
        setExternalSourceNavigator: vi.fn(),
        promoteSavedExternalOutputPath: vi.fn(),
        mayReferenceExternalOutputPath: vi.fn(() => false),
      }),
    });
    setShown(true);
    controller = createPreviewController(host);
    await controller.openGitPreview(".git");
    await Promise.all(pendingBg);
    expect(controller.getGitPreviewPath()).toBe("C:\\repo\\.git");
    controller.onDocumentSaved(session);
    expect(refreshGit).toHaveBeenCalled();
    expect(setGitDirtyFiles).toHaveBeenCalled();
  });
});
