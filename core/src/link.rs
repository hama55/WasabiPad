// Windows .lnk ショートカット・シンボリックリンク・ジャンクションの判定と安全な解決。
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

const MAX_LINK_HOPS: usize = 16;

#[cfg(windows)]
const FILE_ATTRIBUTE_DIRECTORY_FLAG: u32 = 0x10;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT_FLAG: u32 = 0x400;

#[derive(Debug, Clone)]
pub(crate) struct LinkEntryInfo {
    pub is_link: bool,
    pub is_dir: bool,
    pub link_target: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ResolvedEntryLocation {
    pub parent_real_dir: PathBuf,
    pub entry_path: PathBuf,
    pub is_reparse_link: bool,
    pub is_lnk: bool,
}

impl ResolvedEntryLocation {
    pub(crate) fn is_link(&self) -> bool {
        self.is_reparse_link || self.is_lnk
    }
}

#[derive(Debug, Clone)]
struct LinkStepTarget {
    target: PathBuf,
    is_dir_hint: bool,
}

pub(crate) fn normalize_display_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

pub(crate) fn display_path_string(path: &Path) -> String {
    normalize_display_path(path).to_string_lossy().into_owned()
}

pub(crate) fn is_unc_path(path: &Path) -> bool {
    let s = path.to_string_lossy();
    if (s.starts_with(r"\\") && !s.starts_with(r"\\?\"))
        || s.starts_with("//")
        || s.len() >= 8 && s[..8].eq_ignore_ascii_case(r"\\?\unc\")
    {
        return true;
    }
    matches!(
        path.components().next(),
        Some(std::path::Component::Prefix(prefix))
            if matches!(
                prefix.kind(),
                std::path::Prefix::UNC(..) | std::path::Prefix::VerbatimUNC(..)
            )
    )
}

pub(crate) fn is_lnk_file(path: &Path, symlink_meta: &fs::Metadata) -> bool {
    if symlink_meta.file_type().is_dir() {
        return false;
    }
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("lnk"))
}

pub(crate) fn is_reparse_link(path: &Path, symlink_meta: &fs::Metadata) -> bool {
    if symlink_meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (symlink_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT_FLAG) != 0 {
            // OneDrive プレースホルダ等の非リンク系リパースポイントを除外するため、
            // read_link が成功するもの（SYMLINK / MOUNT_POINT=ジャンクション）のみリンク扱い。
            return fs::read_link(path).is_ok();
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    false
}

pub(crate) fn is_link_path(path: &Path, symlink_meta: &fs::Metadata) -> bool {
    is_reparse_link(path, symlink_meta) || is_lnk_file(path, symlink_meta)
}

#[cfg(windows)]
fn is_reparse_dir_hint(symlink_meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    (symlink_meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY_FLAG) != 0
}

#[cfg(not(windows))]
fn is_reparse_dir_hint(symlink_meta: &fs::Metadata) -> bool {
    symlink_meta.file_type().is_dir()
}

fn validate_relative_components(relative: &str) -> io::Result<Vec<String>> {
    if relative.is_empty() {
        return Ok(Vec::new());
    }
    if relative.contains('\0') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "不正な相対パスです",
        ));
    }
    let normalized = relative.replace('\\', "/");
    let path = Path::new(&normalized);
    if path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "不正な相対パスです",
        ));
    }
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "不正な相対パスです",
                ));
            }
        }
    }
    Ok(parts)
}

#[cfg(windows)]
mod win_lnk {
    use super::{
        is_unc_path, normalize_display_path, LinkStepTarget, FILE_ATTRIBUTE_DIRECTORY_FLAG,
    };
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use windows::core::{Interface, HRESULT, PCWSTR};
    use windows::Win32::Foundation::{HWND, MAX_PATH, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::Storage::FileSystem::WIN32_FIND_DATAW;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, STGM_READ,
    };
    use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
    use windows::Win32::UI::Shell::{
        IShellLinkW, SHGetPathFromIDListEx, ShellLink, GPFIDL_DEFAULT, SLGP_RAWPATH, SLR_NOSEARCH,
        SLR_NOTRACK, SLR_NO_UI,
    };

