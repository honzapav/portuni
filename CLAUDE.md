# Portuni – Claude guide

Knowledge graph for organisations (POPP: organisations, projects, processes,
areas, principles). Backend Node + libSQL (Turso), frontend React + Vite,
desktop shell Tauri 2.

**Workspace rule, before anything else.** A workspace is either a **team
workspace** or a **personal workspace**, named by what it is for, not by
where its database sits. The team workspace is the primary one: a team runs
the central server, every teammate's desktop is a team workspace whose
sidecar is a sync agent, and that is where every real task, mirror and MCP
session happens. A personal workspace is the same server in a box for one
person; it must keep working, but it is not the reference. Every change to
the server, a REST route, an MCP tool or the session runtime works in
**both** before its issue closes. A half that is missing is an **open issue
named in the PR title**, never a "known gap" note in the docs. New behaviour
is written once as domain code that runs on the central server and in the
sidecar; where the device lacks the graph db, it takes a `CentralClient`
seam, not a second implementation. Words kept apart: **team workspace**
(`data_mode: "central"`), **personal workspace** (`data_mode: "local"`), the
**central server** (the process at `api.portuni.com`), the **sync agent**
(the device's sidecar in a team workspace, `PORTUNI_AGENT_MODE=1`) and
**device-local** (what the sync agent serves itself, `device_local` in code).
Model and checklist: `docs/architecture/data-modes.md`.

## Where the rules live

Detailed behaviour and invariants are in `docs/architecture/`; this file keeps
the workflow and one-line rules with pointers. Read the doc before touching
its area.

| Doc | Read when touching |
|---|---|
| `data-modes.md` | anything that behaves differently on the central server, on a team-workspace device, or in a personal workspace; request routing; the workspace checklist |
| `file-state-and-sync-runs.md` | mirrors, watcher, reconcile, sync runs and jobs, remote watcher, locking, delete/move/rename, `repair_needed` |
| `file-sync.md`, `file-mutation-propagation.md` | the file-bytes plane design, adapters, tombstones |
| `sessions-and-runner.md` | sessions, tasks, runs, the Claude adapter, live channel server side, provider instances |
| `task-surface-web.md` | Práce, SessionChat, sidebar threads, the sessions client, AI Elements |
| `desktop-shell.md` | `config.json`, workspaces, windows, quit, events, localStorage, `api_request` routing, the WS bridge, updates |
| `mcp-scope-and-integrations.md` | MCP connect and scope configs, disk read scope, orientation, elicitation deadlines, Showtime, Vibe |
| `database-and-dialects.md` | schema, migrations, dialect-neutral SQL, tests on both drivers, export/import |
| `docs/env-vars.md` | any `process.env` read (`PORTUNI_ROOT` is write-scope tiering, `PORTUNI_WORKSPACE_ROOT` is mirrors) |
| `docs/lessons-learned.md` §7 | before every migration |
| `docs/vision/portuni-as-workspace.md` | product direction, "Local vs. central" table |

## Dev workflow on the Mac

Backend in tmux on port 4011, Vite on 4010, Tauri only for desktop wiring or a
new `.app`, which is always built signed: `docs/dev-mac.md`.

## Agent loop (Sandcastle)

`.sandcastle/` is the RALPH harness: an autonomous Claude Code agent in a
Docker container working through GitHub issues labelled `ready-for-agent`
on a batch branch, PR only (never merges). It runs on the old Mac (ssh host
`wintermute-mac`, clone `~/Dev/projekty/portuni`), started over
`ssh -t … ./.sandcastle/node_modules/.bin/sandcastle-loop start` (tmux
session `sandcastle-portuni` on its own socket; `watch`/`stop`/`status` are
the other subcommands). Launcher, supervisor and prompt core come from the
package `honzapav/sandcastle-harness`, whose latest release
`.sandcastle/package.json` follows (`#semver:*`); `.sandcastle/` holds only
`config.json`, `prompt.project.md` and the Dockerfile. `config.json`'s
`promptVars.runtimeTargets` is what puts the workspace rule into the agent's
prompt. Secrets come from that Mac's Keychain, read by the loop process,
never from disk. Never provision those entries, the image or a worktree for
it on another machine. Details: `.sandcastle/README.md`.

Issues for the loop use `.github/ISSUE_TEMPLATE/agent-task.md` (a "Workspace:
osobní / týmový" section is mandatory); a batch's tracking issue uses
`tracking.md`, whose "Pravidla" block is the loop's contract.

The verification gate for agents and humans alike is `scripts/agent-gate.sh`
(server qa, web typecheck + build, `cargo test` +
`cargo clippy -D warnings`, docs site build), the same checks `ci.yml` runs.
`AGENTS.md` is a symlink to this file, and so is each nested `AGENTS.md` to its `CLAUDE.md`.

## Releases & commit conventions

- **Conventional Commits are load-bearing.** release-please parses `git log`
  to compute the next version and generate `CHANGELOG.md`. `feat:` (minor),
  `fix:` (patch), `docs:`/`chore:`/`refactor:`/`test:`/`ci:` (no bump); on
  `0.x` a `feat!:` bumps minor. Keep scopes consistent with `git log`
  (`sync`, `mcp`, `desktop`, `web`, `auth`, `runner`, `server`).
- **Never hand-bump the version.** Four manifests in lockstep
  (`package.json`, `apps/web/package.json`, `apps/desktop/tauri.conf.json`,
  `apps/desktop/Cargo.toml`), all owned by release-please; keep the
  `# x-release-please-version` annotation in Cargo.toml.
- **Don't manually tag `v*` or cut releases.** Merging to `main` makes
  release-please open a `chore: release X.Y.Z` PR; merging that tags and
  fires `release.yml` on a pre-release that is not "Latest". Rollout is
  `scripts/release-rollout.sh promote vX.Y.Z`, rollback
  `scripts/release-rollout.sh rollback vX.Y.Z v<previous>`. **Never promote by
  clearing the pre-release flag alone**; `releases/latest` follows the
  `make_latest` pin, which `gh release edit --prerelease=false` never sends.
  Full flow: `CONTRIBUTING.md`, `docs/release-process.md`.
- **The server deploys itself by pull, not from CI.** A timer on the droplet
  runs `deploy/release.sh` as `portuni`: only commits merged through a PR with
  a green push run of `CI`, skips ranges touching nothing the server runs,
  takes and checks a Turso backup before every switch, goes back to the
  previous release when `/health` does not report the new revision. GitHub
  has no access to the server; there is no deploy workflow and no laptop
  deploy. `docs/deploy.md`.
- **Update the public docs site (`sites/docs/`) in the same branch as any
  behaviour, tool or API change.** release-please never touches it. Before
  merging a release PR, grep `sites/docs/src` for the changed concept and run
  `npm --prefix sites/docs run build`.

## Rules by area

One line each; the linked doc carries the mechanism and the reasoning.
Database, desktop and web rules live next to the code and load when you work
there: `apps/server/infra/CLAUDE.md`, `apps/desktop/CLAUDE.md`,
`apps/web/src/CLAUDE.md`.

### Modes and routing (`data-modes.md`, `desktop-shell.md`)

- A REST route the desktop must reach on the device in a team workspace lives in
  three places at once: the local router, `agent-router.ts`, and
  `apps/server/shared/device-local-routes.json`, which `is_device_local_path`
  embeds and matches against; `test/agent-router-route-parity.test.ts` holds
  the router to the same list.
- A personal workspace cannot register or route to a remote
  (`LocalModeNoRemoteError`, checked before any other work); web hides, never
  merely disables, every sync surface there.
- A team-workspace sidecar has no graph db. A graph read in code that runs on
  the device goes through a `CentralClient` method or an injected resolver
  whose local default is the direct query; never a swallowed failure.
- Central-only by design: Drive, the remote watcher, `GET /sync/watch`, team
  permissions.
- "Does node X exist" is answered by the graph db of the mode, never by the
  local replica file when `TURSO_URL` is set.

### Files and sync (`file-state-and-sync-runs.md`)

- A registration never requires a remote; a push is a deliberate
  `portuni_store` or sync run.
- In a team workspace `current_remote_hash` is the only remote truth; a status
  scan reads state and never re-derives the remote.
- `withPathLock` wraps every check-then-write on a path (not reentrant,
  in-process only); every caller of a node sync run takes `withNodeSyncLock`.
- A delete clears `file_state` only after the local copy is confirmed gone; a
  device step that fails after the central server committed reports
  `repair_needed`, never a 500 and never silent success.
- The remote watcher correlates a change by `files.remote_file_id`, never by
  path alone.
- The doc's "Deliberately not done" list is settled; do not re-litigate it
  without new reasons.

### Sessions and runner (`sessions-and-runner.md`)

- The session row exists before the runner: `POST /sessions` creates it, the
  run's MCP connection binds to it via `X-Portuni-Spawn-Id`.
- Content (transcript, brief, inline handoff summary) lives only in the
  device's `content.db`; the central server holds no content at all.
- A thread is its owner's for every action; anyone else gets
  `SESSION_NOT_FOUND` (`auth/session-access.ts`).
- A new session verb lands in `router.ts`, `agent-router.ts`,
  `sessions-ws.ts`, `min-scopes.ts` and `device-local-routes.json` together.
- Only Uzavřít and the auto-archive sweep reach `closed`; every other end
  suspends with no summary. An MCP connection closing never ends a thread a
  device drives.
- `@anthropic-ai/claude-agent-sdk` is pinned exact; never let `npm update`
  touch it.

### MCP and scope (`mcp-scope-and-integrations.md`)

- Materialized scope configs (`.mcp.json`, `.claude/settings.local.json`,
  `.codex/config.toml`, `PORTUNI_SCOPE.md`, marker blocks in
  CLAUDE.md/AGENTS.md) are Portuni-managed; never hand-edit them, never
  write a token literal or an `X-Portuni-Spawn-Id` into them.
- Auto-seed failure on connect is a 503 with the reason, never an empty-scope
  session; orientation lives only in `PORTUNI_SCOPE.md`.
- A confirmation dialog never outlives the client's tool-call deadline.
- Scope tiers: `read` < `write` (includes deleting files) < `manage` (move,
  sharing, positions) < `admin` (graph deletes, users, `setup_remote`,
  routing).

### Database

- SQL in runtime code goes through `infra/sql.ts`; a migration is written in
  both dialects. Details: `apps/server/infra/CLAUDE.md`.

## Security rules

1. **No secret in webview JS, ever.** The webview calls the `api_request`
   Tauri command; the Rust proxy injects the bearer header.
2. **No secret in plaintext on disk.** OS keychain (or varlock) only.
3. **Webview ↔ backend through Tauri commands, not direct HTTP.** Tauri's
   capabilities allowlist already enforces the trust boundary.
