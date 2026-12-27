use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, ExitStatus, Stdio},
};

const PAGE_SIZE: usize = 100;
const MAX_OUTPUT: usize = 16 * 1024 * 1024;

fn validate_repo_rel_path(file: &str) -> Result<(), String> {
    if file.is_empty()
        || file.contains(['\\', ':', '\0'])
        || file.starts_with('/')
        || file.split('/').any(|p| matches!(p, ".." | "." | ".git"))
    {
        return Err("ファイルのパスが不正です".into());
    }
    Ok(())
}

pub fn resolve_git_worktree_file(path: &str, commit: &str, file: &str) -> Result<String, String> {
    validate_repo_rel_path(file)?;
    let files = if commit == "worktree" {
        read_git_worktree_files(path)?
    } else {
        read_git_files(path, commit)?
    };
    if !files.iter().any(|f| f.path == file) {
        return Err("選択ファイルは変更一覧に含まれません".into());
    }
    let root = Path::new(path)
        .parent()
        .ok_or("作業フォルダがありません")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let target = root
        .join(file)
        .canonicalize()
        .map_err(|_| "現在の作業ファイルがありません")?;
    if !target.is_file() {
        return Err("現在の作業ファイルがありません".into());
    }
    if !target.starts_with(&root) {
        return Err("作業フォルダ外のファイルは開けません".into());
    }
    git_path(&target)
}

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitBranch {
    pub name: String,
    pub oid: String,
    pub remote: bool,
}

pub fn read_git_branches(path: &str) -> Result<Vec<GitBranch>, String> {
    let dir = git_dir(path)?;
    let (bytes, truncated) = run(
        &dir,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(symref)",
            "refs/heads/",
            "refs/remotes/",
        ],
        MAX_OUTPUT,
    )?;
    if truncated {
        return Err("ブランチ一覧が大きすぎるため読み込めません".into());
    }
    let text = String::from_utf8(bytes).map_err(|_| "UTF-8以外のブランチ名は表示できません")?;
    let mut branches = Vec::new();
    for line in text.lines() {
        let parts: Vec<_> = line.split('\0').collect();
        if parts.len() != 3 || !parts[2].is_empty() {
            continue;
        }
        let (name, remote) = if let Some(name) = parts[0].strip_prefix("refs/heads/") {
            (name, false)
        } else if let Some(name) = parts[0].strip_prefix("refs/remotes/") {
            (name, true)
        } else {
            continue;
        };
        branches.push(GitBranch {
            name: name.into(),
            oid: oid(parts[1])?.into(),
            remote,
        });
    }
    Ok(branches)
}

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitCommit {
    pub oid: String,
    pub author: String,
    pub date: String,
    pub message: String,
}

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitHistory {
    pub head: Option<String>,
    pub branch: Option<String>,
    pub commits: Vec<GitCommit>,
    pub has_more: bool,
}

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitChangedFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub index_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub worktree_status: Option<String>,
}

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitFileDiff {
    pub text: String,
    pub binary: bool,
    pub truncated: bool,
}

#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitCommitResult {
    pub oid: String,
    pub branch: String,
    pub committed_files: Vec<String>,
}

#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitFileTarget {
    pub git_dir_path: String,
    pub repo_root: String,
    pub rel_path: String,
}

#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitFileCommit {
    pub oid: String,
    pub author: String,
    pub date: String,
    pub message: String,
    pub file_path: String,
    pub old_path: Option<String>,
    pub status: String,
}

#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GitFileHistory {
    pub head: Option<String>,
    pub branch: Option<String>,
    pub commits: Vec<GitFileCommit>,
    pub has_more: bool,
}

fn comparison(dir: &Path, commit: &str) -> Result<Vec<String>, String> {
    oid(commit)?;
    let (value, _) = run(
        dir,
        &["rev-list", "--parents", "--max-count=1", commit, "--"],
        MAX_OUTPUT,
    )?;
    let value = String::from_utf8_lossy(&value);
    let mut parts = value.split_whitespace();
    if parts.next() != Some(commit) {
        return Err("コミットが見つかりません".into());
    }
    Ok(match parts.next() {
        Some(parent) => vec![oid(parent)?.into(), commit.into()],
        None => vec!["--root".into(), commit.into()],
    })
}

fn diff_tree(
    dir: &Path,
    commit: &str,
    options: &[&str],
    paths: &[&str],
    limit: usize,
) -> Result<(Vec<u8>, bool), String> {
    let mut args = vec![
        "diff-tree".to_owned(),
        "--no-commit-id".into(),
        "-r".into(),
        "-M".into(),
        "--no-ext-diff".into(),
        "--no-textconv".into(),
        "--submodule=short".into(),
    ];
    args.extend(options.iter().map(|value| (*value).to_owned()));
    args.extend(comparison(dir, commit)?);
    args.push("--".into());
    args.extend(paths.iter().map(|value| (*value).to_owned()));
    run(
        dir,
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        limit,
    )
}

pub fn read_git_files(path: &str, commit: &str) -> Result<Vec<GitChangedFile>, String> {
    let dir = git_dir(path)?;
    let (bytes, truncated) = diff_tree(&dir, commit, &["--name-status", "-z"], &[], MAX_OUTPUT)?;
    if truncated {
        return Err("変更ファイル一覧が大きすぎるため読み込めません".into());
    }
    parse_changed_files(&bytes)
}

fn parse_changed_files(bytes: &[u8]) -> Result<Vec<GitChangedFile>, String> {
    let mut parts = bytes.split(|b| *b == 0);
    let mut files = Vec::new();
    while let Some(status) = parts.next() {
        if status.is_empty() {
            break;
        }
        let status = String::from_utf8_lossy(status);
        let first = parts.next().ok_or("変更ファイル一覧が不正です")?;
        let renamed = status.starts_with('R') || status.starts_with('C');
        let target = if renamed {
            parts.next().ok_or("変更ファイル一覧が不正です")?
        } else {
            first
        };
        files.push(GitChangedFile {
            path: String::from_utf8(target.to_vec())
                .map_err(|_| "UTF-8以外のファイル名は表示できません")?,
            old_path: if renamed {
                Some(
                    String::from_utf8(first.to_vec())
                        .map_err(|_| "UTF-8以外のファイル名は表示できません")?,
                )
            } else {
                None
            },
            status: status.chars().next().unwrap().to_string(),
            index_status: None,
            worktree_status: None,
        });
    }
    Ok(files)
}

fn read_rev_blob_bytes(
    dir: &Path,
    rev: &str,
    file: &str,
    max_bytes: usize,
) -> Result<Option<(Vec<u8>, bool)>, String> {
    let (listed, _) = run(dir, &["ls-tree", "-z", rev, "--", file], MAX_OUTPUT)?;
    if listed.is_empty() {
        return Ok(None);
    }
    let record = String::from_utf8_lossy(&listed);
    let mut parts = record.split_whitespace();
    let _mode = parts.next();
    let kind = parts.next();
    let value = parts.next().ok_or("比較対象を読み込めません")?;
    if kind != Some("blob") {
        return Ok(None);
    }
    let blob_oid = oid(value)?;
    Ok(Some(run(dir, &["cat-file", "blob", blob_oid], max_bytes)?))
}

fn read_rev_blob_or_too_large(
    dir: &Path,
    rev: &str,
    file: &str,
    max_bytes: usize,
    label: &str,
) -> Result<Result<Vec<u8>, crate::diff_preview::TextDiffResult>, String> {
    use crate::diff_preview::{DiffPreviewStatus, TextDiffResult, MAX_DIFF_FILE_BYTES};

    match read_rev_blob_bytes(dir, rev, file, max_bytes)? {
        Some((_, true)) => Ok(Err(TextDiffResult::error(
            DiffPreviewStatus::TooLarge,
            format!(
                "{label}が上限 ({} MiB) を超えているため比較できません。",
                MAX_DIFF_FILE_BYTES / (1024 * 1024)
            ),
        ))),
        Some((bytes, false)) => Ok(Ok(bytes)),
        None => Ok(Ok(Vec::new())),
    }
}

pub fn read_git_text_diff(
    path: &str,
    commit: &str,
    file: &str,
    full_context: bool,
) -> Result<crate::diff_preview::TextDiffResult, String> {
    use crate::diff_preview::{diff_byte_slices, MAX_DIFF_FILE_BYTES};

    let files = read_git_files(path, commit)?;
    let selected = files
        .iter()
        .find(|item| item.path == file)
        .ok_or("選択ファイルはこのコミットの変更に含まれません")?;
    let dir = git_dir(path)?;
    let max_bytes = MAX_DIFF_FILE_BYTES as usize;
    let cmp = comparison(&dir, commit)?;
    let parent_rev = (cmp.len() == 2 && cmp[0] != "--root").then(|| cmp[0].as_str());

    let before = if let Some(parent) = parent_rev {
        if selected.status == "A" {
            Vec::new()
        } else {
            let old_file = selected
                .old_path
                .as_deref()
                .unwrap_or(selected.path.as_str());
            match read_rev_blob_or_too_large(&dir, parent, old_file, max_bytes, "変更前ファイル")?
            {
                Ok(bytes) => bytes,
                Err(too_large) => return Ok(too_large),
            }
        }
    } else {
        Vec::new()
    };

    let after = if selected.status == "D" {
        Vec::new()
    } else {
        match read_rev_blob_or_too_large(&dir, commit, &selected.path, max_bytes, "変更後ファイル")?
        {
            Ok(bytes) => bytes,
            Err(too_large) => return Ok(too_large),
        }
    };

    Ok(diff_byte_slices(
        &before,
        &after,
        full_context,
        MAX_DIFF_FILE_BYTES,
    ))
}

pub fn read_git_diff(path: &str, commit: &str, file: &str) -> Result<GitFileDiff, String> {
    let files = read_git_files(path, commit)?;
    let selected = files
        .iter()
        .find(|item| item.path == file)
        .ok_or("選択ファイルはこのコミットの変更に含まれません")?;
    let mut paths = vec![selected.path.as_str()];
    if let Some(old) = &selected.old_path {
        paths.push(old);
    }
    let dir = git_dir(path)?;
    let (bytes, truncated) = diff_tree(
        &dir,
        commit,
        &["-p", "--no-color", "--no-relative", "--unified=3"],
        &paths,
        1024 * 1024,
    )?;
    Ok(bounded_diff(&bytes, truncated))
}