    const LNK_RESOLVE_TIMEOUT_MS: u32 = 150;

    struct ComGuard {
        should_uninit: bool,
    }

    impl ComGuard {
        fn init() -> io::Result<Self> {
            let hr: HRESULT =
                unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
            if hr == S_OK || hr == S_FALSE {
                Ok(Self {
                    should_uninit: true,
                })
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self {
                    should_uninit: false,
                })
            } else {
                Err(io::Error::other(format!("COM初期化に失敗しました: {hr:?}")))
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn to_wide_null(s: &std::ffi::OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn wide_buf_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    pub(crate) fn expand_env_vars(raw: &str) -> String {
        if !raw.contains('%') {
            return raw.to_string();
        }
        let wide: Vec<u16> = raw.encode_utf16().chain(std::iter::once(0)).collect();
        let needed = unsafe { ExpandEnvironmentStringsW(PCWSTR(wide.as_ptr()), None) };
        if needed == 0 {
            return raw.to_string();
        }
        let mut out = vec![0u16; needed as usize];
        let written = unsafe { ExpandEnvironmentStringsW(PCWSTR(wide.as_ptr()), Some(&mut out)) };
        if written == 0 {
            return raw.to_string();
        }
        wide_buf_to_string(&out)
    }

    fn read_path_from_link(link: &IShellLinkW) -> Option<(String, u32)> {
        let mut buf = vec![0u16; (MAX_PATH as usize) * 8];
        let mut wfd = WIN32_FIND_DATAW::default();
        let res = unsafe { link.GetPath(&mut buf, &mut wfd, SLGP_RAWPATH.0 as u32) };
        if res.is_ok() {
            let s = wide_buf_to_string(&buf);
            if !s.is_empty() {
                return Some((s, wfd.dwFileAttributes));
            }
        }
        if let Ok(pidl) = unsafe { link.GetIDList() } {
            let mut id_buf = vec![0u16; (MAX_PATH as usize) * 8];
            let ok = unsafe { SHGetPathFromIDListEx(pidl, &mut id_buf, GPFIDL_DEFAULT) }.as_bool();
            unsafe { CoTaskMemFree(Some(pidl as *const _)) };
            if ok {
                let s = wide_buf_to_string(&id_buf);
                if !s.is_empty() {
                    return Some((s, wfd.dwFileAttributes));
                }
            }
        }
        None
    }

    fn resolve_raw_target_path(lnk_path: &Path, raw_str: &str) -> PathBuf {
        let expanded = expand_env_vars(raw_str);
        let mut target = PathBuf::from(&expanded);
        if target.is_relative() {
            if let Some(parent) = lnk_path.parent() {
                target = parent.join(&target);
            }
        }
        normalize_display_path(&target)
    }

    pub(super) fn read_lnk_target(
        lnk_path: &Path,
        allow_resolve_fallback: bool,
    ) -> io::Result<LinkStepTarget> {
        let _com = ComGuard::init()?;
        let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| io::Error::other(format!("ショートカット解析に失敗しました: {e}")))?;
        let persist: IPersistFile = link
            .cast()
            .map_err(|e| io::Error::other(format!("ショートカット読込準備に失敗しました: {e}")))?;
        let wide_lnk = to_wide_null(lnk_path.as_os_str());
        unsafe { persist.Load(PCWSTR(wide_lnk.as_ptr()), STGM_READ) }.map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("ショートカットを読み込めません: {e}"),
            )
        })?;

