# Project Registry (#26)

[実行ポリシー](../../src/v2/project-registry/index.ts) は管理者が承認済みの設定と現在の観測を照合する。Project を登録しただけでは実行・公開できない。Issue 本文、ラベル、Agent 出力、リポジトリ内の設定やスクリプトから権限・コマンドを登録しない。

## 登録と所有権

- Controller は管理側に固定した [Profile](../../src/v2/project-registry/policy.ts) を repository ID・profile ID・policy revision の組で配布する。許可する完全な RunRoute、順序付きの必須検証 ID、実装・公開ごとの承認カテゴリを束縛する。検証 ID はシェル文字列ではない。Verifier は対応する固定実装、ツール版、隔離条件を照合できなければ開始しない。検証項目の省略・追加・未知の profile は拒否する。
- register は controller 側で保存した Project の投影。更新は前の revision を指定し新版を登録する。Project UUID、repository ID、clone と Git common dir、既存 Issue の外部 ID・番号・Worktree 所有者を付け替えない。名前変更は同じ ID で origin を確認し、新版で明示する。同名再作成は別物。Gate が正の十進 ID を使うため現段階では github.com のみ。小文字 owner/name、単一の正規 HTTPS origin、短いブランチ名、repo 並列数 1 に限定する。
- [inspectCheckout](../../src/v2/project-registry/git.ts) は専用 clone と Issue 用 linked Worktree を読み取り専用で検査する。固定 Git 実行ファイル、分離環境、fetch/push の両 URL、実体パス・デバイス・inode・作成時刻、共通ディレクトリと逆参照、対象 base と HEAD の祖先関係を照合する。別名、symlink、親子の配置を拒否する。外部に返すのは不透明な identity と commit 値で、パスや Git のエラー詳細は渡さない。
- 管理者が所有する clone と Git metadata、Supervisor による Worktree 作成・隔離と排他を前提とする。Git 操作は admission の外で行う。この検査だけで GitHub の repository ID、最新 remote HEAD、未コミット差分、実行環境の隔離は証明できない。照合元の observer がそれぞれ独立に確定する。ネットワーク clone、checkout、破棄、運用設定変更は行わない。所有者や差分が不明なら作り直さず保留する。

## 判断境界

1. routeFor は候補選択のみ。権限付き Issue override → stage → Project 既定の順に一つの登録済み経路を選ぶ。Agent、Provider、Account、認証世代・namespace、model/effort、利用枠と spend を部分的に混ぜない。候補が拒否されても他経路へ切り替えない。
2. 予約・起動の直前に launch(spec) で Project 部分の DispatchFacts を再取得する。Gate の repositoryIdFor は停止中も過去の証跡の照合に使える。global pause、現在の承認、Capability と実効アカウント (#27)、利用枠 (#34)、継続条件 (#37) は別の権限であり、同じ判断時刻にそろえて [Domain](domain-model.md) と [Gate](execution-ownership.md) を通す。例外時には古い成功値を使わない。
3. verification と publication は実行開始時の差分ではなく、固定 base に対する現在の候補差分を照合する。検証の前と、push・Draft 作成それぞれの副作用直前に読む。公開は Draft 限定で自動デプロイ抑止が確認できる場合のみ。公開先・現在の remote HEAD・sealed Checkpoint・承認の有効期限・独立検証結果は #35 が別途照合する。公開用ブランチの接頭辞は v2/publish/。マージ権限は付与しない。
4. [CareRecord プロファイル](../../src/v2/project-registry/care-record.ts) は管理者が対象 repository ID を明示して配布する別モジュール。必須検査と承認は保守的に指定する。一般 Project への特例、E2E 自動許可、本番 DB 接続はない。

ProjectPort.read は権限とポリシー変更を同一 repo admission で直列化した controller の同期読取。呼出し側は Issue の外部 ID・適格性と override の本人権限、Worktree 所有、現在の差分と権限を一貫した snapshot で供給する。曖昧・失効・再観測中なら null。状態が変われば Project 単位で必ず revision を進める。時刻は読取完了後に取得し、期限と未来値を確認する。版の巻き戻し、同一版の異なる観測、時刻逆行は保留し、引き続き古い許可を使用しない。復帰には新しい整合した観測が要る。

この層は永続台帳を追加しない。再起動時は controller が保存済みの最新設定・監査・世代を復元し、外部権限と checkout を再観測してから受付を開く。Registry のプロセス内履歴だけでは別プロセスの変更を検知しない。#36 は長い I/O を予約 transaction 外で実行し、世代変更を admission で検出した場合は予約・起動を保留する。既存の SQLite、Supervisor、Gateway の schema やポートは変更しない。

## 再現

```sh
node --experimental-strip-types --test test/project-registry.test.ts test/v2-domain.test.ts
```

[合成 fixture](../../test/fixtures/project-registry.ts) とローカル一時 Git repository を使う。再作成・権限変更、clock rollback、同一版の矛盾、Git の別 push 先、未許可の検証 ID、既存 Gate の最終判定直前の取消を含む。最後のケースは許可時に起動 1 回、取消時に 0 回を確認する。
