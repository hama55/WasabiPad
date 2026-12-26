// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_CLOSE_NOTICE_DURATION_MS,
  AUTO_CLOSE_NOTICE_MESSAGE,
  createConfidentialArchiveAutoClose,
} from "./confidential-archive-auto-close";

describe("Feature: 機密アーカイブ自動クローズの無操作タイマー", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Given: 既定60分設定の無操作タイマーが起動している
  // When: 操作せずに60分経過する（onTimeout が true を返す）
  // Then: onTimeout が呼ばれ、画面上部に5秒間の控えめな通知が表示される
  it("Scenario: 60分無操作でタイムアウトし1件以上閉じたら通知を出す", async () => {
    const onTimeout = vi.fn(async () => true);
    const notify = vi.fn();
    const target = new EventTarget();
    const controller = createConfidentialArchiveAutoClose({
      getTimeoutMinutes: () => 60,
      onTimeout,
      notify,
      windowTarget: target,
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(onTimeout).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(AUTO_CLOSE_NOTICE_MESSAGE, AUTO_CLOSE_NOTICE_DURATION_MS);
    controller.dispose();
  });

  // Given: 機密アーカイブを開いていない（onTimeout が false を返す）
  // When: 設定時間無操作で経過する
  // Then: onTimeout は呼ばれるが通知は出さない
  it("Scenario: 閉じる対象がなければ通知を出さない", async () => {
    const onTimeout = vi.fn(async () => false);
    const notify = vi.fn();
    const controller = createConfidentialArchiveAutoClose({
      getTimeoutMinutes: () => 5,
      onTimeout,
      notify,
      windowTarget: new EventTarget(),
    });

    controller.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    controller.dispose();
  });

  // Given: 5分設定の無操作タイマーが起動している
  // When: 4分時点で mousemove を送ってもリセットされず、keydown や recordActivity（iframe操作）でリセットされる
  // Then: mousemove では5分時点で発火し、keydown / recordActivity 後はそこからさらに5分後に発火する
  it("Scenario: keydown や iframe 操作でタイマーがリセットされ mousemove ではリセットされない", async () => {
    const onTimeout1 = vi.fn(async () => true);
    const target1 = new EventTarget();
    const c1 = createConfidentialArchiveAutoClose({
      getTimeoutMinutes: () => 5,
      onTimeout: onTimeout1,
      notify: vi.fn(),
      windowTarget: target1,
    });
    c1.start();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    target1.dispatchEvent(new Event("mousemove"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onTimeout1).toHaveBeenCalledTimes(1);
    c1.dispose();

    const onTimeout2 = vi.fn(async () => true);
    const target2 = new EventTarget();
    const c2 = createConfidentialArchiveAutoClose({
      getTimeoutMinutes: () => 5,
      onTimeout: onTimeout2,
      notify: vi.fn(),
      windowTarget: target2,
    });
    c2.start();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    target2.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(onTimeout2).not.toHaveBeenCalled();

    // iframe からの操作通知
    c2.recordActivity();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(onTimeout2).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onTimeout2).toHaveBeenCalledTimes(1);
    c2.dispose();
  });

  // Given: 既定60分で起動し、すでに10分無操作で経過している
  // When: 設定を 5分 に短縮する、および 0（無効）に変更する
  // Then: 5分へ短縮時は即座にタイムアウトし、0（無効）ではタイムアウトしない
  it("Scenario: 設定変更で残り時間を即時再計算し、0（無効）では発火しない", async () => {
    const onTimeout = vi.fn(async () => true);
    const controller = createConfidentialArchiveAutoClose({
      getTimeoutMinutes: () => 60,
      onTimeout,
      notify: vi.fn(),
      windowTarget: new EventTarget(),
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(onTimeout).not.toHaveBeenCalled();

    controller.setTimeoutMinutes(5);
    await vi.advanceTimersByTimeAsync(0);
    expect(onTimeout).toHaveBeenCalledTimes(1);

    controller.setTimeoutMinutes(0);
    await vi.advanceTimersByTimeAsync(120 * 60_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});
