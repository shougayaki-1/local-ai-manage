# 並列テスト実行時の不安定性（Scheduler / Telemetry）調査レポート

- 調査日: 2026-12-12
- 対象リポジトリ: `shougayaki-1/local-ai-manage` (`main`)
- 実行環境: macOS (`darwin` / `arm64`), Apple M4 Pro (14 論理コア, 48GB RAM), Node.js `v24.12.0`
- 方針: 原則として調査・検証のみを実施し、既存エンジン・テストコード・実運用状態（`registry.live.local.json` や launchd service 等）は変更しない。

---

## 1. 要約（結論）

`npm test`（`test/*.test.ts` 159件 + `engine/care-record/*.test.mjs` 163件 = 計322件）および Playwright ブラウザテスト等の高負荷ワークロードとの同時実行時に発生する Scheduler / Telemetry の失敗は、**主因がテスト側の固定 `setTimeout` sleep と実時間ベース・タイムアウトへの依存**にある。ただし、調査の過程で **実装側の並行処理・観測時刻境界（TOCTOU 等）の潜在課題** も複数確認された。

1. **直接の失敗要因（テスト自体の不安定性）**:
   - **Scheduler (`test/scheduler.test.ts:170-171`)**: `a.resolve(outcome(10))` 後、ファイル＋親ディレクトリへの2回の `fsync` を含む `Scheduler.persist` 完了を **固定 20ms の `setTimeout` だけで待機**してから `controller/scheduler.json` を直接読んでいる。負荷下では `Scheduler.persist` が **p50 = 30.03ms / max = 40.37ms（28/30回で 20ms 超過）** に遅延するため、更新前の `active`（`example--a` と `example--b` の2件）を読んで失敗する。
   - **Telemetry (`engine/care-record/telemetry.test.mjs:15-16` および `integrations/*/producer.patch:179-180`)**: `intervalMs: 5` に対し、`now = 5000` 更新後 **固定 30ms の `setTimeout`** のみで `telemetry.json` を読んでいる。直前110回の `update` ループ中に `setInterval(5)` が `fsync` 待機へ割り込んで書き込みが連鎖膨張（`sequence` が 112 ではなく `224` まで増加）し、負荷下では `now = 5000` の `rename` 完了まで **40〜52ms** を要するため、`updatedAt === 1110 !== 5000` で失敗する。
   - **Producer 統合回帰 (`test/producer.test.ts:12,15`)**: `npm test` の既定並列実行（14コア並列）の中でさらに `execFile(..., { timeout: 30000 })` により `node --test` 子プロセス（101件 / 103件、各3ファイル並列 + 多数の `git`/`node` サブプロセス）を起動する。外部負荷（Playwright 等）が重なると、内部の子テスト `telemetry.test.mjs` の失敗に加えて、30,000ms 子プロセス上限自体にも到達する（負荷下で 10/10 回タイムアウト失敗）。
   - なお、Playwright ブラウザテスト不在でも、14コアでのデフォルト `npm test` 単独実行自体が内部的に CPU・`fsync` 競合を起こし、`test/scheduler.test.ts:171` と `test/producer.test.ts:12`（内部の `telemetry starts only when updated...`）の同時失敗を再現することを確認した（`--test-concurrency=1` では 322/322 件成功）。

2. **実装側の並行処理・時刻境界の問題（テスト不安定性とは区別）**:
   - `Scheduler.execute` が `scheduler.json` 更新前に解放しないという仕様自体は正しく動作しており、`test/scheduler.test.ts:171` の失敗は Scheduler の race condition ではない。
   - 一方で、実装には以下の並行処理・時刻境界リスクが存在する:
     - **観測時刻 TOCTOU (`src/snapshot.ts:85` + `src/telemetry.ts:9` / `src/supervisor-heartbeat.ts:9`)**: `collectSnapshot` が非同期ファイル読取（`realpath`, `readPrivateJson('state.json')`）の**前**に `now = Date.now()` を1回評価するため、読取待機中に producer が新しい `telemetry.json` を書くと `value.updatedAt > now` となり、fail-closed 判定でテレメトリが破棄される（高頻度更新を併走させた隔離実験で **50/50 = 100.0% ドロップ** を実測）。
     - **並列 admission lock 保持中の重量 I/O と固定 1000ms リトライ上限 (`src/worker-adapter.ts:135-166`)**: `dispatchParallel` が `dispatch-admission.lock` のリトライを `50 × 20ms = 1000ms` で打ち切り、`dispatchInLane` の初期化（`fsync`×2、`git rev-parse`×2、`ghRead`、`diffBinding` 等）完了まで lock を保持する。
     - **`Scheduler.step` におけるメモリ状態と永続化順序 (`src/scheduler.ts:111-114`)**: `this.state = next` を `await this.persist(next)` の前に代入しているため、永続化中の `view()` で `activeJobs` 非空かつ `status: 'idle'` となる一瞬の過渡状態、および `persist` 失敗時に `this.state.active` へ未保存予約が残る不整合が生じる。
     - **`createTelemetry` の `queued` 解除位置 (`engine/care-record/telemetry.mjs:14`)**: `lane.then` の先頭（`fsync` 実行前）で `queued = false` に戻すため、`intervalMs` より `fsync` が長い場合に「実行中1件＋次周期待機1件」が途切れなく連鎖し、バックプレッシャが効かない。

