# Local AI Manage v2 — OpenCode / Local LLM 連携技術検証（Spike）

- 実施日: 2026-12-12 JST
- 対象環境: MacBook Pro (`Mac16,8`) / Apple M4 Pro (14コア: 10P + 4E) / Unified Memory 48 GB (`48.0 GiB`, Metal 推論利用可能上限 `37.4 GiB`)
- 関連 Issue: `#31`（OpenCode Adapter）、`#33`（Local LLM Adapter）、親 `#18`、設計レビュー PR `#22`
- 前提制約: 既存の Ollama 設定・モデル・v1 実運用は未変更。新規モデル取得、ソフトウェア追加導入、外部 API 課金は実施せず、導入済みツールと隔離した XDG ディレクトリおよび合成 Git リポジトリのみを使用して検証した。

---

## 1. 要約と設計上の結論

1. **実行役割の分離**: Ollama は純粋なローカル推論 backend（HTTP API）であり、ファイル編集やコマンド実行を行わない。Local AI Manage v2 では **Local LLM（Ollama）で推論・分類・構造化出力を担当**し、**コード編集・ツール実行を担う Agent として OpenCode v2 を組み合わせる**分離構成（`Agent = OpenCode`, `Provider = Ollama (loopback)`）が妥当である。
2. **ローカル限定・課金抑止の必須制御**: OpenCode v2.2.5 は認証情報ゼロ（`opencode auth list` が `[]`）でも既定で `opencode/*` のクラウド無料モデルを公開する。ローカル実行を保証するには、`opencode.json` の `policies` で `provider.use: *` を `deny` し `ollama` のみ `allow`（さらに `plugin.use: *` を `deny`、`update: "disable"`、`share: "disabled"`、`websearch: false`）したうえで、Ollama 側も `127.0.0.1` loopback 限定・`:cloud` タグ除外・`/api/tags` の `digest` 照合・`OLLAMA_NO_CLOUD=true` 確認を必須とする。
3. **実機最有力モデル**: 導入済み 4 モデルのうち、Tool Calling・コーディング完遂精度・速度のバランスが最も高かったのは **`qwen3.6:35b`**（MLX / `nvfp4`、24.4 GB VRAM、完遂 55s）であり、次いで **`gemma4:26b-mlx`**（MLX / `nvfp4`、20.8 GB VRAM、完遂 85s）。`gpt-oss:20b` は高速だが、テスト追加指示で既存アサーションを上書きする回帰を起こした。`qwen3.8:27b` は密モデルのため 21.9 tok/s（完遂 127s）と低速だった。
4. **推論強度と早期終了の罠**: `gemma4:26b-mlx` で思考を完全無効化（`#none` / `reasoningEffort: "none"`）して OpenCode を実行したところ、`read` 1回後に編集せず `output: 3` トークンで正常終了（`exit=0`）した。また `qwen3.6:35b` に `/v1/chat/completions` で `max_tokens: 256` と `reasoning_effort: "low"` を渡すと、推論トークンが上限を使い切り `tool_calls: null` となった。**`exit=0` のみで成功とみなさず、Worktree 差分・テスト・親側独立検証（Independent Verification）を必須**とする v2 設計の妥当性が実機で裏付けられた。
5. **同時実行の制約（Machine Capacity）**: 実機設定（`OLLAMA_CONTEXT_LENGTH=65536`, `OLLAMA_NUM_PARALLEL=0`）では、MLX / llamacpp ともに自動並列度が **`parallel=1`（`n_slots=1`）** となり、さらに `37.4 GiB` Metal 枠に対してモデル本体（13〜24 GB）＋ 64k KV キャッシュ（1.6〜5.5 GB）＋ MLX workspace（4.0 GB）が占有するため、**導入済み 20B〜35B モデルの2本同時常駐は不可**（モデル切替ごとに約 6.5〜7.4 秒のアンロード／再ロードが発生）であった。したがって `#33` の Machine Capacity 予約は原則 **ホスト単位でローカル推論同時枠 1（`active_model` ピン留め）** として扱う必要がある。

