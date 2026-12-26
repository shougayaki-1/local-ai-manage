# GitHub Publication (#35)

対象は合成環境での Draft 作成まで。既存 Worker、実際の GitHub 通信、認証情報の取得、ラベル、デプロイ、Ready 化、マージは実装しない。[移行計画](migration-plan.md#実行権限の台帳)の「不明なら照合」を、[公開ポート](../../src/v2/publication/ports.ts)と[再送処理](../../src/v2/publication/publish.ts)に分けた。

## 入力と権限

- 公開の依頼は repository ID、Task ID、Attempt ID のみ。入力から任意の ref・URL・認証・コマンドを受け取らない。GitHub.com 上の repository ID、Issue の不変外部 ID、generation を JSON 配列にして版・host 込みで SHA-256 化する。同じ generation の再送は同じ key、同じ `v2/publish/<key>`、同じ管理 marker を使う。Task・Attempt・Checkpoint・検証結果が変わっても別 key に逃がさず、保存 binding の違いとして停止する。
- 対象は Domain が採用した sealed candidate。予約解放、同じ LaunchIntent の Gate receipt、Domain 確認、矛盾・未処理のない履歴を要求する。Gate は同じ v2 owner epoch で、Pause、移管、実行中、要確認のどれでもないこと。旧 Attempt の遅延報告も別に再読取する。Supervisor の未配送報告に対しては `withClearEvidence` で writer と直列化する。統合 fixture は全報告が同一 repo admission を使う単一 writer。別 writer を使う場合は共通の fence が必須で、ただの pending 件数の事前照会では代替できない。
- 信頼済みコントローラーが `current(spec, checkpoint)` で、#26 の Project/Issue、Worktree、実測差分、許可済み公開先、権限・policy revision、デプロイ抑止、必要カテゴリの再確認に加え、現在の有効な generation、公開主体 ID、独立検証、認証済みの最新の人間判断を供給する。未確認・不明なら例外。過去の判断の列、Agent 自己申告、Issue 本文、古いキャッシュを渡さない。Actor の実権限確認は信頼側が担当する。必要カテゴリごとに現在の判断は高々1件。公開 Bot 自身の GitHub 承認、カテゴリの使い回し、期限切れ、失効、別操作の grant は不可。
- 現行の `preparePublication` / `authorizePublication` / `commitTask` を使用する。外部照会後と送信 marker の commit 後、送信直前に scope、現在の差分、承認期限、チェック結果と policy を取り直す。権限・Task 更新も同じ repo admission を使用する。GitHub ポートに渡すのは公開先、marker、base/head SHA と検証済み差分の digest のみ。送信開始を同期に限定し、ネットワーク応答は admission と DB transaction の外で待つ。

## 障害境界

| 保存済みの最終段階 | 同じ job の再実行で許可する処理 |
| --- | --- |
| intended | 送信前。Domain を publishing へ進める。完全照会で固定 base SHA、head 不在、候補 PR なしなら pushing を保存して新規 ref 作成を一度だけ開始 |
| pushing | 送信有無は不明。正しい remote head と差分 digest、候補 PR なしが確認できたときだけ pushed へ進める。head 不在でも再送不可 |
| pushed | push なし。再照会で両 ref、SHA と差分が一致し候補 PR がなければ creating を保存して Draft 作成を一度だけ開始 |
| creating | 送信有無は不明。完全照会で合致する Draft が一つだけ存在するときに不変 ID と番号を draft として保存。見つからないときは再送しない |
| draft | 既存の ID・番号まで含む再照合と現在の権限の再確認後、Task CAS で review に進める。既に同じ receipt が Domain に反映されていたら外部送信なしで ACK |
| acknowledged | 保存済みの結果を返すのみ。現在も PR が open であるとの主張や merged 判定ではない |

照合は全ページ・全状態で marker **または** head に当たる候補を調べ、repo（fork も区別）、公開主体、管理 marker、両 ref・SHA、Draft・open、ID・番号を確認する。未検証の既存 head は同じ SHA でも引き取らない。検索不完全、重複、異なる結果、応答喪失なら job を残す。ネットワークの成功応答だけを receipt にしない。送信 marker の直後、実際の送信前に停止した場合も未送信を推定しない。再照会で確認できない場合は、原本と外部状態を保全し人が確認する。時刻や試行回数で再送を許可しない。

**実コネクタの解禁条件**：fake GitHub は新規 ref 作成時の expected head=null、Draft 作成時の固定 ref・両 SHA、競合なしという事前条件を送信境界で検査する。[GitHub の Pull Requests API](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request) への単純な GET → POST は、複数 ref と PR の原子的な CAS を保証しない。実接続には別途、書込み競合を防ぐサーバー側の制御・不変 ref・権限分離、完全照会と外部作用の照合を実証すること。不可能なら公開を止める。実アカウントの権限をこの実装で推定しない。

## 保存と復旧

[SQLitePublicationOutbox](../../src/v2/publication/outbox.ts) は #25 の audit 用 outbox と責務が異なる。専用 SQLite ファイルの WAL、同期 FULL、厳密な schema 検査、短い BEGIN IMMEDIATE の中で、先行レコードの完全一致・段階順序・Issue 排他・Draft ID の一意性を確認し、actor・request ID・理由・時刻を含む一行を追記する。各 key の段階が revision になる。#25 の DB schema、backup、audit 配達状態は変更しない。

二つの DB と GitHub の一括 commit は仮定しない。送信前の intended は Domain の prepare より先、Draft receipt は Task の review より先、最後の ACK は Domain 再読取より後。起動時は `outbox.pending()` の各 job に同じ `publishDraft(deps, job)` を適用する。履歴の欠損、pending だった Issue の新 generation、publishing だけあって outbox がない状態を自動補完しない。復元は writer 停止後の同世代の Domain archive、Supervisor Journal、公開 outbox の組で行い、個別 DB を巻き戻さない。過去の backup と外部結果のずれがあり得るときは、外部照合と人の確認まで送信を禁止する。保護された DB ディレクトリと整合 backup の運用は移行工程の責任。

### 新規環境での時刻保護

新しい空の公開 outbox に限り、`new SQLitePublicationOutbox(path, 'create-clocked')` で schema v2 を選択できる。再起動時は `'open-clocked'` を指定し、空の DB や旧形式への切替を拒否する。既存の v1 を自動移行しない。引数を省略すると新規作成は従来の v1、既存 DB は形式を自動判定する。旧バイナリは v2 を開けない。運用中の v1 を空の v2 に差し替えてはならない。

v2 は同じ DB の一行に全 writer 共通の観測時刻を記録する。拒否された期限判定も保存し、再起動後の時刻逆行を拒否する。送信マーカーを確定して権限を再確認した後、同じ DB の書き込み権を取得し、マーカーの一致と現在時刻、承認期限を照合して同期的に送信を開始する。応答を待つ前に書き込み権を解放する。v1 は拒否時刻の保持が同一インスタンス内に限られる。いずれも未記録の時刻、DB 全体の巻き戻しや永続化失敗をまたぐ保証はない。

逆行や保存失敗時は全 writer を停止して信頼できる時計と保存状態を確認し、必要なら上記の同世代の組を復元する。時刻の値や送信記録を消去せず、時計が記録時刻に達し、承認の再確認と外部照合が済んでから同じ形式で再開する。送信済みか不明な場合は自動再送しない。

## 再現

Node 24.12 以上で `node --test test/github-publication.test.ts`。fake GitHub / fake storage の並行送信、権限・差分差替え、未知の照会、誤った PR を拒否する。また、実際の SQLiteExecutionStore、OwnershipGate、SQLiteSupervisorJournal、WorkerSupervisor（合成 Host）から公開用 SQLite まで接続する。push / Draft 応答喪失後の再オープン・整合復元、6種類の outbox commit と2種類の Task commit の前後で停止した場合の収束または保留を検証する。異なる DB での本番試験、実 API の送信試験ではない。
