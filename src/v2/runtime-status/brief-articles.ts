import type { Article, ArticleId } from './brief-catalog.ts';
import { samples } from './review-samples.ts';

// Author-role fixture output. Localized, bounded content; no live inference.
// Attached button, link and title captures illustrate text only. An evidence
// record for a copy check can never be promoted to a claim about the app.
function image(id: ArticleId): Article['image'] {
  const pair = samples[id];
  return { kind: 'sample-png-pair', id, before: pair.before.sha256, after: pair.after.sha256 };
}
export const articles: Record<ArticleId, Article> = {
  action: {
    subject: '保存ボタン', before: '決定', after: '保存',
    reason: '「決定」では、押した後の動作が曖昧です。',
    effect: '「保存」なら、入力内容を残す操作だと伝わります。',
    risk: '変更は文言だけです。確認画面に進むだけなら「保存」では誤解を招きます。',
    checked: '変更はこの1行で、指定された「保存」と一致しました。',
    finding: '合格。個別の指摘や修正の記録はありません。',
    outstanding: '押した後の保存処理と、実際の画面での見え方は未確認です。',
    decision: 'このボタンを押すと、その場で保存されますか？',
    suggestion: 'approve', rationale: '実際に保存されると確認できれば承認。動作が分からなければ、誤解を避けるため保留。',
    image: image('action'),
    flow: { kind: 'process', label: '承認後の流れ（合成環境）',
      steps: ['この変更を承認', '別の操作で作成を指示', '合成Draft PRを作成'] },
  },
  title: {
    subject: '一覧の見出し', before: 'メモ', after: 'メモ一覧',
    reason: '「メモ」だけでは、個別のメモと一覧の区別がつきません。',
    effect: '複数のメモを見る画面だと、見出しで伝えます。',
    risk: '見出しだけを変更。文字数が増えるため、狭い画面では折り返す可能性があります。',
    checked: '変更はこの1行で、指定された「メモ一覧」と一致しました。',
    finding: '合格。個別の指摘や修正の記録はありません。',
    outstanding: '実際の一覧画面での折り返しや読み上げは未確認です。',
    decision: 'この画面の見出しを「メモ一覧」にしますか？',
    suggestion: 'approve', rationale: '一覧と個別の画面を区別できるため、承認をおすすめします。',
    image: image('title'),
  },
  link: {
    subject: '戻るリンク', before: 'もどる', after: '戻るる',
    reason: '戻る操作を、指定の漢字表記「戻る」にそろえるための変更です。',
    effect: '変更案では「る」が一文字多く、誤字が表示されます。',
    risk: 'リンクの文言だけを変更。このままでは誤字が残ります。',
    checked: '差分は一致しましたが、変更後の文言が指定の「戻る」と違うため失敗しました。',
    finding: '要修正。末尾の「る」が重複しています。修正後の結果はまだありません。',
    outstanding: '正しい文言での再検証と、リンク先の動作確認が必要です。',
    decision: '「戻る」に直すよう依頼しますか？',
    suggestion: 'revise', rationale: '指定の文言と違うため、修正を依頼してください。',
    image: image('link'),
    flow: { kind: 'process', label: '修正を依頼した後の流れ（合成環境）',
      steps: ['修正依頼を記録', '人が引き継ぎを指示', '新しい実行の可否を再確認'] },
  },
};