        let Some((raw_str, mut attrs)) = read_path_from_link(&link) else {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "ファイルシステム上のリンク先がありません",
            ));
        };

        let mut target = resolve_raw_target_path(lnk_path, &raw_str);

        if allow_resolve_fallback && !is_unc_path(&target) && !target.exists() {
            let flags = (LNK_RESOLVE_TIMEOUT_MS << 16)
                | (SLR_NO_UI.0 as u32)
                | (SLR_NOSEARCH.0 as u32)
                | (SLR_NOTRACK.0 as u32);
            if unsafe { link.Resolve(HWND::default(), flags) }.is_ok() {
                if let Some((resolved_raw, resolved_attrs)) = read_path_from_link(&link) {
                    let resolved = resolve_raw_target_path(lnk_path, &resolved_raw);
                    if resolved.exists() {
                        target = resolved;
                        attrs = resolved_attrs;
                    }
                }
            }
        }

        let is_dir_hint = (attrs & FILE_ATTRIBUTE_DIRECTORY_FLAG) != 0;
        Ok(LinkStepTarget {
            target,
            is_dir_hint,
        })
    }

    #[cfg(test)]
    pub(super) fn create_test_lnk(lnk_path: &Path, target_str: &str) -> io::Result<()> {
        let _com = ComGuard::init()?;
        let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| io::Error::other(format!("ShellLink生成失敗: {e}")))?;
        let wide_target: Vec<u16> = target_str
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        unsafe { link.SetPath(PCWSTR(wide_target.as_ptr())) }
            .map_err(|e| io::Error::other(format!("SetPath失敗: {e}")))?;
        let persist: IPersistFile = link
            .cast()
            .map_err(|e| io::Error::other(format!("IPersistFile変換失敗: {e}")))?;
        let wide_lnk = to_wide_null(lnk_path.as_os_str());
        unsafe { persist.Save(PCWSTR(wide_lnk.as_ptr()), true) }
            .map_err(|e| io::Error::other(format!("Save失敗: {e}")))?;
        Ok(())
    }
}

#[cfg(windows)]
pub(crate) fn expand_env_vars(raw: &str) -> String {
    win_lnk::expand_env_vars(raw)
}

#[cfg(not(windows))]
pub(crate) fn expand_env_vars(raw: &str) -> String {
    raw.to_string()
}

#[cfg(not(windows))]
mod win_lnk {
    use super::LinkStepTarget;
    use std::io;
    use std::path::Path;

    pub(super) fn read_lnk_target(
        _lnk_path: &Path,
        _allow_resolve_fallback: bool,
    ) -> io::Result<LinkStepTarget> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "このOSでは .lnk ショートカットに対応していません",
        ))
    }
}

fn read_single_link_step(
    path: &Path,
    symlink_meta: &fs::Metadata,
    allow_resolve_fallback: bool,
) -> io::Result<Option<LinkStepTarget>> {
    if is_reparse_link(path, symlink_meta) {
        let raw = fs::read_link(path)?;
        let target = if raw.is_relative() {
            path.parent()
                .map_or(raw.clone(), |parent| parent.join(&raw))
        } else {
            raw
        };
        return Ok(Some(LinkStepTarget {
            target: normalize_display_path(&target),
            is_dir_hint: is_reparse_dir_hint(symlink_meta),
        }));
    }
    if is_lnk_file(path, symlink_meta) {
        return Ok(Some(win_lnk::read_lnk_target(
            path,
            allow_resolve_fallback,
        )?));
    }
    Ok(None)
}

fn link_identity_key(path: &Path) -> String {
    let normalized = match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => fs::canonicalize(parent)
            .map(|canon_parent| normalize_display_path(&canon_parent).join(name))
            .unwrap_or_else(|_| normalize_display_path(path)),
        _ => normalize_display_path(path),
    };
    #[cfg(windows)]
    {
        normalized.to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        normalized.to_string_lossy().into_owned()
    }
}

