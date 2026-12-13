# #34 利用枠の観測と永続予約

[Scheduler #36](scheduler.md) の新規統合 DB では hold と Domain 予約を同一 transaction で確定する。単独 DB の契約は変更しない。

[QuotaManager](../../src/v2/quota-manager/index.ts) は**指定されたリモートルートの可否**だけを扱う。
利用可能な別アカウント、モデル、従量課金サービスを探さない。Worker の起動、Task の再キュー、
人間の承認、プロバイダーへのアクセスは行わない。ローカル推論には既存の MachineCapacity を使う。
この段階は合成入力と一時 DB のみ。実サービスの計測精度・料金・利用制限を実証したものではない。

## 入力の責任分界

* **管理者の確認済み契約**を `configure` に渡す。Provider、所有者、外部 pool ID、scope、window
  の組を物理枠とし、別 UUID で同じ組を二重登録できない。Agent、認証プロファイルの数では分割しない。
  各 Account の全該当枠（短期、週間など）がルートに必要。契約で明示した `models` だけが対象を限定する。
  未確認・無効な枠は対象ルートを止める。未知の構成を推測したり新規登録したりしない。
* **#26** が正規 repo、Worktree、許可したルート、現在の policy と差分を確認し、**#27** が
  同じルートの主体、課金 scope、認証世代、モデル、推論強度、観測を照合する。連携時には
  `prepare`、`bind`、`forLaunch` の第2引数に毎回最新の `AccountFacts.observations` を必ず渡す。
  同期済みの台帳だけで検査する単体経路では省略可。Dispatcher は認証情報等を渡さず、
  `authorized` の場合だけ `facts` を既存 `DispatchFacts.backend` の pools / observations /
  spendAuthorized / extraSpendAuthorized に投影する。既存 Domain、Gate、Supervisor の判定は省略しない。
* **観測収集側**は物理枠・topology revision ごとに全経路共通の sequence を確定する。
  Account ごとのローカル連番や AgentEvent の通番をそのまま流用しない。順序を証明できなければ隔離。
  `report(observation)` は受信直後に使う制限情報の経路。終了報告まで待たない。Account 側の
  新しい制限は同じ判定 transaction で共有枠へ反映し、当該要求が拒否されても他の Account が旧値を使えない。
  全枠の観測が現行値と完全一致しなければ開始しない。Domain 履歴も `settle` で再適用する。
  正常終了や中断が、途中の利用制限を消すことはない。
* **残量を増やせるのは** `observe({observation, remaining, source})` だけ。remaining は当該契約枠で
  残る実行単位の絶対数。一要求につき全該当枠で各1単位を確保する。トークン残量やパーセントを
  そのまま実行数にしない。**observedAt は提供元が残量を確定した基準時刻であり、キャッシュの
  取得時刻ではない。** この時刻より前に精算した実行の消費をすべて含むと公式契約または確認済みの
  管理情報で保証できる場合に限り数値を使う。遅延反映、キャッシュ、時刻不明、課金未確定、
  1実行の上限不明なら数値を渡さず、status のみまたは null として保留する。
  `available` だけで空き1とはみなさない。同じ観測の status に対し対応する数量は一度だけ補完できる。
  これらは内部の信頼済みポート。Issue、外部イベント本文、GUI の任意入力から直接呼び出さない。

## 観測・支出の判定

同一 topology の古い sequence は棄却。同じ sequence の矛盾、未来時刻、観測時刻の逆行は保留し、
後続の整合した観測を要求する。時計が保存済み判定時刻より戻った場合も許可しない。
新しい topology を検出した枠は旧設定で再開しない。契約定義を別接続から置換できない。

期限切れは unavailable と区別する。判明した reset は全該当枠で最も遅い値を尊重する。
不明・過去の reset では初回1分、指数増加、加算 jitter、上限1時間。連続6回または24時間で
自動再試行を止め、人手で調査する。retryAt は**再観測の下限**で、回復時刻でも起動許可でもない。
時刻を過ぎても、その後に測った正の残量が必要。枠ごとに、未精算の全予約と観測基準時刻以降に
精算した開始済み実行を差し引く。自分の予約は再確認時に二重計上しない。

課金は別判定。Provider と billingScope ごとに開始時の既支出額、最大支出額、確保済み上限を
同じ単位の安全な整数で比較する。included_only は追加支出ゼロ。explicit_budget は明示許可と、
管理者が実効上限として確認済みの正の maxCostMicros の両方が必要。開始した実行は全額を
保守的に計上し続ける。観測の更新や reset では予算を増やさない。課金停止は同じ課金先を止める。
Safety、Copyright、Unknown、認証・権限などは該当 Task の停止理由を保持し、枠の回復や
別ルートへの置換で再開しない。構造化された quota_limited は指定枠を閉じ、同じ Task の
経路変更を拒否する。予約の成功を利用制限からの回復証明には使わない。

## #36 との永続化契約

SQLite の application_id 34001 / schema 1、WAL、synchronous FULL。Quota 専用ファイルであり、
ExecutionStore の schema・archive・audit outbox、Publication の保存形式を変更しない。
全 repo の共有枠と課金に**一つの正本**を使用する。別名のコピーや repo 別 DB を同時稼働させない。
BEGIN IMMEDIATE 内で current policy、観測、全枠の使用数、支出、重複を再読取し、全単位を
一度に保存してから返す。DB に関する例外は許可ではない。外部 I/O、重い検証、起動をこの中で行わない。

1. #36 は repo admission 下で既存の証跡や Pause/Disable を確認する。Gate の枠を得る**前**に
   `prepare({repositoryId, workerId, ownerEpoch, spec, billingScope}, observations)`。負けた要求に
   Gate/Domain の予約を作らない。応答不明時は `pending()`、Gate、Domain を突き合わせる。
   同じ prepare の replay は追加取得や Gate 再予約の許可ではない。
2. 勝者のみ Gate.reserve で割り当てた run ID を使い、`bind({intent, spec, billingScope}, observations)`。
   同じ正規 repo、owner epoch、worker、Task、Attempt、Reservation、fence、Worktree と RunSpec
   全体を照合して一度だけ関連づける。途中で制限が発生しても、取消を照合できるよう
   **対応だけ**を記録して blocked を返す。既存 Gate が既にある単体検証用に prepare と bind を
   一括する `reserve` もあるが、Scheduler では先に prepare を使う。
3. Domain の確定と正しい関連が確認できるまで起動しない。Supervisor の事実取得時には毎回
   `forLaunch(request, observations)` と Project/Account の再照合を行う。Quota は OS 起動権ではない。
   一回限りの起動は既存の永続 Gate と Supervisor Journal だけが管理する。
4. Domain と Gate の解放、Supervisor 配信の収束を照合し、repo admission 下で正本から読んだ
   `readAttempt(intent)` を `settle(request, record)` に渡す。完全な binding、独立終了、履歴の再生、
   Domain released、Gate confirmed を要求する。開始不可が確定した never_started_confirmed のときだけ
   予約と費用を即時返却。開始済みなら上記の計測・支出規則に従う。確定応答の喪失後は同一照合を再送できる。
5. **複数 DB の同時 commit は仮定しない。** DB 障害・応答喪失・再起動後は未照合の予約を保持し、
   新規受付前に #36 が関連 DB の確定位置を照合する。期限、PID 不在、通信途絶では解除しない。
   Gate 取得前に停止した場合を含め、不可逆な不開始を証明できないものは手動照合まで保留する。
   運用中の backup/restore は全書込停止下で全 DB の同じ確定位置と外部消費を検証する前提。
   欠損ファイルの自動初期化や片側だけの復元は禁止。

#36 の実装、設定のオンライン切替・予算再付与、人間レビュー後の解除操作、実アカウント側の
計測・上限保証はこの PR に含めない。既存 DB の書換えや新しい空 DB による制限解除は行わない。

## 再現

`node --test test/quota-manager.test.ts test/v2-domain.test.ts`。一時 SQLite への別 Worker の同時要求、
COMMIT 前後で合成子プロセスだけを強制停止した再起動、各種観測の競合、Gate 取消、Domain の
quota イベント後に quota 以外で終了する場合を含む。実サービス・既存 Worker は不要。
