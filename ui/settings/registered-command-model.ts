import {
  parseExternalPreviewArguments,
  splitExternalPreviewCommandLine,
} from "../preview/external-preview-adapter-model";
import type { ExternalPreviewFormat } from "../generated/ExternalPreviewFormat";
import type { ExternalPreviewOutputMode } from "../generated/ExternalPreviewOutputMode";

export type CommandValueKind = "file" | "string";
export type CommandOutputFormat = ExternalPreviewFormat;
export type CommandOutputMode = ExternalPreviewOutputMode;

export const DEFAULT_COMMAND_VALUE_KIND: CommandValueKind = "file";
export const REGISTERED_COMMAND_LABELS: Record<CommandValueKind, string> = {
  file: "登録コマンド（ファイル）",
  string: "登録コマンド（選択文字列）",
};

export interface RegisteredCommand {
  label: string;
  prefix: string;
  command: string;
  valueKind?: CommandValueKind;
  outputPreview?: boolean;
  outputFormat?: CommandOutputFormat;
  outputMode?: CommandOutputMode;
}

export interface RegisteredCommandInput {
  // 旧設定に残った拡張子は読み込めるが、現在の登録単位には使わない。
  extension?: unknown;
  label: string;
  prefix?: unknown;
  command: string;
  valueKind?: unknown;
  outputPreview?: unknown;
  outputFormat?: unknown;
  outputMode?: unknown;
}

const PREVIEW_DISALLOWED_EXECUTABLES = new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "bash",
  "bash.exe",
  "sh",
  "sh.exe",
  "wsl",
  "wsl.exe",
  "wt",
  "wt.exe",
  "conhost",
  "conhost.exe",
  "wscript",
  "wscript.exe",
  "cscript",
  "cscript.exe",
  "mshta",
  "mshta.exe",
]);

const PREVIEW_DISALLOWED_EXTENSIONS = [
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".vbe",
  ".js",
  ".jse",
  ".wsf",
  ".wsh",
  ".hta",
  ".sh",
];

const PREVIEW_UNSUPPORTED_PLACEHOLDERS = [
  "{file}",
  "{string_one_line}",
  "{string_in_url}",
  "{copy_string_clipboard}",
];

export function commandValueKind(command: Pick<RegisteredCommand, "valueKind">): CommandValueKind {
  return command.valueKind ?? DEFAULT_COMMAND_VALUE_KIND;
}

export function validateCommandOutputPreviewTemplate(
  commandLine: string,
  outputMode: CommandOutputMode,
): string | null {
  let split: { command: string; args: string };
  let parsedArgs: string[];
  try {
    split = splitExternalPreviewCommandLine(commandLine);
    parsedArgs = parseExternalPreviewArguments(split.args);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (!split.command) return "コマンドを入力してください";

  const base = split.command.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  if (
    PREVIEW_DISALLOWED_EXECUTABLES.has(base)
    || PREVIEW_DISALLOWED_EXTENSIONS.some((ext) => base.endsWith(ext))
  ) {
    return "コマンド出力プレビューではシェルやスクリプト実行ファイルを直接指定できません";
  }

  const combined = parsedArgs.join(" ");
  for (const placeholder of PREVIEW_UNSUPPORTED_PLACEHOLDERS) {
    if (combined.includes(placeholder)) {
      return `コマンド出力プレビューでは ${placeholder} を使用できません`;
    }
  }
  if (!parsedArgs.some((arg) => arg.includes("{string}"))) {
    return "コマンド出力プレビューの引数には {string} を含めてください";
  }
  const hasOutput = parsedArgs.some((arg) => arg.includes("{output}"));
  if (outputMode === "memory" && hasOutput) {
    return "メモリ出力では {output} を使用できません（標準出力へ出力してください）";
  }
  if (outputMode === "file" && !hasOutput) {
    return "ファイル出力の引数には {output} を含めてください";
  }
  return null;
}

export function normalizeRegisteredCommand(command: RegisteredCommandInput): RegisteredCommand {
  const normalized: RegisteredCommand = {
    label: command.label.trim(),
    prefix: typeof command.prefix === "string" ? command.prefix.trim() : "",
    command: command.command.trim(),
  };
  if (command.valueKind === "string") {
    normalized.valueKind = "string";
    if (command.outputPreview === true) {
      normalized.outputPreview = true;
      normalized.outputFormat = command.outputFormat === "svg" ? "svg" : "html";
      normalized.outputMode = command.outputMode === "file" ? "file" : "memory";
    }
  }
  return normalized;
}

export function isRegisteredCommand(value: unknown): value is RegisteredCommandInput {
  if (typeof value !== "object" || value === null) return false;
  const command = value as Partial<RegisteredCommandInput>;
  const baseValid = typeof command.label === "string"
    && command.label.trim().length > 0
    && typeof command.command === "string"
    && command.command.trim().length > 0
    && (command.valueKind === undefined || command.valueKind === "file" || command.valueKind === "string")
    && (command.outputPreview === undefined || typeof command.outputPreview === "boolean")
    && (command.outputFormat === undefined || command.outputFormat === "html" || command.outputFormat === "svg")
    && (command.outputMode === undefined || command.outputMode === "file" || command.outputMode === "memory");
  if (!baseValid) return false;
  if (command.outputPreview === true) {
    if (command.valueKind !== "string") return false;
    const prefix = typeof command.prefix === "string" ? command.prefix.trim() : "";
    const combined = [prefix, command.command!.trim()].filter(Boolean).join(" ");
    const mode: CommandOutputMode = command.outputMode === "file" ? "file" : "memory";
    return validateCommandOutputPreviewTemplate(combined, mode) === null;
  }
  return true;
}
