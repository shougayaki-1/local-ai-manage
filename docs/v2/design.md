# Local AI Manage v2 — architecture and UI specification

Status: proposed implementation baseline (2026-12-12). The existing main branch and live v1 deployment remain unchanged. v1 baseline: 09ade2ccd0278b81f7d6809cbb2f9038877d84fa.

## Product

Local-first, multi-repository, GitHub Issue-driven development orchestrator. Manage Codex, Claude Code, OpenCode, Antigravity and local LLM-backed coding agents through supported interfaces; keep the user's existing legitimate account limits and permissions. One place to inspect and control issues, executions, sessions, model/effort, quota and PRs. The daemon continues after the browser closes. Mac first, remote workers later. No implicit extra API charges.

## UI — mandatory

Use actual Material UI (@mui/material, @mui/icons-material and supported styling dependencies) with React/TypeScript/Vite, not a custom Material-looking design system. Verify compatibility and current upstream documentation using Context7 before implementation per AGENTS.md. Use ThemeProvider/CssBaseline, standard components and one restrained theme. Primary #1976D2 (dark #1565C0); light background #F5F5F5, surface #FFFFFF, dark scheme contrast verified. Light/Dark/System. Roboto/system fallback, spacing unit 8px, radius 4–8px, restrained elevation. Semantic success/warning/error only for actual status. No gradients, oversized hero, decorative metrics, card walls, exaggerated rounding or redundant headings.

English-first application chrome: concise standard development terminology; retain original issue titles/body/comments and agent messages (including Japanese). Do not translate or euphemize model IDs, effort, provider, repository, branch, session, error codes or quota. Show concise actionable reasons; redact secrets, credentials and sensitive records before display. Long explanations only when needed in details/tooltips. Use actual available values, distinguish configured vs launched vs confirmed model/effort, unknown vs zero vs unavailable vs stale. Do not invent quota percentages, reset time, agent capabilities or process health. Never display private model reasoning.

Desktop: compact AppBar (56px, app name, connection state, global Pause/Resume, settings), left Drawer (~216px; collapsible), main workspace with dense tables, filters and optional detail pane. On phone use temporary Drawer, responsive detail navigation; no whole-page horizontal overflow. Do not obscure important information with icons alone; icon buttons need aria-label and tooltip. Keyboard access, focus, contrast, reduced motion, loading/empty/error/stale/disconnected states required.

Navigation (no invented domain names):
- Dashboard: actual running/queued/rate-limited/approval counts; active runs table; provider/account usage and next retry; approvals and actionable errors. No greeting/marketing copy.
- Projects: repository full name, local checkout, default branch, default agent/model/effort, concurrency and approved verification policy; enable/pause; explicit registry validation.
- Issues: default dense table, optional Kanban, repository/#/title/priority/dependencies/status/agent/model/effort/next retry/PR. Filter/search, direct GitHub link, enqueue/assign. Select issue to see description, workflow, attempts, review. Existing Issue metadata remains supported. No implicit queueing of all open issues.
- Sessions: session/run ID, agent, model, effort, project, Issue, start/end, elapsed time, state; sanitized event/log stream and supported controls (pause/resume/cancel/send instruction). Distinguish unsupported controls. Separate native resume from cross-agent handoff.
- Agents: agent/provider/account alias, available models, supported effort, auth/availability, quota buckets and observation timestamp, reset/next retry, active workers, local machine capacity; refresh/status; per-provider concurrency and fallback policy. No tokens in UI.
- Reviews: actual diff, check results, PR links, precise approval scope/digest and stale status; approve/reject/re-run; no automatic main merge by default.
- Settings: routing, concurrency, spend policy, retry bounds, access, theme, machine workers. Advanced settings not in main tables.

Issue state vocabulary (subject to state machine implementation): Queued, Running, Rate limited, Paused, Approval required, Failed, Review, Completed, Blocked, Unknown. State reason and next action adjacent; no green status without verification. Show real disabled reasons and confirm destructive operations. Pause stops new dispatch; terminating a running process is a separate explicit action.

