// REST router. Pattern-matches the request URL/method and dispatches to
// the per-resource handler. Kept here (rather than spread across resource
// files) so the URL-shape rules — most importantly the
// /responsibilities/:id/assignments precedence over the bare
// /responsibilities/:id handlers — live in one place.

import { handleGetChanges } from "./changes.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RequestIdentity } from "../auth/request-identity.js";
import { minScopeForRoute } from "../auth/min-scopes.js";
import { scopeAtLeast } from "../auth/roles.js";
import { respondApiError } from "../http/middleware.js";
import { getDb } from "../infra/db.js";
import {
  handleLogin,
  handleDesktopConfig,
  handleMe,
  handlePatchMe,
  handleMintDeviceToken,
  handleListDeviceTokens,
  handleRevokeDeviceToken,
  handleListOAuthGrants,
  handleRevokeOAuthGrant,
  handleListAccountUsers,
  handleListUsersAdmin,
  handleInviteUser,
  handleMintHandoff,
  handleExchangeHandoff,
  localNodeAccessible,
  localNodeName,
} from "./auth.js";
import { handleHealth } from "./health.js";
import { handleGraph } from "./graph.js";
import { handleGetOverview } from "./overview.js";
import { handleWriteScope } from "./write-scope.js";
import { handleListUsers } from "./users.js";
import {
  handleCreateActor,
  handleDeleteActor,
  handleListActors,
  handleUpdateActor,
} from "./actors.js";
import {
  handleAssignResponsibility,
  handleCreateResponsibility,
  handleDeleteResponsibility,
  handleListResponsibilities,
  handleUnassignResponsibility,
  handleUpdateResponsibility,
  handleReorderResponsibilities,
} from "./responsibilities.js";
import {
  handleCreateDataSource,
  handleDeleteDataSource,
  handleListDataSources,
  handleUpdateDataSource,
} from "./data-sources.js";
import {
  handleCreateTool,
  handleDeleteTool,
  handleListTools,
  handleUpdateTool,
} from "./tools.js";
import {
  handleCreateFile,
  handleDeleteFile,
  handleGetFileContent,
  handleGetSyncInfo,
  handlePutFileContent,
  handleRegisterFile,
  handleRegisterFilesBatch,
  handleRenameFile,
  handleMoveFile,
  handleSyncInfoBatch,
} from "./files.js";
import {
  handleCreateNode,
  handleCreateNodeMirror,
  handleDeleteNode,
  handleFileUrl,
  handleFolderUrl,
  handleGetNode,
  handleGetNodeOrientation,
  handleNodeConfigBatch,
  handleMoveNode,
  handlePatchNode,
  handlePositions,
  handleRemoteSweep,
  handleResolveFile,
  handleSyncHealth,
  handleSyncWatch,
  handleSyncPending,
  handleSyncRun,
  handleSyncStatus,
  handleStartSyncJob,
  handleGetSyncJob,
  handleGetCurrentSyncJob,
} from "./nodes.js";
import { handleCreateEdge, handleDeleteEdge } from "./edges.js";
import { guardRestSessionWrite } from "./write-gate.js";
import { handleGetNodeAccess, handleListGroups, handlePutNodeAccess } from "./access.js";
import {
  handleCountAccessRequests,
  handleListAccessRequests,
  handleListNodeAccessRequests,
  handleRequestNodeAccess,
  handleResolveAccessRequest,
} from "./access-requests.js";
import {
  handleArchiveEvent,
  handleCreateEvent,
  handleUpdateEvent,
} from "./events.js";
import {
  handleAnswerSessionQuestion,
  handleClaimHost,
  handleCloseSession,
  handleContinueSession,
  handleHandoffSession,
  handleCreateSessionRecord,
  handleCreateSessionRun,
  handleDeleteSession,
  handleGetSession,
  handleGetSessionResumeInfo,
  handlePostSessionsResumeInfo,
  handleGetSessionScope,
  handleGetSessionSignals,
  handleGetSessionContext,
  handleGetSessionMcp,
  handlePostSessionMcp,
  handleInterruptSession,
  handleListNodeSessions,
  handleListSessionEvents,
  handleListSessionRuns,
  handlePatchSession,
  handleSetSessionModel,
  handleRenameSession,
  handleRefreshDraftRunner,
  handlePatchSessionRun,
  handleSendSessionMessage,
  handleStartSession,
  handleListSessions,
  handleTransitionSessionState,
} from "./sessions.js";
import {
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
  handleClearRunnerOrgDefault,
} from "./runners.js";

