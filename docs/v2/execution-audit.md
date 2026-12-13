# 共通実行基盤の設計監査

2026-12-12 JST。基準は develop/v2 の `1e84511`、[Domain #46](https://github.com/shougayaki-1/local-ai-manage/pull/46) の `fca720c` と [Gate #45](https://github.com/shougayaki-1/local-ai-manage/pull/45) の `6ee9a5d`。#45 の統合試験は上段のブランチに置く。#46 は Gate への依存を持たない。

## 判断の経緯

[設計 #22](https://github.com/shougayaki-1/local-ai-manage/pull/22) で、v1 の保存 Session・Worktree、差分ごとの承認、未確認の終了後に予約を守る仕組みを継承した。v1 の参照箇所は worker-adapter.ts、recovery.ts、approvals.ts。v2 ではさらに Agent の完了と Supervisor の終了確認、実行の所有権と公開権限を分ける。今回の対象は合成データによる #23、#24 の契約であり、実運用の状態判定や切替は行っていない。

過去の変更は起動応答喪失の復旧、Attempt 履歴の独立、識別子の一意性、解放済み履歴の保護、起動引数の同期コピー、終端イベント再生の順に境界を補強した。#45 と #46 の GitHub レビュー・コメント一覧には監査開始時に記録がなく、判断の根拠は PR 本文、差分、コミット、統合済み独立試験と第5回の再現資料に限る。

第5回の原因は二つある。Store は順番と完了の一部を独自に検証し、Session の意味と Task への反映を再現していなかった。さらに evidenceConflict が受信自体を停止しており、同一バッチで先に処理される取消が完了を消した。どちらも、受信した事実と採用結果を別々に記述できる構造から生じた。

| 案 | 評価 |
| --- | --- |
| Snapshot の独立検査を拡張 | 変更は小さいが、観測時刻や元の Session が消えた後では判断を再現できない。イベントを足すたびに二つの実装が要る |
| **操作を記録し同じ reducer で再生** | 採用。既存の CAS、障害注入、履歴読取を維持できる。保存時は既存部分の一致と追加操作の再生、import は全再生で検証できる |
| 全状態をイベントストア化し Gate と統合 | v1 所有中の排他・移管も Domain に依存し、別ストアや OS 起動との不確実性は残る。現段階で移行負担に見合わない |

## 実装境界

[Lifecycle](../../src/v2/lifecycle.ts) の apply が状態を変える操作を journal に追加する。再生は同じ reduce を使い、外部照会、起動、承認の再発行を行わない。[Store 検証](../../src/v2/execution-store-invariants.ts) は識別子と保存順、再生結果の一致を確認する。予約から起動と完了を一回の CAS で飛び越せない。Fake は操作と表示用の配列を同居させている。長い履歴のコピーと比較にはコストがかかるので、SQLite に配列全体を毎回書き戻す方式は採用しない。

| 受信したもの | 永続化・採用 |
| --- | --- |
| 正当な次のイベント | 観測時刻と共に記録し、連番と状態を更新する。候補には終了、実効 Route、sealed Checkpoint、Handoff では新 Session も必要 |
| 完全一致の再送 | 既存記録を使う。ほかの新しい証跡がなければ revision と監査を増やさない |
| 同じ連番の別報告、終端後の新報告、起動と取消の両立 | 先着結果を維持し矛盾を追記する。解放前は照合待ち、解放後は履歴にだけ追加して新規起動を止める |
| 別所有者、不正な型や時刻、正常列の欠番 | 採用しない。無関係な終了通知は終了として扱わない。欠番は送信元で保持し再取得する |

受信順そのものは入力順に依存する。全順序で一致させるのは報告の集合、重複排除、矛盾時の起動拒否である。既に確定した結果を後から書き換えない。通常の応答喪失は再読取と証跡の再送で解消する。不可逆な取消と実起動が両方報告された場合は、人の照合が必要になる。

## 不変条件と試験

| 条件 | 実装 | 主な検証 |
| --- | --- | --- |
| 意図ごとの一回起動、Pause/Disable、入力検証 | beginLaunch、authorizeAgentStart、Gate の最終照合 | #45 の競合起動、保存前後の失敗、直接 Gate 呼出し、3種の入力変更 |
| Task、Attempt、Account、Profile 世代、Session、Worktree の一致 | validateEvent、canResume、canHandoff、sameRoute | v2-domain の live delivery / import / 両 CAS、native ID 変更、#45 の Handoff 正負例 |
| 不正完了を採用しない、矛盾を消さない | receive、settle、replayExecution | independent-domain の起動・完了・終了全6順序、4種のイベント混在、#45 の review5 |
| 過去の Attempt 保全と復旧 | commitTask、commitReleasedAttempt、launchBlocked | execution-store-conformance の rollover、応答喪失、再送、解放後の Task 更新と再読込 |
| 拒否時の原子性と再起動防止 | revision CAS、共有 admission、Gate receipt | Fake の書込前後 fault、#45 の SQLite 台帳と再起動・取消競合 |
| Quota と Safety、Copyright、認証障害の分離 | classifyAgentError、validateOutcome、settle | structured な対象 Pool のみ quota_wait、混在診断と不正な Pool、期限・連番 |
| 有限 repair、差分・カテゴリ・移管承認分離 | projectReservation、approvalCovers、preparePublication、commitHandoff | repair 枯渇、差分変更、別カテゴリ、移管方向・epoch と照合証跡 |

## 次の実装の受入条件

* **#25 SQLite**　Attempt 内の受信順を主キーにし、同じ producer sequence の異なる報告を保持する。保存済み prefix は変更不可。受信操作、採用位置、projection、監査、outbox を同じ transaction に含める。Session の不変属性と Checkpoint ID を履歴横断で照合する。Task のみの dump で履歴を復元したとみなさず、全 Attempt、解放確認、未処理証跡も import する。共通適合性試験と両 CAS の不正入力表を実 DB で実行し、並行 writer、commit 前後の停止、再読取を検証する。
* **#28 Adapter、#37 Recovery**　通信元を Attempt に束縛してデコードし、正規化した参照だけを渡す。Session の UUID、native ID、作成者、認証世代、Worktree の変更は拒否。欠番は再取得し、応答喪失を fresh 起動に変換しない。安全判定や不明診断からの自動振替は禁止。
* **#32 Supervisor**　意図ごとの不可逆な取消と一回起動を永続化する。spawn 前後、初回イベント前、Gate 保留と履歴確定の間で停止し、boot と process tree、外部結果を照合する。未反映の報告は再送可能にし、失敗したバッチは個々の正当な報告を失わず再処理する。
* **#36 Scheduler**　repo 単位で admission と停止・設定変更・証跡反映を直列化する。未確定の履歴と保留を先に確認し、長い I/O とプロセス終了待ちは排他区間から外す。実測した Quota 回復または明示の人手判断を再キューの前提とし、予約そのものを回復の証明にしない。

Fake は信頼済みの policy・時計・Supervisor から渡された事実同士の整合性を検査する。履歴一式の偽造検出、OS 起動の一回性、複数プロセス間の排他、外部 API の認証は各本番ポートで検証する。

## 再現と検証

第5回の patch を #45 の初期 HEAD に適用し、independent-gate.test.ts の review5 を指定して実行した。別 Task の Session が CAS を通り、verifying・予約解放・Gate 解放まで進んだ。取消と追加完了を同時に提出した場合と取消先着の場合は追加完了が欠落し、完了先着だけが成功した。修正後は4件とも成功した。

独立レビューでは、直接 Gate 呼出しでの入力検証、待機中の引数変更、未許可の完了、解放後の Task 更新、Quota の観測条件、Session と Checkpoint の識別子を再点検した。別コピーの6ケースで Session の Task 照合を除去すると2件、矛盾後の受信を停止すると3件が失敗した。変更を戻すと6件すべて成功した。

Domain 単独の最終確認は Node 24.12.0、分離 HOME、checkout 外の一時領域、合成 fixture、loopback と Unix socket で実施。typecheck、lint、build、git diff --check が成功し、アプリ201件と Engine 163件で失敗・skip は0件。Gate の結果は #45 に記録する。既存試験の削除はない。直接 Gate を呼ぶ拒否試験には新引数として正常な入力を渡し、元の拒否理由も検査している。