---

## 2. インストール済み Ollama とモデル一覧

### 2.1 Ollama ランタイム構成（実測）

| 項目 | 実測値 / 確認元 |
| --- | --- |
| バージョン | `0.40.19`（CLI: `/usr/local/bin/ollama`, API: `GET /api/version`） |
| サービス起動形態 | launchd `com.ollama.ollama`（`/Applications/Ollama.app/Contents/Resources/ollama serve`） |
| バインド先 (`OLLAMA_HOST`) | `http://127.0.0.1:11434`（loopback 限定） |
| クラウド無効化 | `~/.ollama/server.json` に `{"disable_ollama_cloud": true}`、`OLLAMA_NO_CLOUD: true` |
| コンテキスト長 (`OLLAMA_CONTEXT_LENGTH`) | `65536`（VRAM 基準自動値は `32768` だが環境設定で `65536` が有効） |
| 並列・保持設定 | `OLLAMA_NUM_PARALLEL: 0`（自動）、`OLLAMA_MAX_LOADED_MODELS: 0`（自動）、`OLLAMA_KEEP_ALIVE: 5m0s`、`OLLAMA_FLASH_ATTENTION: false`、`OLLAMA_KV_CACHE_TYPE: ""`（f16） |
| Metal 推論枠 (`server.log`) | `Apple M4 Pro` / `total="37.4 GiB"` / `available="36.9 GiB"`（物理 48.0 GiB のうち約 78%） |

### 2.2 導入済みモデル一覧（`GET /api/tags`, `POST /api/show` 実測）

| モデル名 | Digest (先頭12桁) | Disk サイズ | 形式 / 量子化 | Runner | 設計最大長 | 実機 `num_ctx` (`ps`) | Capabilities |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `gpt-oss:20b` | `9ba9cc2b4e02` | 13.79 GB | GGUF (20.9B MoE: 32 experts / 4 active) / `MXFP4` | `llamacpp` | 131,072 | 65,536 | `completion`, `tools`, `thinking` |
| `gemma4:26b-mlx` | `f0fc7e0ae494` | 18.33 GB | Safetensors (26.2B) / `nvfp4` | `mlx` | 262,144 | 65,536 | `completion`, `vision`, `tools`, `thinking` |
| `qwen3.8:27b` | `47951e4a6661` | 18.17 GB | Safetensors (27.8B dense) / `nvfp4` | `mlx` | 262,144 | 65,536 | `completion`, `vision`, `tools`, `thinking` |
| `qwen3.6:35b` | `599a7133f2e3` | 23.60 GB | Safetensors (36.0B MoE) / `nvfp4` | `mlx` | 262,144 | 65,536 | `completion`, `vision`, `tools`, `thinking` |

注: `gemma4:26b-mlx` は Ollama の MLX runner 起動時に共有検証用の draft model（speculative decoding: `drafting=shared-verification`）を自動ロードする挙動をログで確認した。

---

## 3. OpenCode の導入方法と現状

### 3.1 現環境での導入状況

- `which opencode` は未検出（`$PATH` 未登録）。
- 一方で **OpenCode Desktop `2.2.5`（`/Applications/OpenCode.app`）が導入済み**であり、内部に CLI バイナリ **`/Applications/OpenCode.app/Contents/Resources/opencode-cli`（`opencode v2.2.5`）** が同梱されている。
- ユーザー設定配下（`~/.config/opencode/`、`~/.local/share/opencode/opencode.db`）は既存利用分が存在するため、今回の検証では `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_STATE_HOME` / `XDG_CACHE_HOME` を隔離先へ向け、`--standalone` で切り離して実施した。

### 3.2 公式導入方法（OpenCode v2 系）

