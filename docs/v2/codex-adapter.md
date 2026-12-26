# Codex Adapter（#28）

[CodexAdapter](../../src/v2/codex/adapter.ts) は [AgentAdapter](../../src/v2/ports.ts) を実装する。対象は codex-cli 0.172.0、Adapter 版は `codex-v2.4`。v1 Worker と運用設定には接続していない。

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

起動と途中指示では、Host が提供する同期的な許可確認の後に期限を照合する。許可失効後も所有者と有効な取消能力を確認できる場合は停止を要求できる。中断要求後は応答を待つ間も同じターンへの中断再送と新しい途中指示を拒否する。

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

## 0.172.0 初回監査（v2.2）

基準は PR #47 の fd052d8。通常版と experimental 版の生成型で ServerNotification、Turn、ThreadItem、MessagePhase、SandboxPolicy、ThreadStartResponse、ThreadResumeResponse、ThreadSettings を照合した。空の一時 HOME で実 CLI の initialize と thread/start までを確認した。ローカル環境の ID は local、指定した runtimeWorkspaceRoots は cwd 1件、writableRoots は空、両方の一時領域の除外は true だった。turn/start は合成専用。CLI 更新時は両生成型、非対話 JSONL、設定と通知の差分を再評価し、新しい Adapter 版で実測する。旧版の Capability は流用しない。

| 境界 | 採用条件と理由 | 回帰試験の観点 |
| --- | --- | --- |
| stdio / RPC | UTF-8 の改行フレームと内側の結果 JSON の双方で、エスケープを復号した同名キーを拒否。RPC は保留中の ID と応答を対応付け、同一応答の再送のみ許す。切断は一度だけ解決する Promise に保存する。後から購読しても EOF、stdin エラー、タイムアウトを取りこぼさない。 | 応答前後の通知、一括受信、同一応答、誤 ID、壊れたフレーム、マイクロタスク境界での切断、起動と操作のタイムアウト |
| Thread | 通信元を専用 pipe に限定。保存した ID、cwd、provider、永続性、判明したモデルと強度、ローカル環境を照合。実行直前に主体を再確認する。 | 別 Session、作成者、Worktree、認証世代、課金先、実効モデル、無効な操作 ACK |
| 権限 | start / resume と settings 更新を同じ関数で検査。plan は readOnly、実装と repair は workspaceWrite。ネットワーク禁止、後者では TMPDIR と /tmp を両方除外する。追加 root、環境別 root、runtimeWorkspaceRoots の各要素は照合済み cwd だけ。独自の権限プロファイルは許可しない。 | 起動前と実行中の別 root、必須値欠落、一時領域、ネットワーク、別環境、plan の正負対照 |
| 通知 | turn は threadId と turn.id、item と error は threadId と turnId、delta はさらに itemId を照合。goal、hook などの補助通知や未知の通知からは証跡を作らない。認証変更、reroute、環境切断、Guardian、解釈できない turn/moderationMetadata では停止。workspaceRoutingReady は同じ ChatGPT 主体の経路準備に限定。 | nullable turnId、別 turn、変更通知、再試行付き Safety と quota の混在 |
| Item | 最後の文字列で上書きすると停止報告を失う。ID ごとの開始・完了のダイジェスト、回答順、最終回答の ID・phase・本文・moderation と停止の有無を保持。full は時刻を除き全件を照合し、summary でも提示された回答の矛盾を拒否。notLoaded は空配列を要求する。 | 同一再送、ID 衝突、欠落・余分な回答、本文・phase・moderation の変更 |
| App Server 完了 | 一意の final_answer と turn/completed が必要。commentary、partial_answer、null phase、delta は単独で完了できない。moderation は null または moderated=false かつ display=null に限定。非同期配信や質問付き回答、構造化された停止報告から成功に戻さない。 | 変形した最終回答を exit_confirmed と sealed Checkpoint 付きで Reducer に投入 |
| exec 完了 | 同じ Item・結果判定を使う。phase のない agent_message は末尾の構造化回答だけを採用する。turn.completed の後に正常な EOF を要求し、後続フレームを拒否する。phase や moderation の欠落時に元の状態を JSONL から復元することはできない。これらの保証が必要な経路は App Server を使う。 | 同一 ID の異なる完了、更新中の停止、明示的な partial、重複キー、終端後の追記 |

### 独立試験の再現

原本と既存ログを変更せず、コピーで修正前の両ログと同一の結果を確認した。修正後はコピーの Adapter 版と合成の正常応答に生成型の必須項目を補った。旧 fixture のままでは権限確認で停止し、回答処理まで到達しない。攻撃入力とイベント順序は維持した。再実行可能な試験は test/v2-codex.test.ts にある。

