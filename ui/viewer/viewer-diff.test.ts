// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextDiffResult } from "../api";
import {
  createDiffPreviewController,
  pairSideBySideRows,
  resetDiffPreviewViewState,
  type DiffPreviewPorts,
} from "./viewer-diff";

function sampleResult(overrides: Partial<TextDiffResult> = {}): TextDiffResult {
  return {
    status: "ok",
    message: null,
    addedLines: 2,
    removedLines: 1,
    changeCount: 2,
    fallback: false,
    hunks: [
      {
        leftStart: 1,
        leftCount: 3,
        rightStart: 1,
        rightCount: 4,
        rows: [
          { kind: "context", leftLine: 1, rightLine: 1, text: "alpha", changeGroup: null },
          { kind: "removed", leftLine: 2, rightLine: null, text: "old-beta", changeGroup: 0 },
          { kind: "added", leftLine: null, rightLine: 2, text: "new-beta", changeGroup: 0 },
          { kind: "added", leftLine: null, rightLine: 3, text: "extra-line", changeGroup: 1 },
          { kind: "context", leftLine: 3, rightLine: 4, text: "gamma", changeGroup: null },
        ],
      },
    ],
    ...overrides,
  };
}

describe("viewer-diff", () => {
  let contentEl: HTMLDivElement;
  let summaryEl: HTMLSpanElement;

  beforeEach(() => {
    resetDiffPreviewViewState();
    contentEl = document.createElement("div");
    summaryEl = document.createElement("span");
  });

  // Feature: 差分プレビューの比較先選択と Unified / Side by Side 切替
  // Scenario: 比較先ファイルを選ぶと既定の Unified 表示で差分が描画され、Side by Side に切り替えられる
  // Given: 比較先ファイル未選択の差分プレビューが開いている
  // When: ファイル選択ボタンで比較先を選び、その後 Side by Side ボタンをクリックする
  // Then: Unified でサマリーと行番号が表示され、Side by Side へ切り替えると左右2列ペアで描画される
  it("Scenario: 比較先選択後に Unified と Side by Side を切り替えられる", async () => {
    const ports: DiffPreviewPorts = {
      pickTargetFile: vi.fn().mockResolvedValue("C:\\work\\base.txt"),
      computeDiff: vi.fn().mockResolvedValue(sampleResult()),
    };
    createDiffPreviewController(contentEl, summaryEl, ports, {
      docText: "alpha\nnew-beta\nextra-line\ngamma\n",
      docLabel: "current.txt",
      defaultDir: "C:\\work",
    });

    expect(contentEl.textContent).toContain("比較先ファイルを選択してください");
    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="pick"]')!.click();
    await vi.waitFor(() => {
      expect(contentEl.querySelector(".diff-table.is-unified")).not.toBeNull();
    });

    expect(ports.computeDiff).toHaveBeenCalledWith(
      "alpha\nnew-beta\nextra-line\ngamma\n",
      "C:\\work\\base.txt",
      false,
      false,
    );
    expect(summaryEl.textContent).toBe("+2 -1 (2箇所)");
    expect(contentEl.querySelector(".diff-target-name")?.textContent).toBe("base.txt");
    expect(contentEl.querySelector(".diff-columns-bar")?.textContent).toContain("左(-): base.txt");
    expect(contentEl.querySelector(".diff-columns-bar")?.textContent).toContain("右(+): current.txt");

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="layout-sbs"]')!.click();
    expect(contentEl.querySelector(".diff-table.is-sbs")).not.toBeNull();
    expect(contentEl.querySelector(".diff-columns-bar")?.classList.contains("is-sbs")).toBe(true);
    expect(contentEl.querySelectorAll(".diff-sbs-row").length).toBe(4);
  });

  // Feature: 差分プレビューの編集追従・左右入替・全文切替・クリア
  // Scenario: 本文更新・左右入替・全文切替で再比較され、クリアで未選択に戻る
  // Given: 比較先ファイルが選択された差分プレビューがある
  // When: updateText、左右入替、全文トグル、クリアを順に実行する
  // Then: 各操作で適切なパラメータで computeDiff が呼ばれ、クリア後に未選択状態へ戻る
  it("Scenario: 本文更新・左右入替・全文切替・クリアが仕様どおりに動作する", async () => {
    const ports: DiffPreviewPorts = {
      pickTargetFile: vi.fn().mockResolvedValue("C:\\work\\base.txt"),
      computeDiff: vi.fn().mockResolvedValue(sampleResult()),
    };
    const controller = createDiffPreviewController(contentEl, summaryEl, ports, {
      docText: "v1",
      docLabel: "doc.txt",
      defaultDir: null,
    });

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="pick"]')!.click();
    await vi.waitFor(() => expect(ports.computeDiff).toHaveBeenCalledTimes(1));

    controller.updateText("v2");
    await vi.waitFor(() => expect(ports.computeDiff).toHaveBeenCalledTimes(2));
    expect(ports.computeDiff).toHaveBeenLastCalledWith("v2", "C:\\work\\base.txt", false, false);

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="swap"]')!.click();
    await vi.waitFor(() => expect(ports.computeDiff).toHaveBeenCalledTimes(3));
    expect(ports.computeDiff).toHaveBeenLastCalledWith("v2", "C:\\work\\base.txt", false, true);

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="toggle-context"]')!.click();
    await vi.waitFor(() => expect(ports.computeDiff).toHaveBeenCalledTimes(4));
    expect(ports.computeDiff).toHaveBeenLastCalledWith("v2", "C:\\work\\base.txt", true, true);

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="clear"]')!.click();
    expect(contentEl.textContent).toContain("比較先ファイルを選択してください");
    expect(summaryEl.textContent).toBe("");
  });

  // Feature: 差分プレビューの差分ジャンプとエラー・フォールバック表示
  // Scenario: 次へ/前へボタンで変更ブロック間を循環移動し、非テキストやフォールバック時は案内を表示する
  // Given: 2箇所の変更ブロックとフォールバックフラグを含む差分結果がある
  // When: 次へ・前へボタンを押し、その後 NotText 結果へ更新する
  // Then: アクティブ変更グループが循環し、フォールバック注記と非テキスト案内が表示される
  it("Scenario: 差分ジャンプ循環・フォールバック注記・非テキスト案内が機能する", async () => {
    const computeDiff = vi.fn()
      .mockResolvedValueOnce(sampleResult({ fallback: true }))
      .mockResolvedValueOnce({
        status: "notText",
        message: "比較先ファイルはテキストではないため比較できません。",
        addedLines: 0,
        removedLines: 0,
        changeCount: 0,
        fallback: false,
        hunks: [],
      } satisfies TextDiffResult);
    const ports: DiffPreviewPorts = {
      pickTargetFile: vi.fn().mockResolvedValue("C:\\work\\target.bin"),
      computeDiff,
    };
    createDiffPreviewController(contentEl, summaryEl, ports, {
      docText: "a",
      docLabel: "doc.txt",
      defaultDir: null,
    });

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="pick"]')!.click();
    await vi.waitFor(() => expect(contentEl.querySelector(".diff-notice.is-warning")).not.toBeNull());

    const nextBtn = contentEl.querySelector<HTMLButtonElement>('[data-diff-action="next"]')!;
    const prevBtn = contentEl.querySelector<HTMLButtonElement>('[data-diff-action="prev"]')!;
    nextBtn.click();
    expect(contentEl.querySelectorAll('.is-active-change[data-change-group="0"]').length).toBe(2);
    nextBtn.click();
    expect(contentEl.querySelectorAll('.is-active-change[data-change-group="1"]').length).toBe(1);
    prevBtn.click();
    expect(contentEl.querySelectorAll('.is-active-change[data-change-group="0"]').length).toBe(2);

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="reload"]')!.click();
    await vi.waitFor(() => expect(contentEl.querySelector(".diff-notice.is-error")).not.toBeNull());
    expect(contentEl.querySelector(".diff-notice.is-error")?.textContent).toContain("テキストではない");
  });

  // Feature: Side by Side 行ペアリング
  // Scenario: 削除行と追加行の行数が異なるブロックは不足側を空セルとしてペアリングする
  // Given: 1行削除に対して2行追加の連続変更がある
  // When: pairSideBySideRows でペアリングする
  // Then: 1行目は左右ペア、2行目は左 null・右追加行になる
  it("Scenario: Side by Side ペアリングで非対称な削除・追加行が揃う", () => {
    const pairs = pairSideBySideRows([
      { kind: "removed", leftLine: 2, rightLine: null, text: "old", changeGroup: 0 },
      { kind: "added", leftLine: null, rightLine: 2, text: "new1", changeGroup: 0 },
      { kind: "added", leftLine: null, rightLine: 3, text: "new2", changeGroup: 0 },
    ]);
    expect(pairs).toHaveLength(2);
    expect(pairs[0].left?.text).toBe("old");
    expect(pairs[0].right?.text).toBe("new1");
    expect(pairs[1].left).toBeNull();
    expect(pairs[1].right?.text).toBe("new2");
  });

  // Feature: 差分プレビューの表示一時状態保持と一致時サマリー
  // Scenario: レイアウト・全文切替は別文書で再生成しても引き継がれ、一致時はサマリーに「差分はありません」を表示する
  // Given: 1つ目の差分プレビューで Side by Side と 全文 に切り替えた
  // When: 破棄後に新しい差分プレビューを生成し、一致する比較先を選ぶ
  // Then: Side by Side と 全文 が引き継がれ、サマリーに「差分はありません」が表示される
  it("Scenario: 表示一時状態をコントローラ再生成後も保持し一致時にサマリーを表示する", async () => {
    const identical: TextDiffResult = {
      status: "ok",
      message: null,
      addedLines: 0,
      removedLines: 0,
      changeCount: 0,
      fallback: false,
      hunks: [
        {
          leftStart: 1,
          leftCount: 1,
          rightStart: 1,
          rightCount: 1,
          rows: [{ kind: "context", leftLine: 1, rightLine: 1, text: "same", changeGroup: null }],
        },
      ],
    };
    const ports: DiffPreviewPorts = {
      pickTargetFile: vi.fn().mockResolvedValue("C:\\work\\same.txt"),
      computeDiff: vi.fn().mockResolvedValue(identical),
    };
    const first = createDiffPreviewController(contentEl, summaryEl, ports, {
      docText: "same",
      docLabel: "a.txt",
      defaultDir: null,
    });
    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="layout-sbs"]')!.click();
    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="toggle-context"]')!.click();
    first.dispose();

    createDiffPreviewController(contentEl, summaryEl, ports, {
      docText: "same",
      docLabel: "b.txt",
      defaultDir: null,
    });
    expect(contentEl.querySelector<HTMLButtonElement>('[data-diff-action="layout-sbs"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(contentEl.querySelector<HTMLButtonElement>('[data-diff-action="toggle-context"]')?.getAttribute("aria-pressed")).toBe("true");

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="pick"]')!.click();
    await vi.waitFor(() => expect(summaryEl.textContent).toBe("差分はありません"));
    expect(contentEl.querySelector(".diff-summary")?.textContent).toBe("差分はありません");
    expect(contentEl.querySelector(".diff-table.is-sbs")).not.toBeNull();
  });

  // Feature: Side by Side 表示の左右2列レイアウト維持
  // Scenario: 長い行があっても右列が画面外へ押し出されず左右50%幅で折り返し表示される
  // Given: ui/viewer.css の差分プレビュー用スタイル定義
  // When: .diff-table.is-sbs と .diff-sbs-cell .diff-text のCSSルールを確認する
  // Then: .diff-table.is-sbs は width: 100% で max-content に引っ張られず、.diff-sbs-cell .diff-text は pre-wrap で折り返す
  it("Scenario: Side by Side のCSSが左右50%幅とセル内折り返しを強制する", () => {
    const css = readFileSync(resolve(process.cwd(), "ui/viewer.css"), "utf8");
    expect(css).toMatch(/\.diff-table\.is-sbs\s*\{[^}]*width:\s*100%/);
    expect(css).toMatch(/\.diff-sbs-cell\s+\.diff-text\s*\{[^}]*white-space:\s*pre-wrap/);
    expect(css).toMatch(/\.diff-columns-bar\.is-sbs\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*1fr\)/);
  });

  // Feature: 巨大差分の段階描画による UI フリーズ防止
  // Scenario: 1,200行の差分を描画すると初回は上限500行のみDOM生成し、さらに表示で後続行を展開できる
  // Given: 1,200行のコンテキスト行と末尾に差分行を持つ TextDiffResult
  // When: 比較先を選択して描画し、「さらに表示」ボタンをクリックする
  // Then: 初回は500行のみ描画されて「さらに表示」が表示され、押下後に後続行が追加描画される
  it("Scenario: 巨大差分で初回DOM生成を500行に制限し段階的に追加描画する", async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => ({
      kind: (i === 1199 ? "added" : "context") as "added" | "context",
      leftLine: i === 1199 ? null : i + 1,
      rightLine: i + 1,
      text: `line-${i + 1}`,
      changeGroup: i === 1199 ? 0 : null,
    }));
    const ports: DiffPreviewPorts = {
      pickTargetFile: vi.fn().mockResolvedValue("C:\\work\\huge.txt"),
      computeDiff: vi.fn().mockResolvedValue(sampleResult({
        addedLines: 1,
        removedLines: 0,
        changeCount: 1,
        hunks: [{ leftStart: 1, leftCount: 1199, rightStart: 1, rightCount: 1200, rows }],
      })),
    };
    const controller = createDiffPreviewController(contentEl, summaryEl, ports, {
      docText: "huge",
      docLabel: "huge.txt",
      defaultDir: null,
    });

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="pick"]')!.click();
    await vi.waitFor(() => {
      expect(contentEl.querySelectorAll(".diff-line").length).toBe(500);
    });
    const loadMore = contentEl.querySelector<HTMLButtonElement>('[data-diff-action="load-more"]');
    expect(loadMore).not.toBeNull();

    loadMore!.click();
    expect(contentEl.querySelectorAll(".diff-line").length).toBe(1000);

    // 末尾の変更箇所へジャンプすると残りの行まで自動展開される
    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="next"]')!.click();
    expect(contentEl.querySelectorAll(".diff-line").length).toBe(1200);
    expect(contentEl.querySelector('[data-diff-action="load-more"]')).toBeNull();
    controller.dispose();
  });

  // Feature: 2ファイル選択からの初期比較先Diff起動
  // Scenario: 初期比較先が指定された Diff プレビューは即座に差分計算を開始し、docError 指定時はエラー表示する
  // Given: initialTargetPath が指定された DiffPreviewOptions
  // When: createDiffPreviewController を生成する
  // Then: 操作なしで computeDiff が呼ばれて比較先名と差分が表示され、initialDocError 時はエラー通知が出る
  it("Scenario: 初期比較先を即座に比較し、選択中文書エラー時は既存エラー表示を出す", async () => {
    const computeDiff = vi.fn().mockResolvedValue(sampleResult());
    const ports: DiffPreviewPorts = {
      pickTargetFile: vi.fn(),
      computeDiff,
    };
    const controller = createDiffPreviewController(contentEl, summaryEl, ports, {
      docText: "hello",
      docLabel: "a.txt",
      defaultDir: "C:\\work\\a.txt",
      initialTargetPath: "C:\\work\\b.txt",
    });

    await vi.waitFor(() => expect(computeDiff).toHaveBeenCalledWith("hello", "C:\\work\\b.txt", false, false));
    expect(contentEl.querySelector(".diff-target-name")?.textContent).toBe("b.txt");
    controller.setTargetPath(null);
    expect(contentEl.querySelector(".diff-target-name")?.textContent).toBe("比較先ファイル未選択");
    controller.dispose();

    const computeDiffSkipped = vi.fn();
    const errorController = createDiffPreviewController(contentEl, summaryEl, {
      pickTargetFile: vi.fn(),
      computeDiff: computeDiffSkipped,
    }, {
      docText: "",
      docLabel: "image.png",
      defaultDir: "C:\\work\\image.png",
      initialTargetPath: "C:\\work\\b.txt",
      initialDocError: {
        status: "notText",
        message: "選択中文書はテキストではないため比較できません。",
        addedLines: 0,
        removedLines: 0,
        changeCount: 0,
        fallback: false,
        hunks: [],
      },
    });
    expect(computeDiffSkipped).not.toHaveBeenCalled();
    expect(contentEl.querySelector(".diff-notice.is-error")?.textContent).toContain("テキストではないため比較できません");
    errorController.dispose();
  });

  // Feature: Diff ビューアの追加読み込みインクリメンタル追記
  // Scenario: 「さらに表示」で既存行 DOM を再構築せず新規 500 行のみを追記する（Unified / Side by Side 両対応）
  // Given: 1200 行の差分結果を表示した Diff プレビュー
  // When: Side by Side へ切替えて先頭行の DOM 参照を保持し、「さらに表示」をクリックする
  // Then: 先頭行の DOM ノード参照が維持されたまま行数が 500 → 1000 行へ増加する
  it("Scenario: 追加読み込み時に既存行DOMを再構築せず新規行だけを追記する", async () => {
    const manyRows: TextDiffResult = {
      status: "ok",
      message: null,
      addedLines: 1,
      removedLines: 0,
      changeCount: 1,
      fallback: false,
      hunks: [{
        leftStart: 1,
        leftCount: 1199,
        rightStart: 1,
        rightCount: 1200,
        rows: Array.from({ length: 1200 }, (_, i) => (
          i === 0
            ? { kind: "added" as const, leftLine: null, rightLine: 1, text: "line-1", changeGroup: 0 }
            : { kind: "context" as const, leftLine: i, rightLine: i + 1, text: `line-${i + 1}`, changeGroup: null }
        )),
      }],
    };
    const controller = createDiffPreviewController(contentEl, summaryEl, {
      pickTargetFile: vi.fn(),
      computeDiff: vi.fn().mockResolvedValue(manyRows),
    }, {
      docText: "a",
      docLabel: "a.txt",
      defaultDir: "C:\\work\\a.txt",
      initialTargetPath: "C:\\work\\b.txt",
    });

    await vi.waitFor(() => expect(contentEl.querySelectorAll(".diff-line")).toHaveLength(500));
    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="layout-sbs"]')!.click();
    const firstSbsRowBefore = contentEl.querySelector(".diff-sbs-row");
    expect(firstSbsRowBefore).not.toBeNull();
    expect(contentEl.querySelectorAll(".diff-sbs-row")).toHaveLength(500);

    contentEl.querySelector<HTMLButtonElement>('[data-diff-action="load-more"]')!.click();
    expect(contentEl.querySelectorAll(".diff-sbs-row")).toHaveLength(1000);
    expect(contentEl.querySelector(".diff-sbs-row")).toBe(firstSbsRowBefore);
    controller.dispose();
  });
});
