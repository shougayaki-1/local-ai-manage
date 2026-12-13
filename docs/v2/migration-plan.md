# 永続化・移行・ロールバック

#36 の原子的な予約と復元は [Scheduler の統合専用 SQLite](scheduler.md) を参照。既存 DB の変換・本番切替は含まない。

## 保存方式の決定

| 観点 | v1 JSON / Journal | v2 SQLite WAL |
| --- | --- | --- |
| 原子性 | Controller/予約等に fsync と rename、Worker state は temp + rename。複数ファイル間を journal と再照合で保護 | 予約・資源・Attempt・audit・outbox の書き込みを一つの transaction にする。Git/プロセス/GitHub は引き続き別途照合 |
| 排他 | writer lock・repo 別 dispatch lock・admission lock と topology fingerprint | 単一 daemon と `BEGIN IMMEDIATE`、FK、一意制約、資源別予約の計数。外部 writer の排他は別途明示 |
| 復旧 | private snapshot と attestation、offline rotation / resume | 起動時 journal 照合、schema revision、整合 backup と import receipt。旧状態を別置きして検証 |
| 運用 | ファイルを個別に追跡可能。整合したコピーには quiesce が必要 | ローカルディスクで WAL、`synchronous=FULL`、`foreign_keys=ON`、有限 busy timeout。WAL サイズ、checkpoint、空き容量、backup を監視 |

