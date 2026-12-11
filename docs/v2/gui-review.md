# Issue #16 GUIレビュー

`develop/v2` 向けのモックGUIです。React、TypeScript、Vite、Material UIを使用しています。起動するとダッシュボードが開きます。操作の結果はブラウザ内のデモデータに反映されます。再読み込みでデモデータが初期状態に戻り、テーマ選択はブラウザに保持されます。

## 起動

Node.js 24.12以上で実行します。

```sh
npm ci
npm run dev:mock -- --port 43116 --strictPort
```

ブラウザで [127.0.0.1:43116](http://127.0.0.1:43116/) を開きます。配信用ファイルを確認する場合は `npm run build` の後に `npm run preview:mock -- --port 43116 --strictPort` を使います。モックGUIの出力先は `dist/mock` です。画面に出るIssue・PRのリンク先は架空のリポジトリです。

## スクリーンショット

| 幅 | ライト | ダーク |
| --- | --- | --- |
| 1440px | [ダッシュボード](gui-review/dashboard-1440-light.png) | [ダッシュボード](gui-review/dashboard-1440-dark.png) |
| 1024px | [ダッシュボード](gui-review/dashboard-1024-light.png) | [ダッシュボード](gui-review/dashboard-1024-dark.png) |
| 390px | [ダッシュボード](gui-review/dashboard-390-light.png) | [ダッシュボード](gui-review/dashboard-390-dark.png) |

[Issue一覧・1440px](gui-review/issues-1440-light.png) · [Issue詳細・390px](gui-review/issue-detail-390-dark.png) · [レビュー詳細・1440px](gui-review/review-detail-1440-light.png)

## Geminiへのレビュー依頼

7画面を開き、以下の手順で表示と操作を確認してください。提案は画面名、現行ラベル、修正案、理由を記載してください。操作を妨げる問題には再現手順と対象の画面幅を添えてください。

| 画面 | 確認する操作 |
| --- | --- |
| ダッシュボード | 実行中のセッションと利用枠を見比べ、対応が必要なIssueから詳細を開く。全体の一時停止中も実行中の行が残ることを確認する |
| プロジェクト | `demo/study-ai` の詳細で登録内容を検証し、新規実行を再開する |
| Issue | `#12` を検索し、担当を変更して待機列に追加する。モデルの設定値・起動時の値・確認済みの値を見分けられるか確認する |
| セッション | 実行中のセッションに指示を追加する。一時停止、同じセッションの再開、中止の確認を操作し、ログと引き継ぎ履歴を読む |
| エージェント | 状態を更新し、読み込み中の表示を確認する。残量が未取得の場合と古い場合、次回試行時刻の表示を見分ける |
| レビュー | PR #88の古い差分は承認できないことを確認する。PR #91では差分を読み、認証・手動E2Eを確認して承認する |
| 設定 | ライト・ダーク・システムを切り替える。同時実行上限を変えて保存し、デモの接続をオフにしてエージェント画面を確認する |

- 1440px・1024px・390pxで、重要な状態と操作が見つけやすいか。390pxでは表の横スクロールと全画面の詳細を確認する。
- 日本語のラベルや操作後の通知が簡潔で自然か。Issue・PR・Git・WorktreeとモデルID、推論強度の値は原表記を維持する。
- 色を見分けにくくても状態が読めるか。Tabで操作を選び、Enterで詳細を開き、Escで元の操作に戻れるか。

## ブラウザ回帰テスト

モックGUIを別のターミナルで起動した状態で実行します。

```sh
npx playwright install chromium
MOCK_GUI_SCREENSHOTS=/tmp/local-ai-manage-gui npm run test:mock
```

`MOCK_GUI_URL` でループバックの配信先を、`MOCK_GUI_CHROMIUM` でインストール済みのChromeを指定できます。テストは画面遷移と主要操作、3幅のページ全体の横はみ出し、テーマ切り替え、状態ラベルのコントラスト、詳細のキーボード操作、ローカルの静的GETだけで動作することを確認します。
