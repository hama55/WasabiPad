import type * as api from "../api";
import type { Pos } from "../api";
import { readDiagramSvg, validateStandaloneSvg, writeDiagramSvg, type Diagram } from "../shared/diagram";
import { imageDataUrl } from "../shared/diagram-assets";
import { imageDimensions, openDiagramEditor, type DiagramBackground } from "./diagram-dialog";
import type { DiagramAssetSession } from "./diagram-editor-session";
import {
  diagramImageTag,
  diagramInsertion,
  diagramTargetAt,
  offsetToDiagramPos,
  replaceDiagramTarget,
} from "./diagram-target";
import { charToU16 } from "./editor-math";
import { imageMimeType } from "../shared/image-formats";
import { basename } from "../shared/path";
import { getSetting } from "../settings/settings";

export type { DiagramAssetSession } from "./diagram-editor-session";

export interface EditorDiagramHost {
  prepareDiagram: () => Promise<DiagramAssetSession | null>;
  getVersion: () => { generation: number; revision: number };
  isDocumentValid: (generation: number, revision: number) => boolean;
  isGenerationCurrent: (generation: number) => boolean;
  getCaret: () => Pos;
  readFullText: () => Promise<string>;
  applyDiagramEdit: (result: api.EditResult, fromLine: number, edit: api.EditManyItem) => void;
  renderAfterEdit: () => Promise<void>;
  maybeAutoOpenMarkdownPreview: () => Promise<void>;
  reportActionError: (message: string, error: unknown) => Promise<void>;
}

export async function runEditorDiagramEdit(pos: Pos, host: EditorDiagramHost): Promise<void> {
  const session = await host.prepareDiagram();
  if (!session || !session.isCurrent()) return;
  const { generation, revision } = host.getVersion();
  const text = await host.readFullText();
  const check = () => {
    if (!host.isDocumentValid(generation, revision) || !session.isCurrent()) {
      throw new Error("元の文書が変更されました。図の編集内容は保持しています。");
    }
  };
  check();
  const lines = text.split("\n");
  const clickedOffset = lines.slice(0, pos.line).reduce((sum, line) => sum + line.length + 1, 0)
    + charToU16(lines[pos.line] ?? "", pos.col);
  const target = diagramTargetAt(text, clickedOffset);
  let initial: Diagram = { width: 800, height: 600, elements: [] };
  const sources = new Map<string, string>();
  const initialBackgrounds = new Map<string, DiagramBackground>();
  const missing: string[] = [];
  if (target) {
    const bytes = await session.readImage(target.src);
    check();
    const mimeType = imageMimeType(target.src);
    const svg = mimeType === "image/svg+xml" ? new TextDecoder().decode(bytes) : null;
    const diagram = svg !== null ? readDiagramSvg(svg) : null;
    if (diagram) {
      initial = diagram;
      for (const element of diagram.elements) {
        if (element.kind !== "image" || !element.src || sources.has(element.src)) continue;
        try {
          const background = await session.readImage(element.src, target.src);
          const backgroundMime = imageMimeType(element.src);
          if (backgroundMime === "image/svg+xml") validateStandaloneSvg(new TextDecoder().decode(background));
          const dataUrl = imageDataUrl(background, backgroundMime);
          sources.set(element.src, dataUrl);
          if (!target.src.replace(/\\/g, "/").startsWith(`${session.assetPrefix}/`)) {
            initialBackgrounds.set(element.src, { bytes: background, mimeType: backgroundMime, dataUrl });
          }
        } catch {
          sources.set(element.src, "");
          missing.push(element.src);
        }
      }
    } else {
      if (svg !== null) validateStandaloneSvg(svg);
      const dataUrl = imageDataUrl(bytes, mimeType);
      const size = await imageDimensions(dataUrl);
      const src = basename(target.src);
      initial = {
        width: Math.min(10000, size.width),
        height: Math.min(10000, size.height),
        elements: [{ id: 1, kind: "image", src, x: 0, y: 0, width: size.width, height: size.height }],
      };
      sources.set(src, dataUrl);
      if (!target.src.replace(/\\/g, "/").startsWith(`${session.assetPrefix}/`)) {
        initialBackgrounds.set(src, { bytes, mimeType, dataUrl });
      }
    }
  }
  check();
  await openDiagramEditor({
    initial,
    sources,
    initialBackgrounds,
    missing,
    save: async (diagram, backgrounds) => {
      check();
      let committed = false;
      try {
        const elements = [];
        const imported = new Map<string, string>();
        for (const element of diagram.elements) {
          const background = element.src ? backgrounds.get(element.src) : null;
          if (element.kind === "image" && element.src && background) {
            let src = imported.get(element.src);
            if (!src) {
              src = basename(await session.saveImage(background.bytes, background.mimeType, true));
              imported.set(element.src, src);
              check();
            }
            elements.push({ ...element, src });
          } else {
            elements.push(element);
          }
        }
        const svg = writeDiagramSvg({ ...diagram, elements });
        const src = await session.saveImage(new TextEncoder().encode(svg).buffer, "image/svg+xml", false);
        check();
        const width = getSetting("pastedImageWidthEnabled")
          ? Math.min(getSetting("pastedImageWidth"), diagram.width)
          : undefined;
        const edit = target
          ? { start: target.start, end: target.end, text: replaceDiagramTarget(target, src) }
          : diagramInsertion(text, clickedOffset, `${diagramImageTag(src, width)}\n`);
        const start = offsetToDiagramPos(text, edit.start);
        const end = offsetToDiagramPos(text, edit.end);
        const result = await session.applyEdit(
          start,
          end,
          host.getCaret(),
          edit.text,
          text.slice(edit.start, edit.end),
          lines[start.line] ?? "",
        );
        committed = true;
        if (!host.isGenerationCurrent(generation) || !session.isCurrent()) return;
        host.applyDiagramEdit(result, start.line, { start, end, text: edit.text });
        try {
          await host.renderAfterEdit();
          if (!host.isGenerationCurrent(generation)) return;
          await host.maybeAutoOpenMarkdownPreview();
        } catch (error) {
          await host.reportActionError("図は反映しましたが、プレビューを更新できませんでした", error);
        }
      } finally {
        try {
          await session.finish();
        } catch (error) {
          if (!committed) throw error;
          await host.reportActionError("図は反映しましたが、不要画像を整理できませんでした", error);
        }
      }
    },
  });
}