// A sub-router takes the request and returns true if it handled the route
// (response written or in flight), false to fall through to the next group.
type SubRouter = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
) => Promise<boolean>;

// Dispatch table. Order matters where prefixes overlap: routeFiles MUST come
// before routeNodes because both own the /nodes/ prefix -- routeNodes' bare
// `/nodes/:id` matcher would otherwise swallow `/nodes/:id/file(s)` paths and
// treat "id/file" as a node id. The other groups own disjoint prefixes.
const SUB_ROUTERS: SubRouter[] = [
  routeSystem,
  routeActors,
  routeResponsibilities,
  routeDataSources,
  routeTools,
  routeFiles,
  routeNodes,
  routeEdges,
  routeEvents,
  routeAccessRequests,
  routeSessions,
  routeRunners,
];

// Returns true when the route was handled (response written or in flight).
// Falls through to a 404 by the caller when none match.
export async function routeApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  identity: RequestIdentity,
): Promise<boolean> {
  const method = req.method ?? "GET";

  // Global role gate: check minimum scope for this route before dispatching.
  // This must be checked BEFORE all route handlers, including /auth/login, /me,
  // and device token operations. /auth/login requires "read" scope, which the
  // placeholder identity has, so login remains reachable.
  const required = minScopeForRoute(method, url.pathname);
  if (!scopeAtLeast(identity.globalScope, required)) {
    respondApiError(res, 403, "FORBIDDEN", "forbidden", { requiredScope: required }, { required_scope: required });
    return true;
  }

  // Auth routes handled first. /auth/desktop-config is fully public (no
  // token, no identity check — see AUTH_PUBLIC_PATHS); login is public in
  // google mode; the rest below need identity.
  if (url.pathname === "/auth/desktop-config" && req.method === "GET") {
    handleDesktopConfig(res);
    return true;
  }
  // Showtime handoff: exchange is public (AUTH_PUBLIC_PATHS) and loopback
  // only; mint needs the caller's bearer and access to the node.
  if (url.pathname === "/auth/handoff/exchange" && req.method === "POST") {
    await handleExchangeHandoff(req, res, (nodeId) => localNodeName(getDb(), nodeId));
    return true;
  }
  if (url.pathname === "/auth/handoff" && req.method === "POST") {
    await handleMintHandoff(req, res, identity, (nodeId) =>
      localNodeAccessible(getDb(), identity, nodeId),
    );
    return true;
  }
  if (url.pathname === "/auth/login" && req.method === "POST") {
    await handleLogin(req, res);
    return true;
  }
  if (url.pathname === "/auth/groups" && req.method === "GET") {
    await handleListGroups(req, res, identity, url);
    return true;
  }
  // /auth/users/admin and /auth/users/invite MUST match before the bare
  // /auth/users route below, or the startsWith-style prefix would never be
  // reached (kept as exact-path checks here, but order still matters if
  // /auth/users is ever loosened to a prefix match).
  if (url.pathname === "/auth/users/admin" && req.method === "GET") {
    await handleListUsersAdmin(req, res);
    return true;
  }
  if (url.pathname === "/auth/users/invite" && req.method === "POST") {
    await handleInviteUser(req, res, identity);
    return true;
  }
  if (url.pathname === "/auth/users" && req.method === "GET") {
    await handleListAccountUsers(req, res);
    return true;
  }
  if (url.pathname === "/me" && req.method === "GET") {
    await handleMe(req, res, identity);
    return true;
  }
  if (url.pathname === "/me" && req.method === "PATCH") {
    await handlePatchMe(req, res, identity);
    return true;
  }
  if (url.pathname === "/device-tokens" && req.method === "POST") {
    await handleMintDeviceToken(req, res, identity);
    return true;
  }
  if (url.pathname === "/device-tokens" && req.method === "GET") {
    await handleListDeviceTokens(req, res, identity);
    return true;
  }
  const dtMatch = url.pathname.match(/^\/device-tokens\/([^/]+)$/);
  if (dtMatch && req.method === "DELETE") {
    await handleRevokeDeviceToken(req, res, identity, dtMatch[1]);
    return true;
  }
  if (url.pathname === "/auth/oauth-grants" && req.method === "GET") {
    await handleListOAuthGrants(req, res, identity);
    return true;
  }
  const grantMatch = url.pathname.match(/^\/auth\/oauth-grants\/([^/]+)$/);
  if (grantMatch && req.method === "DELETE") {
    await handleRevokeOAuthGrant(req, res, identity, grantMatch[1]);
    return true;
  }

  for (const sub of SUB_ROUTERS) {
    if (await sub(req, res, url, method, identity)) return true;
  }
  return false;
}

