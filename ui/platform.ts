// Tauri ネイティブ環境APIへの単一窓口。
// バックエンド IPC コマンド (ui/api.ts) とは分離し、クリップボード・ダイアログ・ウィンドウ・パス等の
// プラットフォーム機能への直接依存をここへ集約する。
export { convertFileSrc } from "@tauri-apps/api/core";
export { listen } from "@tauri-apps/api/event";
export { desktopDir, documentDir, join as joinPath, tempDir } from "@tauri-apps/api/path";
export { getCurrentWebview } from "@tauri-apps/api/webview";
export { getCurrentWindow, type Window as PlatformWindow } from "@tauri-apps/api/window";
export { readText as readClipboardText, writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
export { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