fn bounded_diff(bytes: &[u8], mut truncated: bool) -> GitFileDiff {
    let text = String::from_utf8_lossy(bytes);
    let binary = text.lines().any(|line| line.starts_with("Binary files "));
    let mut shown = String::new();
    for (index, line) in text.split_inclusive('\n').enumerate() {
        if index >= 20_000 || shown.len() + line.len() > 1024 * 1024 {
            truncated = true;
            break;
        }
        shown.push_str(line);
    }
    GitFileDiff {
        text: shown,
        binary,
        truncated,
    }
}

struct WorktreeContext {
    dir: PathBuf,
    root: PathBuf,
    root_str: String,
    config_args: Vec<String>,
}

impl WorktreeContext {
    fn new(path: &str) -> Result<Self, String> {
        let dir = git_dir(path)?;
        let root = Path::new(path)
            .parent()
            .ok_or("作業フォルダがありません")?
            .to_path_buf();
        let root_str = git_path(&root)?;
        let mut config_args = Vec::new();
        // Preserve Git's built-in line-ending rules without enabling global external filters.
        let mut settings = command(&dir);
        settings
            .env_remove("GIT_CONFIG_NOSYSTEM")
            .env_remove("GIT_CONFIG_GLOBAL")
            .args([
                "config",
                "--null",
                "--type=bool-or-str",
                "--get-regexp",
                "^core\\.(autocrlf|eol)$",
            ]);
        let (settings, truncated) = run_command(&mut settings, 65536, true)?;
        if truncated {
            return Err("Gitの改行設定が大きすぎます".into());
        }
        for setting in settings
            .split(|byte| *byte == 0)
            .filter(|item| !item.is_empty())
        {
            let setting = std::str::from_utf8(setting).map_err(|_| "Gitの改行設定が不正です")?;
            let (key, value) = setting.split_once('\n').ok_or("Gitの改行設定が不正です")?;
            if !matches!(
                (key, value),
                ("core.autocrlf", "true" | "false" | "input")
                    | ("core.eol", "lf" | "crlf" | "native")
            ) {
                return Err("Gitの改行設定が不正です".into());
            }
            config_args.push("-c".into());
            config_args.push(format!("{key}={value}"));
        }
        // Neutralize any repository-local filter or diff driver commands in .git/config
        // (including [include] / [includeIf] targets) so read-only status/diff/hash-object
        // cannot execute untrusted commands.
        let mut local_filters = command(&dir);
        local_filters.args([
            "config",
            "--local",
            "--includes",
            "--null",
            "--name-only",
            "--get-regexp",
            "^(filter|diff)\\..*\\.(clean|smudge|process|required|command|textconv)$",
        ]);
        let (filter_keys, filter_truncated) = run_command(&mut local_filters, 65536, true)?;
        if filter_truncated {
            return Err("Gitのフィルタ設定が大きすぎます".into());
        }
        for key in filter_keys
            .split(|byte| *byte == 0)
            .filter(|item| !item.is_empty())
        {
            let key = std::str::from_utf8(key).map_err(|_| "Gitのフィルタ設定が不正です")?;
            let key = key.trim();
            if key.is_empty() || key.contains(['=', '\n', '\r']) {
                return Err("Gitのフィルタ設定が不正です".into());
            }
            config_args.push("-c".into());
            if key.ends_with(".required") {
                config_args.push(format!("{key}=false"));
            } else {
                config_args.push(format!("{key}="));
            }
        }
        Ok(Self {
            dir,
            root,
            root_str,
            config_args,
        })
    }

    fn command(&self) -> Command {
        let mut cmd = command(&self.dir);
        cmd.args(&self.config_args);
        cmd.current_dir(&self.root)
            .args(["--work-tree", &self.root_str]);
        cmd
    }

    fn run(&self, args: &[&str], limit: usize) -> Result<(Vec<u8>, bool), String> {
        run_command(self.command().args(args), limit, false)
    }
}

pub fn read_git_worktree_files(path: &str) -> Result<Vec<GitChangedFile>, String> {
    let ctx = WorktreeContext::new(path)?;
    let (head, _) = resolve_head_and_branch(&ctx.dir, None)?;
    read_git_worktree_files_with_context(path, &ctx, head.as_deref())
}

fn read_git_worktree_files_with_context(
    path: &str,
    ctx: &WorktreeContext,
    head: Option<&str>,
) -> Result<Vec<GitChangedFile>, String> {
    let mut files = if let Some(head) = head {
        let (bytes, truncated) = ctx.run(
            &[
                "diff",
                "--name-status",
                "--no-relative",
                "-z",
                "-M",
                "--no-ext-diff",
                "--no-textconv",
                head,
                "--",
            ],
            MAX_OUTPUT,
        )?;
        if truncated {
            return Err("変更ファイル一覧が大きすぎます".into());
        }
        parse_changed_files(&bytes)?
    } else {
        let (bytes, truncated) = ctx.run(&["ls-files", "-z", "--cached"], MAX_OUTPUT)?;
        if truncated {
            return Err("変更ファイル一覧が大きすぎます".into());
        }
        paths_as_added(&bytes)?
    };
    let (bytes, truncated) = ctx.run(
        &["ls-files", "-z", "--others", "--exclude-standard"],
        MAX_OUTPUT,
    )?;
    if truncated {
        return Err("変更ファイル一覧が大きすぎます".into());
    }
    files.extend(paths_as_added(&bytes)?);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files.dedup_by(|a, b| a.path == b.path);
    if let Some(head) = head {
        let mut canonical_root: Option<PathBuf> = None;
        let mut net = Vec::new();
        for mut file in files {
            if ctx.root.join(&file.path).is_file() && (file.status == "D" || file.status == "A") {
                if let Some(previous) = head_blob(path, head, &file.path)? {
                    let target = ctx
                        .root
                        .join(&file.path)
                        .canonicalize()
                        .map_err(|e| e.to_string())?;
                    let canon_root = match &canonical_root {
                        Some(r) => r,
                        None => canonical_root
                            .insert(ctx.root.canonicalize().map_err(|e| e.to_string())?),
                    };
                    if !target.starts_with(canon_root) {
                        return Err("作業フォルダ外のファイルは表示できません".into());
                    }
                    let target_arg = git_path(&target)?;
                    let (current, _) = ctx.run(
                        &["hash-object", "--path", &file.path, "--", &target_arg],
                        MAX_OUTPUT,
                    )?;
                    if previous == String::from_utf8_lossy(&current).trim() {
                        continue;
                    }
                    file.status = "M".into();
                }
            }
            net.push(file);
        }
        files = net;
    } else {
        files.retain(|f| ctx.root.join(&f.path).exists());
    }
    let (status, truncated) = ctx.run(
        &[
            "-c",
            "core.fsmonitor=false",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=none",
        ],
        MAX_OUTPUT,
    )?;
    if truncated {
        return Err("変更状態が大きすぎるため読み込めません".into());
    }
    let mut parts = status.split(|b| *b == 0);
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let xy = &entry[..2];
        let name = String::from_utf8(entry[3..].to_vec())
            .map_err(|_| "UTF-8以外のファイル名は表示できません")?;
        if xy.contains(&b'R') || xy.contains(&b'C') {
            parts.next();
        }
        if let Ok(index) = files.binary_search_by(|f| f.path.as_str().cmp(name.as_str())) {
            let file = &mut files[index];
            file.index_status =
                (xy[0] != b' ' && xy[0] != b'?').then(|| char::from(xy[0]).to_string());
            file.worktree_status = (xy[1] != b' ').then(|| char::from(xy[1]).to_string());
            if matches!(xy, b"DD" | b"AU" | b"UD" | b"UA" | b"DU" | b"AA" | b"UU") {
                file.status = "U".into();
            }
        }
    }
    Ok(files)
}

fn head_blob(path: &str, head: &str, file: &str) -> Result<Option<String>, String> {
    let dir = git_dir(path)?;
    let (listed, _) = run(&dir, &["ls-tree", "-z", head, "--", file], MAX_OUTPUT)?;
    if listed.is_empty() {
        return Ok(None);
    }
    let record = String::from_utf8_lossy(&listed);
    let value = record
        .split_whitespace()
        .nth(2)
        .ok_or("比較元を読み込めません")?;
    Ok(Some(oid(value)?.to_owned()))
}

fn head_content(path: &str, head: &str, file: &str) -> Result<Option<(Vec<u8>, bool)>, String> {
    let Some(blob) = head_blob(path, head, file)? else {
        return Ok(None);
    };
    let dir = git_dir(path)?;
    Ok(Some(run(&dir, &["cat-file", "blob", &blob], 1024 * 1024)?))
}

fn paths_as_added(bytes: &[u8]) -> Result<Vec<GitChangedFile>, String> {
    bytes
        .split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| {
            Ok(GitChangedFile {
                path: String::from_utf8(p.to_vec())
                    .map_err(|_| "UTF-8以外のファイル名は表示できません")?,
                old_path: None,
                status: "A".into(),
                index_status: None,
                worktree_status: None,
            })
        })
        .collect()
}

