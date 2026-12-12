# v2 アーキテクチャ

[design.md](design.md) を具体化する実装基準案。Node.js 24.12 以上と TypeScript を継続する。Mac 上の常駐 daemon が実行を所有し、GUI を閉じても進む。初期版は単一ホスト、単一状態 writer。遠隔 Worker は別段階とする。

```mermaid
flowchart TD
  API[認証済み API] --> CORE[Orchestrator]
  SOURCE[GitHub Issue observer] --> CORE
  CORE --> POLICY[登録済み Project policy]
  CORE --> STORE[(SQLite WAL)]
  CORE --> HOST[Worker supervisor]
  HOST --> WT[Worktree manager]
  HOST --> AGENT[Agent adapter]
  HOST --> VERIFY[独立 Verification]
  AGENT --> PROVIDER[承認済み Provider Account]
  CORE --> OUT[GitHub review / Draft PR]
  STORE --> VIEW[読み取り用 projection]
  VIEW --> API
```

## 責務と実行順序

- Registry は検証済み GitHub repository ID、origin、clone の Git common dir、許可する base ref、実行環境、検証ポリシーを管理する。登録時の GitHub 表記変更と同名 repo の再作成を区別する。CareRecord のルールは署名または管理者が固定したポリシー版として別配布する。一般プロジェクトの未登録検証コマンドは実行しない。
- GitHub observer は明示キュー、依存、関連 PR、Issue 更新を読む。v1 metadata には互換パーサーを置く。読取失敗や古い観測、曖昧な依存、実行所有者不明はその対象の dispatch を止める。候補抽出と、予約直前の検証を分ける。
- Orchestrator が stage、実効 policy、利用枠、Pause/Disable、予約、再開可否を決める。優先度と安定した順序を維持し、同優先度なら repo 間を巡回する。初期値は各 repo 1 件。Issue、worktree、repo 実行枠、各利用枠の同時使用制限、マシン容量を一度に予約する。
- 開始順は Issue 検証 → 予約 → 固定 base の Worktree → 計画・実装 → 独立検証 → 必要な承認 → 公開直前の再検証 → Draft PR → 人間レビュー・マージ。プロジェクトの policy で必要な場合は実装前の承認も要求する。検証失敗時は上限内の修復のみ。失敗や仕様待ちの保存状態を別 Issue が上書きしない。
- Worker supervisor が Worktree、隔離、子孫プロセス、起動・終了の証跡を所有する。Agent adapter は capabilities、models、auth/quota の取得、開始、イベント、再開、対応時の追加指示と中断を担当する。Adapter へ DB 書込権や GitHub publish credential を渡さない。GitHub gateway は公開 journal と外部照合を担当する。
- Adapter の境界に versioned RunSpec と Event を置く。RunSpec は attempt/fence、worktree identity、固定 base、stage、許可済み Account・認証プロファイル ID/世代・model/effort と capability revision、期限、入力量上限を含む。Event は開始、session 確定、進捗、利用枠観測、結果、失敗、中断を型で区別し、連番で重複排除する。イベントの欠落で正常終了扱いにしない。出力契約は親が検証し、コードの安全性や承認は親が独立して判定する。
- ルーティングは許可済み候補の中で 権限付き Issue 上書き → stage 指定 → Project 既定。上書きは Agent/Provider/Account/認証プロファイルの組として束縛し、Issue 本文から取り込まない。明示された model/effort が使えなければ理由を表示して停止する。自動選択は policy に列挙済みの候補に限る。実行中変更は対応する turn 境界でのみ適用し、Attempt の起動条件を上書きしない。

## GUI との接点

#16 の fixture は独立したまま進める。#20 で versioned snapshot と cursor 付きの認証済みイベントストリームを接続する。履歴保持外の cursor は snapshot 再取得。更新は typed action、request ID、expected revision を受け付ける。接続断と観測の stale を別に示す。権限付きローカル詳細 API と外部 status は別の投影から提供する。会話・ツール実行・ログ・エラー・ローカルパス・Session ID・Account・差分を閲覧権限に従って表示し、秘密情報と非公開の内部推論を除く。 [GUI データ契約](local-gui-data.md)操作の有効性はサーバーが capability、権限、状態で再判定する。

Codex は App Server を採用し、既存 exec JSONL は互換検証に使用する。各統合の解禁条件と並行処理の受入境界は [最終設計レビュー](final-design-review.md) を参照。ランタイム仕様は [ドメインモデル](domain-model.md)、[利用枠と復旧](quota-and-recovery.md)、[セキュリティ](security-model.md) を参照。 [複数アカウントと認証プロファイル](account-management.md) · [Agent 異常終了](agent-failures.md)
