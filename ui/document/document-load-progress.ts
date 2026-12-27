import type { DocumentLoadProgress } from "../generated/DocumentLoadProgress";
import type { DocumentSaveProgress } from "../generated/DocumentSaveProgress";

export type { DocumentLoadProgress };

export function documentLoadProgressMessage(progress: Pick<DocumentLoadProgress, "percent">): string {
  const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
  return `読み込み中… ${percent}%`;
}

export function applyDocumentLoadProgress(
  loading: HTMLElement,
  message: HTMLElement,
  progress: Pick<DocumentLoadProgress, "percent">,
): boolean {
  if (loading.hidden) return false;
  message.textContent = documentLoadProgressMessage(progress);
  return true;
}

export function documentSaveProgressMessage(
  progress: Pick<DocumentSaveProgress, "percent" | "phase">,
): string {
  if (progress.phase === "syncing") {
    return "保存中… 99%（ディスク反映中…）";
  }
  const percent = Math.max(0, Math.min(99, Math.round(progress.percent)));
  return `保存中… ${percent}%`;
}

export function applyDocumentSaveProgress(
  loading: HTMLElement,
  message: HTMLElement,
  progress: Pick<DocumentSaveProgress, "percent" | "phase">,
): boolean {
  if (loading.hidden) return false;
  message.textContent = documentSaveProgressMessage(progress);
  return true;
}
