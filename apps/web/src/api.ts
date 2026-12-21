import type {
  GraphPayload,
  NodeDetail,
  NodeMirrorResponse,
  DetailResponsibility,
  DetailDataSource,
  DetailTool,
  SyncStatusResponse,
  SyncRunResponse,
  SyncPendingResponse,
  SyncHealthResponse,
  SyncWatchResponse,
  SyncJobSummary,
  DetailFile,
  FileContentResponse,
  PreviewAssetResponse,
  NodeAccessResponse,
  NodeAccessEntryInput,
  AccessRequest,
  AccessRequestStatus,
  DirectoryGroup,
  AccountUser,
  UserAdmin,
  SessionState,
  SessionSummary,
  SessionResumeInfo,
  SessionContextInfo,
  SessionContextPart,
  SessionMcpAction,
  SessionMcpInfo,
  SessionRunRow,
  OverviewPayload,
} from "./types";
import { apiFetch } from "./lib/backend-url";
import { requestLocale } from "./lib/locale";
import type { Locale } from "../../server/shared/i18n/config";
import { isCentralMode } from "./lib/data-mode";
import type { MoveTarget } from "./lib/file-plan";
import type { SessionStore } from "./lib/session-store";
import { parseHandoffRefusal } from "./lib/handoff-refusal";
import { ApiError, ClientError, parseApiError } from "./lib/api-error";

// The window's session store (#465, spec
// docs/superpowers/specs/2026-09-22-web-session-state-design.md, "Writing"):
// every REST answer that carries a session row is written here by the API
// function itself, so no caller can forget and no surface has to hand a row
// on to anyone. App.tsx binds the store it created once, at app start; until
// then (and in the node tests that exercise a single function) the writes are
// no-ops.
let sessionStore: SessionStore | null = null;

export function bindSessionStore(store: SessionStore | null): void {
  sessionStore = store;
}

// A response that carries only part of a row (the model/effort and
// runner/instance patches, GET /sessions/:id without the two derived fields)
// is folded into the record that is there, never guessed into a whole row:
// the store's record is the only copy, so a fold that invented a name or a
// state would be the copy going stale in one step.
function foldIntoSession(id: string, patch: Record<string, unknown>): void {
  const existing = sessionStore?.get(id);
  // A record known only from a live frame is not a row to fold into: it has
  // no name and no runner, and the refetch that frame triggered replaces it
  // whole in a moment.
  if (!existing || existing.partial) return;
  sessionStore?.put({ ...existing, ...patch });
}

// User shape returned by GET /users. Used by the Actors page to pick a
// user_id when creating/editing a real (non-placeholder) person actor.
export type User = {
  id: string;
  email: string;
  name: string;
};

// GET /users was raised to the "manage" scope (node-sharing owner picker).
// Read-scope callers (e.g. ActorModal's user_id dropdown) can't save an
// owner anyway, so a 403 here degrades silently to an empty list instead
// of surfacing an error banner.
export async function fetchUsers(): Promise<User[]> {
  const res = await apiFetch("/users");
  if (res.status === 403) return [];
  await throwForStatus(res, "users");
  return readJson(res);
}

// Actor shape returned by GET /actors. Mirrors the DB row; separate from
// NodeDetail's assignee shape (which is narrower – just id/name/type).
// Actors are global (cross-organizational) – no org_id field. No
// description field either – what an actor does is defined by their
// responsibilities on specific nodes, not a generic role blurb.
export type Actor = {
  id: string;
  type: "person" | "automation";
  name: string;
  is_placeholder: number;
  user_id: string | null;
  notes: string | null;
  external_id: string | null;
};

export async function fetchGraph(): Promise<GraphPayload> {
  const res = await apiFetch("/graph");
  await throwForStatus(res, "graph");
  return readJson(res);
}

export async function fetchNode(id: string): Promise<NodeDetail> {
  const res = await apiFetch(`/nodes/${encodeURIComponent(id)}`);
  await throwForStatus(res, "node");
  const node = await readJson<NodeDetail>(res);
  // A team workspace serves node-detail with local_mirror:null (the central server
  // has no device state). Overlay it from the device here, in the single fetch
  // point, so EVERY consumer -- graph view, workspace ("Práce") view, the 5s
  // detail poll -- gets the real path without each having to remember to
  // hydrate. Orgs never have a mirror.
  //
  // A personal workspace is skipped outright: loadNodeDetail already read the device's
  // mirror registry, so local_mirror:null there means the node genuinely has
  // none and the extra request can only ever return null again. It fired on
  // every 5 s poll of an unmirrored node -- 12 wasted requests a minute, each
  // its own connection through the desktop proxy.
  if (!node.local_mirror && node.type !== "organization" && (await isCentralMode())) {
    try {
      const { local_mirror } = await fetchNodeMirror(id);
      if (local_mirror) return { ...node, local_mirror };
    } catch {
      /* mirror endpoint absent (personal workspace) or errored -- leave null */
    }
  }
  return node;
}

// Device-local mirror for a node. In a team workspace node-detail carries
// local_mirror:null (the central server has no device state); the web reads
// this from the device's sync agent and overlays it. Served by the agent
// router there; in a personal workspace node-detail already carries the
// mirror so callers only reach for this when local_mirror is absent.
export async function fetchNodeMirror(id: string): Promise<NodeMirrorResponse> {
  const res = await apiFetch(`/nodes/${encodeURIComponent(id)}/mirror`);
  await throwForStatus(res, "mirror");
  return readJson(res);
}

export async function fetchNodeSyncStatus(
  id: string,
): Promise<SyncStatusResponse> {
  const res = await apiFetch(`/nodes/${encodeURIComponent(id)}/sync-status`);
  await throwForStatus(res, "sync-status");
  return readJson(res);
}

