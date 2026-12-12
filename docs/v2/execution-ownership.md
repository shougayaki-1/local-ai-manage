# v1/v2 のリポジトリ実行権限

[Issue #24](https://github.com/shougayaki-1/local-ai-manage/issues/24) の所有権ゲートは、GitHub の不変な repository ID ごとに、実行できる世代（v1 / v2）と epoch を保持する。Queue は候補を提示し、ゲートは保存済みの所有者と epoch を照合する。誤って ready ラベルが付いても、古い所有者の Worker は開始できない。復帰した Worker は新しい epoch を自動取得せず、登録された起動経路から割り当てを受ける。

## 開始と停止

- 台帳には、既に検証した所有者を Pause 状態で登録する。初回登録は信頼済みの台帳初期化処理で行う。未登録、読めない台帳、不明な実行状態では開始できない。
- `reserve` は予約を永続化する。同じ repo の予約は最大1件。v1 の実行開始直前の `releaseForLaunch` で所有者、Pause、予約 ID、プロセス一覧、外部状態と他方の世代の遮断を再確認する。成功を受け取った呼び出し元だけが、その予約で一度起動できる。
- `pause` は新規予約と未解放予約の起動を止める。既に解放済みの実行は Drain し、予約を保持する。起動応答の喪失も同様に扱う。
- `settle` は、v1 の予約または明示的に Domain 用途を持たない v2 の予約を扱う。その予約の終了または起動取消が確定し、後から同じ予約で起動できないことを確認してから枠を解放する。現在の process inventory に supervisor の消失した子があれば `orphan`、照合不能なら `unreconciled`。PID 不在や heartbeat の経過だけでは枠を解放しない。

## 切替、再起動、Rollback

1. 現所有者を Pause して `beginHandoff` で移行 ID を永続化する。進行中の予約を Drain し、終了証跡で解消する。
2. 両世代の開始経路を遮断して `reconcile` する。旧 Worker の自動再起動経路、管理下の子孫、未確定の GitHub 操作を確認する。保存 session、worktree、承認、quota を保持し、整合バックアップと移行先への引継ぎを証跡に含める。
3. 信頼済みの承認経路で、人が repo、移行 ID、方向、現所有者の epoch、照合証跡まで一致する移行を承認する。`commitHandoff` は最新の遮断と証跡を再確認し、所有者、新しい epoch、承認 receipt を一緒に保存する。新所有者は Pause で作成され、別途 `resume` で再開する。
4. 中断や保存応答喪失の後は、同じ台帳を開き、`status` で所有者、予約、移行 ID を確認する。移行 ID が残っていれば同じ移行を再照合する。証跡が変われば再承認が必要。切替済みなら保存済み receipt と Pause 状態を確認する。
5. Rollback は v2 を移行元とする同じ手順で行う。旧 v1 の復元と v2 の結果の引継ぎも照合し、逆方向の承認を得る。v1 に戻す際も新しい epoch を発行し、過去の予約、承認、PR、履歴を保全する。

## 統合時の契約

[Ownership Gate](../../src/v2/execution-ownership/gate.ts) は Issue #24 専用の契約を使用する。台帳は全起動経路で同一のものを使い、repo ごとの読取・検査・更新を直列化する。永続化に失敗した呼び出しは許可を返さず、コミット結果が不明なら読取から復旧する。共通の Task / Attempt / Reservation / Approval 型は Issue #23 の担当範囲。

観測アダプターは、現在の完全な process inventory、再起動を含む持続的な開始経路の遮断、外部結果、証跡を提供する。PID 再利用は supervisor の起動識別子などで区別する。照合証跡は repo・移行 ID にスコープし、観測の世代や引継ぎ内容が変われば更新する。外部確認に時間がかかる場合は先に実施し、短い台帳 transaction 内でその証跡の有効性を再確認する。ゲートを通らない旧 Worker は、対象 repo を実行できない状態が継続することを統合時に実証する必要がある。

検証は一時 SQLite 台帳、合成プロセス一覧、合成承認を使う。別プロセスの予約競合、同一予約の二重解放、別 repo の実行枠、transaction 内の異常終了と応答喪失を再現する。実 Worker、OS プロセス観測、承認経路への接続は [Issue #21](https://github.com/shougayaki-1/local-ai-manage/issues/21) の canary 統合で検証する。

### v2 の起動許可

`LaunchIntent` は、信頼済み registry の Canonical Repository ID、Engine v2、owner epoch、Gate Run ID、Task ID、Attempt ID、Reservation ID、Worker ID、fence、Worktree identity と Git common dir identity を束縛する。Domain 側は同じ Task/Attempt/Reservation と保存 worktree に照合し、Route、差分承認、Pause/Disable、capability、quota を引き続き検査する。所有権移管承認は `execution-ownership-transfer`、コード差分の承認は Domain の個別カテゴリとして保存し、相互に転用できない。

1. Gate が repo の予約を保存する。v2 の通常予約は bind 前から汎用 `settle` の対象外。Coordinator は registry と両予約を照合し、Domain の Attempt 履歴に実行意図を登録してから Gate Run を bind する。同じ意図の bind は冪等で、異なる意図による上書きは禁止する。
2. Domain が `beginLaunch` による更新、同じ実行意図、監査を CAS で保存する。Gate はこの実行意図を固定したまま `reserved` に留まる。Domain 拒否・保存失敗・結果不明ならこの呼び出しに起動許可は出ない。
3. coordinator はコミット済み Domain revision と起動入力を照合する。Gate は同じ revision を永続ストアから読み、再取得した continuation（fresh は source なし、native resume は Session、handoff は Checkpoint）と入力、最新 Domain facts、現所有者、Pause、孤児を含むプロセス一覧、競合世代の遮断、Gate Run と意図を照合し、`released` をコミットする。そのコミットの成功を受けた呼び出しが、一度だけ Supervisor の起動処理を呼ぶ。v1 の `releaseForLaunch` から v2 を起動することはできない。
4. Gate のコミットが起動と Pause の順序を決める。先に保存された Pause は起動を拒否する。起動許可が先に保存された場合はその起動を Drain の対象に含める。Domain 側の Disable、Pause、予約や承認などの変更は、最新事実の確認から Supervisor への引渡しまで同じ repo の admission と直列化する。同じ境界で Supervisor 証跡の保存、Attempt 履歴の再読取、Gate 枠の解放と確認も直列化する。所有権移管は Gate Run が残る間はコミットしない。

| 再読取した状態 | 照合処理 |
| --- | --- |
| Gate の bind が未保存 | 両ストアの保存済みの関連と、同じ意図に対する不可逆な取消を確認できれば、Domain、Gate の順に解放する。関係や遅延起動の遮断を確定できない場合は両予約を保持して手動照合する。 |
| Gate が bind 済み、Domain が未許可 | Domain 拒否、保存失敗、bind の応答喪失が該当する。Supervisor が該当実行意図の不可逆な起動取消を確定できれば、Domain、Gate の順に解放できる。 |
| Domain 起動許可あり、Gate は `reserved` | 起動許可は揃っていない。両台帳と Supervisor journal を読み直し、確定した取消証跡で照合する。 |
| Gate が `released` | Gate 保存応答の喪失、起動前のクラッシュ、起動後の応答喪失を含む。既存起動の証跡を再取得するか不可逆な取消を確定する。保存された `released` を読んでも起動を再発行できない。 |
| Domain は解放済み、Gate に Run が残る | 該当 Attempt の解放記録を読む。Gate が独立に同じ Run の終了・取消と外部状態を確認し、枠の解放と receipt を同時に commit する。Task が次の予約へ進んでいても旧 Attempt を照合できる。 |
| Gate の解放応答を喪失 | 永続 receipt を再読取し、該当 Attempt の Gate 解放確認を CAS で記録する。古い Run の再試行は別 Run に触れない。Domain の確認が完了するまで次の Attempt は起動できない。 |

SQLite 実装では [Attempt ごとの解放記録](domain-model.md#attempt-ごとの解放記録sqlite-25-の受入契約) を Domain の CAS と監査に含める。Gate は別の repo 単位 transaction で owner・Run・実行意図を保全し、枠の解放と (repository ID, Gate Run ID) に一意な receipt を不可分に保存する。transaction をまたぐ原子性は仮定しない。version、repo、epoch、run、binding が不明な場合は照合待ちとする。旧形式の v2 解放済み Run に binding がなければ、自動的に新形式の許可へ変換しない。Admission の直列化は複数 Supervisor・再起動・設定変更を含めて保証する。外部プロセスの完了待ちはこの区間の外で行う。

Worker Supervisor は、実行意図をキーに一度限りのプロセス起動を管理する。OS の PID 単体に依存しないプロセス識別子と子孫の inventory を維持し、起動証跡には実効 Route、終了証跡には process tree の終了・外部結果の照合、未起動証跡には遅延起動が永久に無効になった事実を含める。両証跡に同じ実行意図を記録する。commit と OS side effect の間にクラッシュし得るため、journal・process inventory・永続 fence のいずれかが不明なら双方の枠を維持する。通常起動は `markRunning`、応答喪失は `reconcileOwnedLaunch`、Domain 解放後は `settleOwnedLaunch` を使用する。詳細は [Domain の復旧契約](domain-model.md#起動応答を失ったとき) を参照。


### Gate 解放後の矛盾

同じ意図の起動証跡と不可逆な取消証跡が揃った場合、先着の証跡は保持したまま矛盾を記録する。Gate の枠が残っていれば矛盾した Attempt の解放を拒否する。枠が解放済みなら Gate receipt で過去の意図を照合し、repo の Pause と手動照合フラグを原因の LaunchIntent・監査とともに永続化する。その後、Attempt の履歴へ矛盾を CAS 保存する。記録途中で停止した場合は、Supervisor の永続 journal から同じ証跡を再提出し、両方の保存が確認できるまで未処理として扱う。

手動照合フラグは現在の所有者・epoch にかかわらず、v1/v2 の新規予約・起動、Resume、移管を止める。既に起動した別 Attempt は通常どおり Drain し、その予約や Task を変更しない。解除前に人が矛盾した Run、実際のプロセスと外部副作用、フェンス、途中で開始済みの Run、両台帳の履歴を照合し、明示的に監査付きで決裁する。自動解除の遷移は設けない。

### 受信と起動の境界

[設計監査](execution-audit.md) の採用案を使う。Coordinator は admission を待つ前に LaunchIntent と入力を複製する。releaseV2ForLaunch は StartInput を必須とし、直接呼び出された場合も保存済み revision、現在の continuation と入力、起動条件を照合する。移管承認や保存済み claim がこの判断に代わることはない。

reconcileOwnedLaunch は起動報告、順序付きの progress・session・quota、完了、終了をまとめて受け取れる。Supervisor は欠番を補ってから再提出する。未許可の実行報告は bind 前でも登録済みの同じ意図なら矛盾として残す。履歴への追加報告は Gate の解放後も同じ admission 内で処理し、先に両世代を保留する。履歴の CAS が失敗した場合も保留は解除せず、同じ証跡を再提出する。Gate と Domain をまたぐ失敗を一つの transaction で巻き戻せるとは仮定しない。

本番の #25・#32 では、低水準の履歴 CAS を Adapter に公開せず、遅延報告もこの経路に限定する。両世代の起動前に未処理の Supervisor 記録と保留を照合する。#36 は解放済み Task の状態だけから起動を判断せず、過去の Attempt の矛盾と Gate 確認も参照する。

2026-12-12 の検証では第5回の再現4件がすべて成功した。分離 HOME、checkout 外の一時領域、loopback・Unix socket の環境でアプリ272件、Engine 163件が成功し、失敗・skip は0件。typecheck、lint、build、git diff --check も成功した。テスト用の Codex コマンドは help だけを許可した。
