# Sessions and the runner

A session is the unit of agent work on a node: a `sessions` row that exists
before any process runs, a task layer underneath it (`session_runs`,
`session_events`), one runtime implementation that always executes on the
device, and a store seam that decides whether that runtime writes to the
local graph db or to the central server. A thread has **two halves**: the
**record** (that it exists, on which node, whose it is, its state, runner,
instance, runs and scope) and the **content** (the first message, every
transcript event, the inline handoff summary). The record goes to the
record store; the content always goes to this device's `content.db`, in
both workspaces. An agent runs only as a task
(`POST /sessions`, the SessionChat surface) or as a hand-opened CLI that
connects over MCP; there is no embedded terminal, PTY or sandbox profile.
Specs: `docs/superpowers/specs/2026-09-12-runner-and-session-design.md`,
`docs/superpowers/specs/2026-09-15-task-surface-design.md`,
`docs/superpowers/specs/2026-09-22-local-sessions-design.md` (the
record/content split).

## Session row and binding

- **The session exists before the runner.** `startTask`
  (`domain/runner/session-runtime.ts`) creates the row first and then starts
  a run whose MCP connection carries the row id in `X-Portuni-Spawn-Id`
  (`RunStart.mcp.headers`). The handshake of that connection binds to the
  existing row; it never creates a second one.
- **The run's MCP bearer is the front door's own token** (#507).
  `provisionRun` and `createProvisionRunCentral` both take it from
  `resolveRunnerMcpToken()` (`domain/write-scope.ts`), which returns
  `serverBearerToken()` from `infra/auth-config.ts` -- the
  `PORTUNI_AUTH_TOKEN` the front door verifies and the desktop gives every
  sidecar -- never `clientTokenEnvVar()`'s `PORTUNI_MCP_TOKEN[_<WS>]`,
  which is only the name per-mirror configs expand in a user's own shell
  and is never set in the sidecar. An env-mode server does not start
  without the token (#521), so a run never meets an empty one; the former
  `RunnerMcpTokenMissingError` and its 503 are gone as unreachable. The
  token is still read before any mirror work. The runtime provisions
  before it creates or changes anything: `startTask` and Navázat na
  handoff before the record, a draft's first message before the draft is
  promoted, Pokračovat v nové session before the old thread is closed --
  a refused run leaves no half-made thread.
  `test/runner-mcp-front-door.test.ts` connects a runner-style client with
  the provisioned URL and token to the real front door in both workspaces.
- `createMcpServer` returns `bindSession(cli?)`; the caller invokes it at its
  own post-handshake signal (`transport.ts` `onsessioninitialized`,
  `stdio-entry.ts` `server.server.oninitialized`). A hand-opened CLI has no
  pre-existing row, so `bindSession` creates one there.
- Binding is decided before `createMcpServer` runs
  (`mcp/session-persistence.ts` `lookupSpawnSessionForBind`):
  - a row under `X-Portuni-Spawn-Id` that is `running` and owned by the
    connecting identity is bound (`bindExistingSessionPersistence`
    rehydrates `session_scope` into the connection's `SessionScope`,
    `bindExistingSessionHandshake` fills `cli` and touches
    `last_active_at`);
  - a row that exists but is not running, or belongs to someone else,
    refuses the whole connection with the 503-with-reason shape and code
    `SESSION_BIND_REFUSED`;
  - no row keeps the create-with-preassigned-id path.
- A resumed connection's `bindSession` is a no-op (`resumeSessionPersistence`
  already attached the row).
- A row is only created once a connection completes a real `initialize`.
  Sync-agent mode opens its upstream connection to central only for such a
  request, so a probe at the local front door burns no row on the central server.
- `cli` comes from the handshake's `params.clientInfo.name`, normalized to
  `claude | codex | vibe` (`client-name.ts`), never from a header.
- `wireOngoingSync` persists the session's home node as `writable=1`:
  `guardWrite` allows it implicitly and `getSessionWriteCount` counts only
  persisted rows.
- `sessions.terminal_id` is a dead column: permanently null for every new
  row, kept until a migration drops it. Nothing reads or writes it.
- The task layer (migration 034): `sessions` carries
  `runner`/`host_id`/`waiting_since`/`instance_id`/`model`/`effort`, and
  each attempt to run the task is a `session_runs` row.
  `domain/runner/store.ts`'s `SessionStore` (`DbSessionStore`,
  `CentralSessionStore`) is the only writer of that record; it has no
  event methods and carries no `brief`.