export async function fetchSyncPending(): Promise<SyncPendingResponse> {
  const res = await apiFetch(`/sync/pending`);
  await throwForStatus(res, "sync-pending");
  return readJson(res);
}

// Workspace-wide mirror-watcher error diagnostics (#202) -- backs the
// Nastavení -> Synchronizace banner. Per-node view is the watcher_errors
// field on fetchNodeSyncStatus's response.
export async function fetchSyncHealth(): Promise<SyncHealthResponse> {
  const res = await apiFetch(`/sync/health`);
  await throwForStatus(res, "sync-health");
  return readJson(res);
}

// What the remote watcher (#338) is doing, per remote. Central only: a
// local workspace answers `{remotes: []}` and Nastaveni -> Synchronizace
// renders no watcher line at all.
export async function fetchSyncWatch(): Promise<SyncWatchResponse> {
  const res = await apiFetch(`/sync/watch`);
  await throwForStatus(res, "sync-watch");
  return readJson(res);
}

// Browser-openable folder URL for a node on its routed remote. Returns
// { url: null, ... } when the node has no remote, the backend doesn't
// support web URLs (s3, sftp, ...), or the folder hasn't been synced yet.
export type FolderUrlResponse = {
  url: string | null;
  remote_name?: string;
  reason?: string;
};

export async function fetchNodeFolderUrl(
  id: string,
): Promise<FolderUrlResponse> {
  const res = await apiFetch(`/nodes/${encodeURIComponent(id)}/folder-url`);
  await throwForStatus(res, "folder-url");
  return readJson(res);
}

export async function fetchNodeFileUrl(
  id: string,
  fileId: string,
): Promise<FolderUrlResponse> {
  const res = await apiFetch(
    `/nodes/${encodeURIComponent(id)}/file-url?file_id=${encodeURIComponent(fileId)}`,
  );
  await throwForStatus(res, "file-url");
  return readJson(res);
}

// Node-detail *persistent* sessions list (#192, apps/server/domain/
// sessions.ts). Named with the Persistent* prefix throughout this block
// (historically to tell them apart from the browser-local terminal tabs,
// which are gone). Archived sessions are hidden unless includeArchived --
// "closed/archived (browse; archived behind a filter)".
export function fetchNodePersistentSessions(
  id: string,
  includeArchived = false,
): Promise<{ sessions: SessionSummary[] }> {
  const qs = includeArchived ? "?include_archived=1" : "";
  return jsonRequest<{ sessions: SessionSummary[] }>(
    "GET",
    `/nodes/${encodeURIComponent(id)}/sessions${qs}`,
  ).then((res) => {
    sessionStore?.putMany(res.sessions);
    return res;
  });
}

// POST /sessions/:id/rename -- through the session runtime, which publishes
// the new name to the live channel so the Práce sidebar, the Relace tab and
// the chat header in every window update at once; the bare PATCH writes the
// row and nothing else learns of it. Device-local, so it works in a team
// workspace too.
export function renamePersistentSession(id: string, name: string): Promise<SessionSummary> {
  return jsonRequest<SessionSummary>("POST", `/sessions/${encodeURIComponent(id)}/rename`, { name }).then(
    (row) => {
      sessionStore?.put(row);
      return row;
    },
  );
}

// POST /sessions/:id/close -- the Relace tab's "Uzavřít". The runtime's
// own close (ends a live run, publishes the state change so every window's
// live map, the Práce sidebar and Přehled update), not the bare
// POST /sessions/:id/state column write, which no runtime ever sees and in
// a team workspace would land on the central server, where no run lives.
// A plain REST wrapper (not sessionsClient) for the same reason as
// continueSession below: the Relace tab has no live-channel client.
export function closePersistentSession(id: string): Promise<SessionSummary> {
  return jsonRequest<{ session: SessionSummary }>("POST", `/sessions/${encodeURIComponent(id)}/close`).then(
    (r) => {
      sessionStore?.put(r.session);
      return r.session;
    },
  );
}

// POST /sessions/:id/handoff (#459) -- "Předat": ends the turn and the run
// and writes the thread's summary to wip/sessions/<id>-handoff.md in the
// node's mirror, so another machine can pick the work up from the file
// (Navázat na handoff there). The answer carries the suspended record and
// the file's node-relative path; the record goes into the session store,
// which is what makes the sidebar, the chat header and Relace agree.
// A plain REST wrapper (not sessionsClient) for the same reason
// continueSession is one: the Relace tab has no live-channel client.
// A refusal (409) rejects with HandoffRefusedError carrying the server's
// HANDOFF_* code, which the caller renders with displayError.
export async function handoffSession(id: string): Promise<{ session: SessionSummary; handoff_path: string }> {
  const path = `/sessions/${encodeURIComponent(id)}/handoff`;
  const res = await apiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ locale: requestLocale() }),
  });
  if (res.status === 409) {
    const refusal = parseHandoffRefusal(res.status, await res.clone().text().catch(() => ""));
    if (refusal) throw refusal;
  }
  await throwForStatus(res, `POST ${path}`);
  const r = (await res.json()) as { session: SessionSummary; handoff_path: string };
  sessionStore?.put(r.session);
  return r;
}

// #375/#376/#426: sets the thread's own model/effort override. Its own
// device-local route rather than a PATCH /sessions/:id field, because a
// model change reaches the live run's Query immediately and that run only
// ever exists on the device driving it -- in a team workspace a PATCH would
// go to the central server, where no run lives. The answer is the patched
// session row; only the two fields this needs are typed here. `effort` has
// no live setter and applies from the next run, in either kind of
// workspace.
export function patchSessionModelEffort(
  id: string,
  patch: { model?: string | null; effort?: string | null },
): Promise<{ model: string | null; effort: string | null }> {
  return jsonRequest<{ model: string | null; effort: string | null }>(
    "POST",
    `/sessions/${encodeURIComponent(id)}/model`,
    patch,
  ).then((answer) => {
    foldIntoSession(id, { model: answer.model, effort: answer.effort });
    return answer;
  });
}

