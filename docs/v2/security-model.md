# セキュリティと信頼境界

現行資産は [監査](legacy-audit.md) を参照。以下は設計上の不変条件。検証対象は合成 repo/資格情報のみとする。

| 境界 | 維持する条件と検証 |
| --- | --- |
| ブラウザー → daemon | loopback の実アドレスと明示ポートを既定にする。Host と送信先 interface を照合し、正確な Origin、CSRF token、Fetch Metadata、認証 cookie を mutation 前に検証。欠落/不正値は拒否。更新は revision と command receipt を使い、再送で副作用を重複させない。認証前に詳細状態を返さない |
| Bootstrap / IPC | owner-only Unix socket、短命一回用 nonce、宛先 Origin との束縛、URL fragment による受渡し、秘密キャッシュ禁止。セッション失効・ローテーションを監査。TLS の配備では Secure cookie を使い、loopback 以外で平文経路を新規既定にしない |
| Tailscale | opt-in で明示インターフェースだけを公開し、tailnet policy とアプリ認証を重ねる。送信元が VPN 上でも管理権限を自動付与しない。Host/Origin と TLS 終端を固定し、信頼済み proxy 以外の forwarding header を無視。非 VPN 経路、誤設定、loopback 向け URL の流用、認証なしを試験 |
| GitHub・外部入力 | Issue 本文、コメント、reaction、PR、repo の設定とスクリプト、モデルの応答は外部入力。正規化・サイズ制限し、trusted policy の変更、コマンド登録、認証の根拠に使わない。reviewer は不変 GitHub actor ID と権限を確認し、bot marker・request ID・最新 binding を検証 |
| Agent/Verifier 起動 | 管理者固定の executable、argv/cwd、env allowlist、hook/plugin 許可、network policy を supervisor が検査する。clone 内の npm scripts 等はコード実行として隔離する。Git Worktree はファイルの作業場所。OS レベルで別権限・ファイル・プロセス・ネットワークを制限し、制限を検証できない Worker は production 権限で起動しない |
| 秘密・データ | GitHub read / publication、Agent login、検証を用途別に分け、専用 HOME/認証 scope。raw secret を DB/GUI/Issue/trace に置かず Keychain 等への参照を保持。環境変数・パス・ログを最小化。業務データを別 Agent に移すには専用 policy が必要。子プロセスと GUI は他 Account の資格情報を参照できない。認証プロファイルは公式の選択・保存手段で隔離し、非公式な OAuth 操作を禁止する |
| ローカル詳細と外部 status | 送信経路と payload を独立させる。loopback の詳細は Project ごとの権限と秘密除去を要求。HTML、内部推論、資格情報、権限を超えた Account データを返さない。ローカルパス・Session ID・会話・差分は外部 status に載せない。 [GUI データ契約](local-gui-data.md) |
| 本番 | 本番 DB・テナント・デプロイ・管理資格情報へ経路を持たせない。外部作用を伴う verification は独立した合成環境と明示 scope に限定。project ごとに branch push による自動デプロイを査定し、抑止が確認できない場合は公開不可。CareRecord 固有の disposable DB を汎用実行へ移植しない |
| 人間承認 | approval は actor、repo/Issue、操作/カテゴリ、base/head/diff digest または現行 Issue digest、必要時テスト scope、policy/revision、有効期限を束縛。bundle の一部許可を他カテゴリに拡張しない。仕様の再評価、運用障害の解消、安全なローカル検証、公開、マージを別操作にする。予約時と副作用直前に再確認 |
| PR / マージ | publisher は許可 head の push と Draft PR の作成に絞り、base push、production deploy、マージに必要な権限を持たない。マージは人間と branch protection に委ねる。公開結果を確認できない場合は同一 intent を照合 |
| 停止・復旧 | global/project Pause と Disable が予約後の起動にも間に合うよう fence を検査。Stop/Cancel は独立し、実際の終了まで枠を保持。回復時の排他・承認・副作用照合を迂回しない |

最低限、未認証 401、Origin/Host/CSRF 誤り、nonce replay、IPC symlink、範囲外 path/env、親承認を装う Issue、publisher の過権限、検証中の差分差替え、応答喪失と二重公開を fixture で試験する。詳細ログは権限付きローカル投影から提供し、外部 status への誤配信、権限の異なるイベントストリームへの横断アクセス、認証プロファイル変更とセッション拒否を試験する。
