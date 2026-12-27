import type {
  GitBranch,
  GitChangedFile,
  GitCommitResult,
  GitFileHistory,
  GitHistory,
  TextDiffResult,
} from "../api";
import { basename, comparablePath } from "../shared/path";
import { GIT_PREVIEW_MIN_RATIO, GIT_PREVIEW_MAX_RATIO } from "../shared/preview-layout";
import { createDiffResultView, createDiffViewStateStore } from "./viewer-diff";

export type GitPreviewMode = "repo" | "file";

export interface GitPreviewPayloadData {
  token: string;
  mode?: GitPreviewMode;
  gitPath?: string;
  repoRoot?: string;
  filePath?: string;
  relPath?: string;
  dirtyFiles?: string[];
}

export interface GitPreviewFileTarget {
  repoRoot: string;
  filePath: string;
  relPath: string;
}

export interface GitPreviewOptions {
  mode?: GitPreviewMode;
  repoRoot?: string;
  fileTarget?: GitPreviewFileTarget;
  initialDirtyFiles?: string[];
}

function hasCommitSubject(message: string): boolean {
  const firstLine = message.replace(/\r\n?/g, "\n").split("\n", 1)[0] ?? "";
  return firstLine.trim().length > 0;
}

function formatCommitError(reason: unknown): string {
  const text = reason instanceof Error ? reason.message : String(reason);
  if (/user\.name|user\.email|author identity unknown|please tell me who you are/i.test(text)) {
    return `${text}\nGit の user.name / user.email が未設定の可能性があります。git config で設定してください。`;
  }
  return text;
}

const gitDiffViewState = createDiffViewStateStore();

export function resetGitDiffPreviewViewState(): void {
  gitDiffViewState.reset();
}

export interface GitPreviewState {
  head: string | null;
  branch: string | null;
  count: number;
  expanded: string[];
  commit: string | null;
  file: string | null;
  historyScroll: number;
  diffScroll: number;
}

export interface GitPreviewTarget {
  path: string;
  documentPath: string;
  collapsed: boolean;
}

export interface GitPreviewPorts {
  branches: (path: string) => Promise<GitBranch[]>;
  worktreeFiles: (path: string) => Promise<GitChangedFile[]>;
  worktreeDiff: (path: string, file: string, fullContext: boolean) => Promise<TextDiffResult>;
  history: (path: string, head: string | null, offset: number) => Promise<GitHistory>;
  files: (path: string, commit: string) => Promise<GitChangedFile[]>;
  diff: (path: string, commit: string, file: string, fullContext: boolean) => Promise<TextDiffResult>;
  fileHistory?: (path: string, head: string | null, offset: number) => Promise<GitFileHistory>;
  fileWorktreeDiff?: (path: string, fullContext: boolean) => Promise<TextDiffResult>;
  fileCommitDiff?: (
    path: string,
    head: string | null,
    commit: string,
    filePath: string,
    fullContext: boolean,
  ) => Promise<TextDiffResult>;
  commit?: (path: string, files: string[], message: string) => Promise<GitCommitResult>;
  commitFile?: (path: string, message: string) => Promise<GitCommitResult>;
  getRatio: () => number;
  saveRatio: (ratio: number) => void;
}

