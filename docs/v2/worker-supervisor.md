# Worker Supervisor の起動と復旧

[Issue #32](https://github.com/shougayaki-1/local-ai-manage/issues/32) の対象は単一ホストの合成 Worker。実運用の起動経路には接続していない。前提は [所有権](execution-ownership.md)、[Domain](domain-model.md)、[設計監査](execution-audit.md)。

[設計監査・不変条件・SQLite 復元と Adapter 接続条件](supervisor-audit.md) を併読する。

## 起動の順序

1. 信頼済みの構成から [ProcessHost](../../src/v2/supervisor/ports.ts) を準備する。実行環境、認証、Git、外部状態の重い検証は repo の admission を取る前に済ませる。Gate には両世代共通の `supervisorChecks(base, journal)` を渡す。base は現在の完全な inventory、外部結果、持続的な fence を独立に検証する。検証の世代が古いときは unknown を返す。
2. [WorkerSupervisor.start](../../src/v2/supervisor/supervisor.ts) は `startOwnedExecution` を通す。同じ admission で未処理記録、Task と予約、Worktree、owner epoch、fence、Pause/Disable、入力、承認、quota を照合する。Gate の release 成功を受け取った呼び出しだけが journal の未決定行を spent にできる。後から released を読み取っても起動できない。
3. spent の commit 成功後、同期的に隔離したプロセスを一度だけ spawn する。boot UUID、Supervisor インスタンス UUID、起動 nonce に PID と PGID を追加して commit し、専用パイプで実行を許可する。保存エラー時にはパイプを閉じる。親が許可送信前に消えた場合も bootstrap は Worker 本体を読み込まず終了する。commit と spawn、パイプへの送信は別々の障害点である。
4. admission を解放して起動応答を待つ。接続側は実効 Route を観測して返す。起動報告を保存してから通常時は markRunning、再送時は reconcileOwnedLaunch に渡す。返された AgentRun は直ちに consume に接続し、並行して watch を購読する。#28 は既存プロセスの入出力を扱い、独自に二度目の起動を行わない。Agent には DB、journal、終了 receipt の発行権限を渡さない。
5. 完了とプロセス終了を別々に受け取る。終了時には wait 結果を記録し、process tree と外部結果を再検査する。Domain の解放後、呼び出し元が `settleOwnedLaunch` で Gate receipt と Attempt への確認を進める。candidate の場合は sealed Checkpoint も必要。後着時は同じ完了に Checkpoint を添えて再提出できる。

## macOS の範囲

[macos.ts](../../src/v2/supervisor/macos.ts) は管理者が指定した合成 CommonJS モジュールだけを想定する。専用の非公開ディレクトリと最小環境で Node を detached 起動し、sandbox-exec でネットワーク、ファイル書き込み、ユーザー領域等の読み取りを制限する。Node と指定モジュールの読み取り、/dev/null への書き込みを許可する。プロンプトや資格情報は argv に載せない。任意の clone 内コード、実アカウント、別ユーザーへの権限分離は対象外。実運用には [security-model](security-model.md) の隔離検証が必要。Windows は未実装。

boot は kern.bootsessionuuid で照合する。ps の PID・PPID・PGID からグループ全体と観測可能な子孫をたどり、リーダーの起動 nonce と制御パイプの所有者を確認する。nonce は照合用であり認証秘密ではない。停止時は元のパイプでのみ要求を送り、リーダー自身が自分のプロセスグループを停止する。PID 再利用後に別プロセスへ数値 PID でシグナルを送る経路はない。

ps の単発観測だけでは再親化してグループを離れた子孫を除外できない。Reconciler は隔離境界全体の停止、外部副作用と遅延実行の遮断を同一の完全な binding に対して証明する。wait 記録を失った場合は独立の終了証跡も必須。証明がなければ unknown を返す。試験用証明は動作が既知の合成 Worker に限る。

## journal と #25 の接続条件

- repository ID と Gate Run ID の組、および Attempt ID を一意にする。LaunchIntent 全体を不変とし、異なる binding、保存形式の不明、破損、読取失敗を未登録扱いしない。起動決定の無い行にも証跡を追記できる。
- transaction は複数プロセス間で直列化し、短い同期 commit が成功してから結果を返す。未決定から spent または revoked への遷移は一方向。process、death、stopRequested、terminal は追記のみ。terminal と送信待ちの追加を同一 transaction にする。起動可否の判断中にネットワーク、ps、プロセス終了待ちを実行しない。
- 受信した起動・終了・取消・progress・session・quota・complete を受信順と一意な delivery ID、観測時刻、必要な Checkpoint とともに保持する。producer sequence には一意制約を置かない。history は ACK 済みも含む。[専用 SQLite journal](../../src/v2/supervisor/sqlite-journal.ts) を使用する。一時ストアの JSON 全体書き戻しは試験専用。SQLite は行単位の追記、未処理索引、トランザクション境界での一意性検査を行う。
- pending は未 ACK を受信順で返す。unresolved は terminal 未確定または未 ACK の残る意図を repo 全体から返し、過去の owner epoch も含める。byRun は bind 前の取消にも使う。保存済みの先着証跡と矛盾報告を両方保全する。journal が欠損した場合に空で再初期化してはならない。
- ingest は認証済みの復旧元専用。Adapter の通常入力は consume に限定する。送信元は journal 保存が確認されるまで再送可能な状態を保つ。consume は各 progress 系イベントの保存と反映を待って次を取得し、独立の完了を先に受けた場合は欠番の解消後に再送する。バッチの一部が拒否されても他の報告は個別に処理する。replay は一巡で残った ID を返す。無限に再試行しない。
- Gate の手動保留と Domain の履歴更新は別 commit。両方が成功するまで ACK を書かない。途中で応答が消えたら同じ報告を再送し、既存 reducer の重複排除を使う。未反映の間は両世代の開始経路で保留する。Gate を迂回する起動経路は設けない。

## 障害時の手順

最初に現 owner で Pause し、両台帳と journal を再読取する。drain は Pause と未解決分の照合を一巡し、実行中の Worker を強制終了しない。watch は呼び出し元の取得周期で観測し、Telemetry.tick は flush 完了まで追加周期を捨てる。読取完了後の時計で未来時刻と期限を検査する。heartbeat の欠落や期限切れは調査の契機に限る。

| 観測 | 対応 |
| --- | --- |
| Gate は reserved または released、journal の決定なし | 自動再発行しない。保存の完全性を確認し、同じ admission で cancel して revoked を確定する。外部に副作用がないことを確認後、never_started_confirmed を送る。 |
| spent だけ、PID 不明 | 同じ起動元を遮断し bootstrap_fenced_no_effects の独立証明がある場合のみ未起動を確定。それ以外は両枠を保つ。 |
| boot 不一致、PID 再利用、観測不能 | 二つの枠を保つ。再起動、PID 指定の停止、未起動扱いを禁止する。管理者が OS と journal、外部操作を照合する。 |
| live | 元の Supervisor が監視を続ける。明示的な cancel だけが停止要求を記録して送信する。停止要求の成功で解放しない。 |
| orphan、子孫残留、制御パイプ喪失 | 所有権を引き継がず、Pause を維持する。元の隔離境界で停止を確認し、recover を再実行する。 |
| 空の inventory | 外部の終了証明と保存状態が一致したときだけ exit_confirmed を作る。完了、実効 Route、Checkpoint が不足すれば再取得する。 |
| 遅延・矛盾・欠番 | journal の pending と履歴を比較し、欠番を補って replay。Gate 解放・移管後も旧 Attempt に提出する。別 Run に触れず、手動保留は人の照合まで維持する。 |

[実プロセス試験](../../test/worker-supervisor.test.ts) は Node 24.12 の macOS で `node --test test/worker-supervisor.test.ts` を実行する。実プロセスには自己終了期限を設定し、後処理でグループの消滅を検査する。別プロセスの異常終了試験は journal を再オープンし、Domain と Gate の障害注入には既存の Fake と一時台帳を使う。[SQLite 復旧試験](../../test/supervisor-recovery.test.ts) も実行する。#25 との一時統合試験は監査報告に記載。#28 の実 Adapter を含む試験は未実施。
