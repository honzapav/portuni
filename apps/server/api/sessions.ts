// REST endpoints for persistent sessions and, since the runner batch
// (docs/superpowers/specs/2026-09-12-runner-and-session-design.md), for
// tasks: starting one, driving its live run, and reading its event log.
//
//   GET   /nodes/:id/sessions              read    -> node's sessions, newest-active first
//   GET   /sessions/:id                    read    -> single session record
//   PATCH /sessions/:id                    write   -> rename, or (central record half, #323)
//                                                      state/waiting_since/handoff_* (owner only)
//   POST  /sessions/:id/state              write   -> state transition (owner or manage)
//   POST  /sessions/:id/rename             write   -> rename through the runtime (owner only);
//                                                      publishes the change to the live channel
//   GET   /sessions/:id/resume-info        read    -> conversation-resumable? handoff changed?
//                                                      device-local (#456): both inputs -- the
//                                                      mirror's handoff file and the content
//                                                      store's inline summary -- are the device's
//   GET   /sessions/:id/signals            read    -> restart indicator (run age, read/write set)
//   GET   /sessions/:id/context            read    -> the context ring's panel (breakdown, plan limits)
//   GET   /sessions/:id/mcp                read    -> the MCP server panel (servers, sign-in)
//   POST  /sessions/:id/mcp                write   -> reconnect / enable / disable / sign in / cancel
//   GET   /sessions/:id/scope              read    -> central record half (#427): the session's
//                                                      read/write set by node id, for the sync
//                                                      agent's own server-side suspend
//   POST  /sessions                        write   -> start a task (session + first run)
//   POST  /sessions/record                 write   -> central record half (#323): create the row
//                                                      only, no run -- the agent-mode sidecar's own
//                                                      CentralSessionStore is the only caller
//   POST  /sessions/:id/messages           write   -> send a chat message (owner only) --
//                                                      also what promotes a draft or resumes
//                                                      a suspended thread; there is no
//                                                      separate resume call (#378)
//   POST  /sessions/:id/questions/:req_id  write   -> answer an open question (owner only)
//   POST  /sessions/:id/interrupt          write   -> cancel the current turn only (owner or
//                                                      manage) -- the run stays live (#378)
//   POST  /sessions/:id/continue           write   -> close this session, start a new one on
//                                                      the same node seeded with its summary
//                                                      (owner only; #378)
//   POST  /sessions/:id/close              write   -> close the session (owner or manage)
//   POST  /sessions/:id/handoff            write   -> "Předat" (#459): ends the turn and the run,
//                                                      writes the summary into the node's mirror
//                                                      and suspends -- device-local, the file and
//                                                      the transcript it is built from are here
//   GET   /sessions/:id/events             read    -> canonical event log, from the device's
//                                                      content.db (#456); empty on the central
//                                                      server, which holds no content (#462)
//   POST  /sessions/:id/runs               write   -> central record half (#323): create a run record
//   PATCH /sessions/:id/runs/:run_id       write   -> central record half (#323): patch a run record
//   GET   /sessions/:id/runs               read    -> central record half (#323): list a session's runs
//   POST  /hosts/claim                     write   -> #578: rewrite the caller's sessions and runs
//                                                      recorded under a device's previous host ids
//                                                      to its current id; the sync agent's boot
//                                                      is the only caller
//
// The "central record half" routes exist so the SAME SessionStore interface
// (domain/runner/store.ts) that DbSessionStore implements over this
// server's own db can ALSO be implemented as CentralSessionStore
// (domain/runner/store-central.ts) over these REST endpoints -- "one
// implementation" (spec rule 1): the session runtime itself never changes
// between local and central/agent mode, only which SessionStore backs it.
// That interface is the RECORD half only (#456): a thread's content -- the
// first message, the transcript, the inline handoff summary -- is written
// to the device's own content.db by SessionContentStore and never sent
// here; since the central migration (#462) the record routes do not take
// `brief` or `handoff_inline` at all. They're served here unconditionally
// (also reachable in env/local mode, harmless) rather than gated to
// google/central mode specifically.
//
// Who may do what is auth/session-access.ts's sessionAccess table, one line
// since #457 (docs/superpowers/specs/2026-09-22-local-sessions-design.md,
// "Access"): a thread is its owner's, for every action, `manage` included.
// The list routes below follow the same rule -- they return the caller's own
// sessions only, so no thread of another user is ever named here.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { DbClient } from "../infra/db.js";
import { z, type ZodType } from "zod";
import { getDb } from "../infra/db.js";
import {
  parseJsonBody,
  respondApiError,
  respondError,
  respondJson,
  type RequestIdentity,
} from "../http/middleware.js";
import { findVisibleNodeRow } from "./node-route-helpers.js";
import { sessionAccess, SessionAccessError, type SessionAccessAction } from "../auth/session-access.js";
import {
  claimHostRecords,
  deleteDraftSession,
  getLatestRunHostId,
  getSession,
  getSessionScope,
  getSessionWriteCount,
  listSessions,
  renameSession,
  transitionSessionState,
} from "../domain/sessions.js";
import { getResumeInfo } from "../domain/session-handoff.js";
import { getMirrorPath } from "../domain/sync/mirror-registry.js";
import { logAudit } from "../infra/audit.js";
import { getSessionRuntime } from "../boot/session-runtime.js";
import { respondSessionRefusal } from "./session-refusals.js";
import { getAdapter } from "../domain/runner/registry.js";
import { getInstanceEnv, instanceClaudeConfigDir } from "../domain/runner/instances.js";
import { resolveHostLabel, transcriptHostLabel } from "../domain/runner/hosts.js";
import { DbSessionStore } from "../domain/runner/store.js";
import { sessionContentStoreForProcess } from "../domain/runner/store-content.js";
import { EFFORT_LEVELS, type QuestionDecision } from "../domain/runner/types.js";
import { SESSION_STATES, type SessionRow, type SessionState } from "../shared/types.js";
import { LOCALES } from "../shared/i18n/config.js";
import type {
  SessionContextPart,
  SessionResumeInfo,
  SessionScopeRecord,
  SessionSummary,
} from "../shared/api-types.js";

