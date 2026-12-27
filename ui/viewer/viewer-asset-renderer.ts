import {
  readArchiveAsset,
  readDiagramAsset,
  registerExternalHtmlPreview,
  registerHtmlPreview,
  registerPdfPreview,
  releaseExternalHtmlPreview,
  releaseHtmlPreview,
  releasePdfPreview,
} from "../api";
import { composeDiagramPreview } from "../shared/diagram-assets";
import { createDiagramAssetReader, isDiagramSvgPath } from "../shared/diagram-asset-reader";
import { convertFileSrc } from "../platform";
import { basename } from "../shared/path";
import { imageExtensionOf, imageMimeType } from "../shared/image-formats";
import type { ViewerAssetTracker } from "./viewer-asset-tracker";
import type { ViewerRenderState, ViewerSessionManager } from "./viewer-controller";
import {
  bindExternalPreviewPreferences,
  bindExternalSourceNavigation,
  commitTrustedExternalHtmlPreview,
  createTrustedExternalHtmlPreview,
  externalOutputFormatOf,
  isMemoryExternalOutputPath,
  resolveExternalOutputSource,
} from "./viewer-external-output";
import { createHtmlPreview } from "./viewer-html";
import {
  bindImagePan,
  createImagePreview,
  markImageLoadFailure,
  setImageZoom,
  zoomImageByWheel,
} from "./viewer-image";
import {
  imageUrlFromArchive,
  imageUrlFromFile,
  imageUrlFromPath,
  imageUrlFromPathWithCacheBust,
  imageUrlFromText,
  type ArchiveAssetSession,
  type ImageAssetSourcePorts,
} from "./viewer-image-source";
import { createPdfPreview, markPdfLoadFailure } from "./viewer-pdf";

export interface AssetPreviewTarget {
  wrapper: HTMLElement;
  setSource: (url: string) => void;
  waitForReady?: () => Promise<boolean | void>;
  markFailure: () => void;
  dispose?: () => void;
  createSession?: (scopedRelease: (() => void) | null) => {
    dispose(): void;
    refreshLayout?: () => void;
    onWheel?: (event: WheelEvent) => boolean;
  };
}

export interface ViewerAssetRendererDeps {
  content: HTMLElement;
  summary: HTMLElement;
  isInlineViewer: boolean;
  commitSession: (session: Parameters<ViewerSessionManager["commit"]>[0]) => void;
  archiveAssetSession: ArchiveAssetSession;
  archiveAssetTracker: ViewerAssetTracker;
  viewerImageSourcePorts: ImageAssetSourcePorts;
  beginRender: () => number;
  finishRender: (generation: number) => void;
  getRenderGeneration: () => number;
  getRenderAbortSignal: () => AbortSignal;
  retainAssetUrl: (url: string, generation: number) => boolean;
  releaseAssetUrl: (url: string) => void;
  revokeArchiveAssetUrls: () => void;
  getImageZoom: () => number;
  setImageZoom: (zoom: number) => void;
  getActiveImageSource: () => string;
  postToParent: (message: object) => void;
  runViewerOperation: (title: string, operation: () => void | Promise<unknown>) => void;
  showContextMenu: (x: number, y: number) => void;
  replaceWithViewerError: (wrapper: HTMLElement, label: string) => void;
}

export async function waitForImageLayout(image: HTMLImageElement): Promise<boolean> {
  if (!image.getAttribute("src")) return false;
  let loaded = image.complete && image.naturalWidth > 0;
  if (!image.complete) {
    loaded = await new Promise<boolean>((resolve) => {
      let timeout: number | undefined;
      const finish = (ready: boolean) => {
        window.clearTimeout(timeout);
        image.removeEventListener("load", onLoad);
        image.removeEventListener("error", onError);
        resolve(ready);
      };
      const onLoad = () => finish(true);
      const onError = () => finish(false);
      image.addEventListener("load", onLoad, { once: true });
      image.addEventListener("error", onError, { once: true });
      timeout = window.setTimeout(() => finish(false), 2000);
      if (image.complete) finish(image.naturalWidth > 0);
    });
  }
  try {
    if (image.decode) {
      await image.decode();
      loaded = true;
    }
  } catch {
    loaded = false;
  }
  return loaded;
}

