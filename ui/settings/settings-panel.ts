import packageInfo from "../../package.json";
import { releaseTag } from "../../version-policy.mjs";
import { APP_NAME } from "../app-config";
import { formatByteSize, formatFontFamily } from "../shared/format";
import { FONT_FAMILIES, INDENT_SIZES, isValidFontSize, MAX_FONT_SIZE, MIN_FONT_SIZE } from "./font-controls";
import { iconButton } from "../shared/icon-button";
import { openModal } from "../shared/modal";
import { createMenuIcon, MENU_ICON, type MenuItemIconClass } from "../shared/menu-icons";
import {
  commandValueKind,
  REGISTERED_COMMAND_LABELS,
  type CommandValueKind,
  type RegisteredCommand,
} from "./registered-command-model";
import { registeredStringLabel } from "./registered-strings";
import { confirmMessage, showMessage } from "../shared/prompt";
import {
  isValidConfidentialArchiveAutoCloseMinutes,
  isValidPastedImageWidth,
  isValidPrivacyMaskChar,
  isValidPrivacyVisibleRadius,
  MAX_PASTED_IMAGE_WIDTH,
  MAX_PRIVACY_VISIBLE_RADIUS,
  MIN_PRIVACY_VISIBLE_RADIUS,
  isValidSqlitePreviewRows,
  isValidMarkdownLineHeight,
  MAX_MARKDOWN_LINE_HEIGHT,
  MIN_MARKDOWN_LINE_HEIGHT,
  type Settings,
} from "./settings";
import {
  externalPreviewAdapterName,
  type ExternalPreviewAdapter,
} from "../shared/external-preview-adapter-model";
import { THEME_LABELS, THEMES, type Theme } from "./theme";
import { isPreviewPlacement } from "../shared/preview-layout";
import type { PreviewCacheInfo } from "../api";
import {
  isStandardPreviewEnabled,
  STANDARD_PREVIEW_FORMATS,
  supportsAutoOpenStandardPreview,
  viewerFormatForAutomaticPreview,
  viewerFormatSpec,
  type EnabledStandardPreviews,
} from "../shared/viewer-formats";

export interface SettingsPanelPorts {
  getTheme: () => Theme;
  setTheme: (theme: Theme) => void;
  getSetting: <K extends keyof Settings>(key: K) => Settings[K];
  setSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  pickPreviewCacheDirectory?: (defaultPath?: string) => string | null | Promise<string | null>;
  pickExternalPreviewTemporaryDirectory?: (defaultPath?: string) => string | null | Promise<string | null>;
  flushSettings: () => Promise<void>;
  clearPreviewCache?: () => void | Promise<void>;
  getPreviewCacheInfo?: () => PreviewCacheInfo | null | Promise<PreviewCacheInfo | null>;
  openSearchSettings: () => void;
  openRegisteredString: (current?: string) => void;
  openRegisteredCommand: (kind: CommandValueKind, command?: RegisteredCommand) => void;
  openExternalPreviewAdapter: (adapter?: ExternalPreviewAdapter, onSaved?: () => void) => void;
  confirmReset: () => boolean | Promise<boolean>;
  resetSettings: () => void | Promise<void>;
}

export type { PreviewCacheInfo };

export interface SettingsCloseHandle {
  close: () => void;
}

export interface SettingsModalState {
  scrollTop: number;
  activeSectionId: string;
}

export function createSettingsOpener(
  open: (onClose: () => void) => SettingsCloseHandle,
): () => void {
  let current: SettingsCloseHandle | null = null;
  return () => {
    if (current) {
      current.close();
      current = null;
      return;
    }
    current = open(() => { current = null; });
  };
}

export async function returnToSettings(
  operation: () => void | Promise<void>,
  reopen: () => void,
): Promise<void> {
  try {
    await operation();
  } finally {
    reopen();
  }
}

type CommonSettingKey =
  | "theme"
  | "fontFamily"
  | "editorFontSize"
  | "indent"
  | "previewFontSize"
  | "markdownSoftBreaks"
  | "markdownLineHeight"
  | "markdownHeadingUnderlines";

const SETTING_FIELD_BUILDERS: Record<CommonSettingKey, (ports: SettingsPanelPorts) => HTMLElement> = {
  theme: themeField,
  fontFamily: fontFamilyField,
  editorFontSize: editorFontSizeField,
  indent: indentField,
  previewFontSize: previewFontSizeField,
  markdownSoftBreaks: markdownSoftBreaksField,
  markdownLineHeight: markdownLineHeightField,
  markdownHeadingUnderlines: markdownHeadingUnderlinesField,
};
const EDITOR_SETTING_KEYS = ["fontFamily", "editorFontSize", "indent"] as const;
// package.jsonのversionはsync-versionによりCargo.tomlのworkspace versionから同期される。
// Aboutの表示値はversion-policy.jsonを読む共有releaseTagで生成する。
const APP_VERSION = releaseTag(packageInfo.version);
const PREVIEW_CACHE_HELP = [
  "画像プレビューや、パスワードなしのアーカイブ内画像を表示するときに、読み込み・展開結果を保存して再表示を速くします。",
  "Markdown本文内のローカル画像、通常の文書本文、PDFは対象外です。パスワード付き7zも、安全のためキャッシュしません。",
  "キャッシュは元ファイルのサイズや更新日時が変わると再利用されません。",
  "保存場所を未指定の場合は、バックエンドの既定場所を使います。",
].join("\n\n");

