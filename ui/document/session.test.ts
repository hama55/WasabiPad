import { describe, expect, it } from "vitest";
import type { DocInfo } from "../api";
import {
  classificationPathOf,
  displayName,
  documentPathOf,
  externalFilePathOf,
  initialSession,
  isFolderDraftInfo,
  registeredCommandPathOf,
  readEncodingOf,
  sessionFromDocInfo,
} from "./session";

const info = (overrides: Partial<DocInfo> = {}): DocInfo => ({
  kind: "text",
  line_count: 3,
  indexed_line_count: overrides.line_count ?? 3,
  line_count_estimated: false,
  index_id: 0,
  enc: "sjis",
  eol: "lf",
  path: "C:\\work\\memo.txt",
  entries: null,
  folder_entries: null,
  folder_root: "C:\\work",
  view_only: false,
  is_binary: false,
  byte_len: 10,
  is_huge: false,
  modified_at: 1720000000000,
  effective_extension: null,
  ...overrides,
});

describe("Feature: DocumentSession", () => {
  // Given: 初期セッションを作成する
  // When: `initialSession()`を呼ぶ
  // Then: 未保存・未変更、utf8/crlf、lineCount=1の状態になる
  it("Scenario: defines the untitled document state once", () => {
    expect(initialSession()).toMatchObject({
      savePath: null,
      readOnly: false,
      isBinary: false,
      dirty: false,
      encoding: "utf8",
      sourceEncoding: "utf8",
      eol: "crlf",
      sourceEol: "crlf",
      lineCount: 1,
    });
  });

  // Given: editableなDocInfoが`C:\work\memo.txt`/sjis/lf、archiveかつview_onlyのDocInfo
  // When: `sessionFromDocInfo`と`displayName`を呼ぶ
  // Then: 通常文書は編集可能なpath/encoding/eol、archiveはsavePath=null・readOnly=true・表示名memo.txt
  it("Scenario: derives editable and read-only save paths from DocInfo", () => {
    const editable = sessionFromDocInfo(initialSession(), info());
    expect(editable.savePath).toBe("C:\\work\\memo.txt");
    expect(editable.folderRoot).toBe("C:\\work");
    expect(editable.encoding).toBe("sjis");
    expect(editable.sourceEncoding).toBe("sjis");
    expect(editable.eol).toBe("lf");
    expect(editable.sourceEol).toBe("lf");

    const archive = sessionFromDocInfo(editable, info({ view_only: true, kind: "archive" }));
    expect(archive.savePath).toBeNull();
    expect(archive.readOnly).toBe(true);
    expect(displayName(archive)).toBe("memo.txt");

    const binary = sessionFromDocInfo(editable, info({ view_only: true, is_binary: true }));
    expect(binary.isBinary).toBe(true);
  });

  // Given: フォルダ内アーカイブの`data.zip::docs/readme.md`と直接開いたアーカイブの`docs/readme.md`
  // When: `sessionFromDocInfo`を呼ぶ
  // Then: プレビューが使う実アーカイブパスとエントリ名を復元する
  it("Scenario: keeps archive context for preview assets", () => {
    const folderEntry = sessionFromDocInfo(
      { ...initialSession(), selectedRelPath: "data.zip::docs/readme.md" },
      info({ path: "C:\\work\\data.zip" }),
    );
    expect(folderEntry.archivePath).toBe("C:\\work\\data.zip");
    expect(folderEntry.archiveEntry).toBe("docs/readme.md");

    const directEntry = sessionFromDocInfo(
      { ...initialSession(), selectedRelPath: "docs/readme.md" },
      info({ kind: "archive", path: "C:\\work\\data.zip", folder_root: null }),
    );
    expect(directEntry.archivePath).toBe("C:\\work\\data.zip");
    expect(directEntry.archiveEntry).toBe("docs/readme.md");
  });

  // Given: フォルダ自身のDocInfoと、フォルダ内で選択したファイルのDocInfo
  // When: externalFilePathOfを呼ぶ
  // Then: フォルダ自身はnull、選択ファイルは実パスになる
  it("Scenario: フォルダ表示と選択ファイルのExplorer対象を区別する", () => {
    expect(externalFilePathOf(info({ path: "C:\\work", folder_root: "C:\\work" }))).toBeNull();
    expect(externalFilePathOf(info({
      path: "C:\\work\\memo.txt",
      folder_root: "C:\\work",
    }))).toBe("C:\\work\\memo.txt");
  });

  // Feature: SQLiteプレビューの実ファイル判定
  // Given: `C:\\work`のフォルダルートと、その配下の`data.sqlite`
  // When: フォルダルート判定を行う
  // Then: フォルダルートだけを仮想項目として除外できる
  it("Scenario: SQLiteプレビューでフォルダルートを実ファイル扱いしない", () => {
    expect(isFolderDraftInfo({ path: "C:\\work", folder_root: "C:\\work" })).toBe(true);
    expect(isFolderDraftInfo({ path: "C:\\work\\data.sqlite", folder_root: "C:\\work" })).toBe(false);
  });

  // Given: 通常ファイルの保存先、アーカイブ内項目、未保存文書のセッションがある
  // When: `registeredCommandPathOf`を呼ぶ
  // Then: 実ファイルだけが登録コマンドの対象pathになる
  it("Scenario: 登録コマンドはアーカイブ内項目と未保存文書を対象にしない", () => {
    expect(registeredCommandPathOf({
      savePath: "C:\\work\\memo.txt",
      archivePath: null,
      archiveEntry: null,
    })).toBe("C:\\work\\memo.txt");
    expect(registeredCommandPathOf({
      savePath: "C:\\work\\data.zip",
      archivePath: "C:\\work\\data.zip",
      archiveEntry: "memo.txt",
    })).toBeNull();
    expect(registeredCommandPathOf({
      savePath: "C:\\work\\memo.txt",
      archivePath: null,
      archiveEntry: null,
      readOnly: true,
    })).toBeNull();
    expect(registeredCommandPathOf({ savePath: null, archivePath: null, archiveEntry: null })).toBeNull();
  });

  // Given: selectedRelPath、savePath、displayPathのいずれかが設定された文書セッション
  // When: documentPathOfを呼ぶ
  // Then: プレビューとMarkdown判定で共有できる優先順位でパスを返す
  it("Scenario: 文書パスはアーカイブ内相対パスを最優先する", () => {
    expect(documentPathOf({ selectedRelPath: "docs/readme.md", savePath: "C:\\work\\data.zip", displayPath: "data.zip" }))
      .toBe("docs/readme.md");
    expect(documentPathOf({ selectedRelPath: "", savePath: "C:\\work\\memo.md", displayPath: "memo" }))
      .toBe("C:\\work\\memo.md");
    expect(documentPathOf({ selectedRelPath: "", savePath: null, displayPath: "" })).toBe("");
  });

  // Feature: 有効拡張子によるプレビュー判定
  // Scenario: 実ファイルだけ指定形式を使い、アーカイブ内ではエントリ形式を使う
  // Given: `memo.bin`をmdとして表示する状態と、そのZIP内の`photo.png`を表示する状態
  // When: `documentPathOf`で形式判定用パスを得る
  // Then: 実ファイルにはmdを付加し、アーカイブ内エントリはpngのまま返す
  it("Scenario: 形式判定用パスだけ有効拡張子へ切り替える", () => {
    expect(documentPathOf({
      selectedRelPath: "memo.bin",
      savePath: "C:\\work\\memo.bin",
      displayPath: "C:\\work\\memo.bin",
      effectiveExtension: "md",
    })).toBe("memo.bin.md");
    expect(documentPathOf({
      selectedRelPath: "archive.bin::photo.png",
      savePath: "C:\\work\\archive.bin",
      displayPath: "C:\\work\\archive.bin",
      effectiveExtension: "zip",
    })).toBe("archive.bin::photo.png");
    expect(documentPathOf({
      selectedRelPath: "photo.png",
      savePath: "C:\\work\\archive.bin",
      displayPath: "C:\\work\\archive.bin",
      archiveEntry: "photo.png",
      effectiveExtension: "zip",
    })).toBe("photo.png");
  });

  // Feature: アーカイブ内部項目の形式指定
  // Scenario: Markdownとして明示した項目を分類する
  // Given: `archive.bin::memo.bin`の有効拡張子がmdである
  // When: `classificationPathOf`を呼ぶ
  // Then: 文書識別子を保ったままmdを分類用パスへ付加する
  it("Scenario: アーカイブ内項目の形式指定を分類へ反映する", () => {
    expect(classificationPathOf({
      selectedRelPath: "archive.bin::memo.bin",
      savePath: "C:\\work\\archive.bin",
      displayPath: "C:\\work\\archive.bin",
      archiveEntry: "memo.bin",
      effectiveExtension: "md",
    })).toBe("archive.bin::memo.bin.md");
    expect(classificationPathOf({
      selectedRelPath: "archive.bin::memo.bin",
      savePath: "C:\\work\\archive.bin",
      displayPath: "C:\\work\\archive.bin",
      archiveEntry: "memo.bin",
      effectiveExtension: "7z",
    })).toBe("archive.bin::memo.bin");
  });

  // Given: encodingが`utf8bom`または`sjis`
  // When: `readEncodingOf`を呼ぶ
  // Then: utf8bomはutf8、sjisはsjis
  it("Scenario: folds BOM into the plain read encoding", () => {
    expect(readEncodingOf("utf8bom")).toBe("utf8");
    expect(readEncodingOf("sjis")).toBe("sjis");
  });
});
