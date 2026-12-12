# 利用枠と自動再開

## 利用枠の単位

`provider + poolOwner + pool + scope + window` を正規化キーとする。poolOwner は契約に従い Account、組織、subscription、credential project のいずれか。Account と pool の多対多関係を版管理し、認証プロファイルが増えても実契約の共有枠を分割せず、一つのルートに短期、週間、モデル群、組織全体、同時要求数など適用されるゲートをすべて列挙する。モデル別が確認できた時だけ model scope を使う。共有の根拠は公式契約、公式 API、管理者が確認した設定に限定する。

Codex の ChatGPT pool と独立契約の Claude Code は独立して前進する。OpenCode と Claude Code が同じ組織の同じ API pool を使うと確認できた場合は同じゲートに入れる。両方が Anthropic 製モデルを使うという情報だけでは共有を決められない。共有が不明のルートは管理者設定または調査まで個別に止め、疑わしい別経路へ振り替えない。

## 観測とスケジューリング

| 分類 | 次の処理 |
| --- | --- |
| 一時利用上限 | 公式 retry/reset の時刻を採用し、複数の確定ゲートのうち最も遅い時刻まで開始しない。過去・不正値や曖昧な地域時刻は unknown とする |
| 期限不明の利用上限 | 回数と次回時刻を永続化。初期案は 1 分から指数増加、最大 1 時間、加算 jitter。連続 6 回または 24 時間で circuit open。最長時刻は調査期限であり利用枠解除の推定値として表示しない |
| 認証／権限 | Account route を停止。人が認証または権限を回復し、再観測後に再開 |
| 課金上限、残高不足、請求不明 | spend gate で停止。管理者確認を要求。自動で新規キー、別 account、従量 API に切替しない |
| 通信障害 | 疎通は別予算で再試行。開始済みか不明なら予約を保持して照合する |
| コンテキスト上限 | 同一入力の自動再送を停止。許可済みで安全な checkpoint 作成、圧縮、手動判断へ |
| Content Safety / Copyright Filter | Task を保留し、人間レビューへ。利用枠の変更・自動再試行・別モデル/Agent/Account への切替なし |
| Unknown Agent Error | 終了と副作用を照合し、Worktree、差分、Checkpoint、Session を保持して要確認。一般的な再試行上限メッセージだけで quota や network と判定しない |
| 不明、競合する観測 | affected route を隔離。期限や残量を創作せず確認する |

各観測に source、取得時刻、対象 scope、freshness、有効時刻を保存する。古い「利用可能」が新しい「上限到達」を上書きしない。期限到達後も Pause/Disable、承認、所有権を再確認し、必要なら一枠だけ試行する。上限待ちと実装失敗のカウンターは独立させる。失敗確度が低い文字列は診断に使っても、自動再開や別課金を許可する信号にはしない。上限回避を目的とする account や資格情報の切替は禁止する。

## ネイティブ再開と引き継ぎ

1. 巻き戻さず採用できる Checkpoint、Worktree の canonical path、Git common dir、base/head、dirty 差分、排他所有権を照合する。未知の更新や symlink、外部 side effect は要照合へ送る。
2. Adapter/Account/認証プロファイル ID・世代/保存先 namespace/credential scope/Worktree/ネイティブ session ID が一致し、対象バージョンが再開可能と確認した場合だけ同じ session で開始する。保存識別子の喪失や不一致を新規実行で自動補完しない。
3. 別 Agent への handoff は許可された Task policy と明示された model/spend の範囲で新しい Session/Attempt を作る。commit/base、隔離済み差分、残作業、検証証跡だけを引き継ぎ、非公開 transcript や資格情報を転送しない。変更が入れば承認と検証を再束縛する。
4. Mac 再起動後は全 unresolved reservation を reconcile_required とし、boot identity、supervisor receipt、Worktree、Session、GitHub の結果を照合してから進める。期限到達だけでは再実行しない。既知の終了・状態保存・公開結果を確認できた範囲だけ自動復旧し、不明なら [復旧手順](migration-plan.md) の人間判断へ。

回帰として短期と週間の重複、共有 pool の別 Agent、無関係 pool、古い通知、時刻補正、連続 429、課金と context の誤分類、restart 後の早すぎる resume、session/認証プロファイル不一致、Pause 中の解除を検証する。 [複数アカウント](account-management.md) · [異常終了の詳細](agent-failures.md)
