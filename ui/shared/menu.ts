// 共有ドロップダウンメニュー (タイトルバーのメニュー・お気に入りグループ・右クリックで使用)
import { createMenuIcon, type MenuItemIconClass } from "./menu-icons";
import { isMiddleClick } from "./interaction-constants";
import { runAsyncBoundary } from "./async-boundary";

type MenuAction = (event?: MouseEvent) => void | Promise<unknown>;
type MenuTrailingAction = { label: string; title: string; action: () => void | Promise<unknown> };

interface MenuItemBase {
  label: string;
  iconClass: MenuItemIconClass;
  key?: string; // ショートカット表示
  trailing?: MenuTrailingAction | MenuTrailingAction[];
  sep?: boolean; // trueならこの項目の前に区切り線
  favPath?: string; // お気に入りツリー上の位置。並べ替えD&Dの掴み手/落とし先になる
  onContextMenu?: (x: number, y: number) => void;
}

type SubmenuItem = MenuItemBase & { sub: MenuItem[]; action?: never };
type LeafMenuItem = MenuItemBase & { sub?: never; action: MenuAction };

export type MenuItem = SubmenuItem | LeafMenuItem;

function hasSubmenu(item: MenuItem): item is SubmenuItem {
  return Array.isArray(item.sub);
}

interface MenuState {
  root: HTMLElement;
  panels: HTMLElement[];
  contextPanels: HTMLElement[];
}

const dd = () => document.getElementById("dropdown")!;
let activeMenu: MenuState | null = null;

function invokeMenuCallback(callback: () => void | Promise<unknown>) {
  runAsyncBoundary(callback, (error) => {
    console.error("メニュー操作に失敗しました", error);
  });
}

function invokeLeaf(item: LeafMenuItem, event: MouseEvent) {
  hideMenu();
  invokeMenuCallback(() => item.action(event));
}

function positionMenu(el: HTMLElement, x: number, y: number) {
  el.style.left = "0px";
  el.style.top = "0px";
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
  el.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
}

function clearContextMenus(state: MenuState) {
  for (const menu of state.contextPanels.splice(0)) {
    menu.remove();
  }
}

function openOverlayPanel(
  state: MenuState,
  className: string,
  targetPanels: HTMLElement[],
  x: number,
  y: number,
  items: MenuItem[],
) {
  const panel = document.createElement("div");
  panel.className = className;
  state.root.appendChild(panel);
  targetPanels.push(panel);
  renderItems(state, panel, items);
  panel.hidden = false;
  positionMenu(panel, x, y);
}

function showSubmenu(state: MenuState, parent: HTMLElement, x: number, y: number, items: MenuItem[]) {
  if (activeMenu !== state) return;
  const contextIndex = state.contextPanels.indexOf(parent);
  if (contextIndex >= 0) {
    for (const menu of state.contextPanels.splice(contextIndex + 1)) {
      menu.remove();
    }
    openOverlayPanel(state, "dd-menu dd-submenu dd-context-menu", state.contextPanels, x, y, items);
    return;
  }
  const parentIndex = state.panels.indexOf(parent);
  if (parentIndex < 0) return;
  clearContextMenus(state);
  for (const menu of state.panels.splice(parentIndex + 1)) {
    menu.remove();
  }
  openOverlayPanel(state, "dd-menu dd-submenu", state.panels, x, y, items);
}

function renderItems(state: MenuState, el: HTMLElement, items: MenuItem[]) {
  for (const item of items) {
    if (item.sep) {
      const s = document.createElement("div");
      s.className = "dd-sep";
      el.appendChild(s);
    }
    const div = document.createElement("div");
    div.className = "dd-item";
    if (item.favPath) {
      div.dataset.favPath = item.favPath;
    }
    const label = document.createElement("span");
    label.className = "dd-label";
    label.append(createMenuIcon(item.iconClass));
    label.append(document.createTextNode(hasSubmenu(item) ? `${item.label} ▸` : item.label));
    div.appendChild(label);
    if (item.key) {
      const k = document.createElement("span");
      k.className = "dd-key";
      k.textContent = item.key;
      div.appendChild(k);
    }
    const trailingActions = item.trailing
      ? Array.isArray(item.trailing) ? item.trailing : [item.trailing]
      : [];
    if (trailingActions.length) {
      const trailingGroup = document.createElement("span");
      trailingGroup.className = "dd-trailing-actions";
      for (const trailingAction of trailingActions) {
        const trailing = document.createElement("button");
        trailing.className = "dd-trailing";
        trailing.textContent = trailingAction.label;
        trailing.title = trailingAction.title;
        trailing.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          hideMenu();
          invokeMenuCallback(trailingAction.action);
        });
        trailingGroup.appendChild(trailing);
      }
      div.appendChild(trailingGroup);
    }
    div.addEventListener("click", (e) => {
      e.stopPropagation();
      if (hasSubmenu(item)) {
        const r = div.getBoundingClientRect();
        showSubmenu(state, el, r.right, r.top, item.sub);
      } else {
        invokeLeaf(item, e);
      }
    });
    div.addEventListener("auxclick", (e) => {
      if (!isMiddleClick(e) || hasSubmenu(item)) return;
      e.preventDefault();
      e.stopPropagation();
      invokeLeaf(item, e);
    });
    const onContextMenu = item.onContextMenu;
    if (onContextMenu) {
      div.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        invokeMenuCallback(() => onContextMenu(e.clientX, e.clientY));
      });
    }
    el.appendChild(div);
  }
}

export function showMenu(x: number, y: number, items: MenuItem[]) {
  const el = dd();
  const state: MenuState = { root: el, panels: [el], contextPanels: [] };
  activeMenu = state;
  el.classList.add("dd-menu");
  el.replaceChildren();
  renderItems(state, el, items);
  el.hidden = false;
  positionMenu(el, x, y);
}

export function showContextMenu(x: number, y: number, items: MenuItem[]) {
  const state = activeMenu;
  if (!state || state.root.hidden) {
    showMenu(x, y, items);
    return;
  }
  clearContextMenus(state);
  openOverlayPanel(state, "dd-menu dd-context-menu", state.contextPanels, x, y, items);
}

export function hideMenu() {
  const el = dd();
  if (!el) return;
  el.hidden = true;
  // 非表示後も古い項目のイベントハンドラを保持しないため、DOMごと破棄する。
  el.replaceChildren();
  activeMenu = null;
}

window.addEventListener("mousedown", (e) => {
  if (!dd()?.contains(e.target as Node)) hideMenu();
});
window.addEventListener("blur", hideMenu);
