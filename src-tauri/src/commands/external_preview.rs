use std::path::PathBuf;
use std::sync::{atomic::AtomicBool, Arc, Mutex};

use tauri::{AppHandle, Manager};

use crate::access::{self, resolve_authorized_source_path};
use crate::external_preview_runner;
use crate::ipc_error::IpcError;
use crate::viewer::{self, CommandOutputPreviewState, ViewerFormat};

#[derive(Debug, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[ts(export)]
pub struct CommandOutputPreviewRequest {
    pub label: String,
    pub prefix: String,
    pub command: String,
    pub value: String,
    pub output_format: external_preview_runner::ExternalPreviewFormat,
    pub output_mode: external_preview_runner::ExternalPreviewOutputMode,
    pub working_directory: Option<String>,
    pub work_root: Option<String>,
}

static COMMAND_OUTPUT_REQUEST_SEQ: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);

fn format_command_output_title(command_label: &str, value: &str) -> String {
    let single_line = value
        .replace(['\r', '\n', '\t'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = single_line.chars();
    let excerpt: String = chars.by_ref().take(40).collect();
    let excerpt = if chars.next().is_some() {
        format!("{excerpt}…")
    } else {
        excerpt
    };
    let label = command_label.trim();
    if excerpt.is_empty() {
        label.to_string()
    } else {
        format!("{label} — {excerpt}")
    }
}

fn replace_command_output_arg(template: &str, value: &str, output_path: Option<&str>) -> String {
    let mut result = String::with_capacity(template.len() + value.len());
    let mut rest = template;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("{string}") {
            result.push_str(value);
            rest = after;
        } else if let Some(after) = rest.strip_prefix("{output}") {
            if let Some(out) = output_path {
                result.push_str(out);
            } else {
                result.push_str("{output}");
            }
            rest = after;
        } else if let Some(ch) = rest.chars().next() {
            result.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    result
}

struct PreparedCommandOutput {
    executable: PathBuf,
    args_template: Vec<String>,
    command_label: String,
    title: String,
    value: String,
    output_format: external_preview_runner::ExternalPreviewFormat,
    output_mode: external_preview_runner::ExternalPreviewOutputMode,
    working_directory: Option<String>,
    work_root: Option<String>,
}

fn prepare_command_output_plan(
    settings_json: &str,
    request: CommandOutputPreviewRequest,
) -> Result<PreparedCommandOutput, IpcError> {
    if request.value.contains('\0') || request.value.trim().is_empty() {
        return Err("対象文字列が空または不正です".into());
    }
    access::validate_registered_command_preview_against_settings(
        settings_json,
        &request.prefix,
        &request.command,
        request.output_format,
        request.output_mode,
        request.work_root.as_deref(),
    )?;

    let combined = [request.prefix.trim(), request.command.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let tokens = access::parse_external_preview_arguments(&combined)?;
    let (executable, args_template) = tokens
        .split_first()
        .ok_or_else(|| IpcError::from("コマンドが空です"))?;
    access::ensure_non_shell_preview_executable(executable)?;
    let args_template = args_template.to_vec();
    if !args_template.iter().any(|arg| arg.contains("{string}")) {
        return Err("コマンド出力プレビューの引数には {string} を含めてください".into());
    }
    let has_output = args_template.iter().any(|arg| arg.contains("{output}"));
    match request.output_mode {
        external_preview_runner::ExternalPreviewOutputMode::Memory if has_output => {
            return Err("メモリ出力では {output} を使用できません".into());
        }
        external_preview_runner::ExternalPreviewOutputMode::File if !has_output => {
            return Err("ファイル出力の引数には {output} を含めてください".into());
        }
        _ => {}
    }

    let command_label = if request.label.trim().is_empty() {
        "コマンド出力プレビュー".to_string()
    } else {
        request.label.trim().to_string()
    };
    let title = format_command_output_title(&command_label, &request.value);
    Ok(PreparedCommandOutput {
        executable: PathBuf::from(executable),
        args_template,
        command_label,
        title,
        value: request.value,
        output_format: request.output_format,
        output_mode: request.output_mode,
        working_directory: request.working_directory,
        work_root: request.work_root,
    })
}

fn viewer_format_for(
    output_format: external_preview_runner::ExternalPreviewFormat,
) -> ViewerFormat {
    match output_format {
        external_preview_runner::ExternalPreviewFormat::Html => ViewerFormat::Html,
        external_preview_runner::ExternalPreviewFormat::Svg => ViewerFormat::Image,
    }
}

fn notify_command_output_error(
    viewer_label: &str,
    app: &AppHandle,
    command_label: String,
    failure: external_preview_runner::CapturedFailure,
) {
    viewer::update_command_output_viewer(
        viewer_label,
        app,
        ViewerFormat::Html,
        None,
        CommandOutputPreviewState::Error {
            command_label,
            message: failure.message,
            stderr: failure.stderr,
            stdout: failure.stdout,
        },
    );
}

fn message_failure(message: String) -> external_preview_runner::CapturedFailure {
    external_preview_runner::CapturedFailure {
        message,
        stderr: None,
        stdout: None,
    }
}

fn resolve_memory_working_dir(raw: Option<&str>) -> Result<PathBuf, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(std::env::temp_dir());
    };
    if access::is_unc_path_str(trimmed) {
        return Err("メモリ出力コマンドの作業ディレクトリに UNC パスは指定できません".to_owned());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("メモリ出力コマンドの作業ディレクトリは絶対パスで指定してください".to_owned());
    }
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(std::env::temp_dir());
        }
        Err(error) => {
            return Err(format!(
                "メモリ出力コマンドの作業ディレクトリを確認できませんでした: {error}"
            ));
        }
    };
    if external_preview_runner::is_symlink_or_reparse_point(&meta) {
        return Err(
            "メモリ出力コマンドの作業ディレクトリにシンボリックリンクは指定できません".to_owned(),
        );
    }
    if !meta.is_dir() {
        return Err("メモリ出力コマンドの作業ディレクトリがフォルダではありません".to_owned());
    }
    let canonical = path.canonicalize().map_err(|error| {
        format!("メモリ出力コマンドの作業ディレクトリを解決できませんでした: {error}")
    })?;
    if access::is_unc_path_str(&canonical.to_string_lossy()) || !canonical.is_dir() {
        return Err("メモリ出力コマンドの作業ディレクトリが無効です".to_owned());
    }
    Ok(canonical)
}

