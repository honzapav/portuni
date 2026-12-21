# Environment variables

Authoritative inventory of every `process.env.*` the server reads
(2026-06-09). `.env.schema` (varlock) only declares the six core vars; the
rest are optional tunables with code defaults. Grep check:
`grep -rhoE "process\.env\.[A-Z_]+" src/ | sort -u`.

## Core (declared in .env.schema)

| Var | Purpose |
|---|---|
| `TURSO_URL` | libsql database URL; empty = local `file:./portuni.db` (or `$PORTUNI_DATA_DIR/portuni.db` in sidecar/stdio mode) |
| `TURSO_AUTH_TOKEN` | Turso token (sensitive) |
| `PORTUNI_DATABASE_URL` | Infra batch B1 (`docs/superpowers/plans/2026-09-12-infra-batch.md`): dialect-neutral `getDb()` driver selection -- `postgres://`/`postgresql://` → `pg` (managed Postgres), `pglite:<dir>` (or bare `pglite:` for in-memory) → `@electric-sql/pglite` (embedded Postgres), `file:`/`libsql:` → libsql. Unset falls back to `TURSO_URL`/the local-file default -- nothing reads this yet in production, added for the upcoming Postgres cutover |
| `PORTUNI_TEST_DB` | `libsql` (default) or `pglite` -- which `DbClient` driver `test/helpers/db.ts`'s `openTestDb()` builds. Both are in-memory/in-process. `npm run test:pglite` sets this (and caps `--test-concurrency=2` -- PGlite's WASM Postgres is heavy enough per instance that the full suite's default concurrency exhausts memory) |
| `PORTUNI_TEST_PG_URL` | Live Postgres connection string for `test/db-client-conformance.test.ts`'s `pg` driver leg; unset (the default -- no live Postgres in CI or this repo's dev loop) skips just that one suite |
| `PORTUNI_WORKSPACE_ROOT` | Root for local mirrors; also anchors the per-device `.portuni/sync.db` |
| `PORTUNI_USER_EMAIL`, `PORTUNI_USER_NAME` | Solo-user identity seeded at boot |
| `PORTUNI_AUTH_TOKEN` | Server-side bearer for HTTP/MCP auth (sensitive). **Required in env mode** (personal workspace, sync agent, standalone server) on any host and with or without `TURSO_URL`: without it the server refuses to start with an error naming the variable (in the desktop via `PORTUNI_BACKEND_ERROR=`). There is no "auth disabled" state. **Ignored in google mode** (the central server; one warning line at boot when set). Also the bearer a runner-driven run's own MCP connection presents to this process's front door (#507). Read only by `apps/server/infra/auth-config.ts` (#521) |
| `PORTUNI_WEBVIEW_PROXY_SECRET` | Env-mode REST write gate (sensitive, #213): when set, hardens the blanket write exemption -- a request needs a matching `X-Portuni-Webview-Proxy` header (proof it came through a trusted proxy, not some other process on this device holding the same `PORTUNI_AUTH_TOKEN`) or a resolvable `X-Portuni-Spawn-Id` session, or it is refused. Empty (default) = legacy behavior, every env-mode REST write allowed. The packaged desktop app always sets its own per-launch value |

## HTTP server

| Var | Default | Purpose |
|---|---|---|
| `PORTUNI_PORT` / `PORT` | 4011 | Bind port (`PORTUNI_PORT` wins) |
| `HOST` | 127.0.0.1 | Bind host; non-loopback refuses to boot without auth token |
| `PORTUNI_ALLOWED_ORIGINS` | tauri origins + localhost | Extra allowed `Origin` headers (comma-separated) |
| `PORTUNI_ALLOWED_HOSTS` | loopback | Extra allowed `Host` headers |
| `PORTUNI_MAX_BODY_BYTES` | 5 MB | Request body cap |
| `PORTUNI_LOG_REQUESTS` | off | `1` = one-line access log per request, ending in `id=<request id>` (#573) |
| `PORTUNI_REVISION` | unset | Commit SHA (40 hex) the process runs, reported as `revision` by `GET /health`. Set by the release's `revision.env` on the droplet (`docs/deploy.md`); `deploy/release.sh` keeps a release only when `/health` answers with its SHA. Anything but a full SHA is ignored |

## Web dev server and browser tests

| Var | Default | Purpose |
|---|---|---|
| `PORTUNI_DEV_BACKEND_PORT` | 4011 | Port of the backend the Vite dev proxy forwards `/api` to (`apps/web/vite.config.ts`); the Playwright suite sets it to its own backend |
| `PORTUNI_E2E_CHROMIUM` | unset | Chromium binary for `npm run test:web`; unset uses the one `playwright install chromium` downloaded. The Sandcastle image sets it to Debian's `/usr/bin/chromium` |
| `PORTUNI_E2E_BACKEND_PORT`, `PORTUNI_E2E_WEB_PORT`, `PORTUNI_E2E_TOKEN` | free ports, random | Picked by `apps/web/e2e/playwright.config.ts` for its throwaway backend and Vite; set only to pin them |

## MCP

| Var | Default | Purpose |
|---|---|---|
| `PORTUNI_SESSION_TTL_MS` | see `apps/server/mcp/transport.ts` | MCP session idle TTL |
| `PORTUNI_SESSION_GC_INTERVAL_MS` | ditto | Session GC sweep interval |
| `PORTUNI_MAX_SESSIONS` | ditto | Concurrent MCP session cap |
| `PORTUNI_URL` | derived | Server URL override used in materialized scope configs |
| `PORTUNI_GUARD_SCRIPT` | `scripts/portuni-guard.sh` | Guard hook path written into mirror settings |
| `PORTUNI_ELICIT_TIMEOUT_MS` | `240000` (4 min) | How long a scope/write confirmation dialog waits for an answer (`apps/server/mcp/elicit.ts`). Deliberately below the tool-call deadlines clients enforce (claude.ai aborts at 300 s) -- an unanswered dialog comes back as a structured refusal, never a hang. The agent-mode front door's nested relay hop is derived from this (one minute shorter), and so is its own tool-call deadline towards the central server (one minute longer); neither is configured separately. A value that is not a positive integer is ignored with a warning. |

## Sync / desktop

| Var | Default | Purpose |
|---|---|---|
| `PORTUNI_ROOT` | unset | Write-scope tier root for agent file writes (`apps/server/domain/write-scope.ts`) — **distinct from** `PORTUNI_WORKSPACE_ROOT` |
| `PORTUNI_DATA_DIR` | app-data dir | DB location for sidecar/stdio mode. Also the device-local runner data dir (`runners.json`, run pid files, the device content db `content.db`, `claude-mcp-toggles.json` (the MCP panel's snapshots of runner-profile switches, #713), and `portuni_read_file`'s `read-file-spill/` scratch area); falls back to `process.cwd()` when unset. `content.db` (`apps/server/infra/device-content-db.ts`) holds session transcripts and briefs and is opened in **both** workspace kinds -- a team-workspace sync agent has no graph db but it does have content. |
| `PORTUNI_HOST_ID` | the device id in `device.json` | The id this device stamps on the sessions and runs it starts (`domain/runner/hosts.ts`, #428). By default a ULID minted at the first boot and stored in the data dir (`PORTUNI_DATA_DIR`, else cwd) as `device.json`, so renaming the machine keeps it (#578); records under the ids it replaced (the hostname slug before #578) are claimed at boot. Set it when several agents share one machine (and in tests): it wins, nothing is written to `device.json` and nothing is claimed. The central server loads no device id; a process without one falls back to `os.hostname()` up to the first dot, lowercased to `[a-z0-9-]`, or `local`. |
| `PORTUNI_HOST_LABEL` | machine name | Display name for this device's host id, shown on Relace rows and in the chat header. Defaults to `os.hostname()` up to the first dot, case intact, read at every call, so a renamed machine shows its new name. Only the machine asking can resolve a label until the `hosts` registry exists; elsewhere the id is shown. |
| `PORTUNI_TOKEN_STORE` | per-OS | Token store backend: `keychain` \| `varlock` \| `file` |
| `PORTUNI_VARLOCK_WRITE_PROGRAM` / `_ARGS`, `PORTUNI_VARLOCK_DELETE_PROGRAM` / `_ARGS` | varlock CLI | Override commands the varlock token store shells out to |
| `PORTUNI_STATUS_SCAN_CONCURRENCY` | 8 | statusScan per-file fan-out |
| `PORTUNI_WATCH_MIRRORS` | on in sidecar, off standalone | Mirror watcher (`apps/server/domain/sync/mirror-watcher.ts`): registers new files and reconciles edits on disk so the UI's file status stays current without agent action. The desktop sidecar (`desktop.ts`) defaults ON (it is the one owner of a workspace's mirrors); set `=0` to disable. The standalone server (`index.ts`, the dev backend) defaults OFF; set `=1` to enable. The reason for the off default: with the default roots (`.env.schema` and the desktop both use `~/Workspaces/portuni`) a dev backend shares the mirrors and `.portuni/sync.db` with an installed desktop app while holding a different graph db, so two watchers would double-reconcile the same `sync.db`. Keep exactly one watcher per workspace root; enable it on the standalone server only when no desktop sidecar watches that root. Solo (env auth) only. |
| `PORTUNI_REMOTE_WATCH_INTERVAL_MS` | `60000` | Remote watcher (`apps/server/boot/remote-watch.ts`, #338): how often each remote's change feed is polled. Central only (`PORTUNI_AUTH_MODE=google`); the loop never starts anywhere else. Also the base of the failure backoff (60 s → 2 → 4 → … capped at 1 h). A non-positive/non-integer value is ignored with one warning. |
| `PORTUNI_DRIVE_FOLDER_MEMO_MAX` | `5000` | Drive adapter ancestor cache (`apps/server/domain/sync/drive-folder-cache.ts`, #419): how many folder `id -> path` entries the in-process LRU memo keeps. The tier below it is the `remote_folder_cache` table, so an eviction costs a DB read, not a Drive `files.get`. A non-positive/non-integer value is ignored with one warning. |
| `PORTUNI_REMOTE_SWEEP_INTERVAL_MS` | `21600000` (6 h) | Remote watcher: how often the full catch-up `remoteSweep` runs over every node routed to the remote, on top of the sweep at boot and after a change-feed `reset`. Central only. Same validation as above. |
| `PORTUNI_WORKSPACE_ID` | unset | Desktop sidecar only; the workspace's unique ID as set in `config.json`. Unset in standalone mode. Determines which token env var name the scope materializer generates for per-mirror configs (e.g., `PORTUNI_MCP_TOKEN_<ID>` when set, plain `PORTUNI_MCP_TOKEN` when unset). |
| `PORTUNI_MCP_TOKEN`, `PORTUNI_MCP_TOKEN_<ID>` | unset | Client-side name of the MCP token (sensitive): what per-mirror configs and the guard hook expand in a user's shell. **The server never reads it**; it only writes the name (`clientTokenEnvVar()` in `infra/auth-config.ts`, kept in parity with the desktop's `workspace::token_env_var` by `apps/server/shared/token-env-var-cases.json`). An unset or empty variable means an empty bearer and a 401. `<ID>` matches the workspace ID (from `PORTUNI_WORKSPACE_ID`); a standalone server uses plain `PORTUNI_MCP_TOKEN`. Each enabled workspace gets its own token env var so the per-mirror configs scope materialization writes can reference the right one by name, never a literal. Portuni has no terminal of its own to export it into (#345) — a shell outside the app exports it itself (Settings → Copy token). |
| `PORTUNI_REMOTE_<NAME>__SERVICE_ACCOUNT_JSON` | unset | Per-remote Google Drive Service Account key (sensitive), read by the `varlock` token store (`token-store-varlock.ts`). `<NAME>` is the remote name upper-cased with `-` → `_`. **Required on the VPS for central-mode file content over the server** (the Drive-direct read/write in `file-content-remote.ts` resolves the adapter via this credential). Sibling fields: `__ACCESS_TOKEN`, `__REFRESH_TOKEN`, `__EXPIRES_AT`. |
| `PORTUNI_AGENT_MODE` | unset | `=1` boots the desktop sidecar as the central-mode **sync agent** (teammate mirrors): no Turso, no graph db; serves the mirror/sync/scope routes backed by the central server and the local MCP front door (device-local tools run here, graph tools are proxied to central) (`desktop.ts` → `api/agent-router.ts`, engine in `domain/sync/central/`). Set by the Tauri host in central data_mode. |
| `PORTUNI_CENTRAL_URL` | unset | Agent mode: base URL of the central server (e.g. `https://api.portuni.com`). Required with `PORTUNI_AGENT_MODE=1`. |
| `PORTUNI_CENTRAL_TOKEN` | unset | Agent mode: the user's device token (sensitive) used as Bearer for every graph-plane/byte call to the central server. Required with `PORTUNI_AGENT_MODE=1`. |
| `PORTUNI_SYNC_RUN_CONCURRENCY` | `5` | Agent mode: worker-pool width for push/pull/adopt inside a sync run (`engine-central.ts`). |
| `PORTUNI_MAX_FILE_BYTES` | `1073741824` (1 GiB) | The one ceiling on the size of a file pushed to a remote (#662, `domain/sync/file-size-limit.ts`). Checked on the central server before a streamed `PUT /nodes/:id/file` body is read and on the decoded JSON variant, by `storeFile`, and by the sync agent before it reads a file to send it. A file over it is refused with `FILE_TOO_LARGE` (`params.size`, `params.limit`, bytes; REST 413), and the status scan marks it with the same error (`portuni_status`, `GET /sync/pending`'s `errors`). Set it on the central server: it publishes the value as `max_file_bytes` in sync-info, and a sync agent applies that instead of its own (its own value or the default covers only a central too old to publish one). At most 2 GiB - 1 (a file is read whole on the device); a larger value is clamped. |
| `PORTUNI_MAX_FILE_BODY_BYTES` | `160 MB` | Body cap for the JSON variant of the file-content PUT/POST routes (`api/files.ts`: `content` / `content_base64`), decoupled from the generic 5 MB JSON cap (`PORTUNI_MAX_BODY_BYTES`). The sync agent no longer sends base64: its byte push is a streamed `application/octet-stream` body that this cap does not apply to. |

## Auth mode

`PORTUNI_AUTH_MODE` selects how requests are authenticated and authorized.
`env` (default) = single bearer token (solo/legacy). `google` = Google OAuth
+ Workspace Groups, with server-side enforcement in `apps/server/auth/`.

### Auth mode: env (default, solo/legacy)

| Var | Default | Sensitive | Purpose |
|---|---|---|---|
| `PORTUNI_AUTH_MODE` | `env` | No | Authentication mode (`env` or `google`) |
| `PORTUNI_AUTH_TOKEN` | — | Yes | Bearer for HTTP/MCP auth (see Core). Required; the server does not start without it |
| `PORTUNI_WEBVIEW_PROXY_SECRET` | — | Yes | REST write gate proxy marker (see Core). Generated per-launch by the desktop app; unset elsewhere = legacy unscoped writes. Set the same value here and in `apps/web`'s env to opt the standalone/Vite dev flow into the hardened posture |
| `PORTUNI_USER_EMAIL` | `solo@localhost` | No | Solo user email recorded on events/nodes in env mode |
| `PORTUNI_USER_NAME` | `Solo User` | No | Solo user display name in env mode |

### Auth mode: google (Google OAuth + Workspace Groups)

Set `PORTUNI_AUTH_MODE=google` to activate. All variables in this section are
required when google mode is active (except the optional group mappings).

| Var | Default | Sensitive | Purpose |
|---|---|---|---|
| `PORTUNI_JWT_SECRET` | — | Yes | Secret for signing Portuni session JWTs (HS256). Min 32 chars; the server refuses to start without it (checked at boot, #521) |
| `PORTUNI_GOOGLE_CLIENT_IDS` | — | No | Comma-separated accepted Google OAuth client IDs (Google Cloud Console) |
| `PORTUNI_DESKTOP_GOOGLE_CLIENT_ID` | — | No | Google desktop OAuth client id served by public `GET /auth/desktop-config` (onboarding wizard). Must also be listed in `PORTUNI_GOOGLE_CLIENT_IDS` |
| `PORTUNI_DESKTOP_GOOGLE_CLIENT_SECRET` | — | No | Secret of that desktop OAuth client — non-confidential per Google's installed-app model; served alongside the id |
| `PORTUNI_PUBLIC_URL` | — | No | Canonical public base URL (e.g. `https://api.portuni.com`), no trailing slash. Issuer and MCP-resource base for the OAuth connector façade (`/oauth/*`, `/.well-known/oauth-*`); those routes 404 without it. See `docs/superpowers/specs/2026-08-31-oauth-connectors-design.md` |
| `PORTUNI_OAUTH_GOOGLE_CLIENT_ID` | — | No | Web-application Google OAuth client (distinct from `PORTUNI_DESKTOP_GOOGLE_CLIENT_ID`) used for the server-side authorization-code exchange behind the connector's consent screen |
| `PORTUNI_OAUTH_GOOGLE_CLIENT_SECRET` | — | Yes | Secret of that web-application OAuth client; confidential, server-side only, never sent to the browser |
| `PORTUNI_ALLOWED_DOMAINS` | — | No | Comma-separated Workspace domains users must belong to (e.g. `workflow.ooo,tempo.ooo`); trimmed and lowercased. Singular `PORTUNI_ALLOWED_DOMAIN` still works as a fallback for a single domain when the plural var is unset |
| `PORTUNI_GOOGLE_SA_KEY_JSON` | — | Yes | Service-account key JSON with domain-wide delegation scoped to `admin.directory.group.readonly`. Full JSON as a single line |
| `PORTUNI_GOOGLE_IMPERSONATE` | — | No | Admin user the service account impersonates to read group memberships (e.g. `admin@workflow.ooo`) |
| `PORTUNI_GROUPS_ADMIN` | — | No | Comma-separated Google Group email(s) granting the `admin` Portuni scope |
| `PORTUNI_GROUPS_MANAGE` | — | No | Comma-separated Google Group email(s) granting the `manage` Portuni scope |
| `PORTUNI_GROUPS_WRITE` | — | No | Comma-separated Google Group email(s) granting the `write` Portuni scope |

Node-level *visibility* (who can see a given node, as opposed to the
global read/write/manage/admin scopes above) is governed separately by
the `node_access` ACL — see
`docs/archive/specs/2026-07-04-node-sharing-design.md`.

### Scope mapping

| Group env var | Portuni scope | Capabilities |
|---|---|---|
| `PORTUNI_GROUPS_ADMIN` | admin | Everything: deleting nodes, actors and other graph entities, user management, remotes, routing policy; sees every node |
| `PORTUNI_GROUPS_MANAGE` | manage | write + move nodes between organizations, node sharing (access lists, access requests), graph positions |
| `PORTUNI_GROUPS_WRITE` | write | Create and edit nodes, edges, actors, responsibilities, data sources and tools; log events, resolve, supersede, files (store, pull, move, rename, delete, snapshot) |
| (any authenticated user) | read | Get context, search, list nodes, get node |

Highest matching group wins. Admin-scoped users bypass all node-level group checks.

## Notes

- **Access revocation SLA**: three independent caches delay when removing
  a user from a group/ACL actually takes effect — Google group membership
  cache (`GROUP_CACHE_TTL_MS`, 15 min, `google-adapter.ts`), session JWT
  (1 h TTL), and MCP session idle timeout (`PORTUNI_SESSION_TTL_MS`,
  30 min, see above). Worst case: revocation is only fully in effect
  after ~1 h. For immediate revocation, delete the user's device tokens
  (self-service only today — `DELETE /device-tokens/:id`; deleting another
  user's tokens needs a direct DB op, no admin endpoint yet) and wait out
  the session JWT expiry rather than relying on the caches alone.
- `.env.schema` is committed and visible to agents; actual values are not.
- Run `varlock scan` before committing to catch accidental secret leakage.
- For the design rationale behind google mode see `docs/archive/specs/2026-06-09-google-groups-auth-design.md`.
- Auth implementation lives in `apps/server/auth/` (adapter.ts, env-adapter.ts, google-adapter.ts, session-token.ts, device-tokens.ts, roles.ts, request-identity.ts, min-scopes.ts, node-access.ts).
