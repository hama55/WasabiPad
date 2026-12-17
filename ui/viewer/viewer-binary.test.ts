// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BINARY_BYTES_PER_LINE,
  binaryLineCount,
  createBinaryPreviewController,
  createIpcBinarySource,
  createMemoryBinarySource,
  findBytesInBuffer,
  formatBinaryHexLine,
  offsetHexDigits,
  parseBinarySearchQuery,
} from "./viewer-binary";

const viewerCss = readFileSync(resolve(process.cwd(), "ui/viewer.css"), "utf8");

describe("Feature: バイナリプレビューの16進・ASCII整形", () => {
  // Scenario: 16バイト行をオフセット・16進バイト列・印字可能ASCII文字列へ整形する
  // Given: 制御文字・印字可能ASCII・非ASCIIを含む16バイト列とオフセット0
  // When: formatBinaryHexLineを呼ぶ
  // Then: 8桁16進オフセット・8バイト区切りの16進表記・印字可能ASCII以外はドットになる
  it("Scenario: 16バイト行を8桁オフセット・16進・ASCIIへ整形する", () => {
    const bytes = new Uint8Array([
      0x00, 0x1f, 0x20, 0x41, 0x42, 0x43, 0x7e, 0x7f,
      0x80, 0xff, 0x30, 0x39, 0x0a, 0x0d, 0x09, 0x5a,
    ]);
    const line = formatBinaryHexLine(bytes, 0, 8);
    expect(BINARY_BYTES_PER_LINE).toBe(16);
    expect(line.offsetText).toBe("00000000");
    expect(line.hexText).toBe("00 1F 20 41 42 43 7E 7F  80 FF 30 39 0A 0D 09 5A");
    expect(line.asciiText).toBe(".. ABC~...09...Z");
  });

  // Scenario: 16バイト未満の最終行を固定幅へパディングする
  // Given: 3バイトの末尾チャンクとオフセット0x10
  // When: formatBinaryHexLineを呼ぶ
  // Then: 16進欄が16バイト分の幅で空白埋めされ、ASCII欄は実バイト数分だけ表示される
  it("Scenario: 16バイト未満の最終行を固定幅に揃える", () => {
    const bytes = new Uint8Array([0x48, 0x69, 0x21]);
    const line = formatBinaryHexLine(bytes, 0x10, 8);
    expect(line.offsetText).toBe("00000010");
    expect(line.hexText).toHaveLength("00 1F 20 41 42 43 7E 7F  80 FF 30 39 0A 0D 09 5A".length);
    expect(line.hexText.trimEnd()).toBe("48 69 21");
    expect(line.asciiText).toBe("Hi!");
  });

  // Scenario: 総バイト数から行数とオフセット桁数を計算する
  // Given: 0バイト、17バイト、4GiB超のサイズ
  // When: binaryLineCount と offsetHexDigits を呼ぶ
  // Then: 0バイトは0行・8桁、17バイトは2行・8桁、4GiB超は9桁以上になる
  it("Scenario: 行数とオフセット桁数を総バイト数に応じて算出する", () => {
    expect(binaryLineCount(0)).toBe(0);
    expect(binaryLineCount(16)).toBe(1);
    expect(binaryLineCount(17)).toBe(2);
    expect(offsetHexDigits(0)).toBe(8);
    expect(offsetHexDigits(0x1_0000_0000)).toBe(8);
    expect(offsetHexDigits(0x1_0000_0001)).toBe(9);
  });
});