| 導入経路 | コマンド / パス | 備考 |
| --- | --- | --- |
| Desktop 同梱 CLI（今回実測） | `/Applications/OpenCode.app/Contents/Resources/opencode-cli` | GUI と同一版のバイナリ。Adapter 探索候補に含められる（要バージョン・バイナリ照合） |
| 公式インストーラ（v2） | `curl -fsSL https://opencode.ai/v2/install \| bash` | v1 は `https://opencode.ai/install` |
| Homebrew（macOS） | `brew install anomalyco/tap/opencode-v2` / `brew install --cask opencode-desktop` | v1 tap は `anomalyco/tap/opencode` |
| npm / Node 経由 | `npm install -g @opencode/cli` | v1 は `opencode-ai`。Node daemon との SDK 連携は `@opencode-ai/sdk`（v1/HTTP）または v2 の `@opencode/sdk` |

**注意**: v1 と v2 では設定スキーマとパッケージ名が異なる（例: v1 の `provider` / `disabled_providers` / `npm` / `options` に対し、v2.2.5 の `/openapi.json` `Config.InfoEncoded` は `providers` / `policies` / `package` / `settings` であり、`additionalProperties: false` のため v1 キーは拒否される）。Adapter 起動前には必ず `opencode --version` と実行可能な schema / flags を検査する必要がある。

---

## 4. Ollama との公式接続方法

OpenCode v2.2.5 と Ollama の接続には以下の公式経路がある。

1. **自動検出（zero-config）**: OpenCode v2 は既定で `http://127.0.0.1:11434/v1` を探索し、`@opencode/ai/providers/openai-compatible` 経由で Ollama モデルを自動登録する（隔離環境・設定空の状態で `opencode-cli --standalone models` が 4 モデルすべてを検出することを確認）。
2. **`ollama launch opencode`**: `ollama launch opencode --model <model>` / `--config` により Ollama 側が接続設定を注入して起動する公式コマンド（v0.40.12 以降で OpenCode v2 の model limits 読取に対応）。
3. **明示的 `opencode.json` 設定（v2 推奨）**: Local AI Manage v2 では、自動検出のままにすると `opencode/*` クラウドモデルも列挙・実行可能になり、`limit.context` もモデル設計値（262,144）になるため、以下の通り明示固定することを推奨する。

```json
{
  "$schema": "https://opencode.ai/config.json",
  "update": "disable",
  "share": "disabled",
  "websearch": false,
  "compaction": {
    "auto": true,
    "keep": { "tokens": 4096 },
    "buffer": 8192
  },
  "policies": [
    { "action": "provider.use", "resource": "*", "effect": "deny" },
    { "action": "provider.use", "resource": "ollama", "effect": "allow" },
    { "action": "plugin.use", "resource": "*", "effect": "deny" }
  ],
  "providers": {
    "ollama": {
      "settings": { "baseURL": "http://127.0.0.1:11434/v1" },
      "models": {
        "qwen3.6:35b": {
          "limit": { "context": 65536, "output": 8192 }
        }
      }
    }
  }
}
```

**実測検証**: 上記 `policies` 適用後に `opencode-cli --standalone models` は `ollama/*` 4件のみを返し、意図的にクラウドモデル `-m opencode/big-pickle` を指定して `opencode run` を実行すると `{"type":"error","error":{"type":"provider.no-route","message":"Model unavailable: opencode/big-pickle"}}`（`exit=1`）としてローカルで即座に拒否された。

---

## 5. ヘッドレス実行・API・ACP

OpenCode v2.2.5 で確認した非対話インターフェースは 3 系統ある。

