import type { OpenAs, ViewerFormat } from "../api";
import { IMAGE_MIME_TYPES } from "./image-formats";
import { OFFICE_EXTENSIONS, VIDEO_EXTENSIONS } from "../generated/Protocol";
import { MENU_ICON, type MenuIconClass } from "./menu-icons";

export interface ViewerFormatOpenAsEntry {
  readonly id: OpenAs;
  readonly order: number;
  readonly label?: string;
}

export interface ViewerFormatSpec {
  readonly id: ViewerFormat;
  readonly label: string;
  readonly title: string;
  readonly settingsLabel: string;
  readonly previewOrder: number;
  readonly iconClass: MenuIconClass;
  readonly extensions: readonly string[];
  readonly supportsDelimiter: boolean;
  readonly supportsChart: boolean;
  readonly supportsDefaultBrowser: boolean;
  readonly isAsset?: boolean;
  readonly fallbackDisplayPath?: boolean;
  readonly openAs?: readonly ViewerFormatOpenAsEntry[];
}

export type ViewerRenderer = (text: string) => void | Promise<void>;
export type ViewerFormatHandler = ViewerFormatSpec & { readonly render: ViewerRenderer };

export const VIEWER_FORMATS: Record<ViewerFormat, ViewerFormatSpec> = {
  csv: {
    id: "csv",
    label: "CSVビュー",
    title: "CSV",
    settingsLabel: "CSV",
    previewOrder: 1,
    iconClass: MENU_ICON.csv,
    extensions: [".csv"],
    supportsDelimiter: true,
    supportsChart: true,
    supportsDefaultBrowser: false,
    openAs: [{ id: "csv", order: 1 }],
  },
  markdown: {
    id: "markdown",
    label: "Markdownビュー",
    title: "Markdown",
    settingsLabel: "Markdown",
    previewOrder: 0,
    iconClass: MENU_ICON.markdown,
    extensions: [".md", ".markdown"],
    supportsDelimiter: false,
    supportsChart: false,
    supportsDefaultBrowser: false,
    openAs: [{ id: "md", order: 0 }],
  },
  image: {
    id: "image",
    label: "Imageビュー",
    title: "Image",
    settingsLabel: "Image",
    previewOrder: 2,
    iconClass: MENU_ICON.image,
    extensions: Object.keys(IMAGE_MIME_TYPES).map((extension) => `.${extension}`),
    supportsDelimiter: false,
    supportsChart: false,
    supportsDefaultBrowser: false,
    isAsset: true,
    fallbackDisplayPath: true,
  },
  pdf: {
    id: "pdf",
    label: "PDFビュー",
    title: "PDF",
    settingsLabel: "PDF",
    previewOrder: 3,
    iconClass: MENU_ICON.pdf,
    extensions: [".pdf"],
    supportsDelimiter: false,
    supportsChart: false,
    supportsDefaultBrowser: false,
    isAsset: true,
    fallbackDisplayPath: true,
    openAs: [{ id: "pdf", order: 3 }],
  },
  html: {
    id: "html",
    label: "HTML (Safe)",
    title: "HTML (Safe)",
    settingsLabel: "HTML",
    previewOrder: 4,
    iconClass: MENU_ICON.html,
    extensions: [".html", ".htm"],
    supportsDelimiter: false,
    supportsChart: false,
    supportsDefaultBrowser: true,
    openAs: [{ id: "html", order: 2 }],
  },
  sqlite: {
    id: "sqlite",
    label: "SQLiteビュー",
    title: "SQLite",
    settingsLabel: "SQLite",
    previewOrder: 5,
    iconClass: MENU_ICON.sqlite,
    extensions: [".sqlite", ".sqlite3"],
    supportsDelimiter: false,
    supportsChart: false,
    supportsDefaultBrowser: false,
    fallbackDisplayPath: true,
  },
  video: {
    id: "video",
    label: "Videoビュー",
    title: "Video",
    settingsLabel: "Video",
    previewOrder: 6,
    iconClass: MENU_ICON.video,
    extensions: VIDEO_EXTENSIONS.map((extension) => `.${extension}`),
    supportsDelimiter: false,
    supportsChart: false,
    supportsDefaultBrowser: false,
    isAsset: true,
    fallbackDisplayPath: true,
  },
  office: {
    id: "office",
    label: "Officeビュー",
    title: "Office",
    settingsLabel: "Office",
    previewOrder: 7,
    iconClass: MENU_ICON.office,
    extensions: OFFICE_EXTENSIONS.map((extension) => `.${extension}`),
    supportsDelimiter: false,
    supportsChart: false,
    supportsDefaultBrowser: false,
    fallbackDisplayPath: true,
    openAs: [
      { id: "docx", order: 4, label: ".docx" },
      { id: "xlsx", order: 5, label: ".xlsx" },
      { id: "pptx", order: 6, label: ".pptx" },
    ],
  },
  git: {
    id: "git", label: "Git履歴", title: "Git", settingsLabel: "Git履歴", previewOrder: 8,
    iconClass: MENU_ICON.expandFolder, extensions: [],
    supportsDelimiter: false, supportsChart: false, supportsDefaultBrowser: false,
  },
  binary: {
    id: "binary", label: "バイナリビュー", title: "Binary", settingsLabel: "バイナリ", previewOrder: 9,
    iconClass: MENU_ICON.text, extensions: [],
    supportsDelimiter: false, supportsChart: false, supportsDefaultBrowser: false,
    fallbackDisplayPath: true,
  },
  diff: {
    id: "diff", label: "差分ビュー", title: "Diff", settingsLabel: "差分", previewOrder: 10,
    iconClass: MENU_ICON.text, extensions: [],
    supportsDelimiter: false, supportsChart: false, supportsDefaultBrowser: false,
    fallbackDisplayPath: true,
  },
};

