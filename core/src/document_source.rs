use crate::document_types::{Entry, OpenAs};
use crate::encoding::FileStamp;
use crate::protocol;
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

// 文書の所在・閲覧対象だけを担当する。本文・Undo・検索状態は所有しない。
pub(crate) enum Target {
    None,
    File {
        path: PathBuf,
        source_file: Option<File>,
        stamp: Option<FileStamp>,
    },
    Archive {
        path: PathBuf,
        source_file: Option<File>,
        entries: Option<Vec<Entry>>,
        editable_entry: Option<String>,
    },
}

impl Target {
    pub(crate) fn display_path(&self) -> Option<&Path> {
        match self {
            Target::File { path, .. } | Target::Archive { path, .. } => Some(path),
            Target::None => None,
        }
    }
}

pub(crate) struct DocumentSource {
    pub(crate) root: Option<PathBuf>,
    pub(crate) target: Target,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum SourceKind {
    Text,
    Archive,
}

impl DocumentSource {
    pub(crate) fn untitled() -> Self {
        Self {
            root: None,
            target: Target::None,
        }
    }

    pub(crate) fn file(path: PathBuf, source_file: Option<File>, stamp: Option<FileStamp>) -> Self {
        Self {
            root: None,
            target: Target::File {
                path,
                source_file,
                stamp,
            },
        }
    }

    pub(crate) fn path(&self) -> Option<&Path> {
        match &self.target {
            Target::File { path, .. } => Some(path),
            _ => None,
        }
    }

    pub(crate) fn folder_root(&self) -> Option<&Path> {
        self.root.as_deref()
    }

    pub(crate) fn entries(&self) -> Option<&[Entry]> {
        match &self.target {
            Target::Archive {
                entries: Some(entries),
                ..
            } => Some(entries),
            _ => None,
        }
    }

    pub(crate) fn is_view_only_with_extension(&self, effective_extension: Option<&str>) -> bool {
        matches!(
            &self.target,
            Target::Archive {
                editable_entry: None,
                ..
            }
        ) || matches!(
            &self.target,
            Target::File { path, .. }
                if is_binary_image_with_extension(path, effective_extension)
                    || is_office_with_extension(path, effective_extension)
        )
    }

    #[cfg(test)]
    pub(crate) fn is_view_only(&self) -> bool {
        self.is_view_only_with_extension(None)
    }

    pub(crate) fn kind(&self) -> SourceKind {
        if self.root.is_none() && matches!(self.target, Target::Archive { .. }) {
            SourceKind::Archive
        } else {
            SourceKind::Text
        }
    }

    pub(crate) fn display_path(&self) -> Option<&Path> {
        self.target.display_path()
    }

    pub(crate) fn set_source_file(&mut self, source: Option<File>) {
        if let Target::File { source_file, .. } = &mut self.target {
            *source_file = source;
        }
    }

    pub(crate) fn take_source_file(&mut self) -> Option<File> {
        match &mut self.target {
            Target::File { source_file, .. } => source_file.take(),
            _ => None,
        }
    }

    pub(crate) fn stamp(&self) -> Option<FileStamp> {
        match &self.target {
            Target::File { stamp, .. } => *stamp,
            _ => None,
        }
    }