export function openSettingsModal(
  ports: SettingsPanelPorts,
  onClose?: (state: SettingsModalState) => void,
  initialState?: SettingsModalState,
): SettingsCloseHandle {
  let closed = false;
  const { box, close: closeModal } = openModal({ onCancel: () => close() }, "settings-box");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "設定");

  const title = document.createElement("div");
  title.className = "pf-title";
  title.textContent = "設定";

  const layout = document.createElement("div");
  layout.className = "settings-layout";

  const tabList = document.createElement("nav");
  tabList.className = "settings-tabs";
  tabList.setAttribute("role", "tablist");
  tabList.setAttribute("aria-orientation", "vertical");
  tabList.setAttribute("aria-label", "設定カテゴリ");

  const content = document.createElement("div");
  content.className = "settings-content";
  content.tabIndex = 0;
  content.setAttribute("aria-label", "設定内容");

  layout.append(tabList, content);
  box.append(title, layout);

  const actions = document.createElement("div");
  actions.className = "pf-btns settings-actions";
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "settings-reset";
  reset.textContent = "設定を初期化";
  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "pf-ok";
  closeButton.textContent = "閉じる";
  closeButton.addEventListener("click", close);
  actions.append(reset, closeButton);
  box.append(actions);

  const openRegisteredCommandDialog = (kind: CommandValueKind, command?: RegisteredCommand) => {
    close();
    ports.openRegisteredCommand(kind, command);
  };
  const registeredCommandSection = (kind: CommandValueKind) => ({
    name: REGISTERED_COMMAND_LABELS[kind],
    id: `settings-registered-commands-${kind}`,
    build: () => [registeredCommandsField(ports, kind, openRegisteredCommandDialog)],
  });

  const sectionSpecs = [
    {
      name: "一般",
      id: "settings-general",
      build: () => [
        ...buildCommonSettingFields(ports, ["theme"]),
        defaultSaveDirectoryField(ports),
        confidentialArchiveAutoCloseField(ports),
      ],
    },
    {
      name: "エディタ",
      id: "settings-editor",
      build: () => [
        ...buildCommonSettingFields(ports, EDITOR_SETTING_KEYS),
        pastedImageWidthField(ports),
        privacyModeSettingsField(ports),
      ],
    },
    {
      name: "プレビュー",
      id: "settings-preview",
      build: () => [
        standardPreviewTogglesField(ports, () => refreshExternalPreviewStandardOptions()),
        ...buildCommonSettingFields(ports, [
          "previewFontSize",
          "markdownSoftBreaks",
          "markdownLineHeight",
          "markdownHeadingUnderlines",
        ]),
        markdownMathField(ports),
        previewOpenPlacementField(ports),
        sqlitePreviewRowsField(ports),
        previewCacheField(ports),
      ],
    },
    {
      name: "外部プレビュー",
      id: "settings-addons",
      build: () => [externalPreviewAdaptersField(ports), externalPreviewTemporaryDirectoryField(ports)],
    },
    {
      name: "検索",
      id: "settings-search",
      build: () => [searchSettingsField(() => {
        close();
        ports.openSearchSettings();
      })],
    },
    {
      name: "登録文字列",
      id: "settings-registered-strings",
      build: () => [registeredStringsField(ports, (current) => {
        close();
        ports.openRegisteredString(current);
      })],
    },
    registeredCommandSection("file"),
    registeredCommandSection("string"),
    {
      name: "About",
      id: "settings-about",
      build: () => [aboutField()],
    },
  ] as const;

  const tabs = new Map<string, HTMLButtonElement>();
  let renderedSections: HTMLElement[] = [];
  let activeSectionId = initialState?.activeSectionId ?? sectionSpecs[0].id;

  const refreshExternalPreviewStandardOptions = () => {
    const enabled = ports.getSetting("enabledStandardPreviews");
    content.querySelectorAll<HTMLElement>(".settings-external-preview-selection").forEach((row) => {
      const extension = row.dataset.externalPreviewSelection;
      const option = row.querySelector<HTMLOptionElement>('select option[value=""]');
      if (!extension || !option) return;
      option.textContent = standardPreviewOptionLabel(extension, enabled);
    });
  };

  const setActiveSection = (sectionId: string) => {
    activeSectionId = sectionId;
    for (const [id, tab] of tabs) tab.setAttribute("aria-selected", String(id === sectionId));
    content.setAttribute("aria-activedescendant", sectionId);
  };

  const updateActiveTabFromScroll = () => {
    if (!renderedSections.length) return;
    const containerTop = content.getBoundingClientRect().top;
    const activationLine = containerTop + 24;
    let active = renderedSections[0];
    for (const section of renderedSections) {
      if (section.getBoundingClientRect().top > activationLine) break;
      active = section;
    }
    setActiveSection(active.id);
  };

  for (const spec of sectionSpecs) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "settings-tab";
    tab.dataset.settingsTab = spec.name;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", spec.id);
    tab.setAttribute("aria-selected", "false");
    tab.textContent = spec.name;
    tab.title = spec.name;
    tab.addEventListener("click", () => {
      const section = renderedSections.find((current) => current.id === spec.id);
      if (!section) return;
      setActiveSection(spec.id);
      section.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    tabs.set(spec.id, tab);
    tabList.append(tab);
  }

  content.addEventListener("scroll", updateActiveTabFromScroll);

  const render = () => {
    renderedSections = sectionSpecs.map(({ name, id, build }) => settingsSection(name, id, build()));
    content.replaceChildren(...renderedSections);
    const activeExists = renderedSections.some((section) => section.id === activeSectionId);
    setActiveSection(activeExists ? activeSectionId : sectionSpecs[0].id);
  };

  reset.addEventListener("click", () => {
    void (async () => {
      if (!(await ports.confirmReset())) return;
      await ports.resetSettings();
      render();
    })();
  });
  render();
  content.scrollTop = initialState?.scrollTop ?? 0;
  closeButton.focus();
  return { close };

  function close() {
    if (closed) return;
    closed = true;
    const state = { scrollTop: content.scrollTop, activeSectionId };
    closeModal();
    onClose?.(state);
  }
}