// --- System: health, graph, scope, users ---
async function routeSystem(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/health") {
    handleHealth(res);
    return true;
  }
  if (pathname === "/graph" && method === "GET") {
    await handleGraph(req, res, identity);
    return true;
  }
  if (pathname === "/changes" && method === "GET") {
    await handleGetChanges(req, res, identity, url);
    return true;
  }
  if (pathname === "/overview" && method === "GET") {
    await handleGetOverview(req, res, identity);
    return true;
  }
  if (pathname === "/scope" && method === "GET") {
    await handleWriteScope(req, res, identity, url);
    return true;
  }
  if (pathname === "/users" && method === "GET") {
    await handleListUsers(req, res);
    return true;
  }
  if (pathname === "/sync/pending" && method === "GET") {
    await handleSyncPending(req, res, identity);
    return true;
  }
  if (pathname === "/sync/health" && method === "GET") {
    await handleSyncHealth(req, res, identity);
    return true;
  }
  if (pathname === "/sync/watch" && method === "GET") {
    await handleSyncWatch(req, res);
    return true;
  }
  if (pathname === "/sync/jobs" && method === "POST") {
    await handleStartSyncJob(req, res, identity);
    return true;
  }
  // Checked before the /sync/jobs/:id pattern below -- "current" would
  // otherwise be swallowed as a literal job id.
  if (pathname === "/sync/jobs/current" && method === "GET") {
    await handleGetCurrentSyncJob(req, res, identity);
    return true;
  }
  const jobMatch = pathname.match(/^\/sync\/jobs\/([^/]+)$/);
  if (jobMatch && method === "GET") {
    await handleGetSyncJob(req, res, identity, decodeURIComponent(jobMatch[1]));
    return true;
  }
  return false;
}

// --- Actors ---
async function routeActors(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/actors" && method === "GET") {
    await handleListActors(req, res, url);
    return true;
  }
  if (pathname === "/actors" && method === "POST") {
    await handleCreateActor(req, res, identity);
    return true;
  }
  if (pathname.startsWith("/actors/")) {
    const id = decodeURIComponent(pathname.slice("/actors/".length));
    if (method === "PATCH") {
      await handleUpdateActor(req, res, identity, id);
      return true;
    }
    if (method === "DELETE") {
      await handleDeleteActor(req, res, identity, id);
      return true;
    }
  }
  return false;
}

// --- Responsibilities & assignments ---
// Match assignments BEFORE the bare /responsibilities/:id routes so the
// longer URL doesn't get swallowed by PATCH/DELETE handlers.
async function routeResponsibilities(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  const assignMatch = pathname.match(
    /^\/responsibilities\/([^/]+)\/assignments(?:\/([^/]+))?$/,
  );
  if (assignMatch) {
    const respId = decodeURIComponent(assignMatch[1]);
    const actorIdFromPath = assignMatch[2]
      ? decodeURIComponent(assignMatch[2])
      : undefined;
    if (method === "POST" && !actorIdFromPath) {
      await handleAssignResponsibility(req, res, identity, respId);
      return true;
    }
    if (method === "DELETE" && actorIdFromPath) {
      await handleUnassignResponsibility(req, res, identity, respId, actorIdFromPath);
      return true;
    }
  }
  if (pathname === "/responsibilities" && method === "GET") {
    await handleListResponsibilities(req, res, url);
    return true;
  }
  if (pathname === "/responsibilities" && method === "POST") {
    await handleCreateResponsibility(req, res, identity);
    return true;
  }
  if (pathname === "/responsibilities/reorder" && method === "POST") {
    await handleReorderResponsibilities(req, res, identity);
    return true;
  }
  if (pathname.startsWith("/responsibilities/")) {
    const id = decodeURIComponent(pathname.slice("/responsibilities/".length));
    if (method === "PATCH") {
      await handleUpdateResponsibility(req, res, identity, id);
      return true;
    }
    if (method === "DELETE") {
      await handleDeleteResponsibility(req, res, identity, id);
      return true;
    }
  }
  return false;
}