export type EnabledStandardPreviews = Readonly<Record<ViewerFormat, boolean>>;
export type AutoOpenStandardPreviewFormat = Exclude<ViewerFormat, "diff">;
export type AutoOpenStandardPreviews = Readonly<Record<AutoOpenStandardPreviewFormat, boolean>>;

export const STANDARD_PREVIEW_FORMATS: readonly ViewerFormat[] = Object.values(VIEWER_FORMATS)
  .sort((left, right) => left.previewOrder - right.previewOrder)
  .map((spec) => spec.id);

export const AUTO_OPEN_STANDARD_PREVIEW_FORMATS: readonly AutoOpenStandardPreviewFormat[] =
  STANDARD_PREVIEW_FORMATS.filter((format): format is AutoOpenStandardPreviewFormat => format !== "diff");

export const DEFAULT_ENABLED_STANDARD_PREVIEWS: EnabledStandardPreviews = Object.fromEntries(
  STANDARD_PREVIEW_FORMATS.map((format) => [format, true]),
) as EnabledStandardPreviews;

export const DEFAULT_AUTO_OPEN_STANDARD_PREVIEWS: AutoOpenStandardPreviews = Object.fromEntries(
  AUTO_OPEN_STANDARD_PREVIEW_FORMATS.map((format) => [format, true]),
) as AutoOpenStandardPreviews;

export function supportsAutoOpenStandardPreview(format: ViewerFormat): format is AutoOpenStandardPreviewFormat {
  return format !== "diff";
}

export function isStandardPreviewEnabled(
  format: ViewerFormat | null,
  enabled?: EnabledStandardPreviews,
): boolean {
  if (format === null) return false;
  if (!enabled) return true;
  return enabled[format] !== false;
}

export function isStandardPreviewAutoOpenEnabled(
  format: ViewerFormat | null,
  enabled?: EnabledStandardPreviews,
  autoOpen?: AutoOpenStandardPreviews,
): boolean {
  if (format === null || !supportsAutoOpenStandardPreview(format)) return false;
  if (!isStandardPreviewEnabled(format, enabled)) return false;
  if (!autoOpen) return true;
  return autoOpen[format] !== false;
}

export function viewerFormatSpec(format: ViewerFormat): ViewerFormatSpec {
  return VIEWER_FORMATS[format];
}

export function isViewerFormat(value: unknown): value is ViewerFormat {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(VIEWER_FORMATS, value);
}

export function isGitPreviewPath(path: string): boolean {
  return !path.includes("::") && path.replace(/\\/g, "/").replace(/\/$/, "").split("/").at(-1) === ".git";
}

export function createViewerFormatHandlers(
  renderers: Record<ViewerFormat, ViewerRenderer>,
): Record<ViewerFormat, ViewerFormatHandler> {
  return Object.fromEntries(
    Object.values(VIEWER_FORMATS).map((spec) => [spec.id, { ...spec, render: renderers[spec.id] }]),
  ) as Record<ViewerFormat, ViewerFormatHandler>;
}