function settingsSection(name: string, id: string, children: HTMLElement[]): HTMLElement {
  const section = document.createElement("section");
  section.className = "settings-section";
  section.dataset.settingsSection = name;
  const headingId = `${id}-heading`;
  section.id = id;
  section.setAttribute("role", "region");
  section.setAttribute("aria-labelledby", headingId);
  const heading = document.createElement("h2");
  heading.id = headingId;
  heading.textContent = name;
  section.append(heading, ...children);
  return section;
}

function aboutField(): HTMLElement {
  const details = document.createElement("dl");
  details.className = "settings-about";

  const appNameLabel = document.createElement("dt");
  appNameLabel.textContent = "アプリ名";
  const appNameValue = document.createElement("dd");
  appNameValue.dataset.aboutValue = "app-name";
  appNameValue.textContent = APP_NAME;

  const versionLabel = document.createElement("dt");
  versionLabel.textContent = "バージョン";
  const versionValue = document.createElement("dd");
  versionValue.dataset.aboutValue = "version";
  versionValue.textContent = APP_VERSION;

  details.append(appNameLabel, appNameValue, versionLabel, versionValue);
  return details;
}

function buildCommonSettingFields(
  ports: SettingsPanelPorts,
  keys: readonly CommonSettingKey[],
): HTMLElement[] {
  return keys.map((key) => SETTING_FIELD_BUILDERS[key](ports));
}

function defaultSaveDirectoryField(ports: SettingsPanelPorts): HTMLElement {
  const row = document.createElement("label");
  row.className = "settings-field settings-default-save-directory";
  const label = document.createElement("span");
  label.textContent = "デフォルトの保存フォルダ";
  const input = document.createElement("input");
  input.type = "text";
  input.dataset.setting = "default-save-directory";
  input.spellcheck = false;
  input.placeholder = "Windows のドキュメント（＋ボタンの新規タブ用）";
  input.value = ports.getSetting("defaultSaveDirectory") ?? "";
  input.addEventListener("change", () => {
    ports.setSetting("defaultSaveDirectory", input.value.trim() || null);
  });
  row.append(label, input);
  return row;
}

function searchSettingsField(onEdit: () => void): HTMLElement {
  const group = document.createElement("div");
  group.className = "settings-list-group";
  group.dataset.settingGroup = "workspace-search";
  const title = document.createElement("h3");
  title.textContent = "フォルダ検索設定";
  const summary = document.createElement("p");
  summary.className = "settings-summary";
  summary.textContent = "ファイル名・本文、除外条件、打ち切り条件を設定";
  group.append(title, summary, settingsActionButton("編集", "フォルダ検索設定を編集", "edit-search-settings", onEdit));
  return group;
}

function registeredStringsField(
  ports: SettingsPanelPorts,
  openDialog: (current?: string) => void,
): HTMLElement {
  const group = document.createElement("div");
  group.className = "settings-list-group";
  group.dataset.settingGroup = "registered-strings";
  const add = settingsActionButton(
    "登録文字列を追加",
    "登録文字列を追加",
    "add-registered-string",
    () => openDialog(),
    MENU_ICON.registeredString,
  );
  for (const text of ports.getSetting("registeredStrings")) {
    const row = document.createElement("div");
    row.className = "settings-list-row";
    const value = document.createElement("span");
    value.textContent = registeredStringLabel(text);
    value.title = text;
    const actions = document.createElement("div");
    actions.className = "settings-list-actions";
    const edit = settingsActionButton("⚙", "この登録文字列を編集", "edit-registered-string", () => openDialog(text));
    const remove = settingsActionButton("×", "登録文字列を削除", "delete-registered-string", async () => {
      if (!await confirmMessage("登録文字列の削除", `「${registeredStringLabel(text)}」を削除しますか？`, "削除")) return;
      ports.setSetting("registeredStrings", ports.getSetting("registeredStrings").filter((item) => item !== text));
      row.remove();
    });
    actions.append(edit, remove);
    row.append(value, actions);
    group.append(row);
  }
  if (!ports.getSetting("registeredStrings").length) group.append(emptySettingsNotice("登録なし"));
  group.append(add);
  return group;
}