// --- Data sources ---
async function routeDataSources(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/data-sources" && method === "GET") {
    await handleListDataSources(req, res, url);
    return true;
  }
  if (pathname === "/data-sources" && method === "POST") {
    await handleCreateDataSource(req, res, identity);
    return true;
  }
  if (pathname.startsWith("/data-sources/")) {
    const id = decodeURIComponent(pathname.slice("/data-sources/".length));
    if (method === "DELETE") {
      await handleDeleteDataSource(req, res, identity, id);
      return true;
    }
    if (method === "PATCH") {
      await handleUpdateDataSource(req, res, identity, id);
      return true;
    }
  }
  return false;
}

// --- Tools (entity attribute) ---
async function routeTools(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/tools" && method === "GET") {
    await handleListTools(req, res, url);
    return true;
  }
  if (pathname === "/tools" && method === "POST") {
    await handleCreateTool(req, res, identity);
    return true;
  }
  if (pathname.startsWith("/tools/")) {
    const id = decodeURIComponent(pathname.slice("/tools/".length));
    if (method === "DELETE") {
      await handleDeleteTool(req, res, identity, id);
      return true;
    }
    if (method === "PATCH") {
      await handleUpdateTool(req, res, identity, id);
      return true;
    }
  }
  return false;
}

// --- Files (content + lifecycle). MUST be registered before routeNodes:
// routeNodes' `pathname.startsWith("/nodes/")` would otherwise swallow
// /nodes/:id/file and treat "id/file" as a node id. ---
async function routeFiles(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;

  const contentMatch = pathname.match(/^\/nodes\/([^/]+)\/file$/);
  if (contentMatch) {
    const nodeId = decodeURIComponent(contentMatch[1]);
    if (method === "GET") {
      await handleGetFileContent(req, res, identity, nodeId, url);
      return true;
    }
    if (method === "PUT") {
      await handlePutFileContent(req, res, identity, nodeId, url);
      return true;
    }
  }

  // Agent-facing sync metadata. Registered in routeFiles (before routeNodes)
  // so the bare /nodes/:id matcher never swallows the compound paths.
  const syncInfoMatch = pathname.match(/^\/nodes\/([^/]+)\/sync-info$/);
  if (syncInfoMatch && method === "GET") {
    await handleGetSyncInfo(req, res, identity, decodeURIComponent(syncInfoMatch[1]));
    return true;
  }
  const registerMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/register$/);
  if (registerMatch && method === "POST") {
    await handleRegisterFile(req, res, identity, decodeURIComponent(registerMatch[1]));
    return true;
  }
  const registerBatchMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/register-batch$/);
  if (registerBatchMatch && method === "POST") {
    await handleRegisterFilesBatch(req, res, identity, decodeURIComponent(registerBatchMatch[1]));
    return true;
  }
  if (pathname === "/sync/info-batch" && method === "POST") {
    await handleSyncInfoBatch(req, res, identity);
    return true;
  }

  const renameMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/([^/]+)\/rename$/);
  if (renameMatch && method === "POST") {
    await handleRenameFile(
      req,
      res,
      identity,
      decodeURIComponent(renameMatch[1]),
      decodeURIComponent(renameMatch[2]),
    );
    return true;
  }

  const moveMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/([^/]+)\/move$/);
  if (moveMatch && method === "POST") {
    await handleMoveFile(
      req,
      res,
      identity,
      decodeURIComponent(moveMatch[1]),
      decodeURIComponent(moveMatch[2]),
    );
    return true;
  }

  const resolveMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/([^/]+)\/resolve$/);
  if (resolveMatch && method === "POST") {
    await handleResolveFile(
      req,
      res,
      identity,
      decodeURIComponent(resolveMatch[1]),
      decodeURIComponent(resolveMatch[2]),
    );
    return true;
  }

  const createMatch = pathname.match(/^\/nodes\/([^/]+)\/files$/);
  if (createMatch && method === "POST") {
    await handleCreateFile(req, res, identity, decodeURIComponent(createMatch[1]));
    return true;
  }

  const fileMatch = pathname.match(/^\/nodes\/([^/]+)\/files\/([^/]+)$/);
  if (fileMatch && method === "DELETE") {
    await handleDeleteFile(
      req,
      res,
      identity,
      decodeURIComponent(fileMatch[1]),
      decodeURIComponent(fileMatch[2]),
      url,
    );
    return true;
  }

  return false;
}

