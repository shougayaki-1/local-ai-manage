import { lazy, Suspense, useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Alert, Box, Button, CssBaseline, LinearProgress } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../theme.ts';
import { createFeed } from './feed.ts';
import { createOperations } from './operations.ts';
import '../style.css';
import './runtime.css';

// Load workspace chrome only after the local session has supplied
// a validated snapshot. An unauthenticated tab never needs that chunk.
const Workspace = lazy(async () => ({ default: (await import('./Workspace.tsx')).Workspace }));
const feed = createFeed();
const operator = createOperations(feed);
const theme = createAppTheme();
function App() {
  const view = useSyncExternalStore(feed.subscribe, feed.get);
  useEffect(() => {
    const disconnect = operator.start();
    const reload = () => { void feed.refresh(); };
    const visibility = () => { if (document.hidden) feed.suspend(); else reload(); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) reload(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', feed.suspend);
    window.addEventListener('pageshow', restore);
    visibility();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', feed.suspend);
      window.removeEventListener('pageshow', restore);
      disconnect();
      feed.dispose();
    };
  }, []);
  if (view.snapshot) return <Suspense fallback={<LinearProgress aria-label="画面を読み込み中" />}>
    <Workspace view={{ ...view, snapshot: view.snapshot }} refresh={feed.refresh} expire={feed.expire} operator={operator} />
  </Suspense>;
  return <Box component="main" sx={{ mx: 'auto', p: 3, maxWidth: 680 }}>
    <h1>Local AI Manage v2</h1>
    {view.link === 'expired' ? <Alert severity="warning">認証が切れました。プレビューを起動し直して、新しいリンクを開いてください。</Alert>
      : view.link === 'offline' || view.link === 'invalid' ? <Alert severity="error"
        action={<Button color="inherit" onClick={feed.refresh}>再試行</Button>}>
        {view.link === 'offline' ? '合成環境に接続できません。' : '受信した情報を確認できませんでした。'}
      </Alert>
        : <LinearProgress aria-label="合成環境に接続中" />}
  </Box>;
}
const root = document.getElementById('root');
if (root) createRoot(root).render(
  <ThemeProvider theme={theme} modeStorageKey="local-ai-manage-v2-mode" defaultMode="system" disableTransitionOnChange>
    <CssBaseline /><App />
  </ThemeProvider>,
);
