// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OfficeExcelSheetChunk, OfficePreview } from "./api";
import { createOfficePreviewController, isAllowedOfficeExternalUrl, type OfficePreviewPorts } from "./viewer-office";

function makeHosts() {
  const host = document.createElement("div");
  const summary = document.createElement("div");
  document.body.append(host, summary);
  return { host, summary };
}

function makePorts(overrides: Partial<OfficePreviewPorts> = {}): OfficePreviewPorts {
  return {
    readPreview: vi.fn(),
    readSheetRange: vi.fn(),
    readMedia: vi.fn(),
    releaseSession: vi.fn().mockResolvedValue(undefined),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    createObjectUrl: vi.fn((_bytes, mime) => `blob:mock/${mime}`),
    revokeObjectUrl: vi.fn(),
    ...overrides,
  };
}

describe("Feature: OfficeプレビューUI", () => {
  afterEach(() => document.body.replaceChildren());

  // Scenario: HTTP/HTTPS 以外のリンクスキームを遮断する
  // Given: https / http / javascript / file の URL
  // When: isAllowedOfficeExternalUrl で検証する
  // Then: http と https のみ許可される
  it("Scenario: HTTP/HTTPS 以外の外部リンクを許可しない", () => {
    expect(isAllowedOfficeExternalUrl("https://example.com")).toBe(true);
    expect(isAllowedOfficeExternalUrl("http://example.com/a")).toBe(true);
    expect(isAllowedOfficeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedOfficeExternalUrl("file:///C:/secret.txt")).toBe(false);
  });

  // Scenario: Word の見出し・画像・リンク・脚注を描画し破棄時にセッションとBlob URLを解放する
  // Given: Word 構造化データと画像バイナリを返すポート
  // When: load() で表示し、HTTPSリンクをクリックして dispose() する
  // Then: DOM に安全に描画され、外部ブラウザ起動・Blob URL 解放・セッション解放が呼ばれる
  it("Scenario: Word描画・外部リンク起動・破棄時リソース解放を行う", async () => {
    const { host, summary } = makeHosts();
    const preview: OfficePreview = {
      sessionId: "sess-word-1",
      officeKind: "word",
      warnings: [],
      content: {
        kind: "word",
        document: {
          blocks: [
            { kind: "heading", level: 1, runs: [{ text: "仕様書", bold: true, italic: false, underline: false, strike: false, linkUrl: null, noteRef: null }] },
            {
              kind: "paragraph",
              runs: [
                { text: "詳細", bold: false, italic: false, underline: false, strike: false, linkUrl: "https://example.com/spec", noteRef: "[1]" },
                { text: "危険", bold: false, italic: false, underline: false, strike: false, linkUrl: "javascript:alert(1)", noteRef: null },
              ],
            },
            { kind: "image", mediaId: "img1", mimeType: "image/png", alt: "図1" },
            { kind: "unsupported", label: "[画像: chart.emf (未対応形式)]" },
          ],
          footnotes: [{ id: "1", label: "脚注 1", blocks: [{ kind: "paragraph", runs: [{ text: "補足説明", bold: false, italic: false, underline: false, strike: false, linkUrl: null, noteRef: null }] }] }],
          endnotes: [],
        },
      },
    };
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      readMedia: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer),
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\spec.docx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    await Promise.resolve();

    expect(host.querySelector("h1")?.textContent).toBe("仕様書");
    const links = host.querySelectorAll<HTMLAnchorElement>("a.office-link");
    expect(links).toHaveLength(1);
    links[0].click();
    expect(ports.openExternalUrl).toHaveBeenCalledWith("https://example.com/spec");
    expect(host.querySelector(".office-unsupported")?.textContent).toContain("chart.emf");
    expect(host.querySelector(".office-notes-section")?.textContent).toContain("補足説明");
    expect(host.querySelector<HTMLImageElement>("img.office-image")?.src).toBe("blob:mock/image/png");

    controller.dispose();
    expect(ports.revokeObjectUrl).toHaveBeenCalledWith("blob:mock/image/png");
    expect(ports.releaseSession).toHaveBeenCalledWith("sess-word-1");
  });

  // Scenario: Excel の非表示シート切替と200行チャンク段階読込を行う
  // Given: 2シート（うち1つ非表示）と450行のシートを返すポート
  // When: 次の200行と非表示シートタブをクリックする
  // Then: readSheetRange が正しいオフセット・シート番号で呼ばれDOMが更新される
  it("Scenario: Excelシート切替と段階読込チャンク遷移を行う", async () => {
    const { host, summary } = makeHosts();
    const initialChunk: OfficeExcelSheetChunk = {
      sheetIndex: 0,
      rowStart: 0,
      rowCount: 200,
      colStart: 0,
      colCount: 2,
      totalRows: 450,
      totalCols: 2,
      rows: [{ rowIndex: 0, cells: [{ col: 0, text: "A1値", formula: null, isUncachedFormula: false, wrapText: false, bold: true, align: null }] }],
      merges: [],
      warnings: [],
      truncated: false,
    };
    const nextChunk: OfficeExcelSheetChunk = {
      ...initialChunk,
      rowStart: 200,
      rows: [{ rowIndex: 200, cells: [{ col: 0, text: "A201値", formula: null, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
    };
    const hiddenChunk: OfficeExcelSheetChunk = {
      sheetIndex: 1,
      rowStart: 0,
      rowCount: 1,
      colStart: 0,
      colCount: 1,
      totalRows: 1,
      totalCols: 1,
      rows: [{ rowIndex: 0, cells: [{ col: 0, text: "秘密シート値", formula: null, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
      merges: [],
      warnings: [],
      truncated: false,
    };
    const preview: OfficePreview = {
      sessionId: "sess-xls-1",
      officeKind: "excel",
      warnings: [],
      content: {
        kind: "excel",
        workbook: {
          sheets: [
            { index: 0, name: "売上", visibility: "visible" },
            { index: 1, name: "計算用", visibility: "hidden" },
          ],
          initialSheet: initialChunk,
        },
      },
    };
    const readSheetRange = vi.fn()
      .mockResolvedValueOnce(nextChunk)
      .mockResolvedValueOnce(hiddenChunk);
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      readSheetRange,
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\book.xlsx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    const tabs = host.querySelectorAll<HTMLButtonElement>(".office-sheet-tab");
    expect(tabs[1].textContent).toContain("(非表示)");

    const nextBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "次の200行")!;
    nextBtn.click();
    await vi.waitFor(() => expect(host.textContent).toContain("A201値"));
    expect(readSheetRange).toHaveBeenCalledWith("sess-xls-1", 0, 200, 200, 0, 100);

    tabs[1].click();
    await vi.waitFor(() => expect(host.textContent).toContain("秘密シート値"));
    expect(readSheetRange).toHaveBeenCalledWith("sess-xls-1", 1, 0, 200, 0, 100);
    controller.dispose();
  });

  // Scenario: PowerPoint の目次・スライドカード・非表示マーク・発表者ノートを描画する
  // Given: 2スライド（うち1つ非表示・発表者ノート付き）を返すポート
  // When: load() を実行する
  // Then: 上部目次とスライドカード・発表者ノートが描画される
  it("Scenario: PowerPoint目次・カード一覧・発表者ノートを描画する", async () => {
    const { host, summary } = makeHosts();
    const preview: OfficePreview = {
      sessionId: "sess-ppt-1",
      officeKind: "powerpoint",
      warnings: [],
      content: {
        kind: "powerPoint",
        presentation: {
          slides: [
            {
              slideNumber: 1,
              title: "導入",
              hidden: false,
              blocks: [{ kind: "heading", level: 2, runs: [{ text: "導入", bold: true, italic: false, underline: false, strike: false, linkUrl: null, noteRef: null }] }],
              notes: ["スピーカー用メモ"],
            },
            {
              slideNumber: 2,
              title: "",
              hidden: true,
              blocks: [],
              notes: [],
            },
          ],
        },
      },
    };
    const ports = makePorts({ readPreview: vi.fn().mockResolvedValue(preview) });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\deck.pptx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    expect(host.querySelectorAll(".office-ppt-toc-item")).toHaveLength(2);
    expect(host.querySelectorAll(".office-slide-card")).toHaveLength(2);
    expect(host.querySelector(".office-slide-notes")?.textContent).toContain("スピーカー用メモ");
    expect(host.querySelectorAll(".office-slide-header")[1].textContent).toContain("非表示");
    controller.dispose();
  });

  // Scenario: 暗号化エラー時にメッセージと再読み込みボタンを表示する
  // Given: readPreview がパスワード保護エラーで失敗する
  // When: load() を実行する
  // Then: エラー表示と再読み込みボタンが描画される
  it("Scenario: 読み込みエラー時にメッセージと再読み込みボタンを表示する", async () => {
    const { host, summary } = makeHosts();
    const ports = makePorts({
      readPreview: vi.fn().mockRejectedValue(new Error("パスワードで保護されたOfficeファイルはプレビューできません")),
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\secret.docx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    expect(host.querySelector(".office-error-message")?.textContent).toContain("パスワードで保護");
    expect(summary.classList.contains("warning")).toBe(true);
    controller.dispose();
  });
});
