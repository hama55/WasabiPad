export interface FolderRefreshLoopPorts {
  hasFolderRoot: () => boolean;
  isDocumentHidden?: () => boolean;
  intervalMs?: number;
  refreshModifiedAt: () => void;
  refreshFolderEntries: () => Promise<void>;
  onError: (title: string, error: unknown) => Promise<void>;
}

export function startFolderRefreshLoop(ports: FolderRefreshLoopPorts): () => void {
  const isHidden = ports.isDocumentHidden ?? (() => document.hidden);
  const intervalMs = ports.intervalMs ?? 3000;
  let running = false;
  let errorReported = false;

  const tick = async () => {
    if (isHidden()) return;
    ports.refreshModifiedAt();
    if (!ports.hasFolderRoot() || running) return;
    running = true;
    try {
      await ports.refreshFolderEntries();
      errorReported = false;
    } catch (error) {
      if (!errorReported) {
        errorReported = true;
        await ports.onError("フォルダ一覧を更新できませんでした", error);
      }
    } finally {
      running = false;
    }
  };

  const timer = window.setInterval(() => {
    void tick();
  }, intervalMs);

  const onVisibilityChange = () => {
    if (!isHidden()) void tick();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
