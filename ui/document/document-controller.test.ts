import { describe, expect, it, vi } from "vitest";
import * as api from "../api";
import type { DocInfo } from "../api";
import {
  DocumentController,
  type DocumentControllerServices,
  type DocumentView,
} from "./document-controller";
import { fileNameOf } from "../workspace/memo-name";
import { formatTitleBar } from "../shared/format";
import { isPasswordCancelled, withArchivePassword } from "../workspace/archive-password";
import { confirmSaveDiscard, promptFields } from "../shared/prompt";
import * as saveFormat from "./save-format";
import { showError } from "../shared/dialogs";

vi.mock("../shared/prompt", async (importOriginal) => ({
  ...await importOriginal<typeof import("../shared/prompt")>(),
  confirmSaveDiscard: vi.fn(),
}));
vi.mock("../shared/dialogs", () => ({ showError: vi.fn(async () => {}) }));

function services(): DocumentControllerServices {
  return {
    api,
    showError,
    confirmSaveDiscard,
    promptFields,
    promptSaveFormat: (current) => saveFormat.promptSaveFormat(current),
    saveFormatFields: saveFormat.saveFormatFields,
    saveFormatFromValues: saveFormat.saveFormatFromValues,
    isPasswordCancelled,
    withArchivePassword,
  };
}

const info = (overrides: Partial<DocInfo> = {}): DocInfo => ({
  kind: "text",
  line_count: 42,
  indexed_line_count: overrides.line_count ?? 42,
  line_count_estimated: false,
  index_id: 0,
  enc: "sjis",
  eol: "lf",
  path: "C:\\work\\memo.txt",
  entries: null,
  folder_entries: null,
  folder_root: null,
  view_only: false,
  is_binary: false,
  byte_len: 1234,
  is_huge: false,
  modified_at: 1720000000000,
  effective_extension: null,
  ...overrides,
});

function fakeView() {
  const view = {
    editor: {
      open: vi.fn(),
      setExternalFilePath: vi.fn(),
      setRegisteredCommandPath: vi.fn(),
      focus: vi.fn(),
      goTo: vi.fn(),
      captureViewState: vi.fn(() => ({
        anchor: { line: 0, col: 0 },
        caret: { line: 0, col: 0 },
        topLine: 0,
        wrapIntraLinePx: 0,
        scrollLeft: 0,
      })),
      restoreViewState: vi.fn(async () => {}),
    },
    statusbar: { setFormat: vi.fn(), setLineCount: vi.fn() },
    fileStatusbar: { setByteSize: vi.fn(), setModifiedAt: vi.fn() },
    addressbar: { render: vi.fn() },
    sidebar: {
      setWorkspaceSearch: vi.fn(),
      setArchiveEntries: vi.fn(),
      setArchiveRoot: vi.fn(),
      setEntries: vi.fn(),
      selectByRelPath: vi.fn(),
    },
    setSidebar: vi.fn(),
    setLoading: vi.fn(),
    setTitle: vi.fn(),
    onDocumentChange: vi.fn(),
    onSessionChange: vi.fn(),
    hideExternalBanner: vi.fn(),
    pickSavePath: vi.fn(async (): Promise<string | null> => null),
  } satisfies DocumentView;
  return { view, controller: new DocumentController(view, services()) };
}

it("Scenario: 参照切れの元のパスをアドレスバーに表示する", () => {
  // Given: 参照切れの文書を表示する
  const { view, controller } = fakeView();
  // When: 元のパスを渡す
  const path = "C:\\work\\missing.csv";
  controller.showMissingDocument(path);
  // Then: アドレスバーに元のパスが出る
  expect(view.addressbar.render).toHaveBeenCalledWith(path, null);
});

