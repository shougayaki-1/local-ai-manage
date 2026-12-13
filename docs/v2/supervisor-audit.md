# Worker Supervisor 設計監査と受入手順

対象は #32、#41、#42。基準は develop/v2 の abb33ae、PR #49 の 423016a。以前の設計監査は #47 fd052d8、#48 b873d69 を参照。今回の接続対象は #48 fa24a28 で、#47 の変更には依存しない。実行対象は合成 Worker に限定する。独立した最終受入レビューと本番隔離の確認が残る。

## 判断と影響

v1 の worker-adapter、recovery、parallel-execution、live-operation では、dispatch 予約、保存済み session/worktree と人の承認を障害後も保持する。v2 でも期限、heartbeat、PID 不在を実行権の再付与に使わない。共通 Reducer と v1 の設定・稼働状態は変更しない。Coordinator と Gate の追加契約は下記に限定する。専用 Worktree に registry.local.json はなく、実運用への非干渉を優先して外部の保存状態や launchd は調査対象にしていない。

| 問題と原因 | 対策・選択理由 |
| --- | --- |
| 旧実装には一時 JSON fixture しかなく、プロセス間で spent と revoked が競合する | 独立した SQLite WAL ファイルを採用。#48 の schema と migration には介入せず、起動決定と配信待ちを自分の transaction で確定できる。単一 DB 統合案は一括 backup が容易だが #48 の復元形式変更を伴う |
| PID 保存前の停止で spent が永久に残る | 起動元を遮断した独立証明を追加。spent を削除したり再利用したりせず、未起動の terminal を記録できる |
| 起動応答直後に保存・投影・ACK が失敗すると AgentRun が呼出側に届かない | 起動報告の ID を固定して保存結果を確認し、未保存なら一度だけ再試行。LaunchDeliveryError.recovery が同じ run を消費する。再度 start を呼ばない |
| 高速な応答で admission を解放する前に再取得する可能性がある | 起動側の finally で解放完了を通知。nonReentrant で入れ子を即時拒否する。ロック待ちと証跡矛盾を区別する |
| 再送のたびに reconcile を通すと正常な active まで照合待ちになる | 同じ起動報告と稼働中の通常イベントは現在の binding と Gate を検査して処理。新規に running へ進めるのは停止要求のない直接応答だけ |
| 欠番で iterator が閉じる。直列化不能な報告でバッチ全体が失敗する | 保存後の投影エラーは pending に残して読み進める。完了とイベント両方を待つ。バッチは個別にコピー・検証し、一括保存の失敗時は ID を照合し分割する。保存できない要素があれば batch_incomplete を返す |
| 起動応答喪失後、異種の外部取消がローカル終了より先に採用され得る | journal の到着順を保ったままローカル証明の反映を先に確認する。Gate 許可前の異常終了は矛盾として保存する |
| 複製前の種別判定と直列化失敗で不正な報告が通るか後続イベントが失われる | 単一 snapshot の JSON 往復と種別を検査。保存不能な入力は stream 終了時に通知し、後続の正当なイベントを保存する |
| candidate と seal が先着すると終了前に ACK され、終了時に seal を使えない | 解放または矛盾確定まで seal 付き完了を保留。同じ一巡で terminal が届けば再評価。Checkpoint を別 Attempt へ移さない |
| 制御パイプの喪失後に停止権が残り、重複 activate で停止命令が発生する | 制御は生存中の元のパイプに限り一度だけ送信、close/error で破棄。協調する合成リーダーは起動後の EOF から2秒後も生きていれば自己グループへ停止を要求する |

## 独立レビュー P1：解放と配信完了を分ける