export async function toSummary(row: SessionRow): Promise<SessionSummary> {
  // #428: the host is the latest run's, not the session row's -- the row's
  // own is where the thread started, the run's is where it last ran. Both
  // Relace rows and the chat header read it off the summary, so neither
  // needs a per-row GET /sessions/:id/runs.
  const db = getDb();
  const hostId = (await getLatestRunHostId(db, row.id)) ?? row.host_id;
  return {
    id: row.id,
    node_id: row.node_id,
    user_id: row.user_id,
    session_type: row.session_type,
    cli: row.cli,
    instance_id: row.instance_id,
    terminal_id: row.terminal_id,
    runner: row.runner,
    host_id: hostId,
    host_label: resolveHostLabel(hostId),
    waiting_since: row.waiting_since,
    state: row.state,
    name: row.name,
    name_is_custom: row.name_is_custom === 1,
    handoff_path: row.handoff_path,
    write_count: await getSessionWriteCount(db, row.id),
    model: row.model,
    effort: row.effort,
    context_used_tokens: row.context_used_tokens,
    context_max_tokens: row.context_max_tokens,
    created_at: row.created_at,
    last_active_at: row.last_active_at,
    closed_at: row.closed_at,
  };
}

// GET /sessions?state=running,suspended&limit=500 -- the caller's OWN
// sessions in the given states, raw rows (the consumer is
// CentralClient.listSessionRecords feeding the agent-mode live channel's
// initial session_state burst, which needs state/waiting_since/node_id and
// nothing curated). Visibility is the same one-line rule sessionAccess
// applies (#457): a thread is its owner's, so another user's row is never
// listed however visible its anchor node is. `state=draft` is accepted and
// answers with the caller's own drafts like any other state.
const ListSessionsQuery = z.object({
  state: z
    .string()
    .transform((v) => v.split(",").map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(z.enum(SESSION_STATES)).min(1)),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});