function registeredCommandsField(
  ports: SettingsPanelPorts,
  kind: CommandValueKind,
  openDialog: (kind: CommandValueKind, command?: RegisteredCommand) => void,
): HTMLElement {
  const group = document.createElement("div");
  group.className = "settings-list-group";
  group.dataset.settingGroup = `registered-commands-${kind}`;
  let draggingCommand: RegisteredCommand | null = null;
  const kindLabel = kind === "file" ? "ファイル" : "選択文字列";

  const reorder = (fromCommand: RegisteredCommand, toCommand: RegisteredCommand) => {
    const commands = ports.getSetting("registeredCommands");
    const from = commands.indexOf(fromCommand);
    const to = commands.indexOf(toCommand);
    if (from < 0 || to < 0 || commandValueKind(fromCommand) !== kind
      || commandValueKind(toCommand) !== kind || from === to) return;
    const kindIndexes = commands.flatMap((command, index) => commandValueKind(command) === kind ? [index] : []);
    const fromKindIndex = kindIndexes.indexOf(from);
    const toKindIndex = kindIndexes.indexOf(to);
    if (fromKindIndex < 0 || toKindIndex < 0) return;
    const ordered = kindIndexes.map((index) => commands[index]);
    const [moved] = ordered.splice(fromKindIndex, 1);
    ordered.splice(toKindIndex, 0, moved);
    const next = [...commands];
    kindIndexes.forEach((index, position) => { next[index] = ordered[position]; });
    ports.setSetting("registeredCommands", next);
    render();
  };

  const render = () => {
    group.replaceChildren();
    const commands = ports.getSetting("registeredCommands");
    const kindIndexes = commands.flatMap((command, index) => commandValueKind(command) === kind ? [index] : []);
    for (const index of kindIndexes) {
      const command = commands[index];
      const row = document.createElement("div");
      row.className = "settings-list-row settings-command-row";
      row.dataset.commandIndex = String(index);
      row.draggable = true;
      row.addEventListener("dragstart", () => { draggingCommand = command; });
      row.addEventListener("dragend", () => { draggingCommand = null; });
      row.addEventListener("dragover", (event) => {
        if (draggingCommand === null || draggingCommand === command
          || commandValueKind(draggingCommand) !== kind) return;
        event.preventDefault();
      });
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        const source = draggingCommand;
        draggingCommand = null;
        if (source !== null) reorder(source, command);
      });

      const value = document.createElement("span");
      value.textContent = command.outputPreview
        ? `${command.label} [プレビュー: ${(command.outputFormat ?? "html").toUpperCase()} / ${command.outputMode === "file" ? "ファイル" : "メモリ"}]`
        : command.label;
      value.title = command.command;
      row.append(value);

      const actions = document.createElement("div");
      actions.className = "settings-command-actions";
      const position = kindIndexes.indexOf(index);
      for (const [direction, text, titleText] of [
        ["up", "↑", "上へ移動"],
        ["down", "↓", "下へ移動"],
      ] as const) {
        const move = document.createElement("button");
        move.type = "button";
        move.textContent = text;
        move.title = titleText;
        move.dataset.action = `move-registered-command-${direction}`;
        move.dataset.commandIndex = String(index);
        const targetIndex = kindIndexes[position + (direction === "up" ? -1 : 1)];
        const target = targetIndex === undefined ? undefined : commands[targetIndex];
        move.disabled = target === undefined;
        move.addEventListener("click", () => {
          if (target !== undefined) reorder(command, target);
        });
        actions.append(move);
      }
      const edit = settingsActionButton("⚙", "このコマンドを編集", "edit-registered-command", () =>
        openDialog(kind, command));
      edit.dataset.commandIndex = String(index);
      actions.append(edit);
      const remove = settingsActionButton("×", "このコマンドの登録を解除", "delete-registered-command", async () => {
        if (!await confirmMessage("登録コマンドの解除", `「${command.label}」の登録を解除しますか？`, "解除")) return;
        ports.setSetting("registeredCommands", ports.getSetting("registeredCommands").filter((item) => item !== command));
        render();
      });
      remove.dataset.commandIndex = String(index);
      actions.append(remove);
      row.append(actions);
      group.append(row);
    }
    if (!kindIndexes.length) group.append(emptySettingsNotice("登録なし"));
    group.append(settingsActionButton(
      "コマンドを登録...",
      `登録コマンド（${kindLabel}）を追加`,
      `add-registered-command-${kind}`,
      () => openDialog(kind),
      MENU_ICON.command,
    ));
  };
  render();
  return group;
}

