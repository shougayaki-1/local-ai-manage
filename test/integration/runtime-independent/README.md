# 独立受入: v2 読取専用 GUI / #20・#41

このディレクトリは製品ではなく、操作機能を接続する前の **読取専用** 基準に対する検証資産です。製品の commit と検証資産込みの commit を区別してください。

- Node.js 24.12 以上、製品の lockfile に従った依存関係、ローカルの Chromium を使用。外部配信、実 GitHub、実認証、推論、運用 Worker は使いません。
- `test/integration/scheduler-independent/fixture.mjs` は承認済み #36 の独立資産です（SHA-256 `ea8e25875fab5f0553fe5f62940ec87663d7be0a113422fdba6fe5db2247ee4a`）。同じ検証ツリーに収録してください。
- 表示用 DB は毎回 `Scheduler.synthetic` が生成・破棄。独自に組み立てた一時 fixture、既存 Scheduler、SQLite、Supervisor、FakeCredentials から投影します。作業ディレクトリ、DB、プロファイル、認証情報を外部から与えるオプションはありません。
- `display.test.mjs` は COMMIT 前に別ハンドルで読み、読取中にも別トランザクションで書き、誤った予約、混在 snapshot、旧 Attempt の誤帰属を検出します。同じ repo の別 Issue で起動許可と予約解放を区別し、別 repo に届く遅延 quota / billing 制限と独立 Pool の進行も実判定と比較します。
- `server.test.mjs` は一時 loopback の認証済み UI 相当の受信専用契約を使用します。URL のフラグメントや Cookie はテストログ、画面、永続ファイルに含めません。
- `stream.test.mjs` と `transport.test.mjs` は低速受信、停止、再接続、欠番、更新時刻、古い GET・SSE の遅延応答、認証失効を分けて再現します。
- `telemetry.test.mjs` と `worker-thread.test.mjs` は合成 JS worker を使用。前者は読取と永続化の両方を個別に保留します。後者は独立した Node worker thread の TelemetryPump と親側の本物の Scheduler 書込の間で 10,000 tick の合流、COMMIT 失敗、再送を検査します。旧 v1 Worker の修正・実機運用経路の検証・本番接続を意味しません。
- `desktop-mobile.mjs` のみ、配布されたシナリオで実際の利用画面を確認します。実観測の commit 後に SSE で revision が更新されることを確認し、7 画面、5 サイズ、ライト・ダーク、自動切替、キーボード操作、詳細のフォーカス、認証失効を観察します。画面幅の変更は物理端末試験や支援機器での検証の代替ではありません。

## 再実行

製品と検証資産を組み合わせたチェックアウトのルートで、依存関係を準備してから実行します。

```sh
node --test --test-timeout=30000 --test-reporter=tap test/integration/runtime-independent/*.test.mjs
npm run build:runtime
RUNTIME_EVIDENCE="$PWD/runtime-screen-evidence" node test/integration/runtime-independent/desktop-mobile.mjs
```

既存のローカル Chromium を明示する場合は `RUNTIME_CHROMIUM` を指定してください。ブラウザの出力先指定は省略できます。データ源は `127.0.0.1` のみです。承認されていない実運用プレビュー、バックエンド、実在するアカウントへ接続しないでください。