[再現手順](https://github.com/shougayaki-1/local-ai-manage/pull/49#issuecomment-7654447616) の通り、423016a と #48 fa24a28 では、通常の中断と seal 先着の candidate の両方で Domain は released、Gate は pending のまま。Supervisor は未 ACK を理由に解放を拒否し、Inbox は confirmed がないため processed を拒否する。同じ ID が各1件残り、再起動でも解消しない。以前の接続試験の結果をこの組合せの合格根拠にはしない。

- **Received** は Journal の commit。**Applied** は保存済み Attempt の履歴から都度導出する。**Acknowledged** は必要な Gate 確認と Inbox 処理を終えた後の Journal ACK。列・台帳は増やさない。Inbox 受信、ID 一致、同じ sequence だけでは Applied の証明にならない。
- `settleV2` のみ、repo admission で読み取った AttemptRelease を任意の同期フック `OwnershipChecks.withV2Settlement` に渡す。従来の observe には履歴がなく、確認後から receipt commit まで Journal の追加を排除できなかった。通常の observe は引き続き予約・開始・移管に使い、bind 前の取消確認では照合対象の intent も渡す。フックのない既存 checks は従来の処理を使う。
- Journal の `BEGIN IMMEDIATE` 内で Run、owner epoch、Attempt、Worktree 等を含む intent 全体と独立 terminal を照合。Domain released・矛盾なし、連続するイベント、同一 repo に別の未解決 Run なし、全 pending の起動・終了 receipt 完全一致または純粋な Reducer でイベント再送が無変更となることを要求する。観測時刻の逆転や不正な quota、candidate で解放に採用した sealed Checkpoint と異なる内容は不可。途中の settle に不採用の seal が残っても証明に使わない。
- Coordinator は既存の任意 Inbox を Gate にも渡す。#48 の Store 自体も Inbox を実装するため、引数の省略では照合を迂回できない。Applied を確認してから各 envelope を `receive` に再提示する。既処理 ID も含め、異なる内容・観測時刻への ID 再利用は拒否。未受信分はこの時点で永続化でき、後段で解放を拒否しても消さない。Inbox の transaction を閉じてから Ledger の transaction を開始する。
- Ledger 内で従来の inventory・外部結果・fence 検証と、#48 の `recordGate` による同一 intent の未処理 Inbox 全件の `assertRecorded(item, false)` を維持する。Journal の書込排他を保持したまま receipt を commit し、解放後に別 commit で Domain confirmed へ進める。Journal だけの未反映分は Inbox 走査では拾えないため、#48 だけに任せない。二つの DB の原子性を仮定しない。
- #48 の公開 API・schema・ブランチは変更不要。正式統合では #49 の Gate 変更と #48 の launchRevision 検査を両方残す。Gate ファイルの上書き、先行 ACK、時間切れによる解放、Applied 列の二重管理は採用しない。

## 起動境界と復旧

| 最後に確認できた事実 | 停止・応答喪失時の処置 |
| --- | --- |
| Domain 登録、bind、launching の保存 | 両台帳を再読取。権限が不明なら Pause。launching を再 claim しない。未決定なら同じ admission で明示 cancel |
| Gate release | released の読取には起動権がない。journal が健全で未決定なら revoked を保存し、副作用なしの独立証明を待つ |
| spent、spawn 前後で PID 不明 | 同一 nonce の起動元と遅延送信を不可逆に遮断。journal の完全性、activate 不可能、子孫全滅、外部副作用なしを証明した場合だけ bootstrap_fenced_no_effects。それ以外は枠を維持 |
| PID 保存、activate 前後 | 保存失敗時は bootstrap を放棄。保存応答喪失も含めて再送しない。PID が保存済みなら activate の成否を推定しない |
| Agent 応答前後 | 応答喪失なら transport の保存記録から実効 Route と実際の操作を照会。二度目の Agent 起動、別アカウントへの振替、権限の奪取は禁止 |
| 起動報告保存、最初のイベント前後 | journal の pending、#48 inbox、Attempt の採用位置を照合。replay 後に残る欠番は同じ run または認証済み復旧元から補う。再取得不能なら保留 |

停止時は現 owner で Pause し、drain で未解決分を一巡する。Disable は dispatchFacts の projectEnabled を同一 admission で更新する。Pause・Disable は稼働中のプロセスを停止しない。Cancel の stopRequested、制御送信、wait、終了証明、Agent 完了は別々の事実。別 Supervisor は制御を引き継がない。boot 不一致、PID 再利用、孤児、親から離れた子孫、外部結果不明では両枠を保持する。wait 喪失時には独立した終了証明を追加する。プロセス一覧が空でも Reconciler が隔離全体と外部操作を確認するまで終了を宣言しない。

## SQLite 接続と復元

1. 信頼済みローカル専用ディレクトリ 0700、umask 077 で新規導入時だけ `new SQLiteSupervisorJournal(path, 'create')` を使う。再起動は既定の open。ファイル欠損、権限不一致、未知 schema、整合性検査失敗なら停止。開くときの verify は全履歴を走査するので admission 外で行う。管理者による全履歴の偽造や古いバックアップへの巻戻しは検知できない。
2. #48 の SQLiteExecutionStore を deps.store と deps.inbox に、ledger を Gate に渡す。両世代の checks を supervisorChecks で包む。全 writer は `nonReentrant(admissionFor(domainPath))` を共有する。設定、移管、証跡受信、ACK も canonical repo ID で直列化し、内部で取得する API を再度囲まない。別 repo の処理は独立に開始できる。DB 内の短い書込は直列。競合エラーなら状態を再読取し、起動自体はリトライしない。
3. 送信元は journal への保存確認まで原報告を保つ。delivery ID は受信ごとの UUID。journal からの再送は同じ ID、内容と観測時刻を使う。ingest を新たに呼び直した場合は別の受信として記録し、Domain が完全一致を重複排除する。producer sequence は一意キーにしない。
4. terminal と送信待ちを同時確定 → inbox.receive → 必要なら Gate 手動保留 → Domain commit → 正常解放なら settleOwnedLaunch（Gate receipt → Domain confirmed）→ replay（inbox.processed → Journal ACK）。各境界で停止できる。停止時は[復旧表](worker-supervisor.md#障害時の手順)に従い同じ intent と保存済み配信を使う。未処理・破損・矛盾を自動解除しない。
5. backup 前に両世代を停止し全 writer と遅延起動を遮断する。#48 の verify と論理 backup、journal.verify を実施。全接続を閉じ、WAL が残る場合は DB 単体のコピーを禁止。整合したスナップショットを世代・ハッシュ・owner と対で保管する。両方を別の空領域へ復元し、#48 restore と journal open で確認。pending、inbox、ACK、Gate receipt、Attempt、boot、外部操作を照合する。世代差や backup 後の起動を除外できない場合は Resume しない。

## Codex Adapter 接続条件

#47 の CodexHost.connect は Invocation ごとに実測した actual、stdin、stdout を要求する。ProcessHost.spawn は一度の同期 bootstrap と後続の非同期応答を返す。合成 macOSHost の connect は1組のパイプ用であり、そのまま #47 の Host として使えない。

- App Server は専用 stdio の単独所有者を Adapter に固定。実効 Route は実測値から供給する。exec JSONL 経路でも先に App Server で catalog、identity 等を照会する。観測専用プロセスと exec 本体を監督する専用 Host が必要。観測に turn 開始権を与えず、実行可能な要求を1件だけ許可する。全子孫の識別、stderr 排出、期限、停止と外部結果を一体で検査する。
- 実行前に保存済み launching、Session、Worktree 実体、owner、認証世代ごとの CODEX_HOME、利用枠と追加課金禁止、モデル・強度、schema の隔離を検査。親の資格情報、共有 Keychain、clone の設定、他の Worktree、DB へのアクセスを遮断できなければ拒否。現行 sandbox-exec は信頼済み合成モジュール専用。実 Codex、非協調コード、Windows の隔離は未検証。
- start 成功時は直ちに consume へ接続し、watch を別に進める。Adapter の Cancel 応答は停止要求の受領に限る。completion が先に届いても EOF が先でも単独で枠を解放しない。#47 の replay は同一 run のメモリ内に限られる。プロセス消失後の未保存出力には永続 spool または外部再照会が必要。保存不能、再取得不能、期限超過では起動を再発行しない。

## 不変条件と独立検証

| 不変条件 | 試験・観測 |
| --- | --- |
| 起動権を再発行しない | worker-supervisor の5障害境界、supervisor-recovery の Domain/Gate 応答喪失・Disable・spent |
| 制御権を移さず、子孫を見落として解放しない | macOS の合成 Worker、Supervisor SIGKILL、パイプ EOF、子孫残留、boot/nonce 差替え、PID 再利用・グループ離脱の合成一覧 |
| ACK 前に証跡を失わない | SQLite 6 writer と別 writer の ACK 中 SIGKILL、terminal 単独保存拒否、再オープン、inbox 応答喪失、candidate 先着 |
| 現行 Task と履歴を分離する | 移管前後の遅延矛盾、Gate 保留と履歴保存の失敗、同一 sequence の異なる報告 |
| 正常更新を落とさない | 逆順 progress、stream への不正 receipt、watch 入力変更、読取完了時刻、flush 中50周期、完了先着 |
| 接続境界を検査する | [実 SQLite 2 DB 試験](../../test/integration/supervisor-sqlite.test.mjs)。中断・candidate・取消、次 Attempt 起動、再送、同時処理、障害境界の SIGKILL と応答喪失、DB 再オープン・整合した backup/restore。実 Adapter は使わない |

Node 24.12 以上、#49 の commit と #48 `fa24a28fdb4224f772d36f3206f0e9a588ea7d3f` がローカルにある状態で、`sh test/integration/supervisor-sqlite.sh --before`（423016a の2件の失敗が期待値）、次に `sh test/integration/supervisor-sqlite.sh`（現在の HEAD で全件成功が期待値）を実行する。専用 detached worktree のみで一時統合し、SQLite ソースの固定版との一致を検査する。両方とも退避前の未 commit 差分は試験しない。

Node 24.12.0 / macOS。単独実行で合成500件の append と500件の個別 ACK は86.0 ms、関連試験の並走時は277.7 ms。SQLite journal だけの一例であり、Domain の履歴再生、実際の Agent、長期運転の性能保証には使わない。Telemetry は Worker ごとに1インスタンスを用い、flush 中の tick を捨てる。watch の周期は利用側が設定し、遅延や期限切れを照合の契機に限る。同期 SQLite の待機と履歴走査は長時間運用時の測定対象。
