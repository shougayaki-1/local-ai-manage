# SQLite 実行履歴と復元手順 (#25)

対象は develop/v2 の [Domain](domain-model.md)、[Ownership](execution-ownership.md)、[設計監査](execution-audit.md)。v1 の起動経路、運用 DB とサービス設定は変更しない。Node 24.12.0 の node:sqlite で実装し、追加依存はない。この Node では ExperimentalWarning が出る。同期処理なので大きな履歴の検証や移行は専用プロセスで行う。

## ファイルと schema

専用ユーザーだけが読めるローカルディレクトリ (0700、umask 077) に新規 DB を作る。共有ネットワークドライブとハードリンク経由の別名は使わない。全接続で foreign_keys、synchronous=FULL、WAL を使用する。起動時に [migration1](../../src/v2/sqlite/database.ts) を空の version 0 だけに適用し、application_id 25001 と user_version 1 を同時に確定する。旧テーブル、未知の版、制約や trigger の欠落は拒否する。次版は現版の検証後に専用 migration を追加し、更新前の backup から別ファイルへ戻せることを試験する。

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

## #28 / #32 との接続

* 共通変更は gate.ts の既存判定を validOwnership として export した点。ExecutionStore、Coordinator、AgentAdapter の署名は維持した。Adapter に DB や Gate 権限を渡さない。受信時に所有者、時刻、型を検証し、prompt、鍵、外部応答本文を保存しない。
* SQLiteExecutionStore(path) の ledger を OwnershipGate に渡す。初期化は信頼できる所有者を確認済みの新規 repo に限り ledger.initialize(repo, owner) で Pause から始める。不明な owner は自動生成しない。OwnershipChecks は検証済みの最新観測を同期で返し、transaction 内でプロセス照会や通信を行わない。
* 全プロセスで admissionFor(path) を同じ canonical repo ID で使う。DB パスに .admission-<repo> を付けた独立ファイルの SQLite ロックで直列化する。待機側は非同期で再試行し、プロセス終了で OS が解放する。実行中にファイルを削除しない。再入不可。Coordinator の startOwnedExecution、reconcileOwnedLaunch、settleOwnedLaunch は内部で取得する。停止・設定変更、証跡受信と処理済み記録にも同じ排他を使う。長い I/O、起動応答、終了待ち、外部配送は排他外で行う。
* #32 は正確な LaunchIntent に一回起動と遅延起動の不可逆な取消、boot・process tree・外部結果の証明を束縛する。Supervisor 側の journal を先に永続化し、Domain 登録済みの意図ごとに receive({ id, intent, evidence }) へ転送する。pending() を両世代の起動前に確認する。欠番や不正バッチは送信側で保持・分割して再提出する。Gate の保留、Domain 証跡と必要な解放確認を再読取してから processed(id) を呼ぶ。途中停止なら同じ ID で再開する。inbox は OS 起動許可を発行しない。
* Domain 解放、Gate の枠解放と receipt、Domain の confirmed は別々に commit する。bind 前は登録済み両予約と取消証跡、独立した Gate 観測が必要。receipt のみ確定した場合は settleOwnedLaunch を再実行する。矛盾時は起動停止を維持し、解放後は Pause と手動照合を先に記録する。過去の claim や receipt を使った再起動、自動解除は行わない。

## バックアップと復元

1. 管理用プロセスで書込元を確認し、移行時は両世代を Pause・fence する。稼働中の SQLite ファイル単体のコピーは避ける。次の例はビルド後の ESM で、管理者が用意した絶対パスを引数に使う。
2. backup は一貫した論理 snapshot を検証し、新規ファイルに 0600 で書く。返却された SHA-256 は別の信頼できる場所に保管する。失敗時は不完全な出力を隔離する。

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

## 合成試験と測定

`node --test test/v2-domain.test.ts` で共通適合性、不正入力、別プロセスの8 writer と5 admission、commit 直前直後の SIGKILL、Gate と Domain の復旧、再 import を実行する。測定単独は `node --test --test-name-pattern 'SQLite appends' test/v2-domain.test.ts`。

Node 24.12.0、ローカル一時ファイル、単一 Attempt、progress 200件を1件ずつ CAS した1回の測定で中央値 0.70 ms、p95 0.99 ms、全再生検証 133 ms、論理 archive 885,111 bytes。各回の journal は2行増加。入力生成時間を除き、履歴読取と比較、commit を含む。履歴配列の読取・比較は長さに比例し、全変更の再検証は長い単一 Attempt で二次的に増える。大規模運用の保証値には使わない。
