use crate::archive_port::ArchivePort;
use crate::document_source::{
    classification_path, detect_image_open_as_bytes, is_binary_image_path,
    is_binary_image_with_extension, is_office_with_extension, is_pdf_classified_path,
    DocumentSource, Target,
};
use crate::document_types::OpenAs;
use crate::fileio::{self, Encoding, Eol};
use crate::preview_cache::{self, PreviewCache};
use crate::primitives::valid_archive_entry_path;
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use zeroize::Zeroizing;

pub(crate) type DecodedArchiveEntry = (String, Option<(Encoding, Eol)>, bool, Option<OpenAs>);

pub(crate) enum ArchiveCommandOutcome {
    Reopened,
    ReopenFailed(io::Error),
}

struct CachedArchiveAsset {
    archive: PathBuf,
    entry: String,
    bytes: Zeroizing<Vec<u8>>,
}

fn archive_password_key(path: &Path) -> PathBuf {
    let resolved = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let normalized = crate::link::normalize_display_path(&resolved);
    #[cfg(windows)]
    {
        PathBuf::from(
            normalized
                .to_string_lossy()
                .replace('/', "\\")
                .to_ascii_lowercase(),
        )
    }
    #[cfg(not(windows))]
    {
        normalized
    }
}

pub(crate) fn is_7z_classified_path(path: &Path, open_as: Option<OpenAs>) -> bool {
    crate::sevenz::is_7z_path(&classification_path(path, open_as))
}

pub(crate) fn is_confidential_archive(password: &str) -> bool {
    !password.is_empty()
}

pub(crate) fn read_archive_file_with_limit(path: &Path, max_bytes: u64) -> io::Result<Vec<u8>> {
    let file = std::fs::File::open(path)?;
    fileio::read_locked_limit(
        &file,
        max_bytes,
        "256MBを超えるアーカイブは直接展開できません",
    )
}

pub(crate) fn annotate_sevenz_error_for(
    archive_port: &Arc<dyn ArchivePort>,
    password: &str,
    error: io::Error,
) -> io::Error {
    if error.kind() == io::ErrorKind::PermissionDenied && archive_port.is_password_error(&error) {
        let state = if password.is_empty() {
            "required"
        } else {
            "wrong"
        };
        return io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{}:{state}", crate::archive_port::PASSWORD_ERROR_MARKER),
        );
    }
    error
}

// アーカイブの検証・現在選択済み資産の取り出しだけをDocStateのロック中に行い、
// 実際の7z展開はこの計画をロック外で実行できるようにする。
pub struct ArchiveAssetReadPlan {
    archive: PathBuf,
    entry: String,
    password: Zeroizing<String>,
    archive_port: Arc<dyn ArchivePort>,
    asset_is_pdf: bool,
    prepared_bytes: Option<Zeroizing<Vec<u8>>>,
    max_bytes: usize,
    size_error_label: &'static str,
    allow_legacy_zip_fallback: bool,
}

impl ArchiveAssetReadPlan {
    pub fn execute(self) -> io::Result<Vec<u8>> {
        self.read_with_cache(None)
    }

    pub fn read_with_cache(self, cache: Option<&PreviewCache>) -> io::Result<Vec<u8>> {
        let cache_allowed =
            cache.is_some() && !self.asset_is_pdf && !is_confidential_archive(&self.password);
        let cache_key =
            cache_allowed.then(|| preview_cache::archive_key(&self.archive, &self.entry));
        let fingerprint = cache_allowed
            .then(|| preview_cache::fingerprint(&self.archive))
            .flatten();
        if let Some(mut bytes) = self.prepared_bytes {
            if bytes.len() > self.max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    self.size_error_label,
                ));
            }
            preview_cache::save_cached(cache, cache_key.as_deref(), fingerprint.as_deref(), &bytes);
            return Ok(std::mem::take(&mut *bytes));
        }
        if let Some(bytes) =
            preview_cache::load_cached(cache, cache_key.as_deref(), fingerprint.as_deref())
        {
            return Ok(bytes);
        }
        let bytes = match self
            .archive_port
            .extract(&self.archive, &self.entry, &self.password)
        {
            Ok(bytes) => bytes,
            Err(error)
                if self.allow_legacy_zip_fallback
                    && !self.archive_port.is_password_error(&error) =>
            {
                let raw = read_archive_file_with_limit(&self.archive, fileio::MAX_ARCHIVE_BYTES)?;
                crate::ziptext::read_raw_entry_with_limit(&raw, &self.entry, self.max_bytes)
                    .map_err(|zip_err| match zip_err {
                        crate::ziptext::ZipExtractError::TooLarge { .. } => {
                            io::Error::new(io::ErrorKind::InvalidData, self.size_error_label)
                        }
                        _ => error,
                    })?
            }
            Err(error) => {
                return Err(annotate_sevenz_error_for(
                    &self.archive_port,
                    &self.password,
                    error,
                ));
            }
        };
        if bytes.len() > self.max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                self.size_error_label,
            ));
        }
        preview_cache::save_cached(cache, cache_key.as_deref(), fingerprint.as_deref(), &bytes);
        Ok(bytes)
    }
}

