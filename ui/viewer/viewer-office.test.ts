// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OfficeExcelSheetChunk, OfficePreview, OfficeSearchOutcome } from "../api";
import { runFindForTarget } from "../shared/commands";
import { createOfficePreviewController, isAllowedOfficeExternalUrl, type OfficePreviewPorts } from "./viewer-office";
import { measureTextWidth } from "./viewer-office-helpers";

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
    searchOffice: vi.fn().mockResolvedValue({
      matches: [],
      totalMatches: 0,
      truncated: false,
      patternError: null,
    } satisfies OfficeSearchOutcome),
    releaseSession: vi.fn().mockResolvedValue(undefined),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    createObjectUrl: vi.fn((_bytes, mime) => `blob:mock/${mime}`),
    revokeObjectUrl: vi.fn(),
    ...overrides,
  };
}

const DEFAULT_WORD_LAYOUT = {
  widthPx: 794,
  heightPx: 1123,
  marginTopPx: 96,
  marginRightPx: 96,
  marginBottomPx: 96,
  marginLeftPx: 96,
  landscape: false,
};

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

  // Scenario: Word の用紙幅フレーム・見出し・画像・リンク・脚注を描画し破棄時にセッションとBlob URLを解放する
  // Given: Word 構造化データ（用紙レイアウト付き）と画像バイナリを返すポート
  // When: load() で表示し、HTTPSリンクをクリックして dispose() する
  // Then: 用紙幅 CSS 変数が設定され、DOM に安全に描画され、外部ブラウザ起動・Blob URL 解放・セッション解放が呼ばれる
  it("Scenario: Word用紙幅フレーム描画・外部リンク起動・破棄時リソース解放を行う", async () => {
    const { host, summary } = makeHosts();
    const preview: OfficePreview = {
      sessionId: "sess-word-1",
      officeKind: "word",
      warnings: [],
      content: {
        kind: "word",
        document: {
          pageLayout: { ...DEFAULT_WORD_LAYOUT, widthPx: 1123, heightPx: 794, landscape: true },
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

    const page = host.querySelector<HTMLElement>(".office-word-page")!;
    expect(page.style.getPropertyValue("--office-page-width")).toBe("1123px");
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

  // Scenario: Excel の非表示シート切替・段階読込・初期列幅反映・D&Dリサイズ・自動幅調整を行う
  // Given: 2シート（うち1つ非表示）と初期列幅 colWidths=[180, null] を含むワークブック
  // When: 列境界をドラッグ・ダブルクリックし、チャンク移動・シート切替を行う
  // Then: 初期幅が反映され、ドラッグ後の幅がチャンク遷移でも維持され、自動幅調整で結合セルを除外する
  it("Scenario: Excelシート切替・段階読込・列幅D&D調整と自動幅調整を行う", async () => {
    const { host, summary } = makeHosts();
    const initialChunk: OfficeExcelSheetChunk = {
      sheetIndex: 0,
      rowStart: 0,
      rowCount: 200,
      colStart: 0,
      colCount: 2,
      totalRows: 450,
      totalCols: 2,
      defaultColWidth: 110,
      colWidths: [180, null],
      rows: [
        {
          rowIndex: 0,
          cells: [
            { col: 0, text: "A1値", formula: null, isUncachedFormula: false, wrapText: false, bold: true, align: null },
            { col: 1, text: "B1", formula: null, isUncachedFormula: false, wrapText: false, bold: false, align: null },
          ],
        },
      ],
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
      defaultColWidth: null,
      colWidths: [null],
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
    const cols = host.querySelectorAll<HTMLTableColElement>("colgroup col[data-excel-col]");
    expect(cols[0].style.width).toBe("180px");
    expect(cols[1].style.width).toBe("110px");

    const handle0 = host.querySelector<HTMLElement>('thead th[data-excel-col="0"] .office-col-resize-handle')!;
    handle0.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 100, bubbles: true }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 140 }));
    window.dispatchEvent(new MouseEvent("pointerup"));
    expect(cols[0].style.width).toBe("220px");

    // チャンク遷移後もシート0の調整列幅を維持する
    const nextBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "次の200行")!;
    nextBtn.click();
    await vi.waitFor(() => expect(host.textContent).toContain("A201値"));
    expect(readSheetRange).toHaveBeenCalledWith("sess-xls-1", 0, 200, 200, 0, 100);
    expect(host.querySelector<HTMLTableColElement>('colgroup col[data-excel-col="0"]')?.style.width).toBe("220px");

    // ダブルクリックで自動幅調整する
    const handle0After = host.querySelector<HTMLElement>('thead th[data-excel-col="0"] .office-col-resize-handle')!;
    handle0After.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(Number.parseInt(host.querySelector<HTMLTableColElement>('colgroup col[data-excel-col="0"]')?.style.width ?? "0", 10)).toBeGreaterThanOrEqual(48);

    const tabs = host.querySelectorAll<HTMLButtonElement>(".office-sheet-tab");
    expect(tabs[1].textContent).toContain("(非表示)");
    tabs[1].click();
    await vi.waitFor(() => expect(host.textContent).toContain("秘密シート値"));
    expect(readSheetRange).toHaveBeenCalledWith("sess-xls-1", 1, 0, 200, 0, 100);
    controller.dispose();
  });

  // Scenario: PowerPoint のスライド座標配置・自動フォールバック・テキスト表示切替と検索ハイライト維持
  // Given: 座標ありスライド1と座標欠損スライド2を含む PowerPoint と検索結果
  // When: load() し、検索を実行してから「テキスト表示」へ切り替える
  // Then: スライド1は座標ステージ、スライド2はフォールバック描画され、切替後も検索ハイライトが維持される
  it("Scenario: PowerPoint座標配置・自動フォールバック・テキスト表示切替を行う", async () => {
    const { host, summary } = makeHosts();
    const preview: OfficePreview = {
      sessionId: "sess-ppt-1",
      officeKind: "powerpoint",
      warnings: [],
      content: {
        kind: "powerPoint",
        presentation: {
          slideWidthEmu: 12_192_000,
          slideHeightEmu: 6_858_000,
          slides: [
            {
              slideNumber: 1,
              title: "導入",
              hidden: false,
              elements: [
                {
                  elementIndex: 0,
                  bounds: { xEmu: 1_219_200, yEmu: 685_800, widthEmu: 9_753_600, heightEmu: 1_371_600 },
                  blocks: [{ kind: "heading", level: 2, runs: [{ text: "導入タイトル", bold: true, italic: false, underline: false, strike: false, linkUrl: null, noteRef: null }] }],
                },
              ],
              notes: ["スピーカー用メモ"],
            },
            {
              slideNumber: 2,
              title: "",
              hidden: true,
              elements: [
                {
                  elementIndex: 0,
                  bounds: null,
                  blocks: [{ kind: "paragraph", runs: [{ text: "座標なし本文", bold: false, italic: false, underline: false, strike: false, linkUrl: null, noteRef: null }] }],
                },
              ],
              notes: [],
            },
          ],
        },
      },
    };
    const searchOffice = vi.fn().mockResolvedValue({
      matches: [
        {
          index: 0,
          location: "スライド 1: 導入",
          preview: "導入タイトル",
          matchStart: 0,
          matchLen: 2,
          hidden: false,
          target: { kind: "block", targetId: "ppt:0:e0:b0", charStart: 0, charLen: 2 },
        },
      ],
      totalMatches: 1,
      truncated: false,
      patternError: null,
    } satisfies OfficeSearchOutcome);
    const ports = makePorts({ readPreview: vi.fn().mockResolvedValue(preview), searchOffice });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\deck.pptx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    expect(host.querySelectorAll(".office-ppt-toc-item")).toHaveLength(2);
    expect(host.querySelectorAll(".office-ppt-stage")).toHaveLength(1);
    expect(host.querySelectorAll(".office-slide-header")[1].textContent).toContain("テキスト表示フォールバック");
    expect(host.querySelector(".office-slide-notes")?.textContent).toContain("スピーカー用メモ");

    // 検索実行後、テキスト表示へ切り替えてもハイライトを維持
    controller.openFind();
    const input = host.querySelector<HTMLInputElement>(".office-find-input")!;
    input.value = "導入";
    input.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(host.querySelectorAll("mark.office-search-hit")).toHaveLength(1));

    const textBtn = host.querySelector<HTMLButtonElement>('[data-ppt-mode="text"]')!;
    textBtn.click();
    expect(host.querySelectorAll(".office-ppt-stage")).toHaveLength(0);
    expect(host.querySelectorAll("mark.office-search-hit")).toHaveLength(1);
    controller.dispose();
  });

  // Scenario: Officeプレビュー検索で「すべて検索」フローティングパネルから Excel 別シート・未読込チャンクへジャンプする
  // Given: 2シートの Excel と「全シート」検索でシート2の行250がヒットするポート
  // When: 検索バーを開き、全シートへ切替えて「すべて検索」結果行をクリックする
  // Then: フローティングパネルに非表示バッジ付きで表示され、クリックでシート2の該当チャンクへ遷移・ハイライトされる
  it("Scenario: Officeプレビュー検索でExcel全シート切替・すべて検索パネルから未読込チャンクへジャンプする", async () => {
    const { host, summary } = makeHosts();
    const initialChunk: OfficeExcelSheetChunk = {
      sheetIndex: 0,
      rowStart: 0,
      rowCount: 1,
      colStart: 0,
      colCount: 1,
      totalRows: 1,
      totalCols: 1,
      defaultColWidth: null,
      colWidths: [null],
      rows: [{ rowIndex: 0, cells: [{ col: 0, text: "Sheet1", formula: null, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
      merges: [],
      warnings: [],
      truncated: false,
    };
    const targetChunk: OfficeExcelSheetChunk = {
      sheetIndex: 1,
      rowStart: 200,
      rowCount: 100,
      colStart: 0,
      colCount: 2,
      totalRows: 300,
      totalCols: 2,
      defaultColWidth: null,
      colWidths: [null, null],
      rows: [{ rowIndex: 249, cells: [{ col: 1, text: "FoundDeep", formula: null, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
      merges: [],
      warnings: [],
      truncated: false,
    };
    const preview: OfficePreview = {
      sessionId: "sess-xls-search",
      officeKind: "excel",
      warnings: [],
      content: {
        kind: "excel",
        workbook: {
          sheets: [
            { index: 0, name: "Sheet1", visibility: "visible" },
            { index: 1, name: "HiddenSheet", visibility: "hidden" },
          ],
          initialSheet: initialChunk,
        },
      },
    };
    const searchOffice = vi.fn().mockResolvedValue({
      matches: [
        {
          index: 0,
          location: "HiddenSheet!B250",
          preview: "FoundDeep",
          matchStart: 0,
          matchLen: 9,
          hidden: true,
          target: {
            kind: "excelCell",
            sheetIndex: 1,
            sheetName: "HiddenSheet",
            row: 249,
            col: 1,
            cellRef: "B250",
            charStart: 0,
            charLen: 9,
          },
        },
      ],
      totalMatches: 1,
      truncated: false,
      patternError: null,
    } satisfies OfficeSearchOutcome);
    const readSheetRange = vi.fn().mockResolvedValue(targetChunk);
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      readSheetRange,
      searchOffice,
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\search.xlsx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    controller.openFind();
    const scopeBtn = host.querySelector<HTMLButtonElement>(".office-find-scope")!;
    scopeBtn.click();
    expect(scopeBtn.dataset.officeSearchScope).toBe("all");

    const input = host.querySelector<HTMLInputElement>(".office-find-input")!;
    input.value = "FoundDeep";
    input.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(searchOffice).toHaveBeenCalled());

    // 入力直後の Enter で1件目をスキップせず 1/1 へジャンプする
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(host.querySelector(".office-find-count")?.textContent).toBe("1 / 1"));

    const allBtn = host.querySelector<HTMLButtonElement>(".office-find-all")!;
    allBtn.click();
    await vi.waitFor(() => expect(document.querySelector(".office-search-result")).not.toBeNull());
    expect(document.querySelector(".office-search-hidden-badge")?.textContent).toBe("非表示");

    document.querySelector<HTMLButtonElement>(".office-search-result")!.click();
    await vi.waitFor(() => expect(readSheetRange).toHaveBeenCalledWith("sess-xls-search", 1, 200, 200, 0, 100));
    await vi.waitFor(() => expect(host.querySelector("mark.office-search-hit-active")?.textContent).toBe("FoundDeep"));

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(host.querySelector<HTMLElement>(".office-findbar")?.hidden).toBe(true);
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

  // Scenario: プレビューペインへのフォーカス時に正規検索がプレビュー検索へ振り分けられる
  // Given: #preview-pane 内の要素
  // When: runFindForTarget を呼ぶ
  // Then: openPreviewFind が呼ばれ、エディタ検索・ファイルツリー検索は呼ばれない
  it("Scenario: プレビューペインでのCtrl+FをopenPreviewFindへ振り分ける", () => {
    const pane = document.createElement("div");
    pane.id = "preview-pane";
    const child = document.createElement("iframe");
    pane.appendChild(child);
    document.body.appendChild(pane);
    const openEditorSearch = vi.fn();
    const focusWorkspaceSearch = vi.fn();
    const openPreviewFind = vi.fn();

    runFindForTarget(child, { openEditorSearch, focusWorkspaceSearch, openPreviewFind });
    expect(openPreviewFind).toHaveBeenCalledTimes(1);
    expect(openEditorSearch).not.toHaveBeenCalled();
    expect(focusWorkspaceSearch).not.toHaveBeenCalled();
  });

  // Scenario: Excel 列ヘッダに未定義 CSS 変数が残っておらずテーマ変数で配色される
  // Given: ui/viewer.css の Office Preview セクション
  // When: CSS ルールを検査する
  // Then: --bg / --muted / --danger / --warn / --panel が存在せず、.office-excel-table thead th は --bg-side と --fg を使う
  it("Scenario: OfficeプレビューCSSが正規テーマ変数のみを使用しExcel列ヘッダが見えなくならない", () => {
    const css = readFileSync(resolve(process.cwd(), "ui/viewer.css"), "utf8");
    const officeCss = css.slice(css.indexOf("/* Office Preview */"));
    expect(officeCss).not.toMatch(/var\(--(?:bg|muted|danger|warn|panel)[,)]/);
    expect(officeCss).toMatch(/\.office-excel-table thead th\s*\{[^}]*background:\s*var\(--bg-side\)[^}]*color:\s*var\(--fg\)/);
  });

  // Scenario: Excel シート高速切替で古いシートのチャンク応答が最新シートを上書きしない
  // Given: 3 シートを持つ Excel プレビューで Sheet1/Sheet2 の readSheetRange が遅延応答する
  // When: Sheet1 をクリック直後に Sheet2 をクリックし、Sheet2 が先に解決してから Sheet1 が遅れて解決する
  // Then: 表示されるテーブルとアクティブタブは Sheet2 のまま維持される
  it("Scenario: Excelシート高速切替時に古いシートの遅延応答で最新シートを上書きしない", async () => {
    const { host, summary } = makeHosts();
    const makeSheetChunk = (sheetIndex: number, cellValue: string): OfficeExcelSheetChunk => ({
      sheetIndex,
      rowStart: 0,
      rowCount: 1,
      colStart: 0,
      colCount: 1,
      totalRows: 1,
      totalCols: 1,
      defaultColWidth: null,
      colWidths: [null],
      rows: [{ rowIndex: 0, cells: [{ col: 0, text: cellValue, formula: null, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
      merges: [],
      warnings: [],
      truncated: false,
    });
    const preview: OfficePreview = {
      sessionId: "sess-xlsx-race",
      officeKind: "excel",
      warnings: [],
      content: {
        kind: "excel",
        workbook: {
          sheets: [
            { index: 0, name: "Sheet0", visibility: "visible" },
            { index: 1, name: "Sheet1", visibility: "visible" },
            { index: 2, name: "Sheet2", visibility: "visible" },
          ],
          initialSheet: makeSheetChunk(0, "VAL0"),
        },
      },
    };
    const pending = new Map<number, (chunk: OfficeExcelSheetChunk) => void>();
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      readSheetRange: vi.fn((_sid, sheetIndex) => new Promise<OfficeExcelSheetChunk>((resolve) => {
        pending.set(sheetIndex, resolve);
      })),
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\race.xlsx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );
    await controller.load();

    const tabs = host.querySelectorAll<HTMLButtonElement>(".office-sheet-tab");
    tabs[1].click();
    await vi.waitFor(() => expect(pending.has(1)).toBe(true));
    tabs[2].click();
    await vi.waitFor(() => expect(pending.has(2)).toBe(true));

    // Resolve Sheet2 first, then stale Sheet1
    pending.get(2)!(makeSheetChunk(2, "VAL2"));
    await vi.waitFor(() => expect(host.querySelector("td")?.textContent).toBe("VAL2"));

    pending.get(1)!(makeSheetChunk(1, "STALE_VAL1"));
    await Promise.resolve();
    await Promise.resolve();

    expect(host.querySelector("td")?.textContent).toBe("VAL2");
    expect(tabs[2].classList.contains("active")).toBe(true);
    expect(tabs[1].classList.contains("active")).toBe(false);
    controller.dispose();
  });

  // Scenario: Excel ページ取得で古いリクエストが失敗しても最新ページの描画をエラーで潰さない
  // Given: 3 シートを持つ Excel プレビューで 2 回連続のシート要求が重なる
  // When: 新しい要求が成功した後に古い要求が reject される
  // Then: エラー表示に置き換わらず最新ページのセルが表示され続ける
  it("Scenario: 古いExcelチャンク要求がrejectされても最新ページをエラー表示で上書きしない", async () => {
    const { host, summary } = makeHosts();
    const makeSheetChunk = (sheetIndex: number, cellValue: string): OfficeExcelSheetChunk => ({
      sheetIndex,
      rowStart: 0,
      rowCount: 1,
      colStart: 0,
      colCount: 1,
      totalRows: 1,
      totalCols: 1,
      defaultColWidth: null,
      colWidths: [null],
      rows: [{ rowIndex: 0, cells: [{ col: 0, text: cellValue, formula: null, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
      merges: [],
      warnings: [],
      truncated: false,
    });
    const preview: OfficePreview = {
      sessionId: "sess-xlsx-reject",
      officeKind: "excel",
      warnings: [],
      content: {
        kind: "excel",
        workbook: {
          sheets: [
            { index: 0, name: "Sheet0", visibility: "visible" },
            { index: 1, name: "Sheet1", visibility: "visible" },
            { index: 2, name: "Sheet2", visibility: "visible" },
          ],
          initialSheet: makeSheetChunk(0, "VAL0"),
        },
      },
    };
    let rejectSheet1!: (err: Error) => void;
    let resolveSheet2!: (chunk: OfficeExcelSheetChunk) => void;
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      readSheetRange: vi.fn((_sid, sheetIndex) => {
        if (sheetIndex === 1) {
          return new Promise<OfficeExcelSheetChunk>((_resolve, reject) => { rejectSheet1 = reject; });
        }
        return new Promise<OfficeExcelSheetChunk>((resolve) => { resolveSheet2 = resolve; });
      }),
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\reject.xlsx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );
    await controller.load();

    const tabs = host.querySelectorAll<HTMLButtonElement>(".office-sheet-tab");
    tabs[1].click();
    await vi.waitFor(() => expect(rejectSheet1).toBeDefined());
    tabs[2].click();
    await vi.waitFor(() => expect(resolveSheet2).toBeDefined());

    resolveSheet2(makeSheetChunk(2, "VAL2_OK"));
    await vi.waitFor(() => expect(host.querySelector("td")?.textContent).toBe("VAL2_OK"));

    rejectSheet1(new Error("stale sheet failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(host.querySelector("td")?.textContent).toBe("VAL2_OK");
    expect(host.querySelector(".office-error")).toBeNull();
    controller.dispose();
  });

  // Scenario: 別シート読込中に元のシートタブをクリックすると進行中シート読込をキャンセルする
  // Given: Sheet0 表示中に Sheet1 をクリックし、Sheet1 の readSheetRange が未解決
  // When: 完了前に Sheet0 のタブをクリックし、その後に Sheet1 の readSheetRange が解決する
  // Then: Sheet0 の表示が維持され、Sheet1 へ切り替わらない
  it("Scenario: 別シート読込中に元シートへ戻ると進行中のシート読込を無効化する", async () => {
    const { host, summary } = makeHosts();
    const makeSheetChunk = (sheetIndex: number, cellValue: string): OfficeExcelSheetChunk => ({
      sheetIndex,
      rowStart: 0,
      rowCount: 1,
      colStart: 0,
      colCount: 1,
      totalRows: 1,
      totalCols: 1,
      defaultColWidth: null,
      colWidths: [null],
      rows: [{ rowIndex: 0, cells: [{ col: 0, text: cellValue, formula: null, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
      merges: [],
      warnings: [],
      truncated: false,
    });
    const preview: OfficePreview = {
      sessionId: "sess-xlsx-cancel",
      officeKind: "excel",
      warnings: [],
      content: {
        kind: "excel",
        workbook: {
          sheets: [
            { index: 0, name: "Sheet0", visibility: "visible" },
            { index: 1, name: "Sheet1", visibility: "visible" },
          ],
          initialSheet: makeSheetChunk(0, "ORIGINAL0"),
        },
      },
    };
    let resolveSheet1!: (chunk: OfficeExcelSheetChunk) => void;
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      readSheetRange: vi.fn(() => new Promise<OfficeExcelSheetChunk>((resolve) => { resolveSheet1 = resolve; })),
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\cancel.xlsx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );
    await controller.load();

    const tabs = host.querySelectorAll<HTMLButtonElement>(".office-sheet-tab");
    tabs[1].click();
    await vi.waitFor(() => expect(resolveSheet1).toBeDefined());

    // Return to Sheet0 before Sheet1 resolves
    tabs[0].click();
    resolveSheet1(makeSheetChunk(1, "CANCELLED1"));
    await Promise.resolve();
    await Promise.resolve();

    expect(host.querySelector("td")?.textContent).toBe("ORIGINAL0");
    expect(tabs[0].classList.contains("active")).toBe(true);
    expect(tabs[1].classList.contains("active")).toBe(false);
    controller.dispose();
  });

  // Scenario: PowerPoint の画像読込は並列上限 3 に制御され、表示モード切替で旧 Blob URL を解放する
  // Given: 5 枚の画像を含む PowerPoint プレビュー
  // When: load() して同時実行中 readMedia 数を観測し、全読込後にテキスト表示へ切り替える
  // Then: 同時実行数は 3 を超えず、切替時に旧 Blob URL がすべて revokeObjectUrl で解放される
  it("Scenario: PowerPoint画像読込の並列数を3に制限しモード切替で旧Blob URLを解放する", async () => {
    const { host, summary } = makeHosts();
    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers: Array<() => void> = [];
    const preview: OfficePreview = {
      sessionId: "sess-ppt-media",
      officeKind: "powerpoint",
      warnings: [],
      content: {
        kind: "powerPoint",
        presentation: {
          slideWidthEmu: 12_192_000,
          slideHeightEmu: 6_858_000,
          slides: [
            {
              slideNumber: 1,
              title: "画像集",
              hidden: false,
              elements: Array.from({ length: 5 }, (_, idx) => ({
                elementIndex: idx,
                bounds: { xEmu: idx * 1000, yEmu: 0, widthEmu: 1000, heightEmu: 1000 },
                blocks: [{ kind: "image" as const, mediaId: `img-${idx}`, mimeType: "image/png", alt: `図${idx}` }],
              })),
              notes: [],
            },
          ],
        },
      },
    };
    let blobSeq = 0;
    const createObjectUrl = vi.fn(() => `blob:mock/img-${++blobSeq}`);
    const revokeObjectUrl = vi.fn();
    const readMedia = vi.fn(() => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      return new Promise<ArrayBuffer>((resolve) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolve(new Uint8Array([1, 2, 3]).buffer);
        });
      });
    });
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      readMedia,
      createObjectUrl,
      revokeObjectUrl,
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\imgs.pptx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(inFlight).toBe(3);

    // Drain all 5 image loads
    while (resolvers.length > 0) {
      resolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }
    await vi.waitFor(() => expect(createObjectUrl).toHaveBeenCalledTimes(5));
    expect(peakInFlight).toBe(3);

    // Switch to text mode: all 5 previous Blob URLs must be revoked immediately
    const textBtn = host.querySelector<HTMLButtonElement>('[data-ppt-mode="text"]')!;
    textBtn.click();
    expect(revokeObjectUrl).toHaveBeenCalledTimes(5);
    controller.dispose();
  });

  // Feature: Office プレビュー再描画時のイベントリスナーリーク防止
  // Scenario: Excel チャンク切替で旧列リサイズハンドルのリスナーが解除される
  // Given: 2シート構成の Excel プレビューを表示し、初期チャンクのリサイズハンドルを保持する
  // When: 2つ目のシートへ切り替える
  // Then: 旧ハンドルへの dblclick は defaultPrevented=false、新ハンドルは defaultPrevented=true となる
  it("Scenario: Excel チャンク切替で旧列リサイズハンドルのイベントリスナーが解除される", async () => {
    const host = document.createElement("div");
    const summary = document.createElement("span");
    const chunk0 = {
      sheetIndex: 0,
      rowStart: 0,
      rowCount: 1,
      colStart: 0,
      colCount: 1,
      totalRows: 1,
      totalCols: 1,
      colWidths: [10],
      defaultColWidth: 80,
      truncated: false,
      rows: [{ rowIndex: 0, cells: [{ col: 0, text: "A1", formula: null, isNumber: false, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
      merges: [],
      warnings: [],
    };
    const chunk1 = {
      ...chunk0,
      sheetIndex: 1,
      rows: [{ rowIndex: 0, cells: [{ col: 0, text: "B1", formula: null, isNumber: false, isUncachedFormula: false, wrapText: false, bold: false, align: null }] }],
    };
    const preview: OfficePreview = {
      sessionId: "excel-leak-test",
      officeKind: "excel",
      warnings: [],
      content: {
        kind: "excel",
        workbook: {
          sheets: [
            { index: 0, name: "Sheet1", visibility: "visible" },
            { index: 1, name: "Sheet2", visibility: "visible" },
          ],
          initialSheet: chunk0,
        },
      },
    };
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      readSheetRange: vi.fn().mockResolvedValue(chunk1),
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\book.xlsx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    const oldHandle = host.querySelector<HTMLElement>(".office-col-resize-handle")!;
    const sheet2Btn = host.querySelectorAll<HTMLButtonElement>(".office-sheet-tab")[1]!;
    sheet2Btn.click();
    await vi.waitFor(() => expect(ports.readSheetRange).toHaveBeenCalled());
    await vi.waitFor(() => expect(host.querySelector(".office-col-resize-handle")).not.toBe(oldHandle));

    const oldEvent = new MouseEvent("dblclick", { cancelable: true, bubbles: true });
    oldHandle.dispatchEvent(oldEvent);
    expect(oldEvent.defaultPrevented).toBe(false);

    const newHandle = host.querySelector<HTMLElement>(".office-col-resize-handle")!;
    const newEvent = new MouseEvent("dblclick", { cancelable: true, bubbles: true });
    newHandle.dispatchEvent(newEvent);
    expect(newEvent.defaultPrevented).toBe(true);

    controller.dispose();
  });

  // Feature: PowerPoint モード切替時のリンクイベントリスナー解除
  // Scenario: スライド表示からテキスト表示へ切り替えると旧スライドおよび表内リンクのリスナーが解除される
  // Given: 段落リンクと表セル内リンクを持つ PowerPoint プレビュー
  // When: テキスト表示モードへ切り替えて旧リンクと新リンクをクリックする
  // Then: 旧リンクは openExternalUrl を呼ばず、新リンクのみ openExternalUrl を呼ぶ
  it("Scenario: PowerPoint モード切替で旧スライドおよび表内リンクのリスナーが解除される", async () => {
    const host = document.createElement("div");
    const summary = document.createElement("span");
    const preview: OfficePreview = {
      sessionId: "ppt-leak-test",
      officeKind: "powerpoint",
      warnings: [],
      content: {
        kind: "powerPoint",
        presentation: {
          slideWidthEmu: 9144000,
          slideHeightEmu: 6858000,
          slides: [{
            slideNumber: 1,
            title: "Slide 1",
            hidden: false,
            notes: [],
            elements: [{
              elementIndex: 0,
              bounds: { xEmu: 0, yEmu: 0, widthEmu: 9144000, heightEmu: 6858000 },
              blocks: [
                { kind: "paragraph", runs: [{ text: "para", bold: false, italic: false, underline: false, strike: false, linkUrl: "https://example.com/p", noteRef: null }] },
                {
                  kind: "table",
                  rows: [{
                    isHeader: false,
                    cells: [{
                      colspan: 1,
                      rowspan: 1,
                      isHeader: false,
                      blocks: [{ kind: "paragraph", runs: [{ text: "cell", bold: false, italic: false, underline: false, strike: false, linkUrl: "https://example.com/c", noteRef: null }] }],
                    }],
                  }],
                },
              ],
            }],
          }],
        },
      },
    };
    const openExternalUrl = vi.fn(async () => {});
    const ports = makePorts({
      readPreview: vi.fn().mockResolvedValue(preview),
      openExternalUrl,
    });
    const controller = createOfficePreviewController(
      host,
      summary,
      { sourcePath: "C:\\doc\\deck.pptx", archivePath: null, archiveEntry: null, effectiveExtension: null },
      ports,
    );

    await controller.load();
    const oldLinks = [...host.querySelectorAll<HTMLAnchorElement>("a.office-link")];
    expect(oldLinks).toHaveLength(2);

    const textBtn = host.querySelector<HTMLButtonElement>('[data-ppt-mode="text"]')!;
    textBtn.click();

    for (const oldLink of oldLinks) {
      const ev = new MouseEvent("click", { cancelable: true, bubbles: true });
      oldLink.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(openExternalUrl).not.toHaveBeenCalled();

    const newLink = host.querySelector<HTMLAnchorElement>("a.office-link")!;
    const newEv = new MouseEvent("click", { cancelable: true, bubbles: true });
    newLink.dispatchEvent(newEv);
    expect(newEv.defaultPrevented).toBe(true);
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.com/p");

    controller.dispose();
  });

  // Feature: Excel 列幅計測の canvas コンテキスト再利用
  // Scenario: measureTextWidth を複数回呼んでも 2D canvas コンテキスト生成は初回のみ行われる
  // Given: 2D コンテキストを返すモック canvas
  // When: measureTextWidth を 3 回呼ぶ
  // Then: measureText の結果が返り、canvas 生成は 1 回だけにとどまる
  it("Scenario: measureTextWidth は 2D canvas コンテキストを遅延初期化して再利用する", () => {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const measureText = vi.fn((text: string) => ({ width: text.length * 7 }));
    const getContext = vi.fn(() => ({ font: "", measureText }));
    HTMLCanvasElement.prototype.getContext = getContext as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      expect(measureTextWidth("abc")).toBe(21);
      expect(measureTextWidth("hello")).toBe(35);
      expect(measureTextWidth("xy")).toBe(14);
      expect(getContext).toHaveBeenCalledTimes(1);
      expect(measureText).toHaveBeenCalledTimes(3);
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });
});
