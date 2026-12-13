# v1 既存資産の監査

基準は `develop/v2` の `7dd57922bf6b5a5808d075e782e105cf22d81748`。v1 の基準 `09ade2c` との差分は既存 `docs/v2/design.md`。README、運用・承認・復旧・並列実行文書、source/fixture、移植 bundle、Issue と PR 履歴を照合した。対応するテスト群と v2 への変更時に再確認するリスクを下表に示す。実行結果は [テスト](test-baseline.md) を参照。

## モジュールの分類

| 資産 | 分類 | 責務・依存・状態 | 変更リスクと必要な回帰 |
| --- | --- | --- | --- |
| `src/controller.ts`, `lifecycle.ts` | リファクタリングして再利用 | Registry topology、global/repo control revision、request receipts、owner lock、単一 write lane と drain | Pause/Disable と dispatch の順序、競合 revision、再送、再読込、drain 中に予約を捨てない。controller/scheduler/recovery tests |
| `src/scheduler.ts` | v2で置換 | Queue/Controller/Adapter と連動し `scheduler.json` v2 に予約・cursor・cooldown、全体共有 quota を保存 | scan/round-robin、fresh queue、repo 1 件、parked 承認、残留予約、旧 schema を維持。異なる pool で並進、同一 pool で排他を追加。scheduler tests |
| `src/worker-adapter.ts`, `engine/care-record/bridge.mjs`, `dispatch-contract.mjs` | リファクタリングして再利用 | 承認、recovery/handoff、admission/dispatch lock、子 IPC、`dispatch.<repositoryId>.json` の照合 | timeout/exit/偽 IPC で完了扱いにしない。旧 lock、予約との照合、fork 後に Pause、子孫と孤児の再照合。adapter/scheduler/profiles tests |
| `src/github-queue.ts`, `engine/care-record/lib/queue.mjs`, `lib/github.mjs` | リファクタリングして再利用 | ready label・priority・依存・関連 PR と pagination。observer と Worker に重複した eligibility 実装 | 観測と開始直前の二重確認を保ち、仕様は共有。truncated timeline、timeout、依存不明、PR 重複、Issue 本文を使ったコマンド注入を試験。queue/continuous-worker tests |
| `src/github-review.ts` | リファクタリングして再利用 | `github-reviews.json` に comment ID、actor、grant の元となる reaction・request・binding。仕様再評価は別経路 | stable actor ID、偽 marker、反応順序、stale、置換、保存と GitHub 更新応答喪失、不明時停止。github-review tests |
| `src/approvals.ts`, `approval-policy.ts`, `lib/human-approval.mjs` | リファクタリングして再利用 | Grant、receipt、差分/Issue digest、カテゴリ別 scope と対象 repo の lock | 検証と公開の前に再計算、E2E scope、混在カテゴリ、TOCTOU、失効。CareRecord enum・自動検証方針は plugin へ。approvals/human-approval tests |
| `src/canonical-spec.ts`, `lib/canonical-spec.mjs` | そのまま再利用 | 信頼済み登録パス、固定 Git tree/blob、UTF-8/サイズ/digest 検証 | 不変 snapshot、symlink/不正 blob、仕様更新と grant の分離。canonical-spec/github-review tests |
| `src/profiles.ts`, `src/registry.ts`, `registry.example.json`, `src/handoff.ts` | リファクタリングして再利用 | 2 つの reviewed profile、固定 model/effort、origin/path/Git common dir、全登録 repo の移管証明 | 同じ clone/path 重複、無許可 schema/command、profile・origin・policy 変更で旧移管の無効化。core/profiles/readiness tests |
| `engine/care-record/profiles.mjs`, `profile.mjs`, `lib/preflight.mjs` | 汎用基盤から分離 | Repo 固有の identity、script、Issue 前処理と禁止事項 | 固定 policy の維持と別 repo への誤適用防止。profile/continuous-worker tests |
| `engine/care-record/lib/codex-runner.mjs` | リファクタリングして再利用 | JSONL、result schema、`current.session`、model/effort、stderr/structured errors、reset parser | 既存 session を誤消去しない、resume 非対応や不一致、部分イベント、redaction、週次・短期と quota 以外の誤分類。continuous-worker/telemetry tests |
| `engine/care-record/lib/worktree.mjs`, `lib/process.mjs` | リファクタリングして再利用 | live clone と saved branch/base/Worktree の照合、purpose 別 env、timeout/process group | stale base、dirty/replacement、同じ Git common dir、symlink、子孫・kill、HOME/credential 漏えい。worktree-verification、adapter、continuous-worker tests |
| `engine/care-record/continuous-worker.mjs`, `lib/failure.mjs`, `lib/verification.mjs` | リファクタリングして再利用 | prepare/implement/publish、current/parked、native resume、有限 repair、親の検証、GitHub 更新 | quota・停止・運用障害・仕様・コード修復を分ける。reuse saved session、上限到達時の publish 禁止、stage 復旧。continuous-worker/worktree-verification tests |
| `engine/care-record/lib/state.mjs`, `src/snapshot.ts`, `types.ts` | v2で置換 | v1 worker `state.json` と lock、current/humanWaiting、mtime/stale、状態 projection。観測器は private JSON の保護付き読取 | JSON を import 時に互換読取、unknown は idle 扱い禁止。異常終了・旧版・一時ファイル・state churn・権限・表示 redaction。core/connection/telemetry tests |
| `src/recovery.ts`, `recovery-guard.ts`, `preflight.ts`, `readiness.ts` | リファクタリングして再利用 | source を retire、attestation と recovery journal/receipt で再開。lock/全 lane/fingerprint・旧 quota を保全 | 途中失敗からの resume、予約・lock 残存、再生、証跡の差替え、無許可の所有権移管、読み取り専用 readiness。recovery/readiness/connection tests |
| `src/server.ts`, `dashboard-auth.ts`, `dashboard-socket.ts` | リファクタリングして再利用 | listener の host/origin、CSRF、一回用 login、署名 session、owner-only IPC、loopback/Tailscale | 認証なし、nonce 再利用、cross-origin、Host と listener のすり替え、Cookie/IPC 漏えい、失効、スマホ経路。core/dashboard-auth/dashboard-socket tests |
| `src/cli.ts`, launcher `*.command` と LaunchAgents | リファクタリングして再利用 | daemon/observer 起動、private state 指定、Tailscale 自動検出、IPC bootstrap。plist はホスト資産 | v1/v2 の同時起動、異常終了による launchd 再起動、plist/環境漏えい。lifecycle と OS 上の disposable restart test を追加 |
| `src/status-actions.ts`, `remote-status.ts`, `human-notifier.ts`, `supervisor-heartbeat.ts`, telemetry と `engine/*.mjs`, workflows | リファクタリングして再利用 | sanitized projection と別 lane、Actions sole writer、独立 stale 監視、marker dedupe。同一コメントへの順序付き更新 | stale/unknown/future/重複・外部編集、GitHub への秘密流出、停止と heartbeat の混同。status-actions/attention/publisher/telemetry/supervisor-heartbeat tests |
| `src/status-publisher.ts` の直接 writer | 廃止候補 | 固定 status コメントへの旧直接 PATCH 経路。現運用の Actions と同時利用すると writer が重なる | import/互換期間の read-only 診断を残す。固定対象の誤書込・二重 writer の回帰。publisher tests |
| `engine/care-record/lib/approved-e2e.mjs`, `lib/publication.mjs`, `e2e/` | 汎用基盤から分離 | disposable Supabase/Playwright、固定 migration/schema/spec、CareRecord の Vercel branch deploy 抑止 | 本番・既存 DB への接続防止、dry-run/fixture、branch 限定変更、必須 E2E 未達では PR を作らない。automatic-local/publication/worktree-verification tests |
| `src/producer-plan.ts`, `integrations/`, engine provenance/source manifest | 廃止候補 | 旧 CareRecord producer の hash 固定移植 bundle。運用由来の監査証跡 | 移行完了まで資料と fixture を保全、同一 source 検証。producer tests |
| `web/`, `vite.config.ts`, static UI | v2で置換 | v1 status/control 表示と静的配信。置換は #16/#20 | fixture と live stream の分離、既存 auth/API 契約、accessibility、Ja-JP、desktop/mobile。今回の編集範囲外 |