describe("Feature: DocumentController", () => {
  // Feature: デフォルト保存先の失効
  // Scenario: 保存先が使えなくても本文と仮名を保持して保存先を選び直せる
  // Given: 削除された保存先、または保存先の取得失敗がある＋由来文書
  // When: 保存を開始してキャンセルする
  // Then: 理由を案内してフォルダ指定なしの保存ダイアログを開き、文書は未保存のまま残る
  it.each(["C:\\missing\\memo2.txt", null])("Scenario: 使えない保存先から別の保存先を選べる (%s)", async (candidate) => {
    const { view } = fakeView();
    const error = vi.fn(async () => {});
    const controller = new DocumentController(view, {
      ...services(),
      showError: error,
      api: { ...api, newDoc: vi.fn(async () => {}), pathIsDirectory: vi.fn(async () => false) },
    });
    await controller.newFile(false, "C:\\missing", candidate);
    controller.onEdit(5);
    expect(await controller.save()).toBe(false);
    expect(error).toHaveBeenCalledWith("デフォルトの保存フォルダを使用できません", expect.any(String));
    expect(view.pickSavePath).toHaveBeenCalledWith(candidate ? "memo2.txt" : "memo.txt");
    expect(controller.current.dirty).toBe(true);
    expect(controller.current.draftSavePath).toBe(candidate);
    expect(controller.current.savePath).toBeNull();
    expect(controller.current.lineCount).toBe(5);
  });

  // Feature: 仮保存文書の保存失敗
  // Scenario: 権限エラーの後も本文と候補を失わず保存を再試行する
  // Given: 仮保存パスの文書と保存権限エラー
  // When: 保存に失敗した後に保存先を変更して再試行する
  // Then: 未保存状態と本文を維持し、2回目は選んだ先へ保存できる
  it("Scenario: 仮保存パスの保存失敗後に再試行できる", async () => {
    const { view } = fakeView();
    const saveFile = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce({ kind: "saved", modified_at: null });
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, newDoc: vi.fn(async () => {}), pathIsDirectory: vi.fn(async () => true), saveFile },
      promptSaveFormat: vi.fn(async (current) => ({ encoding: current.encoding, eol: current.eol })),
    });
    await controller.newFile(false, "C:\\notes", "C:\\notes\\memo.txt");
    controller.onEdit(8);
    view.pickSavePath.mockResolvedValueOnce("C:\\notes\\memo.txt");
    expect(await controller.save()).toBe(false);
    expect(controller.current).toMatchObject({ dirty: true, savePath: null, draftSavePath: "C:\\notes\\memo.txt", lineCount: 8 });
    view.pickSavePath.mockResolvedValueOnce("C:\\other\\memo.txt");
    expect(await controller.save()).toBe(true);
    expect(controller.current).toMatchObject({ dirty: false, savePath: "C:\\other\\memo.txt", lineCount: 8 });
  });
  // Feature: ＋ボタンの仮保存パス
  // Scenario: 仮名の表示からキャンセル、保存、通常保存へ進む
  // Given: 実ファイルを作らずに仮保存パスを割り当てた新規文書
  // When: 初回保存をキャンセルした後、別名で保存して再度保存する
  // Then: キャンセルでは未保存状態を保持し、初回保存ではOSダイアログ後に保存形式を選んで選択先へ保存する
  it("Scenario: 仮保存パスを表示し初回保存はOSダイアログと保存形式ダイアログを使う", async () => {
    const { view } = fakeView();
    const saveFile = vi.fn(async () => ({ kind: "saved" as const, modified_at: null }));
    const promptFields = vi.fn();
    const promptSaveFormat = vi.fn(async (current) => ({ encoding: current.encoding, eol: current.eol }));
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, newDoc: vi.fn(async () => {}), saveFile, pathIsDirectory: vi.fn(async () => true) },
      promptFields,
      promptSaveFormat,
    });
    await controller.newFile(false, "C:\\notes", "C:\\notes\\memo1.txt");
    controller.onEdit(3);
    expect(view.addressbar.render).toHaveBeenLastCalledWith("C:\\notes\\memo1.txt", null, true);
    expect(controller.current.savePath).toBeNull();
    expect(controller.current.displayPath).toBe("");
    expect(await controller.save()).toBe(false);
    expect(controller.current.dirty).toBe(true);
    expect(controller.current.draftSavePath).toBe("C:\\notes\\memo1.txt");
    expect(saveFile).not.toHaveBeenCalled();
    view.pickSavePath.mockResolvedValueOnce("C:\\elsewhere\\chosen.txt");
    expect(await controller.save()).toBe(true);
    expect(view.pickSavePath).toHaveBeenLastCalledWith("C:\\notes\\memo1.txt");
    expect(saveFile).toHaveBeenLastCalledWith("C:\\elsewhere\\chosen.txt", "utf8", "crlf");
    expect(controller.current.savePath).toBe("C:\\elsewhere\\chosen.txt");
    expect(controller.current.draftSavePath).toBeUndefined();
    expect(promptFields).not.toHaveBeenCalled();
    expect(promptSaveFormat).toHaveBeenCalledTimes(1);
    expect(view.addressbar.render).toHaveBeenLastCalledWith("C:\\elsewhere\\chosen.txt", null);
    controller.onEdit(4);
    expect(await controller.save()).toBe(true);
    expect(view.pickSavePath).toHaveBeenCalledTimes(2);
  });
  // Given: `openPath` mockが`info()`を返すDocumentController
  // When: `controller.openPath("C:\\work\\memo.txt")`
  // Then: trueを返し、mockが同じpathで呼ばれる
  it("Scenario: uses the injected document API boundary", async () => {
    const { view } = fakeView();
    const openPath = vi.fn().mockResolvedValue(info());
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, openPath },
    });

    expect(await controller.openPath("C:\\work\\memo.txt")).toBe(true);
    expect(openPath).toHaveBeenCalledWith("C:\\work\\memo.txt");
  });

  // Feature: 形式を指定して開く
  // Scenario: 直接ファイルを指定形式で開き直す
  // Given: `memo.bin`をtxtとして開く文書APIがある
  // When: `controller.openPath("C:\work\memo.bin", false, "txt")`を呼ぶ
  // Then: 実パスと指定形式をそのままAPIへ渡す
  it("Scenario: 直接ファイルの形式指定を文書APIへ渡す", async () => {
    const { view } = fakeView();
    const openPath = vi.fn().mockResolvedValue(info({
      path: "C:\\work\\memo.bin",
      effective_extension: "txt",
    }));
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, openPath },
    });

    expect(await controller.openPath("C:\\work\\memo.bin", false, "txt")).toBe(true);

    expect(openPath).toHaveBeenCalledWith("C:\\work\\memo.bin", "txt");
    expect(controller.current.effectiveExtension).toBe("txt");
  });

  // Feature: 形式を指定してファイルを開く
  // Scenario: 指定形式をbackendへ渡して有効拡張子を表示セッションへ反映する
  // Given: `memo.bin`をtxtとして開いた結果を返す文書API
  // When: `selectEntry("memo.bin", "txt")`を呼ぶ
  // Then: txt指定がAPIへ渡り、現在のセッションはtxtを有効拡張子として持つ
  it("Scenario: 指定形式を選択APIと表示セッションへ渡す", async () => {
    const { view } = fakeView();
    const selectEntry = vi.fn().mockResolvedValue(info({
      path: "C:\\work\\memo.bin",
      folder_root: "C:\\work",
      effective_extension: "txt",
    }));
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, selectEntry },
    });

    expect(await controller.selectEntry("memo.bin", "txt")).toBe(true);
    expect(selectEntry).toHaveBeenCalledWith("memo.bin", "txt");
    expect(controller.current.effectiveExtension).toBe("txt");
  });

  // Feature: アーカイブ内部項目のMarkdown判定
  // Scenario: 拡張子を持たない内部項目をmdとして開く
  // Given: `archive.bin::memo.bin`をmd指定で返す文書APIがある
  // When: `selectEntry`を呼ぶ
  // Then: エディタへMarkdown文書として通知する
  it("Scenario: アーカイブ内項目の指定形式をMarkdown表示へ反映する", async () => {
    const { view } = fakeView();
    const selectEntry = vi.fn().mockResolvedValue(info({
      kind: "archive",
      path: "C:\\work\\archive.bin",
      folder_root: "C:\\work",
      effective_extension: "md",
    }));
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, selectEntry },
    });
    controller.setSelectedRelPath("archive.bin::memo.bin");

    expect(await controller.selectEntry("archive.bin::memo.bin", "md")).toBe(true);

    expect(view.editor.open).toHaveBeenLastCalledWith(42, false, false, "C:\\work\\archive.bin", true);
  });

  // Feature: エディタの登録コマンド対象
  // Scenario: アーカイブ内項目を表示する
  // Given: 編集可能なアーカイブ内項目のDocInfoがある
  // When: 文書情報をDocumentControllerへ反映する
  // Then: Explorer用pathは保持し、登録コマンド用pathは無効にする
  it("Scenario: アーカイブ内項目へ登録コマンドを渡さない", () => {
    const { view, controller } = fakeView();
    controller.setSelectedRelPath("archive.bin::memo.txt");

    controller.applyDocInfo(info({
      kind: "archive",
      path: "C:\\work\\archive.bin",
      folder_root: "C:\\work",
      view_only: false,
    }));

    expect(view.editor.setRegisteredCommandPath).toHaveBeenLastCalledWith(null);
  });

  // Feature: 削除後に編集中の本文を消去する
  // Scenario: 開いているファイルがごみ箱へ移動される
  // Given: フォルダ内の`memo.txt`を選択している
  // When: DocumentControllerへ削除済みを通知する
  // Then: フォルダルートへ戻り、エディタとプレビューを空にする
  it("Scenario: 削除後はフォルダルートへ戻り本文を消去する", () => {
    const { view, controller } = fakeView();
    Object.assign(controller.current, {
      folderRoot: "C:\\work",
      displayPath: "C:\\work\\memo.txt",
      selectedRelPath: "memo.txt",
      savePath: "C:\\work\\memo.txt",
      dirty: true,
    });

    controller.markDeleted();

    expect(controller.current.savePath).toBeNull();
    expect(controller.current.selectedRelPath).toBe("");
    expect(controller.current.displayPath).toBe("C:\\work");
    expect(controller.current.folderRoot).toBe("C:\\work");
    expect(controller.current.lineCount).toBe(1);
    expect(controller.current.dirty).toBe(false);
    expect(view.editor.open).toHaveBeenLastCalledWith(1, false, false, null, false);
    expect(view.addressbar.render).toHaveBeenLastCalledWith("C:\\work", "C:\\work");
    expect(view.onDocumentChange).toHaveBeenLastCalledWith(controller.current, false);
  });

  // Feature: 削除のセッション内アンドゥ
  // Scenario: 復元したファイルを保存対象へ戻す
  // Given: 削除済みとして保存先を失った文書がある
  // When: `markRestored`へ元の相対パスと絶対パスを渡す
  // Then: 保存先・表示パス・選択パスを復元する
  it("Scenario: 復元後は元の保存先へ戻す", () => {
    const { view, controller } = fakeView();
    controller.markDeleted();

    controller.markRestored("memo.txt", "C:\\work\\memo.txt");

    expect(controller.current.savePath).toBe("C:\\work\\memo.txt");
    expect(controller.current.displayPath).toBe("C:\\work\\memo.txt");
    expect(controller.current.selectedRelPath).toBe("memo.txt");
    expect(view.addressbar.render).toHaveBeenLastCalledWith("C:\\work\\memo.txt", null);
    expect(view.editor.setExternalFilePath).toHaveBeenLastCalledWith("C:\\work\\memo.txt", false);
  });

  // Given: first.txtとsecond.txtのopen結果が未解決
  // When: 両方を開き、firstの結果を先に解決してからsecondを解決
  // Then: firstはfalse、secondはtrue、current.savePathは`C:\\work\\second.txt`
  it("Scenario: 捨てた古い読込結果で後から開いた文書を上書きしない", async () => {
    const { controller } = fakeView();
    let resolveFirst!: (value: DocInfo) => void;
    let resolveSecond!: (value: DocInfo) => void;
    vi.spyOn(api, "openPath").mockImplementation((path) => new Promise((resolve) => {
      if (path.endsWith("first.txt")) resolveFirst = resolve;
      else resolveSecond = resolve;
    }));

    const first = controller.openPath("C:\\work\\first.txt", false);
    const second = controller.openPath("C:\\work\\second.txt", false);
    resolveFirst(info({ path: "C:\\work\\first.txt" }));
    expect(await first).toBe(false);
    resolveSecond(info({ path: "C:\\work\\second.txt" }));

    expect(await second).toBe(true);
    expect(controller.current.savePath).toBe("C:\\work\\second.txt");
  });

  // Feature: 非同期文書操作の世代管理
  // Scenario: 新規文書作成中に別の文書を開く
  // Given: newDocとopenPathの結果が未解決
  // When: newFileを開始してからopenPathを完了する
  // Then: 古いnewFileの結果で現在の文書を上書きしない
  it("Scenario: 新規文書作成中に開いた文書を古い結果で上書きしない", async () => {
    let resolveNewDoc!: () => void;
    const newDoc = vi.fn(() => new Promise<void>((resolve) => { resolveNewDoc = resolve; }));
    const openPath = vi.fn().mockResolvedValue(info({ path: "C:\\work\\opened.txt" }));
    const { view } = fakeView();
    const raceController = new DocumentController(view, {
      ...services(),
      api: { ...api, newDoc, openPath },
    });

    const creating = raceController.newFile(false);
    const opening = raceController.openPath("C:\\work\\opened.txt", false);
    expect(await opening).toBe(true);
    resolveNewDoc();
    await creating;

    expect(raceController.current.savePath).toBe("C:\\work\\opened.txt");
  });

  // Feature: 新規メモ入力
  // Scenario: 新規メモの名前・拡張子・保存形式を入力する
  // Given: promptFieldsが名前と拡張子と保存形式を返す
  // When: promptMemoSpecを呼ぶ
  // Then: 名前をtrimしてMemoCreationSpecへ変換し、拡張子と保存形式の候補を共有する
  it("Scenario: 新規メモの入力項目を共通定義から組み立てる", async () => {
    const { view } = fakeView();
    const promptFieldsMock = vi.fn(async (..._args: Parameters<typeof promptFields>) => [" memo ", "md", "sjis", "lf"]);
    const controller = new DocumentController(view, { ...services(), promptFields: promptFieldsMock });

    await expect(controller.promptMemoSpec()).resolves.toEqual({
      memo: { stem: "memo", extension: "md" },
      format: { encoding: "sjis", eol: "lf" },
    });
    expect(promptFieldsMock).toHaveBeenCalledOnce();
    expect(promptFieldsMock.mock.calls[0][0]).toBe("新規メモ作成");
    expect(promptFieldsMock.mock.calls[0][1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "ファイル名", value: "memo" }),
      expect.objectContaining({ label: "拡張子", value: "txt" }),
      expect.objectContaining({ label: "文字コード", value: "utf8" }),
      expect.objectContaining({ label: "改行コード", value: "crlf" }),
    ]));
    expect(promptFieldsMock.mock.calls[0][2]).toEqual({});
  });

  // Feature: 新規メモの既定保存形式
  // Scenario: 選択中文書の形式にかかわらずUTF-8/CRLFを初期値にする
  // Given: 現在の文書がShift-JIS/LFで開かれている
  // When: `promptMemoSpec`を呼ぶ
  // Then: 新規メモの文字コードと改行コードの入力値はUTF-8/CRLFになる
  it("Scenario: 新規メモは現在文書の形式を引き継がない", async () => {
    const { view } = fakeView();
    const promptFieldsMock = vi.fn(async (..._args: Parameters<typeof promptFields>) => [
      "memo", "txt", "utf8", "crlf",
    ]);
    const controller = new DocumentController(view, { ...services(), promptFields: promptFieldsMock });
    controller.applyDocInfo(info({ enc: "sjis", eol: "lf" }));

    await controller.promptMemoSpec();

    expect(promptFieldsMock.mock.calls[0][1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "文字コード", value: "utf8" }),
      expect.objectContaining({ label: "改行コード", value: "crlf" }),
    ]));
  });

  // Feature: 新規メモ名の初期採番
  // Scenario: ダイアログ表示後に拡張子だけを変更しても入力名を保持する
  // Given: `nextMemoPath`が初期値`memo1.txt`を返す
  // When: フォルダを指定して拡張子を`md`へ変更する
  // Then: ダイアログのファイル名は`memo1`のまま、作成仕様も`memo1.md`になる
  it("Scenario: 拡張子変更で入力済みのメモ名を保持する", async () => {
    const { view } = fakeView();
    const nextMemoPath = vi.spyOn(api, "nextMemoPath")
      .mockResolvedValueOnce("C:\\work\\memo1.txt");
    const promptFieldsMock = vi.fn(async (
      _title: string,
      fields: Parameters<typeof promptFields>[1],
    ) => {
      expect(fields[0].value).toBe("memo1");
      const setValue = (index: number, value: string) => { fields[index].value = value; };
      await fields[1].onChange?.("md", ["memo1", "md"], setValue);
      expect(fields[0].value).toBe("memo1");
      return ["memo1", "md", "utf8", "crlf"];
    });
    const controller = new DocumentController(view, { ...services(), promptFields: promptFieldsMock });

    await expect(controller.promptMemoSpec("C:\\work")).resolves.toEqual({
      memo: { stem: "memo1", extension: "md" },
      format: { encoding: "utf8", eol: "crlf" },
    });
    expect(nextMemoPath).toHaveBeenCalledOnce();
    expect(nextMemoPath).toHaveBeenCalledWith("C:\\work", "memo", "txt");
  });

  // Feature: 無題メモの既定保存先
  // Scenario: 下書き保存先を保存ダイアログの既定ファイルへ反映する
  // Given: 新規文書の下書き保存先がデスクトップ
  // When: 無題文書を保存する
  // Then: memo.txtの既定パスがデスクトップ配下になる
  it("Scenario: 無題メモの既定保存先を保存ダイアログへ渡す", async () => {
    const { view } = fakeView();
    const newDoc = vi.fn(async () => {});
    const promptFieldsMock = vi.fn(async (..._args: Parameters<typeof promptFields>) => [
      "memo", "txt", "utf8", "crlf",
    ]);
    const saveFile = vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, newDoc, saveFile },
      promptFields: promptFieldsMock,
    });
    await controller.newFile(false, "C:\\Users\\sample\\Desktop");
    view.pickSavePath.mockResolvedValueOnce("C:\\Users\\sample\\Desktop\\memo.txt");

    expect(await controller.saveAs()).toBe(true);
    expect(view.pickSavePath).toHaveBeenCalledWith("C:\\Users\\sample\\Desktop\\memo.txt");
  });

  // Feature: 新規メモ保存後の形式継承
  // Scenario: 上書き保存でも新規作成時の文字コードと改行コードを使う
  // Given: 新規メモをShift-JIS/LFで保存済み
  // When: 本文を編集して上書き保存する
  // Then: 2回目の保存にもShift-JIS/LFを渡す
  it("Scenario: 新規メモ保存後の上書き保存は選択形式を継承する", async () => {
    const { view } = fakeView();
    const saveFile = vi.fn(async () => ({ kind: "saved" as const, modified_at: null }));
    const promptFieldsMock = vi.fn(async (..._args: Parameters<typeof promptFields>) => [
      "memo", "txt", "sjis", "lf",
    ]);
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, saveFile },
      promptFields: promptFieldsMock,
    });
    view.pickSavePath.mockResolvedValueOnce("C:\\work\\memo.txt");

    expect(await controller.saveAs()).toBe(true);
    controller.onEdit(2);
    expect(await controller.save()).toBe(true);

    expect(saveFile).toHaveBeenNthCalledWith(2, "C:\\work\\memo.txt", "sjis", "lf");
  });

  // Feature: フォルダ内の無題メモ保存
  // Scenario: 保存ボタンで表示する名前ダイアログに採番済み初期値を出す
  // Given: フォルダルート`C:\\work`と既存の`memo.txt`、空き名`memo1.txt`
  // When: 無題文書で`saveAs()`を呼ぶ
  // Then: ダイアログ表示前に採番され、`memo1.txt`へ保存する
  it("Scenario: 保存ボタンより前に名前を採番してダイアログへ表示する", async () => {
    const { view } = fakeView();
    const nextMemoPath = vi.spyOn(api, "nextMemoPath").mockResolvedValueOnce("C:\\work\\memo1.txt");
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });
    vi.spyOn(api, "listFolderEntries").mockResolvedValueOnce([]);
    const promptFieldsMock = vi.fn(async (
      _title: string,
      fields: Parameters<typeof promptFields>[1],
    ) => {
      expect(fields[0].value).toBe("memo1");
      return ["memo1", "txt", "utf8", "crlf"];
    });
    const controller = new DocumentController(view, { ...services(), promptFields: promptFieldsMock });
    controller.applyDocInfo(info({ path: "C:\\work", folder_root: "C:\\work", folder_entries: [] }));
    nextMemoPath.mockClear();

    expect(await controller.saveAs()).toBe(true);
    expect(nextMemoPath).toHaveBeenCalledTimes(1);
    expect(api.saveFile).toHaveBeenCalledWith("C:\\work\\memo1.txt", "utf8", "crlf");
  });

  // Feature: 保存用新規メモの拡張子変更
  // Scenario: 保存ダイアログで拡張子を変更しても入力名をそのまま保存する
  // Given: 初期候補`memo1.txt`が返る
  // When: フォルダ内の無題文書で拡張子を`md`へ変更して保存する
  // Then: `memo1.md`へ保存し、採番は初期候補の1回だけ行う
  it("Scenario: 保存ダイアログの拡張子変更で入力名を保持する", async () => {
    const { view } = fakeView();
    const nextMemoPath = vi.spyOn(api, "nextMemoPath")
      .mockResolvedValueOnce("C:\\work\\memo1.txt");
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });
    vi.spyOn(api, "listFolderEntries").mockResolvedValueOnce([]);
    const promptFieldsMock = vi.fn(async (
      _title: string,
      fields: Parameters<typeof promptFields>[1],
    ) => {
      const setValue = (index: number, value: string) => { fields[index].value = value; };
      await fields[1].onChange?.("md", ["memo1", "md"], setValue);
      expect(fields[0].value).toBe("memo1");
      return ["memo1", "md", "utf8", "crlf"];
    });
    const controller = new DocumentController(view, { ...services(), promptFields: promptFieldsMock });
    controller.applyDocInfo(info({ path: "C:\\work", folder_root: "C:\\work", folder_entries: [] }));
    nextMemoPath.mockClear();

    expect(await controller.saveAs()).toBe(true);

    expect(nextMemoPath).toHaveBeenCalledTimes(1);
    expect(api.saveFile).toHaveBeenCalledWith("C:\\work\\memo1.md", "utf8", "crlf");
  });

  // Given: `info()`がpath=`C:\\work\\memo.txt`、enc=`sjis`、line_count=42、byte_len=1234
  // When: `applyDocInfo(info())`
  // Then: currentとstatusbar/addressbar/editor/titleへ各値が反映され、外部変更bannerが隠れる
  it("Scenario: reflects an opened document into every view it owns", () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info());

    expect(controller.current.savePath).toBe("C:\\work\\memo.txt");
    expect(controller.current.sourceEncoding).toBe("sjis");
    expect(view.hideExternalBanner).toHaveBeenCalled();
    expect(view.fileStatusbar.setByteSize).toHaveBeenCalledWith(1234, false);
    expect(view.statusbar.setLineCount).toHaveBeenCalledWith(42);
    expect(view.addressbar.render).toHaveBeenCalledWith("C:\\work\\memo.txt", null);
    expect(view.editor.open).toHaveBeenCalledWith(42, false, false, "C:\\work\\memo.txt", false);
    expect(view.onDocumentChange).toHaveBeenCalledWith(expect.objectContaining({ savePath: "C:\\work\\memo.txt" }), false);
    expect(view.onSessionChange).not.toHaveBeenCalled();
    expect(view.setTitle).toHaveBeenLastCalledWith(formatTitleBar("memo.txt"));
  });

  // Given: `view_only=true`かつ`is_binary=true`のDocInfo
  // When: `applyDocInfo`で文書状態を反映する
  // Then: エディタを閲覧専用で開き、ステータスにもバイナリ状態を渡す
  it("Scenario: propagates a binary document lock to the editor and status bar", () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info({ view_only: true, is_binary: true }));

    expect(view.editor.open).toHaveBeenCalledWith(42, true, false, "C:\\work\\memo.txt", false);
    expect(view.statusbar.setFormat).toHaveBeenCalledWith(expect.objectContaining({
      isBinary: true,
      readOnly: true,
    }));
  });

  // Given: 新規文書を作るDocumentController
  // When: `newFile(false)`で文書を入れ替える
  // Then: 文書置換通知だけを1回送り、通常の状態通知は重ねない
  it("Scenario: emits one replacement notification for a new document", async () => {
    const { view } = fakeView();
    const newDoc = vi.fn(async () => {});
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, newDoc },
    });

    await controller.newFile(false);

    expect(view.onDocumentChange).toHaveBeenCalledOnce();
    expect(view.onSessionChange).not.toHaveBeenCalled();
  });

  // Given: 文書置換通知が例外を投げるビュー
  // When: `applyDocInfo`で文書を入れ替える
  // Then: 例外を外へ出さず、通常の状態通知へフォールバックする
  it("Scenario: falls back to the session notification when replacement notification fails", () => {
    const { view, controller } = fakeView();
    view.onDocumentChange.mockImplementationOnce(() => { throw new Error("preview failed"); });

    expect(() => controller.applyDocInfo(info())).not.toThrow();
    expect(view.onSessionChange).toHaveBeenCalledWith(expect.objectContaining({
      savePath: "C:\\work\\memo.txt",
    }));
  });

  // Feature: 外部変更マージ後の文書状態
  // Scenario: マージ結果を文書コントローラへ反映する
  // Given: 保存済み文書を表示中
  // When: マージ結果を適用する
  // Then: 本文表示を更新し、未保存状態を維持する
  it("Scenario: マージ結果の反映を一つの状態更新にまとめる", () => {
    const { controller } = fakeView();
    controller.applyDocInfo(info({ line_count: 42 }));

    controller.applyMergedDocInfo(info({ line_count: 43 }));

    expect(controller.current.lineCount).toBe(43);
    expect(controller.current.dirty).toBe(true);
  });

  // Given: フォルダのDocInfoがpath=\`C:\\work\`、folder_rootも\`C:\\work\`
  // When: \`applyDocInfo\`へフォルダのDocInfoを渡す
  // Then: Editorへフォルダをファイルとして渡さず、外部ファイルパスをnullにする
  it("Scenario: 空のフォルダ表示をExplorerのファイル対象にしない", () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info({
      path: "C:\\work",
      folder_root: "C:\\work",
      line_count: 1,
      folder_entries: [],
    }));

    expect(controller.current.savePath).toBeNull();
    expect(view.addressbar.render).toHaveBeenCalledWith("C:\\work", "C:\\work");
    expect(view.editor.open).toHaveBeenCalledWith(1, false, false, null, false);
  });

  // Given: フォルダのDocInfoがfolder_root=C:\work、選択中path=C:\work\memo.txt
  // When: applyDocInfoへ選択ファイルのDocInfoを渡す
  // Then: Editorへ選択ファイルの実パスを渡す
  it("Scenario: フォルダ内で選択したファイルをEditorへ実パスで渡す", () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info({
      path: "C:\\work\\memo.txt",
      folder_root: "C:\\work",
    }));

    expect(view.addressbar.render).toHaveBeenCalledWith("C:\\work\\memo.txt", "C:\\work");
    expect(view.editor.open).toHaveBeenCalledWith(42, false, false, "C:\\work\\memo.txt", false);
  });

  // Given: info適用済みでtitle mockをclear
  // When: `onEdit(43)`→`onEdit(44)`
  // Then: lineCount=44、dirty title設定は1回だけで`● memo.txt`を含む
  it("Scenario: marks the title dirty only on the first edit", () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info());
    view.setTitle.mockClear();

    controller.onEdit(43);
    controller.onEdit(44);

    expect(controller.current.lineCount).toBe(44);
    expect(view.setTitle).toHaveBeenCalledTimes(1);
    expect(view.setTitle).toHaveBeenCalledWith(formatTitleBar("● memo.txt"));
  });

  // Given: `view_only=true`の文書
  // When: `controller.save()`
  // Then: falseを返し、`pickSavePath`は未呼出し
  it("Scenario: keeps a read-only document unsavable", async () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info({ view_only: true }));

    expect(await controller.save()).toBe(false);
    expect(view.pickSavePath).not.toHaveBeenCalled();
  });

  // Given: 編集済み、confirmが`save`、saveFileがsaved、保存後setTitleがErrorを投げる
  // When: `confirmDiscard(proceed)`
  // Then: trueを返し、`proceed`を1回呼ぶ
  it("Scenario: continues after the file was saved even if a later view update failed", async () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info());
    controller.onEdit(42);
    vi.mocked(confirmSaveDiscard).mockResolvedValueOnce("save");
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });
    view.setTitle.mockImplementation(() => { throw new Error("post-save view failure"); });
    const proceed = vi.fn();

    expect(await controller.confirmDiscard(proceed)).toBe(true);
    expect(proceed).toHaveBeenCalledOnce();
  });

  // Feature: 外部操作前の保存確認
  // Scenario: dirty文書で保存確認をキャンセルする
  // Given: 編集済み文書と外部操作処理がある
  // When: 既存の保存確認をキャンセルする
  // Then: 起動処理を実行せずfalseを返す
  it("Scenario: dirty文書の外部操作をキャンセルする", async () => {
    const { controller } = fakeView();
    controller.applyDocInfo(info());
    controller.onEdit(42);
    vi.mocked(confirmSaveDiscard).mockResolvedValueOnce("cancel");
    const launch = vi.fn();

    expect(await controller.confirmDiscard(launch)).toBe(false);
    expect(launch).not.toHaveBeenCalled();
  });

  // Given: 編集済みで確認結果がdiscard、終了前の設定保存が失敗する
  // When: confirmDiscard に設定保存処理を渡す
  // Then: 例外を返し、dirty状態は解除しない
  it("Scenario: 破棄後の終了処理が失敗したらdirtyを維持する", async () => {
    const { controller } = fakeView();
    const error = new Error("settings failed");
    controller.applyDocInfo(info());
    controller.onEdit(42);
    vi.mocked(confirmSaveDiscard).mockResolvedValueOnce("discard");

    await expect(controller.confirmDiscard(async () => { throw error; })).rejects.toBe(error);

    expect(controller.current.dirty).toBe(true);
  });

  // Given: 編集済みでsaveFileが`{kind:"saved"}`を返す
  // When: `controller.save()`
  // Then: trueを返し、`setLoading`は未呼出し
  it("Scenario: 上書き保存中に全面ローディングを表示しない", async () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info());
    controller.onEdit(42);
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });
    view.setLoading.mockClear();

    expect(await controller.save()).toBe(true);
    expect(view.setLoading).not.toHaveBeenCalled();
  });

  // Feature: フォルダ内ファイルの上書き保存
  // Scenario: 保存後もフォルダの選択ファイルを現在文書として保持する
  // Given: C:\work の folderRoot で memo.txt を選択し、本文を編集している
  // When: memo.txt を上書き保存する
  // Then: selectedRelPath と folderRoot を保持する
  it("Scenario: フォルダ内ファイルの上書き保存で選択状態を保持する", async () => {
    const { controller } = fakeView();
    controller.setSelectedRelPath("memo.txt");
    controller.applyDocInfo(info({
      path: "C:\\work\\memo.txt",
      folder_root: "C:\\work",
    }));
    controller.onEdit(42);
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });

    expect(await controller.save()).toBe(true);
    expect(controller.current.folderRoot).toBe("C:\\work");
    expect(controller.current.selectedRelPath).toBe("memo.txt");
  });

  // Feature: フォルダ内ファイルの別名保存
  // Scenario: 別名保存では元のフォルダ選択を現在文書から外す
  // Given: C:\work の folderRoot で memo.txt を選択している
  // When: C:\other\memo.txt へ別名保存する
  // Then: selectedRelPath を空にする
  it("Scenario: フォルダ内ファイルの別名保存で選択状態を解除する", async () => {
    const { view, controller } = fakeView();
    controller.setSelectedRelPath("memo.txt");
    controller.applyDocInfo(info({
      path: "C:\\work\\memo.txt",
      folder_root: "C:\\work",
    }));
    view.pickSavePath.mockResolvedValueOnce("C:\\other\\memo.txt");
    vi.spyOn(saveFormat, "promptSaveFormat").mockResolvedValueOnce({ encoding: "utf8", eol: "crlf" });
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });

    expect(await controller.saveAs()).toBe(true);
    expect(controller.current.selectedRelPath).toBe("");
  });

  // Feature: 保存日時の表示
  // Scenario: 保存結果がバックエンドの更新日時を持つ
  // Given: 編集済み文書と保存成功結果
  // When: `controller.save()`を呼ぶ
  // Then: 受け取った更新日時をステータスバーへ表示する
  it("Scenario: 保存結果の更新日時をステータスバーへ反映する", async () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info());
    controller.onEdit(42);
    const savedAt = 1730000000000;
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: savedAt });

    expect(await controller.save()).toBe(true);
    expect(view.fileStatusbar.setModifiedAt).toHaveBeenLastCalledWith(savedAt);
  });

  // Given: 保存結果が「保存済みだが再読込警告」を返す
  // When: `controller.save()`を呼ぶ
  // Then: dirtyを解除して保存成功とし、警告だけを通知する
  it("Scenario: 保存後の再読込失敗を保存失敗と混同しない", async () => {
    const { controller } = fakeView();
    controller.applyDocInfo(info());
    controller.onEdit(42);
    vi.mocked(showError).mockClear();
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({
        kind: "savedwithwarning",
      warning: "再読込できませんでした",
      modified_at: null,
    });

    expect(await controller.save()).toBe(true);
    expect(controller.current.dirty).toBe(false);
    expect(showError).toHaveBeenCalledWith("保存後の再読込に失敗しました", "再読込できませんでした");
  });

  // Given: C:\work\memo.txtを表示中で、別名保存先がC:\new\memo.txt
  // When: 別名保存を成功させる
  // Then: EditorのExplorer対象も新しい保存先へ同期する
  it("Scenario: 別名保存後にEditorのExplorer対象を新パスへ同期する", async () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info());
    view.pickSavePath.mockResolvedValueOnce("C:\\new\\memo.txt");
    vi.spyOn(saveFormat, "promptSaveFormat").mockResolvedValueOnce({ encoding: "utf8", eol: "lf" });
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });

    expect(await controller.saveAs()).toBe(true);
    expect(view.editor.setExternalFilePath).toHaveBeenLastCalledWith("C:\\new\\memo.txt", false);
  });

  // Given: アーカイブ内エントリを表示中で、別名保存先が通常ファイル
  // When: 別名保存を成功させる
  // Then: 新しい通常ファイルへ移った後はアーカイブ選択状態を残さない
  it("Scenario: アーカイブ内エントリの別名保存でプレビュー対象を通常ファイルへ切り替える", async () => {
    const { view, controller } = fakeView();
    controller.setSelectedRelPath("docs/readme.md");
    controller.applyDocInfo(info({ path: "C:\\work\\data.zip", folder_root: null, kind: "archive" }));
    view.pickSavePath.mockResolvedValueOnce("C:\\new\\readme.md");
    vi.spyOn(saveFormat, "promptSaveFormat").mockResolvedValueOnce({ encoding: "utf8", eol: "lf" });
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });

    expect(await controller.saveAs()).toBe(true);
    expect(controller.current.selectedRelPath).toBe("");
    expect(controller.current.archivePath).toBeNull();
    expect(controller.current.archiveEntry).toBeNull();
  });

  // Given: 編集可能なアーカイブ内エントリを表示している
  // When: 同じアーカイブへ上書き保存する
  // Then: アーカイブのプレビュー文脈を保持する
  it("Scenario: アーカイブ内エントリの上書き保存では文脈を保持する", async () => {
    const { view, controller } = fakeView();
    controller.setSelectedRelPath("docs/readme.md");
    controller.applyDocInfo(info({ path: "C:\\work\\data.zip", folder_root: null, kind: "archive" }));
    controller.onEdit(4);
    vi.spyOn(api, "saveFile").mockResolvedValueOnce({ kind: "saved", modified_at: null });

    expect(view.editor.open).toHaveBeenCalledWith(42, false, false, "C:\\work\\data.zip", true);
    expect(await controller.save()).toBe(true);
    expect(controller.current.archivePath).toBe("C:\\work\\data.zip");
    expect(controller.current.archiveEntry).toBe("docs/readme.md");
    expect(view.editor.setExternalFilePath).toHaveBeenCalledWith("C:\\work\\data.zip", true);
  });

  // Given: C:\work\memo.txtを表示中
  // When: 現在の文書がrenamed.txtへ改名される
  // Then: EditorのExplorer対象も改名後の実パスへ同期する
  it("Scenario: リネーム後にEditorのExplorer対象を新パスへ同期する", () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info());
    view.editor.setExternalFilePath.mockClear();

    controller.applyRenamed(info({
      path: "C:\\work\\renamed.txt",
      folder_root: "C:\\work",
    }), "renamed.txt");

    expect(view.editor.setExternalFilePath).toHaveBeenCalledWith("C:\\work\\renamed.txt", false);
  });

  // Given: アーカイブ内エントリを開いている
  // When: アーカイブ自身が renamed.zip へ改名される
  // Then: 保存先とアーカイブ参照を同じ新パスへ追従させる
  it("Scenario: アーカイブのリネーム後も参照パスを揃える", () => {
    const { controller } = fakeView();
    controller.setSelectedRelPath("docs/readme.md");
    controller.applyDocInfo(info({ kind: "archive", path: "C:\\work\\data.zip" }));

    controller.applyRenamed(info({ kind: "archive", path: "C:\\work\\renamed.zip" }), "docs/readme.md");

    expect(controller.current.displayPath).toBe("C:\\work\\renamed.zip");
    expect(controller.current.savePath).toBe("C:\\work\\renamed.zip");
    expect(controller.current.archivePath).toBe("C:\\work\\renamed.zip");
  });

  // Given: dirtyなフォルダ内メモを開いている
  // When: memo.txt が sub/memo.txt へ移動される
  // Then: dirtyを保ち、表示先と保存先を新パスへ追従させる
  it("Scenario: 移動後もdirtyな保存先を新パスへ追従させる", () => {
    const { controller } = fakeView();
    controller.applyDocInfo(info({ folder_root: "C:\\work" }));
    controller.onEdit(42);

    controller.applyMoved(info({ path: "C:\\work\\sub\\memo.txt", folder_root: "C:\\work" }), "sub/memo.txt");

    expect(controller.current.dirty).toBe(true);
    expect(controller.current.displayPath).toBe("C:\\work\\sub\\memo.txt");
    expect(controller.current.savePath).toBe("C:\\work\\sub\\memo.txt");
    expect(controller.current.selectedRelPath).toBe("sub/memo.txt");
  });

  // Given: 元文書のencoding=`sjis`/eol=`lf`、別名path選択、保存形式がutf8/crlf、saveFileが失敗
  // When: `controller.saveAs()`
  // Then: falseを返し、current.encoding/eolは`s​​jis`/`lf`のまま
  it("Scenario: 別名保存失敗後に選択した文字コードを元文書へ持ち越さない", async () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info({ enc: "sjis", eol: "lf" }));
    view.pickSavePath.mockResolvedValueOnce("C:\\readonly\\memo.txt");
    vi.spyOn(saveFormat, "promptSaveFormat").mockResolvedValueOnce({
      encoding: "utf8",
      eol: "crlf",
    });
    vi.spyOn(api, "saveFile").mockRejectedValueOnce(new Error("denied"));

    expect(await controller.saveAs()).toBe(false);
    expect(controller.current.encoding).toBe("sjis");
    expect(controller.current.eol).toBe("lf");
  });

  // Given: selectedRelPath=`before.txt`で、`selectEntry("missing.txt")`がErrorを投げる
  // When: `controller.selectEntry`を呼ぶ
  // Then: false、選択状態は`before.txt`、`showError("開けませんでした", Error)`、loading=false
  it("Scenario: エントリ選択失敗時は既存の選択状態を保つ", async () => {
    const { view, controller } = fakeView();
    controller.setSelectedRelPath("before.txt");
    vi.spyOn(api, "selectEntry").mockRejectedValueOnce(new Error("missing"));

    expect(await controller.selectEntry("missing.txt")).toBe(false);
    expect(controller.current.selectedRelPath).toBe("before.txt");
    expect(showError).toHaveBeenCalledWith("開けませんでした", expect.any(Error));
    expect(view.setLoading).toHaveBeenLastCalledWith(false);
  });

  // Feature: 保存中の文書切替ガードと外部変更バナー消去
  // Scenario: saveAsのダイアログ待機中に別文書へ切り替わった場合は保存を実行せず新文書を汚さない
  // Given: a.txtを開いた状態でsaveAs()の保存先選択が保留中である
  // When: 待機中にb.txtへ切り替え、その後ダイアログがC:\stale.txtで解決する
  // Then: saveFileは呼ばれず、b.txtのsavePath/dirty状態は変わらない
  it("Scenario: aborts stale saveAs when another document is loaded during dialog wait", async () => {
    const { view, controller } = fakeView();
    controller.applyDocInfo(info({ path: "C:\\a.txt" }));
    controller.onEdit(10);
    let resolvePick!: (path: string | null) => void;
    view.pickSavePath.mockImplementationOnce(() => new Promise<string | null>((resolve) => { resolvePick = resolve; }));
    const saveFileSpy = vi.spyOn(api, "saveFile");
    saveFileSpy.mockClear();

    const saving = controller.saveAs();
    await vi.waitFor(() => expect(view.pickSavePath).toHaveBeenCalledTimes(1));

    vi.spyOn(api, "openPath").mockResolvedValueOnce(info({ path: "C:\\b.txt" }));
    await controller.openPath("C:\\b.txt", false);
    controller.onEdit(20);

    resolvePick("C:\\stale.txt");
    await expect(saving).resolves.toBe(false);
    expect(saveFileSpy).not.toHaveBeenCalled();
    expect(controller.current.savePath).toBe("C:\\b.txt");
    expect(controller.current.dirty).toBe(true);
  });

  // Feature: 新規文書・欠損文書遷移時の外部変更バナー消去
  // Scenario: newFileとshowMissingDocumentで旧文書の外部変更バナーを必ず閉じる
  // Given: 旧文書で外部変更バナーが表示されている可能性がある
  // When: newFile() と showMissingDocument() を呼ぶ
  // Then: どちらでも hideExternalBanner() が呼ばれる
  it("Scenario: hides external banner on newFile and showMissingDocument", async () => {
    const { view, controller } = fakeView();
    vi.spyOn(api, "newDoc").mockResolvedValueOnce(undefined);
    view.hideExternalBanner.mockClear();

    await controller.newFile(false);
    expect(view.hideExternalBanner).toHaveBeenCalledTimes(1);

    controller.showMissingDocument("C:\\missing.txt");
    expect(view.hideExternalBanner).toHaveBeenCalledTimes(2);
  });

  // Feature: リンク経由ファイル選択時の論理パンくず連携
  // Scenario: リンク配下のファイルを選択すると、実パスと論理パンくずセグメントの両方をアドレスバーへ渡す
  // Given: sidebar.buildBreadcrumbSegments が論理パンくずを返す
  // When: selectEntry("docs.lnk/note.md") を呼ぶ
  // Then: addressbar.render に実パス D:\Shared\note.md と論理パンくずセグメントが渡される
  it("Scenario: リンク配下ファイル選択時に実パスと論理パンくずをアドレスバーへ渡す", async () => {
    const { view, controller } = fakeView();
    const segments = [
      { label: "C:", path: "C:\\" },
      { label: "work", path: "C:\\work" },
      { label: "docs.lnk", path: "D:\\Shared", isLink: true, targetPath: "D:\\Shared", openInNewTab: true },
      { label: "note.md", path: "D:\\Shared\\note.md", openInNewTab: true },
    ];
    Object.assign(view.sidebar, { buildBreadcrumbSegments: vi.fn(() => segments) });
    vi.spyOn(api, "selectEntry").mockResolvedValueOnce(info({
      path: "D:\\Shared\\note.md",
      folder_root: "C:\\work",
    }));

    expect(await controller.selectEntry("docs.lnk/note.md")).toBe(true);
    expect(view.addressbar.render).toHaveBeenLastCalledWith(
      "D:\\Shared\\note.md",
      "C:\\work",
      false,
      segments,
    );
  });

  // Feature: 文書読み込み中断時のサイレント破棄
  // Scenario: 読み込み中断後にバックエンドがキャンセルエラーを返してもエラー通知を出さない
  // Given: openPath と selectEntry の IPC が未解決の Promise を返し、中断用 AbortController がある
  // When: signal を abort して読み込みを中断し、直後に IPC Promise を document_open_cancelled で reject する
  // Then: いずれも false を返し、showError は呼ばれず、loading 状態も解除される
  it("Scenario: 読み込み中断後にキャンセルエラーが返ってもエラー通知を出さない", async () => {
    vi.mocked(showError).mockClear();
    const { view, controller } = fakeView();

    let rejectOpen!: (reason?: unknown) => void;
    vi.spyOn(api, "openPath").mockReturnValueOnce(new Promise((_, reject) => {
      rejectOpen = reject;
    }));
    const openAbort = new AbortController();
    const opening = controller.openPath("C:\\huge.txt", false, undefined, openAbort.signal);
    openAbort.abort();
    expect(await opening).toBe(false);
    rejectOpen("document_open_cancelled");
    await Promise.resolve();

    let rejectSelect!: (reason?: unknown) => void;
    vi.spyOn(api, "selectEntry").mockReturnValueOnce(new Promise((_, reject) => {
      rejectSelect = reject;
    }));
    const selectAbort = new AbortController();
    const selecting = controller.selectEntry("huge.txt", undefined, selectAbort.signal);
    selectAbort.abort();
    expect(await selecting).toBe(false);
    rejectSelect(new Error("document_open_cancelled"));
    await Promise.resolve();

    expect(showError).not.toHaveBeenCalled();
    expect(view.setLoading).toHaveBeenLastCalledWith(false);
  });

  // Feature: 非同期保存中の編集保護
  // Scenario: saveFile の完了待ち中に追加入力があった場合は dirty を維持する
  // Given: 編集済み(dirty=true)の文書で saveFile が未解決の Promise を返す
  // When: save() を開始し、解決前に onEdit() が呼ばれた後で saved で解決する
  // Then: save() は true を返すが、controller.current.dirty は true のまま維持される
  it("Scenario: 保存完了待ち中の追加入力で dirty フラグを誤クリアしない", async () => {
    const { controller } = fakeView();
    controller.applyDocInfo(info());
    controller.onEdit(10);
    let resolveSave!: (outcome: api.SaveOutcome) => void;
    vi.spyOn(api, "saveFile").mockReturnValueOnce(new Promise<api.SaveOutcome>((resolve) => {
      resolveSave = resolve;
    }));

    const saving = controller.save();
    await Promise.resolve();
    controller.onEdit(11);
    resolveSave({ kind: "saved", modified_at: 1730000000000 });

    expect(await saving).toBe(true);
    expect(controller.current.dirty).toBe(true);
  });

  // Feature: 長時間保存時の遅延オーバーレイ表示
  // Scenario: 保存が200msを超えたときだけ保存中オーバーレイを表示し完了時に閉じる
  // Given: 編集済みの文書で saveFile が未解決の Promise を返す
  // When: save() 開始後 200ms 経過してから saved で解決する
  // Then: 200ms 経過で setLoading(true, "保存中…") が呼ばれ、完了時に setLoading(false) で閉じる
  it("Scenario: 長時間保存時に遅延して保存中オーバーレイを出し完了で閉じる", async () => {
    vi.useFakeTimers();
    try {
      const { view, controller } = fakeView();
      controller.applyDocInfo(info());
      controller.onEdit(10);
      let resolveSave!: (outcome: api.SaveOutcome) => void;
      vi.spyOn(api, "saveFile").mockReturnValueOnce(new Promise<api.SaveOutcome>((resolve) => {
        resolveSave = resolve;
      }));

      const saving = controller.save();
      expect(view.setLoading).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(200);
      expect(view.setLoading).toHaveBeenCalledWith(true, "保存中…");

      resolveSave({ kind: "saved", modified_at: 1730000000000 });
      expect(await saving).toBe(true);
      expect(view.setLoading).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // Feature: ステータスバーからの保存改行コード変更
  // Scenario: 改行コードを変更すると未保存になり、本文未編集で元へ戻すと未保存を解除し、保存で反映する
  // Given: CRLF で開いた保存済みファイル
  // When: LF へ変更→CRLF へ戻す→再び LF へ変更して保存→本文編集後に LF→CRLF へ変更→読み取り専用で変更
  // Then: 未編集時は元へ戻すと dirty=false、保存時は変更後 eol で保存され、本文編集後は元へ戻しても dirty=true、読み取り専用では拒否される
  it("Scenario: 保存改行コード変更でdirty遷移し上書き保存で反映する", async () => {
    const { view } = fakeView();
    const saveFile = vi.fn(async () => ({ kind: "saved" as const, modified_at: null }));
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, saveFile },
    });
    controller.applyDocInfo(info({ eol: "crlf" }));
    expect(controller.current).toMatchObject({ dirty: false, eol: "crlf", sourceEol: "crlf" });

    expect(controller.setEol("lf")).toBe(true);
    expect(controller.current).toMatchObject({ dirty: true, eol: "lf", sourceEol: "crlf" });

    expect(controller.setEol("crlf")).toBe(true);
    expect(controller.current).toMatchObject({ dirty: false, eol: "crlf", sourceEol: "crlf" });

    expect(controller.setEol("lf")).toBe(true);
    expect(await controller.save()).toBe(true);
    expect(saveFile).toHaveBeenLastCalledWith("C:\\work\\memo.txt", "sjis", "lf");
    expect(controller.current).toMatchObject({ dirty: false, eol: "lf", sourceEol: "lf" });

    controller.onEdit(12);
    expect(controller.setEol("crlf")).toBe(true);
    expect(controller.setEol("lf")).toBe(true);
    expect(controller.current.dirty).toBe(true);

    controller.applyDocInfo(info({ view_only: true, eol: "crlf" }));
    expect(controller.setEol("lf")).toBe(false);
    expect(controller.current).toMatchObject({ dirty: false, eol: "crlf" });
  });

  // Feature: 名前をつけて保存の保存形式選択統一
  // Scenario: 仮保存パス付き新規タブで保存形式ダイアログを出し、現在タブの改行コードを引き継ぎ、キャンセル時は保存を中止する
  // Given: 仮保存パス付きの新規タブでステータスバーから改行コードを LF へ変更している
  // When: 1回目は保存形式ダイアログをキャンセルし、2回目は Shift-JIS / LF を選んで保存する
  // Then: 1回目は保存されず未保存のまま、2回目は初期値に LF が渡り選択した形式で保存される
  it("Scenario: 仮保存パス付き新規タブでも保存形式ダイアログで文字コードと改行コードを選べる", async () => {
    const { view } = fakeView();
    const saveFile = vi.fn(async () => ({ kind: "saved" as const, modified_at: null }));
    const promptSaveFormat = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ encoding: "sjis", eol: "lf" });
    const controller = new DocumentController(view, {
      ...services(),
      api: { ...api, newDoc: vi.fn(async () => {}), pathIsDirectory: vi.fn(async () => true), saveFile },
      promptSaveFormat,
    });
    await controller.newFile(false, "C:\\notes", "C:\\notes\\memo1.txt");
    controller.setEol("lf");

    view.pickSavePath.mockResolvedValueOnce("C:\\notes\\memo1.txt");
    expect(await controller.saveAs()).toBe(false);
    expect(saveFile).not.toHaveBeenCalled();
    expect(promptSaveFormat).toHaveBeenLastCalledWith(expect.objectContaining({ encoding: "utf8", eol: "lf" }));

    view.pickSavePath.mockResolvedValueOnce("C:\\notes\\memo1.txt");
    expect(await controller.saveAs()).toBe(true);
    expect(saveFile).toHaveBeenLastCalledWith("C:\\notes\\memo1.txt", "sjis", "lf");
    expect(controller.current).toMatchObject({
      savePath: "C:\\notes\\memo1.txt",
      encoding: "sjis",
      eol: "lf",
      sourceEncoding: "sjis",
      sourceEol: "lf",
      dirty: false,
    });
  });

  // Feature: 欠損文書表示時のセッション状態整合性
  // Scenario: 編集中に外部削除された文書の showMissingDocument で未保存フラグと旧保存先をクリアする
  // Given: dirty=true・savePath設定済みの通常ファイルを開いている DocumentController
  // When: showMissingDocument("C:\\gone.txt") を呼ぶ
  // Then: readOnly=true・dirty=false・savePath=null・displayPath="C:\\gone.txt" となりタイトル更新される
  it("Scenario: showMissingDocument で dirty と savePath をリセットしタイトル更新する", async () => {
    const { view, controller } = fakeView();
    vi.spyOn(api, "openPath").mockResolvedValueOnce(info({
      path: "C:\\gone.txt",
      line_count: 10,
    }));
    expect(await controller.openPath("C:\\gone.txt")).toBe(true);
    controller.onEdit(10);
    expect(controller.current.dirty).toBe(true);
    expect(controller.current.savePath).toBe("C:\\gone.txt");

    view.setTitle.mockClear();
    controller.showMissingDocument("C:\\gone.txt");

    expect(controller.current).toMatchObject({
      readOnly: true,
      dirty: false,
      savePath: null,
      displayPath: "C:\\gone.txt",
      lineCount: 1,
      indexId: 0,
      lineCountEstimated: false,
    });
    expect(view.setTitle).toHaveBeenCalled();
  });

  // Feature: 非同期保存中の改行コード変更保護
  // Scenario: saveFile 実行中にステータスバーから改行コードを変更しても保存完了時に上書き消失しない
  // Given: CRLF のファイルを開き、非同期 saveFile が完了待ちの状態
  // When: 保存完了前に setEol("lf") を呼び、その後に saveFile を解決する
  // Then: session.eol は "lf" のまま保持され、sourceEol は保存済みの "crlf"、dirty は true を維持する
  it("Scenario: 非同期保存中の改行コード変更が保存完了時の上書きで消えない", async () => {
    const { view } = fakeView();
    let resolveSave!: (outcome: api.SaveOutcome) => void;
    const saveFile = vi.fn(() => new Promise<api.SaveOutcome>((resolve) => { resolveSave = resolve; }));
    const controller = new DocumentController(view, {
      ...services(),
      api: {
        ...api,
        openPath: vi.fn(async () => info({ path: "C:\\notes\\eol.txt", enc: "utf8", eol: "crlf" })),
        saveFile,
      },
    });
    expect(await controller.openPath("C:\\notes\\eol.txt")).toBe(true);
    controller.onEdit(10);

    const saving = controller.save();
    controller.setEol("lf");
    resolveSave({ kind: "saved", modified_at: 1234 });
    expect(await saving).toBe(true);

    expect(saveFile).toHaveBeenCalledWith("C:\\notes\\eol.txt", "utf8", "crlf");
    expect(controller.current.eol).toBe("lf");
    expect(controller.current.sourceEol).toBe("crlf");
    expect(controller.current.dirty).toBe(true);
  });
});

describe("Feature: fileNameOf", () => {
  // Given: stem=`memo`でextensionが`txt`または空文字
  // When: `fileNameOf`を呼ぶ
  // Then: `"memo.txt"`または`"memo"`
  it("Scenario: omits the dot when no extension was chosen", () => {
    expect(fileNameOf({ stem: "memo", extension: "txt" })).toBe("memo.txt");
    expect(fileNameOf({ stem: "memo", extension: "" })).toBe("memo");
  });
});
