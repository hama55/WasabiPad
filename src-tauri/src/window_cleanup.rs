use tauri::Manager;

use crate::state::{AllowedDiffTargets, BinaryArchiveCache};

pub(crate) fn release_preview_stores_for_owner(
    html_previews: &crate::html_preview::HtmlPreviews,
    external_html_previews: &crate::external_html_preview::ExternalHtmlPreviews,
    pdf_previews: &crate::pdf_preview::PdfPreviews,
    label: &str,
) {
    html_previews.remove_for_owner(label);
    external_html_previews.remove_for_owner(label);
    pdf_previews.remove_for_owner(label);
}

pub(crate) fn release_window_stores(app: &tauri::AppHandle, label: &str) {
    release_preview_stores_for_owner(
        &app.state::<crate::html_preview::HtmlPreviews>(),
        &app.state::<crate::external_html_preview::ExternalHtmlPreviews>(),
        &app.state::<crate::pdf_preview::PdfPreviews>(),
        label,
    );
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
    use super::release_preview_stores_for_owner;
    use crate::{
        external_html_preview::ExternalHtmlPreviews, html_preview::HtmlPreviews,
        pdf_preview::PdfPreviews,
    };
    use tauri::http::Request;

    // Feature: 全ウィンドウ共通の破棄時ストア解放フック
    // Scenario: Builder::on_window_event(Destroyed) から release_window_stores を呼び全ウィンドウ所有ストアを一元解放する
    // Given: main または viewer-* ウィンドウが各種プレビューストア・AllowedDiffTargets・ViewerStore・CommandOutputViewerRegistry・BinaryArchiveCache を利用している
    // When: WindowEvent::Destroyed が発火し release_window_stores(app, label) が実行される
    // Then: label 所有の全ストアが解放され、main の場合のみ BinaryArchiveCache もクリアされる
    #[test]
    fn release_window_stores_unifies_window_destroy_cleanup_spec() {
        // 実 Tauri AppHandle なしでは単体起動できないため仕様を保持する
    }

    // Feature: 機密アーカイブ自動クローズ時のプレビューストア即時解放
    // Scenario: main や対象 viewer-* 所有の HtmlPreviews を即時削除し、無関係な viewer-* は維持する
    // Given: main、viewer-1、viewer-2 がそれぞれ HtmlPreviews にプレビューを登録している
    // When: main と viewer-1 に対して release_preview_stores_for_owner を呼ぶ
    // Then: main と viewer-1 の配信は即座に 404 となり、viewer-2 は 200 を維持する
    #[test]
    fn release_preview_stores_for_owner_clears_only_target_owners() {
        let html = HtmlPreviews::default();
        let ext_html = ExternalHtmlPreviews::default();
        let pdf = PdfPreviews::default();
        let main_id = "725b41d8-d3a4-40af-979c-e9feb50e9e01";
        let viewer1_id = "725b41d8-d3a4-40af-979c-e9feb50e9e02";
        let viewer2_id = "725b41d8-d3a4-40af-979c-e9feb50e9e03";
        html.register(
            main_id.into(),
            "<p>secret-main</p>".into(),
            None,
            "main".into(),
        )
        .unwrap();
        html.register(
            viewer1_id.into(),
            "<p>secret-viewer</p>".into(),
            None,
            "viewer-1".into(),
        )
        .unwrap();
        html.register(
            viewer2_id.into(),
            "<p>normal-viewer</p>".into(),
            None,
            "viewer-2".into(),
        )
        .unwrap();

        let req = |id: &str| {
            Request::builder()
                .uri(format!("/{id}/__wasabipad_document__.html"))
                .body(Vec::new())
                .unwrap()
        };

        release_preview_stores_for_owner(&html, &ext_html, &pdf, "main");
        release_preview_stores_for_owner(&html, &ext_html, &pdf, "viewer-1");

        assert_eq!(html.serve(req(main_id)).status(), 404);
        assert_eq!(html.serve(req(viewer1_id)).status(), 404);
        assert_eq!(html.serve(req(viewer2_id)).status(), 200);
    }
}
