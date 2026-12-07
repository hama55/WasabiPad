// パス表示欄とその操作ボタン (#topbar) を1つの部品として閉じる。
// パスの解釈以外の判断 (開けるか/保存するか) は持たず、すべて ports へ委ねる。
import { preventMiddleClickDefault } from "./interaction-constants";
import { comparablePath } from "./path";

export interface AddressBarPorts {
  onOpen: (path: string, newTab?: boolean) => void;
  onSave: () => void;
  onSaveAs: () => void;
  onNew: () => void;
  onFind: () => void;
  onPick: () => void;
  onFavorite: () => void;
  onSettings: () => void;
}

export interface BreadcrumbSegment {
  label: string;
  path: string;
  isLink?: boolean;
  targetPath?: string;
  openInNewTab?: boolean;
}

// 前後空白をトリムし、両端が `"` で囲われている場合のみ1組取り除いて再トリムする。
export function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

// ドライブ文字は "C:\" で1区切り、以降は各フォルダ名。パンくずの各項目が
// そのまま「開く対象の絶対パス」になるよう、累積したパスを持たせる。
export function pathSegments(path: string): BreadcrumbSegment[] {
  const normalized = path.replaceAll("/", "\\");
  const drive = normalized.match(/^[A-Za-z]:\\/);
  if (!drive) return [{ label: path, path }];
  const root = drive[0];
  let current = root;
  return [
    { label: root.slice(0, -1), path: root },
    ...normalized.slice(root.length).split("\\").filter(Boolean).map((label) => {
      current += label;
      const segment = { label, path: current };
      current += "\\";
      return segment;
    }),
  ];
}

export class AddressBar {
  private input: HTMLInputElement;
  private breadcrumb: HTMLElement;
  private findButton: HTMLButtonElement;
  private folderRoot: string | null = null;
  private draftPath: string | null = null;
  private lastRender: { path: string; segments?: BreadcrumbSegment[] } | null = null;

  constructor(private host: HTMLElement, private ports: AddressBarPorts) {
    this.input = this.pick<HTMLInputElement>("addressbar");
    this.breadcrumb = this.pick("addressbar-breadcrumb");

    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const raw = this.path;
        const normalized = stripSurroundingQuotes(raw);
        if (normalized && !this.isDraftPath(normalized)) this.ports.onOpen(raw);
      } else if (e.key === "Escape") this.restoreBreadcrumb();
    });
    this.input.addEventListener("blur", () => this.restoreBreadcrumb());
    this.breadcrumb.addEventListener("click", () => this.edit());
    this.pick("addressbar-fav").addEventListener("click", ports.onFavorite);
    this.pick("addressbar-save").addEventListener("click", ports.onSave);
    this.pick("addressbar-save-as").addEventListener("click", ports.onSaveAs);
    this.pick("addressbar-new").addEventListener("click", ports.onNew);
    this.findButton = this.pick<HTMLButtonElement>("addressbar-find");
    this.findButton.addEventListener("click", ports.onFind);
    this.pick("addressbar-open").addEventListener("click", ports.onPick);
    this.pick("addressbar-settings").addEventListener("click", ports.onSettings);
  }

  private pick<T extends HTMLElement>(id: string): T {
    return this.host.querySelector<T>(`#${id}`)!;
  }

  // 入力中の値も含めた「いま指しているパス」。空なら空文字。
  get path(): string {
    return this.input.value.trim();
  }

  setFindActive(active: boolean) {
    this.findButton.classList.toggle("on", active);
    this.findButton.setAttribute("aria-pressed", String(active));
  }

  render(path: string, folderRoot: string | null = null, draft = false, segments?: BreadcrumbSegment[]) {
    this.folderRoot = folderRoot;
    this.draftPath = draft ? path : null;
    this.lastRender = { path, segments };
    this.renderPath(path, segments);
  }

  private restoreBreadcrumb() {
    const current = this.input.value;
    if (this.lastRender && current === this.lastRender.path) {
      this.renderPath(this.lastRender.path, this.lastRender.segments);
    } else {
      this.renderPath(current);
    }
  }

  private isDraftPath(path: string): boolean {
    return this.draftPath !== null && comparablePath(path) === comparablePath(this.draftPath);
  }

  private renderPath(path: string, segments?: BreadcrumbSegment[]) {
    const folderRootKey = this.folderRoot ? comparablePath(this.folderRoot) : null;
    this.input.value = path;
    const list = segments && segments.length > 0 ? segments : pathSegments(path);
    this.breadcrumb.replaceChildren(...list.flatMap((segment, index) => {
      const items: Node[] = [];
      if (index) {
        const separator = document.createElement("span");
        separator.className = "addressbar-sep";
        separator.textContent = ">";
        items.push(separator);
      }
      const button = document.createElement("button");
      button.className = "addressbar-crumb";
      if (segment.isLink) {
        const label = document.createElement("span");
        label.className = "addressbar-crumb-text";
        label.textContent = segment.label;
        const badge = document.createElement("span");
        badge.className = "addressbar-crumb-link";
        badge.setAttribute("aria-hidden", "true");
        badge.textContent = "↗";
        button.append(label, badge);
        button.title = segment.targetPath ?? segment.path;
      } else {
        button.textContent = segment.label;
        button.title = segment.path;
      }
      if (this.isDraftPath(segment.path)) {
        button.disabled = true;
        button.title = `${segment.path}（未保存）`;
      }
      const isFolderRoot = !segment.openInNewTab && folderRootKey !== null && comparablePath(segment.path) === folderRootKey;
      if (isFolderRoot) {
        button.classList.add("addressbar-crumb-root");
        button.setAttribute("aria-current", "location");
      }
      const open = (newTab: boolean) => {
        if (!this.isDraftPath(segment.path)) this.ports.onOpen(segment.path, newTab);
      };
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        open(segment.openInNewTab ? true : !isFolderRoot);
      });
      button.addEventListener("auxclick", (event) => {
        if (!preventMiddleClickDefault(event)) return;
        open(true);
      });
      items.push(button);
      return items;
    }));
    this.input.hidden = true;
    this.breadcrumb.hidden = false;
  }

  edit() {
    this.breadcrumb.hidden = true;
    this.input.hidden = false;
    this.input.focus();
    this.input.select();
  }
}
