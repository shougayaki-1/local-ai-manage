# 永続化・移行・ロールバック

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

1. **保存**。v1 の controller、scheduler、dispatch journal、worker state/current/humanWaiting、grants/review、recovery/quota、Git refs/worktree metadata、native session の参照を、読み取り専用の移行元として列挙。importer は秘密や raw transcript を複製せず必要な参照のみ保持する。破損、未知 schema、symlink、取得中の更新は fail closed。オフライン import 時に hash manifest と変換件数、入力バージョン、未解決項目を記録する。
2. **変換**。controller の Pause/Disable と receipts → prefs/event、scheduler/dispatch → reservation reconciliation、current/parked → Task/Attempt/Checkpoint、grants/review → approval provenance、recovery quota → 保守的な legacy pool gate、検出済み PR → linked external record。旧 v1 利用枠は対応が公式に確定するまで範囲を絞り込まない。旧承認は digest・カテゴリ・actor・操作・policy が同一のときだけ有効候補、その他は stale とし再承認。import key を決定的にし、同じ入力を二度流しても増殖しない。
3. **影運用**。別 state/port/資格情報 scope で read-only projection を比較する。専用の synthetic repo で v2 実行と rebuild/restart の fault injection を行う。Issue #14 の v1 backlog gate を維持。v1 管理 repo と同じ Issue を v2 に同時割当しない。
4. **明示切替**。所有者承認後の保守枠に v1 を Pause → drain し、launchd の再起動経路も担当者が停止確認する。unresolved 予約、古い children、未確定 PR を照合し、整合 backup を取る。移行先は最初は Pause。repo/Issue ownership を一意に切り替え、v1 へ再流入する label/経路を閉じた事を確認して v2 を Resume。snapshot と private receipts を保全する。
5. **ロールバック**。v2 dispatch を止めて drain/reconcile し、v2 の新規 commit/PR、承認、利用枠更新、未完了実行を一覧化する。v1 が理解できる差分は明示的な import と照合を経て引継ぎ、別 Agent の session や曖昧な副作用は人間判断まで保留する。保存した v1 artifact/config/state を別先で復元し、同一 repo の v2 所有権を解放してから v1 を Pause 付きで戻す。PR や履歴を消去して戻さない。

## Issue の照合

| Issue | 今回の調査から追加する受入条件・分割案 |
| --- | --- |
| [#17](https://github.com/shougayaki-1/local-ai-manage/issues/17) | ドメインと Registry、SQLite reservation と import を分割。#17 に FK・一意性・v1 fixture・再 import・schema downgrade 時 fail-closed を追加 |
| [#18](https://github.com/shougayaki-1/local-ai-manage/issues/18) | Codex parity を先行。Claude/OpenCode と Ollama、Antigravity CLI を別子 Issue にし、互換性と auth/請求のゲートを個別に評価 |
| [#19](https://github.com/shougayaki-1/local-ai-manage/issues/19) | quota routing、supervisor/孤児照合、GitHub outbox を分割。reservation の実装は #17 が先行し、他の adapter 完了を待たず fake provider で検証可能 |
| [#20](https://github.com/shougayaki-1/local-ai-manage/issues/20) | #16 のレビュー後、API contract と UI wiring。stale、receipt 重複、権限別 control、差分再束縛を統合検証 |
| [#21](https://github.com/shougayaki-1/local-ai-manage/issues/21) | 先行して disposable canary、後続で切替・rollback 演習。明示承認は別記録。保存 v1 運用経路の停止／再起動設定変更はこの監査の対象外 |

追加 Issue 案は **v1/v2 の dispatch 所有権境界**（#17・#21 の共同前提）、**Worker 実行隔離の実証**（#18 の live adapter 解禁前）、**GitHub 公開とレビューの障害時照合**（#19 の子 Issue）。既存 Issue の本文・ラベルは担当者間で分割が合意された時点で更新する。