| 方式 | コマンド / 入口 | イベント・制御特性 | Local AI Manage v2 での評価 |
| --- | --- | --- | --- |
| **CLI `run`** | `opencode run --standalone --format json --auto -m ollama/<model>[#<variant>] "<prompt>"` | NDJSON で `step_start`, `reasoning` (`--thinking` 時), `tool_use`, `text`, `step_finish`, `error` を出力。1ジョブ1プロセスで管理しやすい | **初期統合の第一候補**（ただし active turn 中の steer/interrupt は別途 server/ACP が必要） |
| **HTTP Server (`serve`)** | `opencode serve --hostname 127.0.0.1 --port <port>`（または `--stdio`） | OpenAPI 3.1 (`/openapi.json`) と SSE (`/api/event`) を提供。`session.prompt` (`delivery: "steer" \| "queue"`), `session.interrupt`, `session.compact`, `session.context`, `session.diff` を持つ | 常駐制御や `steer` / `interrupt` を行う場合の本命（Basic 認証または `--stdio`、DB/XDG のインスタンス分離必須） |
| **ACP (`acp`)** | `opencode acp`（JSON-RPC over stdio） | 実測 `initialize` 応答: `protocolVersion: 1`, `loadSession: true`, `promptCapabilities: { embeddedContext: true, image: true }`, `sessionCapabilities: { list, resume, fork, delete, close, additionalDirectories }` | 汎用プロトコル統合（`#18`）の有望候補。`session/cancel` や子プロセス終了の挙動を統合試験で要確認 |

### 運用上の重大な発見（バックグラウンドサービス自動起動）

`opencode-cli` を **`--standalone` なしで実行すると、`debug config` 等の参照系コマンドであってもバックグラウンド常駐プロセス `opencode-cli serve --service` を自動起動**し、`$XDG_DATA_HOME/opencode/opencode.db` を掴み続けることを実測で確認した。

- Adapter は常に **`XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_STATE_HOME` / `XDG_CACHE_HOME` を管理単位ごとに分離**し、CLI 実行時は **`--standalone`** を必須とし、終了時に子プロセス（OpenCode がキャッシュにダウンロードする `rg` 等を含む）の残存を監視する必要がある。
- 初回起動時に `$XDG_CACHE_HOME/opencode/bin/rg` を取得する挙動が確認されたため、完全にネットワーク遮断した sandbox では事前に `rg` バイナリを配置するかネットワーク許可ポリシーを調整する必要がある。

---

## 6. Tool Calling と Structured Output

### 6.1 Ollama 直接 API 実測結果

全 4 モデルに対して、ネイティブ `POST /api/chat` と OpenAI 互換 `POST /v1/chat/completions` の双方で検証した。

| モデル | `/api/chat` `tools` | `/api/chat` `format` (JSON Schema) | `/v1/chat/completions` `tools` + `reasoning_effort:"low"` | `/v1/chat/completions` `response_format` (`json_schema`, `reasoning_effort:"none"`) |
| --- | --- | --- | --- | --- |
| `gpt-oss:20b` | 成功 (`add_numbers`) | 成功 (Schema 準拠) | 成功 (`reasoning` + `tool_calls`) | 成功 (Schema 準拠) |
| `gemma4:26b-mlx` | 成功 (`add_numbers`) | 成功 (Schema 準拠) | 成功 (`reasoning: null`, `tool_calls`) | 成功 (Schema 準拠) |
| `qwen3.8:27b` | 成功 (`add_numbers`) | 成功 (Schema 準拠) | 成功 (`reasoning` + `tool_calls`) | 成功 (Schema 準拠) |
| `qwen3.6:35b` | 成功 (`add_numbers`) | 成功 (Schema 準拠) | **失敗** (`max_tokens: 256` を `reasoning` で使い切り `tool_calls: null`) | 成功 (Schema 準拠) |