fn resolve_link_chain(start_path: &Path, allow_resolve_fallback: bool) -> io::Result<PathBuf> {
    let mut current = start_path.to_path_buf();
    let mut seen = HashSet::new();
    for _ in 0..MAX_LINK_HOPS {
        let key = link_identity_key(&current);
        if !seen.insert(key) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "循環リンクのため展開できません",
            ));
        }
        let symlink_meta = fs::symlink_metadata(&current)?;
        match read_single_link_step(&current, &symlink_meta, allow_resolve_fallback)? {
            Some(step) => {
                if !step.target.exists() {
                    return Err(io::Error::new(
                        io::ErrorKind::NotFound,
                        format!("リンク先が見つかりません: {}", step.target.display()),
                    ));
                }
                current = step.target;
            }
            None => return Ok(normalize_display_path(&current)),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "リンクの参照階層が深すぎます",
    ))
}

/// 一覧表示用: 1件の壊れたリンクやオフラインUNCでも親一覧を失敗させず情報を返す。
pub(crate) fn inspect_link_entry(path: &Path, symlink_meta: &fs::Metadata) -> LinkEntryInfo {
    if !is_link_path(path, symlink_meta) {
        return LinkEntryInfo {
            is_link: false,
            is_dir: symlink_meta.file_type().is_dir(),
            link_target: None,
        };
    }

    let first_step = match read_single_link_step(path, symlink_meta, false) {
        Ok(Some(step)) => step,
        _ => {
            return LinkEntryInfo {
                is_link: true,
                is_dir: is_reparse_dir_hint(symlink_meta),
                link_target: None,
            };
        }
    };

    if is_unc_path(&first_step.target) {
        return LinkEntryInfo {
            is_link: true,
            is_dir: first_step.is_dir_hint,
            link_target: Some(display_path_string(&first_step.target)),
        };
    }

    match resolve_link_chain(path, false) {
        Ok(final_target) => {
            let is_dir = fs::metadata(&final_target)
                .map(|m| m.is_dir())
                .unwrap_or(first_step.is_dir_hint);
            LinkEntryInfo {
                is_link: true,
                is_dir,
                link_target: Some(display_path_string(&final_target)),
            }
        }
        Err(_) => LinkEntryInfo {
            is_link: true,
            is_dir: first_step.is_dir_hint,
            link_target: Some(display_path_string(&first_step.target)),
        },
    }
}

/// 全セグメントを段階的にリンク解決し、祖先ループを検出して最終実パスを返す。
pub(crate) fn resolve_workspace_target(root: &Path, rel_path: &str) -> io::Result<PathBuf> {
    let components = validate_relative_components(rel_path)?;
    if components.is_empty() {
        return Ok(normalize_display_path(root));
    }

    let mut visited_dirs = HashSet::new();
    visited_dirs.insert(fs::canonicalize(root)?);
    let mut cur = normalize_display_path(root);

    for (idx, comp) in components.iter().enumerate() {
        let is_last = idx + 1 == components.len();
        let candidate = cur.join(comp);
        let symlink_meta = fs::symlink_metadata(&candidate)?;
        let next_path = if is_link_path(&candidate, &symlink_meta) {
            resolve_link_chain(&candidate, true)?
        } else {
            candidate
        };
        let target_meta = fs::metadata(&next_path)?;
        if target_meta.is_dir() {
            let canon = fs::canonicalize(&next_path)?;
            if !visited_dirs.insert(canon) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "循環リンクのため展開できません",
                ));
            }
        } else if !is_last {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "指定されたフォルダが見つかりません",
            ));
        }
        cur = next_path;
    }

    Ok(normalize_display_path(&cur))
}

