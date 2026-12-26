# 合成アダプターの対応状況を確認する

4種類のアダプターを統合した開発用チェックアウトで、Node.js 24.12 以上を使って次を実行します。

```sh
node scripts/v2-capability-audit.mjs
node --test test/v2-capability-audit.test.ts test/v2-capability-samples.test.ts
```

引数はありません。Codex の App Server はメモリ内の応答、Claude の SDK と OpenCode は合成の接続情報、Antigravity はメモリ内の試行を使います。各実装の `discover` を呼びます。インストール済みの CLI、実際の認証、通信、課金、永続予約、実行開始には接続しません。

出力は固定した仮想時刻での例です。試行ごとに要求したモデルと推論強度、実行、同一セッション再開、取消、途中指示の判定を表示します。強度の null は既定値を指定した例です。導入済み製品の能力や実効値、実行許可を示すものではありません。

- `supported` は対象の経路・版に一致する期限内の合成実行証拠がある場合です。
- `unsupported` は同じ条件について明示的な非対応を取得した場合です。例では OpenCode のセッション読込を無効にしています。
- `unknown` は証拠の欠落、期限切れ、競合、経路の相違などです。Antigravity の途中指示は照会結果に含まれないため不明です。

`observedAt` と `validUntil` は証拠自体の観測時刻と期限です。判定は出力の `at` 時点に限ります。証拠の期限が試行期限より後でも、試行の期限は延長されません。OpenCode のセッション読込・取消は明示的な false の場合だけ非対応とし、観測の欠落や不正値は不明とします。

共通関数 `auditCapabilities(spec, agent, response, now)` には、信頼済みの試行と同じ照会で得た証拠だけを渡します。証拠自体には試行IDがないため、異なる試行からの転用を検出できません。認証、残量、料金、権限の判断には使用しません。
