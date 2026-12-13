# v1 テストの基準結果

2026-12-12 JST。対象は `develop/v2` の `7dd57922bf6b5a5808d075e782e105cf22d81748`、macOS 27.2.1、Node v24.12.0、npm 11.6.2。実行は `git archive` から展開した一時 checkout。専用 Worktree は Markdown 差分の検証に使用した。

## インストールの事前確認

`package.json` にルートの install lifecycle はない。lockfile の取得元は npm registry。install script のフラグが立つ依存は macOS 向け optional dependency の `fsevents@2.3.3` だけだった。全 lifecycle を無効化して `npm ci --ignore-scripts --no-audit --no-fund` を実行し、129 packages をインストールした。個人 npm 設定を読まないよう、一時 HOME/cache と空の npmrc を指定した。最初の2回は Node/npm の PATH と npmrc の同一パス指定で、依存取得前に止まった。修正後は終了コード0。npm は ESLint 9.39.4 に非推奨の警告を出した。

## コマンド別の結果

| コマンド | 結果 |
| --- | --- |
| `npm ci --ignore-scripts --no-audit --no-fund` | 成功。lifecycle 有効版は実行していない |
| `npm run typecheck` | 成功 |
| `npm run lint` | 成功。警告0の設定 |
| `npm test` | 成功。アプリ 159/159、Worker 163/163、失敗・skip とも0 |
| `npm run build` | 成功。TS server と Vite ビルド |
| `git diff --check` / `git diff --cached --check` | 成功。レビュー対象の文書差分を検査 |

## 隔離と再実行

実行時は最小の環境変数と一時 HOME/TMPDIR、個人 Git/npm 設定を読み込まない設定を使い、実 AI/GitHub/コンテナ CLI を防止する PATH にした。Git 操作はテストの合成 repo、GitHub と Codex は基本的に fixture の偽実装。ローカル HTTP/Unix socket は合成サーバー。実 Worker、既存 state、業務データ、認証情報は入力していない。

通常のツールサンドボックスではアプリ 144/159 成功、15 件失敗。loopback・Unix socket の `listen EPERM`、`ps` に依存する bridge、入れ子の producer テストの telemetry が失敗した。`npm test` の `&&` によりこの回の Worker suite は未実行。macOS の別 sandbox では実ユーザー HOME と外向き通信を拒否し、ローカル通信を許可した。初回は Node/npm を HOME 外に複製して再実行し、アプリ 158/159、Worker を単独で実行して 162/163。残った失敗は setuid 版 `ps` が停止される bridge テストと、遮断対象にした `codex exec --help` を参照する publish-recovery テスト。後者は一時複製で終了コード127を確認した。

最終再試行では `ps -o pgid= -p PID` に対して実 OS の `getpgid` を返す補助バイナリを一時 PATH に置いた。Codex 0.172.0 は空の HOME で取得した2種類の help 出力だけを fixture に返し、それ以外の Codex コマンドは引き続き拒否。リポジトリのテストや実装コードは編集していない。

この基準は v1 の回帰証跡。live launchd/Tailscale/アカウント、実 provider 推論、CareRecord の実 Docker/Supabase/E2E、本番 GitHub への Worker 公開は対象外。新規 adapter、WAL 移行と restart/orphan fault injection は #17〜#21 の受入条件を参照。実機の状態点検は [監査](legacy-audit.md) に記録。