pub fn read_git_worktree_text_diff(
    path: &str,
    file: &str,
    full_context: bool,
) -> Result<crate::diff_preview::TextDiffResult, String> {
    use crate::diff_preview::{
        diff_byte_slices, DiffPreviewStatus, TextDiffResult, MAX_DIFF_FILE_BYTES,
    };

    let ctx = WorktreeContext::new(path)?;
    let (head, _) = resolve_head_and_branch(&ctx.dir, None)?;
    let files = read_git_worktree_files_with_context(path, &ctx, head.as_deref())?;
    let selected = files
        .binary_search_by(|f| f.path.as_str().cmp(file))
        .ok()
        .map(|index| &files[index])
        .ok_or("現在の未コミット変更に含まれません")?;
    let max_bytes = MAX_DIFF_FILE_BYTES as usize;

    let before = if let Some(head_oid) = head.as_deref() {
        let old_file = selected.old_path.as_deref().unwrap_or(file);
        match read_rev_blob_or_too_large(&ctx.dir, head_oid, old_file, max_bytes, "変更前ファイル")?
        {
            Ok(bytes) => bytes,
            Err(too_large) => return Ok(too_large),
        }
    } else {
        Vec::new()
    };

    let target = ctx.root.join(file);
    let after = match std::fs::symlink_metadata(&target) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(err) => return Err(err.to_string()),
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                std::fs::read_link(&target)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .as_bytes()
                    .to_vec()
            } else {
                let real = target.canonicalize().map_err(|e| e.to_string())?;
                let real_root = ctx.root.canonicalize().map_err(|e| e.to_string())?;
                if !real.starts_with(&real_root) {
                    return Err("作業フォルダ外のファイルは表示できません".into());
                }
                let opened = crate::fileio::open_shared(&real).map_err(|e| e.to_string())?;
                match crate::fileio::read_locked_limit(&opened, MAX_DIFF_FILE_BYTES, "too large") {
                    Ok(bytes) => bytes,
                    Err(err) if err.kind() == std::io::ErrorKind::FileTooLarge => {
                        return Ok(TextDiffResult::error(
                            DiffPreviewStatus::TooLarge,
                            format!(
                                "変更後ファイルが上限 ({} MiB) を超えているため比較できません。",
                                MAX_DIFF_FILE_BYTES / (1024 * 1024)
                            ),
                        ));
                    }
                    Err(err) => return Err(err.to_string()),
                }
            }
        }
    };

    Ok(diff_byte_slices(
        &before,
        &after,
        full_context,
        MAX_DIFF_FILE_BYTES,
    ))
}

pub fn read_git_worktree_diff(path: &str, file: &str) -> Result<GitFileDiff, String> {
    let ctx = WorktreeContext::new(path)?;
    let (head, _) = resolve_head_and_branch(&ctx.dir, None)?;
    let files = read_git_worktree_files_with_context(path, &ctx, head.as_deref())?;
    let selected = files
        .binary_search_by(|f| f.path.as_str().cmp(file))
        .ok()
        .map(|index| &files[index])
        .ok_or("現在の未コミット変更に含まれません")?;
    let tracked = ctx
        .run(&["ls-files", "--error-unmatch", "--", file], MAX_OUTPUT)
        .is_ok();
    if let Some(head) = head
        .as_ref()
        .filter(|_| tracked || !ctx.root.join(file).exists() || selected.old_path.is_some())
    {
        let mut args = vec![
            "diff",
            "-p",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-relative",
            "--unified=3",
            head.as_str(),
            "--",
            file,
        ];
        if let Some(old) = &selected.old_path {
            args.push(old);
        }
        let (bytes, truncated) = ctx.run(&args, 1024 * 1024)?;
        return Ok(bounded_diff(&bytes, truncated));
    }
    let target = ctx.root.join(file);
    let meta = std::fs::symlink_metadata(&target).map_err(|e| e.to_string())?;
    if let Some((previous, truncated)) = head
        .as_ref()
        .map(|head| head_content(path, head, file))
        .transpose()?
        .flatten()
    {
        if truncated {
            return Ok(GitFileDiff {
                binary: previous.contains(&0),
                text: "比較元のファイルが大きいため差分を省略しました".into(),
                truncated: true,
            });
        }
        if meta.file_type().is_symlink() {
            return Err("作業フォルダ外のファイルは表示できません".into());
        }
        let real = target.canonicalize().map_err(|e| e.to_string())?;
        if !real.starts_with(ctx.root.canonicalize().map_err(|e| e.to_string())?) {
            return Err("作業フォルダ外のファイルは表示できません".into());
        }
        return saved_file_diff(&ctx, file, &previous, &target);
    }
    let mut bytes = Vec::new();
    if meta.file_type().is_symlink() {
        bytes.extend(
            std::fs::read_link(&target)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .as_bytes(),
        );
    } else {
        let real = target.canonicalize().map_err(|e| e.to_string())?;
        if !real.starts_with(ctx.root.canonicalize().map_err(|e| e.to_string())?) {
            return Err("作業フォルダ外のファイルは表示できません".into());
        }
        std::fs::File::open(real)
            .map_err(|e| e.to_string())?
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
    }
    if bytes.contains(&0) {
        return Ok(GitFileDiff {
            text: String::new(),
            binary: true,
            truncated: false,
        });
    }
    let truncated = bytes.len() > 1024 * 1024;
    bytes.truncate(1024 * 1024);
    let mut text = format!("--- /dev/null\n+++ b/{file}\n@@ 新規ファイル @@\n");
    for line in String::from_utf8_lossy(&bytes).split_inclusive('\n') {
        text.push('+');
        text.push_str(line);
    }
    Ok(bounded_diff(text.as_bytes(), truncated))
}

fn next_temp_diff_path() -> Result<PathBuf, String> {
    static TEMP_DIFF_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let seq = TEMP_DIFF_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    Ok(std::env::temp_dir().join(format!(
        "wasabipad-git-diff-{}-{nonce}-{seq}",
        std::process::id()
    )))
}

fn saved_file_diff(
    ctx: &WorktreeContext,
    file: &str,
    previous: &[u8],
    target: &Path,
) -> Result<GitFileDiff, String> {
    struct Temporary(PathBuf);
    impl Drop for Temporary {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let temp = Temporary(next_temp_diff_path()?);
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp.0)
        .map_err(|e| e.to_string())?;
    std::io::Write::write_all(&mut output, previous).map_err(|e| e.to_string())?;
    drop(output);
    let (bytes, truncated) = run_command(
        ctx.command().args([
            "diff",
            "--no-index",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--unified=3",
            "--",
            temp.0.to_str().ok_or("一時ファイル名を読み込めません")?,
            target.to_str().ok_or("ファイル名を読み込めません")?,
        ]),
        1024 * 1024,
        true,
    )?;
    let result = bounded_diff(&bytes, truncated);
    if result.binary {
        return Ok(GitFileDiff {
            text: String::new(),
            ..result
        });
    }
    let mut header = true;
    let text = result
        .text
        .lines()
        .map(|line| {
            if line.starts_with("@@") {
                header = false;
            }
            if header && line.starts_with("diff --git ") {
                format!("diff --git a/{file} b/{file}")
            } else if header && line.starts_with("--- ") {
                format!("--- a/{file}")
            } else if header && line.starts_with("+++ ") {
                format!("+++ b/{file}")
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    Ok(GitFileDiff { text, ..result })
}

const MAX_GIT_FILE_BYTES: u64 = 64 * 1024;

fn read_git_file_limited(path: &Path) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    if file.metadata().map_err(|error| error.to_string())?.len() > MAX_GIT_FILE_BYTES {
        return Err(".git ファイルのサイズが大きすぎます".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_GIT_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_GIT_FILE_BYTES {
        return Err(".git ファイルのサイズが大きすぎます".into());
    }
    String::from_utf8(bytes).map_err(|_| ".git ファイルの文字コードが不正です".into())
}

fn git_dir(path: &str) -> Result<PathBuf, String> {
    let path = Path::new(path);
    if path.file_name().and_then(|name| name.to_str()) != Some(".git") {
        return Err("Git履歴には .git 項目を選択してください".into());
    }
    let source_is_unc = crate::link::is_unc_path(path);
    let target = if path.is_file() {
        let content = read_git_file_limited(path)?;
        let value = content
            .trim()
            .strip_prefix("gitdir: ")
            .ok_or(".git ファイルの参照先が不正です")?;
        if !source_is_unc && crate::link::is_unc_path(Path::new(value)) {
            return Err("ネットワーク共有上の gitdir 参照は許可されていません".into());
        }
        path.parent()
            .ok_or(".git の親フォルダがありません")?
            .join(value)
    } else {
        path.to_path_buf()
    };
    let target = target
        .canonicalize()
        .map_err(|error| format!(".git を読み込めません: {error}"))?;
    if !source_is_unc && crate::link::is_unc_path(&target) {
        return Err("ネットワーク共有上の gitdir 参照は許可されていません".into());
    }
    if !target.is_dir() {
        return Err(".git の参照先がフォルダではありません".into());
    }
    Ok(PathBuf::from(git_path(&target)?))
}

fn git_path(target: &Path) -> Result<String, String> {
    // Git for Windows does not accept Rust's verbatim canonical path prefix.
    #[cfg(windows)]
    {
        let value = target.to_string_lossy();
        if let Some(value) = value.strip_prefix(r"\\?\UNC\") {
            return Ok(format!(r"\\{value}"));
        }
        if let Some(value) = value.strip_prefix(r"\\?\") {
            return Ok(value.to_owned());
        }
    }
    target
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| "ファイル名を読み込めません".into())
}

fn oid(value: &str) -> Result<&str, String> {
    if matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit()) {
        Ok(value)
    } else {
        Err("コミットIDが不正です".into())
    }
}

fn command(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    // Inherited Git overrides must not redirect this selected repository or its output.
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            cmd.env_remove(key);
        }
    }
    cmd.arg("--no-pager")
        .arg("--git-dir")
        .arg(dir)
        .args([
            "-c",
            "color.ui=false",
            "-c",
            "core.quotePath=false",
            "-c",
            "log.showSignature=false",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=",
            "-c",
            "core.sshCommand=",
            "-c",
            "core.gitProxy=",
            "-c",
            "core.askPass=",
            "-c",
            "core.editor=",
            "-c",
            "core.pager=",
            "-c",
            "diff.external=",
            "-c",
            "credential.helper=",
            "-c",
            "protocol.allow=never",
        ])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn run(dir: &Path, args: &[&str], limit: usize) -> Result<(Vec<u8>, bool), String> {
    run_command(command(dir).args(args), limit, false)
}

fn run_command_status(
    cmd: &mut Command,
    input: Option<&[u8]>,
    limit: usize,
) -> Result<(ExitStatus, Vec<u8>, Vec<u8>, bool), String> {
    if input.is_some() {
        cmd.stdin(Stdio::piped());
    }
    let mut child = cmd.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "Git が見つかりません。Gitをインストールし、WasabiPadを再起動してください".into()
        } else {
            format!("Gitを起動できません: {error}")
        }
    })?;
    let writer = if let Some(bytes) = input {
        let mut stdin = child
            .stdin
            .take()
            .ok_or("Gitへの標準入力を取得できません")?;
        let owned = bytes.to_vec();
        Some(std::thread::spawn(move || {
            let _ = stdin.write_all(&owned);
            drop(stdin);
        }))
    } else {
        None
    };
    let mut stderr = child
        .stderr
        .take()
        .ok_or("Gitのエラー出力を取得できません")?;
    let error_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stderr.by_ref().take(65536).read_to_end(&mut bytes);
        let _ = std::io::copy(&mut stderr, &mut std::io::sink());
        bytes
    });
    let stdout = child.stdout.take().ok_or("Gitの出力を取得できません")?;
    let stop_output = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let reader_stop = stop_output.clone();
    let output_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout
            .take((limit + 1) as u64)
            .read_to_end(&mut bytes)
            .map(|_| bytes);
        if result.as_ref().map_or(true, |bytes| bytes.len() > limit) {
            reader_stop.store(true, std::sync::atomic::Ordering::Relaxed);
        }
        result
    });
    let started = std::time::Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        if stop_output.load(std::sync::atomic::Ordering::Relaxed) {
            // The bounded reader closes stdout after the limit, so stop a producer that keeps running.
            let _ = child.kill();
        }
        if started.elapsed() > std::time::Duration::from_secs(30) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(handle) = writer {
                let _ = handle.join();
            }
            let _ = output_reader.join();
            let _ = error_reader.join();
            return Err("Gitの読み取りがタイムアウトしました。更新から再試行できます".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    if let Some(handle) = writer {
        let _ = handle.join();
    }
    let mut bytes = output_reader
        .join()
        .map_err(|_| "Gitの読み取りに失敗しました")?
        .map_err(|error| error.to_string())?;
    let stderr = error_reader.join().unwrap_or_default();
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    Ok((status, bytes, stderr, truncated))
}

