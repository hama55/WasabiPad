import { documentPathOf, type DocumentSession } from "../document/session";
import { comparableDocumentPath } from "../shared/path";

export interface DiffLauncherPorts {
  isDiffEnabled: () => boolean;
  getActiveTabId: () => string | null;
  getCurrentSession: () => Readonly<DocumentSession>;
  navigateTreeEntry: (relPath: string) => Promise<boolean>;
  setDiffTargetEntry: (relPath: string) => Promise<string>;
  openDiffPreview: (session: Readonly<DocumentSession>, path: string, targetPath: string) => void;
}

export async function openFilesInDiff(
  firstRelPath: string,
  secondRelPath: string,
  ports: DiffLauncherPorts,
): Promise<void> {
  if (!ports.isDiffEnabled()) return;
  const activeTabIdBefore = ports.getActiveTabId();
  if (!await ports.navigateTreeEntry(firstRelPath)) return;
  if (ports.getActiveTabId() !== activeTabIdBefore) return;
  if (comparableDocumentPath(ports.getCurrentSession().selectedRelPath) !== comparableDocumentPath(firstRelPath)) return;
  const targetPath = await ports.setDiffTargetEntry(secondRelPath);
  if (ports.getActiveTabId() !== activeTabIdBefore) return;
  if (comparableDocumentPath(ports.getCurrentSession().selectedRelPath) !== comparableDocumentPath(firstRelPath)) return;
  const session = ports.getCurrentSession();
  ports.openDiffPreview(session, documentPathOf(session), targetPath);
}
