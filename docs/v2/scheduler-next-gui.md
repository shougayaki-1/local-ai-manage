# Schedulerの次：GUIへの安全な接続計画（未実装）

1. #36 の正式統合後、Scheduler の確定した read-model と実行権限を分離する。Task/Attempt/Gate/Quota を同一の読み取りtickで採り、永続化済み revision、`observedAt`、鮮度と unmeasured / unavailable / blocked / reconcile-required を明示する。GUIで未保存予約を先にactive表示しない。生の認証参照、非公開 transcript、ローカルパス、内部診断は表示面に出さない。
2. #41 を #20 の read-model/SSE 受入に割り当てる。非同期取得前に固定した時刻で正当な新観測を落とさない。読み取り完了時・同じsnapshotの時刻と保存済み生成番号で検証。未来時刻・古いcursorは保留、SSE past eventによる巻戻りを禁止。producerは1件のflush完了まで次の永続書込を増殖させず、低速購読者は最新snapshotの再取得に戻す。
3. 既存 #16 / Draft #38 のUI設計と接続確認を分離し、まず fake/local のGUIで「共有枠待ち」「認証失効」「停止・復旧」を可視化する。操作ボタンはScheduler/ownershipへ明示要求し、DOM上の状態や表示値だけで予約・再キュー・解除しない。回帰は同じrepoの高負荷、commit失敗、SSE切断・再接続、同時Pause、旧Attempt履歴を含む。
4. #21 のcanaryや本番移行は別途承認。実運用DBを開く前に復元リハーサルと停止境界の確認。v1、既存 launchd、実認証、実GitHub公開に自動で接続しない。