export async function handleListSessions(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  url: URL,
): Promise<void> {
  try {
    // `ids`: the caller's own sessions with these ids, any state -- what
    // the sync agent asks for the Relace tab's resume-info batch instead of
    // one GET per id.
    const idsParam = url.searchParams.get("ids");
    if (idsParam !== null) {
      const ids = [...new Set(idsParam.split(",").map((x) => x.trim()).filter(Boolean))];
      if (ids.length === 0 || ids.length > 200) {
        respondApiError(res, 400, "INVALID_REQUEST", "ids: 1 to 200 session ids");
        return;
      }
      const db = getDb();
      const rows: SessionRow[] = [];
      for (const id of ids) {
        const row = await getSession(db, id);
        if (row && row.user_id === identity.userId) rows.push(row);
      }
      respondJson(res, 200, { sessions: rows });
      return;
    }
    const parsed = ListSessionsQuery.safeParse({
      state: url.searchParams.get("state") ?? "running,suspended",
      limit: url.searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      respondApiError(res, 400, "INVALID_REQUEST", "invalid query", undefined, { issues: parsed.error.issues });
      return;
    }
    const db = getDb();
    const rows: SessionRow[] = [];
    for (const state of parsed.data.state) {
      rows.push(...(await listSessions(db, { state, user_id: identity.userId })));
    }
    rows.sort((a, b) => (a.last_active_at < b.last_active_at ? 1 : a.last_active_at > b.last_active_at ? -1 : 0));
    respondJson(res, 200, { sessions: rows.slice(0, parsed.data.limit) });
  } catch (err) {
    respondError(res, `${req.method} /sessions`, err);
  }
}

export async function handleListNodeSessions(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
  url: URL,
): Promise<void> {
  try {
    const db = getDb();
    if (!(await requireSessionNode(res, db, identity, nodeId))) return;

    const includeArchived = url.searchParams.get("include_archived") === "1";
    // The node's own read gate above decides whether the tab exists at all;
    // which threads it carries is the session rule (#457): the caller's own,
    // of every state, drafts (#374) included. Another user's thread on this
    // node is never returned, so the Relace tab of a shared node shows each
    // member their own work only.
    let rows = await listSessions(db, { node_id: nodeId, user_id: identity.userId });
    if (!includeArchived) {
      rows = rows.filter((r) => r.state !== "archived");
    }
    const sessions = await Promise.all(rows.map(toSummary));
    respondJson(res, 200, { sessions });
  } catch (err) {
    respondError(res, `${req.method} /nodes/${nodeId}/sessions`, err);
  }
}

// Shared guard for the single-session routes below: resolves sessionAccess
// and, on denial, writes the response itself (404, SESSION_NOT_FOUND) and
// returns null so the caller can just `return`.
async function guardSessionAccess(
  res: ServerResponse,
  db: DbClient,
  identity: RequestIdentity,
  sessionId: string,
  action: SessionAccessAction,
): Promise<SessionRow | null> {
  try {
    return await sessionAccess(db, identity, sessionId, action);
  } catch (err) {
    if (err instanceof SessionAccessError) {
      respondApiError(res, 404, err.code, err.message);
      return null;
    }
    throw err;
  }
}

// guardSessionAccess followed by the body parse of the mutating
// single-session routes; null once either has answered.
async function guardSessionBody<T>(
  req: IncomingMessage,
  res: ServerResponse,
  db: DbClient,
  identity: RequestIdentity,
  sessionId: string,
  action: SessionAccessAction,
  schema: ZodType<T>,
): Promise<{ existing: SessionRow; body: T } | null> {
  const existing = await guardSessionAccess(res, db, identity, sessionId, action);
  if (!existing) return null;
  const body = await parseJsonBody(req, res, schema);
  if (!body) return null;
  return { existing, body };
}

// A thread's node must exist and be visible to the caller; answers 404
// NODE_NOT_FOUND and returns false otherwise.
async function requireSessionNode(
  res: ServerResponse,
  db: DbClient,
  identity: RequestIdentity,
  nodeId: string,
): Promise<boolean> {
  if (await findVisibleNodeRow(db, identity, nodeId)) return true;
  respondApiError(res, 404, "NODE_NOT_FOUND", "node not found");
  return false;
}

// Raw SessionRow, not the curated SessionSummary other routes return: this
// is a brand new route with no web consumer yet, and CentralSessionStore's
// getSessionRecord needs every column (host_id, handoff_hash,
// agent_session_id) -- session-runtime.ts's own
// suspend()/resume() read session.handoff_hash/host_id off exactly this
// call, so a lossy summary would silently corrupt agent-mode's own
// suspend/resume behaviour.
export async function handleGetSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "read");
    if (!existing) return;
    respondJson(res, 200, existing);
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}`, err);
  }
}

// Rename (the original, terminal-era shape of this route) is its own
// dedicated case below -- a plain-rename call keeps renameSession's own
// audit action and name_is_custom flag, rather than the generic
// DbSessionStore.patchSession path the central record half (#323) added
// alongside it for state/waiting_since/handoff_* -- those are the fields
// CentralSessionStore.patchSession forwards here from the runtime, never
// something a human would type into a rename box.
const PatchSessionBody = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    state: z.enum(SESSION_STATES).optional(),
    waiting_since: z.string().nullable().optional(),
    handoff_path: z.string().nullable().optional(),
    handoff_hash: z.string().nullable().optional(),
    // Set together with state: "running" when a draft is promoted by its
    // first message (#374's CentralSessionStore.patchSession, in agent
    // mode, forwards these here). The message itself is content and stays
    // on the device (#456, #462).
    runner: z.string().optional(),
    instance_id: z.string().nullable().optional(),
    name_is_custom: z.boolean().optional(),
    // #375: the thread's own model/effort override.
    model: z.string().nullable().optional(),
    effort: z.enum(EFFORT_LEVELS).nullable().optional(),
    // v2 context ring: the runtime folds each context_usage event here
    // (CentralSessionStore.patchSession in a team workspace).
    context_used_tokens: z.number().int().nullable().optional(),
    context_max_tokens: z.number().int().nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "at least one field is required");

export async function handlePatchSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "message", PatchSessionBody);
    if (!guarded) return;
    const { existing, body } = guarded;

    const isPlainRename = body.name !== undefined && Object.keys(body).length === 1;
    if (isPlainRename) {
      // Historical shape (#192): a curated SessionSummary, not the raw row.
      const updated = await renameSession(db, identity.userId, sessionId, body.name!);
      respondJson(res, 200, await toSummary(updated));
      return;
    }
    // v2 rule 5: runner and instance are the thread's, chosen while it is
    // a draft. The promotion patch sets them together with state:
    // "running" and passes; a bare change on any other state is refused.
    const touchesRunner = body.runner !== undefined || body.instance_id !== undefined;
    if (touchesRunner && existing.state !== "draft" && body.state === undefined) {
      respondApiError(res, 409, "SESSION_NOT_DRAFT", "runner and instance can only change on a draft");
      return;
    }
    // #426: the live half of a model change (session-runtime.ts's in-memory
    // liveRuns) belongs to POST /sessions/:id/model, which the desktop
    // routes to the device driving the run; this route is the record half
    // only -- in sync-agent mode it IS central, where no run ever lives, so
    // calling setModel here could never reach one.
    // Central record half (#323): raw SessionRow, same reasoning as
    // handleGetSession above -- the caller is CentralSessionStore, which
    // needs every column back, not the curated summary.
    const updated = await new DbSessionStore(db).patchSession(sessionId, {
      name: body.name,
      state: body.state,
      waiting_since: body.waiting_since,
      handoff_path: body.handoff_path,
      handoff_hash: body.handoff_hash,
      runner: body.runner,
      instance_id: body.instance_id,
      name_is_custom: body.name_is_custom,
      model: body.model,
      effort: body.effort,
      context_used_tokens: body.context_used_tokens,
      context_max_tokens: body.context_max_tokens,
    });
    respondJson(res, 200, updated);
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}`, err);
  }
}

// #426: the thread's model/effort override. A device-local route
// (apps/server/shared/device-local-routes.json): the live half of a model
// change only exists in the process that drives the run, which in a team
// workspace is this device's sync agent, never the central server -- so the
// desktop sends it here and the record half rides along through the
// runtime's own store (DbSessionStore locally, CentralSessionStore in
// sync-agent mode). `effort` carries the same way but has no live setter,
// so for it this is a plain column write that the next run reads.
export const SetSessionModelBody = z
  .object({
    model: z.string().nullable().optional(),
    effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "model or effort is required");

export async function handleSetSessionModel(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "message", SetSessionModelBody);
    if (!guarded) return;
    const { body } = guarded;
    const updated = await getSessionRuntime().setModelAndEffort(sessionId, body);
    respondJson(res, 200, updated);
  } catch (err) {
    respondError(res, `POST /sessions/${sessionId}/model`, err);
  }
}

