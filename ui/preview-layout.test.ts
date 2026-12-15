import { describe, expect, it } from "vitest";
import {
  effectivePreviewFormat,
  isPreviewFullscreen,
  isPreviewShown,
  isPreviewSplitterShown,
  PREVIEW_MIN_WIDTH,
  resolvePaneVisibility,
  shouldResendPreviewOnRestore,
  shouldKeepPreviewFullscreen,
  shouldReopenBinaryPreviewOnSourceChange,
  resolvePreviewPlacement,
  previewSplitSize,
  previewSizeFromPointer,
  isPreviewOpenButtonShown,
} from "./preview-layout";

describe("Feature: preview layout", () => {
  // Given: プレビューが閉じている・表示中・全画面の各状態
  // When: 3方向のボタン表示を判定する
  // Then: 閉じていれば3つ、表示中は他2つ、全画面は0個
  it("Scenario: 表示中は別方向へ切り替える2ボタンを用意する", () => {
    const placements = ["right", "top", "bottom"] as const;
    for (const current of placements) {
      const state = { available: true, collapsed: false, fullscreen: false };
      expect(placements.filter((target) => isPreviewOpenButtonShown(state, current, target)))
        .toEqual(placements.filter((target) => target !== current));
      expect(placements.filter((target) => isPreviewOpenButtonShown({ ...state, collapsed: true }, current, target)))
        .toHaveLength(3);
      expect(placements.filter((target) => isPreviewOpenButtonShown({ ...state, fullscreen: true }, current, target)))
        .toHaveLength(0);
    }
  });
  // Given: 上下配置でサイドバーはなく、横幅は300px
  // When: 高さを縮めてから戻し、最後に手動で閉じる
  // Then: 横幅によらず高さで退避・復元し、手動で閉じたものは復元しない
  it.each(["top", "bottom"] as const)("Scenario: %s配置を高さ不足時だけ退避する", (previewPlacement) => {
    const input = {
      mainWidth: 300, mainHeight: 500, previewPlacement,
      sidebarAvailable: false, sidebarCollapsed: false, sidebarWidth: 220,
      previewAvailable: true, previewCollapsed: false, fullscreen: false,
    };
    expect(resolvePaneVisibility(input).previewShown).toBe(true);
    expect(resolvePaneVisibility({ ...input, mainHeight: 280 }).previewShown).toBe(false);
    expect(resolvePaneVisibility({ ...input, mainHeight: 500 }).previewShown).toBe(true);
    expect(resolvePaneVisibility({ ...input, previewCollapsed: true }).previewShown).toBe(false);
    expect(resolvePaneVisibility({ ...input, mainHeight: 100, fullscreen: true }).fullscreen).toBe(true);
  });
  // Given: 分割領域が1000px、初期比率は半分
  // When: 配置とドラッグ位置から分割寸法を求める
  // Then: 初回は498px、上と下で逆の端を基準にし、本文最低寸法も守る
  it("Scenario: 3方向の分割を半分から調整する", () => {
    expect(previewSplitSize(1000, 0.5, "right")).toBe(498);
    expect(previewSplitSize(1000, 0.5, "top")).toBe(498);
    expect(previewSizeFromPointer("top", 100, 1100, 400)).toBe(300);
    expect(previewSizeFromPointer("bottom", 100, 1100, 400)).toBe(700);
    expect(previewSizeFromPointer("right", 100, 1100, -100)).toBe(876);
    expect(previewSizeFromPointer("top", 100, 1100, 105)).toBe(160);
  });
  // Given: 方向未指定の設定と最後に選んだ配置
  // When: 開く配置を解決する
  // Then: 固定指定を優先し、lastだけ最後の配置を使う
  it("Scenario: 設定に従ってプレビュー配置を選ぶ", () => {
    expect(resolvePreviewPlacement("right", "top")).toBe("right");
    expect(resolvePreviewPlacement("top", "bottom")).toBe("top");
    expect(resolvePreviewPlacement("bottom", "right")).toBe("bottom");
    expect(resolvePreviewPlacement("last", "top")).toBe("top");
  });
  // Given: メイン領域の右端が1200px、ポインターが900px
  // When: プレビュー境界をドラッグした幅を求める
  // Then: プレビュー幅は300pxになる
  it("Scenario: ドラッグ位置からプレビュー幅を決める", () => {
    expect(previewSizeFromPointer("right", 0, 1200, 900)).toBe(300);
  });

  // Given: メイン領域の右端が1200px、ポインターが1000px
  // When: プレビュー境界をドラッグした幅を求める
  // Then: 最小幅を下回らず260pxになる
  it("Scenario: プレビュー幅に最小値を設ける", () => {
    expect(previewSizeFromPointer("right", 0, 1200, 1000)).toBe(PREVIEW_MIN_WIDTH);
  });

  // Given: メイン領域の左端が100px、右端が1200px、ポインターが画面外の0px
  // When: プレビュー境界をドラッグした幅を求める
  // Then: 本文120pxと境界4pxを残す
  it("Scenario: プレビュー幅にメイン領域の最大値を設ける", () => {
    expect(previewSizeFromPointer("right", 100, 1200, 0)).toBe(976);
    expect(previewSizeFromPointer("right", 220, 1200, 0)).toBe(856);
  });

  // Given: サイドバーとプレビューを表示したまま、エディタに必要な幅を確保できない
  // When: 現在のメイン領域に実効レイアウトを求める
  // Then: プレビューを先に縮退させ、さらに狭ければサイドバーも縮退させる
  it("Scenario: 狭いwindowでは本文領域を優先してペインを縮退する", () => {
    expect(resolvePaneVisibility({
      mainWidth: 600,
      sidebarAvailable: true,
      sidebarCollapsed: false,
      sidebarWidth: 220,
      previewAvailable: true,
      previewCollapsed: false,
      fullscreen: false,
    })).toEqual({ sidebarShown: true, previewShown: false, fullscreen: false });

    expect(resolvePaneVisibility({
      mainWidth: 250,
      sidebarAvailable: true,
      sidebarCollapsed: false,
      sidebarWidth: 220,
      previewAvailable: true,
      previewCollapsed: false,
      fullscreen: false,
    })).toEqual({ sidebarShown: false, previewShown: false, fullscreen: false });
  });

  // Feature: 利用者が変更したプレビュー幅
  // Scenario: 広いプレビューを保ったままwindowを狭くする
  // Given: プレビュー幅を600pxへ手動変更している
  // When: 本文最小幅を確保できない幅までwindowを縮める
  // Then: プレビューを一時退避して本文の表示領域を守る
  it("Scenario: 手動で広げたプレビューが本文を押し潰さない", () => {
    expect(resolvePaneVisibility({
      mainWidth: 700,
      sidebarAvailable: false,
      sidebarCollapsed: false,
      sidebarWidth: 220,
      previewAvailable: true,
      previewCollapsed: false,
      previewWidth: 600,
      fullscreen: false,
    })).toEqual({ sidebarShown: false, previewShown: false, fullscreen: false });
  });

  // Given: プレビュー全画面中のwindowがサイドバー幅より狭い
  // When: 実効レイアウトを求める
  // Then: サイドバーを退避し、プレビューだけを利用可能な幅で表示する
  it("Scenario: プレビュー全画面では狭いwindowからサイドバーを退避する", () => {
    expect(resolvePaneVisibility({
      mainWidth: 250,
      sidebarAvailable: true,
      sidebarCollapsed: false,
      sidebarWidth: 220,
      previewAvailable: true,
      previewCollapsed: false,
      fullscreen: true,
    })).toEqual({ sidebarShown: false, previewShown: true, fullscreen: true });
  });

  // Given: メイン領域そのものがプレビューの標準最小幅より狭い
  // When: splitterの位置からプレビュー幅を求める
  // Then: 画面外へはみ出さず、利用可能な幅へ収める
  it("Scenario: 標準最小幅より狭いwindowでもプレビュー幅を画面内へ収める", () => {
    expect(previewSizeFromPointer("right", 0, 200, 0)).toBe(76);
    expect(previewSizeFromPointer("right", 0, 200, 180)).toBe(76);
  });

  // Given: プレビューの可用/開閉/全画面状態を指定
  // When: レイアウト表示判定を求める
  // Then: 通常表示だけがプレビューとスプリッターを表示し、全画面はプレビューだけを表示する
  it("Scenario: 全画面時はスプリッターを隠す", () => {
    expect(isPreviewShown({ available: true, collapsed: false, fullscreen: false })).toBe(true);
    expect(isPreviewSplitterShown({ available: true, collapsed: false, fullscreen: false })).toBe(true);
    expect(isPreviewFullscreen({ available: true, collapsed: false, fullscreen: false })).toBe(false);

    expect(isPreviewShown({ available: true, collapsed: false, fullscreen: true })).toBe(true);
    expect(isPreviewSplitterShown({ available: true, collapsed: false, fullscreen: true })).toBe(false);
    expect(isPreviewFullscreen({ available: true, collapsed: false, fullscreen: true })).toBe(true);

    expect(isPreviewShown({ available: false, collapsed: false, fullscreen: true })).toBe(false);
    expect(isPreviewShown({ available: true, collapsed: true, fullscreen: false })).toBe(false);
    expect(isPreviewSplitterShown({ available: true, collapsed: true, fullscreen: true })).toBe(false);
    expect(isPreviewFullscreen({ available: true, collapsed: true, fullscreen: true })).toBe(false);
  });

  // Feature: SQLite・動画プレビューの表示状態
  // Scenario: SQLite・動画プレビューを折りたたんでから再表示する
  // Given: SQLite・動画または通常形式のプレビューが開いている
  // When: プレビューの再表示時にpayload再送可否を求める
  // Then: SQLite・動画は既存iframeの状態を保持するため再送しない
  it("Scenario: SQLite・動画プレビューの再表示ではpayloadを再送しない", () => {
    expect(shouldResendPreviewOnRestore("sqlite")).toBe(false);
    expect(shouldResendPreviewOnRestore("video")).toBe(false);
    expect(shouldResendPreviewOnRestore("office")).toBe(false);
    expect(shouldResendPreviewOnRestore("markdown")).toBe(true);
    expect(shouldResendPreviewOnRestore(null)).toBe(true);
  });

  // Feature: プレビュー最大化状態の所有権
  // Scenario: 同じフォルダタブ内のMarkdown切替では最大化を維持する
  // Given: folderタブがプレビュー最大化状態の所有者
  // When: 同じfolderタブで別のMarkdown表示へ切り替える
  // Then: 最大化状態を維持し、別タブまたは非対応形式では解除する
  it("Scenario: 同一タブ内のMarkdown切替ではプレビュー最大化を維持する", () => {
    expect(shouldKeepPreviewFullscreen("folder", "folder", true)).toBe(true);
    expect(shouldKeepPreviewFullscreen("folder", "other", true)).toBe(false);
    expect(shouldKeepPreviewFullscreen("folder", "folder", false)).toBe(false);
  });

  // Scenario: 未知拡張子を手動でMarkdown表示したまま本文を更新する
  // Given: notes.txtに対してMarkdownプレビューが開いている
  // When: 拡張子からは形式を検出できない同じ文書を再同期する
  // Then: 開いているMarkdown形式を実効形式として維持する
  it("Scenario: 未知拡張子の手動Markdownプレビューを同じ文書内で維持する", () => {
    expect(effectivePreviewFormat(
      "C:\\work\\notes.txt",
      null,
      "folder-a",
      { ownerTabId: "folder-a", path: "C:\\work\\notes.txt", format: "markdown" },
    )).toBe("markdown");
    expect(effectivePreviewFormat(
      "C:\\work\\other.txt",
      null,
      "folder-a",
      { ownerTabId: "folder-a", path: "C:\\work\\notes.txt", format: "markdown" },
    )).toBeNull();
  });

  // Scenario: 別のフォルダtabにある同名ファイルへ手動形式を漏らさない
  // Given: folder-aのmemo.txtを手動でMarkdown表示している
  // When: folder-bの同じ相対pathのmemo.txtへ切り替える
  // Then: folder-aの手動形式ではなくfolder-bの検出形式を使う
  it("Scenario: 同じ相対pathでも別tabなら手動プレビュー形式を引き継がない", () => {
    expect(effectivePreviewFormat(
      "memo.txt",
      null,
      "folder-b",
      { ownerTabId: "folder-a", path: "memo.txt", format: "markdown" },
    )).toBeNull();
  });

  // Feature: バイナリプレビュー自動再表示の抑止
  // Scenario: 閉じているバイナリプレビューは編集開始や保存で再表示しない
  // Given: テキストファイルを一度バイナリプレビューで開いた後に閉じている
  // When: 未保存編集の開始または保存によってメモリ/ファイルソースが切り替わる
  // Then: 閉じている間は再オープン対象にせず、開いている間だけ再同期対象にする
  it("Scenario: 閉じているバイナリプレビューは編集開始や保存で再表示しない", () => {
    const openedBinary = { ownerTabId: "tab-1", path: "C:\\work\\memo.txt", format: "binary" as const, binaryMemory: true };
    expect(shouldReopenBinaryPreviewOnSourceChange("binary", openedBinary, false, true)).toBe(false);
    expect(shouldReopenBinaryPreviewOnSourceChange("binary", { ...openedBinary, binaryMemory: false }, true, true)).toBe(false);
    expect(shouldReopenBinaryPreviewOnSourceChange("binary", openedBinary, false, false)).toBe(true);
    expect(shouldReopenBinaryPreviewOnSourceChange("binary", openedBinary, true, false)).toBe(false);
  });
});
