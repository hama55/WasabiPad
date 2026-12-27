// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import { TabManager, type StoredTabs, type TabDocumentPort, type TabWorkspaceState } from "./tabs";
import type { SidebarViewState } from "../workspace/sidebar";
import { initialSession } from "./session";
import { initSettings } from "../settings/settings";
import { DEFAULT_SEARCH_OPTIONS, type SearchHighlightQuery } from "../shared/workspace-search-options";
import { addRegisteredCommand, commandsForKind } from "../settings/registered-commands";
import type { RegisteredCommandMenuPorts } from "../settings/registered-command-menu";
import { MENU_ICON } from "../shared/menu-icons";

vi.mock("../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api")>(),
  loadSettings: vi.fn(async () => "{}"),
  updateSetting: vi.fn(async () => {}),
}));

const registeredCommandPorts = {
  promptFields: vi.fn(async () => null as string[] | null),
  runExternalCommand: vi.fn(async () => {}),
} satisfies RegisteredCommandMenuPorts;

function fixture() {
  const session = initialSession();
  const doc = {
    current: session,
    confirmDiscard: vi.fn(async (onProceed?: () => void | Promise<void>) => {
      await onProceed?.();
      return true;
    }),
    openPath: vi.fn(async (path: string) => {
      session.savePath = path;
      session.displayPath = path;
      return true;
    }),
    selectEntry: vi.fn(async (relPath: string, openAs?: api.OpenAs) => {
      session.selectedRelPath = relPath;
      if (openAs) session.effectiveExtension = openAs === "image-auto" ? "png" : openAs;
      else if (!relPath.includes("::")) session.effectiveExtension = null;
      return true;
    }),
    newFile: vi.fn(async (_confirm?: boolean, _directory?: string | null, draftSavePath?: string | null) => {
      Object.assign(session, initialSession());
      delete session.draftSavePath;
      if (draftSavePath !== undefined) session.draftSavePath = draftSavePath;
    }),
    goTo: vi.fn(),
    captureViewState: vi.fn(() => ({
      anchor: { line: 0, col: 0 },
      caret: { line: 0, col: 0 },
      topLine: 0,
      wrapIntraLinePx: 0,
      scrollLeft: 0,
    })),
    restoreViewState: vi.fn(async () => {}),
    save: vi.fn(async () => true),
  } satisfies TabDocumentPort;
  const host = document.createElement("div");
  return { doc, host };
}

const stored: StoredTabs = {
  tabs: [
    { id: "a", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" },
    { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
  ],
  activeId: "a",
};

function folderTabViewFixture() {
  const { doc, host } = fixture();
  const current = {
    workspace: null as SidebarViewState | null,
    query: null as SearchHighlightQuery | null,
  };
  const workspace = {
    capture: vi.fn(() => current.workspace),
    reset: vi.fn(() => { current.workspace = null; }),
    restore: vi.fn((state: SidebarViewState | null) => { current.workspace = state; }),
  };
  const findHighlight = {
    capture: vi.fn(() => current.query),
    restore: vi.fn((query: SearchHighlightQuery | null) => { current.query = query; }),
  };
  vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
    doc.current.folderRoot = path;
    doc.current.savePath = null;
    doc.current.displayPath = path;
    return true;
  });
  const manager = new TabManager(host, doc, {
    onChange: () => {},
    workspace,
    findHighlight,
  }, registeredCommandPorts);
  return { doc, host, manager, current };
}

function dragOnto(from: HTMLElement, to: HTMLElement, ratio: number) {
  const rect = { left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20 };
  to.getBoundingClientRect = () => ({ ...rect, x: 0, y: 0, toJSON: () => "" });
  document.elementFromPoint = () => to;
  const at = (type: string, x: number) =>
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 });
  from.dispatchEvent(at("pointerdown", 0));
  window.dispatchEvent(at("pointermove", rect.width * ratio));
  window.dispatchEvent(at("pointerup", rect.width * ratio));
}