// #645: a draft opened while this device detected no runner has `runner:
// null` on its row; the composer asks the device to look again once it
// is open. A device-local route (device-local-routes.json): detection and
// the runner instances live on the device, the record half rides along
// through the runtime's own store. Raw row back, like POST .../model.
export async function handleRefreshDraftRunner(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "message");
    if (!existing) return;
    const updated = await getSessionRuntime().refreshDraftRunner(sessionId);
    respondJson(res, 200, updated);
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/runner-defaults`, err);
  }
}

// The thread's rename. A device-local route (device-local-routes.json) so
// it goes through the session runtime, which publishes the change to the
// live channel; a bare PATCH /sessions/:id writes the row and nothing else
// learns of it. Owner-only, same tier the PATCH rename has.
export const RenameSessionBody = z.object({
  name: z.string().trim().min(1, "name is required"),
});

export async function handleRenameSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "message", RenameSessionBody);
    if (!guarded) return;
    const { existing, body } = guarded;
    const updated = await getSessionRuntime().renameSession(sessionId, body.name);
    await logAudit(identity.userId, "session_rename", "session", sessionId, { from: existing.name, to: updated.name });
    respondJson(res, 200, await toSummary(updated));
  } catch (err) {
    respondError(res, `POST /sessions/${sessionId}/rename`, err);
  }
}

const StateBody = z.object({
  state: z.enum(SESSION_STATES),
});

export async function handleTransitionSessionState(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "stop", StateBody);
    if (!guarded) return;
    const { existing, body } = guarded;
    const target: SessionState = body.state;
    try {
      const updated = await transitionSessionState(db, identity.userId, sessionId, target);
      respondJson(res, 200, await toSummary(updated));
    } catch (transitionErr) {
      respondApiError(
        res,
        409,
        "INVALID_SESSION_TRANSITION",
        `invalid session state transition from ${existing.state} to ${target}`,
        { from: existing.state, to: target },
        { detail: String(transitionErr) },
      );
    }
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/state`, err);
  }
}

// The resume-info answer, built once for both routers: #456 made
// GET /sessions/:id/resume-info device-local (the inline handoff summary is
// content and lives in this device's content.db), so agent-router.ts serves
// it in a team workspace from the very same code.
export async function sessionResumeInfoPayload(
  session: SessionRow,
  mirrorRoot: string | null,
  requestedConfigDir: string | null,
): Promise<SessionResumeInfo> {
  // The instance's CLAUDE_CONFIG_DIR unless the caller named one: the
  // profile's CLI keeps its transcripts there (#469). The instance registry
  // is this device's runners.json, which is why this route is device-local.
  const instanceEnv = session.instance_id ? ((await getInstanceEnv(session.instance_id)) ?? {}) : {};
  const configDir = requestedConfigDir || instanceClaudeConfigDir(instanceEnv);
  const inline = (await sessionContentStoreForProcess().getContent(session.id))?.handoff_inline ?? null;
  const info = await getResumeInfo(session, mirrorRoot, { configDir, handoffInline: inline });
  return {
    session_id: session.id,
    handoff_path: info.handoffPath,
    handoff_changed: info.handoffChanged,
    handoff_checkable: info.handoffCheckable,
    conversation_resumable: info.conversationResumable,
    generated_by: info.generatedBy,
    reason: info.reason,
  };
}

// One request for every suspended row of the Relace tab (client traffic
// contract, rule 6). The caller's own sessions answer; anyone else's and
// unknown ids are left out -- the batch is never a 404.
export const ResumeInfoBatchBody = z.object({
  ids: z.array(z.string().min(1)).min(1).max(200),
  config_dir: z.string().min(1).optional(),
});

// The batch answer for rows already resolved to the caller's: one
// resume-info per row, each against the row owner's mirror of its node.
export async function resumeInfoBatch(
  sessions: readonly SessionRow[],
  configDir: string | null,
): Promise<{ infos: SessionResumeInfo[] }> {
  const infos: SessionResumeInfo[] = [];
  for (const session of sessions) {
    const mirrorRoot = session.node_id ? await getMirrorPath(session.user_id, session.node_id) : null;
    infos.push(await sessionResumeInfoPayload(session, mirrorRoot, configDir));
  }
  return { infos };
}

export async function handlePostSessionsResumeInfo(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
): Promise<void> {
  try {
    const body = await parseJsonBody(req, res, ResumeInfoBatchBody);
    if (!body) return;
    const db = getDb();
    const sessions: SessionRow[] = [];
    for (const id of new Set(body.ids)) {
      try {
        sessions.push(await sessionAccess(db, identity, id, "read"));
      } catch (err) {
        if (err instanceof SessionAccessError) continue;
        throw err;
      }
    }
    respondJson(res, 200, await resumeInfoBatch(sessions, body.config_dir ?? null));
  } catch (err) {
    respondError(res, `${req.method} /sessions/resume-info`, err);
  }
}

