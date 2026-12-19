// REST router for the central-mode sync agent (teammate mirrors). The
// sidecar in agent mode serves ONLY the local-only surface -- mirror
// creation, sync status/run, cross-mirror pending, write-scope and sandbox
// profiles -- backed by the central engine. Everything graph-shaped goes to
// the central server directly (the desktop proxy routes it there), so any
// other path landing here answers 501 agent_mode instead of a confusing 404.
//
// Response shapes intentionally mirror api/nodes.ts + api/write-scope.ts so
// the webview cannot tell which engine served it.
//
// Identity: the local env-token gate (loopback + per-launch token). Real
// authorization happens on the central server -- every graph-plane call the
// engine makes carries the user's device token.

import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, rename as fsRename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z, type ZodType } from "zod";
import type { RequestIdentity } from "../auth/request-identity.js";
import { parseBody, parseJsonBody, respondApiError, respondError, respondJson } from "../http/middleware.js";
import { isErrorCode } from "../shared/error-codes.js";
import { handleHealth } from "./health.js";
import { handleWriteScope } from "./write-scope.js";
import { handleExchangeHandoff, handleMintHandoff } from "./auth.js";
import type { CentralClient } from "../domain/sync/central/client.js";
import { CentralHttpError } from "../domain/sync/central/client.js";
import {
  readFileContent,
  readFileVersion,
  writeFileContent,
  FileContentError,
  type FileContentErrorCode,
} from "../domain/sync/file-content.js";
import {
  extractZipEntry,
  isShowtimePath,
  readShowtimePreview,
  SHOWTIME_PREVIEW_ENTRY,
} from "../domain/sync/showtime-preview.js";
import { readPreviewAssetLocal, requirePreviewAssetMime } from "../domain/sync/preview-asset.js";
import {
  computeSyncPendingCentral,
  createMirrorForNodeCentral,
  statusScanCentral,
  storeFileCentral,
  pullFileCentral,
  syncRunCentral,
  registerLocalFileCentral,
  loadNodeContext,
} from "../domain/sync/central/engine-central.js";
import { findEntryByFileId } from "../mcp/agent-tools.js";
import { guardAgentRestWrite } from "./write-gate.js";
import {
  fileCreateSchema,
  fileMoveSchema,
  fileRenameSchema,
  mirrorCreatePayload,
  respondMirrorCreateError,
} from "./node-route-helpers.js";
import { startSyncJob, getSyncJob, getCurrentSyncJob, withNodeSyncLock } from "../domain/sync/sync-jobs.js";
import { createAgentSessionRuntime } from "../boot/session-runtime.js";
import {
  RenameSessionBody,
  SetSessionModelBody,
  StartSessionBody,
  MessageBody,
  ContinueSessionBody,
  SessionLocaleBody,
  ResumeInfoBatchBody,
  resumeInfoBatch,
  sessionResumeInfoPayload,
  sessionContextPart,
  sessionMcpPart,
  SessionMcpBody,
} from "./sessions.js";
import { respondSessionRefusal } from "./session-refusals.js";
import type { SessionRuntime } from "../domain/runner/session-runtime.js";
import { getAdapter } from "../domain/runner/registry.js";
import { getInstanceEnv } from "../domain/runner/instances.js";
import type { QuestionDecision } from "../domain/runner/types.js";
import {
  handleClearRunnerOrgDefault,
  handleCreateRunnerInstance,
  handleDeleteRunnerInstance,
  handleListRunnerInstances,
  handleListRunnerModels,
  handleGetRunnerDefaults,
  handleGetRunnerCapabilities,
  handleGetLocalHost,
  handleListRunners,
  handleSetRunnerInstanceOrgDefault,
  handleUpdateRunnerInstance,
} from "./runners.js";
import { mimeFor, localHashFor, PullDirtyLocalError } from "../domain/sync/engine.js";
import { syncStatusPayload } from "../domain/sync/status-response.js";
import { safeMirrorJoin, deriveLocalPath, type Section } from "../domain/sync/remote-path.js";
import { getMirrorPath } from "../domain/sync/mirror-registry.js";
import { transcriptHostLabel } from "../domain/runner/hosts.js";
import { getLocalMirror } from "../domain/sync/local-db.js";
import { removeLocalCopyAndState } from "../domain/sync/local-cleanup.js";
import { trackPendingPush, clearPendingPushIfCurrent, awaitPendingPush } from "../domain/sync/pending-pushes.js";
import { getWatcherErrors } from "../domain/sync/watcher-error-buffer.js";
import { MirrorCreateError } from "../domain/sync/mirror-create.js";
import type {
  FileContentResponse,
  FileVersionResponse,
  NodeMirrorResponse,
  PreviewAssetResponse,
} from "../shared/api-types.js";

// A handful of device-local functions (readFileContent, writeFileContent,
// readShowtimePreview) take a db parameter their agent-mode callers cannot
// supply -- the agent has no graph db. Passing this sentinel documents the
// contract instead of hiding it.
const NO_DB = null;

// A central 404 relayed with the central server's own code and params
// (SESSION_NOT_FOUND, NOT_FOUND...); a 404 that carries no known code
// is the unknown node the graph plane answers, NODE_NOT_FOUND.
function respondCentral404(res: ServerResponse, err: unknown): boolean {
  if (err instanceof CentralHttpError && err.status === 404) {
    if (isErrorCode(err.code)) {
      respondApiError(res, 404, err.code, err.message, err.params);
    } else {
      respondApiError(res, 404, "NODE_NOT_FOUND", "node not found");
    }
    return true;
  }
  // A new thread is provisioned (its mirror made) before its record is
  // created, so an unknown node can surface from the mirror step first.
  if (err instanceof MirrorCreateError && err.code === "NODE_NOT_FOUND") {
    respondApiError(res, 404, "NODE_NOT_FOUND", "node not found");
    return true;
  }
  return false;
}

// The shared start of the device's rename/move: decode the
// /nodes/:id/files/:fileId/<verb> match, gate the node's write and parse the
// body. Null once the gate or the parse has answered.
async function parseNodeFileMutation<T>(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  match: RegExpMatchArray,
  schema: ZodType<T>,
): Promise<{ nodeId: string; fileId: string; body: T } | null> {
  const nodeId = decodeURIComponent(match[1]);
  const fileId = decodeURIComponent(match[2]);
  if (!guardAgentRestWrite(req, res, identity, nodeId)) return null;
  const body = await parseJsonBody(req, res, schema);
  if (!body) return null;
  return { nodeId, fileId, body };
}

// The IDOR guard of the device's delete/rename/move: a file this device
// mirrors must belong to the URL's node (else 404 FILE_NOT_ON_DEVICE, and
// false); one it does not mirror is null -- not an error, the route then
// forwards to central with no local step. A create's background upload
// still in flight for the mirrored path is awaited before returning, so it
// cannot land after the record changed.
async function findFileOnNodeForMutation(
  res: ServerResponse,
  client: CentralClient,
  userId: string,
  nodeId: string,
  fileId: string,
): Promise<Awaited<ReturnType<typeof findEntryByFileId>> | false> {
  const found = await findEntryByFileId(client, userId, fileId);
  if (found && found.nodeId !== nodeId) {
    respondApiError(res, 404, "FILE_NOT_ON_DEVICE", "file not found on this device");
    return false;
  }
  if (found?.entry.local_path) await awaitPendingPush(found.entry.local_path);
  return found;
}

