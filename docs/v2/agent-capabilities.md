# Agent Capability Matrix

2026-12-12 JST の公式文書調査。**○** は指定した公式インターフェースに記載あり、**△** は版・認証・契約・モデル依存または部分対応、**?** は必要な公式契約を今回確認できず、**—** はこの統合面の対象外。○ も実機適合を保証しない。installed version と auth mode で起動前に再判定する。

| Capability | Codex CLI / App Server [公式 Codex][1] | Claude Code CLI / Agent SDK [公式 Claude][2] | OpenCode CLI / ACP・SDK [公式 OpenCode][3] | Antigravity CLI / ACP [公式 Antigravity][4] | Ollama ローカル HTTP [公式 Ollama][5] |
| --- | --- | --- | --- | --- | --- |
| モデル一覧 | ○ `model/list` | ○ SDK `supportedModels()` | ○ 選択可能 catalog、ACP model options | ○ `agy models` | ○ `GET /api/tags` |
| モデル指定 | ○ `--model` / turn model | ○ `--model` / SDK model | ○ `provider/model` | ○ `--model` | ○ chat の `model` |
| 推論強度 | △ model が返す effort / turn effort | △ CLI `--effort` / SDK effort、モデル・契約依存 | △ model variant、ACP model option | △ `--effort`、model slug、モデル依存 | △ 対応モデルの `think`。boolean または対応レベル |
| ヘッドレス | ○ `exec` / stdio RPC | ○ `-p` / SDK query | ○ `run` / ACP / SDK | ○ `agy -p` / ACP | ○ HTTP 推論。コード実行はホスト Agent |
| セッション再開 | ○ `exec resume` / `thread/resume` | ○ `--resume` / SDK resume | ○ 既存 session ID。ACP load/SDK を版で検証 | ○ `--conversation`。ACP/他アプリ間の互換性は版依存 | — 永続 Agent session。呼び出し側で履歴を管理 |
| ストリーミング | ○ JSONL / App Server events | ○ `stream-json` / SDK iterator | ○ CLI JSONL / ACP session events / SDK stream | ○ `stream-json` / ACP | ○ NDJSON |
| 追加指示 | ○ App Server `turn/steer`、exec は別 turn | △ SDK streaming input、同時 turn への介入は未確認 | △ 同 session に次 turn、active turn 内の steer は未確認 | △ stdin JSON の次 turn、active turn 内の steer は未確認 | — 次の chat に新しい messages を渡す |
| 中断・キャンセル | ○ `turn/interrupt` | ○ SDK `interrupt()`、AbortController | ○ ACP `session/cancel`。子孫の終了は別途照合 | ? 対象 CLI/ACP の中断完了契約を要検証。supervisor 停止は別 capability | △ HTTP リクエスト中断。推論停止の確定は未確認 |
| 利用枠取得 | △ `account/rateLimits/read`、backend 依存 | △ rate limit event は観測時のみ。事前残量 API は未確認 | △ 実験 API は OpenCode Go と Console budget の範囲。外部 provider は個別調査 | △ v1.5.22+ `agy usage --json`、Gemini API key ログインでは非対応 | — ローカルは契約枠なし。CPU/GPU/メモリ枠を別管理 |
| 利用上限検知 | △ 構造化エラー、account 更新。版・契約依存 | △ SDK `rate_limit_event` の rejected。credit 不足を別分類 | △ ACP が provider の status/error を伝達。429 単独は分類に不足 | △ usage と agent error。usage が使えない認証方式では専用契約を要確認 | — 契約枠。過負荷やコンテキスト長は別分類 |
| リセット時刻 | △ 確認済み bucket の `resetsAt` | △ SDK event の任意 `resetsAt`、全 window 保証なし | △ ACP が provider の retryAfterMs を伝達する場合あり。絶対 reset 時刻とは区別 | △ 対応契約の usage が返す model group ごとの時刻 | — ローカル契約枠 |
| 認証状態 | ○ App Server `account/read`、秘匿項目を除外 | ○ `claude auth status` / SDK `accountInfo()`、status と inference 成功を区別 | △ credential/provider の存在を観測。認証の有効性は別 | △ 設定済み認証の headless エラー。非対話 status の安定契約は要確認 | — localhost API。接続可否と cloud credential は別 |
| アカウント選択と分離 | △ 管理済み CODEX_HOME、対象版で照合 | △ CLAUDE_CONFIG_DIR、Console の API key なしでは例外あり | △ 公式 auth list/switch、server/DB ごとに分離 | △ 公式 OAuth/Cloud/ADC。並行多プロフィールは未確認 | — ローカル backend |
| サンドボックス・権限 | ○ sandbox policy / approval policy、権限昇格を禁止 | ○ permissions / `canUseTool` と設定、OS 隔離は Worker 側でも必須 | ○ permission rules、plugins/hooks を固定。OS 隔離は親で実装 | ○ execution/permission mode と allowlist。headless の soft deny を成功扱いにしない | — ツール実行を許可するのはホスト Agent |