// アーカイブのパス検証・パスワード取得だけを DocState のロック中に行い、
// 実際のアーカイブ一覧取得 (7z / zip 読み込み) をロック外で実行できるようにする。
pub struct ArchiveListPlan {
    kind: ArchiveListKind,
}

enum ArchiveListKind {
    Port {
        archive: PathBuf,
        password: Zeroizing<String>,
        port: Arc<dyn ArchivePort>,
    },
    ClonedFile(std::fs::File),
    DirectFile(PathBuf),
}

impl ArchiveListPlan {
    pub fn read(self) -> io::Result<Vec<String>> {
        match self.kind {
            ArchiveListKind::Port {
                archive,
                password,
                port,
            } => port
                .list(&archive, &password)
                .map_err(|error| annotate_sevenz_error_for(&port, &password, error)),
            ArchiveListKind::ClonedFile(file) => {
                let bytes = fileio::read_locked_limit(
                    &file,
                    fileio::MAX_ARCHIVE_BYTES,
                    "256MBを超えるアーカイブは直接展開できません",
                )?;
                crate::archive::list(&bytes).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "アーカイブを読み取れません")
                })
            }
            ArchiveListKind::DirectFile(archive_path) => {
                let file = std::fs::File::open(archive_path)?;
                let bytes = fileio::read_locked_limit(
                    &file,
                    fileio::MAX_ARCHIVE_BYTES,
                    "256MBを超えるアーカイブは直接展開できません",
                )?;
                crate::archive::list(&bytes).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "アーカイブを読み取れません")
                })
            }
        }
    }
}

pub(crate) struct ArchiveSession {
    // 選択時に展開した画像をプレビューへ所有権移譲し、二重展開とテキスト化を避ける。
    asset: Option<CachedArchiveAsset>,
    // 7z/zip のパスワードをアーカイブ絶対パス単位でメモリ保持する (ディスクへは残さず Drop 時にゼロ化)。
    // 同じフォルダ内の複数の 7z を行き来しても都度入力し直さずに済む。
    // Windows の大小文字・区切り文字・\\?\ プレフィックス差異を吸収するため正規化キーで管理する。
    passwords: HashMap<PathBuf, (PathBuf, Zeroizing<String>)>,
    port: Arc<dyn ArchivePort>,
}

impl ArchiveSession {
    pub(crate) fn new(port: Arc<dyn ArchivePort>) -> Self {
        Self {
            asset: None,
            passwords: HashMap::new(),
            port,
        }
    }

    pub(crate) fn clone_for_selection(&self) -> Self {
        Self {
            asset: None,
            passwords: self.passwords.clone(),
            port: Arc::clone(&self.port),
        }
    }

    pub(crate) fn port(&self) -> &Arc<dyn ArchivePort> {
        &self.port
    }

    pub(crate) fn clear_cached_asset(&mut self) {
        self.asset = None;
    }

    pub(crate) fn clear_cached_asset_for(&mut self, archive: &Path) {
        if self.asset.as_ref().is_some_and(|asset| {
            crate::document_source::equivalent_existing_path(&asset.archive, archive)
        }) {
            self.asset = None;
        }
    }

    pub(crate) fn cached_asset_len(&self) -> Option<u64> {
        self.asset.as_ref().map(|asset| asset.bytes.len() as u64)
    }