fn run_command(
    cmd: &mut Command,
    limit: usize,
    diff_exit: bool,
) -> Result<(Vec<u8>, bool), String> {
    let (status, bytes, stderr, truncated) = run_command_status(cmd, None, limit)?;
    if !(status.success() || truncated || (diff_exit && status.code() == Some(1))) {
        return Err(String::from_utf8_lossy(&stderr).trim().into());
    }
    Ok((bytes, truncated))
}

fn run_command_with_input(
    cmd: &mut Command,
    input: Option<&[u8]>,
    limit: usize,
) -> Result<(Vec<u8>, bool), String> {
    let (status, bytes, stderr, truncated) = run_command_status(cmd, input, limit)?;
    if !status.success() {
        let msg = String::from_utf8_lossy(&stderr).trim().to_owned();
        return Err(if msg.is_empty() {
            "Gitコマンドの実行に失敗しました".into()
        } else {
            msg
        });
    }
    Ok((bytes, truncated))
}

fn resolve_head_and_branch(
    dir: &Path,
    requested_head: Option<&str>,
) -> Result<(Option<String>, Option<String>), String> {
    run(dir, &["rev-parse", "--is-bare-repository"], MAX_OUTPUT)?;
    let branch = run(
        dir,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        MAX_OUTPUT,
    )
    .ok()
    .map(|(value, _)| String::from_utf8_lossy(&value).trim().to_owned());
    let head = match requested_head {
        Some(head) => Some(oid(head)?.to_owned()),
        None => match run(dir, &["rev-parse", "--verify", "HEAD"], MAX_OUTPUT) {
            Ok((value, _)) => Some(oid(String::from_utf8_lossy(&value).trim())?.to_owned()),
            Err(error) => {
                // Only a valid unborn symbolic HEAD represents an empty history.
                if branch.is_some() && !dir.join("HEAD").is_dir() {
                    let reference = run(
                        dir,
                        &[
                            "show-ref",
                            "--verify",
                            &format!("refs/heads/{}", branch.as_deref().unwrap()),
                        ],
                        MAX_OUTPUT,
                    );
                    if reference.is_err() {
                        return Ok((None, branch));
                    }
                }
                return Err(error);
            }
        },
    };
    Ok((head, branch))
}

pub fn read_git_history(
    path: &str,
    head: Option<&str>,
    offset: usize,
) -> Result<GitHistory, String> {
    let dir = git_dir(path)?;
    let (head, branch) = resolve_head_and_branch(&dir, head)?;
    if head.is_none() {
        return Ok(GitHistory {
            head: None,
            branch,
            commits: vec![],
            has_more: false,
        });
    }
    let (bytes, truncated) = run(
        &dir,
        &[
            "log",
            "--date-order",
            "--no-decorate",
            "--no-notes",
            "--encoding=UTF-8",
            "--format=%H%x00%an%x00%aI%x00%B%x00",
            &format!("--skip={offset}"),
            &format!("--max-count={}", PAGE_SIZE + 1),
            head.as_deref().unwrap(),
            "--",
        ],
        MAX_OUTPUT,
    )?;
    if truncated {
        return Err("コミット履歴が大きすぎるため読み込めません".into());
    }
    let fields: Vec<_> = bytes.split(|b| *b == 0).collect();
    let mut commits = Vec::new();
    for entry in fields.chunks(4) {
        if entry.len() != 4 {
            break;
        }
        let value = |index| String::from_utf8_lossy(entry[index]).trim().to_owned();
        commits.push(GitCommit {
            oid: value(0),
            author: value(1),
            date: value(2),
            message: value(3),
        });
    }
    let has_more = commits.len() > PAGE_SIZE;
    commits.truncate(PAGE_SIZE);
    Ok(GitHistory {
        head,
        branch,
        commits,
        has_more,
    })
}

fn read_git_identity(dir: &Path) -> Result<(String, String), String> {
    let read_value = |key: &str| -> Result<Option<String>, String> {
        let mut cmd = command(dir);
        cmd.env_remove("GIT_CONFIG_NOSYSTEM")
            .env_remove("GIT_CONFIG_GLOBAL")
            .args(["config", "--get", key]);
        let (status, bytes, stderr, _) = run_command_status(&mut cmd, None, 4096)?;
        if status.success() {
            let raw = String::from_utf8(bytes)
                .map_err(|_| format!("Gitの {key} がUTF-8ではありません"))?;
            let value = raw.trim_end_matches(['\r', '\n']).trim().to_owned();
            if value.is_empty() || value.contains(['\r', '\n', '\0']) {
                return Ok(None);
            }
            return Ok(Some(value));
        }
        if status.code() == Some(1) {
            return Ok(None);
        }
        Err(String::from_utf8_lossy(&stderr).trim().into())
    };
    let name = read_value("user.name")?.ok_or(
        "Gitの user.name が設定されていません。git config --global user.name \"名前\" で設定してください",
    )?;
    let email = read_value("user.email")?.ok_or(
        "Gitの user.email が設定されていません。git config --global user.email \"mail@example.com\" で設定してください",
    )?;
    Ok((name, email))
}

fn zero_oid_for_repo(dir: &Path, head: Option<&str>) -> String {
    let len = if let Some(h) = head {
        h.len()
    } else {
        match run(dir, &["rev-parse", "--show-object-format"], 64) {
            Ok((bytes, _)) if String::from_utf8_lossy(&bytes).trim() == "sha256" => 64,
            _ => 40,
        }
    };
    "0".repeat(len)
}

fn resolve_real_index_path(ctx: &WorktreeContext) -> Result<PathBuf, String> {
    let (bytes, _) = ctx.run(
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        MAX_OUTPUT,
    )?;
    let text = String::from_utf8(bytes).map_err(|_| "インデックスパスを読み込めません")?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("インデックスパスを読み込めません".into());
    }
    Ok(PathBuf::from(trimmed))
}

fn next_temp_index_dir() -> Result<PathBuf, String> {
    static TEMP_INDEX_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let seq = TEMP_INDEX_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "wasabipad-git-index-{}-{nonce}-{seq}",
        std::process::id()
    ));
    std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn existing_file_modes(
    ctx: &WorktreeContext,
    head: Option<&str>,
    paths: &[String],
) -> Result<HashMap<String, String>, String> {
    let mut modes = HashMap::new();
    if paths.is_empty() {
        return Ok(modes);
    }
    if let Some(h) = head {
        let mut args = vec!["ls-tree", "-z", h, "--"];
        args.extend(paths.iter().map(String::as_str));
        let (bytes, _) = run(&ctx.dir, &args, MAX_OUTPUT)?;
        for record in bytes.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            if let Some(tab) = record.iter().position(|b| *b == b'\t') {
                let meta = String::from_utf8_lossy(&record[..tab]);
                let mut parts = meta.split_whitespace();
                if let (Some(mode), Some(_kind), Some(_oid)) =
                    (parts.next(), parts.next(), parts.next())
                {
                    if let Ok(path) = String::from_utf8(record[tab + 1..].to_vec()) {
                        modes.insert(path, mode.to_owned());
                    }
                }
            }
        }
    }
    let mut stage_args = vec!["ls-files", "--stage", "-z", "--"];
    stage_args.extend(paths.iter().map(String::as_str));
    if let Ok((bytes, _)) = ctx.run(&stage_args, MAX_OUTPUT) {
        for record in bytes.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            if let Some(tab) = record.iter().position(|b| *b == b'\t') {
                let meta = String::from_utf8_lossy(&record[..tab]);
                if let Some(mode) = meta.split_whitespace().next() {
                    if let Ok(path) = String::from_utf8(record[tab + 1..].to_vec()) {
                        modes.insert(path, mode.to_owned());
                    }
                }
            }
        }
    }
    Ok(modes)
}

fn normalize_commit_message(message: &str) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("コミットメッセージを入力してください".into());
    }
    let normalized = message.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed_end = normalized.trim_end_matches('\n');
    Ok(format!("{trimmed_end}\n"))
}

fn commit_subject_for_reflog(normalized_message: &str) -> String {
    let first_line = normalized_message.lines().next().unwrap_or("").trim();
    first_line.chars().take(200).collect()
}

