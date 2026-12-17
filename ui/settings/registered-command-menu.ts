// 登録コマンドのメニュー操作を、メモビュー・フォルダビュー・タブバーで共有する。
import type * as api from "../api";
import { basename, parentDirectory } from "../shared/path";
import {
  parseExternalPreviewArguments,
  splitExternalPreviewCommandLine,
} from "../preview/external-preview-adapter-model";
import type { MenuItem } from "../shared/menu";
import { MENU_ICON } from "../shared/menu-icons";
import type { confirmMessage, promptFields } from "../shared/prompt";
import {
  addRegisteredCommand,
  COMMAND_VALUE_TARGETS,
  commandLineForValue,
  commandRequiresShellConfirmation,
  commandsForKind,
  COPY_STRING_CLIPBOARD_PLACEHOLDER,
  removeRegisteredCommand,
  STRING_ONE_LINE_PLACEHOLDER,
  STRING_IN_URL_PLACEHOLDER,
  updateRegisteredCommand,
  type CommandValueKind,
  type RegisteredCommand,
} from "./registered-commands";
import {
  commandValueKind,
  validateCommandOutputPreviewTemplate,
  type CommandOutputFormat,
  type CommandOutputMode,
} from "./registered-command-model";
import { flushSettings, getSetting } from "./settings";

export interface CommandOutputPreviewDispatchRequest {
  label: string;
  prefix: string;
  command: string;
  value: string;
  outputFormat: CommandOutputFormat;
  outputMode: CommandOutputMode;
  workingDirectory: string | null;
  workRoot: string | null;
}

export interface RegisteredCommandMenuPorts {
  promptFields: typeof promptFields;
  confirmMessage?: typeof confirmMessage;
  runExternalCommand: typeof api.runExternalCommand;
  openCommandOutputPreview?: (request: CommandOutputPreviewDispatchRequest) => Promise<string>;
  writeClipboardText?: (text: string) => Promise<void>;
}

export interface RegisteredCommandMenuServices extends RegisteredCommandMenuPorts {
  run: (title: string, operation: () => void | Promise<unknown>) => void;
}

export interface RegisteredCommandTarget {
  path: string;
  value?: string | (() => string | Promise<string>);
  valueKind?: CommandValueKind;
}

export type RegisteredCommandValues = Pick<
  RegisteredCommand,
  "label" | "prefix" | "command" | "outputPreview" | "outputFormat" | "outputMode"
>;

export async function saveRegisteredCommand(
  kind: CommandValueKind,
  value: RegisteredCommandValues,
  previous?: RegisteredCommand,
): Promise<void> {
  if (previous === undefined) addRegisteredCommand({ valueKind: kind, ...value });
  else updateRegisteredCommand(previous, value);
  await flushSettings();
}

function targetOf(target: string | RegisteredCommandTarget): RegisteredCommandTarget {
  return typeof target === "string" ? { path: target } : target;
}

function valueOf(target: RegisteredCommandTarget): string | Promise<string> {
  if (typeof target.value === "function") return target.value();
  return target.value ?? target.path;
}

function promptCommand(
  services: RegisteredCommandMenuServices,
  title: string,
  target: RegisteredCommandTarget,
  initial?: RegisteredCommandValues,
): Promise<RegisteredCommandValues | null> {
  const value = valueOf(target);
  if (typeof value === "string") return promptCommandWithValue(services, title, target, value, initial);
  return value.then((resolved) => promptCommandWithValue(services, title, target, resolved, initial));
}