- MLX runner は内部で `xgrammar v0.2.7` を用いて Structured Output（文法制約付きデコード）を実行していることをサーバログで確認した。
- **注意点**:
  - `qwen3.6:35b` の `/v1/chat/completions` 結果が示す通り、**思考トークンと出力トークン（またはツール呼び出し）が同じ `max_tokens` / `num_predict` 枠を消費する**。上限を小さく絞ると思考途中で切れて `tool_calls` も `content` も空になる。
  - Ollama の厳格 `format`（JSON Schema）と思考モードの同時指定は文法制約と競合しやすいため、**Structured Output 用途では `think: false`（または `reasoning_effort: "none"`）を明示**し、思考が必要な前段と構造化抽出を分離する方が安定する。
  - OpenCode CLI の `opencode run` はエージェントループ向けであり、JSON Schema による最終出力固定フラグは持たない（OpenCode の `read` / `glob` / `edit` / `shell` ツール呼び出しは全モデルで動作確認済み）。そのため **Structured Output が必要なタスク（Issue トリアージ、分類、構造化要約）は OpenCode を経由せず Local LLM Adapter（Ollama `/api/chat`）を直接呼ぶべき**である。

---

## 7. 推論強度（Effort / Thinking）の設定

### 7.1 Ollama API 側の実態

| API 経路 | パラメータ | `gpt-oss:20b` | `gemma4:26b-mlx` | `qwen3.8:27b` | `qwen3.6:35b` |
| --- | --- | --- | --- | --- | --- |
| `/api/chat` | `think: false` | 完全無効化不可（27文字の `thinking` 出力） | **完全無効化** (`thinking_len=0`) | **完全無効化** (`thinking_len=0`) | **完全無効化** (`thinking_len=0`) |
| `/api/chat` | `think: "low"` vs `"high"` | 段階差あり（20字 vs 90字） | 実質トグル（双方長い思考: 591字 / 497字） | 実質トグル（64字 / 63字） | 実質トグル（565字 / 576字） |
| `/v1/chat/completions` | `reasoning_effort` | `"low"`/`"medium"`/`"high"` 動作 | `"none"` で無効化可能 | `"none"`/`"low"` 動作 | `"none"` で無効化可能 |

### 7.2 OpenCode v2.2.5 側の設定と実測

- 自動検出時の Ollama モデルは `/api/model` 上で **`variants: []`** となり、OpenCode 標準の `effort` バリアントは空である。
- `opencode.json` の `providers.ollama.models.<id>.variants` に `{ "id": "low", "settings": { "reasoningEffort": "low" } }` 等を定義することで、`--model ollama/<id>#<variant>` 形式での切替が機能する（`/api/model` への反映を確認）。
- `opencode run --thinking` を付けると、モデルの思考内容が JSONL の `{"type":"reasoning"}` イベントとして出力される。v2 の公開仕様通り、この内部推論は外部 status や一般投影へ出してはならない。
- **重要な品質差**: `gemma4:26b-mlx#none`（思考オフ）を OpenCode に渡すと `read` 1回後に `output: 3` トークンで停止してしまったが、思考オンの既定設定では同じタスクを完遂した。コーディングエージェント用途では安易に思考を無効化すべきでない。

---

## 8. セッションの保存・再開・コンテキスト管理

### 8.1 セッション保存と再開（OpenCode v2.2.5 実測）

- OpenCode v2 は `$XDG_DATA_HOME/opencode/opencode.db`（SQLite **WAL** モード、主要テーブル: `session_v2`, `session_message`, `session_part`, `session_inbox`, `project`, `worktree`, `permission`, `credential`, `account`）にセッションを永続化する。
- 実測で確認した操作:
  - **新規作成・ID取得**: `opencode run --format json` の全イベントに `sessionID`（例: `ses_...`）が含まれる。
  - **一覧取得**: `opencode session list --format json` で `id`, `title`, `created`, `updated`, `projectId`, `directory` を取得可能。
  - **同一セッション再開**: `opencode run -s <sessionID>` により会話文脈を引き継いで続行できた（ステップ1から Ollama 側 KV キャッシュ `cache.read: 4698` が効き 8秒で完了）。
  - **分岐（Fork）**: `opencode run -s <sessionID> --fork` により元セッションを汚さず新しい `sessionID` を生成して引き継げることを確認。
  - **エクスポート**: `opencode session export <sessionID>` で `{ info, messages }` の JSON を出力可能（v2 Adapter の障害調査・証跡退避に有用。ただし秘密除去が必要）。
  - **HTTP API**: `/openapi.json` 上に `session.interrupt`、`session.compact`、`session.context`、`session.diff`、`session.inbox`（`delivery: "steer" | "queue"`）が存在する。