---

## 2. 隔離環境での再現試験結果

### 2.1 試験条件

- **テストファイル単独実行（1ファイルずつ）**: 外部負荷なし。
- **全件並列実行（既定 `npm test`）**: `node --experimental-strip-types --test test/*.test.ts`（19ファイルを14論理コアで並列実行）→ `node --test engine/care-record/*.test.mjs`（9ファイルを並列実行）。
- **全件順次実行（`--test-concurrency=1`）**: テストファイル間の並列実行を抑止。
- **高負荷環境（Playwright ブラウザテスト併走の隔離模擬）**: 隔離された一時ディレクトリ上で、別OSプロセスとして **CPU演算 + 4KB書込 & `fsync` ループ × 6ワーカー**、および **CPU演算 + `node` サブプロセス起動ループ × 4ワーカー**（計10プロセス）を同時稼働させた状態で対象テストを実行。

### 2.2 再現結果一覧

| 対象スイート / 条件 | 試行回数 | 成功 | 失敗 | 成功率 | 平均時間 | 最大時間 | 観測された主な失敗内容 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 既定 `npm test`（並列実行・外部負荷なし） | 1 | 0 | 1 | 0.0% | — | 91,489ms (ts側) | `test/scheduler.test.ts:171` (`active` に `example--a` 残存) 及び `test/producer.test.ts:12` 内部の `telemetry.test.mjs` (`telemetry starts only when updated...`) が同時に失敗 |
| `--test-concurrency=1` 全322件（外部負荷なし） | 1 | 1 | 0 | 100.0% | — | ts 109,691ms / engine 25,744ms | 159/159 + 163/163 = 322件全成功 |
| `npm run test:engine` 単独（9ファイル並列・外部負荷なし） | 1 | 1 | 0 | 100.0% | — | 14,752ms | 163/163 全成功 |
| `test/scheduler.test.ts` 単独（1ファイル） | 20 | 20 | 0 | **100.0%** | 2,458ms | 2,562ms | なし |
| `test/scheduler.test.ts`（隔離 OS CPU/`fsync`/spawn 負荷下） | 20 | 7 | 13 | **35.0%** | 8,492ms | 14,767ms | 全13件とも `test/scheduler.test.ts:171` で `actual: [example--a, example--b]`, `expected: [example--b]` |
| `engine/care-record/telemetry.test.mjs` 単独（1ファイル） | 20 | 20 | 0 | **100.0%** | 1,343ms | 1,437ms | なし |
| `engine/care-record/telemetry.test.mjs`（隔離 OS 負荷下） | 20 | 0 | 20 | **0.0%** | 5,746ms | 9,890ms | 全20件とも `telemetry.test.mjs:16` で `AssertionError: 1110 !== 5000` |
| `test/telemetry.test.ts` 単独（1ファイル） | 20 | 20 | 0 | **100.0%** | 148ms | 161ms | なし |
| `test/telemetry.test.ts`（隔離 OS 負荷下） | 20 | 20 | 0 | **100.0%** | 235ms | 250ms | なし（固定 `now` 使用のため時刻非依存） |
| `test/producer.test.ts` 単独（1ファイル） | 10 | 10 | 0 | **100.0%** | 15,368ms | 18,457ms | なし |
| `test/producer.test.ts`（隔離 OS 負荷下） | 10 | 0 | 10 | **0.0%** | 60,007ms | 60,009ms | `execFile(..., { timeout: 30000 })` が 30,569〜30,717ms で強制終了（全10件失敗） |
| `producer.patch:203`（`heartbeat advances in 40ms` 個別抽出・負荷下） | 10 | 10 | 0 | 100.0% | — | — | `sequence` 増分は `+1` が5回、`+2` が5回（余裕は最小 `+1` と小さい） |