## 採用面と契約の境界

- **Codex**。#18 の最初は既存 exec JSONL と保存 session の parity。App Server は既存 HOME への無条件接続を避け、対象バージョン生成 schema と stdio を使う。ChatGPT 認証、従量 API、企業 gateway は別 Account route。plan により quota のフィールドや単位が異なる。 [公式 Codex][1]
- **Claude Code**。CLI と TypeScript SDK を比較し、常駐操作が必要なら SDK を候補にする。ローカルの Claude Code が使えても、SDK の認証・課金条件が同じと仮定しない。認証元と overage の許可を先に確認。使用量を token 計数から逆算して残量扱いしない。 [公式 Claude][2]
- **OpenCode**。CLI の headless と ACP または版固定 SDK から選ぶ。V1 HTTP の path を新 SDK の契約として流用しない。project ごとの model/provider 設定を検証し、同じ model 名でも実課金先を識別する。外部 plugins と repo による provider 上書きを許可しない。 [公式 OpenCode][3]
- **Antigravity と Gemini**。公式 `agy` に headless/ACP があるため、デスクトップ操作の自動化を前提にせず統合できる。デスクトップ App の検出だけでは CLI 通過条件を満たさない。既存 Gemini CLI は旧環境として認証・プランをプローブ対象にし、新規の既定は `agy`。必要なら公式 Gemini Developer API/Vertex AI を別 inference provider とし、契約を明示して別途承認する。Google の Python Antigravity SDK は独立した認証と runtime を要するため初期 Node daemon では CLI を選ぶ。 [公式 Antigravity][4] [Google の移行案内][6]
- **Ollama / Local LLM**。初期は OpenCode 等の coding Agent と、loopback 限定の Ollama backend を組み合わせる。モデル名だけでローカル処理を保証せず、cloud model/自動 pull を除外。digest、tool calling と context、温度・think 対応、機械容量を確認する。 [公式 Ollama][5]

各 adapter の受入では disposable Git repo と fake provider で model ピン留め、stream schema、同一 session の再開、中断・子孫プロセス終了、認証喪失、quota、禁止 tool、設定上書き拒否を確認する。schema が違う場合は capability を unknown へ降格して監査に残す。実認証や推論を使った確認は契約・支出許可のある環境で別途実施する。 [公式認証経路と割り当て](account-management.md) · [異常終了の分類](agent-failures.md)

[1]: https://learn.chatgpt.com/docs/app-server
[2]: https://code.claude.com/docs/en/agent-sdk/typescript
[3]: https://opencode.ai/docs/cli/acp/
[4]: https://antigravity.google/docs/cli/headless/
[5]: https://docs.ollama.com/api/chat
[6]: https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals

補足資料。 [Claude headless](https://code.claude.com/docs/en/headless) · [Claude CLI reference](https://code.claude.com/docs/en/cli-reference) · [OpenCode Models](https://opencode.ai/docs/models/) · [OpenCode SDK](https://opencode.ai/docs/build/sdk/) · [OpenCode CLI](https://opencode.ai/docs/cli/commands/) · [OpenCode API](https://opencode.ai/docs/build/api#usage) · [Antigravity Usage](https://antigravity.google/docs/cli/commands/usage/) · [Antigravity ACP](https://antigravity.google/docs/cli/acp/) · [Antigravity SDK](https://antigravity.google/docs/sdk/quickstart/) · [Ollama models](https://docs.ollama.com/api/tags)
