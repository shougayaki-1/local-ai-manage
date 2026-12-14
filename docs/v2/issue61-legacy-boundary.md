# #61 の旧 Controller と実行権限を分ける

`planIssue61Legacy` はオフラインで次の確認点を選ぶだけで、どの結果も `launch: blocked`。
実行、状態変更、認証、停止、起動権限の発行は行わない。入力は信頼済みの管理側から取得した
Registry、保守前の handoff、保存済みの現行 handoff、稼働中の ControllerView と観測時刻、
対象だけの Pause 要求と同じ requestId の最新 ACK。スナップショットを起動許可へ流用しない。

- `controller_unverified`：既存画面に接続できない、読取不能、停止中、30秒以上前の観測。
  保存状態やロック、PID 不在、再起動予定、復旧計画で代用しない。ロックやソケットを削除せず、
  他 repo を巻き込む復旧・再起動を自動実施しない。`unknown`、`target_mismatch` は対象・構成を再照合。
- `pause_target` / `verify_target_pause` / `drain_target`：対象だけの要求と現在の適用状態を照合。
  保存 ACK と実行終了は別。進行中は終了まで保持し、処理後の ACK と全 activeJobs を照合する。
- `preserve_other_jobs`：他 repo に稼働あり。`maintenance_required`：対象以外の委任先がないため、
  空の handoff にはできない。いずれも他の仕事を中断しない。
- `exclude_target_and_reload` / `reload_required`：保守承認後の候補。保存ファイルとメモリ上の対象は別。
  前者から対象だけを外しても、稼働中の Scheduler には反映されない。再読込・再起動は別承認。
- `independent_proof_required`：保存・読込の両方から対象が外れた場合も、別の起動・再起動経路、
  孤児を含む全子孫、未確定の外部操作、整合バックアップと復元、対象 repo ID・移行 ID・epoch・
  証跡を指定した人の移管承認が別途必要。新しい DB に v2 の所有者を登録するだけでは代替できない。

再現：`node --test test/v2-self-host-issue61-legacy.test.ts`。v1 は実 Controller/Scheduler と合成派遣、
v2 は別の一時 SQLite Gate と合成観測・承認。実際の両系の排他や Mac の試験ではない。