fn execute_command_output_job(
    app: &AppHandle,
    operations: &external_preview_runner::ExternalPreviewOperations,
    request_id: &str,
    cancelled: &Arc<AtomicBool>,
    runtime: Option<&Arc<Mutex<external_preview_runner::ActiveRuntime>>>,
    plan: &PreparedCommandOutput,
) -> Result<(ViewerFormat, String), external_preview_runner::CapturedFailure> {
    let viewer_format = viewer_format_for(plan.output_format);
    match plan.output_mode {
        external_preview_runner::ExternalPreviewOutputMode::Memory => {
            let working_dir = resolve_memory_working_dir(plan.working_directory.as_deref())
                .map_err(message_failure)?;
            let resolved_args = plan
                .args_template
                .iter()
                .map(|arg| replace_command_output_arg(arg, &plan.value, None))
                .collect::<Vec<_>>();
            let bytes = external_preview_runner::run_command_output_in_memory(
                &plan.executable,
                &resolved_args,
                &working_dir,
                cancelled,
                runtime,
            )?;
            let virtual_path = operations
                .finish_command_memory_success(request_id, cancelled, plan.output_format, bytes)
                .map_err(message_failure)?;
            Ok((viewer_format, virtual_path))
        }
        external_preview_runner::ExternalPreviewOutputMode::File => {
            let root = plan
                .work_root
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(external_preview_runner::default_work_root);
            let result = external_preview_runner::run_command_output_to_file(
                &plan.executable,
                |output_path| {
                    let out_str = output_path.to_string_lossy();
                    plan.args_template
                        .iter()
                        .map(|arg| replace_command_output_arg(arg, &plan.value, Some(&out_str)))
                        .collect()
                },
                plan.output_format,
                &root,
                cancelled,
                runtime,
            )?;
            operations
                .finish_command_file_success(request_id, cancelled, &result.output_path, &root)
                .map_err(message_failure)?;
            if plan.output_format == external_preview_runner::ExternalPreviewFormat::Svg {
                access::allow_asset_scope_for_file(app, &result.output_path);
            }
            Ok((
                viewer_format,
                result.output_path.to_string_lossy().into_owned(),
            ))
        }
    }
}