    pub(crate) fn supports_path(&self, path: &Path, open_as: Option<OpenAs>) -> bool {
        self.port.supports_path(&classification_path(path, open_as))
    }

    pub(crate) fn supports_legacy_zip_fallback(
        &self,
        path: &Path,
        open_as: Option<OpenAs>,
    ) -> bool {
        self.port
            .supports_legacy_zip_fallback(&classification_path(path, open_as))
    }

    pub(crate) fn password(&self, archive: &Path) -> &str {
        self.passwords
            .get(&archive_password_key(archive))
            .map(|(_, value)| value.as_str())
            .unwrap_or("")
    }

    pub(crate) fn has_password(&self, archive: &Path) -> bool {
        self.passwords.contains_key(&archive_password_key(archive))
    }

    pub(crate) fn password_paths(&self) -> Vec<PathBuf> {
        self.passwords
            .values()
            .map(|(path, _)| path.clone())
            .collect()
    }

    pub(crate) fn clear_password(&mut self, archive: &Path) -> bool {
        self.passwords
            .remove(&archive_password_key(archive))
            .is_some()
    }

    pub(crate) fn clear_all_passwords(&mut self) -> Vec<PathBuf> {
        self.passwords.drain().map(|(_, (path, _))| path).collect()
    }

    pub(crate) fn set_password(&mut self, path: PathBuf, password: &str) {
        let key = archive_password_key(&path);
        if password.is_empty() {
            self.passwords.remove(&key);
        } else {
            self.passwords
                .insert(key, (path, Zeroizing::new(password.to_string())));
        }
    }

    pub(crate) fn take_passwords_from(&mut self, previous: &mut Self) {
        self.passwords = std::mem::take(&mut previous.passwords);
    }

    pub(crate) fn annotate_error(&self, archive: &Path, error: io::Error) -> io::Error {
        annotate_sevenz_error_for(&self.port, self.password(archive), error)
    }