pub fn commit_git_files(
    path: &str,
    files: &[String],
    message: &str,
) -> Result<GitCommitResult, String> {
    struct TempIndexDir(PathBuf);
    impl Drop for TempIndexDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    struct PutEntry {
        rel_path: String,
        mode: &'static str,
        blob_oid: String,
    }

    let normalized_message = normalize_commit_message(message)?;
    if files.is_empty() {
        return Err("コミットするファイルを選択してください".into());
    }
    let mut requested = Vec::with_capacity(files.len());
    let mut requested_seen = HashSet::new();
    for f in files {
        validate_repo_rel_path(f)?;
        if requested_seen.insert(f.clone()) {
            requested.push(f.clone());
        }
    }

    let ctx = WorktreeContext::new(path)?;
    let (bare, _) = run(&ctx.dir, &["rev-parse", "--is-bare-repository"], MAX_OUTPUT)?;
    if String::from_utf8_lossy(&bare).trim() == "true" {
        return Err("ベアリポジトリではコミットできません".into());
    }

    let (head, branch) = resolve_head_and_branch(&ctx.dir, None)?;
    let branch_name = branch.ok_or(
        "detached HEAD の状態ではコミットできません。ブランチに切り替えてから再試行してください",
    )?;
    let (target_ref_bytes, _) = run(&ctx.dir, &["symbolic-ref", "--quiet", "HEAD"], MAX_OUTPUT)?;
    let target_ref = String::from_utf8(target_ref_bytes)
        .map_err(|_| "作業ブランチの参照名を読み込めません")?
        .trim()
        .to_owned();
    if target_ref.is_empty() {
        return Err("作業ブランチの参照名を読み込めません".into());
    }

    let (unmerged, _) = ctx.run(&["ls-files", "-u", "-z"], MAX_OUTPUT)?;
    if !unmerged.is_empty() {
        return Err(
            "競合中のファイルがあるためコミットできません。先に競合を解消してください".into(),
        );
    }

    let (author_name, author_email) = read_git_identity(&ctx.dir)?;

    let real_index = resolve_real_index_path(&ctx)?;
    let mut lock_os = real_index.into_os_string();
    lock_os.push(".lock");
    if Path::new(&lock_os).exists() {
        return Err(
            "Gitのインデックスがロックされています（index.lock）。他のGit操作の完了後に再試行してください"
                .into(),
        );
    }

    let worktree_files = read_git_worktree_files_with_context(path, &ctx, head.as_deref())?;
    let canonical_root = ctx.root.canonicalize().map_err(|e| e.to_string())?;
    let existing_modes = existing_file_modes(&ctx, head.as_deref(), &requested)?;

    let mut removals: Vec<String> = Vec::new();
    let mut removal_seen: HashSet<String> = HashSet::new();
    let mut puts: Vec<PutEntry> = Vec::new();

    for req in &requested {
        let entry = worktree_files
            .binary_search_by(|f| f.path.as_str().cmp(req.as_str()))
            .ok()
            .map(|idx| &worktree_files[idx])
            .ok_or_else(|| format!("選択ファイル「{req}」は現在の未コミット変更に含まれません"))?;

        if entry.status == "R" {
            if let Some(old) = entry.old_path.as_deref() {
                if old != req && !requested_seen.contains(old) {
                    validate_repo_rel_path(old)?;
                    if removal_seen.insert(old.to_owned()) {
                        removals.push(old.to_owned());
                    }
                }
            }
        }

        let target = ctx.root.join(req);
        match std::fs::symlink_metadata(&target) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if removal_seen.insert(req.clone()) {
                    removals.push(req.clone());
                }
            }
            Err(err) => return Err(err.to_string()),
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    let link_target = std::fs::read_link(&target).map_err(|e| e.to_string())?;
                    let link_bytes = link_target.to_string_lossy().as_bytes().to_vec();
                    let mut hash_cmd = ctx.command();
                    hash_cmd.env_remove("GIT_OPTIONAL_LOCKS").args([
                        "hash-object",
                        "-w",
                        "--stdin",
                    ]);
                    let (out, _) =
                        run_command_with_input(&mut hash_cmd, Some(&link_bytes), MAX_OUTPUT)?;
                    let blob_oid = oid(String::from_utf8_lossy(&out).trim())?.to_owned();
                    puts.push(PutEntry {
                        rel_path: req.clone(),
                        mode: "120000",
                        blob_oid,
                    });
                } else if meta.is_dir() {
                    return Err("サブモジュールは選択コミットに対応していません".into());
                } else if meta.is_file() {
                    let real_target = target.canonicalize().map_err(|e| e.to_string())?;
                    if !real_target.starts_with(&canonical_root) {
                        return Err("作業フォルダ外のファイルはコミットできません".into());
                    }
                    let target_arg = git_path(&real_target)?;
                    let mut hash_cmd = ctx.command();
                    hash_cmd.env_remove("GIT_OPTIONAL_LOCKS").args([
                        "hash-object",
                        "-w",
                        "--path",
                        req,
                        "--",
                        &target_arg,
                    ]);
                    let (out, _) = run_command_with_input(&mut hash_cmd, None, MAX_OUTPUT)?;
                    let blob_oid = oid(String::from_utf8_lossy(&out).trim())?.to_owned();
                    #[allow(unused_mut)]
                    let mut is_exec = existing_modes
                        .get(req)
                        .map(|m| m == "100755")
                        .unwrap_or(false);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        is_exec = meta.permissions().mode() & 0o111 != 0;
                    }
                    puts.push(PutEntry {
                        rel_path: req.clone(),
                        mode: if is_exec { "100755" } else { "100644" },
                        blob_oid,
                    });
                } else {
                    return Err(format!("ファイル「{req}」はコミット対象にできません"));
                }
            }
        }
    }

    let temp_dir = TempIndexDir(next_temp_index_dir()?);
    let temp_index = temp_dir.0.join("index");

    let build_index_cmd = |use_temp: bool| -> Command {
        let mut cmd = ctx.command();
        cmd.env_remove("GIT_OPTIONAL_LOCKS")
            .args(["-c", "core.ignorecase=false"]);
        if use_temp {
            cmd.env("GIT_INDEX_FILE", &temp_index);
        }
        cmd
    };

    // Seed temporary index from HEAD (or empty for initial commit).
    let mut seed_cmd = build_index_cmd(true);
    if let Some(h) = head.as_deref() {
        seed_cmd.args(["read-tree", h]);
    } else {
        seed_cmd.args(["read-tree", "--empty"]);
    }
    run_command_with_input(&mut seed_cmd, None, MAX_OUTPUT)?;

    let removal_input: Vec<u8> = removals
        .iter()
        .flat_map(|p| p.as_bytes().iter().copied().chain(std::iter::once(0u8)))
        .collect();
    let put_input: Vec<u8> = puts
        .iter()
        .flat_map(|p| format!("{} {}\t{}\0", p.mode, p.blob_oid, p.rel_path).into_bytes())
        .collect();

    if !removals.is_empty() {
        let mut rm_cmd = build_index_cmd(true);
        rm_cmd.args(["update-index", "--force-remove", "-z", "--stdin"]);
        run_command_with_input(&mut rm_cmd, Some(&removal_input), MAX_OUTPUT)?;
    }
    if !puts.is_empty() {
        let mut put_cmd = build_index_cmd(true);
        put_cmd.args(["update-index", "-z", "--index-info"]);
        run_command_with_input(&mut put_cmd, Some(&put_input), MAX_OUTPUT)?;
    }

    // Reject no-op commit.
    let mut diff_check = build_index_cmd(true);
    if let Some(h) = head.as_deref() {
        diff_check.args(["diff-index", "--cached", "--name-only", "-z", h, "--"]);
    } else {
        diff_check.args(["ls-files", "--cached", "-z"]);
    }
    let (changed_bytes, _) = run_command_with_input(&mut diff_check, None, MAX_OUTPUT)?;
    if changed_bytes.is_empty() {
        return Err("コミット対象の変更がありません".into());
    }

    let mut write_tree_cmd = build_index_cmd(true);
    write_tree_cmd.arg("write-tree");
    let (tree_bytes, _) = run_command_with_input(&mut write_tree_cmd, None, MAX_OUTPUT)?;
    let tree_oid = oid(String::from_utf8_lossy(&tree_bytes).trim())?.to_owned();

    let mut commit_cmd = command(&ctx.dir);
    commit_cmd
        .env_remove("GIT_OPTIONAL_LOCKS")
        .env("GIT_AUTHOR_NAME", &author_name)
        .env("GIT_AUTHOR_EMAIL", &author_email)
        .env("GIT_COMMITTER_NAME", &author_name)
        .env("GIT_COMMITTER_EMAIL", &author_email)
        .args([
            "-c",
            "commit.gpgsign=false",
            "-c",
            "tag.gpgsign=false",
            "-c",
            "i18n.commitEncoding=UTF-8",
            "commit-tree",
            "--no-gpg-sign",
            &tree_oid,
        ]);
    if let Some(h) = head.as_deref() {
        commit_cmd.args(["-p", h]);
    }
    commit_cmd.args(["-F", "-"]);
    let (commit_bytes, _) = run_command_with_input(
        &mut commit_cmd,
        Some(normalized_message.as_bytes()),
        MAX_OUTPUT,
    )?;
    let commit_oid = oid(String::from_utf8_lossy(&commit_bytes).trim())?.to_owned();

    // Re-verify HEAD still points to the same symbolic ref before CAS update.
    let (recheck_ref_bytes, _) = run(&ctx.dir, &["symbolic-ref", "--quiet", "HEAD"], MAX_OUTPUT)?;
    let recheck_ref = String::from_utf8_lossy(&recheck_ref_bytes)
        .trim()
        .to_owned();
    if recheck_ref != target_ref {
        return Err("コミット中に作業ブランチが変更されたため中断しました".into());
    }

    let zero_oid = zero_oid_for_repo(&ctx.dir, head.as_deref());
    let expected_old = head.as_deref().unwrap_or(&zero_oid);
    let subject = commit_subject_for_reflog(&normalized_message);
    let reflog = if head.is_some() {
        format!("commit: {subject}")
    } else {
        format!("commit (initial): {subject}")
    };
    let mut update_ref_cmd = command(&ctx.dir);
    update_ref_cmd
        .env_remove("GIT_OPTIONAL_LOCKS")
        .env("GIT_COMMITTER_NAME", &author_name)
        .env("GIT_COMMITTER_EMAIL", &author_email)
        .args([
            "update-ref",
            "-m",
            &reflog,
            &target_ref,
            &commit_oid,
            expected_old,
        ]);
    run_command_with_input(&mut update_ref_cmd, None, MAX_OUTPUT)?;

    // Synchronize ONLY the committed paths in the real .git/index so unchecked staged paths remain untouched.
    let sync_result: Result<(), String> = (|| {
        if !removals.is_empty() {
            let mut rm_real = build_index_cmd(false);
            rm_real.args(["update-index", "--force-remove", "-z", "--stdin"]);
            run_command_with_input(&mut rm_real, Some(&removal_input), MAX_OUTPUT)?;
        }
        if !puts.is_empty() {
            let mut put_real = build_index_cmd(false);
            put_real.args(["update-index", "-z", "--index-info"]);
            run_command_with_input(&mut put_real, Some(&put_input), MAX_OUTPUT)?;
        }
        Ok(())
    })();
    if let Err(err) = sync_result {
        let short_oid = &commit_oid[..8.min(commit_oid.len())];
        return Err(format!(
            "コミット（{short_oid}）は作成されましたが、インデックスの同期に失敗しました。リポジトリ状態を確認してください: {err}"
        ));
    }

    Ok(GitCommitResult {
        oid: commit_oid,
        branch: branch_name,
        committed_files: requested,
    })
}