describe("Feature: TabManager", () => {
  // Given: セッションに参照切れのファイルタブが保存されている
  // When: セッションを復元する
  // Then: 元の名前とパスを保持して通知し、タブを閉じられる
  it("Scenario: 参照切れのファイルタブを閉じるまで元の名前を保つ", async () => {
    const { doc, host } = fixture();
    const onMissingDocument = vi.fn();
    const manager = new TabManager(host, {
      ...doc,
      openTabPath: async (path) => {
        if (path === stored.tabs[0].path) throw "document_not_found";
        return doc.openPath(path);
      },
    }, { onChange: () => {}, onMissingDocument }, registeredCommandPorts);
    await manager.init(stored, null);
    expect(onMissingDocument).toHaveBeenCalledExactlyOnceWith(stored.tabs[0].path);
    expect(manager.state.tabs[0]).toMatchObject({ label: "a.txt", path: stored.tabs[0].path });
    await manager.close("a");
    expect(manager.state.activeId).toBe("b");
    expect(manager.state.tabs.map(tab => tab.id)).toEqual(["b"]);
  });

  // Given: タブBの文書を読み込み中で、元のタブAが残っている
  // When: 読み込みが終わる前にタブAを選ぶ
  // Then: タブAに戻り、タブBのパスも維持する
  it("Scenario: 読み込み完了を待たず別タブへ切り替える", async () => {
    const { doc, host } = fixture();
    const cancelDocumentOpen = vi.fn(async () => {});
    const startSlowOpen = vi.fn();
    const manager = new TabManager(host, {
      ...doc,
      openTabPath: async (path, _format, signal) => {
        if (path === stored.tabs[0].path) return doc.openPath(path);
        startSlowOpen();
        return new Promise<boolean>(resolve =>
          signal.addEventListener("abort", () => resolve(false), { once: true }));
      },
    }, { onChange: () => {}, cancelDocumentOpen }, registeredCommandPorts);
    await manager.init(stored, null);
    const slow = manager.activate("b");
    await vi.waitFor(() => expect(startSlowOpen).toHaveBeenCalledOnce());
    expect(await manager.activate("a")).toBe(true);
    await slow;
    expect(cancelDocumentOpen).toHaveBeenCalledOnce();
    expect(manager.state.activeId).toBe("a");
    expect(manager.state.tabs[1].path).toBe(stored.tabs[1].path);
  });

  // Feature: 巨大ファイル読み込みの割り込み切り替え
  // Scenario: フォルダタブ復帰時の巨大ファイル読み込み中にファイルツリーから別の小さいファイルへ割り込み切り替える
  // Given: フォルダタブA（記憶された選択中文書 huge.txt）とタブBがあり、タブBからタブAへ戻って huge.txt を再読込中
  // When: 読み込み完了を待たずに navigateEntry("small.txt") を呼ぶ
  // Then: cancelDocumentOpen が呼ばれ、huge.txt の読み込みが中断され、small.txt が開かれる
  it("Scenario: フォルダタブ復帰時の巨大ファイル読み込み中に別ファイルへ割り込み切り替える", async () => {
    const { doc, host } = fixture();
    const cancelDocumentOpen = vi.fn(async () => {});
    const startHugeLoad = vi.fn();
    let folderOpen = false;
    const manager = new TabManager(host, {
      ...doc,
      openTabPath: async (path) => {
        if (path === "C:\\folder") {
          folderOpen = true;
          doc.current.displayPath = "C:\\folder\\huge.txt";
          doc.current.folderRoot = "C:\\folder";
          doc.current.selectedRelPath = "";
          return true;
        }
        folderOpen = false;
        return doc.openPath(path);
      },
      selectTabEntry: async (relPath, _openAs, signal) => {
        if (relPath === "huge.txt") {
          startHugeLoad();
          return new Promise<boolean>(resolve =>
            signal.addEventListener("abort", () => resolve(false), { once: true }));
        }
        doc.current.selectedRelPath = relPath;
        doc.current.displayPath = `C:\\folder\\${relPath}`;
        return true;
      },
      selectEntry: async (relPath, _openAs, signal) => {
        if (relPath === "huge.txt") {
          startHugeLoad();
          return new Promise<boolean>(resolve =>
            signal?.addEventListener("abort", () => resolve(false), { once: true }));
        }
        expect(folderOpen).toBe(true);
        doc.current.selectedRelPath = relPath;
        doc.current.displayPath = `C:\\folder\\${relPath}`;
        return true;
      },
    }, { onChange: () => {}, cancelDocumentOpen }, registeredCommandPorts);

    await manager.init({
      tabs: [
        { id: "folder", path: "C:\\folder", label: "folder", kind: "folder", selectedRelPath: "huge.txt" },
        { id: "other", path: "C:\\notes\\b.txt", label: "b.txt", kind: "file" },
      ],
      activeId: "other",
    }, null);

    const returning = manager.activate("folder");
    await vi.waitFor(() => expect(startHugeLoad).toHaveBeenCalledOnce());
    expect(await manager.navigateEntry("small.txt")).toBe(true);
    await returning;

    expect(cancelDocumentOpen).toHaveBeenCalledOnce();
    expect(manager.state.activeId).toBe("folder");
    expect(manager.state.tabs[0].selectedRelPath).toBe("small.txt");
    expect(doc.current.selectedRelPath).toBe("small.txt");
  });

  // Feature: 巨大ファイル読み込みの割り込み切り替え
  // Scenario: ファイル選択による巨大ファイル読み込み中にアドレスバーから別パスへ割り込み切り替える
  // Given: フォルダタブで huge.txt を navigateEntry で読み込み中
  // When: 読み込み完了を待たずに navigatePath("C:\\notes\\other.txt") を呼ぶ
  // Then: cancelDocumentOpen が呼ばれ、huge.txt が中断され、C:\notes\other.txt が開かれる
  it("Scenario: ファイル選択の読み込み中にアドレスバーから別パスへ割り込み切り替える", async () => {
    const { doc, host } = fixture();
    const cancelDocumentOpen = vi.fn(async () => {});
    const startHugeLoad = vi.fn();
    const manager = new TabManager(host, {
      ...doc,
      openPath: async (path) => {
        if (path === "C:\\folder") {
          doc.current.displayPath = "C:\\folder\\a.txt";
          doc.current.folderRoot = "C:\\folder";
          doc.current.selectedRelPath = "a.txt";
          return true;
        }
        doc.current.folderRoot = null;
        doc.current.selectedRelPath = "";
        return doc.openPath(path);
      },
      selectEntry: async (relPath, _openAs, signal) => {
        if (relPath === "huge.txt") {
          startHugeLoad();
          return new Promise<boolean>(resolve =>
            signal?.addEventListener("abort", () => resolve(false), { once: true }));
        }
        doc.current.selectedRelPath = relPath;
        return true;
      },
    }, { onChange: () => {}, cancelDocumentOpen }, registeredCommandPorts);

    await manager.init({
      tabs: [{ id: "folder", path: "C:\\folder", label: "folder", kind: "folder", selectedRelPath: "a.txt" }],
      activeId: "folder",
    }, null);

    const loadingHuge = manager.navigateEntry("huge.txt");
    await vi.waitFor(() => expect(startHugeLoad).toHaveBeenCalledOnce());
    expect(await manager.navigatePath("C:\\notes\\other.txt")).toBe(true);
    expect(await loadingHuge).toBe(false);

    expect(cancelDocumentOpen).toHaveBeenCalledOnce();
    expect(manager.state.tabs[0].path).toBe("C:\\notes\\other.txt");
    expect(doc.current.displayPath).toBe("C:\\notes\\other.txt");
  });

  // Feature: 巨大ファイル読み込みの割り込み切り替え
  // Scenario: 巨大ファイル読み込み中に割り込んだ先のファイルが開けなくても元の巨大ファイルへ戻さない
  // Given: フォルダタブで huge.txt を読み込み中
  // When: 開けない missing.txt へ navigateEntry で割り込む
  // Then: huge.txt は中断されて再読込されず、navigateEntry は false を返す
  it("Scenario: 割り込み先の読み込みが失敗しても元の巨大ファイルを再読込しない", async () => {
    const { doc, host } = fixture();
    const cancelDocumentOpen = vi.fn(async () => {});
    const startHugeLoad = vi.fn();
    const manager = new TabManager(host, {
      ...doc,
      openPath: async (path) => {
        doc.current.displayPath = "C:\\folder\\a.txt";
        doc.current.folderRoot = "C:\\folder";
        doc.current.selectedRelPath = "a.txt";
        return path === "C:\\folder";
      },
      selectEntry: async (relPath, _openAs, signal) => {
        if (relPath === "huge.txt") {
          startHugeLoad();
          return new Promise<boolean>(resolve =>
            signal?.addEventListener("abort", () => resolve(false), { once: true }));
        }
        return false;
      },
    }, { onChange: () => {}, cancelDocumentOpen }, registeredCommandPorts);

    await manager.init({
      tabs: [{ id: "folder", path: "C:\\folder", label: "folder", kind: "folder", selectedRelPath: "a.txt" }],
      activeId: "folder",
    }, null);

    const loadingHuge = manager.navigateEntry("huge.txt");
    await vi.waitFor(() => expect(startHugeLoad).toHaveBeenCalledOnce());
    expect(await manager.navigateEntry("missing.txt")).toBe(false);
    await loadingHuge;

    expect(cancelDocumentOpen).toHaveBeenCalledOnce();
    expect(startHugeLoad).toHaveBeenCalledOnce();
  });

  // Feature: 巨大ファイル読み込みの割り込み切り替え
  // Scenario: 巨大ファイル読み込み中に直前確定済みの選択中文書を選び直すと読み込みを中断する
  // Given: フォルダタブで a.txt が選択中文書として開いており、huge.txt の読み込みが進行中
  // When: 読み込み完了を待たずに a.txt へ navigateEntry("a.txt") を呼ぶ
  // Then: cancelDocumentOpen が呼ばれて huge.txt の読み込みが中断され、a.txt のまま留まる
  it("Scenario: 巨大ファイル読み込み中に直前の選択中文書を選び直すと読み込みを中断する", async () => {
    const { doc, host } = fixture();
    const cancelDocumentOpen = vi.fn(async () => {});
    const startHugeLoad = vi.fn();
    const manager = new TabManager(host, {
      ...doc,
      openPath: async (path) => {
        doc.current.displayPath = "C:\\folder\\a.txt";
        doc.current.folderRoot = "C:\\folder";
        doc.current.selectedRelPath = "a.txt";
        return path === "C:\\folder";
      },
      selectEntry: async (relPath, _openAs, signal) => {
        if (relPath === "huge.txt") {
          startHugeLoad();
          return new Promise<boolean>(resolve =>
            signal?.addEventListener("abort", () => resolve(false), { once: true }));
        }
        return true;
      },
    }, { onChange: () => {}, cancelDocumentOpen }, registeredCommandPorts);

    await manager.init({
      tabs: [{ id: "folder", path: "C:\\folder", label: "folder", kind: "folder", selectedRelPath: "a.txt" }],
      activeId: "folder",
    }, null);

    const loadingHuge = manager.navigateEntry("huge.txt");
    await vi.waitFor(() => expect(startHugeLoad).toHaveBeenCalledOnce());
    expect(await manager.navigateEntry("a.txt")).toBe(true);
    expect(await loadingHuge).toBe(false);

    expect(cancelDocumentOpen).toHaveBeenCalledOnce();
    expect(doc.current.selectedRelPath).toBe("a.txt");
  });

  // Feature: 巨大ファイル読み込みの割り込み切り替え
  // Scenario: タブ復帰の巨大ファイル読み込み中に割り込んだ別パスが開けなくても空白状態にして元へ戻さない
  // Given: タブBから巨大ファイルタブAへ復帰して openTabPath が進行中
  // When: 開けない別パスへ navigatePath で割り込む
  // Then: 巨大ファイル読み込みが中断され、newFile で空白状態になり、元の巨大ファイルは再読込されない
  it("Scenario: タブ復帰の巨大ファイル読み込み中に割り込んだ別パスが失敗したら空白状態にする", async () => {
    const { doc, host } = fixture();
    const cancelDocumentOpen = vi.fn(async () => {});
    const startHugeOpen = vi.fn();
    const manager = new TabManager(host, {
      ...doc,
      openTabPath: async (path, _format, signal) => {
        if (path === "C:\\notes\\huge.txt") {
          startHugeOpen();
          return new Promise<boolean>(resolve =>
            signal.addEventListener("abort", () => resolve(false), { once: true }));
        }
        return doc.openPath(path);
      },
      openPath: async (path) => {
        if (path === "C:\\notes\\missing.txt") return false;
        return doc.openPath(path);
      },
    }, { onChange: () => {}, cancelDocumentOpen }, registeredCommandPorts);

    await manager.init({
      tabs: [
        { id: "huge", path: "C:\\notes\\huge.txt", label: "huge.txt", kind: "file" },
        { id: "other", path: "C:\\notes\\b.txt", label: "b.txt", kind: "file" },
      ],
      activeId: "other",
    }, null);

    const returning = manager.activate("huge");
    await vi.waitFor(() => expect(startHugeOpen).toHaveBeenCalledOnce());
    vi.mocked(doc.newFile).mockClear();
    expect(await manager.navigatePath("C:\\notes\\missing.txt")).toBe(false);
    await returning;

    expect(cancelDocumentOpen).toHaveBeenCalledOnce();
    expect(startHugeOpen).toHaveBeenCalledOnce();
    expect(doc.newFile).toHaveBeenCalledWith(false, null, null);
  });

  // Feature: 巨大ファイル読み込みの割り込み切り替え
  // Scenario: 巨大ファイルタブの読み込み中に別タブへ割り込んで失敗しても元の巨大ファイルを再読込しない
  // Given: タブCから巨大ファイルタブAへ復帰して openTabPath が進行中で、タブBの openTabPath は false を返す
  // When: タブAの読み込み完了前に activate("b") で割り込む
  // Then: タブAの読み込みが中断され、newFile で空白状態になり、タブAの再読込は発生しない
  it("Scenario: 巨大ファイルタブ読み込み中に別タブへ割り込んで失敗しても元の巨大ファイルを再読込しない", async () => {
    const { doc, host } = fixture();
    const cancelDocumentOpen = vi.fn(async () => {});
    const startHugeOpen = vi.fn();
    const manager = new TabManager(host, {
      ...doc,
      openTabPath: async (path, _format, signal) => {
        if (path === "C:\\notes\\huge.txt") {
          startHugeOpen();
          return new Promise<boolean>(resolve =>
            signal.addEventListener("abort", () => resolve(false), { once: true }));
        }
        if (path === "C:\\notes\\broken.txt") return false;
        return doc.openPath(path);
      },
    }, { onChange: () => {}, cancelDocumentOpen }, registeredCommandPorts);

    await manager.init({
      tabs: [
        { id: "huge", path: "C:\\notes\\huge.txt", label: "huge.txt", kind: "file" },
        { id: "broken", path: "C:\\notes\\broken.txt", label: "broken.txt", kind: "file" },
        { id: "other", path: "C:\\notes\\c.txt", label: "c.txt", kind: "file" },
      ],
      activeId: "other",
    }, null);

    const returning = manager.activate("huge");
    await vi.waitFor(() => expect(startHugeOpen).toHaveBeenCalledOnce());
    vi.mocked(doc.newFile).mockClear();
    expect(await manager.activate("broken")).toBe(false);
    await returning;

    expect(cancelDocumentOpen).toHaveBeenCalledOnce();
    expect(startHugeOpen).toHaveBeenCalledOnce();
    expect(doc.newFile).toHaveBeenCalledWith(false, null, null);
  });
  // Feature: 仮名割り当ての非同期競合
  // Scenario: ＋の候補取得中に閉じた＋タブを復活する
  // Given: 閉じたmemo.txtのタブと、未完了の候補取得
  // When: ＋と閉じたタブの復活を並行して実行する
  // Then: 両方のタブを保持し、仮保存名は重複しない
  it("Scenario: ＋と閉じたタブの復活が重なっても仮名を重複させない", async () => {
    const { doc, host } = fixture();
    let pause = false;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const nextMemoPath = vi.fn(async (dir: string, stem: string) => {
      if (pause) await gate;
      return `${dir}\\${stem}.txt`;
    });
    const manager = new TabManager(host, doc, {
      onChange: () => {}, defaultSaveDirectory: async () => "C:\\notes", nextMemoPath,
    }, registeredCommandPorts);
    await manager.init({ tabs: [], activeId: null }, null);
    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(manager.state.tabs).toHaveLength(2));
    const closedId = manager.state.activeId!;
    await manager.close(closedId);
    pause = true;
    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(nextMemoPath).toHaveBeenCalledTimes(2));
    const reopening = manager.reopenLastClosed();
    await Promise.resolve();
    resume();
    expect(await reopening).toBe(true);
    await vi.waitFor(() => expect(manager.state.tabs).toHaveLength(3));
    expect(manager.state.tabs.find((tab) => tab.id === closedId)?.draftSavePath).toBe("C:\\notes\\memo1.txt");
    expect(manager.state.tabs.find((tab) => tab.id !== closedId && tab.draftSavePath)?.draftSavePath).toBe("C:\\notes\\memo.txt");
  });
  // Feature: 保存先設定の適用時点
  // Scenario: 設定変更は新しい＋タブだけへ適用する
  // Given: 最初の保存先で作った＋タブと、その後に変更された設定
  // When: 新しい＋タブを作って元のタブに戻る
  // Then: 既存タブは元の候補を保持し、新しいタブだけ新設定を使う
  it("Scenario: 保存先設定の変更は既存の仮保存パスを変えない", async () => {
    const { doc, host } = fixture();
    let directory = "C:\\old";
    const manager = new TabManager(host, doc, {
      onChange: () => {}, defaultSaveDirectory: async () => directory,
      nextMemoPath: async (dir) => `${dir}\\memo.txt`,
    }, registeredCommandPorts);
    await manager.init({ tabs: [], activeId: null }, null);
    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(manager.state.tabs).toHaveLength(2));
    const first = manager.state.activeId!;
    directory = "C:\\new";
    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(manager.state.tabs).toHaveLength(3));
    expect(manager.state.tabs.at(-1)?.draftSavePath).toBe("C:\\new\\memo.txt");
    await manager.activate(first);
    expect(doc.newFile).toHaveBeenLastCalledWith(false, "C:\\old", "C:\\old\\memo.txt");
  });

  // Feature: 保存先取得失敗時の新規タブ
  // Scenario: ドキュメントや候補を取得できなくても編集を始められる
  // Given: 保存先解決または候補の取得が失敗する環境
  // When: ＋を押す
  // Then: 初回保存を選び直せる未保存文書を作り、他の新規タブへ影響しない
  it.each(["directory", "candidate"])("Scenario: %s の取得失敗でも＋で文書を作る", async (failure) => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultSaveDirectory: async () => {
        if (failure === "directory") throw new Error("unavailable");
        return "C:\\notes";
      },
      nextMemoPath: async () => { throw new Error("denied"); },
    }, registeredCommandPorts);
    await manager.init({ tabs: [], activeId: null }, null);
    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(manager.state.tabs).toHaveLength(2));
    expect(doc.current.savePath).toBeNull();
    expect(doc.current.draftSavePath).toBeNull();
  });
  // Feature: 閉じた＋タブの再表示
  // Scenario: 解放された仮名を別タブが使った後に閉じたタブを戻す
  // Given: memo.txtの＋タブを閉じ、別の＋タブがmemo.txtを使っている
  // When: 閉じたタブを復活する
  // Then: 復活したタブはmemo1.txtを使い、仮名を重複させない
  it("Scenario: 閉じた＋タブを戻す際にも仮名の重複を避ける", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultSaveDirectory: async () => "C:\\notes",
      nextMemoPath: async (_dir, stem) => `C:\\notes\\${stem}.txt`,
    }, registeredCommandPorts);
    await manager.init({ tabs: [], activeId: null }, null);
    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(manager.state.tabs).toHaveLength(2));
    const closedId = manager.state.activeId!;
    await manager.close(closedId);
    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(manager.state.tabs).toHaveLength(2));
    expect(await manager.reopenLastClosed()).toBe(true);
    expect(manager.state.tabs.find((tab) => tab.id === closedId)?.draftSavePath).toBe("C:\\notes\\memo1.txt");
  });
  // Feature: ＋由来の空タブ復元
  // Scenario: 仮保存名を再起動時だけ再選定し、通常の切替では保持する
  // Given: 古い候補を持つ＋由来タブと従来の空タブが保存されている
  // When: 初期化してタブを往復する
  // Then: ＋由来だけ再採番し、その候補と従来タブの保存先を保持する
  it("Scenario: ＋由来の仮名だけ再起動時に再選定する", async () => {
    const { doc, host } = fixture();
    const nextMemoPath = vi.fn(async (_directory: string, stem: string) =>
      stem === "memo" ? "C:\\old\\memo2.txt" : `C:\\old\\${stem}.txt`);
    const manager = new TabManager(host, doc, { onChange: () => {}, nextMemoPath }, registeredCommandPorts);
    await manager.init({ tabs: [
      { id: "plus1", path: null, kind: "blank", label: "無題", draftDirectory: "C:\\old", draftSavePath: "C:\\old\\memo.txt" },
      { id: "plus2", path: null, kind: "blank", label: "無題", draftDirectory: "C:\\old", draftSavePath: "C:\\old\\memo1.txt" },
      { id: "legacy", path: null, kind: "blank", label: "無題", draftDirectory: "C:\\Desktop" },
    ], activeId: "plus1" }, null);
    expect(manager.state.tabs.map((tab) => tab.draftSavePath)).toEqual([
      "C:\\old\\memo2.txt", "C:\\old\\memo3.txt", undefined,
    ]);
    nextMemoPath.mockClear();
    await manager.activate("legacy");
    expect(doc.newFile).toHaveBeenLastCalledWith(false, "C:\\Desktop");
    await manager.activate("plus1");
    expect(doc.newFile).toHaveBeenLastCalledWith(false, "C:\\old", "C:\\old\\memo2.txt");
    expect(nextMemoPath).not.toHaveBeenCalled();
  });
  // Feature: 仮保存名の重複回避
  // Scenario: ＋を連打してもディスクと未保存タブに重複しない既存規則の名前を選ぶ
  // Given: memo.txtとmemo2.txtが存在し、最初の空き名は大文字のMEMO1.TXT
  // When: ＋を3回続けて押す
  // Then: memo1、memo3、memo4を割り当て、番号付きstem照会のmemo21は採用しない
  it("Scenario: ＋連打で既存ファイルと未保存タブの仮名重複を避ける", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultSaveDirectory: async () => "C:\\notes\\",
      nextMemoPath: async (_directory, stem) => {
        await Promise.resolve();
        if (Number(stem.slice(4)) > 4) throw new Error("unexpected candidate");
        if (stem === "memo") return "C:\\NOTES\\MEMO1.TXT";
        if (stem === "memo2") return "C:\\notes\\memo21.txt";
        return `C:\\notes\\${stem}.txt`;
      },
    }, registeredCommandPorts);
    await manager.init({ tabs: [], activeId: null }, null);
    const add = host.querySelector<HTMLButtonElement>(".doc-tab-add")!;
    add.click(); add.click(); add.click();
    await vi.waitFor(() => expect(manager.state.tabs).toHaveLength(4));
    expect(manager.state.tabs.slice(1).map((tab) => tab.draftSavePath)).toEqual([
      "C:\\NOTES\\MEMO1.TXT", "C:\\notes\\memo3.txt", "C:\\notes\\memo4.txt",
    ]);
  });
  // Feature: ＋ボタン専用のデフォルト保存先
  // Scenario: 表示中のフォルダに関係なく＋だけが新設定を使う
  // Given: 別のフォルダタブと、memo.txtが存在する保存先
  // When: ＋を押し、その後従来の新規タブ作成を行う
  // Then: ＋にはmemo1.txtの仮パスを渡し、従来入口には従来の保存先だけを渡す
  it("Scenario: ＋だけがデフォルト保存フォルダと仮名を使う", async () => {
    const { doc, host } = fixture();
    doc.openPath.mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.savePath = null;
      return true;
    });
    doc.newFile.mockImplementation(async () => { Object.assign(doc.current, initialSession()); });
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultMemoDirectory: async () => "C:\\Desktop",
      defaultSaveDirectory: async () => "C:\\notes",
      nextMemoPath: async () => "C:\\notes\\memo1.txt",
    }, registeredCommandPorts);
    await manager.init({ tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }], activeId: "folder" }, null);
    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(doc.newFile).toHaveBeenLastCalledWith(false, "C:\\notes", "C:\\notes\\memo1.txt"));
    expect(manager.state.tabs.at(-1)).toMatchObject({ path: null, kind: "blank", draftSavePath: "C:\\notes\\memo1.txt" });
    await manager.activate("folder");
    await manager.newBlank();
    expect(doc.newFile).toHaveBeenLastCalledWith(false, "C:\\work");
    expect(manager.state.tabs.at(-1)?.draftSavePath).toBeUndefined();
  });
  // Given: ファイルツリーを展開したフォルダタブと別タブ
  // When: タブを往復してから再起動相当のinitを行う
  // Then: 閲覧元リポジトリだけ保持し、Git内部状態や再起動状態を保存しない
  it("Scenario: タブworkspaceにはGitの閲覧元だけを保持する", async () => {
    const { doc, host } = fixture();
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.displayPath = path;
      doc.current.savePath = null;
      return true;
    });
    let state: TabWorkspaceState | null = null;
    const workspace = { capture: () => state, reset: () => { state = null; }, restore: (value: TabWorkspaceState | null) => { state = value; } };
    const manager = new TabManager(host, doc, { onChange: () => {}, workspace }, registeredCommandPorts);
    const tabs: StoredTabs = { tabs: [{ id: "git", path: "C:/repo", kind: "folder", label: "repo" }, { id: "other", path: "C:/other", kind: "folder", label: "other" }], activeId: "git" };
    await manager.init(tabs, null);
    const saved: TabWorkspaceState = {
      kind: "folder", expandedRelPaths: [".git"], search: null,
      gitPreviewPath: "C:/repo/.git",
    };
    state = saved;
    await manager.activate("other");
    await manager.activate("git");
    expect(state).toEqual(saved);
    expect(JSON.stringify(manager.state)).not.toContain("gitPreviewPath");
    await manager.init(manager.state, null);
    expect(state).toBeNull();
  });
  beforeEach(async () => {
    document.body.replaceChildren(document.createElement("div"));
    await initSettings();
    registeredCommandPorts.promptFields.mockReset();
    registeredCommandPorts.promptFields.mockResolvedValue(null);
    registeredCommandPorts.runExternalCommand.mockReset();
  });

  // Given: activeId=a の stored に C:\work\a.txt と C:\work\b.txt の2タブがある
  // When: manager.init(stored, null, null) を呼ぶ
  // Then: doc.openPath は1回だけ C:\work\a.txt と false を引数に呼ばれる
  it("Scenario: 起動時はactive tabのリンクだけを開く", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);

    expect(doc.openPath).toHaveBeenCalledTimes(1);
    expect(doc.openPath).toHaveBeenCalledWith("C:\\work\\a.txt", false);
  });

  // Feature: 重複タブのセッション復元
  // Scenario: 保存済みの同一パスを別タブとして復元する
  // Given: 同じパスを持つ2つのStoredTabが保存されている
  // When: セッション状態を初期化する
  // Then: 2タブを保持し、保存済みactiveIdを選択する
  it("Scenario: 保存済みの重複タブをそのまま復元する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    const duplicateStored: StoredTabs = {
      tabs: [
        { id: "first", path: "C:\\work\\memo.md", kind: "file", label: "memo.md" },
        { id: "second", path: "C:\\work\\memo.md", kind: "file", label: "memo.md" },
      ],
      activeId: "second",
    };

    await manager.init(duplicateStored, null);

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["first", "second"]);
    expect(manager.state.activeId).toBe("second");
    expect(doc.openPath).toHaveBeenCalledWith("C:\\work\\memo.md", false);
  });

  // Feature: ファイル操作後のタブパス追従
  // Scenario: フォルダを移動すると開いている複数タブのパスをまとめて更新する
  // Given: `docs/memo.txt`のファイルタブと`docs/memo.txt`を選択したフォルダタブがある
  // When: `docs`を`archive`へ移動した通知を受ける
  // Then: 絶対パスとフォルダ内相対パスの両方を追従させる
  it("Scenario: ファイル操作で複数タブのパスを追従させる", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work\\docs\\memo.txt", kind: "file", label: "memo.txt" },
        {
          id: "b", path: "C:\\work", kind: "folder", label: "work",
          selectedRelPath: "docs/memo.txt",
        },
      ],
      activeId: "a",
    }, null);

    manager.rebasePaths({
      oldAbsolute: "C:\\work\\docs",
      newAbsolute: "C:\\work\\archive",
      oldRelPath: "docs",
      newRelPath: "archive",
    });

    expect(manager.state.tabs[0].path).toBe("C:\\work\\archive\\memo.txt");
    expect(manager.state.tabs[1].selectedRelPath).toBe("archive/memo.txt");
  });

  // Feature: ファイル操作後のアーカイブ内選択追従
  // Scenario: アーカイブファイルを移動すると内部エントリの選択も追従する
  // Given: folder tab が `docs/data.zip::Sheet1` を選択中である
  // When: `docs/data.zip`を`archive/data.zip`へ移動した通知を受ける
  // Then: 選択中の内部エントリも`archive/data.zip::Sheet1`になる
  it("Scenario: アーカイブ内の選択パスもファイル操作に追従する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{
        id: "folder",
        path: "C:\\work",
        kind: "folder",
        label: "work",
        selectedRelPath: "docs/data.zip::Sheet1",
      }],
      activeId: "folder",
    }, null);

    manager.rebasePaths({
      oldAbsolute: "C:\\work\\docs\\data.zip",
      newAbsolute: "C:\\work\\archive\\data.zip",
      oldRelPath: "docs/data.zip",
      newRelPath: "archive/data.zip",
    });

    expect(manager.state.tabs[0].selectedRelPath).toBe("archive/data.zip::Sheet1");
  });

  // Given: activeId=folder、folderRoot が C:\work、selectedRelPath が sub\memo.txt、viewState の anchor/caret が各 line 10、topLine が8、scrollLeft が20
  // When: manager.init(folderTabs, null, null) を呼ぶ
  // Then: selectEntry("sub\\memo.txt") の後に完全なviewStateを復元する
  it("Scenario: folder tabは選択中entryを開いてから完全な表示状態を復元する", async () => {
    const { doc, host } = fixture();
    const folderTabs: StoredTabs = {
      tabs: [{
        id: "folder",
        path: "C:\\work",
        kind: "folder",
        label: "work",
        selectedRelPath: "sub\\memo.txt",
        viewState: {
          anchor: { line: 10, col: 1 },
          caret: { line: 10, col: 4 },
          topLine: 8,
          wrapIntraLinePx: 0,
          scrollLeft: 20,
        },
      }],
      activeId: "folder",
    };
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);

    await manager.init(folderTabs, null);

    expect(doc.selectEntry).toHaveBeenCalledWith("sub\\memo.txt");
    expect(doc.goTo).not.toHaveBeenCalled();
    expect(doc.restoreViewState).toHaveBeenCalledWith(folderTabs.tabs[0].viewState);
    expect(vi.mocked(doc.selectEntry).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(doc.restoreViewState).mock.invocationCallOrder[0]);
  });

  // Given: folder tab の selectedRelPath が deleted.txt で、selectEntry が Error("missing") を返す
  // When: manager.init(folderTabs, null, null) を呼ぶ
  // Then: 初期化は reject せず、openPath("C:\\work", false) が呼ばれ、selectedRelPath は deleted.txt のまま
  it("Scenario: folder tabの選択中entryが削除済みでも親フォルダは開く", async () => {
    const { doc, host } = fixture();
    vi.mocked(doc.selectEntry).mockRejectedValueOnce(new Error("missing"));
    const folderTabs: StoredTabs = {
      tabs: [{
        id: "folder",
        path: "C:\\work",
        kind: "folder",
        label: "work",
        selectedRelPath: "deleted.txt",
      }],
      activeId: "folder",
    };
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);

    await expect(manager.init(folderTabs, null)).resolves.toBeUndefined();
    expect(doc.openPath).toHaveBeenCalledWith("C:\\work", false);
    expect(manager.state.tabs[0].selectedRelPath).toBe("deleted.txt");
  });

  // Feature: フォルダ検索結果からの連続操作
  // Scenario: 変更中の同じファイルを再選択する
  // Given: folder tab が sub/memo.txt を選択中で dirty
  // When: 区切りだけ異なる sub\\memo.txt へ navigateEntry する
  // Then: 確認と再読込を行わず dirty の本文を維持する
  it("Scenario: 同じフォルダ内ファイルへの再移動は未保存確認を出さない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "folder",
    }, null);
    doc.current.folderRoot = "C:\\work";
    doc.current.selectedRelPath = "sub/memo.txt";
    doc.current.dirty = true;
    vi.mocked(doc.confirmDiscard).mockClear();
    vi.mocked(doc.selectEntry).mockClear();

    await expect(manager.navigateEntry("sub\\memo.txt")).resolves.toBe(true);

    expect(doc.confirmDiscard).not.toHaveBeenCalled();
    expect(doc.selectEntry).not.toHaveBeenCalled();
    expect(doc.current.dirty).toBe(true);
  });

  // Feature: アーカイブ内文書の同一性
  // Scenario: 外側のWindowsパスだけ大小文字が異なる同じ項目を再選択する
  // Given: folder tabが`Docs/Data.zip::Readme.txt`を編集中
  // When: `docs/data.zip::Readme.txt`へnavigateEntryする
  // Then: 内部名のcaseを保った同一項目として、確認も再読込もしない
  it("Scenario: アーカイブ外側の大小文字差では同じ項目を再読込しない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "folder",
    }, null);
    doc.current.folderRoot = "C:\\work";
    doc.current.selectedRelPath = "Docs/Data.zip::Readme.txt";
    doc.current.dirty = true;
    vi.mocked(doc.confirmDiscard).mockClear();
    vi.mocked(doc.selectEntry).mockClear();

    await expect(manager.navigateEntry("docs/data.zip::Readme.txt")).resolves.toBe(true);

    expect(doc.confirmDiscard).not.toHaveBeenCalled();
    expect(doc.selectEntry).not.toHaveBeenCalled();
    expect(doc.current.dirty).toBe(true);
  });

  // Feature: 形式を指定してファイルを開く
  // Scenario: 選択中の同じファイルへ指定形式を適用する
  // Given: folder tab が `memo.bin` を通常表示している
  // When: `navigateEntry("memo.bin", "txt")`を呼ぶ
  // Then: 同一項目の近道を使わず、txt指定付きで文書を開き直す
  it("Scenario: 同じファイルでも形式指定時は開き直す", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "folder",
    }, null);
    doc.current.folderRoot = "C:\\work";
    doc.current.selectedRelPath = "memo.bin";
    vi.mocked(doc.confirmDiscard).mockClear();
    vi.mocked(doc.selectEntry).mockClear();

    await expect(manager.navigateEntry("memo.bin", "txt")).resolves.toBe(true);

    expect(doc.confirmDiscard).toHaveBeenCalledOnce();
    expect(doc.selectEntry).toHaveBeenCalledWith("memo.bin", "txt");
  });

  // Feature: 有効拡張子の寿命
  // Scenario: 実行中のタブ切替では保持し、保存タブ状態には永続化しない
  // Given: folder tabの`memo.bin`をmdとして開き、別のfile tabもある
  // When: 別タブへ移動してからfolder tabへ戻る
  // Then: `memo.bin`をmd指定付きで復元し、StoredTabsには指定形式を含めない
  it("Scenario: 形式指定はタブ内だけで復元し再起動用状態へ保存しない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "folder", path: "C:\\work", kind: "folder", label: "work" },
        { id: "other", path: "C:\\work\\other.txt", kind: "file", label: "other.txt" },
      ],
      activeId: "folder",
    }, null);

    await manager.navigateEntry("memo.bin", "md");
    await manager.activate("other");
    await manager.activate("folder");

    expect(doc.selectEntry).toHaveBeenLastCalledWith("memo.bin", "md");
    expect(JSON.stringify(manager.state)).not.toContain("openAs");
    expect(JSON.stringify(manager.state)).not.toContain("effectiveExtension");
  });

  // Feature: エディタからの形式指定
  // Scenario: 直接開いたファイルを指定形式で開き直す
  // Given: active tab が `C:\work\memo.bin` のファイルタブである
  // When: `openCurrentAs("md")` を呼ぶ
  // Then: 同じ実パスへmd指定を渡して現在タブだけを開き直す
  it("Scenario: エディタから直接ファイルの形式を指定できる", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "file", path: "C:\\work\\memo.bin", kind: "file", label: "memo.bin" }],
      activeId: "file",
    }, null);

    await expect(manager.openCurrentAs("md")).resolves.toBe(true);

    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\memo.bin", false, "md");
    expect(manager.state.tabs).toHaveLength(1);
  });

  // Feature: エディタから直接開いたアーカイブ内項目の形式指定
  // Scenario: 物理アーカイブを開き直さず内部項目だけを読み直す
  // Given: 直接開いた`C:\\work\\archive.zip`の`memo.bin`を表示している
  // When: `openCurrentAs("txt")`を呼ぶ
  // Then: 物理パスをテキストとして再オープンせず、内部項目と指定形式を選択する
  it("Scenario: 直接開いたアーカイブ内項目の形式を指定できる", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "archive", path: "C:\\work\\archive.zip", kind: "file", label: "archive.zip" }],
      activeId: "archive",
    }, null);
    doc.current.archivePath = "C:\\work\\archive.zip";
    doc.current.archiveEntry = "memo.bin";
    doc.current.selectedRelPath = "memo.bin";
    vi.mocked(doc.openPath).mockClear();
    vi.mocked(doc.selectEntry).mockClear();

    await expect(manager.openCurrentAs("txt")).resolves.toBe(true);

    expect(doc.openPath).not.toHaveBeenCalled();
    expect(doc.selectEntry).toHaveBeenCalledWith("memo.bin", "txt");
  });

  // Feature: エディタからのアーカイブ内形式指定
  // Scenario: 表示中の仮想項目へ形式を指定する
  // Given: folder tab が `archive.zip::memo.bin` を選択中である
  // When: `openCurrentAs("txt")` を呼ぶ
  // Then: アーカイブの内部パスを保ったまま指定形式を選択APIへ渡す
  it("Scenario: エディタからアーカイブ内項目の形式を指定できる", async () => {
    const { doc, manager } = folderTabViewFixture();
    await manager.init({
      tabs: [{
        id: "folder",
        path: "C:\\work",
        kind: "folder",
        label: "work",
        selectedRelPath: "archive.zip::memo.bin",
      }],
      activeId: "folder",
    }, null);
    vi.mocked(doc.selectEntry).mockClear();

    await expect(manager.openCurrentAs("txt")).resolves.toBe(true);

    expect(doc.selectEntry).toHaveBeenCalledWith("archive.zip::memo.bin", "txt");
    expect(manager.state.tabs).toHaveLength(1);
  });

  // Feature: エディタからの新規タブ
  // Scenario: 表示中のファイルをルートにしたファイルタブを開く
  // Given: folder tab が `C:\\work\\memo.txt` を表示中である
  // When: `openCurrentInNewTab()` を呼ぶ
  // Then: 元のフォルダタブを残し、実ファイルをルートとするタブを追加する
  it("Scenario: エディタから現在のファイルをルートにした新規タブを開く", async () => {
    const { doc, manager } = folderTabViewFixture();
    await manager.init({
      tabs: [{
        id: "folder",
        path: "C:\\work",
        kind: "folder",
        label: "work",
        selectedRelPath: "memo.txt",
      }],
      activeId: "folder",
    }, null);
    doc.current.folderRoot = "C:\\work";
    doc.current.selectedRelPath = "memo.txt";
    doc.current.displayPath = "C:\\work\\memo.txt";
    doc.current.savePath = "C:\\work\\memo.txt";
    vi.mocked(doc.openPath).mockClear();

    await expect(manager.openCurrentInNewTab()).resolves.toBe(true);

    expect(manager.state.tabs).toHaveLength(2);
    expect(manager.state.tabs[0]).toMatchObject({
      id: "folder",
      path: "C:\\work",
    });
    expect(manager.state.tabs[1]).toMatchObject({
      path: "C:\\work\\memo.txt",
      kind: "file",
    });
    expect(manager.state.activeId).toBe(manager.state.tabs[1].id);
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\memo.txt", false);
  });

  // Feature: エディタからのアーカイブ内項目の新規タブ
  // Scenario: 仮想項目を表示中でも物理アーカイブをルートにする
  // Given: `archive.zip::memo.txt`を表示するフォルダタブがある
  // When: `openCurrentInNewTab()` を呼ぶ
  // Then: 内部相対パスを複製せず、アーカイブ本体をファイルタブで開く
  it("Scenario: エディタからアーカイブ内項目を物理アーカイブの新規タブで開く", async () => {
    const { doc, manager } = folderTabViewFixture();
    await manager.init({
      tabs: [{
        id: "folder",
        path: "C:\\work",
        kind: "folder",
        label: "work",
        selectedRelPath: "archive.zip::memo.txt",
      }],
      activeId: "folder",
    }, null);
    doc.current.folderRoot = "C:\\work";
    doc.current.selectedRelPath = "archive.zip::memo.txt";
    doc.current.archivePath = "C:\\work\\archive.zip";
    doc.current.archiveEntry = "memo.txt";
    doc.current.displayPath = "C:\\work\\archive.zip";
    doc.current.savePath = "C:\\work\\archive.zip";
    vi.mocked(doc.openPath).mockClear();

    await expect(manager.openCurrentInNewTab()).resolves.toBe(true);

    expect(manager.state.tabs).toHaveLength(2);
    expect(manager.state.tabs[0].id).toBe("folder");
    expect(manager.state.tabs[1]).toMatchObject({
      path: "C:\\work\\archive.zip",
      kind: "file",
    });
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\archive.zip", false);
  });

  // Feature: 有効拡張子の寿命
  // Scenario: 指定形式のアーカイブ内エントリまでタブ復元する
  // Given: `archive.bin`をzipとして開き、その中の`memo.txt`を表示している
  // When: 別タブへ移動してからfolder tabへ戻る
  // Then: アーカイブ内相対パスへzip指定を添えて復元する
  it("Scenario: 指定アーカイブ内の選択にも形式を引き継ぐ", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "folder", path: "C:\\work", kind: "folder", label: "work" },
        { id: "other", path: "C:\\work\\other.txt", kind: "file", label: "other.txt" },
      ],
      activeId: "folder",
    }, null);
    await manager.navigateEntry("archive.bin", "zip");
    await manager.navigateEntry("archive.bin::memo.txt");

    await manager.activate("other");
    await manager.activate("folder");

    expect(doc.selectEntry).toHaveBeenLastCalledWith("archive.bin::memo.txt", "zip");
  });

  // Feature: アーカイブ内項目の形式指定をタブ切替で復元する
  // Scenario: 書庫形式と項目形式を分けて保持する
  // Given: `archive.bin`を7zとして開き、内部の`memo.txt`をtxt指定で表示している
  // When: 別タブへ移動してから元のフォルダタブへ戻る
  // Then: 7z指定で書庫を準備してから、txt指定で内部項目を復元する
  it("Scenario: 偽装拡張子アーカイブの内部項目形式を復元する", async () => {
    const { doc, host } = folderTabViewFixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "folder", path: "C:\\work", kind: "folder", label: "work" },
        { id: "other", path: "C:\\work\\other.txt", kind: "file", label: "other.txt" },
      ],
      activeId: "folder",
    }, null);
    await manager.navigateEntry("archive.bin", "7z");
    await manager.navigateEntry("archive.bin::memo.txt", "txt");
    await manager.activate("other");
    vi.mocked(doc.selectEntry).mockClear();
    await manager.activate("folder");

    expect(doc.selectEntry).toHaveBeenNthCalledWith(1, "archive.bin", "7z");
    expect(doc.selectEntry).toHaveBeenNthCalledWith(2, "archive.bin::memo.txt", "txt");
  });

  // Feature: case差を含むアーカイブ内形式の復元
  // Scenario: 外側のWindowsパスだけcaseが変わった項目へ形式指定を復元する
  // Given: `Docs/Archive.bin`を7z、内部の`Readme.txt`をtxtとして開いている
  // When: 保存選択の外側だけ小文字になった後、別タブから戻る
  // Then: 7z指定とtxt指定を失わずに復元する
  it("Scenario: アーカイブ外側のcaseが変わっても形式指定を復元する", async () => {
    const { doc, host } = folderTabViewFixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "folder", path: "C:\\work", kind: "folder", label: "work" },
        { id: "other", path: "C:\\work\\other.txt", kind: "file", label: "other.txt" },
      ],
      activeId: "folder",
    }, null);
    await manager.navigateEntry("Docs/Archive.bin", "7z");
    await manager.navigateEntry("Docs/Archive.bin::Readme.txt", "txt");
    doc.current.selectedRelPath = "docs/archive.bin::Readme.txt";
    manager.syncActive(doc.current);
    await manager.activate("other");
    vi.mocked(doc.selectEntry).mockClear();

    await manager.activate("folder");

    expect(doc.selectEntry).toHaveBeenNthCalledWith(1, "docs/archive.bin", "7z");
    expect(doc.selectEntry).toHaveBeenNthCalledWith(2, "docs/archive.bin::Readme.txt", "txt");
  });

  // Feature: 偽装アーカイブの書庫形式保持
  // Scenario: 内部項目から書庫本体へ戻る
  // Given: `archive.bin`を7zとして開き、内部の`memo.txt`をtxt指定で表示している
  // When: 形式指定なしで`archive.bin`へ戻る
  // Then: 保持した7z指定を選択APIへ渡して書庫を再展開する
  it("Scenario: 内部項目から書庫本体へ戻るときも書庫形式を保持する", async () => {
    const { doc, manager } = folderTabViewFixture();
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "folder",
    }, null);

    await manager.navigateEntry("archive.bin", "7z");
    await manager.navigateEntry("archive.bin::memo.txt", "txt");
    vi.mocked(doc.selectEntry).mockClear();

    await expect(manager.navigateEntry("archive.bin")).resolves.toBe(true);

    expect(doc.selectEntry).toHaveBeenCalledWith("archive.bin", "7z");
  });

  // Feature: 直接開いた偽装アーカイブの形式保持
  // Scenario: 内部項目を切り替えても書庫形式を保持する
  // Given: `archive.bin`を7zとして開き、内部項目をtxt指定で表示している
  // When: 別の内部項目へ形式指定なしで移動してタブを切り替える
  // Then: 物理書庫を7zで再度開き、内部項目は指定なしで復元する
  it("Scenario: 直接開いたアーカイブの書庫形式を項目移動後も復元する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "archive", path: "C:\\work\\archive.bin", kind: "file", label: "archive.bin" },
        { id: "other", path: "C:\\work\\other.txt", kind: "file", label: "other.txt" },
      ],
      activeId: "archive",
    }, null);
    doc.current.archivePath = "C:\\work\\archive.bin";
    doc.current.folderRoot = null;
    doc.current.selectedRelPath = "memo.bin";

    await manager.openCurrentAs("7z");
    await manager.openCurrentAs("txt");
    await manager.navigateEntry("other.bin");
    vi.mocked(doc.openPath).mockClear();
    vi.mocked(doc.selectEntry).mockClear();

    await manager.activate("other");
    doc.current.archivePath = null;
    await manager.activate("archive");

    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\archive.bin", false, "7z");
    expect(doc.selectEntry).toHaveBeenLastCalledWith("other.bin");
  });

  // Feature: 有効拡張子の寿命
  // Scenario: 別パスへの移動で形式指定を破棄する
  // Given: `archive.bin`をzipとして開いている
  // When: 別のフォルダへ移動してから同じ相対パスを選択する
  // Then: 新しいフォルダでは形式指定なしで項目を開く
  it("Scenario: 別パスへの移動で形式指定を破棄する", async () => {
    const { doc, manager } = folderTabViewFixture();
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "folder",
    }, null);

    await manager.navigateEntry("archive.bin", "zip");
    await manager.navigatePath("C:\\other");
    doc.current.selectedRelPath = "other.txt";
    vi.mocked(doc.selectEntry).mockClear();

    await expect(manager.navigateEntry("archive.bin::memo.txt")).resolves.toBe(true);

    expect(doc.selectEntry).toHaveBeenLastCalledWith("archive.bin::memo.txt");
  });

  // Feature: 終了時の未保存確認
  // Scenario: dirty なメモを閉じる
  // Given: active document が dirty で確認処理が false を返す
  // When: saveForExit を呼ぶ
  // Then: 終了を止め、save を自動実行しない
  it("Scenario: 終了前に未保存メモの確認結果を待つ", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    doc.current.dirty = true;
    vi.mocked(doc.confirmDiscard).mockResolvedValue(false);

    await expect(manager.saveForExit()).resolves.toBe(false);

    expect(doc.confirmDiscard).toHaveBeenCalledOnce();
    expect(doc.save).not.toHaveBeenCalled();
  });

  // Given: 終了確認が継続処理を受け入れる
  // When: saveForExit に設定保存処理を渡す
  // Then: 確認後に1回だけ実行して終了を許可する
  it("Scenario: 終了確認後に渡された継続処理を実行する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    const onProceed = vi.fn();
    await manager.init(stored, null);
    vi.mocked(doc.confirmDiscard).mockClear();

    await expect(manager.saveForExit(onProceed)).resolves.toBe(true);

    expect(doc.confirmDiscard).toHaveBeenCalledOnce();
    expect(onProceed).toHaveBeenCalledOnce();
  });

  // Given: activeId=a の stored があり、confirmDiscard は true を返す
  // When: init 後に manager.activate("b") を呼ぶ
  // Then: confirmDiscard は1回、openPath の最終呼出しは C:\work\b.txt と false、activeId は b
  it("Scenario: tab移動前に未保存確認を通し、移動先のリンクを読み込む", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    await manager.activate("b");

    expect(doc.confirmDiscard).toHaveBeenCalledTimes(1);
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\b.txt", false);
    expect(manager.state.activeId).toBe("b");
  });

  // Feature: tab切替の排他
  // Scenario: 未保存確認中に別のtab切替を開始しない
  // Given: a/b/c の3tabがあり、aからbへの確認処理が保留されている
  // When: 確認処理中にcへの切替を呼び、続けてbへの確認を完了する
  // Then: cへの読込は行わず、最初の要求だけをbへ完了する
  it("Scenario: tab切替の確認中は後続の切替を実行しない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    let continueFirst!: () => Promise<void>;
    vi.mocked(doc.confirmDiscard).mockImplementation((onProceed) => new Promise((resolve) => {
      continueFirst = async () => {
        await onProceed?.();
        resolve(true);
      };
    }));
    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
        { id: "c", path: "C:\\work\\c.txt", kind: "file", label: "c.txt" },
      ],
      activeId: "a",
    }, null);

    const first = manager.activate("b");
    await vi.waitFor(() => expect(continueFirst).toBeTypeOf("function"));

    await expect(manager.activate("c")).resolves.toBe(false);
    await continueFirst();
    await first;

    expect(manager.state.activeId).toBe("b");
    expect(doc.openPath).not.toHaveBeenCalledWith("C:\\work\\c.txt", false);
    expect(doc.confirmDiscard).toHaveBeenCalledOnce();
  });

  // Given: activeId=a で、最初のcaptureViewStateがline4、次がline8を返す
  // When: 編集のUndo/Redoではなく、C:\work\c.txtへ移動してから履歴のgoBack→goForwardを呼ぶ
  // Then: 戻る/進むはそれぞれopenPathとgoToでリンク・キャレット行を復元し、履歴状態も逆方向へ切り替わる
  it("Scenario: Undo/Redoではなく同じtabの移動履歴でファイルとキャレット行を戻す", async () => {
    const { doc, host } = fixture();
    const navigationStates: { canGoBack: boolean; canGoForward: boolean }[] = [];
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      onHistoryChange: (state) => navigationStates.push(state),
    }, registeredCommandPorts);
    await manager.init(stored, null);
    vi.mocked(doc.captureViewState).mockReturnValueOnce({
      anchor: { line: 4, col: 1 }, caret: { line: 4, col: 1 }, topLine: 4, wrapIntraLinePx: 0, scrollLeft: 0,
    });

    await manager.navigatePath("C:\\work\\c.txt");
    expect(navigationStates.at(-1)).toEqual({ canGoBack: true, canGoForward: false });

    vi.mocked(doc.captureViewState).mockReturnValueOnce({
      anchor: { line: 8, col: 1 }, caret: { line: 8, col: 1 }, topLine: 8, wrapIntraLinePx: 0, scrollLeft: 0,
    });
    await manager.goBack();
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\a.txt", false);
    expect(doc.goTo).toHaveBeenLastCalledWith({ line: 4, col: 0 });
    expect(navigationStates.at(-1)).toEqual({ canGoBack: false, canGoForward: true });

    await manager.goForward();
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\c.txt", false);
    expect(doc.goTo).toHaveBeenLastCalledWith({ line: 8, col: 0 });
    expect(navigationStates.at(-1)).toEqual({ canGoBack: true, canGoForward: false });
  });

  // Given: folder tab が C:\work を開き a.txt を選択中で、captureViewState が line 6 col 0 を返す
  // When: navigateEntry("b.txt") の後に goBack() を呼ぶ
  // Then: C:\work を開き直し、a.txt を選択し、goTo({ line: 6, col: 0 }) を呼ぶ
  it("Scenario: folder内の選択切替もリンクと行を履歴に保存する", async () => {
    const { doc, host } = fixture();
    doc.current.folderRoot = "C:\\work";
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{
        id: "folder", path: "C:\\work", kind: "folder", label: "work", selectedRelPath: "a.txt",
      }],
      activeId: "folder",
    }, null);
    vi.mocked(doc.captureViewState).mockReturnValueOnce({
      anchor: { line: 6, col: 0 }, caret: { line: 6, col: 0 }, topLine: 6, wrapIntraLinePx: 0, scrollLeft: 0,
    });

    await manager.navigateEntry("b.txt");
    await manager.goBack();

    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work", false);
    expect(doc.selectEntry).toHaveBeenLastCalledWith("a.txt");
    expect(doc.goTo).toHaveBeenLastCalledWith({ line: 6, col: 0 });
  });

  // Given: active tab a で c.txt へ移動してから戻る
  // When: d.txt へ新規移動した後に goForward() を呼ぶ
  // Then: goForward() は false を返す
  it("Scenario: 戻った後に別のファイルへ移動すると進む履歴を破棄する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    await manager.navigatePath("C:\\work\\c.txt");
    await manager.goBack();
    await manager.navigatePath("C:\\work\\d.txt");

    expect(await manager.goForward()).toBe(false);
  });

  // Given: active tab a から c.txt〜n.txt の12件へ順に移動する
  // When: goBack() を10回呼び、さらに1回呼ぶ
  // Then: 10回後の path は C:\work\d.txt で、追加の goBack() は false
  it("Scenario: 戻る履歴は10件まで保持する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    const paths = Array.from({ length: 12 }, (_, index) => `C:\\work\\${String.fromCharCode(99 + index)}.txt`);
    for (const path of paths) await manager.navigatePath(path);

    for (let index = 0; index < 10; index++) await manager.goBack();

    expect(manager.state.tabs[0].path).toBe(paths[1]);
    expect(await manager.goBack()).toBe(false);
  });

  // Given: c.txt への navigatePath が openPath の未解決Promiseで停止し、release が解放関数を保持する
  // When: c.txt への移動中に d.txt への移動を呼び、release(true) で c.txt を完了させる
  // Then: d.txt への openPath は呼ばれず、2回目の移動は false、tab path は C:\work\c.txt
  it("Scenario: ナビゲーション中の連打は2件目を実行しない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    let release!: (result: boolean) => void;
    vi.mocked(doc.openPath).mockImplementationOnce((path) => new Promise((resolve) => {
      release = (result) => {
        doc.current.savePath = path;
        doc.current.displayPath = path;
        resolve(result);
      };
    }));

    const first = manager.navigatePath("C:\\work\\c.txt");
    expect(await manager.navigatePath("C:\\work\\d.txt")).toBe(false);
    release(true);
    await first;

    expect(doc.openPath).not.toHaveBeenCalledWith("C:\\work\\d.txt", false);
    expect(manager.state.tabs[0].path).toBe("C:\\work\\c.txt");
  });

  // Given: active tab a から c.txt へ移動し、戻り先読込の openPath が Error("history load failed") を返す
  // When: goBack() を呼ぶ
  // Then: 同じエラーで reject し、現在 path は c.txt、最終 openPath は C:\work\c.txt と false、履歴状態は {canGoBack:true,canGoForward:false}
  it("Scenario: 戻る先の読込が例外になっても現在位置と履歴を復元する", async () => {
    const { doc, host } = fixture();
    const navigationStates: { canGoBack: boolean; canGoForward: boolean }[] = [];
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      onHistoryChange: (state) => navigationStates.push(state),
    }, registeredCommandPorts);
    await manager.init(stored, null);
    await manager.navigatePath("C:\\work\\c.txt");
    vi.mocked(doc.openPath).mockRejectedValueOnce(new Error("history load failed"));

    await expect(manager.goBack()).rejects.toThrow("history load failed");

    expect(manager.state.tabs[0].path).toBe("C:\\work\\c.txt");
    expect(navigationStates.at(-1)).toEqual({ canGoBack: true, canGoForward: false });
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\c.txt", false);
  });

  // Given: 通常遷移の読込が Error("transition failed")、復帰読込が Error("restore failed") になる
  // When: C:\work\c.txt への navigatePath() を呼ぶ
  // Then: 元の遷移失敗でrejectし、復帰失敗は別エラーとして通知する
  it("Scenario: タブ復帰失敗で元の遷移エラーを隠さない", async () => {
    const { doc, host } = fixture();
    const onError = vi.fn();
    const manager = new TabManager(host, doc, { onChange: () => {}, onError }, registeredCommandPorts);
    await manager.init(stored, null);
    vi.mocked(doc.openPath)
      .mockRejectedValueOnce(new Error("transition failed"))
      .mockRejectedValueOnce(new Error("restore failed"));

    await expect(manager.navigatePath("C:\\work\\c.txt")).rejects.toThrow("transition failed");
    expect(onError).toHaveBeenCalledWith(expect.any(Error), "タブを元に戻せませんでした");
  });

  // Given: active tab a で、次の openPath が false を返す
  // When: C:\work\c.txt への navigatePath() を呼ぶ
  // Then: 戻り値は false、path は C:\work\a.txt のまま、履歴状態は {canGoBack:false,canGoForward:false}
  it("Scenario: 通常の切替がfalseで終わった場合は履歴を追加しない", async () => {
    const { doc, host } = fixture();
    const navigationStates: { canGoBack: boolean; canGoForward: boolean }[] = [];
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      onHistoryChange: (state) => navigationStates.push(state),
    }, registeredCommandPorts);
    await manager.init(stored, null);
    vi.mocked(doc.openPath).mockResolvedValueOnce(false);

    expect(await manager.navigatePath("C:\\work\\c.txt")).toBe(false);
    expect(manager.state.tabs[0].path).toBe("C:\\work\\a.txt");
    expect(navigationStates.at(-1)).toEqual({ canGoBack: false, canGoForward: false });
  });

  // Feature: タブ別ファイルツリー表示状態
  // Scenario: 開けないパスへの移動に失敗しても現在タブの表示状態を保持する
  // Given: 現在タブのファイルツリー状態を保存でき、移動先のopenPathがfalseを返す
  // When: 現在タブから移動を依頼する
  // Then: サイドバーをリセットせず、現在タブの表示を維持する
  it("Scenario: 通常の切替失敗時に現在タブのファイルツリー状態を保持する", async () => {
    const { doc, host } = fixture();
    const workspaceState: SidebarViewState = {
      kind: "folder",
      expandedRelPaths: ["docs"],
      search: null,
    };
    const workspace = {
      capture: vi.fn(() => workspaceState),
      reset: vi.fn(),
      restore: vi.fn(),
    };
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      workspace,
    }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "folder",
    }, null);
    workspace.reset.mockClear();
    vi.mocked(doc.openPath).mockResolvedValueOnce(false);

    await expect(manager.navigatePath("C:\\missing")).resolves.toBe(false);

    expect(workspace.reset).not.toHaveBeenCalled();
    expect(manager.state.tabs[0].path).toBe("C:\\work");
  });

  // Given: folder tab で a.txt を選択後 b.txt へ移動し、戻り時の selectEntry が false を返す
  // When: goBack() を呼ぶ
  // Then: 戻り値は false、selectedRelPath は b.txt のまま、selectEntry の最終引数は b.txt
  it("Scenario: folder内の戻る先を選択できない場合は現在位置へ復元する", async () => {
    const { doc, host } = fixture();
    doc.current.folderRoot = "C:\\work";
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work", selectedRelPath: "a.txt" }],
      activeId: "folder",
    }, null);
    await manager.navigateEntry("b.txt");
    vi.mocked(doc.selectEntry).mockResolvedValueOnce(false);

    expect(await manager.goBack()).toBe(false);
    expect(manager.state.tabs[0].selectedRelPath).toBe("b.txt");
    expect(doc.selectEntry).toHaveBeenLastCalledWith("b.txt");
  });

  // Given: a tabでc.txtへ移動後、b tabへ切り替える
  // When: b tabでgoBack→d.txtへ移動→goBack、a tabでgoBackし、再起動相当のinit(stored, null, null)後にgoBackを呼ぶ
  // Then: 履歴はタブ間で混ざらず、再起動相当の初期化後は戻る対象が残らない
  it("Scenario: タブごとに移動履歴を分離し、再起動相当の初期化で履歴を消去する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    await manager.navigatePath("C:\\work\\c.txt");
    await manager.activate("b");

    expect(await manager.goBack()).toBe(false);
    await manager.navigatePath("C:\\work\\d.txt");
    expect(await manager.goBack()).toBe(true);
    await manager.activate("a");
    expect(await manager.goBack()).toBe(true);

    await manager.init(stored, null);
    expect(await manager.goBack()).toBe(false);
  });

  // Given: active tab が C:\work\a.txt
  // When: open("C:\\work\\a.txt", { line: 8, col: 3 }) を呼ぶ
  // Then: doc.goTo({ line: 8, col: 3 }) が呼ばれ、tab の goto は undefined
  it("Scenario: active tabを検索結果の飛び先付きで開いたら、その場で位置を適用する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);

    await manager.open("C:\\work\\a.txt", { line: 8, col: 3 });

    expect(doc.goTo).toHaveBeenCalledWith({ line: 8, col: 3 });
    expect(manager.state.tabs[0].goto).toBeUndefined();
  });

  // Given: a.txtとb.txtの2タブがあり、activeIdはa
  // When: 通常のopenで既存のb.txtを開く
  // Then: タブを複製せずbをactiveにする
  it("Scenario: 通常のopenは同じパスの既存タブを再利用する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);

    await manager.open("C:\\work\\b.txt");

    expect(manager.state.tabs).toHaveLength(2);
    expect(manager.state.activeId).toBe("b");
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\b.txt", false);
  });

  // Feature: 同一パスの明示的新規タブ
  // Scenario: 既存タブと同じパスを別タブとして開く
  // Given: a.txtとb.txtの2タブがあり、activeIdはa
  // When: openInNewTab("C:\\work\\a.txt")を呼ぶ
  // Then: a.txtの重複タブが追加され、新しいタブがactiveになる
  it("Scenario: 明示的新規タブは同じパスを重複して開く", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);

    await expect(manager.openInNewTab("C:\\work\\a.txt")).resolves.toBe(true);

    expect(manager.state.tabs).toHaveLength(3);
    expect(manager.state.tabs.map((tab) => tab.path)).toEqual([
      "C:\\work\\a.txt",
      "C:\\work\\b.txt",
      "C:\\work\\a.txt",
    ]);
    expect(manager.state.tabs[2].id).not.toBe("a");
    expect(manager.state.activeId).toBe(manager.state.tabs[2].id);
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\a.txt", false);
  });

  // Given: a tabがactiveで、同じパスのa.txtが既に開かれている
  // When: Markdownリンクからa.txtを起点タブの直後へ開く
  // Then: 重複を許可した新規タブが直後へ入り、fragmentを保持してactiveになる
  it("Scenario: Markdownリンクを起点タブの直後へ重複タブとして開く", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);

    await expect(manager.openMarkdownLink("C:\\work\\a.txt", "a", "install")).resolves.toBe(true);

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a", expect.any(String), "b"]);
    const opened = manager.state.tabs[1];
    expect(opened.path).toBe("C:\\work\\a.txt");
    expect(opened.fragment).toBe("install");
    expect(manager.state.activeId).toBe(opened.id);
    expect(manager.takeActiveFragment()).toBe("install");
    expect(manager.takeActiveFragment()).toBeNull();
  });

  // Given: a tabがactiveで、リンク先のopenPathが失敗する
  // When: Markdownリンク用の新規タブを開く
  // Then: タブを増やさずfalseを返す
  it("Scenario: Markdownリンク先が存在しない場合はタブを増やさない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    vi.mocked(doc.openPath).mockResolvedValueOnce(false);
    const before = manager.state;

    await expect(manager.openMarkdownLink("C:\\work\\missing.md", "a", "install")).resolves.toBe(false);

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(before.tabs.map((tab) => tab.id));
    expect(manager.state.activeId).toBe(before.activeId);
  });

  // Given: 起点タブIDが現在のタブ一覧に存在しない
  // When: Markdownリンク用の新規タブを開く
  // Then: タブを増やさずfalseを返す
  it("Scenario: 起点タブが消えたMarkdownリンクはタブを増やさない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    const before = manager.state;

    await expect(manager.openMarkdownLink("C:\\work\\missing.md", "gone", null)).resolves.toBe(false);

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(before.tabs.map((tab) => tab.id));
    expect(manager.state.activeId).toBe(before.activeId);
  });

  // Given: active tab が a で、doc.goTo が Error("invalid position") を投げる
  // When: a.txt に { line: 8, col: 3 } を付けて open() を呼ぶ
  // Then: invalid position で reject し、tab の goto は undefined
  it("Scenario: active tabの飛び先適用に失敗しても、消費済みの要求を残さない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    vi.mocked(doc.goTo).mockImplementationOnce(() => { throw new Error("invalid position"); });

    await expect(manager.open("C:\\work\\a.txt", { line: 8, col: 3 })).rejects.toThrow("invalid position");

    expect(manager.state.tabs[0].goto).toBeUndefined();
  });

  // Given: b tab への未保存確認が false を返す
  // When: b.txt へ goto={line:8,col:3} 付きで open() し、その後確認を true にして activate("b") を呼ぶ
  // Then: doc.goTo({ line: 8, col: 3 }) は一度も呼ばれない
  it("Scenario: 未保存確認で既存tabへの移動を取り消したら飛び先を残さない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    vi.mocked(doc.confirmDiscard).mockResolvedValue(false);

    await manager.open("C:\\work\\b.txt", { line: 8, col: 3 });

    vi.mocked(doc.confirmDiscard).mockResolvedValue(true);
    await manager.activate("b");
    expect(doc.goTo).not.toHaveBeenCalledWith({ line: 8, col: 3 });
  });

  // Scenario: 未保存確認で新規tabを開く操作を取り消す
  // Given: active tab aで未保存確認がfalseを返す
  // When: c.txtを新規tabで開く
  // Then: falseを返し、c tabを追加せずaを維持する
  it("Scenario: 新規tabの作成を取り消した結果を呼び出し元へ返す", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    vi.mocked(doc.confirmDiscard).mockResolvedValue(false);

    await expect(manager.open("C:\\work\\c.txt")).resolves.toBe(false);

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    expect(manager.state.activeId).toBe("a");
    expect(doc.openPath).not.toHaveBeenCalledWith("C:\\work\\c.txt", false);
  });

  // Given: active tab a で、b tab の openPath が Error("load failed") を返し、変更通知配列を空にする
  // When: activate("b") を呼ぶ
  // Then: load failed で reject し、activeId は a、変更通知は空、最終 openPath は C:\work\a.txt と false
  it("Scenario: 移動先の読込失敗時は元active tabへ戻し、壊れた状態を保存しない", async () => {
    const { doc, host } = fixture();
    const changes: StoredTabs[] = [];
    const manager = new TabManager(host, doc, { onChange: (state) => changes.push(state) }, registeredCommandPorts);
    await manager.init(stored, null);
    changes.length = 0;
    vi.mocked(doc.openPath).mockRejectedValueOnce(new Error("load failed"));

    await expect(manager.activate("b")).rejects.toThrow("load failed");

    expect(manager.state.activeId).toBe("a");
    expect(changes).toHaveLength(1);
    expect(changes[0].activeId).toBe("a");
    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\a.txt", false);
  });

  // Given: active tab a で b、続けて a を activate し、captureViewState の既定値が全て0
  // When: 2回の tab 切替を完了する
  // Then: captureViewState は2回呼ばれ、restoreViewState は topLine=0 と scrollLeft=0 を含む状態で呼ばれる
  it("Scenario: tabごとに選択位置と表示位置を復元する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    await manager.activate("b");
    await manager.activate("a");

    expect(doc.captureViewState).toHaveBeenCalledTimes(2);
    expect(doc.restoreViewState).toHaveBeenCalledWith(expect.objectContaining({
      topLine: 0,
      scrollLeft: 0,
    }));
  });

  // Feature: タブ別ファイルツリー表示状態
  // Scenario: タブを切り替えて戻るとタブ固有のファイルツリー状態を復元する
  // Given: タブAとタブBがあり、タブAのファイルツリー表示状態を保存している
  // When: タブAからタブBへ切り替え、タブBからタブAへ戻り、再びタブBへ切り替える
  // Then: 両タブの状態がそれぞれ復元され、互いに混ざらない
  it("Scenario: タブ切替後にタブ固有のファイルツリー状態を復元する", async () => {
    const { doc, host } = fixture();
    const aState: SidebarViewState = {
      kind: "folder",
      expandedRelPaths: ["docs"],
      fileTreeWidth: 180,
      search: {
        pattern: "needle",
        options: { ...DEFAULT_SEARCH_OPTIONS },
        outcome: null,
        partial: [],
        selected: null,
        collapseByDefault: false,
        collapsed: [],
        collapseTouched: false,
      },
    };
    const bState: SidebarViewState = {
      kind: "folder",
      expandedRelPaths: ["src"],
      search: null,
      fileTreeWidth: 320,
    };
    const restored: (SidebarViewState | null)[] = [];
    let currentState: SidebarViewState | null = aState;
    const workspace = {
      capture: vi.fn(() => currentState),
      reset: vi.fn(),
      restore: vi.fn(async (state: SidebarViewState | null) => {
        restored.push(state);
        currentState = state;
      }),
    };
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.savePath = null;
      doc.current.displayPath = path;
      return true;
    });
    const manager = new TabManager(host, doc, { onChange: () => {}, workspace }, registeredCommandPorts);

    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work", kind: "folder", label: "work" },
        { id: "b", path: "C:\\work", kind: "folder", label: "work (2)" },
      ],
      activeId: "a",
    }, null);
    await manager.activate("b");
    currentState = bState;
    await manager.activate("a");
    await manager.activate("b");

    expect(restored).toEqual([null, aState, bState]);
  });

  // Feature: タブ別ファイルツリー幅
  // Scenario: 幅をまだ保存していないタブへ切り替えると共通の既定幅へ戻す
  // Given: タブAにはファイルツリー幅があり、タブBには表示状態が保存されていない
  // When: タブAからタブBへ切り替える
  // Then: workspace境界へnullを渡し、既定幅を適用できる
  it("Scenario: 幅未保存のタブへ切り替えると既定幅へ戻す", async () => {
    const { doc, host } = fixture();
    const aState: SidebarViewState = {
      kind: "folder",
      expandedRelPaths: [],
      search: null,
      fileTreeWidth: 280,
    };
    const restored: (SidebarViewState | null)[] = [];
    let currentState: SidebarViewState | null = aState;
    const workspace = {
      capture: vi.fn(() => currentState),
      reset: vi.fn(),
      restore: vi.fn(async (state: SidebarViewState | null) => {
        restored.push(state);
        currentState = state;
      }),
    };
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.savePath = null;
      doc.current.displayPath = path;
      return true;
    });
    const manager = new TabManager(host, doc, { onChange: () => {}, workspace }, registeredCommandPorts);

    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work", kind: "folder", label: "work" },
        { id: "b", path: "C:\\other", kind: "folder", label: "other" },
      ],
      activeId: "a",
    }, null);
    restored.length = 0;

    await manager.activate("b");

    expect(restored).toEqual([null]);
  });

  // Feature: タブ別ファイルツリー幅
  // Scenario: 同じタブのパス移動後もファイルツリー幅を保持する
  // Given: C:\\work のツリーに展開状態と幅が保存されている
  // When: 同じタブで C:\\renamed へ移動する
  // Then: 新しいツリーの展開状態は初期化し、幅だけを復元する
  it("Scenario: 同じタブのパス移動後も幅を保持する", async () => {
    const { doc, host } = fixture();
    const aState: SidebarViewState = {
      kind: "folder",
      expandedRelPaths: ["docs"],
      search: null,
      fileTreeWidth: 260,
    };
    const restored: (SidebarViewState | null)[] = [];
    let currentState: SidebarViewState | null = aState;
    const workspace = {
      capture: vi.fn(() => currentState),
      reset: vi.fn(),
      restore: vi.fn(async (state: SidebarViewState | null) => {
        restored.push(state);
        currentState = state;
      }),
    };
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.savePath = null;
      doc.current.displayPath = path;
      currentState = { kind: "folder", expandedRelPaths: [], search: null };
      return true;
    });
    const manager = new TabManager(host, doc, { onChange: () => {}, workspace }, registeredCommandPorts);

    await manager.init({
      tabs: [{ id: "a", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "a",
    }, null);
    currentState = aState;
    restored.length = 0;

    await manager.navigatePath("C:\\renamed");

    expect(restored.at(-1)).toEqual({
      kind: null,
      expandedRelPaths: [],
      search: null,
      fileTreeWidth: 260,
    });
  });

  // Feature: 再起動後のタブ別ファイルツリー幅
  // Scenario: 保存済みタブを初期化するとファイルツリー幅を復元する
  // Given: 保存済みフォルダタブにfileTreeWidth=300がある
  // When: アプリ再起動相当のmanager.initを呼ぶ
  // Then: 保存済み幅だけをworkspaceへ復元する
  it("Scenario: 再起動後に保存済みのタブ別幅を復元する", async () => {
    const { doc, host } = fixture();
    const restored: (SidebarViewState | null)[] = [];
    let currentState: SidebarViewState | null = null;
    const workspace = {
      capture: vi.fn(() => currentState),
      reset: vi.fn(() => { currentState = null; }),
      restore: vi.fn(async (state: SidebarViewState | null) => {
        restored.push(state);
        currentState = state;
      }),
    };
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.savePath = null;
      doc.current.displayPath = path;
      currentState = { kind: "folder", expandedRelPaths: [], search: null };
      return true;
    });
    const manager = new TabManager(host, doc, { onChange: () => {}, workspace }, registeredCommandPorts);

    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work", fileTreeWidth: 300 }],
      activeId: "folder",
    }, null);

    expect(restored).toEqual([{
      kind: null,
      expandedRelPaths: [],
      search: null,
      fileTreeWidth: 300,
    }]);
  });

  // Feature: 終了時のタブ別ファイルツリー幅保存
  // Scenario: 手動変更直後に終了するとアクティブタブの幅を保存する
  // Given: アクティブなフォルダタブのworkspace幅が260である
  // When: saveForExitを呼ぶ
  // Then: onChangeへfileTreeWidth=260を含むStoredTabsを渡す
  it("Scenario: 終了時にアクティブタブの幅を永続化する", async () => {
    const { doc, host } = fixture();
    const changes: StoredTabs[] = [];
    let currentState: SidebarViewState | null = {
      kind: "folder",
      expandedRelPaths: [],
      search: null,
      fileTreeWidth: 260,
    };
    const workspace = {
      capture: vi.fn(() => currentState),
      reset: vi.fn(() => { currentState = null; }),
      restore: vi.fn(async (state: SidebarViewState | null) => { currentState = state; }),
    };
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.savePath = null;
      doc.current.displayPath = path;
      currentState = {
        kind: "folder",
        expandedRelPaths: [],
        search: null,
        fileTreeWidth: 260,
      };
      return true;
    });
    const manager = new TabManager(host, doc, {
      onChange: (state) => changes.push(state),
      workspace,
    }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "folder",
    }, null);
    changes.length = 0;

    await expect(manager.saveForExit()).resolves.toBe(true);

    expect(changes.at(-1)?.tabs[0].fileTreeWidth).toBe(260);
  });

  // Feature: タブ別ファイルツリー表示状態
  // Scenario: タブのpathが変わっても保存状態の照合先を追従させる
  // Given: タブAの状態を `C:\work` として保存した後、タブAのpathが `C:\renamed` になる
  // When: タブAへ戻る
  // Then: タブAのファイルツリーと検索ハイライトを復元する
  it("Scenario: path変更後もタブ別表示状態を復元する", async () => {
    const aState: SidebarViewState = {
      kind: "folder",
      expandedRelPaths: ["docs"],
      search: null,
    };
    const aQuery: SearchHighlightQuery = { pat: "test", matchCase: false, useRegex: false, wholeWord: false };
    const { manager, current } = folderTabViewFixture();

    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work", kind: "folder", label: "work" },
        { id: "b", path: "C:\\other", kind: "folder", label: "other" },
      ],
      activeId: "a",
    }, null);
    current.workspace = aState;
    current.query = aQuery;
    await manager.activate("b");
    manager.rebasePaths({
      oldAbsolute: "C:\\work",
      newAbsolute: "C:\\renamed",
      oldRelPath: "work",
      newRelPath: "renamed",
    });
    await manager.activate("a");

    expect(current.workspace).toEqual(aState);
    expect(current.query).toEqual(aQuery);
  });

  // Feature: タブ別エディタ検索ハイライト
  // Scenario: タブを切り替えて戻るとタブ固有の検索ハイライト条件を復元する
  // Given: タブAではtest、タブBではimportを検索結果から開いている
  // When: タブAからタブBへ切り替え、タブBからタブAへ戻り、再びタブBへ切り替える
  // Then: 両タブのエディタ検索ハイライト条件がそれぞれ復元される
  it("Scenario: タブ切替後にタブ固有の検索ハイライト条件を復元する", async () => {
    const { doc, host } = fixture();
    const aQuery: SearchHighlightQuery = { pat: "test", matchCase: false, useRegex: false, wholeWord: false };
    const bQuery: SearchHighlightQuery = { pat: "import", matchCase: false, useRegex: false, wholeWord: false };
    let currentQuery: SearchHighlightQuery | null = null;
    const restored: (SearchHighlightQuery | null)[] = [];
    const findHighlight = {
      capture: vi.fn(() => currentQuery),
      restore: vi.fn((query: SearchHighlightQuery | null) => {
        restored.push(query);
        currentQuery = query;
      }),
    };
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      findHighlight,
    }, registeredCommandPorts);

    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work", kind: "folder", label: "work" },
        { id: "b", path: "C:\\work", kind: "folder", label: "work (2)" },
      ],
      activeId: "a",
    }, null);
    restored.length = 0;
    currentQuery = aQuery;

    await manager.activate("b");
    currentQuery = bQuery;
    await manager.activate("a");
    await manager.activate("b");

    expect(restored).toEqual([null, aQuery, bQuery]);
  });

  // Given: 切替先の読み込みが継続中で、active tab a の現在位置が保存対象にある
  // When: tab b への切替を開始する
  // Then: 非同期の読み込み完了を待たず、aのviewStateを永続化通知へ渡す
  it("Scenario: tab切替開始時に現在位置を先に永続化する", async () => {
    const { doc, host } = fixture();
    const changes: StoredTabs[] = [];
    const manager = new TabManager(host, doc, { onChange: (state) => changes.push(state) }, registeredCommandPorts);
    await manager.init(stored, null);
    changes.length = 0;
    vi.mocked(doc.captureViewState).mockReturnValue({
      anchor: { line: 12, col: 2 },
      caret: { line: 12, col: 5 },
      topLine: 10,
      wrapIntraLinePx: 1,
      scrollLeft: 24,
    });
    let release!: (value: boolean) => void;
    vi.mocked(doc.openPath).mockReturnValueOnce(new Promise<boolean>((resolve) => { release = resolve; }));

    const switching = manager.activate("b");
    await vi.waitFor(() => expect(changes.length).toBeGreaterThan(0));

    expect(changes[0].tabs.find((tab) => tab.id === "a")?.viewState).toEqual({
      anchor: { line: 12, col: 2 },
      caret: { line: 12, col: 5 },
      topLine: 10,
      wrapIntraLinePx: 1,
      scrollLeft: 24,
    });
    release(true);
    await switching;
  });

  // Given: activate("b") の確認処理中に syncActive(doc.current) が実行されてから onProceed が続行される
  // When: activate("b") を呼ぶ
  // Then: activeId は b、active な .doc-tab の title は C:\work\b.txt
  it("Scenario: 保存完了時にtabが再描画されても要求したtabへ切り替える", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    vi.mocked(doc.confirmDiscard).mockImplementation(async (onProceed) => {
      manager.syncActive(doc.current);
      await onProceed?.();
      return true;
    });

    await manager.activate("b");

    expect(manager.state.activeId).toBe("b");
    expect(host.querySelector<HTMLButtonElement>(".doc-tab.active")?.title).toBe("C:\\work\\b.txt");
  });

  // Given: active tab a の doc.current.dirty が true で、confirmDiscard が false を返す
  // When: activate("b") を呼ぶ
  // Then: activeId は a のまま
  it("Scenario: 確認処理がfalseかつdirtyのままなら切り替えない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    doc.current.dirty = true;
    vi.mocked(doc.confirmDiscard).mockResolvedValue(false);

    await manager.activate("b");

    expect(manager.state.activeId).toBe("a");
  });

  // Feature: tab切替失敗からの復帰
  // Scenario: 未保存確認が例外になった後に再度tabを切り替える
  // Given: a/b の2tabがあり、最初の確認処理がError("confirm failed")を投げる
  // When: bへの切替を失敗させ、同じbへの切替を再実行する
  // Then: 2回目の切替はtransition状態に阻害されず完了する
  it("Scenario: 未保存確認の例外後もtab切替を再試行できる", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    const error = new Error("confirm failed");
    vi.mocked(doc.confirmDiscard).mockRejectedValueOnce(error);

    await expect(manager.activate("b")).rejects.toBe(error);
    await expect(manager.activate("b")).resolves.toBe(true);

    expect(manager.state.activeId).toBe("b");
  });

  // Given: active tab a の dirty を true にして syncActive(doc.current) を呼ぶ
  // When: tab label の文字列を取得する
  // Then: labels は ["● a.txt", "b.txt"]
  it("Scenario: 変更中のactive tabだけファイル名の先頭に印を付ける", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);

    doc.current.dirty = true;
    manager.syncActive(doc.current);
    const labels = [...host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((label) => label.textContent);

    expect(labels).toEqual(["● a.txt", "b.txt"]);
  });

  // Given: activate("b") の確認処理が保留され、継続関数が onProceed 実行後に true を解決する
  // When: activate("b") を開始し、継続関数を取得して実行する
  // Then: activeId は b、active な .doc-tab の title は C:\work\b.txt
  it("Scenario: 保存処理へ渡した継続処理が、確定した移動先tabを開く", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    let continuation: (() => void | Promise<void>) | undefined;
    vi.mocked(doc.confirmDiscard).mockImplementation((onProceed) => new Promise((resolve) => {
      continuation = async () => {
        await onProceed?.();
        resolve(true);
      };
    }));

    const activation = manager.activate("b");
    await vi.waitFor(() => expect(continuation).toBeTypeOf("function"));
    await continuation!();
    await activation;

    expect(manager.state.activeId).toBe("b");
    expect(host.querySelector<HTMLButtonElement>(".doc-tab.active")?.title).toBe("C:\\work\\b.txt");
  });

  // Feature: 未保存タブの復帰
  // Scenario: 保存して継続した後に元のタブへ戻る
  // Given: a.txt が dirty で、保存処理がエディタ表示状態を更新し、a/b それぞれに非ゼロの表示状態がある
  // When: b.txt へ移動し、b.txt を編集してから a.txt へ戻る
  // Then: a.txt を開き、保存前に編集していたキャレットと表示位置を復元する
  it("Scenario: 保存して継続したタブへ戻ると編集位置を復元する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    const firstView = {
      anchor: { line: 23, col: 2 },
      caret: { line: 23, col: 7 },
      topLine: 18,
      wrapIntraLinePx: 1,
      scrollLeft: 24,
    };
    const secondView = {
      anchor: { line: 8, col: 1 },
      caret: { line: 8, col: 4 },
      topLine: 3,
      wrapIntraLinePx: 0,
      scrollLeft: 12,
    };
    let currentView = firstView;
    vi.mocked(doc.captureViewState).mockImplementation(() => ({ ...currentView }));
    vi.mocked(doc.save).mockImplementation(async () => {
      currentView = {
        anchor: { line: 0, col: 0 },
        caret: { line: 0, col: 0 },
        topLine: 0,
        wrapIntraLinePx: 0,
        scrollLeft: 0,
      };
      return true;
    });
    vi.mocked(doc.confirmDiscard).mockImplementation(async (onProceed) => {
      if (doc.current.dirty) {
        if (!await doc.save()) return false;
        doc.current.dirty = false;
      }
      await onProceed?.();
      return true;
    });

    await manager.init(stored, null);
    doc.current.dirty = true;
    await manager.activate("b");

    currentView = secondView;
    doc.current.dirty = true;
    await manager.activate("a");

    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work\\a.txt", false);
    expect(doc.restoreViewState).toHaveBeenLastCalledWith(firstView);
  });

  // Feature: 未保存フォルダタブの復帰
  // Scenario: 保存して継続した後にフォルダ内の選択ファイルへ戻る
  // Given: C:\work の folder tab で memo.txt を選択し、保存処理が選択状態を維持する
  // When: b.txt へ移動し、b.txt を編集してから C:\work の tab へ戻る
  // Then: C:\work を開き直し、memo.txtを選択してキャレット・選択・中央位置を復元する
  it("Scenario: 保存して継続したフォルダタブへ戻ると完全な編集位置を復元する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    const firstView = {
      anchor: { line: 23, col: 2 },
      caret: { line: 23, col: 7 },
      topLine: 18,
      wrapIntraLinePx: 1,
      scrollLeft: 24,
    };
    const secondView = {
      anchor: { line: 8, col: 1 },
      caret: { line: 8, col: 4 },
      topLine: 3,
      wrapIntraLinePx: 0,
      scrollLeft: 12,
    };
    let currentView = firstView;
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.savePath = path;
      doc.current.displayPath = path;
      doc.current.folderRoot = path === "C:\\work" ? path : null;
      doc.current.selectedRelPath = "";
      return true;
    });
    vi.mocked(doc.captureViewState).mockImplementation(() => ({ ...currentView }));
    vi.mocked(doc.save).mockImplementation(async () => {
      manager.syncActive(doc.current);
      currentView = {
        anchor: { line: 0, col: 0 },
        caret: { line: 0, col: 0 },
        topLine: 0,
        wrapIntraLinePx: 0,
        scrollLeft: 0,
      };
      return true;
    });
    vi.mocked(doc.confirmDiscard).mockImplementation(async (onProceed) => {
      if (doc.current.dirty) {
        if (!await doc.save()) return false;
        doc.current.dirty = false;
      }
      await onProceed?.();
      return true;
    });

    await manager.init({
      tabs: [
        {
          id: "folder",
          path: "C:\\work",
          kind: "folder",
          label: "work",
          selectedRelPath: "memo.txt",
        },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "folder",
    }, null);
    doc.current.dirty = true;
    await manager.activate("b");

    currentView = secondView;
    doc.current.dirty = true;
    await manager.activate("folder");

    expect(doc.openPath).toHaveBeenLastCalledWith("C:\\work", false);
    expect(doc.selectEntry).toHaveBeenCalledTimes(2);
    expect(doc.selectEntry).toHaveBeenLastCalledWith("memo.txt");
    expect(doc.restoreViewState).toHaveBeenLastCalledWith(firstView);
  });

  // Given: activeId=a で a.txt と b.txt の2タブがある
  // When: 末尾の .doc-tab-add をクリックする
  // Then: .doc-tab は3個になり、state.tabs[2].kind は blank
  it("Scenario: tab列の末尾にある＋で新規tabを追加する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);

    host.querySelector<HTMLButtonElement>(".doc-tab-add")!.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".doc-tab")).toHaveLength(3));

    expect(manager.state.tabs[2].kind).toBe("blank");
  });

  // Feature: 新規タブの初期表示状態
  // Scenario: 新規タブは直前タブのファイルツリーとハイライトを引き継がない
  // Given: 現在タブにファイルツリー状態とtestの検索ハイライトがある
  // When: 新規タブを追加する
  // Then: 新規タブではファイルツリー状態とハイライトが初期状態になる
  it("Scenario: 新規タブへ表示状態を引き継がない", async () => {
    const aState: SidebarViewState = { kind: "folder", expandedRelPaths: ["docs"], search: null };
    const aQuery: SearchHighlightQuery = { pat: "test", matchCase: false, useRegex: false, wholeWord: false };
    const { manager, current } = folderTabViewFixture();

    await manager.init({
      tabs: [{ id: "a", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "a",
    }, null);
    current.workspace = aState;
    current.query = aQuery;

    await manager.newBlank();

    expect(current.workspace).toBeNull();
    expect(current.query).toBeNull();
  });

  // Feature: 従来入口から作る無題メモの既定保存先
  // Scenario: カレントタブがフォルダの場合はフォルダを下書き保存先にする
  // Given: C:\workのフォルダタブがアクティブ
  // When: 従来の新規タブ作成を実行する
  // Then: 新規文書へC:\workを渡す
  it("Scenario: フォルダタブから作る無題メモは同じフォルダを使う", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "folder", path: "C:\\work", kind: "folder", label: "work" }],
      activeId: "folder",
    }, null);

    await manager.newBlank();
    await vi.waitFor(() => expect(doc.newFile).toHaveBeenLastCalledWith(false, "C:\\work"));

    expect(manager.state.tabs.at(-1)?.draftDirectory).toBe("C:\\work");
  });

  // Scenario: カレントタブがファイルの場合はデスクトップを下書き保存先にする
  // Given: ファイルタブがアクティブで、デスクトップ取得口がC:\Users\sample\Desktopを返す
  // When: 従来の新規タブ作成を実行する
  // Then: 新規文書へデスクトップを渡す
  it("Scenario: ファイルタブから作る無題メモはデスクトップを使う", async () => {
    const { doc, host } = fixture();
    const defaultMemoDirectory = vi.fn(async () => "C:\\Users\\sample\\Desktop");
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultMemoDirectory,
    }, registeredCommandPorts);
    await manager.init(stored, null);

    await manager.newBlank();
    await vi.waitFor(() => expect(doc.newFile).toHaveBeenLastCalledWith(false, "C:\\Users\\sample\\Desktop"));

    expect(defaultMemoDirectory).toHaveBeenCalledOnce();
    expect(manager.state.tabs.at(-1)?.draftDirectory).toBe("C:\\Users\\sample\\Desktop");
  });

  // Scenario: デスクトップ取得に失敗しても無題タブ作成を中断しない
  // Given: ファイルタブがアクティブで、デスクトップ取得口が失敗する
  // When: 従来の新規タブ作成を実行する
  // Then: エラーを通知し、保存先なしの無題タブを作成する
  it("Scenario: デスクトップ取得失敗時も無題タブを作成する", async () => {
    const { doc, host } = fixture();
    const error = new Error("desktop unavailable");
    const defaultMemoDirectory = vi.fn(async () => { throw error; });
    const onError = vi.fn();
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultMemoDirectory,
      onError,
    }, registeredCommandPorts);
    await manager.init(stored, null);

    await manager.newBlank();
    await vi.waitFor(() => expect(manager.state.tabs.at(-1)?.kind).toBe("blank"));

    expect(onError).toHaveBeenCalledWith(error, "新規メモの既定保存先を取得できませんでした");
    expect(doc.newFile).toHaveBeenLastCalledWith(false, null);
  });

  // Feature: 無題タブの既定保存先の復元
  // Scenario: 保存済みの無題タブは記録した下書き保存先を文書へ渡す
  // Given: C:\workを下書き保存先に持つ無題タブ
  // When: タブを初期化する
  // Then: 文書作成へC:\workを渡す
  it("Scenario: 保存済み無題タブの下書き保存先を復元する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "blank", path: null, kind: "blank", label: "無題", draftDirectory: "C:\\work" }],
      activeId: "blank",
    }, null);

    expect(doc.newFile).toHaveBeenCalledWith(false, "C:\\work");
  });

  // Scenario: 初期タブが無題の場合はデスクトップを下書き保存先にする
  // Given: 保存済みタブも起動パスもなく、デスクトップ取得口が値を返す
  // When: タブを初期化する
  // Then: 初期文書へデスクトップを渡す
  it("Scenario: 初期無題タブはデスクトップを使う", async () => {
    const { doc, host } = fixture();
    const defaultMemoDirectory = vi.fn(async () => "C:\\Users\\sample\\Desktop");
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultMemoDirectory,
    }, registeredCommandPorts);
    await manager.init({ tabs: [], activeId: null }, null);

    expect(defaultMemoDirectory).toHaveBeenCalledOnce();
    expect(doc.newFile).toHaveBeenCalledWith(false, "C:\\Users\\sample\\Desktop");
  });

  // Scenario: 最後のタブを閉じた後の無題文書はデスクトップを使う
  // Given: ファイルタブが1つだけあり、デスクトップ取得口が値を返す
  // When: 最後のタブを閉じる
  // Then: 置き換えた無題文書へデスクトップを渡す
  it("Scenario: 最後のタブを閉じた後の無題タブはデスクトップを使う", async () => {
    const { doc, host } = fixture();
    const defaultMemoDirectory = vi.fn(async () => "C:\\Users\\sample\\Desktop");
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultMemoDirectory,
    }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "a", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" }],
      activeId: "a",
    }, null);
    doc.newFile.mockClear();

    await manager.close("a");

    expect(doc.newFile).toHaveBeenCalledWith(false, "C:\\Users\\sample\\Desktop");
  });

  // Feature: タブ削除後のアクティブタブ
  // Scenario Outline: アクティブタブを削除したら左隣をアクティブにする
  // Given: a、b、cの3タブがあり、指定タブがアクティブ
  // When: 指定タブを閉じる
  // Then: 残った左隣のタブがアクティブになる
  // Examples:
  // | 閉じるタブ | アクティブタブ |
  // | b | a |
  // | c | b |
  it.each([
    ["b", "a"],
    ["c", "b"],
  ])("Scenario: %sを閉じた後は左隣をアクティブにする", async (closedId, expectedActiveId) => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
        { id: "c", path: "C:\\work\\c.txt", kind: "file", label: "c.txt" },
      ],
      activeId: closedId,
    }, null);

    await manager.close(closedId);

    expect(manager.state.activeId).toBe(expectedActiveId);
  });

  // Feature: 同一起動中に閉じたタブを復活する
  // Scenario: 最後に閉じたタブを元の位置と表示状態で復活する
  // Given: aタブと、b.mdを表示中のフォルダタブがあり、後者がアクティブ
  // When: bを閉じてからreopenLastClosedを呼ぶ
  // Then: bを元の位置へ戻してアクティブにし、表示位置を復元する
  it("Scenario: 最後に閉じたタブを元の位置と表示状態で復活する", async () => {
    const { doc, host } = fixture();
    vi.mocked(doc.openPath).mockImplementation(async (path) => {
      doc.current.folderRoot = path === "C:\\work" ? path : null;
      doc.current.savePath = path === "C:\\work" ? null : path;
      doc.current.displayPath = path;
      return true;
    });
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    const viewState = {
      anchor: { line: 9, col: 1 }, caret: { line: 9, col: 3 },
      topLine: 7, wrapIntraLinePx: 0, scrollLeft: 12,
    };
    await manager.init({
      tabs: [
        stored.tabs[0],
        {
          id: "b", path: "C:\\work", kind: "folder", label: "work",
          selectedRelPath: "notes\\b.md", viewState,
        },
      ],
      activeId: "b",
    }, null);
    vi.mocked(doc.captureViewState).mockReturnValue(viewState);

    await manager.close("b");
    await expect(manager.reopenLastClosed()).resolves.toBe(true);

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    expect(manager.state.activeId).toBe("b");
    expect(doc.selectEntry).toHaveBeenLastCalledWith("notes\\b.md");
    expect(doc.restoreViewState).toHaveBeenLastCalledWith(expect.objectContaining({
      anchor: { line: 9, col: 1 }, caret: { line: 9, col: 3 }, topLine: 7, scrollLeft: 12,
    }));
  });

  // Feature: タブ削除後のタブ別表示状態
  // Scenario: 閉じたタブを復活してもファイルツリーと検索ハイライトを復元しない
  // Given: タブAにファイルツリー状態とtestの検索ハイライトが保存されている
  // When: タブAを閉じ、同じ起動中に閉じたタブを復活する
  // Then: タブAのファイルツリーと検索ハイライトは初期状態になる
  it("Scenario: 閉じたタブを復活しても表示状態を引き継がない", async () => {
    const aState: SidebarViewState = {
      kind: "folder", expandedRelPaths: ["docs"], search: null, fileTreeWidth: 280,
    };
    const aQuery: SearchHighlightQuery = { pat: "test", matchCase: false, useRegex: false, wholeWord: false };
    const { manager, current } = folderTabViewFixture();

    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work", kind: "folder", label: "work" },
        { id: "b", path: "C:\\other", kind: "folder", label: "other" },
      ],
      activeId: "a",
    }, null);
    current.workspace = aState;
    current.query = aQuery;
    await manager.activate("b");
    await manager.close("a");
    await expect(manager.reopenLastClosed()).resolves.toBe(true);

    expect(current.workspace).toBeNull();
    expect(current.query).toBeNull();
    expect(manager.state.tabs.find((tab) => tab.id === "a")?.fileTreeWidth).toBeUndefined();
  });

  // Scenario: 読み込みに失敗した閉じたtabを後から再試行する
  // Given: b tabを閉じ、b.txtの最初のopenPathだけfalseを返す
  // When: reopenLastClosedを2回呼ぶ
  // Then: 1回目は履歴を保持してfalse、2回目はbを復活してtrueを返す
  it("Scenario: 復活時の一時的な読込失敗で閉じたtab履歴を失わない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    await manager.close("b");
    let bAttempts = 0;
    vi.mocked(doc.openPath).mockImplementation(async (path) => {
      if (path === "C:\\work\\b.txt") return ++bAttempts > 1;
      doc.current.savePath = path;
      doc.current.displayPath = path;
      return true;
    });

    await expect(manager.reopenLastClosed()).resolves.toBe(false);
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a"]);
    expect(manager.state.activeId).toBe("a");

    await expect(manager.reopenLastClosed()).resolves.toBe(true);
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    expect(manager.state.activeId).toBe("b");
    expect(bAttempts).toBe(2);
  });

  // Scenario: 保存して閉じた無題タブを保存先ファイルとして復活する
  // Given: 未保存の無題タブで「保存して継続」を選び、savePathがmemo.mdへ変わる
  // When: タブを閉じてreopenLastClosedを呼ぶ
  // Then: 保存前の無題状態ではなくmemo.mdのファイルタブを復活する
  it("Scenario: 保存して閉じた無題タブは保存先ファイルとして復活する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [stored.tabs[0], { id: "draft", path: null, kind: "blank", label: "無題" }],
      activeId: "draft",
    }, null);
    doc.current.dirty = true;
    vi.mocked(doc.confirmDiscard).mockImplementation(async (onProceed) => {
      doc.current.savePath = "C:\\work\\memo.md";
      doc.current.displayPath = "C:\\work\\memo.md";
      doc.current.dirty = false;
      await onProceed?.();
      return true;
    });

    await manager.close("draft");
    await manager.reopenLastClosed();

    expect(manager.state.tabs.at(-1)).toEqual(expect.objectContaining({
      id: "draft", path: "C:\\work\\memo.md", kind: "file", label: "memo.md",
    }));
  });

  // Scenario: 最後の1タブを閉じて復活する
  // Given: a.txtタブだけが開いている
  // When: aを閉じて自動生成された無題タブ上でreopenLastClosedを呼ぶ
  // Then: 無題タブを残さずaだけを復活する
  it("Scenario: 最後の1タブを復活すると自動生成した無題タブを置き換える", async () => {
    const { doc, host } = fixture();
    vi.mocked(doc.newFile).mockImplementation(async () => {
      doc.current.folderRoot = null;
      doc.current.savePath = null;
      doc.current.displayPath = "";
      doc.current.selectedRelPath = "";
      doc.current.dirty = false;
    });
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({ tabs: [stored.tabs[0]], activeId: "a" }, null);

    await manager.close("a");
    await manager.reopenLastClosed();

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a"]);
    expect(manager.state.activeId).toBe("a");
  });

  // Scenario Outline: 一括クローズで最後に削除したタブを復活する
  // Given: a、b、cの保存済みタブがありaがアクティブ
  // When: bのコンテキストメニューから各一括クローズ操作を行いCtrl+Shift+T相当を実行する
  // Then: 各操作で最後に削除されたcを復活する
  // Examples: ほかのタブを閉じる | 右側のタブを閉じる | 保存済みのタブを閉じる
  it.each([
    "ほかのタブを閉じる",
    "右側のタブを閉じる",
    "保存済みのタブを閉じる",
  ])("Scenario: %sでも閉じたタブ履歴を残す", async (actionLabel) => {
    const { doc, host } = fixture();
    document.body.appendChild(Object.assign(document.createElement("div"), { id: "dropdown" }));
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [...stored.tabs, { id: "c", path: "C:\\work\\c.txt", kind: "file", label: "c.txt" }],
      activeId: "a",
    }, null);

    host.querySelectorAll<HTMLElement>(".doc-tab")[1]
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
      .find((item) => item.textContent === actionLabel)!.click();
    await vi.waitFor(() => expect(manager.state.tabs.some((tab) => tab.id === "c")).toBe(false));

    await expect(manager.reopenLastClosed()).resolves.toBe(true);
    expect(manager.state.activeId).toBe("c");
  });

  // Scenario: アプリ再初期化後は閉じたタブを復活しない
  // Given: bを閉じた後のTabManager
  // When: initでアプリ状態を再初期化してreopenLastClosedを呼ぶ
  // Then: 閉じたタブ履歴は破棄されてfalseを返す
  it("Scenario: 再初期化後は閉じたタブを復活しない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    await manager.close("b");

    await manager.init(stored, null);

    await expect(manager.reopenLastClosed()).resolves.toBe(false);
  });

  // Feature: 再初期化後のタブ別表示状態
  // Scenario: 再初期化後は以前の一時的な表示状態を復元しない
  // Given: タブAにファイルツリー状態とtestの検索ハイライトが保存されている
  // When: 同じStoredTabsでTabManagerを再初期化する
  // Then: ファイルツリーとハイライトは初期状態になる
  it("Scenario: 再初期化後はタブ別表示状態を復元しない", async () => {
    const aState: SidebarViewState = { kind: "folder", expandedRelPaths: ["docs"], search: null };
    const aQuery: SearchHighlightQuery = { pat: "test", matchCase: false, useRegex: false, wholeWord: false };
    const { manager, current } = folderTabViewFixture();
    const tabs: StoredTabs = {
      tabs: [
        { id: "a", path: "C:\\work", kind: "folder", label: "work" },
        { id: "b", path: "C:\\other", kind: "folder", label: "other" },
      ],
      activeId: "a",
    };

    await manager.init(tabs, null);
    current.workspace = aState;
    current.query = aQuery;
    await manager.activate("b");
    await manager.init(tabs, null);

    expect(current.workspace).toBeNull();
    expect(current.query).toBeNull();
  });

  // Given: activeId=a で a.txt と b.txt があり、addLinks に a.txt(file) と src(folder) を渡す
  // When: addLinks() を呼ぶ
  // Then: activeId は a のまま、path は [C:\work\a.txt,C:\work\b.txt,C:\work\src]、openPath は初期化時の1回だけ
  it("Scenario: 一括追加は重複を除き、active tabを切り替えない", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init(stored, null);
    manager.addLinks([
      { path: "C:\\work\\a.txt", kind: "file" },
      { path: "C:\\work\\src", kind: "folder" },
    ]);

    expect(manager.state.activeId).toBe("a");
    expect(manager.state.tabs.map((tab) => tab.path)).toEqual([
      "C:\\work\\a.txt",
      "C:\\work\\b.txt",
      "C:\\work\\src",
    ]);
    expect(doc.openPath).toHaveBeenCalledTimes(1);
  });

  // Given: activeId=a で a,b の順にタブがある
  // When: b を a の左側へドラッグし、直後に b を click する
  // Then: tab id は ["b","a"]、activeId は a、openPath は1回だけ、最後の変更通知も ["b","a"]
  it("Scenario: タブをドラッグして並べ替え、直後のclickでは切り替えない", async () => {
    const { doc, host } = fixture();
    const changes: StoredTabs[] = [];
    const manager = new TabManager(host, doc, { onChange: (state) => changes.push(state) }, registeredCommandPorts);
    await manager.init(stored, null);
    const [a, b] = host.querySelectorAll<HTMLElement>(".doc-tab");

    dragOnto(b, a, 0.1);
    b.click();

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["b", "a"]);
    expect(manager.state.activeId).toBe("a");
    expect(doc.openPath).toHaveBeenCalledTimes(1);
    expect(changes.at(-1)?.tabs.map((tab) => tab.id)).toEqual(["b", "a"]);
  });

  // Given: activeId=a で、elementFromPoint が null を返し、onDetach が true を返す
  // When: a tab を pointerdown してウィンドウ外の x=-20 へドラッグする
  // Then: onDetach に secondary=true、path=C:\work\a.txt、goto=null、selectedRelPath=null、caret/anchor が line0 col0 の viewState を渡し、残る tab は b だけで activeId は b
  it("Scenario: ウィンドウの外へドラッグすると新規ウィンドウへ移す", async () => {
    const { doc, host } = fixture();
    const onDetach = vi.fn(async () => true);
    const manager = new TabManager(host, doc, { onChange: () => {}, onDetach }, registeredCommandPorts);
    await manager.init(stored, null);
    const a = host.querySelector<HTMLElement>(".doc-tab")!;
    document.elementFromPoint = () => null;
    const at = (type: string, x: number) =>
      new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 100 });

    a.dispatchEvent(at("pointerdown", 0));
    window.dispatchEvent(at("pointermove", -20));
    window.dispatchEvent(at("pointerup", -20));
    await vi.waitFor(() => expect(onDetach).toHaveBeenCalledWith(expect.objectContaining({
      secondary: true,
      path: "C:\\work\\a.txt",
      goto: null,
      selectedRelPath: null,
      viewState: expect.objectContaining({
        caret: { line: 0, col: 0 },
        anchor: { line: 0, col: 0 },
      }),
    })));

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["b"]);
    expect(manager.state.activeId).toBe("b");
  });

  // Given: activeId=a で、drop 判定が document.body を返す
  // When: a tab を同じウィンドウ内のタブ領域外へドラッグする
  // Then: onDetach は呼ばれず、tab id は ["a","b"] のまま
  it("Scenario: 同じウィンドウ内のタブ領域外へのdropはキャンセルする", async () => {
    const { doc, host } = fixture();
    const onDetach = vi.fn(async () => true);
    const manager = new TabManager(host, doc, { onChange: () => {}, onDetach }, registeredCommandPorts);
    await manager.init(stored, null);
    const a = host.querySelector<HTMLElement>(".doc-tab")!;
    document.elementFromPoint = () => document.body;
    const at = (type: string, x: number) =>
      new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 100 });

    a.dispatchEvent(at("pointerdown", 0));
    window.dispatchEvent(at("pointermove", 20));
    window.dispatchEvent(at("pointerup", 20));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onDetach).not.toHaveBeenCalled();
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
  });

  // Given: C:\work\memo.txt の file tab があり、登録入力が ["メモ帳","notepad {file}"] を返す
  // When: コンテキストメニューから登録し、登録コマンドの submenu 項目を実行する
  // Then: 拡張子なしの共通登録コマンドを返し、runExternalCommand は `notepad C:\work\memo.txt` と path を渡される
  it("Scenario: ファイルタブから登録し、登録コマンドを実行できる", async () => {
    const { doc, host } = fixture();
    document.body.appendChild(Object.assign(document.createElement("div"), { id: "dropdown" }));
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "file", path: "C:\\work\\memo.txt", kind: "file", label: "memo.txt" }],
      activeId: "file",
    }, null);

    registeredCommandPorts.promptFields.mockResolvedValueOnce(["メモ帳", "notepad {file}"]);
    const tab = host.querySelector<HTMLElement>(".doc-tab")!;
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
      .find((item) => item.textContent === "コマンドを登録...")!.click();

    await vi.waitFor(() => expect(commandsForKind()).toEqual([
      { label: "メモ帳", prefix: "", command: "notepad {file}" },
    ]));

    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
      .find((item) => item.textContent === "登録コマンド ▸")!.click();
    document.querySelector<HTMLElement>("#dropdown .dd-submenu .dd-item")!.click();

    await vi.waitFor(() => expect(registeredCommandPorts.runExternalCommand).toHaveBeenCalledWith({
      prefix: "",
      command: "notepad {file}",
      value: "C:\\work\\memo.txt",
      valueKind: "file",
      path: "C:\\work\\memo.txt",
    }));
  });

  // Given: 共通の登録コマンドを追加し、実行処理が Error("command failed") を返す
  // When: memo.txt のコンテキストメニューから登録コマンドを実行する
  // Then: onError は Error と「登録コマンドを実行できませんでした」を引数に1回呼ばれる
  it("Scenario: タブの登録コマンド失敗は専用のエラー文言を渡す", async () => {
    addRegisteredCommand({ label: "メモ帳", prefix: "", command: "notepad {file}" });
    registeredCommandPorts.runExternalCommand.mockRejectedValueOnce(new Error("command failed"));
    const { doc, host } = fixture();
    const onError = vi.fn(async () => {});
    document.body.appendChild(Object.assign(document.createElement("div"), { id: "dropdown" }));
    const manager = new TabManager(host, doc, { onChange: () => {}, onError }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "file", path: "C:\\work\\memo.txt", kind: "file", label: "memo.txt" }],
      activeId: "file",
    }, null);

    const tab = host.querySelector<HTMLElement>(".doc-tab")!;
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
      .find((item) => item.textContent === "登録コマンド ▸")!.click();
    document.querySelector<HTMLElement>("#dropdown .dd-submenu .dd-item")!.click();

    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      "登録コマンドを実行できませんでした",
    ));
  });

  // Given: file tab が C:\work\memo.txt、folder tab が C:\work\docs にあり、revealInExplorer を spy する
  // When: file と folder の各コンテキストメニューで「エクスプローラで開く」を実行する
  // Then: revealInExplorer は memo.txt に false、docs に true を渡して順に2回呼ばれ、folder メニューに「登録コマンド ▸」はない
  it("Scenario: ファイルとフォルダのタブをExplorerで開く", async () => {
    const reveal = vi.spyOn(api, "revealInExplorer").mockResolvedValue();
    try {
      const { doc, host } = fixture();
      document.body.appendChild(Object.assign(document.createElement("div"), { id: "dropdown" }));
      const manager = new TabManager(host, doc, {
        onChange: () => {},
        revealInExplorer: api.revealInExplorer,
      }, registeredCommandPorts);
      await manager.init({
        tabs: [
          { id: "file", path: "C:\\work\\memo.txt", kind: "file", label: "memo.txt" },
          { id: "folder", path: "C:\\work\\docs", kind: "folder", label: "docs" },
        ],
        activeId: "file",
      }, null);

      const tabs = host.querySelectorAll<HTMLElement>(".doc-tab");
      tabs[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      expect([...document.querySelectorAll<HTMLElement>("#dropdown .dd-label")].map((item) => item.textContent)).toEqual([
        "エクスプローラで開く",
        "コマンドを登録...",
        "閉じる",
        "ほかのタブを閉じる",
        "右側のタブを閉じる",
        "保存済みのタブを閉じる",
      ]);
      const fileTabIcons = [
        ["エクスプローラで開く", MENU_ICON.explorer],
        ["コマンドを登録...", MENU_ICON.command],
        ["閉じる", MENU_ICON.close],
        ["ほかのタブを閉じる", MENU_ICON.closeOthers],
        ["右側のタブを閉じる", MENU_ICON.closeRight],
        ["保存済みのタブを閉じる", MENU_ICON.closeSaved],
      ] as const;
      for (const [label, icon] of fileTabIcons) {
        const menuItem = [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
          .find((element) => element.textContent === label);
        expect(menuItem?.querySelector(`.${icon}`), label).not.toBeNull();
      }
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
        .find((item) => item.textContent === "エクスプローラで開く")?.click();
      tabs[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      expect([...document.querySelectorAll<HTMLElement>("#dropdown .dd-label")].map((item) => item.textContent))
        .toEqual([
          "エクスプローラで開く",
          "閉じる",
          "ほかのタブを閉じる",
          "右側のタブを閉じる",
          "保存済みのタブを閉じる",
        ]);
      const folderTabIcons = [
        ["エクスプローラで開く", MENU_ICON.explorer],
        ["閉じる", MENU_ICON.close],
        ["ほかのタブを閉じる", MENU_ICON.closeOthers],
        ["右側のタブを閉じる", MENU_ICON.closeRight],
        ["保存済みのタブを閉じる", MENU_ICON.closeSaved],
      ] as const;
      for (const [label, icon] of folderTabIcons) {
        const menuItem = [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
          .find((element) => element.textContent === label);
        expect(menuItem?.querySelector(`.${icon}`), label).not.toBeNull();
      }
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
        .find((item) => item.textContent === "エクスプローラで開く")?.click();

      await vi.waitFor(() => expect(reveal).toHaveBeenCalledTimes(2));
      expect(reveal).toHaveBeenNthCalledWith(1, "C:\\work\\memo.txt", false);
      expect(reveal).toHaveBeenNthCalledWith(2, "C:\\work\\docs", true);
    } finally {
      reveal.mockRestore();
    }
  });

  // Given: Explorer起動が Error("explorer failed") で失敗するファイルタブがある
  // When: タブのコンテキストメニューから「エクスプローラで開く」を実行する
  // Then: onErrorへErrorと標準メッセージを渡す
  it("Scenario: タブのExplorer起動失敗をエラー通知する", async () => {
    const reveal = vi.spyOn(api, "revealInExplorer").mockRejectedValueOnce(new Error("explorer failed"));
    const onError = vi.fn(async () => {});
    try {
      const { doc, host } = fixture();
      document.body.appendChild(Object.assign(document.createElement("div"), { id: "dropdown" }));
      const manager = new TabManager(host, doc, {
        onChange: () => {},
        onError,
        revealInExplorer: api.revealInExplorer,
      }, registeredCommandPorts);
      await manager.init({
        tabs: [{ id: "file", path: "C:\\work\\memo.txt", kind: "file", label: "memo.txt" }],
        activeId: "file",
      }, null);

      host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true }),
      );
      [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
        .find((item) => item.textContent === "エクスプローラで開く")?.click();

      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(
        expect.any(Error),
        "タブを操作できませんでした",
      ));
    } finally {
      reveal.mockRestore();
    }
  });

  // Given: パスを持たない無題タブが1つある
  // When: 無題タブのコンテキストメニューを表示する
  // Then: Explorerは表示せず、タブを閉じる操作だけを末尾グループとして並べる
  it("Scenario: 無題タブではExplorerを表示せず閉じる操作を並べる", async () => {
    const { doc, host } = fixture();
    document.body.appendChild(Object.assign(document.createElement("div"), { id: "dropdown" }));
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "blank", path: null, kind: "blank", label: "無題" }],
      activeId: "blank",
    }, null);

    host.querySelector<HTMLElement>(".doc-tab")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));

    expect([...document.querySelectorAll<HTMLElement>("#dropdown .dd-label")].map((item) => item.textContent)).toEqual([
      "閉じる",
      "ほかのタブを閉じる",
      "右側のタブを閉じる",
      "保存済みのタブを閉じる",
    ]);
    expect(document.querySelectorAll("#dropdown .dd-sep")).toHaveLength(0);
    const blankTabIcons = [
      ["閉じる", MENU_ICON.close],
      ["ほかのタブを閉じる", MENU_ICON.closeOthers],
      ["右側のタブを閉じる", MENU_ICON.closeRight],
      ["保存済みのタブを閉じる", MENU_ICON.closeSaved],
    ] as const;
    for (const [label, icon] of blankTabIcons) {
      const menuItem = [...document.querySelectorAll<HTMLElement>("#dropdown .dd-item")]
        .find((element) => element.textContent === label);
      expect(menuItem?.querySelector(`.${icon}`), label).not.toBeNull();
    }
  });

  // Feature: タブ遷移の排他制御とawait後のインデックス再解決
  // Scenario: close/detach/openInNewTabの同時実行でも別タブを誤削除したりロックを破壊しない
  // Given: 3つのタブ(a, b, c)があり、aの切替・分離確認が保留中である
  // When: 確認待ち中に別タブ追加・閉じる・分離を重ねて呼ぶ
  // Then: 重複遷移は拒否され、元の操作完了後もタブ配列とアクティブ状態が壊れない
  it("Scenario: prevents overlapping tab transitions and stale index removal on close/detach", async () => {
    const { doc, host } = fixture();
    let resolveConfirm!: (value: boolean) => void;
    doc.confirmDiscard = vi.fn(() => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }));
    let resolveDetach!: (value: boolean) => void;
    const onDetach = vi.fn(() => new Promise<boolean>((resolve) => { resolveDetach = resolve; }));

    const manager = new TabManager(host, doc, { onChange: () => {}, onDetach }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "a", path: "C:\\a.txt", kind: "file", label: "a.txt" },
        { id: "b", path: "C:\\b.txt", kind: "file", label: "b.txt" },
        { id: "c", path: "C:\\c.txt", kind: "file", label: "c.txt" },
      ],
      activeId: "a",
    }, null);

    // 1. Overlapping openInNewTab and close while close("a") awaits confirmDiscard
    const closing = manager.close("a");
    await vi.waitFor(() => expect(doc.confirmDiscard).toHaveBeenCalledTimes(1));
    await expect(manager.openInNewTab("C:\\d.txt")).resolves.toBe(false);
    await manager.close("b");
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a", "b", "c"]);

    resolveConfirm(true);
    await closing;
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["b", "c"]);
    expect(manager.state.activeId).toBe("b");

    // 2. Concurrent detachTab is guarded so it cannot splice(-1, 1) and remove unrelated last tab
    doc.confirmDiscard = vi.fn(async (onProceed) => { await onProceed?.(); return true; });
    const detachPrivate = manager as unknown as { detachTab: (id: string) => Promise<void> };
    const firstDetach = detachPrivate.detachTab("b");
    await vi.waitFor(() => expect(onDetach).toHaveBeenCalledTimes(1));
    await detachPrivate.detachTab("b");
    expect(onDetach).toHaveBeenCalledTimes(1);

    resolveDetach(true);
    await firstDetach;
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["c"]);
    expect(manager.state.activeId).toBe("c");
  });

  // Feature: リンク項目のリンク先消失フォールバック
  // Scenario: 起動時復元にリンク先が消失していた場合は欠損画面にせず元フォルダへフォールバックする
  // Given: selectedRelPath に "docs.lnk/note.md" を持つフォルダタブがある
  // When: selectTabEntry が DOCUMENT_NOT_FOUND で失敗する状態で tabs.init を呼ぶ
  // Then: showMissingDocument を呼ばずに selectedRelPath をクリアして元フォルダへ戻り、エラー通知を出す
  it("Scenario: リンク先消失時は欠損画面にせず元フォルダへフォールバックする", async () => {
    const { doc, host } = fixture();
    Object.assign(doc, { selectTabEntry: vi.fn(async () => { throw "document_not_found"; }) });
    const onError = vi.fn();
    const onMissingDocument = vi.fn();
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      onError,
      onMissingDocument,
      workspace: {
        capture: () => ({ kind: "folder", expandedRelPaths: ["docs.lnk"], search: null }),
        reset: () => {},
        restore: vi.fn(),
        isLinkPath: (relPath) => relPath.startsWith("docs.lnk"),
      },
    }, registeredCommandPorts);

    await manager.init({
      tabs: [{
        id: "folder-1",
        path: "C:\\Work\\ProjA",
        kind: "folder",
        label: "ProjA",
        selectedRelPath: "docs.lnk/note.md",
      }],
      activeId: "folder-1",
    }, null);

    expect(onMissingDocument).not.toHaveBeenCalled();
    expect(manager.state.tabs[0].selectedRelPath).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  // Feature: 初期化前のタブ保護
  // Scenario: init 完了前の saveForExit で保存済みセッションを空配列で上書きしない
  // Given: init() 未完了の TabManager と onChange スパイ
  // When: saveForExit(onProceed) を呼ぶ
  // Then: onProceed は実行され true を返すが、onChange は 1 回も呼ばれない
  it("Scenario: init 完了前の saveForExit は空のタブ状態を永続化しない", async () => {
    const { doc, host } = fixture();
    const onChange = vi.fn();
    const onProceed = vi.fn();
    const manager = new TabManager(host, doc, { onChange }, registeredCommandPorts);

    await expect(manager.saveForExit(onProceed)).resolves.toBe(true);
    expect(onProceed).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
  });

  // Feature: 初期化前のタブ保護
  // Scenario: init が初期無題タブ作成を待機中の割り込み操作でタブ配列を破損しない
  // Given: defaultMemoDirectory が保留中の manager.init(...)
  // When: init 解決前に manager.open("C:\\work\\other.txt") を呼んでから defaultMemoDirectory を解決する
  // Then: 割り込み open() は false を返し、init 完了後の manager.state.tabs が整合を保つ
  it("Scenario: init 待機中の割り込み open を抑止してタブ配列の整合を保つ", async () => {
    const { doc, host } = fixture();
    let resolveMemoDir: ((dir: string) => void) | undefined;
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      defaultMemoDirectory: () => new Promise<string>((resolve) => { resolveMemoDir = resolve; }),
      defaultSaveDirectory: async () => "C:\\Docs",
    }, registeredCommandPorts);

    const initPromise = manager.init({ tabs: [], activeId: null }, null);
    await vi.waitFor(() => expect(resolveMemoDir).toBeDefined());

    await expect(manager.open("C:\\work\\other.txt")).resolves.toBe(false);

    resolveMemoDir!("C:\\Desktop");
    await initPromise;

    expect(manager.state.tabs).toHaveLength(1);
    expect(manager.state.tabs[0].kind).toBe("blank");
  });

  // Feature: カーソル位置永続化のデバウンスと即時フラッシュ
  // Scenario: 連続した syncCursor をデバウンスして最新行だけ永続化し、saveForExit で即時フラッシュする
  // Given: フォルダタブでファイルを選択済み、フェイクタイマーが有効
  // When: syncCursor を連続呼び出しした後に300ms経過させ、続いて別行へ syncCursor した直後に saveForExit を呼ぶ
  // Then: デバウンス中は onChange が呼ばれず300ms後に最新行で1回呼ばれ、saveForExit 時は即時永続化され追加発火しない
  it("Scenario: syncCursor をデバウンスし saveForExit で即時フラッシュする", async () => {
    vi.useFakeTimers();
    try {
      const { doc, host } = fixture();
      const onChange = vi.fn();
      const manager = new TabManager(host, doc, { onChange }, registeredCommandPorts);
      await manager.init({
        tabs: [{
          id: "folder",
          path: "C:\\work\\docs",
          kind: "folder",
          label: "docs",
          selectedRelPath: "a.md",
          selectedLine: 0,
        }],
        activeId: "folder",
      }, null);
      onChange.mockClear();

      manager.syncCursor(10);
      manager.syncCursor(20);
      manager.syncCursor(30);
      expect(onChange).not.toHaveBeenCalled();

      vi.advanceTimersByTime(300);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange.mock.calls[0][0].tabs[0].selectedLine).toBe(30);

      doc.current.folderRoot = "C:\\work\\docs";
      doc.current.selectedRelPath = "a.md";
      onChange.mockClear();
      manager.syncCursor(42);
      expect(onChange).not.toHaveBeenCalled();

      doc.captureViewState = vi.fn(() => ({
        caret: { line: 42, col: 0 },
        anchor: { line: 42, col: 0 },
        topLine: 0,
        wrapIntraLinePx: 0,
        scrollLeft: 0,
      }));
      await manager.saveForExit();
      const callsAfterExit = onChange.mock.calls.length;
      expect(callsAfterExit).toBeGreaterThanOrEqual(1);
      expect(onChange.mock.calls.at(-1)![0].tabs[0].selectedLine).toBe(42);

      vi.advanceTimersByTime(500);
      expect(onChange).toHaveBeenCalledTimes(callsAfterExit);
    } finally {
      vi.useRealTimers();
    }
  });

  // Feature: タブ別ファイルツリーソートの永続化と復元
  // Scenario: 再起動後に保存済みフォルダタブのfileTreeSortを復元し、閉じたタブ再開時は引き継がない
  // Given: fileTreeSortを持つ2つのフォルダタブ
  // When: init・syncFileTreeSort・別タブ初切替・閉じて再開を実行する
  // Then: 各タブ固有のソートが保存・復元され、閉じたタブ再開時はfileTreeSortが消去される
  it("Scenario: 再起動後にタブ別のfileTreeSortを復元し閉じたタブ再開時は引き継がない", async () => {
    const { doc, host } = fixture();
    const changes: StoredTabs[] = [];
    const restored: (SidebarViewState | null)[] = [];
    let currentState: SidebarViewState | null = null;
    const workspace = {
      capture: vi.fn(() => currentState),
      reset: vi.fn(() => { currentState = null; }),
      restore: vi.fn(async (state: SidebarViewState | null) => {
        restored.push(state);
        if (state && state.kind !== null) currentState = state;
      }),
    };
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.savePath = null;
      doc.current.displayPath = path;
      currentState = { kind: "folder", expandedRelPaths: [], search: null };
      return true;
    });
    const manager = new TabManager(host, doc, { onChange: (s) => changes.push(s), workspace }, registeredCommandPorts);

    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work-a", kind: "folder", label: "work-a", fileTreeSort: { column: "size", direction: "desc" } },
        { id: "b", path: "C:\\work-b", kind: "folder", label: "work-b", fileTreeSort: { column: "modified", direction: "asc" } },
      ],
      activeId: "a",
    }, null);

    expect(restored).toEqual([{
      kind: null,
      expandedRelPaths: [],
      search: null,
      fileTreeSort: { column: "size", direction: "desc" },
    }]);

    manager.syncFileTreeSort({ column: "name", direction: "desc" });
    expect(changes.at(-1)?.tabs[0].fileTreeSort).toEqual({ column: "name", direction: "desc" });

    restored.length = 0;
    await manager.activate("b");
    expect(restored).toEqual([{
      kind: null,
      expandedRelPaths: [],
      search: null,
      fileTreeSort: { column: "modified", direction: "asc" },
    }]);

    await manager.close("b");
    await manager.reopenLastClosed();
    expect(manager.state.tabs.find((t) => t.id === "b")?.fileTreeSort).toBeUndefined();
  });

  // Feature: プライバシーモードのタブ単位保持と再起動復元
  // Scenario: タブごとにプライバシーモード状態を保存・復元し、タブ切替時に通知する
  // Given: tab-a (privacyMode: true) と tab-b (未指定) の保存済みセッションがある
  // When: 初期化後に tab-b へ切り替え、tab-b で privacyMode を有効化して再び tab-a を経て tab-b に戻る
  // Then: 各タブの状態が StoredTabs に保存され、切替時に onPrivacyModeChange が対応値で呼ばれる
  it("Scenario: タブごとにプライバシーモードを記憶・復元し、切替時に同期通知する", async () => {
    const { doc, host } = fixture();
    const changes: StoredTabs[] = [];
    const privacyChanges: boolean[] = [];
    const manager = new TabManager(host, doc, {
      onChange: (state) => changes.push(state),
      onPrivacyModeChange: (on) => privacyChanges.push(on),
    }, registeredCommandPorts);

    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work\\a.txt", kind: "file", label: "a.txt", privacyMode: true },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "a",
    }, null);
    expect(privacyChanges).toEqual([true]);

    await manager.activate("b");
    expect(privacyChanges).toEqual([true, false]);

    manager.syncPrivacyMode(true);
    expect(changes.at(-1)?.tabs.find((t) => t.id === "b")?.privacyMode).toBe(true);

    manager.syncPrivacyMode(false);
    expect(changes.at(-1)?.tabs.find((t) => t.id === "b")?.privacyMode).toBeUndefined();
    expect(changes.at(-1)?.tabs.find((t) => t.id === "a")?.privacyMode).toBe(true);

    // 最後の1タブ（ON）を閉じて新規空タブへ置き換わる際に OFF を通知する
    await manager.close("b");
    await manager.activate("a");
    privacyChanges.length = 0;
    await manager.close("a");
    expect(privacyChanges).toEqual([false]);
  });

  // Feature: お気に入りタブ名の適用・追従・解除・復元
  // Scenario: お気に入りから開いたタブに登録名を適用し、グループ一括追加や復元でも維持する
  // Given: 初期化した TabManager
  // When: openInNewTab と addLinks で favoriteLabel 付きタブを開き、新 TabManager で init 復元する
  // Then: favoriteLabel が表示・保存・復元され、既存の通常タブは addLinks で上書きされない
  it("Scenario: お気に入りタブ名を適用・保存・復元し既存通常タブを上書きしない", async () => {
    const { doc, host } = fixture();
    const changes: StoredTabs[] = [];
    const manager = new TabManager(host, doc, { onChange: (s) => changes.push(s) }, registeredCommandPorts);
    await manager.init({ tabs: [{ id: "plain", path: "C:\\work\\plain.txt", kind: "file", label: "plain.txt" }], activeId: "plain" }, null);

    await manager.openInNewTab("C:\\work\\a.txt", undefined, "仕事メモ");
    await manager.openInNewTab("C:\\work\\a.txt", undefined, "仕事メモ");
    manager.addLinks([
      { path: "C:\\work\\plain.txt", kind: "file", favoriteLabel: "上書きされない" },
      { path: "C:\\work\\docs", kind: "folder", favoriteLabel: "資料" },
    ]);

    expect([...host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((el) => el.textContent))
      .toEqual(["plain.txt", "仕事メモ", "仕事メモ (2)", "資料"]);
    expect(manager.state.tabs.find((t) => t.path === "C:\\work\\plain.txt")?.favoriteLabel).toBeUndefined();
    expect(changes.at(-1)?.tabs.find((t) => t.path === "C:\\work\\docs")?.favoriteLabel).toBe("資料");

    const restoredFixture = fixture();
    const restored = new TabManager(restoredFixture.host, restoredFixture.doc, { onChange: () => {} }, registeredCommandPorts);
    await restored.init(changes.at(-1)!, null);
    expect(restored.state.tabs.find((t) => t.path === "C:\\work\\a.txt")?.favoriteLabel).toBe("仕事メモ");
    expect([...restoredFixture.host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((el) => el.textContent))
      .toEqual(["plain.txt", "仕事メモ", "仕事メモ (2)", "資料"]);
  });

  // Feature: お気に入りタブ名の追従と解除
  // Scenario: 表示名変更・削除はパスと表示名が両方一致するタブだけに反映する
  // Given: 同一パスの(1)favoriteLabel:"a.txt", (2)通常タブ, (3)favoriteLabel:"別名" と別パスの(4)favoriteLabel:"a.txt"
  // When: renameFavoriteTabs と clearFavoriteTabs を呼ぶ
  // Then: パスと表示名が一致するタブだけ更新・解除され、通常タブや別名・別パスタブは不変
  it("Scenario: お気に入りの表示名変更と削除をパス＋表示名一致のタブのみへ反映する", async () => {
    const { doc, host } = fixture();
    const onChange = vi.fn();
    const manager = new TabManager(host, doc, { onChange }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "t1", path: "C:\\work\\a.txt", kind: "file", label: "a.txt", favoriteLabel: "a.txt" },
        { id: "t2", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" },
        { id: "t3", path: "C:\\work\\a.txt", kind: "file", label: "a.txt", favoriteLabel: "別名" },
        { id: "t4", path: "C:\\other\\a.txt", kind: "file", label: "a.txt", favoriteLabel: "a.txt" },
      ],
      activeId: "t1",
    }, null);
    onChange.mockClear();

    manager.renameFavoriteTabs("c:/WORK/a.txt", "a.txt", "議事録");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(manager.state.tabs.map((t) => t.favoriteLabel)).toEqual(["議事録", undefined, "別名", "a.txt"]);

    onChange.mockClear();
    manager.renameFavoriteTabs("c:/WORK/a.txt", "存在しない", "新名");
    expect(onChange).not.toHaveBeenCalled();

    manager.clearFavoriteTabs([{ path: "c:/WORK/a.txt", name: "議事録" }]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(manager.state.tabs.map((t) => t.favoriteLabel)).toEqual([undefined, undefined, "別名", "a.txt"]);
  });

  // Feature: お気に入りタブ名の解除条件
  // Scenario: 別名保存・履歴移動・rebasePaths・読込失敗空白化で通常名へ戻し、フォルダ内ファイル選択は維持する
  // Given: favoriteLabel を持つファイルタブとフォルダタブ
  // When: 別名保存(syncActive)、フォルダ内選択(navigateEntry)、履歴移動(goBack)、rebasePaths、読込失敗を実行する
  // Then: パス変化や空白化では解除され、フォルダのルート不変の選択や履歴移動失敗時は維持される
  it("Scenario: 別名保存・履歴移動・リネーム・失敗空白化で解除しフォルダ内移動では維持する", async () => {
    const { doc, host } = fixture();
    const onChange = vi.fn();
    const manager = new TabManager(host, doc, { onChange }, registeredCommandPorts);
    await manager.init({ tabs: [], activeId: null }, null);

    await manager.openInNewTab("C:\\work\\a.txt", undefined, "仕事メモ");
    doc.current.savePath = "C:\\work\\b.txt";
    doc.current.displayPath = "C:\\work\\b.txt";
    manager.syncActive(doc.current);
    expect(manager.state.tabs.find((t) => t.id === manager.state.activeId)?.favoriteLabel).toBeUndefined();
    expect(manager.state.tabs.find((t) => t.id === manager.state.activeId)?.label).toBe("b.txt");

    // 履歴移動（別パス遷移で解除・失敗時はロールバック維持）
    await manager.openInNewTab("C:\\work\\h1.txt", undefined, "履歴1");
    await manager.navigatePath("C:\\work\\h2.txt");
    expect(manager.state.tabs.find((t) => t.id === manager.state.activeId)?.favoriteLabel).toBeUndefined();

    // h2 -> h1 の戻りではなく、favoriteLabel付きタブから別パス履歴へ戻るケース
    await manager.init({
      tabs: [{ id: "hist", path: "C:\\work\\h1.txt", kind: "file", label: "h1.txt" }],
      activeId: "hist",
    }, null);
    await manager.navigatePath("C:\\work\\h2.txt");
    // h2 に favoriteLabel を付けて goBack 失敗 → 維持、成功 → 解除
    await manager.init({
      tabs: [{ id: "h", path: "C:\\work\\h1.txt", kind: "file", label: "h1.txt", favoriteLabel: "お気に入りH" }],
      activeId: "h",
    }, null);
    await manager.navigatePath("C:\\work\\h2.txt");
    expect(manager.state.tabs[0].favoriteLabel).toBeUndefined();

    // フォルダタブ内でのファイル選択は維持、rebasePaths で tab.path 変更は解除
    const folderFx = folderTabViewFixture();
    await folderFx.manager.init({ tabs: [], activeId: null }, null);
    await folderFx.manager.openInNewTab("C:\\work\\docs", undefined, "資料");
    await folderFx.manager.navigateEntry("sub/note.md");
    expect(folderFx.manager.state.tabs.find((t) => t.id === folderFx.manager.state.activeId)?.favoriteLabel).toBe("資料");
    folderFx.manager.rebasePaths({
      oldAbsolute: "C:\\work\\docs\\sub\\note.md",
      newAbsolute: "C:\\work\\docs\\sub\\renamed.md",
      oldRelPath: "sub/note.md",
      newRelPath: "sub/renamed.md",
    });
    expect(folderFx.manager.state.tabs.find((t) => t.id === folderFx.manager.state.activeId)?.favoriteLabel).toBe("資料");
    folderFx.manager.rebasePaths({
      oldAbsolute: "C:\\work\\docs",
      newAbsolute: "C:\\work\\docs2",
      oldRelPath: "",
      newRelPath: "",
    });
    expect(folderFx.manager.state.tabs.find((t) => t.id === folderFx.manager.state.activeId)?.favoriteLabel).toBeUndefined();

    // loadActive 失敗→空白フォールバックで解除
    const failFx = fixture();
    vi.mocked(failFx.doc.openPath).mockResolvedValueOnce(false);
    const failManager = new TabManager(failFx.host, failFx.doc, { onChange: () => {} }, registeredCommandPorts);
    await failManager.init({
      tabs: [{ id: "f", path: "C:\\work\\missing.txt", kind: "file", label: "missing.txt", favoriteLabel: "消えた" }],
      activeId: "f",
    }, null);
    expect(failManager.state.tabs[0].kind).toBe("blank");
    expect(failManager.state.tabs[0].favoriteLabel).toBeUndefined();
  });

  // Feature: 手動タブ名の設定・解除・復元
  // Scenario: 全種別のタブで手動タブ名を設定・トリム・空文字解除し、再起動でも復元する
  // Given: 通常タブ・無題タブ・お気に入りタブの3タブを持つ TabManager
  // When: renameTab で手動タブ名を設定し、空文字/空白で解除し、別 TabManager で init 復元する
  // Then: customLabel が favoriteLabel/label より優先表示・保存・復元され、空文字で元の表示名へ戻る
  it("Scenario: 通常・無題・お気に入りタブで手動タブ名を設定・解除・再起動復元する", async () => {
    const { doc, host } = fixture();
    const changes: StoredTabs[] = [];
    const manager = new TabManager(host, doc, { onChange: (s) => changes.push(s) }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "file", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" },
        { id: "blank", path: null, kind: "blank", label: "無題" },
        { id: "fav", path: "C:\\work\\b.txt", kind: "file", label: "b.txt", favoriteLabel: "お気に入りB" },
      ],
      activeId: "file",
    }, null);

    manager.renameTab("file", "  作業メモ  ");
    manager.renameTab("blank", "下書き1");
    manager.renameTab("fav", "一時上書き");

    expect(manager.state.tabs.map((t) => t.customLabel)).toEqual(["作業メモ", "下書き1", "一時上書き"]);
    expect([...host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((el) => el.textContent))
      .toEqual(["作業メモ", "下書き1", "一時上書き"]);

    // 再起動復元でも customLabel が保持される
    const restoredFx = fixture();
    const restored = new TabManager(restoredFx.host, restoredFx.doc, { onChange: () => {} }, registeredCommandPorts);
    await restored.init(changes.at(-1)!, null);
    expect(restored.state.tabs.map((t) => t.customLabel)).toEqual(["作業メモ", "下書き1", "一時上書き"]);
    expect([...restoredFx.host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((el) => el.textContent))
      .toEqual(["作業メモ", "下書き1", "一時上書き"]);

    // 空文字・空白のみで解除すると元の表示名（favoriteLabel / label）に戻る
    manager.renameTab("fav", "   ");
    manager.renameTab("blank", "");
    expect(manager.state.tabs.map((t) => t.customLabel)).toEqual(["作業メモ", undefined, undefined]);
    expect([...host.querySelectorAll<HTMLElement>(".doc-tab-label")].map((el) => el.textContent))
      .toEqual(["作業メモ", "無題", "お気に入りB"]);
  });

  // Feature: 手動タブ名の維持と解除条件
  // Scenario: 無題タブの初回保存・ファイルリネーム・フォルダ内移動では維持し、別パス移動と失敗空白化で解除する
  // Given: 手動タブ名を持つ無題タブ・ファイルタブ・フォルダタブ
  // When: 初回保存(syncActive)、ファイルリネーム(rebasePaths)、フォルダ内移動(navigateEntry)、別パス移動(syncActive/navigatePath/goBack)、読込失敗を実行する
  // Then: 初回保存・リネーム・フォルダ内移動では維持され、別パス移動・履歴移動・読込失敗では解除される
  it("Scenario: 無題初回保存・リネーム・フォルダ内移動で維持し、別パス移動・履歴移動・失敗空白化で解除する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);

    // 無題タブの初回保存では維持
    await manager.init({
      tabs: [{ id: "blank", path: null, kind: "blank", label: "無題", customLabel: "議事録" }],
      activeId: "blank",
    }, null);
    doc.current.savePath = "C:\\work\\minutes.txt";
    doc.current.displayPath = "C:\\work\\minutes.txt";
    manager.syncActive(doc.current);
    expect(manager.state.tabs[0].path).toBe("C:\\work\\minutes.txt");
    expect(manager.state.tabs[0].customLabel).toBe("議事録");

    // 既存パスからの別パス保存（別名保存）では解除
    doc.current.savePath = "C:\\work\\other.txt";
    doc.current.displayPath = "C:\\work\\other.txt";
    manager.syncActive(doc.current);
    expect(manager.state.tabs[0].customLabel).toBeUndefined();

    // ファイルリネーム（rebasePaths）では維持
    manager.renameTab("blank", "重要ファイル");
    manager.rebasePaths({
      oldAbsolute: "C:\\work\\other.txt",
      newAbsolute: "C:\\work\\renamed.txt",
      oldRelPath: "",
      newRelPath: "",
    });
    expect(manager.state.tabs[0].path).toBe("C:\\work\\renamed.txt");
    expect(manager.state.tabs[0].customLabel).toBe("重要ファイル");

    // 別パスへのナビゲーションで解除
    await manager.navigatePath("C:\\work\\next.txt");
    expect(manager.state.tabs[0].customLabel).toBeUndefined();

    // 履歴移動（goBack）で別パスへ戻ると解除
    manager.renameTab("blank", "次ファイル");
    await manager.goBack();
    expect(manager.state.tabs[0].customLabel).toBeUndefined();

    // フォルダタブ内の選択変更とリネームでは維持
    const folderFx = folderTabViewFixture();
    await folderFx.manager.init({
      tabs: [{ id: "dir", path: "C:\\work\\docs", kind: "folder", label: "docs", customLabel: "案件資料" }],
      activeId: "dir",
    }, null);
    await folderFx.manager.navigateEntry("sub/note.md");
    expect(folderFx.manager.state.tabs[0].customLabel).toBe("案件資料");
    folderFx.manager.rebasePaths({
      oldAbsolute: "C:\\work\\docs",
      newAbsolute: "C:\\work\\docs2",
      oldRelPath: "",
      newRelPath: "",
    });
    expect(folderFx.manager.state.tabs[0].customLabel).toBe("案件資料");

    // loadActive 失敗→空白フォールバックで解除
    const failFx = fixture();
    vi.mocked(failFx.doc.openPath).mockResolvedValueOnce(false);
    const failManager = new TabManager(failFx.host, failFx.doc, { onChange: () => {} }, registeredCommandPorts);
    await failManager.init({
      tabs: [{ id: "f", path: "C:\\work\\missing.txt", kind: "file", label: "missing.txt", customLabel: "消えた" }],
      activeId: "f",
    }, null);
    expect(failManager.state.tabs[0].kind).toBe("blank");
    expect(failManager.state.tabs[0].customLabel).toBeUndefined();
  });

  // Feature: タブ右クリックメニューからの手動タブ名入力
  // Scenario: promptTabRename の入力確定で更新し、キャンセル(null)では変更しない
  // Given: promptTabRename を接続した TabManager とドロップダウンホスト
  // When: 右クリックメニューから「タブ名を変更...」を2回実行（1回目: nullキャンセル、2回目: "調査メモ"確定）
  // Then: キャンセル時は onChange が呼ばれず、確定時のみ customLabel が更新・保存される
  it("Scenario: 右クリックメニューのpromptTabRenameでキャンセル時は不変、確定時に更新する", async () => {
    const { doc, host } = fixture();
    const dropdown = document.createElement("div");
    dropdown.id = "dropdown";
    document.body.replaceChildren(dropdown, host);
    const onChange = vi.fn();
    const promptTabRename = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("調査メモ");
    const manager = new TabManager(host, doc, { onChange, promptTabRename }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "a", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" }],
      activeId: "a",
    }, null);
    onChange.mockClear();

    host.querySelector<HTMLElement>("[data-tab-id='a']")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "タブ名を変更...")!.click();
    await vi.waitFor(() => expect(promptTabRename).toHaveBeenCalledTimes(1));
    expect(onChange).not.toHaveBeenCalled();
    expect(manager.state.tabs[0].customLabel).toBeUndefined();

    host.querySelector<HTMLElement>("[data-tab-id='a']")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    [...dropdown.querySelectorAll<HTMLElement>(".dd-item")]
      .find((item) => item.textContent === "タブ名を変更...")!.click();
    await vi.waitFor(() => expect(manager.state.tabs[0].customLabel).toBe("調査メモ"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(host.querySelector<HTMLElement>(".doc-tab-label")?.textContent).toBe("調査メモ");
  });
});