- **Ollama 直接 API との違い**: Ollama `/api/chat` 自体は完全にステートレスであり、セッション保存・再開は持たない（OpenCode を使わない単純推論では親側が `messages` を管理する）。

### 8.2 コンテキスト管理と `num_ctx` ギャップの罠

- **重大な不整合リスク**: OpenCode `/api/model` が自動検出で表示する `limit.context` はモデルのアーキテクチャ値（`262144` や `131072`）である一方、Ollama の実際のコンテキスト長はサーバーの `OLLAMA_CONTEXT_LENGTH`（この Mac では `65536`、未設定かつ VRAM 24GB 未満の環境では既定 `4096` や `32768`）で決まる。
- さらに Ollama の `/v1/chat/completions`（OpenCode が使う経路）ではリクエストごとの `num_ctx` 指定が効かないため、**OpenCode 側が 262k あると誤認してコンパクション（`compaction.auto`）を発火せず、Ollama 側で暗黙に先頭コンテキストが切り捨てられる危険**がある。
- **対策**:
  1. Ollama 側の実効コンテキスト長を `GET /api/ps`（ロード時）または設定値から把握する。
  2. `opencode.json` の各モデル `limit.context` を Ollama の実効 `context_length`（例: `65536`）に明示的に一致させ、`compaction.auto: true` + `buffer` で安全に要約圧縮させる。
  3. 参考実測として、OpenCode のシステムプロンプト＋組み込みツール定義だけで初回入力に約 **4,700〜5,100 トークン**を消費するため、`num_ctx = 4096` では即座に破綻し、最低 **32,768〜65,536** が必要である。

---

## 9. ローカルモデルでのコーディング性能・資源使用量（実測比較）

隔離された合成 TypeScript リポジトリ（`src/clamp.ts` のバグ修正 ＋ `test/clamp.test.ts` への既存アサーションを消さない新規テスト追記 ＋ `shell` ツールでの `npm test` 実行）を OpenCode `--standalone run --format json --auto` で比較した。

### 9.1 コーディング精度と実行時間

| モデル (`variant`) | 所要時間 | ツール実行列 | バグ修正 | 既存テスト保持＋追記 | `npm test` 自己実行 | 総合判定 |
| --- | --- | --- | --- | --- | --- | --- |
| `gpt-oss:20b#low` | 25s (+8s再開) | 1回目: `read×2, edit`<br>再開: `shell, edit, shell` | ○ | **×（既存の `clampRange(15,0,10)` 行を削除して置換）** | 再開時 ○（ただし既存テスト欠落を見逃し） | **注意**（指示逸脱・破壊的編集リスク） |
| `gemma4:26b-mlx#none` | 19s | `read` のみ | × | × | × | **不合格**（`exit=0` で無編集終了） |
| `gemma4:26b-mlx` (既定) | 85s | `read×2, edit×2, shell` | ○ | ○ | ○ (2/2 pass) | **合格** |
| `qwen3.8:27b` (既定) | 127s | `read×2, edit×2, read×2, shell` | ○ | ○ | ○ (2/2 pass) | **合格（低速）** |
| `qwen3.6:35b` (既定) | **55s** | `read×2, glob, read, edit×2, shell` | ○ | ○ | ○ (2/2 pass) | **最良（速く正確）** |

### 9.2 CPU・GPU・メモリ使用量（単体 API ＋ OpenCode 実行時）