### 2.3 低レベル I/O・イベントループ遅延・観測時刻の実測値

| 計測項目 | 単独（無負荷） | 隔離 OS 負荷下 | 判定 / テスト閾値との比較 |
| --- | --- | --- | --- |
| `Scheduler.persist` 相当（ファイル `fsync` + `rename` + ディレクトリ `fsync`）30回 | min 7.96ms / p50 10.05ms / p95 16.84ms / max 18.00ms（20ms超過: **0/30**） | min 13.45ms / p50 30.03ms / p95 38.13ms / max 40.37ms（20ms超過: **28/30**） | `test/scheduler.test.ts:170` の待機時間 **20ms** を **93%超の確率で超過** |
| `Telemetry` フラッシュ相当（`wx` open + 書込 + `fsync` + `rename`）30回 | min 4.41ms / p50 5.00ms / p95 5.17ms / max 5.20ms（30ms超過: **0/30**） | min 11.95ms / p50 22.06ms / p95 31.97ms / max 32.03ms（30ms超過: **2/30**） | 1回の `fsync` だけでも 30ms を超過し得る |
| `telemetry.test.mjs:15` の `now=5000` 反映までの実測時間（5試行） | 30ms 以内に完了（`seq=222`） | 30ms 時点は全5回 `updatedAt=1110, seq=224`。実際の反映完了: **40〜52ms** | テストの **30ms sleep** に対して実収束が **10〜22ms 遅い** |
| イベントループ遅延（`monitorEventLoopDelay`, resolution 1ms, 負荷下） | — | min 0.01ms / p50 1.15ms / p95 1.46ms / max 7.53ms | 1イベントループ単体は数msだが、短周期タイマーと `fsync` 遅延に加算される |
| `collectSnapshot(default now=Date.now())` vs 並列 `createTelemetry({intervalMs:1})` | — | 50回中 **50回ドロップ（100.0%）** | `value.updatedAt > now` の観測時刻 TOCTOU により `heartbeat: null` |

---

## 3. 観点別の詳細分析

### 3.1 テストの固定 sleep やタイムアウトへの依存

リポジトリ全体のテストファイルから抽出した実時間・固定スリープ依存箇所は以下の通り。

1. **`test/scheduler.test.ts:170`（高再現・今回失敗箇所）**
   ```ts
   a.resolve(outcome(10));await new Promise(resolve=>setTimeout(resolve,20));
   const saved=JSON.parse(await readFile(join(f.root,'controller/scheduler.json'),'utf8'));
   assert.deepEqual(saved.active,[{repositoryId:'example--b',issue:10}]);
   ```
   - `a.resolve(...)` の後、`Scheduler.execute` は `controller.dispatchGate` を通して `this.persist(next)`（ファイル `fsync` + `rename` + 親ディレクトリ `fsync`）を実行する。完了通知を待たず固定 `20ms` でファイルを直接読んでいるため、I/O 負荷下で確実に競合する。

2. **`test/scheduler.test.ts:172`（不要な固定 sleep）**
   ```ts
   let closed=false;const closing=scheduler.close().then(()=>{closed=true;});
   await new Promise(resolve=>setTimeout(resolve,10));assert.equal(closed,false);
   ```
   - `b` が未解決のため現状 `closed` は `false` のままだが、非同期状態検証に固定 `10ms` の実時間経過を使う必要はない（マイクロタスク／`setImmediate` 境界のフラッシュで足りる）。

3. **`test/scheduler.test.ts:215`（固定 500ms ハング検知タイムアウト）**
   ```ts
   await Promise.race([drained,new Promise((_,reject)=>setTimeout(()=>reject(new Error('drain hung')),500))]);
   ```
   - `abort.abort()` 後に `drainDispatch` が完了する上限を 500ms に固定している。極端な CPU 飢餓時には偽陽性のリスクがある。

