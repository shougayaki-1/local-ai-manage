# 第6段階・変更解説の独立受入

このディレクトリは製品実装とは別の合成確認用。Node 24.12+、製品のlockfileに対応する依存とChromiumを利用。実サービス・外部推論・実DB・既存プレビューは使用しない。製品のクリーンな複製のルートから実行する。スクリプトは別フォルダからの絶対パス実行でもよい。

```sh
npm run build:runtime
T=test/integration/brief-independent
# Playwright標準インストールなら CHROMIUM_PATH 設定不要。
# export CHROMIUM_PATH=/path/to/chromium
export BRIEF_ARTIFACT_DIR="$PWD/brief-independent-output"
node "$T/measure.mjs"
node --test --test-reporter=tap --test-concurrency=1 "$T"/*.test.mjs
```

前版だけを確認する場合は最後の行を以下で置き換える。

```sh
node --test --test-reporter=tap --test-concurrency=1 --test-name-pattern='baseline|approve COMMIT' "$T"/*.test.mjs
```

- measure: 同じ保存文言、同じDashboard初期選択から実操作。初期ブートストラップは集計から外し、pointerdown（ラベル由来の二重clickを除外）、画面遷移、操作POST、同意と確定の分離、合成台帳上の承認結果を確認。1440×960と390×844。モバイル幅はChromiumの幅指定で実機ではない。
- control: 実際の合成指示、2つ目の表示用DBリーダー、権限・競合と応答喪失。sqlite-fixtureはテスト子プロセスでスコープを限定して生成された application_id 41002 のみを観測し、生成時の一時的なフックは復元する。製品ファイルを差し替えない。
- reopen: 手元で生成する使い捨て子プロセス自身を対象行のCOMMIT直前・直後で終了。新しいSQLite接続でWAL・FK・確定状態を照合。ストレージの物理電源断ではない。Previewそのものがセッション間で継続するという意味でもない。
- wire: localhost上の実プレビュー。権限別スコープ、SSE、操作POSTの結果喪失をブラウザ経由で確認。使い捨てリンク、認証ヘッダ、cookieは記録しない。
- 検証用の criteria.json（独立証跡パッケージのみ）: 実装固定前の独立判定項目。最終的な一括受入結果とは別物。
- evidence: 既存照合結果を丸写しせず、UTF-8＋LFのSHA、差分全バイト、本文・画像・試験記録を計算。37項目の個別変更、再提出、表示側の16個の変更、6種類のメニュー差、無関係・破損・大きすぎる画像、担当者や各証跡の変更を照合し、試験に失敗した例の修正依頼と起動を区別する。
- ui: 1440 / 390 / 320でInboxと専用レビュー、Enter / Spaceでコード表示、未生成・未検証・無効の表示、保留と修正依頼の保存・取消、改めての人間同意・別操作のfake Draft、既存同意のSSE無効化。

ChromiumなしのNode単体なら、次の27件を利用する。Chromiumがある場合は上記の全件版でさらに16件を検証できる。複数ブラウザの競合を避けるため直列実行を推奨する。

```sh
T=test/integration/brief-independent
node --test --test-concurrency=1 --test-timeout=60000 --test-reporter=tap "$T/control.test.mjs" "$T/evidence.test.mjs" "$T/reopen.test.mjs"
```
