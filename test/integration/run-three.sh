#!/bin/sh
# Usage from the repository root: sh <path>/run-three.sh <accepted #47 SHA> <#48 SHA> <#49 SHA>
# All three exact commits must already exist locally. No network, branch writes or model service.
set -eu
[ "$#" -eq 3 ] || { echo 'Supply three accepted full SHA-1s in #47, #48, #49 order.' >&2; exit 2; }
fixture=$(cd "$(dirname "$0")" && pwd)/supervisor-adapter.test.mjs
cd "$(git rev-parse --show-toplevel)"
base=abb33aeb5b51eec6064bc50461ed18087219dc97
for revision in "$@"; do
  case "$revision" in *[!0-9a-f]*|'') exit 2 ;; esac
  [ "${#revision}" -eq 40 ]
  test "$(git rev-parse --verify "$revision^{commit}")" = "$revision"
  git merge-base --is-ancestor "$base" "$revision"
done
test "$(git merge-base "$1" "$2")" = "$base"
test "$(git merge-base "$2" "$3")" = "$base"
test "$(git merge-base "$3" "$1")" = "$base"
printf '#47=%s\n#48=%s\n#49=%s\nbase=%s\n' "$1" "$2" "$3" "$base"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/lam-stack.XXXXXXXX")
tree=$tmp/tree
cleanup() {
  git -c core.hooksPath=/dev/null worktree remove --force "$tree"
  rm -f "$tmp/adapter.patch"
  rmdir "$tmp"
}
git -c core.hooksPath=/dev/null worktree add --detach "$tree" "$3"
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
git -C "$tree" -c core.hooksPath=/dev/null -c rerere.enabled=false -c user.name=Integration \
  -c user.email=integration@example.invalid merge --no-commit --no-ff "$2"
git diff --binary "$base" "$1" > "$tmp/adapter.patch"
git -C "$tree" apply --3way "$tmp/adapter.patch"
git -C "$tree" diff --exit-code "$1" -- src/v2/codex/ test/fixtures/codex-exec.jsonl
git -C "$tree" diff --exit-code "$2" -- src/v2/sqlite/
git -C "$tree" diff --exit-code "$3" -- src/v2/supervisor/ src/v2/execution-ownership/coordinator.ts
git -C "$tree" diff --check "$base"
echo "integration tree before harness: $(git -C "$tree" write-tree)"
echo "test blob: $(git hash-object "$fixture")"
mkdir -p "$tree/test/integration"
cp "$fixture" "$tree/test/integration/supervisor-adapter.test.mjs"
(
  cd "$tree"
  node --version
  node --test test/integration/supervisor-adapter.test.mjs
)
