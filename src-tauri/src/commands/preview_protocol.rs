use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Manager};

use crate::access::{self, resolve_authorized_source_path};
use crate::state::{self, DocState};
use crate::viewer::ViewerStore;
use crate::{external_html_preview, external_preview_runner, html_preview, pdf_preview};

#[tauri::command]
pub(crate) async fn register_html_preview(
    id: String,
    html: String,
    source_path: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let authorized_source = match source_path {
            Some(path) => Some(
                resolve_authorized_source_path(
                    &app,
                    &label,
                    &path,
                    false,
                    "HTML preview path is not the active document.",
                )?
                .to_string_lossy()
                .into_owned(),
            ),
            None => None,
        };
        app.state::<html_preview::HtmlPreviews>()
            .register(id, html, authorized_source, label)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn release_html_preview(
    id: String,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, html_preview::HtmlPreviews>,
) -> Result<(), String> {
    access::require_viewer_or_main(&window)?;
    state.remove(window.label(), &id)
}

enum ExternalHtmlAuthScope<'a> {
    Main {
        current_doc_path: Option<&'a std::path::Path>,
    },
    Viewer {
        source_path: Option<&'a std::path::Path>,
        external_output_path: Option<&'a std::path::Path>,
    },
}

fn matches_doc_html_output(doc_path: &std::path::Path, canonical: &std::path::Path) -> bool {
    let matches_saved = external_preview_runner::saved_output(
        doc_path,
        external_preview_runner::ExternalPreviewFormat::Html,
    )
    .ok()
    .flatten()
    .and_then(|saved| saved.canonicalize().ok())
    .is_some_and(|saved| saved == canonical);
    let matches_sibling = external_preview_runner::existing_output(
        doc_path,
        external_preview_runner::ExternalPreviewFormat::Html,
    )
    .and_then(|existing| existing.canonicalize().ok())
    .is_some_and(|existing| existing == canonical);
    matches_saved || matches_sibling
}

fn authorize_external_html_entry(
    candidate: &std::path::Path,
    scope: ExternalHtmlAuthScope<'_>,
    operations: &external_preview_runner::ExternalPreviewOperations,
) -> Result<PathBuf, String> {
    let candidate_meta = std::fs::symlink_metadata(candidate)
        .map_err(|error| format!("External HTML preview path could not be resolved: {error}"))?;
    if external_preview_runner::is_symlink_or_reparse_point(&candidate_meta) {
        return Err("External HTML preview path cannot be a symbolic link.".to_owned());
    }
    let canonical = candidate
        .canonicalize()
        .map_err(|error| format!("External HTML preview path could not be resolved: {error}"))?;
    let allowed = match scope {
        ExternalHtmlAuthScope::Main { current_doc_path } => {
            operations.is_managed_output(&canonical)
                || current_doc_path
                    .is_some_and(|doc_path| matches_doc_html_output(doc_path, &canonical))
        }
        ExternalHtmlAuthScope::Viewer {
            source_path,
            external_output_path,
        } => {
            let matches_viewer_output = external_output_path.is_some_and(|ext| {
                std::fs::symlink_metadata(ext)
                    .ok()
                    .is_some_and(|meta| !external_preview_runner::is_symlink_or_reparse_point(&meta))
                    && ext.canonicalize().ok().is_some_and(|resolved| resolved == canonical)
            });
            matches_viewer_output
                || source_path
                    .is_some_and(|doc_path| matches_doc_html_output(doc_path, &canonical))
        }
    };
    if !allowed {
        return Err("External HTML preview path is not authorized.".to_owned());
    }
    Ok(canonical)
}

