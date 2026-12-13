# Local AI Manage v2 第2段階: 合成統合受入

基準は `2abc74f0bc82b15a733cbbb6553fc6ffd1d576de`。
この tree は Draft PR の受入対象を一時結合した検証用で、main・develop/v2 への正式統合ではありません。

リポジトリルートで、Node.js 24.12+ と Git を使用します。既存全回帰の正本は macOS です。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run lint
npm run build
git diff --check
node --test --test-concurrency=1 test/integration/supervisor-adapter.test.mjs \
  test/integration/supervisor-sqlite.test.mjs test/integration/stage2-dispatch.test.mjs
node --test --test-concurrency=1 test/integration/stage2-acceptance/*.mjs test/integration/recovery-independent.test.mjs
```

Stage 2 dispatch は Project と Account の合成ポート、Quota SQLite、既存 SQLiteExecutionStore / OwnershipLedger /
SQLiteSupervisorJournal / WorkerSupervisor を接続します。残り1枠の共有競合、独立 Pool、予約中の認証/差分変更、
共通観測の不一致、Domain の保存失敗・応答喪失・DB再オープン、起動および終了証跡の照合を検証します。
Quota の同時競合は独立試験でも別 SQLite 接続の worker_threads で検証します。

実行時は fake credential / fake publisher / synthetic Worker のみです。GitHubの検証ワークフローは
使い捨て checkout と切り離した HOME、起動を拒否する Codex スタブを使用します。製品ブランチへの変更、
本番 DB/Worker/launchd、認証、実推論、追加課金、codex:ready、マージは不要です。
Linux は同一環境の基準 tree と既知の失敗54件・macOS限定スキップ24件を名前で突き合わせます。

統合順（GitHub Draftの完全SHA）: 5587f162789a8bf2c5b2badb7ed34e621127fd2a 3f65271a80e8d2ca8a3bb456db5bc4456d823fc6 d44e4e286c0100f324a6486cc714b0b3d42e48cc 1edeecd6ef9ece30b27d9497eb7a2d3ccacbdf8e 45ba32b82a39cc2ed002aaa3280bab519b5437b0
製品のみの統合 tree: d8a4e2bff850fd3c9f2023b1ae502cf3f8d85766
