import type {
  CommandOutputPreviewState,
  TextDiffResult,
  ViewerFormat,
} from "./api";
import type { PreviewScrollMode } from "./inline-preview-protocol";
import type { ViewerSelectionWithCaret } from "./viewer-selection";
import { basename } from "./path";
import { imageUrlFromPathWithCacheBust } from "./viewer-image-source";
import { createSqlitePreviewController } from "./viewer-sqlite";
import { createVideoPreview } from "./viewer-video";
import { createGitPreviewController, type GitPreviewPorts } from "./viewer-git";
import { createOfficePreviewController, type OfficePreviewPorts } from "./viewer-office";
import {
  createBinaryPreviewController,
  createIpcBinarySource,
  createMemoryBinarySource,
  type BinaryPreviewController,
  type IpcBinarySourcePorts,
} from "./viewer-binary";
import {
  createDiffPreviewController,
  type DiffPreviewController,
  type DiffPreviewPorts,
} from "./viewer-diff";

export interface ViewerRenderState {
  renderId?: string;
  format: ViewerFormat;
  text: string;
  selection: ViewerSelectionWithCaret | null;
  sourcePath: string | null;
  effectiveExtension: string | null;
  archivePath: string | null;
  archiveEntry: string | null;
  externalOutputPath: string | null;
  windowTitle?: string | null;
  commandOutput?: CommandOutputPreviewState | null;
  dynamicHtml: boolean;
  diffTargetPath?: string | null;
  diffDocError?: TextDiffResult | null;
  scrollMode?: PreviewScrollMode;
}

export type ViewerSessionId = ViewerFormat | "external-output" | "command-output";

export interface ViewerActiveSession {
  readonly id: ViewerSessionId;
  readonly disposeBeforeNextRender?: boolean;
  dispose(): void;
  openFind?(): boolean;
  setVisible?(visible: boolean, reset?: boolean): void;
  refresh?(): void | Promise<unknown>;
  refreshLayout?(): void;
  onWheel?(event: WheelEvent): boolean;
  suppressDomSelectionSync?(): boolean;
  handleContextMenu?(event: MouseEvent, target: Element): boolean;
  tryUpdateBinary?(text: string): boolean;
  tryUpdateDiff?(text: string, docLabel: string, targetPath?: string | null, docError?: TextDiffResult | null): boolean;
}

export class ViewerSessionManager {
  private active: ViewerActiveSession | null = null;

  current(): ViewerActiveSession | null {
    return this.active;
  }

  commit(next: ViewerActiveSession | null): void {
    const previous = this.active;
    this.active = next;
    if (previous && previous !== next) {
      previous.dispose();
    }
  }

  disposeActive(): void {
    this.commit(null);
  }

  disposeBeforeNextRender(): void {
    if (this.active?.disposeBeforeNextRender) {
      this.disposeActive();
    }
  }

  disposeIfDifferentFormat(nextFormat: ViewerFormat, sourceChanged: boolean): void {
    if (!this.active) return;
    if (this.active.id === "git" && nextFormat !== "git") {
      this.disposeActive();
    } else if (this.active.id === "office" && (nextFormat !== "office" || sourceChanged)) {
      this.disposeActive();
    } else if (this.active.id === "sqlite" && nextFormat !== "sqlite") {
      this.disposeActive();
    } else if (this.active.id === "binary" && (nextFormat !== "binary" || sourceChanged)) {
      this.disposeActive();
    } else if (this.active.id === "diff" && (nextFormat !== "diff" || sourceChanged)) {
      this.disposeActive();
    }
  }
}

export interface ViewerSessionHost {
  readonly content: HTMLElement;
  readonly summary: HTMLElement;
  readonly sessions: ViewerSessionManager;
  beginRender(): number;
  finishRender(generation: number): void;
  getRenderGeneration(): number;
  getPreviewVisible(): boolean;
  getPreviewCacheDirectory(): string | null;
  replaceWithError(message: string): void;
  revokeArchiveAssetUrls(): void;
}

export function renderCommandOutputLoadingSession(
  host: ViewerSessionHost,
  commandLabel: string,
): boolean {
  const generation = host.beginRender();
  host.sessions.disposeActive();
  const pending = document.createElement("div");
  pending.className = "viewer-pending";
  pending.textContent = `${commandLabel} を実行中…`;
  host.content.replaceChildren(pending);
  host.summary.classList.remove("warning");
  host.summary.textContent = "実行中…";
  host.sessions.commit({ id: "command-output", dispose: () => {} });
  host.finishRender(generation);
  return true;
}