export async function handleGetSessionResumeInfo(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
  url: URL,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "read");
    if (!existing) return;
    const mirrorRoot = existing.node_id ? await getMirrorPath(identity.userId, existing.node_id) : null;
    // config_dir (#204): the CLI keeps its transcripts under
    // CLAUDE_CONFIG_DIR, so checkConversationResumable needs the profile
    // this session runs under instead of the default location. A caller may
    // still pass one (a desktop profile this process knows nothing about);
    // otherwise sessionResumeInfoPayload takes it from the session's own
    // provider instance (domain/runner/instances.ts).
    const configDir = url.searchParams.get("config_dir") || null;
    respondJson(res, 200, await sessionResumeInfoPayload(existing, mirrorRoot, configDir));
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/resume-info`, err);
  }
}

// The restart indicator (SessionChat header, #342): run age, write/read-set
// size, and read-set growth since the live run started -- purely a signals
// read, no session-runtime mutation, so it follows the same read-tier gate
// resume-info does rather than needing its own action in session-access.ts.
export async function handleGetSessionSignals(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "read");
    if (!existing) return;
    const signals = await getSessionRuntime().sessionSignals(sessionId);
    respondJson(res, 200, signals);
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/signals`, err);
  }
}

// `?part=login` reads the sign-in alone, without asking the runner.
export function sessionMcpPart(url: URL): "login" | undefined {
  return url.searchParams.get("part") === "login" ? "login" : undefined;
}

export const SessionMcpBody = z
  .object({
    action: z.enum(["reconnect", "enable", "disable", "login", "cancel_login"]),
    server: z.string().min(1).max(256).optional(),
  })
  .strict()
  .refine((b) => b.action === "cancel_login" || b.server !== undefined, {
    message: "server is required",
    path: ["server"],
  });

// The thread's MCP server panel (GET /sessions/:id/mcp): the servers the
// thread's runner loads and their state, and the latest sign-in. Owner-
// only like every thread read; it reads, never acts.
export async function handleGetSessionMcp(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
  url: URL,
): Promise<void> {
  try {
    if (!(await guardSessionAccess(res, getDb(), identity, sessionId, "read"))) return;
    const info = await getSessionRuntime().sessionMcp(sessionId, sessionMcpPart(url));
    if (!info) {
      respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
      return;
    }
    respondJson(res, 200, info);
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/mcp`, err);
  }
}

// POST /sessions/:id/mcp: one act on one server of the thread's runner.
// Owner-only at the message tier: it changes what the owner's run can
// reach, and a sign-in opens a browser on this device.
export async function handlePostSessionMcp(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const guarded = await guardSessionBody(req, res, getDb(), identity, sessionId, "message", SessionMcpBody);
    if (!guarded) return;
    const { action, server } = guarded.body;
    const info = await getSessionRuntime().sessionMcpAction(sessionId, action, server);
    await logAudit(identity.userId, "session_mcp", "session", sessionId, { action, server: server ?? null });
    respondJson(res, 200, info);
  } catch (err) {
    if (respondSessionRefusal(res, err)) return;
    respondError(res, `${req.method} /sessions/${sessionId}/mcp`, err);
  }
}

// `?part=breakdown|limits` reads one half alone; anything else reads both.
export function sessionContextPart(url: URL): SessionContextPart | undefined {
  const part = url.searchParams.get("part");
  return part === "breakdown" || part === "limits" ? part : undefined;
}

// The context ring's panel (GET /sessions/:id/context): the live run's
// context by category, the last counters and the account's plan limits.
// Owner-only like every thread read; it reads, never acts, so a viewer's
// read tier is enough.
export async function handleGetSessionContext(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
  url: URL,
): Promise<void> {
  try {
    if (!(await guardSessionAccess(res, getDb(), identity, sessionId, "read"))) return;
    const context = await getSessionRuntime().sessionContext(sessionId, sessionContextPart(url));
    if (!context) {
      respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
      return;
    }
    respondJson(res, 200, context);
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/context`, err);
  }
}