4. **`engine/care-record/telemetry.test.mjs:15` および `integrations/{care-record-producer,care-record-dedicated-producer}/producer.patch:179`（高再現・今回失敗箇所）**
   ```js
   now=5000;await new Promise(resolve=>setTimeout(resolve,30));
   const heartbeat=JSON.parse(await readFile(join(root,'telemetry.json')));
   assert.equal(heartbeat.updatedAt,now);
   ```
   - 5ms 周期の `setInterval` が発火し、`fsync` + `rename` が完了するまでを **30ms** と仮定している。`producer.patch` 内に同一テストが2箇所コピーされているため、`test/producer.test.ts` 経由でも必ず実行され不安定化する。

5. **`integrations/{care-record-producer,care-record-dedicated-producer}/producer.patch:203`（潜在的高リスク）**
   ```js
   test('heartbeat advances while the real fake Codex subprocess is still running', {timeout:5000}, async t=>{
     ... // binary は sleep 0.15
     const telemetry=createTelemetry(root,'test/repo',{intervalMs:5});
     ...
     const before=JSON.parse(await readFile(join(root,'telemetry.json')));
     await new Promise(resolve=>setTimeout(resolve,40));
     const after=JSON.parse(await readFile(join(root,'telemetry.json')));
     assert.ok(after.sequence>before.sequence);
     ...
   });
   ```
   - 40ms 以内に次回の `fsync` 完了を要求しており、`fsync` が 40ms を超えると `after.sequence === before.sequence` で失敗する。また極端なプロセス起動負荷では `sleep 0.15` の終了と競合する。

6. **`test/producer.test.ts:12,15`（実時間 30,000ms サブプロセス上限）**
   - `execFile(process.execPath, ['--test', ...tests], { cwd: f.clone, timeout: 30000 })` を実行。無負荷の単体実行でも平均 15.4秒・最大 18.5秒を要しており、並列テスト＋Playwright負荷下では 10/10 回 30秒上限に達して失敗した。

7. **その他（実害は小さいが注意が必要）**:
   - `engine/care-record/continuous-worker.test.mjs:337`: `maxRunMs: 200` で `fake-interrupt.mjs`（Node プロセス起動）に割り込みを掛ける。極端なフォーク負荷下で Node 起動自体が 200ms を超えると `thread.started` 出力前に終了する可能性がある。
   - `engine/care-record/automatic-local.test.mjs:32`: 20ms 間隔 × 100回（計 2000ms）のコマンドログポーリング。
   - `test/telemetry.test.ts` は `now = 1000 / 1001 / 61001` の決定論的テストであり、負荷下でも 20/20 回安定成功した（今回失敗している「Telemetry のタイミング依存テスト」の実体は、`src/telemetry.ts` を試す `test/telemetry.test.ts` ではなく、`createTelemetry` を試す **`engine/care-record/telemetry.test.mjs` および `integrations/*/producer.patch` 経由の `test/producer.test.ts`** である）。

### 3.2 イベントループの遅延

- 隔離負荷下で `monitorEventLoopDelay({ resolution: 1 })` を計測した結果、単一プロセス内の遅延は **p50 = 1.15ms, p95 = 1.46ms, max = 7.53ms** であった。
- 数値自体は数msだが、テストが使う `intervalMs: 5`、`setTimeout(20)`、`setTimeout(30)` といったミリ秒単位のタイマーにとっては、OS スケジューラの割り当て遅延と合わさって待機マージンを削り、直前のイベントループターンからの `setInterval` 発火位相をずらす要因になる。

### 3.3 CPU負荷による影響

- Node.js 24 の `node --test` は既定で `os.availableParallelism()`（本機では 14）相当の並列実行を行う。
- `npm test` 単独でも `test/*.test.ts` の 19 ファイルが同時起動し、その中で `test/github-review.test.ts`（多数の `git init` / `commit` / `worktree`、単独でも約75秒）や `test/producer.test.ts`（子 `node --test` を起動しさらに3ファイルを並列化、内部で `git` / `npm` / `node` を大量起動）が並行動作する。
- ここに Playwright ブラウザテスト（Chromium プロセス群 + 開発サーバ / ビルド処理）が同時稼働すると CPU が飽和し、1ファイル単独では約 15 秒で終わる `test/producer.test.ts` が 30 秒を超えてタイムアウトする。

### 3.4 ファイルアクセスやプロセス起動の競合

