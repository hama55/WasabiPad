use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const PAGE_SIZE: usize = 100;
const MAX_OUTPUT: usize = 16 * 1024 * 1024;

pub fn resolve_git_worktree_file(path: &str, commit: &str, file: &str) -> Result<String, String> {
    if file.is_empty()
        || file.contains(['\\', ':', '\0'])
        || file.starts_with('/')
        || file.split('/').any(|p| matches!(p, ".." | "." | ".git"))
    {
        return Err("ファイルのパスが不正です".into());
    }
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
        let root_str = root
            .to_str()
            .ok_or("作業フォルダ名を読み込めません")?
            .to_owned();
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

fn run_command(
    cmd: &mut Command,
    limit: usize,
    diff_exit: bool,
) -> Result<(Vec<u8>, bool), String> {
    let mut child = cmd.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "Git が見つかりません。Gitをインストールし、WasabiPadを再起動してください".into()
        } else {
            format!("Gitを起動できません: {error}")
        }
    })?;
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
            let _ = output_reader.join();
            let _ = error_reader.join();
            return Err("Gitの読み取りがタイムアウトしました。更新から再試行できます".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    let mut bytes = output_reader
        .join()
        .map_err(|_| "Gitの読み取りに失敗しました")?
        .map_err(|error| error.to_string())?;
    let stderr = error_reader.join().unwrap_or_default();
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    if !(status.success() || truncated || (diff_exit && status.code() == Some(1))) {
        return Err(String::from_utf8_lossy(&stderr).trim().into());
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
}
