# Task surface — the web layer

How `apps/web` shows and steers agent threads: the Práce view with
`SessionChat` in the centre, thread sub-rows in the sidebar, the Relace tab
on a node and the inbox card on Přehled. Every surface reads the same
`sessions` rows the server owns; the web adds no state of its own beyond
what the server cannot hand back (open drafts, composer text) and a live
overlay from the sessions WebSocket. Server behaviour (runs, promotion,
suspend, resume, access tiers) is in
[`sessions-and-runner.md`](./sessions-and-runner.md); the design intent is
`docs/superpowers/specs/2026-09-15-task-surface-design.md`.

Workspaces: the web layer is the same in a personal workspace and a team-workspace
workspace. Every session route it calls is served by the device sidecar in
both kinds of workspace, and the WebSocket always targets that sidecar. The only
mode-aware pieces are unrelated to threads: sync actions and the file row's
restore button are hidden on a personal workspace (`useDataMode()` in
`DetailPane.tsx` and `SyncOverview.tsx`).

## Surfaces

### Práce (`WorkspaceView.tsx`)

Práce mounts on its first visit and stays mounted behind Graf, Přehled and
Settings (hidden, `inert`, `aria-hidden`), so every chat keeps its
transcript, scroll and composer across a view switch instead of replaying
it on the way back. `active` says whether it is the view on screen: while
it is not, no Esc reaches a chat (`escapeStopsTurn`'s `surfaceActive`),
the detail pane polls nothing (`visible`), and the empty-workspace search
box does not take the focus.

Data the pane shows is the window's, per node (`lib/resources.ts`:
`folderUrlByNode`, `nodeAccessByNode`, `nodeAccessRequestsByNode`, and the
sync-status cache with a 5 s freshness window), so a remount of
`DetailPane` -- the aside collapsing, the editor closing, a thread
appearing -- fetches nothing it already has. A failed refresh of a detail
already on screen stays silent; an error unmounts the pane's body and a
remount would ask for everything again.

The layout follows one rule: the thread takes the centre whenever the
selected node has an open thread, and the node surface moves to a
collapsible right aside.

- `hasOpenSession` is true for `running`, `suspended` and `draft`. `closed`
  and `archived` fall through to the plain node detail; they are history.
- The node surface is `EditorPane` when a file is open for that node,
  otherwise `DetailPane`. Without a thread it is the centre and there is no
  aside.
