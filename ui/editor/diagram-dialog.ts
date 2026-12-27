import { DiagramDocument, diagramElementSvg, diagramTextLines, editableCallout, diagramContentBounds, fitDiagramCanvas, readDiagramSvg, type Diagram, type DiagramBounds, type DiagramElement, type DiagramKind, validateStandaloneSvg } from "../shared/diagram";
import { imageDataUrl } from "../shared/diagram-assets";
import { imageMimeType, IMAGE_MIME_TYPES } from "../shared/image-formats";
import { openModal } from "../shared/modal";
import { confirmMessage } from "../shared/prompt";
import { iconButton } from "../shared/icon-button";
import { MENU_ICON, createMenuIcon, type MenuIconClass } from "../shared/menu-icons";

const buttonIcons: Record<string, MenuIconClass> = {
  選択: MENU_ICON.pointer, 四角形: MENU_ICON.rectangle, 楕円: MENU_ICON.ellipse, 直線: MENU_ICON.line,
  矢印: MENU_ICON.arrow, 吹き出し: MENU_ICON.callout, 文字: MENU_ICON.text,
  元に戻す: MENU_ICON.undo, やり直す: MENU_ICON.redo, 削除: MENU_ICON.delete,
  最前面: MENU_ICON.front, 最背面: MENU_ICON.back, 全体を表示: MENU_ICON.fit,
  最大化: MENU_ICON.fit, 通常サイズに戻す: MENU_ICON.restore,
  トリム: MENU_ICON.rectangle, トリム解除: MENU_ICON.restore,
  画像を追加: MENU_ICON.image, 背景を選び直す: MENU_ICON.image, キャンセル: MENU_ICON.close, 閉じる: MENU_ICON.close, OK: MENU_ICON.confirm,
};

export interface DiagramBackground {
  bytes: ArrayBuffer;
  mimeType: string;
  dataUrl: string;
}
export interface DiagramEditorOptions {
  initial: Diagram;
  sources: Map<string, string>;
  save: (diagram: Diagram, backgrounds: Map<string, DiagramBackground>) => Promise<void>;
  missing?: string[];
  initialBackgrounds?: Map<string, DiagramBackground>;
}