function renderCommandOutputPreviewCommandLine(
  commandLine: string,
  value: string,
  outputFormat: CommandOutputFormat,
  outputMode: CommandOutputMode,
): string {
  let split: { command: string; args: string };
  let parsedArgs: string[];
  try {
    split = splitExternalPreviewCommandLine(commandLine);
    parsedArgs = parseExternalPreviewArguments(split.args);
  } catch {
    return "";
  }
  const sampleOutput = `C:\\preview files\\preview.${outputFormat}`;
  const resolved = parsedArgs.map((arg) =>
    arg
      .replaceAll("{string}", () => value)
      .replaceAll("{output}", () => sampleOutput),
  );
  const quoted = [split.command, ...resolved].map((token) =>
    /[\s"]/.test(token) ? `"${token.replaceAll('"', '\\"')}"` : token,
  ).join(" ");
  return outputMode === "memory" ? `${quoted} [stdout → メモリ]` : quoted;
}

function promptCommandWithValue(
  services: RegisteredCommandMenuPorts,
  title: string,
  target: RegisteredCommandTarget,
  value: string | undefined,
  initial?: RegisteredCommandValues,
  defaultLabel = basename(target.path),
): Promise<RegisteredCommandValues | null> {
  const kind = commandValueKind(target);
  const valueTarget = COMMAND_VALUE_TARGETS[kind];
  if (kind === "file") {
    const commandHelp = `${valueTarget.placeholder}=${valueTarget.label}、引用符不要`;
    const options = value === undefined ? undefined : {
      preview: {
        label: "実行文字列（確認用）",
        render: (values: string[]) => commandLineForValue(
          "",
          values[1] ?? "",
          value,
          kind,
        ),
      },
    };
    return services.promptFields(title, [
      {
        label: "表示名",
        value: initial?.label ?? defaultLabel,
        validate: (v) => v.trim() ? null : "表示名を入力してください",
      },
      {
        label: `コマンド（${commandHelp}）`,
        value: initial ? [initial.prefix, initial.command].filter(Boolean).join(" ") : "",
        multiline: true,
        validate: (v) => v.trim() ? null : "コマンドを入力してください",
      },
    ], options).then((values) => values ? { label: values[0], prefix: "", command: values[1] } : null);
  }

  const commandHelp = `${valueTarget.placeholder}=${valueTarget.label}、${STRING_ONE_LINE_PLACEHOLDER}=改行をスペース化、${COPY_STRING_CLIPBOARD_PLACEHOLDER}=クリップボードへコピー、${STRING_IN_URL_PLACEHOLDER}=URL用エンコード文字列、出力プレビューのファイル出力時は {output} を指定`;
  const options = value === undefined ? undefined : {
    preview: {
      label: "実行文字列（確認用）",
      render: (values: string[]) => {
        const isPreview = values[1] === "preview";
        if (isPreview) {
          const format: CommandOutputFormat = values[2] === "svg" ? "svg" : "html";
          const mode: CommandOutputMode = values[3] === "file" ? "file" : "memory";
          return renderCommandOutputPreviewCommandLine(values[4] ?? "", value, format, mode);
        }
        return commandLineForValue("", values[4] ?? "", value, kind);
      },
    },
  };
  return services.promptFields(title, [
    {
      label: "表示名",
      value: initial?.label ?? defaultLabel,
      validate: (v) => v.trim() ? null : "表示名を入力してください",
    },
    {
      label: "出力モード",
      value: initial?.outputPreview ? "preview" : "default",
      options: [
        { label: "通常実行（コマンドを実行）", value: "default" },
        { label: "コマンド出力プレビュー（別ウィンドウでHTML/SVG表示）", value: "preview" },
      ],
    },
    {
      label: "生成形式",
      value: initial?.outputFormat === "svg" ? "svg" : "html",
      options: [
        { label: "HTML（JavaScript可）", value: "html" },
        { label: "SVG", value: "svg" },
      ],
      disabledWhen: (values) => values[1] !== "preview",
    },
    {
      label: "出力方式",
      value: initial?.outputMode === "file" ? "file" : "memory",
      options: [
        { label: "メモリ出力（標準出力）", value: "memory" },
        { label: "ファイル出力（{output}）", value: "file" },
      ],
      disabledWhen: (values) => values[1] !== "preview",
    },
    {
      label: `コマンド（${commandHelp}）`,
      value: initial ? [initial.prefix, initial.command].filter(Boolean).join(" ") : "",
      multiline: true,
      validate: (v, values) => {
        if (!v.trim()) return "コマンドを入力してください";
        if (values[1] === "preview") {
          const mode: CommandOutputMode = values[3] === "file" ? "file" : "memory";
          return validateCommandOutputPreviewTemplate(v, mode);
        }
        return null;
      },
    },
  ], options).then((values) => {
    if (!values) return null;
    if (values[1] === "preview") {
      return {
        label: values[0],
        prefix: "",
        command: values[4],
        outputPreview: true,
        outputFormat: values[2] === "svg" ? "svg" : "html",
        outputMode: values[3] === "file" ? "file" : "memory",
      };
    }
    return {
      label: values[0],
      prefix: "",
      command: values[4],
      outputPreview: false,
    };
  });
}

export function promptRegisteredCommand(
  ports: RegisteredCommandMenuPorts,
  title: string,
  kind: CommandValueKind,
  initial?: RegisteredCommandValues,
): Promise<RegisteredCommandValues | null> {
  const previewValue = kind === "file" ? "C:\\preview\\sample.txt" : "確認用の文字列";
  return promptCommandWithValue(
    ports,
    title,
    { path: previewValue, value: previewValue, valueKind: kind },
    previewValue,
    initial,
    kind === "file" ? "ファイル用コマンド" : "文字列用コマンド",
  );
}

async function registerCommand(services: RegisteredCommandMenuServices, target: RegisteredCommandTarget) {
  const result = await promptCommand(services, "コマンドを登録", target);
  if (!result) return;
  await saveRegisteredCommand(commandValueKind(target), result);
}

async function editCommand(
  services: RegisteredCommandMenuServices,
  command: RegisteredCommand,
  target: RegisteredCommandTarget,
) {
  const result = await promptCommand(services, "登録コマンドを編集", target, command);
  if (!result) return;
  await saveRegisteredCommand(commandValueKind(target), result, command);
}

export function createRegisteredCommandMenu(
  input: string | RegisteredCommandTarget,
  services: RegisteredCommandMenuServices,
): MenuItem {
  const target = targetOf(input);
  const commands = commandsForKind(commandValueKind(target));
  const register: MenuItem = {
    label: "コマンドを登録...",
    iconClass: MENU_ICON.command,
    action: () => services.run(
      "コマンドを登録できませんでした",
      () => registerCommand(services, target),
    ),
  };
  if (commands.length === 0) return register;
  return {
    label: "登録コマンド",
    iconClass: MENU_ICON.command,
    sub: [
      ...commands.map((command) => ({
        label: command.label,
        iconClass: MENU_ICON.command,
        action: () => services.run(
          "登録コマンドを実行できませんでした",
          async () => {
            const kind = commandValueKind(target);
            const resolvedValue = await valueOf(target);
            if (kind === "string" && command.outputPreview) {
              if (!services.openCommandOutputPreview) {
                throw new Error("コマンド出力プレビューを実行できません");
              }
              await services.openCommandOutputPreview({
                label: command.label,
                prefix: command.prefix,
                command: command.command,
                value: resolvedValue,
                outputFormat: command.outputFormat ?? "html",
                outputMode: command.outputMode ?? "memory",
                workingDirectory: target.path ? parentDirectory(target.path) : null,
                workRoot: getSetting("externalPreviewTemporaryDirectory"),
              });
              return;
            }
            if (commandRequiresShellConfirmation(command.prefix, command.command, resolvedValue, kind)) {
              const preview = commandLineForValue(command.prefix, command.command, resolvedValue, kind);
              const confirm = services.confirmMessage;
              if (!confirm) return;
              const approved = await confirm(
                "登録コマンドの実行確認",
                `シェル特殊文字を含むため、実行内容を確認してください。\n\n${preview}`,
                "実行",
              );
              if (!approved) return;
            }
            if (kind === "string" && command.command.includes(COPY_STRING_CLIPBOARD_PLACEHOLDER)) {
              if (!services.writeClipboardText) throw new Error("クリップボードへコピーできません");
              await services.writeClipboardText(resolvedValue);
            }
            await services.runExternalCommand({
              prefix: command.prefix,
              command: command.command,
              value: resolvedValue,
              valueKind: kind,
              path: target.path,
            });
          },
        ),
        trailing: [
          {
            label: "⚙",
            title: "このコマンドを編集",
            action: () => services.run(
              "登録コマンドを編集できませんでした",
              () => editCommand(services, command, target),
            ),
          },
          {
            label: "×",
            title: "このコマンドの登録を解除",
            action: () => services.run(
              "登録コマンドを解除できませんでした",
              async () => {
                removeRegisteredCommand(command);
                await flushSettings();
              },
            ),
          },
        ],
      })),
      { ...register, sep: true },
    ],
  };
}
