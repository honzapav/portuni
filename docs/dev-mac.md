# Portuni – dev workflow on the Mac

Local development on the Mac: tmux, Keychain, localias, the signed desktop build.

Run backend and frontend separately. Stay out of Tauri unless shipping a new
`.app` or touching desktop-specific code. The installed
`/Applications/Portuni.app` is the daily driver for actual data work; update
it on release checkpoints, not per commit.

## Backend (tmux `portuni-mcp`, port 4011)

The standalone HTTP/MCP server, what Claude Code in mirror dirs talks to.

```bash
npm run build                                       # tsc -> dist/, ~2 s
tmux send-keys -t portuni-mcp C-c Up Enter          # restart server
```

Started once: `tmux new -d -s portuni-mcp 'PORTUNI_AUTH_TOKEN="$(security find-generic-password -s mcp.portuni-dev.auth-token -w)" varlock run -- node dist/index.js 2>&1 | tee /tmp/portuni-mcp.log'`.
The server never starts without `PORTUNI_AUTH_TOKEN`; the dev token
lives in the Keychain entry `mcp.portuni-dev.auth-token`, never in
`.env.schema`, and your shell exports the same value as `PORTUNI_MCP_TOKEN`
for Claude Code in mirror dirs.
Logs at `/tmp/portuni-mcp.log` and in the tmux pane. This loop is a personal
workspace and **runs without the mirror watcher**, on purpose: with the
defaults (`PORTUNI_WORKSPACE_ROOT` from `.env.schema`, the desktop's default
workspace root) it shares `~/Workspaces/portuni` and its `.portuni/sync.db`
with the installed `Portuni.app`, whose sidecar already watches them, while
its graph db (`./portuni.db`) is a different file. Two watchers would
reconcile the same `sync.db` twice, against two graph dbs. New files in
mirrors therefore stay `new_local` here until the app (or `portuni_store`)
registers them. With the app quit, run the watcher here by adding
`PORTUNI_WATCH_MIRRORS=1` in front of `varlock run` in the command above.
The central half of a change is proven against the fake `CentralClient` in
the tests, not here.

## Frontend (Vite, port 4010)

```bash
PORTUNI_AUTH_TOKEN="$(security find-generic-password -s mcp.portuni-dev.auth-token -w)" \
  varlock run -- npm --prefix apps/web run dev
```

Open `http://portuni.test` (localias) or `http://localhost:4010`. Vite proxies
`/api/*` (REST and the `/sessions/ws` upgrade) to 4011 and injects the auth
token from env, hence varlock.

## Browser tests (Playwright)

```bash
npx --prefix apps/web playwright install chromium   # once
npm run test:web
```

The suite starts its own backend and Vite on free ports, so it runs next to
the tmux backend on 4011 and Vite on 4010 without touching them or their
database. Screenshots land in `apps/web/e2e/screenshots/`; details in
`CONTRIBUTING.md`.

## Desktop (Tauri), rare

Only when shipping a new `Portuni.app` or testing desktop-specific wiring
(sidecar boot, per-launch auth token, env passing, Tauri commands).

**Always build the installable `.app` signed, never adhoc `cargo tauri
build`.** An adhoc build reads to macOS as a different app, so every
reinstall re-triggers the Keychain "Always Allow" gauntlet and breaks
Gatekeeper trust. Address the identity by its SHA-1 (the name carries a
diacritic that `codesign` mangles; `security find-identity -v -p codesigning`
prints the hash):

```bash
# cargo lives in the brew rustup keg, not linked into /opt/homebrew/bin;
# node comes from nvm (newest installed v24), missing in a spawned shell.
NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/v24.* | sort -V | tail -1)/bin"
PATH="/opt/homebrew/opt/rustup/bin:$NODE_BIN:$PATH" \
  APPLE_SIGNING_IDENTITY=85E1645A46A7F888A8CB7D3025B48FAD6DF8757F \
  scripts/build-signed.sh --no-notarize

# Quit the app first and REMOVE the old bundle: cp -R over a live bundle
# merges the two and breaks the signature.
rm -rf /Applications/Portuni.app
cp -R apps/desktop/target/release/bundle/macos/Portuni.app /Applications/
```

Distribution build (notarized, stapled DMG): `scripts/build-signed.sh` with
`APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID` or the Keychain profile
`portuni-notary` (secrets in Bitwarden "Portuni Apple signing"). Updater
artefacts (`Portuni.app.tar.gz`, `.sig`, `latest.json`) are CI-only
(`release.yml`); a local build never produces them. First Rust build about
10 to 15 min, incremental 30 to 60 s. Ad-hoc desktop dev: `cd apps/desktop &&
cargo tauri dev`; backend changes need `npm run build:sidecar` and a restart.
`scripts/desktop-dev-placeholders.sh` creates the gitignored sidecar
placeholder so `cargo test`/`clippy` work without building the sidecar.

## Rule of thumb

| Working on | Mode | Loop |
|---|---|---|
| MCP tools, scope, schema, REST | Backend tmux | `npm run build` + tmux restart |
| React in `apps/web/` | Vite | save, HMR; `npm run test:web` before the PR |
| `apps/server/desktop.ts`, Rust shell (`apps/desktop`) | Tauri dev | restart `cargo tauri dev` |
| Ship new `.app` | Signed build | `scripts/build-signed.sh` + `rm -rf` + cp (never adhoc) |
