#!/bin/sh
# Integrate committed #49 only in a temporary, detached worktree. No fetch, npm or external agent.
set -eu
cd "$(git rev-parse --show-toplevel)"
storage=fa24a28fdb4224f772d36f3206f0e9a588ea7d3f
before=423016ad7c8f9e160cd8ba49a5c4084198af191b
case "${1:-}" in
  '') target=$(git rev-parse HEAD) ;;
  --before) target=$before ;;
  *) echo "usage: $0 [--before]" >&2; exit 2 ;;
esac
git cat-file -e "$storage^{commit}"
git merge-base --is-ancestor "$before" "$target"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/pr49-sqlite.XXXXXXXX")
tree=$tmp/stack
cleanup() {
  git -c core.hooksPath=/dev/null worktree remove --force "$tree"
  rmdir "$tmp"
}
git -c core.hooksPath=/dev/null worktree add --detach "$tree" "$target"
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
git -C "$tree" -c core.hooksPath=/dev/null -c rerere.enabled=false -c user.name=Integration \
  -c user.email=integration@example.invalid merge --no-commit --no-ff "$storage"
git -C "$tree" diff --exit-code "$storage" -- src/v2/sqlite/
file=test/integration/supervisor-sqlite.test.mjs
if [ "${1:-}" = --before ]; then
  # Intentionally red on 423016a. Use exactly the same two assertions as the patched run.
  mkdir -p "$tree/test/integration"
  cp "$file" "$tree/$file"
  node --test --test-name-pattern='review #7654447616' "$tree/$file"
else
  node --test "$tree/$file"
fi
