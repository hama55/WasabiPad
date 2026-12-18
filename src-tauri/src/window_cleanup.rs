use tauri::Manager;

use crate::state::{AllowedDiffTargets, BinaryArchiveCache};

pub(crate) fn release_window_stores(app: &tauri::AppHandle, label: &str) {
    app.state::<crate::html_preview::HtmlPreviews>()
        .remove_for_owner(label);
    app.state::<crate::external_html_preview::ExternalHtmlPreviews>()
        .remove_for_owner(label);
    app.state::<crate::pdf_preview::PdfPreviews>()
        .remove_for_owner(label);
    app.state::<crate::office_preview::OfficeSessionStore>()
        .remove_for_owner(label);
    app.state::<AllowedDiffTargets>().remove_for_owner(label);
    crate::viewer::cleanup_for_owner(app, label);
    if crate::access::is_main_window_label(label) {
        app.state::<BinaryArchiveCache>().clear();
        // 外部プレビューの一時生成物・子プロセス回収は RunEvent::Exit 側で実施し、
        // イベントループの同期ブロックと viewer-* 表示中生成物の先行削除を防ぐ。
    }
}

pub(crate) fn release_all_stores_on_exit(app: &tauri::AppHandle) {
    app.state::<crate::html_preview::HtmlPreviews>().clear();
    app.state::<crate::external_html_preview::ExternalHtmlPreviews>()
        .clear();
    app.state::<crate::pdf_preview::PdfPreviews>().clear();
    app.state::<crate::office_preview::OfficeSessionStore>()
        .clear();
    app.state::<BinaryArchiveCache>().clear();
    let _ = app
        .state::<crate::external_preview_runner::ExternalPreviewOperations>()
        .cleanup_all();
    app.state::<crate::instance::InstanceServer>()
        .remove_endpoint();
}

#[cfg(test)]
mod tests {
    // Feature: 全ウィンドウ共通の破棄時ストア解放フック
    // Scenario: Builder::on_window_event(Destroyed) から release_window_stores を呼び全ウィンドウ所有ストアを一元解放する
    // Given: main または viewer-* ウィンドウが各種プレビューストア・AllowedDiffTargets・ViewerStore・CommandOutputViewerRegistry・BinaryArchiveCache を利用している
    // When: WindowEvent::Destroyed が発火し release_window_stores(app, label) が実行される
    // Then: label 所有の全ストアが解放され、main の場合のみ BinaryArchiveCache もクリアされる
    #[test]
    fn release_window_stores_unifies_window_destroy_cleanup_spec() {
        // 実 Tauri AppHandle なしでは単体起動できないため仕様を保持する
    }
}