#[tauri::command]
pub(crate) async fn register_external_html_preview(
    id: String,
    entry_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        if external_preview_runner::is_memory_output_path(&entry_path) {
            if !access::is_main_window_label(&label) {
                let store = app.state::<ViewerStore>();
                let map = store.0.lock().map_err(|error| error.to_string())?;
                let payload = map
                    .get(&label)
                    .ok_or_else(|| "Viewer window is not registered.".to_owned())?;
                if payload.external_output_path.as_deref() != Some(entry_path.as_str()) {
                    return Err("External memory preview path is not authorized.".to_owned());
                }
            }
            let (format, bytes) = operations
                .get_memory_output(&entry_path)
                .ok_or_else(|| "External memory preview output is no longer available.".to_owned())?;
            return app
                .state::<external_html_preview::ExternalHtmlPreviews>()
                .register_memory(
                    id,
                    format!("index.{}", format.extension()),
                    format.mime_type(),
                    bytes,
                    label,
                );
        }
        let candidate = PathBuf::from(&entry_path);
        let canonical = if access::is_main_window_label(&label) {
            let current_doc_path = {
                let doc_state = app.state::<Mutex<DocState>>();
                state::with_doc(&doc_state, |doc| doc.path().map(PathBuf::from))?
            };
            authorize_external_html_entry(
                &candidate,
                ExternalHtmlAuthScope::Main {
                    current_doc_path: current_doc_path.as_deref(),
                },
                &operations,
            )?
        } else {
            let (source_path, external_output_path) = {
                let store = app.state::<ViewerStore>();
                let map = store.0.lock().map_err(|error| error.to_string())?;
                let payload = map
                    .get(&label)
                    .ok_or_else(|| "Viewer window is not registered.".to_owned())?;
                (
                    payload.source_path.as_deref().map(PathBuf::from),
                    payload.external_output_path.as_deref().map(PathBuf::from),
                )
            };
            authorize_external_html_entry(
                &candidate,
                ExternalHtmlAuthScope::Viewer {
                    source_path: source_path.as_deref(),
                    external_output_path: external_output_path.as_deref(),
                },
                &operations,
            )?
        };
        app.state::<external_html_preview::ExternalHtmlPreviews>()
            .register(id, canonical, label)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn release_external_html_preview(
    id: String,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, external_html_preview::ExternalHtmlPreviews>,
) -> Result<(), String> {
    access::require_viewer_or_main(&window)?;
    state.remove(window.label(), &id)
}

#[tauri::command]
pub(crate) async fn register_pdf_preview(
    id: String,
    path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_viewer_or_main(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = resolve_authorized_source_path(
            &app,
            &label,
            &path,
            false,
            "PDF preview path is not the active document.",
        )?;
        app.state::<pdf_preview::PdfPreviews>()
            .register(id, canonical, label)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn release_pdf_preview(
    id: String,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, pdf_preview::PdfPreviews>,
) -> Result<(), String> {
    access::require_viewer_or_main(&window)?;
    state.remove(window.label(), &id)
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::{authorize_external_html_entry, ExternalHtmlAuthScope};
    use crate::external_preview_runner;

    // Feature: 外部 HTML プレビュー登録の認可境界
    // Scenario: 正規の同フォルダ HTML のみ許可し無関係ファイルや symlink を拒否する
    // Given: 開いている文書 dir/score.abc、同フォルダの dir/score.html、無関係な other/evil.html
    // When: authorize_external_html_entry を各候補に対して呼ぶ
    // Then: 正規の dir/score.html は Ok(canonical)、無関係ファイルや symlink は Err を返す
    #[test]
    fn authorize_external_html_entry_allows_sibling_and_rejects_symlink_or_unrelated() {
        let base = std::env::temp_dir().join(format!(
            "wasabipad-ext-auth-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        let dir = base.join("dir");
        let other = base.join("other");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let doc = dir.join("score.abc");
        let sibling = dir.join("score.html");
        let evil = other.join("evil.html");
        std::fs::write(&doc, "X:1").unwrap();
        std::fs::write(&sibling, "<!doctype html><p>ok</p>").unwrap();
        std::fs::write(&evil, "<!doctype html><p>evil</p>").unwrap();

        let operations = external_preview_runner::ExternalPreviewOperations::default();
        assert_eq!(
            authorize_external_html_entry(
                &sibling,
                ExternalHtmlAuthScope::Main {
                    current_doc_path: Some(&doc),
                },
                &operations,
            )
            .unwrap(),
            sibling.canonicalize().unwrap()
        );
        assert!(authorize_external_html_entry(
            &evil,
            ExternalHtmlAuthScope::Main {
                current_doc_path: Some(&doc),
            },
            &operations,
        )
        .is_err());
        assert!(authorize_external_html_entry(
            &sibling,
            ExternalHtmlAuthScope::Main {
                current_doc_path: None,
            },
            &operations,
        )
        .is_err());

        // Viewer スコープ: 自身の source_path の sibling と external_output_path は許可、他文書・未設定は拒否
        assert_eq!(
            authorize_external_html_entry(
                &sibling,
                ExternalHtmlAuthScope::Viewer {
                    source_path: Some(&doc),
                    external_output_path: None,
                },
                &operations,
            )
            .unwrap(),
            sibling.canonicalize().unwrap()
        );
        assert_eq!(
            authorize_external_html_entry(
                &evil,
                ExternalHtmlAuthScope::Viewer {
                    source_path: Some(&doc),
                    external_output_path: Some(&evil),
                },
                &operations,
            )
            .unwrap(),
            evil.canonicalize().unwrap()
        );
        assert!(authorize_external_html_entry(
            &evil,
            ExternalHtmlAuthScope::Viewer {
                source_path: Some(&doc),
                external_output_path: None,
            },
            &operations,
        )
        .is_err());
        assert!(authorize_external_html_entry(
            &sibling,
            ExternalHtmlAuthScope::Viewer {
                source_path: None,
                external_output_path: None,
            },
            &operations,
        )
        .is_err());

        let _ = std::fs::remove_dir_all(&base);
    }
}
