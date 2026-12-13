# #36 Scheduler: 予約・起動・復旧の境界

対象は合成 Controller 用の `src/v2/scheduler/index.ts`。既存の v1、daemon、実アカウント、
実 Worker、GitHub 公開、GUI は接続しない。Issue #42 の状態反映／競合耐性を対象とし、
#41 の snapshot・SSE 接続と telemetry の流量制御は #20 側に残す。

## 永続化方式の選択

[migration-plan](migration-plan.md) の「予約・資源・Attempt・audit・outbox は同じ transaction」
を優先する。Domain / Gate / Quota / Supervisor の履歴は論理的に分離し、Scheduler 用の
**新規ファイルのみ**一つの SQLite WAL に置く。外部副作用まで原子的になるわけではない。

| 観点 | 採用: 同一ファイル / 同一 writer | 代案: 独立ファイル + exact durable intent |
|---|---|---|
| 予約 | 全期間の units・課金上限・Gate run・Domain・LaunchIntent・監査・順番の全て、またはゼロ | 先行 hold と後続予約の間で停止し得る。未使用を独立証明するまで補償不可 |
| 復旧 | 一つの WAL snapshot と各台帳の照合。結果不明時は再読、再 spawn しない | 全 intent、応答喪失と各 DB の restore 世代を両方向に照合する必要 |
| 並行性 | 書込は短く直列。観測、起動、待機は writer 外。repo ごとに admission | 独立 DB の writer は並行可能でも同一 Pool の全期間・課金は結局直列 |
| 保守・移行 | 既存 reducer と正規 schema を再利用。統合専用カタログ、起動時検査が増える | 既存ファイルは使いやすいが二重の停止点、保留管理、複数世代 backup が増える |

`ATTACH` した複数 WAL の同時 commit、二つの DB の同時成功、TTL による返金を前提としない。
既存の standalone Store (25001)、Supervisor (32001)、Quota (34001) は別の exact catalog のまま。
統合用は 36001 / v1。Store の `reserveBound` は同一 connection の予約 writer 内だけ、
Journal の受信 hook は統合 connection 上だけ。既存ファイルの変換、standalone backup の
流用、一部だけの import / restore はしない。Project の launch 投影は期限
`projectValidUntil` を追加で返すが、既存の DispatchFacts と Domain の永続形式は変えない。

## 信頼境界・実行フロー

1. 所有者専用の新規ディレクトリで `Scheduler(path, 'create', policy, services)`。初期状態は
   全体・全 repo とも Pause。Controller は `control(repo, 'resume', audit)` と
   `setPaused(false, audit)` を明示する。Disable 後は resume 不可、明示 enable が必要。
   既存 DB には外部で保全した `Position` が必須。空の代替 DB へ自動フォールバックしない。
2. Controller が明示キューを渡す。既定値は #26 の `routeFor`、上書きも許可集合内のみ。
   長い Git / provider / OS 取得は admission 外の `preflight`。内側の Project・Account・
   runtime・recovery・ownership checks は同期の検証済み snapshot 専用。設定変更、停止、
   launch、旧証跡の書込は同じ canonical repo lane を使う。Issue 本文は実行権限ではない。
3. `step` は refresh を並行し、同時に ready の候補は priority 昇順、repo 内の順番、
   最後の成功が古い repo、安定入力順。履歴は成功時だけ前進する。busy はその wave だけ
   contention として見送り、永続 blocked にしない。直接 `dispatch` は repo lock を待機し、
   1秒で要照合にしない。独立 Pool を止めない。全体・provider・repo・Issue・Worktree・
   Worker と初期ローカル推論 1 枠には未確定予約も数える。
4. #27 の単一 Account / profile / 世代 / namespace / identity / 課金 scope、
   #34 の verified topology / 短期と週次の全期間 / spend、#26 の差分・承認、
   capability と machine、#37 の根拠を照合。観測は数値のある正規の測定値と一致が必要。
   予約を観測や回復根拠に転用しない。別 Account・モデルへの置換なし。
5. repo lane 内で `BEGIN IMMEDIATE`。全スロット、過去の同一 Issue、旧 Attempt の未処理や
   矛盾、Pause、永続 hold、Gate、Domain CAS、監査・outbox、dispatch を確認・更新。
   同一コネクション内の許可された同期呼び出しだけ SAVEPOINT で参加可能。例外・拒否で
   予約一式を戻す。状態確認用 `view()` は別の読取専用接続で同一確定 snapshot から
   activeJobs と status を作る。commit 未確認の情報をキャッシュも外部公開もしない。
