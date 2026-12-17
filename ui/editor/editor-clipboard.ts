import { readText as readClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import { getSetting } from "../settings/settings";

export class RectangularClipboard {
  private value: { text: string; rows: string[] } | null = null;

  clear() {
    this.value = null;
  }

  set(text: string) {
    this.value = { text, rows: text.split("\n") };
  }

  rowsFor(text: string): string[] | null {
    if (this.value?.text !== text) return null;
    return [...this.value.rows];
  }
}

export interface EditorClipboardHost {
  isReadOnly: () => boolean;
  getGeneration: () => number;
  hasImagePasteHandler: () => boolean;
  savePastedImage: (bytes: number[], mimeType: string) => Promise<string>;
  insertText: (text: string) => Promise<void>;
  pasteBlock: (rows: string[]) => Promise<void>;
  maybeAutoOpenMarkdownPreview: () => Promise<void>;
  dispatch: (message: string, operation: () => void | Promise<unknown>) => void;
}

export function normalizeClipboardText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export async function readClipboardImage(): Promise<{ bytes: number[]; mimeType: string } | null> {
  if (!navigator.clipboard?.read) return null;
  try {
    for (const item of await navigator.clipboard.read()) {
      const mimeType = item.types.find((type) => type.toLowerCase().startsWith("image/"));
      if (!mimeType) continue;
      const blob = await item.getType(mimeType);
      return { bytes: Array.from(new Uint8Array(await blob.arrayBuffer())), mimeType };
    }
  } catch {
    // 画像の読込権限が無い環境では、通常の文字貼り付けへフォールバックする。
  }
  return null;
}

export async function insertPastedImage(
  host: EditorClipboardHost,
  bytes: number[],
  mimeType: string,
  generation = host.getGeneration(),
): Promise<void> {
  if (!host.hasImagePasteHandler() || host.isReadOnly() || generation !== host.getGeneration()) return;
  let widthAttribute = "";
  if (getSetting("pastedImageWidthEnabled")) {
    const maximumWidth = getSetting("pastedImageWidth");
    try {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: mimeType }));
      try {
        if (image.width > 0) widthAttribute = ` width="${Math.min(maximumWidth, image.width)}"`;
      } finally {
        image.close();
      }
    } catch {
      // 寸法を取得できない画像は、拡大を避けるため幅を指定せず貼り付ける。
    }
  }
  if (generation !== host.getGeneration() || host.isReadOnly()) return;
  const src = await host.savePastedImage(bytes, mimeType);
  if (generation !== host.getGeneration() || host.isReadOnly()) return;
  await host.insertText(`<img src="${src}" alt="貼り付け画像"${widthAttribute}>\n`);
  if (generation !== host.getGeneration()) return;
  await host.maybeAutoOpenMarkdownPreview();
}

export async function pasteFromClipboard(
  host: EditorClipboardHost,
  rectangularClipboard: RectangularClipboard,
): Promise<void> {
  if (host.isReadOnly()) return;
  let text = "";
  let textReadFailed = false;
  let textReadError: unknown;
  try {
    text = normalizeClipboardText(await readClipboardText());
  } catch (error) {
    textReadFailed = true;
    textReadError = error;
  }

  const rows = rectangularClipboard.rowsFor(text);
  if (text && !rows) {
    await host.insertText(text);
    return;
  }

  if (!text) {
    const image = await readClipboardImage();
    if (image && host.hasImagePasteHandler()) {
      await insertPastedImage(host, image.bytes, image.mimeType);
      return;
    }
    if (textReadFailed) throw textReadError;
  }
  if (rows) await host.pasteBlock(rows);
}

export function handlePasteEvent(
  event: ClipboardEvent,
  host: EditorClipboardHost,
  rectangularClipboard: RectangularClipboard,
): void {
  if (host.isReadOnly()) return;
  const text = normalizeClipboardText(event.clipboardData?.getData("text/plain") ?? "");
  const rows = rectangularClipboard.rowsFor(text);
  if (!text) {
    const item = [...(event.clipboardData?.items ?? [])]
      .find((candidate) => candidate.type.toLowerCase().startsWith("image/"));
    const file = item?.getAsFile();
    if (file) {
      event.preventDefault();
      host.dispatch("クリップボードから画像を貼り付けできませんでした", async () => {
        const generation = host.getGeneration();
        const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
        if (generation !== host.getGeneration() || host.isReadOnly()) return;
        await insertPastedImage(host, bytes, file.type, generation);
      });
      return;
    }
  }
  if (!rows) return;
  event.preventDefault();
  host.dispatch(
    "矩形を貼り付けできませんでした",
    () => host.pasteBlock(rows),
  );
}