describe("Feature: バイナリプレビューのバイトソース", () => {
  // Scenario: メモリソースは未保存テキストをUTF-8バイト列として提供する
  // Given: 日本語を含む文字列 "Aあ"
  // When: createMemoryBinarySource を生成して probe / read を呼ぶ
  // Then: UTF-8の4バイト (0x41, 0xE3, 0x81, 0x82) が返る
  it("Scenario: 未保存テキストをUTF-8バイト列としてスライス提供する", async () => {
    const source = createMemoryBinarySource("Aあ");
    const info = await source.probe();
    expect(info.totalBytes).toBe(4);
    expect(Array.from(await source.read(0, 16))).toEqual([0x41, 0xe3, 0x81, 0x82]);
    expect(Array.from(await source.read(1, 2))).toEqual([0xe3, 0x81]);
    expect(Array.from(await source.read(10, 4))).toEqual([]);
  });

  // Scenario: IPCチャンクソースはページ単位でキャッシュし同時リクエストを重複排除する
  // Given: ページサイズ64バイトのIPCソース
  // When: 同一ページ内を並列2回・続けて再読込する
  // Then: readChunk IPC は1回だけ呼ばれ、正しい部分スライスが返る
  it("Scenario: IPCチャンクソースがページキャッシュと重複排除を行う", async () => {
    const full = Uint8Array.from({ length: 128 }, (_, i) => i);
    const probe = vi.fn(async () => ({ totalBytes: full.length }));
    const readChunk = vi.fn(async (offset: number, length: number) =>
      full.slice(offset, offset + length).buffer,
    );
    const source = createIpcBinarySource({ probe, readChunk }, 64);

    expect((await source.probe()).totalBytes).toBe(128);
    const [a, b] = await Promise.all([source.read(0, 16), source.read(16, 16)]);
    const c = await source.read(32, 16);

    expect(readChunk).toHaveBeenCalledTimes(1);
    expect(readChunk).toHaveBeenCalledWith(0, 64);
    expect(Array.from(a)).toEqual(Array.from({ length: 16 }, (_, i) => i));
    expect(Array.from(b)).toEqual(Array.from({ length: 16 }, (_, i) => i + 16));
    expect(Array.from(c)).toEqual(Array.from({ length: 16 }, (_, i) => i + 32));
  });
});

describe("Feature: バイナリプレビューの仮想スクロール表示", () => {
  // Scenario: 初期表示と未保存テキスト更新でバイナリプレビューを描画する
  // Given: メモリソースを接続したバイナリプレビューコントローラ
  // When: load() し、さらに updateText() で内容を更新する
  // Then: オフセット・16進・ASCII行とサマリが描画され、更新内容へ追従する
  it("Scenario: 初期表示とメモリテキスト更新でバイナリプレビューを描画する", async () => {
    const host = document.createElement("div");
    const summary = document.createElement("span");
    const controller = createBinaryPreviewController(host, summary, createMemoryBinarySource("Hello"));

    await controller.load();
    const lines = host.querySelectorAll(".binary-line");
    expect(lines).toHaveLength(1);
    expect(lines[0].querySelector(".binary-offset")?.textContent).toBe("00000000");
    expect(lines[0].querySelector(".binary-hex")?.textContent?.trimEnd()).toBe("48 65 6C 6C 6F");
    expect(lines[0].querySelector(".binary-ascii")?.textContent).toBe("Hello");
    expect(summary.textContent).toContain("5");

    expect(controller.updateText("AB")).toBe(true);
    await vi.waitFor(() => {
      expect(host.querySelector(".binary-ascii")?.textContent).toBe("AB");
    });
    controller.dispose();
  });

  // Scenario: 0バイトファイルでも空表示として安全に描画する
  // Given: 空のメモリソース
  // When: load() を呼ぶ
  // Then: エラーにならず0バイト表示となる
  it("Scenario: 0バイトファイルを安全に表示する", async () => {
    const host = document.createElement("div");
    const summary = document.createElement("span");
    const controller = createBinaryPreviewController(host, summary, createMemoryBinarySource(""));

    await controller.load();
    expect(host.querySelector(".binary-empty")?.textContent).toContain("0 バイト");
    expect(summary.textContent).toContain("0 バイト");
    controller.dispose();
  });

  // Scenario: 大容量ファイルのscaleModeスクロールでもオーバースキャン分のオフセットを補正する
  // Given: 16MB（100万行、scaleMode有効）を返すIPCソース
  // When: 途中位置へスクロールして再描画する
  // Then: linesHostのtranslateYがオーバースキャン行数分だけ補正される
  it("Scenario: 大容量scaleMode時のスクロール描画位置をオーバースキャン分補正する", async () => {
    const totalBytes = 16 * 1024 * 1024;
    const source = createIpcBinarySource({
      probe: async () => ({ totalBytes }),
      readChunk: async (_offset, length) => new Uint8Array(length).fill(0x41).buffer,
    });
    const host = document.createElement("div");
    const summary = document.createElement("span");
    const controller = createBinaryPreviewController(host, summary, source);
    await controller.load();

    const viewport = host.querySelector<HTMLElement>(".binary-viewport")!;
    const linesHost = host.querySelector<HTMLElement>(".binary-lines")!;
    viewport.scrollTop = 100_000;
    viewport.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      const match = linesHost.style.transform.match(/translateY\((\d+)px\)/);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBe(100_000 - 6 * 20);
    });
    controller.dispose();
  });
});