function externalPreviewAdaptersField(ports: SettingsPanelPorts): HTMLElement {
  const group = document.createElement("div");
  group.className = "settings-list-group settings-external-preview-adapters";
  group.dataset.settingGroup = "external-preview-adapters";
  const title = document.createElement("h3");
  title.textContent = "外部プレビュー";
  const summary = document.createElement("p");
  summary.className = "settings-summary";
  summary.textContent = "初回の実行確認後、選択した外部プログラムでHTMLまたはSVGのプレビューを表示します。";
  group.append(title, summary);

  const render = () => {
    group.querySelectorAll<HTMLElement>(
      "[data-external-preview-row], [data-external-preview-selection], .settings-empty, [data-action='add-external-preview-adapter']",
    )
      .forEach((row) => row.remove());
    const adapters = ports.getSetting("externalPreviewAdapters");
    adapters.forEach((adapter) => {
      const row = document.createElement("div");
      row.className = "settings-list-row";
      row.dataset.externalPreviewRow = "true";
      const name = externalPreviewAdapterName(adapter);
      const extensionLabel = `.${adapter.extensions.join(", .")}`;
      const value = document.createElement("span");
      value.textContent = `${name} — ${extensionLabel} → ${adapter.command} ${adapter.args}`.trim();
      const actions = document.createElement("div");
      actions.className = "settings-list-actions";
      actions.append(
        settingsActionButton("⚙", "外部プレビューを編集", "edit-external-preview-adapter", () =>
          ports.openExternalPreviewAdapter(adapter, render)),
        settingsActionButton("×", "外部プレビューを削除", "delete-external-preview-adapter", async () => {
          if (!await confirmMessage(
            "外部プレビューの削除",
            `${extensionLabel} の外部プレビュー設定を削除しますか？\nプレビュー名: ${name}`,
            "削除",
          )) return;
          ports.setSetting("externalPreviewAdapters", ports.getSetting("externalPreviewAdapters").filter((item) => item !== adapter));
          ports.setSetting("externalPreviewAdapterSelections", Object.fromEntries(
            Object.entries(ports.getSetting("externalPreviewAdapterSelections"))
              .filter(([, id]) => id !== adapter.id),
          ));
          ports.setSetting("trustedExternalPreviewAdapterIds",
            ports.getSetting("trustedExternalPreviewAdapterIds").filter((id) => id !== adapter.id));
          render();
        }),
      );
      row.append(value, actions);
      group.append(row);
    });
    const adaptersByExtension = new Map<string, ExternalPreviewAdapter[]>();
    for (const adapter of adapters) {
      for (const extension of adapter.extensions) {
        adaptersByExtension.set(extension, [...(adaptersByExtension.get(extension) ?? []), adapter]);
      }
    }
    for (const [extension, candidates] of adaptersByExtension) {
      const row = document.createElement("label");
      row.className = "settings-field settings-external-preview-selection";
      row.dataset.externalPreviewSelection = extension;
      const label = document.createElement("span");
      label.textContent = `.${extension} のプレビュー`;
      const select = document.createElement("select");
      select.setAttribute("aria-label", `.${extension} のプレビュー`);
      const standard = document.createElement("option");
      standard.value = "";
      standard.textContent = standardPreviewOptionLabel(extension, ports.getSetting("enabledStandardPreviews"));
      select.append(standard);
      const candidatesByName = [...candidates].sort((left, right) =>
        externalPreviewAdapterName(left).localeCompare(externalPreviewAdapterName(right), "ja"));
      for (const adapter of candidatesByName) {
        const option = document.createElement("option");
        option.value = adapter.id;
        option.textContent = externalPreviewAdapterName(adapter);
        select.append(option);
      }
      select.value = ports.getSetting("externalPreviewAdapterSelections")[extension] ?? "";
      select.addEventListener("change", () => {
        const selections = { ...ports.getSetting("externalPreviewAdapterSelections") };
        if (select.value) selections[extension] = select.value;
        else delete selections[extension];
        ports.setSetting("externalPreviewAdapterSelections", selections);
      });
      row.append(label, select);
      group.append(row);
    }
    if (!adapters.length) group.append(emptySettingsNotice("登録なし"));
    group.append(settingsActionButton(
      "外部プレビューを追加...",
      "外部プレビューを追加",
      "add-external-preview-adapter",
      () => ports.openExternalPreviewAdapter(undefined, render),
      MENU_ICON.command,
    ));
  };
  render();
  return group;
}

function standardPreviewOptionLabel(
  extension: string,
  enabled: EnabledStandardPreviews,
): string {
  const autoFormat = viewerFormatForAutomaticPreview(`sample.${extension}`);
  if (autoFormat !== null && !isStandardPreviewEnabled(autoFormat, enabled)) {
    return "標準プレビュー（無効）";
  }
  return "標準プレビュー";
}

function standardPreviewTogglesField(
  ports: SettingsPanelPorts,
  onChanged: () => void,
): HTMLElement {
  const group = document.createElement("div");
  group.className = "settings-group settings-standard-previews";
  const title = document.createElement("div");
  title.className = "settings-group-title";
  title.textContent = "使用する標準プレビュー";
  const grid = document.createElement("div");
  grid.className = "settings-standard-preview-table";

  const header = document.createElement("div");
  header.className = "settings-standard-preview-row settings-standard-preview-header";
  for (const heading of ["プレビュー", "使用", "自動で開く"]) {
    const cell = document.createElement("span");
    cell.textContent = heading;
    header.append(cell);
  }
  grid.append(header);

  for (const format of STANDARD_PREVIEW_FORMATS) {
    const spec = viewerFormatSpec(format);
    const row = document.createElement("div");
    row.className = "settings-standard-preview-row";

    const name = document.createElement("span");
    name.className = "settings-standard-preview-name";
    name.textContent = spec.settingsLabel;

    const enableCell = document.createElement("label");
    enableCell.className = "settings-standard-preview-check";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.dataset.setting = `standard-preview-${format}`;
    checkbox.setAttribute("aria-label", `${spec.settingsLabel} を使用する`);
    checkbox.checked = isStandardPreviewEnabled(format, ports.getSetting("enabledStandardPreviews"));
    enableCell.append(checkbox);

    let autoCheckbox: HTMLInputElement | null = null;
    const autoCell = document.createElement("label");
    autoCell.className = "settings-standard-preview-check";
    if (supportsAutoOpenStandardPreview(format)) {
      autoCheckbox = document.createElement("input");
      autoCheckbox.type = "checkbox";
      autoCheckbox.dataset.setting = `auto-open-standard-preview-${format}`;
      autoCheckbox.setAttribute("aria-label", `${spec.settingsLabel} を自動で開く`);
      autoCheckbox.checked = ports.getSetting("autoOpenStandardPreviews")?.[format] !== false;
      autoCheckbox.disabled = !checkbox.checked;
      autoCheckbox.addEventListener("change", () => {
        const next = {
          ...ports.getSetting("autoOpenStandardPreviews"),
          [format]: autoCheckbox!.checked,
        };
        ports.setSetting("autoOpenStandardPreviews", next);
      });
      autoCell.append(autoCheckbox);
    } else {
      const dash = document.createElement("span");
      dash.className = "settings-standard-preview-na";
      dash.textContent = "—";
      autoCell.append(dash);
    }

    checkbox.addEventListener("change", () => {
      const next = {
        ...ports.getSetting("enabledStandardPreviews"),
        [format]: checkbox.checked,
      };
      if (autoCheckbox) autoCheckbox.disabled = !checkbox.checked;
      ports.setSetting("enabledStandardPreviews", next);
      onChanged();
    });

    row.append(name, enableCell, autoCell);
    grid.append(row);
  }
  group.append(title, grid);
  return group;
}

