#!/bin/bash
set -eu -o pipefail
test ! -e .git
sed '/^test(/,$d' test/self-host-github.test.ts >test/isolated-review-github.ts
echo 'export {fixture,policy,grant,pin,diff,job,FakeRemote,GlossaryGitHub, pull, issue};' >>test/isolated-review-github.ts
sed '/^test(/,$d' test/v2-self-host-codex.test.ts >test/isolated-review-codex.ts
echo 'export {fixture, createCodexRun};' >>test/isolated-review-codex.ts
sed '/^test(/,$d' test/v2-self-host-worker.test.ts >test/isolated-review-worker.ts
echo 'export {fixture};' >>test/isolated-review-worker.ts