v2 は SQLite WAL を採用する。Node 24.12 の `node:sqlite` を候補として、固定 runtime と SQLite build を spike で確認する。同期処理は短い transaction に制限し、外部 IO は transaction 外に置く。長いバックアップ・検査は API を妨げない別 lane で行う。共有ファイルシステム上の DB や DB ファイル単体のコピーに依存しない。オンライン backup か writer 停止後の完全なコピーを用い、別場所で復元検証する。所有者限定の state directory に DB・WAL・SHM・backup を置く。 [SQLite WAL](https://www.sqlite.org/wal.html) · [SQLite Online Backup](https://www.sqlite.org/backup.html) · [Node.js 24.12 SQLite](https://nodejs.org/download/release/v24.12.0/docs/api/sqlite.html)

## 実行権限の台帳

1. 同じ transaction で Project/Issue、Worktree、repo/host slot、pool、現在の pause/revision/owner epoch を再確認し、Reservation・Attempt・起動 intent を記録する。一意インデックスで同じ Issue/Worktree の生きた予約を防ぎ、集約枠は transaction 内で判定する。読取結果が古ければ commit しない。
2. Worker supervisor が fence 付き intent を取得し、子の実行を解放する前に boot identity、起動時刻、プロセスグループ、管理下の実行 ID を永続化する。実装時に副作用前に acknowledgement を要求する起動ゲートを検証する。commit 直後・spawn 直後・最初のイベント前の crash を別々に試験する。
3. 新起動時には同一 supervisor から受け取った照合済み終了 receipt または管理下の OS 境界と外部結果を照合する。PID 再利用、親の死亡、孤児、観測不能、Worktree 変更、未確定の push/PR は quarantine。lease/lock TTL、heartbeat、PID 不在のいずれか単独で再取得しない。不明時は人が対象と証跡 fingerprint を確認し、復旧操作を記録する。旧 witness を破棄せず新 epoch を発行する。
4. GitHub 公開は Issue generation ごとの固定 publish key と安定 head ref を使う。push 前に期待 remote head を検査し、未検証な既存 head を上書きしない。PR 作成前に repo/head/base と既存の管理 marker、PR ID/SHA を照合する。応答喪失時は同じ key で再照会し、重複・不一致・検索不完全なら停止する。API 呼出しと DB 更新の組を exactly-once と仮定しない。

## 段階とゲート

1. **保存**。v1 の controller、scheduler、dispatch journal、worker state/current/humanWaiting、grants/review、recovery/quota、Git refs/worktree metadata、native session の参照を、読み取り専用の移行元として列挙。importer は秘密や raw transcript を複製せず必要な参照のみ保持する。旧認証が確かな Account/認証プロファイルと結び付くまでは、旧 native session を保全したまま自動再開を保留する。破損、未知 schema、symlink、取得中の更新は fail closed。オフライン import 時に hash manifest と変換件数、入力バージョン、未解決項目を記録する。
2. **変換**。controller の Pause/Disable と receipts → prefs/event、scheduler/dispatch → reservation reconciliation、current/parked → Task/Attempt/Checkpoint、grants/review → approval provenance、recovery quota → 保守的な legacy pool gate、検出済み PR → linked external record。旧 v1 利用枠は対応が公式に確定するまで範囲を絞り込まない。旧承認は digest・カテゴリ・actor・操作・policy が同一のときだけ有効候補、その他は stale とし再承認。import key を決定的にし、同じ入力を二度流しても増殖しない。
3. **影運用**。別 state/port/資格情報 scope で read-only projection を比較する。専用の synthetic repo で v2 実行と rebuild/restart の fault injection を行う。Issue #14 の v1 backlog gate を維持。v1 管理 repo と同じ Issue を v2 に同時割当しない。
4. **明示切替**。所有者承認後の保守枠に v1 を Pause → drain し、launchd の再起動経路も担当者が停止確認する。unresolved 予約、古い children、未確定 PR を照合し、整合 backup を取る。移行先は最初は Pause。repo/Issue ownership を一意に切り替え、v1 へ再流入する label/経路を閉じた事を確認して v2 を Resume。snapshot と private receipts を保全する。
5. **ロールバック**。v2 dispatch を止めて drain/reconcile し、v2 の新規 commit/PR、承認、利用枠更新、未完了実行を一覧化する。v1 が理解できる差分は明示的な import と照合を経て引継ぎ、別 Agent の session や曖昧な副作用は人間判断まで保留する。保存した v1 artifact/config/state を別先で復元し、同一 repo の v2 所有権を解放してから v1 を Pause 付きで戻す。PR や履歴を消去して戻さない。

## 実装 Issue と並行開発

[#14](https://github.com/shougayaki-1/local-ai-manage/issues/14) が全体ロードマップ。#17〜#21 はその子で、下表の前提を GitHub の blocked-by にも登録する。各親の完了は配下の受入確認を含む。#16 の GUI fixture 作業は現行スコープを維持する。

| 親のまとまり | 前提 | 統合の受入 |
| --- | --- | --- |
| [#17](https://github.com/shougayaki-1/local-ai-manage/issues/17) | [#15](https://github.com/shougayaki-1/local-ai-manage/issues/15) | 基盤4件の受入と v1 import・原子的な予約・許可ルートの統合 |
| [#18](https://github.com/shougayaki-1/local-ai-manage/issues/18) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 5 Adapter を並行実装し、実行経路の統合基準は Codex parity。実アカウント解禁には公式対応版・認証/課金・Worker 隔離を別に確認 |
| [#19](https://github.com/shougayaki-1/local-ai-manage/issues/19) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | Supervisor・Quota・Scheduler・Session Recovery・GitHub Publication の5件。fake ports で個別確認と障害試験を先行 |
| [#20](https://github.com/shougayaki-1/local-ai-manage/issues/20) | [#16](https://github.com/shougayaki-1/local-ai-manage/issues/16)、[#27](https://github.com/shougayaki-1/local-ai-manage/issues/27)、[#28](https://github.com/shougayaki-1/local-ai-manage/issues/28)、[#35](https://github.com/shougayaki-1/local-ai-manage/issues/35)、[#36](https://github.com/shougayaki-1/local-ai-manage/issues/36)、[#37](https://github.com/shougayaki-1/local-ai-manage/issues/37) | #16 の fixture レビューと、Account・Codex・GitHub Publication・Scheduler・Session Recovery の統合。詳細 API は fixture から先行可能 |
| [#21](https://github.com/shougayaki-1/local-ai-manage/issues/21) | [#15](https://github.com/shougayaki-1/local-ai-manage/issues/15)、[#20](https://github.com/shougayaki-1/local-ai-manage/issues/20)、[#24](https://github.com/shougayaki-1/local-ai-manage/issues/24) | 所有権の子 Issue は独立着手。UI 統合後の canary、drain と所有者承認、保全と rollback の演習 |

| 独立実装単位 | 親 | 直接の前提 | 受入条件 |
| --- | --- | --- | --- |
| [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) Domain Model | [#17](https://github.com/shougayaki-1/local-ai-manage/issues/17) | [#15](https://github.com/shougayaki-1/local-ai-manage/issues/15) | 状態の遷移ガード、カテゴリ別 binding、Safety/Error と Quota の分離、互換性テスト。DB、プロバイダー、GUI から独立。 |
| [#25](https://github.com/shougayaki-1/local-ai-manage/issues/25) SQLite Storage | [#17](https://github.com/shougayaki-1/local-ai-manage/issues/17) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 一意制約と二重予約、並列 transaction、クラッシュ・復元・同一 import の再実行、fail closed を fixture で検証。 |
| [#26](https://github.com/shougayaki-1/local-ai-manage/issues/26) Project Registry | [#17](https://github.com/shougayaki-1/local-ai-manage/issues/17) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 別 repo や未知 command/profiles の拒否。権限変更時は launch/publish 前に再確認。CareRecord policy を分離。 |
| [#27](https://github.com/shougayaki-1/local-ai-manage/issues/27) Account Manager | [#17](https://github.com/shougayaki-1/local-ai-manage/issues/17) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 同じ提供元の2アカウント混線防止、認証失効・identity drift、秘密の非保存と他アカウントへの無自動切替。fake credential backend で独立検証。 |
| [#28](https://github.com/shougayaki-1/local-ai-manage/issues/28) Codex Adapter | [#18](https://github.com/shougayaki-1/local-ai-manage/issues/18) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 保存 Worktree と Session の継続、異なる profile の拒否、auth/quotas/error、回帰と mock。 |
| [#30](https://github.com/shougayaki-1/local-ai-manage/issues/30) Claude Code Adapter | [#18](https://github.com/shougayaki-1/local-ai-manage/issues/18) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 対応する2プロフィールの分離を test、Console の API key なしの分離を仮定しない。推論強度/Quota の unsupported 明示。 |
| [#29](https://github.com/shougayaki-1/local-ai-manage/issues/29) Antigravity Adapter | [#18](https://github.com/shougayaki-1/local-ai-manage/issues/18) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | Safety、Copyright、retry exhausted の分類 fixture、Worktree/参照保全、モデル変更や自動再送なし。profile 分離未確認時は単一管理経路。 |
| [#31](https://github.com/shougayaki-1/local-ai-manage/issues/31) OpenCode Adapter | [#18](https://github.com/shougayaki-1/local-ai-manage/issues/18) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 同じ server scope で active account を並行切替しない。選択後 drift、環境キー優先、provider エラーと resume/cancel を検証。 |
| [#33](https://github.com/shougayaki-1/local-ai-manage/issues/33) Local LLM Adapter | [#18](https://github.com/shougayaki-1/local-ai-manage/issues/18) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | loopback の許可済みモデルのみ、cloud/pull への自動切替なし、context/overload と quota の分類、fake HTTP で検証。 |
| [#32](https://github.com/shougayaki-1/local-ai-manage/issues/32) Worker Supervisor | [#19](https://github.com/shougayaki-1/local-ai-manage/issues/19) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 子孫が残る終了、PID 再利用、起動前後 crash、実行権の奪取禁止、合成 Worker で確認。 |
| [#34](https://github.com/shougayaki-1/local-ai-manage/issues/34) Quota Manager | [#19](https://github.com/shougayaki-1/local-ai-manage/issues/19) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 複数 Account/Agent の同一共有枠、独立枠、短期/週間、reset 不明、Safety を quota に混同しない。fake clock/port で検証。 |
| [#36](https://github.com/shougayaki-1/local-ai-manage/issues/36) Scheduler | [#19](https://github.com/shougayaki-1/local-ai-manage/issues/19) | [#25](https://github.com/shougayaki-1/local-ai-manage/issues/25)、[#26](https://github.com/shougayaki-1/local-ai-manage/issues/26)、[#27](https://github.com/shougayaki-1/local-ai-manage/issues/27)、[#32](https://github.com/shougayaki-1/local-ai-manage/issues/32)、[#34](https://github.com/shougayaki-1/local-ai-manage/issues/34) | 二重起動・race、停止時 drain、Quota 回復と Account 切替禁止、fake adapter で検証。 |
| [#37](https://github.com/shougayaki-1/local-ai-manage/issues/37) Session Recovery | [#19](https://github.com/shougayaki-1/local-ai-manage/issues/19) | [#25](https://github.com/shougayaki-1/local-ai-manage/issues/25)、[#32](https://github.com/shougayaki-1/local-ai-manage/issues/32) | 異なるアカウント・世代の native resume 拒否、孤児・不明開始、Safety/Unknown で保持と手動確認、無条件 retry 禁止。 |
| [#35](https://github.com/shougayaki-1/local-ai-manage/issues/35) GitHub Publication | [#19](https://github.com/shougayaki-1/local-ai-manage/issues/19) | [#23](https://github.com/shougayaki-1/local-ai-manage/issues/23) | 応答喪失、二重公開防止、差分変更と stale approval、人間だけがマージ。fake GitHub/storage ports で独立開発し統合時に SQLite と照合。 |
| [#24](https://github.com/shougayaki-1/local-ai-manage/issues/24) v1/v2 Execution Ownership | [#21](https://github.com/shougayaki-1/local-ai-manage/issues/21) | [#15](https://github.com/shougayaki-1/local-ai-manage/issues/15) | 同一 repo の同時実行排除、旧 Worker 再起動・孤児・ラベル誤投入・切替中断と逆方向 rollback を無害な fixture で検証。 |

### 着手順と統合ゲート

- #15 の設計確定後は Domain Model と Execution Ownership を並行。Domain の versioned ports と fixture が使える段階で各基盤、Adapter、Supervisor、Quota、Publication が別々に開発できる。Scheduler と Session Recovery は永続化や Supervisor 等の前提が揃ってから統合する。
- Adapter 側の unit/contract は fake port で先行し、実プロファイルを使う接続試験は Account Manager と Worker Supervisor の隔離境界を通す。Publication/Quota の実永続化は SQLite 版の port と統合して検証する。
- Acceptance の順は #16 fixture → #20 runtime 用の合成データ統合 → #21 canary/rollback。既存 v1 の実行許可は付与せず、`codex:blocked` の backlog を維持する。実稼働を許可する判断は ownership、対象 repo、認証・課金、停止・rollback を含む別の明示承認で行う。