6. 成功した呼出しだけ一過性の起動権を持つ。既存 Gate の一度限りの許可、Journal の
   spent、プロセス識別、activate を分離。各境界で再確認し、特に spawn / activate は
   writer の待ち・COMMIT 後に再度権限を読み、対象の資源だけを一つの WAL 読取 snapshot
   で確認してから、最後の clock と全有効期限を照合。無関係な更新で全体 revision の再試行
   上限に達して起動権を失うことはない。OS 呼び出しと
   acknowledgement・終了待ちを SQLite の書込ロックで囲わない。
7. `dispatch` の committed は予約のみ、`done` が照合結果。#32 の Received → Applied →
   Gate release / confirmed → Inbox processed → Journal ACK と独立終了証明、同一 binding
   を #37 でも確認し、Quota settle と active=0 を同時 commit。Pause / drain は新規受付を
   閉じる。生存中の処理を勝手に停止・返金しない。`sweep` は有限の一巡であり、証跡を
   追加して再度実行できる。

## 拒否の永続化・障害時の扱い

- 正規の status-only 観測は資源ではなく事実。予約／認可拒否で proposal を戻しても
  同じ writer 内で再投影し、他の接続の古い available を無効にする。Journal 由来の制限も
  受信と同時に当該 intent / attempt / owner / run / units を照合して反映する。
  遅れた時計で高水位を下げず、制限を捨てず、正の数値枠を作らない。available でも残数が
  減った可能性があるため、時刻逆行中の新観測は残数を矛盾検出のために保持しつつ利用不可。
  正しい時計での一致する測定、またはさらに新しい有効な測定を要求する。
- 未反映または確定済みの結果と矛盾する quota / billing の終了報告は発信元が実際に
  保持した Pool または budget だけに適用。別 Pool を名指ししても当該 Pool を停止しない。
  通常の終了報告の再送は二重制限にしない。矛盾は要照合で、新しい Task 履歴に混ぜない。
- 予約失敗は全件なし。commit 応答喪失は同一 spec / Attempt / Reservation のみ再読し、
  pending または settled の確認にとどめ、起動権を再発行しない。不明なら hold。
  再起動後は `sweep` / `recover`。未開始の独立証明を持つ明示取消だけ unused、
  起動済みは used。不明開始・欠番・未封印・旧矛盾は保留。PID 不在や時刻だけで解放しない。
- 後続は明示 Ticket + previous + 現行の根拠が必須。session / checkpoint があれば
  #37 が照合した native resume、または封印済み checkpoint と人手承認の handoff。
  根拠のない fresh リトライを禁止。実測した同じ枠の回復、明示された中断後の人手判断、
  candidate の失敗検証付き repair を区別。Safety・Unknown・認証失効は自動再キューしない。

## 復元と実行条件

- 再オープン時には exact schema、全行の世代別 digest、変更履歴の連鎖と外部 Position の
  **祖先一致**、Domain replay、Gate/Journal/Quota/dispatch の binding と unit 集合を確認。
  同世代・大きい revision でも別分岐なら停止する。通常書込時は変更行のみ再計算する。
- Controller は全 writer と外部実行元を fence し、独立に最新の
  `{generation, revision, root}` を保全する。`backup` は SQLite online backup と
  再オープン・照合、`restoreBackup` は digest と最新 Position を照合して新規パスに限る。
  backup 自身を「最新」の唯一の証明にしない。元と復元先を同時に稼働させない。
  この検査は信頼された専用領域の部分復元等の検出であり、DB と外部証明の両方を書ける
  管理者に対する署名ではない。実運用の fence / 外部証明保管・移行は別の承認対象。

## 合成試験

Node 24.12+。空の HOME と一時 TMPDIR、実 CLI を拒否する PATH を使う。実サービス不要。

```sh
node --test test/v2-scheduler.test.ts
node --test --test-concurrency=1 test/integration/supervisor-adapter.test.mjs test/integration/supervisor-sqlite.test.mjs
npm run typecheck
npm run lint
npm run build
git diff --check
```

専用テストは実 SQLite 接続と別プロセスによる共有残り1枠、commit 直前・直後の終了、
応答喪失、起動境界の失効、未 ACK、遅延矛盾、復元、明示的な再キューと handoff を含む。
第2段階の追加統合・独立再現は保存された検証専用 tree のテストのみを一時 checkout に
重ねて実行し、製品 tree には混入させない。Linux 固有の既知の失敗54件と macOS 専用の
skip 24件は基準とテスト名で比較する。macOS の完走は別に確認し、Linux で代替しない。
