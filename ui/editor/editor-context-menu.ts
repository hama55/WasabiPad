import type * as api from "../api";
import type { Pos } from "../api";
import type { LinePrefixAction } from "./line-prefix";
import { showMenu, type MenuItem } from "../shared/menu";
import { MENU_ICON } from "../shared/menu-icons";
import { MENU_LABELS } from "../shared/menu-labels";
import { createOpenAsMenu } from "../workspace/open-as-menu";
import {
  createRegisteredCommandMenu,
  type RegisteredCommandMenuPorts,
} from "../settings/registered-command-menu";
import { REGISTERED_COMMAND_LABELS } from "../settings/registered-command-model";
import { commandsForKind } from "../settings/registered-commands";
import { promptAndSaveRegisteredString } from "../settings/registered-string-dialog";
import {
  loadRegisteredStrings,
  registeredStringLabel,
  removeRegisteredString,
} from "../settings/registered-strings";
import { flushSettings } from "../settings/settings";

export interface EditorContextMenuContext {
  clientX: number;
  clientY: number;
  pos: Pos | null;
  readOnly: boolean;
  externalFilePath: string | null;
  registeredCommandPath: string | null;
  hasSelection: boolean;
  isMultiLineLinearSelection: boolean;
  hasDiagramSupport: boolean;
  registeredCommandPorts: RegisteredCommandMenuPorts;
  dispatch: (message: string, operation: () => void | Promise<unknown>) => void;
  revealInExplorer?: (path: string, isDir: boolean) => void | Promise<unknown>;
  openInNewTab?: () => void | Promise<unknown>;
  openInNewWindow?: (path: string) => void | Promise<unknown>;
  openAs?: (openAs: api.OpenAs) => void | Promise<unknown>;
  openExternally: (path: string) => void | Promise<unknown>;
  togglePreview: () => void;
  undo: (redo: boolean) => Promise<void>;
  copy: (cut: boolean) => Promise<void>;
  paste: () => Promise<void>;
  deleteSelection: () => Promise<void>;
  selectAll: () => Promise<void>;
  insertText: (text: string) => Promise<void>;
  editLinePrefixes: (action: LinePrefixAction) => Promise<void>;
  editDiagramAt: (pos: Pos) => Promise<void>;
  getSelectedText: () => Promise<string>;
  getLinearSelectedText: () => Promise<string>;
}

