import type { ConfidentialArchiveAutoCloseMinutes } from "../settings/settings";

export const CONFIDENTIAL_ARCHIVE_ACTIVITY_EVENTS = [
  "keydown",
  "mousedown",
  "pointerdown",
  "wheel",
  "scroll",
] as const;

export const AUTO_CLOSE_NOTICE_MESSAGE =
  "一定時間操作がなかったため、機密アーカイブを閉じました";
export const AUTO_CLOSE_NOTICE_DURATION_MS = 5000;

export interface ConfidentialArchiveAutoCloseDeps {
  getTimeoutMinutes: () => ConfidentialArchiveAutoCloseMinutes;
  onTimeout: () => Promise<boolean> | boolean;
  notify: (message: string, durationMs?: number) => void;
  windowTarget?: EventTarget;
  now?: () => number;
  throttleMs?: number;
}

export interface ConfidentialArchiveAutoCloseController {
  start: () => void;
  recordActivity: () => void;
  setTimeoutMinutes: (minutes: ConfidentialArchiveAutoCloseMinutes) => void;
  dispose: () => void;
}

export function createConfidentialArchiveAutoClose(
  deps: ConfidentialArchiveAutoCloseDeps,
): ConfidentialArchiveAutoCloseController {
  const now = deps.now ?? (() => Date.now());
  const throttleMs = deps.throttleMs ?? 1000;
  const target = deps.windowTarget ?? window;

  let timeoutMinutes: ConfidentialArchiveAutoCloseMinutes = deps.getTimeoutMinutes();
  let lastActivityAt = now();
  let lastScheduledAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abortController: AbortController | null = null;
  let started = false;
  let disposed = false;
  let running = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleAfter = (delayMs: number) => {
    clearTimer();
    if (disposed || !started || timeoutMinutes <= 0) return;
    lastScheduledAt = now();
    timer = setTimeout(() => {
      timer = null;
      void runTimeout();
    }, Math.max(0, delayMs));
  };

  const runTimeout = async () => {
    if (disposed || running || timeoutMinutes <= 0) return;
    const elapsed = now() - lastActivityAt;
    const threshold = timeoutMinutes * 60_000;
    if (elapsed < threshold) {
      scheduleAfter(threshold - elapsed);
      return;
    }
    running = true;
    try {
      const closedAny = await deps.onTimeout();
      if (!disposed && closedAny) {
        deps.notify(AUTO_CLOSE_NOTICE_MESSAGE, AUTO_CLOSE_NOTICE_DURATION_MS);
      }
    } catch (error) {
      console.error("機密アーカイブの自動クローズに失敗しました", error);
    } finally {
      running = false;
      lastActivityAt = now();
      if (!disposed && started && timeoutMinutes > 0) {
        scheduleAfter(timeoutMinutes * 60_000);
      }
    }
  };

  const recordActivity = () => {
    if (disposed) return;
    const current = now();
    lastActivityAt = current;
    if (!started || timeoutMinutes <= 0) return;
    if (timer === null || current - lastScheduledAt >= throttleMs) {
      scheduleAfter(timeoutMinutes * 60_000);
    }
  };

  const setTimeoutMinutes = (minutes: ConfidentialArchiveAutoCloseMinutes) => {
    timeoutMinutes = minutes;
    if (disposed || !started) return;
    clearTimer();
    if (timeoutMinutes <= 0) return;
    const remaining = timeoutMinutes * 60_000 - (now() - lastActivityAt);
    if (remaining <= 0) {
      void runTimeout();
    } else {
      scheduleAfter(remaining);
    }
  };

  const start = () => {
    if (disposed || started) return;
    started = true;
    timeoutMinutes = deps.getTimeoutMinutes();
    lastActivityAt = now();
    abortController = new AbortController();
    const options: AddEventListenerOptions = {
      capture: true,
      passive: true,
      signal: abortController.signal,
    };
    for (const eventName of CONFIDENTIAL_ARCHIVE_ACTIVITY_EVENTS) {
      target.addEventListener(eventName, recordActivity, options);
    }
    if (timeoutMinutes > 0) {
      scheduleAfter(timeoutMinutes * 60_000);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    started = false;
    clearTimer();
    abortController?.abort();
    abortController = null;
  };

  return { start, recordActivity, setTimeoutMinutes, dispose };
}
