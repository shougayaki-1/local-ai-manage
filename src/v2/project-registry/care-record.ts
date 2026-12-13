import type { Profile } from './policy.ts';

// Optional controller package. Pin to the administrator-confirmed repository ID, never its display name.
export function careRecordPolicy(repositoryId: string, revision: number, routes: Profile['routes']): Profile {
  return { repositoryId, revision, id: 'care-record-reviewed-v1', routes,
    checks: ['typecheck', 'lint', 'care-record:protected-paths', 'care-record:required-checks', 'care-record:local-e2e-policy'],
    implement: ['db', 'auth', 'permission', 'tenant', 'security', 'retention'],
    publish: ['db', 'auth', 'permission', 'tenant', 'security', 'retention'] };
}
