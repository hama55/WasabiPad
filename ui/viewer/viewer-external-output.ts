import { EXTERNAL_SOURCE_NAVIGATION_RESULT, isExternalSourceNavigationRequest, type ExternalSourceNavigationRequest } from "../shared/external-source-navigation";
import { convertFileSrc } from "../platform";
import { EXTERNAL_PREFERENCE_READY, isExternalPreferenceRequest, isExternalPreferenceResult,
  type ExternalPreferenceRequest } from "../shared/external-preview-preferences";

export type ExternalOutputFormat = "html" | "svg";
export const MEMORY_EXTERNAL_OUTPUT_PREFIX = "wasabi-mem://";

export function isMemoryExternalOutputPath(path: string): boolean {
  return typeof path === "string" && path.startsWith(MEMORY_EXTERNAL_OUTPUT_PREFIX);
}

export interface ExternalOutputSource {
  format: ExternalOutputFormat;
  mimeType: "text/html" | "image/svg+xml";
  url: string;
}

function assertAbsoluteExternalOutputPath(path: string): string {
  if (typeof path !== "string" || !path) {
    throw new Error("外部プレビュー生成物の絶対パスが空です");
  }
  if (isMemoryExternalOutputPath(path)) {
    const rest = path.slice(MEMORY_EXTERNAL_OUTPUT_PREFIX.length);
    if (!rest || !rest.includes("/")) {
      throw new Error("外部プレビュー生成物のメモリパスが不正です");
    }
    return path;
  }
  const normalized = path.replaceAll("\\", "/");
  if (normalized.startsWith("//")) {
    const [host, ...segments] = normalized.slice(2).split("/");
    if (!host || !segments[0]) throw new Error("外部プレビュー生成物の絶対パスではありません");
  } else if (!/^[A-Za-z]:\//.test(normalized) && !normalized.startsWith("/")) {
    throw new Error("外部プレビュー生成物の絶対パスではありません");
  }
  return normalized;
}

function assetUrlFromAbsolutePath(path: string): string {
  const normalized = assertAbsoluteExternalOutputPath(path);
  const separatorIndex = normalized.lastIndexOf("/");
  let directory = normalized.slice(0, separatorIndex);
  if (!directory) directory = "/";
  else if (/^[A-Za-z]:$/.test(directory)) directory += "/";
  // Keep the filename as its own URL segment so relative assets resolve beside it.
  return `${convertFileSrc(directory)}/${encodeURIComponent(normalized.slice(separatorIndex + 1))}`;
}

function externalHtmlUrlFromPreviewId(previewId: string, path: string): string {
  const normalized = assertAbsoluteExternalOutputPath(path);
  if (!previewId) throw new Error("外部HTMLプレビューIDが空です");
  const separatorIndex = normalized.lastIndexOf("/");
  const fileName = normalized.slice(separatorIndex + 1);
  if (!fileName) throw new Error("外部プレビュー生成物のファイル名が空です");
  // Keep the filename as its own URL segment under the scoped wasabi-ext: preview id.
  return `${convertFileSrc(previewId, "wasabi-ext")}/${encodeURIComponent(fileName)}`;
}

function outputFormatOf(path: string): ExternalOutputFormat {
  const extension = path.match(/\.([^.\\/]+)$/)?.[1].toLowerCase();
  if (extension === "html" || extension === "htm") return "html";
  if (extension === "svg") return "svg";
  throw new Error("外部プレビュー生成物はHTMLまたはSVGではありません");
}

export function externalOutputFormatOf(absolutePath: string): ExternalOutputFormat {
  assertAbsoluteExternalOutputPath(absolutePath);
  return outputFormatOf(absolutePath);
}

export function resolveExternalOutputSource(
  absolutePath: string,
  previewId?: string,
): ExternalOutputSource {
  assertAbsoluteExternalOutputPath(absolutePath);
  const format = outputFormatOf(absolutePath);
  const url = format === "html" || isMemoryExternalOutputPath(absolutePath)
    ? externalHtmlUrlFromPreviewId(previewId ?? "", absolutePath)
    : assetUrlFromAbsolutePath(absolutePath);
  return {
    format,
    mimeType: format === "html" ? "text/html" : "image/svg+xml",
    url,
  };
}

function fileNameOf(path: string): string {
  return path.split(/[\\/]/).at(-1) || path;
}

