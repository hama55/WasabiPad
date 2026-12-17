use std::path::PathBuf;

use tauri::{AppHandle, Manager};

use crate::access::{self, resolve_authorized_source_path};
use crate::external_preview_runner;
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

#[tauri::command]
pub(crate) async fn open_command_output_preview(
    request: CommandOutputPreviewRequest,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<String, String> {
    access::require_main_window(&window)?;
    if request.value.contains('\0') || request.value.trim().is_empty() {
        return Err("対象文字列が空または不正です".to_string());
    }
    let settings_json = wasabipad_core::load_settings().map_err(|error| error.to_string())?;
    access::validate_registered_command_preview_against_settings(
        &settings_json,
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
        .ok_or_else(|| "コマンドが空です".to_string())?;
    access::ensure_non_shell_preview_executable(executable)?;
    let args_template = args_template.to_vec();
    if !args_template.iter().any(|arg| arg.contains("{string}")) {
        return Err("コマンド出力プレビューの引数には {string} を含めてください".to_string());
    }
    let has_output = args_template.iter().any(|arg| arg.contains("{output}"));
    match request.output_mode {
        external_preview_runner::ExternalPreviewOutputMode::Memory if has_output => {
            return Err("メモリ出力では {output} を使用できません".to_string());
        }
        external_preview_runner::ExternalPreviewOutputMode::File if !has_output => {
            return Err("ファイル出力の引数には {output} を含めてください".to_string());
        }
        _ => {}
    }

    let command_label = if request.label.trim().is_empty() {
        "コマンド出力プレビュー".to_string()
    } else {
        request.label.trim().to_string()
    };
    let title = format_command_output_title(&command_label, &request.value);
    let request_id = format!(
        "cmd-output-{}",
        COMMAND_OUTPUT_REQUEST_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    let viewer_label = viewer::open_command_output_viewer(
        title,
        command_label.clone(),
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
            viewer::update_command_output_viewer(
                &viewer_label,
                &app,
                ViewerFormat::Html,
                None,
                CommandOutputPreviewState::Error {
                    command_label,
                    message: error,
                    stderr: None,
                    stdout: None,
                },
            );
            return Ok(viewer_label);
        }
    };
    let runtime = operations.active_runtime(&request_id);
    let executable = std::path::PathBuf::from(executable);
    let value = request.value;
    let output_format = request.output_format;
    let output_mode = request.output_mode;
    let working_directory = request.working_directory;
    let work_root = request.work_root;
    let app_for_task = app.clone();
    let viewer_label_for_task = viewer_label.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = operations.guard(request_id.clone(), cancelled.clone());
        let viewer_format = match output_format {
            external_preview_runner::ExternalPreviewFormat::Html => ViewerFormat::Html,
            external_preview_runner::ExternalPreviewFormat::Svg => ViewerFormat::Image,
        };
        match output_mode {
            external_preview_runner::ExternalPreviewOutputMode::Memory => {
                let working_dir = working_directory
                    .as_deref()
                    .map(std::path::PathBuf::from)
                    .filter(|path| path.is_dir())
                    .unwrap_or_else(std::env::temp_dir);
                let resolved_args = args_template
                    .iter()
                    .map(|arg| replace_command_output_arg(arg, &value, None))
                    .collect::<Vec<_>>();
                match external_preview_runner::run_command_output_in_memory(
                    &executable,
                    &resolved_args,
                    &working_dir,
                    &cancelled,
                    runtime.as_ref(),
                ) {
                    Ok(bytes) => match operations.finish_command_memory_success(
                        &request_id,
                        &cancelled,
                        output_format,
                        bytes,
                    ) {
                        Ok(virtual_path) => {
                            viewer::update_command_output_viewer(
                                &viewer_label_for_task,
                                &app_for_task,
                                viewer_format,
                                Some(virtual_path),
                                CommandOutputPreviewState::Ready {
                                    command_label,
                                    output_format,
                                },
                            );
                        }
                        Err(message) => {
                            viewer::update_command_output_viewer(
                                &viewer_label_for_task,
                                &app_for_task,
                                ViewerFormat::Html,
                                None,
                                CommandOutputPreviewState::Error {
                                    command_label,
                                    message,
                                    stderr: None,
                                    stdout: None,
                                },
                            );
                        }
                    },
                    Err(failure) => {
                        viewer::update_command_output_viewer(
                            &viewer_label_for_task,
                            &app_for_task,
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
                }
            }
            external_preview_runner::ExternalPreviewOutputMode::File => {
                let root = work_root
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(external_preview_runner::default_work_root);
                match external_preview_runner::run_command_output_to_file(
                    &executable,
                    |output_path| {
                        let out_str = output_path.to_string_lossy();
                        args_template
                            .iter()
                            .map(|arg| replace_command_output_arg(arg, &value, Some(&out_str)))
                            .collect()
                    },
                    output_format,
                    &root,
                    &cancelled,
                    runtime.as_ref(),
                ) {
                    Ok(result) => match operations.finish_command_file_success(
                        &request_id,
                        &cancelled,
                        &result.output_path,
                        &root,
                    ) {
                        Ok(()) => {
                            if output_format == external_preview_runner::ExternalPreviewFormat::Svg {
                                access::allow_asset_scope_for_file(&app_for_task, &result.output_path);
                            }
                            let output_str = result.output_path.to_string_lossy().into_owned();
                            viewer::update_command_output_viewer(
                                &viewer_label_for_task,
                                &app_for_task,
                                viewer_format,
                                Some(output_str),
                                CommandOutputPreviewState::Ready {
                                    command_label,
                                    output_format,
                                },
                            );
                        }
                        Err(message) => {
                            viewer::update_command_output_viewer(
                                &viewer_label_for_task,
                                &app_for_task,
                                ViewerFormat::Html,
                                None,
                                CommandOutputPreviewState::Error {
                                    command_label,
                                    message,
                                    stderr: None,
                                    stdout: None,
                                },
                            );
                        }
                    },
                    Err(failure) => {
                        viewer::update_command_output_viewer(
                            &viewer_label_for_task,
                            &app_for_task,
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
                }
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
) -> Result<Option<external_preview_runner::ExternalPreviewResolved>, String> {
    access::require_main_window(&window)?;
    let settings = wasabipad_core::load_settings().map_err(|error| error.to_string())?;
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
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn external_preview_generate(
    request: external_preview_runner::ExternalPreviewRequest,
    displayed_output_path: Option<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
    operations: tauri::State<'_, external_preview_runner::ExternalPreviewOperations>,
) -> Result<String, String> {
    access::require_main_window(&window)?;
    if request
        .work_root
        .as_deref()
        .is_some_and(|root| root.trim().is_empty())
    {
        return Err("External preview work root cannot be empty.".to_owned());
    }
    let settings = wasabipad_core::load_settings().map_err(|error| error.to_string())?;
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
            return operations.finish_memory_session_success(
                &request.request_id,
                &cancelled,
                request.output_format,
                bytes,
                session_record,
                displayed_output_path.as_deref(),
            );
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
    .map_err(|error| format!("External preview generation failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn external_preview_save(
    input_path: String,
    output_path: String,
    output_format: external_preview_runner::ExternalPreviewFormat,
    overwrite: bool,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<external_preview_runner::ExternalPreviewSaveOutcome, String> {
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
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn external_preview_cancel(
    request_id: String,
    window: tauri::WebviewWindow,
    operations: tauri::State<'_, external_preview_runner::ExternalPreviewOperations>,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    operations.cancel(&request_id)
}

#[tauri::command]
pub(crate) async fn external_preview_cleanup(
    output_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        let output_path = PathBuf::from(output_path);
        operations.cleanup_retired_output(&output_path)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn external_preview_discard(
    output_path: String,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        let output_path = PathBuf::from(output_path);
        operations.discard_output(&output_path)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn external_preview_cleanup_all(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        operations.cleanup_all()
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn external_preview_cleanup_stale(
    work_roots: Vec<String>,
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<(), String> {
    access::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let settings_json = wasabipad_core::load_settings().map_err(|error| error.to_string())?;
        let validated_roots = access::validate_external_preview_cleanup_roots_against_settings(
            &settings_json,
            &work_roots,
        )?;
        let operations = app.state::<external_preview_runner::ExternalPreviewOperations>();
        let mut roots = vec![external_preview_runner::default_work_root()];
        roots.extend(validated_roots);
        operations.cleanup_stale_roots(&roots)
    })
    .await
    .map_err(|error| error.to_string())?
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
}