| モデル | 単体ロード (`load_ms`) | 単体 Decode 速度 (`eval_tps`) | `ollama ps` VRAM 占有 (64k ctx) | MLX KV cache + Workspace (`server.log`) | Runner プロセス RSS / CPU |
| --- | --- | --- | --- | --- | --- |
| `gpt-oss:20b` (`llamacpp`) | 6.6 s | 48.5〜50.6 tok/s | 12.91〜13.33 GB (100% GPU) | KV: 1,536 MiB + 54 MiB SWA | — |
| `gemma4:26b-mlx` (`mlx`) | 6.8 s | 56.9 tok/s (draft併用) | 18.30〜20.79 GB (100% GPU) | KV: 5.14 GiB + Work: 4.00 GiB | ~2.17 GB / ~49% (1コア未満) |
| `qwen3.8:27b` (`mlx`) | 5.6 s | 21.9 tok/s | 18.49〜20.20 GB (100% GPU) | — | ~6.04 GB / ~21% |
| `qwen3.6:35b` (`mlx`) | 7.0 s | 53.1 tok/s | 23.72〜24.40 GB (100% GPU) | KV: 3.60 GiB + Work: 4.00 GiB | ~3.18 GB / ~73% |

- 推論ボトルネックは CPU ではなく **Unified Memory 容量とメモリ帯域**。実測では全モデル 100% GPU オフロードされ、CPU 使用率は 14コア全体のごく一部（1コアの 21〜73%）に収まった。

---

## 10. 同時実行時の制約（実測）

| パターン | 結果 | 観測詳細 |
| --- | --- | --- |
| **同一モデル 2並列** (`gpt-oss:20b` × 2) | **直列キュー化**（破綻なし） | 単発 `2.74s` に対し 2並列は `2.82s` / `5.59s`。両方 `49〜50 tok/s` を維持し、Ollama 側で 1 スロットずつ順番処理された（`n_slots=1`, MLX も `parallel=1`） |
| **31.6 GB 相当の異モデル同時要求** (`gpt-oss:20b` 13.3 GB + `gemma4:26b-mlx` 18.3 GB) | **共存不可・自動退避** | 合算重みは `37.4 GiB` 以下だが、KV キャッシュ＋4 GB workspace を含む余裕不足（`available=24.5 GiB`）により Ollama が先にロード済みモデルを停止・退避し、毎回約 `7.4s` の再ロードが発生 |
| **42.0 GB 相当の異モデル同時要求** (`gemma4:26b-mlx` + `qwen3.6:35b`) | **共存不可・自動退避** | `gemma4` 完了後に即座に退避され `qwen3.6` を約 `6.5s` かけてロード |

### 設計への帰結

1. **`OLLAMA_NUM_PARALLEL` を安易に増やさない**: 64k コンテキスト時に並列スロットを増やすと KV キャッシュ（`3.6〜5.5 GiB` × スロット数）が即座に `37.4 GiB` Metal 枠を超過し、CPU オフロードまたはスワップによる極端な速度低下を招く。
2. **ローカル処理は「ホスト内 1 レーン＋使用モデル固定」を基本とする**: Local AI Manage v2 のスケジューラはクラウド枠とは独立した **`MachineCapacity`（例: `localInferenceSlots: 1` と `pinnedLocalModel`）** を持ち、別モデルを交互に叩くモデルスラッシングを防ぐ必要がある。

---

## 11. Local AI Manage v2 におけるローカル／クラウド役割分担