| 入力 | fd052d8 | 修正後 |
| --- | --- | --- |
| partial のみ、不正 phase、moderation block、停止後の成功・部分回答、重複 status、full 矛盾、exec 同一 ID 衝突 | 全て verifying、予約解放 | 全て reconcile_required、予約維持 |
| 正常回答、応答の前後に通知、同一 RPC 応答の再送 | verifying | verifying |
| goal 更新で turnId が null | reconcile_required | verifying |
| 起動応答と切断の間隔を 3 通りに変更 | 2 番目で両読者が 16 秒後も未終端 | 応答喪失または completion=null と events 終端。再起動なし |
| 別 writableRoot | verifying | turn/start 前に拒否 |

## v2.3 の終了判定（#28）

[独立受入レビュー](https://github.com/shougayaki-1/local-ai-manage/pull/47#issuecomment-7654352866) の対象は e5869e2。v2.2 は回答にだけ完了を要求し、操作の完了通知名を信用していた。さらに通知処理の途中で Promise を確定し、保留中や同じ受信列の後続フレームを検査しても先の判定を取り消せなかった。実行の意味が変わるため、旧版の実測 Capability を拒否する。

### Item の不変条件

[App Server](https://developers.openai.com/codex/app-server/) の 0.172.0 通常版・experimental 版生成型と、[非対話実行](https://developers.openai.com/codex/noninteractive/) の [JSONL Item 定義](https://github.com/openai/codex/blob/main/sdk/typescript/src/items.ts) を参照した。

- ID ごとに型と開始・更新・完了を記録する。完了だけで届く Item もある。開始・更新・delta だけが届いた ID は未解決であり、成功・失敗・中断のどれも確定できない。同一の開始・完了の再送は冪等。新規操作や異なる完了は最終回答後に受け付けない。exec の既存 todo_list の終了だけは回答後にも発生する。
- commandExecution と fileChange の終端は completed / failed / declined、MCP・dynamic は completed / failed、collab は interrupted も許す。imageGeneration の自由文字列は completed / failed に限定。exec の command_execution、file_change、mcp_tool_call は completed / failed、collab_tool_call は interrupted も許す。状態のない型は対応する完了を要求する。未知の型・状態では保留する。失敗した操作が終端済みなら、その後の修復を許す。
- command 出力・端末操作、fileChange の出力・patchUpdated、MCP の進捗、各種 delta も同じ thread / turn / item に束縛する。更新を完了の代わりにしない。提示された最新 patch と完了時の変更を比較する。
- full は全 ID と時刻を除く完了内容、回答順を照合する。summary は部分集合を許し、状態を必須とする操作ではその一致を要求し、ツール名・成否・cwd を含む提示済みの各フィールドを時刻を除いてダイジェストで比較する。notLoaded は空を要求する。どの view も未受信の完了を補完しない。

### 受信と確定

1. Turn は終了報告を暫定保存し、Item の履歴を閉じる。同一の終了再送は App Server で許す。相反する終了、新規操作、後続の停止報告は成功にできない。診断は引き続き収集する。
2. App Server は単一 Turn 専用。turn/start 応答を照合し、応答前の保留通知を全て検査する。公式 stdio 例と同じく turn/completed 後に stdin を閉じ、stdout は読み続ける。保留 RPC がなく、入力書込みが完了し、出力が改行境界で正常 EOF に達した時点で初めて確定する。チャンクやマイクロタスクは境界に使わない。
3. exec は入力の完了と単一の turn.completed / turn.failed を含む有限の JSONL を正常 EOF まで要求する。終了報告後の追加フレームは拒否する。両経路で EOF 欠落時は報告後15秒で保留に倒す。期限は失敗を決めるだけであり、成功を確定しない。通信エラー、途中切断、不正な末尾でも completion=null とし、events を閉じる。
4. failed では確定までの全診断をまとめる。Safety、未識別 Copyright、通信失敗が quota と混在すれば unknown_agent_error。willRetry 付きの通信障害は、その後に新しい最終回答が届き、Turn が成功し、正常に読み切れた場合だけ回復を認める。最終回答後の通信診断は未回復とする。

### 再現結果と統合時の制約

独立試験の原本には書き込まず、コピーで e5869e2 の結果を再現した。修正後も旧 fixture を使った比較を行い、継続的な回帰試験を test/v2-codex.test.ts に収録した。旧正常 fixture は item_0 の開始だけで完了がなく不正だった。現行 fixture は同一 ID のコマンド終端を含む。

| 条件 | e5869e2 | v2.3 |
| --- | --- | --- |
| summary / notLoaded の未完了、full の非終端、summary の状態逆行、回答後の patch | verifying / released | reconcile_required / reconciling |
| exec の開始のみ・更新のみ・非終端完了 | verifying / released | reconcile_required / reconciling |
| 終了報告後の新規操作、相反する失敗、needs_human | verifying / released | reconcile_required / reconciling |
| quota の後に Safety、または再試行予定の 503 の後に quota | quota_wait | blocked。Safety が先でも同じ |
| 終了済みコマンドと同一再送、正しい最終回答 | verifying | verifying |

独立の exit_confirmed と対応する sealed Checkpoint を与えて比較する。さらに RPC 応答の前後、一括と37バイトずつの分割、EOF 欠落、壊れた末尾を試す。追加監査で見つかった「503 → 最終回答 → quota」と未完了操作を残す quota / interrupted にも回帰試験を設けた。

Supervisor は専用 stdin の終了を許し、出力を最後まで転送する。入力を閉じた時点で stdout を切り捨てたり、疑似 EOF を返したりしてはならない。プロセス停止の証明、未送信診断の不存在、子孫・外部副作用は stdio の EOF からは証明できない。終了報告前の無通信監視、プロセス回収、独立した照合は Host の責務である。通常の終了経路で出力の完全性を保証できない Host では実行を有効化しない。

## v2.4 の操作同一性

[再受入指摘](https://github.com/shougayaki-1/local-ai-manage/pull/47#issuecomment-7662790363) の対象は ef0d762。v2.3 は開始と完了を別々にハッシュ化し、同じ ID・型なら別の操作の終了で開始済みの Item を閉じることができた。完了と snapshot が一致していても、開始との一致は証明できない。

[型別契約](../../src/v2/codex/item-contract.ts) は CLI 0.172.0 の通常・experimental 生成型 ThreadItem（両方19型）、[exec の版別定義](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/exec/src/exec_events.rs) と [SDK の JSONL 定義](https://github.com/openai/codex/blob/main/sdk/typescript/src/items.ts) を参照した。生成型は各時点の形を示す。以下はそれを基に Adapter が要求する連続性であり、CLI が全属性の不変性を保証するという意味ではない。

### 読み方と照合規則

- 表の左は App Server、右は exec。両者に共通する ID と型に加え、無印は開始と完了の各 Item で必要な識別項目、? は提示されたときから照合する項目。入力検証の対象は識別・状態・回答に関わる項目である。生成型にある全表示項目の必須性を再検証するものではない。
- exec の item.updated と App Server の進捗通知は、識別項目を省略しても以前の値を消さない。更新だけが先に届いても最初の観測値に束縛する。状態を持つ Item 本体の開始・更新には inProgress / in_progress、完了には v2.3 の型別終端状態を要求する。進捗通知は状態を代替しない。開始なしの完了も許し、未完了のままの終了は許さない。
- 比較は入れ子のオブジェクトのキーをソートした JSON の SHA-256 で行い、配列順を保持する。受信者・ファイル対象の一覧だけは順不同で比較する。arguments の null、namespace・environmentId・prompt の明示的な null も値であり、省略と区別する。後から判明する項目の null は未観測で、既知の値を解除しない。再送は同じ段階で同じ内容の場合だけ許す。比較から外す時刻は Item 直下のライフサイクル時刻だけ。
- JSON のキー重複、非有限値、安全整数範囲外の整数、JavaScript の数値変換で十進値が変わる表記はフレーム単位で拒否する。例えば 0.1 と 1.00e-1 は同じ値として扱う。将来の CLI が大整数をメタデータとして追加した場合にも保留になるため、版更新時に確認する。
- full は全件、summary は提示された部分集合を完了内容と比較する。summary でも操作状態の省略や提示属性の置換は許さない。notLoaded は空配列を要求する。どの view も操作の途中に生じた矛盾を解消しない。

| Item（App Server / exec） | 識別項目 | 更新・補完できる内容 |
| --- | --- | --- |
| commandExecution / command_execution | command、App の cwd、exec の cwd?、source?、pluginId?、scriptPath?、processId? | 出力、解析結果、終了コード、時間。PTY・プラグイン情報は判明後に固定し、端末操作通知の processId とも照合 |
| mcpToolCall / mcp_tool_call | server、tool、arguments、environmentId?、pluginId?、appContext? の connectorId と linkId | 結果、エラー、時間、表示名・UI。接続情報は判明時から照合 |
| dynamicToolCall / — | namespace?、tool、arguments | contentItems、success、時間 |
| fileChange / file_change | changes の path、kind、移動先。初期の空一覧は未確定 | 同一対象の diff 更新。patchUpdated の最新内容は完了と照合。exec は通常完了のみ |
| collabAgentToolCall / collab_tool_call | tool、送信元と受信先の thread ID、prompt?、App の model?・reasoningEffort? | 子の状態。spawn の空の受信先は生成後に確定。モデル・強度は判明後に固定 |
| subAgentActivity / sub_agent_activity | kind、App の agentThreadId と agentPath、model?、reasoningEffort?。exec の agent_thread_id?、agent_path? | 解決済みモデル情報の補完 |
| functionCallOutput / function_call_output | name、App の namespace? | 出力 |
| — / tool_call | tool、arguments? | 結果に関わる付随情報 |
| webSearch / web_search | query、action?、call_id? | 空の検索語・未確定 action の補完と検索結果 |
| imageView / — | path | 表示情報 |
| imageGeneration / — | generationId?、inputImages? | ID の補完、生成結果、改訂プロンプト、失敗情報 |
| sleep / — | durationMs | 終了時刻 |
| userMessage / — | clientId?、content? | 時刻 |
| hookPrompt / hook_prompt | App の fragments? | 時刻 |
| agentMessage / agent_message | ID・型。最終回答は v2.3 の専用判定 | 本文、phase、moderation。停止報告は保持 |
| plan、reasoning / reasoning、todo_list | ID・型 | 計画、推論要約、進行状況。既存 todo_list の終端を許す |
| enteredReviewMode、exitedReviewMode、contextCompaction / error | ID・型 | 表示・診断情報。exec の error は成功を阻止 |

exec の互換型は版別 Rust 定義にないものも含む。CLI が開始や識別属性を一度も送らない場合、その値を Adapter が独自に証明することはできない。

### 回帰結果と Supervisor

| 合成試験 | ef0d762 | v2.4 |
| --- | --- | --- |
| MCP の server、tool、arguments 置換、同じコマンドの cwd 置換 | verifying / released | exit_confirmed と sealed Checkpoint を与えても reconcile_required / reconciling |
| exec の MCP write → read | verifying / released | reconcile_required / reconciling |
| 同一対象、キー順変更、失敗後の修復、正当な完了のみ | 正常系 | 正常系を維持 |
| Safety と interrupted の両順序 | codex/error だけ | interrupted と blocked を維持し codex/diagnostic/content_safety を保存 |
| 終了報告後の新規 Steer / Cancel | 未送信でも読み取りが中断 | 新規要求だけ拒否し、正常 EOF まで読み切る |

既存 progress の messageRef に固定した診断分類を渡す。interrupted の error、終了前後の error 通知、moderation と停止の参照を events と replay で確認できる。lastOutcome だけに依存せず、Supervisor はこのイベント列を Journal に保存し、人間レビュー時に提示する。本文、引数、ツール出力、診断原文は参照へ含めない。送信済み RPC の未応答・不正 ACK、読み切り中の追加診断は従来どおり検査する。専用 stdin の half-close、正常 EOF、独立した終了照合は v2.3 のまま。旧版の Capability は接続前に拒否する。

## PR #49 との統合受入条件

[ProcessHost と SupervisorJournal の契約](https://github.com/shougayaki-1/local-ai-manage/blob/80a92792e0dc02d742fdba0a313e1a4f93e3d3b6/src/v2/supervisor/ports.ts) を参照。今回の CodexHost は統合用の境界であり、実 Worker の実装は含まない。

1. ProcessHost.spawn は admission 内で一度だけ spent を確定した Supervisor から呼ぶ。PID 等の commit 後に activate する。CodexHost.connect の purpose=execute はこの Worker の既存の専用 pipe を一度だけ取得する。owner、spec とプロセスの実測値が一致し、実効 Route を照合した AgentRun を WorkerHandle.acknowledged で返す。再接続や応答喪失時の再 spawn は禁止する。
2. observe は予約を持たない観測、preflight は exec と同じ owner に束縛した補助観測。いずれにも実行用 pipe、起動権、プロンプトを渡さない。補助プロセスを inventory と回収対象に含める。exec は主体、課金先、included_only、実効モデルと sandbox を確認から実行まで固定し、実測できない場合は無効にする。親の環境、Keychain、Git や設定経由の逸脱、ファイルシステムとネットワークの実際の隔離は Host 側で独立検証する。
3. consume と watch を並行して開始する。RPC 応答待ち・終了報告後の読み切り以外の無通信期限とプロセス回収は Host が管理し、停止時は必ず pipe の EOF またはエラーを届ける。Agent の完了と WorkerHandle.exited、子孫停止・外部副作用の照合は個別に記録する。切断、取消 ACK、Agent 完了のいずれでも予約を解放しない。
4. session、progress、complete、起動と終了の各証跡を一意な delivery ID で journal に追記する。反映と Gate 確認後だけ ACK し、未反映は pending から個別に再送する。complete の先着、欠番、ACK 喪失、owner 移管、journal 書込失敗と再起動を障害注入で検証する。Adapter の replay は同じ実行のメモリ内に限る。再起動後は履歴と認証済みの復旧元で照合し、永続化前に失った証跡は推測せず unresolved のまま保留する。