// findFileOnNodeForMutation narrowed to what rename/move act on: the
// mirrored local path, or null when this device does not mirror the file.
async function mirroredPathForMutation(
  res: ServerResponse,
  client: CentralClient,
  userId: string,
  nodeId: string,
  fileId: string,
): Promise<string | null | false> {
  const found = await findFileOnNodeForMutation(res, client, userId, nodeId, fileId);
  if (found === false) return false;
  return found?.entry.local_path ?? null;
}

// --- File content over the device mirror -------------------------------
//
// GET/PUT /nodes/:id/file route HERE in a team workspace (Rust is_device_local_path)
// so the editor/preview works on files that exist only on this device --
// registered-but-unpushed or untracked mirror files are absent on the remote,
// and the central Drive-direct read would 404 them. A node with a local
// mirror reads/writes the mirror (same semantics as local mode: save is
// local-only, sync pushes later); without a mirror -- or when the file is
// pull-pending (registered remotely, not yet on disk) -- the call falls
// through to central via the device token, preserving today's behaviour.

// Status mapping for FileContentError, same table as api/files.ts.
const AGENT_CODE_STATUS: Record<FileContentErrorCode, number> = {
  NO_MIRROR: 409,
  NO_REMOTE: 409,
  NOT_FOUND: 404,
  NOT_EDITABLE: 415,
  CONFLICT: 409,
  EXISTS: 409,
  INVALID_PATH: 400,
  NO_PREVIEW: 422,
};

function respondFileContentError(res: ServerResponse, err: unknown): boolean {
  if (err instanceof FileContentError) {
    const extra = err.code === "CONFLICT" && err.currentVersion ? { currentVersion: err.currentVersion } : undefined;
    respondApiError(res, AGENT_CODE_STATUS[err.code], err.code, err.message, err.params, extra);
    return true;
  }
  return false;
}

// Relay a central error verbatim (status + code + params + currentVersion)
// so the webview sees the same shape the central text endpoint would
// produce. A central answer with no known code (a 5xx, a proxy's page) is
// INTERNAL_ERROR under the central status.
function respondCentralFileError(res: ServerResponse, err: unknown): boolean {
  if (err instanceof CentralHttpError) {
    const extra = err.currentVersion ? { currentVersion: err.currentVersion } : undefined;
    const code = isErrorCode(err.code) ? err.code : "INTERNAL_ERROR";
    respondApiError(res, err.status, code, err.message, err.params, extra);
    return true;
  }
  return false;
}

// Editable = text-ish; mirrors isEditableMime in file-content.ts (kept in
// sync deliberately). Guards the central byte fallback, which is binary-safe
// by design and would otherwise hand the text editor binary content.
function agentIsEditableMime(mime: string | null): boolean {
  if (mime === null) return true;
  if (mime.startsWith("text/")) return true;
  if (mime === "application/json") return true;
  return false;
}

const agentPutFileSchema = z.object({
  content: z.string(),
  baseVersion: z.string().optional(),
  force: z.boolean().optional(),
});

export type AgentRouteFn = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  identity: RequestIdentity,
) => Promise<boolean>;

export interface AgentRouterOpts {
  // The runtime this router drives. desktop.ts builds one per agent-mode
  // sidecar and hands the SAME instance to the live channel
  // (createAgentSessionsWsDeps), so a task started over REST is the one the
  // socket streams. Omitted: the router builds its own (tests).
  sessionRuntime?: SessionRuntime;
}

