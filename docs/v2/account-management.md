# 複数アカウントと認証プロファイル

Agent は実行インターフェース、Provider は実際の推論サービスと契約先を表す。Account はその Provider 内で確認した主体・組織・ワークスペース・課金先の組。認証プロファイルは、特定の Agent から Account に接続するための管理済み設定と資格情報の**参照**。Quota Pool は実際の契約上の共有枠で、Account の数や表示名とは独立している。

```text
Agent 1 ── N 認証プロファイル N ── 1 Account N ── 1 Provider
Account N ── N Quota Pool（契約・scope・window を検証して対応づける）
Attempt ── Agent + 認証プロファイル ID/世代 + Account + model/effort + Worktree
Session ── 同じ起動条件 + native ID + 保存先 namespace
```

同じ Account を Codex/OpenCode など複数 Adapter で利用できることと、同じ利用枠を使うことは別々に確認する。同一アカウントの複数キーや別 Adapter のログインで共有枠を分割しない。Provider の別 workspace、API project、請求先は、公式根拠に基づき別 Account として扱える。Local LLM はローカル backend の登録とマシン容量を管理し、外部 Account が無いことを明示する。

## 公式の接続方法

| Agent | 登録と選択 | 分離・対応条件 |
| --- | --- | --- |
| Codex | プロファイルごとに管理ディレクトリを作成し、公式 `CODEX_HOME` と `codex login` / `codex login status` を使う。App Server 利用時は `account/read` で確認できる範囲も照合 | config/auth/session と SQLite 保存先の上書きを確認。Keychain の分離・保存先はサポート対象版で試験する。App Server の experimental `accountSession/list` / `switch` は共有実行中に使用せず、初期版は分離した home から起動する。保存済みプロファイルをコピーして増やさない。 [認証](https://learn.chatgpt.com/docs/auth?surface=cli) · [環境変数](https://learn.chatgpt.com/docs/config-file/environment-variables) · [App Server protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) |
| Claude Code | 公式 `CLAUDE_CONFIG_DIR` をプロファイルに固定し、CLI の正規ログインと `claude auth status` を使う | 公式文書では通常のログイン/キー、設定、履歴がディレクトリ別。API key を使わない Claude Console ログインは例外で、ディレクトリだけでの分離を前提にしない。SDK 利用時は認証と課金を別確認し、他の環境キーや設定による認証上書きを防ぐ。 [認証](https://code.claude.com/docs/en/authentication) · [設定](https://code.claude.com/docs/en/settings) |
| OpenCode | V2 の `/connect` / `auth login`、`auth list --format json`、`auth switch <provider> <account>` を版・backend ごとに確認する | 選択は provider integration の active account を変更し、新規ログインも既定に影響する。プロファイルごとに管理下の server と state/DB を分離。管理者が idle の隔離インスタンスでのみ選択を変更し、開始前に実効 Provider/Account を再確認する。request 単位の独立選択は実証まで未対応。DB や legacy auth ファイルを直接操作しない。 [公式アカウント管理](https://opencode.ai/docs/cli/providers/) · [CLI](https://opencode.ai/docs/cli/commands/) |
| Antigravity | 公式 `agy` の個人 Google OAuth、Enterprise / Google Cloud project の公式サインイン、対応する headless 環境の ADC を使う。公式 CLI 版のログイン機能を確認 | App/CLI/IDE が認証を共有する構成がある。公式に分離を証明できる実行環境と account/tenant/project の照合を備えるまでは、管理 namespace 当たり1プロフィール。共有 harness でプロセスごとに安全な選択ができるとはみなさない。ADC の quota project と課金を明示して登録する。 [公式認証](https://antigravity.google/docs/install/?tab=cli) · [CLI](https://antigravity.google/docs/cli/reference/) |

## 登録、割り当て、観測

1. ローカル管理者が Agent・Provider・認証方式・alias・組織/課金 scope・許可する Project を登録する。ログインはユーザーが公式 CLI/ブラウザーで行い、daemon は契約に合う設定の参照だけを受け取る。OAuth のコピー・抽出・注入、独自更新、非公開認証ストアの直接読み書きは行わない。
2. 安全に確認できる provider 主体 ID、契約 scope と対象 instance を照合し、local opaque ID に束縛する。alias やメール表示を権限判定に使わない。公式 identity を確認できず実効アカウントの一致を保証できないプロファイルは選択不可と表示し、実行を許可しない。接続状態は未確認・再認証要・無効・認証済みを区別する。
3. GUI は「エージェント」で登録・状態確認、「プロジェクト」で既定ルートと許可一覧、「Issue」で明示の上書きを提供する。選択は Agent/Provider/Account/認証プロファイルを一組として記録。プロジェクト既定の継承元を表示し、同じ alias には組織・課金方式も表示する。Issue 本文やコメントからアカウントを割り当てられない。
4. モデルと推論強度はプロファイル・Provider・Account・Agent 版単位で discovery する。取得時刻と scope を付け、設定値・起動要求・実効値を分ける。認証状態と pool 観測を別に保持し、利用量や設定未確認をゼロ扱いにしない。Account 選択変更時はモデルと effort を再検証する。プロファイルの identity/課金 scope を変える更新は新世代とする。
5. 予約時と開始直前で immutable な起動条件を照合し、資格情報の scope や active account がずれた場合は停止する。実行済み Attempt は書き換えない。利用枠到達、安全フィルター、認証失敗を契機に別アカウントへ自動で振り替えない。ユーザーの再割当も利用制限回避や安全フィルターの迂回を目的とする操作として提供しない。

通常のベンダー内 token 更新は、同じ主体・契約・プロファイル世代が確認できればセッションを継続できる。再ログイン後に主体の一致を確認できない場合や、認証方式・契約・世代の変更時は native resume を停止する。許可済み handoff が必要なら、別 Session/Attempt として審査し、最小の Checkpoint を渡す。資格情報や会話履歴を別アカウントへ移植しない。

## #27 の実装境界（合成 backend）

[`AccountManager`](../../src/v2/account-manager/index.ts) は単一 writer の管理サービス。公式 CLI / ブラウザーへの委譲を `CredentialBackend` で表す。実装済み backend は[テスト用](../../test/fixtures/account-manager.ts)のみ。実際のログインや Keychain 操作、利用枠の消費は行わない。

- 信頼済み管理設定から `register` する。Account ID と Provider・正式主体・契約 scope の組は相互に一意。異なる Agent から同一 Account を使う場合も、プロファイルごとに新しい隔離 namespace を確保する。設定の入力は正規化済み ID に限定し、資格情報欄は受け取らない。`credentialRef` は UUID と世代から作る非機密の内部参照であり、認証権限ではない。
- `connect` は明示操作に限定し、公式ログイン後に実効 identity を観測する。登録し直す場合は `replace(registration, expectedGeneration)` で新しい世代と未使用 namespace を割り当てる。旧世代への遅延応答は不採用。主体・課金先のドリフト、認証済みなのに確かめられない identity、管理者の `invalidate` はその世代を恒久停止する。認証失効は明示的な再接続が必要。自動ログイン・別 Account 選択・認証コピーはない。
- 予約前と起動前に `refresh` でログイン操作なしに観測する。リクエストごとに生成する ID・版・隔離 instance・ルートを照合し、読取中は旧観測での許可を撤回する。発行時刻以降の観測を読取完了時刻で評価し、期限と観測から 30 秒の早い方で失効。時計の逆行、通信失敗、未知の設定は保留。`model` と `effort` は要求値に対する対応状況で、起動後に観測する実効値や Capability の代用ではない。
- `LaunchDependencies.dispatchFacts` から毎回同期的に `forDispatch(route, agent)` を呼ぶ。取得済みの結果を使い回さない。backend の `isCurrent` は I/O せず、認証・隔離・有効な要求 ID の失効を直ちに検知できない限り false とする。実 backend 解禁には対象版でのこの保証と Adapter の実行直前の再照合が必要。予約と実行は行わない。
- Account・AuthProfile・identity だけが認証の投影。`observations` は既存の `QuotaObservation` 形式の観測資料で、空配列は未観測。古い・不足した観測を利用可能とみなさない。#34 が全経路の topology・sequence・共有枠・期限・残量・課金と永続予約を判定し、その結果だけを DispatchFacts の quota/spend に採用する。#26 のポリシー検証と Domain の実測 Capability 検証も別途必須。
- `history()` は内部用の登録・世代・退役の変更列。信頼済みの完全な履歴から復元し、再接続まで失効状態を保つ。観測、backend 応答原文や例外、秘密は履歴に含めない。履歴自体に耐改ざん・永続化機能はなく、切れた履歴や以前の版への巻き戻しを防ぐ永続 CAS・監査は稼働前の接続条件。既存 SQLite schema と Domain 契約は変更していない。

再現は `node --experimental-strip-types --test test/account-manager.test.ts`。同一 Provider の 2 Account、複数 Agent、混線と失効、読取中の退役と世代交代、再読込、秘密の混入、実際の OwnershipGate が起動前に再確認する経路を含む。
