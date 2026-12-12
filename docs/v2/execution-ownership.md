# v1/v2 のリポジトリ実行権限

[Issue #24](https://github.com/shougayaki-1/local-ai-manage/issues/24) の所有権ゲートは、GitHub の不変な repository ID ごとに、実行できる世代（v1 / v2）と epoch を保持する。Queue は候補を提示し、ゲートは保存済みの所有者と epoch を照合する。誤って ready ラベルが付いても、古い所有者の Worker は開始できない。復帰した Worker は新しい epoch を自動取得せず、登録された起動経路から割り当てを受ける。

## 開始と停止

- 台帳には、既に検証した所有者を Pause 状態で登録する。初回登録は信頼済みの台帳初期化処理で行う。未登録、読めない台帳、不明な実行状態では開始できない。
- `reserve` は予約を永続化する。同じ repo の予約は最大1件。実行開始直前の `releaseForLaunch` で所有者、Pause、予約 ID、プロセス一覧、外部状態と他方の世代の遮断を再確認する。成功を受け取った呼び出し元だけが、その予約で一度起動できる。
- `pause` は新規予約と未解放予約の起動を止める。既に解放済みの実行は Drain し、予約を保持する。起動応答の喪失も同様に扱う。
- `settle` は、その予約の終了または起動取消が確定し、後から同じ予約で起動できないことを確認してから枠を解放する。現在の process inventory に supervisor の消失した子があれば `orphan`、照合不能なら `unreconciled`。PID 不在や heartbeat の経過だけでは枠を解放しない。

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
