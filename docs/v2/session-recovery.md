# Session Recovery（#37）

[実装](../../src/v2/session-recovery/index.ts) は証跡の復旧と、次の Attempt で使う継続方法の提案を分離する。いずれも Worker の起動、再キュー、Worktree の操作、公開、所有権移管を行わない。v1、本番のプロセス、実アカウントに接続しない。

## 1. 起動結果が分からない場合

`reconcileSession({ deps, supervisor, journal }, intent, audit, feed?)` には [Supervisor](worker-supervisor.md) と同じ依存先を渡す。SQLiteExecutionStore を Domain/Inbox とし、その ledger に `supervisorChecks` を組み込んだ Gate、SQLiteSupervisorJournal、全 writer 共通の repo admission を用いる。別の DB を一つの transaction とみなさない。

1. 受信前に引数をコピーする。登録済み Attempt・Gate Run・Journal の完全な LaunchIntent、Project の canonical repo を照合する。意図の未登録、bind 前で証跡なし、起動判断不明なら保留。欠損行を新設せず、既存の不可逆な取消手順を使う。保存済みの起動許可は再発行しない。
2. Supervisor.recover でプロセスと外部結果を独立照合し、保存済み通知を再送する。復旧元の読取は admission の外。認証済み親ポート RecoveryFeed は同一の intent、boot、Supervisor、nonce、PID・PGID のチャネルから取得した正規化済みの起動 receipt、最初の欠番一件、または親が封印した Checkpoint を返す。Agent にこのポートを渡さない。終了証明は供給できない。
3. sequence は Journal の位置ではなく Domain の lastSequence + 1。生存する [Adapter](codex-adapter.md) なら同じ run の replay(cursor) を使い、末尾では同じ completion を照合する。切断後は保持済みの信頼できる復旧元が必要。通信期限・正規化・送信元認証はポートの責務で、情報が無ければ null を返す。再取得できない場合に本文から結果を推定しない。
4. 復旧結果を既存の Supervisor.ingest に提出し、通常の Journal → Inbox → Domain 経路だけを通す。1回に最大16巡。進展の無い場合は保留し、次の照合で永続カーソルから続ける。入れ違いの再送や矛盾は元の Attempt に反映し、過去の報告で現在の Task は変更しない。矛盾後の予約は既存の手動確認条件で止める。
5. Domain が解放済みなら settleOwnedLaunch 後に replay し、Gate receipt、Domain confirmed、Inbox、ACK と保存履歴を再確認する。途中で応答を失ったときは同じ intent を再読取する。settled は証跡の配信完了であって再開許可ではない。Safety 停止も配信自体は完了し得る。未確認の副作用や孤児、矛盾では起動権を発行しない。

## 2. 継続方法を選ぶ場合

`planContinuation({ deps, journal, observe, clock }, { previous, spec, sessionOrigin?, checkpointOrigin? })` は未予約の新しい RunSpec を受け取る。fresh は扱わない。複数 Attempt にまたがる場合の origin は検索キーに限る。作成時の保存履歴、最新の Task、両台帳、Gate receipt と照合する。別 repo、別 Task、別 generation、別 Worktree、旧 owner、未配信・保留中なら提案しない。

`observe` は信頼済みの親が **最新の正確な binding**（前回 intent、Task snapshot revision、次の spec）に対して発行する期限付きの同期観測。要求や Issue の自己申告をそのまま写さない。高価な I/O は事前に行い、権限・認証・実利用枠と観測世代を admission 内で再確認できなければ null を返す。#26 の Project/Issue 権限・差分・Worktree、#27 の本人照合済み Account とプロフィール世代、#34 の全共有枠と支出判定を既存の DispatchFacts に投影する。資格情報、本文、transcript は受け渡さない。元の Session UUID と opaque native ID はローカルの継続操作専用であり外部 status には含めない。

- **native resume**：作成 Attempt で採用された Session、最後の保存イベントまたは resume claim、実測した resumable Session の不変属性を照合する。Agent、Provider、Account、認証世代、namespace、Worktree、model、effort、利用枠、支出経路が一致し、現在の execute と native_resume 両方の実測 Capability が必要。
- **handoff**：明示的な人の承認が当該 binding にあり、現行 Task が指す *採用済みの* sealed Checkpoint と実際の検証済み artifact が全内容一致した場合のみ。差分、policy、権限と引継ぎ先の実行条件を再評価する。新しい Attempt と Session を使い、別 Agent には元の Session を返さない。
- **再キュー根拠**：確定した中断には人の明示判断、Quota には同一経路の実測回復（当該枠の終了通知と既知の reset 以降の新しい観測）が必要。待機経過や既存の予約は根拠にならない。検証失敗の修復は現在の候補と残り予算を Domain が確認する。Safety、Copyright、原因不明、認証・請求異常などは手動照合に留め、Agent や Account を切り替えない。中断した repair を新しい通常実行として扱わない。
- **#36 との境界**：recommend は提案のみ。内部の reserveTask と launchBlock は純粋な試算。Scheduler は根拠と revision、元の Attempt、Pause/Disable、未処理・矛盾、権限・Quota を同じ repo admission 下で再確認し、初めて TaskCommand・実予約・監査を永続化できる。起動直前にも実測し直す。別の admission の内側でこの API を再帰呼出ししない。#36 の実装、継続承認の発行元、本番の復旧アーカイブはこの層の対象外。

## 合成試験

Node 24.12 以上で `node --test test/session-recovery.test.ts`。一時ファイルの SQLiteExecutionStore、OwnershipLedger、SQLiteSupervisorJournal、WorkerSupervisor と合成プロセスを使用する。欠番は Adapter の実際の Evidence.replay から再取得する。起動応答・確認応答の喪失、再オープン、不正チャネル、孤児、未確定副作用、連続再開、旧 Attempt の矛盾、明示 handoff、実測回復、異常分類を含む。既存接続試験は `node --test test/integration/*.test.mjs`。