describe("Feature: バイナリプレビューの検索と縦揃えレイアウト", () => {
  // Scenario: ASCIIおよび16進バイト列クエリを正しくパースし不正形式を拒否する
  // Given: ASCII文字列、区切り文字付き16進文字列、奇数桁・非16進の不正文字列
  // When: parseBinarySearchQueryを呼ぶ
  // Then: 有効入力は期待バイト列、不正16進はエラーメッセージを返す
  it("Scenario: ASCII/Hexクエリのパースと不正入力検証を行う", () => {
    const ascii = parseBinarySearchQuery("Hi!", "ascii");
    expect(ascii.ok && Array.from(ascii.bytes)).toEqual([0x48, 0x69, 0x21]);

    const hex = parseBinarySearchQuery("0xFF d8-FF:00", "hex");
    expect(hex.ok && Array.from(hex.bytes)).toEqual([0xff, 0xd8, 0xff, 0x00]);

    const odd = parseBinarySearchQuery("FFF", "hex");
    expect(odd.ok).toBe(false);
    if (!odd.ok) expect(odd.error.length).toBeGreaterThan(0);

    const invalid = parseBinarySearchQuery("ZZ", "hex");
    expect(invalid.ok).toBe(false);
  });

  // Scenario: メモリバッファ検索が前方・後方・ラップアラウンドで一致位置を返す
  // Given: 同一パターンが複数回現れるバイト列
  // When: findBytesInBufferを前方・後方・末尾超過で呼ぶ
  // Then: 各方向とラップアラウンドで正しい開始オフセットを返す
  it("Scenario: メモリバッファを前方・後方・ラップアラウンド検索する", () => {
    const hay = new TextEncoder().encode("ab--ab--ab");
    const needle = new TextEncoder().encode("ab");
    expect(findBytesInBuffer(hay, needle, 0, true)).toBe(0);
    expect(findBytesInBuffer(hay, needle, 1, true)).toBe(4);
    expect(findBytesInBuffer(hay, needle, 9, true)).toBe(0);
    expect(findBytesInBuffer(hay, needle, 9, false)).toBe(8);
    expect(findBytesInBuffer(hay, needle, 7, false)).toBe(4);
    expect(findBytesInBuffer(hay, needle, 0, false)).toBe(0);
  });

  // Scenario: 検索UIからASCII/Hex検索すると一致バイトがハイライトされ、ヘッダーはviewport内に配置される
  // Given: "Hello World Hello" を持つバイナリプレビュー
  // When: "World" をASCII検索し、次に "48 65" をHex検索する
  // Then: 16進欄とASCII欄に mark.binary-match が描画され、ステータスに一致オフセットが出る
  it("Scenario: 検索UIで一致バイトをハイライトし縦揃え構造を維持する", async () => {
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const summary = document.createElement("span");
    const controller = createBinaryPreviewController(host, summary, createMemoryBinarySource("Hello World Hello"));
    await controller.load();

    // ヘッダーがスクロールコンテナ内にあること＋等幅フォント固定スタイル
    expect(host.querySelector(".binary-viewport > .binary-header")).not.toBeNull();
    expect(viewerCss).toContain("Consolas");
    expect(viewerCss).toContain("tabular-nums");

    const mode = host.querySelector<HTMLSelectElement>(".binary-search-mode")!;
    const input = host.querySelector<HTMLInputElement>(".binary-search-input")!;
    const nextBtn = host.querySelector<HTMLButtonElement>(".binary-search-next")!;
    const status = host.querySelector<HTMLElement>(".binary-search-status")!;

    controller.focusSearch();
    expect(document.activeElement).toBe(input);

    input.value = "World";
    nextBtn.click();
    await vi.waitFor(() => expect(status.textContent).toBe("一致: 0x00000006"));
    const marks = host.querySelectorAll("mark.binary-match");
    expect(marks.length).toBeGreaterThanOrEqual(2);
    expect([...marks].some((m) => m.textContent === "World")).toBe(true);

    mode.value = "hex";
    mode.dispatchEvent(new Event("change"));
    input.value = "48 65";
    nextBtn.click();
    await vi.waitFor(() => expect(status.textContent).toBe("一致: 0x00000000"));
    expect([...host.querySelectorAll("mark.binary-match")].some((m) => m.textContent === "48 65")).toBe(true);

    controller.dispose();
  });

  // Feature: バイナリプレビューの連続 load() 競合防止
  // Scenario: 先行する load() の probe() が後続の load() より遅く完了しても古い結果で上書きされない
  // Given: probe() の完了順を制御できるカスタム BinarySource
  // When: 1回目の load() を開始し、完了前に2回目の load() を完了させてから1回目を解決する
  // Then: 2回目の totalBytes と表示内容が維持され、1回目の古いサイズで上書きされない
  it("Scenario: 連続 load() で古い probe() 応答が新しい表示を上書きしない", async () => {
    const host = document.createElement("div");
    const summary = document.createElement("span");
    let resolveFirst!: (info: { totalBytes: number }) => void;
    let probeCall = 0;
    const latestBytes = new TextEncoder().encode("NEW!!");
    const controller = createBinaryPreviewController(host, summary, {
      isMemory: true,
      probe: () => {
        probeCall += 1;
        if (probeCall === 1) {
          return new Promise((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve({ totalBytes: latestBytes.length });
      },
      read: async (offset, length) => latestBytes.slice(offset, offset + length),
      search: async () => null,
      updateText: () => {},
    });

    const first = controller.load();
    controller.updateText("NEW!!");
    await vi.waitFor(() => {
      expect(summary.textContent).toContain("5");
    });

    resolveFirst({ totalBytes: 9999 });
    await first;

    expect(summary.textContent).toContain("5");
    expect(summary.textContent).not.toContain("9,999");
    controller.dispose();
  });

  // Feature: バイナリシグネチャのリファレンス一覧とハイライト
  // Scenario: 検出されたシグネチャをクリックすると該当バイト列をハイライトし、パネルを開閉できる
  // Given: UTF-8 BOM (EF BB BF) 付きのデータでバイナリプレビューを開く
  // When: 右パネルの検出一覧から UTF-8 BOM をクリックし、続いてトグルボタンでパネルを閉じる
  // Then: EF BB BF が mark.binary-match でハイライトされ、トグル操作で右パネルが非表示になる
  it("Scenario: 検出されたシグネチャをクリックすると該当バイト列がハイライトされ、パネルを開閉できる", async () => {
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const summary = document.createElement("span");
    const controller = createBinaryPreviewController(host, summary, createMemoryBinarySource("\uFEFFHello"));
    await controller.load();

    await vi.waitFor(() => {
      const items = [...host.querySelectorAll<HTMLButtonElement>(".binary-sig-item")];
      expect(items.some((btn) => btn.textContent?.includes("UTF-8 BOM"))).toBe(true);
    });

    const bomItem = [...host.querySelectorAll<HTMLButtonElement>(".binary-sig-item")]
      .find((btn) => btn.textContent?.includes("UTF-8 BOM"))!;
    bomItem.click();

    await vi.waitFor(() => {
      const marks = [...host.querySelectorAll("mark.binary-match")];
      expect(marks.some((m) => m.textContent === "EF BB BF")).toBe(true);
    });

    const toggleBtn = host.querySelector<HTMLButtonElement>(".binary-sig-toggle")!;
    const panel = host.querySelector<HTMLElement>(".binary-sig-panel")!;
    expect(panel.hidden).toBe(false);
    toggleBtn.click();
    expect(panel.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

    controller.dispose();
  });
});
