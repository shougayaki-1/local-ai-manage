// Run from the private pilot root, using a trusted copy OUTSIDE the task.
// No deployment options, configuration files, credential reader or live mode.
import { inspectIssue61Start } from '../src/v2/self-host/issue61-start.ts';

function check() {
  if (process.argv.length !== 3 || process.argv[2] !== '--check') return 'invalid_arguments';
  try {
    inspectIssue61Start(process.cwd());
    return 'clean_local_checkout';
  } catch (error) {
    return error?.message === 'pilot_reconciliation_required' ? 'reconciliation_required' : 'unverified';
  }
}

const inspection = check();
console.log(JSON.stringify({ issue: 61, inspection, launch: 'blocked', authority: 'not_checked' }));
process.exitCode = inspection === 'clean_local_checkout' ? 2 : 1;
