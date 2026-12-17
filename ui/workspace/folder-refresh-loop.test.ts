// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { startFolderRefreshLoop } from "./folder-refresh-loop";

afterEach(() => {
  vi.useRealTimers();
});

describe("Feature: 定期フォルダ更新ループ", () => {
  // Feature: 定期フォルダ更新ループ
  // Scenario: 非表示タブ中はスキップしエラーは復旧まで1度だけ報告しdisposeで停止する
  // Given: startFolderRefreshLoop を 1000ms 間隔で開始した状態
  // When: 非表示時・失敗2連続・成功復旧・失敗再発・dispose後を進める
  // Then: 非表示時は未呼出、連続失敗では1度だけ onError 通知、復旧後の再失敗で再通知、dispose後は停止する
  it("Scenario: skips when hidden, deduplicates errors until recovery, and stops on dispose", async () => {
    vi.useFakeTimers();
    let hidden = true;
    const refreshModifiedAt = vi.fn();
    const refreshFolderEntries = vi.fn<() => Promise<void>>();
    const onError = vi.fn(async () => {});

    const stop = startFolderRefreshLoop({
      hasFolderRoot: () => true,
      isDocumentHidden: () => hidden,
      intervalMs: 1000,
      refreshModifiedAt,
      refreshFolderEntries,
      onError,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(refreshModifiedAt).not.toHaveBeenCalled();

    hidden = false;
    refreshFolderEntries.mockRejectedValueOnce(new Error("io1"));
    refreshFolderEntries.mockRejectedValueOnce(new Error("io2"));
    refreshFolderEntries.mockResolvedValueOnce(undefined);
    refreshFolderEntries.mockRejectedValueOnce(new Error("io3"));

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onError).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onError).toHaveBeenCalledTimes(2);

    stop();
    const countBefore = refreshModifiedAt.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(refreshModifiedAt.mock.calls.length).toBe(countBefore);
  });
});
