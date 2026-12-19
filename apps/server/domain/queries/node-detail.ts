// Read projection: full node detail payload for the frontend's detail pane.
// Pure: takes a libsql DbClient + a userId for mirror lookup.

import type { DbClient } from "../../infra/db.js";
import { NodeRow } from "../../shared/types.js";
import type { DetailEdge, DetailEvent, NodeDetail } from "../../shared/api-types.js";
import { listUserMirrors, unregisterMirror } from "../sync/mirror-registry.js";
import { getLocalMirror } from "../sync/local-db.js";
import { deriveLocalPath, buildNodeRoot } from "../sync/remote-path.js";
import { isLocalWorkspace } from "../../infra/server-config.js";
import { classifyNodeVisibility, type GroupIdentityView } from "../../auth/node-access.js";

export async function loadNodeDetail(
  db: DbClient,
  userId: string,
  nodeId: string,
  identity: GroupIdentityView,
): Promise<NodeDetail | null> {
  void listUserMirrors;
  void unregisterMirror;

  // Wave 1: everything keyed only by nodeId. These used to run as eight
  // sequential awaits; the server has no embedded replica, so on Turso that
  // was eight round trips deep for one detail load -- and App.tsx polls this
  // endpoint every 5 s per open window. Nothing here reads another query's
  // result, so they go out together and the whole wave costs one round trip.
  // The node-missing case now pays for the rest of the wave too; a 404 on a
  // detail load is rare enough that trading it for the common path is right.
  const [nodeRes, edgeRes, orgRes, fileRes, eventRes, respRes, dsRes, toolsRes, mirror] =
    await Promise.all([
      db.execute({
        sql: "SELECT * FROM nodes WHERE id = ?",
        args: [nodeId],
      }),
      db.execute({
        sql: `SELECT e.id, e.source_id, e.target_id, e.relation,
                     ns.name as source_name, ns.type as source_type,
                     nt.name as target_name, nt.type as target_type
              FROM edges e
              JOIN nodes ns ON ns.id = e.source_id
              JOIN nodes nt ON nt.id = e.target_id
              WHERE e.source_id = ? OR e.target_id = ?`,
        args: [nodeId, nodeId],
      }),
      // Resolve the org_sync_key once for this node so per-file derivation can
      // reuse it. Organizations themselves have no parent org -- buildNodeRoot
      // falls back to the node's own sync_key, and the result of this query is
      // discarded for them (issuing it unconditionally keeps the wave flat
      // instead of waiting on row.type to decide).
      db.execute({
        sql: `SELECT org.sync_key FROM edges e
                JOIN nodes org ON org.id = e.target_id
               WHERE e.source_id = ? AND e.relation = 'belongs_to' AND org.type = 'organization'
               LIMIT 1`,
        args: [nodeId],
      }),
      db.execute({
        sql: `SELECT f.id, f.filename, f.status, f.remote_path, f.mime_type,
                     f.last_pushed_at, u.name AS last_pushed_by_name
              FROM files f LEFT JOIN users u ON u.id = f.last_pushed_by
              WHERE f.node_id = ? ORDER BY f.created_at DESC`,
        args: [nodeId],
      }),
      // Show active and resolved events; resolved render de-emphasized in the
      // UI. superseded (replaced by a newer event) and archived (soft-deleted)
      // stay hidden so the timeline isn't cluttered with stale/removed entries.
      db.execute({
        sql: `SELECT id, type, content, meta, status, refs, task_ref, created_at
              FROM events WHERE node_id = ? AND status IN ('active', 'resolved')
              ORDER BY created_at DESC LIMIT 20`,
        args: [nodeId],
      }),
      db.execute({
        sql: "SELECT id, title, description, sort_order FROM responsibilities WHERE node_id = ? ORDER BY sort_order, title",
        args: [nodeId],
      }),
      db.execute({
        sql: "SELECT id, name, description, external_link FROM data_sources WHERE node_id = ? ORDER BY name",
        args: [nodeId],
      }),
      db.execute({
        sql: "SELECT id, name, description, external_link FROM tools WHERE node_id = ? ORDER BY name",
        args: [nodeId],
      }),
      // Per-device sync.db, not the shared graph DB -- independent either way.
      getLocalMirror(userId, nodeId),
    ]);

  if (nodeRes.rows.length === 0) return null;
  const row = NodeRow.parse(nodeRes.rows[0]);

  const rawEdges = edgeRes.rows.map((edge): DetailEdge => {
    const sourceId = edge.source_id as string;
    const targetId = edge.target_id as string;
    const isOutgoing = sourceId === row.id;
    return {
      id: edge.id as string,
      relation: edge.relation as string,
      direction: isOutgoing ? "outgoing" : "incoming",
      peer_id: isOutgoing ? targetId : sourceId,
      peer_name: isOutgoing ? (edge.target_name as string) : (edge.source_name as string),
      peer_type: isOutgoing ? (edge.target_type as string) : (edge.source_type as string),
    };
  });

  // Group-visibility: a peer the caller can't see is either dropped
  // entirely (private, or hidden) or kept as a locked chip -- name/type
  // visible, peer_restricted:true -- when its authoritative ancestor's mode
  // is 'request' (spec: "Zamceni polozky v Propojeni"). Admins short-circuit
  // inside classifyNodeVisibility -- no per-edge queries for them, and never
  // get the flag since they see the peer plainly.
  //
  // A locked chip is non-navigable (DetailPane renders it as static text
  // plus a "request access" button), so it has no legitimate use for the
  // edge's own id -- blank it, the edge cannot be edited or removed through
  // the chip. The peer's ULID IS kept: the chip needs it to POST
  // /nodes/:id/access/request, a request-mode node is discoverable by name
  // by design, and every other endpoint still 404s that id for a
  // non-member, so keeping it enables the request flow without widening
  // what the caller can read. (The MCP projection in mcp/tools/context.ts
  // still blanks both -- agents have no request flow.)
  const peerIds = [...new Set(rawEdges.map((e) => e.peer_id))];
  const respIds = respRes.rows.map((r) => r.id as string);

  // Wave 2: the three queries that genuinely need a wave-1 result (the edge
  // peer set, the node's owner_id, the responsibility ids). One more round
  // trip, not three.
  const [classification, ownerRes, assigneeRes] = await Promise.all([
    classifyNodeVisibility(db, identity, peerIds),
    row.owner_id
      ? db.execute({ sql: "SELECT id, name FROM actors WHERE id = ?", args: [row.owner_id] })
      : null,
    respIds.length > 0
      ? db.execute({
          // Responsibilities with assignees: one JOIN that returns every
          // assignee for those responsibilities, bucketed by responsibility
          // id in JS. Avoiding N+1 keeps detail loads cheap on Turso/cloud.
          sql: `SELECT ra.responsibility_id AS rid, a.id, a.name, a.type
                FROM actors a
                JOIN responsibility_assignments ra ON ra.actor_id = a.id
                WHERE ra.responsibility_id IN (${respIds.map(() => "?").join(",")})
                ORDER BY a.name`,
          args: respIds,
        })
      : null,
  ]);

  const edges = rawEdges
    .filter((e) => classification.get(e.peer_id) !== "hidden")
    .map((e) =>
      classification.get(e.peer_id) === "request"
        ? { ...e, id: "", peer_restricted: true as const }
        : e,
    );

  const mirrorPath = mirror?.local_path ?? null;
  const local_mirror = mirror
    ? { local_path: mirror.local_path, registered_at: mirror.registered_at }
    : null;

  const orgSyncKey =
    row.type === "organization"
      ? row.sync_key
      : orgRes.rows.length > 0
        ? ((orgRes.rows[0].sync_key as string | null) ?? null)
        : null;

  // Hoisted out of the per-file map below: it is derived from the node's own
  // identity, so recomputing it once per file was pure repeat work.
  const nodeRoot = buildNodeRoot({
    orgSyncKey,
    nodeType: row.type,
    nodeSyncKey: row.sync_key,
  });

  // A personal workspace has no remote; a push record on a row from before
  // that rule is not something to show.
  const localWorkspace = isLocalWorkspace();
  const files = fileRes.rows.map((f) => {
    const remotePath = (f.remote_path as string | null) ?? null;
    let derivedLocal: string | null = null;
    if (mirrorPath && remotePath) {
      try {
        derivedLocal = deriveLocalPath({ mirrorRoot: mirrorPath, nodeRoot, remotePath });
      } catch {
        derivedLocal = null;
      }
    }
    const relative_path =
      mirrorPath && derivedLocal?.startsWith(mirrorPath + "/")
        ? derivedLocal.slice(mirrorPath.length + 1)
        : null;
    return {
      id: f.id as string,
      filename: f.filename as string,
      status: f.status as string,
      local_path: derivedLocal,
      relative_path,
      mime_type: (f.mime_type as string | null) ?? null,
      last_pushed_at: localWorkspace ? null : ((f.last_pushed_at as string | null) ?? null),
      last_pushed_by_name: localWorkspace ? null : ((f.last_pushed_by_name as string | null) ?? null),
    };
  });

  const events = eventRes.rows.map((e): DetailEvent => ({
    id: e.id as string,
    type: e.type as string,
    content: e.content as string,
    meta: e.meta ? JSON.parse(e.meta as string) : null,
    status: e.status as string,
    refs: e.refs ? JSON.parse(e.refs as string) : null,
    task_ref: (e.task_ref as string | null) ?? null,
    created_at: e.created_at as string,
  }));

  const ownerRow = ownerRes?.rows[0] ?? null;
  const owner = ownerRow ? { id: ownerRow.id as string, name: ownerRow.name as string } : null;

  type AssigneeBucket = Array<{ id: string; name: string; type: string }>;
  const assigneesByResp = new Map<string, AssigneeBucket>();
  for (const x of assigneeRes?.rows ?? []) {
    const rid = x.rid as string;
    let bucket = assigneesByResp.get(rid);
    if (!bucket) {
      bucket = [];
      assigneesByResp.set(rid, bucket);
    }
    bucket.push({
      id: x.id as string,
      name: x.name as string,
      type: x.type as string,
    });
  }
  const responsibilities = respRes.rows.map((r) => ({
    id: r.id as string,
    title: r.title as string,
    description: (r.description as string | null) ?? null,
    sort_order: (r.sort_order as number) ?? 0,
    assignees: assigneesByResp.get(r.id as string) ?? [],
  }));

  const data_sources = dsRes.rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    external_link: (r.external_link as string | null) ?? null,
  }));

  const tools = toolsRes.rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    external_link: (r.external_link as string | null) ?? null,
  }));

  return {
    id: row.id,
    type: row.type,
    name: row.name,
    description: row.description,
    meta: row.meta ? JSON.parse(row.meta) : null,
    status: row.status,
    visibility: row.visibility,
    created_at: row.created_at,
    updated_at: row.updated_at,
    edges,
    files,
    events,
    local_mirror,
    owner,
    responsibilities,
    data_sources,
    tools,
    goal: row.goal ?? null,
    lifecycle_state: row.lifecycle_state ?? null,
    health: row.health,
  };
}