export function createGitPreviewController(
  host: HTMLElement,
  summary: HTMLElement,
  path: string,
  ports: GitPreviewPorts,
  options: GitPreviewOptions = {},
) {
  const mode: GitPreviewMode = options.mode === "file" ? "file" : "repo";
  const fileTarget: GitPreviewFileTarget | null = mode === "file" ? (options.fileTarget ?? null) : null;
  const listeners = new AbortController();
  let worktreeListeners: AbortController | null = null;
  let treeListeners: AbortController | null = null;
  let branchListeners: AbortController | null = null;
  function createChildAbortController(): AbortController {
    const controller = new AbortController();
    if (listeners.signal.aborted) {
      controller.abort();
    } else {
      listeners.signal.addEventListener("abort", () => controller.abort(), {
        once: true,
        signal: controller.signal,
      });
    }
    return controller;
  }
  const root = document.createElement("section");
  root.className = "git-preview";
  const historyPane = document.createElement("div");
  historyPane.className = mode === "file" ? "git-history git-history-file" : "git-history";
  const branch = document.createElement("button");
  branch.type = "button";
  branch.setAttribute("aria-label", "閲覧ブランチを選択");
  branch.setAttribute("aria-expanded", "false");
  const branchPanel = document.createElement("div");
  branchPanel.className = "git-branch-panel";
  branchPanel.setAttribute("popover", "auto");
  branchPanel.setAttribute("aria-label", "ブランチ一覧");
  const branchSearch = document.createElement("input");
  branchSearch.type = "search";
  branchSearch.placeholder = "ブランチを検索";
  branchSearch.setAttribute("aria-label", "ブランチを検索");
  const branchChoices = document.createElement("div");
  branchPanel.append(branchSearch, branchChoices);

  // Common commit panel (repo mode: with select-all toggle; file mode: without checkboxes)
  const commitPanel = document.createElement("div");
  commitPanel.className = "git-commit-panel";
  commitPanel.dataset.gitCommitPanel = "";
  commitPanel.hidden = true;
  const commitWarning = document.createElement("div");
  commitWarning.className = "git-commit-warning";
  commitWarning.setAttribute("role", "status");
  commitWarning.hidden = true;
  const commitBranchNote = document.createElement("div");
  commitBranchNote.className = "git-commit-branch-note";
  commitBranchNote.hidden = true;
  const commitBlocker = document.createElement("div");
  commitBlocker.className = "git-commit-blocker";
  commitBlocker.setAttribute("role", "status");
  commitBlocker.hidden = true;
  const commitMessage = document.createElement("textarea");
  commitMessage.className = "git-commit-message";
  commitMessage.rows = 2;
  commitMessage.placeholder = "コミットメッセージ（Ctrl+Enter でコミット）";
  commitMessage.setAttribute("aria-label", "コミットメッセージ");
  const commitActions = document.createElement("div");
  commitActions.className = "git-commit-actions";
  let selectAllCheckbox: HTMLInputElement | null = null;
  let selectAllText: HTMLSpanElement | null = null;
  if (mode === "repo") {
    const selectAllLabel = document.createElement("label");
    selectAllLabel.className = "git-commit-select-all";
    selectAllCheckbox = document.createElement("input");
    selectAllCheckbox.type = "checkbox";
    selectAllCheckbox.dataset.action = "git-select-all";
    selectAllCheckbox.checked = true;
    selectAllText = document.createElement("span");
    selectAllText.textContent = "全解除";
    selectAllLabel.append(selectAllCheckbox, selectAllText);
    commitActions.append(selectAllLabel);
  }
  const commitButton = document.createElement("button");
  commitButton.type = "button";
  commitButton.dataset.action = "git-commit";
  commitButton.disabled = true;
  commitActions.append(commitButton);
  const commitError = document.createElement("p");
  commitError.className = "git-commit-error";
  commitError.setAttribute("aria-live", "assertive");
  commitError.hidden = true;
  commitPanel.append(commitWarning, commitBranchNote, commitBlocker, commitMessage, commitActions, commitError);

  const worktree = document.createElement("details");
  worktree.dataset.commit = "worktree";
  const worktreeLabel = document.createElement("summary");
  const worktreeBody = document.createElement("div");
  worktreeBody.className = "git-files";
  if (mode === "repo") {
    worktree.append(worktreeLabel, commitPanel, worktreeBody);
  } else {
    worktree.append(worktreeLabel, worktreeBody);
  }

  const fileModeHeader = document.createElement("div");
  fileModeHeader.className = "git-file-mode-header";
  const fileTargetHeading = document.createElement("div");
  fileTargetHeading.className = "git-file-target";
  if (fileTarget) {
    fileTargetHeading.textContent = fileTarget.relPath;
    fileTargetHeading.title = fileTarget.relPath;
  }
  const fileWorktreeSection = document.createElement("section");
  fileWorktreeSection.className = "git-file-worktree";
  fileWorktreeSection.setAttribute("aria-label", "未コミット状態");
  const fileWorktreeHeading = document.createElement("div");
  fileWorktreeHeading.className = "git-file-section-heading";
  const fileWorktreeRowHost = document.createElement("div");
  fileWorktreeRowHost.className = "git-file-worktree-row";
  if (mode === "file") {
    fileModeHeader.append(fileTargetHeading, branch, branchPanel);
    fileWorktreeSection.append(fileWorktreeHeading, fileWorktreeRowHost, commitPanel);
  }

  const tree = document.createElement("div");
  tree.className = mode === "file" ? "git-commits git-commits-flat" : "git-commits";
  tree.setAttribute("aria-label", mode === "file" ? "このファイルのコミット履歴" : "コミット履歴と変更ファイル");
  const more = document.createElement("button");
  more.type = "button";
  more.textContent = "さらに読み込む";
  more.dataset.action = "git-more";
  more.hidden = true;
  const error = document.createElement("p");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const separator = document.createElement("div");
  separator.className = "git-separator";
  separator.tabIndex = 0;
  separator.setAttribute("role", "separator");
  separator.setAttribute("aria-orientation", "vertical");
  separator.setAttribute("aria-label", "Gitプレビュー履歴ペインの幅");
  const diffPane = document.createElement("div");
  diffPane.className = "git-diff";
  diffPane.tabIndex = 0;
  diffPane.setAttribute("aria-label", "選択ファイルの差分");
  const diffLeftControls = document.createElement("div");
  diffLeftControls.className = "diff-toolbar-group";
  const diffFileTitle = document.createElement("h3");
  diffFileTitle.className = "git-diff-file-title";
  diffLeftControls.append(diffFileTitle);
  const diffView = createDiffResultView(diffPane, {
    state: gitDiffViewState,
    leftControls: diffLeftControls,
    showSwapButton: false,
    onFullContextChange: () => {
      if (state.commit && state.file) {
        void selectFile(state.commit, state.file);
      } else {
        diffView.render();
      }
    },
  });
  diffView.setEmptyText("");
  diffView.render();
  if (mode === "file") {
    historyPane.append(fileModeHeader, error, fileWorktreeSection, tree, more);
  } else {
    historyPane.append(worktree, branch, branchPanel, error, tree, more);
  }
  root.append(historyPane, separator, diffPane);
  host.replaceChildren(root);
  let disposed = false;
  let visible = true;
  let generation = 0;
  let diffGeneration = 0;
  let history: GitHistory | null = null;
  let fileHistory: GitFileHistory | null = null;
  let selectedBranch: GitBranch | null = null;
  let workingBranch: string | null = null;
  let workingHead: string | null = null;
  let branches: GitBranch[] = [];
  let workingChanged: GitChangedFile[] = [];
  let fileWorktreeEntry: GitChangedFile | null = null;
  const selectedCommitPaths = new Set<string>();
  let hasInitializedSelection = false;
  let dirtyFiles: string[] = [...(options.initialDirtyFiles ?? [])];
  let committing = false;
  const initialState = (): GitPreviewState => ({ head: null, branch: null, count: 100, expanded: [], commit: null, file: null, historyScroll: 0, diffScroll: 0 });
  let state = initialState();
  const fileCache = new Map<string, GitChangedFile[]>();

  function syncSelectionWithWorktree(changed: GitChangedFile[], resetToAll: boolean) {
    if (mode !== "repo") return;
    if (resetToAll || !hasInitializedSelection) {
      selectedCommitPaths.clear();
      for (const item of changed) selectedCommitPaths.add(item.path);
      hasInitializedSelection = true;
      return;
    }
    const existing = new Set(workingChanged.map((item) => item.path));
    const currentSet = new Set(changed.map((item) => item.path));
    for (const p of Array.from(selectedCommitPaths)) {
      if (!currentSet.has(p)) selectedCommitPaths.delete(p);
    }
    for (const item of changed) {
      if (!existing.has(item.path)) selectedCommitPaths.add(item.path);
    }
  }

  function syncCommitControls() {
    const canCommitPort = mode === "file" ? Boolean(ports.commitFile || ports.commit) : Boolean(ports.commit);
    const hasTargetWorktree = mode === "repo" ? workingChanged.length > 0 : fileWorktreeEntry !== null;
    commitPanel.hidden = !canCommitPort || !hasTargetWorktree;
    if (commitPanel.hidden) return;

    // Unsaved edits warning
    if (mode === "file") {
      const hasDirty = fileTarget !== null
        && dirtyFiles.some((f) => comparablePath(f) === comparablePath(fileTarget.filePath));
      commitWarning.hidden = !hasDirty;
      commitWarning.textContent = hasDirty
        ? "このファイルにはWasabiPad内に未保存の編集があります（保存前の内容はコミットに含まれません）"
        : "";
    } else {
      commitWarning.hidden = dirtyFiles.length === 0;
      commitWarning.textContent = dirtyFiles.length === 1
        ? `WasabiPad内に未保存の編集があります: ${basename(dirtyFiles[0])}（保存前の内容はコミットに含まれません）`
        : dirtyFiles.length > 1
          ? `WasabiPad内に未保存の編集が${dirtyFiles.length}件あります（保存前の内容はコミットに含まれません）`
          : "";
    }

    const isDifferentBranch = selectedBranch !== null
      && workingBranch !== null
      && (selectedBranch.remote || selectedBranch.name !== workingBranch);
    commitBranchNote.hidden = !isDifferentBranch;
    commitBranchNote.textContent = isDifferentBranch ? `作業ブランチ ${workingBranch} にコミット` : "";

    const hasConflicts = workingChanged.some((item) => item.status === "U");
    const isDetachedHead = workingBranch === null;
    const reasons = [
      hasConflicts ? "競合ファイルがあるためコミットできません（競合を解消してからコミットしてください）" : "",
      isDetachedHead ? "detached HEAD のためコミットできません" : "",
    ].filter(Boolean);
    commitBlocker.hidden = reasons.length === 0;
    commitBlocker.textContent = reasons.join("\n");

    let selectedCount = 0;
    if (mode === "repo") {
      selectedCount = workingChanged.filter((item) => selectedCommitPaths.has(item.path)).length;
      const allSelected = workingChanged.length > 0 && selectedCount === workingChanged.length;
      if (selectAllCheckbox && selectAllText) {
        selectAllCheckbox.checked = allSelected;
        selectAllCheckbox.indeterminate = selectedCount > 0 && selectedCount < workingChanged.length;
        selectAllCheckbox.disabled = committing;
        selectAllText.textContent = allSelected ? "全解除" : "全選択";
      }
      worktreeBody.querySelectorAll<HTMLInputElement>("input[data-commit-check]").forEach((cb) => {
        cb.checked = selectedCommitPaths.has(cb.dataset.commitCheck ?? "");
        cb.disabled = committing;
      });
    }

    if (committing) {
      commitButton.textContent = "コミット中…";
    } else if (mode === "repo") {
      commitButton.textContent = isDifferentBranch
        ? `作業ブランチ ${workingBranch} にコミット (${selectedCount}件)`
        : `コミット (${selectedCount}件)`;
    } else {
      commitButton.textContent = isDifferentBranch
        ? `作業ブランチ ${workingBranch} にコミット`
        : "このファイルをコミット";
    }

    commitMessage.disabled = committing;
    commitButton.disabled = committing
      || hasConflicts
      || isDetachedHead
      || !hasCommitSubject(commitMessage.value)
      || (mode === "repo" ? selectedCount === 0 : !fileWorktreeEntry);
  }

  async function submitCommit() {
    if (disposed || committing || commitButton.disabled) return;
    commitError.hidden = true;
    commitError.textContent = "";
    committing = true;
    syncCommitControls();
    try {
      let result: GitCommitResult;
      if (mode === "file") {
        if (!fileTarget || !fileWorktreeEntry) return;
        if (ports.commitFile) {
          result = await ports.commitFile(fileTarget.filePath, commitMessage.value);
        } else if (ports.commit) {
          result = await ports.commit(path, [fileWorktreeEntry.path], commitMessage.value);
        } else {
          return;
        }
      } else {
        if (!ports.commit) return;
        const filesToCommit = workingChanged
          .filter((item) => selectedCommitPaths.has(item.path))
          .map((item) => item.path);
        if (filesToCommit.length === 0) return;
        result = await ports.commit(path, filesToCommit, commitMessage.value);
      }
      if (disposed) return;
      commitMessage.value = "";
      committing = false;
      if (mode === "file") {
        const switchBack = selectedBranch !== null;
        if (switchBack) selectedBranch = null;
        await load(true, switchBack, result.oid);
      } else {
        await load(true, false, result.oid);
      }
    } catch (reason) {
      if (disposed) return;
      commitError.textContent = formatCommitError(reason);
      commitError.hidden = false;
    } finally {
      if (!disposed) {
        committing = false;
        syncCommitControls();
      }
    }
  }

  commitMessage.addEventListener("input", () => syncCommitControls(), { signal: listeners.signal });
  commitMessage.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.ctrlKey && !event.isComposing) {
      event.preventDefault();
      if (!commitButton.disabled) void submitCommit();
    }
  }, { signal: listeners.signal });
  commitButton.addEventListener("click", () => { void submitCommit(); }, { signal: listeners.signal });
  selectAllCheckbox?.addEventListener("change", () => {
    if (committing) return;
    const allSelected = workingChanged.length > 0
      && workingChanged.every((item) => selectedCommitPaths.has(item.path));
    if (allSelected) {
      selectedCommitPaths.clear();
    } else {
      for (const item of workingChanged) selectedCommitPaths.add(item.path);
    }
    syncCommitControls();
  }, { signal: listeners.signal });

  function publish() {
    if (disposed) return;
    state = { ...state, expanded: Array.from(historyPane.querySelectorAll<HTMLDetailsElement>("details[data-commit]")).filter(item => item.open).map(item => item.dataset.commit!), historyScroll: historyPane.scrollTop, diffScroll: diffView.body.scrollTop };
  }
  function showError(reason: unknown) {
    error.textContent = String(reason);
    error.hidden = false;
    summary.textContent = "Git履歴を読み込めません";
  }
  async function selectFile(commit: string, file: string) {
    const request = ++diffGeneration;
    state.commit = commit;
    state.file = file;
    state.diffScroll = 0;
    historyPane.querySelectorAll<HTMLButtonElement>("button[data-file]").forEach(button => {
      const selected = button.dataset.file === file && button.dataset.commit === commit;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    diffFileTitle.textContent = file;
    diffFileTitle.title = file;
    diffView.setHasTarget(true);
    diffView.setLoading(true, "差分を読み込み中…");
    diffView.render();
    publish();
    try {
      const fullContext = gitDiffViewState.getFullContext();
      const result = await (commit === "worktree"
        ? (mode === "file" && fileTarget && ports.fileWorktreeDiff
          ? ports.fileWorktreeDiff(fileTarget.filePath, fullContext)
          : ports.worktreeDiff(path, file, fullContext))
        : (mode === "file" && fileTarget && ports.fileCommitDiff
          ? ports.fileCommitDiff(fileTarget.filePath, fileHistory?.head ?? null, commit, file, fullContext)
          : ports.diff(path, commit, file, fullContext)));
      if (disposed || request !== diffGeneration) return;
      const leftLabel = commit === "worktree" ? "HEAD（変更前）" : "変更前";
      const rightLabel = commit === "worktree" ? "作業ファイル（変更後）" : `${commit.slice(0, 8)}（変更後）`;
      diffView.setLoading(false);
      diffView.setResult(result, { leftTitle: leftLabel, rightTitle: rightLabel });
      diffView.render();
      summary.textContent = `${commit === "worktree" ? "未コミット" : commit.slice(0, 8)} · ${file}`;
      diffView.body.scrollTop = 0;
      publish();
    } catch (reason) {
      if (!disposed && request === diffGeneration) {
        diffView.setLoading(false);
        diffView.setResult({
          status: "readError",
          message: `差分を読み込めません: ${String(reason)}`,
          addedLines: 0,
          removedLines: 0,
          changeCount: 0,
          fallback: false,
          hunks: [],
        }, null);
        diffView.render();
        publish();
      }
    }
  }
  async function populate(details: HTMLDetailsElement, commit: string, request: number) {
    const body = details.querySelector<HTMLDivElement>(".git-files")!;
    if (body.dataset.loaded) return;
    body.textContent = "変更ファイルを読み込み中…";
    try {
      let files = fileCache.get(commit);
      if (!files) { files = await (commit === "worktree" ? ports.worktreeFiles(path) : ports.files(path, commit)); fileCache.set(commit, files); }
      if (disposed || request !== generation || !details.isConnected && !root.contains(details)) return;
      body.replaceChildren();
      body.dataset.loaded = "1";
      let signal: AbortSignal;
      if (details === worktree) {
        worktreeListeners?.abort();
        worktreeListeners = createChildAbortController();
        signal = worktreeListeners.signal;
      } else {
        signal = treeListeners?.signal ?? listeners.signal;
      }
      if (files.length === 0) body.textContent = commit === "worktree" ? "変更なし" : "変更ファイルなし";
      for (const file of files) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.file = file.path;
        button.dataset.commit = commit;
        if (file.oldPath) button.dataset.oldPath = file.oldPath;
        const labels = commit === "worktree" ? file.status === "U" ? "競合" : [file.indexStatus ? "ステージ済み" : "", file.worktreeStatus === "?" ? "未追跡" : file.worktreeStatus ? "未ステージ" : ""].filter(Boolean).join("・") : "";
        const labelText = `${file.status}${labels ? `（${labels}）` : ""}  ${file.oldPath ? `${file.oldPath} → ` : ""}${file.path}`;
        button.textContent = labelText;
        button.setAttribute("aria-pressed", String(state.commit === commit && state.file === file.path));
        button.classList.toggle("selected", state.commit === commit && state.file === file.path);
        button.addEventListener("click", () => { if (!tree.hasAttribute("inert")) void selectFile(commit, file.path); }, { signal });
        if (commit === "worktree" && mode === "repo" && ports.commit) {
          const row = document.createElement("div");
          row.className = "git-file-row";
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.dataset.commitCheck = file.path;
          if (file.oldPath) checkbox.dataset.oldPath = file.oldPath;
          checkbox.checked = selectedCommitPaths.has(file.path);
          checkbox.disabled = committing;
          checkbox.setAttribute("aria-label", `${file.path} をコミットに含める`);
          checkbox.addEventListener("change", () => {
            if (checkbox.checked) selectedCommitPaths.add(file.path);
            else selectedCommitPaths.delete(file.path);
            syncCommitControls();
          }, { signal });
          row.append(checkbox, button);
          body.append(row);
        } else {
          body.append(button);
        }
      }
      if (details === worktree) syncCommitControls();
    } catch (reason) { if (!disposed && request === generation) body.textContent = `変更ファイルを読み込めません: ${String(reason)}`; }
  }
  function renderFileWorktreeRow() {
    worktreeListeners?.abort();
    worktreeListeners = createChildAbortController();
    const signal = worktreeListeners.signal;
    fileWorktreeRowHost.replaceChildren();
    if (!fileWorktreeEntry) {
      const clean = document.createElement("div");
      clean.className = "git-file-clean";
      clean.textContent = "変更なし";
      fileWorktreeRowHost.append(clean);
      syncCommitControls();
      return;
    }
    const file = fileWorktreeEntry;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "git-flat-row";
    button.dataset.commit = "worktree";
    button.dataset.file = file.path;
    if (file.oldPath) button.dataset.oldPath = file.oldPath;
    const labels = file.status === "U"
      ? "競合"
      : [file.indexStatus ? "ステージ済み" : "", file.worktreeStatus === "?" ? "未追跡" : file.worktreeStatus ? "未ステージ" : ""].filter(Boolean).join("・");
    button.textContent = `${file.status}${labels ? `（${labels}）` : ""}  ${file.oldPath ? `${file.oldPath} → ` : ""}${file.path}`;
    const selected = state.commit === "worktree" && state.file === file.path;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
    button.addEventListener("click", () => {
      if (!tree.hasAttribute("inert")) void selectFile("worktree", file.path);
    }, { signal });
    fileWorktreeRowHost.append(button);
    syncCommitControls();
  }
  function renderFileCommits() {
    treeListeners?.abort();
    treeListeners = createChildAbortController();
    const treeSignal = treeListeners.signal;
    const commits = fileHistory?.commits ?? [];
    if (commits.length === 0) {
      tree.textContent = "コミットがありません";
      return;
    }
    const nodes = commits.map((commit) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "git-flat-row";
      button.dataset.commit = commit.oid;
      button.dataset.file = commit.filePath;
      const headLine = document.createElement("span");
      headLine.className = "git-flat-head";
      const oidEl = document.createElement("span");
      oidEl.className = "git-flat-oid";
      oidEl.textContent = commit.oid.slice(0, 8);
      const subjectEl = document.createElement("span");
      subjectEl.className = "git-flat-subject";
      subjectEl.textContent = commit.message.split("\n")[0];
      headLine.append(oidEl, subjectEl);
      const metaEl = document.createElement("span");
      metaEl.className = "git-flat-meta";
      const pathNote = commit.oldPath
        ? ` · ${commit.oldPath} → ${commit.filePath}`
        : (fileTarget && commit.filePath !== fileTarget.relPath ? ` · ${commit.filePath}` : "");
      metaEl.textContent = `${commit.author} · ${commit.date}${pathNote}`;
      button.title = `${commit.message}\n${commit.author}\n${commit.date}`;
      button.append(headLine, metaEl);
      const selected = state.commit === commit.oid && state.file === commit.filePath;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", String(selected));
      button.addEventListener("click", () => {
        if (!tree.hasAttribute("inert")) void selectFile(commit.oid, commit.filePath);
      }, { signal: treeSignal });
      return button;
    });
    tree.replaceChildren(...nodes);
  }
  async function renderTree(request: number) {
    treeListeners?.abort();
    treeListeners = createChildAbortController();
    const treeSignal = treeListeners.signal;
    const expanded = new Set(state.expanded);
    const nodes = history!.commits.map(commit => {
      const details = document.createElement("details");
      details.dataset.commit = commit.oid;
      const label = document.createElement("summary");
      label.textContent = `${commit.oid.slice(0, 8)}  ${commit.message.split("\n")[0]}`;
      label.title = `${commit.message}\n${commit.author}\n${commit.date}`;
      const metadata = document.createElement("div");
      metadata.className = "git-metadata";
      metadata.textContent = `${commit.author} · ${commit.date}`;
      const body = document.createElement("div");
      body.className = "git-files";
      details.append(label, metadata, body);
      details.open = expanded.has(commit.oid);
      details.addEventListener("toggle", () => {
        if (disposed || request !== generation) return;
        if (details.open) void populate(details, commit.oid, request);
        publish();
      }, { signal: treeSignal });
      return details;
    });
    tree.replaceChildren(...nodes);
    await Promise.all(nodes.filter(item => item.open).map(item => populate(item, item.dataset.commit!, request)));
  }
  async function load(refresh = false, branchSwitch = false, preferredCommit?: string) {
    if (disposed || !visible) return false;
    const request = ++generation;
    tree.setAttribute("inert", "");
    worktree.setAttribute("inert", "");
    if (mode === "file") fileWorktreeSection.setAttribute("inert", "");
    branch.disabled = true;
    branchPanel.setAttribute("inert", "");
    closeBranches();
    ++diffGeneration;
    error.hidden = true;
    more.disabled = true;
    const saved = { ...state, expanded: [...state.expanded] };
    try {
      if (mode === "file") {
        if (!fileTarget || !ports.fileHistory) throw new Error("ファイル単体Gitプレビューの情報が不足しています");
        const [working, changed] = await Promise.all([
          ports.fileHistory(fileTarget.filePath, selectedBranch || refresh ? null : saved.head, 0),
          ports.worktreeFiles(path),
        ]);
        if (disposed || request !== generation) return false;
        let disappeared = false;
        if (selectedBranch && refresh) {
          const choices = await ports.branches(path);
          if (disposed || request !== generation) return false;
          const sel = selectedBranch;
          selectedBranch = choices.find((item) => item.name === sel.name && item.remote === sel.remote) ?? null;
          disappeared = selectedBranch === null;
        }
        const first = selectedBranch
          ? await ports.fileHistory(
            fileTarget.filePath,
            refresh || branchSwitch ? selectedBranch.oid : saved.head ?? selectedBranch.oid,
            0,
          )
          : working;
        if (disposed || request !== generation) return false;
        fileHistory = first;
        workingChanged = changed;
        fileWorktreeEntry = changed.find((f) => f.path === fileTarget.relPath)
          ?? changed.find((f) => f.oldPath === fileTarget.relPath)
          ?? null;
        workingBranch = working.branch;
        workingHead = working.head;
        fileWorktreeHeading.textContent = `未コミット · ${working.branch ?? "detached HEAD"}`;
        const shownBranch = selectedBranch?.name ?? first.branch;
        const branchChanged = branchSwitch || disappeared || (refresh && (shownBranch !== saved.branch || (shownBranch === null && first.head !== saved.head)));
        const wanted = branchChanged ? 100 : saved.count;
        const maxRefreshSearch = Math.max(wanted, 500);
        while (
          fileHistory.hasMore
          && (
            fileHistory.commits.length < wanted
            || (
              refresh
              && !branchChanged
              && saved.commit !== null
              && saved.commit !== "worktree"
              && fileHistory.commits.length < maxRefreshSearch
              && !fileHistory.commits.some((commit) => commit.oid === saved.commit)
            )
          )
        ) {
          const page = await ports.fileHistory(fileTarget.filePath, fileHistory.head, fileHistory.commits.length);
          if (disposed || request !== generation) return false;
          fileHistory.commits.push(...page.commits);
          fileHistory.hasMore = page.hasMore;
        }
        state = { ...saved, head: first.head, branch: shownBranch, count: fileHistory.commits.length };
        if (branchChanged) state = { ...state, expanded: [], commit: null, file: null, historyScroll: 0, diffScroll: 0 };
        branch.textContent = `${selectedBranch?.remote ? "リモート · " : ""}${shownBranch ?? (first.head ? `detached HEAD · ${first.head.slice(0, 8)}` : "HEAD")} ▾`;
        more.hidden = !fileHistory.hasMore;

        const preferredEntry = preferredCommit
          ? fileHistory.commits.find((c) => c.oid === preferredCommit)
          : undefined;
        let selectedCommit: string | null = null;
        let selectedFilePath: string | null = null;
        if (preferredEntry) {
          selectedCommit = preferredEntry.oid;
          selectedFilePath = preferredEntry.filePath;
        } else if (state.commit === "worktree" && fileWorktreeEntry) {
          selectedCommit = "worktree";
          selectedFilePath = fileWorktreeEntry.path;
        } else if (state.commit && fileHistory.commits.some((c) => c.oid === state.commit)) {
          const matched = fileHistory.commits.find((c) => c.oid === state.commit)!;
          selectedCommit = matched.oid;
          selectedFilePath = matched.filePath;
        } else if (!branchSwitch && fileWorktreeEntry) {
          selectedCommit = "worktree";
          selectedFilePath = fileWorktreeEntry.path;
        } else if (fileHistory.commits[0]) {
          selectedCommit = fileHistory.commits[0].oid;
          selectedFilePath = fileHistory.commits[0].filePath;
        }

        const initial = !state.commit || state.commit !== selectedCommit || state.file !== selectedFilePath;
        renderFileWorktreeRow();
        renderFileCommits();
        if (selectedCommit && selectedFilePath) {
          const scroll = initial ? 0 : saved.diffScroll;
          await selectFile(selectedCommit, selectedFilePath);
          if (disposed || request !== generation) return false;
          diffView.body.scrollTop = scroll;
        } else {
          state.commit = null;
          state.file = null;
          diffFileTitle.textContent = fileTarget.relPath;
          diffView.setHasTarget(false);
          diffView.setResult(null, null);
          diffView.setEmptyText("変更なし");
          diffView.render();
          summary.textContent = `${fileTarget.relPath} · 変更なし`;
        }
        historyPane.scrollTop = branchChanged ? 0 : saved.historyScroll;
        publish();
        if (disappeared) { error.textContent = "閲覧ブランチが見つからないため現在の作業HEADを表示しています"; error.hidden = false; }
        return true;
      }

      const [working, changed] = await Promise.all([ports.history(path, selectedBranch || refresh ? null : saved.head, 0), ports.worktreeFiles(path)]);
      if (disposed || request !== generation) return false;
      let disappeared = false;
      if (preferredCommit && changed.length === 0 && selectedBranch !== null) {
        selectedBranch = null;
      } else if (selectedBranch && refresh) {
        const choices = await ports.branches(path);
        if (disposed || request !== generation) return false;
        const selected = selectedBranch;
        selectedBranch = choices.find(item => item.name === selected.name && item.remote === selected.remote) ?? null;
        disappeared = selectedBranch === null;
      }
      const first = selectedBranch ? await ports.history(path, refresh || branchSwitch ? selectedBranch.oid : saved.head ?? selectedBranch.oid, 0) : working;
      if (disposed || request !== generation) return false;
      history = first;
      syncSelectionWithWorktree(changed, !refresh || branchSwitch || Boolean(preferredCommit && changed.length === 0));
      workingChanged = changed;
      fileCache.set("worktree", changed);
      worktreeBody.removeAttribute("data-loaded");
      workingBranch = working.branch;
      workingHead = working.head;
      worktreeLabel.textContent = `未コミット · ${working.branch ?? "detached HEAD"}`;
      const shownBranch = selectedBranch?.name ?? first.branch;
      const branchChanged = branchSwitch || disappeared || refresh && (shownBranch !== saved.branch || shownBranch === null && first.head !== saved.head);
      const wanted = branchChanged ? 100 : saved.count;
      const maxRefreshSearch = Math.max(wanted, 500);
      while (
        history.hasMore
        && (
          history.commits.length < wanted
          || (
            refresh
            && !branchChanged
            && saved.commit !== null
            && saved.commit !== "worktree"
            && history.commits.length < maxRefreshSearch
            && !history.commits.some(commit => commit.oid === saved.commit)
          )
        )
      ) {
        const page = await ports.history(path, history.head, history.commits.length);
        if (disposed || request !== generation) return false;
        history.commits.push(...page.commits);
        history.hasMore = page.hasMore;
      }
      state = { ...saved, head: first.head, branch: shownBranch, count: history.commits.length };
      if (branchChanged) state = { ...state, expanded: [], commit: null, file: null, historyScroll: 0, diffScroll: 0 };
      branch.textContent = `${selectedBranch?.remote ? "リモート · " : ""}${shownBranch ?? (first.head ? `detached HEAD · ${first.head.slice(0, 8)}` : "HEAD")} ▾`;
      more.hidden = !history.hasMore;
      const selected = preferredCommit && changed.length === 0 && history.commits.some(commit => commit.oid === preferredCommit)
        ? preferredCommit
        : state.commit === "worktree" && changed.length ? "worktree"
        : state.commit && history.commits.some(commit => commit.oid === state.commit) ? state.commit
        : !branchSwitch && changed.length ? "worktree" : history.commits[0]?.oid;
      const initial = !state.commit || state.commit !== selected;
      const forceExpandWorktree = !refresh || branchChanged;
      if (forceExpandWorktree) state.expanded = [...new Set([...state.expanded, "worktree"])];
      if (selected && initial) state.expanded = [...new Set([...state.expanded, selected])];
      worktree.open = state.expanded.includes("worktree");
      await populate(worktree, "worktree", request);
      await renderTree(request);
      if (disposed || request !== generation) return false;
      if (selected) {
        const files = fileCache.get(selected) ?? await ports.files(path, selected);
        if (disposed || request !== generation) return false;
        fileCache.set(selected, files);
        const file = files.find(file => file.path === state.file)?.path ?? files[0]?.path;
        if (file) {
          const scroll = initial ? 0 : saved.diffScroll;
          await selectFile(selected, file);
          if (disposed || request !== generation) return false;
          diffView.body.scrollTop = scroll;
        } else {
          state.commit = selected;
          state.file = null;
          diffFileTitle.textContent = "";
          diffView.setHasTarget(false);
          diffView.setResult(null, null);
          diffView.setEmptyText("変更ファイルなし");
          diffView.render();
        }
      } else {
        state.commit = null;
        state.file = null;
        tree.textContent = "コミットがありません";
        diffFileTitle.textContent = "";
        diffView.setHasTarget(false);
        diffView.setResult(null, null);
        diffView.setEmptyText("");
        diffView.render();
        summary.textContent = "コミットがありません";
      }
      historyPane.scrollTop = branchChanged ? 0 : saved.historyScroll;
      publish();
      if (disappeared) { error.textContent = "閲覧ブランチが見つからないため現在の作業HEADを表示しています"; error.hidden = false; }
      return true;
    } catch (reason) { if (!disposed && request === generation) showError(reason); return !disposed && request === generation; }
    finally {
      if (!disposed && request === generation) {
        more.disabled = false;
        branch.disabled = false;
        tree.removeAttribute("inert");
        worktree.removeAttribute("inert");
        if (mode === "file") fileWorktreeSection.removeAttribute("inert");
        branchPanel.removeAttribute("inert");
        syncCommitControls();
      }
    }
  }

  function closeBranches() {
    const wasOpen = branchPanel.hasAttribute("data-open");
    branchPanel.hidePopover?.();
    branchPanel.removeAttribute("data-open");
    branch.setAttribute("aria-expanded", "false");
    if (wasOpen) branch.focus();
  }
  function chooseBranch(choice: GitBranch | null) {
    if (disposed || !visible || branch.disabled) return;
    selectedBranch = choice;
    closeBranches();
    void load(true, true);
  }
  function renderBranches() {
    branchListeners?.abort();
    branchListeners = createChildAbortController();
    const branchSignal = branchListeners.signal;
    branchChoices.replaceChildren();
    const query = branchSearch.value.toLocaleLowerCase();
      if (workingBranch === null && "detached head".includes(query)) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = workingHead ? `detached HEAD · ${workingHead.slice(0, 8)}` : "HEAD（コミットなし）";
        button.dataset.branch = "current-head";
        button.addEventListener("click", () => chooseBranch(null), { signal: branchSignal });
        branchChoices.append(button);
      }
    for (const remote of [false, true]) {
      const matches = branches.filter(item => item.remote === remote && item.name.toLocaleLowerCase().includes(query));
      if (!matches.length) continue;
      const heading = document.createElement("strong");
      heading.textContent = remote ? "リモート（取得済み）" : "ローカル";
      branchChoices.append(heading);
      for (const choice of matches) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = choice.name;
        button.dataset.branch = choice.name;
        button.addEventListener("click", () => chooseBranch(choice), { signal: branchSignal });
        branchChoices.append(button);
      }
    }
    if (!branchChoices.childElementCount) branchChoices.textContent = "ブランチがありません";
  }
  branch.addEventListener("click", async () => {
    const request = generation;
    try {
      branches = await ports.branches(path);
      if (disposed || !visible || request !== generation) return;
      branchSearch.value = "";
      renderBranches();
      branchPanel.showPopover?.();
      branchPanel.setAttribute("data-open", "");
      branch.setAttribute("aria-expanded", "true");
      branchSearch.focus();
    } catch (reason) { if (!disposed && request === generation) showError(reason); }
  }, { signal: listeners.signal });
  branchPanel.addEventListener("toggle", event => {
    if ((event as ToggleEvent).newState === "closed") {
      const wasOpen = branchPanel.hasAttribute("data-open");
      branchPanel.removeAttribute("data-open");
      branch.setAttribute("aria-expanded", "false");
      if (wasOpen) branch.focus();
    }
  }, { signal: listeners.signal });
  branchSearch.addEventListener("input", renderBranches, { signal: listeners.signal });
  branchSearch.addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); branchChoices.querySelector<HTMLButtonElement>("button")?.click(); }
    else if (event.key === "Escape") { event.preventDefault(); closeBranches(); }
  }, { signal: listeners.signal });
  async function loadMore() {
    if (mode === "file") {
      if (!fileHistory?.hasMore || !fileTarget || !ports.fileHistory || more.disabled) return;
      const request = generation;
      more.disabled = true;
      try {
        const page = await ports.fileHistory(fileTarget.filePath, fileHistory.head, fileHistory.commits.length);
        if (disposed || request !== generation) return;
        publish();
        fileHistory.commits.push(...page.commits);
        fileHistory.hasMore = page.hasMore;
        state.count = fileHistory.commits.length;
        renderFileCommits();
        more.hidden = !page.hasMore;
        historyPane.scrollTop = state.historyScroll;
        publish();
      } catch (reason) { if (!disposed && request === generation) showError(reason); }
      finally { if (!disposed && request === generation) more.disabled = false; }
      return;
    }
    if (!history?.hasMore || more.disabled) return;
    const request = generation;
    more.disabled = true;
    try {
      const page = await ports.history(path, history.head, history.commits.length);
      if (disposed || request !== generation) return;
      publish();
      history.commits.push(...page.commits);
      history.hasMore = page.hasMore;
      state.count = history.commits.length;
      await renderTree(request);
      if (disposed || request !== generation) return;
      more.hidden = !page.hasMore;
      historyPane.scrollTop = state.historyScroll;
      publish();
    } catch (reason) { if (!disposed && request === generation) showError(reason); }
    finally { if (!disposed && request === generation) more.disabled = false; }
  }
  function setRatio(ratio: number, save = false) {
    ratio = Math.min(GIT_PREVIEW_MAX_RATIO, Math.max(GIT_PREVIEW_MIN_RATIO, ratio));
    root.style.gridTemplateColumns = `minmax(0, ${ratio}fr) 6px minmax(0, ${1 - ratio}fr)`;
    separator.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    if (save) ports.saveRatio(ratio);
  }
  setRatio(ports.getRatio());
  separator.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    separator.setPointerCapture(event.pointerId);
  }, { signal: listeners.signal });
  separator.addEventListener("pointermove", (event) => {
    if (!separator.hasPointerCapture(event.pointerId)) return;
    const bounds = root.getBoundingClientRect();
    if (bounds.width > 0) setRatio((event.clientX - bounds.left) / bounds.width);
  }, { signal: listeners.signal });
  separator.addEventListener("pointerup", (event) => {
    if (!separator.hasPointerCapture(event.pointerId)) return;
    separator.releasePointerCapture(event.pointerId);
    ports.saveRatio(Number(separator.getAttribute("aria-valuenow")) / 100);
  }, { signal: listeners.signal });
  separator.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setRatio(Number(separator.getAttribute("aria-valuenow")) / 100 + (event.key === "ArrowRight" ? 0.05 : -0.05), true);
  }, { signal: listeners.signal });
  historyPane.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("textarea, input, [contenteditable]")) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const details = target.closest("details");
      if (details) { event.preventDefault(); details.open = event.key === "ArrowRight"; }
      return;
    }
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const items = Array.from(historyPane.querySelectorAll<HTMLElement>("summary, button[data-file]"))
      .filter(item => item.tagName === "SUMMARY" || mode === "file" || item.closest("details")?.open);
    const index = items.indexOf(target);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : Math.max(0, Math.min(items.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
    items[next]?.focus();
  }, { signal: listeners.signal });
  historyPane.addEventListener("scroll", publish, { signal: listeners.signal });
  diffView.body.addEventListener("scroll", publish, { signal: listeners.signal });
  more.addEventListener("click", () => { void loadMore(); }, { signal: listeners.signal });
  worktree.addEventListener("toggle", publish, { signal: listeners.signal });
  return {
    load,
    refresh: () => load(true),
    setDirtyFiles: (next: string[]) => {
      if (disposed) return;
      dirtyFiles = [...next];
      syncCommitControls();
    },
    setVisible: (next: boolean) => {
      if (disposed || next === visible) return;
      publish();
      visible = next;
      ++generation;
      ++diffGeneration;
      closeBranches();
      if (visible) {
        state = initialState();
        selectedBranch = null;
        fileCache.clear();
        hasInitializedSelection = false;
        commitError.hidden = true;
        commitError.textContent = "";
        commitMessage.value = "";
        void load();
      }
    },
    dispose: () => { publish(); disposed = true; ++generation; ++diffGeneration; diffView.dispose(); listeners.abort(); },
  };
}