// v2 rule 5: the draft's runner/instance choice, PATCH /sessions/:id --
// central in a team workspace (the record is there), refused with 409
// SESSION_NOT_DRAFT once the thread is promoted.
export function patchSessionRunnerInstance(
  id: string,
  patch: { runner: string; instance_id: string | null },
): Promise<{ runner: string | null; instance_id: string | null }> {
  return jsonRequest<{ runner: string | null; instance_id: string | null }>(
    "PATCH",
    `/sessions/${encodeURIComponent(id)}`,
    patch,
  ).then((answer) => {
    foldIntoSession(id, { runner: answer.runner, instance_id: answer.instance_id });
    return answer;
  });
}

// #645: a draft opened while the device detected no runner keeps `runner:
// null`; POST /sessions/:id/runner-defaults (device-local) asks the device
// again and writes the organisation's default runner and instance when one
// is usable now. Any other row comes back unchanged.
export function refreshDraftRunner(
  id: string,
): Promise<{ runner: string | null; instance_id: string | null }> {
  return jsonRequest<{ runner: string | null; instance_id: string | null }>(
    "POST",
    `/sessions/${encodeURIComponent(id)}/runner-defaults`,
    {},
  ).then((answer) => {
    foldIntoSession(id, { runner: answer.runner, instance_id: answer.instance_id });
    return answer;
  });
}

// GET /sessions/:id/context -- the context ring's panel, one request each
// time it opens: the live run's context by category, the last counters and
// the account's plan limits, read on the device without a model turn.
// `part` reads one half alone: the limits may need a probe of the runner
// that takes seconds, the breakdown answers at once.
export function fetchSessionContext(sessionId: string, part: SessionContextPart): Promise<SessionContextInfo> {
  return jsonRequest<SessionContextInfo>("GET", `/sessions/${encodeURIComponent(sessionId)}/context?part=${part}`);
}

// POST /sessions/resume-info -- the Relace tab's one request for every
// suspended row it has no fresh answer for (client traffic contract, rule
// 6); unknown and foreign ids are left out of the answer.
export function fetchSessionsResumeInfo(
  ids: readonly string[],
  configDir?: string | null,
): Promise<{ infos: SessionResumeInfo[] }> {
  return jsonRequest<{ infos: SessionResumeInfo[] }>("POST", "/sessions/resume-info", {
    ids,
    ...(configDir ? { config_dir: configDir } : {}),
  });
}

// GET /sessions/:id/events -- a device-local route (#458): the transcript
// is the running device's own content.db, so the machine that answers is
// the one that has it. The chat replays the log over the live channel, so
// this asks for a single row and reads the header only: `transcript_host`
// is the label of the machine holding the conversation, set only when this
// device has none of it. Null means "the transcript is here (or there is
// none yet)".
export function fetchTranscriptHost(id: string): Promise<string | null> {
  return jsonRequest<{ events: unknown[]; transcript_host?: string }>(
    "GET",
    `/sessions/${encodeURIComponent(id)}/events?limit=1`,
  ).then((r) => r.transcript_host ?? null);
}

// GET /sessions/:id -- the raw session record (apps/server/shared/types.ts's
// SessionRow, a zod schema server-side, deliberately not imported here so
// this stays web-safe). Every SessionSummary field except the two the server
// derives per response -- `write_count` and, since #428, `host_label` -- is
// on that row under the same name, so the response types as a SessionSummary
// minus those.
export function fetchSession(id: string): Promise<Omit<SessionSummary, "write_count" | "host_label">> {
  return jsonRequest<Omit<SessionSummary, "write_count" | "host_label">>(
    "GET",
    `/sessions/${encodeURIComponent(id)}`,
  ).then((row) => {
    // A full row, so the record stops being `partial`: write_count and
    // host_label are the only fields this response does not carry, and what
    // a previous answer knew about them is better than a zero.
    const existing = sessionStore?.get(id);
    sessionStore?.put({
      ...row,
      write_count: existing?.write_count ?? 0,
      host_label: existing?.host_label ?? null,
    });
    return row;
  });
}

// POST /sessions -- opens a thread. The web never sends a first message
// here (#374, "a thread opens empty", and #461: the first message is
// content, so it travels over the live channel to the device that runs the
// thread, not through this record route): no run, `run` comes back null,
// and `sessionsClient.message` is what promotes the draft and starts the
// run.
export function startSession(input: {
  node_id: string;
  runner?: string;
  instance_id?: string | null;
  policy?: "default" | "auto";
  // #460 "Navázat na handoff": a node-relative wip/sessions/<id>-handoff.md
  // path. The new thread starts from that file's content on this device --
  // no runner goes with it, the server resolves it.
  handoff_path?: string;
}): Promise<{ session: SessionSummary; run: SessionRunRow | null }> {
  return jsonRequest<{ session: SessionSummary; run: SessionRunRow | null }>("POST", "/sessions", {
    ...input,
    locale: requestLocale(),
  }).then(
    (r) => {
      sessionStore?.put(r.session);
      return r;
    },
  );
}

// #460 "Navázat na handoff": a new thread on THIS device that continues
// from a handoff file of the node -- one another thread wrote, possibly on
// another machine. 409 HANDOFF_FILE_NOT_HERE when the file has not synced here
// yet; nothing is created then.
export function startSessionFromHandoff(
  nodeId: string,
  handoffPath: string,
): Promise<{ session: SessionSummary; run: SessionRunRow | null }> {
  return startSession({ node_id: nodeId, handoff_path: handoffPath });
}

// Opens a new, empty thread on a node -- one click, no modal (#374). The
// composer's first message resolves the runner/instance and names it.
export function startDraftThread(nodeId: string): Promise<SessionSummary> {
  return startSession({ node_id: nodeId }).then((r) => r.session);
}

