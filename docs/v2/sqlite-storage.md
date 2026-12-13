# SQLite 実行履歴と復元手順 (#25)

[Scheduler #36](scheduler.md) は新規専用カタログでのみ台帳を同居させる。既存ファイルへの暗黙の移行や部分復元は禁止。

対象は develop/v2 の [Domain](domain-model.md)、[Ownership](execution-ownership.md)、[設計監査](execution-audit.md)。v1 の起動経路、運用 DB とサービス設定は変更しない。Node 24.12.0 の node:sqlite で実装し、追加依存はない。この Node では ExperimentalWarning が出る。同期処理なので大きな履歴の検証や移行は専用プロセスで行う。

## ファイルと schema

専用ユーザーだけが読めるローカルディレクトリ (0700、umask 077) に新規 DB を作る。共有ネットワークドライブとハードリンク経由の別名は使わない。全接続で foreign_keys、synchronous=FULL、WAL を使用する。起動時に [migration1](../../src/v2/sqlite/database.ts) を空の version 0 だけに適用し、application_id 25001 と user_version 1 を同時に確定する。旧テーブル、未知の版、制約や trigger の欠落は拒否する。次版は現版の検証後に専用 migration を追加し、更新前の backup から別ファイルへ戻せることを試験する。

### 検証する範囲

起動時と Store / Ledger の各 transaction 開始時に、同じ読取 snapshot で main.sqlite_schema の type、name、tbl_name、sql を migration から生成した参照 DB と比較する。名前の前方一致による除外は行わない。外部キー、一意制約、暗黙 index を含む定義全体を照合し、同じ SQLite で ANALYZE した場合の統計表も許す。余分な view、index、表、trigger を拒否する。application_id、user_version、foreign_keys=ON、synchronous=FULL、trusted_schema=OFF を確認し、初期化後は journal_mode も照合する。再生用 :memory: だけは memory を使う。

通常の別接続による DDL は次の transaction で拒否する。単発の一覧取得は検証済み状態の証明に使わない。起動時の検査だけでは全履歴と現在値の一致は分からない。導入・再起動・切替時には、起動を許可する前に管理プロセスで verify() を実施する。任意のファイル置換、直接の DML、schema cookie 偽装、同一プロセス内のコード改変を阻止する仕組みはない。DB・WAL・admission ファイルへの書込権限は信頼したプロセスだけに与える。

| 表 | 記録と制約 |
| --- | --- |
| changes | 全変更の順序。監査入力、操作の種類、期待 revision、配列を長さに置き換えた projection。Attempt.lastSequence が採用位置 |
| tasks / attempts | 別々の head が changes を参照。登録だけでは Task を進めず、解放後の Task 判断は Attempt を更新しない。Attempt ID は主キー、repo と run は組で一意 |
| reservations | ID は主キー、Attempt は一意。Task と Attempt の組に外部キー。繰り越しても削除しない |
| journal | Attempt、stream、受信位置の複合主キー。commands、events、launchReports、exitReports、taskCommands の追加分と変更番号を格納。producer sequence が同じ別報告も残る |
| identities | Session の Task・作成者・native ID・namespace・Route・Worktree と、Checkpoint ID ごとの内容を固定 |
| audit / outbox | 変更番号を共有。Attempt の監査は revision と組で一意。Task 判断は Attempt revision を持たない。配送は DB 外で行い、受信側はストアと変更番号で重複排除し成功後に delivered(id) |
| ownership / transfers / cleared | repo の owner、epoch、Run、Pause、手動照合。移管 receipt は handoff ID、解放 receipt は repo と Run ID で一意 |
| inbox | Supervisor の未処理報告。送信元で不変の ID を割り当て、同一内容の再送を許す。処理後も ID は再利用しない |

[Store](../../src/v2/sqlite/store.ts) の CAS は WAL の読取 snapshot で revision、保存済み prefix と共通 reducer の再生結果を検証する。書込昇格時の BUSY は内部の純粋な処理だけ再試行し、4回競合後は BEGIN IMMEDIATE で再読取する。待ち時間は接続ごとに5秒。変更、追加行、採用位置、監査、outbox が一括で確定する。応答喪失時は再読取し、確定済みの証跡を再送しても監査を増やさない。初回予約は Attempt 1 から始める。未実行の判断や新規承認を履歴から捏造しない。

snapshot() は単一の読取 transaction 内で全表の再構築に必要な変更列を取得し、最後に observedAt を採る。集計は同一 snapshot とこの時刻に固定する。verify() は SQLite の整合性と外部キーを検査し、別のメモリ DB に全変更を再生して projection、監査、Gate、未処理状態などを突き合わせる。原本は信頼済みのローカル保存領域に限定する。履歴全体を偽造できる管理者への認証機構は含まない。

## 独立レビューの再現と判断

指定 HEAD b873d69 の隔離コピーで独立 probe を実行した。修正後も同じ probe を実行し、旧挙動を前提とした4ケースが下記の拒否で停止し、admission のケースが成功した。正式試験は拒否後の保存状態も検査する。

| 原因 | 修正前 | 修正後 |
| --- | --- | --- |
| LIKE の _ が任意の1文字に一致 | sqliteXskip が INSERT を無視し、監査1・Outbox 0。空 DB への復元失敗後も Task revision 1 | open 時に unsupported_database。接続後の変更も書込前に拒否 |
| changes だけで空判定し、復元先の検査を commit 後に実行 | ownership だけ残すと失敗後にも監査1・Outbox 1・Task revision 1 | nonempty_target。元の ownership だけを保持。転記後に Outbox を欠落させる障害でも全表を rollback |
| Gate の単一状態の形と一部の遷移しか確認しない | Domain reserved のまま Gate released を再生可能 | bind と同時の許可は invalid_ownership。別操作に分けても未確定 claim や古い revision は claim_not_committed |

### Gate と Domain の順序

同じ append と CAS を通常保存と履歴再生で使う。各変更の直前までの状態に対して照合し、最終状態だけから許可を推測しない。

1. v2 Run 予約後、Domain の Task・Attempt・Reservation・Worker・fence・Worktree・owner epoch と canonical repo、Run を registerLaunchIntent で固定する。Gate の bind はこの登録を参照する。Intent のない単独 Domain 履歴に Gate 起動権限はない。
2. bind 後に claim を単独で永続化する。OwnershipLedger.write の第4引数に任意の launchRevision を追加し、releaseV2ForLaunch が検証した Task revision を渡す。SQLite は v2 起動許可の変更にだけこの値を必須とし、両 head の実行、launching 状態、claim、Pause、未解決 Attempt、Inbox を同じ transaction 内で再確認する。既存 Ledger は引数を無視できる。ExecutionStore と Adapter の署名は維持した。
3. bind 前の取消、claim 後・許可前の停止、Domain 解放後・Gate 解放前、receipt 保存後・確認前はそれぞれ復旧可能。未許可の実行報告は矛盾として保存し、解放は止める。移管には Pause、Run 不在、照合済み witness と同じ対象の receipt、新しい epoch が必要。解放済み Run の矛盾は先に Gate で両世代を保留する。保留中も別 Run の Drain を許す。
4. 旧試作版で launchRevision や登録が欠けた履歴は自動復元しない。schema と archive の外枠は版1のまま。原本を隔離し、Supervisor 記録や人の判断と照合する。履歴から最新の registry、承認、Pause/Disable、Quota、OS の終了・取消を生成しない。低水準の台帳操作を外部クライアントに公開しない。

## #28 / #32 との接続

* Gate の状態検証には gate.ts から export した validOwnership を利用する。ExecutionStore、Coordinator、AgentAdapter の署名は維持した。Adapter に DB や Gate 権限を渡さない。受信時に所有者、時刻、型を検証し、prompt、鍵、外部応答本文を保存しない。
* SQLiteExecutionStore(path) の ledger を OwnershipGate に渡す。初期化は信頼できる所有者を確認済みの新規 repo に限り ledger.initialize(repo, owner) で Pause から始める。不明な owner は自動生成しない。OwnershipChecks は検証済みの最新観測を同期で返し、transaction 内でプロセス照会や通信を行わない。
* 全プロセスで admissionFor(path) を同じ canonical repo ID で使う。DB パスに .admission-<repo> を付けた独立ファイルの SQLite ロックで直列化する。待機側は非同期で再試行し、プロセス終了で OS が解放する。実行中にファイルを削除しない。再入不可。Coordinator の startOwnedExecution、reconcileOwnedLaunch、settleOwnedLaunch は内部で取得する。停止・設定変更、証跡受信と処理済み記録にも同じ排他を使う。長い I/O、起動応答、終了待ち、外部配送は排他外で行う。
* #32 は正確な LaunchIntent に一回起動と遅延起動の不可逆な取消、boot・process tree・外部結果の証明を束縛する。Supervisor 側の journal を先に永続化し、Domain 登録済みの意図ごとに receive({ id, intent, evidence }) へ転送する。pending() を両世代の起動前に確認する。欠番や不正バッチは送信側で保持・分割して再提出する。Gate の保留、Domain 証跡と必要な解放確認を再読取してから processed(id) を呼ぶ。途中停止なら同じ ID で再開する。inbox は OS 起動許可を発行しない。Gate 枠の解放に先立ち、同一 Run の未処理報告がすべて Domain に保存済みかを確認する。最終報告自体は未処理のままでよい。processed は報告内容と、通常解放なら Domain の confirmed を要求する。不正な報告は自動破棄しない。#32 と接続する際には不正バッチの隔離・手動解決、送信側 journal と SQLite の再送、spawn 前後・子孫残存の障害試験が残る。
* Domain 解放、Gate の枠解放と receipt、Domain の confirmed は別々に commit する。bind 前は登録済み両予約と取消証跡、独立した Gate 観測が必要。receipt のみ確定した場合は settleOwnedLaunch を再実行する。矛盾時は起動停止を維持し、解放後は Pause と手動照合を先に記録する。過去の claim や receipt を使った再起動、自動解除は行わない。

### Inbox の受信と Domain 反映を区別する

`receive` は報告の保全であり、内容が Domain に適用されたことを保証しない。fa24a28 では同じイベントが既に存在すると、発生前の観測時刻や events と completion の入れ違いを含む別の配信まで処理済みにできた。また、解放に失敗した settle に残る Checkpoint も採用済みと判定していた。その結果、無効な報告が残ったまま Gate を解放し、次の予約へ進めた。

* `assertRecorded` は Gate 解放直前・processed・履歴再生で共通。正確な LaunchIntent と起動・終了報告を照合し、イベントと完了を配信ごとの observedAt で既存の純粋な Domain Reducer に再提示する。同じ実行を**無変更で返す**ものだけが反映済み。イベント発生後でも quota の観測前なら拒否する。新しい ID の正当な後着、矛盾として既に保全された同一内容は再送できる。この検査では Domain に書き込まない。
* 完了イベント単独と Checkpoint 付き配信を分ける。前者は反映後に処理できるが、後者は当該 Attempt の解放済み candidate が採用した sealed Checkpoint に限る。確定した outcome と Task の ID、Attempt、全内容を照合する。`save` は同一 ID を異なる値に再束縛できないため、採用 ID と一致する保存済み seal は一意。後着矛盾でコマンドが追記されても採用済みの seal を見失わず、手動保留は維持する。
* 未反映分は `unrecorded_evidence` として Inbox に残し、Gate receipt と新規予約を止める。解放前検査は confirmed のみを要求しない。通常解放後の processed は引き続き confirmed を要求する。送信元の Journal ACK はその後に行う。矛盾・ID 再利用を消去や時限解除で解決しない。
* schema・公開ポートの変更はない。正当な履歴と未処理分は復元可能。旧実装が誤って処理済みにした履歴の再生は拒否するため、原本を保全し、送信元の証跡と照合する。`node --test test/v2-domain.test.ts` は実 SQLite でこれらの異常、解放失敗時の rollback、再 import、正常な再送と次の予約を検査する。

## バックアップと復元

1. 管理用プロセスで書込元を確認し、移行時は両世代を Pause・fence する。稼働中の SQLite ファイル単体のコピーは避ける。次の例はビルド後の ESM で、管理者が用意した絶対パスを引数に使う。
2. backup は一貫した論理 snapshot を検証し、新規ファイルに 0600 で書く。返却された SHA-256 は別の信頼できる場所に保管する。ファイルの flush を待ち、復元時は UTF-8 変換の前にバイト列の digest を照合する。失敗時は不完全な出力を隔離する。親ディレクトリの永続化、別媒体への複製、保管世代の管理は運用側で行う。

```js
import { SQLiteExecutionStore } from './dist/server/v2/sqlite/store.js'
const source = new SQLiteExecutionStore(sourcePath)
try {
  const digest = await source.backup(archivePath)
  console.log(digest)
} finally {
  source.close()
}
```

3. 停止した別の空 DB に復元する。ファイル I/O とハッシュ検査は書込 transaction の外で行う。importSnapshot(snapshot.archive) も同じ再生検証を行う。同一内容なら再実行可能。異なる既存履歴への上書き、Task のみの dump、旧形式や fixture 初期値は拒否する。

```js
const target = new SQLiteExecutionStore(newPath)
try {
  await target.restore(archivePath, trustedDigest)
  console.log(target.pending().length, target.outbox().length)
} finally {
  target.close()
}
```

4. verify() の成功、監査件数、未処理報告、解放 receipt、現行 epoch、予約、起動中の全プロセスと外部結果を照合する。バックアップ後の差分が不明なら停止を維持する。照合と人の判断後に全接続を同じ新パスに切り替える。旧 DB と WAL は閉じたまま保全する。失敗時は新 DB を隔離し、旧 DB も同じ照合後にのみ再開する。

### 復元 transaction

復元先で全履歴を直接再生すると、長い Attempt の再検証中も書込を占有する。そこで verify と import は独立したメモリ DB で一度だけ全履歴を再生し、archive の再生成結果と SQLite 整合性を確認する。verify は元 DB の読取 transaction を維持して全表と照合する。import は事前再生後に復元先で BEGIN IMMEDIATE を取得し、migration 由来の全表を調べる。空なら検証済み行を順序どおり転記する。表順への依存を避けるため、この transaction だけ外部キー検査を遅延する。既存行があれば同一 archive の再実行だけを許し、欠落を自動補完しない。両経路とも integrity_check、foreign_key_check、全表の行比較を通過してから commit する。比較対象には changes、journal、全世代の Attempt、各 receipt、監査、Inbox と Outbox の処理状態も含む。

## 合成試験と測定

`node --test test/v2-domain.test.ts` で共通適合性、不正入力、別プロセスの8 writer と5 admission、commit 直前直後の SIGKILL、Gate と Domain の復旧、再 import を実行する。測定単独は `node --test --test-name-pattern 'SQLite appends' test/v2-domain.test.ts`。

Node 24.12.0、ローカル一時ファイル、各条件1回。単一 Attempt に progress を1件ずつ追加。入力生成を除き、読取・比較・commit を含む。Task と Attempt が同じ変更を指すときだけデコードした履歴を共有する。head が異なる登録・遅延報告では独立に読み直す。

| 件数 | 独立レビューの中央値 / p95 / 全検証 (ms) | 修正後の中央値 / p95 / 全検証 (ms) | archive (bytes) |
| --- | --- | --- | --- |
| 200 | 0.70 / 0.99 / 136 | 0.50 / 0.74 / 121 | 889,724 |
| 1,000 | 2.09 / 3.72 / 2,473 | 1.22 / 2.18 / 1,749 | 4,384,943 |

4プロセス各200件、共通 WAL、別 repo・別 Attempt で writer ごとの p95 は 2.53〜6.31 ms。終了後に836変更・816監査を全検証した。独立レビューは 6.36〜8.43 ms。今回は実際の Gate 登録・許可を含め、並行測定では repo を分けたので単純な速度比は取れない。

1件あたり journal 追加は2行だが、読取・比較は履歴長に比例する。件数5倍で全検証は約14.5倍。MVP は短い実行を対象にし、同期的な全再生は admission 外の専用プロセスで行う。長期運用では WAL 保持時間、メモリ DB と全表比較のピーク使用量も計測し、検証済み prefix の再利用や表比較の逐次化を検討する。