#[tauri::command]
pub(crate) async fn open_command_output_preview(
    request: CommandOutputPreviewRequest,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<String, IpcError> {
    access::require_main_window(&window)?;
    let settings_json = wasabipad_core::load_settings()?;
    let plan = prepare_command_output_plan(&settings_json, request)?;
    let request_id = format!(
        "cmd-output-{}",
        COMMAND_OUTPUT_REQUEST_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    let viewer_label = viewer::open_command_output_viewer(
        plan.title.clone(),
        plan.command_label.clone(),
        request_id.clone(),
        &app,
    )?;

    let operations = app
        .state::<external_preview_runner::ExternalPreviewOperations>()
        .inner()
        .clone();
    let cancelled = match operations.register_command_output(&request_id) {
        Ok(cancelled) => cancelled,
        Err(error) => {
            notify_command_output_error(
                &viewer_label,
                &app,
                plan.command_label,
                message_failure(error),
            );
            return Ok(viewer_label);
        }
    };
    let runtime = operations.active_runtime(&request_id);
    let app_for_task = app.clone();
    let viewer_label_for_task = viewer_label.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = operations.guard(request_id.clone(), cancelled.clone());
        match execute_command_output_job(
            &app_for_task,
            &operations,
            &request_id,
            &cancelled,
            runtime.as_ref(),
            &plan,
        ) {
            Ok((viewer_format, output_path)) => {
                viewer::update_command_output_viewer(
                    &viewer_label_for_task,
                    &app_for_task,
                    viewer_format,
                    Some(output_path),
                    CommandOutputPreviewState::Ready {
                        command_label: plan.command_label,
                        output_format: plan.output_format,
                    },
                );
            }
            Err(failure) => {
                notify_command_output_error(
                    &viewer_label_for_task,
                    &app_for_task,
                    plan.command_label,
                    failure,
                );
            }
        }
    });

    Ok(viewer_label)
}

