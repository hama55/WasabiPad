// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import viewerHtml from "../../viewer.html?raw";
import { createViewerChartMenuItem, createViewerDelimiterMenuItem } from "./viewer-context-menu";
import { createViewerFormatButtons, syncViewerActionButtons, syncViewerFormatButtons } from "./viewer-format-buttons";

function mount() {
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const onSelect = vi.fn();
  createViewerFormatButtons(host, onSelect);
  const trigger = host.querySelector<HTMLButtonElement>(".viewer-format-trigger")!;
  const panel = host.querySelector<HTMLElement>("[popover]")!;
  // jsdomにはPopover APIがない。ネイティブの開閉・Esc・外側クリックはブラウザで検証する。
  if (panel) panel.hidePopover = vi.fn();
  return { host, onSelect, trigger, panel };
}

describe("Feature: プレビュー形式パネル", () => {
  afterEach(() => document.body.replaceChildren());
  // Given: Markdown形式のプレビュー
  // When: 候補を確認しHTMLへホバーしてからクリックする
  // Then: 現在形式を強調し、クリックでだけ切り替えて閉じる
  it("Scenario: クリックした形式だけを確定する", () => {
    const { host, onSelect, trigger, panel } = mount();
    syncViewerFormatButtons(host, "markdown", "notes.md");
    expect(panel).not.toBeNull();
    expect(trigger.getAttribute("popovertarget")).toBe(panel.id);
    expect(panel.getAttribute("popover")).toBe("auto");
    const choices = [...panel.querySelectorAll<HTMLButtonElement>("[data-viewer-format]:not([hidden])")];
    expect(choices.map(button => button.textContent)).toEqual(["Markdown", "CSV", "Image", "PDF", "HTML (Safe)", "SQLite", "Video", "Office", "Binary", "Diff"]);
    expect(choices.map(button => button.dataset.viewerFormat)).toEqual(["markdown", "csv", "image", "pdf", "html", "sqlite", "video", "office", "binary", "diff"]);
    expect(trigger.textContent).toContain("Markdown");
    expect(choices[0].getAttribute("aria-pressed")).toBe("true");
    expect(choices[1].getAttribute("aria-pressed")).toBe("false");
    choices[4].dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    expect(onSelect).not.toHaveBeenCalled();
    choices[4].click();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("html");
    expect(panel.hidePopover).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
  });
  // Given: notes.mdをMarkdownとして表示中
  // When: 非対応形式をクリックする
  // Then: Image/PDFは無効で通知されずCSVは選択できる
  it("Scenario: 非対応形式を選択できない", () => {
    const { host, onSelect } = mount();
    syncViewerFormatButtons(host, "markdown", "notes.md");
    for (const format of ["image", "pdf", "video"]) {
      const button = host.querySelector<HTMLButtonElement>(`[data-viewer-format='${format}']`)!;
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      button.click();
    }
    expect(onSelect).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLButtonElement>("[data-viewer-format='csv']")?.disabled).toBe(false);
  });
  // Given: SQLiteヘッダー不一致でMarkdownへフォールバックした.db
  // When: 現在形式を同期しその後SQLiteへ同期する
  // Then: フォールバック中は現在形式とSQLite、SQLite中はSQLiteだけを選択できる
  it("Scenario: SQLiteの利用可否とフォールバックを維持する", () => {
    const { host, trigger } = mount();
    syncViewerFormatButtons(host, "markdown", "data.db");
    expect(trigger.textContent).toContain("Markdown");
    expect(host.querySelector<HTMLButtonElement>("[data-viewer-format='markdown']")?.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>("[data-viewer-format='sqlite']")?.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>("[data-viewer-format='image']")?.disabled).toBe(true);
    syncViewerFormatButtons(host, "sqlite", "data.db");
    expect(trigger.textContent).toContain("SQLite");
    expect(host.querySelector<HTMLButtonElement>("[data-viewer-format='markdown']")?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>("[data-viewer-format='sqlite']")?.disabled).toBe(false);
  });
  // Given: プレビュータイトルバー
  // When: 形式選択の置き場を確認する
  // Then: selectを廃止して形式パネル用の置き場を持つ
  it("Scenario: タイトルバーから形式パネルを利用する", () => {
    const template = document.createElement("template");
    template.innerHTML = viewerHtml;
    expect(template.content.querySelector("#viewer-format")?.tagName).toBe("DIV");
  });
  // Given: CSV区切り文字変更とグラフ作成の操作領域
  // When: CSVからMarkdownへ形式を切り替える
  // Then: CSVの2操作だけを表示し各通知先を呼び出せる
  it("Scenario: CSVのダイアログ操作を維持する", () => {
    const host = document.createElement("div");
    const onDelimiter = vi.fn();
    const onChart = vi.fn();
    host.replaceChildren(createViewerDelimiterMenuItem(onDelimiter), createViewerChartMenuItem(onChart));
    syncViewerActionButtons(host, "csv");
    expect(host.hidden).toBe(false);
    expect([...host.querySelectorAll<HTMLButtonElement>("button")].every(button => !button.hidden)).toBe(true);
    host.querySelector<HTMLButtonElement>("[data-viewer-action='delimiter']")!.click();
    host.querySelector<HTMLButtonElement>("[data-viewer-action='chart']")!.click();
    expect(onDelimiter).toHaveBeenCalledOnce();
    expect(onChart).toHaveBeenCalledOnce();
    syncViewerActionButtons(host, "markdown");
    expect(host.hidden).toBe(true);
    expect([...host.querySelectorAll<HTMLButtonElement>("button")].every(button => button.hidden)).toBe(true);
  });

  // Feature: 標準プレビューON/OFFの形式選択パネル反映と英語表記
  // Scenario: OFFにした形式をドロップダウンから非表示にし、全ボタンを英語名で表示する
  // Given: 形式選択パネルと、csvとbinaryをOFFにした標準プレビュー設定
  // When: syncViewerFormatButtonsを呼ぶ
  // Then: 全ボタン名が英語表記であり、OFFの形式はhiddenかつdisabledになる
  it("Scenario: OFFの形式をドロップダウンから除外し英語名で表示する", () => {
    const { host } = mount();
    const enabled = {
      markdown: true,
      csv: false,
      image: true,
      pdf: true,
      html: true,
      sqlite: true,
      video: true,
      office: true,
      git: true,
      binary: false,
      diff: true,
    };
    syncViewerFormatButtons(host, "markdown", "note.md", false, enabled);
    const csvBtn = host.querySelector<HTMLButtonElement>("[data-viewer-format='csv']")!;
    const binBtn = host.querySelector<HTMLButtonElement>("[data-viewer-format='binary']")!;
    const gitBtn = host.querySelector<HTMLButtonElement>("[data-viewer-format='git']")!;
    expect(csvBtn.hidden).toBe(true);
    expect(csvBtn.disabled).toBe(true);
    expect(binBtn.hidden).toBe(true);
    expect(binBtn.disabled).toBe(true);
    expect(binBtn.textContent).toBe("Binary");
    expect(gitBtn.textContent).toBe("Git");
  });

  // Feature: ファイル単体Gitプレビューの形式ボタン表示
  // Scenario: Git管理ファイルではGitボタンが有効表示され、非管理ファイルでは非表示・無効になる
  // Given: プレビュー形式ボタン群
  // When: syncViewerFormatButtons を gitFileAvailable=true / false で呼び出す
  // Then: trueではGitボタンが表示・有効になりクリックで"git"を通知、falseではhiddenかつdisabledになる
  it("Scenario: Git管理ファイルの判定に応じてGit形式ボタンの表示を切り替える", () => {
    const { host, onSelect } = mount();
    syncViewerFormatButtons(host, "markdown", "C:\\repo\\note.md", false, undefined, true);
    const gitBtn = host.querySelector<HTMLButtonElement>("[data-viewer-format='git']")!;
    expect(gitBtn.hidden).toBe(false);
    expect(gitBtn.disabled).toBe(false);
    gitBtn.click();
    expect(onSelect).toHaveBeenCalledWith("git");

    syncViewerFormatButtons(host, "markdown", "C:\\other\\note.md", false, undefined, false);
    expect(gitBtn.hidden).toBe(true);
    expect(gitBtn.disabled).toBe(true);
  });

  // Feature: CSVアクションバー表示切替
  // Scenario: 横幅一致チェックボックスをCSV時だけ表示し auto-width を廃止する
  // Given: delimiter, fit-width(label), chart を持つアクション領域
  // When: syncViewerActionButtons を "csv" と "markdown" で順に呼ぶ
  // Then: "csv" では fit-width が表示され、"markdown" では非表示になる
  it("Scenario: 横幅一致チェックボックスをCSV形式のときだけ表示する", () => {
    const host = document.createElement("div");
    const fitLabel = document.createElement("label");
    fitLabel.dataset.viewerAction = "fit-width";
    fitLabel.textContent = "横幅一致";
    host.replaceChildren(
      createViewerDelimiterMenuItem(vi.fn()),
      fitLabel,
      createViewerChartMenuItem(vi.fn()),
    );
    syncViewerActionButtons(host, "csv");
    expect(fitLabel.hidden).toBe(false);
    syncViewerActionButtons(host, "markdown");
    expect(fitLabel.hidden).toBe(true);
  });
});
