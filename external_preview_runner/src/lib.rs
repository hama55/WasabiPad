use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, DirBuilder, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub mod os_util;
mod process;
mod registry;
mod storage;
mod types;

pub use process::*;
pub use registry::*;
pub use storage::*;
pub use types::*;

#[cfg(test)]
mod template_tests {
    use super::replace_template;
    use std::path::Path;

    // Feature: 外部プレビュー引数の単一パス置換
    // Scenario: 入力ファイル名に `{output}` を含むパスを置換する
    // Given: `{file}` に `{output}` リテラルを含む入力パスと日本語を含む引数テンプレート
    // When: replace_template で置換する
    // Then: 入力パス内の `{output}` は二重置換されず、マルチバイト文字も安全に保たれる
    #[test]
    fn replaces_placeholders_in_a_single_pass_without_double_expansion() {
        let input = Path::new(r"C:\work\{output}\曲.abc");
        let output = Path::new(r"C:\temp\job\index.html");
        let resolved = replace_template("入力={file} -> 出力={output}", input, output);
        assert_eq!(
            resolved,
            r"入力=C:\work\{output}\曲.abc -> 出力=C:\temp\job\index.html"
        );
    }

    // Feature: Windows システム実行ファイルの絶対パス解決
    // Scenario: SystemRoot 環境変数が有効な絶対パスならそれを使い、未設定や相対パスなら C:\Windows へフォールバックする
    // Given: 有効な SystemRoot、未設定、空文字、相対パス
    // When: resolve_system_root_executable を呼ぶ
    // Then: 常に絶対パス配下の実行ファイルパスを返す
    #[cfg(windows)]
    #[test]
    fn resolves_system_root_executables_safely() {
        use super::resolve_system_root_executable;
        use std::ffi::OsStr;
        use std::path::PathBuf;

        assert_eq!(
            resolve_system_root_executable(Some(OsStr::new(r"D:\Windows")), "explorer.exe"),
            PathBuf::from(r"D:\Windows\explorer.exe")
        );
        assert_eq!(
            resolve_system_root_executable(
                Some(OsStr::new(r"D:\Windows")),
                r"System32\taskkill.exe"
            ),
            PathBuf::from(r"D:\Windows\System32\taskkill.exe")
        );
        assert_eq!(
            resolve_system_root_executable(None, "explorer.exe"),
            PathBuf::from(r"C:\Windows\explorer.exe")
        );
        assert_eq!(
            resolve_system_root_executable(Some(OsStr::new("")), "explorer.exe"),
            PathBuf::from(r"C:\Windows\explorer.exe")
        );
        assert_eq!(
            resolve_system_root_executable(Some(OsStr::new("relative")), r"System32\taskkill.exe"),
            PathBuf::from(r"C:\Windows\System32\taskkill.exe")
        );
    }
}