// --- Nodes (compound paths first) ---
async function routeNodes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;

  const syncStatusMatch = pathname.match(/^\/nodes\/([^/]+)\/sync-status$/);
  if (syncStatusMatch && method === "GET") {
    await handleSyncStatus(req, res, identity, decodeURIComponent(syncStatusMatch[1]));
    return true;
  }
  const folderUrlMatch = pathname.match(/^\/nodes\/([^/]+)\/folder-url$/);
  if (folderUrlMatch && method === "GET") {
    await handleFolderUrl(req, res, identity, decodeURIComponent(folderUrlMatch[1]));
    return true;
  }
  const orientationMatch = pathname.match(/^\/nodes\/([^/]+)\/orientation$/);
  if (orientationMatch && method === "GET") {
    await handleGetNodeOrientation(req, res, identity, decodeURIComponent(orientationMatch[1]));
    return true;
  }
  const fileUrlMatch = pathname.match(/^\/nodes\/([^/]+)\/file-url$/);
  if (fileUrlMatch && method === "GET") {
    await handleFileUrl(req, res, identity, decodeURIComponent(fileUrlMatch[1]));
    return true;
  }
  const sweepMatch = pathname.match(/^\/nodes\/([^/]+)\/sync\/remote-sweep$/);
  if (sweepMatch && method === "POST") {
    await handleRemoteSweep(req, res, identity, decodeURIComponent(sweepMatch[1]));
    return true;
  }
  const syncRunMatch = pathname.match(/^\/nodes\/([^/]+)\/sync$/);
  if (syncRunMatch && method === "POST") {
    await handleSyncRun(req, res, identity, decodeURIComponent(syncRunMatch[1]));
    return true;
  }
  const mirrorMatch = pathname.match(/^\/nodes\/([^/]+)\/mirror$/);
  if (mirrorMatch && method === "POST") {
    await handleCreateNodeMirror(req, res, identity, decodeURIComponent(mirrorMatch[1]));
    return true;
  }
  const moveMatch = pathname.match(/^\/nodes\/([^/]+)\/move$/);
  if (moveMatch && method === "POST") {
    await handleMoveNode(req, res, identity, decodeURIComponent(moveMatch[1]));
    return true;
  }
  const accessRequestMatch = pathname.match(/^\/nodes\/([^/]+)\/access\/request$/);
  if (accessRequestMatch && method === "POST") {
    await handleRequestNodeAccess(req, res, identity, decodeURIComponent(accessRequestMatch[1]));
    return true;
  }
  const nodeSessionsMatch = pathname.match(/^\/nodes\/([^/]+)\/sessions$/);
  if (nodeSessionsMatch && method === "GET") {
    await handleListNodeSessions(req, res, identity, decodeURIComponent(nodeSessionsMatch[1]), url);
    return true;
  }
  const accessRequestsMatch = pathname.match(/^\/nodes\/([^/]+)\/access\/requests$/);
  if (accessRequestsMatch && method === "GET") {
    await handleListNodeAccessRequests(req, res, identity, decodeURIComponent(accessRequestsMatch[1]));
    return true;
  }
  const accessMatch = pathname.match(/^\/nodes\/([^/]+)\/access$/);
  if (accessMatch && method === "GET") {
    await handleGetNodeAccess(req, res, identity, decodeURIComponent(accessMatch[1]));
    return true;
  }
  if (accessMatch && method === "PUT") {
    await handlePutNodeAccess(req, res, identity, decodeURIComponent(accessMatch[1]));
    return true;
  }
  if (pathname === "/positions" && method === "POST") {
    await handlePositions(req, res, identity);
    return true;
  }
  // The sync agent's boot reads every mirror's harness config in one
  // request (client traffic contract, rule 6).
  if (pathname === "/nodes/config-batch" && method === "POST") {
    await handleNodeConfigBatch(req, res, identity);
    return true;
  }
  if (pathname === "/nodes" && method === "POST") {
    await handleCreateNode(req, res, identity);
    return true;
  }
  if (pathname.startsWith("/nodes/")) {
    const id = decodeURIComponent(pathname.slice("/nodes/".length));
    if (method === "GET") {
      await handleGetNode(req, res, identity, id);
      return true;
    }
    if (method === "PATCH") {
      await handlePatchNode(req, res, identity, id);
      return true;
    }
    if (method === "DELETE") {
      await handleDeleteNode(req, res, identity, id);
      return true;
    }
  }
  return false;
}

// --- Edges ---
async function routeEdges(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/edges" && method === "POST") {
    await handleCreateEdge(req, res, identity);
    return true;
  }
  if (pathname.startsWith("/edges/") && method === "DELETE") {
    await handleDeleteEdge(
      req,
      res,
      identity,
      decodeURIComponent(pathname.slice("/edges/".length)),
    );
    return true;
  }
  return false;
}

