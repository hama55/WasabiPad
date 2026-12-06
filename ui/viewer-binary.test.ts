// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  BINARY_BYTES_PER_LINE,
  binaryLineCount,
  createBinaryPreviewController,
  createIpcBinarySource,
  createMemoryBinarySource,
  formatBinaryHexLine,
  offsetHexDigits,
} from "./viewer-binary";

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