Use standard MUI AppBar, Drawer, Toolbar, List, Table, TableSortLabel, Tabs, Button, IconButton, Chip, LinearProgress, TextField, Select, Dialog, Snackbar, Alert, Skeleton, Tooltip; use community MUI X only if justified, no paid dependency by default. Avoid needless wrapper components/indirection. Keep feature components typed and small. Establish screen-level mock fixtures separate from live APIs; demo data clearly marked and never eligible for execution. UI tests must cover direct controls, loading/staleness, keyboard navigation, viewport widths 1440/1024/390 and light/dark; screenshot review before release. No existing dashboard layout is binding.

## Architecture

Keep Node 24+/TypeScript/React/Vite. Separate orchestration domain, GitHub integration, execution adapters, workflow, storage and UI. Preserve v1 behavior until explicit migration. Inventory reusable modules/test contracts vs project-specific policy. Controller owns trusted project profiles and command allowlists; repository content and Issue comments are untrusted, not authorization. General project registration with explicit approved verification policy (not hard-coded CareRecord or manager only). Protect credentials, authenticate local API, preserve CSRF/Origin/Host checks, one-time login links and private state. Loopback default, Tailscale optional; never public exposure by default.

- Durable Task/Attempt/Session/Checkpoint/Approval/Quota/Reservation entities, versioned schemas, audit events. Evaluate SQLite WAL with transactional leases and migration/rollback. A lease expiration or missing PID alone never authorizes duplicate execution; reconcile orphan processes and unknown external side effects. Preserve v1 read-only snapshots, session/worktree identity, approvals and known quota windows; no deletion or live cutover without explicit approval.
- Adapter interface: discover capabilities/models, start, stream typed events, native resume, cancel/interrupt if supported, inspect quota and auth where supported. Provider-specific options with capability validation. First-party supported CLI/SDK only; test each installed CLI in a disposable repository. Antigravity support is gated on verified supported automation interfaces. OpenCode is an agent, its actual backend determines quota; Ollama is an inference backend, use a coding-agent integration for editing/tool execution. Unsupported features explicit; no browser scraping or undocumented auth/quota tricks.
- Quota key includes provider, account, shared quota pool and model/window as applicable, not simply agent name. Multiple agents using same underlying quota share gates. Known retry time respected, unknown reset uses bounded backoff/jitter and circuit breaker where supported; auth, insufficient credits, hard spend cap and ambiguous failures distinct. Resume saved native session when available, otherwise checkpoint+worktree handoff with explicit configured policy. No rate-limit bypass, account rotation or implicit paid fallback. Unrelated authorized capacity can continue.
- Workflow: issue eligibility/dependency validation -> reserve -> worktree -> plan/implement -> independent verification -> review -> Draft PR -> human merge. GitHub labels/comments and remote status preserve privacy and idempotency. One issue owns worktree; one publication lane per issue; per-repo concurrency 1 by default. Prevent v1/v2 double execution; uncertain publication reconciled before retry.
- Routing: issue/project/stage policy with explicit agent/model/effort and capability mapping; default auto only within approved options. Changes to active attempt take effect at supported boundaries, never silently restart or switch model. Track actual invocation and effective provider usage; review independent when feasible. Preserve existing approval digest/category binding and bounded repair.
- Local daemon via launchd; optional authenticated remote worker protocol later. OS-level isolation and least privilege beyond worktree. No unrestricted arbitrary command execution via web API.

## Acceptance and rollout

1. Baseline v1 tests and inventory live state read-only; document contracts and migration strategy. Do not run live execution or alter workers without approval.
2. MUI shell and fixture-driven screens, reviewed with user before wiring production controls.
3. Domain contracts, storage/migration and generic project policy; first adapter Codex parity in isolated tests.
4. Additional adapters and capability matrix, quota/resume fault-injection; routing and independent capacity scheduling.
5. Wire actual data and supported controls; e2e with disposable repos/fake providers, test restart/orphans/429/unknown reset/shared quota/approval changes/PR retry.
6. Canary on disposable repository, explicit live cutover review; preserve v1 backup, rollback runbook.

Every PR: typecheck/lint/test/build/git diff --check; tests must not access production, PHI, real secrets or live state. For v2 work, do not label codex:ready or dispatch with existing v1 worker until migration gates and human authorization. Use develop/v2 for development; keep main runnable. Existing v1 operation docs remain valid for v1 until migration. 
