// WasabiPad Tauri backend — wasabipad-core を薄くラップするコマンド層。
// 文書本体は core::Doc が所有し、フロントへは可視スライスだけを渡す (全文は渡さない)。

mod access;
mod commands;
mod external_html_preview;
pub(crate) use wasabipad_external_preview as external_preview_runner;
mod html_preview;
mod instance;
mod ipc_error;
mod office_preview;
mod os_util;
mod pdf_preview;
mod preview_store;
mod state;
mod viewer;
mod window_cleanup;

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::Manager;
use wasabipad_core::Doc;

use commands::{
    binary, diff, document, external_preview, git, office, preview_protocol, search, sqlite,
    system, viewer as viewer_commands,
};
use instance::{forward_to_latest_instance, parse_window_request, InstanceServer};
use state::{DocState, DocumentOpenGeneration};
use viewer::{FindShortcutGuard, ViewerStore};

pub fn run() {
    let initial_request = match parse_window_request(std::env::args().skip(1)) {
        Ok(request) => request,
        Err(error) => {
            eprintln!("WasabiPadの起動引数を解釈できません: {error}");
            return;
        }
    };
    if !initial_request.secondary
        && initial_request.path.is_some()
        && forward_to_latest_instance(&initial_request)
    {
        return;
    }

    let instance_server = match InstanceServer::new() {
        Ok(server) => server,
        Err(error) => {
            eprintln!(
                "WasabiPadのインスタンス受付を初期化できないため転送無効で起動します: {error}"
            );
            InstanceServer::disabled()
        }
    };
    let app = match tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Mutex::new(DocState(Doc::empty())))
        .manage(DocumentOpenGeneration::default())
        .manage(state::ConfidentialArchiveGeneration::default())
        .manage(ViewerStore(Mutex::new(HashMap::new())))
        .manage(external_preview_runner::ExternalPreviewOperations::default())
        .manage(html_preview::HtmlPreviews::default())
        .manage(external_html_preview::ExternalHtmlPreviews::default())
        .manage(pdf_preview::PdfPreviews::default())
        .manage(office_preview::OfficeSessionStore::default())
        .manage(state::BinaryArchiveCache::default())
        .manage(state::AllowedDiffTargets::default())
        .register_asynchronous_uri_scheme_protocol("wasabi-html", |context, request, responder| {
            let app = context.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(app.state::<html_preview::HtmlPreviews>().serve(request));
            });
        })
        .register_asynchronous_uri_scheme_protocol("wasabi-ext", |context, request, responder| {
            let app = context.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(
                    app.state::<external_html_preview::ExternalHtmlPreviews>()
                        .serve(request),
                );
            });
        })
        .register_asynchronous_uri_scheme_protocol("wasabi-pdf", |context, request, responder| {
            let app = context.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(app.state::<pdf_preview::PdfPreviews>().serve(request));
            });
        })
        .manage(FindShortcutGuard::default())
        .manage(search::SearchCancel::default())
        .manage(search::DocFindCancel::default())
        .manage(search::DocSearchAllCancel::default())
        .manage(viewer::CommandOutputViewerRegistry::default())
        .manage(instance_server)
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window_cleanup::release_window_stores(window.app_handle(), window.label());
            }
        })
        .setup(|app| {
            app.state::<InstanceServer>().start(app.handle());
            if let Some(window) = app.get_webview_window("main") {
                viewer::install_find_shortcut_guard(
                    &window,
                    app.state::<FindShortcutGuard>().0.clone(),
                );
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            document::open_path,
            document::cancel_document_open,
            document::new_doc,
            document::close_doc,
            document::lines,
            document::line_char_len,
            document::markdown_fence_state_before,
            document::select_entry,
            document::list_archive_entries,
            document::set_archive_password,
            document::list_folder_entries,
            document::folder_metadata,
            document::resolve_address_bar_path,
            document::resolve_workspace_path,
            search::workspace_search,
            search::workspace_search_cancel,
            document::create_note,
            document::create_folder,
            document::rename_entry,
            document::move_entry,
            document::copy_entry,
            document::copy_entry_as,
            document::move_entry_as,
            document::delete_entry,
            document::delete_entry_without_backup,
            document::restore_deleted_entry,
            document::save_pasted_image,
            document::save_diagram_image,
            document::finish_diagram_assets,
            document::read_diagram_asset,
            document::apply_diagram_edit,
            document::cleanup_unused_images,
            document::read_archive_asset,
            document::read_file_asset,
            document::preview_cache_info,
            document::clear_preview_cache,
            system::reveal_in_explorer,
            system::open_in_other_app,
            system::open_in_default_browser,
            system::open_external_url,
            system::run_external_command,
            external_preview::open_command_output_preview,
            preview_protocol::register_html_preview,
            preview_protocol::release_html_preview,
            preview_protocol::register_external_html_preview,
            preview_protocol::release_external_html_preview,
            preview_protocol::register_pdf_preview,
            preview_protocol::release_pdf_preview,
            external_preview::external_preview_resolve,
            external_preview::external_preview_generate,
            external_preview::external_preview_save,
            external_preview::external_preview_cancel,
            external_preview::external_preview_cleanup,
            external_preview::external_preview_discard,
            external_preview::external_preview_cleanup_all,
            external_preview::external_preview_cleanup_stale,
            document::edit,
            document::list_confidential_archives,
            document::close_confidential_archives,
            document::edit_many,
            document::undo,
            document::redo,
            document::find,
            document::find_all_in_range,
            document::find_step,
            document::doc_find,
            document::doc_find_cancel,
            document::doc_search_all,
            document::doc_search_all_cancel,
            document::replace_all_chunk,
            document::replace_all_cancel,
            document::save_file,
            document::poll_external,
            document::reload_from_disk,
            document::ack_external,
            document::external_merge_preview,
            document::merge_external,
            document::reload_with_encoding,
            document::set_encoding,
            document::set_eol,
            system::load_bookmarks,
            system::save_bookmarks,
            system::load_settings,
            system::update_setting,
            system::path_is_directory,
            system::next_memo_path,
            system::launch_new_instance,
            system::initial_window_request,
            system::take_pending_window_requests,
            viewer_commands::open_viewer,
            viewer_commands::set_inline_preview_focus,
            viewer_commands::take_viewer_payload,
            viewer_commands::update_viewer,
            viewer_commands::close_viewer,
            binary::probe_binary_preview,
            binary::read_binary_chunk,
            binary::search_binary_preview,
            diff::pick_diff_target_file,
            diff::set_diff_target_entry,
            diff::diff_text_with_file,
            sqlite::probe_sqlite_preview,
            sqlite::read_sqlite_preview,
            office::read_office_preview,
            office::read_office_sheet_range,
            office::read_office_media,
            office::search_office_preview,
            office::release_office_session,
            git::read_git_history,
            git::read_git_branches,
            git::resolve_git_worktree_file,
            git::read_git_worktree_files,
            git::read_git_worktree_diff,
            git::read_git_worktree_text_diff,
            git::read_git_text_diff,
            git::read_git_files,
            git::read_git_diff,
            git::commit_git_files,
            git::commit_git_file,
            git::resolve_git_file_target,
            git::read_git_file_branches,
            git::read_git_file_history,
            git::read_git_file_worktree_status,
            git::read_git_file_worktree_text_diff,
            git::read_git_file_commit_text_diff,
        ])
        .build(tauri::generate_context!())
    {
        Ok(app) => app,
        Err(error) => {
            eprintln!("WasabiPadの起動準備に失敗しました: {error}");
            return;
        }
    };
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            window_cleanup::release_all_stores_on_exit(app);
        }
    });
}