参照履歴。 [#3 profile](https://github.com/shougayaki-1/local-ai-manage/pull/3) · [#6 承認](https://github.com/shougayaki-1/local-ai-manage/pull/6) · [#4 通知](https://github.com/shougayaki-1/local-ai-manage/pull/4) · [#9 運用検証](https://github.com/shougayaki-1/local-ai-manage/pull/9) · [#10 GitHub レビュー](https://github.com/shougayaki-1/local-ai-manage/pull/10) · [#11 復旧と並列実行](https://github.com/shougayaki-1/local-ai-manage/pull/11) · [#12 quota 中の保留レビュー](https://github.com/shougayaki-1/local-ai-manage/pull/12) · [#13 ローカルDB検証状態](https://github.com/shougayaki-1/local-ai-manage/pull/13)

現行の依存は `cli → registry/controller/observer → scheduler → worker-adapter → bridge → continuous-worker`。承認と canonical spec は TS 側が CareRecord engine の MJS を参照する。GitHub review/status は別経路。v2 では共通の承認・検証契約を domain 側に移し、project policy と adapter が実装を提供する。v1 の個別ファイル atomic rename・UI の heartbeat は、複数ファイルの原子性やプロセス終了の証明を与えない。

## ローカル環境の照合（2026-12-12 JST）

| 項目 | 読み取り結果 |
| --- | --- |
| 開発クローン | `main` は `09ade2c`、当初 clean。監査 Worktree 以外に prune 対象の過去登録が3件。実運用の管理クローンと区別 |
| registry の専用クローン | 連携先は変更あり、Worktree 登録複数。Local AI Manage は clean、Worktree 登録3件。clone・Worktree の個別パスや未公開 commit は収録しない |
| LaunchAgent | controller/status の両登録を確認。照会時はいずれも `spawn scheduled` で PID 欄なし。plist は所有者限定・Node を明示、controller は `--tailscale auto`。旧 standalone は登録を観測せず |
| Controller / Worker | `docs/live-operation.md` の rotation 先に保存状態あり。保存 prefs は全体 Resumed・両 repo Enabled/Resumed。保存予約は idle・active 0、heartbeat の mtime は 2026-10-26。Worker lock は両方で観測せず。別途 OS で Codex プロセスを観測したが、保存状態との対応や孤児の有無は未確認 |
| Issue と Session | 連携先の保存 current は1件、`needs-human`、stage `publish`。native session 参照あり、保留5件にも参照あり。管理側は保存上 idle・current なし。session の再開可否、外部 Issue の現況、個別 Worktree の実行時整合は未確認 |
| 利用枠 | controller の既知期限は 2026-10-06 00:35 JST で経過済み。worker の `nextRetryAt` は空。現行契約の利用枠・解除は未確認。保存状態だけでは dispatch の可否を判断できない |
| 認証 | GitHub から対象 branch と履歴を取得できた。live Worker の資格情報や AI アカウントの認証状態は未確認。認証ファイル、鍵・トークン、session ID は収集していない |
| 開発環境・AI CLI | macOS 27.2.1、Node v24.12.0、npm 11.6.2、Git 2.52.0。Codex CLI 0.172.0、Claude Code 2.1.228、Ollama を PATH で確認。OpenCode、`agy`、`gemini` は PATH で未検出。Antigravity/Ollama/Tailscale の App を確認 |
| Ollama・Tailscale | Ollama の loopback API が応答し、ローカルモデル4件、remote/cloud モデル0件。Tailscale の backend 状態は `Stopped`。tailnet policy と実リスナーは未確認 |

`live-operation.md` は過去の移管・運転記録であり、最新の heartbeat やサービス状態はそこから引き継がない。調査時に本番サービスや Agent を起動せず、lock・設定・認証・状態を変更していない。
