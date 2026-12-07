# 外部プレビュー（メモリ出力サンプル: `memory-aaa`）

`.aaa` ファイルを Windows 標準の Windows PowerShell で HTML へ変換し、一時ファイルを作らず標準出力（`stdout`）経由で WasabiPad のメモリへ直接渡す最小サンプルです。Node.js や npm は不要です。

## インストールと登録

1. このフォルダを移動しない場所へ置きます。`render-preview.ps1` と `template.html` は同じフォルダに置いてください。
2. WasabiPad の「設定」→「外部プレビュー」→「外部プレビューを追加」を選び、次のように登録します。

   - プレビュー名: `AAA（メモリ出力）` など任意の名前
   - 拡張子: `aaa`
   - 実行コマンド:

     ```text
     powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Path\To\external_preview\memory-aaa\render-preview.ps1" "{file}"
     ```

     `C:\Path\To\external_preview\memory-aaa` は、実際に置いたフォルダの絶対パスに置き換えます。
     メモリ出力では `{output}` を指定しません。

   - 生成物: `HTML（JavaScript可）`
   - 出力方式: `メモリ出力（標準出力）`
3. 保存後、拡張子 `aaa` にこの外部プレビューを選びます。標準プレビューも候補になる環境では、優先順位を「外部プレビューを優先」にします。
4. 初回実行の確認で許可します。

## 使い方

保存済みの `sample.aaa` を選択し、プレビューを開きます。`{file}` は入力ファイルに置き換わり、`render-preview.ps1` が UTF-8 の単一 HTML を標準出力（`stdout`）へ書き込みます。

- 一時ファイルや作業フォルダはストレージ上に作成されません。
- エラー発生時のメッセージは標準エラー出力（`stderr`）へ書き込み、WasabiPad 内の実行ログに表示されます。
- プレビュー表示中にヘッダーの「保存」を押した場合のみ、元の文書と同じフォルダに `sample.aaa.wasabi-preview/index.html` として書き出されます。

動作確認は次のコマンドで実行できます。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Path\To\external_preview\memory-aaa\render-preview-check.ps1"
```

注意: メモリ出力方式では単一の HTML または SVG のみ受け渡せます。別ファイルの JS・CSS・画像などの付属資産が必要な場合は、HTML 内にインライン埋め込みするか、ファイル出力方式（`external_preview/file-aaa` を参照）を使用してください。