export function renderCommandOutputErrorSession(
  host: ViewerSessionHost,
  state: Extract<CommandOutputPreviewState, { status: "error" }>,
): boolean {
  const generation = host.beginRender();
  host.sessions.disposeActive();
  const wrap = document.createElement("div");
  wrap.className = "command-output-error";
  const heading = document.createElement("div");
  heading.className = "command-output-error-title";
  heading.textContent = `${state.command_label} の実行に失敗しました`;
  const msg = document.createElement("div");
  msg.className = "command-output-error-message";
  msg.textContent = state.message;
  wrap.append(heading, msg);
  if (state.stderr) {
    const pre = document.createElement("pre");
    pre.className = "command-output-log";
    pre.textContent = `[stderr]\n${state.stderr}`;
    wrap.append(pre);
  }
  if (state.stdout) {
    const pre = document.createElement("pre");
    pre.className = "command-output-log";
    pre.textContent = `[stdout]\n${state.stdout}`;
    wrap.append(pre);
  }
  host.content.replaceChildren(wrap);
  host.summary.classList.add("warning");
  host.summary.textContent = "実行エラー";
  host.sessions.commit({ id: "command-output", dispose: () => {} });
  host.finishRender(generation);
  return true;
}

export async function renderSqliteSession(
  host: ViewerSessionHost,
  state: ViewerRenderState,
  ports: Parameters<typeof createSqlitePreviewController>[3],
): Promise<boolean> {
  const generation = host.beginRender();
  host.sessions.disposeActive();
  host.revokeArchiveAssetUrls();
  let session: ViewerActiveSession | null = null;
  try {
    if (!state.sourcePath || state.archivePath !== null || state.archiveEntry !== null) {
      host.replaceWithError("SQLiteプレビューには実ファイルのパスが必要です");
      host.summary.classList.add("warning");
      host.summary.textContent = "SQLiteを読み込めません";
      return true;
    }
    const controller = createSqlitePreviewController(host.content, host.summary, state.sourcePath, ports);
    session = {
      id: "sqlite",
      disposeBeforeNextRender: true,
      dispose: () => controller.dispose(),
    };
    host.sessions.commit(session);
    const loaded = await controller.load();
    return loaded && generation === host.getRenderGeneration();
  } finally {
    if (generation !== host.getRenderGeneration() && session) {
      if (host.sessions.current() === session) {
        host.sessions.disposeActive();
      } else {
        session.dispose();
      }
    }
    host.finishRender(generation);
  }
}

export function renderVideoSession(
  host: ViewerSessionHost,
  state: ViewerRenderState,
): boolean {
  const generation = host.beginRender();
  host.sessions.disposeActive();
  host.revokeArchiveAssetUrls();
  try {
    if (!state.sourcePath || state.archivePath !== null || state.archiveEntry !== null) {
      host.replaceWithError("動画プレビューには通常ファイルのパスが必要です");
      return true;
    }
    const name = basename(state.sourcePath);
    const preview = createVideoPreview(name, imageUrlFromPathWithCacheBust(state.sourcePath, generation));
    if (!host.getPreviewVisible()) preview.stop();
    host.content.replaceChildren(preview.wrapper);
    host.summary.classList.remove("warning");
    host.summary.title = "";
    host.summary.textContent = name;
    host.sessions.commit({
      id: "video",
      disposeBeforeNextRender: true,
      dispose: () => preview.dispose(),
      setVisible: (visible, reset) => {
        if (!visible) preview.stop(reset);
      },
    });
    return true;
  } finally {
    host.finishRender(generation);
  }
}

export async function renderGitSession(
  host: ViewerSessionHost,
  text: string,
  state: ViewerRenderState,
  ports: GitPreviewPorts,
  onContextMenu?: (event: MouseEvent, target: Element) => boolean,
): Promise<boolean> {
  const generation = host.beginRender();
  host.sessions.disposeActive();
  host.revokeArchiveAssetUrls();
  let session: ViewerActiveSession | null = null;
  try {
    if (!state.sourcePath || state.archivePath !== null || state.archiveEntry !== null) {
      throw new Error("Git履歴には実 .git 項目が必要です");
    }
    const input = JSON.parse(text);
    if (typeof input.token !== "string") throw new Error("Git履歴の表示データが不正です");
    const controller = createGitPreviewController(host.content, host.summary, state.sourcePath, ports);
    session = {
      id: "git",
      disposeBeforeNextRender: true,
      dispose: () => controller.dispose(),
      setVisible: (visible) => controller.setVisible(visible),
      refresh: () => controller.refresh(),
      handleContextMenu: onContextMenu,
    };
    host.sessions.commit(session);
    host.summary.classList.remove("warning");
    host.summary.textContent = "Git履歴";
    const loaded = await controller.load();
    return loaded && generation === host.getRenderGeneration();
  } catch (error) {
    if (generation === host.getRenderGeneration()) host.replaceWithError(String(error));
    return generation === host.getRenderGeneration();
  } finally {
    if (generation !== host.getRenderGeneration() && session) {
      if (host.sessions.current() === session) {
        host.sessions.disposeActive();
      } else {
        session.dispose();
      }
    }
    host.finishRender(generation);
  }
}

