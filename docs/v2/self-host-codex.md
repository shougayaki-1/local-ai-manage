# 初回の自己ホスト：Codex との接続条件

**現時点の証明は合成試験まで。** macOS の実 CLI、保存済みログイン、実アカウントの残量や請求設定、実推論は未確認。以下は将来それぞれ許可された場合の手順であり、読み取り専用の事前調査では起動しない。CLI の起動や使用状況の照会自体がローカル書込み・通信を伴い得る。`refreshToken:false` は「強制更新を指示しない」であって、内部の更新や副作用が皆無という保証ではない。

## 対象と責任分担

- 既存対象は codex-cli **0.172.0**（6.3 Astra を除く）、既存 Adapter **codex-v2.4**、**App Server / stdio** のみ。既存 exec 経路を削除しないが、初回は exec・再開・別 Account・別モデルへの切替を受け付けない。明示したモデル ID と強度が一致しなければ停止する。
- [OfficialCodexAccount](../../src/v2/self-host/codex-account.ts) は既存 AccountManager の CredentialBackend。管理された単一の公式 ChatGPT ログインの照合用であり、ログイン画面起動、資格情報の複製、手入力された API キーの取込み、workspace 切替、課金枠の追加は行わない。アカウントを事前に固定できない場合は「最初に見つかったもの」を採用しない。
- オペレーターは別途許可された登録時に、専用プロファイルの世代・namespace、公式の user ID・選択 workspace ID・対象ログインの識別子、バイナリの実体と SHA-256、使用するモデル・強度・枠の対応を確認する。メール、表示名、プラン名、ログイン成功表示だけでは不足。ログイン識別子や home はローカルの信頼済み設定境界内、プロフィールとプロバイダ識別子は内部用。生の応答を GUI、GitHub、ログ、Session、Checkpoint に載せない。
- [実体検査](../../src/v2/self-host/codex-files.ts) は実行ファイルの絶対実パス・所有者・モード・開いたファイルの同一性とダイジェスト、専用 home の所有者・0700・所定の上書きファイル不在を確認する。これは OS 隔離の代替ではない。パス検査と起動は単一の原子操作ではない。専用ディレクトリ・鍵管理・設定・通信先・親プロセス・子孫プロセスの隔離、並行変更の遮断、追加請求不可を別の信頼済み主体が確認できない場合は許可しない。
- 観測許可と実行許可は別。観測ポートは標準入力を外部へ渡さず、親の環境変数を継承せず、指定した CODEX_HOME のみを渡す。実行ポートはプロセスを生成しない。Scheduler、Gate、Supervisor が永続化した起動権と、対応する一回限りの Worker パイプが必要。

## #61 の 0.177.4 限定経路（合成接続のみ検証）

- [固定したリリースと実体ハッシュ](../../src/v2/codex/protocol-version.ts) の組だけを照合する。3引数の `OfficialCodexAccount` はこの版では観測専用で、モデル一覧の診断しか返さない。起動候補は、信頼された組み立て側が4引数目に固定された #61 の `PinnedPilot` を渡す場合だけ。最新版への自動追従、別モデルへの代替はない。
- 固定の fresh / `gpt-6.3-astra` / low / stdio に限り、一般の `forDispatch` を許可せず、専用照合後のアカウント情報を既存の Scheduler へ渡す。専用の Worker でも同じ起動権・入力・プロファイルを再照合し、[turn/start](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/schema/json/v2/TurnStartParams.json) の `serviceTierForTurn: "default"` を明示する。応答喪失時は再送しない。
- [account/rateLimits/read](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/account.rs) では codex の primary 300分、secondary 10080分、同じ枠と世代の対応を要求。thread 作成後の再読取には threadId を渡す。利用許可不明、残高不明、枠の矛盾は拒否する。これらは拒否材料に限り、残高ゼロ・Standard 指定・画面上の設定は、将来の追加支出禁止の証明にも実行許可にもならない。
- 実署名、実行能力、外部の支出拒否証跡、実機隔離、旧実行系との排他、本人による一回限りの承認等は別途必要。合成試験の成功は実機実行の確認ではない。再現: `node --test test/v2-self-host-issue61-wire.test.ts`。

