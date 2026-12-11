#!/bin/sh
# pre-push hook: on a fresh clone or worktree, installs the dependencies qa
# needs (scripts/setup-deps.sh), then runs qa. Skips the install when they
# are all present.
set -eu
cd "$(dirname "$0")/.."

for dir in node_modules apps/web/node_modules sites/docs/node_modules \
  sites/marketing/node_modules sites/docs/.astro; do
  if [ ! -d "$dir" ]; then
    echo "pre-push: $dir is missing, installing dependencies (npm run setup)"
    sh scripts/setup-deps.sh
    break
  fi
done

exec npm run qa
