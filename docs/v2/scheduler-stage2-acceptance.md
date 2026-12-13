# #36 Scheduler: 第2段階の接続契約・受入計画

実装は #26 / #27 / #34 の正式統合と承認後。#25 / #32 は `2abc74f` に統合済み。
本書は予約プロトコル案と受入条件であり、Scheduler・本番接続・自動マージを追加しない。

## 権限と観測の合成

- #26 は stable Repository ID と Project / Issue の現行 policy revision、許可ルート、正規化 clone / Worktree、差分、launch / publish の別々の承認条件を供給する。Issue 由来の override は管理者の許可集合を広げない。
- #27 は選択された単一 Account / Agent / AuthProfile の世代、namespace、確認済み identity / billing scope、鮮度付き観測を供給する。ログインは公式手段用のポートへの明示操作だけ。expired・drift・unknown で別アカウントに切り替えない。
- #34 は verified topology から対象 Account / Route の全 Quota Pool を解決する。残数や連続429は観測を意味し、予約成功や quota 回復の証明ではない。保留・未知・Safety・Spend は分類のまま伝播させる。Account 側の観測 projection と数値容量の確認は別物。単一の正規化済み provider/pool/topology/sequence に照合し、予約時と起動時に同じ全観測を照合する。食い違い・欠落は保留し、残枠を推定しない。正規化済みの制限・不明観測を先に共有枠へ反映し、別 Account の同じ古い観測も先に進ませない。
- `DispatchFacts` は上記権限と既存の Gate、Capability、Task、Approval、Worktree / Diff 照合を満たす場合にだけ組み立てる。予約用の観測で起動権限を代用せず、権限・期限・binding を副作用の直前に再確認する。古い projection を再利用しない。
- #37 は後続方式と保存証跡の照合まで。Scheduler に渡すのは判定と根拠であって、requeue / cancel / start の呼び出し権限ではない。旧Attemptの証跡が未処理・矛盾、あるいは Gate 未確認なら同じ repo の新規実行を保留する。

## 永続化と排他

1. 長時間の Git / provider / machine 観測は repo admission の外で行う。短い admission 区間内では取得済みスナップショットの revision / 鮮度、Project Pause/Disable、ownership / fence を再照合する。古い観測は解除して取り直す。短い区間でも SQLite ライター待ちがあるので、quota transaction 後に Account の認証・世代と Project 条件を再読し、commit 後の時刻で鮮度を確認する。
2. Project/Task の確定 binding と一意な Attempt / Reservation ID を用意する。同一要求では同一キーを再使用し、同じ ID に異なる scope / route / fence を割り当てない。
3. 全 applicable pool と spend budget の確認 / 予約を一つの durable quota transaction で行う。repo が違っても同じ物理枠で直列化する。成功者だけ既存 Gate に枠を要求し、Gate が払い出した run ID を quota 側の準備済み intent に一度だけ束縛する。admission はリポジトリ単位であって、共有枠の排他に代わらない。
4. 全予約を同一DBで atomic にできない間は、先行する枠予約を exact durable intent として残し、続く Domain/Gate への接続成功を照合してから起動する。未解決の予約は資源を消費したまま保留。タイムアウトで解放したり別 ID を採番して新規実行したりしない。未開始の独立証明がある取消だけ補償できるようにする。二つの DB の同時 commit は仮定しない。現在の別DBは合成接続の証明。#36の実装前に、既存 migration-plan の同一 transaction 要件を満たす統合方法を決める。製品で二段階の失敗保留方式を選ぶなら、同等の安全条件・復元設計・移行互換性をレビューして承認を取る。
5. externally visible な状態、SSE、spawn は確定した commit から進める。commit 応答喪失は committed/absent/unknown を読み直し、unknown は hold。反映前に publish しない。長い I/O・終了待ちは lock 外で行い、二重起動防止は既存 Gate + Worker Supervisor に委ねる。
6. 再起動は未完の intent、Domain/Gate 状態、Supervisor Journal を照合する。独立終了確認、Domain release、Gate receipt/confirm を満たす前に枠を解放しない。短期・週次 refresh は観測の更新であり pending hold の削除ではない。復元は Domain / Gate / Supervisor / quota の対応する世代を照合してから admission を再開する。quota DB が欠落・差し替え・不整合なら空の台帳を自動生成しない。先行 hold と後続 LaunchIntent の結合を確認できない要求は隔離する。Quota 回復後も pause / 従来の承認 / owner / repo 履歴を確認する。

## 優先受入シナリオ

| 場面 | 合格条件 |
| --- | --- |
| 2 repo / 2 Account / 2 Agent が同じ提供元共有枠の残り1を同時要求 | 独立接続で同時に試し成功は1つ。短期・週次の全枠を一括消費。負け側の部分予約・spawnは0 |
| 共有枠を使い切り、独立枠にも1件投入 | pool が独立なら進行する。共有枠に留まる Task を他アカウントへ自動振替しない |
| 有効期限直前、短期 reset、週次上限、429、時刻補正 | 同じ事実の再読で残枠を復活させない。最も遅い確定ゲート、未知の reset は有効な新観測まで保留。Safety と Unknown は別分岐 |
| quota transaction 中失敗 / commit ACK 喪失 / Domain 予約の前後で停止 | 途中状態を外部公開しない。未確定は再読、確定済み枠は二重計上なし。起動は全 durable record 確認後のみ |
| Gate bind 直前に Disable、profile rotate、scope / diff 変更 | 古い許可で spawn しない。bind後に応答を失っても次のAttemptを作って補完しない |
| Worker 起動済みで応答喪失・再起動・旧Attempt矛盾 | 二重起動なし、不明はhold。旧Attemptへの遅延証跡を現在のTaskへ適用しない |
| 長い Git / 証跡読み取りと並行 admit・停止 | lease 固定時間の競合だけで false blocked にしない。drain と既存 reconcile 境界を保つ |
| commit 前後に status/SSE を読む | #42: 未保存の active job を見せない。#41: 読取中の新しい正常観測を誤って未来時刻扱いせず、改ざん・I/O queue 洪水は拒否 |

#42 は #36 の commit→状態反映、admission 保持範囲、競合テストと対応する。
#41 は #20 の snapshot/SSE の観測時刻・鮮度および別途 Worker telemetry の backpressure 受入に残す。
今回の契約は時刻を一貫させるが、既存の GUI/telemetry 実装の修正を主張しない。