- **直接的なファイルパス衝突はない**: 全テストが `mkdtemp` による固有の一時ディレクトリを使用しており、テスト間で同一ファイルを読み書きする競合は確認されなかった。
- **OS / libuv レベルの競合が支配的**:
  - `Scheduler.persist`（`src/scheduler.ts:48-53`）はデータ破損防止のため、`O_CREAT|O_EXCL` 作成 → `handle.sync()` → `rename` → `parent.sync()` の **1回あたり2回の `fsync`** を実行する。
  - `createTelemetry`（`engine/care-record/telemetry.mjs:18-22`）も毎回 `open('wx')` → `file.sync()` → `rename` の **1回の `fsync`** を実行する。
  - Node.js ではファイル I/O と `fsync` が libuv のスレッドプール（既定 `UV_THREADPOOL_SIZE = 4`）で処理され、さらに macOS APFS のメタデータ／ジャーナル同期はボリューム単位で強い直列化を受ける。Playwright や他のテストの大量ファイル操作・`git` 操作と重なると、`fsync` 1〜2回で **20〜50ms** かかるのは通常の挙動であり、20ms / 30ms の固定 sleep は破綻する。

### 3.5 Scheduler の実装上の race condition 監査 (`src/scheduler.ts`, `src/worker-adapter.ts`)

**結論**: `test/scheduler.test.ts:171` の失敗は **実装の race condition ではない**。
- `Scheduler.execute`（`src/scheduler.ts:121-126`）は `dispatchGate` 内で `await this.persist(next)` を完了した後に `this.state = next` を反映し、その後の `.finally(() => { this.jobs.delete(...); })` でジョブを除去する。`scheduler.settled()` や `scheduler.close()` はこれらすべての完了を正しく待機できる。テスト側が `settled()` 等を使わず「20ms 経てば `scheduler.json` が書き換わっているはず」と仮定したことが原因である。

一方で、**実装コード自体に以下の並行処理・境界条件上の改善余地**が見つかった:

1. **`Scheduler.step` におけるメモリ状態更新と `persist` の順序 (`src/scheduler.ts:111-114`)**
   - `execute()` 側（125行目）は `await this.persist(next); this.state = next;` と永続化成功後にメモリ状態を更新しているのに対し、`step()` 側（111行目）は **`this.state = next; await this.persist(next);`** と永続化前に `this.state` を書き換えている。
   - このため、(a) `persist` 完了を待つ数十msの間に `view()` が呼ばれると `this.state.active` が埋まっているのに `this.jobs.size === 0` のため `status: 'idle'` と返る瞬間がある、(b) `persist` が失敗すると `tick().catch` が `phase = 'blocked'` にするが `this.state.active` に未保存の予約オブジェクトが残る。

2. **`dispatchParallel` の admission lock 保持範囲と固定リトライ上限 (`src/worker-adapter.ts:135-166`)**
   - `dispatchParallel` は `dispatch-admission.lock` の取得失敗（`EEXIST`）を `50回 × 20ms = 1000ms` で打ち切り、`dispatch_reconciliation_required`（Scheduler 全体が `blocked` に遷移）を送出する。
   - しかし `dispatchInLane`（68-112行目）は `release()` を呼ぶ前に、全リポジトリ分の状態読込、`dispatch.<id>.json` の `persist`（2回 `fsync`）、`readApprovalGrants`、`approvalGit('git', ['rev-parse', ...])` × 2回、`ghRead`、`diffBinding` 等を実行する。複数リポジトリが同時に起動し、かつ外部負荷で `git`/`fsync` が遅延すると、admission lock 待ちが 1000ms を超えて復旧不要な `dispatch_reconciliation_required` を起こすリスクがある。

### 3.6 Telemetry の観測時刻と更新周期の監査 (`engine/care-record/telemetry.mjs`, `src/telemetry.ts`, `src/snapshot.ts`)

**結論**: `engine/care-record/telemetry.test.mjs:16` の失敗は **テスト側の固定 `setTimeout(30)` と過密 `intervalMs: 5` によるテスト設計上の不安定性**である。しかし同時に、**実装の観測時刻と更新周期にも改善すべき構造問題**がある。