    pub(crate) fn set_stamp(&mut self, new: Option<FileStamp>) {
        if let Target::File { stamp, .. } = &mut self.target {
            *stamp = new;
        }
    }
}

pub(crate) fn is_binary_image_path(path: &Path) -> bool {
    is_binary_image_with_extension(path, None)
}

pub(crate) fn is_binary_image_with_extension(
    path: &Path,
    effective_extension: Option<&str>,
) -> bool {
    effective_extension
        .or_else(|| path.extension().and_then(|ext| ext.to_str()))
        .is_some_and(|ext| !ext.eq_ignore_ascii_case("svg") && protocol::is_image_extension(ext))
}

pub(crate) fn is_office_with_extension(path: &Path, effective_extension: Option<&str>) -> bool {
    effective_extension
        .or_else(|| path.extension().and_then(|ext| ext.to_str()))
        .is_some_and(protocol::is_office_extension)
}

pub(crate) fn equivalent_existing_path(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    matches!((left.canonicalize(), right.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

pub(crate) fn classification_path(path: &Path, open_as: Option<OpenAs>) -> PathBuf {
    let mut classified = path.to_path_buf();
    if let Some(extension) = open_as.and_then(OpenAs::extension) {
        classified.set_extension(extension);
    }
    classified
}

pub(crate) fn is_pdf_classified_path(path: &Path, open_as: Option<OpenAs>) -> bool {
    classification_path(path, open_as)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
}

const IMAGE_DETECTION_HEADER_LIMIT: u64 = 1024 * 1024;

fn detected_svg(bytes: &[u8]) -> bool {
    let Ok(mut source) =
        std::str::from_utf8(bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes))
    else {
        return false;
    };
    loop {
        source = source.trim_start_matches(char::is_whitespace);
        if source.starts_with("<?xml") {
            let Some(end) = source.find("?>") else {
                return false;
            };
            source = &source[end + 2..];
            continue;
        }
        if source.starts_with("<!--") {
            let Some(end) = source.find("-->") else {
                return false;
            };
            source = &source[end + 3..];
            continue;
        }
        break;
    }
    let Some(rest) = source.strip_prefix("<svg") else {
        return false;
    };
    rest.starts_with(char::is_whitespace) || rest.starts_with('>') || rest.starts_with('/')
}

fn detected_avif(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let declared = u32::from_be_bytes(bytes[0..4].try_into().unwrap()) as usize;
    if declared < 12 {
        return false;
    }
    let end = declared.min(bytes.len());
    bytes[8..end]
        .as_chunks::<4>()
        .0
        .iter()
        .any(|brand| brand == b"avif" || brand == b"avis")
}

pub(crate) fn detect_image_open_as_bytes(bytes: &[u8]) -> io::Result<OpenAs> {
    let detected = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        if bytes.windows(4).any(|window| window == b"acTL") {
            Some(OpenAs::Apng)
        } else {
            Some(OpenAs::Png)
        }
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(OpenAs::Gif)
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(OpenAs::Jpg)
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some(OpenAs::Webp)
    } else if bytes.starts_with(b"BM") {
        Some(OpenAs::Bmp)
    } else if bytes.starts_with(&[0, 0, 1, 0]) {
        Some(OpenAs::Ico)
    } else if detected_avif(bytes) {
        Some(OpenAs::Avif)
    } else if detected_svg(bytes) {
        Some(OpenAs::Svg)
    } else {
        None
    };
    detected
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "画像形式を判別できませんでした"))
}

pub(crate) fn detect_image_open_as(path: &Path) -> io::Result<OpenAs> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(IMAGE_DETECTION_HEADER_LIMIT)
        .read_to_end(&mut bytes)?;
    detect_image_open_as_bytes(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Feature: 画像シグネチャ判別と分類パス生成
    // Scenario: classification_path の拡張子差し替えと detect_image_open_as_bytes の各形式・不正入力判定
    // Given: OpenAs 指定と各種画像バイト列・不正バイト列
    // When: classification_path / is_pdf_classified_path / detect_image_open_as_bytes を呼ぶ
    // Then: 期待通りの拡張子変換・PDF判定・画像形式判別および不正入力の InvalidData 拒否が行われる
    #[test]
    fn classifies_paths_and_detects_image_signatures() {
        assert_eq!(
            classification_path(Path::new("memo.dat"), Some(OpenAs::Pdf)),
            PathBuf::from("memo.pdf")
        );
        assert!(is_pdf_classified_path(
            Path::new("memo.dat"),
            Some(OpenAs::Pdf)
        ));
        assert!(!is_pdf_classified_path(
            Path::new("memo.dat"),
            Some(OpenAs::Txt)
        ));

        assert_eq!(
            detect_image_open_as_bytes(b"\x89PNG\r\n\x1a\n").unwrap(),
            OpenAs::Png
        );
        assert_eq!(
            detect_image_open_as_bytes(b"<svg xmlns='x'></svg>").unwrap(),
            OpenAs::Svg
        );
        assert_eq!(
            detect_image_open_as_bytes(b"unknown").unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