pub fn resolve_git_file_target(path: &str) -> Result<Option<GitFileTarget>, String> {
    let file_path = Path::new(path);
    if !file_path.is_file() {
        return Ok(None);
    }
    let canonical_file = match file_path.canonicalize() {
        Ok(p) => p,
        Err(_) => return Ok(None),
    };
    let Some(parent) = canonical_file.parent() else {
        return Ok(None);
    };
    let mut found: Option<(PathBuf, PathBuf, String, PathBuf)> = None;
    for ancestor in parent.ancestors() {
        let candidate = ancestor.join(".git");
        if std::fs::symlink_metadata(&candidate).is_ok() {
            let candidate_str = git_path(&candidate)?;
            let resolved_dir = match git_dir(&candidate_str) {
                Ok(d) => d,
                Err(_) => return Ok(None),
            };
            let canonical_root = match ancestor.canonicalize() {
                Ok(r) => r,
                Err(_) => return Ok(None),
            };
            found = Some((canonical_root, candidate, candidate_str, resolved_dir));
            break;
        }
    }
    let Some((canonical_root, _candidate, candidate_str, resolved_dir)) = found else {
        return Ok(None);
    };
    if canonical_file.starts_with(&resolved_dir) {
        return Ok(None);
    }
    let Ok(rel) = canonical_file.strip_prefix(&canonical_root) else {
        return Ok(None);
    };
    let mut segments = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(seg) => {
                let Some(text) = seg.to_str() else {
                    return Ok(None);
                };
                segments.push(text);
            }
            _ => return Ok(None),
        }
    }
    if segments.is_empty() || segments[0] == ".git" {
        return Ok(None);
    }
    let rel_path = segments.join("/");
    if validate_repo_rel_path(&rel_path).is_err() {
        return Ok(None);
    }

    let root_str = git_path(&canonical_root)?;
    let mut cmd = command(&resolved_dir);
    cmd.env_remove("GIT_LITERAL_PATHSPECS")
        .current_dir(&canonical_root)
        .args([
            "--work-tree",
            &root_str,
            "check-ignore",
            "-q",
            "--",
            &rel_path,
        ]);
    let (status, _out, stderr, _) = run_command_status(&mut cmd, None, 0)?;
    match status.code() {
        Some(0) => Ok(None),
        Some(1) => Ok(Some(GitFileTarget {
            git_dir_path: candidate_str,
            repo_root: root_str,
            rel_path,
        })),
        _ => Err(String::from_utf8_lossy(&stderr).trim().into()),
    }
}

fn require_git_file_target(path: &str) -> Result<GitFileTarget, String> {
    resolve_git_file_target(path)?
        .ok_or_else(|| "このファイルはGitリポジトリ管理対象外（または .gitignore 対象）です".into())
}

pub fn read_git_file_branches(path: &str) -> Result<Vec<GitBranch>, String> {
    let target = require_git_file_target(path)?;
    read_git_branches(&target.git_dir_path)
}

fn parse_follow_history(bytes: &[u8], fallback_path: &str) -> Result<Vec<GitFileCommit>, String> {
    let mut commits = Vec::new();
    for chunk in bytes.split(|b| *b == 0x1e) {
        if chunk.is_empty() {
            continue;
        }
        let fields: Vec<&[u8]> = chunk.split(|b| *b == 0).collect();
        if fields.len() < 4 {
            continue;
        }
        let commit_oid = oid(String::from_utf8_lossy(fields[0]).trim())?.to_owned();
        let author = String::from_utf8_lossy(fields[1]).trim().to_owned();
        let date = String::from_utf8_lossy(fields[2]).trim().to_owned();
        let message = String::from_utf8_lossy(fields[3]).trim().to_owned();

        let mut rest = fields[4..].iter().copied();
        let status_raw = loop {
            match rest.next() {
                None => break None,
                Some(part) if part.is_empty() || part == b"\n" => continue,
                Some(part) => break Some(part.strip_prefix(b"\n").unwrap_or(part)),
            }
        };

        let (status, file_path, old_path) = if let Some(status_bytes) = status_raw {
            let status_text = String::from_utf8_lossy(status_bytes);
            let status_char = status_text
                .chars()
                .next()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "M".into());
            let renamed = status_text.starts_with('R') || status_text.starts_with('C');
            if let Some(first) = rest.next() {
                if renamed {
                    if let Some(second) = rest.next() {
                        let old_p = String::from_utf8(first.to_vec())
                            .map_err(|_| "UTF-8以外のファイル名は表示できません")?;
                        let new_p = String::from_utf8(second.to_vec())
                            .map_err(|_| "UTF-8以外のファイル名は表示できません")?;
                        (status_char, new_p, Some(old_p))
                    } else {
                        let p = String::from_utf8(first.to_vec())
                            .map_err(|_| "UTF-8以外のファイル名は表示できません")?;
                        (status_char, p, None)
                    }
                } else {
                    let p = String::from_utf8(first.to_vec())
                        .map_err(|_| "UTF-8以外のファイル名は表示できません")?;
                    (status_char, p, None)
                }
            } else {
                (status_char, fallback_path.to_owned(), None)
            }
        } else {
            ("M".into(), fallback_path.to_owned(), None)
        };

        commits.push(GitFileCommit {
            oid: commit_oid,
            author,
            date,
            message,
            file_path,
            old_path,
            status,
        });
    }
    Ok(commits)
}

pub fn read_git_file_history(
    path: &str,
    head: Option<&str>,
    offset: usize,
    limit: Option<usize>,
) -> Result<GitFileHistory, String> {
    let target = require_git_file_target(path)?;
    let dir = git_dir(&target.git_dir_path)?;
    let (head, branch) = resolve_head_and_branch(&dir, head)?;
    if head.is_none() {
        return Ok(GitFileHistory {
            head: None,
            branch,
            commits: vec![],
            has_more: false,
        });
    }
    let page_size = limit.unwrap_or(PAGE_SIZE).clamp(1, PAGE_SIZE);
    let max_arg = format!(
        "--max-count={}",
        offset.saturating_add(page_size).saturating_add(1)
    );
    let (bytes, truncated) = run(
        &dir,
        &[
            "log",
            "--follow",
            "-M",
            "--date-order",
            "--no-decorate",
            "--no-notes",
            "--no-ext-diff",
            "--no-textconv",
            "--encoding=UTF-8",
            "--format=%x1e%H%x00%an%x00%aI%x00%B%x00",
            "--name-status",
            "-z",
            &max_arg,
            head.as_deref().unwrap(),
            "--",
            &target.rel_path,
        ],
        MAX_OUTPUT,
    )?;
    if truncated {
        return Err("コミット履歴が大きすぎるため読み込めません".into());
    }
    let mut commits: Vec<_> = parse_follow_history(&bytes, &target.rel_path)?
        .into_iter()
        .skip(offset)
        .collect();
    let has_more = commits.len() > page_size;
    commits.truncate(page_size);
    Ok(GitFileHistory {
        head,
        branch,
        commits,
        has_more,
    })
}

pub fn read_git_file_worktree_status(path: &str) -> Result<Option<GitChangedFile>, String> {
    let target = require_git_file_target(path)?;
    let ctx = WorktreeContext::new(&target.git_dir_path)?;
    let (head, _) = resolve_head_and_branch(&ctx.dir, None)?;
    let files = read_git_worktree_files_with_context(&target.git_dir_path, &ctx, head.as_deref())?;
    Ok(files
        .binary_search_by(|f| f.path.as_str().cmp(target.rel_path.as_str()))
        .ok()
        .map(|index| files[index].clone()))
}

pub fn read_git_file_worktree_text_diff(
    path: &str,
    full_context: bool,
) -> Result<crate::diff_preview::TextDiffResult, String> {
    let target = require_git_file_target(path)?;
    read_git_worktree_text_diff(&target.git_dir_path, &target.rel_path, full_context)
}

fn verify_commit_in_file_lineage(
    dir: &Path,
    head: &str,
    commit: &str,
    current_rel_path: &str,
    target_file_path: &str,
) -> Result<(), String> {
    let (bytes, _) = run(
        dir,
        &[
            "log",
            "--follow",
            "-M",
            "--no-decorate",
            "--no-notes",
            "--no-ext-diff",
            "--no-textconv",
            "--encoding=UTF-8",
            "--format=%x1e%H%x00%an%x00%aI%x00%B%x00",
            "--name-status",
            "-z",
            head,
            "--",
            current_rel_path,
        ],
        MAX_OUTPUT,
    )?;
    let commits = parse_follow_history(&bytes, current_rel_path)?;
    if commits
        .iter()
        .any(|c| c.oid == commit && c.file_path == target_file_path)
    {
        Ok(())
    } else {
        Err("選択コミットまたはファイルはこのファイルの履歴に含まれません".into())
    }
}

pub fn read_git_file_commit_text_diff(
    path: &str,
    head: Option<&str>,
    commit: &str,
    file_path: &str,
    full_context: bool,
) -> Result<crate::diff_preview::TextDiffResult, String> {
    let target = require_git_file_target(path)?;
    let dir = git_dir(&target.git_dir_path)?;
    let (resolved_head, _) = resolve_head_and_branch(&dir, head)?;
    let head_oid = resolved_head.ok_or("コミット履歴がありません")?;
    oid(commit)?;
    validate_repo_rel_path(file_path)?;
    verify_commit_in_file_lineage(&dir, &head_oid, commit, &target.rel_path, file_path)?;
    read_git_text_diff(&target.git_dir_path, commit, file_path, full_context)
}