    // 誤ったパスワードで失敗した場合はメモリ上に残さず即時削除 (Zeroizing によりゼロ化) する。
    pub(crate) fn annotate_and_prune_error(
        &mut self,
        archive: &Path,
        error: io::Error,
    ) -> io::Error {
        let annotated = self.annotate_error(archive, error);
        if annotated.kind() == io::ErrorKind::PermissionDenied
            && annotated.to_string().contains(&format!(
                "{}:wrong",
                crate::archive_port::PASSWORD_ERROR_MARKER
            ))
        {
            self.passwords.remove(&archive_password_key(archive));
        }
        annotated
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn prepare_binary_read(
        &mut self,
        target: &Target,
        archive: &Path,
        entry: &str,
        archive_open_as: Option<OpenAs>,
        entry_open_as: Option<OpenAs>,
        max_bytes: usize,
        size_error_label: &'static str,
        allow_legacy_zip_fallback: bool,
    ) -> io::Result<ArchiveAssetReadPlan> {
        let Target::Archive { path, .. } = target else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "アーカイブを開いていません",
            ));
        };
        if path != archive || !self.supports_path(archive, archive_open_as) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "表示中のアーカイブと一致しません",
            ));
        }
        if !valid_archive_entry_path(entry) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "アーカイブ内パスが不正です",
            ));
        }
        let prepared_bytes = if let Some(asset) = self.asset.take() {
            if asset.archive == archive && asset.entry == entry {
                Some(asset.bytes)
            } else {
                self.asset = Some(asset);
                None
            }
        } else {
            None
        };
        Ok(ArchiveAssetReadPlan {
            archive: archive.to_path_buf(),
            entry: entry.to_string(),
            password: Zeroizing::new(self.password(archive).to_string()),
            archive_port: Arc::clone(&self.port),
            asset_is_pdf: is_pdf_classified_path(Path::new(entry), entry_open_as),
            prepared_bytes,
            max_bytes,
            size_error_label,
            allow_legacy_zip_fallback,
        })
    }

    // 7z/zip の1エントリを展開してテキスト化する。編集して書き戻せる (=テキストとして
    // 復元可能な) 場合のみ検出した enc/eol を返す。画像はテキスト化せずプレビューへ渡す。
    pub(crate) fn decode_entry_with_open_as(
        &mut self,
        archive: &Path,
        entry: &str,
        archive_open_as: Option<OpenAs>,
        entry_open_as: Option<OpenAs>,
        cache: Option<&PreviewCache>,
    ) -> io::Result<DecodedArchiveEntry> {
        let cache_allowed = cache.is_some() && !is_confidential_archive(self.password(archive));
        let cache_key = cache_allowed.then(|| preview_cache::archive_key(archive, entry));
        let fingerprint = cache_allowed
            .then(|| preview_cache::fingerprint(archive))
            .flatten();
        let known_image = match entry_open_as {
            Some(OpenAs::ImageAuto) | None => is_binary_image_path(Path::new(entry)),
            Some(_) => is_binary_image_with_extension(
                Path::new(entry),
                entry_open_as.and_then(OpenAs::extension),
            ),
        };
        let known_office =
            is_office_with_extension(Path::new(entry), entry_open_as.and_then(OpenAs::extension));
        if known_image || known_office {
            if let Some(bytes) =
                preview_cache::load_cached(cache, cache_key.as_deref(), fingerprint.as_deref())
            {
                let entry_open_as = match entry_open_as {
                    Some(OpenAs::ImageAuto) => Some(detect_image_open_as_bytes(&bytes)?),
                    other => other,
                };
                self.asset = Some(CachedArchiveAsset {
                    archive: archive.to_path_buf(),
                    entry: entry.to_string(),
                    bytes: Zeroizing::new(bytes),
                });
                return Ok((String::new(), None, true, entry_open_as));
            }
        }
        let bytes = match self.port.extract(archive, entry, self.password(archive)) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::FileTooLarge => {
                return Ok((
                    format!(
                        "(サイズ超過のためスキップ: {}超)",
                        crate::protocol::format_byte_size(crate::ziptext::MAX_ENTRY as u64)
                    ),
                    None,
                    false,
                    entry_open_as,
                ));
            }
            Err(error)
                if self.supports_legacy_zip_fallback(archive, archive_open_as)
                    && !self.port.is_password_error(&error) =>
            {
                // テスト用の最小 ZIP や一部の古い ZIP は CRC 情報が厳密でないことがある。
                // 7z で読めない場合だけ既存の軽量パーサへ戻し、通常の ZIP 互換性を保つ。
                let raw = read_archive_file_with_limit(archive, fileio::MAX_ARCHIVE_BYTES)?;
                if known_office {
                    let bytes = crate::ziptext::read_raw_entry_with_limit(
                        &raw,
                        entry,
                        crate::office_preview::MAX_OFFICE_FILE_BYTES as usize,
                    )
                    .map_err(|_| error)?;
                    preview_cache::save_cached(
                        cache,
                        cache_key.as_deref(),
                        fingerprint.as_deref(),
                        &bytes,
                    );
                    self.asset = Some(CachedArchiveAsset {
                        archive: archive.to_path_buf(),
                        entry: entry.to_string(),
                        bytes: Zeroizing::new(bytes),
                    });
                    return Ok((String::new(), None, true, entry_open_as));
                }
                let decoded = crate::archive::decode_one_entry(&raw, entry).ok_or(error)?;
                let text = decoded.text;
                let is_binary = decoded.is_binary;
                let editable = !is_binary
                    && !text.starts_with("(暗号化エントリ)")
                    && !text.starts_with("(未対応の圧縮方式:")
                    && !text.starts_with("(サイズ超過のためスキップ:");
                return Ok((
                    text.clone(),
                    editable.then_some((Encoding::Utf8 { bom: false }, fileio::detect_eol(&text))),
                    is_binary,
                    entry_open_as,
                ));
            }
            Err(error) => return Err(self.annotate_and_prune_error(archive, error)),
        };
        let entry_open_as = match entry_open_as {
            Some(OpenAs::ImageAuto) => Some(detect_image_open_as_bytes(&bytes)?),
            other => other,
        };
        let image_path = if entry_open_as.is_some() {
            is_binary_image_with_extension(
                Path::new(entry),
                entry_open_as.and_then(OpenAs::extension),
            )
        } else {
            is_binary_image_path(Path::new(entry))
        };
        if image_path || known_office {
            preview_cache::save_cached(cache, cache_key.as_deref(), fingerprint.as_deref(), &bytes);
            self.asset = Some(CachedArchiveAsset {
                archive: archive.to_path_buf(),
                entry: entry.to_string(),
                bytes: Zeroizing::new(bytes),
            });
            return Ok((String::new(), None, true, entry_open_as));
        }
        let is_binary = fileio::is_binary_bytes(&bytes);
        if is_binary {
            let sanitized = fileio::sanitize_binary_text(fileio::decode(&bytes).0);
            let is_pdf = Path::new(entry)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
            if !is_pdf && bytes.len() <= crate::binary_preview::MAX_BINARY_ARCHIVE_BYTES {
                self.asset = Some(CachedArchiveAsset {
                    archive: archive.to_path_buf(),
                    entry: entry.to_string(),
                    bytes: Zeroizing::new(bytes),
                });
            }
            return Ok((sanitized, None, true, entry_open_as));
        }
        let (text, enc) = fileio::decode(&bytes);
        let eol = fileio::detect_eol(&text);
        Ok((text, Some((enc, eol)), false, entry_open_as))
    }

    pub(crate) fn prepare_list_for_target(
        &self,
        source: &DocumentSource,
        open_as: Option<OpenAs>,
        rel_path: &str,
        resolved_rel: Option<PathBuf>,
    ) -> io::Result<Option<ArchiveListPlan>> {
        let open_as_for = |path: &Path| {
            (source.display_path() == Some(path))
                .then_some(open_as)
                .flatten()
        };
        let archive_abs = if rel_path.is_empty() {
            match &source.target {
                Target::Archive { path, .. } if self.supports_path(path, open_as_for(path)) => {
                    Some(path.clone())
                }
                _ => None,
            }
        } else {
            resolved_rel
                .clone()
                .filter(|p| self.supports_path(p, open_as_for(p)))
        };
        if let Some(archive) = archive_abs {
            return Ok(Some(ArchiveListPlan {
                kind: ArchiveListKind::Port {
                    password: Zeroizing::new(self.password(&archive).to_string()),
                    archive,
                    port: Arc::clone(&self.port),
                },
            }));
        }
        if rel_path.is_empty() {
            let Target::Archive { source_file, .. } = &source.target else {
                return Ok(None);
            };
            let Some(source_file) = source_file else {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "アーカイブを読み込めません。再度開いてください",
                ));
            };
            return Ok(Some(ArchiveListPlan {
                kind: ArchiveListKind::ClonedFile(source_file.try_clone()?),
            }));
        }
        let Some(archive_path) = resolved_rel else {
            return Ok(None);
        };
        Ok(Some(ArchiveListPlan {
            kind: ArchiveListKind::DirectFile(archive_path),
        }))
    }

    pub(crate) fn list_entries_pruning(&mut self, archive: &Path) -> io::Result<Vec<String>> {
        let port = Arc::clone(&self.port);
        let password = Zeroizing::new(self.password(archive).to_string());
        port.list(archive, &password)
            .map_err(|error| self.annotate_and_prune_error(archive, error))
    }

    pub(crate) fn run_command(
        &mut self,
        target: &mut Target,
        archive: &Path,
        operation: impl FnOnce(&dyn ArchivePort, &str) -> io::Result<()>,
    ) -> io::Result<ArchiveCommandOutcome> {
        let taken = std::mem::replace(target, Target::None);
        let (path, source_file, entries, editable_entry) = match taken {
            Target::Archive {
                path,
                source_file,
                entries,
                editable_entry,
            } => (path, source_file, entries, editable_entry),
            other => {
                *target = other;
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "アーカイブ更新対象がありません",
                ));
            }
        };
        if path != archive {
            *target = Target::Archive {
                path,
                source_file,
                entries,
                editable_entry,
            };
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "更新対象のアーカイブが変わっています",
            ));
        }
        drop(source_file);
        let port = Arc::clone(&self.port);
        let password = Zeroizing::new(self.password(archive).to_string());
        let command_result = operation(port.as_ref(), &password)
            .map_err(|error| self.annotate_and_prune_error(archive, error));
        let reopened = fileio::open_exclusive(&path);
        match reopened {
            Ok(source_file) => {
                *target = Target::Archive {
                    path,
                    source_file: Some(source_file),
                    entries,
                    editable_entry,
                };
                command_result.map(|()| ArchiveCommandOutcome::Reopened)
            }
            Err(reopen_error) => {
                *target = Target::Archive {
                    path,
                    source_file: None,
                    entries,
                    editable_entry,
                };
                match command_result {
                    Ok(()) => Ok(ArchiveCommandOutcome::ReopenFailed(reopen_error)),
                    Err(error) => Err(error),
                }
            }
        }
    }

    pub(crate) fn update_entry(
        &mut self,
        target: &mut Target,
        archive: &Path,
        entry: &str,
        bytes: &[u8],
        archive_open_as: Option<OpenAs>,
    ) -> io::Result<ArchiveCommandOutcome> {
        let is_7z = is_7z_classified_path(archive, archive_open_as);
        let password_snapshot = Zeroizing::new(self.password(archive).to_string());
        let header_encrypted =
            self.port
                .preserves_header_encryption(archive, &password_snapshot, is_7z)?;
        self.run_command(target, archive, |port, password| {
            port.update_bytes(archive, entry, bytes, password, header_encrypted)
        })
    }

    pub(crate) fn delete_entries(
        &mut self,
        target: &mut Target,
        archive: &Path,
        entries: &[String],
    ) -> io::Result<ArchiveCommandOutcome> {
        self.run_command(target, archive, |port, password| {
            port.delete(archive, entries, password)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive_port::{ArchivePort, PASSWORD_ERROR_MARKER};

    struct StubArchivePort;
    impl ArchivePort for StubArchivePort {
        fn supports_path(&self, _path: &Path) -> bool {
            true
        }
        fn supports_legacy_zip_fallback(&self, _path: &Path) -> bool {
            false
        }
        fn list(&self, _archive: &Path, _password: &str) -> io::Result<Vec<String>> {
            Ok(vec![])
        }
        fn extract(&self, _archive: &Path, _entry: &str, _password: &str) -> io::Result<Vec<u8>> {
            Ok(vec![])
        }
        fn update_bytes(
            &self,
            _archive: &Path,
            _entry: &str,
            _bytes: &[u8],
            _password: &str,
            _encrypt_headers: bool,
        ) -> io::Result<()> {
            Ok(())
        }
        fn delete(&self, _archive: &Path, _entries: &[String], _password: &str) -> io::Result<()> {
            Ok(())
        }
        fn is_password_error(&self, error: &io::Error) -> bool {
            error.kind() == io::ErrorKind::PermissionDenied
        }
        fn cleanup_stale_workspaces(&self, _parent: &Path) -> io::Result<()> {
            Ok(())
        }
        fn preserves_header_encryption(
            &self,
            _archive: &Path,
            _password: &str,
            _is_7z: bool,
        ) -> io::Result<bool> {
            Ok(false)
        }
    }

    // Feature: ArchiveSession のパスワード保持と誤パスワード即時破棄
    // Scenario: 複数アーカイブのパスワードのうち誤認識したものだけを破棄する
    // Given: a.7z と b.7z のパスワードを保持する ArchiveSession
    // When: a.7z に対する権限エラーを annotate_and_prune_error で処理する
    // Then: 7z-password:wrong マーカーが付与され a.7z のパスワードだけ削除され b.7z は維持される
    #[test]
    fn prunes_only_wrong_password_on_permission_denied() {
        let mut session = ArchiveSession::new(Arc::new(StubArchivePort));
        let a = PathBuf::from("a.7z");
        let b = PathBuf::from("b.7z");
        session.set_password(a.clone(), "secret-a");
        session.set_password(b.clone(), "secret-b");

        let err = session.annotate_and_prune_error(
            &a,
            io::Error::new(io::ErrorKind::PermissionDenied, "wrong password"),
        );

        assert!(err
            .to_string()
            .contains(&format!("{PASSWORD_ERROR_MARKER}:wrong")));
        assert_eq!(session.password(&a), "");
        assert_eq!(session.password(&b), "secret-b");
    }

    // Feature: ArchiveAssetReadPlan のサイズ上限検証
    // Scenario: 事前展開済みバイト列が上限を超過している場合は InvalidData で拒否する
    // Given: max_bytes=4 に対して 8 バイトの prepared_bytes を持つ ArchiveAssetReadPlan
    // When: read_with_cache(None) を実行する
    // Then: InvalidData エラーを返す
    #[test]
    fn rejects_prepared_bytes_exceeding_max_bytes() {
        let plan = ArchiveAssetReadPlan {
            archive: PathBuf::from("a.7z"),
            entry: "pic.png".to_string(),
            password: Zeroizing::new(String::new()),
            archive_port: Arc::new(StubArchivePort),
            asset_is_pdf: false,
            prepared_bytes: Some(Zeroizing::new(vec![0u8; 8])),
            max_bytes: 4,
            size_error_label: "too large",
            allow_legacy_zip_fallback: false,
        };
        let err = plan.read_with_cache(None).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    // Feature: 機密アーカイブのパスワード・展開キャッシュ破棄
    // Scenario: 指定アーカイブのみ、または全件のパスワードと展開キャッシュを破棄する
    // Given: 2件の機密アーカイブのパスワードと1件目の展開キャッシュが保持されている
    // When: 1件目を clear_password + clear_cached_asset_for し、続いて clear_all_passwords する
    // Then: 1件目のパスワードとキャッシュだけが消え、全件破棄で残りも空になる
    #[test]
    fn clears_confidential_passwords_and_cached_assets_selectively_and_all() {
        let mut session = ArchiveSession::new(Arc::new(StubArchivePort));
        let a = PathBuf::from("secret-a.7z");
        let b = PathBuf::from("secret-b.7z");
        session.set_password(a.clone(), "pass-a");
        session.set_password(b.clone(), "pass-b");
        session.asset = Some(CachedArchiveAsset {
            archive: a.clone(),
            entry: "pic.png".to_string(),
            bytes: Zeroizing::new(vec![1, 2, 3]),
        });

        assert!(session.has_password(&a));
        assert_eq!(session.password_paths().len(), 2);

        assert!(session.clear_password(&a));
        session.clear_cached_asset_for(&a);
        assert!(!session.has_password(&a));
        assert!(session.has_password(&b));
        assert!(session.cached_asset_len().is_none());

        let remaining = session.clear_all_passwords();
        assert_eq!(remaining, vec![b]);
        assert!(session.password_paths().is_empty());
    }

    // Feature: Windows パス表記揺れを吸収した機密アーカイブパスワード管理
    // Scenario: 大小文字・区切り文字・\\?\ プレフィックス違いの同一パスでパスワード取得・誤パスワード破棄・選択破棄が一貫動作する
    // Given: C:\Work\Secret.7z でパスワードを登録した ArchiveSession
    // When: c:/work/secret.7z や \\?\C:\WORK\SECRET.7Z で password / has_password / annotate_and_prune_error / clear_password を呼ぶ
    // Then: 表記揺れがあっても同一アーカイブとして取得・破棄できる
    #[cfg(windows)]
    #[test]
    fn normalizes_windows_path_variants_for_archive_passwords() {
        let mut session = ArchiveSession::new(Arc::new(StubArchivePort));
        let original = PathBuf::from(r"C:\Work\Secret.7z");
        let slash_lower = Path::new("c:/work/secret.7z");
        let verbatim_upper = Path::new(r"\\?\C:\WORK\SECRET.7Z");

        session.set_password(original.clone(), "top-secret");
        assert!(session.has_password(slash_lower));
        assert!(session.has_password(verbatim_upper));
        assert_eq!(session.password(slash_lower), "top-secret");
        assert_eq!(session.password(verbatim_upper), "top-secret");

        let wrong_err = io::Error::new(io::ErrorKind::PermissionDenied, "Wrong password");
        let annotated = session.annotate_and_prune_error(verbatim_upper, wrong_err);
        assert!(annotated.to_string().contains(":wrong"));
        assert!(!session.has_password(&original));

        session.set_password(original.clone(), "pass-2");
        assert!(session.clear_password(slash_lower));
        assert!(!session.has_password(&original));
    }
}
