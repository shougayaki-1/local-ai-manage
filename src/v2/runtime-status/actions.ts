import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import {
  actionKinds, actionReasons, type ActionGrant, type ActionKind, type ActionMenu, type ActionOption, type ActionPort,
  type ActionReason, type ActionRequest, type ActionResult,
} from './actions-contract.ts';
import { check } from './catalog.ts';
import { issueAdvice } from './issue-advice.ts';
import type { RuntimeSnapshot } from './contract.ts';
import { cursorPattern } from './decode.ts';
import type { RuntimeStatus } from './store.ts';

type Guard = () => void;
type Proposal = Omit<ActionOption, 'id' | 'available'>;
export type ProposalList = (add: (option: Proposal, run: (guard: Guard) => Promise<void>) => void,
  frame: RuntimeSnapshot) => void;

function failure(error: unknown): ActionReason {
  const message = error instanceof Error ? error.message : '';
  if (actionReasons.includes(message as ActionReason)) return message as ActionReason;
  switch (message) {
    case 'display_forbidden': return 'forbidden';
    case 'display_time': case 'display_rollback': case 'quota_clock': return 'stale';
    case 'recovery_denied': case 'recovery_changed': case 'recovery_evidence': return 'evidence_required';
    case 'quota_limited': case 'capacity': case 'capacity_unknown': return 'quota_wait';
    case 'account': case 'account_binding': case 'runtime': return 'auth_error';
    case 'pending': case 'journal_pending': case 'recovery_unsettled': return 'reconciling';
    case 'publication_response_unknown': case 'push_reconciliation': case 'draft_reconciliation': return 'publication_unknown';
    case 'stale_observation': case 'permission_changed': case 'stale_policy': case 'publication_binding': return 'stale';
    default: return 'storage_unknown';
  }
}

function authorize(grant: ActionGrant, capability?: ActionKind) {
  const { projects, accounts, capabilities } = structuredClone({
    projects: grant.projects, accounts: grant.accounts, capabilities: grant.capabilities,
  });
  const guard = () => check(grant.authorized() === true && equal(projects, grant.projects) && equal(accounts, grant.accounts)
    && equal(capabilities, grant.capabilities) && Array.isArray(capabilities)
    && capabilities.every(kind => actionKinds.includes(kind)) && (!capability || capabilities.includes(capability)), 'forbidden');
  guard();
  return { projects, accounts, capabilities, guard };
}

function valid(request: ActionRequest) {
  return request && typeof request === 'object' && Object.getPrototypeOf(request) === Object.prototype
    && Object.keys(request).sort().join(' ') === 'cursor optionId requestId'
    && typeof request.cursor === 'string' && cursorPattern.test(request.cursor)
    && typeof request.optionId === 'string' && /^[0-9a-f]{64}$/.test(request.optionId)
    && typeof request.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.requestId);
}

/** One explicit selection per request. There is no free-form RunSpec, prompt,
 * route, verification, account, actor, approval or publication body on this port. */
export class SyntheticActions implements ActionPort {
  readonly #display: RuntimeStatus;
  readonly #propose: ProposalList;
  readonly #completed = new Map<string, { signature: string; result: ActionResult }>();
  #busy = false;

  constructor(display: RuntimeStatus, propose: ProposalList) {
    this.#display = display;
    this.#propose = propose;
  }

  #current(grant: ActionGrant) {
    const { projects, accounts, capabilities, guard } = authorize(grant);
    const frame = this.#display.read({ projects, accounts });
    check(!frame.readOnly, 'forbidden');
    const proposals = new Map<string, { option: ActionOption; run: (permit: Guard) => Promise<void> }>();
    this.#propose((raw, run) => {
      if (!capabilities.includes(raw.kind) || !projects.includes(raw.projectId)
        || raw.route?.accountId && !accounts.includes(raw.route.accountId)) return;
      const id = createHash('sha256').update(JSON.stringify([frame.cursor, raw])).digest('hex');
      check(!proposals.has(id), 'invalid');
      proposals.set(id, { option: { ...structuredClone(raw), available: raw.reason === null, id }, run });
    }, frame);
    guard();
    return { frame, proposals };
  }

  menu(grant: ActionGrant): ActionMenu {
    const { frame, proposals } = this.#current(grant);
    const actions = [...proposals.values()].map(item => item.option);
    return { cursor: frame.cursor, actions, advice: issueAdvice(frame, actions) };
  }

  async execute(grant: ActionGrant, input: ActionRequest): Promise<ActionResult> {
    const rejected = (reason: ActionReason, cursor: string | null = null): ActionResult => ({ status: 'rejected', reason, cursor });
    if (this.#busy) return rejected('busy');
    this.#busy = true;
    try {
      const request = structuredClone(input);
      if (!valid(request)) return rejected('invalid');
      const { frame, proposals } = this.#current(grant);
      const { cursor, optionId, requestId } = request;
      const signature = JSON.stringify([cursor, optionId, grant.projects, grant.accounts, grant.capabilities]);
      const prior = this.#completed.get(requestId);
      if (prior) return prior.signature === signature && prior.result.cursor === frame.cursor
        ? structuredClone(prior.result) : rejected('stale', frame.cursor);
      if (frame.cursor !== cursor) return rejected('stale', frame.cursor);
      const selected = proposals.get(optionId);
      if (!selected) return rejected('forbidden');
      const { option, run } = selected;
      if (!option.available) return { status: 'held', reason: option.reason, cursor };
      const { guard } = authorize(grant, option.kind);
      let reason: ActionReason | null = null;
      try { await run(guard); }
      catch (error) { reason = failure(error); }
      guard();
      const tip = this.#display.read({ projects: grant.projects, accounts: grant.accounts });
      if (!reason && tip.revision <= frame.revision) reason = 'storage_unknown';
      const result: ActionResult = { status: reason ? 'held' : 'applied', reason, cursor: tip.cursor };
      if (this.#completed.size >= 256) this.#completed.delete(this.#completed.keys().next().value!);
      this.#completed.set(requestId, { signature, result });
      return structuredClone(result);
    } catch (error) { return rejected(failure(error)); }
    finally { this.#busy = false; }
  }
}