// --- Access requests (manager queue) ---
// /access/requests/count MUST match before the /access/requests/:id/...
// pattern, or "count" would be read as a request id.
async function routeAccessRequests(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/access/requests/count" && method === "GET") {
    await handleCountAccessRequests(req, res, identity);
    return true;
  }
  if (pathname === "/access/requests" && method === "GET") {
    await handleListAccessRequests(req, res, identity, url);
    return true;
  }
  const resolveMatch = pathname.match(/^\/access\/requests\/([^/]+)\/(approve|deny)$/);
  if (resolveMatch && method === "POST") {
    await handleResolveAccessRequest(
      req,
      res,
      identity,
      decodeURIComponent(resolveMatch[1]),
      resolveMatch[2] as "approve" | "deny",
    );
    return true;
  }
  return false;
}

// --- Sessions (node-detail sessions list, rename, state transitions), tasks
// (runner batch: start/message/answer/interrupt/suspend/resume/close/events)
// and terminals (PTY-exit correlation, #218). Every /sessions/:id/<verb>
// route MUST match before the bare /sessions/:id PATCH handler for the same
// reason as /responsibilities' assignments precedence -- they're longer
// paths under the same prefix. ---
async function routeSessions(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  // Every mutating /sessions route below is a session action or the central
  // record half; under the hardened posture (#213) only the app itself may
  // call them over REST -- a spawned terminal drives its session through
  // the MCP tools. Reads are ungated here (sessionAccess still applies).
  if (
    method !== "GET" &&
    pathname.startsWith("/sessions") &&
    pathname !== "/sessions/resume-info" &&
    !guardRestSessionWrite(req, res, identity)
  ) {
    return true;
  }
  if (pathname === "/sessions" && method === "POST") {
    await handleStartSession(req, res, identity);
    return true;
  }
  if (pathname === "/sessions" && method === "GET") {
    await handleListSessions(req, res, identity, url);
    return true;
  }
  // Central record half (#323): record-only create, distinct from POST
  // /sessions (which also starts a run) -- the literal "record" segment
  // never collides with a real session id path (those all end at
  // /sessions/:id with no further segment, or use a different sub-path).
  if (pathname === "/sessions/record" && method === "POST") {
    await handleCreateSessionRecord(req, res, identity);
    return true;
  }
  // #578: the sync agent's boot claims the records it made under its
  // previous host ids. Same posture as the record half above.
  if (pathname === "/hosts/claim" && method === "POST") {
    if (!guardRestSessionWrite(req, res, identity)) return true;
    await handleClaimHost(req, res, identity);
    return true;
  }
  const stateMatch = pathname.match(/^\/sessions\/([^/]+)\/state$/);
  if (stateMatch && method === "POST") {
    await handleTransitionSessionState(req, res, identity, decodeURIComponent(stateMatch[1]));
    return true;
  }
  // The Relace tab's one request for every suspended row (client traffic
  // contract, rule 6); the literal segment never collides with a session
  // id, like /sessions/record above.
  if (pathname === "/sessions/resume-info" && method === "POST") {
    await handlePostSessionsResumeInfo(req, res, identity);
    return true;
  }
  const resumeInfoMatch = pathname.match(/^\/sessions\/([^/]+)\/resume-info$/);
  if (resumeInfoMatch && method === "GET") {
    await handleGetSessionResumeInfo(req, res, identity, decodeURIComponent(resumeInfoMatch[1]), url);
    return true;
  }
  const contextMatch = pathname.match(/^\/sessions\/([^/]+)\/context$/);
  if (contextMatch && method === "GET") {
    await handleGetSessionContext(req, res, identity, decodeURIComponent(contextMatch[1]), url);
    return true;
  }
  const mcpMatch = pathname.match(/^\/sessions\/([^/]+)\/mcp$/);
  if (mcpMatch && method === "GET") {
    await handleGetSessionMcp(req, res, identity, decodeURIComponent(mcpMatch[1]), url);
    return true;
  }
  if (mcpMatch && method === "POST") {
    await handlePostSessionMcp(req, res, identity, decodeURIComponent(mcpMatch[1]));
    return true;
  }
  const signalsMatch = pathname.match(/^\/sessions\/([^/]+)\/signals$/);
  if (signalsMatch && method === "GET") {
    await handleGetSessionSignals(req, res, identity, decodeURIComponent(signalsMatch[1]));
    return true;
  }
  // Central record half (#427): the session's read/write set, read by the
  // sync agent's server-side suspend -- a central route, never device-local
  // (the device is exactly the side that has no session_scope table).
  const scopeMatch = pathname.match(/^\/sessions\/([^/]+)\/scope$/);
  if (scopeMatch && method === "GET") {
    await handleGetSessionScope(req, res, identity, decodeURIComponent(scopeMatch[1]));
    return true;
  }
  const messagesMatch = pathname.match(/^\/sessions\/([^/]+)\/messages$/);
  if (messagesMatch && method === "POST") {
    await handleSendSessionMessage(req, res, identity, decodeURIComponent(messagesMatch[1]));
    return true;
  }
  const questionMatch = pathname.match(/^\/sessions\/([^/]+)\/questions\/([^/]+)$/);
  if (questionMatch && method === "POST") {
    await handleAnswerSessionQuestion(
      req,
      res,
      identity,
      decodeURIComponent(questionMatch[1]),
      decodeURIComponent(questionMatch[2]),
    );
    return true;
  }
  // #426: the thread's model/effort override -- a device-local route, so
  // the live half of a model change lands on the device driving the run
  // (apps/server/api/agent-router.ts serves the same verb in sync-agent
  // mode); PATCH /sessions/:id stays the record half.
  const modelMatch = pathname.match(/^\/sessions\/([^/]+)\/model$/);
  if (modelMatch && method === "POST") {
    await handleSetSessionModel(req, res, identity, decodeURIComponent(modelMatch[1]));
    return true;
  }
  // A rename goes through the runtime so the live channel learns of it
  // (agent-router.ts serves the same verb in sync-agent mode).
  const renameMatch = pathname.match(/^\/sessions\/([^/]+)\/rename$/);
  if (renameMatch && method === "POST") {
    await handleRenameSession(req, res, identity, decodeURIComponent(renameMatch[1]));
    return true;
  }
  // #645: a runner-less draft asks the device for its runner again
  // (agent-router.ts serves the same verb in sync-agent mode).
  const runnerDefaultsMatch = pathname.match(/^\/sessions\/([^/]+)\/runner-defaults$/);
  if (runnerDefaultsMatch && method === "POST") {
    await handleRefreshDraftRunner(req, res, identity, decodeURIComponent(runnerDefaultsMatch[1]));
    return true;
  }
  const interruptMatch = pathname.match(/^\/sessions\/([^/]+)\/interrupt$/);
  if (interruptMatch && method === "POST") {
    await handleInterruptSession(req, res, identity, decodeURIComponent(interruptMatch[1]));
    return true;
  }
  // #378: "Pokračovat v nové session" / "Navázat".
  const continueMatch = pathname.match(/^\/sessions\/([^/]+)\/continue$/);
  if (continueMatch && method === "POST") {
    await handleContinueSession(req, res, identity, decodeURIComponent(continueMatch[1]));
    return true;
  }
  const closeMatch = pathname.match(/^\/sessions\/([^/]+)\/close$/);
  if (closeMatch && method === "POST") {
    await handleCloseSession(req, res, identity, decodeURIComponent(closeMatch[1]));
    return true;
  }
  // #459: "Předat" -- ends the turn and the run, writes the handoff file.
  const handoffMatch = pathname.match(/^\/sessions\/([^/]+)\/handoff$/);
  if (handoffMatch && method === "POST") {
    await handleHandoffSession(req, res, identity, decodeURIComponent(handoffMatch[1]));
    return true;
  }
  const eventsMatch = pathname.match(/^\/sessions\/([^/]+)\/events$/);
  if (eventsMatch && method === "GET") {
    await handleListSessionEvents(req, res, identity, decodeURIComponent(eventsMatch[1]), url);
    return true;
  }
  // Central record half (#323): run records. /runs/:run_id MUST match
  // before the bare /runs match for the same prefix reason as elsewhere in
  // this file, though the trailing $ anchors already make them disjoint.
  const runMatch = pathname.match(/^\/sessions\/([^/]+)\/runs\/([^/]+)$/);
  if (runMatch && method === "PATCH") {
    await handlePatchSessionRun(req, res, identity, decodeURIComponent(runMatch[1]), decodeURIComponent(runMatch[2]));
    return true;
  }
  const runsMatch = pathname.match(/^\/sessions\/([^/]+)\/runs$/);
  if (runsMatch && method === "POST") {
    await handleCreateSessionRun(req, res, identity, decodeURIComponent(runsMatch[1]));
    return true;
  }
  if (runsMatch && method === "GET") {
    await handleListSessionRuns(req, res, identity, decodeURIComponent(runsMatch[1]));
    return true;
  }
  const sessionMatch = pathname.match(/^\/sessions\/([^/]+)$/);
  if (sessionMatch && method === "GET") {
    await handleGetSession(req, res, identity, decodeURIComponent(sessionMatch[1]));
    return true;
  }
  if (sessionMatch && method === "PATCH") {
    await handlePatchSession(req, res, identity, decodeURIComponent(sessionMatch[1]));
    return true;
  }
  // #374: removes a draft (and only a draft) -- a real thread is closed via
  // POST /sessions/:id/close, never deleted.
  if (sessionMatch && method === "DELETE") {
    await handleDeleteSession(req, res, identity, decodeURIComponent(sessionMatch[1]));
    return true;
  }
  return false;
}

