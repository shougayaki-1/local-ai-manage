# 共通ドメインモデル

永続 ID は原則 UUID。外部システムの安定 ID は別列に保持して一意制約を設ける。時刻は UTC、保存 timestamp は epoch ms、provider 固有の単位は境界で変換する。すべての更新は actor、理由、request ID、revision と audit event を同一 transaction に記録する。

| Entity | ID、関連、永続化する値 | 状態と責務 |
| --- | --- | --- |
| Project | UUID、`host + repositoryId` 一意。clone/Git common dir identity、base ref、policy revision、並列数、許可する Agent/Provider/Account/認証プロファイルと既定ルート | enabled / paused / disabled。観測と実行所有権は別管理 |
| Issue | Project + GitHub Issue 番号一意、外部 Issue ID、依存、対象 PR、観測日時、正規化 metadata、権限付きルート上書きと revision | observed / eligible / ineligible / unknown。表示用の実行状況は Task から導出 |
| Task | UUID、Issue FK、generation、stage、優先度、意図、最新 Checkpoint FK | 同 Issue の active generation は一つ。複数 Attempt の進捗、有限 repair、停止理由を保持 |
| Attempt | UUID、Task FK + 連番、Worker/Agent/Account/認証プロファイル FK と世代、RunSpec、起動と観測された model/effort、終了分類・診断の出典 | reserved → launching → running → succeeded / failed / interrupted / reconcile_required |
| Agent | UUID、kind、adapter/protocol version、検出 binary identity と Capability revision、観測時刻 | available / unavailable / unknown。操作・値の組を評価 |
| Provider | UUID、backend 種別、接続先と契約境界、利用枠 topology revision | enabled / disabled。Agent と多対多 |
| Account | UUID、Provider FK、確認済み主体・組織/ワークスペース・課金 scope、alias。複数の Agent/認証プロファイルから参照 | active / disabled / unknown。契約と model/effort 観測の scope |
| 認証プロファイル | UUID、Agent/Account FK、認証方式、管理 instance・保存先 namespace、外部資格情報参照、identity 世代、最終照合 | authorized / expired / denied / unknown。秘密を取得・保存せず、identity 変更は新世代として扱う |
| Quota Pool | UUID、Provider と契約所有者、公式 pool ID、scope/window 定義、版。Account と多対多 | verified / unknown / disabled。実測 Quota と独立させ、同一 pool の複数プロファイルで枠を分割しない |
| Model | Provider + namespace + model ID、Account/認証プロファイルごとの対応・観測、alias 解決 | available / unavailable / unknown。指定・起動・実効を区別 |
| Effort | Model/adapter/version ごとの値 ID または提供元の設定 tuple | explicit / provider_default / unsupported / unknown。別 Agent へ同名値を自動変換しない |
| Session | UUID、Agent/Account/認証プロファイル ID・世代/Worktree identity、opaque native ID、保存先 namespace、生成 Attempt | active / resumable / invalid / unknown。同じ scope でのみ native resume 可能 |
| Checkpoint | UUID、Task/Attempt、commit/base/tree/diffDigest、artifact hash、Worktree identity、残作業、policy revision | sealed / superseded / invalid。先頭は atomic pointer。生 transcript を他 Agent へ渡さない |
| Quota | Quota Pool FK + 適用 scope + window ID、観測/有効期限/回復予定、出典 | available / limited / unknown / stale / unavailable。budget と利用枠を独立表示 |
| Reservation | UUID、Task/Attempt/Worker、取得資源、owner epoch、fence、時刻、起動 receipt | reserved / launching / active / reconciling / released。期限は調査開始の契機 |
| Approval | UUID、Project/Issue/Task、操作とカテゴリ、immutable binding、actor/source、期限、scope、policy revision | pending / granted / rejected / stale / revoked。照合成功時だけ有効 |
| Verification | UUID、Attempt/Checkpoint、toolchain/policy revision、check ID、結果、sanitized artifact | pending / running / passed / failed / blocked。コード・環境更新時は再検証 |
| Pull Request | UUID、Project/Issue、publish intent key、head/base ref と SHA、remote PR ID/番号 | intended / pushed / draft / review / merged / closed / reconcile_required |
| Worker | UUID、host ID、boot identity、supervisor instance、supported adapters、capacity、観測時刻 | online / draining / offline / unknown。heartbeat は実行資格の証明に使わない |

## Task と表示

```text
queued → reserved → running → verifying → approval_required → publishing → review → completed
             ↘ reconcile_required         ↑                   ↘ reconcile_required
running / verifying → quota_wait / paused / blocked / failed → queued（許可された再試行）
verifying → running（修復予算内）   verifying → publishing（必須承認が充足）
```

予約と Attempt 作成を同時に行い、終了証跡と資源解放も同時に記録する。失敗や中断後は新しい Attempt を作り、同一 session を再利用したかを記録する。Pause/Disable は dispatch 意図として保存し、稼働中の Attempt は終了または別操作で中断する。Review は Draft PR の確認済み実体がある場合。Completed はマージやプロジェクトで承認された完了条件の観測後。閉じた Issue だけで実装・検証完了にしない。

API は安定 ID を返す。GUI 用の日本語 catalog で queued/reserved → 待機中、running/verifying/publishing → 実行中、quota_wait → 利用上限、paused → 一時停止、approval_required → 承認待ち、failed → 失敗、review → レビュー待ち、completed → 完了、blocked/reconcile_required → ブロック中、unknown → 不明とする。理由と時刻、予定再開と実復旧、unknown と unavailable は別フィールドにする。content_safety、copyright_filter、unknown_agent_error は利用枠待機に写像せず、要確認の理由と保全参照を返す。 [異常終了](agent-failures.md)
