use super::*;

impl Doc {
    pub fn read_archive_asset(&mut self, archive: &Path, entry: &str) -> io::Result<Vec<u8>> {
        self.read_archive_asset_with_cache(archive, entry, None)
    }

    pub fn prepare_archive_asset_read(
        &mut self,
        archive: &Path,
        entry: &str,
    ) -> io::Result<ArchiveAssetReadPlan> {
        let open_as = self.open_as_for_path(archive);
        self.archives.prepare_binary_read(
            &self.source.target,
            archive,
            entry,
            open_as,
            self.entry_open_as,
            crate::ziptext::MAX_ENTRY,
            "画像サイズが大きすぎます",
            false,
        )
    }

    pub fn prepare_archive_office_read(
        &mut self,
        archive: &Path,
        entry: &str,
    ) -> io::Result<ArchiveAssetReadPlan> {
        let open_as = self.open_as_for_path(archive);
        let allow_fallback = self.archives.supports_legacy_zip_fallback(archive, open_as);
        self.archives.prepare_binary_read(
            &self.source.target,
            archive,
            entry,
            open_as,
            self.entry_open_as,
            crate::office_preview::MAX_OFFICE_FILE_BYTES as usize,
            "Office文書のサイズ上限を超えています",
            allow_fallback,
        )
    }

    pub fn prepare_archive_binary_preview_read(
        &mut self,
        archive: &Path,
        entry: &str,
    ) -> io::Result<ArchiveAssetReadPlan> {
        let open_as = self.open_as_for_path(archive);
        let allow_fallback = self.archives.supports_legacy_zip_fallback(archive, open_as);
        self.archives.prepare_binary_read(
            &self.source.target,
            archive,
            entry,
            open_as,
            self.entry_open_as,
            crate::binary_preview::MAX_BINARY_ARCHIVE_BYTES,
            "バイナリプレビューのサイズ上限を超えています",
            allow_fallback,
        )
    }

    pub fn read_archive_asset_with_cache(
        &mut self,
        archive: &Path,
        entry: &str,
        cache: Option<&PreviewCache>,
    ) -> io::Result<Vec<u8>> {
        self.prepare_archive_asset_read(archive, entry)?
            .read_with_cache(cache)
    }

    pub fn prepare_file_asset_read(
        &self,
        path: &Path,
    ) -> io::Result<document_assets::FileAssetReadPlan> {
        document_assets::prepare_file_asset_read(&self.source.target, self.open_as, path)
    }

    pub fn read_file_asset(&self, path: &Path) -> io::Result<Vec<u8>> {
        self.read_file_asset_with_cache(path, None)
    }

    pub fn read_file_asset_with_cache(
        &self,
        path: &Path,
        cache: Option<&PreviewCache>,
    ) -> io::Result<Vec<u8>> {
        self.prepare_file_asset_read(path)?.read_with_cache(cache)
    }

    pub fn check_diagram_source(&self, path: &Path, archive_entry: Option<&str>) -> io::Result<()> {
        document_assets::check_diagram_source(
            self.display_path(),
            self.viewer_source(),
            path,
            archive_entry,
        )
    }

    pub fn read_diagram_asset(&self, requested: &Path) -> io::Result<Vec<u8>> {
        document_assets::read_diagram_asset(self.source.path(), &self.buf, requested)
    }

    pub fn save_diagram_image(
        &mut self,
        bytes: &[u8],
        mime_type: &str,
        shared: bool,
    ) -> io::Result<String> {
        let view_only = self.is_view_only();
        self.diagram_assets.save_diagram_image(
            view_only,
            AssetStorage {
                target: &mut self.source.target,
                open_as: self.open_as,
                archives: &mut self.archives,
            },
            bytes,
            mime_type,
            shared,
        )
    }

    pub fn finish_diagram_assets(&mut self) -> io::Result<()> {
        self.diagram_assets.clear_pending();
        self.cleanup_unused_images()
    }

    pub fn apply_diagram_edit(
        &mut self,
        start: PosC,
        end: PosC,
        caret_before: PosC,
        text: &str,
        expected: &str,
        expected_line: &str,
    ) -> io::Result<EditResult> {
        if start.line >= self.buf.line_count()
            || end.line >= self.buf.line_count()
            || start.line > end.line
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "図の挿入位置が変更されました",
            ));
        }
        let byte_start = self.to_byte(start);
        let byte_end = self.to_byte(end);
        if byte_start > byte_end
            || self.buf.line(start.line).as_ref() != expected_line
            || self.buf.range_text(byte_start, byte_end) != expected
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "編集対象の本文が変更されました",
            ));
        }
        self.edit(start, end, caret_before, text, false)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "閲覧専用の文書は編集できません",
                )
            })
    }

    // メモごとに画像を分けないと、同じフォルダ内のメモ同士で画像の持ち主が分からなくなる。
    pub fn save_pasted_image(&mut self, bytes: &[u8], mime_type: &str) -> io::Result<String> {
        let view_only = self.is_view_only();
        document_assets::save_pasted_image(
            view_only,
            AssetStorage {
                target: &mut self.source.target,
                open_as: self.open_as,
                archives: &mut self.archives,
            },
            bytes,
            mime_type,
        )
    }

    // 本文から参照が消えた画像を削除する。
    pub fn cleanup_unused_images(&mut self) -> io::Result<()> {
        let view_only = self.is_view_only();
        let undo_refs = self.undo.image_references();
        let replace_refs = self.replace_progress.as_ref().map(|p| &p.image_references);
        self.diagram_assets.cleanup_unused_images(
            view_only,
            &self.buf,
            undo_refs,
            replace_refs,
            AssetStorage {
                target: &mut self.source.target,
                open_as: self.open_as,
                archives: &mut self.archives,
            },
        )
    }
}