export function waitForFrameLayout(frame: HTMLIFrameElement, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let timeout: number | undefined;
    const finish = (ready: boolean) => {
      window.clearTimeout(timeout);
      frame.removeEventListener("load", onLoad);
      frame.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
      resolve(ready);
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);
    const onAbort = () => finish(false);
    frame.addEventListener("load", onLoad, { once: true });
    frame.addEventListener("error", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    timeout = window.setTimeout(() => finish(true), 2000);
  });
}

function createOneShotReleaser(releaseAction: () => Promise<unknown>, warningMessage: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    void releaseAction().catch((error) => console.warn(warningMessage, error));
  };
}

function htmlBaseUrl(sourcePath: string | null): string | null {
  if (!sourcePath) return null;
  try {
    return new URL(".", imageUrlFromPath(sourcePath)).toString();
  } catch {
    return null;
  }
}

export function createViewerAssetRenderer(deps: ViewerAssetRendererDeps) {
  async function renderAssetPreviewBody(
    generation: number,
    name: string,
    mimeType: string,
    createTarget: () => AssetPreviewTarget,
    sourceText: string | (() => Promise<string>) | undefined,
    cacheBustFile: boolean,
    state: ViewerRenderState,
    nextImageZoom: number,
    prepareLocalUrl?: (sourcePath: string, generation: number) => Promise<{ url: string; release: () => void } | null>,
  ): Promise<boolean> {
    const {
      content,
      summary,
      archiveAssetSession,
      archiveAssetTracker,
      viewerImageSourcePorts,
    } = deps;
    const sourcePath = state.sourcePath;
    const archivePath = state.archivePath;
    const archiveEntry = state.archiveEntry;
    let target: AssetPreviewTarget | null = null;
    let assetUrl: string | null = null;
    let keepAssetUrl = false;
    let pendingScopedRelease: (() => void) | null = null;
    let adoptedScopedRelease = false;
    let committed = false;
    try {
      target = createTarget();
      target.wrapper.classList.add("viewer-pending");
      content.appendChild(target.wrapper);
      const discardTarget = () => {
        target?.dispose?.();
        target?.wrapper.remove();
      };
      const commitTarget = (activate = true) => {
        if (!target) return;
        target.wrapper.classList.remove("viewer-pending");
        content.replaceChildren(target.wrapper);
        if (activate) {
          const scopedRelease = pendingScopedRelease;
          if (scopedRelease) adoptedScopedRelease = true;
          const customSession = target.createSession?.(scopedRelease);
          deps.commitSession({
            id: state.format,
            dispose: () => {
              if (customSession) customSession.dispose();
              else {
                target?.dispose?.();
                scopedRelease?.();
              }
            },
            refreshLayout: customSession?.refreshLayout,
            onWheel: customSession?.onWheel,
          });
        } else {
          target.dispose?.();
          deps.commitSession({ id: state.format, dispose: () => {} });
        }
        archiveAssetTracker.revokeStale(generation);
        summary.classList.remove("warning");
        summary.title = "";
        summary.textContent = state.format === "image" ? `${name} ${Math.round(nextImageZoom * 100)}%` : name;
        committed = true;
      };

      const preparedSourceText = typeof sourceText === "function" ? await sourceText() : sourceText;
      if (preparedSourceText !== undefined) {
        assetUrl = imageUrlFromText(preparedSourceText, mimeType);
        if (!deps.retainAssetUrl(assetUrl, generation)) {
          assetUrl = null;
          discardTarget();
          return false;
        }
        target.setSource(assetUrl);
      } else if (archivePath && archiveEntry) {
        assetUrl = state.format === "image"
          ? await archiveAssetSession.imageUrlFromArchive(archivePath, archiveEntry, mimeType)
          : await imageUrlFromArchive(archivePath, archiveEntry, mimeType, viewerImageSourcePorts);
        if (!deps.retainAssetUrl(assetUrl, generation)) {
          assetUrl = null;
          discardTarget();
          return false;
        }
        target.setSource(assetUrl);
      } else if (sourcePath && state.effectiveExtension) {
        assetUrl = await imageUrlFromFile(sourcePath, mimeType, viewerImageSourcePorts);
        if (!deps.retainAssetUrl(assetUrl, generation)) {
          assetUrl = null;
          discardTarget();
          return false;
        }
        target.setSource(assetUrl);
      } else if (sourcePath && generation === deps.getRenderGeneration()) {
        if (prepareLocalUrl) {
          const prepared = await prepareLocalUrl(sourcePath, generation);
          if (!prepared || generation !== deps.getRenderGeneration()) {
            prepared?.release();
            discardTarget();
            return false;
          }
          pendingScopedRelease = prepared.release;
          target.setSource(prepared.url);
        } else {
          target.setSource(cacheBustFile
            ? imageUrlFromPathWithCacheBust(sourcePath, generation)
            : imageUrlFromPath(sourcePath));
        }
      } else {
        target.markFailure();
        if (generation === deps.getRenderGeneration()) commitTarget(false);
        else discardTarget();
        return committed;
      }
      const ready = await target.waitForReady?.();
      if (ready === false) target.markFailure();
      if (generation !== deps.getRenderGeneration()) {
        discardTarget();
        return false;
      }
      commitTarget(ready !== false);
      keepAssetUrl = ready !== false;
      return committed;
    } catch (error) {
      if (generation !== deps.getRenderGeneration()) {
        target?.dispose?.();
        target?.wrapper.remove();
        return false;
      }
      if (!target || committed) throw error;
      target.markFailure();
      target.wrapper.classList.remove("viewer-pending");
      content.replaceChildren(target.wrapper);
      target.dispose?.();
      deps.commitSession({ id: state.format, dispose: () => {} });
      archiveAssetTracker.revokeStale(generation);
      summary.classList.remove("warning");
      summary.title = "";
      summary.textContent = name;
      committed = true;
      return true;
    } finally {
      if (pendingScopedRelease && (!adoptedScopedRelease || generation !== deps.getRenderGeneration())) {
        pendingScopedRelease();
      }
      if (assetUrl && (!keepAssetUrl || generation !== deps.getRenderGeneration())) {
        deps.releaseAssetUrl(assetUrl);
      }
    }
  }

  async function renderAssetPreview(
    name: string,
    mimeType: string,
    createTarget: () => AssetPreviewTarget,
    sourceText: string | (() => Promise<string>) | undefined,
    cacheBustFile: boolean,
    state: ViewerRenderState,
    nextImageZoom: number,
    prepareLocalUrl?: (sourcePath: string, generation: number) => Promise<{ url: string; release: () => void } | null>,
  ): Promise<boolean> {
    const generation = deps.beginRender();
    try {
      return await renderAssetPreviewBody(
        generation,
        name,
        mimeType,
        createTarget,
        sourceText,
        cacheBustFile,
        state,
        nextImageZoom,
        prepareLocalUrl,
      );
    } finally {
      deps.finishRender(generation);
    }
  }

  async function renderImage(
    text: string,
    state: ViewerRenderState,
    nextImageZoom: number,
  ): Promise<boolean> {
    const source = state.archiveEntry ?? state.sourcePath ?? "image";
    const name = basename(source);
    const classificationSource = state.effectiveExtension
      ? `${source}.${state.effectiveExtension}`
      : source;
    const mimeType = imageMimeType(classificationSource);
    const editedSvg = imageExtensionOf(classificationSource) === "svg" ? text : undefined;
    const previewSvg = editedSvg && isDiagramSvgPath(source) ? async () => {
      const readDiagramImage = createDiagramAssetReader(
        { sourcePath: state.sourcePath ?? state.archivePath ?? source, archivePath: state.archivePath, archiveEntry: state.archiveEntry },
        { readLocal: readDiagramAsset, readArchive: readArchiveAsset },
      );
      const preview = await composeDiagramPreview(editedSvg, (relative) => readDiagramImage(relative));
      return preview?.svg ?? editedSvg;
    } : editedSvg;
    return renderAssetPreview(name, mimeType, () => {
      const { wrapper, image } = createImagePreview(name);
      const disposePan = bindImagePan(image, deps.content);
      return {
        wrapper,
        setSource: (url) => { image.src = url; },
        waitForReady: async () => {
          const ready = await waitForImageLayout(image);
          if (ready) setImageZoom(image, nextImageZoom);
          return ready;
        },
        markFailure: () => markImageLoadFailure(image, name),
        dispose: disposePan,
        createSession: () => ({
          dispose: disposePan,
          refreshLayout: () => { setImageZoom(image, deps.getImageZoom()); },
          onWheel: (event) => {
            if (event.deltaY) {
              const nextZoom = zoomImageByWheel(image, deps.getImageZoom(), event.deltaY);
              deps.setImageZoom(nextZoom);
              deps.summary.textContent = `${basename(deps.getActiveImageSource())} ${Math.round(nextZoom * 100)}%`;
            }
            return true;
          },
        }),
      };
    }, previewSvg, true, state, nextImageZoom);
  }

  async function renderPdf(
    state: ViewerRenderState,
  ): Promise<boolean> {
    const name = basename(state.archiveEntry ?? state.sourcePath ?? "document.pdf");
    return renderAssetPreview(name, "application/pdf", () => {
      const { wrapper, frame } = createPdfPreview(name);
      return {
        wrapper,
        setSource: (url) => { frame.src = url; },
        waitForReady: () => waitForFrameLayout(frame, deps.getRenderAbortSignal()),
        markFailure: () => {
          markPdfLoadFailure(frame, name);
          deps.replaceWithViewerError(wrapper, name);
        },
        dispose: () => frame.remove(),
        createSession: (scopedRelease) => ({
          dispose: () => {
            frame.remove();
            scopedRelease?.();
          },
        }),
      };
    }, undefined, false, state, deps.getImageZoom(), async (sourcePath, generation) => {
      const id = window.crypto.randomUUID();
      await registerPdfPreview(id, sourcePath);
      const release = createOneShotReleaser(
        () => releasePdfPreview(id),
        "PDFプレビューを解放できませんでした",
      );
      if (generation !== deps.getRenderGeneration()) {
        release();
        return null;
      }
      return { url: `${convertFileSrc(id, "wasabi-pdf")}/document.pdf`, release };
    });
  }

  async function renderHtml(text: string, state: ViewerRenderState): Promise<boolean> {
    const generation = deps.beginRender();
    const signal = deps.getRenderAbortSignal();
    let pendingHtmlRelease: (() => void) | null = null;
    let adoptedHtmlRelease = false;
    try {
      const sourcePath = state.sourcePath;
      const name = basename(sourcePath ?? state.archiveEntry ?? "document.html");
      let dynamicUrl: string | undefined;
      if (state.dynamicHtml) {
        const id = window.crypto.randomUUID();
        await registerHtmlPreview(id, text, state.archivePath ? null : sourcePath);
        const release = createOneShotReleaser(
          () => releaseHtmlPreview(id),
          "HTML プレビューを解放できませんでした",
        );
        pendingHtmlRelease = release;
        if (generation !== deps.getRenderGeneration() || signal.aborted) {
          return false;
        }
        dynamicUrl = `${convertFileSrc(id, "wasabi-html")}/__wasabipad_document__.html`;
      }
      const { wrapper } = createHtmlPreview({
        name,
        html: text,
        baseUrl: state.archivePath ? null : htmlBaseUrl(sourcePath),
        dynamicUrl,
        onContextMenu: (x, y) => {
          if (generation !== deps.getRenderGeneration() || !sourcePath) return;
          deps.runViewerOperation("既定のブラウザで開けませんでした", () => deps.showContextMenu(x, y));
        },
      });
      const frame = wrapper.querySelector<HTMLIFrameElement>(".viewer-html");
      wrapper.classList.add("viewer-pending");
      deps.content.appendChild(wrapper);
      const ready = frame ? await waitForFrameLayout(frame, signal) : true;
      if (!ready) deps.replaceWithViewerError(wrapper, name);
      if (generation !== deps.getRenderGeneration()) {
        wrapper.remove();
        return false;
      }
      wrapper.classList.remove("viewer-pending");
      deps.content.replaceChildren(wrapper);
      const activeRelease = ready ? pendingHtmlRelease : null;
      if (activeRelease) adoptedHtmlRelease = true;
      deps.commitSession({
        id: "html",
        dispose: () => activeRelease?.(),
      });
      deps.revokeArchiveAssetUrls();
      deps.summary.classList.remove("warning");
      deps.summary.title = "";
      deps.summary.textContent = name;
      return true;
    } finally {
      if (pendingHtmlRelease && !adoptedHtmlRelease) {
        pendingHtmlRelease();
      }
      deps.finishRender(generation);
    }
  }

  async function renderExternalOutput(
    state: ViewerRenderState,
    requireLoadedOutput = false,
  ): Promise<boolean> {
    const outputPath = state.externalOutputPath;
    if (!outputPath) return false;
    const generation = deps.beginRender();
    const renderSignal = deps.getRenderAbortSignal();
    let wrapper: HTMLElement | null = null;
    let disposePan: (() => void) | undefined;
    let pendingExternalHtmlRelease: (() => void) | null = null;
    let adoptedExternalHtmlRelease = false;
    try {
      const format = externalOutputFormatOf(outputPath);
      if (format === "html") {
        const id = window.crypto.randomUUID();
        await registerExternalHtmlPreview(id, outputPath);
        const release = createOneShotReleaser(
          () => releaseExternalHtmlPreview(id),
          "外部HTMLプレビューを解放できませんでした",
        );
        pendingExternalHtmlRelease = release;
        if (generation !== deps.getRenderGeneration() || renderSignal.aborted) {
          return false;
        }
        const preview = createTrustedExternalHtmlPreview(outputPath, id);
        wrapper = preview.wrapper;
        if (!await commitTrustedExternalHtmlPreview(
          deps.content,
          wrapper,
          preview.frame,
          () => generation === deps.getRenderGeneration(),
          renderSignal,
        )) return false;
        adoptedExternalHtmlRelease = true;
        const navigationController = new AbortController();
        if (deps.isInlineViewer && state.renderId) {
          bindExternalSourceNavigation(preview.frame, state.renderId, deps.postToParent, navigationController.signal);
          bindExternalPreviewPreferences(preview.frame, state.renderId, deps.postToParent, navigationController.signal);
        }
        deps.commitSession({
          id: "external-output",
          dispose: () => {
            navigationController.abort();
            release();
          },
        });
      } else {
        let memoryPreviewId: string | undefined;
        if (isMemoryExternalOutputPath(outputPath)) {
          const id = window.crypto.randomUUID();
          await registerExternalHtmlPreview(id, outputPath);
          const release = createOneShotReleaser(
            () => releaseExternalHtmlPreview(id),
            "外部メモリSVGプレビューを解放できませんでした",
          );
          pendingExternalHtmlRelease = release;
          if (generation !== deps.getRenderGeneration() || renderSignal.aborted) {
            return false;
          }
          memoryPreviewId = id;
        }
        const source = resolveExternalOutputSource(outputPath, memoryPreviewId);
        const preview = createImagePreview(basename(outputPath));
        wrapper = preview.wrapper;
        disposePan = bindImagePan(preview.image, deps.content);
        wrapper.classList.add("viewer-pending");
        deps.content.appendChild(wrapper);
        preview.image.src = source.url;
        const ready = await waitForImageLayout(preview.image);
        if (!ready && requireLoadedOutput) {
          disposePan?.();
          wrapper.remove();
          return false;
        }
        if (!ready) markImageLoadFailure(preview.image, basename(outputPath));
        if (generation !== deps.getRenderGeneration()) {
          disposePan?.();
          wrapper.remove();
          return false;
        }
        wrapper.classList.remove("viewer-pending");
        deps.content.replaceChildren(wrapper);
        const activeRelease = pendingExternalHtmlRelease;
        if (activeRelease) adoptedExternalHtmlRelease = true;
        const activePan = disposePan;
        deps.commitSession({
          id: "external-output",
          dispose: () => {
            activePan?.();
            activeRelease?.();
          },
        });
      }
      deps.revokeArchiveAssetUrls();
      deps.summary.classList.remove("warning");
      deps.summary.title = "";
      deps.summary.textContent = basename(outputPath);
      return true;
    } catch (error) {
      if (generation !== deps.getRenderGeneration() || requireLoadedOutput) {
        disposePan?.();
        wrapper?.remove();
        return false;
      }
      if (wrapper) {
        wrapper.classList.remove("viewer-pending");
        deps.replaceWithViewerError(wrapper, basename(outputPath));
        deps.content.replaceChildren(wrapper);
        deps.commitSession({ id: "external-output", dispose: () => {} });
        deps.summary.classList.add("warning");
        deps.summary.textContent = String(error);
        return true;
      }
      throw error;
    } finally {
      if (pendingExternalHtmlRelease && !adoptedExternalHtmlRelease) {
        pendingExternalHtmlRelease();
      }
      deps.finishRender(generation);
    }
  }

  return {
    renderAssetPreviewBody,
    renderImage,
    renderPdf,
    renderHtml,
    renderExternalOutput,
  };
}
