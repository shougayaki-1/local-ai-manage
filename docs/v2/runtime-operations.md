# ローカル合成操作の受入手順

読み取り専用版は [runtime-readonly.md](runtime-readonly.md) を参照。
以下はその独立受入後に加える**操作ありの試験モード**であり、通常の起動コマンド、
実アカウント、運用 DB、既存 Worker、実 GitHub、デプロイには接続しない。

## 再現

- Node 24 で `node --test test/v2-runtime-controls.test.ts`。通信層なしで
  Controller から実際の SQLite / Scheduler / Gate / Supervisor / Recovery /
  Publication を通す。Agent・認証・プロジェクト観測・プロセス・GitHub は合成。
- GUI と通信層の揃ったツリーでは、ビルド後
  `node scripts/v2-status-preview.mjs --web dist/runtime --operations`。
  引数を付けなければ従来の読取専用。信頼できるローカルビルドだけを使う。
  一回限りの URL、セッション情報、CSRF 値を保存・転送しない。
- 合成データの作成後に自動投入や定期的な書き込みはしない。SSE の観測時刻、
  観測と承認の期限は書き込みなしでも進む。終了時はローカルの試験データを破棄する。

## 見る場所と成功条件

| Issue | 操作と確認 |
|---|---|
| メモの絞り込み | Project 既定を synthetic-pro / high、Issue を pinned-model / exact に選ぶ。停止解除、Pause、Disable、Enable だけでは起動しない。キュー投入時に Issue 優先で実際に起動する。 |
| 検索結果の並び順・一覧の余白 | 前者が共有枠の最後の 1 件を使用。Cancel の後も使用済みの枠を返金せず、後者が勝手に起動しない。 |
| 日付の表記 | Pause / Disable は実行中の強制終了ではない。Cancel 後、独立終了証明を経てから明示的再開。同じ Session で新しい Attempt。 |
| 入力欄の改善 | 認証失効。UI から上書き、再ログイン、代替アカウントへの自動迂回はできない。 |
| ページ移動 | 独立終了証明のない状態を表示。合成環境で終了の証拠が利用可能になった後に明示的に照合。再開は別操作。 |
| リンクの文言 | 実際の差分に誤字を含み検証失敗。承認や公開は不可。明示的 handoff で既存の sealed Checkpoint を引き継ぎ、新しい Session で修正。中断した repair を無条件で再開する経路は提供しない。 |
| 見出しの修正 | 差分を確認し検証、ローカル承認、合成 Draft 公開を別々に行う。成功時の Task は review。マージ経路はない。 |

## 権限と保存境界

- HTTP 側で認証・Origin・CSRF・操作権限を検証する。Controller は対象 Project、
  Account、操作の範囲、画面の commit cursor と、現在の選択肢を再検査する。
  入力は cursor・optionId・requestId のみ。画面の差分、状態、承認、実行経路、
  指示文をそのまま権限にはしない。操作は 1 件ずつ、同じ遷移の結果の記憶は直近
  256 件まで。永続的な重複防止は Scheduler の履歴と Publication の outbox が担う。
- 操作用の新規専用カタログ 41002 は復元、再オープン、41001 / 36001 との
  相互利用を禁止。通常の実行履歴に加え、Project の承認済み経路の表示用記録、
  固定の合成差分、検証・承認の履歴を同じ WAL と manifest に追記する。
  権限は Project Registry、Account Manager、Quota Manager から取得し直す。
  起動前の予定は attempt=null、予約と起動の権限は Scheduler のみ。
  認証の観測期限切れ時は合成バックエンドの観測を更新し、再検査する。
- Cancel と手動の終了照合は、操作開始時だけでなく、対象の LaunchIntent へ
  束縛した権限を Journal の書き込み transaction 内でも再検査する。保留していた
  合成終了証明は明示的な照合中にのみ独立に再観測し、その前後で再認可する。
  権限を失った要求で新たな停止要求や終了証明は記録しない。一方、すでに確定した
  終了証明からの replay・Gate 確認・ACK など安全な後処理は、セッション切れで
  妨げない。応答できなかった操作の結果は再認証後の保存済み状態で確認する。
- 対象の Checkpoint・差分全体・base/head・UTF-8 本文 SHA-256 を照合し、
  修正前後の本文と期待する表記を実際に検証。これは合成課題の検証で、
  外部コードを実行するビルドサービスではない。承認はその差分と世代に限定し
  5 分で失効。送信前に権限と記録を再検査する。
- Publication の別 DB と合成リモートには、Scheduler DB との同時コミットを
  仮定しない。応答喪失は不明のまま表示し、明示的再実行で既存のリモート効果を照合。
  その間に承認が失効した場合、元の保存済み Attempt と prepare の一致を検証し、
  新規の明示承認を要求する。重複 Draft を作成しない。
- 簡易操作の制限：対象は上記 8 件、経路選択は未起動の 1 件について 2 組の
  事前承認済み Account / Agent / モデル / 推論強度のみ。新規設定のインポート、
  既存 Session の経路差し替え、自由入力、権限の昇格、自動再試行、外部送信は対象外。
