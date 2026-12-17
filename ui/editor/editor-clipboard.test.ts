import { describe, expect, it, vi } from "vitest";

const { readTextMock } = vi.hoisted(() => ({
  readTextMock: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: readTextMock,
}));

vi.mock("../settings/settings", () => ({
  getSetting: vi.fn((key: string) => {
    if (key === "pastedImageWidthEnabled") return false;
    return 600;
  }),
}));

import {
  insertPastedImage,
  normalizeClipboardText,
  pasteFromClipboard,
  RectangularClipboard,
  type EditorClipboardHost,
} from "./editor-clipboard";

function createHost(overrides: Partial<EditorClipboardHost> = {}): EditorClipboardHost {
  return {
    isReadOnly: () => false,
    getGeneration: () => 1,
    hasImagePasteHandler: () => true,
    savePastedImage: vi.fn(async () => "doc.assets/pasted.png"),
    insertText: vi.fn(async () => {}),
    pasteBlock: vi.fn(async () => {}),
    maybeAutoOpenMarkdownPreview: vi.fn(async () => {}),
    dispatch: vi.fn((_, op) => { void op(); }),
    ...overrides,
  };
}

describe("Feature: 矩形クリップボード状態", () => {
  // Given: 「bc\nBC」を矩形コピーした状態
  // When: 同じ文字列を問い合わせる
  // Then: 貼り付け対象の行をスナップショットで返す
  it("Scenario: 同じクリップボード文字列から矩形行を取得する", () => {
    const clipboard = new RectangularClipboard();
    clipboard.set("bc\nBC");

    const rows = clipboard.rowsFor("bc\nBC");
    expect(rows).toEqual(["bc", "BC"]);
    rows?.push("stale");
    expect(clipboard.rowsFor("bc\nBC")).toEqual(["bc", "BC"]);
  });

  // Given: 矩形コピーのメタデータが残っている
  // When: ネイティブクリップボードへの書き込み失敗後に状態を消す
  // Then: 同じ文字列でも通常貼り付けへフォールバックできる
  it("Scenario: クリップボード失敗後は矩形メタデータを使わない", () => {
    const clipboard = new RectangularClipboard();
    clipboard.set("bc\nBC");
    clipboard.clear();

    expect(clipboard.rowsFor("bc\nBC")).toBeNull();
  });
});

describe("Feature: エディタのクリップボード貼り付け", () => {
  // Feature: エディタのクリップボード貼り付け
  // Scenario: クリップボードにテキストがあるときは改行を正規化してテキスト挿入する
  //   Given クリップボードに CRLF を含むテキストがある
  //   When pasteFromClipboard を実行する
  //   Then LF に正規化されたテキストが insertText へ渡される
  it("Scenario: クリップボードにテキストがあるときは改行を正規化してテキスト挿入する", async () => {
    readTextMock.mockResolvedValueOnce("line1\r\nline2\rline3");
    const host = createHost();

    await pasteFromClipboard(host, new RectangularClipboard());

    expect(normalizeClipboardText("a\r\nb\rc")).toBe("a\nb\nc");
    expect(host.insertText).toHaveBeenCalledWith("line1\nline2\nline3");
    expect(host.savePastedImage).not.toHaveBeenCalled();
  });

  // Feature: エディタのクリップボード貼り付け
  // Scenario: 画像を貼り付けると保存後にimgタグを挿入しMarkdownプレビューを自動オープンする
  //   Given 編集可能な文書と画像保存ハンドラがある
  //   When insertPastedImage を実行する
  //   Then 保存されたパスを含むimgタグが挿入され、プレビュー自動オープンが呼ばれる
  it("Scenario: 画像を貼り付けると保存後にimgタグを挿入しMarkdownプレビューを自動オープンする", async () => {
    const host = createHost();

    await insertPastedImage(host, [1, 2, 3], "image/png");

    expect(host.savePastedImage).toHaveBeenCalledWith([1, 2, 3], "image/png");
    expect(host.insertText).toHaveBeenCalledWith('<img src="doc.assets/pasted.png" alt="貼り付け画像">\n');
    expect(host.maybeAutoOpenMarkdownPreview).toHaveBeenCalledTimes(1);
  });

  // Feature: エディタのクリップボード貼り付け
  // Scenario: 画像保存中に文書世代が変わった場合は挿入せず中断する
  //   Given 画像保存の非同期処理中に文書世代がインクリメントされる
  //   When insertPastedImage を実行する
  //   Then insertText もプレビュー自動オープンも呼ばれない
  it("Scenario: 画像保存中に文書世代が変わった場合は挿入せず中断する", async () => {
    let generation = 1;
    const host = createHost({
      getGeneration: () => generation,
      savePastedImage: vi.fn(async () => {
        generation = 2;
        return "doc.assets/pasted.png";
      }),
    });

    await insertPastedImage(host, [1, 2, 3], "image/png", 1);

    expect(host.insertText).not.toHaveBeenCalled();
    expect(host.maybeAutoOpenMarkdownPreview).not.toHaveBeenCalled();
  });
});
