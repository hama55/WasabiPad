# 外部プレビュー（ファイル出力サンプル: `file-aaa`）

`.aaa` ファイルを Windows 標準の Windows PowerShell で HTML へ変換し、`{output}` で指定されたファイルへ書き出す最小サンプルです。Node.js や npm は不要です。

## インストールと登録

1. このフォルダを移動しない場所へ置きます。`render-preview.ps1` と `template.html` は同じフォルダに置いてください。
2. WasabiPad の「設定」→「外部プレビュー」→「外部プレビューを追加」を選び、次のように登録します。

   - プレビュー名: `AAA（ファイル出力）` など任意の名前
   - 拡張子: `aaa`
   - 実行コマンド:

     ```text
     powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Path\To\external_preview\file-aaa\render-preview.ps1" "{file}" "{output}"
     ```

     `C:\Path\To\external_preview\file-aaa` は、実際に置いたフォルダの絶対パスに置き換えます。

   - 生成物: `HTML（JavaScript可）`
   - 出力方式: `ファイル出力（{output}）`
3. 保存後、拡張子 `aaa` にこの外部プレビューを選びます。標準プレビューも候補になる環境では、優先順位を「外部プレビューを優先」にします。
4. 初回実行の確認で許可します。

## 使い方

保存済みの `sample.aaa` を選択し、プレビューを開きます。`{file}` は入力ファイル、`{output}` は WasabiPad が用意する一時保存先の出力ファイルに置き換わります。

`render-preview.ps1` は実行のたびに同じフォルダの `template.html` を読み込み、ファイル名と本文を埋め込んで指定された出力先へ HTML を書き出します。入力本文の HTML タグやスクリプト風文字列は HTML テキストとしてエスケープされ、実行されません。

実行コマンドの `-ExecutionPolicy Bypass` はこの起動プロセスだけに適用され、Windows の実行ポリシー設定は変更しません。動作確認は次のコマンドで実行できます。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Path\To\external_preview\file-aaa\render-preview-check.ps1"
```

注意: WasabiPad の外部プレビューは、保存済みの通常ファイルでプレビューを開始した時に実行されます。未保存の内容、フォルダ、アーカイブ内の仮想ファイルは対象外です。
