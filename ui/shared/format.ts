import { APP_NAME } from "../app-config";
import { formatByteSize as formatByteSizeFromProtocol } from "../generated/Protocol";
export { APP_NAME };

// ウィンドウタイトルの体裁はここだけで決める (メモ本体・ビューで共通)。

export const formatByteSize = formatByteSizeFromProtocol;

export function formatFileSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = unit === 0
    ? Math.round(value).toLocaleString()
    : value.toLocaleString(undefined, { maximumFractionDigits: 1 });
  return `${text} ${units[unit]}`;
}

export const formatLineCount = (count: number) => `${count.toLocaleString("ja-JP")} 行`;
export const formatCursor = (line: number, column: number) =>
  `${line.toLocaleString("ja-JP")}行 ${column.toLocaleString("ja-JP")}列`;
export function formatModifiedAt(timestamp: number | null, now = Date.now()): string {
  if (timestamp === null) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const elapsed = Math.max(0, now - timestamp);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const relative = elapsed < minute
    ? "たった今"
    : elapsed < hour
      ? `${Math.floor(elapsed / minute)}分前`
      : elapsed < day
        ? `${Math.floor(elapsed / hour)}時間前`
        : elapsed < 30 * day
          ? `${Math.floor(elapsed / day)}日前`
          : elapsed < 365 * day
            ? `${Math.floor(elapsed / (30 * day))}ヶ月前`
            : `${Math.floor(elapsed / (365 * day))}年前`;
  return `保存: ${relative}`;
}
export const formatFontFamily = (family: string) => family.split(",")[0].replaceAll("\"", "").trim();
export function formatTreeModifiedParts(timestamp: number): { date: string; time: string } {
  const date = new Date(timestamp);
  return {
    date: date.toLocaleDateString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit" }),
    time: date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }),
  };
}
export function formatTreeModified(timestamp: number): string {
  const { date, time } = formatTreeModifiedParts(timestamp);
  return `${date} ${time}`;
}
export const formatTitleBar = (subject: string) => `${subject} — ${APP_NAME}`;