/// 親ディレクトリまではリンク解決（ループ検出付き）し、末尾エントリ本体は非解決のまま返す。
pub(crate) fn resolve_workspace_entry_itself(
    root: &Path,
    rel_path: &str,
) -> io::Result<ResolvedEntryLocation> {
    let components = validate_relative_components(rel_path)?;
    if components.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "ルートフォルダ自体は操作できません",
        ));
    }

    let (parent_parts, last) = components.split_at(components.len() - 1);
    let parent_rel = parent_parts.join("/");
    let parent_real_dir = resolve_workspace_target(root, &parent_rel)?;
    if !fs::metadata(&parent_real_dir)?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "親フォルダが見つかりません",
        ));
    }
    let entry_path = normalize_display_path(&parent_real_dir.join(&last[0]));
    let (is_reparse, is_lnk) = match fs::symlink_metadata(&entry_path) {
        Ok(meta) => (
            is_reparse_link(&entry_path, &meta),
            is_lnk_file(&entry_path, &meta),
        ),
        Err(_) => (false, false),
    };
    Ok(ResolvedEntryLocation {
        parent_real_dir,
        entry_path,
        is_reparse_link: is_reparse,
        is_lnk,
    })
}

/// Tauri IPC 用: ワークスペースルートからの論理相対パスを最終実パス文字列へ解決する。
pub fn resolve_workspace_path_string(root: &Path, rel_path: &str) -> io::Result<String> {
    resolve_workspace_target(root, rel_path).map(|path| display_path_string(&path))
}

/// Tauri IPC 用: メタデータ取得のために親のリンクだけ解決したエントリ自身のパスを返す。
pub fn resolve_workspace_entry_path(root: &Path, rel_path: &str) -> io::Result<PathBuf> {
    resolve_workspace_entry_itself(root, rel_path).map(|loc| loc.entry_path)
}

/// 直接オープン（新規タブやD&D等）で .lnk が渡された場合にリンク先実パスへ解決する。
pub(crate) fn resolve_direct_open_path(path: &Path) -> io::Result<PathBuf> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(path.to_path_buf());
    };
    if is_lnk_file(path, &meta) {
        return resolve_link_chain(path, true);
    }
    Ok(path.to_path_buf())
}

