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
verifying → reserved → running（修復予算内）   verifying → publishing（必須承認が充足）
```

予約と Attempt 作成を同時に行い、終了証跡と資源解放も同時に記録する。失敗や中断後は新しい Attempt を作り、同一 session を再利用したかを記録する。Pause/Disable は dispatch 意図として保存し、稼働中の Attempt は終了または別操作で中断する。Review は Draft PR の確認済み実体がある場合。Completed はマージやプロジェクトで承認された完了条件の観測後。閉じた Issue だけで実装・検証完了にしない。

API は安定 ID を返す。GUI 用の日本語 catalog で queued/reserved → 待機中、running/verifying/publishing → 実行中、quota_wait → 利用上限、paused → 一時停止、approval_required → 承認待ち、failed → 失敗、review → レビュー待ち、completed → 完了、blocked/reconcile_required → ブロック中、unknown → 不明とする。理由と時刻、予定再開と実復旧、unknown と unavailable は別フィールドにする。content_safety、copyright_filter、unknown_agent_error は利用枠待機に写像せず、要確認の理由と保全参照を返す。 [異常終了](agent-failures.md)

## Issue #23 の TypeScript 契約

公開面は `src/v2/model.ts`（データ）、`authority.ts`（操作の可否）、`lifecycle.ts`（純粋な状態遷移）、`observations.ts`（観測の受入）、`ports.ts`（依存境界）。`fakes.ts` は合成データで同じポートを検証する。既存の v1 entrypoint とファイル形式は維持する。

| 境界 | 契約 |
| --- | --- |
| Task / Attempt | UUID は型によって区別し、保存後も同じ値で参照する。generation と Attempt 連番は別。予約で Attempt を新設し、修復は現在の Checkpoint に対する独立検証の失敗と残り予算を要求する |
| Reservation | Task / Attempt / Worker / owner epoch / fence / Worktree / RunRoute に束縛する。予約時と、起動権取得を commit した後のプロセス開始直前に Pause/Disable と現在の事実を確認する。期限切れや終了不明は照合待ち。予約、状態更新、イベントは保存成功後に投影する |
| Session / Checkpoint | Native Resume は保存 Session ID、プロファイル世代、namespace、同一 Worktree と実測された対応が必須。Handoff は明示許可、現在の sealed Checkpoint と新しい Attempt / Session を要求する。保存参照や差分の一致を確認する |
| Approval | 一件ごとに Project / Issue / Task / policy revision、操作、カテゴリと不変の差分または Issue digest を持つ。E2E は現行 Issue digest と scope digest を追加する。actor、出典、有効期限のある付与だけを照合。現在の対象差分を開始・公開の境界で再確認する |
| Agent / Provider / AuthProfile / Account | 承認済みルート、実測 Capability、Provider、登録主体・課金 scope と実効認証を照合する。機能は対象ルート、版、証拠の有効期限に束縛する |
| Quota Pool / Machine Capacity | 現行 topology の全共有枠が利用可能であることを要求する。リセット時刻を過ぎても再観測する。ホスト単位のローカル枠の初期値は 1。モデル Digest と実効コンテキスト長、ローカル限定の確認を要求する |
| AgentError / ExecutionOutcome | 構造化されルート内の Pool を特定できる信号だけが Quota 待機につながる。Safety/Copyright、Unknown、課金、認証、コンテキスト、機械過負荷は個別に保持する。未照合の完了は予約を保持する |
| 独立検証と公開 | Adapter の明示的な候補結果と Supervisor の実終了により検証へ進む。独立検証の合格結果と現在の Checkpoint・差分・承認を公開直前に照合する。Draft PR / マージは独立した外部証跡を記録する |

ExecutionStore は aggregate revision に対する CAS と監査イベントを一括で commit する境界。Fake Store は commit 中と失敗時に古い状態を返す。SQLite の transaction、outbox、関連エンティティの一意制約は #25。Supervisor は #32 で信頼済み起動・終了証跡の発行と隔離を担い、Scheduler は #36 で原子的な資源予約と起動直前の Pause/Disable 再確認を担う。

Agent Adapter は対象ルートの Capability・認証主体・Quota を観測し、versioned RunSpec と Supervisor の owner 情報で呼び出す。開始前に許可された payload の種類・保存参照・サイズを照合する。Adapter の progress は需要駆動で読み、完了 Promise は明示的に解決する。Adapter のキャンセル応答は要求受理を記録し、Supervisor の終了証跡で枠を解放する。Adapter へ DB writer、公開用認証、別 Account の認証を渡さない。

イベントの sequence は Attempt 内で連続。受信済み sequence の再送は副作用を重複させず、欠落は照合対象。発生時刻と観測時刻を別々に受け取り、明示的な Fake Clock で境界を検証する。Quota も同一 topology の古い sequence を棄却する。再開や安全停止の解除は、信頼済み親経路が現行の policy と必要な人間判断を確認したうえで行う。

## 検証記録（2026-12-12 JST）

PR #22 の最終設計コミット `d4bd0a3` は typecheck / lint / build / diff-check と既存 322 件（アプリ 159、Worker 163）に合格し、`51c9aff` で `develop/v2` に統合した。

Issue #23 の検証はマージ後の専用 worktree で実施。Node 24.12.0、合成データ、分離した HOME を使用。

| チェック | 結果 |
| --- | --- |
| `npm run typecheck`、`npm run lint`、`npm run build` | 成功 |
| `node --experimental-strip-types --test test/v2-domain.test.ts` | 16 / 16。v1 の保存承認との境界比較を含む |
| `npm test` | アプリ 175 / 175（上記 16 件を含む）、Worker 163 / 163。失敗・skip 0 |
| `git diff --check` / `git diff --cached --check` | 成功 |

既知の Scheduler・Telemetry の固定待機は #39、Producer バンドル・子プロセステストの負荷依存は #40。本検証で両者の失敗は再現しなかった。両修正の差分はこの実装の範囲外。#41・#42 の実行時課題は [最終設計レビュー](final-design-review.md) と各 Issue の受入条件を参照。

### 起動応答を失ったとき

起動前に `beginLaunch` の更新を永続化し、起動応答が不明なら予約を保持したまま `requireReconciliation` を保存する。`markRunning` は通常の起動応答を扱う。照合待ちでは、同じ Reservation / Attempt / Worker / owner epoch / fence の Supervisor 起動証跡を `recoverLaunchReceipt` に渡す。保存済みの起動許可が必要で、実効 Route は予定 Route と一致しなければならない。この遷移は起動権限を発行せず、照合待ちを維持する。Native Resume の session は保存済み ID から復元する。

`recordAgentEvent` は起動が確認できてから未処理イベントを順番に反映する。`settleExecution` は完了通知と独立した終了証跡を別々に保存し、到着順序にかかわらず、起動・終了・既知の完了結果がそろった時点で解放する。候補の場合は seal 済み checkpoint の照合も必要。欠番は再取得し、同じ sequence の矛盾、実効 Route の不一致、終了証跡の矛盾は予約を維持したまま停止する。起動が永久に取り消され、副作用がないことを同じ Supervisor が確定した場合は `never_started_confirmed` を保存して解放できる。PID 不在やタイムアウトは確定証跡として使えない。

集約と監査履歴は CAS で保存する。失敗・応答喪失時は集約を再読取し、同じ証跡だけを再提出する。互換用の旧スナップショットに起動許可やイベントの証跡がなければ、不明な証跡を補完せず照合を継続する。

### Attempt ごとの解放記録（SQLite #25 の受入契約）

`ExecutionStore.read` は Task の最新状態を返す。`readAttempt` は Task が次の Attempt に進んだ後も、同じ `LaunchIntent` の実行履歴を返す。保存する binding は canonical repository ID、Gate Run ID、Task ID、Attempt ID、Reservation ID、Worker ID、owner epoch、fence、worktree と Git common dir の両 identity。Attempt ID と (repository ID, Gate Run ID) は一意。いずれの値も後から付け替えない。

Gate の予約後、bind の前に、保存済み Domain 予約の revision を照合して `registerLaunchIntent` を記録する。登録には完全一致した binding が必要。既存の予約や台帳から関係を立証できない場合は手動照合まで保持する。通常の更新は Task snapshot、Attempt と予約、起動・完了・終了・取消証跡、解放状態、矛盾、Attempt revision、正規化した監査を同じ CAS transaction で確定させる。Domain 解放とその証跡が別々に見える中間状態を許さない。SQLite #25 では一意制約、CAS と監査の原子性、コミット前後のプロセス停止と応答喪失、旧 Attempt を保持した次回予約を検証する。

Gate 枠の解放確認と、解放済み Attempt への追加証跡は Attempt revision の CAS で保存する。Gate の解放確認が済むまで、同じ repo の別 Attempt は起動できない。矛盾が発見された repo の新規起動も拒否する。既に別 Attempt が存在していても、その Task 状態、実行予約、session、worktree を巻き戻さない。過去の起動証跡と取消証跡が両方届けば、受信順にかかわらず監査付きの矛盾として保存する。旧形式から移行する際に証跡や Gate 解放確認を推測で補わない。


Attempt ID と Reservation ID は LaunchIntent 登録前の初回保存から一意に確保する。Task → Attempt → Reservation の所有関係は解放・次回予約・復元を通じて変更できない。SQLite #25 では主キー・外部キーと同じ transaction 内の CAS で強制する。

更新と import は受信済みイベントと報告の順序・内容、先着の起動・終了・完了証跡、矛盾フラグと Gate 確認を保全する。矛盾は追記し、状態と監査への不正更新は transaction 全体で拒否する。後続ストアは共通の [Attempt 更新検証](../../src/v2/execution-store-invariants.ts) と [適合性試験](../../test/fixtures/execution-store-conformance.ts) を利用できる。

### 証跡の再生と起動入力の境界

通常更新、解放済み Attempt の更新、起動意図の登録、初期読込は同じ保存検証を通す。受理済みイベントは 1 から連続し、完了があれば末尾の一件だけとする。履歴から lastSequence と保存済み完了を検証できないデータは拒否する。同一証跡の再送は追記しない。同じ番号の異なる報告や完了後の報告は evidenceConflict を伴う追記として区別し、受理済みの位置と結果を維持する。取消と起動・終了の両立も矛盾とする。解放前は照合を続け、解放後も履歴と監査を残して新規起動を止める。

StartInput は同じ JavaScript 環境の通常のオブジェクト、密な文字列配列、規定のプリミティブ値に限る。各項目は列挙可能な own data property とし、配列の length 以外の隠し属性、余分なキー、Symbol、アクセサ、Proxy、独自 prototype を拒否する。検証と独立したコピーは同期的に行う。組み込み関数と内部の照合元は信頼する。任意の実行可能なオブジェクトに対する隔離機構ではない。外部プロセスからはデータとしてデコードした値を渡す。

### 実行記録と Task の更新

[設計監査と検証の対応表](execution-audit.md) に選択理由と後続の受入条件を記載した。

* 予約が再生の起点になる。最初の操作で予約時の Task と revision を journal に固定する。起動判断は claim として記録し、Native Resume では照合した Session を保持する。保存した claim は再起動の許可に使えない。
* Agent の4種類のイベントと Supervisor の報告を同じ純粋関数で処理する。events は正常・矛盾を含む受信順の一覧、lastSequence は正常に採用した位置を表す。正常系の欠番は再取得する。矛盾中は順番の異なる報告も保管し、Session や完了を新たに採用しない。異なる Task や不正な payload は矛盾中も拒否する。
* commit は既存の呼出形式を保つ。前回までの操作列が一致し、追加操作を再生した結果が提出値の全項目と一致した場合だけ保存する。初期読込は予約から全操作を再生する。再生できない旧形式は import 前に隔離し、自動補完しない。
* 解放後の公開準備、Draft、マージ確認、repair 打ち切り、再キュー、Pause には commitTask を使う。taskCommands は最新 Task 側に保存し、解放時の Attempt には含めない。commitReleasedAttempt は過去の証跡と Gate 確認だけを進める。次の予約は保存済み Task から再計算する。