// #427: the session's persisted scope, by node id, plus the anchor node's
// name -- everything domain/session-handoff.ts's local suspend path reads
// off the graph db to fill a summary's "Zápisový rozsah" / "Čtecí rozsah"
// sections. A sync agent has neither table, so the same suspend reads them
// here instead of writing an empty-scope summary (#458: one implementation,
// this route is its `scope` seam in a team workspace). A pure read of the record half, so it
// follows the same read-tier gate resume-info and signals do.
export async function handleGetSessionScope(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "read");
    if (!existing) return;
    const scope = await getSessionScope(db, sessionId);
    const payload: SessionScopeRecord = {
      session_id: existing.id,
      node_name: existing.node_id ? await sessionNodeName(db, existing.node_id) : null,
      write_set: scope.filter((s) => s.writable === 1).map((s) => s.node_id),
      read_set: scope.map((s) => s.node_id),
    };
    respondJson(res, 200, payload);
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/scope`, err);
  }
}

async function sessionNodeName(db: DbClient, nodeId: string): Promise<string | null> {
  const res = await db.execute({ sql: "SELECT name FROM nodes WHERE id = ?", args: [nodeId] });
  return res.rows.length > 0 ? String(res.rows[0].name) : null;
}

// --- Tasks (runner batch): starting a session's task and driving its run --

// #538: the optional `locale` every session request that causes text for a
// person carries -- POST /sessions, a message, Předat, Pokračovat v nové
// session. Shared with api/agent-router.ts and api/sessions-ws.ts.
export const RequestLocale = z.enum(LOCALES).optional();
// The body of Předat and Pokračovat v nové session: nothing but the locale,
// and an empty body is fine.
export const SessionLocaleBody = z.object({ locale: RequestLocale });
// POST /sessions/:id/continue: `expect_state` is the state the action was
// offered on (a Relace row's closed or archived thread); the runtime refuses
// SESSION_STATE_CHANGED when the thread has moved on since.
export const ContinueSessionBody = SessionLocaleBody.extend({
  expect_state: z.enum(SESSION_STATES).optional(),
});

// Shared with api/agent-router.ts's POST /sessions: one schema, both routers.
// brief/runner optional (#374): a thread opens empty (spec rule 5, "no
// modal, no required field") -- omitting brief creates a draft instead of
// starting a task; runner is validated as required only in that case
// (a plain zod .optional() cannot express "required together").
export const StartSessionBody = z
  .object({
    node_id: z.string().min(1),
    brief: z.string().trim().min(1).optional(),
    runner: z.string().min(1).optional(),
    instance_id: z.string().min(1).nullable().optional(),
    policy: z.enum(["default", "auto"]).optional(),
    // #375: the thread's own model/effort override.
    model: z.string().nullable().optional(),
    effort: z.enum(EFFORT_LEVELS).nullable().optional(),
    // #460 "Navázat na handoff": a node-relative handoff path, i.e. exactly
    // what domain/session-handoff.ts's handoffRelativePath writes. The new
    // thread starts from that file's content -- no brief, and the runner is
    // resolved here rather than sent, so neither is accepted alongside it.
    handoff_path: z
      .string()
      .regex(/^wip\/sessions\/[A-Za-z0-9_-]+-handoff\.md$/, "handoff_path must be wip/sessions/<id>-handoff.md")
      .optional(),
    // #538: the language of text the device writes for this thread (see
    // SessionRequestOptions in domain/runner/session-runtime.ts).
    locale: RequestLocale,
  })
  .refine((b) => !(b.handoff_path && b.brief), {
    message: "handoff_path cannot be combined with brief",
    path: ["handoff_path"],
  });

export async function handleStartSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
): Promise<void> {
  try {
    const db = getDb();
    const body = await parseJsonBody(req, res, StartSessionBody);
    if (!body) return;

    if (!(await requireSessionNode(res, db, identity, body.node_id))) return;

    // #460 "Navázat na handoff": a new thread from a handoff file of this
    // node -- the runtime reads the file off this device's mirror, resolves
    // the runner the way a draft's is resolved, and starts the first run
    // with the summary as orientation.
    if (body.handoff_path) {
      try {
        const { session, run } = await getSessionRuntime().startFromHandoff({
          userId: identity.userId,
          nodeId: body.node_id,
          handoffPath: body.handoff_path,
          policy: body.policy,
          locale: body.locale,
        });
        await logAudit(identity.userId, "session_start", "session", session.id, {
          node_id: body.node_id,
          handoff_path: body.handoff_path,
        });
        const updated = await getSession(db, session.id);
        respondJson(res, 201, { session: await toSummary(updated ?? session), run });
      } catch (err) {
        if (respondSessionRefusal(res, err)) return;
        throw err;
      }
      return;
    }

    if (body.brief === undefined) {
      // No brief yet: a draft, not a task -- the first message
      // (POST /sessions/:id/messages) promotes it. Through the runtime, not
      // createDraftSession directly, because the runtime is what resolves
      // the organisation's default runner/instance onto the row (v2 rule
      // 5); its store here is DbSessionStore, so the row still lands in
      // this db.
      const session = await getSessionRuntime().createDraft({
        userId: identity.userId,
        nodeId: body.node_id,
        model: body.model,
        effort: body.effort,
        locale: body.locale,
      });
      await logAudit(identity.userId, "session_start", "session", session.id, {
        node_id: body.node_id,
        draft: true,
      });
      respondJson(res, 201, { session: await toSummary(session), run: null });
      return;
    }
    if (!body.runner) {
      respondApiError(res, 400, "RUNNER_REQUIRED", "runner is required when brief is given");
      return;
    }
    if (!getAdapter(body.runner)) {
      respondApiError(res, 400, "UNKNOWN_RUNNER", `unknown runner '${body.runner}'`, { runner: body.runner });
      return;
    }
    if (body.instance_id != null && (await getInstanceEnv(body.instance_id)) === null) {
      respondApiError(res, 400, "UNKNOWN_INSTANCE", `unknown instance '${body.instance_id}'`, {
        instanceId: body.instance_id,
      });
      return;
    }

    const { session, run } = await getSessionRuntime().startTask({
      userId: identity.userId,
      nodeId: body.node_id,
      brief: body.brief,
      runner: body.runner,
      instanceId: body.instance_id ?? null,
      policy: body.policy,
      model: body.model,
      effort: body.effort,
      locale: body.locale,
    });
    await logAudit(identity.userId, "session_start", "session", session.id, {
      node_id: body.node_id,
      runner: body.runner,
    });
    // startTask's own return value is the session row as of creation --
    // by the time it resolves, the run may already have opened a question
    // (waiting_since) or even completed, so re-fetch rather than serve a
    // stale snapshot (same reason the other task routes re-fetch below).
    const updated = await getSession(db, session.id);
    respondJson(res, 201, { session: await toSummary(updated ?? session), run });
  } catch (err) {
    respondError(res, `${req.method} /sessions`, err);
  }
}

export async function handleDeleteSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "message");
    if (!existing) return;
    if (existing.state !== "draft") {
      respondApiError(res, 409, "NOT_A_DRAFT", "only a draft session can be deleted");
      return;
    }
    await deleteDraftSession(db, identity.userId, sessionId);
    respondJson(res, 200, { deleted: true });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}`, err);
  }
}

export const MessageBody = z.object({
  text: z.string().trim().min(1),
  locale: RequestLocale,
});

