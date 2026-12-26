# Antigravity の実行境界を合成データで確認する（#18 / #29）

[公式 headless](https://antigravity.google/docs/cli/headless/) は `agy -p` と会話 ID 指定、[公式 ACP](https://antigravity.google/docs/ide/extensions/acp/) は `agy acp` の標準入出力経由の JSON-RPC を説明しています。インストール済み CLI の動作は未検証です。合成版 `headless.fixture.1` と `acp.fixture.1` はテスト固有の識別子で、公式の診断コードや CLI バージョンとの対応は未確認です。

## 観測と権限

`syntheticAntigravity` は共通 AgentAdapter の試験用実装です。実行制御や GUI には登録していません。

- 合成ホストが1試行に対して発行する同じ許可オブジェクトを、すべてのラッパーで共有します。許可ごとに起動を同期的に一度だけ許可します。起動失敗、完了、取消で再送や自動振替はしません。プロセスをまたぐ永続的な排他は既存の Gate と Supervisor の責務です。
- 起動直前に所有者が停止していないことと現在の実行記録、予約、所有者、停止状態、承認、利用枠を共通の authorizeAgentStart で再確認します。定額内限定・追加支出無効・自動購入無効に限定します。合成ホストに渡す開設要求は試行 ID と合成版のみです。プロンプト、資格情報、ファイル操作、実行コマンドは渡しません。
- discover は固定経路に一致する期限内の合成能力証拠だけを返します。execute と cancel を必須とし、再開には native_resume も必要です。証拠は合成バイナリ識別子 agy.fixture とアダプタ版 agy.synthetic.2 に限定します。本人性は unknown、利用枠観測は空です。実認証や実機能力の証明には使えません。
- 再開は保存済み Session と起動記録の作成元、native ID、namespace、Worktree、経路を照合し、startInputMatches を通します。引継ぎには承認済み sealed Checkpoint が必要です。

## 結果と保全

試行 ID、合成版、明示的な終了種別を照合します。出所が異なる、欠落、読取失敗などの場合は completion を null として、予約を要照合のまま残します。セッションの ID を生成せず、独立した保存記録と一致した active Session を通知します。候補を返すにはこのセッションと、同じ試行・スコープ・Worktree・base の保存済み sealed Checkpoint が必要です。その後に既存の検証・承認が必要です。

所有者に一致する中止要求は1回に限ります。終端応答が欠落・不正でも、ホストが停止を確認するまでは中止経路を保持します。受理だけで完了を生成せず、要求後に interrupted の明示応答を受けて中止を記録します。独立したプロセス終了証跡を代替しません。

[異常終了の設計](agent-failures.md)に従い、明示的な失敗に含まれる構造化拒否は content_safety と copyright_filter を区別します。版付きの著作物類似性診断は headless.fixture.1 の所定の文言だけを採用します。上流4回の試行上限は診断参照に記録し、これだけなら unknown_agent_error とします。矛盾した診断や 429 単独からは認証・利用枠・再試行の可否を推定しません。

## 検証範囲

`node --test test/v2-antigravity.test.ts` で合成試験を実行できます。CLI、ネットワーク、実アカウントは不要です。実機解禁には版・モデル・公式イベントの検証、管理環境全体の単一プロフィール制約、認証と実効課金、利用枠、実プロセスの中止・終了、再開と Git の実ファイル保全確認が残っています。
