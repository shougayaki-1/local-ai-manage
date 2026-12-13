# Synthetic-only operation UX: independent acceptance

Use a fresh, immutable product archive and its lockfile dependencies. This is a test-only overlay, not a Scheduler, migration, new workflow or public endpoint. All sessions, reviewer records, authorizations and receipts are simulated. There is no authority to approve a real change. Legacy 61+28 cases and whole-platform gates are separate, never included in these counts.

```sh
RUNTIME_REVIEW_ROOT=/path/to/exact-product node --test --test-concurrency=1 --test-timeout=60000 --test-reporter=tap test/integration/ux-independent/*.test.mjs
```

The tests use an ephemeral, workbench-enabled fixture with the real synthetic controller, snapshots and commits. Nothing is read from an existing database. We model missing evidence or a changed binding as blocking, not a fallback success. For this set a decision transition means **only** a test user's explicit command against an in-memory/synthetic preview, never autonomous acceptance of a real change.

- advice.test.mjs: authorized human work only, non-actionable waiting, 1 queue command for a valid default, no inherited capability, terminal evidence binding, expired evidence and late feed after expiry.
- batch.test.mjs: ten test Issues, stop, cross-item freshness and authority, partial commit, lost acknowledgement, no blind retry, target-specific route/prioritization and session stop. Prior durable effects remain intact; neither blanket rollbacks nor automatic publication.
- evidence.test.mjs: independent UTF-8 hashes, seals, expiry, wrong artifact, verification and reviewer identity. Stale or swapped inputs do not prove present facts.
- measure.mjs: browser helper for the exact packaged build on one ephemeral loopback origin. Count only trusted positive-detail pointer clicks, keyboard activations separately, changes in the main heading, newly visible modal dialogs, and POSTs. Label-generated no-detail checkbox clicks do not add a second pointer click. Role-only dialog counts do not hide inline confirmations: count the actual resulting clicks. Report viewport, evidence labels, any missing baselines and any non-comparable start state.

## Desktop + small-screen checklist for the pinned preview

- Light 1440 x 900, dark 390 x 844, system at 320 x 640. Inspect decision list and actionable evidence visually, not only its role labels; screen width, focus order, visibility after closing and no orphan controls matter.
- Start one eligible Issue with defaults. Check an ineligible Issue has a reason, no command, no fake progress-percent or silent route substitution.
- Select 10 eligible Issues including a specific target with priority change; separately inspect a mixed preview with count/reason before dispatch. Verify each target against the fresh menu and visible results, never one implied transaction.
- Confirm individual synthetic decisions only after visibly inspecting current diff, verification and independent record. Check unchecked/checked transitions, second target does not inherit consent, no batch approval/merge, and a replacement snapshot or expired view cannot keep a stale decision.
- Compare with the previously frozen preview separately. The new fixture is not a fabricated historical baseline. Browser tests are not proof of actual users, actual devices or production permissions.

## Pinned product overlay
- postgrant.test.mjs: recheck assigned scope after a synthetic test decision, including expiry on a steady server revision, missing reviewer/role and a changed target head. They produce no fake GitHub effects.
- browser.mjs: in a clean product build, point RUNTIME_REVIEW_ROOT at the built product, RUNTIME_EVIDENCE at a folder for PNG and JSON, and RUNTIME_CHROMIUM at the path to a matching Chromium binary (or leave binary unset if installed in Playwright). Run `node test/integration/ux-independent/browser.mjs`. Each case gets an ephemeral new server and fresh synthetic fixtures. The browser layer never approves a real change; all approval commands are explicit UI actions against synthetic data. The only POSTs permitted by this helper are localhost preview bootstrap and preview actions. Browser cases cover 3 sizes x 3 workflows plus loss after the second commit and expiry between items.
- Action count comparisons: use only the per-workflow deltas (e.g. fromIssue, fromDashboard, first, second), not total setup/navigation/teardown interactions. Clicks exclude keyboard events. In particular the independent human test deliberately expands reviewer details, and uses the spacebar to indicate review before selecting the synthetic confirmation button. This stricter path is distinct from any minimum-click comparison.