function settingsActionButton(
  text: string,
  title: string,
  action: string | null,
  onClick: () => void,
  iconClass?: MenuItemIconClass,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  if (iconClass) button.append(createMenuIcon(iconClass), document.createTextNode(text));
  else button.textContent = text;
  button.title = title;
  if (action) button.dataset.action = action;
  button.addEventListener("click", onClick);
  return button;
}

function emptySettingsNotice(text: string): HTMLElement {
  const notice = document.createElement("p");
  notice.className = "settings-empty";
  notice.textContent = text;
  return notice;
}

function themeField(ports: SettingsPanelPorts): HTMLElement {
  return selectField("テーマ", "theme", THEMES.map((theme) => ({ value: theme, label: THEME_LABELS[theme] })),
    ports.getTheme(), (value) => ports.setTheme(value as Theme));
}

function fontFamilyField(ports: SettingsPanelPorts): HTMLElement {
  return selectField("フォント", "font-family", fontOptions(ports.getSetting("fontFamily")),
    ports.getSetting("fontFamily"), (value) => {
      ports.setSetting("fontFamily", value);
    });
}

function editorFontSizeField(ports: SettingsPanelPorts): HTMLElement {
  return numberField("文字サイズ", "font-size", ports.getSetting("fontSize"), (value) => {
    ports.setSetting("fontSize", value);
  });
}

function indentField(ports: SettingsPanelPorts): HTMLElement {
  return selectField("インデント幅", "indent-size", INDENT_SIZES.map((size) => ({ value: String(size), label: `${size}` })),
    String(ports.getSetting("indentSize")), (value) => {
      const size = Number(value);
      ports.setSetting("indentSize", size);
    });
}

function previewFontSizeField(ports: SettingsPanelPorts): HTMLElement {
  return numberField("プレビュー文字サイズ", "preview-font-size", ports.getSetting("previewFontSize"), (value) => {
    ports.setSetting("previewFontSize", value);
  });
}

function previewOpenPlacementField(ports: SettingsPanelPorts): HTMLElement {
  return selectField("プレビューを開く位置", "preview-open-placement", [
    { value: "right", label: "右固定" },
    { value: "top", label: "上固定" },
    { value: "bottom", label: "下固定" },
    { value: "last", label: "最後に選んだ方向" },
  ], ports.getSetting("previewOpenPlacement"), (value) => {
    if (isPreviewPlacement(value) || value === "last") {
      ports.setSetting("previewOpenPlacement", value);
    }
  });
}

function markdownLineHeightField(ports: SettingsPanelPorts): HTMLElement {
  return numberField("Markdown行間", "markdown-line-height", ports.getSetting("markdownLineHeight"), (value) => {
    ports.setSetting("markdownLineHeight", value);
  }, {
    min: MIN_MARKDOWN_LINE_HEIGHT,
    max: MAX_MARKDOWN_LINE_HEIGHT,
    step: 0.05,
    isValid: isValidMarkdownLineHeight,
  });
}

function markdownSoftBreaksField(ports: SettingsPanelPorts): HTMLElement {
  return checkboxField(
    "Markdownの通常改行を表示",
    "markdown-soft-breaks",
    ports.getSetting("markdownSoftBreaks"),
    (enabled) => {
      ports.setSetting("markdownSoftBreaks", enabled);
    },
  );
}

function markdownHeadingUnderlinesField(ports: SettingsPanelPorts): HTMLElement {
  return checkboxField(
    "Markdown見出しに下線を表示",
    "markdown-heading-underlines",
    ports.getSetting("markdownHeadingUnderlines"),
    (enabled) => {
      ports.setSetting("markdownHeadingUnderlines", enabled);
    },
  );
}

function sqlitePreviewRowsField(ports: SettingsPanelPorts): HTMLElement {
  return numberField(
    "SQLiteプレビューの表示行数",
    "sqlite-preview-rows",
    ports.getSetting("sqlitePreviewRows"),
    (value) => ports.setSetting("sqlitePreviewRows", value),
    { min: 1, max: null, isValid: isValidSqlitePreviewRows },
  );
}

function pastedImageWidthField(ports: SettingsPanelPorts): HTMLElement {
  const group = document.createElement("div");
  const widthRow = numberField(
    "表示幅の上限（px）", "pasted-image-width", ports.getSetting("pastedImageWidth"),
    (value) => ports.setSetting("pastedImageWidth", value),
    { min: 1, max: MAX_PASTED_IMAGE_WIDTH, isValid: isValidPastedImageWidth },
  );
  const widthInput = widthRow.querySelector("input")!;
  widthInput.disabled = !ports.getSetting("pastedImageWidthEnabled");
  const enabledRow = checkboxField(
    "貼り付け画像の幅を指定", "pasted-image-width-enabled", ports.getSetting("pastedImageWidthEnabled"),
    (enabled) => {
      ports.setSetting("pastedImageWidthEnabled", enabled);
      widthInput.disabled = !enabled;
    },
  );
  widthRow.title = "元画像が設定値より小さい場合は元画像の幅を使います。保存画像のサイズは変更しません。";
  group.append(enabledRow, widthRow);
  return group;
}

function privacyMaskCharField(
  labelText: string,
  setting: string,
  getCurrent: () => string,
  onChange: (value: string) => void,
): HTMLElement {
  const row = document.createElement("label");
  row.className = "settings-field";
  const label = document.createElement("span");
  label.textContent = labelText;
  const input = document.createElement("input");
  input.type = "text";
  input.dataset.setting = setting;
  input.spellcheck = false;
  input.title = "複数文字を入力すると、その中からランダムに選ばれます";
  input.value = getCurrent();
  input.addEventListener("change", () => {
    const candidate = input.value;
    if (!isValidPrivacyMaskChar(candidate)) {
      input.setCustomValidity("空白・改行・制御文字を除く1文字以上を入力してください");
      input.reportValidity();
      input.value = getCurrent();
      input.setCustomValidity("");
      return;
    }
    input.setCustomValidity("");
    onChange(candidate);
  });
  row.append(label, input);
  return row;
}