- The canonical, append-only transcript is `session_events` in the
  device's `content.db`, written and read only through
  `domain/runner/store-content.ts`'s `SessionContentStore`, which also
  owns `session_content(brief, handoff_inline)`. Every event kind and
  payload is in `domain/runner/types.ts`'s `CanonicalEvent` union. The
  graph db has no `session_events` and `sessions` has no `brief` or
  `handoff_inline`: migration 040 (#462, the central migration) dropped
  them, and the record routes no longer take either field.
- **The central server never opens a `content.db`** (`getDeviceContentDb`
  refuses when `isCentralServer()`), and it holds no content at all. Its
  content store, `sessionContentStoreForProcess()`, is
  `CentralNoContentStore`: every read answers empty (so its
  `GET /sessions/:id/events` is an empty list with `transcript_host`), a
  clear is a no-op, a write is refused. There is no
  `POST /sessions/:id/events`. On a device (sidecar, sync agent, a
  standalone personal server) the same function answers the device's
  `content.db`.
- **The history that predates `content.db` is imported once**
  (`boot/content-import.ts`, step 2 of `content.db`'s version history).
  A personal workspace copies its graph db's rows at boot, before
  `ensureSchema` and before serving (`ensurePersonalWorkspaceSchema`,
  called by both `index.ts` and `desktop.ts`'s local branch); a boot
  whose copy did not complete holds migration 040 back, so nothing is
  dropped before it is in `content.db`. Each thread is copied in one
  transaction and skipped when an earlier attempt already copied it;
  events a thread got here before a retried import stay after the
  imported ones. The version is raised only when every thread went
  through, so a failure runs again on the next boot. Imported timestamps
  are normalised to `YYYY-MM-DD HH:MM:SS`. The sync agent's one-time
  download of its threads' legacy content from the central server
  (`/sessions/legacy-content`) ran on every device before migration 040
  and was removed with it.
- `GET /sessions/:id/events` answers from the `content.db` of the device
  serving it, in both routers. When that device has no rows for the thread
  and the record's `host_id` is another device, the answer carries
  `transcript_host` -- the host's label if this process can name it, the
  host id otherwise (`domain/runner/hosts.ts` `transcriptHostLabel`, #458)
  -- and the chat says "Transkript je na zařízení X" instead of showing an
  empty conversation. On the device that ran the thread the field is
  absent, empty transcript or not. There is no transcript backup: a
  transcript exists on exactly one device.

### States

`domain/sessions.ts` `ALLOWED_TRANSITIONS`:

| from | to |
|---|---|
| `draft` | `running` (deletion is the only other exit, `deleteDraftSession`) |
| `running` | `suspended`, `closed` |
| `suspended` | `running`, `closed` |
| `closed` | `running` (writing into it, #498), `archived` |

`closed` is reached only by the user's explicit Uzavřít (or `continue`, see
below). It means "done, off the active lists", not "never again" (#498):
`sendMessage` into a closed thread reopens it exactly the way it resumes a
suspended one (`resumeByWriting`: `--resume` on the last run's
conversation while it exists, else a summary built from this device's
transcript, or Předat's / Pokračovat's file when one exists), publishes
`state_changed {from: "closed", to: "running"}` and clears `closed_at`.
The transition is validated once, in `transitionSessionState`, which is
what both the local store and the central record route
(`PATCH /sessions/:id`, `CentralSessionStore.patchSession` in a team
workspace) go through. `archived` has no composer and no way back.
`archived` is reached only by the auto-archive sweep
(`sweepArchivedSessionsOnBoot` in `boot/session-sweep.ts`, run at boot of the
process that owns the graph db: closed for more than 30 days moves to
archived; nothing is deleted, the row, runs, audit, handoff and the
device's transcript stay). Everything else that ends a run
suspends. A suspend writes no handoff (#497): idle, a provider error or
limit, the process ending, a restart's boot sweep and a lost host only move
the record to `suspended` (and clear any `handoff_path`/`handoff_hash` an
earlier Předat left, which the transcript has outgrown since). A handoff
file exists only because someone asked for one: Předat and Pokračovat v
nové session.

Every Uzavřít goes through `SessionRuntime.closeSession` (the socket's
`close` frame from the chat header, `POST /sessions/:id/close` from the
Relace tab): it ends a live run and appends `state_changed {to: "closed"}`,
which is what fires the live channel's `session_state` broadcast; a
suspended session has no run and so no `run_ended`, so without this event
the Relace row, the Práce sidebar and Přehled would keep it as suspended
until an unrelated refetch. `POST /sessions/:id/state` is a bare column
transition with no runtime behind it and is not device-local; the web never
uses it to close.

A server-side suspend (`suspendSessionServerSide`: the boot sweep, a
hand-opened CLI's dropped connection; the device's lost-host sweep in
`run-sweep.ts` does the same itself) ends every run row of the session still open
(`ended_at`, `end_reason` `suspended`, or `host_lost` for a lost host),
appends `run_ended` for each and then `state_changed {to: "suspended"}`;
without that the log ended on a `run_started` and every client replaying
it showed a live run (working row, stop button, no composer) on a suspended
thread. A run the runtime already ended is left alone, so the runtime's
own suspend path appends nothing twice. The web never trusts the replayed
log against the server's state: `runIsLiveFor(liveRunId, state)` is live
only while the session is `running`.

**Předat** (#459) is `SessionRuntime.handoff`, `POST /sessions/:id/handoff`
(device-local, `write` tier, owner; the socket's `handoff` frame carries the
same answer `{ session, handoff_path }`): the owner hands the thread to
another machine through its handoff file. On a `running` thread it
interrupts the current turn, waits for the queue to drain and then ends the
run with `pendingEndReason` `handoff`, so the one suspend path every run end
takes writes, for this reason only, `wip/sessions/<id>-handoff.md` into the
node's mirror, registers the file, patches the record to `suspended` and
appends the `handoff` event (the chat's "Shrnutí uloženo" row) -- one
suspend implementation (`portuni:server-handoff reason=handoff`, the one
reason a person chose).
The file is in the language of the request that wrote it (#539): Předat,
Pokračovat v nové session and a message resuming a thread carry an
optional `locale` (#538), the runtime hands it to
`handoffs.summarize`/`suspendFallback` (`SuspendServerSideOptions.locale`;
for a running thread through `pendingEndLocale`, next to
`pendingEndReason`), and `buildRunSummaryContent` renders the headings and
labels with `getFixedT(locale, "server")` and the last activity with `Intl`
in UTC. No `locale` means English; nothing on the device reads the
language from process state, the account or the central server, and two
requests in different languages never share state (a fixed `t` per call).
The same goes for a draft's default name (`server:session.default_draft_name`):
`createDraftSession` takes the request's `locale`, and a sync agent sends
it with `POST /sessions/record` (`CentralClient.createDraftSessionRecord`)
so the central server names the record in it.
On an already `suspended` thread with its file, it is a no-op answering the
same path. On a `suspended` thread without a file (every suspend but
Předat leaves one), the same suspend code writes the file now
(`createSuspendServerSide`'s `writeFileIfSuspended`): the summary built
from the transcript here, or, only when there is no transcript here, the
inline summary in `content.db` (nothing refreshes it at suspend, so it can
be older than the transcript). Every refusal is a `SessionHandoffError` (REST 409 with
`code` and `params`, English message for logs, #531; `api/session-refusals.ts` is the one mapping the local
router, the agent router and the socket share, for `NoLiveRunError`'s
`NO_LIVE_RUN` too, and it reads the code off the error's type, never its
message text, #530) and comes before any side
effect -- nothing is interrupted, ended or suspended:
`HANDOFF_NOT_ALLOWED` (a `draft` or `closed` thread), `HANDOFF_NO_MIRROR`
(no mirror of the node on this device: nowhere to write the file),
`HANDOFF_RUN_ELSEWHERE` (running, with no live run here and the open run's
host another device: only that device can end it) and
`HANDOFF_TRANSCRIPT_ELSEWHERE` (suspended without a file and no content
here while the thread last ran on another device) and `HANDOFF_NO_CONTENT`
(suspended without a file and no content here although it ran here: the
first-boot download has not finished, and an empty summary would stand in
for the real one). `HANDOFF_RUN_ELSEWHERE` and `HANDOFF_TRANSCRIPT_ELSEWHERE`
name the device the way `transcript_host` does, in `params.host`. The web renders
the code from the `errors` catalog (`displayError`, `apps/web/src/lib/api-error.ts`) and does not offer Předat in the
chat where the transcript is on another device. The other machine picks
the work up from the file once it syncs.

**Navázat na handoff** (#460) is the other end of it:
`SessionRuntime.startFromHandoff`, `POST /sessions` with `handoff_path` (the
same device-local route a task or a draft goes through, `write` tier). The
path is node-relative and must be exactly what `handoffRelativePath` writes
(`wip/sessions/<id>-handoff.md`); the runtime reads it from the node's
mirror **on this device** (`readNodeHandoffFile`, the mirror registry in
`sync.db` plus the local bytes, so a sync agent answers it without reaching
central) before it creates anything. No mirror or no file yet is
`HANDOFF_FILE_NOT_HERE` (409, `params.path`) and no record is created; a path of any other shape is
`HANDOFF_PATH_INVALID` (the routers' schema rejects it as a 400 first). With
the file in hand it is `continueSession`'s shape minus the close: a new
record on this device (`runner`/`instance_id` resolved as for a draft,
`host_id` this device, `name` from the summary's own H1 via
`extractHandoffTitle`, `name_is_custom` left 0 so this thread's own first
summary may rename it), and a first run with no brief whose orientation
carries the file's content under "## Continuing from a handoff", the way a resume
from a summary does -- generalised to a file that belongs to another
session. No events are imported: the transcript starts on this device, and
the source thread's record, file and transcript are never touched, which is
what lets the file come from another machine. The Relace tab of the node
lists the node's handoff files (`apps/web/src/lib/handoff-files.ts`, built
from the node's file records; the title and the host come from the source
record when the user can see it, otherwise the file name is all there is)
and that is where the action lives.

A rename is `POST /sessions/:id/rename`, device-local, through
`SessionRuntime.renameSession`: it writes `name` (`name_is_custom`) and
publishes a `session_changed` frame, which is never persisted or replayed
and only makes `sessions-ws.ts` broadcast `session_state`; that frame
carries `name`, and the web overlays it (`applyLiveSessionState`) so the
Práce sidebar, the Relace tab and the chat header in every window show the
new name at once. The plain-rename branch of `PATCH /sessions/:id` remains
the central record half only.

## Access: a thread is its owner's

`auth/session-access.ts` `sessionAccess(identity, sessionId, action)` with
actions `read | message | stop | resume` (spec: local-sessions, "Access").
The table is one line: **every action is the owner's** (#457).

- A session the caller does not own is `SESSION_NOT_FOUND` (404) for every
  action -- node-anchored or not, `manage` and `admin` included. Seeing the
  anchor node says nothing about the threads on it; a teammate is never told
  the thread exists. No session route answers 403 on access grounds.
- The list routes follow the same rule and are filtered in SQL by
  `user_id = identity`: `GET /sessions?state=…`, `GET /nodes/:id/sessions`
  (of every state, drafts included -- the node's own read gate decides only
  whether the Relace tab exists), the `sessions` section of `GET /overview`
  and `activity.session_writes`. The running count and every sidebar list
  therefore count the owner's threads only.
- Because no non-owner can reach a stop, there is no "stopped by someone
  else" path: the `state_changed` event carrying `by` and
  `SessionRuntime.recordStoppedBy` are gone.
- The web carries no access echo. `sessionRowAccess` and the `canManage`/
  `meId` props that fed it are removed from `lib/session-views.ts`,
  `SessionChat`, `DetailPane.sessions` and `OverviewView`: every listed
  thread is the caller's own, so the state alone decides which action shows.
- Coarse route scopes (`auth/min-scopes.ts`): `GET` routes are `read`,
  every mutating `/sessions*` route and `POST /sessions` are `write`.
- In a team workspace these checks run on the central server, on every store round
  trip: the device never re-implements them. A central 404 surfaces as
  `SESSION_NOT_FOUND`, on every verb of the sync agent's router: a
  `CentralHttpError` 404 is relayed with its code, and a record lookup
  that `CentralSessionStore` turns into `null` makes the runtime throw
  `SessionNotFoundError` (`domain/runner/session-errors.ts`), which
  `respondError` and `api/session-refusals.ts` answer as 404. The routes
  that read only this device's memory (`signals`, an answer) look the
  record up when no live run or pending question exists here;
  `test/agent-router-sessions.test.ts` holds every verb to it.

## The runtime and its store seam

The code that runs a task (spawns the adapter, provisions mirror and
orientation, translates events, ends and suspends) is one implementation,
`session-runtime.ts`, and it always runs on the device. Only
`CreateSessionRuntimeDeps` changes between modes:

| dep | personal workspace | team workspace |
|---|---|---|
| `store` (the record) | `DbSessionStore` on this server's db (`boot/session-runtime.ts` `getSessionRuntime()`) | `CentralSessionStore` (`domain/runner/store-central.ts`), built by `createAgentSessionRuntime` for `createAgentRouter(client, { sessionRuntime })` |
| `content` (the transcript, the brief, the inline summary) | `SessionContentStore` over this device's `content.db` (`deviceSessionContentStore()`) | the same object, over the same file -- content never differs between workspaces and never reaches the central server |
| provisioning | `provision.ts`: `createMirrorForNode`, `orientationForNode` (direct db read) | `provision-central.ts`: `createMirrorForNodeCentral`, `CentralClient.orientation` (`GET /nodes/:id/orientation`) |
| `suspendFallback` | `suspendSessionServerSide(db, content, id, reason)` -- `createSuspendServerSide(localSuspendDeps(db, content))` | the same `createSuspendServerSide`, built in `boot/session-runtime.ts` with four seams: `record` = `CentralSessionStore`, `scope` = `CentralClient.sessionScopeRecord`, `suspendRecord` = a record `PATCH` over REST, `trackHandoff` = `registerLocalFileCentral`. Everything else -- the summary, the file in the device mirror, the name enrichment, the no-mirror case -- is the same code (#458). Only Předat writes a summary (#497); every other reason patches `state` alone. `createSessionHandoffs` builds the suspend together with `summarize` and `writeFile` from the same four seams, and the runtime takes the pair as its `handoffs` dep for Pokračovat v nové session and a resume without a conversation |
| `resolveNodeOrgId` | `belongs_to` graph query (a failed lookup is distinguishable from "no organization") | `CentralClient.nodeOrganizationId` (`GET /nodes/:id`, the outgoing `belongs_to` peer that is an organization) |
| `session_scope` reads (`getSessionScope` in `startRun`/`sessionSignals`) | real | degrade to an empty scope, never throw |

- `CentralSessionStore` turns every `SessionStore` call into a REST round
  trip to the central server's record half (`api/sessions.ts`: `POST /sessions/record`,
  `GET`/`PATCH /sessions/:id`, `POST /sessions/:id/runs`,
  `PATCH /sessions/:id/runs/:run_id`, `GET /sessions/:id/runs`), which are
  thin wrappers over `DbSessionStore` on the central server's own db. It
  keeps an in-process `runId -> sessionId` map (filled by
  `createRun`/`listRuns`) because `patchRun(runId, patch)` carries no
  session id. **There is no event method on it and none on
  `CentralClient`**: the transcript never crosses to the central server.
  Since the central migration (#462) there is no `POST /sessions/:id/events`,
  and `POST /sessions/record` and `PATCH /sessions/:id` take no `brief` or
  `handoff_inline`.
- Where each write goes: `promoteDraftAndStart` puts the first message in
  `session_content.brief` and the `user_message` event in the device's
  `session_events`, then patches the record (`state`, `name`, `runner`,
  `instance_id`); Předat and Pokračovat v nové session write the summary
  to the handoff file in the node and `handoff_path`/`handoff_hash` to the
  record, and any other suspend patches the state alone (#497);
  `getResumeInfo` and the live channel's replay read the content store.
- `PATCH /sessions/:id` has two shapes: `{name}` alone is a rename and
  returns `SessionSummary`; any other field (`state`, `waiting_since`,
  `handoff_path`, `handoff_hash`, promotion fields) returns the raw
  `SessionRow`, because the runtime reads columns the summary lacks.
- A resolver error in `resolveNodeOrgId` degrades to "no organization" and
  never fails a promotion; it logs one warning naming the node, only when
  the fallback is visible (two or more instances for that runner and some
  org default configured).
- Předat in a team workspace writes the same summary the personal one does
  because it is the same function (#427, #458); an automatic suspend reads
  no scope and registers nothing on the central server (#497). `session_scope` and the node's name are graph-db reads,
  so they come from `GET /sessions/:id/scope`
  (`CentralClient.sessionScopeRecord`, a record-half route like the rest);
  a scope read that fails logs and degrades to empty sections rather than
  leaving the thread `running` with no handoff. The file is then registered
  through `registerLocalFileCentral` -- record-only, exactly what the
  watcher does for a new file in a mirror -- so it appears under Files at
  once; a failed registration logs and is left to the next sync run's
  untracked-file discovery, same best-effort posture as
  `writeHandoffAndSuspend`.

### Which routes run where (team workspace)

`is_device_local_path` (`apps/desktop/src/lib.rs`) sends to the device's sync
agent (`api/agent-router.ts`): bare `POST /sessions`, and per-session
`messages`, `interrupt`, `continue`, `close`, `handoff`, `events`,
`signals`, `resume-info`, `questions/:request_id`. The record half stays on the
central server: bare `GET`/`PATCH /sessions/:id`, `/state`, `/scope`,
`/runs...`, `/sessions/record`, plus `GET /nodes/:id/sessions` and
`/overview`.
`resume-info` is device-local (#456) because both of its inputs are the
device's: the inline handoff summary in `content.db` and the handoff file
in this device's mirror, which it hashes to report `handoff_changed`.
Both routers build the answer from the one
`sessionResumeInfoPayload` in `api/sessions.ts`. `POST /sessions/resume-info`
(`{ids}`, up to 200) is the same answer for every id in one request -- the
Relace tab's one call per mount -- device-local too; the sync agent reads
the records from the central server in one `GET /sessions?ids=`
(`listSessionRecordsByIds`), and unknown or foreign ids are left out
rather than failing the batch.
`signals` is device-local because it reads in-memory live-run state
(`liveRuns`, `runStartScopeSize`) that exists only in the process running
the task. A new per-session verb must be added to `router.ts`,
`agent-router.ts`, `is_device_local_path`, `min-scopes.ts` and, when it is a
live action, `sessions-ws.ts` in the same change.

## Runs, events, pid files and the boot sweep

- The host of a run is the machine that started it. `domain/runner/hosts.ts`
  is the whole registry there is. The id is the remote-hosts spec's Host
  id: a ULID minted at the device's first boot and stored in its data dir
  as `device.json` (`resolveRunnerDataDir()`, next to `content.db`; per
  workspace on the desktop), read once at boot by `loadDeviceIdentity()`
  on every device -- the desktop sidecar in both workspaces and the
  standalone server as a personal workspace, never the central server
  (#578). `localHostId()` is `PORTUNI_HOST_ID`, else that stored id, else
  (a process that loaded none) the machine name slugified
  (`Honzas-MacBook-Pro.local` -> `honzas-macbook-pro`); the hostname is
  only the label: `localHostLabel()` is `PORTUNI_HOST_LABEL` or the machine
  name with its case intact, read live, and `resolveHostLabel(id)` answers
  only for the host this process is -- nothing here can name another
  machine until the `hosts` table of the remote-hosts spec exists, so a
  teammate's device shows as its id. The runtime stamps `localHostId()` on
  every session and run it creates, so in a team workspace the sync
  agent's id is what reaches the central server's record
  (`POST /sessions/:id/runs` already carried `host_id`).
- Renaming a machine therefore changes nothing a thread is keyed on. The
  records a device made before the id was stored carry its hostname slug:
  `device.json` keeps the ids the device ran under in `previous_host_ids`
  (the first one is the slug at the moment the file was created), and the
  boot claims them (`boot/host-identity.ts`, `claimHostRecords` in
  `domain/sessions.ts`): a personal workspace rewrites `sessions.host_id`
  and `session_runs.host_id` in its own graph db before serving, a sync
  agent calls `POST /hosts/claim { host_id, previous_host_ids }` (`write`)
  through `CentralClient.claimHost`, and the central server rewrites only
  the caller's (`user_id`) records. The claim is idempotent and
  best-effort; a failure is logged and the next boot retries. A device
  running with `PORTUNI_HOST_ID` writes no file and claims nothing. An
  unreadable `device.json` is left alone (a new id would orphan every
  record of the old one) and the process runs under the slug.
- `toSummary` (`api/sessions.ts`) reports the latest run that names a host
  (`getLatestRunHostId`), falling back to the session row's own -- a thread
  that started on one machine and last ran on another shows where it last
  ran. `SessionSummary.host_id` and `host_label` are what the Relace row and
  the chat header render; neither fetches `GET /sessions/:id/runs` per row.
  In a team workspace the summary is built on the central server, which
  loaded no device identity, so `host_label` is null there and `host_id`
  is the device's ULID. The web therefore also asks the device itself:
  `GET /hosts/local` (`read`, device-local, `api/runners.ts`) answers
  `{ host_id, host_label }` of the process, and `hostDisplayName`
  (`apps/web/src/lib/session-views.ts`) uses that label when the record's
  `host_id` is this device's. A teammate's device still shows as its id.
- `startRun` writes `<dataDir>/runs/<runId>.pid` (`domain/runner/pid-file.ts`:
  `pid`, `started_at`, `session_id`) right after `adapter.start()` and
  removes it in the `run_ended` branch of `handleAdapterEvent`.
  `resolveRunnerDataDir()` (`domain/runner/data-dir.ts`) is
  `PORTUNI_DATA_DIR` or `cwd()`, the same directory as `runners.json`.
- `boot/run-sweep.ts` walks every pid file at boot, before
  `sweepStaleRunningSessionsOnBoot`, chained with `.then` because its own
  suspend resolves a session the other sweep's `running`-row query would
  race:
  - a run already `ended_at`, or an unreadable file, or a file without
    `session_id`: delete the stale file;
  - a pid that is alive and still our child (`readProcessIdentity`/
    `isOurChild`: `ps -o lstart= -o command=` shows `claude` and a start
    time no later than the file's): SIGTERM the process group, wait 5 s,
    SIGKILL;
  - in every case `patchRun(end_reason: "host_lost")`, append
    `run_ended {reason: "host_lost"}` and patch the record `suspended` with
    **no handoff** (#458): the process that could have summarised the run is
    the one that died, and the central server has no content to summarise.
    The thread resumes from its transcript, which is on this device.
- A pid file is only ever found by the next boot of the same process on the
  same machine. Both kinds of workspace run the sweep: `index.ts` in a
  personal workspace (the central server runs no runner, so it has no pid
  file to sweep) and `desktop.ts`'s local branch call `sweepOrphanedRunsOnBoot` (`localRunSweepBackend`,
  resolves the run by id in `session_runs`); `desktop.ts`'s `agentMain`
  calls `sweepOrphanedRunsOnBootCentral(new CentralSessionStore(client))`
  (`centralRunSweepBackend`, resolves via `store.listRuns(session_id)`).
  The outcome is the same code in both backends -- `RunSweepBackend` is
  `{store, content, resolveRun}`, nothing mode-specific about the suspend.
  Both carry the device's `SessionContentStore`: the `run_ended` event the
  sweep appends is content and goes to `content.db`.
- Server-side suspend (`domain/session-handoff.ts`
  `suspendSessionServerSide(db, content, sessionId, reason)`,
  `ServerHandoffReason` = `disconnect | idle | terminal_exit | boot_sweep |
  suspend_timeout | host_lost | run_ended | continue | handoff`) writes a
  summary only for `handoff` (#497): into the session's home mirror when
  this device has one, else into the content store's `handoff_inline`;
  the record keeps `handoff_path`/`handoff_hash` only, and `getResumeInfo`
  reads whichever of the two is populated. Every other reason writes
  neither and nulls both columns. The summary itself is built from the
  device's transcript (`buildRunSummaryContent`), so it is the same text in
  both workspaces. The content carries a marker with its reason;
  `parseServerHandoffReason` reads it back so `GET /sessions/:id/resume-info`
  reports `generated_by: "server"` and the reason for a handoff that has one.
- A hand-opened CLI's row is suspended, never closed, by a dropped
  connection or the transport's idle GC (`mcp/transport.ts` decides
  `disconnect` vs `idle` in the same `onclose`) and by
  `boot/session-sweep.ts` finding a `running` row from a dead process.
  On a device both delegate to `suspendSessionServerSide`;
  `closeSessionIfRunning` still carries its pre-#329 name.
  **An MCP connection closing never ends a thread a device drives** (#487),
  in either workspace: `closeSessionIfRunning` checks
  `isDeviceDrivenSession` (a `runner` set, or a run still open) before it
  suspends anything, on the device exactly as on the central server (#458),
  and what is left for it is a hand-opened CLI or a connector session whose
  only life was that connection. An agent that spent half an hour on files
  without calling a Portuni tool, or whose connection dropped, keeps its
  thread, its run and its transcript -- and because the row stays
  `running`, its client's next connection binds to it again through
  `lookupSpawnSessionForBind` instead of being refused with
  `SESSION_BIND_REFUSED`. Only the runtime ends such a thread: idle with no
  turn in flight, a provider error or limit, or the device's own boot
  sweep. The sync agent's front door (`mcp/agent-transport.ts`) has no
  suspend path at all -- its `onclose` closes the upstream client, and the
  suspend that could follow is the central branch's, which skips the same
  threads. `portuni_session_suspend` is the only channel such a CLI has to
  write its own handoff.

## The Claude adapter

`domain/runner/adapters/claude.ts` over `@anthropic-ai/claude-agent-sdk`,
pinned exact in `package.json` (no caret; bump deliberately, never via
`npm update`). Tested against an injected fake `query`/`exec`
(`test/runner-claude-adapter.test.ts`); a real logged-in run is macOS-only
human verification.

- **Streaming-input always.** `query()`'s `prompt` is a push queue
  (`createPushQueue`), even for a brief-only run: it is the only mode with
  `interrupt()`, queued messages and `answer()`.
- **Permissions** delegate to `permissions.ts` `decidePermission`, which
  needs `RunStart.portuniRoot`/`.mirrors` (threaded from the provisioned
  mirror by `startRun`). An "ask" decision emits a `question` event and
  leaves the `canUseTool` promise open until `RunHandle.answer()`: an
  approval allows on `true` only (`false` or text denies); an input
  question (AskUserQuestion) allows with
  `updatedInput: {...originalInput, answers}`, `answers` keyed by question
  text -- the field the tool reads (`sdk-tools.d.ts`); `false` denies as
  the user's refusal and a bare `true`, which carries no answer, denies
  with "The user did not answer the question." -- never an allow with nothing
  answered. The decision is a string (it
  answers every dotaz) or a map `{ [question text]: answer }`
  (`askUserQuestionAnswers`); the `question` event carries every dotaz
  with its own options in `questions`, and the flat `options` only for a
  single one. The chat renders each dotaz's options as buttons above the
  free-text field: one single-choice dotaz answers on the click, several
  (or a multi-select, labels joined `, `) finish when all are picked or on
  Odeslat, the typed text filling the dotazy left without a pick; a single
  multi-select dotaz sends its picks with the typed text after them. An empty
  field or an IME Enter sends nothing, and a second submit of the same
  question is dropped in the web (`createAnswerGate`). A question still
  open when the run ends is denied; one raised after the end is denied
  outright. When the SDK aborts `canUseTool`'s `signal` (Stop or Esc
  cancels the turn, #493) the open question is denied, the question line
  is freed and the question is emitted again with a `system` decision,
  the same "closed without the user" path as an abandoned dialog, so the
  runtime clears `waiting_since` and the next turn's question shows at
  once; an ask cancelled while it waits in line is never shown and is
  denied at once, not when the question in front of it is answered. The
  abort listener is removed once the ask settles. That the SDK aborts
  `canUseTool`'s `signal` on `interrupt()` is its type contract; no live
  probe has confirmed it yet (the elicitation probe shows it does not
  abort a dialog's `signal`).
- **MCP elicitation** (`onElicitation`): a dialog whose form is exactly one
  boolean field (Portuni's scope and write confirmations) emits an
  `approval` question and waits on `RunHandle.answer()`: `true` accepts
  with that field `true`, anything else declines. A form with more fields
  or any non-boolean field is declined without a question: the chat shows
  only the dialog's message, so a second field would be granted unseen. A
  `url` dialog (a browser sign-in) is declined too and emits an `error`
  event naming the server, so the transcript says why the agent was
  refused (#509). An open dialog is cancelled when the run ends; when the
  SDK abandons it (its timeout) or Stop interrupts the turn, the adapter
  answers `cancel` and emits the question again with a `system` decision,
  which the runtime reads as "closed without the user" and clears
  `waiting_since`; a dialog stopped while it waits in line is never shown
  and answers `cancel` at once.
  `interrupt()` cancels the dialogs itself: the SDK does not abort an
  elicitation's `signal` on an interrupt (`scripts/probe-sdk-elicitation.mjs`,
  a live probe that needs no login, shows the round trip and this). The
  CLI declares the `elicitation` capability only because `onElicitation`
  is set; a request it receives before it has installed its handler, just
  after the handshake, is answered `cancel` unseen. In a team workspace
  the dialog comes from the central server through the sync agent's MCP
  front door (`agent-transport.ts` relays it), the adapter is the same.
- **One question at a time** (`askInTurn`): the runtime keeps a single
  pending question per session, so a permission ask or a dialog raised
  while another question is open waits in line and is emitted once that
  one is answered; the first ask in an empty line is emitted
  synchronously. The web sends `true`/`false` for the default Ano/Ne
  buttons (`approvalChoices`), never the label.
- **Inherited claude.ai Portuni connectors** are switched off with
  `toggleMcpServer` after init: `mcpServerStatus()` entries with scope
  `claudeai` whose upstream URL origin is `PORTUNI_CENTRAL_URL` or
  `PORTUNI_PUBLIC_URL`, matched by URL, never by the user's connector name.
  Until the toggle lands, `canUseTool` denies their tools by prefix
  (`mcpToolPrefix`). The run has its own `portuni` server, and a
  connector Portuni sends its dialogs to claude.ai.
- A write tool's `file_change` (`op: "create" | "edit"`) is decided from an
  `fs.stat` taken at `tool_call started` time and carried on the
  pending-tool-call snapshot; the tool result never carries the arguments.
- `RunHandle.pid()`: the adapter overrides `spawnClaudeCodeProcess` to
  capture `child.pid`; the child is spawned `detached` so
  `signalProcessGroup` reaches its helpers. The fake adapter's `pid()` is
  `null`.
- **`interrupt()` cancels the current turn only** (`Query.interrupt()`).
  Process, queue and run stay alive; the natural completion path reports
  `"completed"`. The SDK closes the stopped turn with an
  `error_during_execution` result: after `interrupt()` the next such result
  is `turn_ended`, not a provider failure, and the SDK's later throw on the
  end of the prompt stream ("returned an error result") is a graceful close.
  `FakeRunnerAdapter.interrupt()` is a no-op.
- **`close()`** ends the prompt stream and bounds a child that ignores it
  (`shutdownProcess`): `closeGraceMs` 2 s, `SIGTERM`, `closeTermMs` 5 s,
  `SIGKILL`, each step skipped once the run ends or the pid is dead.
  `close()`/`interrupt()` race `endedPromise` against
  `waitForPidDeadOrTimeout` (500 ms poll, 10 s bound, test-overridable)
  and abort the losing branch's `AbortController`; a null pid waits out the
  full timeout.
- **A `result` message can be a provider failure and it ends the run.** A
  spend/rate limit arrives as `subtype: "success"` with `is_error: true`
  and the text in `result`; `error_*` subtypes carry `errors: string[]`.
  Neither ends the CLI in streaming-input mode, so the adapter does:
  `providerResultFailure` classifies it (`reason: "limit"` when the
  subtype, `terminal_reason` or a `/limit/i` match says so, else
  `"error"`), the run emits one `error` event (`class: "provider"`), ends
  the queue, and `run_ended` carries that reason exactly once
  (`emitRunEnded`, idempotent). `endAfterProviderFailure` reuses
  `shutdownProcess` as the bound. The runtime then suspends the thread as
  for any other non-close end.
- One compaction is one `compaction` event (#501): `system/compact_boundary`
  emits it with `compact_metadata.trigger` (`manual` for `/compact`,
  `auto`), the `hooks.PreCompact` hook only records its trigger as the
  fallback. The boundary is followed by a `context_usage` carrying
  `compact_metadata.post_tokens`, and that value replaces the prompt kept
  for the turn's end, so the result closing the turn never reports the size
  from before compaction; a boundary without `post_tokens` drops the kept
  prompt and the next assistant message sets the ring.
- `translateStreamEvent` streams both channels: `text_delta` and
  `thinking_delta` become `DeltaFrame`s with `channel: "text"` /
  `"reasoning"` (`domain/runner/types.ts`). The persisted record stays the
  batched `assistant_message` / `reasoning` event; deltas are the live
  preview and are never persisted. Delta frames carry the real `run_id`.
  The first `thinking_delta` of a block stamps `reasoningStartedAt`; the
  batched `reasoning` event carries `duration_ms` from that stamp to
  itself and clears it. Every `result` and every `interrupt()` clears it
  too, so a thinking block a Stop cut off never dates the next turn's
  reasoning: each turn's duration counts that turn's thinking only (#502).
  A thinking block without a streamed delta has no `duration_ms`.
- `detect()` runs `claude --version` and `claude auth status`, 5 s timeout
  each, always with an explicit `cwd` (the home directory), never the
  process's own (#644): `auth status` exits 1 when its working directory
  no longer exists, which an updater install causes by deleting the
  running app bundle the sidecar started in. The desktop sidecar also
  `chdir`s to its data dir once the libsql binding is loaded
  (`desktop.ts`); the host starts it in `Resources/sidecar-deps` only so
  Bun finds that binding.
- **`turn_ended` on every successful result.** The CLI stays alive between
  turns, so this is the only signal that the agent stopped working; the
  web's working row, stop button and Escape key on a turn in flight
  (`turnInFlight`). A failed result ends the run instead and emits none.
- **A turn is not a message (#490).** The SDK's contract (`sdk.d.ts`,
  `@anthropic-ai/claude-agent-sdk` 0.3.270): the CLI "emits exactly one
  result message per turn", `user_message_uuids` echoes "client uuids of
  every user message whose prompt this turn consumed" -- a batch the host
  merged, plus any queued message folded into the running turn between
  tool rounds -- and `queued_turn_count` counts the sends still waiting,
  with "queued sends may coalesce into fewer turns". So the adapter tags
  every pushed message with a uuid, keeps the unanswered ones in
  `state.pendingSends`, and `consumeSendUuids` takes off what each result
  answered: the uuid echo first (exact), then the queue count as the
  resync for what it did not report (an interrupt that dropped the
  backlog, a producer too old to echo), then one message as the
  one-result-per-turn default. What it took is `turn_ended`'s
  `consumed_messages`.
- **`context_usage` after every assistant message and every result.**
  `contextUsageFrom` reads the message's `usage`: `used_tokens` =
  `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`
  (what the model's context holds), plus `input_tokens`, `cached_tokens`,
  `output_tokens` and the `model` the message named. `max_tokens` is
  `modelUsage[model].contextWindow` from the latest `result`, null until
  one arrived. The event is persisted like every other; the runtime's
  `handleAdapterEvent` also writes the latest pair onto
  `sessions.context_used_tokens` / `context_max_tokens` (migration 039;
  `PatchSessionInput`, central `PatchSessionBody`), so a list row and the
  chat header render the ring without reading the log. `run_ended.usage`
  stays as it was.
- **A subagent's frames are not the thread's (#499).** An assistant,
  user or stream_event message with `parent_tool_use_id` set was produced
  inside a subagent the main agent started (Agent/Task tool);
  `subagentParent` names that Task call. Only the subagent's tool calls
  translate: each `tool_call` (started, then completed/failed) carries
  `parent_tool_use_id`, the main agent's Task `tool_use_id`, and the chat
  nests it under that call. Nothing else of it becomes an
  `assistant_message`, `reasoning`, `file_change`, `context_usage` or a
  delta, and it never sets `state.model`, so the ring and the window
  lookup in `modelUsage` follow the main agent only. The main agent's own
  Task `tool_use` and its `tool_result` are top-level frames and translate
  as any tool. Portuni shows what the subagent does; it does not steer or
  watch it.
- **An API error is reported once, by its `result` (#500).** An API
  failure (model unavailable, overloaded after retries, prompt too long,
  a limit) arrives as a synthetic assistant message -- `error` set,
  `model: "<synthetic>"`, zero usage -- followed by a `result` with the
  same text. `isSyntheticErrorMessage` drops the first before
  translation: no `assistant_message`, no `context_usage`, and
  `state.model` keeps the real model. The `result` alone reports the
  failure (the #411 path, one `error` event), and the ring's turn-end
  reading still comes from the last real message's prompt, so
  `sessions.context_used_tokens` keeps its last real value instead of 0.
- **`models()` never starts a process.** A module-wide `modelsCache`
  starts `null` and is filled from the first live run's
  `Query.supportedModels()` (called inside the promise chain so a missing
  method rejects into the existing `.catch`); a failure leaves it `null`
  and the next run retries. `models({ instanceEnv })` answers that
  account's own list (below) once there is one, so a second account's
  picker offers what its own default model supports. Until then `models()` answers
  `CLAUDE_ALIAS_MODELS` (`sonnet`, `opus`, `haiku`, each
  `supportsEffort: false`, `description: ""` with a `description_code`
  the web renders from `chat:model.description.*`; a list the provider
  answered carries the provider's own `description` and no code).
  `GET /runners/:runner/models?instance=` calls it with the instance's env.
  `FakeRunnerAdapter.models()` returns its constructor's `models` option.
- **`capabilities()` reads commands without a model turn.** `GET
  /runners/:runner/capabilities?instance=` (device-local, `read`; in
  `router.ts`, `agent-router.ts`, `device-local-routes.json` and
  `min-scopes.ts`) answers `{ commands, account, limits, probed_at }` for
  the composer's / menu (`RunnerCapabilitiesInfo`, `shared/api-types.ts`).
  A runner without the method answers an empty list with `probed_at:
  null`. The Claude adapter's probe is one `query()` with the instance's
  env plus `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `settingSources: ["user"]`
  (the user's own commands and skills), `settings: { disableAllHooks:
  true }`, `mcpServers: {}`, `strictMcpConfig`, `allowedTools: []` and
  `persistSession: false`. It asks `initializationResult()` (commands with
  description and argument hint, account), then sends the local `/clear`:
  the CLI runs it with no model call (CLI 2.1.281: `num_turns: 0`,
  `duration_api_ms: 0`), and that turn's `system/init` frame is the only
  place that says which commands are skills (`skills`) and which are bound
  to the terminal (`terminal_slash_commands`, left out of the menu;
  without the frame or the field the known set in
  `claude-capabilities.ts` stands in). A command's `aliases` ride along.
  Plan limits come from `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`
  behind its own `try`, so a failure leaves `limits: null` and the
  commands stand. Answers are kept per account (`CLAUDE_CONFIG_DIR`) for
  10 minutes; a stale one is served at once while a new probe runs, a
  failed probe answers an empty list and is retried on the next read.
  Commands of a mirror's own `.claude/commands` are not in the list (the
  probe runs in `$HOME`).
- **`contextUsage()` reads the live run's context without a model turn.**
  `GET /sessions/:id/context` (device-local, `read`; in `router.ts`,
  `agent-router.ts`, `device-local-routes.json` and `min-scopes.ts`)
  answers `SessionContextInfo` (`shared/api-types.ts`) for the context
  ring's panel through `SessionRuntime.sessionContext`: the live run's
  `RunHandle.contextUsage()` (Claude: `Query.getContextUsage({ detail:
  "summary" })`, a control request beside the turn that answers from the
  last response's usage and local estimates; `full` would spend a
  token-count API call per category), the record's last
  `context_used_tokens` / `context_max_tokens`, and the plan limits from the
  thread's instance's `capabilities()` (cached as above). The two reads run
  side by side and fail apart: `breakdown_status` is `live`, `no_run`,
  `unsupported` (a handle without the method), `failed` (the run did not
  answer within the probe timeout) or `elsewhere`; `limits_status` is
  `ok`, `none` (no plan limits apply to the login, or the runner has no
  probe), `failed` or `elsewhere`. A thread with no live run here whose
  record names another host is `elsewhere` for both, with `host` its
  label: neither its run nor its login is on this device. The read appends
  no event, touches no idle clock and writes nothing to the record.
  Categories keep the CLI's own names and its `kind` (`used`, `free`,
  `buffer`, `deferred`); empty rows are left out
  (`claude-capabilities.ts` `contextBreakdown`). `FakeRunnerAdapter` takes
  `contextUsage` and `capabilities` options (an `Error` is thrown).
- **The thread's MCP server panel reads and acts on the device.**
  `GET /sessions/:id/mcp` (`read`) and `POST /sessions/:id/mcp` (`write`,
  owner-only at the `message` tier) are device-local in both workspaces,
  in `router.ts`, `agent-router.ts`, `device-local-routes.json` and
  `min-scopes.ts`: the live run, the runner profile and its sign-ins are
  the device's, and central is asked only for the record (owner and host).
  `SessionRuntime.sessionMcp` answers `SessionMcpInfo`
  (`shared/api-types.ts`): with a live run, `RunHandle.mcpServers()`
  (Claude: `Query.mcpServerStatus()`; the run's state wins over the
  profile's, which has disagreed about `needs-auth` before); without one,
  `RunnerAdapter.listMcpServers()` (Claude: `claude mcp list` with the
  instance's env, which connects to every server, so the web reads it when
  the panel opens and on "Check again", never on a timer); a thread whose
  last run is on another host is `elsewhere` and every act on it is
  refused with `MCP_RUN_ELSEWHERE`. Each row has its origin (`portuni`,
  `profile`, `plugin`), status and `managed`: Portuni's own `portuni`
  server and the inherited claude.ai connectors to this Portuni the
  adapter switches off at init can be neither reconnected, toggled nor
  signed in to (`MCP_SERVER_MANAGED`, and the Claude handle refuses them
  itself). `reconnect`, `enable` and `disable` need a live run
  (`NO_LIVE_RUN`) and apply to that run only (`Query.reconnectMcpServer`,
  `Query.toggleMcpServer`). The CLI's toggle is not run-only by itself: it
  writes the switch into the profile's `.claude.json` (`CLAUDE_CONFIG_DIR`,
  or `~/.claude.json`) under `projects[<key>].disabledMcpServers`, where
  the key is the CLI's choice of folder (the real path, or the git root,
  a worktree's main repo), so later runs there and a terminal `claude`
  would start with the server off. `claude-mcp-profile.ts`'s ledger takes
  it back: before a switch the Claude handle takes a hold, which
  snapshots in which folder entries each candidate file (`.config.json`,
  which the CLI prefers while it exists, and `.claude.json`; a relative
  `CLAUDE_CONFIG_DIR` resolved against the run's cwd, as the CLI does) has
  the server off. After the switch, `settle` looks at once and then for up
  to 5 s and writes the snapshot back as soon as the CLI's write lands; the
  running process keeps its switch in memory, and the CLI merges later
  writes into a fresh read, so other runs starting meanwhile see the
  profile as it was. A snapshot is per file and server and shared by every
  run of the process; the file is identified by the path the CLI writes
  to (the real folder, one link of the file itself followed), whether or
  not it exists yet, so a file the CLI creates after the hold is the held
  one. When the last run holding it ends the snapshot is written back
  again (the backstop for a late write). Every write back touches only
  that server's name in every folder entry, goes to the file a
  symlink points at, under the CLI's own lock (`<file>.lock`, a directory;
  stale after 10 s), beside the file and renamed over it. A snapshot taken
  while the file's folder did not exist is dropped when the folder is still
  missing at the end (the CLI writes nothing there); one taken from a folder
  that is away only now waits for it. All ledger
  operations run in one queue. The ledger is kept in
  `claude-mcp-toggles.json` in the runner data dir, so a process that
  quits or dies with runs live leaves it, and the adapter writes it back
  when it is created. A profile file that cannot be read or parsed refuses
  the switch (`MCP_ACTION_FAILED`). Not covered: a terminal change of the
  same server made while a thread holds it is undone with it, and two
  Portuni processes on one profile keep a ledger each.
  The SDK applies an enable or a reconnect and then rejects when the
  server does not come up connected ("Server status: needs-auth",
  "ECONNREFUSED: …"), so a rejection is judged by the
  server's state after it (`mcp-actions.ts` `mcpActionApplied`): an enable
  that left the server on, a disable that left it off, a reconnect that
  moved its state answer the fresh list. Only a refusal that changed
  nothing, or no answer in time with nothing changed, is
  `MCP_ACTION_FAILED`, never a 500. A Portuni connector is
  recognised by its URL as well as by the init-time switch-off, so it stays
  managed when that switch-off did not land. `claude mcp list` runs in
  the home directory like `detect()`, never in the thread's folder: there
  the CLI would also start the folder's `.mcp.json` servers the user
  approved, which are the folder's content and which the runs (setting
  sources `user`) do not load. The servers the profile configures for the
  thread's folder alone (`projects[<folder>].mcpServers`, the folder being
  its mirror on this device, by path or real path) are added from the
  profile file without starting them, as `unknown` or `disabled`
  (`claude-mcp.ts` `folderMcpServers`). `claude mcp login` runs in the
  thread's folder only for such a folder server, otherwise in the home
  directory, so a name never resolves to a `.mcp.json` entry. Where the
  CLI does not trust its folder, it starts no stdio server and the row is
  `unknown` ("Not checked"). `login` starts
  `RunnerAdapter.loginMcpServer` in the background and answers at once;
  `?part=login` for a sign-in this device started is answered from the
  job in memory, without reading the record, the runner or central
  (starting it read the record, which is the access check);
  `cancel_login` aborts it. A name must be one
  the runner lists (the live run's, or the thread's last profile listing).
  The Claude adapter runs `claude mcp login <name>` with the instance's env
  in a pseudo-terminal from `script(1)`: without a terminal the CLI never
  listens for the browser's OAuth callback and fails ("isn't an
  interactive terminal"). macOS `script` takes the name as argv; the
  util-linux one only takes a `/bin/sh` command string, so the name and
  the executable go in `PORTUNI_MCP_SERVER` / `PORTUNI_CLAUDE_BIN`, which
  that string only quotes. stdin stays open (at EOF the CLI gives up), the
  job times out after 10 minutes, and its output (the authorization URL)
  is read for the outcome in `claude-mcp.ts` `mcpLoginOutcome` and never
  logged, kept or written to the transcript. A sign-in that succeeded
  reconnects the server on the live run; a server still `needs_auth`
  afterwards (read off the run whether the reconnect resolved or rejected,
  `reconnectOutcome`), or a claude.ai connector (whose sign-in finishes on
  claude.ai for "the next time you start Claude Code"), is `new_session`,
  and the panel offers Pokračovat v nové session. No act appends an event
  or touches the record. `claude mcp list` has no machine-readable output;
  `parseClaudeMcpList` reads its status phrases and leaves anything else
  `unknown`. `FakeRunnerAdapter` takes `mcpServers`,
  `reconnectKeepsNeedsAuth`, `connectsAs` (the state an enabled or
  reconnected server comes up in; like the SDK, anything but `connected`
  is applied and then rejected), `profileMcpServers` and `login`.
- **A slash command's output is no reply.** The CLI answers `/context`,
  `/usage`, `/compact` (and a notice for a command that failed or did not
  run) with an `assistant` frame it writes itself: `model: "<synthetic>"`,
  no `error`, and on CLI 2.1.281 `local_command_source`,
  `local_command_run: { command, args }` and, when it did not succeed,
  `local_command_outcome.kind` (`failed`, `unknown`,
  `unavailable_headless`, `restart_required`); none of them is in the
  SDK's types. The adapter emits that text as `assistant_message` with
  `payload.command: { name, args?, failed? }` (`failed` for any outcome;
  the name from `local_command_run`, else from the latest message when it
  was a slash command, else empty). A CLI without those fields: a
  synthetic frame without `error` counts when the latest message sent was
  a slash command. Every other synthetic frame stays dropped (#500).
  `capEventPayload` keeps the field; the handoff summary leaves command
  output out of the agent's messages. Rows stored before the field render
  as replies, unchanged.
- **`defaults()` may start one probe.** `GET /runners/:runner/defaults
  ?instance=&model=` (device-local, `read`) answers what a thread without
  its own model or effort runs on, each value with its `source` and
  `detail` (env var name or settings path); a runner without the method
  answers `defaults: null`. The Claude adapter keeps the list `defaults()`
  reads per account (the instance's `CLAUDE_CONFIG_DIR`, unset for the
  default login): a run fills its account's, and an account with none yet
  gets a probe: a `query()` with an empty prompt queue, the instance's env,
  `settingSources: []` and `settings: { disableAllHooks: true }` (a read
  never runs a hook of the user's), asked for `supportedModels()` (the
  CLI's initialize answer, no model call) and closed; one probe per account
  at a time, `modelsProbeTimeoutMs` (20 s), and a probe that fails, throws
  or times out is retried on the next call. The list rows keep
  `resolvedModel`.
  `resolveClaudeDefaults` (`domain/runner/claude-defaults.ts`, pure) then
  follows Claude Code's order: model = instance `defaults.model` ->
  `ANTHROPIC_MODEL` -> `model` in the managed tier, else in
  `<CLAUDE_CONFIG_DIR or ~/.claude>/settings.json` ->
  `ANTHROPIC_DEFAULT_MODEL` -> the `default` row's
  `resolvedModel` (`account`); effort, for the thread's own model or that
  default = `CLAUDE_CODE_EFFORT_LEVEL` (it overrides `--effort`; `auto`
  is the model's own default below, still with `source: "env"`) ->
  instance `defaults.effort` ->
  `modelSettings[<model>].effortLevel` (the managed tier's before the user
  file's) -> top-level `effortLevel` in the managed tier (applies to every
  model) -> top-level `effortLevel` in the user file (the older form,
  which per the same page does not count for Opus 5.5; treated so for
  Sonnet 5.5 too, and not claimed for an unknown model) -> the
  model's own default: null when the list says the model has no effort,
  else the effort a run of this account got for it (`organization`), else
  `claudeModelDefaultEffort` (medium for Opus/Sonnet 5.5, xhigh for Opus
  4.7, null for Haiku, high otherwise; null for an unresolved alias). The
  variables are the run's: the instance's env with the user file's `env`
  block and then the managed tier's written over it (an empty value
  there unsets one); a value from a block has `source: "settings"` or
  `"managed"`. The instance's model is `--model`, which overrides
  `ANTHROPIC_MODEL`.
  The managed tier comes from the SDK's `resolveSettings({ settingSources:
  [] })` (`@alpha`; the CLI's own merge engine, no CLI started; MDM may run
  `plutil` or `reg.exe` once per process):
  managed-settings.json, MDM and the remote-cached settings, merged;
  `detail` is always null (the SDK names no path for the policy tier). The remote cache is the default config dir's whatever an
  instance's `CLAUDE_CONFIG_DIR` says (the SDK reads it from the
  process's env), and an admin `policyHelper` is not run.
  The organization's default effort is visible only to the CLI: every
  run registers a `Stop` hook whose input carries the effort the CLI
  applied to the turn (`effort.level`, after any clamp), never why. The
  adapter keeps it only when nothing set it, and errs towards not
  keeping it (a level kept wrongly outlives the setting that chose it).
  Whether anything sets it depends on the model, and a run without a
  model of its own learns its model only from the init message, so
  `claudeEffortIsLearnable` decides there: the init id must be a plain
  `claude-<family>-<version>` (the CLI matches `modelSettings` keys "with
  its dated, [1m], Bedrock and Vertex spellings", so on any other id the
  run cannot tell); nothing may set the effort for the thread's model,
  the init model or the init model without its context suffix (no
  `run.effort`, nothing in env or settings, or `auto`); no per-model
  `effortLevel` or `maxEffortLevel` key may name the model even in part;
  no tier may set `maxEffortLevel`, `agent`, `ultracode` or
  `fallbackModel`; and a top-level `effortLevel` in the user file counts
  as set except on Opus 5.5. Only the first turn of a new session (no
  `run.resume`) on the default login counts (an instance's own
  `CLAUDE_CONFIG_DIR` has a remote-managed tier this process does not
  read): its `Stop` hook offers the level and the turn's `result` keeps
  it, since hooks are answered as they arrive and messages in order. A
  `setModel`, a prompt starting with `/` (`/effort`, `/model`, a skill),
  a `Skill` tool call, a main-thread agent (`agent_type` on the hook), a
  second `Stop` before the result, an assistant message or a `modelUsage`
  entry on another model, a result without `modelUsage` or other than
  `success` stops the learning. The level is kept per account and per the init message's
  model (suffix stripped) for the process's lifetime. Before such a run,
  the documented default stands in.

- **The runner's own text in the chat is a code (#532).** Codes live in
  `shared/chat-event-codes.ts`; the web renders them with
  `apps/web/src/lib/chat-event-text.ts` from the `chat` namespace.
  - A `question` event carries `code` + `params` next to an English
    `title` (`scope_expand`, `agent_question`, `plan_approval`, and
    `mcp_confirmation` with `{ server }` for an MCP dialog without a title
    of its own; a dialog's own title is the server's text and has no
    code). `scope_expand` also covers the card's detail; every other
    detail is the agent's or the server's and is shown as stored.
  - An `error` event the runner writes itself carries `code` + `params`
    (`provider_failed` with `{ subtype }` for a failed result with no
    text, `provider_not_logged_in`, `browser_sign_in_declined` with
    `{ server }`); a provider's own text has no code.
  - A denial (`permissions.ts` returns `code`/`params` with its English
    `message`; the adapter's own `DENY_MESSAGES`) goes to the agent as an
    English tool result. The adapter remembers it by `toolUseID`, and the
    failed `tool_call` its `tool_result` produces carries `output_code` +
    `output_params`; `output_excerpt` keeps what the agent read.
  - A row without a code (written before #532, or a code this build does
    not know) is shown as stored. Content -- the agent's questions,
    options and answers, a provider's error, a tool's output -- is never
    translated and carries `translate="no"` in the chat.
  - The orientation's resume and handoff sections (`provision.ts`,
    `provision-central.ts`, `session-runtime.ts`) are English, like the
    rest of the prompt. All of this lives in the device's `content.db`;
    the central server stores and relays none of it.

## Thread lifecycle

- **Open = draft.** `POST /sessions` without `brief` creates a `draft` row
  (name „Nový úkol", no run) through `SessionRuntime.createDraft` in both
  workspaces. The runtime resolves the organisation's defaults first
  (`resolveDraftDefaults` = `resolveTaskDefaults` with "no runner" as a
  legal answer, both null) and the store only records: `DbSessionStore` in
  a personal workspace, `CentralSessionStore` ->
  `CentralClient.createDraftSessionRecord` (`POST /sessions/record` with a
  `{draft: true, node_id, model, effort, runner, instance_id}` body;
  `RecordSessionBody` is a two-shape union) in a team workspace.
- **Runner and instance are the thread's, chosen while it is a draft.**
  `PATCH /sessions/:id` accepts `runner`/`instance_id` from a client only
  while `state = 'draft'`; on any other state, without a `state` field in
  the same body, the route answers 409 `SESSION_NOT_DRAFT`. The promotion
  patch (`state: "running"` together with them) passes.
- **One start per thread** (#488). Starting a run takes as long as the
  adapter needs to spawn its process, and the live handle only reaches
  `liveRuns` once `adapter.start()` returns. `sendMessage`, `closeSession`,
  `handoff` and `continueSession` therefore run under a per-session
  lifecycle lock (`withLifecycleLock`, a chain separate from the event
  queue `enqueue`/`drain` uses): a second message that arrives while a
  start is in flight waits for it and then goes to the run that start
  produced as an ordinary message, Uzavřít and Předat wait and then end
  that run. `interrupt` and `answer` take it too, so Stop and an answer
  during a start act on the run the start produced (Předat's own
  interrupt runs inside its lock). Nothing else takes the lock -- an
  adapter event handler must never wait on a start, and a start drains
  the event queue while holding it.
- **No message written into the chat is lost** (#489). `RunHandle.send`
  throws `RunEndedError` (`domain/runner/types.ts`) instead of pushing into
  a prompt stream nobody reads any more: the Claude adapter refuses once
  the run ended, once a provider failure set its end reason, or once
  `shutdownProcess` ended the prompt queue; the fake adapter refuses once
  its script ended or `close()` stopped it. `sendMessage` catches that,
  waits for the run to end and for the suspend that follows it
  (`runSettling`, resolved by the `run_ended` handler itself -- never a
  clock, and the event queue never takes the lifecycle lock the waiter
  holds), and then delivers the message the ordinary way, as the next run's
  first message (`resumeByWriting`). The message is written to the
  transcript once: `startRun`'s `logBrief: false` skips the second
  `user_message`. The same wait covers the window between `run_ended` and
  the finished suspend -- no live handle, the row still `running` -- which
  used to be refused with „has no live run". Three retries in, the send
  fails rather than chasing a runner that cannot start.
- **A `run_ended` only ends the session's *current* run.** The handler
  records the run's own end (`ended_at`, `end_reason`, `usage`, its pid
  file) either way, but drops the live handle, clears the turn in flight
  and takes the suspend path only when the id is the session's current run
  (`currentRuns`: the run `startRun` is starting or has started, until its
  own `run_ended` is handled or its start fails). A late `run_ended` from
  a run that has already been replaced -- also while the next run is still
  starting and has no live handle yet -- neither suspends the thread that
  is going nor steals its handle.
- **The first message promotes.** `sendMessage` with no live run:
  `draft` -> `promoteDraftAndStart`; `suspended` -> `resumeByWriting`; any
  other state refuses. Promotion uses the draft's own `runner`/`instance_id`
  and resolves them (`resolveTaskDefaults`: the first `detectAll()` runner
  with `installed && logged_in`, and the node organization's default
  instance for it; `NoRunnerAvailableError` -> `400 NO_RUNNER_AVAILABLE`
  through `api/session-refusals.ts`, so the sync agent's router and the
  live channel's error frame answer the same code)
  only when the draft carries none. `detectAll()` caches only a usable
  detection (60 s); a negative one is probed again on the next call
  (#645), and the Claude adapter logs every failed probe with its exit
  code and stderr. A draft opened with no runner (`runner: null`) is
  filled in by `SessionRuntime.refreshDraftRunner`, under the lifecycle
  lock, through the device-local `POST /sessions/:id/runner-defaults`
  that `SessionChat` calls once per opened runner-less draft: same
  `resolveDraftDefaults`, written through the runtime's store (central's
  `PATCH /sessions/:id` in a team workspace), then `session_changed`;
  when a runner was found, the chat invalidates the window's
  `runnersResource` so the picker re-reads the list once per window.
  Central's `PatchSessionBody` accepts
  the promotion fields (`brief`, `runner`, `instance_id`, `name_is_custom`).
- **Naming.** `threadNameFromFirstMessage` (`domain/sessions.ts`, mirrored
  by hand in `apps/web/src/lib/session-chat.ts`) takes the first line of
  the first message; promotion sets `name_is_custom = 1` so handoff-title
  enrichment at suspend never overwrites it. `computeDefaultSessionName`'s
  `node · date time` stays for rows with no first message
  (`interactive_chat`).
- Promotion appends `state_changed {from: "draft", to: "running"}` so the
  live channel's `session_state` broadcast fires (`sessions-ws.ts` reacts
  only to `state_changed`, `question`, `run_ended`).
- **A list carries the caller's own threads, nobody else's** (#463, #457).
  `GET /nodes/:id/sessions` and `GET /sessions?state=…` filter on
  `user_id = identity` for every state, drafts included, so a reload, a
  second window or any other surface of the same user shows a draft without
  a client-side draft map. `GET /overview` and the WS snapshot still list
  running and suspended threads only, by the states they ask for.
- **Prune.** `sweepStaleDraftSessionsOnBoot` deletes drafts older than 24 h
  at boot of the process that owns the graph db (`index.ts`, `desktop.ts`
  local branch; on the central server for team-workspace rows). A thread's `×` deletes
  an empty draft immediately.
- **Every non-close end suspends; only Předat writes a summary, and the
  DEVICE writes it.** `closingSessions: Set<string>` marks an explicit close
  (`closeSession`, `continueSession`). In `handleAdapterEvent`'s `run_ended`
  branch, a run ending without that mark calls `suspendFallback` with
  `pendingEndReason` (`"run_ended"`, `"idle"` from the idle sweep,
  `"handoff"` from Předat) and appends `state_changed`; only for
  `"handoff"` does it also append the `handoff` event (`{path, hash}` off
  the suspended row), since no other reason writes a summary (#497).
  `withSuspendReason` rewrites an adapter-reported `"completed"` to
  `"suspended"` unless the session is closing; `error`/`limit`/`host_lost`
  pass through. `HandoffEvent.payload` is `{path, hash}` only. The central
  server never writes a summary of its own: it has no transcript to build
  one from (#458). A thread whose device disappears mid-run stays `running`
  until that device's own boot sweep ends it, and that sweep suspends it
  with no handoff. The central server's `sweepStaleRunningSessionsOnBoot`,
  `sweepStaleDraftSessionsOnBoot` and `sweepArchivedSessionsOnBoot` stay,
  as record maintenance; the running sweep there leaves every thread a
  device drives alone (see the hand-opened CLI bullet above).
- **Idle is the server's.** `boot/session-sweep.ts` `startIdleRunSweep`
  (60 s, unref'd; `PORTUNI_RUN_IDLE_MS`, default 30 min) drives
  `checkIdleRunsOnce`; `endIdleRun` sets `pendingEndReason: "idle"` and
  calls `close()` on the live handle. A run that still owes an answer is
  never idle, unless an open question waits on the user; every adapter
  event counts as activity. What "still owes" means is a count, not a flag
  (#490): the runtime adds one per message sent into the live run (the
  brief included) and subtracts what each `turn_ended` reports it answered
  (`consumed_messages`, one when absent), so a message written while the
  agent works keeps the run working until its own turn ends. `run_ended`
  zeroes the count, and a message a run that is ending refused gives its
  own back. The web counts the same way over the transcript
  (`turnInFlight`), forward from the live run's `run_started` and never
  below zero. The one message of a run logged before its `run_started` is
  a redelivery (#489): the ending run it was written for refused it, the
  next run takes it as its first message without logging it again, and
  that run's `run_started` carries `carried_messages: 1`, which the web's
  count starts from. The sweep picks its list once but checks every session again
  the moment before ending it (#491): ending one takes seconds, so a
  session that has been touched since it was picked -- a message, an
  answer, an adapter event -- or whose run is already gone is skipped, and
  the sweep never ends a thread the user went back to mid-sweep. Wired in `index.ts` and in both
  branches of `desktop.ts` against the runtime instance that actually runs
  tasks there.
- **Resume is writing.** `resumeByWriting` uses `checkConversationResumable`
  to continue the CLI's own conversation when still valid; otherwise it
  starts a fresh run with a handoff as orientation (`resume: "handoff"` on
  `run_started`, `resumed_from_run_id` linking the runs; the web renders
  that `run_started` as the "continued from a handoff" marker, so the
  person sees the conversation was not resumed). The handoff
  (`resumeSummary`, #497) is the file at `handoff_path` when Předat wrote
  one and it is here; else it is built at that moment from this device's
  transcript with the same builder a handoff file uses, in its
  `"transcript"` shape (every message whole, oldest first, capped at
  `MAX_TRANSCRIPT_BYTES` = 1 MB by dropping the oldest messages) rather
  than the file's first-line preview, and stored nowhere;
  else, with no transcript here, a `handoff_inline` an older sidecar left.
  With none of them and no content of the thread on this device at all,
  the send is refused before any run is created, with Předat's errors:
  `SESSION_TRANSCRIPT_ELSEWHERE` (its own code: the sentence says "continue
  it there", not "hand it off there") naming the device the thread last ran on,
  or `HANDOFF_NO_CONTENT` while the first-boot download has not arrived
  (409 over REST, an error reply on the live channel). A thread whose
  content row is here but holds none of them starts on its orientation
  alone. There is no `POST /sessions/:id/resume`,
  `/suspend`, no mode picker and no `SUSPEND_INSTRUCTION` handshake.
- **A conversation is looked for where its profile keeps it.** The
  transcript lives under the instance's `CLAUDE_CONFIG_DIR`, so
  `resumeByWriting` and `GET /sessions/:id/resume-info` both resolve it
  from `session.instance_id` (`getInstanceEnv`) through the one
  `instanceClaudeConfigDir` (#508) before checking; the default location
  (`~/.claude`) answers only for a session whose instance names none.
  `resumeByWriting` takes the CLI that wrote the transcript from
  `sessions.cli`, else the last run's `runner`: `cli` is filled in only by
  the run's own MCP handshake, which a run whose Portuni connection failed
  never completes, and a null there once meant a summary start every time.
- **The conversation id is recorded while the run runs**, from the first
  event the adapter reports (`captureAgentSessionId`, one write per run) --
  a run the host loses never reaches its own `run_ended`, and reading the
  id only there left every such run resumable from the summary alone.
- **`POST /sessions/:id/continue`** (`continueSession`; `resume` access
  tier; also a `continue` WS frame) closes this session with its own
  log-derived summary and starts a fresh running one on the same node.
  When this device has a mirror of the node, the summary is written as the
  old thread's handoff file (`handoffs.writeFile`, registered like
  Předat's; `handoff_path`/`handoff_hash` go on the old record with the
  close) and the new thread's orientation names that file the way
  Navázat na handoff's does (#497); without a mirror, or when writing the
  file fails (logged; the old run is already ended by then), the summary
  goes into the orientation only. The new run is provisioned before the
  old thread is touched. It answers `{session, run}` (the WS reply carries `toSummary`'s
  `SessionSummary`). A closed or archived thread is continued the same
  way and keeps its state: the summary and the file are all it lends (no
  `state_changed`, `closed_at` untouched; an archived record has no
  transition to closed). The summary is this device's transcript, so a
  thread with no live run here whose latest run is another device's is
  refused `SESSION_TRANSCRIPT_ELSEWHERE` even when older events are still
  here (a thread resumed elsewhere from its file), and one that ran here
  with neither events nor an inline summary on this device
  `HANDOFF_NO_CONTENT` -- both before anything is provisioned. A thread
  with no events here but an inline summary (Předat on a device with no
  mirror) is continued from that summary, which is also what the file
  written now holds. The body's optional `expect_state`
  (`ContinueSessionOptions.expectState`) is the state the caller offered
  the action on; a thread that has moved on since is refused
  `SESSION_STATE_CHANGED` under the same lock, so a Relace row's click on
  a thread another window reopened meanwhile ends nothing. The central
  record route (`POST /sessions/record`) keeps the `model`/`effort` the
  continued thread carries over, as the local store does. Web label:
  "Pokračovat v nové session" in the
  chat header of a running, suspended or closed thread, and on a closed or
  archived Relace row; writing into a closed thread reopens it instead
  (#498).
- No context-usage ring exists: `RunEndedEvent.payload.usage` is
  adapter-reported and untyped, so nothing tracks tokens per thread.

## Model and effort resolution

- `sessions.model` / `sessions.effort` (nullable; `effort` CHECKed against
  `EFFORT_LEVELS`, a hand-mirrored copy of the SDK enum in
  `domain/runner/types.ts`). Migration 036 adds them; `PG_BASELINE_DDL`
  and migration 030's full-shape rebuild carry them and the `draft` state
  as well. A change to the `sessions` shape must land in all three places.
- `resolveModelAndEffort(session, instanceDefaults)` in `startRun`, first
  match wins: the thread's own column, else the instance `defaults`, else
  `null` (the runner's own default). Threaded onto `RunStart.model`/
  `.effort`; the adapter never reads config. The Claude adapter omits the
  option entirely when null.
- `POST /sessions/:id/model` (`{model?, effort?}`, at least one; `null`
  means "no override") is the one way the composer changes either. It calls
  `SessionRuntime.setModelAndEffort`, which forwards a model change to the
  live run (`RunHandle.setModel` -> `q.setModel`, no-op after the run ended
  or when there is no live run) and then persists both columns through the
  store. `effort` has no live setter and applies from the next run only;
  there is no `setEffort`.
- That route is **device-local** (`device-local-routes.json`, #426): the
  live run only ever exists in the process driving it, which in a team
  workspace is the sync agent, never the central server. The device's
  runtime applies the change to the live run and its `CentralSessionStore`
  writes the record half on central (a `PATCH /sessions/:id`), so one code
  path covers both kinds of workspace. `PATCH /sessions/:id` still accepts
  `model`/`effort` as plain columns -- that is exactly what the store
  forwards -- but it never touches a live run.
- `SessionSummary` carries `model` and `effort`.

## Provider instances

`domain/runner/instances.ts` owns `<dataDir>/runners.json`
(create/update/delete/`setOrgDefault`), served by `api/runners.ts`
(`GET /runners`, `/runners/instances` CRUD, `PUT .../org-default`,
`DELETE /runners/org-defaults/:orgId`, `GET /runners/:runner/models`).

- **Device-local in every mode.** `is_device_local_path` routes every
  `/runners*` call to the sync agent; `agent-router.ts` mounts the same
  handlers, mutations behind `guardAgentRestWrite`. Central's own registry
  would describe the central host, not the machine running the task.
- Env values never reach a client (`env_keys` only); an empty submitted
  value for a known key means "leave unchanged". Secret-shaped keys
  (`shared/runner-env.ts` `isSecretShapedEnvKey`) and `PORTUNI_*` keys are
  refused with `INSTANCE_ENV_KEY_SECRET` / `INSTANCE_ENV_KEY_RESERVED`
  (`params.key`). A leading `~` expands to `$HOME`
  only when `getInstanceEnv` reads the value for a run.
- `defaults: { model?, effort? }`: an unknown key or invalid effort throws
  `InstanceDefaultsKeyRefusedError` (`INSTANCE_DEFAULTS_KEY_UNKNOWN` or
  `INSTANCE_DEFAULTS_EFFORT_INVALID`); `updateInstance` replaces `defaults`
  wholesale, unlike `env`'s per-key merge.
- A run's instance lands in `sessions.instance_id`. An old desktop
  `config.json` with a `profiles` key loads; the key is ignored and dropped
  on save.

## Live channel, server side

`GET /sessions/ws` (`apps/server/api/sessions-ws.ts`) is the only WebSocket
in the codebase. The desktop bridge is documented with the desktop shell.

- Auth happens once at the `http.Server` `"upgrade"` event
  (`http/server.ts`) via `checkUpgradeAuth` (`http/middleware.ts`): host
  allowlist plus bearer/JWT identity, a refusal written as a raw HTTP
  response before the socket is destroyed. A plain GET without `Upgrade`
  gets 426 from the normal request path. The upgrade applies
  `minScopeForRoute` (`read`).
- `message`, `answer`, `interrupt`, `close`, `continue`, `handoff` frames need `write`
  scope (`FORBIDDEN`) and, with `PORTUNI_WEBVIEW_PROXY_SECRET` set, an
  upgrade that carried the proven `X-Portuni-Webview-Proxy` header
  (`UpgradeContext.webviewProven`, else `WEBVIEW_PROXY_REQUIRED`). The same
  posture gates every mutating `/sessions*` REST route on the local router
  (`guardRestSessionWrite` in `routeSessions`).
- Every frame goes through the same `sessionAccess` tier and the same
  `SessionRuntime` method as its REST twin. A refused action is an
  `{id, type: "error", payload: {code, message, params?}}` frame, never a
  closed socket; `code` is from `shared/error-codes.ts`, `message` English.
- **Mounted in both kinds of workspace** through `SessionsWsDeps` (`runtime`, `access`,
  `snapshot`, `canSee`): `createLocalSessionsWsDeps()` over the graph db;
  `agentMain` passes `createSessionsWsServer(createAgentSessionsWsDeps(
  client, runtime))` with the same runtime instance its router drives. The
  sync-agent snapshot is `GET /sessions?state=running,suspended&limit=500`
  on the central server (`CentralClient.listSessionRecords`), which answers
  with the device user's own records; the local snapshot is the same query
  against the graph db, bounded by the same `SNAPSHOT_LIMIT`.
- `subscribe` subscribes to the runtime first, replays
  `store.listEvents(after)` in pages of 200, each page one `events` frame
  (never a frame per event: the client renders per frame), buffers live
  events meanwhile
  and flushes them skipping any `seq` the replay covered. A published
  canonical event carries the `seq` the store assigned
  (`PublishedEvent = (CanonicalEvent & {seq}) | DeltaFrame`,
  `appendAndPublish`).
- On connect the socket sends the caller's running and suspended sessions
  as one `session_states { sessions: [...] }` frame, never a frame per
  session: the client re-renders per frame.
- `session_state` fans out to every connection whose identity owns the
  session (`canSee`, the same one-line rule) through one server-lifetime
  `subscribe("*", ...)` per `WebSocketServer`, created lazily on the first
  connection, and a broadcast resolves visibility once per identity.
  Each broadcast reads the row afresh and takes a number in event order;
  the newest one to finish its read claims the send, and an older one that
  finishes later is dropped, so a slow read never lands an older state
  last (#494) and a stuck read never holds back the frames after it. A
  failed read is logged (`console.warn`), not swallowed.
  A suspend the runtime makes itself (idle, error, limit, the process
  ending) appends and publishes `state_changed {from: "running", to:
  "suspended"}` once the record is suspended, before the `handoff` event:
  the `run_ended` broadcast reads the row before that suspend is written.
  A test
  must keep one runtime and re-register the fake adapter between cases
  (`test/api-sessions-ws.test.ts`), or that subscription sticks to an
  abandoned instance. `SessionRuntime.subscriberCount(target)` exists for
  leak checks.
- **`node_changed`** (client traffic contract): the server's change feed
  (`infra/change-feed.ts`, every graph and file write publishes the node
  it touched) reaches every open socket as one coalesced
  `node_changed { changes: [{node_id, kind: "node" | "files"}], reset }`
  frame per 200 ms (`NODE_CHANGED_COALESCE_MS`), naming only the nodes
  that socket's identity may know about (`SessionsWsDeps.visibleNodes`,
  the same rule `GET /changes` applies; resolved once per identity per
  flush) -- on the device the feed only holds what central let it see, so
  the agent deps pass everything. In the
  sync agent the feed is fed by `boot/change-poller.ts`, one long-poll of
  central's `GET /changes?since=&wait=20` after another (central keeps a
  woken request open 750 ms so a burst answers as one batch, and the
  poller waits 2 s after an answer that carried changes, so a burst of
  writes on central never becomes a request storm from a device), plus the
  watcher's own successful reconciles (`onReconciled`); a `reset` from
  central (a restart, a cursor let go) is `announceReset()`, and the
  window refetches what it shows once. A personal workspace's server
  publishes into its own feed and sends the frame itself. The web hands
  the frame to `lib/node-changes.ts`.

## Known gaps

- There is no `hosts` registry: a host has a label only where it is the
  machine asking (`resolveHostLabel`), so a teammate's device read off the
  central server shows its id. Registration, heartbeat, capabilities and
  choosing where a task runs are still only in the remote-hosts spec.

## See also

- `docs/superpowers/specs/2026-09-12-runner-and-session-design.md`
- `docs/superpowers/specs/2026-09-15-task-surface-design.md`
- `docs/superpowers/specs/2026-09-12-remote-hosts-and-task-queue-design.md`
- `docs/architecture/data-modes.md`