export function createTrustedExternalHtmlPreview(
  absolutePath: string,
  previewId: string,
): { wrapper: HTMLDivElement; frame: HTMLIFrameElement } {
  const format = externalOutputFormatOf(absolutePath);
  if (format !== "html") throw new Error("外部プレビュー生成物はHTML出力ではありません");
  const source = resolveExternalOutputSource(absolutePath, previewId);

  const wrapper = document.createElement("div");
  wrapper.className = "viewer-html-wrap";
  const frame = document.createElement("iframe");
  frame.className = "viewer-html";
  frame.title = fileNameOf(absolutePath);
  // Opaque origin prevents external content from reaching WasabiPad's origin.
  frame.setAttribute(
    "sandbox",
    "allow-scripts allow-forms allow-modals allow-downloads",
  );
  frame.referrerPolicy = "no-referrer";
  frame.allow = "autoplay; midi";
  frame.src = source.url;
  wrapper.appendChild(frame);
  return { wrapper, frame };
}

export const DEFAULT_EXTERNAL_HTML_LOAD_TIMEOUT_MS = 15_000;

/**
 * Commits the iframe wrapper after its load event, not after semantic HTML validation.
 * The runner checks that the entry output is a regular file inside its job before returning it;
 * browsers may still fire iframe load when navigation fails.
 */
export async function commitTrustedExternalHtmlPreview(
  content: HTMLElement,
  wrapper: HTMLElement,
  frame: HTMLIFrameElement,
  isCurrent: () => boolean,
  signal: AbortSignal = new AbortController().signal,
  timeoutMs: number = DEFAULT_EXTERNAL_HTML_LOAD_TIMEOUT_MS,
): Promise<boolean> {
  if (signal.aborted) return false;
  wrapper.classList.add("viewer-pending");
  const ready = await new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: number | undefined;
    const finish = (loaded: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      frame.removeEventListener("load", onLoad);
      frame.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
      resolve(loaded);
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);
    const onAbort = () => finish(false);
    frame.addEventListener("load", onLoad, { once: true });
    frame.addEventListener("error", onError, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    } else {
      if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
        timer = window.setTimeout(() => finish(false), timeoutMs);
      }
      content.appendChild(wrapper);
    }
  });
  if (!ready || !isCurrent()) {
    wrapper.remove();
    return false;
  }
  wrapper.classList.remove("viewer-pending");
  content.replaceChildren(wrapper);
  return true;
}

/** Only this active opaque child may cross the external-preview boundary. */
export function bindExternalSourceNavigation(
  frame: HTMLIFrameElement,
  renderId: string,
  relay: (request: ExternalSourceNavigationRequest & { render_id: string }) => void,
  signal: AbortSignal,
) {
  window.addEventListener("message", event => {
    if (!frame.isConnected || signal.aborted) return;
    if (event.source === frame.contentWindow && event.origin === "null"
      && isExternalSourceNavigationRequest(event.data)) {
      relay({ type: event.data.type, request_id: event.data.request_id, offset: event.data.offset,
        source_hash: event.data.source_hash, render_id: renderId,
        ...(event.data.end_offset === undefined ? {} : { end_offset: event.data.end_offset }) });
    } else if (event.source === window.parent && event.origin === window.location.origin
      && event.data?.type === EXTERNAL_SOURCE_NAVIGATION_RESULT && event.data.render_id === renderId
      && Number.isSafeInteger(event.data.request_id) && (event.data.reason === null || typeof event.data.reason === "string")) {
      frame.contentWindow?.postMessage(event.data, "*");
    }
  }, { signal });
}

/** Preferences cross only the active opaque iframe; the host owns persistence. */
export function bindExternalPreviewPreferences(
  frame: HTMLIFrameElement,
  renderId: string,
  relay: (request: ExternalPreferenceRequest & { render_id: string }) => void,
  signal: AbortSignal,
) {
  let ready = false;
  const notifyReady = () => {
    if (ready && frame.isConnected && !signal.aborted) {
      frame.contentWindow?.postMessage({ type: EXTERNAL_PREFERENCE_READY }, "*");
    }
  };
  frame.addEventListener("load", notifyReady, { signal });
  window.addEventListener("message", event => {
    if (!frame.isConnected || signal.aborted) return;
    if (event.source === frame.contentWindow && event.origin === "null") {
      if (event.data?.type === EXTERNAL_PREFERENCE_READY) notifyReady();
      else if (ready && isExternalPreferenceRequest(event.data)) {
        relay({ type: event.data.type, request_id: event.data.request_id, key: event.data.key,
          ...(Object.hasOwn(event.data, "value") ? { value: event.data.value } : {}), render_id: renderId });
      }
      return;
    }
    if (event.source !== window.parent || event.origin !== window.location.origin
      || event.data?.render_id !== renderId) return;
    if (event.data.type === EXTERNAL_PREFERENCE_READY) {
      ready = true;
      notifyReady();
    } else if (isExternalPreferenceResult(event.data)) {
      frame.contentWindow?.postMessage({ type: event.data.type, request_id: event.data.request_id,
        key: event.data.key, value: event.data.value, reason: event.data.reason }, "*");
    }
  }, { signal });
}