// DELETE /sessions/:id -- removes a draft (and only a draft, #374); a real
// thread is closed via sessionsClient.close, never deleted.
export function deletePersistentSession(id: string): Promise<void> {
  return jsonRequest<{ deleted: boolean }>("DELETE", `/sessions/${encodeURIComponent(id)}`).then(() => {
    sessionStore?.remove(id);
  });
}

// #506: the one way a draft is deleted -- the × in the sidebar (Uzly and
// Stav), the chat header's Uzavřít and the Relace row's all call this, with
// no dialog (a draft has no message, so there is nothing to lose).
// Optimistic: the record leaves the store now, so the row leaves every
// selector and a chat showing the draft closes at once; the DELETE removes
// it again when it lands. A refused DELETE is swallowed like before: the
// node's next list carries the draft back if the server kept it.
export function deleteDraftSession(id: string): void {
  sessionStore?.remove(id);
  void deletePersistentSession(id).catch(() => undefined);
}

// GET /sessions/:id/mcp -- the thread's MCP server panel, read when it
// opens and on "Check again". Without a live run the device's runner
// checks every server by connecting to it, so this is never polled;
// `part: "login"` reads only the sign-in in progress and asks the runner
// nothing.
export function fetchSessionMcp(sessionId: string, part?: "login"): Promise<SessionMcpInfo> {
  const query = part ? `?part=${part}` : "";
  return jsonRequest<SessionMcpInfo>("GET", `/sessions/${encodeURIComponent(sessionId)}/mcp${query}`);
}

// POST /sessions/:id/mcp -- one act on one of the thread's MCP servers;
// answers the panel as it is after the act.
export function postSessionMcp(sessionId: string, action: SessionMcpAction, server?: string): Promise<SessionMcpInfo> {
  return jsonRequest<SessionMcpInfo>("POST", `/sessions/${encodeURIComponent(sessionId)}/mcp`, {
    action,
    ...(server !== undefined ? { server } : {}),
  });
}

// POST /sessions/:id/continue (#378) -- closes this session (its summary
// seeds the new one, not a fresh suspend; a closed or archived one keeps
// its state) and starts a new, running one on the same node. "Pokračovat v
// nové session" in the chat header and on a done Relace row both call
// this; the new session becomes the active thread. Owner-only ("resume"
// tier) -- a plain REST wrapper (not sessionsClient) so a caller with no
// live-channel client (DetailPane.sessions.tsx's Relace tab) can use it too.
// `expectState` is the state the action was offered on: the server refuses
// (SESSION_STATE_CHANGED) when the thread has moved on since -- a closed
// row's click never ends a run that reopened the thread meanwhile.
export function continueSession(
  id: string,
  expectState?: SessionState,
): Promise<{ session: SessionSummary; run: SessionRunRow }> {
  return jsonRequest<{ session: SessionSummary; run: SessionRunRow }>(
    "POST",
    `/sessions/${encodeURIComponent(id)}/continue`,
    { locale: requestLocale(), ...(expectState ? { expect_state: expectState } : {}) },
  ).then((r) => {
    sessionStore?.put(r.session);
    return r;
  });
}

// GET /overview -- Přehled tab (#196). One aggregate, permission-filtered
// snapshot; see apps/server/api/overview.ts for the section breakdown.
export function fetchOverview(): Promise<OverviewPayload> {
  return jsonRequest<OverviewPayload>("GET", "/overview");
}

export async function runNodeSync(id: string): Promise<SyncRunResponse> {
  return jsonRequest<SyncRunResponse>(
    "POST",
    `/nodes/${encodeURIComponent(id)}/sync`,
  );
}

// Background multi-node sync job (#273): starts immediately (202) and is
// polled, instead of "Synchronizovat vše" blocking on a client-side loop
// over runNodeSync per node. node_ids omitted defaults server-side to every
// node with actionable pending work (computeSyncPending's total > 0 set).
export function startSyncJob(nodeIds?: string[]): Promise<SyncJobSummary> {
  return jsonRequest<SyncJobSummary>("POST", "/sync/jobs", nodeIds ? { node_ids: nodeIds } : undefined);
}

export function fetchSyncJob(id: string): Promise<SyncJobSummary> {
  return jsonRequest<SyncJobSummary>("GET", `/sync/jobs/${encodeURIComponent(id)}`);
}

// The caller's own currently-running job, if any -- lets the overview
// reattach to progress after being remounted (modal reopened, window
// switched back to) instead of losing track of an in-flight run.
export async function fetchCurrentSyncJob(): Promise<SyncJobSummary | null> {
  const res = await jsonRequest<{ job: SyncJobSummary | null }>("GET", "/sync/jobs/current");
  return res.job;
}

// Create a working folder for the node and register it in sync.db.
// Idempotent — calling for an already-mirrored node returns the existing
// path with `created: false`. Returned `local_path` is what the agent
// launcher will `cd` into.
export type CreateMirrorResponse = {
  node_id: string;
  local_path: string;
  created: boolean;
  remote_url: string | null;
};

export function createNodeMirror(id: string): Promise<CreateMirrorResponse> {
  return jsonRequest<CreateMirrorResponse>(
    "POST",
    `/nodes/${encodeURIComponent(id)}/mirror`,
  );
}

// Create a node via REST. Type and name are required; organization_id is
// required for non-organization types (the server enforces this and
// returns 400 otherwise — kept here for clarity at the call site).
export function createNode(input: {
  type: string;
  name: string;
  description?: string;
  organization_id?: string;
}): Promise<NodeDetail> {
  return jsonRequest<NodeDetail>("POST", "/nodes", input);
}