## 観測から起動まで

1. 専用 AccountManager に登録した同じプロファイルについてのみ観測を明示許可する。Agent のバイナリ、バージョン、アカウント、認証世代、枠、経路を固定する。CLI は利用者が別途許可した公式ログインを前提とする。観測用の home でスレッドやターンは作らない。
2. `initialize` でバージョンと home を照合し、`account/read` と experimental `accountSession/list` を併用する。ChatGPT 認証、OpenAI 認証の必要性、双方の user ID、唯一のアクティブログイン、選択 workspace を比較する。対象版で experimental API が利用できない場合は保留する。不一致では同じ観測器を再利用せず、世代とアカウントを人間が再照合する。
3. `modelProvider/list` と全ページの `model/list` で標準 openai、上書き先なし、明示した可視モデルと強度、暗黙のサービス階層なしを確認する。baseUrl が null だけでは安全な宛先の証明にならないので、設定とネットワークの隔離は引き続き前提。実行時にはさらに thread の実効モデル、強度、サービス階層、cwd、sandbox、書込み先とネットワーク禁止を [既存 Adapter](./codex-adapter.md) で照合する。
4. `account/rateLimits/read` の workspace、limitId、窓ごとの分数・有効な reset、通常利用の明示許可、上限到達の有無、重複した窓の整合を確認する。判定は最長30秒、該当 reset を越えて再利用しない。**使用率から実行可能回数を推計しない。** 残量の根拠、実行能力の実測証拠、既存の永続予約、追加請求を許さない予算・外部制御が別途そろわなければ開始できない。合成の残量や runtime 証拠を本番へ流用しない。
5. 同じ接続で再度本人確認し、正常な EOF と観測プロセスの正常終了まで待つ。登録済みの Agent・Account・世代・経路と観測ごとの request ID を結び付ける。別の観測器・home・ログイン・枠の対応への転用を拒否する。
6. 実行側は固定の [用語集プロンプト](../../src/v2/self-host/scope.ts) のみ。`createCodexRun` は保存済みの launching Execution と LaunchIntent を確認し、同一 Worker の接続で provider・枠と本人を再照合する。最終的な作業ツリー等の検査後も、起動権・本人承認・期限を確認してから `turn/start` を一度だけ送る。切断や応答喪失を「未起動」と推定して再送しない。
7. 返却するのは正規化した AgentRun。実際の thread.id は Session.nativeId、ローカル Session ID とは別。正常に最後まで読めた場合でも、候補はローカルの Checkpoint ID だけ。証跡の保存、独立したプロセス終了・副作用照合、対象ファイルの検査と seal は既存の Supervisor / Domain と別の検証担当の責務。AI の回答は承認にも公開許可にもならない。

## 再検証

`node --test test/v2-codex.test.ts test/account-manager.test.ts test/v2-self-host-codex*.test.ts`

実行する外部プロセスはテスト内で作る合成 Node 応答器のみ。認証やネットワークは不要。別主体・異なる設定、観測失効、配信直前の Pause、古い承認、応答喪失、Session と候補 Checkpoint の結合を検査する。実機上の挙動は別途検証する。

公式根拠：[認証方式](https://learn.chatgpt.com/docs/auth)・[App Server の通信と版ごとのスキーマ](https://learn.chatgpt.com/docs/app-server)・[0.172.0 の workspace と provider 契約](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/README.md)・[同版 AccountSession](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/schema/typescript/v2/AccountSession.ts)・[GetAccountResponse](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/schema/typescript/v2/GetAccountResponse.ts)・[Model](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/schema/typescript/v2/Model.ts)・[GetAccountRateLimitsResponse](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/schema/typescript/v2/GetAccountRateLimitsResponse.ts)。これらは通信仕様の根拠であって、当該ユーザーの利用権や実行可能性の証明ではない。
