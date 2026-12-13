# v2 最終設計レビュー

## 採用する Agent 統合

Capability は操作と適用範囲（adapter/binary/protocol の版、認証プロファイル世代、Provider、モデル）を組で管理する。文書記載、ソース・生成スキーマ確認、ハンドシェイク実測、実動作検証を証跡上で区別する。実行・再開・中断などの操作は、対象範囲で必要な実動作を確認できた場合に解禁する。対象の版・認証・モデル変更時は再検証する。

| 統合 | 採用経路 | 根拠と後続の解禁条件 |
| --- | --- | --- |
| Codex (#28) | Codex App Server、stdio と対象版の生成型 | CLI 0.172.0 の生成スキーマで thread/turn、account、rate limits を確認。実行時の資格情報分離、利用枠の意味、再開・介入・中断は対象版で実測する。v1 exec JSONL は互換検証用 |
| Claude Code (#30) | 公式 Claude Agent SDK | SDK 型と CLI 2.1.228 を調査。SDK 経由のプロファイル分離、実効 effort、課金制御、再開・中断を実測する |
| Antigravity (#29) | ACP と公式 CLI のモデル・利用枠観測 | 公式資料を確認。対象 CLI の実行、ACP の再開・中断完了、Safety/Copyright 診断は要実測。プロファイル分離を証明するまで管理環境ごとに単一経路 |
| OpenCode (#31) | ACP | v2.2.5 で initialize の応答と隔離した CLI のセッション再開を確認。ACP の再開・中断完了、認証選択の drift と server/state 分離は別に実測する。常駐サービスの暗黙起動を防ぐ |
| Ollama (#33) | loopback の直接 HTTP で推論、OpenCode ACP で編集 | Ollama 0.40.19 と OpenCode でローカル推論、ローカル限定ポリシーによるクラウドモデル拒否、実効コンテキストの差を観測。エンドツーエンドの制約、負荷・停止分類を版別に検証する |

証跡は Agent Protocol 調査（ローカル `8bbf0df`）、[Local LLM spike](https://github.com/shougayaki-1/local-ai-manage/commit/51f2a6f) と [並行処理監査](https://github.com/shougayaki-1/local-ai-manage/commit/1c32355) を参照。各製品の文書上の対応範囲は [Capability Matrix](agent-capabilities.md) に記録する。

## 資源と実行権限

- Provider、Account、AuthProfile、QuotaPool は独立 ID。確認済みの契約で複数 Account に適用される全 Pool を束縛する。Safety/Copyright/Unknown による停止、課金停止、Quota、機械容量、コンテキスト超過は個別に記録する。
- Machine Capacity はホスト単位。初期のローカル推論枠は 1。許可済みのモデル Digest、実効コンテキスト長および予約の有効性を開始前に照合する。ローカル経路ではクラウド振替や自動 pull を拒否する。追加課金や経路変更には別途明示許可が必要。
- Native Resume は同じ Agent/Account/プロファイル世代・保存 namespace・Worktree に束縛する。Handoff は明示許可と sealed Checkpoint を用い、新しい Attempt/Session を取得する。秘密と会話履歴は転送対象外。
- Pause/Disable を予約時と起動直前に確認する。停止要求、Agent のターン完了、Supervisor による実終了確認は異なる証跡。予約期限は照合開始の契機。終了や副作用が不明なら枠と Worktree を保持する。
- Agent の完了通知を保存した後、親の独立検証に進む。検証と現行のカテゴリ別差分承認を公開直前に再照合する。実行 Credential と公開権限は別境界。

## 安定性と受入条件

| Issue | 確定した境界 |
| --- | --- |
| #23 | fake clock、明示的な完了通知、revision による状態更新と attempt 内 sequence、観測時刻とイベント時刻、失敗注入が可能な共通契約 |
| #25、#36、#42 | 予約と状態は永続 commit 成功後に公開。CAS・予約・outbox の短い transaction から外部処理を分離し、保存失敗・並行競合を試験 |
| #20、#25、#32、#41 | 整合した snapshot と読む側の観測時点を使い、正当な並行更新を棄却する競合を除く。真に未来の値は拒否。進捗は背圧で制限し、完了・権限・異常終了の通知を保持 |
| #29、#31、#33 | 実測 capability と対象環境ごとの安全条件を満たした経路だけを有効化 |
| #39、#40 | v1 テストの不安定性を個別に追跡。#39 は Scheduler/Telemetry、#40 は Producer のバンドルと入れ子テスト。#41・#42 は実行時の挙動として独立して検証 |

SQLite、Supervisor、Scheduler、GUI、本番 Adapter の適合は後続 Issue の受入条件で確認する。