export function openDiagramEditor(options: DiagramEditorOptions): Promise<void> {
  return new Promise((resolve) => {
    const model = new DiagramDocument(options.initial);
    const original = JSON.stringify(model.value);
    const backgrounds = new Map(options.initialBackgrounds);
    const sources = new Map(options.sources);
    const renderedElements = new Map<number, { node: SVGGElement; svg: string }>();
    let selected: number | null = null;
    let tool: DiagramKind | "select" = "select";
    let pending = false, confirming = false, closed = false, cropping = false;
    let editing: DiagramElement | null = null, composing = false;
    type View = { left: number; top: number; right: number; bottom: number; scrollLeft: number; scrollTop: number };
    let workLeft = 160, workTop = 160, workRight = 160, workBottom = 160;
    const views = new WeakMap<Diagram, View>();
    let scrollTo: { left: number; top: number } | null = null;
    let scrollTimer: number | null = null, pointer: PointerEvent | null = null;
    function stopScroll() { if (scrollTimer !== null) window.clearInterval(scrollTimer); scrollTimer = null; pointer = null; }
    let drag: { clientX: number; clientY: number; scaleX: number; scaleY: number; initial: Diagram; element: DiagramElement | null; mode: string; id: number; view: View } | null = null;
    const { box, close } = openModal({ onCancel: (event) => {
      if (cropping) return;
      if (event instanceof KeyboardEvent && !pending && !confirming) {
        if (composing) return;
        if (editing) { endText(); return; }
        if (drag) { cancelDrag(); return; }
      }
      void cancel();
    } }, "diagram-editor");
    box.innerHTML = `<div class="pf-title diagram-heading"><span>図を編集</span><div class="diagram-heading-actions"><button type="button" class="diagram-maximize"></button><button type="button" class="diagram-close"></button></div></div>
      <div class="diagram-tools"></div><div class="diagram-properties"></div>
      <div class="diagram-viewport"><div class="diagram-workspace"><div class="diagram-canvas-frame"><svg class="diagram-canvas" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="図の編集領域" tabindex="0"></svg></div></div></div>
      <div class="diagram-message" role="status" aria-live="polite"></div>
      <div class="pf-btns"><button class="diagram-cancel">キャンセル</button><button class="pf-ok">OK</button></div>`;
    const toolbar = box.querySelector<HTMLElement>(".diagram-tools")!;
    const properties = box.querySelector<HTMLElement>(".diagram-properties")!;
    const canvas = box.querySelector<SVGSVGElement>(".diagram-canvas")!;
    const frame = box.querySelector<HTMLElement>(".diagram-canvas-frame")!;
    const viewport = box.querySelector<HTMLElement>(".diagram-viewport")!;
    const workspace = box.querySelector<HTMLElement>(".diagram-workspace")!;
    const message = box.querySelector<HTMLElement>(".diagram-message")!;
    const ok = box.querySelector<HTMLButtonElement>(".pf-ok")!;
    for (const [selector, label] of [[".diagram-maximize", "最大化"], [".diagram-close", "閉じる"], [".diagram-cancel", "キャンセル"], [".pf-ok", "OK"]]) {
      const b = box.querySelector<HTMLButtonElement>(selector)!;
      b.title = label; b.setAttribute("aria-label", label); b.replaceChildren(createMenuIcon(buttonIcons[label]));
    }
    const maximize = box.querySelector<HTMLButtonElement>(".diagram-maximize")!;
    let maximized = false;
    maximize.addEventListener("click", () => {
      maximized = !maximized;
      box.classList.toggle("diagram-editor-maximized", maximized);
      const label = maximized ? "通常サイズに戻す" : "最大化";
      maximize.title = label; maximize.setAttribute("aria-label", label);
      maximize.replaceChildren(createMenuIcon(buttonIcons[label]));
    });
    function contentBounds(diagram: Diagram) {
      return diagramContentBounds(diagram, (element) => {
        const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
        group.innerHTML = diagramElementSvg(element); group.style.visibility = "hidden"; canvas.append(group);
        try { return group.querySelector<SVGGraphicsElement>("text")!.getBBox(); }
        finally { group.remove(); }
      });
    }
    const view = (): View => ({ left: workLeft, top: workTop, right: workRight, bottom: workBottom, scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop });
    function restoreView(value: View) {
      workLeft = value.left; workTop = value.top; workRight = value.right; workBottom = value.bottom;
      scrollTo = { left: value.scrollLeft, top: value.scrollTop };
    }
    const change = (diagram: Diagram, before = view()) => {
      const bounds = contentBounds(diagram), next = fitDiagramCanvas(diagram, bounds);
      views.set(model.value, before); model.change(next);
      const scale = Number(zoom.value) / 100;
      const left = workLeft - Math.max(0, -(bounds?.x ?? 0)) * scale;
      const top = workTop - Math.max(0, -(bounds?.y ?? 0)) * scale;
      workLeft = Math.max(80, left); workTop = Math.max(80, top);
      scrollTo = { left: viewport.scrollLeft + workLeft - left, top: viewport.scrollTop + workTop - top };
    };
    function history(redo = false) {
      views.set(model.value, view());
      if (redo) model.redo(); else model.undo();
      const saved = views.get(model.value); if (saved) restoreView(saved);
      selected = null; render();
    }
    for (const [edge, label] of [["e", "図の幅を変更"], ["s", "図の高さを変更"], ["se", "図の幅と高さを変更"]] as const) {
      const handle = document.createElement("button"); handle.type = "button"; handle.dataset.canvasResize = edge;
      handle.className = "diagram-canvas-resize"; handle.title = label; handle.setAttribute("aria-label", label); frame.append(handle);
      handle.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || pending || confirming || drag) return;
        event.preventDefault(); handle.focus();
        drag = { clientX: event.clientX, clientY: event.clientY, scaleX: Number(zoom.value) / 100,
          scaleY: Number(zoom.value) / 100, initial: model.value, element: null, mode: `canvas-${edge}`, id: -1, view: view() };
        document.body.classList.add("diagram-dragging");
      });
      handle.addEventListener("keydown", (event) => {
        if (pending || confirming || drag || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        const d = model.value;
        try { change({ ...d, width: Math.max(1, Math.min(10000, d.width + (edge.includes("e") ? event.key === "ArrowRight" ? 10 : event.key === "ArrowLeft" ? -10 : 0 : 0))),
          height: Math.max(1, Math.min(10000, d.height + (edge.includes("s") ? event.key === "ArrowDown" ? 10 : event.key === "ArrowUp" ? -10 : 0 : 0))) }); render(); }
        catch (error) { message.textContent = String(error); }
      });
    }
    const button = (label: string, action: () => void, host = toolbar) => {
      const b = iconButton("", "", label); b.append(createMenuIcon(buttonIcons[label]));
      b.addEventListener("click", () => { if (!pending && !confirming && !drag && commitText()) action(); }); host.append(b); return b;
    };
    const tools = new Map<string, HTMLButtonElement>();
    for (const [kind, label] of [["select", "選択"], ["rect", "四角形"], ["ellipse", "楕円"], ["line", "直線"], ["arrow", "矢印"], ["callout", "吹き出し"], ["text", "文字"]] as const) {
      tools.set(kind, button(label, () => { tool = kind; render(); }));
    }
    const undo = button("元に戻す", () => { history(); });
    const redo = button("やり直す", () => { history(true); });
    button("削除", () => { if (selected !== null) model.remove(selected); selected = null; render(); });
    button("最前面", () => { if (selected !== null) model.reorder(selected, true); render(); });
    button("最背面", () => { if (selected !== null) model.reorder(selected, false); render(); });

    const input = (label: string, type: string, value: string, onChange: (value: string) => void, min?: string, max?: string) => {
      const wrapper = document.createElement("label"); wrapper.textContent = label;
      const field = document.createElement("input"); field.type = type; field.value = value;
      if (min) field.min = min; if (max) field.max = max;
      field.setAttribute("aria-label", label); wrapper.append(field); properties.append(wrapper);
      field.addEventListener("change", () => {
        if (pending || confirming || drag || !commitText()) return;
        try { if (!field.checkValidity()) throw new Error(`${label}の範囲を確認してください`); onChange(field.value); message.textContent = ""; render(); }
        catch (error) { message.textContent = String(error); }
      });
      return field;
    };
    function fitText(element: DiagramElement): DiagramElement {
      if (!element.wrapText || !["text", "callout"].includes(element.kind)) return element;
      const next = editableCallout(element), font = next.fontSize ?? 20;
      const needed = font + 8 + (diagramTextLines(next).length - 1) * font * 1.3;
      return { ...next, height: Math.sign(next.height || 1) * Math.max(Math.abs(next.height), needed) };
    }
    const updateSelected = (changes: Partial<DiagramElement>) => { if (selected !== null) change({ ...model.value, elements: model.value.elements.map((e) => e.id === selected ? fitText({ ...e, ...changes }) : e) }); };
    const stroke = input("線の色", "color", "#ff0000", (value) => { updateSelected({ stroke: value }); if (creationColors) creationColors.stroke = value; });
    const strokeWidth = input("線の太さ", "number", "2", (value) => updateSelected({ strokeWidth: Number(value) }), "0", "100");
    const fill = input("塗りつぶし", "color", "#ffffff", (value) => { if (!transparent.checked) { updateSelected({ fill: value }); if (creationColors) creationColors.fill = value; } });
    const transparent = input("透明", "checkbox", "", () => { const value = transparent.checked ? "none" : fill.value; updateSelected({ fill: value }); if (creationColors) creationColors.fill = value; });
    transparent.checked = true;
    const textColor = input("文字色", "color", "#000000", (value) => { updateSelected({ textColor: value }); if (creationColors) creationColors.textColor = value; });
    const fontSize = input("文字サイズ", "number", "20", (value) => updateSelected({ fontSize: Number(value) }), "1", "300");
    const width = input("図の幅", "number", String(model.value.width), (value) => change({ ...model.value, width: Number(value) }), "1", "10000");
    const height = input("図の高さ", "number", String(model.value.height), (value) => change({ ...model.value, height: Number(value) }), "1", "10000");
    width.step = height.step = "any";
    const zoom = input("倍率 %", "number", "100", () => {}, "5", "400");
    let creationColors: Pick<DiagramElement, "stroke" | "fill" | "textColor"> | null = null;
    let paletteName = "標準";
    const palette = document.createElement("div"); palette.className = "diagram-palette"; palette.setAttribute("aria-label", "配色セット"); properties.prepend(palette);
    for (const [name, line, paint, text] of [
      ["標準", "#ff0000", "#ffffff", "#000000"], ["赤", "#c62828", "#ffebee", "#b71c1c"],
      ["青", "#1565c0", "#e3f2fd", "#0d47a1"], ["緑", "#2e7d32", "#e8f5e9", "#1b5e20"],
      ["黄", "#f9a825", "#fffde7", "#5d4037"], ["グレー", "#616161", "#eeeeee", "#212121"],
    ]) {
      const b = document.createElement("button"); b.type = "button"; b.title = `配色: ${name}`; b.setAttribute("aria-label", b.title); b.dataset.palette = name;
      const swatch = document.createElement("span"); swatch.textContent = "Aa"; swatch.setAttribute("aria-hidden", "true");
      Object.assign(swatch.style, { border: `2px solid ${line}`, background: paint, color: text, padding: "2px 8px" });
      b.append(swatch, document.createTextNode(name)); palette.append(b);
      b.addEventListener("click", () => {
        if (pending || confirming || drag || !commitText()) return;
        try {
          const colors = { stroke: line, fill: paint, textColor: text };
          const e = model.value.elements.find((e) => e.id === selected);
          if (e && e.kind !== "image") updateSelected(colors);
          creationColors = colors; paletteName = name;
          stroke.value = line; fill.value = paint; textColor.value = text; transparent.checked = false;
          render();
        } catch (error) { message.textContent = String(error); }
      });
    }
    button("全体を表示", () => { fit(); render(); });
    const file = document.createElement("input"); file.type = "file"; file.accept = "image/png,image/jpeg,image/gif,image/webp,image/bmp,image/svg+xml,image/avif";
    file.hidden = true; box.append(file);
    let replacementId: number | null = null;
    button("画像を追加", () => { replacementId = null; file.click(); });
    const replaceBackground = button("背景を選び直す", () => {
      replacementId = model.value.elements.find((e) => e.kind === "image" && e.background !== false && e.id === selected)?.id ?? model.value.elements.find((e) => e.kind === "image" && e.background !== false)?.id ?? null;
      file.click();
    });
    file.addEventListener("change", async () => {
      const selectedFile = file.files?.[0]; if (!selectedFile || pending) return;
      await addImage(selectedFile, imageMimeType(selectedFile.name), selectedFile.name.split(".").pop()?.toLowerCase() ?? "png", replacementId);
      file.value = "";
    });
    async function addImage(blob: Blob, mimeType: string, extension: string, replacement: number | null = null) {
      setPending(true);
      try {
        if (!Object.values(IMAGE_MIME_TYPES).includes(mimeType as typeof IMAGE_MIME_TYPES[keyof typeof IMAGE_MIME_TYPES])) throw new Error("対応していない画像形式です");
        const bytes = await blob.arrayBuffer();
        if (mimeType === "image/svg+xml") {
          const svg = new TextDecoder().decode(bytes);
          if (readDiagramSvg(svg)) throw new Error("編集図は背景に取り込めません。本文の「図を編集」から開いてください。");
          validateStandaloneSvg(svg);
        }
        const dataUrl = imageDataUrl(bytes, mimeType);
        const dimensions = await imageDimensions(dataUrl);
        if (!(dimensions.width > 0 && dimensions.height > 0)) throw new Error("画像の寸法が不正です");
        if (closed) return;
        let index = backgrounds.size + 1;
        while (sources.has(`background-${index}.${extension}`)) index += 1;
        const src = `background-${index}.${extension}`;
        const existing = model.value.elements.find((e) => e.kind === "image" && e.id === replacement);
        if (existing) change({ ...model.value, elements: model.value.elements.map((e) => e.id === existing.id ? { ...e, src } : e) });
        else {
          const id = Math.max(0, ...model.value.elements.map((e) => e.id)) + 1;
          const scale = Math.min(1, model.value.width / dimensions.width, model.value.height / dimensions.height);
          const width = dimensions.width * scale, height = dimensions.height * scale;
          const area = viewport.getBoundingClientRect(), center = point({ clientX: area.left + area.width / 2, clientY: area.top + area.height / 2 } as MouseEvent);
          const x = area.width ? center.x - width / 2 : (model.value.width - width) / 2;
          const y = area.height ? center.y - height / 2 : (model.value.height - height) / 2;
          change({ ...model.value, elements: [...model.value.elements, { id, kind: "image", background: false, src, x, y, width, height }] });
          selected = id;
        }
        backgrounds.set(src, { bytes, mimeType, dataUrl }); sources.set(src, dataUrl);
        message.textContent = ""; render();
      } catch (error) { if (!closed) message.textContent = `画像を読み込めませんでした: ${String(error)}`; }
      finally { setPending(false); }
    }
    const clipboardPrefix = "wasabipad-diagram-image:";
    // shortcut: 図内コピーは同じ編集画面だけ、図をまたぐコピーが必要なら画像バイトも受け渡す。
    let copiedImage: string | null = null;
    const textInput = (target: EventTarget | null) => target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLElement && target.isContentEditable;
    box.addEventListener("copy", (event) => {
      if (textInput(event.target) || pending || confirming || drag) return;
      const e = model.value.elements.find((e) => e.id === selected && e.kind === "image" && e.background === false);
      if (!e || !event.clipboardData) return;
      event.preventDefault(); event.stopPropagation();
      copiedImage = clipboardPrefix + JSON.stringify(e);
      event.clipboardData.setData("text/plain", copiedImage);
    });
    box.addEventListener("paste", (event) => {
      if (textInput(event.target)) return;
      event.stopPropagation();
      if (pending || confirming || drag) { event.preventDefault(); return; }
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (text.startsWith(clipboardPrefix)) {
        event.preventDefault();
        try {
          if (text !== copiedImage) throw new Error("コピーした画像をこの図で利用できません");
          const e = JSON.parse(text.slice(clipboardPrefix.length)) as DiagramElement;
          if (e.kind !== "image" || e.background !== false || !e.src || !sources.get(e.src)) throw new Error("コピーした画像をこの図で利用できません");
          const id = Math.max(0, ...model.value.elements.map((e) => e.id)) + 1;
          change({ ...model.value, elements: [...model.value.elements, { ...e, id, x: e.x + 20, y: e.y + 20 }] }); selected = id; render();
        } catch (error) { message.textContent = String(error); }
        return;
      }
      const image = [...(event.clipboardData?.items ?? [])].find((item) => item.type.toLowerCase().startsWith("image/"))?.getAsFile();
      if (!image) return;
      event.preventDefault();
      const extension = Object.entries(IMAGE_MIME_TYPES).find(([, type]) => type === image.type)?.[0] ?? "png";
      void addImage(image, image.type, extension);
    });

    function applyCrop(e: DiagramElement, crop?: DiagramBounds) {
      const old = e.crop ?? { x: 0, y: 0, width: 1, height: 1 }, next = crop ?? { x: 0, y: 0, width: 1, height: 1 };
      const fullWidth = Math.abs(e.width) / old.width, fullHeight = Math.abs(e.height) / old.height;
      updateSelected({ crop, x: Math.min(e.x, e.x + e.width) + (next.x - old.x) * fullWidth,
        y: Math.min(e.y, e.y + e.height) + (next.y - old.y) * fullHeight,
        width: next.width * fullWidth, height: next.height * fullHeight });
    }
    const cropButton = button("トリム", () => {
      const e = model.value.elements.find((e) => e.id === selected);
      if (!e || e.kind !== "image" || e.background !== false || !sources.get(e.src!)) return;
      cropping = true;
      setPending(true);
      let crop = { ...(e.crop ?? { x: 0, y: 0, width: 1, height: 1 }) };
      let cropDrag: { x: number; y: number; crop: DiagramBounds; handle: string } | null = null;
      const finishCrop = () => {
        window.removeEventListener("pointermove", moveCrop); window.removeEventListener("pointerup", upCrop); window.removeEventListener("pointercancel", cancelCropDrag); window.removeEventListener("blur", cancelCropDrag);
        document.body.classList.remove("diagram-dragging");
        closeCrop(); cropping = false; setPending(false); canvas.focus({ preventScroll: true });
      };
      const { box: cropBox, close: closeCrop } = openModal({ onCancel: () => { finishCrop(); } }, "diagram-crop");
      cropBox.innerHTML = '<div class="pf-title">画像部品をトリム</div><p>枠の角をドラッグして残す範囲を指定</p><svg class="diagram-crop-canvas" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" preserveAspectRatio="none" role="img" aria-label="トリム範囲"></svg><div class="diagram-properties"></div><div class="diagram-message" role="status"></div><div class="pf-btns"></div>';
      const area = cropBox.querySelector<SVGSVGElement>("svg")!;
      const old = e.crop ?? { x: 0, y: 0, width: 1, height: 1 };
      const fullWidth = Math.abs(e.width) / old.width, fullHeight = Math.abs(e.height) / old.height;
      const scale = Math.min(640 / fullWidth, 360 / fullHeight);
      area.setAttribute("width", String(fullWidth * scale)); area.setAttribute("height", String(fullHeight * scale));
      const fields = new Map<keyof DiagramBounds, HTMLInputElement>();
      for (const [key, label] of [["x", "左"], ["y", "上"], ["width", "幅"], ["height", "高さ"]] as const) {
        const wrapper = document.createElement("label"); wrapper.textContent = label + " %";
        const field = document.createElement("input"); field.type = "number"; field.min = "0"; field.max = "100"; field.step = "any"; field.setAttribute("aria-label", `トリムの${label} %`);
        wrapper.append(field); cropBox.querySelector(".diagram-properties")!.append(wrapper); fields.set(key, field);
        field.addEventListener("change", () => { crop[key] = Number(field.value) / 100; drawCrop(); });
      }
      function drawCrop() {
        area.innerHTML = diagramElementSvg({ ...e!, crop: undefined, x: 0, y: 0, width: 1, height: 1 }, sources.get(e!.src!)!) +
          `<rect x="${crop.x}" y="${crop.y}" width="${crop.width}" height="${crop.height}" fill="#0078d4" fill-opacity="0.12" stroke="#0078d4" stroke-width="0.004" pointer-events="none"/>` +
          [["nw", crop.x, crop.y], ["ne", crop.x + crop.width, crop.y], ["sw", crop.x, crop.y + crop.height], ["se", crop.x + crop.width, crop.y + crop.height]].map(([handle, x, y]) => `<rect data-crop-handle="${handle}" x="${Number(x) - .012}" y="${Number(y) - .012}" width=".024" height=".024" fill="#ffffff" stroke="#0078d4" stroke-width=".004"/>`).join("");
        for (const [key, field] of fields) field.value = String(crop[key] * 100);
      }
      function moveCrop(event: PointerEvent) {
        if (!cropDrag) return;
        const rect = area.getBoundingClientRect(), initial = cropDrag.crop;
        const dx = (event.clientX - cropDrag.x) / rect.width, dy = (event.clientY - cropDrag.y) / rect.height;
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
        let left = initial.x, top = initial.y, right = left + initial.width, bottom = top + initial.height;
        if (cropDrag.handle.includes("w")) left = Math.max(0, Math.min(right - .001, left + dx)); else right = Math.min(1, Math.max(left + .001, right + dx));
        if (cropDrag.handle.includes("n")) top = Math.max(0, Math.min(bottom - .001, top + dy)); else bottom = Math.min(1, Math.max(top + .001, bottom + dy));
        crop = { x: left, y: top, width: right - left, height: bottom - top }; drawCrop();
      }
      function upCrop(event: PointerEvent) { moveCrop(event); cropDrag = null; document.body.classList.remove("diagram-dragging"); }
      function cancelCropDrag() { if (cropDrag) { crop = cropDrag.crop; cropDrag = null; document.body.classList.remove("diagram-dragging"); drawCrop(); } }
      area.addEventListener("pointerdown", (event) => {
        const handle = (event.target as Element).getAttribute("data-crop-handle");
        if (!handle || event.button !== 0) return;
        event.preventDefault(); cropDrag = { x: event.clientX, y: event.clientY, crop: { ...crop }, handle };
        document.body.classList.add("diagram-dragging");
      });
      window.addEventListener("pointermove", moveCrop); window.addEventListener("pointerup", upCrop); window.addEventListener("pointercancel", cancelCropDrag); window.addEventListener("blur", cancelCropDrag);
      for (const [label, action] of [["トリムをキャンセル", finishCrop], ["トリムを適用", () => {
        try {
          for (const [key, field] of fields) {
            if (!field.value || !field.checkValidity()) throw new Error("トリム範囲を確認してください");
            crop[key] = Number(field.value) / 100;
          }
          applyCrop(e!, crop); render(); finishCrop();
        } catch (error) { cropBox.querySelector(".diagram-message")!.textContent = String(error); }
      }]] as const) {
        const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.title = label; b.setAttribute("aria-label", label); b.addEventListener("click", action); cropBox.querySelector(".pf-btns")!.append(b);
      }
      drawCrop(); fields.get("x")!.focus();
    });
    const resetCrop = button("トリム解除", () => {
      const e = model.value.elements.find((e) => e.id === selected);
      if (e?.crop) { try { applyCrop(e); render(); } catch (error) { message.textContent = String(error); } }
    });

    const textEditor = document.createElement("textarea"); textEditor.className = "diagram-text-editor";
    textEditor.setAttribute("aria-label", "説明文"); textEditor.placeholder = "説明文（改行できます）"; textEditor.hidden = true;
    frame.append(textEditor);
    function endText() { editing = null; composing = false; textEditor.hidden = true; render(); canvas.focus({ preventScroll: true }); }
    function commitText() {
      if (!editing) return true;
      if (composing) return false;
      try {
        if (textEditor.value !== (editing.text ?? "")) {
          updateSelected({ ...editableCallout(editing), text: textEditor.value, wrapText: true });
        }
        message.textContent = ""; endText(); return true;
      } catch (error) { message.textContent = String(error); textEditor.focus({ preventScroll: true }); return false; }
    }
    textEditor.addEventListener("compositionstart", () => { composing = true; });
    textEditor.addEventListener("compositionend", () => { composing = false; });
    textEditor.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing || composing || event.keyCode === 229) return;
      if (event.key === "Enter" && event.ctrlKey) { event.preventDefault(); commitText(); }
    });
    box.addEventListener("pointerdown", (event) => {
      if (!editing || textEditor.contains(event.target as Node)) return;
      if ((event.target as Element).closest(".diagram-cancel, .diagram-heading button")) return;
      if (!commitText()) { event.preventDefault(); event.stopPropagation(); }
    }, true);
    box.addEventListener("click", (event) => {
      if (!editing || textEditor.contains(event.target as Node)) return;
      if ((event.target as Element).closest(".diagram-cancel, .diagram-heading button, .pf-ok")) return;
      commitText();
    });
    canvas.addEventListener("dblclick", (event) => {
      const node = (event.target as Element).closest("[data-element]");
      const element = model.value.elements.find((e) => e.id === Number(node?.getAttribute("data-element")));
      if (pending || confirming || drag || !commitText()) return;
      if (element && ["text", "callout"].includes(element.kind)) {
        selected = element.id; editing = element; textEditor.value = element.text ?? "";
        render(); textEditor.focus({ preventScroll: true });
      }
    });

    const point = (event: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      return { x: (event.clientX - rect.left) * model.value.width / (rect.width || model.value.width),
        y: (event.clientY - rect.top) * model.value.height / (rect.height || model.value.height) };
    };
    viewport.addEventListener("pointerdown", (event) => {
      if ((event.target as Element).closest("[data-canvas-resize], .diagram-text-editor")) return;
      if (event.button !== 0 || pending || confirming || !commitText()) return;
      event.preventDefault(); canvas.focus({ preventScroll: true });
      const p = point(event), target = event.target as Element;
      const handle = target.getAttribute("data-handle");
      const id = Number(target.closest("[data-element]")?.getAttribute("data-element") ?? -1);
      const element = model.value.elements.find((e) => e.id === id) ?? null;
      const initial = model.value;
      const rect = canvas.getBoundingClientRect();
      const start = { clientX: event.clientX, clientY: event.clientY,
        scaleX: rect.width / initial.width || Number(zoom.value) / 100, scaleY: rect.height / initial.height || Number(zoom.value) / 100, initial, view: view() };
      if (handle && selected !== null) drag = { ...start, element: model.value.elements.find((e) => e.id === selected) ?? null, mode: handle, id: selected };
      else if (tool === "select") {
        selected = element?.id ?? null;
        if (element) drag = { ...start, element, mode: "move", id: element.id };
      } else {
        const id = Math.max(0, ...initial.elements.map((e) => e.id)) + 1;
        const element: DiagramElement = { id, kind: tool, x: p.x, y: p.y, width: 0, height: 0,
          stroke: stroke.value, strokeWidth: Number(strokeWidth.value), fill: transparent.checked ? "none" : fill.value,
          textColor: textColor.value, fontSize: Number(fontSize.value), ...["text", "callout"].includes(tool) ? { text: "説明" } : {} };
        if (creationColors) Object.assign(element, creationColors);
        drag = { ...start, element, mode: "create", id }; selected = id;
      }
      if (drag) document.body.classList.add("diagram-dragging");
      render();
    });
    const move = (event: PointerEvent) => {
      if (!drag) return;
      pointer = event;
      if (scrollTimer === null) scrollTimer = window.setInterval(scrollDrag, 16);
      try {
      const dx = (event.clientX - drag.clientX + viewport.scrollLeft - drag.view.scrollLeft - workLeft + drag.view.left) / drag.scaleX;
      const dy = (event.clientY - drag.clientY + viewport.scrollTop - drag.view.scrollTop - workTop + drag.view.top) / drag.scaleY;
      if (drag.mode.startsWith("canvas-")) {
        const d = drag.initial, edge = drag.mode.slice(7);
        model.value = fitDiagramCanvas({ ...d,
          width: edge.includes("e") ? Math.max(1, d.width + dx) : d.width,
          height: edge.includes("s") ? Math.max(1, d.height + dy) : d.height }, contentBounds(d));
        render(); return true;
      }
      if (!drag.element) return;
      const e = { ...(drag.mode !== "create" && (dx || dy || drag.mode !== "move") ? editableCallout(drag.element) : drag.element) };
      if (drag.mode === "create") { e.width = dx; e.height = dy; }
      else if (drag.mode === "tail" && e.tail) { e.tail = { x: e.tail.x + dx, y: e.tail.y + dy }; }
      else if (drag.mode === "move") {
        e.x += dx; e.y += dy;
        if (e.tail) e.tail = { x: e.tail.x + dx, y: e.tail.y + dy };
      }
      else {
        let left = Math.min(e.x, e.x + e.width), right = Math.max(e.x, e.x + e.width);
        let top = Math.min(e.y, e.y + e.height), bottom = Math.max(e.y, e.y + e.height);
        if (drag.mode.includes("w")) left += dx; else right += dx;
        if (drag.mode.includes("n")) top += dy; else bottom += dy;
        e.x = e.width < 0 ? right : left; e.width = (e.width < 0 ? -1 : 1) * (right - left);
        e.y = e.height < 0 ? bottom : top; e.height = (e.height < 0 ? -1 : 1) * (bottom - top);
      }
      const fitted = fitText(e);
      const next = { ...drag.initial, elements: drag.mode === "create" ? [...drag.initial.elements, fitted] : drag.initial.elements.map((item) => item.id === e.id ? fitted : item) };
      model.value = next;
      render();
      return true;
      } catch (error) { message.textContent = String(error); return false; }
    };
    const up = (event: PointerEvent) => {
      if (!drag) return;
      const moved = move(event);
      stopScroll();
      if (moved === false) { cancelDrag(); return; }
      let changed = model.value;
      if (drag.mode === "create") {
        changed = { ...changed, elements: changed.elements.map((e) => e.id === drag!.id && Math.abs(e.width) < 2 && Math.abs(e.height) < 2 ? { ...e, width: 160, height: 90 } : e) };
        changed = { ...changed, elements: changed.elements.map((e) => e.id === drag!.id ? editableCallout(e) : e) };
        tool = "select";
      }
      const before = drag.view;
      model.value = drag.initial; drag = null; document.body.classList.remove("diagram-dragging");
      try { change(changed, before); message.textContent = ""; }
      catch (error) { restoreView(before); message.textContent = String(error); }
      render();
    };
    function scrollDrag() {
      if (!drag || !pointer) { stopScroll(); return; }
      const rect = viewport.getBoundingClientRect(), w = viewport.clientWidth || rect.width, h = viewport.clientHeight || rect.height;
      if (!w || !h) return;
      const dx = pointer.clientX < rect.left + 32 ? -16 : pointer.clientX > rect.left + w - 32 ? 16 : 0;
      const dy = pointer.clientY < rect.top + 32 ? -16 : pointer.clientY > rect.top + h - 32 ? 16 : 0;
      if (!dx && !dy) return;
      let left = viewport.scrollLeft, top = viewport.scrollTop;
      const maxWidth = 10000 * drag.scaleX + 320, maxHeight = 10000 * drag.scaleY + 320;
      if (dx < 0 && left < 16 && parseFloat(workspace.style.width) + 128 <= maxWidth) { workLeft += 128; left += 128; }
      if (dy < 0 && top < 16 && parseFloat(workspace.style.height) + 128 <= maxHeight) { workTop += 128; top += 128; }
      if (dx > 0 && left + w + 16 >= parseFloat(workspace.style.width) && parseFloat(workspace.style.width) + 128 <= maxWidth) workRight += 128;
      if (dy > 0 && top + h + 16 >= parseFloat(workspace.style.height) && parseFloat(workspace.style.height) + 128 <= maxHeight) workBottom += 128;
      scrollTo = { left: Math.max(0, Math.min(left + dx, workLeft + model.value.width * drag.scaleX + workRight - w)),
        top: Math.max(0, Math.min(top + dy, workTop + model.value.height * drag.scaleY + workBottom - h)) };
      render(); move(pointer);
    }
    const cancelDrag = () => { stopScroll(); document.body.classList.remove("diagram-dragging"); if (drag) { model.value = drag.initial; restoreView(drag.view); drag = null; render(); } };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", cancelDrag); window.addEventListener("blur", cancelDrag);
    const key = (event: KeyboardEvent) => {
      if (pending || confirming || !box.contains(document.activeElement)) return;
      const editing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement;
      if (editing) return;
      if (drag) {
        if (event.ctrlKey && ["z", "y"].includes(event.key.toLowerCase()) || event.key === "Delete") { event.preventDefault(); event.stopPropagation(); }
        return;
      }
      if (event.ctrlKey && ["z", "y"].includes(event.key.toLowerCase())) {
        event.preventDefault(); event.stopPropagation();
        history(event.key.toLowerCase() === "y" || event.shiftKey);
      } else if (event.key === "Delete" && selected !== null) { event.preventDefault(); model.remove(selected); selected = null; render(); }
    };
    box.addEventListener("keydown", key);

    function fit() {
      const viewport = box.querySelector<HTMLElement>(".diagram-viewport")!;
      const availableWidth = viewport.clientWidth || Math.min(window.innerWidth * .8, 1000) || 800;
      const availableHeight = viewport.clientHeight || Math.min(window.innerHeight * .5, 600) || 600;
      zoom.value = String(Math.max(5, Math.min(100, Math.floor(Math.min((availableWidth - 36) / model.value.width, (availableHeight - 36) / model.value.height) * 100))));
    }
    function render() {
      const d = model.value;
      canvas.setAttribute("viewBox", `0 0 ${d.width} ${d.height}`);
      canvas.style.width = `${d.width * Number(zoom.value) / 100}px`; canvas.style.height = `${d.height * Number(zoom.value) / 100}px`;
      frame.style.width = canvas.style.width; frame.style.height = canvas.style.height;
      frame.style.left = `${workLeft}px`; frame.style.top = `${workTop}px`;
      workspace.style.width = `${workLeft + d.width * Number(zoom.value) / 100 + workRight}px`;
      workspace.style.height = `${workTop + d.height * Number(zoom.value) / 100 + workBottom}px`;
      width.value = String(d.width); height.value = String(d.height);
      canvas.querySelector(".diagram-selection")?.remove();
      const ids = new Set(d.elements.map((e) => e.id));
      for (const [id, rendered] of renderedElements) {
        if (!ids.has(id)) { rendered.node.remove(); renderedElements.delete(id); }
      }
      d.elements.forEach((e, index) => {
        const svg = diagramElementSvg(e, e.src ? sources.get(e.src) ?? "" : "");
        let rendered = renderedElements.get(e.id);
        if (!rendered) {
          const node = document.createElementNS("http://www.w3.org/2000/svg", "g");
          node.dataset.element = String(e.id); rendered = { node, svg: "" }; renderedElements.set(e.id, rendered);
        }
        // Keep unchanged click targets alive so native double-clicks still reach the text.
        if (rendered.svg !== svg) { rendered.node.innerHTML = svg; rendered.svg = svg; }
        rendered.node.setAttribute("pointer-events", e.kind === "image" ? "all" : "bounding-box");
        rendered.node.querySelector("text")?.removeAttribute("visibility");
        if (canvas.children[index] !== rendered.node) canvas.insertBefore(rendered.node, canvas.children[index] ?? null);
      });
      const selectedElement = d.elements.find((e) => e.id === selected);
      const e = selectedElement ? editableCallout(selectedElement) : undefined;
      if (e) {
        const x = Math.min(e.x, e.x + e.width), y = Math.min(e.y, e.y + e.height), w = Math.abs(e.width), h = Math.abs(e.height);
        canvas.insertAdjacentHTML("beforeend", `<g class="diagram-selection"><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#0078d4" stroke-dasharray="4 3" pointer-events="none"/>` +
          [["nw", x, y], ["ne", x + w, y], ["sw", x, y + h], ["se", x + w, y + h]].map(([corner, cx, cy]) => `<rect data-handle="${corner}" x="${Number(cx) - 4}" y="${Number(cy) - 4}" width="8" height="8" fill="#ffffff" stroke="#0078d4"/>`).join("") +
          (e.tail ? `<circle data-handle="tail" cx="${e.tail.x}" cy="${e.tail.y}" r="6" fill="#ffffff" stroke="#0078d4"/>` : "") + "</g>");
        if (e.kind !== "image") {
          stroke.value = e.stroke ?? "#ff0000"; strokeWidth.value = String(e.strokeWidth ?? 2);
          transparent.checked = !e.fill || e.fill === "none"; if (e.fill && e.fill !== "none") fill.value = e.fill;
          textColor.value = e.textColor ?? "#000000"; fontSize.value = String(e.fontSize ?? 20);
        }
      }
      textEditor.hidden = !editing;
      if (editing) {
        const body = editableCallout(editing), scale = Number(zoom.value) / 100, font = body.fontSize ?? 20;
        Object.assign(textEditor.style, { left: `${(Math.min(body.x, body.x + body.width) + 8) * scale}px`,
          top: `${(Math.min(body.y, body.y + body.height) + 4) * scale}px`,
          width: `${Math.max(1, Math.abs(body.width) - 16) * scale}px`,
          height: `${Math.max(font * 1.3, Math.abs(body.height) - 8) * scale}px`,
          fontSize: `${font * scale}px`, color: editing.textColor ?? "#000000" });
        canvas.querySelector(`[data-element="${editing.id}"] text`)?.setAttribute("visibility", "hidden");
      }
      undo.disabled = !model.canUndo; redo.disabled = !model.canRedo;
      replaceBackground.disabled = !d.elements.some((e) => e.kind === "image" && e.background !== false);
      cropButton.disabled = !e || e.kind !== "image" || e.background !== false || !e.width || !e.height || !sources.get(e.src!);
      resetCrop.disabled = !e?.crop;
      for (const [kind, button] of tools) button.setAttribute("aria-pressed", String(kind === tool));
      for (const b of palette.querySelectorAll<HTMLButtonElement>("button")) b.setAttribute("aria-pressed", String(b.dataset.palette === paletteName));
      if (scrollTo) { viewport.scrollLeft = scrollTo.left; viewport.scrollTop = scrollTo.top; scrollTo = null; }
      if (!drag) views.set(model.value, view());
    }
    function finish() {
      if (closed) return; closed = true;
      stopScroll(); document.body.classList.remove("diagram-dragging");
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cancelDrag); window.removeEventListener("blur", cancelDrag); close(); resolve();
    }
    function setPending(value: boolean) {
      pending = value;
      if (closed) return;
      for (const control of box.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement>("input,button,textarea")) control.disabled = value;
      if (!value) render();
    }
    async function cancel() {
      if (pending || confirming || closed || cropping) return;
      cancelDrag();
      if (JSON.stringify(model.value) !== original || editing && textEditor.value !== (editing.text ?? "")) {
        confirming = true;
        const discard = await confirmMessage("図の編集", "変更を破棄しますか？", "破棄", "編集に戻る");
        confirming = false;
        if (!discard) return;
      }
      finish();
    }
    ok.addEventListener("click", async () => {
      if (pending || confirming || drag || cropping) return;
      if (!commitText()) return;
      if (JSON.stringify(model.value) === original || model.value.elements.length === 0 && options.initial.elements.length === 0) { finish(); return; }
      setPending(true); message.textContent = "保存中…";
      try { await options.save(fitDiagramCanvas(model.value, contentBounds(model.value), true), backgrounds); finish(); }
      catch (error) { message.textContent = `保存できませんでした: ${String(error)}`; }
      finally { setPending(false); }
    });
    box.querySelector(".diagram-cancel")!.addEventListener("click", () => { void cancel(); });
    box.querySelector(".diagram-close")!.addEventListener("click", () => { void cancel(); });
    if (options.missing?.length) message.textContent = "背景画像が見つからないか、読み込めません。背景画像を選び直してください。";
    fit(); scrollTo = { left: 142, top: 142 }; render(); canvas.focus({ preventScroll: true });
  });
}

export async function imageDimensions(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => reject(new Error("画像を表示できません"));
    image.src = src;
  });
}
