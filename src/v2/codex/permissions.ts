import { check, object } from './stdio.ts';
import type { Obj } from './stdio.ts';
import type { RunSpec } from '../model.ts';

function roots(paths: unknown, cwd: string) {
  check(Array.isArray(paths) && paths.every(path => path === cwd), 'codex_roots');
}

function environments(value: unknown, cwd: string) {
  if (value === null) return;
  check(Array.isArray(value) && value.length <= 1);
  for (const entry of value) {
    const env = object(entry);
    check(env.cwd === cwd && env.environmentId === 'local');
    roots(env.runtimeWorkspaceRoots, cwd);
  }
}

export function effective(settings: Obj, spec: RunSpec, cwd: string, initial: boolean) {
  const plan = spec.stage === 'plan';
  const sandbox = object(initial ? settings.sandbox : settings.sandboxPolicy);
  check(settings.cwd === cwd && settings.modelProvider === 'openai' && settings.model === spec.route.model
    && (initial ? settings.reasoningEffort : settings.effort) === spec.route.effort
    && settings.serviceTier === null && settings.approvalPolicy === 'never'
    && sandbox.type === (plan ? 'readOnly' : 'workspaceWrite') && sandbox.networkAccess === false,
  'codex_effective_route');
  const profile = settings.activePermissionProfile;
  if (profile !== null) {
    check(object(profile).id === (plan ? ':read-only' : ':workspace') && object(profile).extends === null);
  }
  if (initial || 'runtimeWorkspaceRoots' in settings) roots(settings.runtimeWorkspaceRoots, cwd);
  if (!initial || 'environments' in settings) environments(settings.environments, cwd);
  if (plan) check(Object.keys(sandbox).length === 2);
  else {
    roots(sandbox.writableRoots, cwd);
    check(Object.keys(sandbox).length === 5 && sandbox.excludeSlashTmp === true && sandbox.excludeTmpdirEnvVar === true);
  }
}

export function validateThread(thread: Obj, spec: RunSpec, cwd: string) {
  check(thread.cwd === cwd && thread.modelProvider === 'openai' && thread.ephemeral === false
    && (thread.model === null || thread.model === spec.route.model)
    && (thread.reasoningEffort === null || thread.reasoningEffort === spec.route.effort), 'codex_session');
  environments(thread.environments, cwd);
}
