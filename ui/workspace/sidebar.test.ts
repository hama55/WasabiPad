// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../api", () => ({
  loadSettings: vi.fn(async () => "{}"),
  updateSetting: vi.fn(async () => {}),
}));
import { Sidebar, type SidebarPorts } from "./sidebar";
import { reopenFolderPreservingTree } from "./path-opener";
import { resetUserSettings, setSetting } from "../settings/settings";
import { DEFAULT_SEARCH_OPTIONS } from "../shared/workspace-search-options";
import type { FolderEntry, WorkspaceSearchResult } from "../api";

interface MountOptions {
  onClearSelection?: () => boolean | Promise<boolean>;
  onSearch?: SidebarPorts["onSearch"];
  onOpen?: SidebarPorts["onOpen"];
  onFileCommand?: SidebarPorts["onFileCommand"];
  onRenameEntry?: SidebarPorts["onRenameEntry"];
  onDropEntries?: SidebarPorts["onDropEntries"];
  onUndoLastDrop?: SidebarPorts["onUndoLastDrop"];
  onGitPreview?: (relPath: string) => void;
  onExpandFolder?: SidebarPorts["onExpandFolder"];
  onFolderMetadata?: SidebarPorts["onFolderMetadata"];
  onAutoFitChange?: (enabled: boolean, width: number) => void;
  onSortChange?: SidebarPorts["onSortChange"];
  onExpandedLinkLost?: SidebarPorts["onExpandedLinkLost"];
}

function mount({
  onClearSelection,
  onSearch = vi.fn(async () => ({
    results: [], scanned_files: 0, skipped_files: 0, hit_file_limit: false, hit_result_limit: false,
    pattern_error: null, file_name_match_mode: "strict" as const,
  })),
  onOpen = vi.fn(),
  onFileCommand,
  onRenameEntry,
  onDropEntries = vi.fn(async () => ({ undoable: true })),
  onUndoLastDrop = vi.fn(async () => true),
  onGitPreview,
  onExpandFolder,
  onFolderMetadata,
  onAutoFitChange,
  onSortChange,
  onExpandedLinkLost,
}: MountOptions = {}) {
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const expandFolderMock = vi.fn(async (relDir: string): Promise<FolderEntry[]> =>
    onExpandFolder ? onExpandFolder(relDir) : []);
  const ports = {
    onClearSelection,
    onSelect: vi.fn(),
    onGitPreview,
    onContextMenu: vi.fn(),
    onFileCommand,
    onRenameEntry,
    isCut: vi.fn((_relPath: string) => false),
    onExpandArchive: vi.fn(async (_relPath: string): Promise<string[]> => []),
    onExpandFolder: expandFolderMock,
    onFolderMetadata,
    onAutoFitChange,
    onSortChange,
    onExpandedLinkLost,
    onTreeError: vi.fn(async () => {}),
    onSearch,
    onCancel: vi.fn(),
    onError: vi.fn(async () => {}),
    onOpen,
    onReplace: vi.fn(),
    onDropEntries,
    onUndoLastDrop,
    onOptionsChange: vi.fn(),
  } satisfies SidebarPorts;
  return { host, ports, sidebar: new Sidebar(host, ports, DEFAULT_SEARCH_OPTIONS) };
}