function privacyModeSettingsField(ports: SettingsPanelPorts): HTMLElement {
  const group = document.createElement("div");
  const radiusRow = numberField(
    "プライバシーモード表示文字数（前後）",
    "privacy-visible-radius",
    ports.getSetting("privacyVisibleRadius"),
    (value) => ports.setSetting("privacyVisibleRadius", value),
    {
      min: MIN_PRIVACY_VISIBLE_RADIUS,
      max: MAX_PRIVACY_VISIBLE_RADIUS,
      isValid: isValidPrivacyVisibleRadius,
    },
  );
  const fullWidthRow = privacyMaskCharField(
    "プライバシーモード隠蔽文字（全角）",
    "privacy-mask-full-width",
    () => ports.getSetting("privacyMaskFullWidth"),
    (value) => ports.setSetting("privacyMaskFullWidth", value),
  );
  const halfWidthRow = privacyMaskCharField(
    "プライバシーモード隠蔽文字（半角）",
    "privacy-mask-half-width",
    () => ports.getSetting("privacyMaskHalfWidth"),
    (value) => ports.setSetting("privacyMaskHalfWidth", value),
  );
  group.append(radiusRow, fullWidthRow, halfWidthRow);
  return group;
}

function markdownMathField(ports: SettingsPanelPorts): HTMLElement {
  return checkboxField(
    "Markdownの数式を表示",
    "markdown-math-enabled",
    ports.getSetting("markdownMathEnabled"),
    (enabled) => {
      ports.setSetting("markdownMathEnabled", enabled);
    },
  );
}

function checkboxField(
  labelText: string,
  setting: string,
  initial: boolean,
  onChange: (enabled: boolean) => void,
): HTMLElement {
  const row = document.createElement("label");
  row.className = "settings-field settings-checkbox";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.dataset.setting = setting;
  input.checked = initial;
  input.addEventListener("change", () => {
    onChange(input.checked);
  });
  const label = document.createElement("span");
  label.textContent = labelText;
  row.append(input, label);
  return row;
}

function previewCacheField(ports: SettingsPanelPorts): HTMLElement {
  const group = document.createElement("div");
  group.className = "settings-field settings-preview-cache";

  const titleRow = document.createElement("div");
  titleRow.className = "settings-list-row settings-preview-cache-title";
  const title = document.createElement("span");
  title.textContent = "プレビューキャッシュ保存場所";
  const help = iconButton("settings-help", "?", "プレビューキャッシュ保存場所の説明");
  help.dataset.action = "show-preview-cache-help";
  help.addEventListener("click", () => {
    void showMessage("プレビューキャッシュ保存場所", PREVIEW_CACHE_HELP);
  });
  titleRow.append(title, help);

  const locationRow = document.createElement("div");
  locationRow.className = "settings-list-row";
  const location = document.createElement("span");
  location.dataset.setting = "preview-cache-directory";
  let currentDirectory = ports.getSetting("previewCacheDirectory");
  location.textContent = currentDirectory ?? "バックエンド既定場所を確認中…";
  location.title = location.textContent;
  locationRow.append(location);

  const size = document.createElement("span");
  size.dataset.setting = "preview-cache-size";
  size.textContent = "使用量: 確認中…";
  locationRow.append(size);

  let previewCacheInfoRequest: Promise<PreviewCacheInfo | null> | null = null;
  const refreshInfo = () => {
    const getInfo = ports.getPreviewCacheInfo;
    if (!getInfo) {
      if (currentDirectory === null) location.textContent = "バックエンド既定場所";
      size.textContent = "使用量: 確認できません";
      location.title = location.textContent;
      return;
    }
    const request = Promise.resolve(getInfo());
    previewCacheInfoRequest = request;
    void request.then((info) => {
      if (request !== previewCacheInfoRequest) return;
      if (!info) {
        size.textContent = "使用量: 確認できません";
        return;
      }
      if (currentDirectory === null) {
        currentDirectory = info.directory;
        location.textContent = info.directory;
      }
      location.title = info.directory;
      size.textContent = `使用量: ${formatByteSize(info.bytes)}`;
    }).catch(() => {
      if (request !== previewCacheInfoRequest) return;
      size.textContent = "使用量: 確認できません";
    });
  };
  refreshInfo();

  const actions = document.createElement("div");
  actions.className = "settings-list-row";

  let choosingPreviewCacheDirectory = false;
  const pick = document.createElement("button");
  pick.type = "button";
  pick.dataset.action = "pick-preview-cache-directory";
  pick.textContent = "保存場所を変更";
  pick.disabled = !ports.pickPreviewCacheDirectory;

  const clear = document.createElement("button");
  clear.type = "button";
  clear.dataset.action = "clear-preview-cache";
  clear.textContent = "キャッシュを全削除";
  clear.disabled = !ports.clearPreviewCache;

  pick.addEventListener("click", () => {
    const pickDirectory = ports.pickPreviewCacheDirectory;
    if (!pickDirectory || choosingPreviewCacheDirectory) return;
    choosingPreviewCacheDirectory = true;
    clear.disabled = true;
    void (async () => {
      if (previewCacheInfoRequest) {
        await previewCacheInfoRequest.catch(() => null);
      }
      const directory = await pickDirectory(currentDirectory ?? undefined);
      if (typeof directory !== "string" || directory.trim().length === 0) return;
      const previousDirectory = currentDirectory;
      ports.setSetting("previewCacheDirectory", directory);
      try {
        await ports.flushSettings?.();
      } catch {
        ports.setSetting("previewCacheDirectory", previousDirectory);
        return;
      }
      currentDirectory = directory;
      location.textContent = directory;
      location.title = directory;
      refreshInfo();
    })().finally(() => {
      choosingPreviewCacheDirectory = false;
      clear.disabled = !ports.clearPreviewCache;
    });
  });

  clear.addEventListener("click", () => {
    if (choosingPreviewCacheDirectory) return;
    void Promise.resolve(ports.clearPreviewCache?.()).then(refreshInfo);
  });

  actions.append(pick, clear);
  group.append(titleRow, locationRow, actions);
  return group;
}