// Thrown when a device-local affordance (sync status, folder/file URL) is
// requested but the device's sync agent isn't running yet -- in a team workspace that
// means you're not signed in. The backend returns 501 sync_agent_down. Components
// can catch this specific type to show a friendly hint instead of a toast.
export class SyncAgentDownError extends ClientError {
  constructor() {
    super("SYNC_AGENT_DOWN", "The device's sync agent is not running (sign in under Settings -> Account).");
    this.name = "SyncAgentDownError";
  }
}

// True for the desktop proxy's 501 `sync_agent_down` answer.
async function isSyncAgentDownResponse(res: Response): Promise<boolean> {
  if (res.status !== 501) return false;
  try {
    const j = (await res.clone().json()) as { error?: string; code?: string };
    return j.error === "sync_agent_down" || j.code === "SYNC_AGENT_DOWN";
  } catch {
    return false; /* body not JSON */
  }
}

// The parsed JSON error body of a non-ok answer, or {} when it is not JSON.
async function errorBody(res: Response): Promise<Record<string, unknown>> {
  try {
    const j = (await res.clone().json()) as unknown;
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// Parses a Response and throws SyncAgentDownError for 501 sync_agent_down or
// an ApiError (the server's code and params) for other non-ok statuses.
async function throwForStatus(res: Response, label: string): Promise<void> {
  if (res.ok) return;
  if (await isSyncAgentDownResponse(res)) throw new SyncAgentDownError();
  const text = await res.text().catch(() => "");
  throw parseApiError(res.status, text, label);
}

// The one place a response body gets its type. The server's JSON answers are
// typed by the shared contract (./types, apps/server/shared), not validated
// at runtime, so the body is given the shape the caller declares: T is
// inferred from the calling function's return type (or named explicitly).
function readJson<T>(res: Response): Promise<T> {
  return res.json() as Promise<T>;
}

// Exported for lib/runners.ts, which needs the same REST-over-api_request
// plumbing but lives outside this file (a Tauri-invoke-only lib module
// otherwise, per the runners.ts/profiles.ts split).
export async function jsonRequest<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await apiFetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  await throwForStatus(res, `${method} ${path}`);
  return readJson(res);
}

export function updateNode(
  id: string,
  patch: {
    name?: string;
    description?: string | null;
    goal?: string | null;
    lifecycle_state?: string | null;
    owner_id?: string | null;
    visibility?: string;
    health?: string;
  },
): Promise<NodeDetail> {
  return jsonRequest<NodeDetail>(
    "PATCH",
    `/nodes/${encodeURIComponent(id)}`,
    patch,
  );
}

export function archiveNode(id: string): Promise<{ archived: string }> {
  return jsonRequest<{ archived: string }>(
    "DELETE",
    `/nodes/${encodeURIComponent(id)}`,
  );
}

// Move a non-organization node to a different organization. Atomic
// rebind of the belongs_to edge -- see moveNodeToOrganization() in
// src/tools/edges.ts for why disconnect+connect cannot satisfy the
// org-invariant triggers and why an UPDATE legally bypasses both.
export function moveNode(
  id: string,
  newOrgId: string,
): Promise<{ moved: boolean; from_org_id: string; to_org_id: string; node: NodeDetail }> {
  return jsonRequest("POST", `/nodes/${encodeURIComponent(id)}/move`, {
    new_org_id: newOrgId,
  });
}

export function createEdge(input: {
  source_id: string;
  target_id: string;
  relation: string;
}): Promise<{ id: string }> {
  return jsonRequest<{ id: string }>("POST", "/edges", input);
}

export function deleteEdge(id: string): Promise<{ deleted: string }> {
  return jsonRequest<{ deleted: string }>(
    "DELETE",
    `/edges/${encodeURIComponent(id)}`,
  );
}

export function createEvent(input: {
  node_id: string;
  type: string;
  content: string;
}): Promise<{ id: string }> {
  return jsonRequest<{ id: string }>("POST", "/events", input);
}

export function updateEvent(
  id: string,
  patch: { content?: string; type?: string; status?: string; created_at?: string },
): Promise<unknown> {
  return jsonRequest("PATCH", `/events/${encodeURIComponent(id)}`, patch);
}

export function archiveEvent(id: string): Promise<{ archived: string }> {
  return jsonRequest<{ archived: string }>(
    "DELETE",
    `/events/${encodeURIComponent(id)}`,
  );
}

// Persist cytoscape node positions to the backend. Called after the
// initial layout settles and after every dragfree event. Fire and forget
// -- positions are soft state, losing one write is not catastrophic, so
// we don't surface errors to the user.
export function savePositions(
  updates: Array<{ id: string; x: number; y: number }>,
): Promise<{ updated: number }> {
  if (updates.length === 0) {
    return Promise.resolve({ updated: 0 });
  }
  return jsonRequest<{ updated: number }>("POST", "/positions", { updates });
}

// -- Actors --------------------------------------------------------------

export async function fetchActors(params?: {
  type?: "person" | "automation";
  is_placeholder?: boolean;
}): Promise<Actor[]> {
  const qs = new URLSearchParams();
  if (params?.type) qs.set("type", params.type);
  if (params?.is_placeholder !== undefined) {
    qs.set("is_placeholder", params.is_placeholder ? "1" : "0");
  }
  const res = await apiFetch(`/actors?${qs}`);
  await throwForStatus(res, "actors");
  return readJson(res);
}

export function createActor(input: {
  type: "person" | "automation";
  name: string;
  is_placeholder?: boolean;
  user_id?: string;
  notes?: string;
  external_id?: string;
}): Promise<Actor> {
  return jsonRequest<Actor>("POST", "/actors", input);
}

export function updateActor(
  id: string,
  patch: {
    name?: string;
    is_placeholder?: boolean;
    user_id?: string | null;
    notes?: string | null;
  },
): Promise<Actor> {
  return jsonRequest<Actor>("PATCH", `/actors/${encodeURIComponent(id)}`, patch);
}

export function archiveActor(id: string): Promise<{ archived: string }> {
  return jsonRequest<{ archived: string }>(
    "DELETE",
    `/actors/${encodeURIComponent(id)}`,
  );
}

// -- Responsibilities ---------------------------------------------------

export function createResponsibility(input: {
  node_id: string;
  title: string;
  description?: string;
  sort_order?: number;
  assignees?: string[];
}): Promise<DetailResponsibility> {
  return jsonRequest<DetailResponsibility>("POST", "/responsibilities", input);
}

// POST /responsibilities/reorder -- every row's sort_order in one request
// (client traffic contract, rule 6).
export function reorderResponsibilities(
  updates: readonly { id: string; sort_order: number }[],
): Promise<{ updated: number }> {
  return jsonRequest<{ updated: number }>("POST", "/responsibilities/reorder", { updates });
}

export function updateResponsibility(
  id: string,
  patch: { title?: string; description?: string | null; sort_order?: number },
): Promise<DetailResponsibility> {
  return jsonRequest<DetailResponsibility>(
    "PATCH",
    `/responsibilities/${encodeURIComponent(id)}`,
    patch,
  );
}

export function deleteResponsibility(id: string): Promise<{ deleted: string }> {
  return jsonRequest<{ deleted: string }>(
    "DELETE",
    `/responsibilities/${encodeURIComponent(id)}`,
  );
}

export function assignResponsibility(
  responsibilityId: string,
  actorId: string,
): Promise<{ ok: true }> {
  return jsonRequest<{ ok: true }>(
    "POST",
    `/responsibilities/${encodeURIComponent(responsibilityId)}/assignments`,
    { actor_id: actorId },
  );
}

export function unassignResponsibility(
  responsibilityId: string,
  actorId: string,
): Promise<{ ok: true }> {
  return jsonRequest<{ ok: true }>(
    "DELETE",
    `/responsibilities/${encodeURIComponent(responsibilityId)}/assignments/${encodeURIComponent(actorId)}`,
  );
}

// -- Data sources -------------------------------------------------------

export function addDataSource(input: {
  node_id: string;
  name: string;
  description?: string;
  external_link?: string;
}): Promise<DetailDataSource> {
  return jsonRequest<DetailDataSource>("POST", "/data-sources", input);
}

export function updateDataSource(
  id: string,
  patch: {
    name?: string;
    description?: string | null;
    external_link?: string | null;
  },
): Promise<DetailDataSource> {
  return jsonRequest<DetailDataSource>(
    "PATCH",
    `/data-sources/${encodeURIComponent(id)}`,
    patch,
  );
}

export function removeDataSource(id: string): Promise<{ deleted: string }> {
  return jsonRequest<{ deleted: string }>(
    "DELETE",
    `/data-sources/${encodeURIComponent(id)}`,
  );
}

// -- Tools --------------------------------------------------------------

export function addTool(input: {
  node_id: string;
  name: string;
  description?: string;
  external_link?: string;
}): Promise<DetailTool> {
  return jsonRequest<DetailTool>("POST", "/tools", input);
}

export function updateTool(
  id: string,
  patch: {
    name?: string;
    description?: string | null;
    external_link?: string | null;
  },
): Promise<DetailTool> {
  return jsonRequest<DetailTool>(
    "PATCH",
    `/tools/${encodeURIComponent(id)}`,
    patch,
  );
}

export function removeTool(id: string): Promise<{ deleted: string }> {
  return jsonRequest<{ deleted: string }>(
    "DELETE",
    `/tools/${encodeURIComponent(id)}`,
  );
}

// -- File content + lifecycle ------------------------------------------

// Thrown by saveFileContent when the on-disk file changed since it was
// opened. Carries the current on-disk version so the UI can offer
// keep-mine (resend with force) / reload-theirs (re-fetch).
export class FileConflictError extends ApiError {
  constructor(readonly currentVersion: string) {
    super(409, "CONFLICT", "file changed on disk since it was opened");
    this.name = "FileConflictError";
  }
}

// GET /nodes/:id/file?version_only=1 -- the open-file poll's check: the
// version alone, no content on the wire (client traffic contract, rule 5).
export async function fetchFileVersion(nodeId: string, relPath: string): Promise<string> {
  const res = await apiFetch(
    `/nodes/${encodeURIComponent(nodeId)}/file?path=${encodeURIComponent(relPath)}&version_only=1`,
  );
  await throwForStatus(res, "file");
  return ((await res.json()) as { version: string }).version;
}

export async function fetchFileContent(
  nodeId: string,
  relPath: string,
): Promise<FileContentResponse> {
  const res = await apiFetch(
    `/nodes/${encodeURIComponent(nodeId)}/file?path=${encodeURIComponent(relPath)}`,
  );
  // A .showtime bundle without its preview.html (saved by a Showtime older
  // than the preview) is a 422 NO_PREVIEW ApiError; the editor shows its
  // catalog text like any other error.
  await throwForStatus(res, "file content");
  return readJson(res);
}

// A stylesheet, font or image the web HTML preview inlines from its
// document's folder (lib/html-preview-assets.ts), as base64. The server
// refuses types outside the preview allowlist.
export async function fetchPreviewAsset(nodeId: string, relPath: string): Promise<string> {
  const res = await apiFetch(
    `/nodes/${encodeURIComponent(nodeId)}/file?path=${encodeURIComponent(relPath)}&as=preview-asset`,
  );
  await throwForStatus(res, "preview asset");
  const body = (await res.json()) as PreviewAssetResponse;
  return body.content_base64;
}

export async function saveFileContent(
  nodeId: string,
  relPath: string,
  body: { content: string; baseVersion?: string; force?: boolean },
): Promise<{ version: string }> {
  const res = await apiFetch(
    `/nodes/${encodeURIComponent(nodeId)}/file?path=${encodeURIComponent(relPath)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (res.status === 409) {
    // Both CONFLICT (stale base version) and NO_MIRROR map to 409 on the
    // backend. Only the former is an editor conflict the user can resolve
    // with keep-mine / reload-theirs; everything else is a plain ApiError.
    const j = (await errorBody(res)) as { code?: string; currentVersion?: string };
    if (j.code === "CONFLICT" && j.currentVersion)
      throw new FileConflictError(j.currentVersion);
  }
  await throwForStatus(res, "save");
  return readJson(res);
}

export function createFile(
  nodeId: string,
  input: { filename: string; section?: string; subpath?: string | null; content?: string },
): Promise<DetailFile> {
  return jsonRequest<DetailFile>(
    "POST",
    `/nodes/${encodeURIComponent(nodeId)}/files`,
    input,
  );
}

export function renameFile(
  nodeId: string,
  fileId: string,
  newFilename: string,
): Promise<unknown> {
  return jsonRequest(
    "POST",
    `/nodes/${encodeURIComponent(nodeId)}/files/${encodeURIComponent(fileId)}/rename`,
    { new_filename: newFilename },
  );
}

// POST /nodes/:id/files/:fileId/move -- the one call "Použít" makes per
// planned file in the Files tab (#445). `confirmed: true` skips the route's
// preview answer; the move itself is the route's business (record only for a
// never-pushed file, record plus a remote rename for a pushed one, mirror
// relocation on the device).
//
// A half-done move comes back as a 200 whose body carries
// `status: "repair_needed"` and a hint -- the same shape delete and resolve
// return -- so anything but `status: "ok"` is thrown with the server's hint
// or message and shown on the file's row.
export async function moveFile(
  nodeId: string,
  fileId: string,
  target: MoveTarget,
): Promise<Record<string, unknown>> {
  const r = await jsonRequest<Record<string, unknown> & {
    status?: string;
    repair_hint?: string;
    error?: string;
    detail?: { error?: string } | null;
  }>(
    "POST",
    `/nodes/${encodeURIComponent(nodeId)}/files/${encodeURIComponent(fileId)}/move`,
    { new_section: target.section, new_subpath: target.subpath, confirmed: true },
  );
  if (r.status !== "ok") {
    const detail = r.repair_hint ?? r.error ?? r.detail?.error;
    if (detail) throw new Error(detail);
    throw new ClientError("FILE_MOVE_FAILED", `move failed: ${r.status ?? "no status"}`, {
      status: r.status ?? "-",
    });
  }
  return r;
}

export type ResolveAction = "keep_local" | "take_remote" | "restore";

// Human decision on a file the deterministic sync could not resolve on its
// own: `conflict` (both sides changed -- keep_local/take_remote pick a
// side) or `deleted_local` (restore re-downloads it). The 409 case (restore
// would clobber an unpushed local change) carries a human-readable message
// in `error` -- surface it as-is rather than a generic failure line.
export async function resolveFileSync(
  nodeId: string,
  fileId: string,
  action: ResolveAction,
): Promise<{ file_id: string; action: ResolveAction; status: "ok" }> {
  const res = await apiFetch(
    `/nodes/${encodeURIComponent(nodeId)}/files/${encodeURIComponent(fileId)}/resolve`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    },
  );
  await throwForStatus(res, "resolve");
  return readJson(res);
}

export function deleteFile(nodeId: string, fileId: string): Promise<unknown> {
  return jsonRequest(
    "DELETE",
    `/nodes/${encodeURIComponent(nodeId)}/files/${encodeURIComponent(fileId)}?confirmed=true`,
  );
}

// -- Sharing (node access) ----------------------------------------------

export async function fetchNodeAccess(id: string): Promise<NodeAccessResponse> {
  const res = await apiFetch(`/nodes/${encodeURIComponent(id)}/access`);
  await throwForStatus(res, "node-access");
  return readJson(res);
}

export function putNodeAccess(
  id: string,
  entries: NodeAccessEntryInput[],
  mode?: "private" | "request",
  visibility?: "team" | "private" | "group",
): Promise<NodeAccessResponse> {
  return jsonRequest<NodeAccessResponse>(
    "PUT",
    `/nodes/${encodeURIComponent(id)}/access`,
    { entries, mode, visibility },
  );
}

// -- Access requests ------------------------------------------------------

// Thrown by requestNodeAccess on 409 already_pending: the caller already
// has an open request on this node. Carries the existing request id.
export class AccessRequestPendingError extends ApiError {
  constructor(readonly pendingRequestId: string | null) {
    super(409, "ACCESS_REQUEST_PENDING", "An access request is already pending.");
    this.name = "AccessRequestPendingError";
  }
}

// Thrown by requestNodeAccess on 409 already_visible: the caller can
// already see the node (access was granted in the meantime).
export class AccessAlreadyVisibleError extends ApiError {
  constructor() {
    super(409, "ACCESS_ALREADY_VISIBLE", "The caller can already see the node.");
    this.name = "AccessAlreadyVisibleError";
  }
}

// POST /nodes/:id/access/request (read scope). Only a node the caller sees
// as a locked chip (access_mode='request') accepts this; a hidden one 404s.
export async function requestNodeAccess(
  nodeId: string,
  message?: string,
): Promise<{ id: string; status: "pending" }> {
  const body: { message?: string } = {};
  if (message && message.trim().length > 0) body.message = message.trim();
  const res = await apiFetch(`/nodes/${encodeURIComponent(nodeId)}/access/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 409) {
    // `code` from a current server, `error` from an older one.
    const j = (await errorBody(res)) as { error?: string; code?: string; id?: string };
    if (j.code === "ACCESS_REQUEST_PENDING" || j.error === "already_pending")
      throw new AccessRequestPendingError(j.id ?? null);
    if (j.code === "ACCESS_ALREADY_VISIBLE" || j.error === "already_visible")
      throw new AccessAlreadyVisibleError();
  }
  await throwForStatus(res, "access-request");
  return readJson(res);
}

// GET /access/requests?status=... (manage scope) -- the caller's queue,
// already filtered server-side to nodes they can see.
export async function fetchAccessRequests(
  status: AccessRequestStatus = "pending",
): Promise<AccessRequest[]> {
  const res = await apiFetch(`/access/requests?status=${encodeURIComponent(status)}`);
  await throwForStatus(res, "access-requests");
  const body = (await res.json()) as { requests: AccessRequest[] };
  return body.requests;
}

// GET /access/requests/count (manage scope) -- pending count for the
// Settings tab badge. A 403 (read/write scope) degrades to 0 so callers
// don't need to know the caller's scope up front.
export async function fetchAccessRequestCount(): Promise<number> {
  const res = await apiFetch("/access/requests/count");
  if (res.status === 403) return 0;
  await throwForStatus(res, "access-requests-count");
  const body = (await res.json()) as { pending: number };
  return body.pending;
}

// GET /nodes/:id/access/requests (manage scope) -- pending requests on one
// node, for the sharing section.
export async function fetchNodeAccessRequests(nodeId: string): Promise<AccessRequest[]> {
  const res = await apiFetch(`/nodes/${encodeURIComponent(nodeId)}/access/requests`);
  await throwForStatus(res, "node-access-requests");
  const body = (await res.json()) as { requests: AccessRequest[] };
  return body.requests;
}

export function approveAccessRequest(id: string): Promise<AccessRequest> {
  return jsonRequest<AccessRequest>("POST", `/access/requests/${encodeURIComponent(id)}/approve`);
}

export function denyAccessRequest(id: string): Promise<AccessRequest> {
  return jsonRequest<AccessRequest>("POST", `/access/requests/${encodeURIComponent(id)}/deny`);
}

// Thrown by searchGroups when the backend is running in env auth mode,
// which has no Google Workspace directory to query (GET /auth/groups
// responds 501 { error: "google_mode_only" }). Callers should fall back to
// a users-only picker instead of showing an error banner.
export class GoogleModeOnlyError extends ApiError {
  constructor() {
    super(501, "GOOGLE_MODE_ONLY", "Groups are only available in Google auth mode.");
    this.name = "GoogleModeOnlyError";
  }
}

export async function searchGroups(query: string): Promise<DirectoryGroup[]> {
  const res = await apiFetch(`/auth/groups?query=${encodeURIComponent(query)}`);
  if (res.status === 501) {
    // `code` from a current server, `error` from an older one.
    const j = (await errorBody(res)) as { error?: string; code?: string };
    if (j.code === "GOOGLE_MODE_ONLY" || j.error === "google_mode_only") throw new GoogleModeOnlyError();
  }
  await throwForStatus(res, "groups");
  const body = (await res.json()) as { groups: DirectoryGroup[] };
  return body.groups;
}

export async function fetchAccountUsers(): Promise<AccountUser[]> {
  const res = await apiFetch("/auth/users");
  await throwForStatus(res, "account-users");
  const body = (await res.json()) as { users: AccountUser[] };
  return body.users;
}

// canManage (global_scope 'manage' | 'admin') drives the sharing UI. Since
// #457 no session surface gates on identity any more -- every thread the
// app lists is the caller's own -- so `id` is carried for future callers.
// The whole of what /me answers (server api/auth.ts meBody): one window
// fetches it once (lib/resources.ts meResource) and the account section,
// the settings tabs, the sharing UI and the composer read from that.
// `locale` is the account's UI language (users.locale), null when the
// account never chose one.
export interface MeResponse {
  id: string;
  email: string;
  name: string;
  global_scope: string;
  groups: string[];
  via: string;
  locale: Locale | null;
}

export async function fetchMe(): Promise<MeResponse> {
  const res = await apiFetch("/me");
  await throwForStatus(res, "me");
  return readJson(res);
}

// PATCH /me -- sets the account's UI language (Nastavení > Účet). The
// server accepts only a catalog language or null (400 INVALID_LOCALE).
export function patchMeLocale(locale: Locale | null): Promise<MeResponse> {
  return jsonRequest<MeResponse>("PATCH", "/me", { locale });
}

// GET /auth/users/admin (admin-only): full account list for the Nastavení >
// Uživatelé tab -- last_login_at, invited flag and resolved global_scope.
export async function fetchUsersAdmin(): Promise<UserAdmin[]> {
  const res = await apiFetch("/auth/users/admin");
  await throwForStatus(res, "users-admin");
  const body = (await res.json()) as { users: UserAdmin[] };
  return body.users;
}

// Thrown by inviteUser when the email is already registered (paired or
// previously invited) -- the server maps this to 409.
export class UserExistsError extends ApiError {
  constructor(email: string) {
    super(409, "USER_EXISTS", `User ${email} already exists.`, { email });
    this.name = "UserExistsError";
  }
}

// Thrown by inviteUser when the server rejects the email as malformed (400,
// zod's z.string().email() failing validation). The client already checks
// the format before POSTing, but this still covers races and any other
// 400 the endpoint might return -- surfaces the same catalog message instead
// of raw zod issue text.
export class InvalidEmailError extends ApiError {
  constructor() {
    super(400, "INVALID_EMAIL", "The email address is not valid.");
    this.name = "InvalidEmailError";
  }
}

// POST /auth/users/invite (admin-only): creates a placeholder user row so it
// can be granted access before the invitee's first login.
export async function inviteUser(
  email: string,
): Promise<{ id: string; email: string; name: string }> {
  const res = await apiFetch("/auth/users/invite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (res.status === 409) {
    throw new UserExistsError(email);
  }
  if (res.status === 400) {
    throw new InvalidEmailError();
  }
  await throwForStatus(res, "invite-user");
  return readJson(res);
}
