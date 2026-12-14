import { useEffect, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Alert, Box, Button, Checkbox, Chip, CssBaseline, FormControlLabel, LinearProgress, Paper, Stack, Typography } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import type { PilotView } from '../../../src/v2/self-host/gui-contract.ts';
import { MaterialSymbol } from '../components/MaterialSymbol.tsx';
import { createAppTheme } from '../theme.ts';
import { createPilotFeed } from './feed.ts';
import '../style.css';

const phase = {
  locked: '実行できません', ready: '依頼内容を確認してください', submitted: '依頼を受け付けました',
  running: '起動中または実行中', review_required: '成果の確認待ち', reconciling: '照合待ち', finished: '実行終了',
} satisfies Record<PilotView['phase'], string>;
const reason = {
  approval_required: 'この実行に必要な許可がありません。', plan_expired: '計画の有効期限が切れました。',
  repo_paused: '対象リポジトリは停止中です。', observation_unknown: '実行条件を確認できません。',
  commit_unknown: '依頼と保存状態の照合が必要です。再送しないでください。',
  already_requested: '依頼済みです。実行開始は保存状態で確認してください。',
  awaiting_independent_evidence: '終了と変更範囲を確認する独立した記録を待っています。',
  awaiting_review: '変更内容と検証結果を別途確認してください。ここからは公開しません。',
  worker_unavailable: 'Workerを利用できません。', unavailable: '実行経路を利用できません。',
} satisfies Record<NonNullable<PilotView['reason']>, string>;
const task = {
  queued: '待機中', reserved: '予約済み', running: '実行中', verifying: '検証中', approval_required: '承認待ち',
  publishing: '公開処理中', review: 'レビュー中', completed: '完了', quota_wait: '利用枠待ち', paused: '停止中',
  blocked: '保留', failed: '失敗', reconcile_required: '照合待ち',
} satisfies Record<NonNullable<PilotView['task']>['status'], string>;

const feed = createPilotFeed();
function Confirm({ frame }: { frame: PilotView }) {
  const [checked, setChecked] = useState(false);
  return <Stack sx={{ alignItems: 'flex-start' }} spacing={1}>
    <FormControlLabel control={<Checkbox checked={checked} onChange={(_, next) => setChecked(next)} />}
      label="この条件で、用語集の作成を1回だけ依頼します" />
    <Button variant="contained" sx={{ minHeight: 44 }} disabled={!checked} onClick={() => void feed.submit(frame)}
      startIcon={<MaterialSymbol name="play_arrow" filled />}>この1件を依頼</Button>
  </Stack>;
}

function App() {
  const { link, frame, offered, notice } = useSyncExternalStore(feed.subscribe, feed.get);
  useEffect(() => {
    const visible = () => { if (document.hidden) feed.suspend(); else void feed.refresh(); };
    const restore = (e: PageTransitionEvent) => { if (e.persisted) visible(); };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pagehide', feed.suspend);
    window.addEventListener('pageshow', restore);
    visible();
    return () => {
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('pagehide', feed.suspend);
      window.removeEventListener('pageshow', restore);
      feed.suspend();
    };
  }, []);
  const saved = frame?.task;
  const locked = frame?.requestAvailable && !offered && link === 'online';
  const refresh = <Button sx={{ minHeight: 44 }} disabled={link === 'posting'} onClick={() => void feed.refresh()}
    startIcon={<MaterialSymbol name="refresh" />}>状態を更新</Button>;
  return <Stack component="main" spacing={2} data-revision={frame?.revision}
    sx={{ maxWidth: 850, mx: 'auto', p: { xs: 2, sm: 4 }, overflowWrap: 'anywhere' }}>
    <Stack direction="row" useFlexGap sx={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
      <Typography color="primary" sx={{ fontWeight: 660 }}>Local AI Manage v2</Typography>
      <Chip label="初回の隔離実行" size="small" variant="outlined" />
    </Stack>
    <Typography variant="h5" component="h1" sx={{ fontWeight: 680 }}>v2の用語集を作成</Typography>
    {notice === 'uncertain' && <Alert severity="warning">依頼への応答を確認できませんでした。再送せず、保存状態を確認してください。</Alert>}
    {notice === 'superseded' && <Alert severity="warning">依頼を確定できませんでした。実行条件の変更や、別画面からの依頼がないか確認してください。</Alert>}
    {link === 'loading' && <LinearProgress aria-label="保存状態を確認中" />}
    {link === 'expired' && <Alert severity="warning">接続が失効しました。Macで新しい確認用リンクを開いてください。</Alert>}
    {link === 'offline' && <Alert severity="warning" action={refresh}>保存状態を確認できません。</Alert>}
    {frame && <>
      <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 }, borderRadius: '20px' }}>
        <Stack spacing={2}>
          <Typography component="h2" variant="h6" aria-live="polite" color="primary">
            {link === 'posting' ? '依頼を送信中' : locked ? 'この画面からは依頼できません' : phase[frame.phase]}
          </Typography>
          {frame.reason && <Typography>{reason[frame.reason]}</Typography>}
          <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '10px 18px',
            '& dt': { color: 'text.secondary', fontSize: '.89rem' }, '& dd': { m: 0 } }}>
            <dt>対象</dt><dd>{frame.repository} <strong>#{frame.issueNumber}</strong></dd>
            <dt>新規作成</dt><dd><code>{frame.file}</code></dd>
            <dt>指定経路</dt><dd>Codex App Server</dd>
            <dt>モデル / 強度</dt><dd>{frame.model} / {frame.effort}</dd>
            <dt>上限</dt><dd>1アカウント・1件・追加課金なし</dd>
          </Box>
          <Typography variant="body2" color="text.secondary">既存ファイルの編集・公開・マージは禁止です。</Typography>
          {offered && <Confirm key={frame.generation + ':' + frame.revision} frame={frame} />}
        </Stack>
      </Paper>
      <Stack spacing={1}>
        <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <Typography component="h2" variant="subtitle1" sx={{ fontWeight: 650 }}>保存済みの状態</Typography>
          {refresh}
        </Stack>
        <Typography>タスク：{saved ? task[saved.status] : '未記録'}</Typography>
        <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '6px 14px',
          fontSize: '.875rem', '& code': { fontSize: '.8rem' }, '& dt': { color: 'text.secondary' }, '& dd': { m: 0 } }}>
          <dt>Attempt</dt><dd><code>{saved?.attempt ?? '未記録'}</code></dd>
          <dt>Session</dt><dd><code>{saved?.session ?? '未記録'}</code></dd>
          <dt>Checkpoint</dt><dd><code>{saved?.checkpoint ?? '未記録'}</code></dd>
        </Box>
        <Typography variant="caption" color="text.secondary">リビジョン {frame.revision} · 確認時刻 {new Date(frame.observedAt).toLocaleString('ja-JP')}</Typography>
      </Stack>
    </>}
    <Typography variant="body2" color="text.secondary">依頼の受け付けと実行開始は別です。実サービスへの接続や検証の合否は、この画面だけでは判断できません。</Typography>
  </Stack>;
}
const root = document.getElementById('root');
if (root) createRoot(root).render(
  <ThemeProvider theme={createAppTheme()} defaultMode="system" disableTransitionOnChange>
    <CssBaseline /><App />
  </ThemeProvider>,
);
