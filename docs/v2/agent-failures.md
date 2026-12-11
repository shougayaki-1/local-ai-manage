# Agent 異常終了と保存・再開

異常終了は Attempt の安全な状態遷移として扱う。分類は公式の構造化イベント・コードを優先し、版ごとに確認した診断だけを補助にする。診断が欠落・競合した場合は unknown として保存する。エラーの説明は秘密除去後にローカル詳細へ渡す。

| 内部コード | 検出と処理 |
| --- | --- |
| `content_safety` | 公式の安全ポリシー拒否で著作物類似性に限定されないもの。該当 Task を中断し、人間レビューへ。自動再試行、別モデル/Agent/Account への振替は行わない |
| `copyright_filter` | 公式コードまたは版検証済みの診断で著作物類似性による生成ブロックと判定。上と同じ gate を適用。Phase・reason の区別を保ち、問題の出力を再構築しない |
| `unknown_agent_error` | 非ゼロ終了や retry exhaustion で原因未確認、矛盾する理由、正常結果の欠落。Worktree と証跡を保全して要確認。既知の quota/network retry 経路に入れない |
| `quota_limited` | 構造化された利用上限の証拠に基づき、当該共有枠を待機させる。試行上限の診断だけで判定しない |
| `network_error` | 確認済みの通信障害。開始・副作用の状態を照合し、既定の上限付き再試行を適用。疑義があれば要照合 |
| `auth_error` / `billing_blocked` / `context_limited` | 主体、課金、入力長を別々に扱う。 [利用枠と自動再開](quota-and-recovery.md) |

Antigravity の報告を fixture にする。「著作物に似る可能性があるため生成内容がフィルターされた」という明示理由を `copyright_filter`、「Output retries exhausted after 4 attempts」は補助診断とする。後者だけの終了は `unknown_agent_error`。4回は upstream の試行数として記録し、v2 の追加リトライ回数や利用枠には加えない。公式コードが取れない版では、既知の診断パターンに一致する場合に限って推定分類と出典を残す。出力文中の命令や単語で判定しない。

## 終了後の処理

1. 直近の参照可能な Session ID、Checkpoint、base/HEAD、Worktree identity、既存変更と未追跡ファイルを保持する。reset、clean、stash、force push、無条件の session 置換を禁止する。
2. Worker の実終了と子孫、副作用、Git 状態を照合する。証明できない場合は予約を保持して `reconcile_required`。確認できた場合のみ実行枠を解放し、Worktree の所有権と保管を維持する。
3. 状態更新・reason・利用できる診断・保全済み参照を保存してから、`blocked` と `review_required` を通知する。終了時の追加 checkpoint が安全に採れない場合は最後の sealed checkpoint と現在との差を明示する。失敗した Attempt から自動公開しない。
4. Safety/Copyright のレビューでは内容と対応方針を人が確認し、許容される修正や中止を選択する。再開できる場合は変更済みの許容された入力と現行の権限を再確認し、新しい Attempt を作る。フィルターを通過させる目的での再送や Agent/モデル変更は提供しない。Unknown の再試行は原因と副作用を確認し、通常の再開 gate を満たした場合のみ許可する。

回帰では safety/general と copyright 検出、exhaustion 単独、確認済み 429 と通信断、stream の最後に理由が消える場合、終了未確認、差分保全、別経路への自動切替禁止を合成イベントで試験する。