export function createAgentRouter(client: CentralClient, opts?: AgentRouterOpts): AgentRouteFn {
  // One session runtime per agent process, built once here -- same
  // lifetime as the process-wide local singleton (boot/session-runtime.ts's
  // getSessionRuntime), just bound to this client's CentralSessionStore
  // instead of the local db. Real authorization for every session action
  // happens on central (each SessionStore call is a REST round trip that
  // applies auth/session-access.ts's sessionAccess there, with central's
  // own identity resolved from the device token) -- guardAgentRestWrite
  // below is only the same local webview-proxy-trust posture every other
  // mutating route on this router already applies.
  const sessionRuntime = opts?.sessionRuntime ?? createAgentSessionRuntime(client);

  return async (req, res, url, identity) => {
    const method = req.method ?? "GET";
    const { pathname } = url;

    if (pathname === "/health") {
      handleHealth(res);
      return true;
    }

    // Showtime handoff in agent mode: the local sidecar mints against the
    // per-launch token (the same one Portuni's terminals get) and answers
    // the exchange with its own MCP front door; node access is central's
    // verdict (404 -> not visible), node name comes from sync-info.
    if (pathname === "/auth/handoff/exchange" && method === "POST") {
      await handleExchangeHandoff(req, res, async (nodeId) => (await client.syncInfo(nodeId)).node.name);
      return true;
    }
    if (pathname === "/auth/handoff" && method === "POST") {
      await handleMintHandoff(req, res, identity, (nodeId) => client.nodeExists(nodeId));
      return true;
    }

    if (pathname === "/scope" && method === "GET") {
      await handleWriteScope(req, res, identity, url);
      return true;
    }

    if (pathname === "/sync/pending" && method === "GET") {
      try {
        respondJson(res, 200, await computeSyncPendingCentral(client, identity.userId));
      } catch (err) {
        respondError(res, "GET /sync/pending", err);
      }
      return true;
    }

    // #202: same in-process buffer mirror-watcher.ts writes to -- this
    // front door and the local sidecar's own watcher run in the same
    // process, so no cross-process wiring is needed. No group-visibility
    // filter here: agent mode is always a single device's own user.
    if (pathname === "/sync/health" && method === "GET") {
      respondJson(res, 200, { errors: getWatcherErrors() });
      return true;
    }

    const syncStatusMatch = pathname.match(/^\/nodes\/([^/]+)\/sync-status$/);
    if (syncStatusMatch && method === "GET") {
      const nodeId = decodeURIComponent(syncStatusMatch[1]);
      try {
        const result = await statusScanCentral(client, {
          userId: identity.userId,
          nodeId,
          includeDiscovery: true,
        });
        respondJson(res, 200, syncStatusPayload(nodeId, result, result.new_local));
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `GET /nodes/${nodeId}/sync-status`, err);
      }
      return true;
    }

    const syncRunMatch = pathname.match(/^\/nodes\/([^/]+)\/sync$/);
    if (syncRunMatch && method === "POST") {
      const nodeId = decodeURIComponent(syncRunMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, nodeId)) return true;
      try {
        // Device-side counterpart of the same node lock api/nodes.ts's
        // handleSyncRun takes (#417): this route and this device's own
        // bulk sync job pool run in the same process, so a single-node
        // sync must not overlap the pool's run of that node.
        respondJson(
          res,
          200,
          await withNodeSyncLock(nodeId, () => syncRunCentral(client, { userId: identity.userId, nodeId })),
        );
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `POST /nodes/${nodeId}/sync`, err);
      }
      return true;
    }

    // Background multi-node sync job (#273): central-mode counterpart of
    // handleStartSyncJob/handleGetSyncJob (api/nodes.ts) -- "Synchronizovat
    // vše" starts one of these regardless of data mode, so this front door
    // needs the same three routes. guardAgentRestWrite is not actually
    // per-node (it only checks the webview-proxy posture), so one call
    // gates the whole batch instead of filtering node ids individually the
    // way local mode's filterRestWritableNodeIds does.
    if (pathname === "/sync/jobs" && method === "POST") {
      if (!guardAgentRestWrite(req, res, identity, "sync-jobs")) return true;
      const body = await parseJsonBody(req, res, z.object({ node_ids: z.array(z.string()).optional() }));
      if (!body) return true;
      try {
        let nodeIds = body.node_ids;
        if (!nodeIds) {
          const pending = await computeSyncPendingCentral(client, identity.userId);
          nodeIds = pending.nodes.filter((n) => n.total > 0).map((n) => n.node_id);
        }
        const job = startSyncJob({
          userId: identity.userId,
          nodeIds,
          runNode: (nodeId) => syncRunCentral(client, { userId: identity.userId, nodeId }),
        });
        respondJson(res, 202, job);
      } catch (err) {
        respondError(res, "POST /sync/jobs", err);
      }
      return true;
    }
    if (pathname === "/sync/jobs/current" && method === "GET") {
      respondJson(res, 200, { job: getCurrentSyncJob(identity.userId) });
      return true;
    }
    const syncJobMatch = pathname.match(/^\/sync\/jobs\/([^/]+)$/);
    if (syncJobMatch && method === "GET") {
      const job = getSyncJob(identity.userId, decodeURIComponent(syncJobMatch[1]));
      if (!job) {
        respondApiError(res, 404, "SYNC_JOB_NOT_FOUND", "job not found");
        return true;
      }
      respondJson(res, 200, job);
      return true;
    }

    // Runner registry + provider instances (#319): runners.json is this
    // device's own file, so the same handlers local mode's router.ts uses
    // serve it here -- no central round trip. Mutations carry the webview
    // proxy posture like every other REST write on the sync agent.
    if (pathname === "/runners" && method === "GET") {
      await handleListRunners(req, res);
      return true;
    }
    // #578: this device's id and label -- the central server cannot name
    // it, so the web labels its own threads from this answer.
    if (pathname === "/hosts/local" && method === "GET") {
      handleGetLocalHost(res);
      return true;
    }
    // #376: the model picker's list -- MUST match before the bare
    // /runners/instances handlers below, same precedence as local mode's
    // own router.ts.
    const runnerModelsMatch = pathname.match(/^\/runners\/([^/]+)\/models$/);
    if (runnerModelsMatch && method === "GET") {
      await handleListRunnerModels(req, res, decodeURIComponent(runnerModelsMatch[1]), url);
      return true;
    }
    const runnerDefaultsMatch = pathname.match(/^\/runners\/([^/]+)\/defaults$/);
    if (runnerDefaultsMatch && method === "GET") {
      await handleGetRunnerDefaults(req, res, decodeURIComponent(runnerDefaultsMatch[1]), url);
      return true;
    }
    const runnerCapabilitiesMatch = pathname.match(/^\/runners\/([^/]+)\/capabilities$/);
    if (runnerCapabilitiesMatch && method === "GET") {
      await handleGetRunnerCapabilities(req, res, decodeURIComponent(runnerCapabilitiesMatch[1]), url);
      return true;
    }
    if (pathname === "/runners/instances" && method === "GET") {
      await handleListRunnerInstances(req, res);
      return true;
    }
    if (pathname === "/runners/instances" && method === "POST") {
      if (!guardAgentRestWrite(req, res, identity, "runners")) return true;
      await handleCreateRunnerInstance(req, res);
      return true;
    }
    const runnerOrgDefaultMatch = pathname.match(/^\/runners\/instances\/([^/]+)\/org-default$/);
    if (runnerOrgDefaultMatch && method === "PUT") {
      if (!guardAgentRestWrite(req, res, identity, "runners")) return true;
      await handleSetRunnerInstanceOrgDefault(req, res, decodeURIComponent(runnerOrgDefaultMatch[1]));
      return true;
    }
    const runnerClearOrgDefaultMatch = pathname.match(/^\/runners\/org-defaults\/([^/]+)$/);
    if (runnerClearOrgDefaultMatch && method === "DELETE") {
      if (!guardAgentRestWrite(req, res, identity, "runners")) return true;
      await handleClearRunnerOrgDefault(req, res, decodeURIComponent(runnerClearOrgDefaultMatch[1]));
      return true;
    }
    const runnerInstanceMatch = pathname.match(/^\/runners\/instances\/([^/]+)$/);
    if (runnerInstanceMatch && (method === "PATCH" || method === "DELETE")) {
      if (!guardAgentRestWrite(req, res, identity, "runners")) return true;
      const id = decodeURIComponent(runnerInstanceMatch[1]);
      if (method === "PATCH") await handleUpdateRunnerInstance(req, res, id);
      else await handleDeleteRunnerInstance(req, res, id);
      return true;
    }

    // Sessions/tasks (runner batch, #323): device-local per is_device_local_path
    // (apps/desktop/src/lib.rs) -- PATCH /sessions/:id, GET /nodes/:id/
    // sessions and /overview stay central (unaffected here). The bare
    // POST /sessions is deliberately the ONLY session path this router
    // shares with the central "record half" -- central's own record
    // endpoint is POST /sessions/record so the two never collide.
    if (pathname === "/sessions" && method === "POST") {
      const body = await parseJsonBody(req, res, StartSessionBody);
      if (!body) return true;
      if (!guardAgentRestWrite(req, res, identity, body.node_id)) return true;
      // #374's draft thread: no brief yet, so no runner to resolve either
      // -- the first message promotes it (session-runtime.ts's
      // promoteDraftAndStart). The row itself is created through the
      // runtime's own store, which in this mode is CentralSessionStore,
      // i.e. central's POST /sessions/record draft shape.
      // #460 "Navázat na handoff": the file lives in THIS device's mirror
      // and the run starts here; only the new record is central's, through
      // the runtime's CentralSessionStore. Same call as the local router.
      if (body.handoff_path) {
        try {
          const { session, run } = await sessionRuntime.startFromHandoff({
            userId: identity.userId,
            nodeId: body.node_id,
            handoffPath: body.handoff_path,
            policy: body.policy,
            locale: body.locale,
          });
          const updated = await sessionRuntime.getSession(session.id);
          respondJson(res, 201, { session: updated ?? session, run });
        } catch (err) {
          if (respondSessionRefusal(res, err)) return true;
          if (respondCentral404(res, err)) return true;
          respondError(res, "POST /sessions", err);
        }
        return true;
      }
      if (body.brief === undefined) {
        try {
          const session = await sessionRuntime.createDraft({
            userId: identity.userId,
            nodeId: body.node_id,
            model: body.model,
            effort: body.effort,
            locale: body.locale,
          });
          respondJson(res, 201, { session, run: null });
        } catch (err) {
          if (respondCentral404(res, err)) return true;
          respondError(res, "POST /sessions", err);
        }
        return true;
      }
      if (!body.runner) {
        respondApiError(res, 400, "RUNNER_REQUIRED", "runner is required when brief is given");
        return true;
      }
      if (!getAdapter(body.runner)) {
        respondApiError(res, 400, "UNKNOWN_RUNNER", `unknown runner '${body.runner}'`, { runner: body.runner });
        return true;
      }
      if (body.instance_id != null && (await getInstanceEnv(body.instance_id)) === null) {
        respondApiError(res, 400, "UNKNOWN_INSTANCE", `unknown instance '${body.instance_id}'`, {
          instanceId: body.instance_id,
        });
        return true;
      }
      try {
        const { session, run } = await sessionRuntime.startTask({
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
        // Same reason as the local route: startTask's own return value is
        // the session row as of creation, before the run had a chance to
        // open a question or even finish.
        const updated = await sessionRuntime.getSession(session.id);
        respondJson(res, 201, { session: updated ?? session, run });
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, "POST /sessions", err);
      }
      return true;
    }

    const sessionMessagesMatch = pathname.match(/^\/sessions\/([^/]+)\/messages$/);
    if (sessionMessagesMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionMessagesMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      const body = await parseJsonBody(req, res, MessageBody);
      if (!body) return true;
      try {
        await sessionRuntime.sendMessage(sessionId, body.text, { locale: body.locale });
        respondJson(res, 202, { ok: true });
      } catch (err) {
        // #497: a resume with nothing to continue from on this device.
        if (respondSessionRefusal(res, err)) return true;
        respondError(res, `POST /sessions/${sessionId}/messages`, err);
      }
      return true;
    }

    const sessionQuestionMatch = pathname.match(/^\/sessions\/([^/]+)\/questions\/([^/]+)$/);
    if (sessionQuestionMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionQuestionMatch[1]);
      const requestId = decodeURIComponent(sessionQuestionMatch[2]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      const body = await parseJsonBody(
        req,
        res,
        z.object({ decision: z.object({ value: z.union([z.string(), z.boolean(), z.record(z.string(), z.string())]) }) }),
      );
      if (!body) return true;
      const pending = sessionRuntime.pendingQuestion(sessionId);
      if (!pending || pending.request_id !== requestId) {
        // A pending question exists only for a run this device drives for
        // the thread's owner; with none, a thread central does not return
        // is the access rule's 404, the same as the local router answers.
        try {
          if (!(await sessionRuntime.getSession(sessionId))) {
            respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
            return true;
          }
        } catch (err) {
          if (respondCentral404(res, err)) return true;
          respondError(res, `POST /sessions/${sessionId}/questions/${requestId}`, err);
          return true;
        }
        respondApiError(res, 409, "NO_PENDING_QUESTION", "no pending question with this request_id");
        return true;
      }
      try {
        const decision: QuestionDecision = {
          by: identity.userId,
          value: body.decision.value,
          at: new Date().toISOString(),
        };
        await sessionRuntime.answer(sessionId, requestId, decision);
        respondJson(res, 202, { ok: true });
      } catch (err) {
        respondError(res, `POST /sessions/${sessionId}/questions/${requestId}`, err);
      }
      return true;
    }

    // #426: the composer's model/effort change. The live half (the running
    // Query's own model) only exists in THIS process -- central's runtime
    // never drives a run -- so the desktop routes the verb here; the record
    // half rides along through the runtime's CentralSessionStore, i.e. a
    // PATCH /sessions/:id on central.
    const sessionModelMatch = pathname.match(/^\/sessions\/([^/]+)\/model$/);
    if (sessionModelMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionModelMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      const body = await parseJsonBody(req, res, SetSessionModelBody);
      if (!body) return true;
      try {
        const session = await sessionRuntime.setModelAndEffort(sessionId, body);
        respondJson(res, 200, session);
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `POST /sessions/${sessionId}/model`, err);
      }
      return true;
    }

    // The thread's rename: through THIS process's runtime so its live
    // channel fans the new name out to every window; the record half rides
    // along through CentralSessionStore (a PATCH /sessions/:id on central).
    const sessionRenameMatch = pathname.match(/^\/sessions\/([^/]+)\/rename$/);
    if (sessionRenameMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionRenameMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      const body = await parseJsonBody(req, res, RenameSessionBody);
      if (!body) return true;
      try {
        const session = await sessionRuntime.renameSession(sessionId, body.name);
        respondJson(res, 200, session);
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `POST /sessions/${sessionId}/rename`, err);
      }
      return true;
    }

    // #645: a runner-less draft asks again. Detection and the instances are
    // this device's; the row's runner/instance are written through the
    // runtime's CentralSessionStore (a PATCH /sessions/:id on central,
    // which enforces the owner).
    const sessionRunnerDefaultsMatch = pathname.match(/^\/sessions\/([^/]+)\/runner-defaults$/);
    if (sessionRunnerDefaultsMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionRunnerDefaultsMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      try {
        const session = await sessionRuntime.refreshDraftRunner(sessionId);
        respondJson(res, 200, session);
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `POST /sessions/${sessionId}/runner-defaults`, err);
      }
      return true;
    }

    const sessionInterruptMatch = pathname.match(/^\/sessions\/([^/]+)\/interrupt$/);
    if (sessionInterruptMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionInterruptMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      try {
        await sessionRuntime.interrupt(sessionId);
        const session = await sessionRuntime.getSession(sessionId);
        if (!session) {
          respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
          return true;
        }
        respondJson(res, 200, { session });
      } catch (err) {
        respondError(res, `POST /sessions/${sessionId}/interrupt`, err);
      }
      return true;
    }

    // #378: "Pokračovat v nové session" / "Navázat" -- closes this session
    // and starts a new one on the same node, seeded with its summary.
    const sessionContinueMatch = pathname.match(/^\/sessions\/([^/]+)\/continue$/);
    if (sessionContinueMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionContinueMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      const body = await parseJsonBody(req, res, ContinueSessionBody);
      if (!body) return true;
      try {
        const { session, run } = await sessionRuntime.continueSession(sessionId, {
          locale: body.locale,
          ...(body.expect_state ? { expectState: body.expect_state } : {}),
        });
        respondJson(res, 200, { session, run });
      } catch (err) {
        if (respondSessionRefusal(res, err)) return true;
        respondError(res, `POST /sessions/${sessionId}/continue`, err);
      }
      return true;
    }

    const sessionCloseMatch = pathname.match(/^\/sessions\/([^/]+)\/close$/);
    if (sessionCloseMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionCloseMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      try {
        const session = await sessionRuntime.closeSession(sessionId);
        respondJson(res, 200, { session });
      } catch (err) {
        respondError(res, `POST /sessions/${sessionId}/close`, err);
      }
      return true;
    }

    // #459: "Předat" -- device-local for the same reason interrupt/close
    // are: the run, the transcript the summary is built from and the
    // node's mirror are all here. Only the record patch reaches central,
    // through the runtime's CentralSessionStore.
    const sessionHandoffMatch = pathname.match(/^\/sessions\/([^/]+)\/handoff$/);
    if (sessionHandoffMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionHandoffMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      const body = await parseJsonBody(req, res, SessionLocaleBody);
      if (!body) return true;
      try {
        const { session, handoff_path } = await sessionRuntime.handoff(sessionId, { locale: body.locale });
        respondJson(res, 200, { session, handoff_path });
      } catch (err) {
        if (respondSessionRefusal(res, err)) return true;
        respondError(res, `POST /sessions/${sessionId}/handoff`, err);
      }
      return true;
    }

    const sessionSignalsMatch = pathname.match(/^\/sessions\/([^/]+)\/signals$/);
    if (sessionSignalsMatch && method === "GET") {
      const sessionId = decodeURIComponent(sessionSignalsMatch[1]);
      try {
        const signals = await sessionRuntime.sessionSignals(sessionId);
        // A live run here is a thread this device drives for its owner; with
        // none, a thread central does not return is the access rule's 404.
        if (signals.runAgeMs === null && !(await sessionRuntime.getSession(sessionId))) {
          respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
          return true;
        }
        respondJson(res, 200, signals);
      } catch (err) {
        respondError(res, `GET /sessions/${sessionId}/signals`, err);
      }
      return true;
    }

    // The context ring's panel. The record comes from central, so a thread
    // central does not return to this user is the access rule's 404; a
    // thread another device drives answers its last counters and names
    // that device.
    const sessionContextMatch = pathname.match(/^\/sessions\/([^/]+)\/context$/);
    if (sessionContextMatch && method === "GET") {
      const sessionId = decodeURIComponent(sessionContextMatch[1]);
      try {
        const context = await sessionRuntime.sessionContext(sessionId, sessionContextPart(url));
        if (!context) {
          respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
          return true;
        }
        respondJson(res, 200, context);
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `GET /sessions/${sessionId}/context`, err);
      }
      return true;
    }

    // The thread's MCP server panel. The runner, its profile and its
    // sign-ins are this device's; the record comes from central, so a
    // thread central does not return to this user is the access rule's
    // 404, and a thread another device drives is refused here.
    const sessionMcpMatch = pathname.match(/^\/sessions\/([^/]+)\/mcp$/);
    if (sessionMcpMatch && method === "GET") {
      const sessionId = decodeURIComponent(sessionMcpMatch[1]);
      try {
        const info = await sessionRuntime.sessionMcp(sessionId, sessionMcpPart(url));
        if (!info) {
          respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
          return true;
        }
        respondJson(res, 200, info);
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `GET /sessions/${sessionId}/mcp`, err);
      }
      return true;
    }
    if (sessionMcpMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionMcpMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, "sessions")) return true;
      const body = await parseJsonBody(req, res, SessionMcpBody);
      if (!body) return true;
      try {
        respondJson(res, 200, await sessionRuntime.sessionMcpAction(sessionId, body.action, body.server));
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        if (respondSessionRefusal(res, err)) return true;
        respondError(res, `POST /sessions/${sessionId}/mcp`, err);
      }
      return true;
    }

    // The Relace tab's one request for every suspended row (client traffic
    // contract, rule 6): the records come from central in one request too
    // (GET /sessions?ids=, listSessionRecordsByIds) where the client has
    // it; the answers are this device's, as for the single route below.
    if (pathname === "/sessions/resume-info" && method === "POST") {
      const body = await parseJsonBody(req, res, ResumeInfoBatchBody);
      if (!body) return true;
      try {
        const ids = [...new Set(body.ids)];
        const rows = client.listSessionRecordsByIds
          ? await client.listSessionRecordsByIds(ids)
          : (await Promise.all(ids.map((id) => sessionRuntime.getSession(id)))).filter(
              (s): s is NonNullable<typeof s> => s !== null,
            );
        respondJson(res, 200, await resumeInfoBatch(rows, body.config_dir ?? null));
      } catch (err) {
        respondError(res, "POST /sessions/resume-info", err);
      }
      return true;
    }

    // #456: resume-info moved from the central list to the device-local
    // one -- the inline handoff summary it reports is content, and content
    // lives in this device's content.db. The mirror it hashes the handoff
    // file against is this device's too, so central could never have
    // answered it correctly for a team workspace anyway.
    const sessionResumeInfoMatch = pathname.match(/^\/sessions\/([^/]+)\/resume-info$/);
    if (sessionResumeInfoMatch && method === "GET") {
      const sessionId = decodeURIComponent(sessionResumeInfoMatch[1]);
      try {
        const session = await sessionRuntime.getSession(sessionId);
        if (!session) {
          respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
          return true;
        }
        const mirrorRoot = session.node_id ? await getMirrorPath(session.user_id, session.node_id) : null;
        const configDir = url.searchParams.get("config_dir") || null;
        respondJson(res, 200, await sessionResumeInfoPayload(session, mirrorRoot, configDir));
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `GET /sessions/${sessionId}/resume-info`, err);
      }
      return true;
    }

    const sessionEventsMatch = pathname.match(/^\/sessions\/([^/]+)\/events$/);
    if (sessionEventsMatch && method === "GET") {
      const sessionId = decodeURIComponent(sessionEventsMatch[1]);
      const after = url.searchParams.get("after");
      const limit = url.searchParams.get("limit");
      try {
        // The record first, as the local router's access guard does: a
        // session central does not return is a 404 whatever the query says.
        const session = await sessionRuntime.getSession(sessionId);
        if (!session) {
          respondApiError(res, 404, "SESSION_NOT_FOUND", "session not found");
          return true;
        }
        const rows = await sessionRuntime.listEvents(sessionId, {
          after: after !== null ? Number(after) : undefined,
          limit: limit !== null ? Number(limit) : undefined,
        });
        const events = rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) as unknown }));
        // #458: the transcript is this device's content.db. A thread the
        // record says ran on another device has none here, and the answer
        // says so rather than looking like an empty chat.
        const transcriptHost = transcriptHostLabel(session?.host_id ?? null, rows.length);
        respondJson(res, 200, { events, ...(transcriptHost ? { transcript_host: transcriptHost } : {}) });
      } catch (err) {
        respondError(res, `GET /sessions/${sessionId}/events`, err);
      }
      return true;
    }

    // Create (#266): a device with a mirror owns the bytes, same as local
    // mode's createFile -- write into the mirror, register the record
    // WITHOUT waiting on the Drive upload, and push in the background.
    // Central's own create (adapter-direct) does adapter.put before
    // answering, taking ~2s and leaving the device with no baseline at all
    // once the editor's own local-only save lands -- reconcile then sees a
    // local hash with no last_synced_hash and a remote hash of md5(""),
    // which is a genuine (if permanent) conflict from its point of view.
    // Skipping straight to the mirror avoids ever creating that state:
    // the record starts in the ordinary "push" classification (registered,
    // current_remote_hash null, local hash cached) and only becomes clean
    // once the background push lands, exactly like any other new local file.
    const createFileMatch = pathname.match(/^\/nodes\/([^/]+)\/files$/);
    if (createFileMatch && method === "POST") {
      const nodeId = decodeURIComponent(createFileMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, nodeId)) return true;
      const body = await parseJsonBody(req, res, fileCreateSchema);
      if (!body) return true;
      const filename = body.filename;
      if (
        filename.includes("/") ||
        filename.includes("\\") ||
        filename.includes("\0") ||
        filename === "." ||
        filename === ".."
      ) {
        respondApiError(res, 400, "INVALID_PATH", `invalid filename: ${filename}`, { path: filename });
        return true;
      }
      const section: Section = body.section ?? "wip";
      try {
        const mirrorRoot = await getMirrorPath(identity.userId, nodeId);
        if (!mirrorRoot) {
          // No mirror on this device: central creates it directly
          // (mirror-less, adapter-direct) exactly as a non-agent-mode
          // create would.
          const f = await client.createFile(nodeId, {
            filename,
            section,
            subpath: body.subpath ?? null,
            content: body.content,
          });
          respondJson(res, 201, f);
          return true;
        }
        const subSegs = body.subpath ? body.subpath.split("/").filter((s) => s.length > 0) : [];
        let abs: string;
        try {
          abs = safeMirrorJoin(mirrorRoot, section, ...subSegs, filename);
        } catch {
          respondApiError(res, 400, "INVALID_PATH", "invalid path", { path: filename });
          return true;
        }
        try {
          await stat(abs);
          respondApiError(res, 409, "EXISTS", `file already exists: ${filename}`, { filename });
          return true;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, Buffer.from(body.content ?? "", "utf8"));

        // Record-only register -- no Drive call, so this answers fast.
        const reg = await registerLocalFileCentral(client, {
          userId: identity.userId,
          nodeId,
          localPath: abs,
        });
        const relative_path = abs.startsWith(`${mirrorRoot}/`)
          ? abs.slice(mirrorRoot.length + 1)
          : [section, ...subSegs, filename].join("/");
        respondJson(res, 201, {
          id: reg.file_id,
          filename,
          status: section === "outputs" ? "output" : "wip",
          local_path: abs,
          relative_path,
          mime_type: mimeFor(filename),
        });
        // Push to Drive in the background -- the response above must not
        // wait on it. storeFileCentral re-registers (idempotent) and PUTs
        // the bytes with an ifAbsent precondition (no last_synced_hash yet
        // on a brand-new record), then writes the last_synced_hash baseline
        // that flips the row from "push" to "clean".
        // Tracked per path (pending-pushes.ts, shared with agent-transport.ts's
        // MCP dispatch, #277) so a later delete/resolve/move on the same
        // file -- through EITHER entry point -- waits for it
        // (awaitPendingPush) instead of racing the upload: an adapter.put
        // landing after the record was deleted would recreate the remote
        // object as an orphan and undo the confirmed delete.
        const push = storeFileCentral(client, { userId: identity.userId, nodeId, localPath: abs })
          .then(() => undefined)
          .catch((e) => {
            console.error(`[portuni:agent] background push after create failed for ${abs}:`, e);
          })
          .finally(() => {
            clearPendingPushIfCurrent(abs, push);
          });
        trackPendingPush(abs, push);
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `POST /nodes/${nodeId}/files`, err);
      }
      return true;
    }

    // Conflict / deleted_local resolution -- the agent-mode counterpart of
    // handleResolveFile in api/nodes.ts. findEntryByFileId fans out across
    // this user's mirrored nodes (there is no local graph db to look the
    // file up by id directly) and derives the real local path; keep_local
    // force-pushes it past any stale-hash precondition, take_remote/restore
    // force/plain-pull the remote bytes down.
    const resolveMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/([^/]+)\/resolve$/);
    if (resolveMatch && method === "POST") {
      const nodeId = decodeURIComponent(resolveMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, nodeId)) return true;
      const fileId = decodeURIComponent(resolveMatch[2]);
      try {
        const body = (await parseBody(req)) as { action?: string } | undefined;
        const action = body?.action;
        if (action !== "keep_local" && action !== "take_remote" && action !== "restore") {
          respondApiError(res, 400, "INVALID_RESOLVE_ACTION", "action must be keep_local | take_remote | restore");
          return true;
        }
        // findEntryByFileId fans out across every node this device has
        // mirrored, not just the URL's nodeId -- IDOR guard: require the
        // file to actually resolve to THIS node before touching it (a
        // caller cannot resolve node B's file by addressing node A's URL),
        // checked before any adapter or filesystem work. Same not-found
        // shape either way.
        const found = await findEntryByFileId(client, identity.userId, fileId);
        if (!found || found.nodeId !== nodeId || !found.entry.local_path) {
          respondApiError(res, 404, "FILE_NOT_ON_DEVICE", "file not found on this device");
          return true;
        }
        await awaitPendingPush(found.entry.local_path);
        if (action === "keep_local") {
          await storeFileCentral(client, {
            userId: identity.userId,
            nodeId,
            localPath: found.entry.local_path,
            force: true,
          });
        } else {
          await pullFileCentral(client, {
            userId: identity.userId,
            nodeId,
            entry: found.entry,
            force: action === "take_remote",
          });
        }
        respondJson(res, 200, { file_id: fileId, action, status: "ok" });
      } catch (err) {
        if (err instanceof PullDirtyLocalError) {
          respondApiError(res, 409, "PULL_DIRTY_LOCAL", err.message);
          return true;
        }
        if (respondCentral404(res, err)) return true;
        respondError(res, `POST /nodes/${nodeId}/files/${fileId}/resolve`, err);
      }
      return true;
    }

    // Rename: central owns the record + remote step (CentralClient.renameFile,
    // the same POST a non-agent-mode rename hits), but only THIS device can
    // rename the mirror copy -- without that step the local file kept its
    // old name, so the next scan reported the renamed record as missing
    // locally AND the old name as a new untracked file. Same shape as the
    // MCP portuni_move_file after-step (applyLocalAfterProxiedMutation).
    // Also waits for a create's in-flight background upload on this path,
    // so the upload cannot land at the old remote path after the rename.
    const renameFileMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/([^/]+)\/rename$/);
    if (renameFileMatch && method === "POST") {
      const request = await parseNodeFileMutation(req, res, identity, renameFileMatch, fileRenameSchema);
      if (!request) return true;
      const { nodeId, fileId, body } = request;
      const fn = body.new_filename;
      if (fn.includes("/") || fn.includes("\\") || fn.includes("\0") || fn === "." || fn === "..") {
        respondApiError(res, 400, "INVALID_PATH", `invalid filename: ${fn}`, { path: fn });
        return true;
      }
      try {
        // Same IDOR guard as delete/resolve: a file this device mirrors must
        // belong to THIS node; one it does not mirror is simply not found
        // here and forwards to central with no local step.
        const oldLocal = await mirroredPathForMutation(res, client, identity.userId, nodeId, fileId);
        if (oldLocal === false) return true;
        const r = await client.renameFile(nodeId, fileId, fn);
        if (oldLocal && (r as { status?: unknown }).status === "ok") {
          const newLocal = join(dirname(oldLocal), fn);
          if (newLocal !== oldLocal) {
            try {
              await fsRename(oldLocal, newLocal);
              await localHashFor(newLocal, fileId, null).catch(() => null);
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                // No local copy (pull-pending) -- nothing to rename here.
              } else {
                // #279 finding 13: central already committed the record +
                // remote rename -- a local failure past this point (a
                // permission error, a destination collision) must report
                // repair_needed like the move handler above, not a raw 500
                // that implies nothing happened.
                respondJson(res, 200, {
                  ...r,
                  status: "repair_needed",
                  detail: { local_error: (e as Error).message },
                  repair_hint:
                    "Remote already renamed; the local copy could not be renamed. Rename it manually, or delete the local copy and pull.",
                });
                return true;
              }
            }
          }
        }
        respondJson(res, 200, r);
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `POST /nodes/${nodeId}/files/${fileId}/rename`, err);
      }
      return true;
    }

    // Move (#278): same shape as rename above -- central owns the record +
    // remote step (CentralClient.moveFileRecord, the same POST a
    // non-agent-mode move hits, whose own local disk step no-ops since the
    // central server has no mirror), but only THIS device can relocate the
    // mirror copy. Without this handler the desktop sent the move straight
    // to central (is_device_local_path never matched it), central moved the
    // record + remote object, and the device's local file just sat at the
    // old path forever -- the next slow sync then saw the new path as
    // deleted_local and the old path as untracked, adopting/pushing the
    // stale copy as a second file.
    const moveFileMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/([^/]+)\/move$/);
    if (moveFileMatch && method === "POST") {
      const request = await parseNodeFileMutation(req, res, identity, moveFileMatch, fileMoveSchema);
      if (!request) return true;
      const { nodeId, fileId, body } = request;
      if (body.new_node_id && body.new_node_id !== nodeId) {
        if (!guardAgentRestWrite(req, res, identity, body.new_node_id)) return true;
      }
      try {
        // Same IDOR guard as rename/resolve/delete.
        const oldLocal = await mirroredPathForMutation(res, client, identity.userId, nodeId, fileId);
        if (oldLocal === false) return true;
        const r = (await client.moveFileRecord(nodeId, fileId, {
          new_section: body.new_section,
          new_subpath: body.new_subpath ?? null,
          new_filename: body.new_filename,
          new_node_id: body.new_node_id,
          confirmed: body.confirmed ?? false,
        })) as {
          status?: string;
          requires_confirmation?: boolean;
          new_remote_path?: string;
          [key: string]: unknown;
        };
        // Unconfirmed -- central returned a preview, nothing committed yet.
        // No local step: there is nothing on disk to move.
        if (r.requires_confirmation || !oldLocal || r.status !== "ok" || !r.new_remote_path) {
          respondJson(res, 200, r);
          return true;
        }
        // Confirmed and committed on central -- relocate this device's own
        // mirror copy. The target node may differ from the URL's node
        // (cross-node move), so its mirror root/nodeRoot must be resolved
        // independently rather than reusing the source node's context.
        const targetNodeId = body.new_node_id ?? nodeId;
        const targetCtx = await loadNodeContext(client, identity.userId, targetNodeId);
        let newLocal: string | null = null;
        if (targetCtx.mirrorRoot) {
          try {
            newLocal = deriveLocalPath({
              mirrorRoot: targetCtx.mirrorRoot,
              nodeRoot: targetCtx.nodeRoot,
              remotePath: r.new_remote_path,
            });
          } catch {
            newLocal = null;
          }
        }
        if (!newLocal) {
          // The target node isn't mirrored on this device (or the derived
          // path was rejected) -- there is nowhere to put the file. The
          // record and remote object already moved; only the local half is
          // incomplete, so report repair_needed rather than silently
          // leaving a stale copy at the old path with no signal.
          respondJson(res, 200, {
            ...r,
            status: "repair_needed",
            detail: { ...(r.detail as object | undefined), local_reason: "target_not_mirrored" },
            repair_hint:
              "Remote already moved; this device has no mirror for the target node, so the local copy could not be relocated. Remove it manually or mirror the target node and pull.",
          });
          return true;
        }
        if (newLocal === oldLocal) {
          respondJson(res, 200, r);
          return true;
        }
        try {
          await mkdir(dirname(newLocal), { recursive: true });
          await fsRename(oldLocal, newLocal);
          await localHashFor(newLocal, fileId, null).catch(() => null);
          respondJson(res, 200, r);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            // No local copy to move (pull-pending) -- nothing to do here.
            respondJson(res, 200, r);
          } else {
            respondJson(res, 200, {
              ...r,
              status: "repair_needed",
              detail: { ...(r.detail as object | undefined), local_error: (e as Error).message },
              repair_hint:
                "Remote already moved; the local copy could not be relocated. Move or copy it manually, or run portuni_pull to re-download.",
            });
          }
        }
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `POST /nodes/${nodeId}/files/${fileId}/move`, err);
      }
      return true;
    }

    // Delete (#254): the record + remote step is adapter-direct on the
    // central server (deleteFileRecord), same as a non-agent-mode delete --
    // but the server has no device mirror to clean up, so without this
    // handler the local copy stayed on disk and the mirror-watcher's
    // backfill sweep re-registered it right after the DB row was removed.
    // Confirm-first is enforced here rather than round-tripped through a
    // preview: the only caller (the web UI's deleteFile()) always confirms
    // client-side first and sends confirmed=true directly.
    const deleteFileMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/([^/]+)$/);
    if (deleteFileMatch && method === "DELETE") {
      const nodeId = decodeURIComponent(deleteFileMatch[1]);
      const fileId = decodeURIComponent(deleteFileMatch[2]);
      if (!guardAgentRestWrite(req, res, identity, nodeId)) return true;
      if (url.searchParams.get("confirmed") !== "true") {
        respondApiError(res, 400, "CONFIRMATION_REQUIRED", "confirmed=true required");
        return true;
      }
      try {
        // Same IDOR guard as /resolve: a file this device DOES mirror must
        // actually belong to THIS node before anything is touched. A file on
        // a node this device has no mirror for is not found here at all --
        // that is not an error: the route is local-only for every node
        // (is_device_local_path), so it forwards to central's own delete
        // exactly as a non-agent-mode delete would, with no local step.
        // The helper also waits out a create's in-flight background upload
        // for this path, or its adapter.put would land after the record is
        // gone and resurrect the remote object as an orphan.
        const found = await findFileOnNodeForMutation(res, client, identity.userId, nodeId, fileId);
        if (found === false) return true;
        // Record + remote object first (the source of truth); only clean up
        // the local copy once that has actually succeeded. Central answers
        // 200 with { status: "repair_needed" } when the remote delete
        // failed and it deliberately KEPT the record -- same contract the
        // MCP path checks in applyLocalAfterProxiedMutation -- so the local
        // copy and file_state must stay put then too, or an unsynced local
        // edit would be lost for a delete that never happened.
        const r = await client.deleteFileRecord(nodeId, fileId);
        if (found && (r as { status?: unknown }).status === "ok") {
          // file_state is only cleared once the local copy is actually
          // confirmed gone (#275) -- otherwise a failed rm here left an
          // orphan with no identity proof, which the next sync's discovery
          // scan read as new content and adopted/pushed back, resurrecting
          // a confirmed deletion. central.deleteFileRecord already wrote
          // the tombstone, so a leftover copy is still cleaned up by that
          // sync's tombstone cleanup even when this rm fails here.
          await removeLocalCopyAndState(found.entry.local_path, fileId);
        }
        respondJson(res, 200, r);
      } catch (err) {
        if (respondCentral404(res, err)) return true;
        respondError(res, `DELETE /nodes/${nodeId}/files/${fileId}`, err);
      }
      return true;
    }

    const fileContentMatch = pathname.match(/^\/nodes\/([^/]+)\/file$/);
    if (fileContentMatch && (method === "GET" || method === "PUT")) {
      const nodeId = decodeURIComponent(fileContentMatch[1]);
      if (method === "PUT" && !guardAgentRestWrite(req, res, identity, nodeId)) return true;
      const relPath = url.searchParams.get("path");
      if (!relPath) {
        respondApiError(res, 400, "PATH_PARAM_REQUIRED", "path query param required");
        return true;
      }
      const mirror = await getLocalMirror(identity.userId, nodeId);

      if (method === "GET" && url.searchParams.get("as") === "preview-asset") {
        // A stylesheet, font or image the HTML preview inlines (same read as
        // api/files.ts): the mirror copy, or central's when the file is not
        // on this device yet.
        try {
          const mime = requirePreviewAssetMime(relPath);
          let asset: { bytes: Buffer; version: string } | null = null;
          if (mirror) {
            try {
              asset = await readPreviewAssetLocal({ userId: identity.userId, nodeId, relPath });
            } catch (err) {
              if (!(err instanceof FileContentError && err.code === "NOT_FOUND")) throw err;
            }
          }
          asset ??= await client.getFileRaw(nodeId, relPath);
          const payload: PreviewAssetResponse = {
            content_base64: asset.bytes.toString("base64"),
            version: asset.version,
            mime_type: mime,
          };
          respondJson(res, 200, payload);
        } catch (err) {
          if (respondFileContentError(res, err)) return true;
          if (respondCentralFileError(res, err)) return true;
          respondError(res, `GET /nodes/${nodeId}/file`, err);
        }
        return true;
      }

      if (method === "GET") {
        if (mirror) {
          try {
            // A .showtime deck reads as the preview.html it carries; the
            // reader never touches the DB when a mirror holds the file.
            const args = { userId: identity.userId, nodeId, relPath };
            // The open-file poll asks for the version only (client traffic
            // contract, rule 5): the hash of the mirror copy, no content.
            if (url.searchParams.get("version_only") === "1") {
              respondJson(res, 200, { version: await readFileVersion(args) } satisfies FileVersionResponse);
              return true;
            }
            const r = isShowtimePath(relPath)
              ? await readShowtimePreview(NO_DB, args)
              : await readFileContent(NO_DB, args);
            const payload: FileContentResponse = {
              content: r.content,
              version: r.version,
              filename: r.filename,
              mime_type: r.mime_type,
              local_path: r.local_path,
            };
            respondJson(res, 200, payload);
            return true;
          } catch (err) {
            // NOT_FOUND on disk = pull-pending file; try central below.
            if (!(err instanceof FileContentError && err.code === "NOT_FOUND")) {
              if (respondFileContentError(res, err)) return true;
              respondError(res, `GET /nodes/${nodeId}/file`, err);
              return true;
            }
          }
        }
        try {
          const filename = relPath.split("/").pop() ?? relPath;
          const mime = mimeFor(filename);
          if (url.searchParams.get("version_only") === "1") {
            const { version } = await client.downloadFile(nodeId, relPath, null);
            respondJson(res, 200, { version } satisfies FileVersionResponse);
            return true;
          }
          const raw = await client.getFileRaw(nodeId, relPath);
          if (isShowtimePath(relPath)) {
            let entry: Buffer | null = null;
            try {
              entry = extractZipEntry(raw.bytes, SHOWTIME_PREVIEW_ENTRY);
            } catch (e) {
              respondApiError(
                res,
                422,
                "NO_PREVIEW",
                `not a readable .showtime bundle (${(e as Error).message}): ${relPath}`,
                { path: relPath },
              );
              return true;
            }
            if (!entry) {
              respondApiError(
                res,
                422,
                "NO_PREVIEW",
                `bundle carries no ${SHOWTIME_PREVIEW_ENTRY}; save it with a newer Showtime: ${relPath}`,
                { path: relPath },
              );
              return true;
            }
            const payload: FileContentResponse = {
              content: entry.toString("utf8"),
              version: raw.version,
              filename,
              mime_type: "text/html",
              local_path: null,
            };
            respondJson(res, 200, payload);
            return true;
          }
          if (!agentIsEditableMime(mime) || raw.bytes.includes(0)) {
            respondApiError(res, 415, "NOT_EDITABLE", `file is not editable text: ${relPath}`, { path: relPath });
            return true;
          }
          const payload: FileContentResponse = {
            content: raw.bytes.toString("utf8"),
            version: raw.version,
            filename,
            mime_type: mime,
            local_path: null,
          };
          respondJson(res, 200, payload);
        } catch (err) {
          if (respondCentralFileError(res, err)) return true;
          respondError(res, `GET /nodes/${nodeId}/file`, err);
        }
        return true;
      }

      // PUT
      const body = await parseJsonBody(req, res, agentPutFileSchema);
      if (!body) return true;
      if (isShowtimePath(relPath)) {
        // The editor holds the bundled preview, never the bundle's text.
        respondApiError(
          res,
          415,
          "NOT_EDITABLE",
          `a .showtime bundle is read-only here; edit it in Showtime: ${relPath}`,
          { path: relPath },
        );
        return true;
      }
      try {
        if (mirror) {
          const r = await writeFileContent(NO_DB, {
            userId: identity.userId,
            nodeId,
            relPath,
            content: body.content,
            baseVersion: body.baseVersion,
            force: body.force,
          });
          respondJson(res, 200, { version: r.version });
          return true;
        }
        const r = await client.putFileRaw(nodeId, relPath, Buffer.from(body.content, "utf8"), {
          baseVersion: body.baseVersion,
          force: body.force,
        });
        respondJson(res, 200, { version: r.version });
      } catch (err) {
        if (respondFileContentError(res, err)) return true;
        if (respondCentralFileError(res, err)) return true;
        respondError(res, `PUT /nodes/${nodeId}/file`, err);
      }
      return true;
    }

    // Read-only device mirror lookup. Central serves node-detail with
    // local_mirror:null (no device state), so the web overlays this. Rust's
    // is_device_local_path already routes /nodes/:id/mirror here for any method.
    const mirrorReadMatch = pathname.match(/^\/nodes\/([^/]+)\/mirror$/);
    if (mirrorReadMatch && method === "GET") {
      const nodeId = decodeURIComponent(mirrorReadMatch[1]);
      const m = await getLocalMirror(identity.userId, nodeId);
      const payload: NodeMirrorResponse = {
        node_id: nodeId,
        local_mirror: m
          ? { local_path: m.local_path, registered_at: m.registered_at }
          : null,
      };
      respondJson(res, 200, payload);
      return true;
    }

    const mirrorMatch = pathname.match(/^\/nodes\/([^/]+)\/mirror$/);
    if (mirrorMatch && method === "POST") {
      const nodeId = decodeURIComponent(mirrorMatch[1]);
      if (!guardAgentRestWrite(req, res, identity, nodeId)) return true;
      try {
        const result = await createMirrorForNodeCentral(client, identity.userId, { nodeId });
        // Folder URLs come from the central server (/nodes/:id/folder-url
        // stays a central route); the agent doesn't resolve them.
        respondJson(res, result.created ? 201 : 200, mirrorCreatePayload(result, null));
      } catch (err) {
        if (err instanceof MirrorCreateError) {
          respondMirrorCreateError(res, err);
          return true;
        }
        respondError(res, `POST /nodes/${nodeId}/mirror`, err);
      }
      return true;
    }

    // Anything else is a graph-plane route that belongs on the central
    // server; landing here means a proxy misroute. Be loud about it.
    // `error` stays "agent_mode": the route-parity test and older clients
    // recognise the misroute by it.
    respondApiError(res, 501, "NOT_SERVED_BY_SYNC_AGENT", "agent_mode", undefined, {
      detail: "route not served by the local sync agent; use the central server",
    });
    return true;
  };
}
