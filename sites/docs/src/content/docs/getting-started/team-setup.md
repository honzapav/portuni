---
title: Team Setup
description: How to run Portuni for an organization — a central server with Google sign-in, and the teammate desktop setup.
---

The [Setup](/getting-started/setup/) page covers a personal workspace. This page covers a **team workspace** (see [Workspaces](/concepts/workspaces/)): one **central Portuni server** that owns the database and enforces permissions, and teammates who connect to it with their Google accounts — never holding shared database or Drive credentials.

If you're a teammate whose organization already runs a server, skip to [Join as a teammate](#join-as-a-teammate).

## Two ways to share a graph

- **Central server (recommended).** The org deploys the Portuni server with `PORTUNI_AUTH_MODE=google`. Teammates sign in with Google; the server checks Google Workspace group membership on every request and enforces per-user permissions and node visibility. Graph and file content both travel through the server.
- **Shared credentials.** No longer possible. A personal workspace cannot be given a remote or routed to one (`LOCAL_MODE_NO_REMOTE`), and sharing the raw database token gave every teammate full, unrestricted access with no per-user permissions. See [Files: the two sync planes](/concepts/data-modes/) for how bytes move in a team workspace.

The rest of this page describes the central-server path.

## Run the central server

The central server is the same codebase as the standalone install — deployed to a host of your choosing and switched into Google auth mode. A single small VPS with a systemd unit is enough; `deploy/` in the repo shows the shape (a timer on the server pulls `main`, builds a release, backs up the database, switches and restarts the unit, checks `/health`; `docs/deploy.md`).

### Google Workspace prerequisites

You'll need three things from Google Cloud / Workspace admin:

1. **An OAuth client ID** for the desktop app sign-in flow (created in Google Cloud Console). Its ID goes into the server's `PORTUNI_GOOGLE_CLIENT_IDS`, and — so the wizard can self-configure — into `PORTUNI_DESKTOP_GOOGLE_CLIENT_ID`/`PORTUNI_DESKTOP_GOOGLE_CLIENT_SECRET`.
2. **A service account with domain-wide delegation**, scoped to `admin.directory.group.readonly`, so the server can read group memberships. The full key JSON goes into `PORTUNI_GOOGLE_SA_KEY_JSON`.
3. **Google Groups for permission tiers** — e.g. `portuni-admin@yourdomain`, `portuni-manage@yourdomain`, `portuni-write@yourdomain`. Membership in these groups is how you grant access; any authenticated user from an allowed domain gets read access.

### Server environment

Alongside the core variables from [Setup](/getting-started/setup/) (`TURSO_URL`, `TURSO_AUTH_TOKEN`, `PORTUNI_PORT`), google mode needs:

| Variable | What it's for |
|----------|---------------|
| `PORTUNI_AUTH_MODE` | Set to `google` |
| `PORTUNI_JWT_SECRET` | Secret for signing session JWTs (min 32 chars) |
| `PORTUNI_GOOGLE_CLIENT_IDS` | Comma-separated accepted OAuth client IDs |
| `PORTUNI_DESKTOP_GOOGLE_CLIENT_ID` | Desktop OAuth client id served publicly at `GET /auth/desktop-config` so the app's onboarding wizard can configure itself from just the server URL |
| `PORTUNI_DESKTOP_GOOGLE_CLIENT_SECRET` | That client's secret — non-confidential for Google installed apps; served alongside the id |
| `PORTUNI_ALLOWED_DOMAINS` | Workspace domains users must belong to, e.g. `yourcompany.com` |
| `PORTUNI_GOOGLE_SA_KEY_JSON` | Service-account key JSON (single line) for group lookups |
| `PORTUNI_GOOGLE_IMPERSONATE` | Admin user the service account impersonates, e.g. `admin@yourcompany.com` |
| `PORTUNI_GROUPS_ADMIN` / `PORTUNI_GROUPS_MANAGE` / `PORTUNI_GROUPS_WRITE` | Google Group emails granting each Portuni scope |

For file content, the server also needs the Drive Service Account credentials of each configured remote, supplied as `PORTUNI_REMOTE_<NAME>__SERVICE_ACCOUNT_JSON` — teammates never see these.

