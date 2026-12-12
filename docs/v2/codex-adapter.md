# Codex Adapter（#28）

[CodexAdapter](../../src/v2/codex/adapter.ts) は [AgentAdapter](../../src/v2/ports.ts) を実装する。対象は codex-cli 0.172.0、Adapter 版は `codex-v2.1`。v1 Worker と運用設定には接続していない。

## 対応表

| 機能 | App Server stdio | 明示選択の exec JSONL |
| --- | --- | --- |
| 接続 | `initialize` → `initialized`。userAgent の版と codexHome を照合。改行区切り、jsonrpc フィールドなし | 同一の隔離環境で App Server の事前確認を行い、別の専用 pipe に `exec --json --output-schema` |
| 主体 | `account/read` の ChatGPT 認証と experimental `accountSession/list` の唯一の active login、userId、selectedWorkspaceAccountId | Supervisor が同じ主体、課金先、世代の固定を保証できる場合のみ |
| モデル・強度 | `model/list` を最後まで取得。`models(route)` がモデル別の対応強度を返す。thread の config と `turn/start` の model / effort を指定 | 同じ一覧で確認し `-c` で固定。exec 単独からの実効値確認は不可 |
| Fresh / Handoff | `thread/start` と `turn/start`。Handoff は sealed Checkpoint と一致した remainingWork と prompt のみ | 新規の `exec`。入力は標準入力 |
| Native Resume | `thread/read` で元の cwd、provider、状態と ID を照合し、`thread/resume` で同じ ID を再確認 | `exec … resume <UUID> -`。最初の thread.started を照合。--last は使用しない |
| 進捗 | turn/started、item/started、item/agentMessage/delta、item/completed、error、turn/completed | thread.started、turn.started、item.started / updated / completed、error、turn.completed / failed |
| Steer / Cancel | `currentTurn(owner)` で ID を取得。`turn/steer` の expectedTurnId と返却 ID、`turn/interrupt` の対象と ACK を確認 | 非対応 |
| 利用枠 | `account/rateLimits/read` の accountId、limitId、primary / secondary、分数を事前登録と照合 | 同じ App Server 観測。stderr や本文で補完しない |

### 確認範囲

[公式 App Server 仕様](https://developers.openai.com/codex/app-server/) と [非対話実行](https://developers.openai.com/codex/noninteractive/)、調査コミット 8bbf0df、v1 の engine/care-record/lib/codex-runner.mjs を参照。インストール済み CLI の `--version`、`exec resume --help`、`app-server generate-ts --out <dir>` と同コマンドの `--experimental` 生成型に合わせた。実ログイン、モデル推論、Keychain 分離、課金先の実測は未実施。認証の実験 API が使えない場合や複数ログインの場合は実行不可。ログイン変更、資格情報の読み書き、クレジット消費 API は実装しない。

discovery は版、バイナリ、経路、アカウントと認証世代、モデル、強度、期限が一致した同一 transport の実測 Capability を要求する。schema や handshake だけで supported にしない。実測証跡は信頼済み登録側が供給する。今回の fixture は実運用の証跡として登録できない。未確認の版やアクセス不能なら unknown。モデル一覧から外れた指定は unsupported。明示の強度と included_only が必要。

## Supervisor と Domain の境界

1. 観測には CodexHost と Profile を渡す。実行にはさらに保存した launching Execution、継続元の保存値、照合済み絶対 cwd、候補用の新規 Checkpoint UUID、transport を渡す。1インスタンス1回の start。起動許可、並列排他、Pause、消費上限、再起動後の再実行防止は Supervisor と Domain で確認する。
2. CodexHost.connect はプロセスを所有する Supervisor の境界。実測した Invocation と専用のバイナリ stdout / stdin を返す。要求のコピーを証明として扱わない。Supervisor はバイナリ、owner、RunSpec、Worktree の実体、設定と資格情報の隔離、追加支出禁止を保証する。CODEX_HOME は管理ルート配下の `<profile UUID>/<generation>`。親の認証変数、共有 Keychain、外部 SQLite 保存先、プロジェクト設定の上書き、symlink による逸脱を許さない。exec 用 schema は指定内容を Worktree 外に用意する。プロセスごとの stderr 処理、期限、切断、回収も Supervisor の責務。
3. Adapter は送信元と応答 ID を照合し、保存された claim と Session 全体を比較する。native ID は thread.id。サービス内の thread.sessionId と Domain の Session UUID は別。新規 UUID はローカルで生成する。実効モデル、強度、cwd、承認設定、sandbox が一致しない場合は停止する。exec は返却後まで thread ID を確認できないため、実行前の同一性を固定できない環境では許可しない。
4. AgentRun.events は需要に応じて読み、completion は独立して待てる。本文、ツール出力、認証情報をイベントに入れない。delta は item ごとに先頭の参照だけを残す。v1 の結果から status と safe_to_open_pr の判定を継承した最小 JSON schema を使う。completed と true の組に明示的な turn 完了が揃った場合だけ候補を返す。検証、seal、公開の権限は付与しない。Cancel ACK、EOF、タイムアウトは終了証明にならない。
5. ワイヤーに共通の連番や再送 API はない。Adapter が Attempt 内で 1 から採番し、欠番は同じ run の `replay(firstMissingSequence)` で先頭を含めて再取得する。完了は同じ Promise を再利用する。保持上限は8192更新、1行は4194304文字、RPC 待ちは15秒。上限超過、不正 JSON、別 thread / turn、矛盾する item、通信断では成功を補わない。起動応答が失われた場合は start の拒否を照合待ちとして扱う。プロセス喪失後の再読取と永続化は #25 / #32 / Recovery に委ねる。自動再送、fresh への変更、別 Account 選択は行わない。

## 診断と利用枠

認証、課金上限、context、通信、ポリシー拒否を構造化コードから分類する。usageLimitExceeded は対象 Pool が一つに確定する場合だけ quota_limited。rateLimitExceeded、未識別の Copyright、混在診断、exec の自由文は unknown_agent_error。安全判定と不明診断から振替を行わない。

QuotaObservation は Pool 単位で、連番は Host が供給する。観測の有効期間は30秒。使用率100%で利用可能との矛盾がない場合に limited とし、未来の resetsAt のみ秒からミリ秒へ変換する。不明なら null。available は ordinaryUsageAllowed の明示的な true と該当 window の整合を要求する。残量を推定せず、reset 時刻の到来を回復の証明に使わない。

## 合成試験

`node --test test/v2-codex.test.ts` でインメモリの双方向 stdio と [固定 JSONL](../../test/fixtures/codex-exec.jsonl) を使用する。実アカウントの記録は含まない。通常実行、継続、所有者・認証・実効設定の変更、エラー、切断、欠番と重複を [共通 Reducer](../../src/v2/lifecycle.ts) の受理条件に照らして検証する。
