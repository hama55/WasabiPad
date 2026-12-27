// WasabiPad コア: UI非依存の文書モデルと編集エンジン。
// buffer/hugebuf/fileio が seek_read+overlay の省メモリ文書を、undo が編集履歴を、
// doc が Tauri/GUI から叩く高レベルAPI(可視行取得・編集・検索・保存)を提供する。
mod address_path;
mod archive;
mod archive_ops;
mod archive_port;
mod atomic_file;
mod binary_preview;
mod bookmarks;
mod buffer;
mod command_security;
mod diff_preview;
mod doc;
mod document_assets;
mod document_source;
mod document_types;
mod editing;
mod encoding;
mod external_command;
mod fileio;
mod filename;
mod folder;
mod fuzzy;
mod git_preview;
mod huge_search;
mod hugebuf;
mod launcher;
mod link;
mod merge;
pub mod office_preview;
mod preview_cache;
mod primitives;
mod protocol;
mod search;
mod search_replace;
mod settings;
mod settings_policy;
mod sevenz;
mod sqlite_preview;
mod undo;
mod workspace_ops;
mod workspace_search;
mod xlstext;
mod ziptext;

pub use address_path::{resolve_address_bar_path, strip_surrounding_quotes};
pub use atomic_file::atomic_write;
pub use binary_preview::{
    probe_file_binary, read_file_binary_chunk, search_bytes_binary, search_file_binary,
    slice_binary_chunk, BinaryPreviewInfo, BinaryPreviewSourceKind, MAX_BINARY_ARCHIVE_BYTES,
    MAX_BINARY_CHUNK_BYTES, MAX_BINARY_SEARCH_NEEDLE_BYTES,
};
pub use bookmarks::{load as load_bookmarks, save as save_bookmarks, Node as BookmarkNode};
pub use buffer::TextSnapshot;
pub use command_security::{ensure_non_shell_preview_executable, parse_external_preview_arguments};
pub use diff_preview::{
    compute_text_diff, diff_byte_slices, diff_document_with_file, DiffHunk, DiffLineKind,
    DiffPreviewStatus, DiffRow, TextDiffResult, MAX_DIFF_FILE_BYTES,
};
pub use doc::{
    AckExternalPlan, ArchiveAssetReadPlan, ArchiveListPlan, ClosedConfidentialArchives, Doc,
    DocInfo, EditManyItem, EditManyResult, EditResult, ExternalCheck, ExternalMergeChange,
    ExternalMergeContextLine, ExternalMergePlan, ExternalMergePreview, ExternalPollLoaded,
    ExternalPollPlan, FindCursor, FindOutcome, FindResult, FolderEntry, LoadedAckExternal,
    LoadedReload, MarkdownFenceChar, MarkdownFenceState, OpenAs, PosC, PreparedExternalMerge,
    ReloadPlan, ReplaceChunkResult, SaveOutcome, WorkspaceSearchResult,
};
pub use document_assets::FileAssetReadPlan;
pub use document_source::equivalent_existing_path;
pub use document_types::{
    DocFindOutcome, DocFindProgress, DocSearchAllBatch, DocSearchAllOutcome, DocSearchHit,
    DocSearchOptions, DocumentIndexProgress, DocumentSaveProgress, SaveProgressPhase,
};
pub use external_command::{
    expand_registered_template, prepare_external_command, ExternalCommandRequest,
    PreparedExternalCommand,
};
pub use fileio::{is_load_cancelled, Encoding, EncodingId, Eol, LOAD_CANCELLED_ERROR};
pub use filename::{next_available_path, validate_windows_file_name};
pub use folder::{tree_metadata, TreeMetadata};
pub use git_preview::{
    commit_git_file, commit_git_files, read_git_branches, read_git_diff, read_git_file_branches,
    read_git_file_commit_text_diff, read_git_file_history, read_git_file_worktree_status,
    read_git_file_worktree_text_diff, read_git_files, read_git_history, read_git_text_diff,
    read_git_worktree_diff, read_git_worktree_files, read_git_worktree_text_diff,
    resolve_git_file_target, resolve_git_worktree_file, GitBranch, GitChangedFile, GitCommit,
    GitCommitResult, GitFileCommit, GitFileDiff, GitFileHistory, GitFileTarget, GitHistory,
};
pub use huge_search::{find_all_in_range_snapshot, find_in_snapshot, search_all_in_snapshot};
pub use hugebuf::BackgroundIndexer;
pub use launcher::{explorer_raw_arg, is_external_url, open_external_url_with};
#[cfg(target_os = "windows")]
pub use launcher::{prepare_browser_launch, BrowserLaunchPlan};
pub use link::{resolve_workspace_entry_path, resolve_workspace_path_string};
pub use office_preview::{
    office_kind_for_extension, office_kind_for_path, parse_office_document, ExcelCell,
    ExcelMergeRange, ExcelRow, ExcelSheetMeta, ExcelSheetVisibility, OfficeBlock, OfficeContent,
    OfficeError, OfficeExcelSheetChunk, OfficeExcelWorkbook, OfficeKind, OfficeNoteItem,
    OfficePowerPointPresentation, OfficePreview, OfficeSearchMatch, OfficeSearchOutcome,
    OfficeSearchQuery, OfficeSearchScope, OfficeSearchTarget, OfficeSlide, OfficeSlideBounds,
    OfficeSlideElement, OfficeTableCell, OfficeTableRow, OfficeTextRun, OfficeWordDocument,
    ParsedOfficeDocument, WordPageLayout, MAX_OFFICE_FILE_BYTES,
};
pub use preview_cache::PreviewCache;
pub use protocol::{
    ERR_DOCUMENT_NOT_FOUND, ERR_DOCUMENT_OPEN_CANCELLED, ERR_EXTERNAL_MERGE_RETRY,
    EVENT_DOCUMENT_INDEX_PROGRESS, EVENT_DOCUMENT_LOAD_PROGRESS, EVENT_DOCUMENT_SAVE_PROGRESS,
    EVENT_DOC_FIND_PROGRESS, EVENT_DOC_SEARCH_ALL_BATCH, EVENT_EXTERNAL_WINDOW_REQUEST,
    EVENT_VIEWER_FIND, EVENT_VIEWER_UPDATE, EVENT_WORKSPACE_SEARCH_BATCH,
};
pub use settings::{
    app_data_root, load as load_settings, parse_authorized_settings, update as update_setting,
    AuthorizedExternalPreviewAdapter, AuthorizedRegisteredCommand, AuthorizedSettingsSnapshot,
    VIEWER_ALLOWED_SETTING_KEYS,
};
pub use settings_policy::{
    resolve_validated_preview_cache_optional, validate_external_preview_adapter_against_settings,
    validate_external_preview_cleanup_roots_against_settings,
    validate_external_preview_request_against_settings,
    validate_preview_cache_directory_against_settings,
    validate_registered_command_against_settings,
    validate_registered_command_preview_against_settings,
};
pub use sqlite_preview::{
    is_sqlite_preview_eligible, read_sqlite_preview, SqliteCell, SqliteObject, SqlitePreview,
};
pub use workspace_ops::{
    copy_workspace_entry_no_overwrite, create_folder as create_folder_in_root,
};
pub use workspace_search::{
    search_workspace, FileNameMatchMode, SearchOptions, WorkspaceSearchOutcome,
};
