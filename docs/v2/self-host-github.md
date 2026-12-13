# 初回の用語集：GitHub 読取と Draft の境界

**実 GitHub 接続は未承認・未検証。初回のローカル作業には公開を含めない。** 実装したのは [REST リクエスト・応答検証](../../src/v2/self-host/github-rest.ts) と [Git オブジェクト照合](../../src/v2/self-host/github-tree.ts)。認証や通信の既定実装はなく、ブラウザー・Worker・Issue 本文からこの API を呼ばせない。実資格情報も実リポジトリでの動作試験も使っていない。

## 読取だけの場合

信頼側で GitHub.com の shougayaki-1/local-ai-manage、所有者とリポジトリの数値 ID、本人の GitHub 数値 ID と認証世代、develop/v2 の SHA、許可した一件の Issue 番号・不変 ID・内容 digest を固定する。内容は承認した原本のタイトルと本文（null を区別）から `issueDigest(title, body)` で算出する。GitHub から今回取得した値を無条件に承認値へコピーしない。

有効期限付きの本人の読取許可 `issue-only` がある場合のみ `new GlossaryGitHub(scope, port).readIssue()` を使用する。認証付き GET は本人、リポジトリ、指定 Issue、基底 ref に限定。PR 行・移転・別アカウント・内容の差替え・不明・期限切れは停止。返却値は照合済みの指定値だけで、Issue の自由文はプロンプトや表示に引き渡さない。認証値は取得・保存せず、許可済みの資格を所有する側でのみ発行元・世代・対象・期限・権限を毎回確認する。

## 将来の別承認：Draft 作成のみ

- ユーザーの明示許可、正式な検証・独立レビューに紐づいた現在の権限、最初の世代の Task・Attempt・Checkpoint・検証記録・policy revision・両 SHA・原文と完全差分の SHA-256 が必要。`publish(deps, job)` は [#35](github-publication.md) の `publishDraft`、Gate、Supervisor の未解決証跡の検査、承認と SQLite outbox を通す。承認・検証の正本は信頼側に置き、UI 入力をそのまま `current()` にしない。
- 最初は ref がないことを確認し、outbox の `pushing` まで保存して `github_manual_ref_required` で停止する。アダプター自身は push、ref 作成・移動・削除を行えない。別途許可された人がこの時点で初めて固定の `v2/publish/<key>` を準備した場合に限り同じ job で再照合する。先に存在した ref は採用しない。
- base 直上の単独 commit で、追加したファイルは `docs/v2/self-host-runtime-glossary.md`（100644）だけと証明する。基底と候補のルートから docs/v2 まで各階層を非再帰で読み、Git tree のハッシュを再計算し他の項目の完全一致を確認。blob の Git ID、サイズ、UTF-8・LF・末尾 LF、16 KiB 上限、原文と Worktree と同じ形式の patch の両 digest が一致しなければ止める。
- 閉鎖済みを含む全状態の PR 一覧で、管理 marker **または** head ref に当たるものを抽出する。本文・タイトル・主体・両 repo・ref・SHA・open Draft・番号・不変 ID を個別 GET とも照合。最大 100 件×10 ページ、1 応答 4 MiB、リクエストごとに 10 秒。リンク不整合、打切り、100 件ちょうどで次ページの有無を証明できない場合も「該当なし」とは扱わない。
- REST 単体では複数 ref と PR 不在の原子的 CAS は保証されない。したがって `guardedCreate` は、照合開始から結果確定まで対象 repo・Issue・両 ref・PR 作成の競合をサーバー側で排除でき、送信直前にもその排他・同じ本人権限・送信 ID の一度限りの使用を確認できる別の制御が必須。単なる GET→POST、トークン保持、ローカルロックや ETag だけでは不可。**この実制御は未接続。実証できない場合は公開機能を有効にしない。**
- POST は `creating` の永続化・再検査後に同期開始。固定題名と参照番号・管理 marker のみ、draft=true。レスポンスだけで成功にしない。紛失・失敗・停止後は再 POST 禁止。保存済みの同じ job で PR と ref のみを再照合し、唯一の正しい結果が証明できなければ記録を維持して人が確認する。マージ・Ready 化・ラベル・デプロイの経路はない。

## 検証と一次資料

`node --test test/self-host-github.test.ts test/github-publication.test.ts`。新規試験はネットワークを使わず、合成 HTTP、実際の SQLite outbox、テスト用 Domain・Gate で確認する。

GitHub REST [API バージョン](https://docs.github.com/en/rest/about-the-rest-api/api-versions)（2026-03-10）、[本人](https://docs.github.com/en/rest/users/users#get-the-authenticated-user)、[リポジトリ](https://docs.github.com/en/rest/repos/repos#get-a-repository)、[Issue](https://docs.github.com/en/rest/issues/issues#get-an-issue)、[ref](https://docs.github.com/en/rest/git/refs#list-matching-references)、[commit](https://docs.github.com/en/rest/git/commits#get-a-commit)、[tree](https://docs.github.com/en/rest/git/trees#get-a-tree)、[blob](https://docs.github.com/en/rest/git/blobs#get-a-blob)、[ページング](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api)、[PR 一覧・詳細・作成](https://docs.github.com/en/rest/pulls/pulls)。