export async function handleSendSessionMessage(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "message", MessageBody);
    if (!guarded) return;
    const { body } = guarded;

    try {
      await getSessionRuntime().sendMessage(sessionId, body.text, { locale: body.locale });
    } catch (err) {
      // #497: a resume with nothing to continue from on this device; #530:
      // NO_LIVE_RUN from the error's type.
      if (respondSessionRefusal(res, err)) return;
      throw err;
    }
    await logAudit(identity.userId, "session_message", "session", sessionId, {});
    respondJson(res, 202, { ok: true });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/messages`, err);
  }
}

const AnswerBody = z.object({
  decision: z.object({ value: z.union([z.string(), z.boolean(), z.record(z.string(), z.string())]) }),
});

export async function handleAnswerSessionQuestion(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
  requestId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "message", AnswerBody);
    if (!guarded) return;
    const { body } = guarded;

    const runtime = getSessionRuntime();
    const pending = runtime.pendingQuestion(sessionId);
    if (!pending || pending.request_id !== requestId) {
      respondApiError(res, 409, "NO_PENDING_QUESTION", "no pending question with this request_id");
      return;
    }
    const decision: QuestionDecision = { by: identity.userId, value: body.decision.value, at: new Date().toISOString() };
    await runtime.answer(sessionId, requestId, decision);
    await logAudit(identity.userId, "session_answer", "session", sessionId, { request_id: requestId });
    respondJson(res, 202, { ok: true });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/questions/${requestId}`, err);
  }
}

export async function handleInterruptSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "stop");
    if (!existing) return;
    await getSessionRuntime().interrupt(sessionId);
    await logAudit(identity.userId, "session_interrupt", "session", sessionId, {});
    const updated = await getSession(db, sessionId);
    respondJson(res, 200, { session: await toSummary(updated ?? existing) });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/interrupt`, err);
  }
}

// #378: "Pokračovat v nové session" (offered any time, beside the context
// ring) and "Navázat" (a closed thread, same call minus the prior close)
// both call this -- closes the current session (its summary is what seeds
// the new one, not the auto-summary/suspend path: this session ends up
// closed, never suspended) and starts a fresh one, running, on the same
// node. Owner-only, same tier resume used to be.
export async function handleContinueSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "resume", ContinueSessionBody);
    if (!guarded) return;
    const { body } = guarded;
    const { session, run } = await getSessionRuntime().continueSession(sessionId, {
      locale: body.locale,
      ...(body.expect_state ? { expectState: body.expect_state } : {}),
    });
    await logAudit(identity.userId, "session_continue", "session", sessionId, { new_session_id: session.id });
    respondJson(res, 200, { session: await toSummary(session), run });
  } catch (err) {
    // Same refusal mapping the agent router's continue route applies.
    if (respondSessionRefusal(res, err)) return;
    respondError(res, `${req.method} /sessions/${sessionId}/continue`, err);
  }
}

// #459 "Předat": hands the thread to another machine through its handoff
// file. Device-local -- the run, the transcript the summary is built from
// and the node's mirror are all on this device; only the record patch
// reaches the central server, through the runtime's own store. The whole
// operation is the runtime's (agent-router.ts serves the same verb in
// sync-agent mode, sessions-ws.ts the same frame).
export async function handleHandoffSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "stop", SessionLocaleBody);
    if (!guarded) return;
    const { body } = guarded;
    try {
      const { session, handoff_path } = await getSessionRuntime().handoff(sessionId, { locale: body.locale });
      await logAudit(identity.userId, "session_handoff", "session", sessionId, { handoff_path });
      respondJson(res, 200, { session: await toSummary(session), handoff_path });
    } catch (err) {
      if (respondSessionRefusal(res, err)) return;
      throw err;
    }
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/handoff`, err);
  }
}

export async function handleCloseSession(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "stop");
    if (!existing) return;
    const updated = await getSessionRuntime().closeSession(sessionId);
    await logAudit(identity.userId, "session_close", "session", sessionId, {});
    respondJson(res, 200, { session: await toSummary(updated) });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/close`, err);
  }
}

const MAX_EVENTS_LIMIT = 1000;
const DEFAULT_EVENTS_LIMIT = 200;

export async function handleListSessionEvents(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
  url: URL,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "read");
    if (!existing) return;

    const afterParam = url.searchParams.get("after");
    const limitParam = url.searchParams.get("limit");
    const after = afterParam !== null ? Number(afterParam) : undefined;
    const limit = Math.min(limitParam !== null ? Number(limitParam) : DEFAULT_EVENTS_LIMIT, MAX_EVENTS_LIMIT);

    const rows = await getSessionRuntime().listEvents(sessionId, { after, limit });
    const events = rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) as unknown }));
    const nextAfter = rows.length === limit ? rows[rows.length - 1].seq : null;
    // #458: the transcript lives on the device that ran the thread. A
    // device that did not run it has no rows to answer with and says where
    // they are instead of showing an empty chat.
    const transcriptHost = transcriptHostLabel(existing.host_id, rows.length);
    respondJson(res, 200, {
      events,
      next_after: nextAfter,
      ...(transcriptHost ? { transcript_host: transcriptHost } : {}),
    });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/events`, err);
  }
}

// --- Central record half (#323): CentralSessionStore's REST surface -----
// Every handler below is a thin wrapper over DbSessionStore -- the SAME
// class the local runtime uses -- bound to THIS server's own db, so a
// central/google-mode deployment (or, harmlessly, an env-mode one) can
// serve as the record of truth for an agent-mode sidecar's session runtime.

