# 外部プレビュー（メモリ出力サンプル: `dll-memory-type`）

Windows 標準の Windows PowerShell 単体で `.dll`（PE / PE32+）バイナリを解析し、一時ファイルを作らず単一 HTML を標準出力（`stdout`）経由で WasabiPad のメモリへ直接渡すサンプルです。追加ツールのインストールは不要です。

## 表示される内容

- **基本情報**: ファイルサイズ、内部 DLL 名、アーキテクチャ（x86 / x64 / ARM64 等）、PE 形式、サブシステム、タイムスタンプ、セクション数、Characteristics
- **バージョン情報**: FileVersion、ProductVersion、ProductName、CompanyName、FileDescription、OriginalFilename
- **エクスポート関数一覧**: Ordinal、関数名、RVA、Forwarder（HTML 内の検索欄でリアルタイム絞り込み可能）
- **インポート DLL 一覧**: 依存している DLL 名とインポート数

## インストールと登録

1. このフォルダを移動しない場所へ置きます。
2. WasabiPad の「設定」→「外部プレビュー」→「外部プレビューを追加」を選び、次のように登録します。

   - プレビュー名: `DLL（メモリ出力）` など任意の名前
   - 拡張子: `dll`
   - 実行コマンド:

     ```text
     powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Path\To\external_preview_samples\dll-memory-type\render-preview.ps1" "{file}"
     ```

     `C:\Path\To\external_preview_samples\dll-memory-type` は、実際に置いたフォルダの絶対パスに置き換えます。
     メモリ出力では `{output}` を指定しません。

   - 生成物: `HTML（JavaScript可）`
   - 出力方式: `メモリ出力（標準出力）`
3. 保存後、拡張子 `dll` にこの外部プレビューを選びます。標準プレビュー（バイナリプレビュー等）も候補になる環境では、優先順位を「外部プレビューを優先」にします。
4. 初回実行の確認で許可します。

## 使い方と動作確認

任意の保存済み `.dll` ファイル（例: `C:\Windows\System32\version.dll`）を WasabiPad で開き、プレビューを表示します。リポジトリにバイナリ `.dll` は同梱していません。

- 一時ファイルや作業フォルダはストレージ上に作成されません。
- エラー発生時のメッセージは標準エラー出力（`stderr`）へ書き込み、WasabiPad 内の実行ログに表示されます。
- プレビュー表示中にヘッダーの「保存」を押した場合のみ、元の文書と同じフォルダに `<ファイル名>.wasabi-preview/index.html` として書き出されます。

コマンドラインからの動作確認（Windows 標準の `C:\Windows\System32\version.dll` を対象に検証します）:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Path\To\external_preview_samples\dll-memory-type\render-preview-check.ps1"
```

注意: メモリ出力方式では単一の HTML または SVG のみ受け渡せます。複数ファイル（HTML ＋ 付属 SVG 等）を出力したい場合は、ファイル出力方式（`external_preview_samples/tex-file-type` を参照）を使用してください。
