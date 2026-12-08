#!/usr/bin/env bash
# Quick check for the Claude Code Stop hook: server typecheck, web typecheck when
# apps/web changed, and only the server tests changed in the working tree.
# The full gate stays scripts/agent-gate.sh. verify:quick runs the committed
# copy (git show HEAD:scripts/verify-quick.sh), never the working-tree one.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
PATH="$PWD/node_modules/.bin:$PATH"

changed="$( { git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u)"

tsc --noEmit

if grep -q '^apps/web/' <<<"$changed"; then
  apps/web/node_modules/.bin/tsc -b apps/web --noEmit
fi

tests=()
while IFS= read -r f; do
  [[ "$f" == test/*.test.ts && -f "$f" ]] && tests+=("$f")
done <<<"$changed"
if ((${#tests[@]})); then
  node --no-wasm-code-gc --import tsx --test --test-timeout=120000 --test-force-exit "${tests[@]}"
fi
