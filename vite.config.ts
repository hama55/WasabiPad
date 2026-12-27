import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { DEV_PORT } from "./ui/app-config";

function katexWoff2Only(): Plugin {
  return {
    name: "katex-woff2-only",
    enforce: "pre",
    load(id) {
      const normalized = id.split("?", 1)[0].replaceAll("\\", "/");
      if (!normalized.endsWith("/node_modules/katex/dist/katex.min.css")) return null;
      const css = readFileSync(normalized, "utf8");
      const stripped = css.replace(
        /,\s*url\(["']?fonts\/[^)"']+\.(?:woff|ttf)["']?\)\s*format\(["'](?:woff|truetype)["']\)/g,
        "",
      );
      if (/url\([^)]*\.(?:woff|ttf)\b/i.test(stripped)) {
        throw new Error("KaTeX CSS still references .woff or .ttf fonts");
      }
      return stripped;
    },
  };
}

export default defineConfig({
  plugins: [katexWoff2Only()],
  clearScreen: false,
  server: {
    port: DEV_PORT,
    strictPort: true,
  },
  build: {
    target: "esnext",
    rollupOptions: {
      input: {
        main: "index.html",
        viewer: "viewer.html",
      },
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/chart.js")) {
            return "vendor-chart";
          }
          if (id.includes("node_modules/katex")) {
            return "vendor-katex";
          }
          if (
            id.includes("node_modules/remark")
            || id.includes("node_modules/rehype")
            || id.includes("node_modules/unified")
            || id.includes("node_modules/micromark")
            || id.includes("node_modules/mdast")
            || id.includes("node_modules/hast")
          ) {
            return "vendor-markdown";
          }
        },
      },
    },
  },
});