The full variable inventory, including tunables not listed here, lives in [`docs/env-vars.md`](https://github.com/honzapav/portuni/blob/main/docs/env-vars.md) in the repo.

### What the groups grant

| Scope | Who | Capabilities |
|-------|-----|--------------|
| admin | `PORTUNI_GROUPS_ADMIN` members | Everything: deleting nodes, actors and other graph entities, user management, remotes, routing policy; sees every node regardless of visibility |
| manage | `PORTUNI_GROUPS_MANAGE` members | write + placing nodes in the network (move between organizations), node sharing (access lists, approving access requests), graph positions |
| write | `PORTUNI_GROUPS_WRITE` members | Everyday work: create and edit nodes, edges, actors, responsibilities, data sources and tools; log and resolve events; files (store, pull, move, rename, delete, snapshot) |
| read | any authenticated user from an allowed domain | Read only: context, nodes, files, events. Cannot create or edit anything |

Each variable takes a comma-separated list, so several groups can grant the same scope (e.g. `PORTUNI_GROUPS_WRITE=portuni-team@yourdomain,tempo-crew@yourdomain`). Highest matching group wins. On top of these global scopes, individual nodes can be restricted with `group` visibility — a node a user can't see simply answers "not found." A restricted node in **request** mode instead shows up as a locked chip; the user can ask for access from there, and managers approve or deny the request in the node's sharing section or in Settings → Access requests.

One operational note: removing someone from a group takes effect within about an hour (group-membership cache, session JWT lifetime, and MCP session TTL each add delay). For immediate revocation, also delete the user's device tokens.

### Serve it over HTTPS

Put the server behind a reverse proxy with TLS (e.g. `api.yourcompany.com`). Teammates' desktop apps and agents will authenticate every request with Google-backed tokens, but the transport should still be encrypted end to end.

## Join as a teammate

As a teammate you install the regular desktop app and point it at your organization's server. All you need from your admin is the **server URL**.

1. Install `Portuni.app` from [GitHub releases](https://github.com/honzapav/portuni/releases) as in [Setup](/getting-started/setup/).
2. On first launch the app asks how to start — choose **Join a team** and enter the server URL. The app fetches the organization's sign-in configuration from the server (`GET /auth/desktop-config`) and switches the workspace to central data mode.
3. Sign in with your Google account when prompted. The app stores a device token in the macOS Keychain; no database or Drive credentials ever touch your machine.

That's it. The graph you see — and everything your AI agents can do — is filtered through your permissions on the server.

Mirror folders work in a team workspace too: the local sidecar runs as a **sync agent** that keeps your mirror folders and file status current, brokering every read and write through the central server with your device token. Folders materialize per node — open a node and hit **Create mirror** (or run a sync) and the app creates the local mirror for you. The app walks you through this right after your first sign-in.

Advanced: the same settings can still be written by hand into the app's `config.json` (`~/Library/Application Support/ooo.workflow.portuni/config.json`, keys `server_url`, `google_client_id`, `google_client_secret`, `data_mode: "central"`) — useful when the server does not serve `/auth/desktop-config`.

## Other MCP clients

Teammates' agents normally connect through the desktop app (per-mirror configs point at the local front door). The server's rate limit (`PORTUNI_RATE_LIMIT_PER_MIN`, counted per token) also covers that front door, since every session on a device shares its device token. When the server answers a new session with `429`, the front door waits as long as `Retry-After` says (up to 20 s) and tries again. If the limit still holds after that, the agent gets `429 RATE_LIMITED`, not "server unreachable", and can reconnect once the wait is over. The same holds for the notification stream the server opens right after a new session (it carries confirmation dialogs): a session never opens without it. The device's own background sync round stops at the first `429` and waits at least as long as `Retry-After` says before the next one, instead of asking about every mirror separately. The app window does the same: after a `429` its background refreshes (the node detail, file state, the focus refresh) pause for the `Retry-After` the server sent, and they only ever cover what is on screen. A client without the desktop app — Claude Desktop, a remote agent — talks to `https://<server>/mcp` directly with a device token; see [Claude Desktop](/clients/claude-desktop/).

## See also

- [Setup](/getting-started/setup/) — the individual install this builds on
- [Workspaces (Team & Personal)](/concepts/workspaces/) — the underlying model; [Files: the two sync planes](/concepts/data-modes/) — how file bytes move
- [Desktop App](/clients/desktop-app/) — workspaces, sidecar ports, and tokens
