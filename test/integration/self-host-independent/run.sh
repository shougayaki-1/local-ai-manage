#!/bin/bash
# Start from a checkout or unmodified archive of the reviewed product with project dependencies available.
set -eu -o pipefail
root=$(pwd -P)
proof=$(cd "$(dirname "$0")" && pwd -P)
test -e "$root/test/fixtures/self-host-pilot.ts"
test -d "$root/node_modules"
snapshot=$(mktemp -d "${TMPDIR:-/tmp}/pilot-independent-XXXXXXXX")
trap 'rm -rf -- "$snapshot"' EXIT
cp -R "$root/src" "$root/test" "$root/package.json" "$snapshot/"
ln -s "$root/node_modules" "$snapshot/node_modules"
cd "$snapshot"
bash "$proof/prepare.sh"
node --test --test-reporter=tap --test-concurrency=1 "$proof"/*.mjs