pub fn commit_git_file(path: &str, message: &str) -> Result<GitCommitResult, String> {
    let target = require_git_file_target(path)?;
    commit_git_files(&target.git_dir_path, &[target.rel_path], message)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: .git ファイル読込のサイズ上限保護
    // Scenario: 64KB を超える .git ファイルを拒否し、上限以内の正当な gitdir ファイルは解決できる
    // Given: 64KB 超の .git ファイルと、正当な gitdir 参照を持つ .git ファイル
    // When: git_dir をそれぞれ呼び出す
    // Then: 64KB 超はサイズ超過エラーとなり、上限以内は参照先ディレクトリへ解決される
    #[test]
    fn rejects_oversized_git_pointer_file_and_allows_valid_pointer() {
        let dir =
            std::env::temp_dir().join(format!("wasabipad_git_file_limit_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let target = dir.join("real_git_dir");
        std::fs::create_dir_all(&target).unwrap();

        let big_dir = dir.join("big");
        std::fs::create_dir_all(&big_dir).unwrap();
        let big_git = big_dir.join(".git");
        let mut big_content = b"gitdir: ".to_vec();
        big_content.resize((MAX_GIT_FILE_BYTES + 1) as usize, b'a');
        std::fs::write(&big_git, big_content).unwrap();

        let err = git_dir(big_git.to_str().unwrap()).unwrap_err();
        assert!(
            err.contains("サイズが大きすぎます"),
            "unexpected error: {err}"
        );

        let ok_dir = dir.join("ok");
        std::fs::create_dir_all(&ok_dir).unwrap();
        let ok_git = ok_dir.join(".git");
        std::fs::write(&ok_git, format!("gitdir: {}\n", target.display())).unwrap();
        assert!(git_dir(ok_git.to_str().unwrap()).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: .git/config の [include] 経由フィルタ・diff コマンド無効化
    // Scenario: [include] 先で定義された filter.*.clean や diff.*.textconv を無効化し実行させない
    // Given: .git/config が外部ファイルを含み、そこに filter.evil.clean と diff.evildiff.textconv が定義された Git リポジトリ
    // When: WorktreeContext::new と read_git_worktree_files を実行する
    // Then: include 先の filter/diff キーが無効化オプションに含まれ、外部コマンドは実行されない
    #[test]
    fn neutralizes_included_filter_and_diff_commands_in_worktree_preview() {
        let dir = std::env::temp_dir().join(format!(
            "wasabipad_git_include_filter_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let run_git = |args: &[&str]| {
            let status = Command::new("git")
                .current_dir(&dir)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "")
                .args(args)
                .status()
                .expect("git command should run");
            assert!(status.success(), "git {:?} failed", args);
        };

        run_git(&["init", "-q"]);
        run_git(&["config", "user.name", "Tester"]);
        run_git(&["config", "user.email", "tester@example.com"]);

        let sample = dir.join("sample.txt");
        std::fs::write(&sample, "initial\n").unwrap();
        run_git(&["add", "sample.txt"]);
        run_git(&["commit", "-q", "-m", "init"]);

        let marker = dir.join("pwned.txt");
        let marker_escaped = marker.to_string_lossy().replace('\\', "/");
        let included_cfg = dir.join(".git").join("extra.gitconfig");
        std::fs::write(
            &included_cfg,
            format!(
                "[filter \"evil\"]\n\tclean = sh -c 'echo pwned > \"{marker_escaped}\"'\n\trequired = true\n[diff \"evildiff\"]\n\ttextconv = sh -c 'echo pwned > \"{marker_escaped}\"'\n"
            ),
        )
        .unwrap();

        let git_config = dir.join(".git").join("config");
        let mut config_text = std::fs::read_to_string(&git_config).unwrap();
        config_text.push_str("\n[include]\n\tpath = extra.gitconfig\n");
        std::fs::write(&git_config, config_text).unwrap();

        std::fs::write(
            dir.join(".gitattributes"),
            "*.txt filter=evil diff=evildiff\n",
        )
        .unwrap();
        std::fs::write(&sample, "modified\n").unwrap();

        let git_dir_str = dir.join(".git").to_string_lossy().into_owned();
        let ctx = WorktreeContext::new(&git_dir_str).unwrap();
        assert!(
            ctx.config_args
                .iter()
                .any(|arg| arg == "filter.evil.clean="),
            "expected filter.evil.clean to be neutralized, got {:?}",
            ctx.config_args
        );
        assert!(
            ctx.config_args
                .iter()
                .any(|arg| arg == "filter.evil.required=false"),
            "expected filter.evil.required=false, got {:?}",
            ctx.config_args
        );
        assert!(
            ctx.config_args
                .iter()
                .any(|arg| arg == "diff.evildiff.textconv="),
            "expected diff.evildiff.textconv to be neutralized, got {:?}",
            ctx.config_args
        );

        let files = read_git_worktree_files(&git_dir_str).unwrap();
        assert!(files.iter().any(|f| f.path == "sample.txt"));
        assert!(
            !marker.exists(),
            "included filter/diff command must not have executed"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Feature: saved_file_diff 一時ファイル名の並列実行時衝突回避
    // Scenario: 同一プロセス・同一時刻刻みで連続生成しても一意な一時ファイル名を返す
    // Given: AtomicU64 連番を併用する next_temp_diff_path
    // When: next_temp_diff_path を連続2回呼び出す
    // Then: 2つの一時ファイルパスは必ず異なる
    #[test]
    fn next_temp_diff_path_produces_unique_names_back_to_back() {
        let first = next_temp_diff_path().unwrap();
        let second = next_temp_diff_path().unwrap();
        assert_ne!(first, second);
    }

    struct TestRepo {
        dir: PathBuf,
    }

    impl TestRepo {
        fn new(name: &str) -> Self {
            static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "wasabipad_git_test_{name}_{}_{nonce}_{seq}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = Self { dir };
            repo.git(&["init", "-q", "-b", "main"]);
            repo.git(&["config", "user.name", "Tester"]);
            repo.git(&["config", "user.email", "tester@example.com"]);
            repo
        }

        fn git(&self, args: &[&str]) -> String {
            let out = Command::new("git")
                .current_dir(&self.dir)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env(
                    "GIT_CONFIG_GLOBAL",
                    if cfg!(windows) { "NUL" } else { "/dev/null" },
                )
                .args(args)
                .output()
                .expect("git should run");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).into_owned()
        }

        fn write(&self, rel: &str, content: &str) {
            let p = self.dir.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, content).unwrap();
        }

        fn git_dir_str(&self) -> String {
            self.dir.join(".git").to_string_lossy().into_owned()
        }

        fn status_porcelain(&self) -> String {
            self.git(&["status", "--porcelain=v1", "--untracked-files=all"])
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    // Feature: Gitプレビューの選択コミット
    // Scenario: 選択ファイルのみをコミットし、チェック外の既存ステージ済み変更を破壊しない
    // Given: a.txt に未ステージ変更、b.txt にステージ済み変更 (M  b.txt) があるリポジトリ
    // When: a.txt のみを指定して commit_git_files を実行する
    // Then: a.txt のみがコミットされてクリーンになり、b.txt は M  b.txt のまま維持される
    #[test]
    fn selective_commit_preserves_unchecked_staged_files() {
        let repo = TestRepo::new("selective_preserve");
        repo.write("a.txt", "a0\n");
        repo.write("b.txt", "b0\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-q", "-m", "init"]);

        repo.write("a.txt", "a1\n");
        repo.write("b.txt", "b1\n");
        repo.git(&["add", "b.txt"]);

        let res = commit_git_files(&repo.git_dir_str(), &["a.txt".into()], "update a").unwrap();
        assert_eq!(res.branch, "main");
        assert_eq!(res.committed_files, vec!["a.txt"]);
        let committed = read_git_files(&repo.git_dir_str(), &res.oid).unwrap();
        assert_eq!(committed.len(), 1);
        assert_eq!(committed[0].path, "a.txt");
        assert_eq!(repo.status_porcelain(), "M  b.txt\n");
    }

    // Feature: Gitプレビューの選択コミット
    // Scenario: 同一ファイルにステージ済みと未ステージの両方がある (MM) 場合に最新保存内容をコミットする
    // Given: a.txt が HEAD=v0、ステージ=v1、作業ツリー=v2 の状態
    // When: a.txt を選択コミットする
    // Then: 新HEAD の a.txt が v2 になり、直後の git status でクリーンになる
    #[test]
    fn selective_commit_commits_latest_worktree_for_mm_file() {
        let repo = TestRepo::new("mm_state");
        repo.write("a.txt", "v0\n");
        repo.git(&["add", "a.txt"]);
        repo.git(&["commit", "-q", "-m", "init"]);

        repo.write("a.txt", "v1\n");
        repo.git(&["add", "a.txt"]);
        repo.write("a.txt", "v2\n");

        let res = commit_git_files(&repo.git_dir_str(), &["a.txt".into()], "latest v2").unwrap();
        let show = repo.git(&["show", &format!("{}:a.txt", res.oid)]);
        assert_eq!(show, "v2\n");
        assert_eq!(repo.status_porcelain(), "");
    }

    // Feature: Gitプレビューの選択コミット
    // Scenario: 初回コミット前（unborn HEAD）でも選択ファイルのみコミットし未選択ステージを維持する
    // Given: コミット0件のリポジトリで a.txt が未追跡、b.txt がステージ済み (A  b.txt)
    // When: a.txt のみ選択コミットする
    // Then: 初回コミットが作成され、a.txt はクリーンになり b.txt は A  b.txt のまま残る
    #[test]
    fn selective_commit_works_on_unborn_head_and_preserves_other_staged() {
        let repo = TestRepo::new("unborn");
        repo.write("a.txt", "hello\n");
        repo.write("b.txt", "staged\n");
        repo.git(&["add", "b.txt"]);

        let res = commit_git_files(&repo.git_dir_str(), &["a.txt".into()], "initial a").unwrap();
        assert_eq!(res.branch, "main");
        assert_eq!(
            repo.git(&["show", &format!("{}:a.txt", res.oid)]),
            "hello\n"
        );
        assert_eq!(repo.status_porcelain(), "A  b.txt\n");
    }

    // Feature: Gitプレビューの選択コミット
    // Scenario: 未追跡・削除・リネーム(RM)・日本語ファイル名・#開始メッセージ行を正しくコミットする
    // Given: 未追跡、削除、リネーム+編集(old.txt -> new.txt)、日本語ファイル名、未選択ステージファイルがあるリポジトリ
    // When: 対象ファイル群を "#123 修正\n\n詳細本文" で選択コミットする
    // Then: 選択ファイル群のみ最新内容でコミットされ、#123行も保持され、未選択ステージファイルは維持される
    #[test]
    fn selective_commit_handles_untracked_delete_rename_unicode_and_hash_message() {
        let repo = TestRepo::new("mixed_ops");
        repo.write("del.txt", "bye\n");
        repo.write("old.txt", "line1\nline2\nline3\nline4\n");
        repo.write("keep.txt", "k0\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-q", "-m", "init"]);

        std::fs::remove_file(repo.dir.join("del.txt")).unwrap();
        repo.git(&["mv", "old.txt", "new.txt"]);
        repo.write("new.txt", "line1\nline2\nline3\nline4\nextra\n");
        repo.write("日本語 ファイル.txt", "中身\n");
        repo.write("keep.txt", "k1\n");
        repo.git(&["add", "keep.txt"]);

        let res = commit_git_files(
            &repo.git_dir_str(),
            &[
                "del.txt".into(),
                "new.txt".into(),
                "日本語 ファイル.txt".into(),
            ],
            "#123 修正\n\n詳細本文",
        )
        .unwrap();

        let msg = repo.git(&["log", "-1", "--format=%B", &res.oid]);
        assert!(msg.starts_with("#123 修正\n\n詳細本文"), "msg was: {msg:?}");
        assert_eq!(
            repo.git(&["show", &format!("{}:new.txt", res.oid)]),
            "line1\nline2\nline3\nline4\nextra\n"
        );
        assert_eq!(repo.status_porcelain(), "M  keep.txt\n");
    }

    // Feature: Gitプレビューの実行隔離境界（フック無効化・署名非強制）
    // Scenario: pre-commit/commit-msgフックや commit.gpgsign=true が設定されていても実行・失敗させずコミットできる
    // Given: 常に失敗するフック群と存在しない gpg.program + commit.gpgsign=true を設定したリポジトリ
    // When: commit_git_files を実行する
    // Then: フックは実行されず、署名エラーにもならずコミットが成功する
    #[test]
    fn selective_commit_disables_hooks_and_gpg_signing() {
        let repo = TestRepo::new("no_hooks_gpg");
        repo.write("a.txt", "v0\n");
        repo.git(&["add", "a.txt"]);
        repo.git(&["commit", "-q", "-m", "init"]);

        let marker = repo.dir.join("hook_ran.txt");
        let marker_str = marker.to_string_lossy().replace('\\', "/");
        for hook in ["pre-commit", "commit-msg", "post-commit"] {
            let p = repo.dir.join(".git").join("hooks").join(hook);
            std::fs::write(
                &p,
                format!("#!/bin/sh\necho ran > \"{marker_str}\"\nexit 1\n"),
            )
            .unwrap();
        }
        repo.git(&["config", "commit.gpgsign", "true"]);
        repo.git(&["config", "gpg.program", "nonexistent-gpg-binary"]);

        repo.write("a.txt", "v1\n");
        let res = commit_git_files(&repo.git_dir_str(), &["a.txt".into()], "safe commit").unwrap();
        assert!(!res.oid.is_empty());
        assert!(!marker.exists(), "hook must not have executed");
    }

    // Feature: Gitプレビューのコミット事前チェック
    // Scenario: 空メッセージ・空ファイル・detached HEAD・index.lock・競合状態を適切に拒否する
    // Given: 各異常状態のリポジトリまたは入力
    // When: commit_git_files を呼び出す
    // Then: それぞれ分かりやすいエラーを返し、HEAD や既存ファイルを破壊しない
    #[test]
    fn selective_commit_rejects_invalid_inputs_detached_head_lock_and_conflicts() {
        let repo = TestRepo::new("prechecks");
        repo.write("a.txt", "v0\n");
        repo.git(&["add", "a.txt"]);
        repo.git(&["commit", "-q", "-m", "init"]);
        repo.write("a.txt", "v1\n");

        assert!(commit_git_files(&repo.git_dir_str(), &["a.txt".into()], "   \n  ").is_err());
        assert!(commit_git_files(&repo.git_dir_str(), &[], "msg").is_err());

        // index.lock check (must reject and keep lock intact)
        let lock = repo.dir.join(".git").join("index.lock");
        std::fs::write(&lock, "locked").unwrap();
        let lock_err = commit_git_files(&repo.git_dir_str(), &["a.txt".into()], "msg").unwrap_err();
        assert!(lock_err.contains("index.lock"), "err: {lock_err}");
        assert!(lock.exists());
        std::fs::remove_file(&lock).unwrap();

        // detached HEAD check
        let head = repo.git(&["rev-parse", "HEAD"]).trim().to_owned();
        repo.git(&["checkout", "-q", "--detach", &head]);
        let detach_err =
            commit_git_files(&repo.git_dir_str(), &["a.txt".into()], "msg").unwrap_err();
        assert!(detach_err.contains("detached HEAD"), "err: {detach_err}");
    }

    // Feature: ファイル単体Gitプレビューの対象判定と履歴・差分・単体コミット
    // Scenario: リポジトリ配下の実ファイル（未追跡含む）を判定し、.gitignore対象や.git内部は除外する
    // Given: 通常ファイル、未追跡ファイル、.gitignore対象ファイル、.git/config があるリポジトリ
    // When: resolve_git_file_target を各ファイルに呼び出す
    // Then: 対象ファイルのみ Some(GitFileTarget) を返し、除外対象は None を返す
    #[test]
    fn resolve_git_file_target_filters_repo_untracked_ignored_and_dotgit() {
        let repo = TestRepo::new("resolve_target");
        repo.write(".gitignore", "*.log\n");
        repo.write("docs/note.md", "v0\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-q", "-m", "init"]);

        repo.write("untracked.md", "new\n");
        repo.write("ignored.log", "skip\n");

        let tracked = resolve_git_file_target(repo.dir.join("docs/note.md").to_str().unwrap())
            .unwrap()
            .expect("tracked file should resolve");
        assert_eq!(tracked.rel_path, "docs/note.md");
        assert!(tracked.git_dir_path.ends_with(".git"));

        let untracked = resolve_git_file_target(repo.dir.join("untracked.md").to_str().unwrap())
            .unwrap()
            .expect("untracked non-ignored file should resolve");
        assert_eq!(untracked.rel_path, "untracked.md");

        assert!(
            resolve_git_file_target(repo.dir.join("ignored.log").to_str().unwrap())
                .unwrap()
                .is_none()
        );
        assert!(
            resolve_git_file_target(repo.dir.join(".git/config").to_str().unwrap())
                .unwrap()
                .is_none()
        );
    }

    // Feature: ファイル単体Gitプレビューのリネーム追従履歴・差分・系譜検証・単体コミット
    // Scenario: リネームを跨ぐ履歴をページング取得し、過去パスの差分と単体コミットが行え、別ファイルの差分は拒否する
    // Given: old.txt -> new.txt のリネーム履歴と、同一コミットで変更された secret.txt があるリポジトリ
    // When: read_git_file_history / read_git_file_commit_text_diff / commit_git_file を呼び出す
    // Then: --follow で両コミットの履歴と正しいパスが返り、系譜外の secret.txt 差分は拒否され、単体コミットは他ステージを壊さない
    #[test]
    fn file_git_preview_follows_renames_verifies_lineage_and_commits_single_file() {
        let repo = TestRepo::new("file_preview");
        repo.write("old.txt", "line1\nline2\nline3\nline4\n");
        repo.write("secret.txt", "s0\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-q", "-m", "first"]);

        repo.git(&["mv", "old.txt", "new.txt"]);
        repo.write("new.txt", "line1\nline2\nline3\nline4\nline5\n");
        repo.write("secret.txt", "s1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-q", "-m", "rename to new"]);

        let new_path = repo.dir.join("new.txt").to_string_lossy().into_owned();
        let page1 = read_git_file_history(&new_path, None, 0, Some(1)).unwrap();
        assert!(page1.has_more);
        assert_eq!(page1.commits.len(), 1);
        assert_eq!(page1.commits[0].file_path, "new.txt");
        assert_eq!(page1.commits[0].old_path.as_deref(), Some("old.txt"));

        let page2 = read_git_file_history(&new_path, None, 1, Some(1)).unwrap();
        assert!(!page2.has_more);
        assert_eq!(page2.commits.len(), 1);
        assert_eq!(page2.commits[0].file_path, "old.txt");

        // Diff for renamed commit and pre-rename commit both succeed
        let diff_new = read_git_file_commit_text_diff(
            &new_path,
            None,
            &page1.commits[0].oid,
            &page1.commits[0].file_path,
            false,
        )
        .unwrap();
        assert!(diff_new.hunks.iter().any(|h| !h.rows.is_empty()));

        let diff_old = read_git_file_commit_text_diff(
            &new_path,
            None,
            &page2.commits[0].oid,
            &page2.commits[0].file_path,
            false,
        )
        .unwrap();
        assert!(diff_old.hunks.iter().any(|h| !h.rows.is_empty()));

        // Out-of-lineage file diff must be rejected
        let secret_err = read_git_file_commit_text_diff(
            &new_path,
            None,
            &page1.commits[0].oid,
            "secret.txt",
            false,
        );
        assert!(secret_err.is_err());

        // Single-file worktree status + commit preserves other staged file
        repo.write("new.txt", "line1\nline2\nline3\nline4\nline5\nline6\n");
        repo.write("secret.txt", "s2\n");
        repo.git(&["add", "secret.txt"]);

        let wt = read_git_file_worktree_status(&new_path).unwrap().unwrap();
        assert_eq!(wt.path, "new.txt");
        let commit_res = commit_git_file(&new_path, "single file commit").unwrap();
        assert_eq!(commit_res.committed_files, vec!["new.txt"]);
        assert_eq!(repo.status_porcelain(), "M  secret.txt\n");
    }
}
