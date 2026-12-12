import { lazy, Suspense, useMemo, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { createRoot } from 'react-dom/client';
import { CssBaseline, Skeleton, Snackbar, Typography } from '@mui/material';
import { ThemeProvider, useColorScheme } from '@mui/material/styles';
import { AppShell } from './components/AppShell.tsx';
import { createInitialFixtureState } from './data/fixtures.ts';
import { NAV_ITEMS } from './i18n/ja.ts';
import { Dashboard } from './screens/Dashboard.tsx';
import { createAppTheme } from './theme.ts';
import type { AppFixtureState, NavSection, SessionItem } from './types/v2.ts';
import './style.css';

const Agents = lazy(() => import('./screens/Agents.tsx').then(module => ({ default: module.Agents })));
const Issues = lazy(() => import('./screens/Issues.tsx').then(module => ({ default: module.Issues })));
const Projects = lazy(() => import('./screens/Projects.tsx').then(module => ({ default: module.Projects })));
const Reviews = lazy(() => import('./screens/Reviews.tsx').then(module => ({ default: module.Reviews })));
const Sessions = lazy(() => import('./screens/Sessions.tsx').then(module => ({ default: module.Sessions })));
const Settings = lazy(() => import('./screens/Settings.tsx').then(module => ({ default: module.Settings })));

type FixtureCollection = 'agents' | 'issues' | 'projects' | 'reviews' | 'sessions';

function FixtureWorkspace({ data, setData }: {
  data: AppFixtureState;
  setData: Dispatch<SetStateAction<AppFixtureState>>;
}) {
  const [{ page, detailId }, navigate] = useState<{ page: NavSection; detailId?: string }>({ page: 'dashboard' });
  const setPage = (page: NavSection, detailId?: string) => navigate({ page, detailId });
  const [notice, setNotice] = useState('');
  const { mode, setMode } = useColorScheme();
  const themeMode = mode ?? 'system';
  const running = data.sessions.filter(session => session.state === 'running');
  const runningByProject: Record<string, number> = {};
  for (const session of running) {
    runningByProject[session.projectId] = (runningByProject[session.projectId] ?? 0) + 1;
  }

  function updateItem<K extends FixtureCollection>(collection: K, item: AppFixtureState[K][number], message: string) {
    setData(current => ({ ...current, [collection]: current[collection].map(entry => entry.id === item.id ? item : entry) }));
    setNotice(message);
  }

  function resumeReason(session: SessionItem) {
    if (!session.supportsResume || !session.nativeResumeAvailable) return '同じセッションでの再開に対応していません。';
    const project = data.projects.find(item => item.id === session.projectId);
    const agent = data.agents.find(item => item.id === session.agent);
    if (!data.daemonConnected) return '未接続のため再開できません。';
    if (data.globalPaused || !project?.enabled || project.paused) return '新規実行が停止中です。';
    if (agent?.quota.status === 'rate_limited') return '利用枠の回復を待っています。';
    if (running.length >= data.settings.globalConcurrency || (runningByProject[project.id] ?? 0) >= project.maxConcurrency ||
      (agent && running.filter(item => item.agent === agent.id).length >= agent.maxConcurrency)) {
      return '同時実行の上限に達しています。';
    }
    return '';
  }

  function updateSession(session: SessionItem, message: string) {
    setData(current => {
      const previous = current.sessions.find(item => item.id === session.id);
      if (!previous) return current;
      const issues = previous.state === session.state ? current.issues : current.issues.map(issue => {
        if (issue.projectId !== session.projectId || issue.number !== session.issueNumber || issue.state !== previous.state) return issue;
        return {
          ...issue,
          state: session.state,
          stateReason: message,
          updatedAt: new Date().toISOString(),
          attempts: issue.attempts.map(attempt => attempt.sessionId !== session.id || !['running', 'paused'].includes(attempt.outcome)
            ? attempt
            : {
              ...attempt,
              outcome: session.state === 'running' ? 'running' as const : session.state === 'paused' ? 'paused' as const : 'aborted' as const,
              endedAt: session.endedAt,
              summary: message,
            }),
        };
      });
      return { ...current, issues, sessions: current.sessions.map(item => item.id === session.id ? session : item) };
    });
    setNotice(message);
  }

  const screens = {
    dashboard: <Dashboard data={data} onNavigate={setPage} />,
    projects: <Projects projects={data.projects} runningByProject={runningByProject} onUpdate={(project, message) => updateItem('projects', project, message)} />,
    issues: <Issues initialId={detailId} issues={data.issues} agents={data.agents} projects={data.projects}
      dispatchPaused={data.globalPaused} connected={data.daemonConnected} onUpdate={(issue, message) => updateItem('issues', issue, message)} />,
    sessions: <Sessions initialId={detailId} sessions={data.sessions} canResume={resumeReason} onUpdate={updateSession} />,
    agents: <Agents agents={data.agents} connected={data.daemonConnected}
      runningByAgent={Object.fromEntries(data.agents.map(agent => [agent.id, running.filter(session => session.agent === agent.id).length]))} onUpdate={(agent, message) => updateItem('agents', agent, message)} />,
    reviews: <Reviews initialId={detailId} reviews={data.reviews} onUpdate={(review, message) => updateItem('reviews', review, message)} />,
    settings: <Settings settings={data.settings} themeMode={themeMode} onTheme={setMode}
      connected={data.daemonConnected} onConnected={daemonConnected => setData(current => ({ ...current, daemonConnected }))}
      onSave={settings => {
        setData(current => ({ ...current, settings }));
        setNotice('デモの設定を保存しました');
      }} />,
  };

  return (
    <AppShell activeNav={page} onSelectNav={setPage} globalPaused={data.globalPaused}
      onToggleGlobalPause={() => {
        setData(current => ({ ...current, globalPaused: !current.globalPaused }));
        setNotice(data.globalPaused ? '新規実行を再開しました' : '新規実行を一時停止しました');
      }}
      daemonConnected={data.daemonConnected} globalConcurrency={data.settings.globalConcurrency}
      runningCount={running.length}
      attentionCount={data.issues.filter(issue => ['failed', 'blocked', 'approval_required'].includes(issue.state)).length}
      pendingReviewCount={data.reviews.filter(review => review.status === 'pending').length}
      themeMode={themeMode} onChangeThemeMode={setMode}>
      <Typography component="h1" variant="h4" sx={{ mb: 2, fontSize: { xs: "1.5rem", sm: "2rem" }, fontWeight: 700, color: 'text.primary' }}>
        {NAV_ITEMS.find(item => item.id === page)?.label}
      </Typography>
      {(['issues', 'projects', 'reviews'] as const).some(section => section === page) && (
        <Typography variant="caption" color="text.secondary" sx={{ display: { xs: 'block', sm: 'none' }, mb: 1.5 }}>
          表は横にスクロールできます。
        </Typography>
      )}
      <Suspense fallback={<Skeleton role="status" aria-label="読み込み中" variant="rounded" height={160} sx={{ borderRadius: '20px' }} />}>
        {screens[page]}
      </Suspense>
      <Snackbar key={notice} open={Boolean(notice)} message={notice} autoHideDuration={3500}
        onClose={(_, reason) => { if (reason !== 'clickaway') setNotice(''); }} />
    </AppShell>
  );
}

function DemoApp() {
  const [data, setData] = useState(createInitialFixtureState);
  const theme = useMemo(() => createAppTheme(data.settings.density), [data.settings.density]);
  return (
    <ThemeProvider theme={theme} modeStorageKey="local-ai-manage-demo-mode" defaultMode="system" disableTransitionOnChange>
      <CssBaseline />
      <FixtureWorkspace data={data} setData={setData} />
    </ThemeProvider>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<DemoApp />);
