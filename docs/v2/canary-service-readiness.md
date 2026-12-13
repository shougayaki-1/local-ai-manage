# 実サービス接続に残る境界と、合成の事前診断

基準は、GUIを正式統合した develop/v2 `b4591a39924907be77c04fc7a40dddbbf99a1ddb`。実端末・認証・プロセスの現在値は調査しておらず、読み取りはリポジトリと一次仕様まで。公開試験や実AI推論を行っていない。

| 境界 | 現在までに使える契約 | 実サービスに足りないもの |
|---|---|---|
| Codex CLI/App Server | `CodexAdapter` と `CodexHost` のobserve/preflight/execute、データ駆動の経路・プロセス設定、App Server/execの独立再現 | 本人が許可したバージョン・実アカウント識別・世代とモデルや推論強度の照合。CLIのログイン方式を知るだけではIDや利用枠にならない。現実の認証は許可なし |
| Workerと子孫 | GateとSupervisorの分担、永続化後の起動・独立終了、macOS実プロセスの合成Worker | 実Workerの隔離ディレクトリ、起動経路、子孫の観測不能／PID再利用、launchdの再入口の調査。隔離不明・双方Pauseで保留。既存Workerやlaunchdを変更しない |
| Session/Checkpoint | `SessionRecovery`、Domain/Storeのexact owner・attempt・Session・checkpoint、同一世代のnative resumeとhandoffを分ける | 実際のセッション・証跡ファイルの所在と読み取り同意、保存とバックアップ。raw transcriptや認証を移行しない。別Accountや世代では再開不可 |
| GitHub IssueとDraft | `publication/ports.ts`・outbox、安定publish key、外部を読み直して結果喪失を照合。Canaryはfake repo/Issue | GitHubのrepo識別と最小スコープ、取得の完全性、不完全ページ・Issue取得API中のPR行・権限失効、実リモートHEADとDraft receiptの本物の観測。実公開の許可は別 |
| 外部副作用 | observerの独立した確認、GitHub応答喪失、永続証拠とGate receipt | 直接の応答だけで「完了」としない。操作IDと現在のremote対象の応答を本人が許可した読み取りで突合。unknownは自動再送しない。実副作用は接続していない |
| DB初期化/移行 | #36ではDomain・Gate・Quota・Journalを統合WAL（application_id 36001）に収め、同じtransactionで予約・資源を照合。別フォルダーへの復元演習は `scheduler/restore.ts` | standalone DBやGUI fixtureを実運用に転用しない。実stateの読み取り対象、整合バックアップ、外部保存の最新PositionとSHAの照合、実import、停止とロールバックは本人の保守枠で別承認。SQLite本体の単純コピーはしない |
| 排他的な起動 | `execution-ownership/gate.ts` のrepo identity・Run・owner epochと許可済み操作者。独立終了・遅延報告の照合 | v1の実際の入口・手動起動・復帰・同一repoへの別経路を遮断できること。共通台帳のlive設定は今回未変更 |
| #41旧Worker producer | v2のコミット済みsnapshot/SSE・非同期時刻・低速購読の境界はGUIとともに統合 | 旧CareRecord collectorはfsync前に待ち枠を空けるため、進行中1と待ち1の繰り返しを止める公開順序が未検証。旧heartbeatは固定tickを順に積む。v1の非同期snapshotは読み取り開始前の時刻を使う。v2受入との混同を避け、旧経路は今回修正していない |

## 診断コードの役割

`src/v2/service-prep/readiness.ts` の `exerciseReadiness` は**合成の観測ポートを束ねて不足理由を報告するだけ**。実GitHubやプロセスには接続しない。対象Exercise・repo・Worktree・owner epoch・Accountと世代・モデル/推論強度・入力の保存世代を合わせ、非同期観測の後で期限を検査する。未知、古い、異なるrepo/世代、ログイン状態のみ、孤児、圧力不明、未照合の外部結果、古いバックアップがあればブロック。アダプターの例外・パス・資格はUI向け結果に含めない。

結果が「合成の診断合格」でも、実行／切替を許可しない値を返す。既存のScheduler/Gate/承認・運用境界を迂回する入口は作らない。複数DBや観測の同時原子性は仮定しない。これは [Mac移行・戻し方](./canary-mac-handoff.md) の事前判定に対応し、実装済みの各接続契約を置き換えない。

公式資料：[Codex認証](https://learn.chatgpt.com/docs/auth)、[Codex App Server](https://learn.chatgpt.com/docs/app-server)、[CLIリファレンス](https://learn.chatgpt.com/docs/developer-commands?surface=cli)、[GitHubのIssue取得](https://docs.github.com/en/rest/issues/issues#list-repository-issues)、[Draft PRの作成](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request)、[SQLiteバックアップ](https://www.sqlite.org/backup.html)。仕様は接続許可の代わりではない。
