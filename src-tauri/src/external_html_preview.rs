use std::{
    collections::HashMap,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::http::{Method, Request, Response};

use crate::html_preview::MAX_HTML_PREVIEW_ASSET_BYTES;

#[derive(Default)]
pub(crate) struct ExternalHtmlPreviews(Mutex<HashMap<String, Arc<ExternalHtmlPreview>>>);

enum ExternalHtmlPreviewSource {
    Directory(PathBuf),
    Memory {
        file_name: String,
        mime: &'static str,
        bytes: Arc<Vec<u8>>,
    },
}

struct ExternalHtmlPreview {
    source: ExternalHtmlPreviewSource,
    owner_label: String,
}

fn validate_preview_id(id: &str) -> Result<(), String> {
    if id.len() != 36
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Err("Invalid external HTML preview id".into());
    }
    Ok(())
}

impl ExternalHtmlPreviews {
    pub(crate) fn register(
        &self,
        id: String,
        entry_path: PathBuf,
        owner_label: String,
    ) -> Result<(), String> {
        validate_preview_id(&id)?;
        if !entry_path.is_absolute() {
            return Err("External HTML preview entry path must be absolute".into());
        }
        let entry_meta = std::fs::symlink_metadata(&entry_path)
            .map_err(|error| format!("External HTML preview entry could not be resolved: {error}"))?;
        if crate::external_preview_runner::is_symlink_or_reparse_point(&entry_meta) {
            return Err("External HTML preview entry cannot be a symbolic link".into());
        }
        let canonical_entry = entry_path
            .canonicalize()
            .map_err(|error| format!("External HTML preview entry could not be resolved: {error}"))?;
        if !canonical_entry.is_file() {
            return Err("External HTML preview entry is not a regular file".into());
        }
        let ext = canonical_entry
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());
        if !matches!(ext.as_deref(), Some("html" | "htm")) {
            return Err("External HTML preview entry must be an HTML file".into());
        }
        let root = canonical_entry
            .parent()
            .ok_or_else(|| "External HTML preview entry has no parent directory".to_owned())?
            .canonicalize()
            .map_err(|error| format!("External HTML preview root could not be resolved: {error}"))?;
        if !canonical_entry.starts_with(&root) {
            return Err("External HTML preview entry escaped its root directory".into());
        }
        self.0
            .lock()
            .map_err(|error| error.to_string())?
            .insert(
                id,
                Arc::new(ExternalHtmlPreview {
                    source: ExternalHtmlPreviewSource::Directory(root),
                    owner_label,
                }),
            );
        Ok(())
    }

    pub(crate) fn register_memory(
        &self,
        id: String,
        file_name: String,
        mime: &'static str,
        bytes: Arc<Vec<u8>>,
        owner_label: String,
    ) -> Result<(), String> {
        validate_preview_id(&id)?;
        if file_name.is_empty() || file_name.contains(['/', '\\', ':', '\0']) {
            return Err("Invalid external memory preview file name".into());
        }
        if bytes.len() as u64 > MAX_HTML_PREVIEW_ASSET_BYTES {
            return Err("External memory preview exceeds asset size limit".into());
        }
        self.0
            .lock()
            .map_err(|error| error.to_string())?
            .insert(
                id,
                Arc::new(ExternalHtmlPreview {
                    source: ExternalHtmlPreviewSource::Memory {
                        file_name,
                        mime,
                        bytes,
                    },
                    owner_label,
                }),
            );
        Ok(())
    }

    pub(crate) fn remove(&self, caller_label: &str, id: &str) -> Result<(), String> {
        let mut map = self.0.lock().map_err(|error| error.to_string())?;
        if let Some(entry) = map.get(id) {
            crate::access::require_matching_viewer_label_str(caller_label, &entry.owner_label)?;
            map.remove(id);
        }
        Ok(())
    }

    pub(crate) fn remove_for_owner(&self, owner_label: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.retain(|_, entry| entry.owner_label != owner_label);
        }
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut map) = self.0.lock() {
            map.clear();
        }
    }

    pub(crate) fn serve(&self, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
        let method = request.method().clone();
        let data = (|| {
            if method != Method::GET && method != Method::HEAD {
                return None;
            }
            let (id, raw_path) = request.uri().path().strip_prefix('/')?.split_once('/')?;
            let preview = self.0.lock().ok()?.get(id)?.clone();
            let decoded = percent_encoding::percent_decode_str(raw_path)
                .decode_utf8()
                .ok()?;
            let (mime, len, bytes) = match &preview.source {
                ExternalHtmlPreviewSource::Directory(root) => {
                    let path = scoped_asset(root, &decoded)?;
                    let file = std::fs::File::open(&path).ok()?;
                    let meta = file.metadata().ok()?;
                    if !meta.is_file() {
                        return None;
                    }
                    let len = meta.len();
                    if len > MAX_HTML_PREVIEW_ASSET_BYTES {
                        return None;
                    }
                    let bytes = if method == Method::HEAD {
                        Vec::new()
                    } else {
                        let mut buf = Vec::with_capacity(len.min(1024 * 1024) as usize);
                        file.take(MAX_HTML_PREVIEW_ASSET_BYTES + 1)
                            .read_to_end(&mut buf)
                            .ok()?;
                        if buf.len() as u64 > MAX_HTML_PREVIEW_ASSET_BYTES {
                            return None;
                        }
                        buf
                    };
                    let mime = external_asset_type(&path)?;
                    (mime, len, bytes)
                }
                ExternalHtmlPreviewSource::Memory {
                    file_name,
                    mime,
                    bytes: mem_bytes,
                } => {
                    if decoded != *file_name {
                        return None;
                    }
                    let len = mem_bytes.len() as u64;
                    let bytes = if method == Method::HEAD {
                        Vec::new()
                    } else {
                        mem_bytes.as_ref().clone()
                    };
                    (*mime, len, bytes)
                }
            };
            #[cfg(target_os = "windows")]
            let local = format!("http://wasabi-ext.localhost/{id}/");
            #[cfg(not(target_os = "windows"))]
            let local = "wasabi-ext:".to_string();
            let csp = format!(
                "default-src 'none'; script-src {local} 'unsafe-inline' 'wasm-unsafe-eval'; style-src {local} 'unsafe-inline'; img-src {local} data: blob:; font-src {local} data: blob:; media-src {local} data: blob:; connect-src {local} data: blob:; worker-src {local} blob:; child-src {local} blob:; frame-src {local}; object-src 'none'; base-uri 'none'; form-action 'none'"
            );
            let mut builder = Response::builder()
                .status(200)
                .header("Content-Type", mime)
                .header("Content-Length", len.to_string())
                .header("Content-Security-Policy", csp)
                .header("Referrer-Policy", "no-referrer")
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store");
            if request
                .headers()
                .get("Origin")
                .and_then(|value| value.to_str().ok())
                == Some("null")
            {
                builder = builder
                    .header("Access-Control-Allow-Origin", "null")
                    .header("Vary", "Origin");
            }
            builder.body(bytes).ok()
        })();
        data.unwrap_or_else(|| Response::builder().status(404).body(Vec::new()).unwrap())
    }
}