#[tauri::command]
pub(crate) async fn external_preview_resolve(
    request: external_preview_runner::ExternalPreviewResolveRequest,
    window: tauri::WebviewWindow,
    app: AppHandle,
    operations: tauri::State<'_, external_preview_runner::ExternalPreviewOperations>,
) -> Result<Option<external_preview_runner::ExternalPreviewResolved>, IpcError> {
    access::require_main_window(&window)?;
    let settings = wasabipad_core::load_settings()?;
    access::validate_external_preview_adapter_against_settings(
        &settings,
        &request.adapter_id,
        &request.executable,
        &request.args,
        request.output_format,
        request.output_mode,
        false,
    )?;
    let operations = operations.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = operations.resolve_reusable_output(
            std::path::Path::new(&request.input_path),
            &request.executable,
            &request.args,
            request.output_format,
            request.output_mode,
        )?;
        if request.output_format == external_preview_runner::ExternalPreviewFormat::Svg {
            if let Some(ref resolved) = resolved {
                if !external_preview_runner::is_memory_output_path(&resolved.output_path) {
                    access::allow_asset_scope_for_file(
                        &app,
                        std::path::Path::new(&resolved.output_path),
                    );
                }
            }
        }
        Ok(resolved)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn external_preview_generate(
    request: external_preview_runner::ExternalPreviewRequest,
    displayed_output_path: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
    operations: tauri::State<'_, external_preview_runner::ExternalPreviewOperations>,
) -> Result<String, IpcError> {
    access::require_main_window(&window)?;
    if request
        .work_root
        .as_deref()
        .is_some_and(|root| root.trim().is_empty())
    {
        return Err("External preview work root cannot be empty.".into());
    }
    let settings = wasabipad_core::load_settings()?;
    access::validate_external_preview_request_against_settings(&settings, &request)?;
    let operations = operations.inner().clone();
    let request_id = request.request_id.clone();
    let input_path = PathBuf::from(&request.input_path);
    let work_root = request
        .work_root
        .map(PathBuf::from)
        .unwrap_or_else(external_preview_runner::default_work_root);
    let (cancelled, input_path) = operations.register(&request_id, &input_path)?;
    let runtime = operations.active_runtime(&request_id);
    let guard = operations.guard(request_id, cancelled.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let pre_sha256 = external_preview_runner::hash_input_file(&input_path)?;
        let executable = PathBuf::from(&request.executable);
        if request.output_mode == external_preview_runner::ExternalPreviewOutputMode::Memory {
            let bytes = external_preview_runner::run_external_preview_in_memory_with_runtime(
                &executable,
                &request.args,
                &input_path,
                &cancelled,
                runtime.as_ref(),
            )?;
            let post_sha256 = external_preview_runner::hash_input_file(&input_path).ok();
            let session_record = (post_sha256 == Some(pre_sha256)).then(|| {
                (
                    pre_sha256,
                    external_preview_runner::ExternalPreviewConfigKey::normalized(
                        &request.executable,
                        &request.args,
                        request.output_format,
                        request.output_mode,
                    ),
                )
            });
            return operations
                .finish_memory_session_success(
                    &request.request_id,
                    &cancelled,
                    request.output_format,
                    bytes,
                    session_record,
                    displayed_output_path.as_deref(),
                )
                .map_err(IpcError::from);
        }
        let result = external_preview_runner::run_external_preview_with_runtime(
            &executable,
            &request.args,
            &input_path,
            request.output_format,
            &work_root,
            &cancelled,
            runtime.as_ref(),
        )?;
        let post_sha256 = external_preview_runner::hash_input_file(&input_path).ok();
        let session_record = (post_sha256 == Some(pre_sha256)).then(|| {
            (
                pre_sha256,
                external_preview_runner::ExternalPreviewConfigKey::normalized(
                    &request.executable,
                    &request.args,
                    request.output_format,
                    request.output_mode,
                ),
            )
        });
        operations.finish_session_success(
            &request.request_id,
            &cancelled,
            &result.output_path,
            &work_root,
            session_record,
            displayed_output_path.as_deref().map(std::path::Path::new),
        )?;
        if request.output_format == external_preview_runner::ExternalPreviewFormat::Svg {
            access::allow_asset_scope_for_file(&app, &result.output_path);
        }
        Ok(access::strip_windows_verbatim_prefix(&result.output_path))
    })
    .await
    .map_err(|error| IpcError::Message(format!("External preview generation failed: {error}")))?
}

#[tauri::command]
pub(crate) async fn external_preview_save(
    input_path: String,
    output_path: String,
    output_format: external_preview_runner::ExternalPreviewFormat,
    overwrite: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<external_preview_runner::ExternalPreviewSaveOutcome, IpcError> {
    access::require_main_window(&window)?;
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = resolve_authorized_source_path(
            &app,
            &label,
            &input_path,
            false,
            "保存対象の外部プレビューが現在開いている文書と一致しません。",
        )?;
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        let outcome = operations.save_external_preview(
            std::path::Path::new(&input_path),
            std::path::Path::new(&output_path),
            output_format,
            overwrite,
        )?;
        if output_format == external_preview_runner::ExternalPreviewFormat::Svg {
            if let external_preview_runner::ExternalPreviewSaveOutcome::Saved { ref output_path } =
                outcome
            {
                access::allow_asset_scope_for_file(&app, std::path::Path::new(output_path));
            }
        }
        Ok(outcome)
    })
    .await?
}

#[tauri::command]
pub(crate) fn external_preview_cancel(
    request_id: String,
    window: tauri::WebviewWindow,
    operations: tauri::State<'_, external_preview_runner::ExternalPreviewOperations>,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    operations.cancel(&request_id).map_err(IpcError::from)
}