// --- Runners (adapter registry, provider instances; #319). No ownership
// model -- the registry is one shared, device-wide file. /runners/
// instances/:id/org-default MUST match before the bare
// /runners/instances/:id handlers, same precedence reason as
// /responsibilities/:id/assignments above. ---
async function routeRunners(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/runners" && method === "GET") {
    await handleListRunners(req, res);
    return true;
  }
  if (pathname === "/hosts/local" && method === "GET") {
    handleGetLocalHost(res);
    return true;
  }
  // #376: /runners/:runner/models MUST match before the bare
  // /runners/instances handlers below, same precedence reason as
  // /runners/instances/:id/org-default -- "instances" or "org-defaults" as
  // a literal runner id never collides here since the second path segment
  // has to be exactly "models".
  const modelsMatch = pathname.match(/^\/runners\/([^/]+)\/models$/);
  if (modelsMatch && method === "GET") {
    await handleListRunnerModels(req, res, decodeURIComponent(modelsMatch[1]), url);
    return true;
  }
  const defaultsMatch = pathname.match(/^\/runners\/([^/]+)\/defaults$/);
  if (defaultsMatch && method === "GET") {
    await handleGetRunnerDefaults(req, res, decodeURIComponent(defaultsMatch[1]), url);
    return true;
  }
  const capabilitiesMatch = pathname.match(/^\/runners\/([^/]+)\/capabilities$/);
  if (capabilitiesMatch && method === "GET") {
    await handleGetRunnerCapabilities(req, res, decodeURIComponent(capabilitiesMatch[1]), url);
    return true;
  }
  if (pathname === "/runners/instances" && method === "GET") {
    await handleListRunnerInstances(req, res);
    return true;
  }
  if (pathname === "/runners/instances" && method === "POST") {
    await handleCreateRunnerInstance(req, res);
    return true;
  }
  const orgDefaultMatch = pathname.match(/^\/runners\/instances\/([^/]+)\/org-default$/);
  if (orgDefaultMatch && method === "PUT") {
    await handleSetRunnerInstanceOrgDefault(req, res, decodeURIComponent(orgDefaultMatch[1]));
    return true;
  }
  const clearOrgDefaultMatch = pathname.match(/^\/runners\/org-defaults\/([^/]+)$/);
  if (clearOrgDefaultMatch && method === "DELETE") {
    await handleClearRunnerOrgDefault(req, res, decodeURIComponent(clearOrgDefaultMatch[1]));
    return true;
  }
  const instanceMatch = pathname.match(/^\/runners\/instances\/([^/]+)$/);
  if (instanceMatch && method === "PATCH") {
    await handleUpdateRunnerInstance(req, res, decodeURIComponent(instanceMatch[1]));
    return true;
  }
  if (instanceMatch && method === "DELETE") {
    await handleDeleteRunnerInstance(req, res, decodeURIComponent(instanceMatch[1]));
    return true;
  }
  return false;
}

// --- Events ---
async function routeEvents(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  identity: RequestIdentity,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/events" && method === "POST") {
    await handleCreateEvent(req, res, identity);
    return true;
  }
  if (pathname.startsWith("/events/")) {
    const id = decodeURIComponent(pathname.slice("/events/".length));
    if (method === "PATCH") {
      await handleUpdateEvent(req, res, identity, id);
      return true;
    }
    if (method === "DELETE") {
      await handleArchiveEvent(req, res, identity, id);
      return true;
    }
  }
  return false;
}