- The aside's visibility is `workspace.detailVisible`, stored under a
  workspace-scoped localStorage key (`scopedKey` from
  `lib/workspace-storage.ts`). Every per-window UI preference goes through
  `scopedKey`; all windows share one origin, so an unscoped key leaks
  between workspaces. The other scoped keys are `openNodes`,
  `fileTreeCollapsed` and `fileTreePlan` -- the Files tab's move plan
  (#447), `{ [nodeId]: { moves, folders } }`, a node's entry removed once
  its plan is empty. The plan belongs to the node on this device and is
  never sent anywhere; `loadFilePlan`/`saveFilePlan` in `lib/settings.ts`
  are its only readers, wrapped by `useFilePlan(nodeId)`
  (`lib/use-file-plan.ts`). The plan is state of the Files tab, not of
  `FileTree`: "Nová složka" sits in the toolbar and writes to the same plan
  the tree renders, and a plan holding only a virtual folder is a tree on a
  node with no files at all (#448). "Empty" is `isPlanEmpty` in
  `lib/file-plan.ts` -- no move **and** no virtual folder -- and it decides
  both the removed localStorage entry and the plan bar: the bar is up while
  the plan holds anything, because it carries "Zahodit", the only way to drop
  a virtual folder again; `planChangeCount` is what the bar counts and
  `planApplyCount` (the moves alone) is what "Použít" runs, so a plan of
  folders only shows the bar with "Použít" disabled (#452). The held plan carries the node it was
  loaded for (`NodeFilePlan`) and `useFilePlan` resolves that pairing during
  render through `planForNode` (#451): the detail pane is not remounted on a
  node switch -- `App.tsx` keeps the previous node's detail while the new one
  loads -- so an effect-time reset would let one render pair node B's files
  with node A's plan, and the tree's cleaning pass (`applyPlan`, rule 3) would
  write the cleaned remains under B's id and destroy B's own plan.
- `SessionChat` is lazy-loaded (`lazy(() => import("./SessionChat"))` +
  `Suspense`).
- **Every open thread keeps a mounted chat** (#429). `WorkspaceView` takes
  `mountedSessions` -- one pane per thread, each keyed on its session id --
  and only flips which pane is visible. Switching threads therefore keeps
  each thread's transcript, its scroll position, its streaming delta
  buffers and its composer, and re-subscribes nothing: `SessionChat`'s
  subscribe effect is keyed on `sessionId`, and a keyed child React keeps
  mounted never re-runs it.
- A hidden pane is hidden with `visibility: hidden` plus `inert`, not
  `display: none` (which the design spec wrote before the scroll
  requirement): `display: none` destroys the layout box and with it the
  transcript's scroll offset, which is the thing keeping the pane mounted
  is for. `inert` keeps a hidden pane out of the tab order and out of
  reach of the pointer.
- The mounted set is `selectMountedThreads(store, openNodeIds, shownId)`
  (`lib/session-selectors.ts`): every chat-eligible thread of an open node,
  in open-node order, plus the shown thread when its node's list has not
  come back yet. Closing a node or a thread drops it from the set, which is
  what unmounts its chat and unsubscribes it.
- With several chats mounted there is nothing to match by id: each pane
  reads its own record out of the store (`sessionId` is all `SessionChat`
  takes), so a hidden thread reporting its own state can never land on the
  shown one.

### SessionChat (`SessionChat.tsx`)

**What it owns, and what it only reads** (#466). Props are `sessionId`,
`sessionStore`, `sessionsClient` and `onOpenFile` -- never a session row.
The thread comes from `useSessionStore(store, selectSession(id))`, so the
header's name and status chip, the composer's model, effort, runner and
instance and the "closed" disabling all read the one record (principle 1);
there is no `live` copy of state and waiting, and the component subscribes
to no `session_state` frames of its own -- `App.tsx` binds the live channel
to the store once. What it does own is its transcript: `events`, the delta
buffers, `liveRunId`, the send clock `sentAt`, `sending`, `loading`,
`error`, the rename UI, the dialogs, `noticeDismissed` and the
runner/instance/model lists.

**It never writes the thread back to a parent.** A rename, a close and a
"Pokračovat v nové session" go to the server and the answered row lands in
the store (`api.ts` for the first two, `sessionStore.put` for the new
session `continueSession` answers with). A runner/instance or model/effort
change is the optimistic form of principle 2: `const before =
session; store.put({...before, patch})`, the API call folds the server's
answer in, and a refusal puts `before` back whole and writes the reason
into the composer's error line ("Could not save the runner and instance:
…", `chat` `error.save_runner`). Scenario 2 in `test/session-store-scenarios.test.ts` holds that.

**The send clock.** `sentAt` is what the working row shows as "Starting…"
between the send and its `run_started`. Its rule is the pure `nextSentAt`
(`lib/session-chat.ts`): the composer sets it **before** the send is
awaited -- `run_started`, and a `run_ended` right behind it, can arrive
while the reply is still in flight -- and three things clear it,
`run_started`, `run_ended` (an error at start included) and a failed send.
A send into a live run sets nothing: that run already announced itself.
Scenario 7 holds that, including "the run ended with an error, so the
working row is gone".

The chat for one thread. Header: status dot, name, status chip
(`sessionStatusChip`; a draft reads "Nový"), then on the right the context
ring and "Pokračovat v nové session" / "Uzavřít" as the only header
actions. Runner, instance, host, model and effort are the composer's, not
the header's. Below the header: the suspended-thread notice bar, the
transcript, the open question's confirmation block, the composer.

**The thread column.** Transcript content, notice bar, question panel and
composer share one centred column, `THREAD_COLUMN = "mx-auto
w-[min(80%,768px)]"`: 10 % gutters each side, 768 px at most. The scroll
container stays full-width so the scrollbar keeps the pane's edge.

**The context ring.** `contextRingState(used, max, locale, t)` (`lib/context-ring.ts`)
takes the transcript's latest `context_usage` event when the log is here,
else the summary's `context_used_tokens` / `context_max_tokens` (a reload
before the replay). Null means no ring (a draft, a session that never
reported). Under 80 % the trigger is `text-dim`, from 80 % it is
`--color-node-process` and "Continue in a new thread" becomes the filled
button. The label is `chat` `context.percent` ("79%", "79 %" in Czech);
with `max` null it is a bare count, a plural key ("12.3 k tokens"). The
ring is AI Elements' `context` with the `ai`/`tokenlens` cost estimate
stripped (`ContextTrigger` shows the `label` prop; `maxTokens` may be null).
Hovering the ring keeps that preview; a click opens the panel
(`ContextPanel.tsx`, a `Popover` around `ContextTriggerButton`; the hover
card is closed while the panel is open). The panel sends one
`GET /sessions/:id/context` each time it opens and nothing while closed,
and renders `contextPanelView(info, locale, t)` (`lib/context-panel.ts`):
under the ring's own header line (the last known numbers, so a failed
request still shows them) the categories of a live run -- the runner's
names, the catalog's for free space, the compaction buffer and a deferred
row -- or a note saying why there are none (no live run, another device,
a runner that cannot tell, no answer); then the plan's windows (percent,
bar, reset time), hidden entirely when no plan limits apply and replaced
by one line when they could not be loaded.

Beside the ring, running and suspended threads have a plug icon that opens
the MCP server panel (`McpPanel.tsx`, a `Popover`). It sends one
`GET /sessions/:id/mcp` each time it opens and on "Check again", never on a
timer (without a live run the device's runner connects to every server to
answer), and renders `mcpPanelView` / `mcpLoginView`
(`lib/mcp-panel.ts`): a note on where the state comes from (the running
thread, the runner profile, another device), then each server with its
origin and status. Portuni's own servers show "Managed by Portuni" and no
buttons; every other server has Reconnect and Turn off/on while the thread
runs here, and Sign in where the runner can sign in to it (also on a
suspended thread). A sign-in in progress hides the other Sign in buttons,
shows Cancel and is followed with `?part=login` every 1.5 s (the device
answers from memory, asking neither the runner nor central) until it ends;
a failed look doubles the wait up to 60 s and none goes out during a 429
cooldown (`poll-policy.ts` `mcpLoginFollowDelay`). The list is then read
once more. A server that is off offers Turn on but no Reconnect. A sign-in
the running process could not take over offers Pokračovat v nové session.

Host (#428): both surfaces render `hostDisplayName(session)`
(`lib/session-views.ts`) -- `host_label` when the server resolved one,
otherwise `host_id`, and nothing at all when the summary carries neither.
The summary is the only source; neither surface fetches a session's runs.
See `sessions-and-runner.md`, "Runs, events, pid files and the boot sweep".

**The two cross-device actions** (#459, #460). **Předat** is a header icon
(`Share2`) on a running or suspended thread: `handoffSession` ->
`POST /sessions/:id/handoff`, whose answered `handoff_path` stays on screen
in the notice bar (it is what the other machine opens). `api.ts` puts the
suspended record into the store, so the header, the sidebar and Relace
follow without a refetch. A refusal (409) rejects with
`HandoffRefusedError` (`lib/handoff-refusal.ts`, its own module so the main
chunk does not pull in the chat's helpers); the chat and the sidebar show
its code from the `errors` catalog through `displayError`, never the status line, and
after a refusal that does not depend on the thread's state (no mirror, the
run or the transcript on another device) the chat stops offering Předat
for that view. **Navázat na handoff** is the Relace tab's, not
the chat's: `startSessionFromHandoff(nodeId, relPath)`.

**The transcript is on another machine** (#461). A thread's content lives
in the `content.db` of the device that ran it, so a second device of the
same person has the record and no conversation. On mount the chat asks
`fetchTranscriptHost(sessionId)` -- `GET /sessions/:id/events?limit=1`, the
device-local route, read for its `transcript_host` header alone (the
replay itself comes over the live channel). `transcriptElsewhere(host,
events.length, t)` (`lib/session-chat.ts`, tested in
`test/session-chat-helpers.test.ts`) turns that into the state: the
`ConversationEmptyState` reads "The transcript is on the device X" with the way
across as its description, the composer is disabled with a matching
placeholder, and Předat is hidden -- the summary is written from the
transcript, which this device does not have. A non-empty log wins over the
header, so a run that starts writing here clears the state on its own.

### Relace tab (`DetailPane.sessions.tsx`)

The node's persistent sessions, read from the session store
(`selectNodeSessionRows`: every complete record of the node, any state,
any session type, archived rows behind a filter, newest activity first).
One `fetchNodePersistentSessions` on mount, on a node change and on the
archived toggle fills the store; a frame, a rename or a close lands in
the list through the store (client traffic contract, rule 3). A thread
started elsewhere arrives as a frame that leaves a stub; the tab asks for
the node's list once when a stub appears (`selectNodeStubStamp`), through
the same coalesced `lib/node-sessions-refresh.ts` App.tsx uses for the
open nodes, so a node open in Práce and shown here costs one request. Each row
shows `sessionRowChip`, runner, instance and host, and `resumeInfo` as
information only. It quotes nothing: the thread's first message is content
and lives in the device's `content.db`, so `SessionSummary` has no `brief`
to show (#461) and the row names the thread instead. There is no owner
column either -- every row is the caller's own (#457). Actions: "Otevřít
chat" (`onOpenChat`) on a running, suspended or closed row
(`sessionRowOpensChat`, #498 -- a closed thread has a composer, writing
into it reopens it), "Pokračovat v nové session" on a closed or archived
row with a runner (`sessionRowContinues`; `continueSession` with the
row's state as `expect_state`, so the server refuses
`SESSION_STATE_CHANGED` instead of ending a run that reopened the
thread meanwhile; then `onSessionStarted` shows the new thread; every
row's action is disabled while one request is on the wire, so one click
means one successor), and "Uzavřít" without a dialog. Above the rows
the tab lists the node's handoff files (`lib/handoff-files.ts`), each with
**Navázat na handoff** (#460): `startSessionFromHandoff`, which is
`POST /sessions` with the file's node-relative path. The tab reloads
nothing after an action: every answer goes into the store.

### Přehled (`OverviewView.tsx`)

The page is `max-w-[1400px]`: a counter strip on top (`CounterStrip`,
`overviewCounters` in `lib/overview-view.ts`: Čeká na mě, Běží, Vyžaduje
pozornost, Nesynchronizováno -- each a button to Práce, Graf or the
Nesynchronizováno dialog), then the four cards in two columns. Every card
lists at most `OVERVIEW_ROW_CAP` (8) rows (`capRows`); "Zobrazit všech N"
in the card's footer expands it in place, per mount.

The Relace card is the caller's own inbox: `sortInboxSessions(running,
suspended, meId)` orders waiting first, then running, then suspended, and
keeps only rows with `user_id === meId`; `splitThreadsAndCli` then keeps
threads (`isThreadSession`) as rows and puts hand-opened CLI sessions into
the footer line "K tomu N relací z CLI (N běží)". `GET /overview` returns the caller's own
threads only (#457), and its rows are record only -- no `brief` since
#461, so a row shows `name`. Rows are overlaid with live state (`mergeLiveSessionStates`);
the card reloads only for a live running or suspended thread the payload
does not list and that was not live when the payload was loaded
(`overviewMissingLiveThreads`, a thread started since the load) -- the
payload caps its rows, so a thread beyond the cap is absent from every
answer and must not count as new -- and never for a state change of one
it lists. The unsynced
counter is `useSyncPending().pending.total` passed down from `App.tsx`.

### Sidebar thread rows (`WorkspaceNodeList.tsx`)

Every open node in Práce lists its running, suspended and draft threads as
sub-rows, in both arrangements (`NodeTree`'s `TaskRow` under the node row,
`TaskList`'s grouped rows with `TaskGroupKey` = waiting / running /
suspended / draft "Nové" / done; the grouping lives in
`lib/workspace-list.ts`). A thread is `session_type = 'interactive_task'`
with `cli = null` (`isThreadSession`); a hand-opened CLI session has no
sub-row, Relace keeps it. **One row is active** (`nodeRowActive`): the
shown thread (`activeSessionId`, which is `workspaceOpenSession?.id`) when
there is one, otherwise the selected node -- never both. A node row's
status dot (`summarizeNodeActivity`) appears only while a thread under it
is running or waiting; suspended and draft threads show none. Metrics:
node rows 36 px, sub-rows 32 px, 4 px between sub-rows, 8 px between
nodes, 12 px column padding. A `TaskRow` renames inline on double-click
(`onRenameTask`) and has a hover-revealed `×` (`onCloseTask`). The node
row's `+` (`onNewTask`) opens a new thread; `registerSessionStarted` in
`App.tsx` also requests the new thread by id so it stays in front on a
node that already had a live one.

The ⌘K node palette (`NodeCommandPalette.tsx`) is shadcn's `CommandDialog`
on its defaults: a bare 48 px search row with a divider, 40 px rows inset
8 px with an inset active fill, the type dot in a 20 px icon slot, the type
name muted on the right (absent under a group heading), and a
`CommandFooter` of `Kbd` key hints. It finds and opens nodes only.

## The session store (`lib/session-store.ts`)

One record per thread, in the window once (#465, spec
`docs/superpowers/specs/2026-09-22-web-session-state-design.md`). Seven
principles hold it together:

1. **Every fact about a thread exists in the window once.** Name, state,
   waiting, runner, instance, model, effort, node, host: one record per
   session id, and every surface reads that record. The sidebar, the chat
   header and the composer show the same value at the same moment.
2. **The server is the truth, the window is a cache.** A change is: send →
   the server answers with the row → replace the record. An optimistic
   write is allowed but is always replaced by the answer; a refusal
   restores the previous record and the surface says why.
3. **The live channel updates records, never replaces them.** A
   `session_state` frame carries state, waiting and name; folding it in
   (`store.applyFrame`) leaves runner, instance and model as they were. No
   handler holds a copy of a session to hand back to a parent.
4. **Lists are derived, never stored.** "Threads of node X", "the shown
   thread", "the mounted threads", "the running count" are selectors over
   the records plus what is selected. A refetch fills records; it decides
   nothing.
5. **A draft is a thread.** No local draft map, no promotion bookkeeping;
   the record's `state` says `draft` until the first message.
6. **A component holds only what is its own.** `SessionChat` holds the
   transcript, the delta buffers, `sending`, the composer text and the
   working-row clock; the thread itself it reads from the store by id.
7. **Rules are held by scenario tests**
   (`test/session-store-scenarios.test.ts`), not by helper tests alone.

The store itself is a plain module, no React and no library:
`get`/`put`/`putMany`/`remove`/`removeMany`/`applyFrame`/`applyFrames`/`subscribe`/`snapshot`.
`put` keeps the existing reference when every field is equal and the map is
copied on write, so "the snapshot reference changed" means exactly
"something changed". A frame for an id this window never fetched creates a
record marked `partial` (no name -- absent, not `""`, so a frame from a
server older than that field never blanks a name a list already shows --
and no runner); the next `put`, the refetch that frame triggers, replaces
it whole.

**A partial record is not a thread.** `selectNodeThreads`,
`selectShownThread` and `selectMountedThreads` skip it: the snapshot on
connect carries every running or suspended session the caller can see,
hand-opened CLI sessions included, and one of those is neither a sidebar
sub-row nor a node's shown thread nor a mounted chat. `selectRunningCount`
does count it -- the footer says how many runs are going, wherever they
are. `SessionChat` renders nothing for one, and `api.ts`'s partial folds
(`foldIntoSession`) leave it alone.

**A closed node's records leave the store.** `closeNode` in `App.tsx`
drops every record anchored on the node it closes -- `selectNodeRecordIds`
picks them, `removeMany` drops them in one copy-on-write -- except the
thread currently shown, which closing its node does not close.

**Writing is the API's job, not the caller's** (`apps/web/src/api.ts`).
`bindSessionStore(store)` is called once, in `App.tsx`; after that
`fetchNodePersistentSessions` puts the list, `startSession` /
`startDraftThread` / `renamePersistentSession` / `closePersistentSession` /
`continueSession` / `fetchSession` put the row they get back,
`patchSessionModelEffort` and `patchSessionRunnerInstance` fold their two
fields into the record, and `deletePersistentSession` removes it. No caller
can forget, and no component hands a row to a parent.

**Reading is `useSessionStore`** (`lib/use-session-store.ts`), a
`useSyncExternalStore` over the selectors in `lib/session-selectors.ts`:
`selectSession`, `selectNodeThreads`, `selectShownThread`,
`selectMountedThreads`, `selectRunningCount`, `selectThreadsByNode` (the
sidebar's per-node map), `selectNodeSessionRows` (the Relace tab's rows)
and `selectLiveStates` (the store projected down to what a frame carries,
for Přehled's Relace card, the one surface that still fetches its own
list). Every selector is memoized per
store and **reference-stable while the store has not changed**: React
re-reads `getSnapshot` in its post-commit consistency check and
force-re-renders whenever the value differs by `Object.is`, so an inline
selector building a fresh object or array loops until React throws
"Maximum update depth exceeded". A new selector goes through `cached()` and
gets a reference-stability test in `test/session-store.test.ts`.

`cached()` is bounded: **one entry per selector key**, whatever the
arguments. Arguments that vary at runtime -- the open-node set, the shown
thread -- live in the entry's `variant`, not in the key, so switching
threads all day replaces one entry instead of leaving one behind per
switch; a variant miss recomputes and still hands back the previous array
when it holds the same rows, so a switch between two threads of one node
costs no remount. The one key that carries an argument is
`nodeThreads:<node>`, which the per-node map and the mount set read side by
side. An empty open-node set answers with the shared empty value and takes
no entry at all. `selectorCacheSize(store)` exists for the tests that hold
this bound.

## What `App.tsx` still owns

- **One `SessionsClient` for the app's lifetime.** `useState(() =>
  createSessionsClient({ autoConnect: false }))`, connected from an effect
  whose cleanup disconnects. Never create the client per render, and never
  connect inside the initializer: StrictMode runs initializers twice and a
  transport opened there has no cleanup, so the discarded client keeps a
  live socket delivering every frame twice.
- **The store itself**, created once next to the client and bound to it
  with `sessionsClient.onSessionStates(store.applyFrames)` -- the only
  place a frame is folded. A batch is one store write: the snapshot on
  connect arrives as one `session_states` frame and is folded in one
  notification, never session by session (every store write re-renders
  the app synchronously; one write per session made React throw #185
  after 50).
- **Selection**, not facts: `openNodeIds` and
  `requestedChatSessionByNode`. `openSessionChat(nodeId, sessionId?)`
  records the requested id and opens the node; `selectShownThread` picks
  the thread (requested id first, else the newest row of the first
  non-empty bucket `selectNodeThreads` orders). `closeNode` drops the
  closed node's records from the store, keeping the shown thread's.
- **`refreshNodeSessions(nodeId)`** (`lib/node-sessions-refresh.ts`,
  shared with the Relace tab), coalesced per node: a request while
  one is in flight sets a trailing flag instead of racing a second fetch.
  `lib/session-refresh-policy.ts` says when it runs: for the nodes just
  added to `openNodeIds` (closing a node fetches nothing), and for a node
  whose `session_state` frame names a session the store holds as a stub --
  a thread started anywhere else (Relace tab, node detail, another window)
  announces itself only through that frame, while a known thread's state,
  waiting and name arrive in the frame itself and need no REST round trip.
  It ends in the store's `putMany` (inside `api.ts`) and decides
  nothing about what is shown; a failure on the node currently selected
  lands on the node surface as `workspaceDetailError`.
  `test/web-session-refresh-policy.test.ts` pins the request count per
  action.
- **`handleNodeChanged(nodeId, change)`**, what a detail-pane action
  reports (`lib/graph-patch.ts` `NodeChange`): the node the server
  returned (`PATCH /nodes/:id`, `POST /nodes/:id/move`) becomes the
  detail -- the graph's and Práce's when both show it -- and patches its
  graph row (`patchGraphNode`); nothing returned (a file, an event, a
  responsibility, an attribute, a sync run) fetches the one node detail
  again; `graph` (edges, a move, sharing, an archive) reloads the graph
  (`graphNeedsReload`). `refetchAll` remains for a new organization only.
- **The change feed** (`lib/node-changes.ts`, fed by the live channel's
  `node_changed` frames; a reopen of the channel after a loss is a
  `reset`): a change to the node the view on screen shows refetches that
  detail, coalesced over 300 ms -- the other view's detail is marked
  stale and fetched when that view comes back; `DetailPane` reads the
  sync status again on a `files` change of its node while it is on
  screen, `use-file-editor` checks the open file's version,
  `use-sync-pending` refreshes the counter (at most once per 2 s);
  `lib/resources.ts` forgets a node's folder URL, access and access
  requests on its `node` change, and every per-node answer plus the actor
  registry on a reset. The actor and runner registries are forgotten on a
  window focus too. The detail, sync-status and editor polls are 60 s
  fallbacks (`FALLBACK_POLL_MS`, `lib/poll-policy.ts`) for a dropped frame.
- **A resource that failed** shows its error and asks again after
  `ERROR_RETRY_MS` (15 s); an invalidation during a flight starts a fresh
  load (`lib/resource.ts`, `lib/use-resource.ts`).
- **One request where the server can answer a list** (client traffic
  contract, rule 6): the Relace tab's resume-info (`POST
  /sessions/resume-info`), a responsibility reorder (`POST
  /responsibilities/reorder`), and the open-file poll's version check
  (`GET /nodes/:id/file?version_only=1`, the hash alone, no content on the
  wire).
- **`registerSessionStarted`**, the single entry point for every
  `onSessionStarted` call site (Práce's `NewTaskButton`, Graf's
  `DetailPane`, the sidebar `+`, the Relace tab's "Navázat na handoff"):
  `store.put(session)` plus `requestChatSession`. Requesting it is what
  makes it stick -- the pick re-runs the moment the new record lands, so
  without the requested id a node that already had a thread open snapped
  straight back to it.

Threading: `App.tsx` → `Sidebar.tsx` (`workspaceThreadsByNode`,
`workspaceActiveSessionId`, `onWorkspaceOpenSessionChat`,
`onWorkspaceNewTask`, `onWorkspaceRenameTask`, `onWorkspaceCloseTask`) →
`WorkspaceNodeList.tsx`; `App.tsx` → `WorkspaceView.tsx` / graph
`DetailPane` (`onSessionStarted`, `onOpenChat`) → `DetailPaneBody` →
`NewTaskButton` / `SessionsSection`. The graph view has no chat surface of
its own; its callbacks route through `openSessionChat`, which switches to
Práce.

## The sessions client (`lib/sessions-client.ts`)

One typed client, two transports behind one `Transport` interface:

- **Tauri**: invokes `sessions_connect` / `sessions_send` /
  `sessions_disconnect` and listens for `session-event` and
  `session-connection`. The socket lives in Rust; the webview never holds
  the bearer. A command that rejects is never swallowed (#590): the
  transport logs it, reports `reconnecting` with the rejection as the
  reason, and retries `sessions_connect` with the same 1 s -> 30 s backoff
  until it succeeds; a frame whose `sessions_send` failed waits for that
  success (a failed subscribe is cancelled and resubscribed on the next
  `open`, like any subscribe that a drop interrupted). Each `connect` and
  `disconnect` bumps a generation, so a superseded connect (StrictMode)
  leaves no second pair of listeners. Every `sessions_connect` replaces
  Rust's socket, so the transport never asks for one it does not need:
  `reconnect()` is a no-op while open or while a connect is in flight,
  and a `sessions_send` that fails during an in-flight connect waits for
  it instead of scheduling another. An `open` while already open means a
  new socket: the client fails the old socket's requests and resubscribes
  every session.
- **Vite dev**: `createDirectWsTransport` opens a real `WebSocket` against
  `/api/sessions/ws`. `vite.config.ts` proxies it with `ws: true` and a
  `proxyReqWs` handler that injects the bearer, so the token still never
  reaches client JS. Reconnect with doubling backoff (`nextBackoffMs`) is
  reimplemented here. `send` queues a frame until `onopen`; the first
  `subscribe()` always races the handshake.

Client rules:

- The client tracks the channel's state (`connectionState()`: status,
  reason, since when; `reconnecting` from `connect()` until the first
  `open`) and `reconnect()` retries now. `useLiveChannel` turns it into
  `down` once the channel stays out of `open` for `LIVE_CHANNEL_GRACE_MS`
  (3 s, `lib/live-channel.ts`): `SessionChat` then shows
  `LiveChannelNotice` (status, reason, Reconnect) in place of the loading
  line, or above a loaded conversation, and the footer shows a `live`
  pill that reconnects on click. A parked subscribe loads the replay by
  itself once the channel opens.

- Every request frame carries an id the server echoes; the caller awaits
  the reply. A request is delivered once, or reported as failed and never
  sent afterwards (#496):
  - an unanswered request rejects on `REQUEST_TIMEOUT_MS` (30 s) and its
    frame is cancelled out of the transport's queue (`Transport.cancel`,
    in Tauri `sessions_cancel` on the Rust outbox), so a message that
    waited out a reconnect never reaches the agent after the chat showed
    the error, and sending it again delivers it once;
  - a `message` or `continue` on the wire (sent on an open connection, or
    flushed by the open that followed) has no timeout: the server may take
    longer than 30 s (a start waiting for the lifecycle lock, a
    redelivery waiting for a run to end), and reporting it failed while it
    is still delivered is what made a resend reach the agent twice. Its
    reply or a drop settles it;
  - when an open connection drops, every request already sent rejects at
    once (`disconnected: ...`), since its reply cannot come on the next
    connection; a request sent while the connection is down stays queued
    until the next open or its timeout. A request that was on the wire at
    the drop may or may not have reached the server; it is never resent;
  - a subscribe never goes out while the connection is down, has no
    timeout while it waits for it and survives a drop: each open sends one
    subscribe per wanted session and settles every caller waiting on it,
    so a first load that completes after a reconnect shows no load error;
  - `disconnect()` rejects everything still outstanding.
- The client tracks the highest `seq` seen **per session** from `event`
  frames only. `delta` frames carry no `seq` and are never persisted, so
  they never move it.
- Every time the transport reports `open`, the client subscribes every
  still-wanted session once, after a drop with `after: <last seq>`.
  The server's replay fills exactly that gap: nothing lost, nothing
  re-delivered.
- `session_state` frames and the one `session_states` snapshot frame on
  connect go to one global listener set (`onSessionStates`, `Set`-backed so
  several listeners coexist), always as a batch: the snapshot is one call,
  a later change a call with one entry. The server fans them to every
  connection that can see the session, subscription or not.
- Surface: `subscribe` / `unsubscribe` / `message` / `answer` / `interrupt`
  / `continueSession` / `close`, plus `onEvents` / `onDelta` /
  `onSessionStates` / `onConnectionStatus`.

`test/sessions-client.test.ts` drives the direct transport against a fake
`ws` server (reply correlation, ordering, resubscribe-with-`after` across a
forced drop, deltas not moving the seq), and over an in-memory socket with
mocked timers the #496 rules (timeout during an outage, drop in flight,
subscribe across a long outage, a message on the wire past the timeout). The Tauri transport has no runtime
to test against here.

## Event rendering

`SessionChat` gets the whole log over the socket: `subscribe(id, 0)` makes
the server replay the persisted events and then stream. There is no REST
backfill. `onEvents` hands over a batch (a replay page, or one live
event) and the chat merges it by `seq` in one pass (`insertManyBySeq`),
which also deduplicates a replay against a frame that raced it.

- `lib/session-chat.ts` mirrors the server's `CanonicalEvent` union by hand.
  `domain/runner/types.ts` is server-only on purpose, the same boundary
  `shared/api-types.ts` keeps. Change one, change the other.
- **Live run**: `run_started` sets `liveRunId`, `run_ended` clears it. The
  envelope carries no `run_id`, so the component tracks it from those two
  payloads.
- **Rows, not events.** `deriveTranscriptRows(events, liveRunId)`
  (`lib/session-chat.ts`) turns the seq-ordered log into `TranscriptRow`s:
  `prompt` and `answer` render at full weight (`Message`); an
  `assistant_message` with `command` is a `command_output` row instead
  (see "The / menu"); every
  `reasoning`, `tool_call` and `file_change` between two answers of one run
  folds into one `activity` row; `question`, `compaction` (`Checkpoint`),
  `handoff` ("Summary saved") and `error` keep a small marker; a
  `run_ended` is nothing for `completed` and `suspended` (the ordinary
  ends), a neutral `interrupted` row for `interrupted`, and a `run_ended`
  row (`runEndedText(reason, t)`, one message per reason) in the danger
  colour for `error`, `limit` and `host_lost`. Rows carry codes, never
  text; a `run_started` with `resume: "handoff"` is a
  `resumed_from_handoff` marker (the agent continued from a handoff, not the
  live conversation); every other `run_started`,
  `state_changed` and `context_usage` render nothing. `collapseToolCalls` runs inside, so a
  `started` and its `completed`/`failed` are one item. A `tool_call`
  with `parent_tool_use_id` (a subagent's call) is no item of its own: it
  lands in `subcalls` of the main agent's Task call it names, and
  `ToolStep` renders it indented under that call, so the live group's
  running Task shows what its subagent is doing. It counts in no
  activity sentence.
- **The activity group** (`ActivityGroupRow`) is a `ChainOfThought` whose
  header is `activitySummary(items, t)`: a list of counts, each a plural
  key of `chat` `activity.*` ("Read 3 files · edited 1 · 2 commands ·
  thought for 12 s"; the
  seconds are `reasoningSeconds(items)`, the reasoning blocks' `duration_ms`
  added up and rounded, at least 1 s when there is any), a single call's own
  title, the danger colour with the failed count when a call failed. The
  verb table (`TOOL_VERBS`) covers Claude's tool names; anything else shows
  as "N × <tool>". Expanded, one `ChainOfThoughtStep` per item with the
  `Tool` card inside. Open or closed is the **thread's**, not the
  group's: `SessionChat` holds one value per thread and a click on any
  group's header sets it for every group, the ones a later turn or the
  live run adds included; nothing opens or closes on its own. Until the
  first click the thread is closed, the live run's trailing group
  (`live: true`) too, which still shows its shimmering summary header.
  The value is stored only once clicked, under the workspace-scoped key
  `chatActivityOpen` (`loadActivityOpen`/`saveActivityOpen` in
  `lib/settings.ts`): `[threadId, open][]`, the most recently set last,
  capped at `ACTIVITY_OPEN_CAP` (200) so the oldest drop off. It survives a
  thread switch, a view switch and an app restart. A single call's own
  input and output inside an open group still expand one at a time, per
  mount. `live` needs a turn in flight (`turnInFlight`), not just the
  live run: after `turn_ended` (a Stop mid-tool or mid-reasoning
  included) the run is idle and no group looks live.
- **The working row** (`WorkingRow`, `workingPhase`): while a turn is in
  flight (`turnInFlight`: the live run's `user_message`s, counted from its
  `run_started` plus the `carried_messages` that event names, outnumber
  what its `turn_ended`s answered (`consumed_messages`); the run start
  alone opens no turn, so a thread started by Navázat or a resume waits
  idle for its first message) or a send is in flight (`sentAt`), and
  neither streaming text nor a running tool is on screen, a `Loader` with
  `workingLabel(phase, t)`: "Starting…" (until `run_started`), "Thinking…"
  (until the first delta or tool) or "Continuing…" (after a tool finished)
  and a seconds counter.
  Rule 2 of the v2 spec: a turn in flight with an empty transcript end is
  a bug. Between turns nothing shows: the run is alive only to take the
  next message, and the composer's stop button and Escape apply to a turn
  in flight only (`turnActive`), never to the idle run.
- **Deltas**: two `DeltaBuffers` keyed by `run_id`, one for `channel:
  "text"`, one for `channel: "reasoning"`. Each is cleared by its own
  persisted event (`assistant_message` / `reasoning`) and both on
  `turn_ended` and `run_ended` (`deltaBuffersAfter`): text streamed and
  never finalized (a Stop mid-answer) ends with its turn and never
  prefixes the next answer. The persisted event is the record; the delta
  is only its live preview. Frames are coalesced first
  (`createDeltaCoalescer`): buffered per (run, channel) and flushed once
  per `requestAnimationFrame`, so a burst costs one render; `run_ended`
  flushes, `turn_ended` drops the run's pending frames, unmount clears. The desktop
  bridge forwards frames unchanged.
- **AI Elements** supply the transcript chrome under
  `src/components/ai-elements/` (`conversation`, `message`, `reasoning`,
  `tool` + `code-block`, `confirmation`, `question`, `prompt-input`,
  `shimmer`, `checkpoint`, `loader`, `chain-of-thought`, `context`), pulled with
  `npx ai-elements@latest add <name>`; each file
  keeps its Apache-2.0 header naming the upstream version so a later `add`
  reads as a diff. shadcn/ui primitives live under `src/components/ui`
  (`components.json`, style `radix-nova`, `cn` in `src/lib/utils.ts`).
- **No `ai` package.** Every type the copied files imported from it is
  replaced by a narrower local type matching this app's own event shapes
  (`MessageRole`; `Confirmation`'s two states `requested | responded`;
  `ToolHeader` / `ToolInput` / `ToolOutput` typed against `ToolCallStatus`
  and plain strings, since `ToolCallEvent.payload` is serialized
  server-side). `prompt-input.tsx` carries only the composer shell and the
  `PromptInputSelect*` pieces; attachments, screenshots, sources and tabs
  are not part of it. `conversation.tsx` has no download feature.
- **Token bridge, not a restyle.** shadcn's `--background`, `--foreground`,
  `--muted`, … are defined in `index.css` inside the existing
  `html[data-theme="dark"]` / `html[data-theme="light"]` blocks, each as a
  `var(--color-*)` reference. Portuni's palette is the only place a colour
  is defined; the `@theme inline` block only remaps `--color-background`
  and friends onto it. `@custom-variant dark` targets `[data-theme="dark"]`,
  never a `.dark` class, so the copied components' `dark:` variants apply.
- **Streamdown plugins are lazy.** `useStreamdownPlugins`
  (`lib/streamdown-plugins.ts`) loads cjk, math, mermaid and the code
  highlighter through one cached `Promise.all`; Streamdown renders plain
  markdown with `plugins` undefined, so the transcript never waits for
  them. The code plugin is our own `lib/streamdown-code.ts` over
  `shiki/core` with a curated language list, because `@streamdown/code`
  pulls every shiki grammar into the bundle. Add a language there, not by
  swapping the plugin.
- Reasoning uses the kit's `Reasoning` with `isStreaming`; the streamed
  block at the transcript end is controlled by the thread's activity
  state (closed: its header only), and the kit's own open-on-stream-start
  and close-on-stream-end are off whenever `open` is passed. A historical
  block passes its `duration_ms` as the kit's `duration` (seconds). The
  kit's default trigger text comes from `chat` `reasoning.*` ("Thinking…" /
  "Thought for N s" / "Thought for a few seconds" without a duration).
- **Kit texts are the catalog's.** Every default text of the copied AI
  Elements (empty state, tool status badge and headings, submit/stop,
  branch buttons, loader title, context usage rows) reads `chat`, and
  every Streamdown gets `translations` from `useStreamdownTranslations`
  (`lib/streamdown-translations.ts`, `chat` `streamdown.*`). The agent's
  output (answers, reasoning, tool input and output, its question
  options) carries `translate="no"`.
- `react-markdown` / `remark-gfm` stay for `MarkdownPreview` (file
  preview), unrelated to the chat.
- Bundle rule: the whole kit (radix, shiki, motion, streamdown) must stay
  out of the startup chunk. Check `npm --prefix apps/web run build`'s main
  entry size when touching these imports.

## Thread actions

- **New thread**: `NewTaskButton` (`DetailPane.files.tsx`) and the sidebar
  `+` call `startDraftThread(nodeId)` (`POST /sessions` with the node id and nothing else),
  which returns a draft. One click, no dialog, no required field. The
  draft's composer has focus; its first message is what starts a run.
- **First message** names the thread server-side from its first line;
  `lib/session-chat.ts`'s `threadNameFromFirstMessage` is the web's copy of
  the same function for optimistic display. A rename always goes to the
  server (`workspaceRenameTask` in the sidebar, `saveRename` in the chat
  header, both `POST /sessions/:id/rename`), a draft included: since #463
  the node's session list carries the caller's drafts, so an in-memory
  rename would be undone by the next refetch. The sidebar's rename writes
  the new name optimistically and puts the previous record back when the
  call is refused, with the reason on the node surface
  (`workspaceDetailError`).
- **Composer text** belongs to the session, not the component:
  `lib/session-drafts.ts`'s `sessionDrafts` keeps it per session id, in
  memory, for the life of the window.
- **Stop**: while a run is live the composer's `PromptInputSubmit` is the
  stop control (`status="streaming"`, `onStop` → `interrupt`), and Esc in
  the textarea does the same. Both are no-ops when nothing is live.
- **Composer state**: disabled when the thread is archived
  (`threadAcceptsMessages`), while a question is open (`isWaiting`), or
  when the transcript is on another device. A suspended or closed thread
  keeps the composer enabled (#498), because sending is what resumes it;
  the placeholder is `composerStatePlaceholder` ("Relace je uzavřená." only
  for archived). A suspended thread
  and shows a dismissible notice bar instead (`noticeDismissed`, reset
  whenever a new run starts).
- **Question**: the latest `question` event renders as
  `QuestionConfirmation` above the composer while `isWaiting`; answers go
  through `sessionsClient.answer`. An approval renders as `Confirmation`,
  an input question (options per dotaz and free text, #594) as the
  `Question` form: one `QuestionOptions` group per dotaz with its own
  `selectionMode` (the one change against upstream), option values
  `askOptionValue(index, label)` so the same label in two dotazy stays
  apart, picks kept as `AskPicks` and sent through `askAnswer`; Enter in
  the textarea sends, Shift+Enter breaks the line. `approvalChoices(options, t)`: the
  default pair's labels are `chat` `approval.yes`/`no`, its values stay
  `true`/`false`; the agent's own options are shown and sent unchanged,
  and no React `key` carries translated text.
- **Close**: every surface that closes a thread -- the sidebar's `×` in
  Uzly (`TaskRow`) and in Stav (`TaskList`), Uzavřít in the chat header
  (`SessionChat`) and on the Relace row (`DetailPane.sessions.tsx`) -- asks
  `lib/session-views.ts`'s `threadCloseAction(state)` what it does (#506):
  `delete` for a draft, `close` for running and suspended, nothing (no
  control) for closed and archived. `close` is Uzavřít with no dialog
  (#498): a closed thread reopens by writing into it, so only an unfinished
  turn can be lost, the same as with Stop. `delete`
  has one implementation, `api.ts`'s `deleteDraftSession`: no dialog, the
  record leaves the store at once (so the row leaves every selector and a
  chat showing the draft closes), then `DELETE /sessions/:id`. The Relace
  tab also drops the row from its own fetched list.
- **Continue**: "Pokračovat v nové session" (chat header: any thread but
  a draft, `threadCanContinue`, hidden while the transcript is elsewhere;
  Relace row: closed or archived, `sessionRowContinues`) calls
  `continueSession`; the caller hands the returned session to
  `registerSessionStarted`, which puts the record, makes it the node's
  requested thread and drops the node's `openedClosedChatByNode` entry --
  a closed source thread stays closed and would otherwise stay pinned as
  the shown thread.
- **A closed thread** (#498) is not in the Práce sidebar
  (`isChatSessionState`), but Relace's Otevřít chat shows it: `App.tsx`
  records it in `openedClosedChatByNode` when the record is closed at the
  click, and `selectShownThread`/`selectMountedThreads` show a closed
  thread only when it is that one. Writing into it reopens it; once it is
  live the entry is dropped, so a later Uzavřít takes it off the surface
  the way closing any thread does.

## The composer's rows

Two rows under the textarea, inside the composer's border
(`PromptInputFooter` as a column).

**Row 1 -- the run's choices; send/stop.** The model `Select` lists
`GET /runners/:runner/models?instance=` for `session.runner ?? "claude"`
and the thread's instance (the account's own list). The effort
`Select` appears only when the selected model's `supportsEffort` is true
and offers that model's own `effortLevels`; its title says it applies from
the next run. Without a thread model the picker reads "Default: <model>"
and the effort picker "Effort: <level> (default)", from
`fetchRunnerDefaults(runner, instance_id, session.model)` (`GET
/runners/:runner/defaults`, asked again when any of the three changes);
the tooltip says where the value comes from (`defaultSourceText`), and
the effort picker shows when the default model's row supports effort.
Both are gated on `access.canResume` and both call
`patchSessionModelEffort` over an optimistic `store.put`, which the
server's answer replaces and a refusal undoes ("Model se nepodařilo
uložit: …"). `SessionSummary` carries `model` and `effort`, so no second
fetch is needed.

**Row 2 -- where it runs, dimmer.** `runner · instance ▾ · host`. The
`Select` (`lib/runner-picker.ts`: `runnerPickerGroups`,
`encodeRunnerChoice`/`decodeRunnerChoice`, `runnerChoiceLabel`) lists every
logged-in runner from `GET /runners` as a group, its own default instance
first and every `GET /runners/instances` entry of it after; the draft's
initial value -- what the organisation's default resolved to at creation
-- is marked "(výchozí)". It is enabled only while the record's `state`
is `draft`; a promoted thread renders the pair as a plain label, and a draft
whose row carries no runner reads "Žádný runner není přihlášený". A change
calls `patchSessionRunnerInstance` (`PATCH /sessions/:id`, central in a
team workspace; 409 `SESSION_NOT_DRAFT` once promoted). The host is
`hostDisplayName(session)`, a label, hidden when unknown.

## The / menu

A `/` at the start of the message opens a menu above the composer
(`components/SlashCommandMenu.tsx`; the pure part is `lib/slash-menu.ts`,
tested in `test/web-slash-menu.test.ts`). It stays open while the message
is only a command name (`slashQuery`: no whitespace yet) and until Esc,
which holds for that exact text. Groups, in order: **Portuni** (the
header's thread actions under the header's own conditions,
`portuniSlashActions`: Přejmenovat, Předat, Pokračovat v nové session,
Uzavřít), **CLI commands** and **skills** (`kind` of each row of `GET
/runners/:runner/capabilities`). Typing filters every group (a command's
aliases count, so `/cost` finds `/usage`), a prefix of the name or label
first, then a match inside it; an empty group is not shown, and a runner
without commands shows only Portuni's. The highlight starts on the best
match, a runner's command before Portuni's at the same rank
(`initialSlashHighlight`). A Portuni action that acts at once (Předat,
Pokračovat, Uzavřít, which deletes a draft) gets it only when the query
names it in full (its id, or its whole label without spaces), so a
half-typed `/c` on the way to `/compact` never leaves Enter on it, also
while the runner's list is loading, after a failed probe, or for a
runner that cannot tell; with only such rows matching nothing is
highlighted and Enter and Tab do nothing. A bare `/` starts on the first
row that may carry it. Up/Down move the highlight (typing starts it
over), Tab chooses, Enter
chooses too except on a runner's command typed out in full, which it
sends as it is (`slashEnterSends`), Esc closes; with nothing matching,
Enter sends as usual. A CLI command or skill goes into the composer as
`/<name> ` for its arguments and is sent as an ordinary message; a
Portuni row clears the composer and runs its action. Esc with the menu
open only closes the menu; it never stops a turn.

The list is the window's `runnerCapabilities` resource
(`lib/runner-resources.ts`), keyed by runner and instance like the models,
and read the first time the menu opens in a chat (not on mount). When the
menu opens on an answer older than `CAPABILITIES_REFRESH_MS` (10 min; one
without a probe after `CAPABILITIES_RETRY_MS`, 1 min),
`refreshRunnerCapabilities` reads it again and keeps the older list on
screen until the new one arrives (`capabilitiesNeedRefresh`).

An `assistant_message` with `payload.command` is a `command_output` row:
a small system line ("Output of /context", in the danger colour when the
command failed or did not run; without a name "Command output") over the
text in a quiet box, never a reply bubble.

## No access echo

There is none, since #457: a thread is its owner's, so every thread the app
can list is the caller's own and the state alone decides which control is
offered. `sessionRowAccess` and the `canManage`/`meId` props that fed it are
gone from `lib/session-views.ts`, `SessionChat`, `DetailPane.sessions` and
`OverviewView`; `sortInboxSessions(running, suspended)` and
`overviewCounters(running, suspended, attention, unsynced)` take no identity
either, because `GET /overview` already filtered by owner. `useMe()` is left
for the node sharing UI. The server remains the gate; a refused action
surfaces its own error.

Two chip wordings exist on purpose: `sessionRowChip` (compact rows:
Hotovo / Archiv) and `sessionStatusChip` (chat header: Uzavřeno /
Archivováno). "Čeká na mě" overrides "Běží" in both whenever
`waiting_since` is set.

## Language: boot and namespaces

The UI's text comes from one catalog shared with the server,
`apps/server/shared/i18n/` (spec:
`docs/superpowers/specs/2026-09-25-localization-design.md`). The terms a
message may use are fixed in its `glossary.md`; translator notes are in
`locales/_notes.json`.

- **One instance, one config.** `createI18n()` (`shared/i18n/create.ts`)
  builds every instance. The web's (`apps/web/src/i18n.ts`) bundles
  English `common` into the main chunk and loads every other language and
  namespace through `i18next-resources-to-backend` over an
  `import.meta.glob` of `locales/*/*.json` (one small chunk per file;
  `server` and `desktop` are excluded). `react.useSuspense` is off and
  `bindI18nStore: "added"` re-renders when a bundle arrives. The server's
  instance (`shared/i18n/server.ts`) bundles everything, inits
  synchronously, escapes values and is only ever read through
  `getFixedT(locale, ns)`; it never changes language, so concurrent
  requests in different languages cannot leak into each other.
- **Boot.** `main.tsx` awaits `bootI18n()` before `createRoot`: the
  language is this window's cache `portuni:<ws_id>:locale`, else the first
  supported primary subtag of `navigator.languages`, else `en`
  (`lib/locale.ts`, `resolveBootLocale`); `common` and `errors` of that
  language (and of English, the fallback) are loaded and
  `<html lang>` is set before anything renders. A failed catalog load
  still renders, falling back to the bundled English `common`.
- **The account's language (#538).** `users.locale` (`"en" | "cs" |
  NULL`) is the source of truth. After `/me` answers, `syncAccountLocale`
  (`i18n.ts`, decision in `lib/locale.ts` `accountLocaleSwitch`) writes the
  window cache and calls `changeLanguage` when the account's value differs;
  `NULL` keeps the resolved language and is never written back. Settings ›
  Účet has the picker: `PATCH /me` with `{ locale }`, then `applyUiLocale`
  (cache, `changeLanguage`, `<html lang>`); the dev-only pseudo-locale
  applies to the window alone and is never sent. Session requests that
  cause text for a person (`POST /sessions`, the `message` and `continue`
  frames, Předat) carry `locale: requestLocale()` -- the UI language, or
  `en` under pseudo.
- **Namespaces follow the lazy chunks.** A lazy component that needs its
  own namespace is created with `lazyWithNamespaces(() => import("./X"),
  ["x"])`, which loads the chunk and the namespace together
  (`GraphView` → `graph`, `SessionChat` → `chat` -- the AI Elements kit
  lives only in that chunk, so its texts load with it -- `DetailPane` → `node`
  and `files`, in both `App.tsx` and `WorkspaceView.tsx`; `SyncOverview`
  in `App.tsx` and Settings › Sync (`SyncSection`) → `files`;
  `SettingsPage` → `settings`, and `DetailPane` loads `settings` too, since
  its access request control and list come from `AccessRequests.tsx`,
  which reads `settings`). A `Record` of
  selectors at module level passes `{ ns: "<namespace>" }` on each call:
  the extractor cannot infer the namespace from a `t` parameter.
- **Refusals are codes.** The Files tab's plan, drag and folder-action
  helpers (`lib/file-plan.ts`, `lib/file-drag.ts`, `lib/new-file-menu.ts`)
  return a `PlanReason` (`{ code, name? }`), never text;
  `planReasonText(reason, t)` renders it from `files` `plan_reason.*`.
  A folder's sync dot carries a `FolderSyncState` (`folderSyncTitle`), the
  sync-run line and the remote watcher line take `t` (`summarizeSyncRun`,
  `remoteWatchLine`), and a watcher's `last_error` is a placeholder value.
- **Shared labels and enums.** A label shown on several surfaces lives
  in the catalog once: the POPP node types in `common` `node_type.*`
  through `lib/node-type-labels.ts` (`nodeTypeLabel(type, t)`), the
  thread states in `common` `thread.state.*` through
  `lib/session-views.ts`. An enum reaches its keys through a complete
  `Record<Enum, (t) => string>` of literal selectors, never a key built
  from the value. A pure helper in `lib/` that returns text takes `t` as a
  parameter, so the server's `node:test` runner tests it with the English
  catalog. Counts are plural keys; no hand-written Czech plural remains.
- **Typed keys.** Call sites use the selector form
  `t(($) => $.composer.send)`. `shared/i18n/types/resources.d.ts` is
  generated from the English catalog by `npm run i18n:types`;
  `types/i18next.d.ts` sets `enableSelector: "optimize"` and is included
  by both the root and the web `tsconfig.json`.
- **Pseudo-locale.** A dev build accepts `pseudo` in the window cache: the
  English catalog through a postProcessor that wraps each message in
  `⟦…⟧`, adds diacritics and pads it by 35 %, leaving `{{placeholders}}`
  and `<Trans>` tags intact.
- **Catalog HMR.** Vite answers an edited JSON module with a full page
  reload. The `portuni-i18n-hmr` plugin (`vite.config.ts`) sends the new
  file on a `portuni:i18n-update` event instead, and `i18n.ts` swaps the
  bundle in place.
- **Gate.** `npm run i18n:check` (`scripts/i18n-check.sh`, in
  `scripts/agent-gate.sh` and `ci.yml`) fails on stale key types, a
  missing or empty Czech value (plural forms included), an unused key,
  source keys that differ from the English catalog (`extract --ci
  --dry-run`), a hardcoded string in JSX text or a `title`/`placeholder`/
  `aria-label`/`alt`/`label` attribute on any element or component
  (`lint`, `acceptedTags: "all"`) or a concatenated translation, and Czech diacritics in `apps/web/src`, `apps/desktop/src` or
  `apps/server` outside comments, `locales/`, the glossary, the generated
  key types and the pseudo-locale's accent map
  (`scripts/check-ui-text.mjs`). `test/i18n-catalog.test.ts` checks that placeholders and
  tags match between `en` and `cs` and that every Czech plural renders its
  own form for 1, 2, 5 and 1.5.
- **Formatting.** A date, time, number, token count or sort order that
  stands alone (a table cell, a chip, the date picker) goes through
  `lib/format.ts` (`formatDate`, `formatDateTime`, `formatRelative`,
  `formatNumber`, `formatTokens`, `compareText`, `weekInfo`, plus the
  date picker's `formatMonthYear` and `weekdayNames`) with the UI
  language from `useLocale()` (`lib/use-locale.ts`); each caches its
  `Intl` instance per locale and options. A server timestamp
  (`YYYY-MM-DD HH:MM:SS`, UTC) is parsed by `parseServerTimestamp` and
  nowhere else. No component formats with a hardcoded `"cs-CZ"` or sorts
  with `localeCompare(..., "cs")`. The date picker's first weekday comes
  from `Intl.Locale#getWeekInfo`, falling back to Monday for `cs` and
  Sunday for `en`.
- **Errors.** A caught error is shown through `displayError(e)`
  (`src/errors.ts`), never `String(e)` or `e.message`: the server's
  `{ error, code, params? }` becomes an `ApiError` (`parseApiError`, used by
  `throwForStatus`, `lib/central.ts` and the live channel's error frames),
  and `errorText` (`lib/api-error.ts`, pure, takes `t`) renders
  `errors:<code>` through a complete `Record` over the server's
  `ERROR_CODES` plus the web's own (`SYNC_AGENT_DOWN`, `REQUEST_TIMEOUT`,
  `DISCONNECTED`). A code this build does not know shows `errors:UNKNOWN`
  with the request id; an error with no code (a network failure, a Tauri
  command's string) `errors:UNKNOWN_DETAIL` with its raw text.
- **One copy of i18next.** It is installed in the root `node_modules`
  only; `apps/web/.npmrc` (`legacy-peer-deps`) keeps npm from adding a
  second one for `react-i18next`'s peer, so the root is installed before
  `apps/web`.

## Helpers and tests

Pure helpers live in `lib/session-chat.ts` (event types, chip, delta
buffers and the coalescer, `collapseToolCalls`, `deriveTranscriptRows`,
`activitySummary`, `workingPhase`,
`threadNameFromFirstMessage`), `lib/session-views.ts` (row chip, access
echo, live overlay, inbox ordering, `pickOpenChatSession`,
`requestChatSession`, `isThreadSession`, `nodeRowActive`),
`lib/session-store.ts` and `lib/session-selectors.ts` (the store and its
selectors), `lib/workspace-list.ts` (the node dot, the Stav
grouping), `lib/runner-picker.ts` (composer row 2) and
`lib/context-ring.ts` (the ring). All are dependency-free and run under
the server's `node:test` runner (`test/session-chat-helpers.test.ts`,
`test/session-views-helpers.test.ts`, `test/session-store.test.ts`,
`test/session-store-scenarios.test.ts`, `test/workspace-list-helpers.test.ts`,
`test/runner-picker.test.ts`, `test/context-ring.test.ts`); `apps/web` has
no test runner of its own. New logic that can be pure goes there first.

## Known gaps

- The activity sentence's verb table covers Claude's tool names; another
  runner's tools show as "N × <tool>" until they are added.
- The ring's `max` is unknown until the runner's first `result`; until
  then it shows a bare count.
- The palette finds nodes only; actions ("Nový uzel", "Nový úkol v…") are
  a later group.

## See also

- [`sessions-and-runner.md`](./sessions-and-runner.md) — session rows,
  runs, promotion, suspend and resume, the live channel server side.
- [`desktop-shell.md`](./desktop-shell.md) — the Rust WebSocket bridge and
  per-window events.
- `docs/superpowers/specs/2026-09-15-task-surface-design.md` — the layout
  and lifecycle rules this implements.
- `docs/superpowers/specs/2026-09-12-runner-and-session-design.md` — the
  runner and session model.

## Shown thread and the selected node

The pane Práce shows is `shownChatSessionId(selectedNodeId, openSession)`
(`apps/web/src/lib/session-views.ts`): the shown thread only while it is
chat-eligible and anchored on the selected node. On a node whose threads
this window has not fetched yet the store has no record for it, so nothing
is shown meanwhile -- a click never reads as ignored -- and a failed
refetch lands on the node surface as an error (`workspaceDetailError`)
instead of a silent null. The chat header carries
the same icon actions as a Relace row (rename, Pokračovat v nové session,
Uzavřít behind a separator); rename is inline, Enter saves, Escape cancels.