export async function renderOfficeSession(
  host: ViewerSessionHost,
  state: ViewerRenderState,
  ports: OfficePreviewPorts,
): Promise<boolean> {
  const generation = host.beginRender();
  host.sessions.disposeActive();
  host.revokeArchiveAssetUrls();
  let session: ViewerActiveSession | null = null;
  try {
    const hasArchiveTarget = state.archivePath !== null && state.archiveEntry !== null;
    if (!state.sourcePath && !hasArchiveTarget) {
      host.replaceWithError("Officeプレビューにはファイルパスが必要です");
      host.summary.classList.add("warning");
      host.summary.textContent = "Officeプレビューを読み込めません";
      return true;
    }
    const controller = createOfficePreviewController(
      host.content,
      host.summary,
      {
        sourcePath: state.sourcePath,
        archivePath: state.archivePath,
        archiveEntry: state.archiveEntry,
        effectiveExtension: state.effectiveExtension,
        cacheDirectory: host.getPreviewCacheDirectory() || null,
      },
      ports,
    );
    session = {
      id: "office",
      disposeBeforeNextRender: true,
      dispose: () => controller.dispose(),
      openFind: () => {
        controller.openFind();
        return true;
      },
    };
    host.sessions.commit(session);
    const loaded = await controller.load();
    return loaded && generation === host.getRenderGeneration();
  } finally {
    if (generation !== host.getRenderGeneration() && session) {
      if (host.sessions.current() === session) {
        host.sessions.disposeActive();
      } else {
        session.dispose();
      }
    }
    host.finishRender(generation);
  }
}

export async function renderBinarySession(
  host: ViewerSessionHost,
  text: string,
  state: ViewerRenderState,
  ipcPorts: IpcBinarySourcePorts,
): Promise<boolean> {
  const isMemorySource = state.sourcePath === null && state.archivePath === null && state.archiveEntry === null;
  if (isMemorySource && host.sessions.current()?.tryUpdateBinary?.(text)) {
    return true;
  }
  const generation = host.beginRender();
  host.sessions.disposeActive();
  host.revokeArchiveAssetUrls();
  let session: ViewerActiveSession | null = null;
  try {
    const source = isMemorySource
      ? createMemoryBinarySource(text)
      : createIpcBinarySource(ipcPorts);
    const controller: BinaryPreviewController = createBinaryPreviewController(host.content, host.summary, source);
    session = {
      id: "binary",
      disposeBeforeNextRender: true,
      dispose: () => controller.dispose(),
      openFind: () => {
        controller.focusSearch();
        return true;
      },
      tryUpdateBinary: (nextText) => controller.updateText(nextText),
    };
    host.sessions.commit(session);
    await controller.load();
    return generation === host.getRenderGeneration();
  } finally {
    if (generation !== host.getRenderGeneration() && session) {
      if (host.sessions.current() === session) {
        host.sessions.disposeActive();
      } else {
        session.dispose();
      }
    }
    host.finishRender(generation);
  }
}

export function renderDiffSession(
  host: ViewerSessionHost,
  text: string,
  state: ViewerRenderState,
  ports: DiffPreviewPorts,
): boolean {
  const docLabel = state.archiveEntry
    ? basename(state.archiveEntry)
    : (state.sourcePath ? basename(state.sourcePath) : "無題");
  if (host.sessions.current()?.tryUpdateDiff?.(text, docLabel, state.diffTargetPath, state.diffDocError)) {
    return true;
  }
  const generation = host.beginRender();
  host.sessions.disposeActive();
  host.revokeArchiveAssetUrls();
  try {
    const controller: DiffPreviewController = createDiffPreviewController(
      host.content,
      host.summary,
      ports,
      {
        docText: text,
        docLabel,
        defaultDir: state.sourcePath,
        initialTargetPath: state.diffTargetPath ?? null,
        initialDocError: state.diffDocError ?? null,
      },
    );
    host.sessions.commit({
      id: "diff",
      disposeBeforeNextRender: true,
      dispose: () => controller.dispose(),
      tryUpdateDiff: (nextText, nextLabel, nextTarget, nextError) => {
        controller.updateText(nextText, nextLabel, nextError);
        if (nextTarget) {
          controller.setTargetPath(nextTarget, nextError);
        }
        return true;
      },
    });
    return generation === host.getRenderGeneration();
  } finally {
    host.finishRender(generation);
  }
}
