#!/bin/sh
# Installs everything `npm run qa` needs, the same way CI does: the root,
# apps/web and both sites from their lockfiles, plus the astro:content types
# the docs site generates into its gitignored .astro/.
set -eu
cd "$(dirname "$0")/.."

npm ci
npm ci --prefix apps/web
npm ci --prefix sites/docs
npm ci --prefix sites/marketing
(cd sites/docs && npx astro sync)