function externalPreviewTemporaryDirectoryField(ports: SettingsPanelPorts): HTMLElement {
  const group = document.createElement("div");
  group.className = "settings-list-row settings-external-preview-temp";
  group.dataset.settingGroup = "external-preview-temporary-directory";

  const title = document.createElement("span");
  title.className = "settings-external-preview-temp-label";
  title.textContent = "外部プレビュー一時ファイル保存先";

  const location = document.createElement("span");
  location.dataset.setting = "external-preview-temporary-directory";
  let currentDirectory = ports.getSetting("externalPreviewTemporaryDirectory");
  location.textContent = currentDirectory ?? "%TEMP%\\WasabiPad\\external-preview";
  location.title = location.textContent;

  const pick = document.createElement("button");
  pick.type = "button";
  pick.dataset.action = "pick-external-preview-temporary-directory";
  pick.textContent = "保存場所を変更";
  pick.disabled = !ports.pickExternalPreviewTemporaryDirectory;
  let choosing = false;
  pick.addEventListener("click", () => {
    const pickDirectory = ports.pickExternalPreviewTemporaryDirectory;
    if (!pickDirectory || choosing) return;
    choosing = true;
    void (async () => {
      const directory = await pickDirectory(currentDirectory ?? undefined);
      if (typeof directory !== "string" || directory.trim().length === 0) return;
      const history = ports.getSetting("externalPreviewTemporaryDirectories");
      if (!history.includes(directory)) {
        ports.setSetting("externalPreviewTemporaryDirectories", [...history, directory]);
      }
      ports.setSetting("externalPreviewTemporaryDirectory", directory);
      currentDirectory = directory;
      location.textContent = directory;
      location.title = directory;
      await ports.flushSettings();
    })().catch(() => {}).finally(() => {
      choosing = false;
    });
  });

  group.append(title, location, pick);
  return group;
}

function fontOptions(current: string): { value: string; label: string }[] {
  const values = [...FONT_FAMILIES];
  if (!values.includes(current)) values.unshift(current);
  return values.map((value) => ({ value, label: formatFontFamily(value) }));
}

const CONFIDENTIAL_ARCHIVE_AUTO_CLOSE_CHOICES = [
  { value: "0", label: "無効" },
  { value: "5", label: "5分" },
  { value: "15", label: "15分" },
  { value: "30", label: "30分" },
  { value: "60", label: "60分" },
  { value: "120", label: "120分" },
];

function confidentialArchiveAutoCloseField(ports: SettingsPanelPorts): HTMLElement {
  return selectField(
    "機密アーカイブの自動クローズ",
    "confidential-archive-auto-close-minutes",
    CONFIDENTIAL_ARCHIVE_AUTO_CLOSE_CHOICES,
    String(ports.getSetting("confidentialArchiveAutoCloseMinutes")),
    (value) => {
      const minutes = Number(value);
      if (isValidConfidentialArchiveAutoCloseMinutes(minutes)) {
        ports.setSetting("confidentialArchiveAutoCloseMinutes", minutes);
      }
    },
  );
}

function selectField(
  labelText: string,
  setting: string,
  options: { value: string; label: string }[],
  current: string,
  onChange: (value: string) => void,
): HTMLElement {
  const row = document.createElement("label");
  row.className = "settings-field";
  const label = document.createElement("span");
  label.textContent = labelText;
  const select = document.createElement("select");
  select.dataset.setting = setting;
  for (const option of options) {
    const element = document.createElement("option");
    element.value = option.value;
    element.textContent = option.label;
    select.append(element);
  }
  select.value = current;
  select.addEventListener("change", () => onChange(select.value));
  row.append(label, select);
  return row;
}

function numberField(
  labelText: string,
  setting: string,
  initial: number,
  onChange: (value: number) => void,
  options: {
    min?: number;
    max?: number | null;
    step?: number;
    isValid?: (value: number) => boolean;
  } = {},
): HTMLElement {
  let current = initial;
  const row = document.createElement("label");
  row.className = "settings-field";
  const label = document.createElement("span");
  label.textContent = labelText;
  const input = document.createElement("input");
  input.type = "number";
  input.dataset.setting = setting;
  input.min = String(options.min ?? MIN_FONT_SIZE);
  if (options.max === null) input.removeAttribute("max");
  else input.max = String(options.max ?? MAX_FONT_SIZE);
  input.step = String(options.step ?? 1);
  input.value = String(current);
  input.addEventListener("change", () => {
    const raw = input.value.trim();
    const value = Number(raw);
    if (raw === "" || !(options.isValid ?? isValidFontSize)(value)) {
      input.value = String(current);
      return;
    }
    current = value;
    onChange(value);
  });
  row.append(label, input);
  return row;
}