fn scoped_asset(root: &Path, relative: &str) -> Option<PathBuf> {
    if relative.is_empty() || relative.contains(['\\', ':', '\0']) {
        return None;
    }
    let relative_path = Path::new(relative);
    let mut current = root.to_path_buf();
    let mut has_component = false;
    for component in relative_path.components() {
        match component {
            Component::Normal(segment) => {
                if segment.to_str().is_some_and(|s| s.starts_with('.')) {
                    return None;
                }
                has_component = true;
                current.push(segment);
                let meta = std::fs::symlink_metadata(&current).ok()?;
                if crate::external_preview_runner::is_symlink_or_reparse_point(&meta) {
                    return None;
                }
            }
            _ => return None,
        }
    }
    if !has_component {
        return None;
    }
    let path = current.canonicalize().ok()?;
    (path.starts_with(root) && path.is_file()).then_some(path)
}

fn external_asset_type(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => Some("text/html; charset=utf-8"),
        Some("js" | "mjs") => Some("text/javascript; charset=utf-8"),
        Some("css") => Some("text/css; charset=utf-8"),
        Some("json" | "map") => Some("application/json; charset=utf-8"),
        Some("wasm") => Some("application/wasm"),
        Some("svg") => Some("image/svg+xml"),
        Some("png") => Some("image/png"),
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        Some("avif") => Some("image/avif"),
        Some("ico") => Some("image/x-icon"),
        Some("bmp") => Some("image/bmp"),
        Some("woff") => Some("font/woff"),
        Some("woff2") => Some("font/woff2"),
        Some("ttf") => Some("font/ttf"),
        Some("otf") => Some("font/otf"),
        Some("mp3") => Some("audio/mpeg"),
        Some("wav") => Some("audio/wav"),
        Some("ogg") => Some("audio/ogg"),
        Some("flac") => Some("audio/flac"),
        Some("m4a") => Some("audio/mp4"),
        Some("aac") => Some("audio/aac"),
        Some("mid" | "midi") => Some("audio/midi"),
        Some("mp4") => Some("video/mp4"),
        Some("webm") => Some("video/webm"),
        Some("vtt") => Some("text/vtt; charset=utf-8"),
        Some("xml" | "musicxml" | "mei") => Some("application/xml; charset=utf-8"),
        Some("txt" | "csv") => Some("text/plain; charset=utf-8"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "wasabipad-ext-html-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    // Feature: 外部HTMLプレビュー専用プロトコル wasabi-ext:
    // Scenario: 登録ディレクトリ配下のHTMLと資産だけを配信し、上位ディレクトリと未登録IDを拒否する
    // Given: 登録済み外部HTML出力と同じフォルダの資産および親フォルダの機密ファイル
    // When: wasabi-ext: 経由で入口HTML・相対資産・トラバーサルパス・解除後パスを要求する
    // Then: 配下のファイルだけ200で返し、親フォルダ参照や解除後IDは404を返す
    #[test]
    fn serves_registered_directory_only_and_rejects_traversal() {
        let parent = unique_dir("scope");
        let job = parent.join("job");
        let assets = job.join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        let entry = job.join("score #1.html");
        std::fs::write(&entry, "<!doctype html><p>score</p>").unwrap();
        std::fs::write(assets.join("player.js"), "console.log(1)").unwrap();
        std::fs::write(parent.join("secret.txt"), "top-secret").unwrap();

        let previews = ExternalHtmlPreviews::default();
        let id = "835b41d8-d3a4-40af-979c-e9feb50e9ee2";
        previews.register(id.into(), entry, "main".into()).unwrap();

        let req = |path: &str| {
            Request::builder()
                .uri(format!("/{id}/{path}"))
                .body(Vec::new())
                .unwrap()
        };

        let html = previews.serve(req("score%20%231.html"));
        assert_eq!(html.status(), 200);
        assert_eq!(
            html.headers().get("Content-Type").unwrap(),
            "text/html; charset=utf-8"
        );
        let csp = html
            .headers()
            .get("Content-Security-Policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("default-src 'none'"));
        #[cfg(target_os = "windows")]
        assert!(csp.contains(&format!("frame-src http://wasabi-ext.localhost/{id}/")));
        #[cfg(not(target_os = "windows"))]
        assert!(csp.contains("frame-src wasabi-ext:"));
        assert!(!csp.contains("frame-src 'none'"));
        assert!(csp.contains("base-uri 'none'"));
        assert!(csp.contains("form-action 'none'"));
        #[cfg(target_os = "windows")]
        assert!(csp.contains(&format!("connect-src http://wasabi-ext.localhost/{id}/")));
        assert!(html.headers().get("Access-Control-Allow-Origin").is_none());
        assert_eq!(html.body(), b"<!doctype html><p>score</p>");

        let opaque_req = Request::builder()
            .uri(format!("/{id}/assets/player.js"))
            .header("Origin", "null")
            .body(Vec::new())
            .unwrap();
        let opaque_js = previews.serve(opaque_req);
        assert_eq!(opaque_js.status(), 200);
        assert_eq!(
            opaque_js.headers().get("Access-Control-Allow-Origin").unwrap(),
            "null"
        );
        assert_eq!(opaque_js.headers().get("Vary").unwrap(), "Origin");

        let cross_origin_req = Request::builder()
            .uri(format!("/{id}/assets/player.js"))
            .header("Origin", "http://tauri.localhost")
            .body(Vec::new())
            .unwrap();
        let cross_origin_js = previews.serve(cross_origin_req);
        assert_eq!(cross_origin_js.status(), 200);
        assert!(cross_origin_js.headers().get("Access-Control-Allow-Origin").is_none());

        let js = previews.serve(req("assets/player.js"));
        assert_eq!(js.status(), 200);
        assert_eq!(
            js.headers().get("Content-Type").unwrap(),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(js.body(), b"console.log(1)");

        assert_eq!(previews.serve(req("../secret.txt")).status(), 404);
        assert_eq!(previews.serve(req("%2e%2e/secret.txt")).status(), 404);
        assert_eq!(previews.serve(req("assets%5cplayer.js")).status(), 404);

        previews.remove("main", id).unwrap();
        assert_eq!(previews.serve(req("assets/player.js")).status(), 404);

        std::fs::remove_dir_all(parent).unwrap();
    }

    // Feature: 外部HTMLプレビュー登録時の形式検証
    // Scenario: HTML以外のファイルや不正IDの登録を拒否する
    // Given: SVGファイルおよび不正形式のID
    // When: ExternalHtmlPreviews::registerを呼ぶ
    // Then: エラーで拒否される
    #[test]
    fn rejects_non_html_entry_and_invalid_id() {
        let dir = unique_dir("reject");
        std::fs::create_dir_all(&dir).unwrap();
        let svg = dir.join("diagram.svg");
        std::fs::write(&svg, "<svg></svg>").unwrap();

        let previews = ExternalHtmlPreviews::default();
        assert!(previews.register("bad-id".into(), svg.clone(), "main".into()).is_err());
        assert!(previews
            .register("835b41d8-d3a4-40af-979c-e9feb50e9ee2".into(), svg, "main".into())
            .is_err());

        std::fs::remove_dir_all(dir).unwrap();
    }

    // Feature: 外部 HTML プレビュー登録のライフサイクル解放
    // Scenario: ウィンドウ破棄とアプリ終了で所有プレビューのみ・または全プレビューを解放する
    // Given: viewer-1 と viewer-2 がそれぞれ外部 HTML プレビューを登録している
    // When: remove_for_owner("viewer-1") と clear() を順に呼ぶ
    // Then: remove_for_owner 後は viewer-1 のみ 404・viewer-2 は 200 を維持し、clear 後は全件 404 になる
    #[test]
    fn cleans_up_registered_external_html_previews_by_owner_and_clear() {
        let dir = unique_dir("owner");
        std::fs::create_dir_all(&dir).unwrap();
        let entry = dir.join("index.html");
        std::fs::write(&entry, "<!doctype html><p>ok</p>").unwrap();

        let previews = ExternalHtmlPreviews::default();
        let id1 = "835b41d8-d3a4-40af-979c-e9feb50e9ee1";
        let id2 = "835b41d8-d3a4-40af-979c-e9feb50e9ee2";
        previews.register(id1.into(), entry.clone(), "viewer-1".into()).unwrap();
        previews.register(id2.into(), entry, "viewer-2".into()).unwrap();
        let req = |id: &str| {
            Request::builder()
                .uri(format!("/{id}/index.html"))
                .body(Vec::new())
                .unwrap()
        };
        previews.remove_for_owner("viewer-1");
        assert_eq!(previews.serve(req(id1)).status(), 404);
        assert_eq!(previews.serve(req(id2)).status(), 200);
        previews.clear();
        assert_eq!(previews.serve(req(id2)).status(), 404);

        std::fs::remove_dir_all(dir).unwrap();
    }

    // Feature: 外部 HTML プレビュー配信のシンボリックリンク・ジャンクション遮断
    // Scenario: ルート配下のジャンクション経由アセットを 404 拒否し Referrer-Policy: no-referrer を付与する
    // Given: 登録済みプレビューフォルダ配下に assets とそれを指すジャンクション linked_in がある
    // When: index.html と linked_in/player.js を serve で要求する
    // Then: index.html は 200 かつ Referrer-Policy: no-referrer を返し、linked_in/player.js は 404 で拒否される
    #[test]
    fn rejects_symlink_and_junction_entries_and_assets_and_sets_referrer_policy() {
        let dir = unique_dir("junction");
        let assets = dir.join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        let entry = dir.join("index.html");
        std::fs::write(&entry, "<!doctype html><p>ok</p>").unwrap();
        std::fs::write(assets.join("player.js"), "console.log(1)").unwrap();

        let linked_in = dir.join("linked_in");
        let junction_created = {
            #[cfg(windows)]
            {
                std::process::Command::new("cmd")
                    .args(["/C", "mklink", "/J"])
                    .arg(&linked_in)
                    .arg(&assets)
                    .status()
                    .map(|status| status.success())
                    .unwrap_or(false)
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&assets, &linked_in).is_ok()
            }
        };

        let previews = ExternalHtmlPreviews::default();
        let id = "835b41d8-d3a4-40af-979c-e9feb50e9ee3";
        previews.register(id.into(), entry, "main".into()).unwrap();

        let req = |path: &str| {
            Request::builder()
                .uri(format!("/{id}/{path}"))
                .body(Vec::new())
                .unwrap()
        };
        let html = previews.serve(req("index.html"));
        assert_eq!(html.status(), 200);
        assert_eq!(
            html.headers()
                .get("Referrer-Policy")
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer")
        );
        if junction_created {
            assert_eq!(previews.serve(req("linked_in/player.js")).status(), 404);
            let _ = std::fs::remove_dir(&linked_in);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    // Feature: 外部 HTML プレビュー解放の所有者認可
    // Scenario: 他ビューアからの remove を拒否し、所有者本人からのみ解放できる
    // Given: viewer-1 が登録した外部 HTML プレビュー
    // When: viewer-2、続いて viewer-1 から remove を呼ぶ
    // Then: viewer-2 はエラーになり配信が維持され、viewer-1 では成功して 404 になる
    #[test]
    fn remove_enforces_owner_label() {
        let dir = unique_dir("remove-owner");
        std::fs::create_dir_all(&dir).unwrap();
        let entry = dir.join("index.html");
        std::fs::write(&entry, "<!doctype html><p>ok</p>").unwrap();

        let previews = ExternalHtmlPreviews::default();
        let id = "835b41d8-d3a4-40af-979c-e9feb50e9ee5";
        previews
            .register(id.into(), entry, "viewer-1".into())
            .unwrap();
        let req = || {
            Request::builder()
                .uri(format!("/{id}/index.html"))
                .body(Vec::new())
                .unwrap()
        };
        assert!(previews.remove("viewer-2", id).is_err());
        assert_eq!(previews.serve(req()).status(), 200);
        previews.remove("viewer-1", id).unwrap();
        assert_eq!(previews.serve(req()).status(), 404);
        std::fs::remove_dir_all(dir).unwrap();
    }

    // Feature: 外部 HTML プレビューの許可拡張子ホワイトリストとドットファイル遮断
    // Scenario: 親フォルダに同居する .env や未許可拡張子ファイルを 404 で拒否し許可アセットのみ配信する
    // Given: index.html と同じフォルダに .env・secret.key・app.js がある
    // When: index.html・app.js・.env・secret.key を serve で要求する
    // Then: index.html と app.js は 200 を返し、.env と secret.key は 404 で拒否される
    #[test]
    fn rejects_dotfiles_and_non_allowlisted_extensions() {
        let dir = unique_dir("allowlist");
        std::fs::create_dir_all(&dir).unwrap();
        let entry = dir.join("index.html");
        std::fs::write(&entry, "<!doctype html><p>ok</p>").unwrap();
        std::fs::write(dir.join("app.js"), "console.log('ok')").unwrap();
        std::fs::write(dir.join(".env"), "SECRET=1").unwrap();
        std::fs::write(dir.join("secret.key"), "PRIVATE KEY").unwrap();

        let previews = ExternalHtmlPreviews::default();
        let id = "835b41d8-d3a4-40af-979c-e9feb50e9ee6";
        previews.register(id.into(), entry, "main".into()).unwrap();

        let req = |path: &str| {
            Request::builder()
                .uri(format!("/{id}/{path}"))
                .body(Vec::new())
                .unwrap()
        };
        assert_eq!(previews.serve(req("index.html")).status(), 200);
        assert_eq!(previews.serve(req("app.js")).status(), 200);
        assert_eq!(previews.serve(req(".env")).status(), 404);
        assert_eq!(previews.serve(req("secret.key")).status(), 404);
        std::fs::remove_dir_all(dir).unwrap();
    }

    // Feature: 外部プレビューのメモリ直接配信 (ADR-0035)
    // Scenario: メモリ登録したHTMLおよびSVGをストレージを経由せず wasabi-ext: で配信し別パスは404にする
    // Given: register_memory で HTML と SVG のバイト列を登録した ExternalHtmlPreviews
    // When: 一致するファイル名と別ファイル名を serve で要求する
    // Then: 一致するファイル名は 200・正しいContent-Type・CSP付きで返り、別ファイル名は404になる
    #[test]
    fn serves_in_memory_html_and_svg_without_disk_files() {
        let previews = ExternalHtmlPreviews::default();
        let html_id = "835b41d8-d3a4-40af-979c-e9feb50e9ee7";
        let svg_id = "835b41d8-d3a4-40af-979c-e9feb50e9ee8";
        previews
            .register_memory(
                html_id.into(),
                "index.html".into(),
                "text/html; charset=utf-8",
                Arc::new(b"<!doctype html><p>mem</p>".to_vec()),
                "main".into(),
            )
            .unwrap();
        previews
            .register_memory(
                svg_id.into(),
                "index.svg".into(),
                "image/svg+xml",
                Arc::new(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>".to_vec()),
                "main".into(),
            )
            .unwrap();

        let html_res = previews.serve(
            Request::builder()
                .uri(format!("/{html_id}/index.html"))
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(html_res.status(), 200);
        assert_eq!(html_res.headers().get("Content-Type").unwrap(), "text/html; charset=utf-8");
        assert_eq!(html_res.body(), b"<!doctype html><p>mem</p>");
        assert!(html_res.headers().contains_key("Content-Security-Policy"));

        let missing_res = previews.serve(
            Request::builder()
                .uri(format!("/{html_id}/other.js"))
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(missing_res.status(), 404);

        let svg_res = previews.serve(
            Request::builder()
                .uri(format!("/{svg_id}/index.svg"))
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(svg_res.status(), 200);
        assert_eq!(svg_res.headers().get("Content-Type").unwrap(), "image/svg+xml");
        assert_eq!(svg_res.body(), b"<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    }
}
