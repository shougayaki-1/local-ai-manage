# #20 / #41 — 合成環境の読み取り専用ランタイム

この段階は**表示の受入**。運用有効化、DB 移行、実際の Worker、アカウント、
GitHub、canary は含まない。v1 の実装と通常の起動コマンドは変更しない。

## 再現

- Node 24 の隔離環境で依存関係を準備し、
  `node --test test/v2-runtime-status.test.ts test/v2-runtime-http.test.ts`。
- GUI と組み合わせたツリーで `npm run build:runtime` の後、
  `node scripts/v2-status-preview.mjs --web dist/runtime`。
  信頼するローカルビルドのみ指定。標準出力の一回限りの URL を同じ端末で
  2 分以内に開く。ログ・スクリーンショット・共有クリップボードには残さない。
  期限切れならプロセスを終了して再開。Ctrl+C で表示、合成実行、専用 DB を順に破棄する。
- 共有 Pool 最後の 1 枠での実行と待機、独立 Pool の実行、各 Session の進捗、
  認証失効、終了証明不足、停止、sealed candidate を確認。3 秒ごとに既存の
  Scheduler.observe から独立 Pool の合成観測を保存し、画面の revision を追う。

## 保存・観測の境界

Scheduler.synthetic 専用に新規の所有者限定一時ディレクトリを作る。
パス、復元元、運用データは受け取らない。別カタログ 41001 は既存 36001 と同じ
Domain / Gate / Supervisor / Quota / Scheduler に、**生成時だけ**の表示用
メタデータを加える。通常の 36001 はこのファイルを受け付けず、逆も同様。
バックアップ、再オープン、DB 互換移行は提供しない。ラベル・初期予定・指定経路・
認証の正規化済み初期観測は同一 WAL の commit manifest の対象。認証プローブ、
内部診断、実行指示、実行許可を保存・返却しない。

表示は read-only handle と 1 回の SQLite 読み取り transaction に限定する。
状態は実際の保存済み Task と Attempt、各々の head、配信・終了証跡、
Session・進捗イベント、Quota hold と消費、Gate、sealed Checkpoint から投影。
Task 単独の更新や遅延報告で 2 つの head が変わっても同一 Attempt で束縛する。
未予約の初期予定は attempt=null、待機理由はその時点で証明可能な制約だけで、
予約成功や履歴の代用ではない。Session 進捗は件数だけで、割合や内部推論は
合成しない。検証・承認の証跡や heartbeat がなければ未計測。認証は取得時の
観測であり、期限後は古い情報になる。現在の権限の代わりにはならない。

時計は非同期待機の**後**、同じ DB snapshot を固定した上で取得する。
未来の観測や過去への巻き戻りは拒否。cursor は generation:revision:root。
同じ revision では観測時刻と期限判定以外を変更しない。commit 失敗・読取競合・
権限外 Project/Account に、メモリ上の未保存値や別経路で応答しない。

## 配信と認可

127.0.0.1 の空きポートだけを使用。Host と port、Origin、Fetch Metadata を
照合。URL fragment の乱数を直ちに履歴から消し、同一 origin の専用 POST で
一度だけ短命の HttpOnly / SameSite=Strict Cookie に交換する。URL クエリ、
CORS、認証ヘッダー、外部スクリプト、インラインスクリプトを許可しない。
MUI の動的スタイルだけ inline 許可。信頼するローカル端末・ビルドが前提で、
他のローカル管理者やネットワーク公開への防壁ではない。

認証後の GET /api/v2/snapshot と GET /api/v2/events は同じ認可 scope と
厳密なローカル schema を使用。SSE は差分でなく、アイドル時も 2 秒ごとの
全体 snapshot。連続配信では複数 commit を 1 フレームに集約できる。
再接続 ID が同一世代の同一または直前の root でなければ reset で切断し、
再取得を求める。アイドルでも 30 分の期限または失効で切断する。
上限 8 購読、各 512 KiB。write 停滞中は追加フレームを一切作らず、
drain で最新状態を読む。10 秒停滞後の次周期で破棄する。
未認証の GET /api/v2/status は別 SQL・独立 schema で version と列挙型の
全体状態のみ。ローカル詳細からキーを削る方式ではない。

## Worker 側と未対応境界

合成 v2 TelemetryPump は読取開始から永続化完了まで未完了 Promise を 1 つ
だけ保持し、後続 tick を合流、失敗時は明示的な次回 tick でのみ再試行する。
遅延書込、失敗、停止 drain を独立に試験。これは producer 契約の確認で、
実 Worker への導入・DB に heartbeat を表示する機能とは別である。
従来の engine/care-record/telemetry.mjs は非同期 open 前に queued を解除する。
隔離診断で書込中に追加 1 件を予約し得ることを確認する。v1 の実装、
デフォルト Worker、旧 snapshot 収集は本変更で修正していない。

## 操作接続の条件

この段階の HTTP には実行・承認・再開・公開などの変更 API がない。
読み取り専用の独立受入後に限り、合成権限、Origin・CSRF、対象ごとの認可、
最新 revision、実際の Project/Account/Quota と差分・検証証跡を再確認し、
既存 Scheduler/Gate/Recovery/Publication を通す。再実行できない操作は利用不能を
明示し、表示上の値を権限にしない。実運用への接続は別途承認が必要。