1. **`createTelemetry` 内の `queued` フラグ解除タイミング (`engine/care-record/telemetry.mjs:10-25`)**
   ```js
   lane=lane.then(async()=>{
     queued=false;
     ...
     await file.sync(); ... await rename(temporary,path);
   })
   ```
   - `queued = false` が非同期 I/O（`file.sync()`）の**前**に設定されるため、1回のフラッシュに 5ms 以上かかる環境では `setInterval(..., 5)` が「毎回次の書き込みを予約」し続ける。
   - 実際、テストの 110回 `update` ループ中に `setInterval` が同程度の回数だけ割り込み、`sequence` が 112 ではなく **224** まで増加した。その結果、テストが `now = 5000` に進めた時点でも直前の書き込みや待機キューの `fsync` 完了に **40〜52ms** 要し、30ms sleep が毎回負けた。
   - 本番では `intervalMs = 15_000`（15秒）のためこの連鎖は起きないが、I/O 完了後に `queued` を戻す（または待機中フラッシュと実行中フラッシュの境界を明示する）方が設計として堅牢である。

2. **`collectSnapshot` と `projectTelemetry` の観測時刻 TOCTOU (`src/snapshot.ts:85-86`, `src/telemetry.ts:9`, `src/supervisor-heartbeat.ts:9`)**
   - `collectSnapshot(registry, now = Date.now())` は引数のデフォルト値として **I/O 開始前** に `now` を1回確定する。
   - その後、`observeRepository` が `await realpath(...)` → `await readPrivateJson('state.json')` → `await readPrivateJson('telemetry.json')` を順次 `await` する間に、稼働中の worker（`createTelemetry`）や `supervisor-heartbeat` が現在時刻でファイルを更新すると、`value.updatedAt > now`（または `raw.at > now`）が成立する。
   - `src/telemetry.ts:9` は `value.updatedAt > now` を未来時刻（改ざん／クロック異常）として即 `return`（fail-closed）するため、**正常な非同期書込と読取が重なっただけで `heartbeat: null`, `logs.status: 'unavailable'` に落ちる**。隔離実験（`intervalMs: 1` と `collectSnapshot()` の並走）では **50/50（100.0%）ドロップ** を確認した。実運用（15秒周期）でも `collectSnapshot` 実行中の数msの窓に `telemetry.json` / `supervisor-heartbeat.json` 更新が重なれば発生し得る。

---

## 4. テスト不安定性 vs 実装上の並行処理問題の切り分け

| 分類 | 対象箇所 | 内容 | 今回の並列テスト失敗への寄与 |
| --- | --- | --- | --- |
| **テスト側の不安定性** | `test/scheduler.test.ts:170` | 2回 `fsync` を含む `persist` 完了を `setTimeout(20)` 固定待ち | **直接原因（負荷下失敗率 65%）** |
| **テスト側の不安定性** | `engine/care-record/telemetry.test.mjs:15` & `integrations/*/producer.patch:179` | `intervalMs: 5` の書込・`fsync` 完了を `setTimeout(30)` 固定待ち | **直接原因（負荷下失敗率 100%）** |
| **テスト側の不安定性** | `integrations/*/producer.patch:203` | `sleep 0.15` 中に `setTimeout(40)` で `sequence` 増加を期待 | **潜在的直接原因** |
| **テスト側の不安定性** | `test/producer.test.ts:12,15` | 並列テスト実行中に 30,000ms の実時間タイムアウトで子 `node --test` を実行 | **直接原因（負荷下タイムアウト率 100%）** |
| **テスト側の不安定性** | `test/scheduler.test.ts:172,215`, `continuous-worker.test.mjs:337` | 固定 `10ms` / `500ms` / `maxRunMs: 200` への依存 | 過負荷時の潜在リスク |
| **実装側の並行処理課題** | `src/snapshot.ts:85` + `src/telemetry.ts:9` + `src/supervisor-heartbeat.ts:9` | `collectSnapshot` の事前 `now` 固定による `updatedAt > now` TOCTOU ドロップ | 今回テスト失敗の直接原因ではないが**実運用・統合観測でのバグ要因** |
| **実装側の並行処理課題** | `src/worker-adapter.ts:135-166` | `dispatch-admission.lock` 保持中の重量 I/O・外部コマンド実行と固定 1000ms リトライ上限 | 複数リポ同時ディスパッチ・高負荷時の誤ブロック要因 |
| **実装側の並行処理課題** | `src/scheduler.ts:111-114` | `await this.persist(next)` 前の `this.state = next` 代入 | 過渡的な `view()` 不整合・失敗時メモリ状態残留 |
| **実装側の設計課題** | `engine/care-record/telemetry.mjs:14` | `queued = false` を `fsync` 前に解除することによるタイマー連続チェイン | `intervalMs: 5` のテストでバックログ増幅（224回書込） |

---