describe("Feature: Sidebar", () => {
  // Feature: 展開状態の復元
  // Scenario: 復元中に同じフォルダをクリックする
  // Given: フォルダの子一覧取得が未完了である
  // When: 利用者が同じフォルダを開き、両方の取得が完了する
  // Then: 子は重複せず、フォルダは開いている
  it("Scenario: 復元中に同じフォルダを開いても子が重複しない", async () => {
    const { host, sidebar, ports } = mount();
    const pending: ((entries: FolderEntry[]) => void)[] = [];
    ports.onExpandFolder.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);
    const restoring = sidebar.restoreViewState({ kind: "folder", expandedRelPaths: ["dir"], search: null });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const children = [{ name: "memo.txt", is_dir: false, is_archive: false }];
    pending[0](children);
    await restoring;
    pending[1](children);
    await new Promise(resolve => setTimeout(resolve, 0));
    await vi.waitFor(() => expect(host.querySelectorAll('[data-rel-path="dir/memo.txt"]')).toHaveLength(1));
    expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("🗂️");
  });
  // Scenario: 復元の読込中に利用者が開いて閉じる
  // Given: フォルダの展開状態を復元するために子一覧を取得中である
  // When: 利用者が同じフォルダを開いて閉じた後、復元の取得が完了する
  // Then: 利用者の最後の操作どおり閉じた状態を維持する
  it("Scenario: 復元より後の折りたたみ操作を維持する", async () => {
    const { host, sidebar, ports } = mount();
    const pending: ((entries: FolderEntry[]) => void)[] = [];
    ports.onExpandFolder.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);
    const restoring = sidebar.restoreViewState({ kind: "folder", expandedRelPaths: ["dir"], search: null });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const children = [{ name: "memo.txt", is_dir: false, is_archive: false }];
    pending[1](children);
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("🗂️"));
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("📁"));
    pending[0](children);
    await restoring;
    expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("📁");
  });
  // Scenario: 古い展開要求は後の操作を上書きしない
  // Given: 同じフォルダを2回クリックし、2つの読込が進行中である
  // When: 後の読込が完了してから折りたたみ、古い読込が完了する
  // Then: 最後の操作どおり折りたたんだ状態を維持する
  it("Scenario: 遅い展開要求で折りたたみを上書きしない", async () => {
    const { host, sidebar, ports } = mount();
    const pending: ((entries: FolderEntry[]) => void)[] = [];
    ports.onExpandFolder.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const children = [{ name: "memo.txt", is_dir: false, is_archive: false }];
    pending[1](children);
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("🗂️"));
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("📁"));
    pending[0](children);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("📁");
  });
  // Scenario: 復元中にアーカイブを開く
  // Given: アーカイブの子一覧を復元中である
  // When: 同じアーカイブをクリックし、両方の取得が完了する
  // Then: アーカイブは開き、項目は一度だけ表示される
  it("Scenario: 復元中のアーカイブ操作で項目が重複しない", async () => {
    const { host, sidebar, ports } = mount();
    const pending: ((entries: string[]) => void)[] = [];
    ports.onExpandArchive.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    sidebar.setEntries([{ name: "data.zip", is_dir: false, is_archive: true }]);
    const restoring = sidebar.restoreViewState({ kind: "folder", expandedRelPaths: ["data.zip"], search: null });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    host.querySelector<HTMLElement>('[data-rel-path="data.zip"]')!.click();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[0](["memo.txt"]);
    await restoring;
    pending[1](["memo.txt"]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(host.querySelectorAll(".fv-row")).toHaveLength(2);
    expect(host.querySelector('[data-rel-path="data.zip"] .fv-arrow')?.textContent).toBe("⌄");
  });
  // Scenario: 子一覧の読込中に全フォルダを折りたたむ
  // Given: 復元の子一覧取得が未完了である
  // When: 全フォルダを折りたたんだ後、取得が完了する
  // Then: 遅れて完了した取得でフォルダを開かない
  it("Scenario: 復元中の全折りたたみを維持する", async () => {
    const { host, sidebar, ports } = mount();
    let finish!: (entries: FolderEntry[]) => void;
    ports.onExpandFolder.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);
    const restoring = sidebar.restoreViewState({ kind: "folder", expandedRelPaths: ["dir"], search: null });
    await vi.waitFor(() => expect(finish).toBeDefined());
    host.querySelector<HTMLButtonElement>(".fv-fold")!.click();
    finish([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    await restoring;
    expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("📁");
    expect(host.querySelector('[data-rel-path="dir/memo.txt"]')).toBeNull();
  });
  // Scenario: 空白を選んでフォルダへ戻っても展開状態を保つ
  // Given: フォルダを展開して中のファイルを開いている
  // When: ツリーの空白をクリックしてフォルダへ戻る
  // Then: ファイル選択が解除され、フォルダは展開されたままである
  it("Scenario: 空白からフォルダに戻っても展開を維持する", async () => {
    const rootEntries = [{ name: "dir", is_dir: true, is_archive: false }];
    let sidebar!: Sidebar;
    const opener = {
      openInNewTab: vi.fn(async () => true),
      navigatePath: vi.fn(async () => {
        sidebar.setWorkspaceSearch("C:\\work");
        sidebar.setEntries(rootEntries);
        return true;
      }),
    };
    const mounted = mount({ onClearSelection: () => reopenFolderPreservingTree(opener, "C:\\work", sidebar, () => true) });
    sidebar = mounted.sidebar;
    mounted.ports.onExpandFolder.mockResolvedValue([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries(rootEntries);
    mounted.host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(mounted.host.querySelector('[data-rel-path="dir/memo.txt"]')).not.toBeNull());
    mounted.host.querySelector<HTMLElement>('[data-rel-path="dir/memo.txt"]')!.click();
    mounted.host.querySelector<HTMLElement>(".fv-tree-bottom-padding")!.click();
    await vi.waitFor(() => expect(mounted.host.querySelector('[data-rel-path="dir/memo.txt"]')).not.toBeNull());
    expect(mounted.host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("🗂️");
    expect(mounted.host.querySelector(".fv-row.sel")).toBeNull();
  });
  // Scenario: フォルダ直下の件数を最大100件まで表示する
  // Given: 0件、10件、99件、100件以上のフォルダがある
  // When: サイズ欄を表示する
  // Then: 実数または100件以上と表示し、サイズバーは表示しない
  it("Scenario: フォルダ直下の件数を表示する", async () => {
    const counts: Record<string, number> = { empty: 0, ten: 10, ninetynine: 99, many: 100 };
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map(path => ({ size: 0, modified: 0, incomplete: false, is_link: false, child_count: counts[path] })));
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries(["empty", "ten", "ninetynine", "many"].map(name => ({ name, is_dir: true, is_archive: false })));
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    checkbox.click();
    await vi.waitFor(() => expect([...host.querySelectorAll(".fv-size")].map(node => node.textContent)).toEqual(["0件", "100件以上", "99件", "10件"]));
    expect([...host.querySelectorAll<HTMLElement>(".fv-size")].map(node => node.style.getPropertyValue("--bar-width"))).toEqual(["", "", "", ""]);
    checkbox.click();
  });
  // Scenario: 空白をクリックするとファイル選択を解除する
  // Given: ファイルが選択されている
  // When: ツリー末尾の空白をクリックする
  // Then: 選択を解除し、アドレスバー更新を通知する
  it("Scenario: ツリーの空白で選択を解除する", async () => {
    const onClearSelection = vi.fn(async () => true);
    const { host, sidebar } = mount({ onClearSelection });
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    host.querySelector<HTMLElement>('[data-rel-path="memo.txt"]')!.click();
    expect(host.querySelector(".fv-row.sel")).not.toBeNull();
    host.querySelector<HTMLElement>(".fv-tree-bottom-padding")!.click();
    await vi.waitFor(() => expect(host.querySelector(".fv-row.sel")).toBeNull());
    expect(onClearSelection).toHaveBeenCalledOnce();
  });
  // Scenario: 未保存変更の確認を取り消す
  // Given: ファイルが選択され、フォルダへの移動が取り消される
  // When: ツリーの空白をクリックする
  // Then: 選択を維持する
  it("Scenario: フォルダへの移動を取り消すと選択を維持する", async () => {
    const onClearSelection = vi.fn(async () => false);
    const { host, sidebar } = mount({ onClearSelection });
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    host.querySelector<HTMLElement>('[data-rel-path="memo.txt"]')!.click();
    host.querySelector<HTMLElement>(".fv-tree-bottom-padding")!.click();
    await vi.waitFor(() => expect(onClearSelection).toHaveBeenCalledOnce());
    expect(host.querySelector(".fv-row.sel")).not.toBeNull();
  });
  // Scenario: 一覧更新中の折りたたみ操作
  // Given: 展開済みフォルダの一覧更新が進行中
  // When: 更新完了前にフォルダを折りたたむ
  // Then: 古い一覧結果で展開状態を戻さない
  it("Scenario: 一覧更新中の折りたたみを維持する", async () => {
    const { host, sidebar, ports } = mount();
    const entries = [{ name: "dir", is_dir: true, is_archive: false }];
    ports.onExpandFolder.mockResolvedValue([]);
    sidebar.setEntries(entries);
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("🗂️"));
    let finish!: (entries: FolderEntry[]) => void;
    ports.onExpandFolder.mockImplementation(path => path === "" ? Promise.resolve(entries) : new Promise(resolve => { finish = resolve; }));
    const refreshing = sidebar.refreshFolderEntries();
    await vi.waitFor(() => expect(finish).toBeDefined());
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("📁"));
    finish([]);
    await refreshing;
    expect(host.querySelector('[data-rel-path="dir"] .fv-arrow')?.textContent).toBe("📁");
  });
  // Scenario: 定期更新中も名前変更の入力を維持する
  // Given: ファイル名を編集中である
  // When: 一覧更新を要求する
  // Then: 入力欄と入力内容を維持する
  it("Scenario: 定期更新で名前変更中の入力を維持する", async () => {
    const { host, sidebar, ports } = mount({ onRenameEntry: vi.fn() });
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    host.querySelector<HTMLElement>('[data-rel-path="memo.txt"]')!.click();
    host.querySelector<HTMLElement>(".fv-tree")!.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true }));
    const input = host.querySelector<HTMLInputElement>(".fv-rename-input")!;
    input.value = "editing.txt";
    await sidebar.refreshFolderEntries();
    expect(host.querySelector(".fv-rename-input")).toBe(input);
    expect(input.value).toBe("editing.txt");
    expect(ports.onExpandFolder).not.toHaveBeenCalled();
  });
  // Scenario: 一覧が同じでもファイルの内容変更を反映する
  // Given: サイズが 42 B のファイルを表示している
  // When: ファイルサイズの変更後に一覧を更新する
  // Then: 行を集計中に戻さず新しいサイズを表示する
  it("Scenario: 定期更新でファイルサイズの変更を反映する", async () => {
    let bytes = 42;
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map(() => ({ size: bytes, modified: 0, incomplete: false, is_link: false })));
    const { host, sidebar, ports } = mount({ onFolderMetadata });
    const entries = [{ name: "file", is_dir: false, is_archive: false }];
    ports.onExpandFolder.mockResolvedValue(entries);
    sidebar.setEntries(entries);
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    checkbox.click();
    await vi.waitFor(() => expect(host.querySelector(".fv-size")?.textContent).toBe("42 B"));
    bytes = 84;
    await sidebar.refreshFolderEntries();
    expect(host.querySelector(".fv-size")?.textContent).not.toBe("集計中…");
    await vi.waitFor(() => expect(host.querySelector(".fv-size")?.textContent).toBe("84 B"));
    checkbox.click();
  });
  // Scenario: 更新日時の日付と時刻を両端に配置する
  // Given: 更新日時が分かっているファイルがある
  // When: 更新日時を表示する
  // Then: 日付と秒を含まない時刻を別々に表示する
  it("Scenario: 日付と時刻を別々に表示する", async () => {
    const timestamp = new Date(2026, 8, 1, 12, 34).getTime();
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map(() => ({ size: 1, modified: timestamp, incomplete: false, is_link: false })));
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries([{ name: "file", is_dir: false, is_archive: false }]);
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="更新日時"]')!;
    checkbox.click();
    await vi.waitFor(() => expect(host.querySelector(".fv-modified-date")).not.toBeNull());
    expect(host.querySelector(".fv-modified-date")?.textContent).toBe("2026/09/01");
    expect(host.querySelector(".fv-modified-time")?.textContent).toBe(new Date(timestamp).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));
    checkbox.click();
  });
  // Scenario: 変更のない一覧の定期更新
  // Given: ファイルの情報と行が表示されている
  // When: 同じ一覧を再取得する
  // Then: 行を作り直さず、表示済み情報を維持する
  it("Scenario: 変化のない一覧更新で行を維持する", async () => {
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map(() => ({ size: 42, modified: 0, incomplete: false, is_link: false })));
    const { host, sidebar, ports } = mount({ onFolderMetadata });
    const entries = [{ name: "file", is_dir: false, is_archive: false }];
    ports.onExpandFolder.mockResolvedValue(entries);
    sidebar.setEntries(entries);
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    checkbox.click();
    await vi.waitFor(() => expect(host.querySelector(".fv-size")?.textContent).toBe("42 B"));
    const row = host.querySelector('[data-rel-path="file"]');
    await sidebar.refreshFolderEntries();
    expect(host.querySelector('[data-rel-path="file"]')).toBe(row);
    expect(host.querySelector(".fv-size")?.textContent).toBe("42 B");
    checkbox.click();
  });
  // Scenario: フォルダのサイズを表示しない
  // Given: フォルダとファイルの情報が取得できる
  // When: サイズ表示をオンにする
  // Then: フォルダはバーなしの —、ファイルはサイズを表示する
  it("Scenario: フォルダのサイズは表示しない", async () => {
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map(() => ({ size: 100, modified: 0, incomplete: false, is_link: false })));
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }, { name: "file", is_dir: false, is_archive: false }]);
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    checkbox.click();
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="file"] .fv-size')?.textContent).toBe("100 B"));
    const folderSize = host.querySelector<HTMLElement>('[data-rel-path="dir"] .fv-size')!;
    expect(folderSize.textContent).toBe("—");
    expect(folderSize.style.getPropertyValue("--bar-width")).toBe("");
    checkbox.click();
  });
  // Scenario: 展開したフォルダの子の情報を取得する
  // Given: 集計済みの閉じたフォルダがある
  // When: フォルダを展開する
  // Then: 子ファイルのサイズを表示する
  it("Scenario: 展開した子のサイズを表示する", async () => {
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map(() => ({ size: 42, modified: 0, incomplete: false, is_link: false })));
    const { host, sidebar, ports } = mount({ onFolderMetadata });
    ports.onExpandFolder.mockResolvedValue([{ name: "child", is_dir: false, is_archive: false }]);
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    checkbox.click();
    expect(host.querySelector('[data-rel-path="dir"] .fv-size')?.textContent).toBe("—");
    host.querySelector<HTMLElement>('[data-rel-path="dir"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="dir/child"] .fv-size')?.textContent).toBe("42 B"));
    checkbox.click();
  });
  // Scenario: 同値と取得不能の項目を表示する
  // Given: 同じ日時でサイズが 0 の項目と取得不能な項目がある
  // When: 日時とサイズを表示する
  // Then: 日時は最長、サイズは 0%、取得不能の項目はバーなしにする
  it("Scenario: 同値と取得不能のバーを表示する", async () => {
    const values = [
      { size: 0, modified: 0, incomplete: false, is_link: false },
      { size: 0, modified: 0, incomplete: false, is_link: false },
      { size: 100, modified: 100, incomplete: true, is_link: false },
    ];
    const { host, sidebar } = mount({ onFolderMetadata: vi.fn(async () => values) });
    sidebar.setEntries(["a", "b", "c"].map(name => ({ name, is_dir: false, is_archive: false })));
    const modified = host.querySelector<HTMLInputElement>('input[aria-label="更新日時"]')!;
    const size = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    modified.click(); size.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-size")[2]?.textContent).toBe("一部取得不可"));
    expect([...host.querySelectorAll<HTMLElement>(".fv-modified")].map(x => x.style.getPropertyValue("--bar-width"))).toEqual(["100%", "100%", ""]);
    expect([...host.querySelectorAll<HTMLElement>(".fv-size")].map(x => x.style.getPropertyValue("--bar-width"))).toEqual(["0%", "0%", ""]);
    modified.click(); size.click();
  });
  // Scenario: サイズ表示ではフォルダの件数を取得する
  // Given: ファイルとフォルダがある
  // When: サイズ表示をオンにする
  // Then: ファイルのサイズとフォルダの直下件数を表示する
  it("Scenario: サイズ表示ではフォルダの件数を取得する", async () => {
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map(path => ({ size: 42, modified: 0, incomplete: false, is_link: false, ...(path === "dir" ? { child_count: 2 } : {}) })));
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }, { name: "file", is_dir: false, is_archive: false }]);
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    checkbox.click();
    await vi.waitFor(() => expect(host.querySelector('[data-rel-path="file"] .fv-size')?.textContent).toBe("42 B"));
    expect(host.querySelector('[data-rel-path="dir"] .fv-size')?.textContent).toBe("2件");
    expect(onFolderMetadata).toHaveBeenCalledWith(["dir", "file"], true);
    checkbox.click();
  });
  // Scenario: 兄弟項目の更新日時とサイズを比較する
  // Given: 大きさと更新日時の異なる3ファイルがある
  // When: 両列を表示する
  // Then: 古い日時と大きいサイズほど背景バーが長く、秒を表示しない
  it("Scenario: 兄弟項目を背景バーで比較する", async () => {
    const values = [
      { size: 1, modified: 0, incomplete: false, is_link: false },
      { size: 10, modified: 60000, incomplete: false, is_link: false },
      { size: 100, modified: 120000, incomplete: false, is_link: false },
    ];
    const { host, sidebar } = mount({ onFolderMetadata: vi.fn(async () => values) });
    sidebar.setEntries(["a", "b", "c"].map(name => ({ name, is_dir: false, is_archive: false })));
    const modified = host.querySelector<HTMLInputElement>('input[aria-label="更新日時"]')!;
    const size = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    modified.click(); size.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-size")[2]?.textContent).toBe("100 B"));
    expect([...host.querySelectorAll<HTMLElement>(".fv-size")]
      .map(x => Math.round(parseFloat(x.style.getPropertyValue("--bar-width"))))).toEqual([0, 43, 100]);
    expect([...host.querySelectorAll<HTMLElement>(".fv-modified")]
      .map(x => Math.round(parseFloat(x.style.getPropertyValue("--bar-width"))))).toEqual([100, 50, 0]);
    expect(host.querySelector(".fv-modified")?.textContent).toBe(`${new Date(0).toLocaleDateString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit" })} ${new Date(0).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`);
    modified.click(); size.click();
  });
  // Scenario: 内容に合わせた幅の自動調整を切り替える
  // Given: ファイルツリーの内容が表示されている
  // When: 幅を自動調整をオン・オフする
  // Then: 内容幅と有効状態を親画面に通知する
  it("Scenario: チェックでツリー幅の自動調整を切り替える", () => {
    const onAutoFitChange = vi.fn();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 320 } as DOMRect);
    const { host, sidebar } = mount({ onAutoFitChange });
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="幅を自動調整"]')!;
    expect(checkbox.checked).toBe(false);
    checkbox.click();
    expect(onAutoFitChange).toHaveBeenCalledWith(true, 338);
    sidebar.setEntries([{ name: "別の名前.txt", is_dir: false, is_archive: false }]);
    expect(onAutoFitChange).toHaveBeenLastCalledWith(true, 338);
    checkbox.click();
    expect(onAutoFitChange).toHaveBeenLastCalledWith(false, expect.any(Number));
  });
  // Scenario: 日時とサイズを別々の列に表示する
  // Given: 名前の長さが異なるファイルがある
  // When: 両方の表示をオンにする
  // Then: 各行に日時列とサイズ列がある
  it("Scenario: 更新日時とサイズを別の列に表示する", async () => {
    const onFolderMetadata = vi.fn(async () => [
      { size: 1024, modified: 0, incomplete: false, is_link: false },
      { size: 2048, modified: null, incomplete: false, is_link: false },
    ]);
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries([{ name: "a", is_dir: false, is_archive: false }, { name: "long-name", is_dir: false, is_archive: false }]);
    const modified = host.querySelector<HTMLInputElement>('input[aria-label="更新日時"]')!;
    const size = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    modified.click(); size.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-modified")).toHaveLength(2));
    expect([...host.querySelectorAll(".fv-size")].map(x => x.textContent)).toEqual(["1 KB", "2 KB"]);
    expect(host.querySelectorAll(".fv-folder-rows > .fv-row")).toHaveLength(2);
    modified.click(); size.click();
  });
  // Scenario: 極端に古いファイルがあっても最近の更新日の差が見える
  // Given: 同じフォルダに、更新日が今日・昨日・10年前のファイルがある
  // When: 更新日時を表示する
  // Then: 最新は0%、最古は100%で、昨日のバーは判別できる長さになる
  it("Scenario: 最近の更新日の差を対数で表示する", async () => {
    const day = 86_400_000;
    const onFolderMetadata = async () => [3650 * day, 3649 * day, 0].map(modified => ({
      modified, size: 0, incomplete: false, is_link: false,
    }));
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries(["today", "yesterday", "old"].map(name => ({ name, is_dir: false, is_archive: false })));
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="更新日時"]')!;
    checkbox.click();
    await vi.waitFor(() => {
      const widths = [...host.querySelectorAll<HTMLElement>(".fv-modified")]
        .map(cell => parseFloat(cell.style.getPropertyValue("--bar-width")));
      expect(widths).toEqual([0, expect.any(Number), 100]);
      expect(widths[1]).toBeGreaterThan(8);
    });
    checkbox.click();
  });

  // Scenario: サイズに応じて単位を切り替える
  // Given: 様々なサイズのファイルがある
  // When: サイズ表示をオンにする
  // Then: 1024倍ごとの単位と小数点以下最大1桁で表示する
  it("Scenario: ファイルサイズを読みやすい単位で表示する", async () => {
    const sizes = [0, 1023, 1024, 1536, 1310720, 2 * 1024 ** 3, 1024 ** 4, 1024 ** 5];
    const onFolderMetadata = vi.fn(async () => sizes.map(size => ({ size, modified: 0, incomplete: false, is_link: false })));
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries(sizes.map((_, i) => ({ name: `file${i}`, is_dir: false, is_archive: false })));
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    checkbox.click();
    await vi.waitFor(() => expect([...host.querySelectorAll(".fv-metadata")].map(x => x.textContent))
      .toEqual(["0 B", "1,023 B", "1 KB", "1.5 KB", "1.3 MB", "2 GB", "1 TB", "1 PB"]));
    // Given: 1 PB と 1 KB が同じフォルダにある
    // When: サイズの背景バーを表示する
    // Then: 1 KB にも見分けられる長さがあり、最大のファイルは列幅いっぱいになる
    const widths = [...host.querySelectorAll<HTMLElement>(".fv-size")]
      .map(cell => parseFloat(cell.style.getPropertyValue("--bar-width")));
    expect(widths[0]).toBe(0);
    expect(widths[2]).toBeGreaterThan(10);
    expect(widths.at(-1)).toBe(100);
    checkbox.click();
  });
  // Scenario: 集計中や取得できない項目を各列に表示する
  // Given: 情報の取得中で、取得不能とリンクの項目がある
  // When: 日時とサイズの表示をオンにして取得が完了する
  // Then: 状態とリンクのサイズを各列に表示する
  it("Scenario: 集計状態とリンクを各列に表示する", async () => {
    let resolve!: (value: { size: number; modified: number | null; incomplete: boolean; is_link: boolean }[]) => void;
    const onFolderMetadata = vi.fn(() => new Promise<{ size: number; modified: number | null; incomplete: boolean; is_link: boolean }[]>(r => { resolve = r; }));
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries([{ name: "missing", is_dir: false, is_archive: false }, { name: "link", is_dir: false, is_archive: false }]);
    const modified = host.querySelector<HTMLInputElement>('input[aria-label="更新日時"]')!;
    const size = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    modified.click(); size.click();
    expect(host.querySelector(".fv-modified")?.textContent).toBe("集計中…");
    expect(host.querySelector(".fv-size")?.textContent).toBe("集計中…");
    resolve([{ size: 0, modified: null, incomplete: true, is_link: false }, { size: 0, modified: 0, incomplete: false, is_link: true }]);
    await vi.waitFor(() => expect([...host.querySelectorAll(".fv-size")].map(x => x.textContent)).toEqual(["一部取得不可", "—"]));
    expect(host.querySelector(".fv-modified")?.textContent).toBe("一部取得不可");
    modified.click();
    expect(host.querySelector(".fv-modified")).toBeNull();
    expect(host.querySelector(".fv-size")).not.toBeNull();
    size.click();
  });
  // Scenario: サイズを表示する
  // Given: 通常のファイルツリーが開いている
  // When: サイズをチェックする
  // Then: ファイル行にサイズが表示される
  it("Scenario: サイズをチェックするとファイル行に表示する", async () => {
    const onFolderMetadata = vi.fn(async () => [{ size: 42, modified: 0, incomplete: false, is_link: false }]);
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]');
    expect(checkbox).not.toBeNull();
    checkbox!.click();
    expect(checkbox!.checked).toBe(true);
    await vi.waitFor(() => expect(host.querySelector(".fv-metadata")?.textContent).toBe("42 B"));
    expect(onFolderMetadata).toHaveBeenCalledWith(["memo.txt"], true);
    checkbox!.click();
  });
  // Given: .git の実フォルダまたは実ファイルがツリーにある
  // When: 行をクリックする
  // Then: 文書を開かずGitプレビューを依頼し、フォルダの展開動作は維持する
  it.each([true, false])("Scenario: .git選択は本文のオープンを経由しない (dir=%s)", async (isDir) => {
    const onGitPreview = vi.fn();
    const { host, ports, sidebar } = mount({ onGitPreview });
    sidebar.setEntries([{ name: ".git", is_dir: isDir, is_archive: false }]);
    host.querySelector<HTMLElement>('[data-rel-path=".git"]')!.click();
    await vi.waitFor(() => expect(onGitPreview).toHaveBeenCalledWith(".git"));
    expect(ports.onSelect).not.toHaveBeenCalled();
    if (isDir) expect(ports.onExpandFolder).toHaveBeenCalledWith(".git");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, "elementFromPoint");
    document.body.replaceChildren();
  });

  // Feature: 正規のファイルツリー検索ショートカット
  // Scenario: ファイルツリーをフォーカスして検索すると既存の全ファイル検索欄へ移動する
  // Given: フォルダタブのファイルツリーと検索欄
  // When: Sidebarの検索フォーカスを依頼する
  // Then: 全ファイル検索欄がフォーカスされる
  it("Scenario: 全ファイル検索欄へフォーカスする", () => {
    const { host, sidebar } = mount();
    sidebar.setWorkspaceSearch("C:\\workspace");
    const input = host.querySelector<HTMLInputElement>(".ws-search input")!;

    sidebar.focusWorkspaceSearch();

    expect(document.activeElement).toBe(input);
  });

  // Feature: スクロール可能なファイルツリーの中クリック
  // Scenario: 項目行をホイールボタンでクリックすると新規タブで開く
  // Given: ファイルツリーの表示内容が縦スクロールを必要とする
  // When: ファイルまたはフォルダの行をホイールボタンでクリックする
  // Then: ブラウザの自動スクロールを抑止し、新規タブ指定で選択通知を送る
  // Examples: ファイル行とフォルダ行
  it.each([
    [{ name: "memo.txt", is_dir: false, is_archive: false }, "memo.txt"],
    [{ name: "docs", is_dir: true, is_archive: false }, "docs"],
  ] as const)("Scenario: %s行の中クリックを新規タブで開く", (target, relPath) => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      target,
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `other-${index}.txt`, is_dir: false, is_archive: false,
      })),
    ]);
    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    Object.defineProperty(tree, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 500 });
    const row = host.querySelector<HTMLElement>(`[data-rel-path="${relPath}"]`)!;
    const press = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
    const event = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });

    row.dispatchEvent(press);
    row.dispatchEvent(event);

    expect(press.defaultPrevented).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(ports.onSelect).toHaveBeenCalledWith(relPath, true);
  });

  // Feature: ファイルツリー末尾のスクロール余白
  // Scenario: ファイルツリーの最後までスクロールしても3行分の空白を確保する
  // Given: ファイルツリーにファイルを表示している
  // When: ツリーの表示内容を描画する
  // Then: 操作対象外の空白領域を末尾に置く
  it("Scenario: ファイルツリー末尾に3行分の非操作空白を置く", () => {
    const { host, sidebar } = mount();
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);

    const padding = host.querySelector<HTMLElement>(".fv-tree-bottom-padding");

    expect(padding).not.toBeNull();
    expect(padding?.textContent).toBe("");
    expect(padding?.getAttribute("aria-hidden")).toBe("true");
    expect(padding?.nextElementSibling?.classList.contains("fv-root-drop")).toBe(true);
  });

  // Feature: ファイルツリー空白部のコンテキストメニュー
  // Scenario: 末尾の3行分の空白を右クリックするとルートメニューを開く
  // Given: ファイルツリー末尾の空白領域を表示している
  // When: 空白領域を右クリックする
  // Then: 既定メニューを抑止し、対象なしのコンテキストメニューを通知する
  it("Scenario: ファイルツリー末尾の空白を右クリックできる", () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    const padding = host.querySelector<HTMLElement>(".fv-tree-bottom-padding")!;
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 30,
      clientY: 40,
    });

    padding.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(ports.onContextMenu).toHaveBeenCalledWith(30, 40, null, []);
  });

  // Feature: ファイルツリーの表示範囲
  // Scenario: 下部の新規作成領域をファイルツリーのスクロール範囲から分離する
  // Given: ファイルツリーと下部の新規作成ボタンを表示している
  // When: サイドバーのDOMを描画する
  // Then: 新規作成領域はファイルツリーのスクロール対象外に置かれる
  it("Scenario: 新規作成領域がファイルツリーの表示範囲を覆わない", () => {
    const { host, sidebar } = mount();
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);

    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    const actions = host.querySelector<HTMLElement>(".fv-create-actions")!;

    expect(tree.contains(actions)).toBe(false);
    expect(actions.parentElement).toBe(host);
    expect(tree.nextElementSibling).toBe(actions);
  });

  // Scenario: フォルダ検索表示中も下部の表示設定チェックボックス領域を表示し続ける
  // Given: フォルダ検索を利用できる通常ツリー
  // When: 検索語を入力して検索結果表示へ切り替える
  // Then: 更新日時・サイズ・幅を自動調整チェックボックス領域が表示されたままになる
  it("Scenario: フォルダ検索表示中も下部チェックボックス領域を表示する", async () => {
    vi.useFakeTimers();
    const { host, sidebar } = mount();
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    host.querySelector<HTMLButtonElement>(".fv-search-toggle")!.click();
    const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;

    input.value = "needle";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(150);

    expect(host.querySelector<HTMLElement>(".fv-create-actions")?.hidden).toBe(false);
  });

  // Feature: ファイルツリー検索結果の一括開閉
  // Scenario: 検索結果表示中にツールバーの「すべて折りたたむ」「すべて開く」ボタンの両方が効く
  // Given: 検索結果に折りたたみ可能なグループが表示されている
  // When: .fv-fold をクリックして全グループを閉じ、続けて .fv-unfold をクリックする
  // Then: 全グループがいったん閉じて一致行が非表示になり、すべて開くで再展開される
  it("Scenario: 検索結果表示中にすべて折りたたむ・すべて開くの両方が動作する", async () => {
    const onSearch = vi.fn(async () => ({
      results: [
        {
          rel_path: "a.txt",
          line: 1,
          col: 0,
          preview: "needle 1",
          highlights: [[0, 6]] as [number, number][],
          is_filename: false,
          score: 0,
        },
        {
          rel_path: "docs/b.txt",
          line: 0,
          col: 0,
          preview: "ファイル名: docs/b.txt",
          highlights: [[11, 5]] as [number, number][],
          is_filename: true,
          score: 10,
        },
        {
          rel_path: "docs/c.txt",
          line: 0,
          col: 0,
          preview: "ファイル名: docs/c.txt",
          highlights: [[11, 5]] as [number, number][],
          is_filename: true,
          score: 10,
        },
      ],
      scanned_files: 3,
      skipped_files: 0,
      hit_file_limit: false,
      hit_result_limit: false,
      pattern_error: null,
      file_name_match_mode: "strict" as const,
    }));
    const { host, sidebar } = mount({ onSearch });
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([{ name: "a.txt", is_dir: false, is_archive: false }]);
    host.querySelector<HTMLButtonElement>(".fv-search-toggle")!.click();
    const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
    input.value = "needle";
    input.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(host.querySelectorAll(".ws-match")).toHaveLength(3));

    host.querySelector<HTMLButtonElement>(".fv-fold")!.click();
    expect(host.querySelectorAll(".ws-match")).toHaveLength(0);

    host.querySelector<HTMLButtonElement>(".fv-unfold")!.click();
    expect(host.querySelectorAll(".ws-match")).toHaveLength(3);
  });

  // Given: ワークスペース検索を表示している
  // When: 外部から検索条件を差し替える
  // Then: サイドバー内の検索トグルへ新しい条件が反映される
  it("Scenario: 外部から検索条件をサイドバーへ反映する", () => {
    const { host, sidebar } = mount();
    sidebar.setWorkspaceSearch("C:\\workspace");

    sidebar.setSearchOptions({ ...DEFAULT_SEARCH_OPTIONS, match_case: true });

    const toggles = host.querySelectorAll<HTMLButtonElement>(".ws-toggle");
    expect(toggles[2].classList.contains("on")).toBe(true);
  });

  // Given: `first.txt`と`second.txt`を設定し、tree要素にフォーカス
  // When: ArrowDown、ArrowDown、ArrowUpを順に送る
  // Then: 選択行と開く通知は`first.txt`→`second.txt`→`first.txt`
  it("Scenario: フォーカス中の上下キーでファイルを選択して開く", () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("first.txt");

    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("second.txt");

    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("first.txt");
    expect(ports.onSelect.mock.calls).toEqual([
      ["first.txt", false],
      ["second.txt", false],
      ["first.txt", false],
    ]);
  });

  // Feature: ファイルツリーの上下キーによるファイル間移動
  // Scenario: すべて展開済みでファイルの間にフォルダがある
  // Given: first.txt、空のdocsフォルダ、second.txtを表示してdocsを展開している
  // When: ツリーへフォーカスしてArrowDownを2回押す
  // Then: フォルダを選択せずfirst.txtからsecond.txtへ移動する
  it("Scenario: 上下キーはフォルダを飛ばして次のファイルを開く", async () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "docs", is_dir: true, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    await sidebar.expandAllFolder("");

    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));

    expect(ports.onSelect.mock.calls).toEqual([
      ["first.txt", false],
      ["second.txt", false],
    ]);
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("second.txt");
  });

  // Feature: ファイルツリーの表示中ファイル間移動
  // Scenario: 折りたたまれたフォルダの子ファイルを移動候補にしない
  // Given: first.txt、子にhidden.txtを持つ折りたたみ済みdocs、second.txtを表示している
  // When: first.txtを選択してArrowDownを押す
  // Then: ファイルツリーに表示されているsecond.txtへ移動し、hidden.txtは開かない
  it("Scenario: 上下キーは折りたたみフォルダ内の非表示ファイルを開かない", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockResolvedValue([{ name: "hidden.txt", is_dir: false, is_archive: false }]);
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "docs", is_dir: true, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    await sidebar.expandAllFolder("");
    host.querySelector<HTMLElement>('[data-rel-path="docs"]')!.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-row")).toHaveLength(3));
    sidebar.select("first.txt");

    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));

    expect(ports.onSelect).toHaveBeenCalledWith("second.txt", false);
    expect(ports.onSelect).not.toHaveBeenCalledWith("hidden.txt", false);
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("second.txt");
  });

  // Feature: ファイルツリーの複数選択
  // Scenario: Ctrlクリックでファイルを開かず選択へ追加する
  // Given: first.txtを開いた後、second.txtが同じツリーに表示されている
  // When: second.txtをCtrlクリックする
  // Then: 2行が選択状態になり、second.txtのオープン通知は発生しない
  it("Scenario: Ctrlクリックはファイルを開かず複数選択へ追加する", () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];

    rows[0].click();
    rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));

    expect(host.querySelectorAll(".fv-row.sel")).toHaveLength(2);
    expect(ports.onSelect).toHaveBeenCalledTimes(1);
    expect(ports.onSelect).toHaveBeenCalledWith("first.txt", false);
  });

  // Feature: ファイルツリーの複数選択
  // Scenario: Shiftクリックで選択範囲を広げる
  // Given: first.txtをCtrlクリックで選択している
  // When: third.txtをShiftクリックする
  // Then: first.txtからthird.txtまでが選択状態になり、ファイルは開かない
  it("Scenario: Shiftクリックはアンカーから範囲選択する", () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
      { name: "third.txt", is_dir: false, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];

    rows[0].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    rows[2].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));

    expect(host.querySelectorAll(".fv-row.sel")).toHaveLength(3);
    expect(ports.onSelect).not.toHaveBeenCalled();
  });

  // Feature: ファイルツリーの右クリック選択
  // Scenario: 未選択行の右クリックで対象を単独選択する
  // Given: first.txtが選択され、second.txtは未選択である
  // When: second.txtを右クリックする
  // Then: second.txtだけを選択した状態でコンテキストメニューへ渡す
  it("Scenario: 未選択行の右クリックは対象だけを選択する", () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    rows[0].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    rows[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 20 }));

    expect([...host.querySelectorAll<HTMLElement>(".fv-row.sel")].map((row) => row.dataset.relPath))
      .toEqual(["second.txt"]);
    expect(ports.onContextMenu).toHaveBeenCalledWith(
      10,
      20,
      { relPath: "second.txt", isDir: false },
      [{ relPath: "second.txt", isDir: false }],
    );
  });

  // Feature: ファイルツリーのファイル操作ショートカット
  // Scenario: ツリーにフォーカスがあるときCtrl+Cをファイル操作へ渡す
  // Given: memo.txtを選択したツリーにフォーカスがある
  // When: Ctrl+Cを押す
  // Then: 本文操作ではなくmemo.txtのコピーを依頼する
  it("Scenario: ツリーのCtrl+Cは選択中のファイルコピーを依頼する", () => {
    const onFileCommand = vi.fn();
    const { host, sidebar } = mount({ onFileCommand });
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    const row = host.querySelector<HTMLElement>(".fv-row")!;
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true }));

    expect(onFileCommand).toHaveBeenCalledWith(
      "copy",
      [{ relPath: "memo.txt", isDir: false }],
    );
  });

  // Feature: ファイルツリーの切り取り表示
  // Scenario: 切り取り対象を薄く表示する
  // Given: memo.txtが切り取り状態である
  // When: ファイル操作状態を再描画する
  // Then: memo.txtの行に切り取り表示クラスが付く
  it("Scenario: 切り取り対象を薄く表示する", () => {
    const { host, ports, sidebar } = mount();
    ports.isCut.mockImplementation((relPath: string) => relPath === "memo.txt");
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    sidebar.refreshFileOperationState();

    expect(host.querySelector(".fv-row.fv-cut")?.textContent).toContain("memo.txt");
  });

  // Feature: ファイルツリーのインライン名前変更
  // Scenario: F2で拡張子を除いた名前だけを選択して変更する
  // Given: `memo.txt`を選択したツリーにフォーカスがある
  // When: F2で`renamed.txt`を入力してEnterを押す
  // Then: 新しい名前を名前変更ポートへ渡す
  it("Scenario: F2は拡張子を選択せずインライン名前変更する", async () => {
    const onRenameEntry = vi.fn();
    const { host, sidebar } = mount({ onRenameEntry });
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    host.querySelector<HTMLElement>(".fv-row")!.click();
    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true }));

    const input = host.querySelector<HTMLInputElement>(".fv-rename-input")!;
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(4);
    input.value = "renamed.txt";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(onRenameEntry).toHaveBeenCalledWith("memo.txt", "renamed.txt"));
    expect(host.querySelector(".fv-rename-input")).toBeNull();
  });

  // Scenario: 名前変更中のCtrl-Fでも標準検索を起動しない
  // Given: `memo.txt`のインライン名前変更入力と既存の全ファイル検索欄
  // When: 名前変更入力でCtrl-Fを押す
  // Then: 標準動作を抑止し、全ファイル検索欄へフォーカスする
  it("Scenario: 名前変更入力のCtrl-Fを全ファイル検索へ送る", () => {
    const { host, sidebar } = mount({ onRenameEntry: vi.fn() });
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    host.querySelector<HTMLElement>(".fv-row")!.click();
    host.querySelector<HTMLElement>(".fv-tree")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true }));
    const input = host.querySelector<HTMLInputElement>(".fv-rename-input")!;
    const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });

    input.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(host.querySelector(".ws-search input"));
  });

  // Scenario: インライン名前変更をEscで取り消す
  // Given: `memo.txt`の名前変更入力を表示している
  // When: Escを押す
  // Then: 名前変更ポートを呼ばず入力を閉じる
  it("Scenario: インライン名前変更はEscで取り消せる", () => {
    const onRenameEntry = vi.fn();
    const { host, sidebar } = mount({ onRenameEntry });
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    host.querySelector<HTMLElement>(".fv-row")!.click();
    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true }));
    host.querySelector<HTMLInputElement>(".fv-rename-input")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    expect(onRenameEntry).not.toHaveBeenCalled();
    expect(host.querySelector(".fv-rename-input")).toBeNull();
  });

  // Feature: フォルダビューのD&D移動
  // Scenario: ファイル行をフォルダ行へドロップする
  // Given: memo.txt と sub フォルダを表示している
  // When: memo.txt を掴んで sub の上で離す
  // Then: 移動ポートへ元相対パスと移動先相対パスを渡す
  it("Scenario: ファイルをフォルダへD&Dして移動を依頼する", async () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "memo.txt", is_dir: false, is_archive: false },
      { name: "sub", is_dir: true, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    const file = rows.find((row) => row.textContent?.includes("memo.txt"))!;

    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => host.querySelector<HTMLElement>('[data-rel-path="sub"]'),
    });
    file.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));

    await vi.waitFor(() => expect(ports.onDropEntries).toHaveBeenCalledWith({
      sourceRelPaths: ["memo.txt"],
      targetRelDir: "sub",
      mode: "move",
    }));
  });

  // Feature: フォルダビューのD&Dコピー
  // Scenario: Ctrlを押しながらファイル行をフォルダへドロップする
  // Given: memo.txt と sub フォルダを表示している
  // When: memo.txt をCtrl+D&Dする
  // Then: コピーポートへ元相対パスとコピー先相対パスを渡す
  it("Scenario: Ctrl+D&Dでファイルをコピーする", async () => {
    const onDropEntries = vi.fn(async () => ({ undoable: true }));
    const { host, sidebar } = mount({ onDropEntries });
    sidebar.setEntries([
      { name: "memo.txt", is_dir: false, is_archive: false },
      { name: "sub", is_dir: true, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    const file = rows.find((row) => row.textContent?.includes("memo.txt"))!;
    const dir = rows.find((row) => row.textContent?.includes("sub"))!;

    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dir });
    file.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12, ctrlKey: true }));

    await vi.waitFor(() => expect(onDropEntries).toHaveBeenCalledWith({
      sourceRelPaths: ["memo.txt"],
      targetRelDir: "sub",
      mode: "copy",
    }));
  });

  // Feature: ファイルツリーの複数選択D&D
  // Scenario: 複数選択したファイルをフォルダへ移動する
  // Given: memo.txt と note.txt を選択している
  // When: memo.txt を sub フォルダへD&Dする
  // Then: 選択した2項目を同じ移動先へ依頼する
  it("Scenario: 複数選択したファイルをまとめてD&Dする", async () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "memo.txt", is_dir: false, is_archive: false },
      { name: "note.txt", is_dir: false, is_archive: false },
      { name: "sub", is_dir: true, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    const memo = rows.find((row) => row.textContent?.includes("memo.txt"))!;
    const note = rows.find((row) => row.textContent?.includes("note.txt"))!;
    memo.click();
    note.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));

    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => host.querySelector<HTMLElement>('[data-rel-path="sub"]'),
    });
    memo.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));

    await vi.waitFor(() => expect(ports.onDropEntries).toHaveBeenCalledOnce());
    expect(ports.onDropEntries).toHaveBeenCalledWith({
      sourceRelPaths: ["memo.txt", "note.txt"],
      targetRelDir: "sub",
      mode: "move",
    });
  });

  // Feature: フォルダビューのD&D競合処理
  // Scenario: 管理されたD&D処理へ複数項目をまとめて渡す
  // Given: memo.txt と sub フォルダを表示している
  // When: memo.txtをsubへドロップする
  // Then: 競合処理を持つ一括ポートへ移動依頼を渡し、Undoも同じポートへ渡す
  it("Scenario: D&Dは一括操作ポートとUndoポートを利用する", async () => {
    const onDropEntries = vi.fn(async () => ({ undoable: true }));
    const onUndoLastDrop = vi.fn(async () => true);
    const { host, sidebar } = mount({ onDropEntries, onUndoLastDrop });
    sidebar.setEntries([
      { name: "memo.txt", is_dir: false, is_archive: false },
      { name: "sub", is_dir: true, is_archive: false },
    ]);

    const file = [...host.querySelectorAll<HTMLElement>(".fv-row")]
      .find((row) => row.textContent?.includes("memo.txt"))!;
    const dir = [...host.querySelectorAll<HTMLElement>(".fv-row")]
      .find((row) => row.textContent?.includes("sub"))!;
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dir });
    file.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));

    await vi.waitFor(() => expect(onDropEntries).toHaveBeenCalledWith({
      sourceRelPaths: ["memo.txt"],
      targetRelDir: "sub",
      mode: "move",
    }));
    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(onUndoLastDrop).toHaveBeenCalledOnce());
  });

  // Feature: フォルダビューD&Dの自動スクロール
  // Scenario: ドラッグ中にツリー下端へ到達すると表示範囲を送る
  // Given: スクロール可能なツリーでファイルをドラッグしている
  // When: ポインタを表示領域の下端40px以内に置く
  // Then: ドロップを待たずにツリーが下へスクロールする
  it("Scenario: D&D中にツリー上下端へ到達すると自動スクロールする", () => {
    vi.useFakeTimers();
    const { host, sidebar } = mount();
    sidebar.setEntries([
      { name: "memo.txt", is_dir: false, is_archive: false },
      { name: "sub", is_dir: true, is_archive: false },
    ]);
    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    Object.defineProperty(tree, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(tree, "scrollTop", { configurable: true, writable: true, value: 0 });
    vi.spyOn(tree, "getBoundingClientRect").mockReturnValue({
      top: 0, bottom: 100, left: 0, right: 200, width: 200, height: 100, x: 0, y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    const file = rows.find((row) => row.textContent?.includes("memo.txt"))!;
    const dir = rows.find((row) => row.textContent?.includes("sub"))!;
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dir });

    file.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 95 }));
    vi.advanceTimersByTime(48);

    expect(tree.scrollTop).toBeGreaterThan(0);
    window.dispatchEvent(new Event("pointercancel"));
  });

  // Scenario: フォルダ行を別のフォルダ行へドロップする
  // Given: source と target フォルダを表示している
  // When: source を target の上で離す
  // Then: 移動ポートへ元相対パスと移動先相対パスを渡す
  it("Scenario: フォルダを別フォルダへD&Dして移動を依頼する", async () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "source", is_dir: true, is_archive: false },
      { name: "target", is_dir: true, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    const source = rows.find((row) => row.textContent?.includes("source"))!;
    const target = rows.find((row) => row.textContent?.includes("target"))!;

    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
    source.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));

    await vi.waitFor(() => expect(ports.onDropEntries).toHaveBeenCalledWith({
      sourceRelPaths: ["source"],
      targetRelDir: "target",
      mode: "move",
    }));
  });

  // Scenario: 子ファイルをフォルダビューの空白へドロップする
  // Given: sub/memo.txt を表示している
  // When: memo.txt をフォルダビューの空白へD&Dする
  // Then: フォルダルートへの移動を依頼する
  it("Scenario: フォルダ内のファイルをD&Dでルートへ戻す", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockImplementation(async (relDir: string) => relDir === "sub"
      ? [{ name: "memo.txt", is_dir: false, is_archive: false }]
      : []);
    sidebar.setEntries([{ name: "sub", is_dir: true, is_archive: false }]);
    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("memo.txt"));
    const file = [...host.querySelectorAll<HTMLElement>(".fv-row")]
      .find((row) => row.textContent?.includes("memo.txt"))!;

    const rootDrop = host.querySelector<HTMLElement>(".fv-root-drop")!;
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => rootDrop });
    file.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));

    await vi.waitFor(() => expect(ports.onDropEntries).toHaveBeenCalledWith({
      sourceRelPaths: ["sub/memo.txt"],
      targetRelDir: "",
      mode: "move",
    }));
  });

  // Scenario: D&D後の選択は一括操作ポート側で更新する
  // Given: memo.txt と sub フォルダを表示している
  // When: memo.txt を sub へD&Dする
  // Then: Sidebarは選択パスを推測せず、一括依頼だけを渡す
  it("Scenario: D&D後の選択更新を一括操作ポートへ委譲する", async () => {
    const onDropEntries = vi.fn(async () => ({ undoable: true }));
    const { host, sidebar } = mount({ onDropEntries });
    sidebar.setEntries([
      { name: "memo.txt", is_dir: false, is_archive: false },
      { name: "sub", is_dir: true, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    const file = rows.find((row) => row.textContent?.includes("memo.txt"))!;
    const dir = rows.find((row) => row.textContent?.includes("sub"))!;

    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dir });
    file.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));

    await vi.waitFor(() => expect(onDropEntries).toHaveBeenCalledWith({
      sourceRelPaths: ["memo.txt"],
      targetRelDir: "sub",
      mode: "move",
    }));
  });

  // Scenario: D&D中にアプリがフォーカスを失う
  // Given: memo.txt を sub へドラッグしている
  // When: windowのblurを受ける
  // Then: ドラッグ状態を破棄し、その後のpointerupでは移動しない
  it("Scenario: フォーカス喪失時はD&D状態を解除する", () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "memo.txt", is_dir: false, is_archive: false },
      { name: "sub", is_dir: true, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    const file = rows.find((row) => row.textContent?.includes("memo.txt"))!;
    const dir = rows.find((row) => row.textContent?.includes("sub"))!;

    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dir });
    file.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    expect(host.classList.contains("fv-dragging")).toBe(true);

    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));

    expect(host.classList.contains("fv-dragging")).toBe(false);
    expect(ports.onDropEntries).not.toHaveBeenCalled();
  });

  // Feature: フォルダビューD&Dのアンドゥ
  // Scenario: Ctrl+Zで直前に移動した子ファイルを元のフォルダへ戻す
  // Given: from/memo.txt を to へD&D済み
  // When: ファイルツリーでCtrl+Zを押す
  // Then: to/memo.txt を from へ移動する依頼を出す
  it("Scenario: Ctrl+ZでD&D移動をアンドゥする", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockImplementation(async (relDir: string) => relDir === "from"
      ? [{ name: "memo.txt", is_dir: false, is_archive: false }]
      : []);
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([
      { name: "from", is_dir: true, is_archive: false },
      { name: "to", is_dir: true, is_archive: false },
    ]);
    host.querySelectorAll<HTMLElement>(".fv-row")[0].click();
    await vi.waitFor(() => expect(host.textContent).toContain("memo.txt"));
    const source = [...host.querySelectorAll<HTMLElement>(".fv-row")]
      .find((row) => row.textContent?.includes("memo.txt"))!;
    const target = [...host.querySelectorAll<HTMLElement>(".fv-row")]
      .find((row) => row.textContent?.includes("to"))!;

    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
    source.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));
    await vi.waitFor(() => expect(ports.onDropEntries).toHaveBeenLastCalledWith({
      sourceRelPaths: ["from/memo.txt"],
      targetRelDir: "to",
      mode: "move",
    }));
    sidebar.setWorkspaceSearch("C:\\workspace");

    const event = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
    host.querySelector<HTMLElement>(".fv-tree")!.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(ports.onUndoLastDrop).toHaveBeenCalledOnce());
  });

  // Scenario: マウス戻るボタンで直前のD&D移動を戻す
  // Given: memo.txt を sub へD&D済みで、ポインタはフォルダビュー上にある
  // When: 戻るボタン(button=3)を押す
  // Then: sub/memo.txt をフォルダルートへ移動する依頼を出す
  it("Scenario: 戻るボタンでD&D移動をアンドゥする", async () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "memo.txt", is_dir: false, is_archive: false },
      { name: "sub", is_dir: true, is_archive: false },
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    const file = rows.find((row) => row.textContent?.includes("memo.txt"))!;
    const dir = rows.find((row) => row.textContent?.includes("sub"))!;

    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dir });
    file.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 12, clientY: 12 }));
    await vi.waitFor(() => expect(ports.onDropEntries).toHaveBeenLastCalledWith({
      sourceRelPaths: ["memo.txt"],
      targetRelDir: "sub",
      mode: "move",
    }));
    const event = new MouseEvent("mousedown", { button: 3, bubbles: true, cancelable: true });
    host.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(ports.onUndoLastDrop).toHaveBeenCalledOnce());
  });

  // Given: 上下キーで開いたファイルの処理中にエディタへフォーカスが移ろうとする
  // When: 自動オープンを開始する
  // Then: キー操作中はツリーがフォーカスを保持し、完了後もツリーへ戻る
  it("Scenario: 上下キーの自動オープン中もツリーがフォーカスを保持する", async () => {
    const { host, ports, sidebar } = mount();
    const editorInput = document.createElement("input");
    document.body.append(editorInput);
    ports.onSelect.mockImplementation(() => {
      editorInput.focus();
    });
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);

    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(tree);

    await vi.waitFor(() => expect(document.activeElement).toBe(tree));
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(ports.onSelect).toHaveBeenNthCalledWith(2, "second.txt", false);
  });

  // Given: 1件目のオープン中に2件目へのオープンが終了し、1件目の完了処理でエディタへフォーカスが移る
  // When: 1件目の非同期オープンを完了する
  // Then: 古いオープンの完了後もツリーがフォーカスを保持する
  it("Scenario: 連続した上下キー操作で古いオープンが完了してもツリーへフォーカスを戻す", async () => {
    const { host, ports, sidebar } = mount();
    const editorInput = document.createElement("input");
    document.body.append(editorInput);
    let resolveFirst!: (opened: boolean) => void;
    const firstOpen = new Promise<boolean>((resolve) => { resolveFirst = resolve; });
    ports.onSelect
      .mockImplementationOnce(() => firstOpen.then((opened) => {
        editorInput.focus();
        return opened;
      }))
      .mockResolvedValueOnce(false);
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);

    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(ports.onSelect).toHaveBeenCalledTimes(2));

    resolveFirst(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(tree));
  });

  // Given: 上下キーでの非同期オープン中にエディタへ移動する
  // When: エディタ側へポインター操作してからファイルのオープンを完了する
  // Then: 完了処理でエディタのフォーカスをツリーへ奪い返さない
  it("Scenario: 非同期オープン中に移動した別UIのフォーカスを保持する", async () => {
    const { host, ports, sidebar } = mount();
    const editorInput = document.createElement("input");
    document.body.append(editorInput);
    let resolveOpen!: (opened: boolean) => void;
    const opening = new Promise<boolean>((resolve) => { resolveOpen = resolve; });
    ports.onSelect.mockReturnValueOnce(opening);
    sidebar.setEntries([{ name: "first.txt", is_dir: false, is_archive: false }]);

    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    editorInput.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    editorInput.focus();

    resolveOpen(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(editorInput));
  });

  // Given: ツリーのファイルをクリックするとエディタへフォーカスが移る
  // When: ファイルを開き終えてからArrowDownを送る
  // Then: ツリーがキー入力を受け取り、次のファイルを開く
  it("Scenario: ファイルクリック後も上下キーで次のファイルを開く", async () => {
    const { host, ports, sidebar } = mount();
    const editorInput = document.createElement("input");
    document.body.append(editorInput);
    ports.onSelect.mockImplementation(() => {
      editorInput.focus();
    });
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);

    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    host.querySelector<HTMLElement>(".fv-row")!.click();
    expect(document.activeElement).toBe(editorInput);
    await vi.waitFor(() => expect(document.activeElement).toBe(tree));

    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(ports.onSelect).toHaveBeenNthCalledWith(2, "second.txt", false);
  });

  // Given: 2つのファイルを表示し、先頭/末尾を選択中
  // When: 一覧の端でさらに同じ方向へ移動する
  // Then: 既定動作は抑止するが、同じファイルを再オープンしない
  it("Scenario: 上下キーは一覧の端で再オープンしない", () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();

    const down = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    tree.dispatchEvent(down);
    const up = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
    tree.dispatchEvent(up);
    const downAgain = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    tree.dispatchEvent(downAgain);
    const downAtEnd = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    tree.dispatchEvent(downAtEnd);

    expect([down, up, downAgain, downAtEnd].every((event) => event.defaultPrevented)).toBe(true);
    expect(ports.onSelect.mock.calls).toEqual([
      ["first.txt", false],
      ["second.txt", false],
    ]);
  });

  // Given: first.txtを開いた状態で、second.txtのオープンがfalseを返す
  // When: ArrowDownでsecond.txtを開く
  // Then: 失敗した行ではなくfirst.txtを選択状態へ戻す
  it("Scenario: falseを返すファイルオープンを前の選択へ戻す", async () => {
    const { host, ports, sidebar } = mount();
    ports.onSelect.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(tree));

    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(host.querySelector(".fv-row.sel")?.textContent).toContain("first.txt"));
    expect(ports.onTreeError).not.toHaveBeenCalled();
  });

  // Given: first.txtを開いた状態で、second.txtのオープンがrejectする
  // When: ArrowDownでsecond.txtを開く
  // Then: 選択を戻し、ツリーエラーへ通知する
  it("Scenario: rejectするファイルオープンを前の選択へ戻す", async () => {
    const { host, ports, sidebar } = mount();
    const error = new Error("open failed");
    ports.onSelect.mockResolvedValueOnce(true).mockRejectedValueOnce(error);
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(tree));

    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(ports.onTreeError).toHaveBeenCalledWith(error));
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("first.txt");
    expect(document.activeElement).toBe(tree);
  });

  // Given: first.txt/second.txtのオープンが完了待ち
  // When: first.txtの失敗がsecond.txtの開始後に届く
  // Then: 古い結果は新しい選択状態を上書きしない
  it("Scenario: 非同期オープンの古い結果を最新選択へ反映しない", async () => {
    const { host, ports, sidebar } = mount();
    const pending = new Map<string, (opened: boolean) => void>();
    ports.onSelect.mockImplementation((relPath: string) => new Promise<boolean>((resolve) => {
      pending.set(relPath, resolve);
    }));
    sidebar.setEntries([
      { name: "first.txt", is_dir: false, is_archive: false },
      { name: "second.txt", is_dir: false, is_archive: false },
    ]);
    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(pending.has("second.txt")).toBe(true));

    pending.get("first.txt")!(false);
    await Promise.resolve();
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("second.txt");

    pending.get("second.txt")!(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(tree));
  });

  // Given: ファイル選択ポートが同期例外を投げる
  // When: ツリーからファイルを開く
  // Then: 例外をイベント外へ漏らさずエラー通知し、ツリーへフォーカスを戻す
  it("Scenario: 同期throwするファイルオープンをエラー境界で処理する", async () => {
    const { host, ports, sidebar } = mount();
    const error = new Error("sync open failed");
    ports.onSelect.mockImplementation(() => { throw error; });
    sidebar.setEntries([{ name: "first.txt", is_dir: false, is_archive: false }]);
    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));

    await vi.waitFor(() => expect(ports.onTreeError).toHaveBeenCalledWith(error));
    expect(host.querySelector(".fv-row.sel")).toBeNull();
    expect(document.activeElement).toBe(tree);
  });

  // Given: ファイル行を再描画する処理が同期例外を投げる
  // When: ファイル行をクリックする
  // Then: イベント外へ例外を漏らさずツリーエラーへ通知する
  it("Scenario: ファイル行の同期描画失敗をエラー境界で処理する", async () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([{ name: "first.txt", is_dir: false, is_archive: false }]);
    const error = new Error("row render failed");
    const render = vi.spyOn(sidebar as unknown as { render: () => void }, "render")
      .mockImplementation(() => { throw error; });

    try {
      host.querySelector<HTMLElement>(".fv-row")!.click();
      await vi.waitFor(() => expect(ports.onTreeError).toHaveBeenCalledWith(error));
    } finally {
      render.mockRestore();
    }
  });

  // Given: dir/a.txt を含むツリーで、dir の展開取得が保留中
  // When: a.txt の選択処理中に別の一覧を設定してから取得を解決する
  // Then: 古い選択処理は新しい一覧へ選択色や古い行を混入させない
  it("Scenario: 非同期な古い選択処理が新しい一覧を上書きしない", async () => {
    const { host, ports, sidebar } = mount();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    ports.onExpandFolder.mockImplementation(async () => {
      await gate;
      return [{ name: "a.txt", is_dir: false, is_archive: false }];
    });
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);

    const selecting = sidebar.selectByRelPath("dir/a.txt");
    await Promise.resolve();
    sidebar.setEntries([{ name: "other.txt", is_dir: false, is_archive: false }]);
    release();
    await selecting;

    expect(host.querySelector(".fv-row.sel")).toBeNull();
    expect(host.querySelector(".fv-row")?.textContent).toContain("other.txt");
  });

  // Given: dir と、その配下に nested を持つファイルツリーを開いて表示する
  // When: 共通操作のボタンを押す
  // Then: ルート直下だけの表示へ戻り、閉じたフォルダの取得は開始しない
  it("Scenario: 共通の折りたたみボタンがファイルツリー全体を畳む", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockImplementation(async (relDir) => relDir === "dir"
      ? [{ name: "nested", is_dir: true, is_archive: false }]
      : []);
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);

    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-row")).toHaveLength(2));
    expect(host.querySelectorAll(".fv-row")[1].textContent).toContain("nested");
    expect(host.querySelector(".fv-row .fv-arrow")?.textContent).toBe("🗂️");

    host.querySelector<HTMLButtonElement>(".fv-fold")!.click();
    expect(host.querySelectorAll(".fv-row")).toHaveLength(1);
    expect(host.querySelector(".fv-row .fv-arrow")?.textContent).toBe("📁");
  });

  // Feature: ファイルツリー全体の折りたたみ
  // Scenario: 選択中の表示中ファイルが折りたたみで隠れると親フォルダへフォーカスを戻す
  // Given: dir/a.txtを開いたファイルツリーを表示している
  // When: すべて折りたたみボタンを押す
  // Then: エディタの選択通知は増やさず、ツリー上の選択をdirへ戻してツリーにフォーカスする
  it("Scenario: 全折りたたみで非表示になるファイルの選択を親フォルダへ戻す", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockResolvedValue([{ name: "a.txt", is_dir: false, is_archive: false }]);
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);

    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-row")).toHaveLength(2));
    host.querySelectorAll<HTMLElement>(".fv-row")[1].click();
    await vi.waitFor(() => expect(ports.onSelect).toHaveBeenCalledWith("dir/a.txt", false));

    const tree = host.querySelector<HTMLElement>("[tabindex=\"0\"]")!;
    host.querySelector<HTMLButtonElement>(".fv-fold")!.click();

    expect(ports.onSelect).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("dir");
    expect(document.activeElement).toBe(tree);
  });

  // Feature: ファイルツリー全体の展開
  // Scenario: 上部のすべて開くボタンで全階層を展開する
  // Given: 複数階層の閉じたフォルダを含むファイルツリーを表示している
  // When: すべて開くボタンを押す
  // Then: すべて折りたたみボタンの右隣にあるボタンから全フォルダを再帰的に展開する
  it("Scenario: 上部のすべて開くボタンでファイルツリー全体を展開する", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockImplementation(async (relDir) => {
      if (relDir === "dir") return [{ name: "nested", is_dir: true, is_archive: false }];
      if (relDir === "dir/nested") return [{ name: "deep.txt", is_dir: false, is_archive: false }];
      if (relDir === "other") return [{ name: "other.txt", is_dir: false, is_archive: false }];
      return [];
    });
    sidebar.setEntries([
      { name: "dir", is_dir: true, is_archive: false },
      { name: "other", is_dir: true, is_archive: false },
    ]);

    expect(host.querySelectorAll(".fv-toolbar button")).toHaveLength(3);
    const unfold = host.querySelector<HTMLButtonElement>(".fv-unfold")!;
    expect(unfold.title).toBe("すべて開く");
    unfold.click();

    await vi.waitFor(() => expect(host.querySelectorAll(".fv-row")).toHaveLength(5));
    expect(ports.onExpandFolder.mock.calls.map(([relDir]) => relDir)).toEqual([
      "dir", "dir/nested", "other",
    ]);
    expect([...host.querySelectorAll<HTMLElement>(".fv-row")].map((row) => row.textContent)).toEqual([
      "🗂️dir",
      "🗂️nested",
      "📄deep.txt",
      "🗂️other",
      "📄other.txt",
    ]);
  });

  // Given: data.zip の一覧に folder/file.txt があり、archive内のfolder行が作られる
  // When: アーカイブ行、続けてarchive内のfolder行を開く
  // Then: archive内の仮想フォルダはAPIへ渡さず、エラーなく子行を表示する
  it("Scenario: アーカイブ内の仮想フォルダを実フォルダとして展開しない", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandArchive.mockResolvedValue(["folder/file.txt"]);
    sidebar.setEntries([{ name: "data.zip", is_dir: false, is_archive: true }]);

    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-row")).toHaveLength(2));
    host.querySelectorAll<HTMLElement>(".fv-row")[1].click();

    expect(ports.onExpandFolder).not.toHaveBeenCalled();
    expect(ports.onTreeError).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".fv-row")[1].textContent).toContain("folder");
    expect(host.querySelectorAll(".fv-row")[2].textContent).toContain("file.txt");
  });

  // Given: dir と、その配下に nested/deep.txt を持つファイルツリーを表示する
  // When: dir の全展開を依頼する
  // Then: dir 以下だけを再帰取得して全階層を表示する
  it("Scenario: 指定フォルダと配下を全展開する", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockImplementation(async (relDir) => {
      if (relDir === "dir") return [{ name: "nested", is_dir: true, is_archive: false }];
      if (relDir === "dir/nested") return [{ name: "deep.txt", is_dir: false, is_archive: false }];
      return [{ name: "outside.txt", is_dir: false, is_archive: false }];
    });
    sidebar.setEntries([
      { name: "dir", is_dir: true, is_archive: false },
      { name: "other", is_dir: true, is_archive: false },
    ]);

    await sidebar.expandAllFolder("dir");

    expect(ports.onExpandFolder.mock.calls.map(([relDir]) => relDir)).toEqual(["dir", "dir/nested"]);
    expect([...host.querySelectorAll<HTMLElement>(".fv-row")].map((row) => row.textContent)).toEqual([
      "🗂️dir",
      "🗂️nested",
      "📄deep.txt",
      "📁other",
    ]);
  });

  // Feature: フォルダ一覧更新後の展開状態
  // Scenario: 削除などで一覧を更新しても既存の展開を閉じない
  // Given: `docs`を展開して子ファイルを表示している
  // When: フォルダ一覧を再取得する
  // Then: `docs`は開いたままで子ファイルを表示する
  it("Scenario: フォルダ一覧更新後も展開状態を保持する", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockImplementation(async (relDir) => relDir === ""
      ? [{ name: "docs", is_dir: true, is_archive: false }]
      : [{ name: "memo.txt", is_dir: false, is_archive: false }]);
    sidebar.setEntries([{ name: "docs", is_dir: true, is_archive: false }]);
    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-row")).toHaveLength(2));

    await sidebar.refreshFolderEntries();

    expect(host.querySelectorAll(".fv-row")).toHaveLength(2);
    expect(host.querySelector(".fv-row .fv-arrow")?.textContent).toBe("🗂️");
    expect(host.querySelectorAll<HTMLElement>(".fv-row")[1].textContent).toContain("memo.txt");
  });

  // Feature: タブ別ファイルツリー表示状態
  // Scenario: 再構築した通常ツリーへ保存済みの展開状態を復元する
  // Given: C:\workspace の docs を展開した通常ツリーが表示されている
  // When: 表示状態を取得し、一覧を再構築してから状態を復元する
  // Then: docs は再び展開され、配下の memo.txt が表示される
  it("Scenario: 保存した通常ツリーの展開状態を再構築後に復元する", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockImplementation(async (relDir) => relDir === "docs"
      ? [{ name: "memo.txt", is_dir: false, is_archive: false }]
      : []);
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([{ name: "docs", is_dir: true, is_archive: false }]);
    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-row")).toHaveLength(2));

    const saved = sidebar.captureViewState();
    saved.expandedRelPaths.push("deleted");
    sidebar.setEntries([{ name: "docs", is_dir: true, is_archive: false }]);
    await sidebar.restoreViewState(saved);

    expect(host.querySelector(".fv-row .fv-arrow")?.textContent).toBe("🗂️");
    expect(host.querySelectorAll<HTMLElement>(".fv-row")[1].textContent).toContain("memo.txt");
  });

  // Feature: タブ別ファイルツリー表示状態
  // Scenario: アーカイブ内の仮想フォルダを再構築後に復元する
  // Given: アーカイブのルートと、その中の仮想フォルダを展開している
  // When: 表示状態を取得し、アーカイブ一覧を再構築してから復元する
  // Then: アーカイブのルートと仮想フォルダが展開されたままになる
  it("Scenario: 保存したアーカイブ内仮想フォルダの展開状態を復元する", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandArchive.mockResolvedValue(["dir/memo.txt"]);
    sidebar.setArchiveRoot("data.zip");
    host.querySelector<HTMLElement>(".fv-row")!.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".fv-row")).toHaveLength(2));
    host.querySelectorAll<HTMLElement>(".fv-row")[1].click();

    const saved = sidebar.captureViewState();
    sidebar.setArchiveRoot("data.zip");
    await sidebar.restoreViewState(saved);

    expect(host.querySelectorAll<HTMLElement>(".fv-row")[0].querySelector(".fv-arrow")?.textContent).toBe("⌄");
    expect(host.querySelectorAll<HTMLElement>(".fv-row")[1].querySelector(".fv-arrow")?.textContent).toBe("🗂️");
  });

  // Feature: タブ別ファイルツリー検索状態
  // Scenario: 保存状態のないタブは復元済みタブの検索条件を引き継がない
  // Given: 復元した検索状態だけが大文字小文字を区別する設定になっている
  // When: サイドバーを次のタブ用に初期化する
  // Then: アプリ設定を基準にした既定の検索条件へ戻る
  it("Scenario: 保存状態のないタブへ検索条件を漏らさない", async () => {
    const { host, sidebar } = mount();
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([{ name: "memo.txt", is_dir: false, is_archive: false }]);
    const saved = sidebar.captureViewState();
    saved.search!.options = { ...saved.search!.options, match_case: true };

    await sidebar.restoreViewState(saved);
    expect(host.querySelector<HTMLButtonElement>(".ws-search-row .ws-toggle")?.classList.contains("on")).toBe(true);

    sidebar.resetViewState();
    sidebar.setWorkspaceSearch("C:\\workspace");

    expect(host.querySelector<HTMLButtonElement>(".ws-search-row .ws-toggle")?.classList.contains("on")).toBe(false);
  });

  // Feature: タブ別ファイルツリー検索状態
  // Scenario: 検索結果の復元時に削除済み項目を除外する
  // Given: 現在のフォルダ一覧には keep.txt だけが存在し、保存結果には deleted.txt も含まれている
  // When: 検索表示状態を復元する
  // Then: 再検索せず、存在する keep.txt の結果だけを表示する
  it("Scenario: 削除済み検索結果を復元対象から除外する", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockResolvedValue([{ name: "keep.txt", is_dir: false, is_archive: false }]);
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([{ name: "keep.txt", is_dir: false, is_archive: false }]);
    const keep: WorkspaceSearchResult = {
      rel_path: "keep.txt", line: 1, col: 2, preview: "keep needle", highlights: [[5, 6]],
      is_filename: false, score: 0,
    };
    const deleted: WorkspaceSearchResult = {
      rel_path: "deleted.txt", line: 1, col: 2, preview: "deleted needle", highlights: [[7, 6]],
      is_filename: false, score: 0,
    };
    const saved = sidebar.captureViewState();
    saved.search = {
      pattern: "needle",
      options: saved.search!.options,
      outcome: {
        results: [keep, deleted],
        scanned_files: 2,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "strict",
      },
      partial: [],
      selected: null,
      collapseByDefault: false,
      collapsed: [],
      collapseTouched: false,
    };

    await sidebar.restoreViewState(saved);

    expect(host.querySelectorAll(".ws-group")).toHaveLength(1);
    expect(host.querySelector(".ws-file")?.textContent).toBe("keep.txt");
    expect(host.textContent).not.toContain("deleted.txt");
  });

  // Feature: アーカイブ内検索結果の大小文字
  // Scenario: 大小文字だけが異なる別項目を検索結果へ復元しない
  // Given: アーカイブには`README.txt`だけがあり、保存結果は`Readme.txt`を指している
  // When: 検索表示状態を復元する
  // Then: 保存結果は存在しない別項目として除外される
  it("Scenario: アーカイブ内の大小文字が異なる検索結果を除外する", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandArchive.mockResolvedValue(["README.txt"]);
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([{ name: "data.zip", is_dir: false, is_archive: true }]);
    const saved = sidebar.captureViewState();
    saved.search = {
      ...saved.search!,
      pattern: "needle",
      outcome: {
        results: [{
          rel_path: "data.zip::Readme.txt", line: 1, col: 0, preview: "needle", highlights: [[0, 6]],
          is_filename: false, score: 0,
        }],
        scanned_files: 1,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "strict",
      },
      partial: [],
    };

    await sidebar.restoreViewState(saved);

    expect(host.querySelectorAll(".ws-group")).toHaveLength(0);
  });

  // Feature: タブ別ファイルツリー検索状態 (H-9)
  // Scenario: 検索結果の存在確認に失敗しても restoreViewState を reject させず存在しない扱いとする
  // Given: 保存済み検索結果があり、存在確認の onExpandFolder が reject する
  // When: restoreViewState を実行する
  // Then: reject せず完了し（タブ切替をロールバックさせず）、失敗フォルダの結果は除外され、元スナップショットは破壊されない
  it("Scenario: 検索結果の存在確認失敗でも restoreViewState は reject せず存在しない扱いとする", async () => {
    const { host, ports, sidebar } = mount();
    const keep: WorkspaceSearchResult = {
      rel_path: "keep.txt", line: 1, col: 2, preview: "keep needle", highlights: [[5, 6]],
      is_filename: false, score: 0,
    };
    const missingDir: WorkspaceSearchResult = {
      rel_path: "removed/note.txt", line: 1, col: 0, preview: "removed needle", highlights: [[8, 6]],
      is_filename: false, score: 0,
    };
    ports.onExpandFolder.mockImplementation(async (dir) => {
      if (dir === "removed") throw new Error("folder listing unavailable");
      return [{ name: "keep.txt", is_dir: false, is_archive: false }];
    });
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([{ name: "keep.txt", is_dir: false, is_archive: false }]);
    const saved = sidebar.captureViewState();
    saved.search = {
      ...saved.search!,
      open: true,
      pattern: "needle",
      outcome: {
        results: [keep, missingDir],
        scanned_files: 2,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "strict",
      },
      partial: [],
    };

    await expect(sidebar.restoreViewState(saved)).resolves.toBeUndefined();

    expect(host.querySelectorAll(".ws-group")).toHaveLength(1);
    expect(host.querySelector(".ws-file")?.textContent).toBe("keep.txt");
    expect(saved.search?.outcome && typeof saved.search.outcome === "object"
      ? saved.search.outcome.results.map((r) => r.rel_path)
      : []).toEqual(["keep.txt", "removed/note.txt"]);
  });

  // Feature: ファイルツリー全体の展開
  // Scenario: 空白部メニューから全ルートを展開する
  // Given: `dir`と`other`の2つの閉じたフォルダがある
  // When: 空文字の相対パスで全展開を依頼する
  // Then: すべてのルート配下を再帰取得して表示する
  it("Scenario: 空白部の全展開でツリー全体を展開する", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockImplementation(async (relDir) => {
      if (relDir === "dir") return [{ name: "memo.txt", is_dir: false, is_archive: false }];
      if (relDir === "other") return [{ name: "nested", is_dir: true, is_archive: false }];
      if (relDir === "other/nested") return [{ name: "deep.txt", is_dir: false, is_archive: false }];
      return [];
    });
    sidebar.setEntries([
      { name: "dir", is_dir: true, is_archive: false },
      { name: "other", is_dir: true, is_archive: false },
    ]);

    await sidebar.expandAllFolder("");

    expect(ports.onExpandFolder.mock.calls.map(([relDir]) => relDir)).toEqual([
      "dir", "other", "other/nested",
    ]);
    expect([...host.querySelectorAll<HTMLElement>(".fv-row")].map((row) => row.textContent)).toEqual([
      "🗂️dir",
      "📄memo.txt",
      "🗂️other",
      "🗂️nested",
      "📄deep.txt",
    ]);
  });

  // Given: dir の直下に data.zip があり、アーカイブ内に folder/file.txt がある
  // When: dir の全展開を依頼する
  // Then: 実フォルダAPIとアーカイブAPIだけを使い、アーカイブ内の仮想フォルダまで展開する
  it("Scenario: 全展開時もアーカイブ内の仮想フォルダを実フォルダとして扱わない", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockResolvedValue([
      { name: "data.zip", is_dir: false, is_archive: true },
    ]);
    ports.onExpandArchive.mockResolvedValue(["folder/file.txt"]);
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);

    await sidebar.expandAllFolder("dir");

    expect(ports.onExpandFolder.mock.calls.map(([relDir]) => relDir)).toEqual(["dir"]);
    expect(ports.onExpandArchive).toHaveBeenCalledWith("dir/data.zip");
    expect(ports.onExpandFolder).not.toHaveBeenCalledWith("dir/data.zip::folder");
    expect([...host.querySelectorAll<HTMLElement>(".fv-row")].map((row) => row.textContent)).toEqual([
      "🗂️dir",
      "⌄data.zip",
      "🗂️folder",
      "file.txt",
    ]);
  });

  // Given: dir が閉じた状態のファイルツリーを表示する
  // When: 上部の共通ボタンを押す
  // Then: ボタンは全展開せず、フォルダ一覧取得も開始しない
  it("Scenario: 共通ボタンは全折りたたみだけを実行する", () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);

    const fold = host.querySelector<HTMLButtonElement>(".fv-fold")!;
    expect(fold.getAttribute("aria-label")).toBe("すべて折りたたむ");
    fold.click();

    expect(ports.onExpandFolder).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".fv-row")).toHaveLength(1);
  });

  // Given: 共通ボタンの再描画が`render failed`でthrowする
  // When: 上部の共通ボタンを押す
  // Then: 同期例外を画面イベントの外へ漏らさずツリーエラーへ通知する
  it("Scenario: 共通ボタンの同期失敗をツリーエラーとして通知する", async () => {
    const { host, ports, sidebar } = mount();
    sidebar.setEntries([{ name: "dir", is_dir: true, is_archive: false }]);
    const error = new Error("render failed");
    const render = vi.spyOn(sidebar as unknown as { render: () => void }, "render")
      .mockImplementation(() => { throw error; });

    try {
      host.querySelector<HTMLButtonElement>(".fv-fold")!.click();
      await vi.waitFor(() => expect(ports.onTreeError).toHaveBeenCalledWith(error));
    } finally {
      render.mockRestore();
    }
  });

  // Given: 検索結果ツリーを表示中に a.txt を開いたことを通常ツリーの状態へ記録する
  // When: 検索表示を閉じて通常ツリーへ戻る
  // Then: a.txt が通常ツリーでも選択済み色になる
  it("Scenario: 検索中に開いたファイルの選択を通常ツリーへ同期する", async () => {
    vi.useFakeTimers();
    const { host, sidebar } = mount();
    sidebar.setEntries([{ name: "a.txt", is_dir: false, is_archive: false }]);
    sidebar.setWorkspaceSearch("C:\\workspace");
    host.querySelector<HTMLButtonElement>(".fv-search-toggle")!.click();
    const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
    input.value = "needle";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(150);

    await sidebar.selectByRelPath("a.txt");
    sidebar.setWorkspaceSearch(null);

    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("a.txt");
  });

  // Feature: フォルダ定期更新の非破壊性
  // Scenario: 定期更新が進行中のファイル開く失敗時の選択復帰やフォルダ一括展開を潰さない
  // Given: a.txt選択中にb.txtを開く操作が遅延中で、同時にフォルダ展開も行われる
  // When: 遅延中にrefreshFolderEntries()が走る
  // Then: b.txtオープンがfalseで返った時にa.txtへ選択復帰でき、進行中のexpandAllFolderも完走する
  it("Scenario: refreshFolderEntries does not cancel slow file open recovery or expandAllFolder", async () => {
    let resolveOpen!: (value: boolean) => void;
    let resolveSubDir!: (entries: FolderEntry[]) => void;
    const { host, ports, sidebar } = mount();
    ports.onSelect.mockImplementation((relPath: string) => {
      if (relPath === "b.txt") {
        return new Promise<boolean>((resolve) => { resolveOpen = resolve; });
      }
      return true;
    });
    ports.onExpandFolder.mockImplementation(async (relDir: string) => {
      if (relDir === "") {
        return [
          { name: "dir", is_dir: true, is_archive: false },
          { name: "a.txt", is_dir: false, is_archive: false },
          { name: "b.txt", is_dir: false, is_archive: false },
        ];
      }
      if (relDir === "dir") {
        return new Promise<FolderEntry[]>((resolve) => { resolveSubDir = resolve; });
      }
      return [];
    });
    sidebar.setEntries([
      { name: "dir", is_dir: true, is_archive: false },
      { name: "a.txt", is_dir: false, is_archive: false },
      { name: "b.txt", is_dir: false, is_archive: false },
    ]);
    sidebar.select("a.txt");

    // 1. Slow file open is NOT invalidated by refreshFolderEntries
    const rows = [...host.querySelectorAll<HTMLElement>(".fv-row")];
    rows.find((row) => row.textContent?.includes("b.txt"))!.click();
    expect(host.querySelector(".fv-row.sel")?.textContent).toContain("b.txt");

    await sidebar.refreshFolderEntries();
    resolveOpen(false);
    await vi.waitFor(() => expect(host.querySelector(".fv-row.sel")?.textContent).toContain("a.txt"));

    // 2. Slow expandAllFolder is NOT cancelled by refreshFolderEntries
    const expanding = sidebar.expandAllFolder("");
    await vi.waitFor(() => expect(ports.onExpandFolder).toHaveBeenCalledWith("dir"));
    await sidebar.refreshFolderEntries();
    resolveSubDir([{ name: "child.txt", is_dir: false, is_archive: false }]);
    await expanding;

    expect(host.textContent).toContain("child.txt");
  });

  // Feature: ファイルツリー幅自動調整時の名前省略表示
  // Scenario: 幅を自動調整のオン・オフに応じて省略表示クラスと横スクロール位置を切り替える
  // Given: 横スクロールが発生しているファイルツリーを表示している
  // When: 幅を自動調整をオンにし、その後オフにする
  // Then: オンの間は .fv-tree に .fv-auto-fit が付いて scrollLeft が 0 になり、オフにすると .fv-auto-fit が外れる
  it("Scenario: 幅を自動調整のオン・オフで省略表示クラスと横スクロール位置を切り替える", () => {
    const { host, sidebar } = mount();
    sidebar.setEntries([{ name: "very-long-file-name-that-overflows-sidebar-width.txt", is_dir: false, is_archive: false }]);
    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="幅を自動調整"]')!;
    tree.scrollLeft = 120;
    expect(tree.classList.contains("fv-auto-fit")).toBe(false);

    checkbox.click();
    expect(tree.classList.contains("fv-auto-fit")).toBe(true);
    expect(tree.scrollLeft).toBe(0);

    tree.scrollLeft = 80;
    sidebar.setEntries([{ name: "another-very-long-file-name.txt", is_dir: false, is_archive: false }]);
    expect(tree.scrollLeft).toBe(0);

    checkbox.click();
    expect(tree.classList.contains("fv-auto-fit")).toBe(false);
  });

  // Feature: ファイルツリー幅自動調整時の名前省略表示
  // Scenario: 起動時設定が幅を自動調整オンなら初期状態から省略表示クラスを適用する
  // Given: 設定 treeAutoFitWidth が true である
  // When: サイドバーを生成してファイル一覧を設定する
  // Then: チェックボックスがオンになり、.fv-tree に初期状態から .fv-auto-fit が付く
  it("Scenario: 起動時設定が自動調整オンなら初期状態から省略表示クラスを適用する", () => {
    setSetting("treeAutoFitWidth", true);
    try {
      const { host, sidebar } = mount();
      const tree = host.querySelector<HTMLElement>(".fv-tree")!;
      const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="幅を自動調整"]')!;
      expect(checkbox.checked).toBe(true);
      expect(tree.classList.contains("fv-auto-fit")).toBe(true);
      sidebar.setEntries([{ name: "long-file-name.txt", is_dir: false, is_archive: false }]);
      expect(tree.classList.contains("fv-auto-fit")).toBe(true);
    } finally {
      setSetting("treeAutoFitWidth", false);
    }
  });

  // Feature: ファイルツリー幅自動調整時の名前省略表示
  // Scenario: 自然幅の計測中だけ省略表示クラスを外し計測後に元へ戻す
  // Given: 幅を自動調整がオンの状態でファイル一覧を表示している
  // When: fitWidth() で .fv-folder-rows.getBoundingClientRect() を計測する（正常終了と例外発生）
  // Then: 計測呼び出し時点のみ .fv-auto-fit が外れて rows.style.minWidth が "0" となり、終了後は .fv-auto-fit と元の minWidth が復元される
  it("Scenario: 自然幅の計測中だけ省略表示クラスを外し正常時・例外時ともに元へ戻す", () => {
    const onAutoFitChange = vi.fn();
    const { host, sidebar } = mount({ onAutoFitChange });
    sidebar.setEntries([{ name: "very-long-file-name.txt", is_dir: false, is_archive: false }]);
    const tree = host.querySelector<HTMLElement>(".fv-tree")!;
    const rows = host.querySelector<HTMLElement>(".fv-folder-rows")!;
    rows.style.minWidth = "120px";

    const observed: Array<{ hasAutoFit: boolean; minWidth: string }> = [];
    const rectSpy = vi.spyOn(rows, "getBoundingClientRect").mockImplementation(() => {
      observed.push({ hasAutoFit: tree.classList.contains("fv-auto-fit"), minWidth: rows.style.minWidth });
      return { width: 420 } as DOMRect;
    });

    try {
      sidebar.setAutoFit(true);
      expect(observed).toEqual([{ hasAutoFit: false, minWidth: "0px" }]);
      expect(tree.classList.contains("fv-auto-fit")).toBe(true);
      expect(rows.style.minWidth).toBe("120px");
      expect(onAutoFitChange).toHaveBeenLastCalledWith(true, 438);

      rectSpy.mockImplementationOnce(() => {
        observed.push({ hasAutoFit: tree.classList.contains("fv-auto-fit"), minWidth: rows.style.minWidth });
        throw new Error("rect failed");
      });
      expect(() => sidebar.fitWidth()).toThrow("rect failed");
      expect(observed).toHaveLength(2);
      expect(observed[1]).toEqual({ hasAutoFit: false, minWidth: "0px" });
      expect(tree.classList.contains("fv-auto-fit")).toBe(true);
      expect(rows.style.minWidth).toBe("120px");
    } finally {
      rectSpy.mockRestore();
      sidebar.setAutoFit(false);
    }
  });

  // Feature: ファイルツリー幅自動調整時の名前省略表示
  // Scenario: 検索結果表示中に自動調整をオンにしても通常ツリー復帰時に適用される
  // Given: フォルダ検索結果を表示している
  // When: 幅を自動調整をオンにしてから検索を閉じ、通常ツリーへ戻る
  // Then: 検索中は onAutoFitChange を呼ばず、通常ツリー復帰時に .fv-auto-fit が付いた状態で fitWidth() が通知される
  it("Scenario: 検索結果表示中に自動調整をオンにしても通常ツリー復帰時に適用される", async () => {
    const onAutoFitChange = vi.fn();
    const onSearch = vi.fn(async () => ({
      results: [{
        rel_path: "long-file.txt",
        line: 1,
        col: 1,
        preview: "needle",
        highlights: [[0, 6]] as [number, number][],
        is_filename: false,
        score: 0,
      }],
      scanned_files: 1,
      skipped_files: 0,
      hit_file_limit: false,
      hit_result_limit: false,
      pattern_error: null,
      file_name_match_mode: "strict" as const,
    }));
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 350 } as DOMRect);
    const { host, sidebar } = mount({ onAutoFitChange, onSearch });
    try {
      sidebar.setWorkspaceSearch("C:\\work");
      sidebar.setEntries([{ name: "long-file.txt", is_dir: false, is_archive: false }]);
      host.querySelector<HTMLButtonElement>(".fv-search-toggle")!.click();
      const searchInput = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
      searchInput.value = "needle";
      searchInput.dispatchEvent(new Event("input"));
      await vi.waitFor(() => expect(host.querySelector(".ws-group")).not.toBeNull());

      sidebar.setAutoFit(true);
      expect(onAutoFitChange).toHaveBeenLastCalledWith(true, 368);
      expect(host.querySelector(".fv-tree")!.classList.contains("fv-auto-fit")).toBe(true);

      searchInput.value = "";
      searchInput.dispatchEvent(new Event("input"));
      await vi.waitFor(() => expect(host.querySelector(".fv-folder-rows")).not.toBeNull());
      expect(host.querySelector(".fv-tree")!.classList.contains("fv-auto-fit")).toBe(true);
      expect(onAutoFitChange).toHaveBeenLastCalledWith(true, 368);
    } finally {
      rectSpy.mockRestore();
      sidebar.setAutoFit(false);
    }
  });

  // Feature: ファイルツリー行のフル名確認
  // Scenario: 通常行に元の名前のツールチップを付け、名前変更入力中は付けない
  // Given: 長い名前のファイルとフォルダをツリーに表示している
  // When: 通常表示とインライン名前変更表示を切り替える
  // Then: 通常表示の .fv-row には完全な label が title 属性に設定され、名前変更中の .fv-row には title 属性が設定されない
  it("Scenario: 通常行に完全な名前のツールチップを付け名前変更入力中は付けない", () => {
    const longFile = "very-long-file-name-for-tooltip-verification.md";
    const longDir = "very-long-directory-name-for-tooltip-verification";
    const { host, sidebar } = mount({ onRenameEntry: vi.fn() });
    sidebar.setWorkspaceSearch("C:\\work");
    sidebar.setEntries([
      { name: longDir, is_dir: true, is_archive: false },
      { name: longFile, is_dir: false, is_archive: false },
    ]);

    const dirRow = host.querySelector<HTMLElement>(`[data-rel-path="${longDir}"]`)!;
    const fileRow = host.querySelector<HTMLElement>(`[data-rel-path="${longFile}"]`)!;
    expect(dirRow.title).toBe(longDir);
    expect(fileRow.title).toBe(longFile);

    fileRow.click();
    host.querySelector<HTMLElement>(".fv-tree")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true }));
    const renamingRow = host.querySelector<HTMLElement>(`[data-rel-path="${longFile}"]`)!;
    expect(renamingRow.querySelector(".fv-rename-input")).not.toBeNull();
    expect(renamingRow.getAttribute("title")).toBeNull();
  });

  // Feature: ファイルツリーのリンク項目表示と論理パンくず構築
  // Scenario: .lnk 項目を拡張子付き＋リンク印で表示し、ネストリンクの論理パンくずと実パスを組み立てる
  // Given: C:\Work\ProjA 配下に docs.lnk (D:\Shared\Specs) があり、その中に sub.lnk (E:\Extra) と note.md がある
  // When: ツリーにエントリを設定して展開し、buildBreadcrumbSegments と resolveRealPath を呼ぶ
  // Then: docs.lnk に .fv-link-badge (↗) とリンク先ツールチップが付き、論理パンくずと実パスが正しく生成される
  it("Scenario: リンク項目にリンク印を表示し、ネストリンクの論理パンくずと実パスを組み立てる", async () => {
    const onExpandFolder = vi.fn(async (relDir: string) => {
      if (relDir === "docs.lnk") {
        return [{ name: "sub.lnk", is_dir: true, is_archive: false, is_link: true, link_target: "E:\\Extra" }];
      }
      if (relDir === "docs.lnk/sub.lnk") {
        return [{ name: "note.md", is_dir: false, is_archive: false }];
      }
      return [];
    });
    const { host, sidebar } = mount({ onExpandFolder });
    sidebar.setWorkspaceSearch("C:\\Work\\ProjA");
    sidebar.setEntries([
      { name: "docs.lnk", is_dir: true, is_archive: false, is_link: true, link_target: "D:\\Shared\\Specs" },
    ]);

    const linkRow = host.querySelector<HTMLElement>('[data-rel-path="docs.lnk"]')!;
    expect(linkRow.classList.contains("fv-link")).toBe(true);
    expect(linkRow.querySelector(".fv-link-badge")?.textContent).toBe("↗");
    expect(linkRow.title).toBe("docs.lnk → D:\\Shared\\Specs");

    await sidebar.selectByRelPath("docs.lnk/sub.lnk/note.md");
    expect(sidebar.resolveRealPath("docs.lnk/sub.lnk/note.md")).toBe("E:\\Extra\\note.md");
    expect(sidebar.resolveEntryRealPath("docs.lnk")).toBe("C:\\Work\\ProjA\\docs.lnk");
    expect(sidebar.resolveEntryRealPath("docs.lnk/sub.lnk")).toBe("D:\\Shared\\Specs\\sub.lnk");

    const segments = sidebar.buildBreadcrumbSegments(
      "C:\\Work\\ProjA",
      "docs.lnk/sub.lnk/note.md",
      "E:\\Extra\\note.md",
    );
    expect(segments.map((s) => s.label)).toEqual(["C:", "Work", "ProjA", "docs.lnk", "sub.lnk", "note.md"]);
    expect(segments[3]).toMatchObject({ isLink: true, path: "D:\\Shared\\Specs", targetPath: "D:\\Shared\\Specs", openInNewTab: true });
    expect(segments[4]).toMatchObject({ isLink: true, path: "E:\\Extra", targetPath: "E:\\Extra", openInNewTab: true });
    expect(segments[5]).toMatchObject({ path: "E:\\Extra\\note.md", openInNewTab: true });
  });

  // Feature: 展開中リンクの消失耐性
  // Scenario: restoreViewState や refreshFolderEntries 中にリンク先が消えていても他の展開・更新を継続する
  // Given: broken.lnk と通常フォルダ normal が展開対象になっている
  // When: restoreViewState および refreshFolderEntries を実行し、broken.lnk の展開だけ失敗する
  // Then: broken.lnk は折りたたまれ、normal は正常に展開され、自動更新時は onExpandedLinkLost が通知される
  it("Scenario: リンク先消失時は該当リンクだけ折りたたみ他の復元と自動更新を継続する", async () => {
    let brokenFails = false;
    const onExpandedLinkLost = vi.fn();
    const onExpandFolder = vi.fn(async (relDir: string) => {
      if (relDir === "") {
        return [
          { name: "broken.lnk", is_dir: true, is_archive: false, is_link: true, link_target: "D:\\Gone" },
          { name: "normal", is_dir: true, is_archive: false },
        ];
      }
      if (relDir === "broken.lnk") {
        if (brokenFails) throw new Error("リンク先が見つかりません");
        return [{ name: "a.txt", is_dir: false, is_archive: false }];
      }
      if (relDir === "normal") return [{ name: "b.txt", is_dir: false, is_archive: false }];
      return [];
    });
    const { sidebar } = mount({ onExpandFolder, onExpandedLinkLost });
    sidebar.setWorkspaceSearch("C:\\Work\\ProjA");
    sidebar.setEntries([
      { name: "broken.lnk", is_dir: true, is_archive: false, is_link: true, link_target: "D:\\Gone" },
      { name: "normal", is_dir: true, is_archive: false },
    ]);

    // 復元時に broken.lnk が失敗しても normal は展開される
    brokenFails = true;
    await sidebar.restoreViewState({
      kind: "folder",
      expandedRelPaths: ["broken.lnk", "normal"],
      search: null,
    });
    expect(sidebar.captureViewState().expandedRelPaths).toEqual(["normal"]);

    // 展開後にリンク先が消滅した自動更新では折りたたみ＋通知される
    brokenFails = false;
    await sidebar.restoreViewState({
      kind: "folder",
      expandedRelPaths: ["broken.lnk", "normal"],
      search: null,
    });
    expect(sidebar.captureViewState().expandedRelPaths).toEqual(["broken.lnk", "normal"]);

    brokenFails = true;
    await sidebar.refreshFolderEntries();
    expect(sidebar.captureViewState().expandedRelPaths).toEqual(["normal"]);
    expect(onExpandedLinkLost).toHaveBeenCalledWith(["broken.lnk"]);
  });

  // Feature: ファイルツリー表示設定の同期
  // Scenario: 設定初期化後に更新日時・サイズ・幅自動調整の内部状態とチェックボックスDOMを既定へ戻す
  // Given: treeShowModified・treeShowSize・treeAutoFitWidth を有効にしてファイル行を表示している Sidebar
  // When: resetUserSettings() を実行し sidebar.syncDisplaySettings() を呼ぶ
  // Then: 3 チェックボックスが未選択、.fv-auto-fit とメタデータ表示が消え、onAutoFitChange(false, 0) が 1 回だけ呼ばれる
  it("Scenario: 設定初期化後の syncDisplaySettings で表示フラグとチェックボックスを既定へ戻す", async () => {
    const onAutoFitChange = vi.fn();
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map(() => ({
      size: 128,
      modified: Date.now(),
      incomplete: false,
      is_link: false,
    })));
    const { host, sidebar } = mount({ onAutoFitChange, onFolderMetadata });
    sidebar.setEntries([{ name: "a.txt", is_dir: false, is_archive: false }]);

    const modifiedInput = host.querySelector<HTMLInputElement>('input[aria-label="更新日時"]')!;
    const sizeInput = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    const fitInput = host.querySelector<HTMLInputElement>('input[aria-label="幅を自動調整"]')!;
    modifiedInput.checked = true;
    modifiedInput.dispatchEvent(new Event("change"));
    sizeInput.checked = true;
    sizeInput.dispatchEvent(new Event("change"));
    fitInput.checked = true;
    fitInput.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(host.querySelector(".fv-size")).not.toBeNull());
    expect(host.querySelector(".fv-tree")?.classList.contains("fv-auto-fit")).toBe(true);

    onAutoFitChange.mockClear();
    resetUserSettings();
    sidebar.syncDisplaySettings();

    expect(modifiedInput.checked).toBe(false);
    expect(sizeInput.checked).toBe(false);
    expect(fitInput.checked).toBe(false);
    expect(host.querySelector(".fv-tree")?.classList.contains("fv-auto-fit")).toBe(false);
    expect(host.querySelector(".fv-modified")).toBeNull();
    expect(host.querySelector(".fv-size")).toBeNull();
    expect(onAutoFitChange).toHaveBeenCalledTimes(1);
    expect(onAutoFitChange).toHaveBeenCalledWith(false, 0);
  });

  // Feature: 巨大ファイル読み込み中のツリー選択割り込み
  // Scenario: 読み込み中のファイルAを割り込んで選んだファイルBが開けなくても、選択ハイライトを未完了のAへ戻さない
  // Given: ok.txt・huge.txt・broken.txt が並び、ok.txt が選択済みで huge.txt の読み込みが進行中
  // When: huge.txt の完了前に broken.txt をクリックし、huge.txt と broken.txt の両方が false で終了する
  // Then: ツリーの選択ハイライトは huge.txt ではなく直前の確定済み項目 ok.txt へ戻る
  it("Scenario: 読み込み中ファイルを割り込んだ先が失敗しても未完了ファイルへ選択を戻さない", async () => {
    const { host, sidebar, ports } = mount();
    let resolveHuge!: (value: boolean) => void;
    ports.onSelect.mockImplementation((relPath: string) => {
      if (relPath === "ok.txt") return Promise.resolve(true);
      if (relPath === "huge.txt") {
        return new Promise<boolean>((resolve) => {
          resolveHuge = resolve;
        });
      }
      return Promise.resolve(false);
    });
    sidebar.setEntries([
      { name: "ok.txt", is_dir: false, is_archive: false },
      { name: "huge.txt", is_dir: false, is_archive: false },
      { name: "broken.txt", is_dir: false, is_archive: false },
    ]);

    const rowOf = (name: string) =>
      [...host.querySelectorAll<HTMLElement>(".fv-row")].find((el) => el.textContent?.includes(name))!;

    rowOf("ok.txt").click();
    await vi.waitFor(() => expect(rowOf("ok.txt").classList.contains("sel")).toBe(true));

    rowOf("huge.txt").click();
    expect(rowOf("huge.txt").classList.contains("sel")).toBe(true);

    rowOf("broken.txt").click();
    resolveHuge(false);

    await vi.waitFor(() => expect(rowOf("ok.txt").classList.contains("sel")).toBe(true));
    expect(rowOf("huge.txt").classList.contains("sel")).toBe(false);
    expect(rowOf("broken.txt").classList.contains("sel")).toBe(false);
  });

  // Feature: ファイルツリー検索ボタン
  // Scenario: ツールバーの検索ボタンで検索パネルを開閉し、閉時に検索語を保持して通常ツリーへ戻す
  // Given: フォルダタブを表示している
  // When: 検索ボタンで開いて検索し、再度クリックして閉じてからもう一度開く
  // Then: 初期状態は閉じており、閉時に通常ツリーへ戻り、再展開時は検索語を保持したまま待機する。アーカイブ表示ではボタン非表示
  it("Scenario: ツールバー検索ボタンで検索パネルを開閉しアーカイブ表示では隠す", async () => {
    vi.useFakeTimers();
    try {
      const onSearch = vi.fn(async () => ({
        results: [{ rel_path: "a.txt", line: 1, col: 1, preview: "needle", highlights: [[0, 6]] as [number, number][], is_filename: false, score: 1 }],
        scanned_files: 1,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "strict" as const,
      }));
      const { host, sidebar } = mount({ onSearch });
      sidebar.setWorkspaceSearch("C:\\workspace");
      sidebar.setEntries([{ name: "a.txt", is_dir: false, is_archive: false }]);

      const toggle = host.querySelector<HTMLButtonElement>(".fv-search-toggle")!;
      const searchBar = host.querySelector<HTMLElement>(".ws-search")!;
      expect(toggle.hidden).toBe(false);
      expect(toggle.classList.contains("on")).toBe(false);
      expect(searchBar.hidden).toBe(true);

      toggle.click();
      expect(toggle.classList.contains("on")).toBe(true);
      expect(searchBar.hidden).toBe(false);

      const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
      input.value = "needle";
      input.dispatchEvent(new Event("input"));
      await vi.advanceTimersByTimeAsync(150);
      expect(host.querySelector(".ws-group")).not.toBeNull();

      toggle.click();
      expect(toggle.classList.contains("on")).toBe(false);
      expect(searchBar.hidden).toBe(true);
      expect(host.querySelector(".fv-folder-rows")).not.toBeNull();

      toggle.click();
      await vi.advanceTimersByTimeAsync(200);
      expect(input.value).toBe("needle");
      expect(host.querySelector(".fv-folder-rows")).not.toBeNull();
      expect(onSearch).toHaveBeenCalledTimes(1);

      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(searchBar.hidden).toBe(true);
      expect(document.activeElement).toBe(host.querySelector(".fv-tree"));

      sidebar.setWorkspaceSearch(null);
      sidebar.setArchiveRoot("book.zip");
      expect(toggle.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // Feature: ファイルツリー見出し行によるソートと列非表示時の自動リセット
  // Scenario: 見出し行クリックでソートし、メタデータ到着時に再ソート、ソート列非表示で名前昇順へ戻す
  // Given: フォルダ1件とファイル2件がある
  // When: サイズ列を表示して見出しクリック、さらにサイズ列を非表示にする
  // Then: フォルダ先頭・サイズ降順→昇順へ切り替わり、列非表示で名前昇順へ自動復帰し onSortChange が通知される
  it("Scenario: 見出し行クリックでソートし列非表示で名前昇順へ自動復帰する", async () => {
    const onSortChange = vi.fn();
    let resolveMeta!: (values: { size: number; modified: number; incomplete: boolean; is_link: boolean; child_count?: number }[]) => void;
    const onFolderMetadata = vi.fn(() => new Promise<{ size: number; modified: number; incomplete: boolean; is_link: boolean; child_count?: number }[]>((resolve) => {
      resolveMeta = resolve;
    }));
    const { host, sidebar } = mount({ onFolderMetadata, onSortChange });
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([
      { name: "dir", is_dir: true, is_archive: false },
      { name: "small.txt", is_dir: false, is_archive: false },
      { name: "large.txt", is_dir: false, is_archive: false },
    ]);

    expect([...host.querySelectorAll(".fv-header-col")].map((el) => el.textContent)).toEqual(["名前▲"]);
    const sizeCheck = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    try {
      sizeCheck.click();
      expect([...host.querySelectorAll(".fv-header-col")].map((el) => el.textContent)).toEqual(["名前▲", "サイズ"]);

      host.querySelector<HTMLButtonElement>('[data-sort-column="size"]')!.click();
      expect(onSortChange).toHaveBeenLastCalledWith({ column: "size", direction: "desc" });

      resolveMeta([
        { size: 0, modified: 100, incomplete: false, is_link: false, child_count: 1 },
        { size: 5000, modified: 200, incomplete: false, is_link: false },
        { size: 100, modified: 300, incomplete: false, is_link: false },
      ]);
      await vi.waitFor(() => {
        expect([...host.querySelectorAll<HTMLElement>(".fv-row")].map((r) => r.dataset.relPath)).toEqual([
          "dir",
          "large.txt",
          "small.txt",
        ]);
      });

      host.querySelector<HTMLButtonElement>('[data-sort-column="size"]')!.click();
      expect(onSortChange).toHaveBeenLastCalledWith({ column: "size", direction: "asc" });
      expect([...host.querySelectorAll<HTMLElement>(".fv-row")].map((r) => r.dataset.relPath)).toEqual([
        "dir",
        "small.txt",
        "large.txt",
      ]);

      expect(sidebar.captureViewState().fileTreeSort).toEqual({ column: "size", direction: "asc" });

      sizeCheck.click();
      expect(onSortChange).toHaveBeenLastCalledWith({ column: "name", direction: "asc" });
      expect([...host.querySelectorAll<HTMLElement>(".fv-row")].map((r) => r.dataset.relPath)).toEqual([
        "dir",
        "large.txt",
        "small.txt",
      ]);
    } finally {
      if (sizeCheck.checked) sizeCheck.click();
    }
  });

  // Feature: サイズバーの最小値 0%・単一 50%・全 0 B 0%
  // Scenario: 11 KB と 2 MB では 11 KB が 0%、1 件のみの 11 KB は 50% になる
  // Given: 2 ファイル(11 KB, 2 MB)と 1 ファイル(11 KB)のフォルダ
  // When: サイズ列を表示する
  // Then: 2 ファイル時は [0, 100]%、1 ファイル時は [50]% になる
  it("Scenario: サイズバーは最小値 0%・単一ファイル 50% になる", async () => {
    const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map((p) => ({
      size: p === "small.txt" ? 11 * 1024 : 2 * 1024 * 1024,
      modified: 0,
      incomplete: false,
      is_link: false,
    })));
    const { host, sidebar } = mount({ onFolderMetadata });
    sidebar.setEntries([
      { name: "small.txt", is_dir: false, is_archive: false },
      { name: "big.txt", is_dir: false, is_archive: false },
    ]);
    const sizeCheck = host.querySelector<HTMLInputElement>('input[aria-label="サイズ"]')!;
    try {
      sizeCheck.click();
      await vi.waitFor(() => expect(host.querySelectorAll(".fv-size")[1]?.textContent).toBe("11 KB"));
      expect([...host.querySelectorAll<HTMLElement>(".fv-size")]
        .map((x) => Math.round(parseFloat(x.style.getPropertyValue("--bar-width"))))).toEqual([100, 0]);

      sidebar.setEntries([{ name: "small.txt", is_dir: false, is_archive: false }]);
      await vi.waitFor(() => expect(host.querySelector(".fv-size")?.textContent).toBe("11 KB"));
      expect(Math.round(parseFloat(host.querySelector<HTMLElement>(".fv-size")!.style.getPropertyValue("--bar-width")))).toBe(50);
    } finally {
      if (sizeCheck.checked) sizeCheck.click();
    }
  });

  // Feature: ファイルツリー検索結果の最終更新日表示
  // Scenario: 更新日時列がオフでも検索結果のファイル行マウスオーバーに最終更新日を併記し、一致行は一致テキストのみにする
  // Given: 通常ツリーの更新日時列がオフで、未展開サブフォルダ配下のファイルが検索にヒットする
  // When: ファイルツリー検索を実行し onFolderMetadata が最終更新日を返す
  // Then: ファイル行の title に相対パスと更新日時が併記され、一致行の title は一致テキストのみになり、更新日時取得不可のファイルはパスのみになる
  it("Scenario: 検索結果のファイル行ツールチップに最終更新日を併記する", async () => {
    vi.useFakeTimers();
    try {
      const modified = new Date(2026, 11, 6, 18, 5).getTime();
      const expectedDate = new Date(modified).toLocaleDateString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit" });
      const expectedTime = new Date(modified).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
      const onFolderMetadata = vi.fn(async (paths: string[]) => paths.map((p) => (
        p === "sub/note.md"
          ? { size: 120, modified, incomplete: false, is_link: false }
          : { size: 0, modified: null, incomplete: true, is_link: false }
      )));
      const onSearch = vi.fn(async () => ({
        results: [
          { rel_path: "sub/note.md", line: 0, col: 0, preview: "needle here", highlights: [[0, 6] as [number, number]], is_filename: false, score: 0 },
          { rel_path: "missing.md", line: 1, col: 0, preview: "needle missing", highlights: [[0, 6] as [number, number]], is_filename: false, score: 0 },
        ],
        scanned_files: 2,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "fuzzy" as const,
      }));
      const { host, sidebar } = mount({ onSearch, onFolderMetadata });
      sidebar.setWorkspaceSearch("C:\\workspace");
      sidebar.setEntries([{ name: "sub", is_dir: true, is_archive: false }]);

      host.querySelector<HTMLButtonElement>(".fv-search-toggle")!.click();
      const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
      input.value = "needle";
      input.dispatchEvent(new Event("input"));
      await vi.advanceTimersByTimeAsync(150);
      await Promise.resolve();
      await Promise.resolve();

      const groups = [...host.querySelectorAll<HTMLElement>(".ws-group")];
      expect(groups).toHaveLength(2);
      expect(groups[0].title).toBe("missing.md");
      expect(groups[1].title).toBe(`sub/note.md\n更新日時: ${expectedDate} ${expectedTime}`);
      const matches = [...host.querySelectorAll<HTMLElement>(".ws-match")];
      expect(matches[0].title).toBe("needle missing");
      expect(matches[1].title).toBe("needle here");
      expect(onFolderMetadata).toHaveBeenCalledWith(["missing.md", "sub/note.md"], false);
    } finally {
      vi.useRealTimers();
    }
  });

  // Scenario: 検索結果一覧が表示された後にキーボード上下で結果一覧を移動でき、エディタへフォーカスを奪われない
  // Given: 検索結果が3件表示されており、onOpen 内でエディタ入力要素へ focus() が呼ばれる
  // When: 検索欄で ArrowDown を押し、続けてアクティブ要素（.fv-tree）上で ArrowDown・ArrowUp を押す
  // Then: フォーカスは .fv-tree に維持され、検索結果一覧の選択が上下に移動して各結果が開かれる
  it("Scenario: 検索結果表示後に上下キーで結果一覧を移動できエディタへフォーカスを奪われない", async () => {
    vi.useFakeTimers();
    try {
      const hit1 = { rel_path: "a.md", line: 1, col: 0, preview: "needle 1", highlights: [[0, 6] as [number, number]], is_filename: false, score: 0 };
      const hit2 = { rel_path: "a.md", line: 5, col: 0, preview: "needle 2", highlights: [[0, 6] as [number, number]], is_filename: false, score: 0 };
      const hit3 = { rel_path: "b.md", line: 2, col: 0, preview: "needle 3", highlights: [[0, 6] as [number, number]], is_filename: false, score: 0 };
      const onSearch = vi.fn(async () => ({
        results: [hit1, hit2, hit3],
        scanned_files: 2,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "fuzzy" as const,
      }));
      const editorInput = document.createElement("textarea");
      const onOpen = vi.fn(async () => {
        editorInput.focus();
      });
      const { host, sidebar } = mount({ onSearch, onOpen });
      document.body.appendChild(editorInput);
      sidebar.setWorkspaceSearch("C:\\workspace");
      sidebar.setEntries([{ name: "a.md", is_dir: false, is_archive: false }]);

      host.querySelector<HTMLButtonElement>(".fv-search-toggle")!.click();
      const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
      input.value = "needle";
      input.dispatchEvent(new Event("input"));
      await vi.advanceTimersByTimeAsync(150);
      await Promise.resolve();

      const tree = host.querySelector<HTMLElement>(".fv-tree")!;
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();

      expect(document.activeElement).toBe(tree);
      expect(onOpen).toHaveBeenLastCalledWith(hit1, false, expect.objectContaining({ pat: "needle" }));
      expect(host.querySelectorAll(".ws-match")[0].classList.contains("sel")).toBe(true);

      // そのままツリー上で ArrowDown → 2件目へ移動し、フォーカスは .fv-tree のまま
      const down2 = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
      tree.dispatchEvent(down2);
      await Promise.resolve();
      await Promise.resolve();

      expect(down2.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(tree);
      expect(onOpen).toHaveBeenLastCalledWith(hit2, false, expect.objectContaining({ pat: "needle" }));
      expect(host.querySelectorAll(".ws-match")[1].classList.contains("sel")).toBe(true);

      // ArrowUp → 1件目へ戻る
      const up1 = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
      tree.dispatchEvent(up1);
      await Promise.resolve();
      await Promise.resolve();

      expect(up1.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(tree);
      expect(onOpen).toHaveBeenLastCalledWith(hit1, false, expect.objectContaining({ pat: "needle" }));
      expect(host.querySelectorAll(".ws-match")[0].classList.contains("sel")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // Scenario: 検索結果行をクリックして開いた後もフォーカスが検索結果一覧に維持され、そのまま上下キーで移動できる
  // Given: 検索結果が2件表示されており、onOpen 内でエディタ入力要素へ focus() が呼ばれる
  // When: 1件目の .ws-match をクリックし、続いて .fv-tree 上で ArrowDown を押す
  // Then: クリック後にフォーカスは .fv-tree へ復帰し、続く ArrowDown で2件目が選択・オープンされる
  it("Scenario: 検索結果行クリック後もフォーカスが結果一覧に維持され上下キーで次行へ移れる", async () => {
    vi.useFakeTimers();
    try {
      const hit1 = { rel_path: "a.md", line: 1, col: 0, preview: "needle 1", highlights: [[0, 6] as [number, number]], is_filename: false, score: 0 };
      const hit2 = { rel_path: "b.md", line: 2, col: 0, preview: "needle 2", highlights: [[0, 6] as [number, number]], is_filename: false, score: 0 };
      const onSearch = vi.fn(async () => ({
        results: [hit1, hit2],
        scanned_files: 2,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "fuzzy" as const,
      }));
      const editorInput = document.createElement("textarea");
      const onOpen = vi.fn(async () => {
        editorInput.focus();
      });
      const { host, sidebar } = mount({ onSearch, onOpen });
      document.body.appendChild(editorInput);
      sidebar.setWorkspaceSearch("C:\\workspace");
      sidebar.setEntries([{ name: "a.md", is_dir: false, is_archive: false }]);

      host.querySelector<HTMLButtonElement>(".fv-search-toggle")!.click();
      const input = host.querySelector<HTMLInputElement>(".ws-search-row input")!;
      input.value = "needle";
      input.dispatchEvent(new Event("input"));
      await vi.advanceTimersByTimeAsync(150);
      await Promise.resolve();

      const tree = host.querySelector<HTMLElement>(".fv-tree")!;
      const matches = host.querySelectorAll<HTMLElement>(".ws-match");
      matches[0].click();
      await Promise.resolve();
      await Promise.resolve();

      expect(document.activeElement).toBe(tree);
      expect(matches[0].classList.contains("sel")).toBe(true);

      tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();

      expect(document.activeElement).toBe(tree);
      expect(onOpen).toHaveBeenLastCalledWith(hit2, false, expect.objectContaining({ pat: "needle" }));
      expect(host.querySelectorAll(".ws-match")[1].classList.contains("sel")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // Feature: 機密アーカイブ自動クローズ時のツリー折りたたみと展開内容破棄
  // Scenario: collapseAndUnloadArchives で該当7zのみ折りたたまれ子行と読込済み状態が破棄される
  // Given: secret.7z が展開され内部ファイルが一覧表示されており、他フォルダも展開されている
  // When: collapseAndUnloadArchives(["secret.7z"]) を呼び、再度 secret.7z を展開する
  // Then: secret.7z の子行が消えて折りたたまれ、再展開時に onExpandArchive が再度呼ばれる
  it("Scenario: collapseAndUnloadArchives で該当7zを折りたたんで子行を破棄し再展開時に再取得させる", async () => {
    const onExpandFolder = vi.fn(async () => [{ name: "doc.md", is_dir: false, is_archive: false }]);
    const { host, ports, sidebar } = mount({ onExpandFolder });
    ports.onExpandArchive.mockResolvedValue(["inside.txt"]);
    sidebar.setEntries([
      { name: "secret.7z", is_dir: false, is_archive: true },
      { name: "docs", is_dir: true, is_archive: false },
    ]);

    const clickArchive = () =>
      [...host.querySelectorAll<HTMLElement>(".fv-row")]
        .find((row) => row.textContent?.includes("secret.7z"))!
        .click();

    clickArchive();
    await vi.waitFor(() => expect(host.textContent).toContain("inside.txt"));
    expect(ports.onExpandArchive).toHaveBeenCalledTimes(1);

    const changed = sidebar.collapseAndUnloadArchives(["secret.7z"]);
    expect(changed).toBe(true);
    expect(host.textContent).not.toContain("inside.txt");

    // 再展開時に childrenLoaded が破棄されているためバックエンドへ再取得が走る
    clickArchive();
    await vi.waitFor(() => expect(ports.onExpandArchive).toHaveBeenCalledTimes(2));
  });

  // Feature: タブ復帰時の未展開アーカイブ保護と存在確認失敗吸収 (H-9)
  // Scenario: 未展開の機密アーカイブの検索結果は復元時に自動展開（パスワード入力誘発）しない
  // Given: secret.7z は未展開（expandedRelPaths に含まれない）だが、保存済み検索結果に secret.7z::memo.txt と keep.txt が含まれる
  // When: restoreViewState を実行する
  // Then: onExpandArchive("secret.7z") は一度も呼ばれず、keep.txt のみ残る
  it("Scenario: 未展開の機密アーカイブは検索結果復元時に自動展開しない", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandFolder.mockResolvedValue([
      { name: "keep.txt", is_dir: false, is_archive: false },
      { name: "secret.7z", is_dir: false, is_archive: true },
    ]);
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([
      { name: "keep.txt", is_dir: false, is_archive: false },
      { name: "secret.7z", is_dir: false, is_archive: true },
    ]);
    const saved = sidebar.captureViewState();
    saved.search = {
      ...saved.search!,
      open: true,
      pattern: "needle",
      outcome: {
        results: [
          { rel_path: "secret.7z::memo.txt", line: 1, col: 0, preview: "secret needle", highlights: [[7, 6]], is_filename: false, score: 0 },
          { rel_path: "keep.txt", line: 1, col: 0, preview: "keep needle", highlights: [[5, 6]], is_filename: false, score: 0 },
        ],
        scanned_files: 2,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "strict",
      },
      partial: [],
    };

    await expect(sidebar.restoreViewState(saved)).resolves.toBeUndefined();

    expect(ports.onExpandArchive).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".ws-group")).toHaveLength(1);
    expect(host.querySelector(".ws-file")?.textContent).toBe("keep.txt");
  });

  // Scenario: 展開済みアーカイブの存在確認で onExpandArchive が reject しても restoreViewState は失敗しない
  // Given: data.zip が展開済みで、検索結果フィルタ時の onExpandArchive が reject する
  // When: restoreViewState を実行する
  // Then: reject せず完了し、data.zip の結果だけ除外される
  it("Scenario: 展開済みアーカイブの存在確認が reject しても restoreViewState は失敗しない", async () => {
    const { host, ports, sidebar } = mount();
    ports.onExpandArchive
      .mockResolvedValueOnce(["inside.txt"])
      .mockRejectedValueOnce(new Error("password cancelled"));
    sidebar.setWorkspaceSearch("C:\\workspace");
    sidebar.setEntries([{ name: "data.zip", is_dir: false, is_archive: true }]);
    const saved = sidebar.captureViewState();
    saved.expandedRelPaths = ["data.zip"];
    saved.search = {
      ...saved.search!,
      pattern: "needle",
      outcome: {
        results: [
          { rel_path: "data.zip::inside.txt", line: 1, col: 0, preview: "needle", highlights: [[0, 6]], is_filename: false, score: 0 },
        ],
        scanned_files: 1,
        skipped_files: 0,
        hit_file_limit: false,
        hit_result_limit: false,
        pattern_error: null,
        file_name_match_mode: "strict",
      },
      partial: [],
    };

    await expect(sidebar.restoreViewState(saved)).resolves.toBeUndefined();
    expect(host.querySelectorAll(".ws-group")).toHaveLength(0);
  });

  // Feature: Sidebar.dispose (M-10)
  // Scenario: dispose() でドラッグ状態と document リスナーを安全に解放する
  // Given: Sidebar がマウントされている
  // When: sidebar.dispose() を呼び、その後 document へ pointerdown を送る
  // Then: 例外なく解放される
  it("Scenario: dispose() でドラッグ状態とリスナーを解放する", () => {
    const { sidebar } = mount();
    sidebar.setEntries([{ name: "a.txt", is_dir: false, is_archive: false }]);
    expect(() => sidebar.dispose()).not.toThrow();
    document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
});
