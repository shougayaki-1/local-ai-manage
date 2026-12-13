import { Button, Typography } from '@mui/material';
import { useOperations } from './OperationPanel.tsx';
import { operationLabel, operationReason } from './operation-labels.ts';

const labels = { waiting: '未送信', sending: '照合中', applied: '反映済み', held: '保留', rejected: '失敗',
  skipped: '対象外', unknown: '結果未確認', stopped: '未実行' };
export function BatchResults() {
  const { operation, operator } = useOperations();
  const batch = operation.batch;
  if (!batch) return null;
  const { running, results, kind } = batch;
  const unconfirmed = !running && results.some(item => item.state === 'unknown');
  const summary = Object.entries(labels).map(([code, label]) => {
    const count = results.filter(r => r.state === code).length;
    return count > 0 ? label + ' ' + count + '件' : null;
  }).filter(Boolean).join(' · ');
  return <section aria-label="一括操作の結果" className="batch-results" data-running={running}>
    <div className="section-heading">
      <Typography component="h2">{operationLabel[kind]} · {results.length}件</Typography>
      {running ? <Button onClick={operator.stopBatch}>未送信分を中止</Button> : <Button onClick={operator.dismissBatch}>結果を閉じる</Button>}
    </div>
    <div role="status">{summary}</div>
    <ul tabIndex={0} aria-label="項目ごとの結果">{results.map(r => <li key={r.id} data-result={r.state}>
      <span>{r.label}</span>
      <strong>{labels[r.state]}</strong>
      {r.state === 'stopped' && unconfirmed
        ? <span>直前の結果を確認できないため、送信を止めました。</span>
        : r.reason && <span>{operationReason[r.reason]}</span>}
    </li>)}</ul>
  </section>;
}