## 5. 修正案（タイムアウト延長に頼らない根本対策）

### 5.1 テスト安定化案（固定 sleep の撤廃・条件待機・決定論化）

1. **`test/scheduler.test.ts:170-172` の決定論的同期化**
   - `setTimeout(20)` を廃止し、**「`example--a` の完了処理（`persist` 含む）が完了した事実」をイベント／状態条件で待つ**。
   - 例:
     - `Scheduler` にテスト／観測用の `onSettled` やリポジトリ単位の完了待ちフックを設けるか、あるいはテスト内の `dispatch` モックと組み合わせ、`scheduler.view().activeJobs` が `[{ repositoryId: 'example--b', issue: 10 }]` に遷移する（`execute` の `dispatchGate` 内では `persist` 完了後に `this.state = next` が反映されるため、`view().activeJobs` から `example--a` が消えた時点で `scheduler.json` への `rename`＋`fsync` は必ず完了済み）ことを短いポーリングまたはイベント通知で待機する。
   - 172行目の `setTimeout(10)` もマイクロタスク／`setImmediate` 1ティックに置き換えるか、明示的な Promise 状態検証にする。

2. **`engine/care-record/telemetry.test.mjs` および `integrations/*/producer.patch` の修正**
   - `setTimeout(30)` / `setTimeout(40)` の固定待機を廃止する。
   - **方法A（推奨: タイマー／クロック注入または明示的フラッシュ境界）**: `createTelemetry` に `setInterval` 相当のスケジューラ注入（あるいはテストから1周期の `flush()` / タイマーコールバックを直接発火して `Promise` を `await` できるフック）を持たせ、実時間タイマー・`fsync` レイテンシから切り離す。
   - **方法B（実ファイルI/Oを伴う統合テストとして残す場合）**: 固定 sleep 後に1回だけ読むのをやめ、プロセス生存・条件成立（`updatedAt === 5000` または `after.sequence > before.sequence`）を状態監視で待ち、かつ「`long-fake-codex` 終了前に計測する」テスト（`producer.patch:203`）は、子プロセスを「固定 `sleep 0.15`」ではなく「親テストが `telemetry.json` の `sequence` 増加を確認した後に終了合図（標準入力 EOF やシグナル）を送る」決定論的プロトコルへ変更する。
   - ※ `integrations/care-record-producer/` と `integrations/care-record-dedicated-producer/` は `manifest.json` の SHA-256 検証で保護されているため、パッチ修正時はベースライン／マニフェストの再検証（`producerPlan`）を合わせて更新する必要がある。

3. **`test/producer.test.ts` の並列・タイムアウト構造の見直し**
   - 親 `node --test` が全19ファイルを並列実行する中で、さらに `test/producer.test.ts` が内部で3ファイル並列の `node --test` を起動して CPU/libuv 負荷を増幅させている。
   - 子 `node --test` への `--test-concurrency=1` 指定や、テスト実行スクリプト側でのファイル並列度制御（例: `npm test` 全体で `--test-concurrency` をCPUコア数未満に制限、または重量な統合サブプロセス系テストを分離）を検討し、無意味な30秒タイムアウト打ち切りを避ける。

### 5.2 実装側の並行処理・時刻境界の改善案

1. **`collectSnapshot` / `observeRepository` の観測時刻参照の統一 (`src/snapshot.ts`, `src/telemetry.ts`, `src/supervisor-heartbeat.ts`)**
   - `collectSnapshot` に「固定時刻をテストから注入された場合」と「通常実行で現在時刻を使う場合」を区別し、通常実行時は **ファイル読取後（またはファイルごとの読取完了時点）** の時刻で鮮度・未来時刻判定を行うか、あるいは `observeRepository` に `now: () => number = Date.now` を渡して `readPrivateJson('telemetry.json')` 完了後に評価することで、読取中の更新による誤ドロップ（`value.updatedAt > now`）を防ぐ。
   - （※ただしクロック逆行耐性やテストの固定時刻注入契約を維持するため、`now` 関数のシグネチャと既存テストの互換性を保つ設計にする。）

2. **`Scheduler.step` の `this.state` 更新順序の是正 (`src/scheduler.ts:111-114`)**
   - `execute()` 側と同様に `await this.persist(next); this.state = next;` の順序に揃える（または `persist` 前に状態を変更しない）ことで、`persist` 中の `view()` 不整合や失敗時のメモリ残留をなくす。

