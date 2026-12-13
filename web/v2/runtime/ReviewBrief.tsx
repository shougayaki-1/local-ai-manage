import type { ReviewStatus } from '../../../src/v2/runtime-status/contract.ts';
import type { CheckedArticle } from './review-materials.ts';

const missing = {
  not_generated: '解説は未生成です。',
  unverified: '解説は未検証です。別担当による照合を終えていません。',
  stale: '解説は無効です。対象、検証記録、資料または有効期限を再確認してください。',
};

export function ReviewBrief({ review, checked }: { review: ReviewStatus; checked?: CheckedArticle }) {
  const status = review.brief?.status ?? 'not_generated';
  if (!checked) {
    const why = status === 'verified' ? 'stale' : status;
    return <div className="review-brief brief-missing" data-status={why}>
      <strong>{missing[why]}</strong>
      <span>{review.verification === 'unmeasured' ? '差分を検証すると、対応する合成例を確認できます。'
        : '未確認の文章や推奨は表示しません。コード差分と検証記録は下で確認できます。'}</span>
    </div>;
  }
  const { article: a } = checked;
  return <div className="review-brief" data-status="verified" role="group" aria-label="変更内容の解説">
    <div className="brief-head">
      <strong>変更解説</strong>
      <span>作成と別担当による照合は合成例です。実際のAIは未接続です。</span>
    </div>
    <div className="brief-lead">
      <div>
        <strong>{a.subject}を「{a.before}」から「{a.after}」に変更</strong>
        <p>{a.reason}{a.effect}</p>
      </div>
      <figure>
        <div>
          <span>変更前<img width="144" height="48" src={checked.before} alt={a.subject + '：' + a.before} /></span>
          <b aria-hidden="true">→</b>
          <span>変更後<img width="144" height="48" src={checked.after} alt={a.subject + '：' + a.after} /></span>
        </div>
        <figcaption>文言の表示見本。実際のアプリ画面ではありません。</figcaption>
      </figure>
    </div>
    <dl className="brief-facts">
      <dt>影響とリスク</dt><dd>{a.risk}</dd>
      <dt>試験で確認</dt><dd>{a.checked}</dd>
      <dt>独立レビュー</dt><dd>{a.finding}</dd>
      <dt>未確認の点</dt><dd>{a.outstanding}</dd>
    </dl>
    <div className="brief-decision" data-advice={a.suggestion}>
      <strong>{a.decision}</strong>
      <span>AIの提案（参考）：{a.rationale}</span>
    </div>
  </div>;
}

export function BriefDetails({ checked }: { checked: CheckedArticle }) {
  const { article: { flow, image } } = checked;
  return <>
    <small>解説：実装担当の合成原稿 · 照合：別の合成担当（変更自体の独立レビューとは別）</small>
    <small>原稿と添付資料の照合値：<code>{checked.contentHash}</code></small>
    <small>画像：合成見本のブラウザ撮影（PNG） · 変更前 <code>{image.before}</code> · 変更後 <code>{image.after}</code></small>
    {flow && <figure className="brief-flow">
      <figcaption>{flow.label}</figcaption>
      <ol>{flow.steps.map(step => <li key={step}>{step}</li>)}</ol>
    </figure>}
  </>;
}