// Two shapes, one route: a task's record (runner known) and #374's draft
// (nothing known yet but the anchor node). A draft in central/agent mode
// has to be created here rather than device-side -- the row IS the thread,
// and central is where every other device reads it from.
const RecordSessionBody = z.union([
  z.object({
    draft: z.literal(true),
    node_id: z.string().min(1),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    // v2 rule 5: resolved on the device, recorded here.
    runner: z.string().nullable().optional(),
    instance_id: z.string().nullable().optional(),
    // #539: the language of the device's POST /sessions; the default name
    // is written in it (English when an older sidecar sends none).
    locale: RequestLocale,
  }),
  z.object({
    draft: z.literal(false).optional(),
    node_id: z.string().min(1),
    runner: z.string().min(1),
    instance_id: z.string().nullable().optional(),
    host_id: z.string().nullable().optional(),
    // #375: the thread's own model/effort override, carried over by
    // Pokračovat v nové session from the thread it continues.
    model: z.string().nullable().optional(),
    effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  }),
]);

// Record-only: creates the session row without starting a run (unlike
// POST /sessions, which is startTask's REST surface). The agent-mode
// sidecar's own session runtime starts the run itself, device-local, and
// then records it here via POST /sessions/:id/runs -- the deliberate split
// this route exists for is "one implementation" (rule 1): the runtime code
// path is identical in both modes, only the SessionStore backing it swaps.
const ClaimHostBody = z.object({
  host_id: z.string().trim().min(1).max(200),
  previous_host_ids: z.array(z.string().trim().min(1).max(200)).max(100),
});

// POST /hosts/claim (#578): a device whose id changed (the hostname slug
// before ids were stored in its data dir) takes its old records back. Only
// the caller's own threads are rewritten; repeating the call changes
// nothing.
export async function handleClaimHost(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
): Promise<void> {
  try {
    const body = await parseJsonBody(req, res, ClaimHostBody);
    if (!body) return;
    const claimed = await claimHostRecords(getDb(), {
      hostId: body.host_id,
      previousHostIds: body.previous_host_ids,
      userId: identity.userId,
    });
    if (claimed.sessions > 0 || claimed.runs > 0) {
      await logAudit(identity.userId, "host_claim", "host", body.host_id, {
        previous_host_ids: body.previous_host_ids,
        ...claimed,
      });
    }
    respondJson(res, 200, claimed);
  } catch (err) {
    respondError(res, `${req.method} /hosts/claim`, err);
  }
}

export async function handleCreateSessionRecord(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
): Promise<void> {
  try {
    const db = getDb();
    const body = await parseJsonBody(req, res, RecordSessionBody);
    if (!body) return;

    if (!(await requireSessionNode(res, db, identity, body.node_id))) return;

    const store = new DbSessionStore(db);
    const session =
      body.draft === true
        ? await store.createDraft({
            node_id: body.node_id,
            user_id: identity.userId,
            model: body.model,
            effort: body.effort,
            runner: body.runner ?? null,
            instance_id: body.instance_id ?? null,
            locale: body.locale,
          })
        : await store.createSession({
            node_id: body.node_id,
            user_id: identity.userId,
            runner: body.runner,
            instance_id: body.instance_id ?? null,
            host_id: body.host_id ?? null,
            model: body.model ?? null,
            effort: body.effort ?? null,
          });
    await logAudit(identity.userId, "session_record", "session", session.id, {
      node_id: body.node_id,
      ...(body.draft === true ? { draft: true } : { runner: body.runner }),
    });
    // Raw SessionRow, same reasoning as GET/PATCH /sessions/:id above.
    respondJson(res, 201, session);
  } catch (err) {
    respondError(res, `${req.method} /sessions/record`, err);
  }
}

const CreateRunBody = z.object({
  runner: z.string().min(1),
  instance_id: z.string().nullable().optional(),
  host_id: z.string().nullable().optional(),
  agent_session_id: z.string().nullable().optional(),
  resumed_from_run_id: z.string().nullable().optional(),
});

export async function handleCreateSessionRun(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const guarded = await guardSessionBody(req, res, db, identity, sessionId, "message", CreateRunBody);
    if (!guarded) return;
    const { body } = guarded;

    const run = await new DbSessionStore(db).createRun({
      session_id: sessionId,
      runner: body.runner,
      instance_id: body.instance_id ?? null,
      host_id: body.host_id ?? null,
      agent_session_id: body.agent_session_id ?? null,
      resumed_from_run_id: body.resumed_from_run_id ?? null,
    });
    respondJson(res, 201, { run });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/runs`, err);
  }
}

const RUN_END_REASONS = ["completed", "interrupted", "suspended", "error", "limit", "host_lost"] as const;
const PatchRunBody = z.object({
  ended_at: z.string().optional(),
  end_reason: z.enum(RUN_END_REASONS).optional(),
  agent_session_id: z.string().nullable().optional(),
  usage: z.unknown().optional(),
});

export async function handlePatchSessionRun(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
  runId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "message");
    if (!existing) return;
    const store = new DbSessionStore(db);
    const runs = await store.listRuns(sessionId);
    if (!runs.some((r) => r.id === runId)) {
      respondApiError(res, 404, "RUN_NOT_FOUND", "run not found");
      return;
    }
    const body = await parseJsonBody(req, res, PatchRunBody);
    if (!body) return;

    const run = await store.patchRun(runId, body);
    respondJson(res, 200, { run });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/runs/${runId}`, err);
  }
}

export async function handleListSessionRuns(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  sessionId: string,
): Promise<void> {
  try {
    const db = getDb();
    const existing = await guardSessionAccess(res, db, identity, sessionId, "read");
    if (!existing) return;
    const runs = await new DbSessionStore(db).listRuns(sessionId);
    respondJson(res, 200, { runs });
  } catch (err) {
    respondError(res, `${req.method} /sessions/${sessionId}/runs`, err);
  }
}

