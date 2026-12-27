import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { MENU_ICON } from "./shared/menu-icons";

const style = readFileSync(new URL("./style.css", import.meta.url), "utf8");
const promptStyle = readFileSync(new URL("./prompt.css", import.meta.url), "utf8");
const menuIconsStyle = readFileSync(new URL("./menu-icons.css", import.meta.url), "utf8");
const themeStyle = readFileSync(new URL("./theme.css", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const viewerHtml = readFileSync(new URL("../viewer.html", import.meta.url), "utf8");
const viewerStyle = readFileSync(new URL("./viewer.css", import.meta.url), "utf8");
const tauriConfig = JSON.parse(
  readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);

describe("Feature: 検索と置換入力欄の同幅配置", () => {
  it("Scenario: 検索と置換の消去ボタンは丸囲みのないばつを表示する", () => {
    // Given: 両方の検索バーで共有する消去ボタンのスタイル
    // When: 枠線と形状の指定を確認する
    // Then: 丸囲みを描かず、既存のばつアイコンを表示する
    expect(style).toMatch(/\.ve-find \.search-input-clear, \.ws-search \.search-input-clear\s*\{[^}]*border:\s*0;\s*border-radius:\s*0;/s);
  });
  // Given: 検索置換バーが通常配置または2行配置になっている
  // When: 入力欄のgrid trackを確認する
  // Then: 通常は同じ1fr、2行時は同じ列を使う
  it("Scenario: 通常と2行配置のどちらでも入力欄の幅を揃える", () => {
    expect(style).toMatch(/\.ve-find-row\s*\{[^}]*grid-template-columns:\s*minmax\(90px, 1fr\) auto auto auto auto auto minmax\(0, auto\) minmax\(90px, 1fr\) auto auto;/s);
    expect(style).toMatch(/\.ve-find-wrap \.ve-find-row\s*\{[^}]*grid-template-areas:\s*"find options prev next all help status close" "rep actions actions actions actions actions actions \.";/s);
  });
});

describe("Feature: trusted external preview CSP", () => {
  // Given: production/devのTauri CSP設定を読み込む
  // When: 専用プロトコル(wasabi-ext:/wasabi-pdf:)用frame-srcと本体側の実行・通信権限を検査する
  // Then: スコープ限定プロトコルだけを許可し、file:/asset:をframe-srcから除外してscript-src/connect-srcの境界を保つ
  it("Scenario: scoped preview frames do not allow file: or asset: or widen parent script/IPC access", () => {
    const policies = [
      {
        csp: tauriConfig.app.security.csp,
        script: "'self'",
        connect: "ipc: http://ipc.localhost",
      },
      {
        csp: tauriConfig.app.security.devCsp,
        script: "'self'",
        connect: "ipc: http://ipc.localhost http://localhost:5173 ws://localhost:5173",
      },
    ];

    for (const { csp, script, connect } of policies) {
      const frameSources = csp["frame-src"].split(/\s+/);
      expect(frameSources).toContain("wasabi-ext:");
      expect(frameSources).toContain("http://wasabi-ext.localhost");
      expect(frameSources).toContain("wasabi-pdf:");
      expect(frameSources).toContain("http://wasabi-pdf.localhost");
      expect(frameSources).not.toContain("file:");
      expect(frameSources).not.toContain("asset:");
      expect(frameSources).not.toContain("http://asset.localhost");
      expect(csp["script-src"]).toBe(script);
      expect(csp["connect-src"]).toBe(connect);
    }
  });
});

describe("Feature: editor caret style", () => {
  // Given: `style.css`のキャレット描画規則と入力用textarea規則を読み込む
  // When: カスタムキャレットとIME以外の入力欄に適用される表示規則を検査
  // Then: カスタムキャレットに animation/`ve-blink`はなく、通常入力のnative caretは透明で、`.on`が付いたカスタムキャレットだけ表示される
  it("Scenario: キャレットを点滅させず常に位置を追える表示にする", () => {
    expect(style).not.toContain("ve-blink");
    expect(style).toMatch(/\.ve-caret\.on\s*\{\s*display:\s*block;\s*\}/);
    expect(style).not.toMatch(/\.ve-caret(?:\.on)?\s*\{[^}]*\banimation\s*:/s);
    expect(style).toMatch(/\.ve-input\s*\{[^}]*caret-color:\s*transparent;/s);
  });
});

describe("Feature: 折り返し字下げ style", () => {
  // Given: 折り返し行へ表示幅のCSS変数を渡している
  // When: 先頭表示行と後続表示行の配置規則を検査する
  // Then: 先頭行は元の位置を保ち、後続行は同じ字下げ位置から始まる
  it("Scenario: 折り返し行の先頭と後続を同じ字下げ位置へ揃える", () => {
    expect(style).toMatch(/\.ve-scroll\.wrap \.ve-line\s*\{[^}]*padding-left:\s*calc\(var\(--ve-pad-left\)\s*\+\s*var\(--ve-wrap-indent,\s*0px\)\);/s);
    expect(style).toMatch(/\.ve-scroll\.wrap \.ve-line\s*\{[^}]*text-indent:\s*calc\(-1\s*\*\s*var\(--ve-wrap-indent,\s*0px\)\);/s);
  });
});

describe("Feature: pane toggle placement", () => {
  // Given: pane toggleのCSSを読み込む
  // When: フォルダビューとプレビューの開閉ボタン位置を検査する
  // Then: プレビューは右中央、上下用は右上・右下へ配置される
  it("Scenario: 3方向のプレビューを開くボタンを離して配置する", () => {
    expect(style).toMatch(/#sidebar-toggle\s*\{[^}]*top:\s*4px;/s);
    expect(style).toMatch(/#preview-toggle\s*\{[^}]*top:\s*calc\(var\(--preview-editor-top, 0px\) \+ var\(--preview-editor-height, 100%\) \/ 2\);/s);
    expect(style).toMatch(/#preview-toggle-top\s*\{[^}]*top:\s*calc\(var\(--preview-editor-top, 0px\) \+ 4px\);/s);
    expect(style).toMatch(/#preview-toggle-bottom\s*\{[^}]*bottom:\s*calc\(var\(--preview-editor-bottom, 0px\) \+ 4px\);/s);
    expect(indexHtml.match(/data-preview-placement="(?:right|top|bottom)"/g)).toHaveLength(3);
    expect(style).not.toMatch(/#sidebar-toggle\s*\{[^}]*bottom:/s);
    expect(style).not.toMatch(/#preview-toggle\s*\{[^}]*bottom:/s);
    expect(style).toMatch(/#preview\s*\{[^}]*min-width:\s*min\(var\(--preview-min-width\),\s*100%\);/s);
  });

  // Feature: 独立したプレビューを閉じるボタン
  // Scenario: 全配置で更新・全画面・閉じるの順に右端へ並べる
  // Given: プレビューの共通ツールバーがある
  // When: HTMLの操作順と上下配置の余白を検査する
  // Then: 同じ行に隣接して常時表示し、専用の上下余白は不要になる
  it("Scenario: 更新・全画面・ばつで閉じるを右端へ順に並べる", () => {
    expect(viewerHtml).toMatch(/<button[^>]*id="viewer-refresh"[^>]*hidden[^>]*>[\s\S]*?<\/button>\s*<button[^>]*id="viewer-expand"[^>]*aria-label="さらに拡大"[^>]*hidden[^>]*>[\s\S]*?<\/button>\s*<button id="viewer-fullscreen"[^>]*><\/button>\s*<button[^>]*id="viewer-close"[^>]*aria-label="プレビューを閉じる"[^>]*>×<\/button>/s);
    expect(indexHtml).not.toContain('id="preview-close"');
    expect(viewerStyle).toMatch(/body\.inline-viewer #viewer-close\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*font-size:\s*0;[^}]*line-height:\s*0;/s);
    expect(style).not.toContain("padding-top: 32px");
    expect(style).not.toContain("padding-bottom: 32px");
  });

  // Feature: 狭いwindowの横方向レイアウト
  // Scenario: 復元状態のwindowを手動で縮めてもペインが横へはみ出さない
  // Given: mainとpreviewのflexレイアウト規則を読み込む
  // When: 横幅が標準最小幅を下回るケースを検査する
  // Then: mainが横溢れを隠し、previewは利用可能な幅まで縮小できる
  it("Scenario: 狭いwindowでも右端の横溢れを画面外へ残さない", () => {
    expect(style).toMatch(/#titlebar\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    expect(style).toMatch(/#main\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    expect(style).toMatch(/#editorhost\s*\{[^}]*min-width:\s*0;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/s);
    expect(style).toMatch(/#preview\s*\{[^}]*min-width:\s*min\(var\(--preview-min-width\),\s*100%\);[^}]*min-height:\s*0;/s);
  });

  // Feature: ペイン分割幅の単一管理
  // Scenario: サイドバーとプレビューの分割バーを同じ幅で描画する
  // Given: 分割バーのCSS規則と実行時に設定する共有変数を読み込む
  // When: 両方の分割バーの幅指定を検査する
  // Then: 片方だけ固定値へ依存せず、共通のCSS変数を参照する
  it("Scenario: 両方の分割バーを共通の幅定義へ揃える", () => {
    expect(style).toMatch(/#splitter\s*\{[^}]*width:\s*var\(--pane-splitter-width\);/s);
    expect(style).toMatch(/#preview-splitter\s*\{[^}]*width:\s*var\(--pane-splitter-width\);/s);
  });

  // Feature: プレビューを開くボタンの近接表示
  // Scenario: 検索欄とプレビューを開くボタンを重ねず表示する
  // Given: エディタのCSSとメイン画面HTML
  // When: 検索欄の右位置とプレビューを開くボタンを検査する
  // Then: 検索欄はエディタ上端を占有し、開くボタンは境界へ近づいた時だけ見える
  it("Scenario: 検索欄を占有表示しプレビューを開くボタンを必要時だけ見せる", () => {
    expect(style).toMatch(/\.ve-find\s*\{[^}]*top:\s*0;[^}]*left:\s*0;[^}]*right:\s*0;/s);
    expect(style).toMatch(/\.ve-find-row\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(90px,\s*1fr\)[^;]*minmax\(90px,\s*1fr\)/s);
    expect(style).toContain('grid-template-areas: "find options prev next all help status rep actions close";');
    expect(style).toMatch(/\.ve-find-help\s*\{[^}]*grid-area:\s*help;/s);
    expect(style).toMatch(/\.ve-rep-field\s*\{[^}]*grid-area:\s*rep;/s);
    expect(style).toMatch(/\.ve-rep-actions\s*\{[^}]*grid-area:\s*actions;/s);
    expect(style).toMatch(/\.ve-find-close\s*\{[^}]*grid-area:\s*close;/s);
    expect(style).toMatch(/\.ve-find button\s*\{[^}]*white-space:\s*nowrap;/s);
    expect(style).toMatch(/\.ve-find-wrap \.ve-find\s*\{[^}]*height:\s*72px;/s);
    expect(style).toContain('.ve-find-wrap .ve-find-row {');
    expect(style).toContain('grid-template-areas: "find options prev next all help status close" "rep actions actions actions actions actions actions .";');
    expect(style).toMatch(/\.ve-find-wrap \.ve-rep-actions\s*\{[^}]*overflow-x:\s*auto;/s);
    expect(style).toMatch(/\.ve-find-wrap \.ve-rep-actions button\s*\{[^}]*flex:\s*none;/s);
    expect(style).toMatch(/\.ve-find-wrap\.ve-search-open \.ve-gutter,[\s\S]*\.ve-find-wrap\.ve-search-open \.ve-scroll\s*\{[^}]*top:\s*72px;/s);
    expect(style).not.toContain(".ve-find-toggle");
    expect(style).not.toContain(".ve-find.with-rep");
    expect(style).toMatch(/\.ve-search-open\s+\.ve-gutter,[\s\S]*\.ve-search-open\s+\.ve-scroll\s*\{[^}]*top:\s*40px;/s);
    expect(style).toMatch(/#main\.preview-toggle-peek\s+\.preview-open,[\s\S]*\.preview-open:focus-visible/);
    expect(style).toMatch(/\.preview-open\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s);
    expect(indexHtml).toMatch(/<button\s+id="preview-toggle"(?![^>]*\shidden(?:\s|=|>))[^>]*>/s);
  });

  // Feature: プレビュー操作ボタン幅のCSS同期
  // Scenario: 開く・閉じるボタンの幅をCSSで共有する
  // Given: プレビュー操作ボタンのCSSと起動時レイアウト設定がある
  // When: ボタンの最小幅指定とCSS変数の設定を検査する
  // Then: CSSは固定値を持たず、共有CSS変数を参照する
  it("Scenario: プレビュー操作ボタン幅を共有CSS変数から取得する", () => {
    expect(style).toMatch(/#sidebar-toggle\s*\{[^}]*min-width:\s*var\(--preview-toggle-width\);/s);
    expect(style).toMatch(/\.preview-open\s*\{[^}]*min-width:\s*var\(--preview-toggle-width\);/s);
    expect(style).not.toMatch(/#sidebar-toggle\s*\{[^}]*min-width:\s*28px;/s);
    expect(style).not.toMatch(/#preview-toggle\s*\{[^}]*min-width:\s*28px;/s);
  });

  // Feature: インラインプレビューの操作ボタン
  // Scenario: 外部プレビュー更新操作を共通ツールバーへ移す
  // Given: プレビューのツールバーに更新ボタンがある
  // When: 親の重ね表示とボタンの幅指定を調べる
  // Then: 親の更新ボタンはなく、4ボタンが同じ幅のflex itemになる
  it("Scenario: 外部プレビュー更新ボタンで全画面ボタンを覆わない", () => {
    expect(indexHtml).not.toContain('id="preview-refresh"');
    expect(viewerStyle).toMatch(/#viewer-fullscreen,\s*#viewer-expand,\s*#viewer-close,\s*#viewer-output-folder,\s*#viewer-refresh\s*\{[^}]*width:\s*36px;\s*flex:\s*none;/s);
    expect(viewerStyle).toMatch(/body\.inline-viewer #viewer-expand:not\(\[hidden\]\)\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
    expect(viewerHtml).toMatch(/id="viewer-output-folder"[^>]*aria-label="生成結果のフォルダを開く"[^>]*hidden disabled[^>]*>[\s\S]*?id="viewer-refresh"/s);
  });

  // Feature: 検索バー表示中のプレビューを開く操作
  // Scenario: 検索バーを表示してもプレビューを開くボタンを操作できる位置へ移す
  // Given: エディタ上端を40px占有する検索バーと、通常時は上端にある開くボタン
  // When: エディタの検索バーが表示される
  // Then: プレビューを開くボタンは検索バーの下へ移り、検索バーと重ならない
  it("Scenario: 検索バー表示中はプレビューを開くボタンを検索バーの下へ移す", () => {
    expect(style).toMatch(/#editorhost\.ve-search-open\s*~\s*#preview-toggle-top\s*\{[^}]*top:\s*calc\(var\(--preview-editor-top, 0px\) \+ 44px\);/s);
    expect(style).toMatch(/#editorhost\.ve-find-wrap\.ve-search-open\s*~\s*#preview-toggle-top\s*\{[^}]*top:\s*calc\(var\(--preview-editor-top, 0px\) \+ 76px\);/s);
  });

  // Feature: 検索バー表示中のファイルツリー開閉操作
  // Scenario: ファイルツリーを畳んでいても検索バーに遮られず展開できる
  // Given: ファイルツリーが非表示で、エディタ検索バーが表示されている
  // When: ファイルツリー開閉ボタンの配置規則を検査する
  // Then: ボタンは検索バーの下へ移り、検索バーがない通常時の位置は維持する
  it("Scenario: 検索バー表示中はファイルツリー開閉ボタンを検索バーの下へ移す", () => {
    expect(style).toMatch(/#main:has\(#editorhost\.ve-search-open\)\s*>\s*#sidebar\[hidden\]\s*~\s*#sidebar-toggle\s*\{[^}]*top:\s*44px;/s);
    expect(style).toMatch(/#main:has\(#editorhost\.ve-find-wrap\.ve-search-open\)\s*>\s*#sidebar\[hidden\]\s*~\s*#sidebar-toggle\s*\{[^}]*top:\s*76px;/s);
  });

  // Feature: ファイルツリー下端の新規作成操作
  // Scenario: 項目が少なくても作成ボタンをサイドバー最下端へ固定する
  // Given: サイドバー・ツリー・作成欄のCSS
  // When: 残余高と押し下げ規則を検査する
  // Then: ツリーが残余高を占有し、作成欄がツリーの外側で下端へ配置される
  it("Scenario: 新規作成ボタンを項目数に関係なくサイドバー最下端へ固定する", () => {
    expect(style).toMatch(/#sidebar\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/s);
    expect(style).toMatch(/\.fv-tree\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow:\s*auto;/s);
    expect(style).toMatch(/\.fv-create-actions\s*\{[^}]*flex:\s*none;/s);
  });

  // Feature: フォルダ検索の検索欄と置換欄の整列
  // Scenario: 置換欄の左端を検索欄の左端へ揃える
  // Given: 検索欄の左に置換開閉ボタンがある
  // When: 検索バーのCSSを検査する
  // Then: 開閉ボタン幅と置換行の左余白が同じCSS変数を参照する
  it("Scenario: 置換欄を検索欄と同じ左端へ配置する", () => {
    expect(style).toMatch(/\.ws-search\s*\{[^}]*--ws-input-indent:\s*\d+px;/s);
    expect(style).toMatch(/\.ws-replace-toggle\s*\{[^}]*width:\s*var\(--ws-input-indent\);/s);
    expect(style).toMatch(/\.ws-replace-row\s*\{[^}]*padding-left:\s*var\(--ws-input-indent\);/s);
  });
});

describe("Feature: file tree trailing padding", () => {
  // Given: ファイルツリーの行高を22pxとして表示規則を読み込む
  // When: ファイルツリー末尾の空白領域の高さを検査する
  // Then: 3行分の66pxをスクロール対象として確保する
  it("Scenario: ファイルツリー末尾に3行分の高さを確保する", () => {
    expect(style).toMatch(/\.fv-tree\s*\{[^}]*--fv-row-height:\s*22px;/s);
    expect(style).toMatch(/\.fv-row\s*\{[^}]*height:\s*var\(--fv-row-height\);/s);
    expect(style).toMatch(/\.fv-tree-bottom-padding\s*\{[^}]*height:\s*calc\(var\(--fv-row-height\)\s*\*\s*3\);/s);
    expect(style).toMatch(/\.fv-tree-bottom-padding\s*\{[^}]*flex:\s*none;/s);
  });
});

describe("Feature: 自動調整時のファイル名省略と横スクロール抑止", () => {
  // Scenario: 幅を自動調整オン時は横スクロールを出さずファイル名を省略表示する
  // Given: style.css のファイルツリーと .fv-auto-fit 関連規則を読み込む
  // When: 通常時と .fv-tree.fv-auto-fit 付与時の CSS 規則を検査する
  // Then: 通常時は横スクロール可能な max-content を維持し、.fv-auto-fit 時は横スクロールを抑止して名前とリネーム欄を幅内へ収める
  it("Scenario: 幅を自動調整オン時は横スクロールを出さずファイル名を省略表示する", () => {
    expect(style).toMatch(/\.fv-folder-rows\s*\{[^}]*width:\s*max-content;/s);
    expect(style).toMatch(/\.fv-name\s*\{[^}]*flex:\s*1 0 auto;/s);
    expect(style).toMatch(/\.fv-tree\.fv-auto-fit\s*\{[^}]*overflow-x:\s*hidden;/s);
    expect(style).toMatch(/\.fv-tree\.fv-auto-fit\s+\.fv-folder-rows\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s);
    expect(style).toMatch(/\.fv-tree\.fv-auto-fit\s+\.fv-folder-rows\s*>\s*\.fv-row\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s);
    expect(style).toMatch(/\.fv-tree\.fv-auto-fit\s+\.fv-name\s*\{[^}]*flex:\s*1 1 0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s);
    expect(style).toMatch(/\.fv-tree\.fv-auto-fit\s+\.fv-rename-input\s*\{[^}]*flex:\s*1 1 0;[^}]*width:\s*auto;[^}]*max-width:\s*320px;/s);
  });
});

describe("Feature: ステータスバーのテーマ枠色化と1行固定", () => {
  // Feature: ステータスバーのテーマ枠色化
  // Scenario: ステータスバーを青固定にせず各テーマの枠色と前景色で描画する
  // Given: style.css と theme.css のステータスバー定義を読み込む
  // When: #statusbar 周辺の背景色・文字色・区切り線・バッジ色を確認する
  // Then: --bg-side と --fg と --border-strong を使い、白半透明固定や --bg-status をステータスバー背景に使わない（--bg-status 定義自体は他所用に残る）
  it("Scenario: ステータスバーを各テーマの枠色と文字色に統一する", () => {
    expect(style).toMatch(/#statusbar\s*\{[^}]*background:\s*var\(--bg-side\);[^}]*color:\s*var\(--fg\);[^}]*border-top:\s*1px solid var\(--border-strong\);[^}]*box-sizing:\s*border-box;/s);
    expect(style).not.toMatch(/#statusbar\s*\{[^}]*--bg-status/s);
    expect(style).toMatch(/#file-statusbar\s*\{[^}]*border-right:\s*1px solid var\(--border-strong\);/s);
    expect(style).toMatch(/\.st-sep\s*\{[^}]*background:\s*var\(--border-strong\);/s);
    expect(style).toMatch(/#statusbar button, #statusbar select\s*\{[^}]*color:\s*inherit;/s);
    expect(style).toMatch(/#statusbar input\s*\{[^}]*border-bottom:\s*1px solid var\(--border-strong\);/s);
    expect(style).toMatch(/#st-size\.is-huge\s*\{[^}]*color:\s*#1e1e1e;/s);
    expect(themeStyle).toContain("--bg-status: #007acc;");
  });

  // Feature: ステータスバーの1行固定表示
  // Scenario: 横幅を狭めても2行へ折り返さず後ろの項目から順に隠す
  // Given: style.css のステータスバー配置規則を読み込む
  // When: 折り返し禁止・クリップ・縮小抑止の規則を確認する
  // Then: #statusbar と #editing-statusbar が nowrap + overflow: hidden になり、可変スペーサー以外の項目が flex-shrink: 0 で1行を維持する
  it("Scenario: 横幅縮小時に2行化せず1行のまま右端から隠す", () => {
    expect(style).toMatch(/#statusbar\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;/s);
    expect(style).toMatch(/#file-statusbar, #editing-statusbar\s*\{[^}]*white-space:\s*nowrap;/s);
    expect(style).toMatch(/#editing-statusbar\s*\{[^}]*overflow:\s*hidden;/s);
    expect(style).toMatch(/#file-statusbar > \*, #editing-statusbar > :not\(\.st-spacer\)\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s);
    expect(style).toMatch(/\.st-spacer\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;/s);
    expect(style).toMatch(/#statusbar button, #statusbar select\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/s);
  });
});

describe("Feature: ファイルツリー見出し行とツールバー検索ボタンの配置", () => {
  // Scenario: 見出し行を上端へ固定し、ツールバー・検索パネル・見出し行の重なり順を保つ
  // Given: style.css のファイルツリー関連定義を読み込む
  // When: .fv-toolbar, .ws-search, .fv-header, .fv-tree の配置規則を検査する
  // Then: z-index が 3 -> 2 -> 1 の順で重なり、.fv-header が top: 0 で固定され .fv-tree に scroll-padding-top が設定される
  it("Scenario: ツールバー・検索パネル・見出し行の sticky 重なり順と幅整合を保つ", () => {
    expect(style).toMatch(/\.fv-toolbar\s*\{[^}]*z-index:\s*3;/s);
    expect(style).toMatch(/\.fv-toolbar button\.on\s*\{[^}]*background:\s*var\(--accent\);/s);
    expect(style).toMatch(/\.ws-search\s*\{[^}]*z-index:\s*2;/s);
    expect(style).toMatch(/\.fv-tree\s*\{[^}]*scroll-padding-top:\s*var\(--fv-row-height\);/s);
    expect(style).toMatch(/\.fv-folder-rows\s*>\s*\.fv-header\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*1;/s);
    expect(style).toMatch(/\.fv-header-modified\s*\{[^}]*width:\s*16ch;/s);
    expect(style).toMatch(/\.fv-header-size\s*\{[^}]*width:\s*12ch;/s);
  });
});

describe("Feature: 検索窓とプレビュー閉じるばつボタンの幾何学的垂直中央揃え", () => {
  // Scenario: .menu-icon-close を擬似要素の回転クロスで中央描画し .search-input-clear の上書きを持たない
  // Given: menu-icons.css と style.css を読み込む
  // When: .menu-icon-close と .search-input-clear の規則を検査する
  // Then: 幾何学クロスで描画され、.search-input-clear .menu-icon::before の上書き規則がない
  it("Scenario: .menu-icon-closeを擬似要素クロスで描画しsearch-input-clearの上書きを除去する", () => {
    expect(menuIconsStyle).toMatch(/\.menu-icon-close::before,\s*\.menu-icon-close::after\s*\{[^}]*content:\s*"";[^}]*left:\s*50%;[^}]*top:\s*50%;[^}]*background:\s*currentColor;/s);
    expect(menuIconsStyle).toContain(".menu-icon-close::before { transform: translate(-50%, -50%) rotate(45deg); }");
    expect(menuIconsStyle).toContain(".menu-icon-close::after { transform: translate(-50%, -50%) rotate(-45deg); }");
    expect(style).toMatch(/\.ve-find \.search-input-clear, \.ws-search \.search-input-clear\s*\{[^}]*border:\s*0;\s*border-radius:\s*0;[^}]*line-height:\s*0;/s);
    expect(style).not.toContain(".search-input-clear .menu-icon::before");
  });

  // Scenario: .ve-find-close と #viewer-close をテキスト非表示の幾何学クロスで中央揃えにする
  // Given: style.css と viewer.css を読み込む
  // When: .ve-find-close と #viewer-close の規則を検査する
  // Then: inline-flex + font-size: 0 + 回転クロスで描画される
  it("Scenario: .ve-find-closeと#viewer-closeを幾何学クロスで中央揃えにする", () => {
    expect(style).toMatch(/\.ve-find-close\s*\{[^}]*grid-area:\s*close;/s);
    expect(style).toMatch(/\.ve-find \.ve-find-close\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*padding:\s*0;[^}]*font-size:\s*0;[^}]*line-height:\s*0;/s);
    expect(style).toMatch(/\.ve-find-close::before,\s*\.ve-find-close::after\s*\{[^}]*left:\s*50%;[^}]*top:\s*50%;/s);
    expect(viewerStyle).toMatch(/#viewer-close::before,\s*#viewer-close::after\s*\{[^}]*left:\s*50%;[^}]*top:\s*50%;/s);
  });
});

describe("Feature: 右クリックメニューアイコンのカテゴリ別カラー", () => {
  // Scenario: ライトとダークの両テーマで7カテゴリの視認しやすいカラーCSS変数を定義し、全MENU_ICONクラスを割り当て、お気に入りアイコンを上書きしない
  // Given: theme.css, menu-icons.css, style.css, MENU_ICON を読み込む
  // When: テーマ変数・全51クラスの割当・ホバーコントラスト維持・.fav-icon-directory の非上書きを検査する
  // Then: 両テーマに7変数が定義され、全クラスが漏れなく割当済みで、ホバー時にcurrentColorへ戻り、.dd-menuで.fav-icon-directoryの色を変えない
  it("Scenario: 両テーマ変数・全MENU_ICONカテゴリ割当・ホバー時コントラスト維持・お気に入りフォルダ色維持を保証する", () => {
    const categories = ["create", "edit", "danger", "open", "format", "action", "neutral"];
    const darkBlock = themeStyle.match(/:root,\s*:root\[data-theme="dark"\]\s*\{([^}]*)\}/s)?.[1] ?? "";
    const lightBlock = themeStyle.match(/:root\[data-theme="light"\]\s*\{([^}]*)\}/s)?.[1] ?? "";
    for (const cat of categories) {
      const re = new RegExp(`--menu-icon-${cat}:\\s*(#[0-9a-fA-F]+);`);
      const darkVal = darkBlock.match(re)?.[1];
      const lightVal = lightBlock.match(re)?.[1];
      expect(darkVal, `dark ${cat}`).toBeDefined();
      expect(lightVal, `light ${cat}`).toBeDefined();
      expect(darkVal).not.toBe(lightVal);
    }
    for (const iconClass of Object.values(MENU_ICON)) {
      expect(menuIconsStyle, iconClass).toContain(`.${iconClass}`);
      expect(menuIconsStyle).toMatch(new RegExp(`\\.${iconClass}\\b[^}]*--menu-icon-color:\\s*var\\(--menu-icon-`, "s"));
    }
    expect(menuIconsStyle).toMatch(/\.dd-menu \.menu-icon,\s*#viewer-context-menu \.menu-icon\s*\{[^}]*color:\s*var\(--menu-icon-color,\s*var\(--menu-icon-neutral\)\);/s);
    expect(menuIconsStyle).toMatch(/\.dd-menu \.dd-item:hover \.menu-icon[\s\S]*#viewer-context-menu button:hover \.menu-icon[\s\S]*color:\s*currentColor;/s);
    expect(style).toMatch(/\.fav-icon-directory\s*\{[^}]*background:\s*#e8b949;/);
    expect(style).not.toContain(".dd-menu .fav-icon-directory");
    expect(style).not.toContain(".dd-menu .fav-icon-file");
    expect(style).not.toContain(".dd-menu .fav-icon-group");
  });
});

describe("Feature: Apple HIG Layout に基づく空間トークン・階層・グループ化", () => {
  // Scenario: 共通の余白・角丸・影トークンを両テーマで定義する
  // Given: theme.css を読み込む
  // When: 空間・角丸・コントロール寸法およびダーク/ライトのサーフェス・影トークンを検査する
  // Then: 4px基準の余白、入れ子角丸(xs/sm/md/lg)、両テーマの影・オーバーレイ変数が揃っている
  it("Scenario: theme.css に共通の余白・角丸・サーフェス・影トークンを定義する", () => {
    for (const token of [
      "--space-1",
      "--space-2",
      "--space-3",
      "--space-4",
      "--space-5",
      "--radius-xs",
      "--radius-sm",
      "--radius-md",
      "--radius-lg",
      "--control-height",
      "--focus-ring",
    ]) {
      expect(themeStyle, token).toContain(`${token}:`);
    }
    const darkBlock = themeStyle.match(/:root,\s*:root\[data-theme="dark"\]\s*\{([^}]*)\}/s)?.[1] ?? "";
    const lightBlock = themeStyle.match(/:root\[data-theme="light"\]\s*\{([^}]*)\}/s)?.[1] ?? "";
    for (const token of ["--surface-subtle", "--color-danger", "--overlay-backdrop", "--shadow-popover", "--shadow-dialog"]) {
      expect(darkBlock, `dark ${token}`).toContain(`${token}:`);
      expect(lightBlock, `light ${token}`).toContain(`${token}:`);
    }
    const darkDanger = darkBlock.match(/--color-danger:\s*([^;]+);/)?.[1];
    const lightDanger = lightBlock.match(/--color-danger:\s*([^;]+);/)?.[1];
    expect(darkDanger).not.toBe(lightDanger);
  });

  // Scenario: トップバーの機能グループ余白・アクティブタブ強調・ダイアログ階層と視覚効果抑止を保つ
  // Given: style.css と prompt.css を読み込む
  // When: トップバーのグループ余白、アクティブタブのインジケータ、ダイアログの入れ子角丸とフッター区切り、prefers-reduced-motion を検査する
  // Then: DOM順を変えずにCSSでグループ化し、階層と視覚効果抑止が維持されている
  it("Scenario: トップバーのグループ化・ダイアログ階層・prefers-reduced-motion を維持する", () => {
    expect(style).toMatch(/#topbar\s*\{[^}]*min-width:\s*0;\s*overflow:\s*hidden;/s);
    expect(style).toMatch(/#addressbar-fav,[^}]*color:\s*var\(--fg\);/s);
    expect(style).toMatch(/#addressbar-open\s*\{\s*margin-inline-start:\s*var\(--space-2\);\s*\}/);
    expect(style).toMatch(/#addressbar-settings\s*\{\s*margin-inline-start:\s*var\(--space-1\);\s*\}/);
    expect(style).toMatch(/\.ws-search\s*\{[^}]*top:\s*27px;/s);
    expect(style).toMatch(/\.doc-tab\.active\s*\{[^}]*box-shadow:\s*inset 0 2px 0 var\(--accent\);/s);
    expect(style).toMatch(/\.doc-tab\.active\.doc-tab-drop-before\s*\{[^}]*inset 0 2px 0 var\(--accent\),\s*inset 2px 0 var\(--accent\)/s);
    expect(style).toMatch(/\.dd-menu\s*\{[^}]*border-radius:\s*var\(--radius-md\);[^}]*box-shadow:\s*var\(--shadow-popover\);/s);
    expect(style).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*scroll-behavior:\s*auto !important;/s);

    expect(promptStyle).toMatch(/\.pf-overlay\s*\{[^}]*background:\s*var\(--overlay-backdrop\);[^}]*backdrop-filter:\s*blur\(2px\);/s);
    expect(promptStyle).toMatch(/\.pf-box\s*\{[^}]*border-radius:\s*var\(--radius-lg\);[^}]*box-shadow:\s*var\(--shadow-dialog\);[^}]*width:\s*min\(380px,\s*calc\(100vw - 24px\)\);/s);
    expect(promptStyle).toMatch(/\.pf-title\s*\{[^}]*font-weight:\s*600;/s);
    expect(promptStyle).toMatch(/\.pf-error\s*\{[^}]*color:\s*var\(--color-danger\);/s);
    expect(promptStyle).toMatch(/\.pf-btns\s*\{[^}]*border-top:\s*1px solid var\(--border\);/s);
    expect(promptStyle).toMatch(/\.settings-section\s*\{[^}]*border-radius:\s*var\(--radius-md\);/s);
  });
});

describe("Feature: 本文Webリンクホバースタイル", () => {
  // Feature: 本文Webリンクホバースタイル
  // Scenario: 非表示時の[hidden]優先・pointer-events透過・テーマ変数利用・z-index階層を保つ
  // Given: ui/style.css を読み込む
  // When: .ve-link-layer / .ve-link-hl / .ve-link-btn の規則を検査する
  // Then: .ve-link-btn[hidden] { display: none; } と pointer-events: none（layer/hl）、既存テーマ変数参照、z-index: 1 / 5 が保たれる
  it("Scenario: 非表示時の[hidden]優先・pointer-events透過・テーマ変数利用・z-index階層を保つ", () => {
    expect(style).toMatch(/\.ve-link-layer\s*\{[^}]*pointer-events:\s*none;[^}]*z-index:\s*1;/s);
    expect(style).toMatch(/\.ve-link-hl\s*\{[^}]*pointer-events:\s*none;[^}]*border-bottom:\s*1px solid var\(--accent\);/s);
    expect(style).toMatch(/\.ve-link-btn\s*\{[^}]*z-index:\s*5;[^}]*background:\s*var\(--bg-side\);[^}]*color:\s*var\(--fg\);/s);
    expect(style).toMatch(/\.ve-link-btn\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  });
});