export function buildEditorContextMenuItems(
  ctx: Omit<EditorContextMenuContext, "clientX" | "clientY">,
): MenuItem[] {
  const items: MenuItem[] = [];
  const commandPath = ctx.externalFilePath;
  const hasOpenItems = Boolean(commandPath && (
    ctx.revealInExplorer || ctx.openInNewTab || ctx.openInNewWindow || ctx.openAs
  ));
  if (commandPath && ctx.revealInExplorer) {
    items.push({
      label: MENU_LABELS.explorer,
      iconClass: MENU_ICON.explorer,
      action: () => ctx.dispatch("エクスプローラで開けませんでした", () => ctx.revealInExplorer?.(commandPath, false)),
    });
  }
  if (commandPath && ctx.openInNewTab) {
    items.push({
      label: MENU_LABELS.newTab,
      iconClass: MENU_ICON.newTab,
      sep: Boolean(ctx.revealInExplorer),
      action: () => ctx.dispatch("新規タブで開けませんでした", () => ctx.openInNewTab?.()),
    });
  }
  if (commandPath && ctx.openInNewWindow) {
    items.push({
      label: MENU_LABELS.newWindow,
      iconClass: MENU_ICON.newWindow,
      action: () => ctx.dispatch("新規ウィンドウで開けませんでした", () => ctx.openInNewWindow?.(commandPath)),
    });
  }
  if (commandPath && ctx.openAs) {
    items.push({
      ...createOpenAsMenu((openAs) => ctx.dispatch(
        "指定した形式で開けませんでした",
        () => ctx.openAs?.(openAs),
      )),
    });
  }
  if (!ctx.readOnly) {
    items.push({
      label: "元に戻す",
      iconClass: MENU_ICON.undo,
      key: "Ctrl+Z",
      action: () => ctx.dispatch("編集を反映できませんでした", () => ctx.undo(false)),
      sep: hasOpenItems,
    });
    items.push({
      label: "やり直し",
      iconClass: MENU_ICON.redo,
      key: "Ctrl+Y",
      action: () => ctx.dispatch("編集を反映できませんでした", () => ctx.undo(true)),
    });
    items.push({
      label: "切り取り",
      iconClass: MENU_ICON.cut,
      key: "Ctrl+X",
      action: () => ctx.dispatch("切り取りできませんでした", () => ctx.copy(true)),
      sep: true,
    });
  }
  items.push({
    label: "コピー",
    iconClass: MENU_ICON.copy,
    key: "Ctrl+C",
    action: () => ctx.dispatch("クリップボードへコピーできませんでした", () => ctx.copy(false)),
    sep: ctx.readOnly,
  });
  if (!ctx.readOnly) {
    items.push({
      label: "貼り付け",
      iconClass: MENU_ICON.paste,
      key: "Ctrl+V",
      action: () => ctx.dispatch("クリップボードから貼り付けできませんでした", () => ctx.paste()),
    });
    items.push({
      label: MENU_LABELS.delete,
      iconClass: MENU_ICON.delete,
      action: () => {
        if (ctx.hasSelection) ctx.dispatch("編集を反映できませんでした", () => ctx.deleteSelection());
      },
    });
  }
  items.push({
    label: "すべて選択",
    iconClass: MENU_ICON.selectAll,
    key: "Ctrl+A",
    action: () => ctx.dispatch("全選択できませんでした", () => ctx.selectAll()),
  });
  let customStarted = false;
  const addCustomItem = (item: MenuItem) => {
    items.push(customStarted ? item : { ...item, sep: true });
    customStarted = true;
  };
  if (!ctx.readOnly) {
    if (ctx.isMultiLineLinearSelection) {
      addCustomItem({
        label: "行頭の一括編集",
        iconClass: MENU_ICON.more,
        sub: [
          {
            label: "連番を追加 (1. )",
            iconClass: MENU_ICON.more,
            action: () => ctx.dispatch("行頭の連番を追加できませんでした", () => ctx.editLinePrefixes("number")),
          },
          {
            label: "箇条書きを追加 (- )",
            iconClass: MENU_ICON.more,
            action: () => ctx.dispatch("行頭の箇条書きを追加できませんでした", () => ctx.editLinePrefixes("dash")),
          },
          {
            label: "箇条書きを追加 (・)",
            iconClass: MENU_ICON.more,
            action: () => ctx.dispatch("行頭の箇条書きを追加できませんでした", () => ctx.editLinePrefixes("bullet")),
          },
          {
            label: "先頭の連番・記号を削除",
            iconClass: MENU_ICON.delete,
            sep: true,
            action: () => ctx.dispatch("行頭の連番・記号を削除できませんでした", () => ctx.editLinePrefixes("remove")),
          },
        ],
      });
    }
    if (ctx.hasDiagramSupport && ctx.pos) {
      const targetPos = { ...ctx.pos };
      addCustomItem({
        label: "図を編集",
        iconClass: MENU_ICON.image,
        action: () => ctx.dispatch("図を編集できませんでした", () => ctx.editDiagramAt(targetPos)),
      });
    }
    const addRegisteredString: MenuItem = {
      label: "選択範囲を登録文字列に追加",
      iconClass: MENU_ICON.registeredString,
      action: () => ctx.dispatch("登録文字列に追加できませんでした", async () => {
        const selected = await ctx.getLinearSelectedText();
        await promptAndSaveRegisteredString(
          ctx.registeredCommandPorts.promptFields,
          undefined,
          selected,
        );
      }),
    };
    const registered = loadRegisteredStrings();
    if (registered.length) {
      addCustomItem({
        label: "登録文字列",
        iconClass: MENU_ICON.registeredString,
        sub: [
          ...registered.map((text) => ({
            label: registeredStringLabel(text),
            iconClass: MENU_ICON.registeredString,
            action: () => ctx.dispatch("登録文字列を挿入できませんでした", () => ctx.insertText(text)),
            trailing: [
              {
                label: "⚙",
                title: "この登録文字列を編集",
                action: () => ctx.dispatch(
                  "登録文字列を編集できませんでした",
                  () => promptAndSaveRegisteredString(ctx.registeredCommandPorts.promptFields, text),
                ),
              },
              {
                label: "×",
                title: "登録文字列を削除",
                action: () => ctx.dispatch("登録文字列を削除できませんでした", async () => {
                  removeRegisteredString(text);
                  await flushSettings();
                }),
              },
            ],
          })),
          ...(ctx.hasSelection ? [{ ...addRegisteredString, sep: true }] : []),
        ],
      });
    } else if (ctx.hasSelection) {
      addCustomItem(addRegisteredString);
    }
  }
  if (ctx.registeredCommandPath || (ctx.hasSelection && commandsForKind("string").some((c) => c.outputPreview))) {
    const registeredCommandServices = {
      ...ctx.registeredCommandPorts,
      run: (title: string, operation: () => void | Promise<unknown>) => ctx.dispatch(title, operation),
    };
    if (ctx.registeredCommandPath) {
      const hasFileCommands = commandsForKind("file").length > 0;
      const fileMenu = createRegisteredCommandMenu(
        { path: ctx.registeredCommandPath, valueKind: "file" },
        registeredCommandServices,
      );
      if (hasFileCommands) fileMenu.label = REGISTERED_COMMAND_LABELS.file;
      if (!ctx.hasSelection || hasFileCommands) addCustomItem(fileMenu);
    }
    if (ctx.hasSelection) {
      const stringMenu = createRegisteredCommandMenu({
        path: ctx.registeredCommandPath ?? "",
        value: () => ctx.getSelectedText(),
        valueKind: "string",
      }, registeredCommandServices);
      if (commandsForKind("string").length) stringMenu.label = REGISTERED_COMMAND_LABELS.string;
      addCustomItem(stringMenu);
    }
  }
  items.push({
    label: "プレビュー",
    iconClass: MENU_ICON.text,
    action: () => ctx.dispatch("プレビューを切り替えられませんでした", () => ctx.togglePreview()),
    sep: true,
  });
  if (commandPath) {
    items.push({
      label: MENU_LABELS.external,
      iconClass: MENU_ICON.external,
      action: () => ctx.dispatch("Windowsアプリで開けませんでした", () => ctx.openExternally(commandPath)),
      sep: true,
    });
  }
  return items;
}

export function showEditorContextMenu(ctx: EditorContextMenuContext): void {
  const { clientX, clientY, ...rest } = ctx;
  showMenu(clientX, clientY, buildEditorContextMenuItems(rest));
}
