---
status: accepted
---

# 動的HTML表示と外部HTMLプレビューで同一フォルダ配下の子iframeを許可し上限を128MiBに揃える

親 HTML が `<iframe src="child.html">` で同フォルダ配下の子 HTML（例: 40 MiB 超の動的チャートレポート）を読み込む構成を `動的HTML表示` で表示できるようにするため、外部通信禁止・同一フォルダ配下限定のセキュリティ境界を維持したまま、ローカル子 iframe の読み込みとアセット上限を緩和する。

## 決定

- **同一ローカル起点の子 iframe 許可**:
  - `動的HTML表示`（`wasabi-html`）および `外部HTMLプレビュー`（`wasabi-ext`）の両方で、CSP の `frame-src` を `'none'` から同一プレビュー起点（`{local}`、親 HTML と同じフォルダ配下・パストラバーサル禁止）へ変更する。
  - 外部 URL の iframe および外部通信（`connect-src 'none'` 等）は引き続き禁止する。
- **子 HTML の配信と CSP 継承**:
  - `wasabi-html` の許可アセット拡張子に `.html` / `.htm` を追加する。
  - `wasabi-html`・`wasabi-ext` から配信する子 `.html` / `.htm` レスポンスにも、親 HTML と同一の CSP ヘッダを付与し、子 iframe 経由の外部通信や外部 iframe 埋め込みを防ぐ。
- **アセットサイズ上限の統一**:
  - `wasabi-html` のアセットサイズ上限（`MAX_ASSET_BYTES`）を `wasabi-ext` と同じ **128 MiB** に統一する。
- **静的HTML表示の境界維持**:
  - `静的HTML表示`（初期状態）は従来通り `frame-src 'none'`（子 iframe 禁止）を維持する。

## 却下した選択肢

- **`frame-src 'none'` と 32 MiB 上限を維持する方式**: 複数 HTML で構成されるローカルレポート（親ラッパー HTML ＋ 40 MiB 超の子 HTML）が WebView2 にブロックされ表示できないため不採用とする。
- **`静的HTML表示` でも子 iframe を許可する方式**: 静的表示は JavaScript なし・軽量・安全な初期表示に徹する役割であり、子 iframe を含む動的構成は `動的HTML表示` への切替後に表示する方が境界が明確なため不採用とする。

## 結果

ローカル同一フォルダ配下限定・外部通信遮断というセキュリティ境界を保ったまま、親 HTML＋子 HTML の動的レポートを `動的HTML表示` および `外部HTMLプレビュー` で表示できる。