#[cfg(all(test, windows))]
pub(crate) fn create_test_lnk(lnk_path: &Path, target_str: &str) -> io::Result<()> {
    win_lnk::create_test_lnk(lnk_path, target_str)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(prefix: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "wasabipad_link_test_{prefix}_{}_{unique}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn try_create_junction(link: &Path, target: &Path) -> bool {
        Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .status()
            .is_ok_and(|status| status.success())
    }

    // Feature: ワークスペース内リンクの解決と一覧表示
    // Scenario: フォルダ .lnk・ファイル .lnk・ネスト .lnk を実パスへ解決する
    // Given: ワークスペース外に日本語フォルダとファイルを作成し、ワークスペース内に .lnk を配置する
    // When: inspect_link_entry と resolve_workspace_target を実行する
    // Then: フォルダ系は is_dir=true、ファイル系は is_dir=false、is_link=true で実パスへ解決される
    #[test]
    fn scenario_resolve_folder_lnk_and_file_lnk() {
        let ws = TempDir::new("ws");
        let ext = TempDir::new("ext_日本語");
        let ext_sub = ext.path().join("資料");
        fs::create_dir_all(&ext_sub).unwrap();
        let ext_file = ext_sub.join("メモ.md");
        fs::write(&ext_file, "# hello").unwrap();

        let dir_lnk = ws.path().join("docs.lnk");
        create_test_lnk(&dir_lnk, &ext_sub.to_string_lossy()).unwrap();

        let file_lnk = ws.path().join("memo.lnk");
        create_test_lnk(&file_lnk, &ext_file.to_string_lossy()).unwrap();

        let nested_ext = TempDir::new("nested_ext");
        let nested_file = nested_ext.path().join("deep.txt");
        fs::write(&nested_file, "deep").unwrap();
        let nested_lnk = ext_sub.join("more.lnk");
        create_test_lnk(&nested_lnk, &nested_ext.path().to_string_lossy()).unwrap();

        let dir_info = inspect_link_entry(&dir_lnk, &fs::symlink_metadata(&dir_lnk).unwrap());
        assert!(dir_info.is_link);
        assert!(dir_info.is_dir);
        assert_eq!(
            fs::canonicalize(dir_info.link_target.as_deref().unwrap()).unwrap(),
            fs::canonicalize(&ext_sub).unwrap()
        );

        let file_info = inspect_link_entry(&file_lnk, &fs::symlink_metadata(&file_lnk).unwrap());
        assert!(file_info.is_link);
        assert!(!file_info.is_dir);
        assert_eq!(
            fs::canonicalize(file_info.link_target.as_deref().unwrap()).unwrap(),
            fs::canonicalize(&ext_file).unwrap()
        );

        let resolved_nested = resolve_workspace_target(ws.path(), "docs.lnk/メモ.md").unwrap();
        assert_eq!(
            fs::canonicalize(resolved_nested).unwrap(),
            fs::canonicalize(&ext_file).unwrap()
        );

        let resolved_double =
            resolve_workspace_target(ws.path(), "docs.lnk/more.lnk/deep.txt").unwrap();
        assert_eq!(
            fs::canonicalize(resolved_double).unwrap(),
            fs::canonicalize(&nested_file).unwrap()
        );

        let resolved_file_lnk = resolve_workspace_target(ws.path(), "memo.lnk").unwrap();
        assert_eq!(
            fs::canonicalize(resolved_file_lnk).unwrap(),
            fs::canonicalize(&ext_file).unwrap()
        );

        let junc = ws.path().join("junc_dir");
        if try_create_junction(&junc, &ext_sub) {
            let junc_info = inspect_link_entry(&junc, &fs::symlink_metadata(&junc).unwrap());
            assert!(junc_info.is_link);
            assert!(junc_info.is_dir);
            let resolved_junc = resolve_workspace_target(ws.path(), "junc_dir/メモ.md").unwrap();
            assert_eq!(
                fs::canonicalize(resolved_junc).unwrap(),
                fs::canonicalize(&ext_file).unwrap()
            );
        }
    }

    // Feature: 祖先ループ・循環リンクの検出
    // Scenario: 自己ループや祖先フォルダを指すリンクを展開しようとすると拒否される
    // Given: ルート自身を指す self.lnk と、サブフォルダから親を指す back.lnk を作成する
    // When: resolve_workspace_target で展開パスを解決する
    // Then: 循環リンクエラーで拒否される
    #[test]
    fn scenario_reject_ancestor_and_self_cycle_links() {
        let ws = TempDir::new("cycle");
        let sub = ws.path().join("sub");
        fs::create_dir_all(&sub).unwrap();

        let self_lnk = ws.path().join("self.lnk");
        create_test_lnk(&self_lnk, &ws.path().to_string_lossy()).unwrap();

        let back_lnk = sub.join("back.lnk");
        create_test_lnk(&back_lnk, &ws.path().to_string_lossy()).unwrap();

        let err1 = resolve_workspace_target(ws.path(), "self.lnk").unwrap_err();
        assert_eq!(err1.kind(), io::ErrorKind::InvalidInput);
        assert!(err1.to_string().contains("循環リンク"));

        let err2 = resolve_workspace_target(ws.path(), "sub/back.lnk").unwrap_err();
        assert_eq!(err2.kind(), io::ErrorKind::InvalidInput);
        assert!(err2.to_string().contains("循環リンク"));
    }

    // Feature: リンク本体とリンク配下の解決境界
    // Scenario: resolve_workspace_entry_itself はリンク本体を解決せず、リンク配下の親のみ解決する
    // Given: ワークスペース外のフォルダを指す docs.lnk がある
    // When: "docs.lnk" と "docs.lnk/a.txt" を resolve_workspace_entry_itself で解決する
    // Then: "docs.lnk" はワークスペース直下の .lnk 本体を指し、"docs.lnk/a.txt" はリンク先実フォルダ配下を指す
    #[test]
    fn scenario_entry_itself_distinguishes_link_and_descendant() {
        let ws = TempDir::new("boundary_ws");
        let ext = TempDir::new("boundary_ext");
        let dir_lnk = ws.path().join("docs.lnk");
        create_test_lnk(&dir_lnk, &ext.path().to_string_lossy()).unwrap();

        let link_loc = resolve_workspace_entry_itself(ws.path(), "docs.lnk").unwrap();
        assert!(link_loc.is_lnk);
        assert_eq!(
            fs::canonicalize(&link_loc.entry_path).unwrap(),
            fs::canonicalize(&dir_lnk).unwrap()
        );

        let child_loc = resolve_workspace_entry_itself(ws.path(), "docs.lnk/a.txt").unwrap();
        assert!(!child_loc.is_lnk);
        assert_eq!(
            fs::canonicalize(&child_loc.parent_real_dir).unwrap(),
            fs::canonicalize(ext.path()).unwrap()
        );
        assert_eq!(child_loc.entry_path.file_name().unwrap(), "a.txt");
    }

    // Feature: 壊れたリンクの扱い
    // Scenario: リンク先が存在しない .lnk は inspect_link_entry では失敗せず、解決時に NotFound を返す
    // Given: 存在しないフォルダを指す broken.lnk を作成する
    // When: inspect_link_entry と resolve_workspace_target を実行する
    // Then: inspect_link_entry は is_link=true を返し、resolve_workspace_target は NotFound エラーを返す
    #[test]
    fn scenario_broken_lnk_inspect_and_resolve() {
        let ws = TempDir::new("broken_ws");
        let missing = ws.path().join("missing_target_dir");
        let broken_lnk = ws.path().join("broken.lnk");
        create_test_lnk(&broken_lnk, &missing.to_string_lossy()).unwrap();

        let info = inspect_link_entry(&broken_lnk, &fs::symlink_metadata(&broken_lnk).unwrap());
        assert!(info.is_link);
        assert!(info.link_target.is_some());

        let err = resolve_workspace_target(ws.path(), "broken.lnk").unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
    }

    // Feature: 直接オープンとIPC用パス解決
    // Scenario: resolve_direct_open_path と resolve_workspace_path_string が .lnk の実パスを返す
    // Given: ワークスペース外のファイルを指す memo.lnk を作成する
    // When: resolve_direct_open_path と resolve_workspace_path_string を呼ぶ
    // Then: どちらもリンク先の実ファイルパスを返す
    #[test]
    fn scenario_direct_open_and_ipc_path_string() {
        let ws = TempDir::new("direct_ws");
        let ext = TempDir::new("direct_ext");
        let target = ext.path().join("doc.md");
        fs::write(&target, "hi").unwrap();
        let file_lnk = ws.path().join("memo.lnk");
        create_test_lnk(&file_lnk, &target.to_string_lossy()).unwrap();

        let direct = resolve_direct_open_path(&file_lnk).unwrap();
        assert_eq!(
            fs::canonicalize(direct).unwrap(),
            fs::canonicalize(&target).unwrap()
        );

        let ipc_path = resolve_workspace_path_string(ws.path(), "memo.lnk").unwrap();
        assert_eq!(
            fs::canonicalize(ipc_path).unwrap(),
            fs::canonicalize(&target).unwrap()
        );
    }

    // Feature: UNC パス検出
    // Scenario: バックスラッシュ・フォワードスラッシュ双方の UNC パスを検出する
    // Given: `\\server\share`, `//server/share`, `\\?\UNC\server\share`, 通常パス `C:\work\a.txt`
    // When: is_unc_path で判定する
    // Then: UNC 形式はいずれも true、通常パスは false を返す
    #[test]
    fn is_unc_path_detects_forward_and_backslash_unc() {
        assert!(is_unc_path(Path::new(r"\\server\share\file.txt")));
        assert!(is_unc_path(Path::new("//server/share/file.txt")));
        assert!(is_unc_path(Path::new(r"\\?\UNC\server\share\file.txt")));
        assert!(!is_unc_path(Path::new(r"C:\work\file.txt")));
        assert!(!is_unc_path(Path::new(r"\\?\C:\work\file.txt")));
    }
}