| タスク領域 | 推奨担当 | 理由・条件 |
| --- | --- | --- |
| **Issue トリアージ / 構造化メタデータ抽出 / 重複・ラベル分類** | **ローカル (Ollama 直接 `/api/chat`)** | `format` JSON Schema + `think: false` が 4/4 モデルで安定し、課金ゼロ・機密保持で高頻度に回せる |
| **小規模・明確なバグ修正 / 定型リファクタ / 単体テスト雛形追加** | **ローカル (`OpenCode + qwen3.6:35b` または `gemma4:26b-mlx`)** | 対象ファイルが狭く、既存の型検査・lint・テストで機械的に正しさを検証できる範囲。ただし**親側で diff と既存テスト非削除を必ず検証する** |
| **テスト失敗・lint エラーの有限自己修復（小規模）** | **ローカル (条件付き)** | エラー箇所が局所的なら有効。ただし同一失敗を繰り返す場合は回数上限で即停止しクラウドまたは人間へ渡す |
| **設計計画・複数ファイル横断機能実装・DB/RLS・認証・境界変更** | **クラウド (Codex / Claude Code 等)** | 今回小規模タスクでも `gpt-oss` の既存テスト破壊や `gemma4#none` の無編集終了が見られたため、複雑な依存関係やセキュリティ境界を伴う実装はクラウドモデルが必須 |
| **独立検証（Independent Review） / セキュリティ監査** | **クラウド（または別系統 Agent）** | ローカル実行モデルの自己報告を信用せず、特に本番影響・承認境界・差分妥当性は上位モデルまたは人間が検証する |
| **ローカル能力不足・コンテキスト溢れ・障害復旧 (`reconcile`)** | **人間判断 / 明示切替のみ** | v2 契約どおり、ローカルからクラウド課金経路への暗黙フォールバックは禁止する |

---

## 12. Issue `#31`・`#33` 実装への設計インプット（本番実装前の合意事項）

### Issue `#31`（OpenCode Adapter）向け
- **実行分離**: 管理下の各インスタンスで `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_STATE_HOME` / `XDG_CACHE_HOME` を専用ディレクトリに隔離し、CLI は常に `--standalone`（または管理されたポート／`--stdio` の `opencode serve` / `opencode acp`）で起動する。
- **Account / Auth 管理**: 同一 `server` / `opencode.db` スコープ内での `auth switch` 並行実行を禁止する（idle 隔離インスタンスでのみ切替）。クラウドプロバイダーを使わないローカル専用プロファイルでは `policies` で `ollama` 以外を `deny` し、`opencode/*` 無料クラウド経路を遮断する。
- **環境変数・設定保護**: `opencode.json` を親側が生成・ピン留めし、対象リポジトリ内の `.opencode` やプロジェクト設定によるプロバイダー・プラグイン・フックの上書きを拒否または再検証する。
- **能力発見とセッション**: `opencode --version` と `/api/model` / `acp initialize` の能力差異を検証し、Ollama 接続時は `limit.context` を実効 `num_ctx` に合わせる。`sessionID` と XDG 保存先 namespace を紐付けて管理し、`--fork` / `interrupt` / `compact` 対応を capability として表現する。

### Issue `#33`（Local LLM Adapter）向け
- **接続・モデル検証**: 接続先 URL が loopback（`127.0.0.1` / `localhost`）であることを検証し、`/api/tags` で取得したモデル名と `digest` をピン留めする。`:cloud` モデルや未導入モデルの自動 `pull`・クラウド自動切替を禁止する（`~/.ollama/server.json` / `OLLAMA_NO_CLOUD` 等の設定有無も診断に記録する）。
- **役割分離と能力発見**: Ollama Adapter 自体は編集・ツール実行を行わず、推論／Structured Output 用 capability（`tools`, `thinking`, `structuredOutput`, `contextLength`, `runner`, `sizeVram`）とホスト容量（Metal 枠・空きメモリ）を報告する。OpenCode 経由のローカル編集では OpenCode Adapter が `Ollama` backend と協調する。
- **エラーと枠の分類**: 契約上の `quota_limited` は持たないことを明示し、コンテキスト超過（`context_limited`）、メモリ不足／タイムアウト／キュー過負荷（`overload` / `resource_exhausted`）、runner 退避や接続断（`network_error` / `unknown_agent_error`）を正確に分離する。
- **Machine Capacity 予約**: `37.4 GiB` Metal 上限と `parallel=1` 実態を踏まえ、ホスト単位のローカル推論同時実行数を `1`（または実測メモリに基づく明示上限）で予約・調停する。