#[tauri::command]
pub(crate) async fn external_preview_cleanup(
    output_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        let output_path = PathBuf::from(output_path);
        operations
            .cleanup_retired_output(&output_path)
            .map_err(IpcError::from)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn external_preview_discard(
    output_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        let output_path = PathBuf::from(output_path);
        operations
            .discard_output(&output_path)
            .map_err(IpcError::from)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn external_preview_cleanup_all(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        operations.cleanup_all().map_err(IpcError::from)
    })
    .await?
}

#[tauri::command]
pub(crate) async fn external_preview_cleanup_stale(
    work_roots: Vec<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), IpcError> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let settings_json = wasabipad_core::load_settings()?;
        let validated_roots = access::validate_external_preview_cleanup_roots_against_settings(
            &settings_json,
            &work_roots,
        )?;
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        let mut roots = vec![external_preview_runner::default_work_root()];
        roots.extend(validated_roots);
        operations
            .cleanup_stale_roots(&roots)
            .map_err(IpcError::from)
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::{format_command_output_title, replace_command_output_arg};

    // Feature: コマンド出力プレビューのタイトル整形と引数テンプレート展開
    // Scenario: 改行・タブを含む長文選択値からタイトルを切り詰め、{string} と {output} を展開する
    // Given: 改行と40文字超を含む対象文字列、および {string}・{output} を含む引数テンプレート
    // When: format_command_output_title と replace_command_output_arg を呼ぶ
    // Then: 単一行・40文字＋…に整形され、出力先あり/なしに応じてプレースホルダが展開される
    #[test]
    fn formats_command_output_title_and_expands_placeholders() {
        let long_value = format!("line1\n\tline2 {}", "a".repeat(50));
        let title = format_command_output_title("  Plot  ", &long_value);
        assert!(title.starts_with("Plot — line1 line2 "));
        assert!(title.ends_with('…'));

        assert_eq!(
            replace_command_output_arg("--expr={string} --out={output}", "x^2", Some("out.svg")),
            "--expr=x^2 --out=out.svg"
        );
        assert_eq!(
            replace_command_output_arg("--expr={string} --out={output}", "x^2", None),
            "--expr=x^2 --out={output}"
        );
    }

    // Feature: コマンド出力プレビューの実行計画構築と入力検証
    // Scenario: 不正入力・未登録コマンド・シェル実行・プレースホルダ不整合を拒否し正常設定から計画を構築する
    // Given: メモリ出力・ファイル出力の登録コマンドを含む settings.json
    // When: prepare_command_output_plan を各種不正リクエストと正常リクエストで呼ぶ
    // Then: 不正時はエラーを返し、正常時は既定ラベル・タイトル・実行ファイル・引数テンプレートを返す
    #[test]
    fn prepares_command_output_plan_and_rejects_invalid_requests() {
        use super::{prepare_command_output_plan, CommandOutputPreviewRequest};
        use crate::external_preview_runner::{ExternalPreviewFormat, ExternalPreviewOutputMode};

        let settings = r#"{
            "registeredCommands": [
                {
                    "label": "Plot",
                    "prefix": "",
                    "command": "node plot.js --expr {string}",
                    "valueKind": "string",
                    "outputPreview": true,
                    "outputFormat": "html",
                    "outputMode": "memory"
                },
                {
                    "label": "BadMem",
                    "prefix": "",
                    "command": "node plot.js --expr {string} --out {output}",
                    "valueKind": "string",
                    "outputPreview": true,
                    "outputFormat": "html",
                    "outputMode": "memory"
                },
                {
                    "label": "BadFile",
                    "prefix": "",
                    "command": "node plot.js --expr {string}",
                    "valueKind": "string",
                    "outputPreview": true,
                    "outputFormat": "svg",
                    "outputMode": "file"
                },
                {
                    "label": "ShellCmd",
                    "prefix": "",
                    "command": "cmd.exe /c echo {string}",
                    "valueKind": "string",
                    "outputPreview": true,
                    "outputFormat": "html",
                    "outputMode": "memory"
                }
            ]
        }"#;

        let base = CommandOutputPreviewRequest {
            label: "  ".into(),
            prefix: String::new(),
            command: "node plot.js --expr {string}".into(),
            value: "x^2".into(),
            output_format: ExternalPreviewFormat::Html,
            output_mode: ExternalPreviewOutputMode::Memory,
            working_directory: None,
            work_root: None,
        };
        let plan = prepare_command_output_plan(settings, base).unwrap();
        assert_eq!(plan.command_label, "コマンド出力プレビュー");
        assert_eq!(plan.title, "コマンド出力プレビュー — x^2");
        assert_eq!(plan.executable, std::path::PathBuf::from("node"));
        assert_eq!(plan.args_template, vec!["plot.js", "--expr", "{string}"]);

        let empty_value = CommandOutputPreviewRequest {
            label: "Plot".into(),
            prefix: String::new(),
            command: "node plot.js --expr {string}".into(),
            value: "   ".into(),
            output_format: ExternalPreviewFormat::Html,
            output_mode: ExternalPreviewOutputMode::Memory,
            working_directory: None,
            work_root: None,
        };
        assert!(prepare_command_output_plan(settings, empty_value).is_err());

        let mem_with_output = CommandOutputPreviewRequest {
            label: "BadMem".into(),
            prefix: String::new(),
            command: "node plot.js --expr {string} --out {output}".into(),
            value: "x^2".into(),
            output_format: ExternalPreviewFormat::Html,
            output_mode: ExternalPreviewOutputMode::Memory,
            working_directory: None,
            work_root: None,
        };
        assert!(prepare_command_output_plan(settings, mem_with_output).is_err());

        let file_without_output = CommandOutputPreviewRequest {
            label: "BadFile".into(),
            prefix: String::new(),
            command: "node plot.js --expr {string}".into(),
            value: "x^2".into(),
            output_format: ExternalPreviewFormat::Svg,
            output_mode: ExternalPreviewOutputMode::File,
            working_directory: None,
            work_root: None,
        };
        assert!(prepare_command_output_plan(settings, file_without_output).is_err());

        let shell_cmd = CommandOutputPreviewRequest {
            label: "ShellCmd".into(),
            prefix: String::new(),
            command: "cmd.exe /c echo {string}".into(),
            value: "x^2".into(),
            output_format: ExternalPreviewFormat::Html,
            output_mode: ExternalPreviewOutputMode::Memory,
            working_directory: None,
            work_root: None,
        };
        assert!(prepare_command_output_plan(settings, shell_cmd).is_err());
    }

    // Feature: メモリ出力コマンドの作業ディレクトリ検証
    // Scenario: UNC パス・相対パス・ファイルを拒否し、実在するローカルディレクトリと空指定のみ許可する
    // Given: 実在する一時ローカルディレクトリと一時ファイル
    // When: resolve_memory_working_dir に UNC パス・相対パス・ファイル・ローカルディレクトリ・None を渡す
    // Then: UNC・相対パス・ファイルは Err、ローカルディレクトリは正規化パス、None は一時ディレクトリを返す
    #[test]
    fn resolve_memory_working_dir_rejects_unc_and_accepts_local_directory() {
        use super::resolve_memory_working_dir;
        let dir = std::env::temp_dir().join(format!(
            "wasabipad-memory-workdir-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.txt");
        std::fs::write(&file, "x").unwrap();

        assert!(resolve_memory_working_dir(Some(r"\\attacker\share\dir")).is_err());
        assert!(resolve_memory_working_dir(Some("//attacker/share/dir")).is_err());
        assert!(resolve_memory_working_dir(Some("relative/dir")).is_err());
        assert!(resolve_memory_working_dir(Some(&file.to_string_lossy())).is_err());
        assert_eq!(
            resolve_memory_working_dir(Some(&dir.to_string_lossy())).unwrap(),
            dir.canonicalize().unwrap()
        );
        assert_eq!(
            resolve_memory_working_dir(None).unwrap(),
            std::env::temp_dir()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