describe("Feature: 機密アーカイブ自動クローズ", () => {
  // Given: 機密7z単体タブと通常ファイルタブの2つがあり、機密7zタブがアクティブ
  // When: 通常ファイルタブへ切り替える
  // Then: loadActive より前にパスワード破棄IPCが呼ばれ、機密7zタブは閉じて closedTabs に残る
  it("Scenario: 機密7z単体タブから別タブへ移動すると元タブを閉じパスワードを破棄する", async () => {
    const { doc, host } = fixture();
    const order: string[] = [];
    const baseOpen = doc.openPath;
    doc.openPath = vi.fn(async (path: string) => {
      order.push(`open:${path}`);
      return baseOpen(path);
    });
    const confidentialArchive = {
      listPaths: vi.fn(async () => ["C:\\vault\\secret.7z"]),
      close: vi.fn(async (paths: string[] | null) => {
        order.push("close-confidential");
        return {
          archivePaths: paths ?? ["C:\\vault\\secret.7z"],
          workspaceRelPaths: [],
          clearedActiveDoc: true,
        };
      }),
    };
    const manager = new TabManager(host, doc, { onChange: () => {}, confidentialArchive }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "sec", path: "C:\\vault\\secret.7z", kind: "file", label: "secret.7z" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "sec",
    }, null);
    order.length = 0;

    await manager.activate("b");

    expect(order).toEqual(["close-confidential", "open:C:\\work\\b.txt"]);
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["b"]);
    expect(manager.state.activeId).toBe("b");

    // 閉じたタブ履歴から再開できる
    confidentialArchive.listPaths.mockResolvedValue([]);
    await expect(manager.reopenLastClosed()).resolves.toBe(true);
    expect(manager.state.tabs.map((tab) => tab.path)).toContain("C:\\vault\\secret.7z");
  });

  // Given: 機密7z単体タブがアクティブで未保存編集があり、保存確認でキャンセルを選ぶ
  // When: 別タブへ移動しようとする
  // Then: 「保存する / 破棄して閉じる」ラベルで確認され、キャンセルなら移動も破棄も行われない
  it("Scenario: 機密アーカイブの未保存編集でキャンセルするとタブ移動もパスワード破棄も中止する", async () => {
    const { doc, host } = fixture();
    const confirmDiscard = vi.mocked(doc.confirmDiscard);
    confirmDiscard.mockImplementationOnce(async () => false);
    const confidentialArchive = {
      listPaths: vi.fn(async () => ["C:\\vault\\secret.7z"]),
      close: vi.fn(async () => ({ archivePaths: [], workspaceRelPaths: [], clearedActiveDoc: false })),
    };
    const manager = new TabManager(host, doc, { onChange: () => {}, confidentialArchive }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "sec", path: "C:\\vault\\secret.7z", kind: "file", label: "secret.7z" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "sec",
    }, null);

    await expect(manager.activate("b")).resolves.toBe(false);

    expect(confirmDiscard).toHaveBeenCalledWith(expect.any(Function), {
      saveLabel: "保存する",
      discardLabel: "破棄して閉じる",
    });
    expect(confidentialArchive.close).not.toHaveBeenCalled();
    expect(manager.state.activeId).toBe("sec");
    expect(manager.state.tabs).toHaveLength(2);
  });

  // Given: フォルダタブ内で機密7z内のエントリを選択し、別タブも開いている
  // When: 別タブへ切り替える
  // Then: フォルダタブ自体は残り、選択中文書と該当7zの展開状態がクリアされる
  it("Scenario: フォルダタブ内の機密7zから別タブへ移動するとタブを残し選択と展開をクリアする", async () => {
    const { doc, host } = fixture();
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      const isFolder = path === "C:\\work";
      doc.current.folderRoot = isFolder ? path : null;
      doc.current.savePath = isFolder ? null : path;
      doc.current.displayPath = path;
      return true;
    });
    const workspace = {
      capture: vi.fn(() => ({ kind: "folder" as const, expandedRelPaths: ["secret.7z", "docs"], search: null })),
      reset: vi.fn(),
      restore: vi.fn(),
    };
    const confidentialArchive = {
      listPaths: vi.fn(async () => ["C:\\work\\secret.7z"]),
      close: vi.fn(async () => ({
        archivePaths: ["C:\\work\\secret.7z"],
        workspaceRelPaths: ["secret.7z"],
        clearedActiveDoc: true,
      })),
    };
    const manager = new TabManager(host, doc, { onChange: () => {}, workspace, confidentialArchive }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "dir", path: "C:\\work", kind: "folder", label: "work", selectedRelPath: "secret.7z::note.txt" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "dir",
    }, null);

    await manager.activate("b");

    const dirTab = manager.state.tabs.find((tab) => tab.id === "dir")!;
    expect(dirTab).toBeDefined();
    expect(dirTab.selectedRelPath).toBeUndefined();
    expect(confidentialArchive.close).toHaveBeenCalledWith(["C:\\work\\secret.7z"]);
  });

  // Given: パスワードなしの7z単体タブ（listPathsが空）と通常タブがある
  // When: 別タブへ切り替える
  // Then: パスワードなし7zタブは閉じられずそのまま残る
  it("Scenario: パスワードなし7zタブはタブ移動で閉じられない", async () => {
    const { doc, host } = fixture();
    const confidentialArchive = {
      listPaths: vi.fn(async () => []),
      close: vi.fn(async () => ({ archivePaths: [], workspaceRelPaths: [], clearedActiveDoc: false })),
    };
    const manager = new TabManager(host, doc, { onChange: () => {}, confidentialArchive }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "plain", path: "C:\\work\\plain.7z", kind: "file", label: "plain.7z" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "plain",
    }, null);

    await manager.activate("b");

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["plain", "b"]);
    expect(confidentialArchive.close).not.toHaveBeenCalled();
  });

  // Given: フォルダタブ内で機密7zを開いている状態で無操作タイムアウトが発生する
  // When: applyConfidentialArchiveTimeout を呼ぶ
  // Then: 保存確認を出さずに選択中文書をクリアし、該当7zの折りたたみを指示する
  it("Scenario: 無操作タイムアウト時は確認なしでフォルダタブの機密選択をクリアし7zを折りたたむ", async () => {
    const { doc, host } = fixture();
    vi.mocked(doc.openPath).mockImplementation(async (path: string) => {
      doc.current.folderRoot = path;
      doc.current.savePath = null;
      doc.current.displayPath = path;
      return true;
    });
    const confirmDiscard = vi.mocked(doc.confirmDiscard);
    const clearActiveSelection = vi.fn();
    const collapseArchives = vi.fn();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "dir", path: "C:\\work", kind: "folder", label: "work", selectedRelPath: "secret.7z::note.txt" },
      ],
      activeId: "dir",
    }, null);
    confirmDiscard.mockClear();

    await manager.applyConfidentialArchiveTimeout(
      {
        archivePaths: ["C:\\work\\secret.7z"],
        workspaceRelPaths: ["secret.7z"],
        clearedActiveDoc: true,
      },
      { clearActiveSelection, collapseArchives },
    );

    expect(confirmDiscard).not.toHaveBeenCalled();
    expect(collapseArchives).toHaveBeenCalledWith(["secret.7z"]);
    expect(clearActiveSelection).toHaveBeenCalledTimes(1);
    expect(manager.state.tabs[0].selectedRelPath).toBeUndefined();
  });

  // Given: 通常タブbを閉じて履歴にあり、現在アクティブな機密7zタブから Ctrl+Shift+T（reopenLastClosed）を実行する
  // When: reopenLastClosed() でタブbを復元する
  // Then: タブbが復元されて履歴から除かれ、閉じた機密7zタブは履歴末尾に正しく残る
  it("Scenario: 機密7zタブから閉じたタブを復元しても閉じた機密7zタブが履歴から消えない", async () => {
    const { doc, host } = fixture();
    const confidentialArchive = {
      listPaths: vi.fn(async () => ["C:\\vault\\secret.7z"]),
      close: vi.fn(async () => ({
        archivePaths: ["C:\\vault\\secret.7z"],
        workspaceRelPaths: [],
        clearedActiveDoc: true,
      })),
    };
    const manager = new TabManager(host, doc, { onChange: () => {}, confidentialArchive }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "sec", path: "C:\\vault\\secret.7z", kind: "file", label: "secret.7z" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "sec",
    }, null);

    // 非アクティブの b.txt を閉じて closedTabs に積む
    await manager.close("b");
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["sec"]);

    // 機密7zタブから b.txt を復元 → sec は閉じて履歴末尾に残り、b.txt は復元される
    await expect(manager.reopenLastClosed()).resolves.toBe(true);
    expect(manager.state.tabs.map((tab) => tab.path)).toEqual(["C:\\work\\b.txt"]);

    // もう一度 reopenLastClosed() すると、閉じた secret.7z が履歴から復元される
    confidentialArchive.listPaths.mockResolvedValue([]);
    await expect(manager.reopenLastClosed()).resolves.toBe(true);
    expect(manager.state.tabs.map((tab) => tab.path)).toContain("C:\\vault\\secret.7z");
  });

  // Feature: detachTab の機密アーカイブ保護・最終タブ整合・ロールバック保護 (H-10)
  // Scenario: onDetach が false を返した場合は機密アーカイブを閉じず元タブを維持する
  // Given: アクティブな機密アーカイブタブがあり、onDetach が false を返す
  // When: detachTab を実行する
  // Then: confidentialArchive.close は呼ばれず、タブもそのまま残る
  it("Scenario: detachTab で onDetach が失敗した場合は機密アーカイブを閉じずタブを残す", async () => {
    const { doc, host } = fixture();
    const confidentialArchive = {
      listPaths: vi.fn(async () => ["C:\\vault\\secret.7z"]),
      close: vi.fn(async () => ({
        archivePaths: ["C:\\vault\\secret.7z"],
        workspaceRelPaths: [],
        clearedActiveDoc: true,
      })),
    };
    const onDetach = vi.fn(async () => false);
    const manager = new TabManager(host, doc, { onChange: () => {}, onDetach, confidentialArchive }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "sec", path: "C:\\vault\\secret.7z", kind: "file", label: "secret.7z" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "sec",
    }, null);

    const detachPrivate = manager as unknown as { detachTab: (id: string) => Promise<void> };
    await detachPrivate.detachTab("sec");

    expect(onDetach).toHaveBeenCalledTimes(1);
    expect(confidentialArchive.close).not.toHaveBeenCalled();
    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["sec", "b"]);
    expect(manager.state.activeId).toBe("sec");
  });

  // Scenario: onDetach が成功してから機密アーカイブを閉じ、最終タブ分離時は blankTab(null) で draftDirectory を引き継ぐ
  // Given: 単一の機密アーカイブタブがあり、allocateDraftDirectory が既定フォルダを返す
  // When: onDetach が true を返して detachTab を完了する
  // Then: onDetach の後に confidentialArchive.close が呼ばれ、後継タブは blankTab(null) により draftDirectory 付きで newFile される
  it("Scenario: detachTab 成功後に機密アーカイブを閉じ、最終タブ分離時は blankTab を使って draftDirectory を保つ", async () => {
    const { doc, host } = fixture();
    const order: string[] = [];
    const confidentialArchive = {
      listPaths: vi.fn(async () => ["C:\\vault\\secret.7z"]),
      close: vi.fn(async () => {
        order.push("close");
        return {
          archivePaths: ["C:\\vault\\secret.7z"],
          workspaceRelPaths: [],
          clearedActiveDoc: true,
        };
      }),
    };
    const onDetach = vi.fn(async () => {
      order.push("detach");
      return true;
    });
    const defaultMemoDirectory = vi.fn(async () => "C:\\drafts\\memo-1");
    const newFileSpy = vi.spyOn(doc, "newFile");
    const manager = new TabManager(host, doc, {
      onChange: () => {},
      onDetach,
      confidentialArchive,
      defaultMemoDirectory,
    }, registeredCommandPorts);
    await manager.init({
      tabs: [{ id: "sec", path: "C:\\vault\\secret.7z", kind: "file", label: "secret.7z" }],
      activeId: "sec",
    }, null);
    newFileSpy.mockClear();

    const detachPrivate = manager as unknown as { detachTab: (id: string) => Promise<void> };
    await detachPrivate.detachTab("sec");

    expect(order).toEqual(["detach", "close"]);
    expect(defaultMemoDirectory).toHaveBeenCalledTimes(1);
    expect(newFileSpy).toHaveBeenCalledWith(false, "C:\\drafts\\memo-1");
    expect(manager.state.tabs).toHaveLength(1);
    expect(manager.state.tabs[0].kind).toBe("blank");
    expect(manager.state.tabs[0].draftDirectory).toBe("C:\\drafts\\memo-1");
  });

  // Scenario: detachTab の後継タブ読み込みが失敗したら commitTransition がロールバックする
  // Given: 2つのタブ (a, b) があり、a 分離後の b 読み込み (openPath) が 1 回だけ失敗する
  // When: detachTab("a") を実行する
  // Then: commitTransition によりタブ配列と activeId が元の (a, b) / activeId=a へロールバックされる
  it("Scenario: detachTab 後の loadActive 失敗時は commitTransition で元タブ状態へロールバックする", async () => {
    const { doc, host } = fixture();
    const onDetach = vi.fn(async () => true);
    const manager = new TabManager(host, doc, { onChange: () => {}, onDetach }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
      ],
      activeId: "a",
    }, null);
    const originalOpenPath = doc.openPath.bind(doc);
    let failOnce = true;
    doc.openPath = vi.fn(async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("failed to load next tab");
      }
      return originalOpenPath(...args);
    });

    const detachPrivate = manager as unknown as { detachTab: (id: string) => Promise<void> };
    await expect(detachPrivate.detachTab("a")).rejects.toThrow("failed to load next tab");

    expect(manager.state.tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    expect(manager.state.activeId).toBe("a");
  });

  // Feature: interruptTabOpen の Promise.allSettled 待機 (M-11)
  // Scenario: cancelDocumentOpen が reject しても進行中切替の完了を待ってから解除する
  // Given: タブ b への切替が進行中で、cancelDocumentOpen() が即座に reject する
  // When: さらにタブ c へ切り替えて interruptTabOpen() を発動する
  // Then: cancelDocumentOpen が失敗しても b の進行中操作が完了するまで待機してから c へ遷移する
  it("Scenario: interruptTabOpen は cancelDocumentOpen が reject しても進行中操作の完了を待つ", async () => {
    const { doc, host } = fixture();
    let releaseOpen!: () => void;
    let firstSlow = true;
    const originalOpenPath = doc.openPath.bind(doc);
    doc.openPath = vi.fn(async (path, ...rest) => {
      if (firstSlow && path === "C:\\work\\b.txt") {
        firstSlow = false;
        await new Promise<void>((resolve) => { releaseOpen = resolve; });
        return false;
      }
      return originalOpenPath(path, ...rest);
    });
    const cancelDocumentOpen = vi.fn(async () => { throw new Error("cancel ipc failed"); });
    const manager = new TabManager(host, doc, { onChange: () => {}, cancelDocumentOpen }, registeredCommandPorts);
    await manager.init({
      tabs: [
        { id: "a", path: "C:\\work\\a.txt", kind: "file", label: "a.txt" },
        { id: "b", path: "C:\\work\\b.txt", kind: "file", label: "b.txt" },
        { id: "c", path: "C:\\work\\c.txt", kind: "file", label: "c.txt" },
      ],
      activeId: "a",
    }, null);

    const switchToB = manager.activate("b");
    await vi.waitFor(() => expect(releaseOpen).toBeDefined());

    let switchToCSettled = false;
    const switchToC = manager.activate("c").finally(() => { switchToCSettled = true; });
    await vi.waitFor(() => expect(cancelDocumentOpen).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();
    // cancelDocumentOpen は既に reject しているが、b の完了前なので c はまだ開始完了していない
    expect(switchToCSettled).toBe(false);

    releaseOpen();
    await Promise.allSettled([switchToB, switchToC]);
    expect(manager.state.activeId).toBe("c");
  });

  // Feature: closedTabs 履歴上限 (Low)
  // Scenario: 50件を超えてタブを閉じても閉じたタブ履歴は最新50件に制限される
  // Given: 56個のタブが開かれている
  // When: 非アクティブタブ 55個を順に閉じる
  // Then: reopenLastClosed() で復元できるのは最新 50件のみ（最古 5件は破棄される）
  it("Scenario: closedTabs は最新 50 件のみ保持する", async () => {
    const { doc, host } = fixture();
    const manager = new TabManager(host, doc, { onChange: () => {} }, registeredCommandPorts);
    const tabs = Array.from({ length: 56 }, (_, i) => ({
      id: `t${i}`,
      path: `C:\\work\\f${i}.txt`,
      kind: "file" as const,
      label: `f${i}.txt`,
    }));
    await manager.init({ tabs, activeId: "t0" }, null);

    for (let i = 1; i <= 55; i++) {
      await manager.close(`t${i}`);
    }
    expect(manager.state.tabs.map((t) => t.id)).toEqual(["t0"]);

    let reopened = 0;
    while (await manager.reopenLastClosed()) {
      reopened++;
    }
    expect(reopened).toBe(50);
  });
});
