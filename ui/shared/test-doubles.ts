// jsdom に無いレイアウト系APIを埋める。寸法は常に0 (描画結果ではなく制御フローを検証する)。
export function installDomStubs() {
  if (!("ResizeObserver" in globalThis)) {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  const zeroRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
    toJSON: () => ({}),
  }) as DOMRect;
  if (typeof Range !== "undefined" && !Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = zeroRect;
    Range.prototype.getClientRects = (() => Object.assign([], { item: () => null })) as never;
  }
  if (typeof HTMLCanvasElement !== "undefined") {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: (type: string) => type === "2d"
        ? {
            font: "",
            measureText: (text: string) => ({ width: text.length * 8 }),
          }
        : null,
    });
  }
}

// マイクロタスク/rAF に積まれた描画と IPC チェーンを待つ。
export async function settle(times = 4) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  if (typeof requestAnimationFrame === "function") {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