export function viewerFormatForPath(path: string): ViewerFormat | null {
  const lowerPath = path.toLowerCase();
  const format = Object.values(VIEWER_FORMATS).find((spec) =>
    spec.extensions.some((extension) => lowerPath.endsWith(extension)),
  );
  return format?.id ?? null;
}

export function isSqliteCandidatePath(path: string): boolean {
  const lowerPath = path.toLowerCase();
  return lowerPath.endsWith(".db") || lowerPath.endsWith(".sqlite") || lowerPath.endsWith(".sqlite3");
}

export type SqlitePreviewFallback = "markdown" | "clear" | "keep";

export async function resolveSqlitePreviewAction(
  sourcePath: string | null,
  fallback: SqlitePreviewFallback,
  probe: (path: string) => Promise<boolean>,
): Promise<"sqlite" | SqlitePreviewFallback> {
  if (sourcePath === null) return fallback === "keep" ? "keep" : "clear";
  return isSqliteCandidatePath(sourcePath) && await probe(sourcePath) ? "sqlite" : fallback;
}

export function viewerFormatForAutomaticPreview(
  path: string,
  enabled?: EnabledStandardPreviews,
  isBinary = false,
  autoOpen?: AutoOpenStandardPreviews,
): ViewerFormat | null {
  const handled = isSqliteCandidatePath(path) ? "sqlite" : viewerFormatForPath(path);
  if (handled !== null) {
    return isStandardPreviewAutoOpenEnabled(handled, enabled, autoOpen) ? handled : null;
  }
  if (isBinary) {
    return isStandardPreviewAutoOpenEnabled("binary", enabled, autoOpen) ? "binary" : null;
  }
  return null;
}

export interface PreviewToggleResolution {
  format: ViewerFormat | null;
  disabledReasonFormat: ViewerFormat | null;
}

export function resolvePreviewToggleTarget(
  path: string,
  enabled?: EnabledStandardPreviews,
  isBinary = false,
): PreviewToggleResolution {
  const handled = isSqliteCandidatePath(path) ? "sqlite" : viewerFormatForPath(path);
  if (handled !== null) {
    return isStandardPreviewEnabled(handled, enabled)
      ? { format: handled, disabledReasonFormat: null }
      : { format: null, disabledReasonFormat: handled };
  }
  if (isBinary) {
    return isStandardPreviewEnabled("binary", enabled)
      ? { format: "binary", disabledReasonFormat: null }
      : { format: null, disabledReasonFormat: "binary" };
  }
  return isStandardPreviewEnabled("markdown", enabled)
    ? { format: "markdown", disabledReasonFormat: null }
    : { format: null, disabledReasonFormat: "markdown" };
}

export function viewerFormatForPreviewToggle(
  path: string,
  enabled?: EnabledStandardPreviews,
  isBinary = false,
): ViewerFormat | null {
  return resolvePreviewToggleTarget(path, enabled, isBinary).format;
}

export function isAssetViewerFormat(format: ViewerFormat | null): format is "image" | "pdf" | "video" {
  return format !== null && Boolean(VIEWER_FORMATS[format].isAsset);
}

export function sourcePathForViewer(
  format: ViewerFormat | null,
  savePath: string | null,
  displayPath: string,
): string | null {
  return savePath ?? (format !== null && VIEWER_FORMATS[format].fallbackDisplayPath ? displayPath : null);
}

export function canRenderViewerFormat(
  format: ViewerFormat,
  sourcePath: string | null,
  archiveSource = false,
  enabled?: EnabledStandardPreviews,
  gitFileAvailable = false,
): boolean {
  if (!isStandardPreviewEnabled(format, enabled)) return false;
  const repoGitTarget = sourcePath !== null && isGitPreviewPath(sourcePath) && !archiveSource;
  if (repoGitTarget) return format === "git";
  if (format === "git") return sourcePath !== null && !archiveSource && gitFileAvailable;
  if (format === "binary") return true;
  if (format === "video" && archiveSource) return false;
  if (sourcePath && isSqliteCandidatePath(sourcePath)) return format === "sqlite";
  const sourceFormat = sourcePath ? viewerFormatForPath(sourcePath) : null;
  if (sourceFormat === "sqlite") return format === "sqlite";
  if (format === "sqlite") return false;
  if (sourceFormat === "office" || format === "office") return sourceFormat === "office" && format === "office";
  if (isAssetViewerFormat(format)) return sourceFormat === format;
  return !isAssetViewerFormat(sourceFormat);
}
