import type {
  OfficePowerPointPresentation,
  OfficeSlide,
} from "../api";
import { renderBlocks } from "./viewer-office-document";
import { PPT_BASE_STAGE_WIDTH, type OfficeRenderHost } from "./viewer-office-helpers";

function canUseSlideCanvas(
  slide: OfficeSlide,
  presentation: OfficePowerPointPresentation,
): boolean {
  return (
    presentation.slideWidthEmu > 0
    && presentation.slideHeightEmu > 0
    && slide.elements.length > 0
    && slide.elements.every((el) => el.bounds !== null)
  );
}

export function renderPowerPoint(
  host: OfficeRenderHost,
  presentation: OfficePowerPointPresentation,
  warnings: readonly string[],
  sessionId: string,
  generation: number,
): void {
  let viewMode: "slides" | "text" = "slides";
  let zoomMode: "fit" | "manual" = "fit";
  let manualZoom = 1.0;

  const pptControls = document.createElement("div");
  pptControls.className = "office-ppt-controls";

  const slidesModeBtn = document.createElement("button");
  slidesModeBtn.type = "button";
  slidesModeBtn.className = "office-btn active";
  slidesModeBtn.dataset.pptMode = "slides";
  slidesModeBtn.textContent = "スライド表示";
  slidesModeBtn.setAttribute("aria-pressed", "true");

  const textModeBtn = document.createElement("button");
  textModeBtn.type = "button";
  textModeBtn.className = "office-btn";
  textModeBtn.dataset.pptMode = "text";
  textModeBtn.textContent = "テキスト表示";
  textModeBtn.setAttribute("aria-pressed", "false");

  const zoomOutBtn = document.createElement("button");
  zoomOutBtn.type = "button";
  zoomOutBtn.className = "office-btn";
  zoomOutBtn.textContent = "−";
  zoomOutBtn.title = "縮小";

  const zoomInBtn = document.createElement("button");
  zoomInBtn.type = "button";
  zoomInBtn.className = "office-btn";
  zoomInBtn.textContent = "+";
  zoomInBtn.title = "拡大";

  const zoomFitBtn = document.createElement("button");
  zoomFitBtn.type = "button";
  zoomFitBtn.className = "office-btn active";
  zoomFitBtn.textContent = "幅に合わせる";

  const zoomLabel = document.createElement("span");
  zoomLabel.className = "office-ppt-zoom-label";
  zoomLabel.textContent = "幅";

  pptControls.append(slidesModeBtn, textModeBtn, zoomOutBtn, zoomInBtn, zoomFitBtn, zoomLabel);

  const contentArea = host.buildShell("powerpoint", pptControls);
  const root = document.createElement("div");
  root.className = "office-ppt";
  host.appendWarnings(root, warnings);

  if (presentation.slides.length === 0) {
    const empty = document.createElement("p");
    empty.className = "office-empty";
    empty.textContent = "表示できるスライドがありません";
    root.appendChild(empty);
    contentArea.replaceChildren(root);
    host.summary.classList.remove("warning");
    host.summary.textContent = "PowerPoint (0スライド)";
    return;
  }

  const toc = document.createElement("nav");
  toc.className = "office-ppt-toc";
  toc.setAttribute("aria-label", "スライド目次");
  const slidesContainer = document.createElement("div");
  slidesContainer.className = "office-ppt-slides";
  root.append(toc, slidesContainer);
  contentArea.replaceChildren(root);

  const baseStageHeight = Math.max(
    120,
    Math.round(
      PPT_BASE_STAGE_WIDTH
      * (presentation.slideHeightEmu > 0 && presentation.slideWidthEmu > 0
        ? presentation.slideHeightEmu / presentation.slideWidthEmu
        : 9 / 16),
    ),
  );

  const updateStageScales = () => {
    const availWidth = Math.max(240, (slidesContainer.clientWidth || 720) - 36);
    const fitScale = availWidth / PPT_BASE_STAGE_WIDTH;
    const scale = zoomMode === "fit" ? fitScale : fitScale * manualZoom;
    zoomLabel.textContent = zoomMode === "fit" ? "幅" : `${Math.round(manualZoom * 100)}%`;
    slidesContainer.querySelectorAll<HTMLElement>(".office-ppt-stage-outer").forEach((outer) => {
      outer.style.width = `${Math.round(PPT_BASE_STAGE_WIDTH * scale)}px`;
      outer.style.height = `${Math.round(baseStageHeight * scale)}px`;
      const stage = outer.querySelector<HTMLElement>(".office-ppt-stage");
      if (stage) {
        stage.style.transform = `scale(${scale})`;
      }
    });
  };

  const syncControls = () => {
    const isSlides = viewMode === "slides";
    slidesModeBtn.classList.toggle("active", isSlides);
    slidesModeBtn.setAttribute("aria-pressed", String(isSlides));
    textModeBtn.classList.toggle("active", !isSlides);
    textModeBtn.setAttribute("aria-pressed", String(!isSlides));
    zoomOutBtn.disabled = !isSlides;
    zoomInBtn.disabled = !isSlides;
    zoomFitBtn.disabled = !isSlides;
    zoomFitBtn.classList.toggle("active", zoomMode === "fit");
  };

  let slideListeners: AbortController | null = null;
  host.listeners.signal.addEventListener("abort", () => {
    slideListeners?.abort();
    slideListeners = null;
  }, { once: true });

  const renderSlides = () => {
    slideListeners?.abort();
    slideListeners = new AbortController();
    const slideSignal = slideListeners.signal;
    host.resetMediaLoads();
    toc.replaceChildren();
    slidesContainer.replaceChildren();
    slidesContainer.classList.toggle("office-ppt-mode-slides", viewMode === "slides");
    slidesContainer.classList.toggle("office-ppt-mode-text", viewMode === "text");

    for (let sIdx = 0; sIdx < presentation.slides.length; sIdx += 1) {
      const slide = presentation.slides[sIdx];
      const cardId = `office-slide-${slide.slideNumber}`;
      const tocBtn = document.createElement("button");
      tocBtn.type = "button";
      tocBtn.className = "office-ppt-toc-item";
      if (slide.hidden) tocBtn.classList.add("office-slide-hidden");
      tocBtn.textContent = slide.title
        ? `${slide.slideNumber}. ${slide.title}`
        : `スライド ${slide.slideNumber}`;
      const card = document.createElement("section");
      card.id = cardId;
      card.className = "office-slide-card";
      if (slide.hidden) card.classList.add("office-slide-hidden");
      tocBtn.addEventListener("click", () => {
        card.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }, { signal: slideSignal });
      toc.appendChild(tocBtn);

      const header = document.createElement("header");
      header.className = "office-slide-header";
      const useCanvas = viewMode === "slides" && canUseSlideCanvas(slide, presentation);
      const fallbackNote = viewMode === "slides" && !useCanvas && slide.elements.length > 0
        ? " (テキスト表示フォールバック)"
        : "";
      header.textContent = `${slide.hidden ? `スライド ${slide.slideNumber} (非表示)` : `スライド ${slide.slideNumber}`}${fallbackNote}`;
      card.appendChild(header);

      if (useCanvas) {
        const outer = document.createElement("div");
        outer.className = "office-ppt-stage-outer";
        const stage = document.createElement("div");
        stage.className = "office-ppt-stage";
        stage.style.width = `${PPT_BASE_STAGE_WIDTH}px`;
        stage.style.height = `${baseStageHeight}px`;

        for (const el of slide.elements) {
          if (!el.bounds) continue;
          const box = document.createElement("div");
          box.className = "office-ppt-element";
          const leftPct = (el.bounds.xEmu / presentation.slideWidthEmu) * 100;
          const topPct = (el.bounds.yEmu / presentation.slideHeightEmu) * 100;
          const widthPct = (el.bounds.widthEmu / presentation.slideWidthEmu) * 100;
          const heightPct = (el.bounds.heightEmu / presentation.slideHeightEmu) * 100;
          box.style.left = `${leftPct}%`;
          box.style.top = `${topPct}%`;
          box.style.width = `${widthPct}%`;
          box.style.height = `${heightPct}%`;
          renderBlocks(host, box, el.blocks, sessionId, generation, `ppt:${sIdx}:e${el.elementIndex}`, slideSignal);
          stage.appendChild(box);
        }
        outer.appendChild(stage);
        card.appendChild(outer);
      } else {
        const body = document.createElement("div");
        body.className = "office-slide-body";
        for (const el of slide.elements) {
          renderBlocks(host, body, el.blocks, sessionId, generation, `ppt:${sIdx}:e${el.elementIndex}`, slideSignal);
        }
        card.appendChild(body);
      }

      if (slide.notes.length > 0) {
        const notes = document.createElement("aside");
        notes.className = "office-slide-notes";
        const notesTitle = document.createElement("div");
        notesTitle.className = "office-slide-notes-title";
        notesTitle.textContent = "発表者ノート";
        notes.appendChild(notesTitle);
        for (let nIdx = 0; nIdx < slide.notes.length; nIdx += 1) {
          const p = document.createElement("p");
          p.dataset.searchTarget = `ppt:${sIdx}:n${nIdx}`;
          p.textContent = slide.notes[nIdx];
          notes.appendChild(p);
        }
        card.appendChild(notes);
      }

      slidesContainer.appendChild(card);
    }

    syncControls();
    if (viewMode === "slides") updateStageScales();
    host.reapplyHighlights(false);
  };

  slidesModeBtn.addEventListener("click", () => {
    if (viewMode === "slides") return;
    viewMode = "slides";
    renderSlides();
  }, { signal: host.listeners.signal });

  textModeBtn.addEventListener("click", () => {
    if (viewMode === "text") return;
    viewMode = "text";
    renderSlides();
  }, { signal: host.listeners.signal });

  zoomOutBtn.addEventListener("click", () => {
    zoomMode = "manual";
    manualZoom = Math.max(0.25, Math.round((manualZoom - 0.15) * 100) / 100);
    syncControls();
    updateStageScales();
  }, { signal: host.listeners.signal });

  zoomInBtn.addEventListener("click", () => {
    zoomMode = "manual";
    manualZoom = Math.min(3.0, Math.round((manualZoom + 0.15) * 100) / 100);
    syncControls();
    updateStageScales();
  }, { signal: host.listeners.signal });

  zoomFitBtn.addEventListener("click", () => {
    zoomMode = "fit";
    manualZoom = 1.0;
    syncControls();
    updateStageScales();
  }, { signal: host.listeners.signal });

  if (typeof ResizeObserver !== "undefined") {
    const resizeObserver = new ResizeObserver(() => {
      if (!host.isDisposed() && viewMode === "slides") updateStageScales();
    });
    resizeObserver.observe(slidesContainer);
    host.setResizeObserver(resizeObserver);
  }

  renderSlides();
  host.summary.classList.remove("warning");
  host.summary.textContent = `PowerPoint (${presentation.slides.length}スライド)`;
};

