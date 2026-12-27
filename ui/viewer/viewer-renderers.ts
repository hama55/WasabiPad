import {
  commitGitFile,
  commitGitFiles,
  diffTextWithFile,
  openExternalUrl,
  pickDiffTargetFile,
  probeBinaryPreview,
  readBinaryChunk,
  readGitBranches,
  readGitFileCommitTextDiff,
  readGitFileHistory,
  readGitFileWorktreeTextDiff,
  readGitFiles,
  readGitHistory,
  readGitTextDiff,
  readGitWorktreeFiles,
  readGitWorktreeTextDiff,
  readOfficeMedia,
  readOfficePreview,
  readOfficeSheetRange,
  readSqlitePreview,
  releaseOfficeSession,
  searchBinaryPreview,
  searchOfficePreview,
  type ViewerFormat,
} from "../api";
import { getSetting, setSetting } from "../settings/settings";
import {
  renderBinarySession,
  renderCommandOutputErrorSession,
  renderCommandOutputLoadingSession,
  renderDiffSession,
  renderGitSession,
  renderOfficeSession,
  renderSqliteSession,
  renderVideoSession,
  type ViewerRenderState,
  type ViewerSessionHost,
  type ViewerSessionManager,
} from "./viewer-controller";

export type ViewerStateRenderer = (
  text: string,
  state: ViewerRenderState,
  nextImageZoom: number,
) => boolean | Promise<boolean>;

export interface ViewerRendererRegistryDeps {
  sessionHost: ViewerSessionHost;
  sessions: ViewerSessionManager;
  isDisposed: () => boolean;
  renderCsv: (text: string, state: ViewerRenderState) => boolean | Promise<boolean>;
  renderMarkdown: (text: string, state: ViewerRenderState) => boolean | Promise<boolean>;
  renderImage: (text: string, state: ViewerRenderState, nextImageZoom: number) => Promise<boolean>;
  renderPdf: (state: ViewerRenderState) => Promise<boolean>;
  renderHtml: (text: string, state: ViewerRenderState) => Promise<boolean>;
  renderExternalOutput: (state: ViewerRenderState, requireLoadedOutput: boolean) => Promise<boolean>;
  showContextMenu: (x: number, y: number, gitFile?: HTMLButtonElement) => void;
  renderCommandOutputLoading?: typeof renderCommandOutputLoadingSession;
  renderCommandOutputError?: typeof renderCommandOutputErrorSession;
  overrides?: Partial<Record<ViewerFormat, ViewerStateRenderer>>;
}

export function createViewerRendererRegistry(deps: ViewerRendererRegistryDeps) {
  const { sessionHost, sessions } = deps;
  const renderLoading = deps.renderCommandOutputLoading ?? renderCommandOutputLoadingSession;
  const renderError = deps.renderCommandOutputError ?? renderCommandOutputErrorSession;

  const VIEWER_RENDERERS: Record<ViewerFormat, ViewerStateRenderer> = {
    csv: (text, state) => deps.renderCsv(text, state),
    markdown: (text, state) => deps.renderMarkdown(text, state),
    image: (text, state, nextImageZoom) => deps.renderImage(text, state, nextImageZoom),
    pdf: (_text, state) => deps.renderPdf(state),
    html: (text, state) => deps.renderHtml(text, state),
    sqlite: (_text, state) => renderSqliteSession(sessionHost, state, {
      read: readSqlitePreview,
      getRowLimit: () => getSetting("sqlitePreviewRows"),
    }),
    video: (_text, state) => renderVideoSession(sessionHost, state),
    office: (_text, state) => renderOfficeSession(sessionHost, state, {
      readPreview: readOfficePreview,
      readSheetRange: readOfficeSheetRange,
      readMedia: readOfficeMedia,
      searchOffice: searchOfficePreview,
      releaseSession: releaseOfficeSession,
      openExternalUrl,
    }),
    git: (text, state) => renderGitSession(
      sessionHost,
      text,
      state,
      {
        history: readGitHistory,
        files: readGitFiles,
        diff: readGitTextDiff,
        branches: readGitBranches,
        worktreeFiles: readGitWorktreeFiles,
        worktreeDiff: readGitWorktreeTextDiff,
        fileHistory: (filePath, head, offset) => readGitFileHistory(filePath, head, offset, null),
        fileWorktreeDiff: readGitFileWorktreeTextDiff,
        fileCommitDiff: readGitFileCommitTextDiff,
        commit: commitGitFiles,
        commitFile: commitGitFile,
        getRatio: () => getSetting("gitPreviewRatio"),
        saveRatio: (ratio) => setSetting("gitPreviewRatio", ratio),
      },
      (event, target) => {
        const gitFile = target.closest<HTMLButtonElement>("button[data-file][data-commit]");
        if (!gitFile) return false;
        event.preventDefault();
        deps.showContextMenu(event.clientX, event.clientY, gitFile);
        return true;
      },
    ),
    binary: (text, state) => renderBinarySession(sessionHost, text, state, {
      probe: () => probeBinaryPreview(state.sourcePath, state.archivePath, state.archiveEntry),
      readChunk: (offset, length) =>
        readBinaryChunk(state.sourcePath, state.archivePath, state.archiveEntry, offset, length),
      search: (needle, fromOffset, forward) =>
        searchBinaryPreview(
          state.sourcePath,
          state.archivePath,
          state.archiveEntry,
          Array.from(needle),
          fromOffset,
          forward,
        ),
    }),
    diff: (text, state) => renderDiffSession(sessionHost, text, state, {
      pickTargetFile: (defaultDir) => pickDiffTargetFile(defaultDir),
      computeDiff: (docText, targetPath, fullContext, swapSides) =>
        diffTextWithFile(docText, targetPath, fullContext, swapSides),
    }),
    ...deps.overrides,
  };

  async function renderState(
    state: ViewerRenderState,
    nextImageZoom: number,
    requireLoadedOutput = false,
  ): Promise<boolean> {
    if (deps.isDisposed()) return false;
    if (sessions.current()?.id === "video") {
      sessions.disposeActive();
    }
    if (state.commandOutput?.status === "loading") {
      return renderLoading(sessionHost, state.commandOutput.command_label);
    }
    if (state.commandOutput?.status === "error") {
      return renderError(sessionHost, state.commandOutput);
    }
    if (state.externalOutputPath) return deps.renderExternalOutput(state, requireLoadedOutput);
    return VIEWER_RENDERERS[state.format](state.text, state, nextImageZoom);
  }

  return { renderState };
}
