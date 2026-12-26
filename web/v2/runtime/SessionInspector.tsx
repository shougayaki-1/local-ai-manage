import { useEffect, useRef, useState } from 'react';
import { Button, Stack, Typography } from '@mui/material';
import type { RuntimeSnapshot, SessionStatus } from '../../../src/v2/runtime-status/contract.ts';
import { detailRequest, type DetailView } from '../../../src/v2/runtime-status/detail-contract.ts';
import { SessionHistory } from './SessionHistory.tsx';
import { SessionReport } from './SessionReport.tsx';
import { checkDeadline, readSessionDetail } from './session-detail.ts';

type Props = { frame: RuntimeSnapshot; taskId: string; session: SessionStatus; expire?: () => void };

function eligible(frame: RuntimeSnapshot, taskId: string) {
  try { detailRequest(frame, taskId); return true; }
  catch { return false; }
}

export function SessionInspector({ frame, taskId, session, expire }: Props) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [result, setResult] = useState<{ cursor: string; view?: DetailView }>();
  const previous = useRef<DetailView | undefined>(undefined);
  const enabled = !!expire && eligible(frame, taskId);
  const cursor = frame.cursor;
  const visible = result?.cursor === cursor ? result : undefined;
  // SSE can be silent across the exact material deadline. Keep the saved
  // verdict and filters, but remove the optional check without a new GET.
  const deadline = checkDeadline(frame, taskId, visible?.view);
  useEffect(() => {
    if (!deadline) return;
    const timer = setTimeout(() => {
      setResult(current => {
        if (current !== visible || !current?.view) return current;
        const view = structuredClone(current.view);
        delete view.verification.copyTarget;
        return { ...current, view };
      });
    }, Math.min(2147483647, Math.max(0, deadline - Date.now())));
    return () => clearTimeout(timer);
  }, [deadline, visible]);
  useEffect(() => {
    if (!open || !enabled) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    void readSessionDetail(frame, taskId, signal, previous.current).then(data => {
      if (controller.signal.aborted) return;
      if (data.status === 'expired') return expire();
      if (data.status === 'ready') {
        previous.current = data.view;
        setResult({ cursor, view: data.view });
      } else setResult({ cursor });
    });
    return () => controller.abort();
    // Only the revision changes stored evidence. Do not refetch on SSE clock ticks.
  }, [open, enabled, expire, cursor, taskId]);
  return <Stack spacing={1}>
    {enabled && <Button size="small" sx={{ alignSelf: 'flex-start' }} aria-expanded={open} onClick={() => {
      setResult(undefined);
      setOpen(value => !value);
    }}>{open ? '実行履歴の概要に戻る' : '実行記録の詳細を見る'}</Button>}
    {!enabled || !open ? <SessionHistory session={session} />
      : visible?.view ? <SessionReport showCheck={deadline > Date.now()}
          view={visible.view} filter={filter} onFilter={setFilter} />
        : <Typography role="status" variant="body2">{visible
          ? 'この実行の詳細を照合できません。最新の状態を取得してから再度お試しください。'
          : '保存済みの実行記録を確認しています。'}</Typography>}
  </Stack>;
}
