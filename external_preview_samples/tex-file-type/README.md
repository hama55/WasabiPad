# 外部プレビュー（ファイル出力サンプル: `tex-file-type`）

`.tex` ファイルを `lualatex` と `dvisvgm` で全ページ SVG に変換し、`{output}` の `index.html` と同じフォルダへ各ページの SVG（`page-001.svg`, `page-002.svg`, ...）を書き出して表示するサンプルです。

複数ファイル（HTML ＋ 付属 SVG 資産）を一時フォルダへ生成する **ファイル出力（`{output}`）** の作例です。

## 前提ツールの準備（変換に必要な環境）

このサンプルを実行するには、**`lualatex`** と **`dvisvgm`** が必要です。以下のいずれかをインストールし、PATH に通してください。

- **TeX Live（推奨）**: https://www.tug.org/texlive/
  - 日本語文書（`ltjsarticle` 等）を含めて標準で揃います。
- **MiKTeX**: https://miktex.org/
  - `winget` で導入する例:
    ```powershell
    winget install MiKTeX.MiKTeX
    ```
  - 初回コンパイル時に不足パッケージ（`luatexja` 等）の自動インストールが必要になる場合があります。

導入後、PowerShell で次が動作することを確認してください。

```powershell
lualatex --version
dvisvgm --version
```

## インストールと登録

1. このフォルダを移動しない場所へ置きます。`render-preview.ps1` と `template.html` は同じフォルダに置いてください。
2. WasabiPad の「設定」→「外部プレビュー」→「外部プレビューを追加」を選び、次のように登録します。

   - プレビュー名: `TeX（ファイル出力）` など任意の名前
   - 拡張子: `tex`
   - 実行コマンド:

     ```text
     powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Path\To\external_preview_samples\tex-file-type\render-preview.ps1" "{file}" "{output}"
     ```

     `C:\Path\To\external_preview_samples\tex-file-type` は、実際に置いたフォルダの絶対パスに置き換えます。

   - 生成物: `HTML（JavaScript可）`
   - 出力方式: `ファイル出力（{output}）`
3. 保存後、拡張子 `tex` にこの外部プレビューを選びます。標準プレビューも候補になる環境では、優先順位を「外部プレビューを優先」にします。
4. 初回実行の確認で許可します。

## 使い方と動作確認

保存済みの `sample.tex` を選択し、プレビューを開きます。`{file}` は入力ファイル、`{output}` は WasabiPad が用意する一時保存先の `index.html` に置き換わります。

- 変換の中間ファイル（`.aux`, `.log`, `.pdf` 等）はシステム一時フォルダで処理し、終了時に自動削除します。
- `{output}` のフォルダには `index.html` と `page-001.svg` 以降のページ SVG だけが出力されます。
- ツール未導入や TeX 構文エラー時は標準エラー出力（`stderr`）へ原因を書き出し、WasabiPad 内の実行ログに表示されます。

コマンドラインからの動作確認:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Path\To\external_preview_samples\tex-file-type\render-preview-check.ps1"
```

注意: WasabiPad の外部プレビューは、保存済みの通常ファイルでプレビューを開始した時に実行されます。未保存の内容、フォルダ、アーカイブ内の仮想ファイルは対象外です。
