# #21 自己ホストの最初の1件

## 実装された範囲と起動判定

対象は `shougayaki-1/local-ai-manage` の `develop/v2`、本人が承認した Issue 1件、成果物 `docs/v2/self-host-runtime-glossary.md` の新規追加1件だけ。モデル、強度、アカウント、専用認証ホームは空欄のまま。自動再開、別アカウントへの切替、実行枠の迂回、有料経路、マージはない。

**実機SOPの判定は起動不可。** 実機の独立した排他・子孫隔離・外部副作用証明、公式経路の費用超過防止、短期・週間それぞれの絶対予約ラン数、正確なAccount/モデル/強度、GitHubの公開権限と排他は未取得・未承認。コード・合成試験の成功を実接続完了と扱わない。WindowsやユーザーのMac環境をこの工程から操作しない。本人への次の作業は [Mac読み取り専用プロンプト](mac-readonly-prompt.md)。承認の順番は [初回の承認と停止条件](self-host-mac-approval.md)。

## 境界の実装

| 境界 | 実装と保持条件 |
|---|---|
| 作業と承認 | `pinPilot` が repo ID、Issue ID・本文ハッシュ、base SHA、Worktree、Task、provider、認証世代、ルートを固定。人のオフライン許可は予定と別契約、UIからは変更不可。Issue本文は読み取り照合専用でプロンプトに混ぜない。 |
| 予約・起動 | 同時実行1、正式な短期・週次枠からゼロ円で予約。割合や利用可の表示から絶対枠を推測しない。SQLiteの予約後、Gate・Supervisorの既存の一度限りのClaim以外ではspawnしない。新しいプロセスは macOS専用・専用経路・明示的組立だけ。 |
| 認証と実効値 | `OfficialCodexAccount` / `createCodexRun` が隔離した同じ公式App Serverプロトコルで別々に確認。バイナリとプロファイル世代、OpenAIプロバイダー、公式アカウントとworkspace、モデル・推論強度・既定ServiceTier、利用枠を照合。実行チェックの応答は予約残数の加算に使わない。 |
| 保存・独立終了 | 既存Scheduler/Domain/Gate/SupervisorにSessionとイベントを保存。完了は候補で、独立した全子孫・外部副作用の観測を待つ。未追跡候補の独立証跡を先に記録。別承認のローカルcommitと完全一致したときだけ `seal`。Gitの差分・Blob・モード・余分なファイルを確認。 |
| 変更解説 | `explain` は封印済みCheckpoint、差分本文、検証・独立コードレビュー結果と独立編集者の照合に紐付け、専用SQLiteに保存。AIの回答や推薦だけで承認しない。SHA・結果・独立証跡が変われば表示から失効。実AI接続は個別承認、今回の試験はポートの合成Agentのみ。現状のパイロットUIは実行と状態表示専用、解説の取得は信頼済みコントローラAPIのみ。 |
| GitHub | [Issue・Draftポート](self-host-github.md)。読み取り・公開を別クレデンシャル／別許可で結び、#35の永続outboxを再利用。プロダクトはremote refのpushをしない。独立した同一範囲の排他を提供できない限り、RESTの読み取りの直後に勝手にPOSTしない。実接続・公開試験は未実施。 |
| GUI | loopback専用、Originと一回限りのsession/CSRF、入力は3識別子のみ。最新のコミット済みの状態だけを表示する。失効・応答不明・照合待ちはクリックやリロードで再試行しない。他の操作や公開ボタンを置かない。 |

## 保存と応答喪失

`self-host-pilot/` は既存環境と別、所有者のみアクセス。クローン・Worktree・認証ホームは配下の専用 `worker/`。本体の `scheduler.sqlite` と、同じ計画キー・同じ世代に結び付けた `request.sqlite`、`narrative.sqlite` の3ファイル。単一トランザクションとみなさない。要求を先に確定した後にSchedulerへ渡すため、応答喪失時の隙間は「不明」で保持し、別Attemptで埋めない。再オープンは既存証跡の観測・照合のみ。バックアップ・復元時は保守停止で揃えた3ファイルとScheduler Position、候補の独立証跡・Gitオブジェクトを照合。整合した運用手順の実機確認は未実施。元ファイルや稼働サービスに触れず、専用の空ディレクトリ/合成環境で練習する。

## 開発検証のみ

```sh
node --test test/v2-self-host-*.test.ts test/self-host-github.test.ts
npm run typecheck && npm run lint && npm run build
node_modules/.bin/vite build --config vite.pilot.config.ts
node test/browser/self-host-pilot.mjs
```

既存と共有の保護を変える際は旧ブラウザ、既存永続化と独立試験も確認する。本番の認証値、シェル環境の秘密、ユーザー名や外部Sessionの生の値を成果物に含めない。