3. **`dispatchParallel` の admission lock 保持範囲縮小 (`src/worker-adapter.ts:128-167`)**
   - `dispatch-admission.lock` は設計意図通り「開始前の共有gate確認と予約」のみに限定し、コストの高い `git rev-parse` / `ghRead` / `diffBinding` をロック外または非競合化できないか見直すか、ロック待ちのバックオフ・タイムアウト設計をファイル数・並列度に応じて安全に扱う（安易な無限待ちにはせず、reconciliation 安全境界を維持した設計にする）。

---

## 6. 提案する独立修正 Issue

本調査に基づき、変更スコープと安全性レビュー単位を明確に分けるため、以下の独立した Issue に分割して対応することを提案する。

### Issue 案 1: `[Test] Scheduler / Telemetry テストの固定 sleep 廃止と決定論的同期への置き換え`
- **対象**: `test/scheduler.test.ts`（170-172行目、215行目）、`engine/care-record/telemetry.test.mjs`（15行目）
- **内容**:
  - `test/scheduler.test.ts` の `setTimeout(20)` / `setTimeout(10)` を撤廃し、`example--a` の完了後（`activeJobs` からの除去＝`persist` 完了後）に `scheduler.json` を検証する方式へ変更する。
  - `engine/care-record/telemetry.test.mjs` の `setTimeout(30)` を撤廃し、決定論的なタイマー発火／フラッシュ完了待ちによって `now = 5000` の反映を検証する。
- **検証要件**: 単体実行に加え、本レポートと同じ隔離 CPU/`fsync`/プロセス起動負荷下で 20/20 回連続成功すること。

### Issue 案 2: `[Integration/Test] CareRecord producer バンドル内テストの決定論化と test/producer.test.ts の並列競合解消`
- **対象**: `integrations/care-record-producer/`、`integrations/care-record-dedicated-producer/`、`test/producer.test.ts`
- **内容**:
  - `producer.patch` 内の `telemetry.test.mjs`（30ms sleep および `sleep 0.15` + 40ms sleep による `heartbeat advances...`）を、標準入力／合図ベースおよびフラッシュ完了待ちの決定論的テストへ更新し、`manifest.json`・`patchSha256` を整合させる。
  - `test/producer.test.ts` が親 `node --test` と競合して CPU・libuv スレッドプールを過飽和させないよう、子プロセス実行の並列度（`--test-concurrency`）や `package.json` のテスト並列実行構成を整理する。
- **検証要件**: `PROVENANCE.md` と `producerPlan` の整合を維持した上で、高負荷並列実行下でも安定通過すること。

### Issue 案 3: `[Runtime] collectSnapshot / projectTelemetry の観測時刻 TOCTOU（読取中更新の誤ドロップ）解消`
- **対象**: `src/snapshot.ts`、`src/telemetry.ts`、`src/supervisor-heartbeat.ts`、`test/telemetry.test.ts`、`test/supervisor-heartbeat.test.ts`
- **内容**:
  - `collectSnapshot` が非同期ファイル読取前に `now = Date.now()` を固定評価することで発生する `value.updatedAt > now` / `raw.at > now` の誤ドロップを解消する（読取後時刻での判定または関数クロック注入の統一、既存の未来時刻拒否テストは維持）。
- **検証要件**: 並列書き込み中の `collectSnapshot` 連続呼び出しで不要なドロップが 0% になり、同時に未来時刻改ざんペイロードの fail-closed テストが維持されること。

### Issue 案 4: `[Runtime] Scheduler.step の状態更新順序是正と dispatchParallel admission lock の競合耐性見直し`
- **対象**: `src/scheduler.ts`（111-114行目）、`src/worker-adapter.ts`（128-167行目）、`test/scheduler.test.ts`、`test/adapter.test.ts`
- **内容**:
  - `Scheduler.step` で `await this.persist(next)` 成功後に `this.state = next` を反映するよう `execute()` と一貫させる。
  - `dispatchParallel` で `dispatch-admission.lock` 保持中に実行される外部コマンド・`fsync` の範囲とリトライ上限（現状 1000ms）の安全設計を見直し、多リポジトリ並列起動・高 I/O 負荷時の誤ブロックを防ぐ。
- **検証要件**: 既存の回復性・排他・承認・Pause/Disable 境界テスト全件に加え、多並列起動＋I/O 遅延下での競合回帰テストを通過すること。
