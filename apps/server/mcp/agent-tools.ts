// Device-local MCP tool dispatch for agent mode. These five tools touch the
// local disk directly (mirror creation, file copy-in/upload/download, local
// discovery), so they must run on the device that owns the mirror -- the
// central server has no local file plane (see mirror-create.ts's
// DEVICE_LOCAL_HINT and its WORKSPACE_ROOT_UNSET error). Everything else is
// proxied to central unchanged (agent-transport.ts).
//
// Constraint: nothing in this module may call getDb() -- the agent has no
// graph DB, only a CentralClient (network) and the local per-device
// sync.db (mirror registry + file_state), both already central-mode-safe.
//
// Each handler returns the SAME JSON payload shape as the corresponding
// tool in apps/server/mcp/tools/*.ts, so a caller cannot tell which plane
// served the call.

import type { CentralClient } from "../domain/sync/central/client.js";
import { CentralHttpError } from "../domain/sync/central/client.js";
import {
  createMirrorForNodeCentral,
  statusScanCentral,
  storeFileCentral,
  pullFileCentral,
  registerLocalFileCentral,
  listUntrackedLocalCentral,
} from "../domain/sync/central/engine-central.js";
import { MirrorCreateError } from "../domain/sync/mirror-create.js";
import { getMirrorPath, listUserMirrors } from "../domain/sync/mirror-registry.js";
import { getLocalMirror } from "../domain/sync/local-db.js";
import { buildNodeRoot, deriveLocalPath } from "../domain/sync/remote-path.js";
import type { StatusFileEntry, StatusResult, NewLocalEntry } from "../domain/sync/engine.js";
import type { NodeSyncInfo } from "../domain/sync/sync-remote-api.js";
import { type StatusClass, filterStatusResult } from "../domain/sync/status-filter.js";

export const DEVICE_LOCAL_TOOLS: ReadonlySet<string> = new Set([
  "portuni_mirror",
  "portuni_status",
  "portuni_store",
  "portuni_pull",
  "portuni_adopt_files",
]);

type LocalHandler = (
  client: CentralClient,
  userId: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

// Locates which of this user's mirrored nodes a file_id belongs to.
// CentralClient has no "look up by file id" endpoint (sync-info is scoped
// per node), so -- like computeSyncPendingCentral's cross-mirror
// aggregate -- this fans out to every mirrored node's sync-info. Builds
// just enough of a StatusFileEntry for pullFileCentral/storeFileCentral to
// act on directly -- local_path is derived here (same technique as
// classifyRecord in engine-central.ts) rather than left null, so a caller
// like the resolve endpoint's "keep_local" can hand it straight to
// storeFileCentral without a second round-trip.
export async function findEntryByFileId(
  client: CentralClient,
  userId: string,
  fileId: string,
): Promise<{ nodeId: string; entry: StatusFileEntry } | null> {
  const mirrors = await listUserMirrors(userId);
  if (mirrors.length === 0) return null;
  const infos = await client.syncInfoBatch(mirrors.map((m) => m.node_id));
  for (const si of infos) {
    const rec = si.files.find((f) => f.id === fileId);
    if (rec) {
      const mirrorRoot = await getMirrorPath(userId, si.node.id);
      const localPath =
        mirrorRoot && rec.remote_path
          ? (() => {
              try {
                return deriveLocalPath({
                  mirrorRoot,
                  nodeRoot: buildNodeRoot({
                    orgSyncKey: si.node.org_sync_key,
                    nodeType: si.node.type,
                    nodeSyncKey: si.node.sync_key,
                  }),
                  remotePath: rec.remote_path,
                });
              } catch {
                return null;
              }
            })()
          : null;
      return {
        nodeId: si.node.id,
        entry: {
          file_id: rec.id,
          node_id: si.node.id,
          filename: rec.filename,
          local_path: localPath,
          remote_name: si.remote_name,
          remote_path: rec.remote_path,
          local_hash: null,
          remote_hash: rec.current_remote_hash,
          last_synced_hash: null,
          class: "pull",
        },
      };
    }
  }
  return null;
}

// Write-target node id(s) for a DEVICE_LOCAL_TOOLS call, for agent-transport.ts's
// write-gate check. DEVICE_LOCAL_TOOLS never reach apps/server/mcp/tools/*.ts (they
// dispatch straight to CentralClient/REST from here), so without this the
// device-local path would route around the domain-layer write gate that
// every other mutating tool goes through -- see domain/write-gate.ts.
// portuni_status is read-only (omitted); portuni_pull's node_id mode is a
// preview, not a write (only the file_id/download mode mutates).
export async function localToolWriteTargets(
  client: CentralClient,
  userId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string[]> {
  switch (name) {
    case "portuni_mirror":
    case "portuni_store":
    case "portuni_adopt_files":
      return typeof args.node_id === "string" ? [args.node_id] : [];
    case "portuni_pull": {
      if (typeof args.file_id === "string") {
        const found = await findEntryByFileId(client, userId, args.file_id);
        return found ? [found.nodeId] : [];
      }
      return [];
    }
    default:
      return [];
  }
}

type PreviewStatus = "unchanged" | "updated" | "conflict" | "remote_missing" | "remote_error" | "native";

function toPreviewEntry(e: StatusFileEntry, status: PreviewStatus) {
  return {
    file_id: e.file_id,
    filename: e.filename,
    status,
    remote_hash: e.remote_hash,
    local_hash: e.local_hash,
    last_synced_hash: e.last_synced_hash,
  };
}

const HANDLERS: Record<string, LocalHandler> = {
  async portuni_mirror(client, userId, args) {
    const result = await createMirrorForNodeCentral(client, userId, {
      nodeId: args.node_id as string,
      customPath: args.custom_path as string | undefined,
    });
    return {
      node_id: result.node_id,
      local_path: result.local_path,
      subdirs: result.subdirs,
      remote_scaffold: result.remote_scaffold,
      scope_config: result.scope_config,
    };
  },

  async portuni_status(client, userId, args) {
    // Same default as the local tool (sync-status.ts): discovery on unless
    // the caller explicitly opts out.
    const includeDiscovery = args.include_discovery !== false;
    const nodeId = args.node_id as string | undefined;
    const filterOpts = {
      classes: args.classes as StatusClass[] | undefined,
      pathPrefix: args.path_prefix as string | undefined,
      limit: args.limit as number | undefined,
      offset: args.offset as number | undefined,
    };
    if (nodeId) {
      const r = await statusScanCentral(client, { userId, nodeId, includeDiscovery });
      return filterStatusResult(r, filterOpts);
    }
    // No node_id: scan across every mirror this user has and aggregate the
    // buckets -- the central-mode analog of local statusScan's cross-mirror
    // sweep. Fans out over listUserMirrors, same enumeration source as
    // computeSyncPendingCentral (the local mirror registry, not a graph db).
    const mirrors = await listUserMirrors(userId);
    const agg: StatusResult = {
      clean: [],
      push_candidates: [],
      pull_candidates: [],
      conflicts: [],
      remote_missing: [],
      remote_error: [],
      native: [],
      new_local: [],
      new_remote: [],
      deleted_local: [],
      deleted_remote: [],
    };
    for (const m of mirrors) {
      const r = await statusScanCentral(client, {
        userId,
        nodeId: m.node_id,
        includeDiscovery,
      });
      agg.clean.push(...r.clean);
      agg.push_candidates.push(...r.push_candidates);
      agg.pull_candidates.push(...r.pull_candidates);
      agg.conflicts.push(...r.conflicts);
      agg.remote_missing.push(...r.remote_missing);
      agg.remote_error.push(...r.remote_error);
      agg.native.push(...r.native);
      agg.new_local.push(...r.new_local);
      agg.new_remote.push(...r.new_remote);
      agg.deleted_local.push(...r.deleted_local);
      agg.deleted_remote.push(...r.deleted_remote);
    }
    return filterStatusResult(agg, filterOpts);
  },

  async portuni_store(client, userId, args) {
    // storeFileCentral copies an outside-the-mirror source into the correct
    // section (status/subpath routing) before pushing, and the server derives
    // files.status from that section -- so status and outside-mirror sources
    // both work on the agent plane, same as local storeFile.
    return storeFileCentral(client, {
      userId,
      nodeId: args.node_id as string,
      localPath: args.local_path as string,
      status: args.status as "wip" | "output" | undefined,
      subpath: (args.subpath as string | null | undefined) ?? undefined,
    });
  },

  async portuni_pull(client, userId, args) {
    const fileId = args.file_id as string | undefined;
    const nodeId = args.node_id as string | undefined;
    if (!fileId && !nodeId) {
      throw new Error("portuni_pull requires either file_id or node_id");
    }
    if (fileId) {
      const found = await findEntryByFileId(client, userId, fileId);
      if (!found) {
        throw new Error(`File ${fileId} not found on any mirror registered for this user`);
      }
      return pullFileCentral(client, {
        userId,
        nodeId: found.nodeId,
        entry: found.entry,
        force: args.force as boolean | undefined,
      });
    }
    // Preview mode: classify without modifying anything (mirrors
    // engine.ts's previewNode -- same bucket order and status labels).
    const scan = await statusScanCentral(client, {
      userId,
      nodeId: nodeId as string,
      includeDiscovery: false,
    });
    return {
      files: [
        ...scan.clean.map((e) => toPreviewEntry(e, "unchanged")),
        ...scan.push_candidates.map((e) => toPreviewEntry(e, "updated")),
        ...scan.pull_candidates.map((e) => toPreviewEntry(e, "updated")),
        ...scan.conflicts.map((e) => toPreviewEntry(e, "conflict")),
        ...scan.remote_missing.map((e) => toPreviewEntry(e, "remote_missing")),
        ...scan.remote_error.map((e) => toPreviewEntry(e, "remote_error")),
        ...scan.native.map((e) => toPreviewEntry(e, "native")),
      ],
    };
  },

  async portuni_adopt_files(client, userId, args) {
    // Registers untracked files found under the node's local mirror. With
    // `paths`, only matching untracked files are adopted -- matched by
    // mirror-relative path "<section>[/<subpath>]/<filename>" or by bare
    // filename; without it, every untracked local file is adopted.
    //
    // Unlike the owner-side local tool (whose `paths` are untracked *remote*
    // objects), there is no untracked-remote set to discover here: in central
    // mode the server tracks everything it stores, so "on the remote but not
    // in Portuni" cannot arise. Adoption is therefore over local files.
    // skipped.remote_path carries the local path of a failed entry (no remote
    // path exists for it yet).
    const nodeId = args.node_id as string;
    const wanted = (Array.isArray(args.paths) ? (args.paths as unknown[]) : [])
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.replace(/^\/+/, ""));
    const relOf = (e: NewLocalEntry): string =>
      e.subpath ? `${e.section}/${e.subpath}/${e.filename}` : `${e.section}/${e.filename}`;
    // Lenient match: a requested path selects a file when it equals, or ends
    // with, the file's mirror-relative path ("wip/foo.md") or bare filename.
    // Handles callers passing either form or a full remote path.
    const matchesWanted = (e: NewLocalEntry, w: string): boolean => {
      const rel = relOf(e);
      return (
        w === rel ||
        w === e.filename ||
        w.endsWith(`/${rel}`) ||
        w.endsWith(`/${e.filename}`)
      );
    };

    const untracked = await listUntrackedLocalCentral(client, { userId, nodeId });
    const selected =
      wanted.length === 0
        ? untracked
        : untracked.filter((e) => wanted.some((w) => matchesWanted(e, w)));

    const adopted: Array<{ file_id: string; remote_path: string; filename: string; hash: string }> =
      [];
    const skipped: Array<{ remote_path: string; reason: string }> = [];
    for (const entry of selected) {
      try {
        const reg = await registerLocalFileCentral(client, {
          userId,
          nodeId,
          localPath: entry.local_path,
        });
        adopted.push({
          file_id: reg.file_id,
          remote_path: reg.remote_path,
          filename: entry.filename,
          hash: reg.hash,
        });
      } catch (e) {
        skipped.push({
          remote_path: entry.local_path,
          reason: e instanceof Error ? e.message : String(e),
        });
      }
    }
    // Honestly report requested paths that matched no untracked file -- a
    // real "nothing to adopt there" signal, not a plane limitation.
    const notFound = wanted.filter((w) => !untracked.some((e) => matchesWanted(e, w)));
    return notFound.length > 0 ? { adopted, skipped, not_found: notFound } : { adopted, skipped };
  },
};

type ToolTextResult = {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
};

// Overlay device-local fields onto a proxied portuni_get_node result. Central
// serves the node with local_mirror:null and files[].local_path:null (it has
// no device state); this fills them from the device that owns the mirror, so
// an agent in central mode sees the same paths a local session would.
//
// - local_mirror: from getLocalMirror (registration metadata for any node).
// - readable_path: the node's real mirror path when this device has one
//   (#346: no sandbox narrows this to the home node anymore), null
//   otherwise. By the time this runs, `id` has already passed central's own
//   guardNodeRead (a scope refusal is an error result, returned above before
//   this point), so no scope re-check is needed here -- only "is there a
//   local mirror to read it from".
// - files[].local_path: derived under that same readable_path.
//
// Defensive: any shape it does not recognise passes through unchanged (error
// result, no text block, non-JSON text, no string id). A syncInfo failure
// leaves file paths null but still returns the local_mirror overlay.
export async function enrichGetNodeResult<T extends ToolTextResult>(
  client: CentralClient,
  userId: string,
  result: T,
): Promise<T> {
  if (result.isError) return result;
  const first = result.content.find(
    (c) => c.type === "text" && typeof c.text === "string",
  );
  if (!first || typeof first.text !== "string") return result;
  let node: Record<string, unknown>;
  try {
    node = JSON.parse(first.text) as Record<string, unknown>;
  } catch {
    return result;
  }
  const id = typeof node.id === "string" ? node.id : null;
  if (!id) return result;

  if (!node.local_mirror) {
    const m = await getLocalMirror(userId, id);
    node.local_mirror = m
      ? { local_path: m.local_path, registered_at: m.registered_at }
      : null;
  }

  const mirrorPath =
    (node.local_mirror as { local_path?: string } | null)?.local_path ?? null;
  if (!node.readable_path) {
    node.readable_path = mirrorPath;
  }
  const readableRoot = typeof node.readable_path === "string" ? node.readable_path : null;
  if (readableRoot && Array.isArray(node.files)) {
    try {
      const si = await client.syncInfo(id);
      const nodeRoot = buildNodeRoot({
        orgSyncKey: si.node.org_sync_key,
        nodeType: si.node.type,
        nodeSyncKey: si.node.sync_key,
      });
      const remoteById = new Map<string, string | null>(
        si.files.map((f) => [f.id, f.remote_path]),
      );
      for (const f of node.files as Array<Record<string, unknown>>) {
        if (f.local_path || typeof f.id !== "string") continue;
        const remotePath = remoteById.get(f.id);
        if (!remotePath) continue;
        try {
          f.local_path = deriveLocalPath({ mirrorRoot: readableRoot, nodeRoot, remotePath });
        } catch {
          /* derivation failed (path escapes mirror etc.) -- leave null */
        }
      }
    } catch {
      /* syncInfo unavailable -- leave file paths null, mirror already set */
    }
  }

  const text = JSON.stringify(node, null, 2);
  return {
    ...result,
    content: result.content.map((c) => (c === first ? { ...c, text } : c)),
  };
}

// Overlay device-local `local_path` (each node's real mirror path) onto a
// proxied portuni_get_context result. Central serves every node's local_path
// null; fill it with this device's own mirror for any node that has one
// (#346: no sandbox narrows this to the home node anymore) -- every node in
// the payload already passed central's own guardNodeRead to get there, so no
// scope re-check is needed here. Any shape it does not recognise passes
// through unchanged.
export async function enrichGetContextResult<T extends ToolTextResult>(
  userId: string,
  result: T,
): Promise<T> {
  if (result.isError) return result;
  const first = result.content.find(
    (c) => c.type === "text" && typeof c.text === "string",
  );
  if (!first || typeof first.text !== "string") return result;
  let payload: unknown;
  try {
    payload = JSON.parse(first.text);
  } catch {
    return result;
  }
  // Wire shape is the flat array [root, ...connected] (context.ts's
  // serializeForMcp); the structured { root, connected } object is accepted
  // too so a caller that hands over the domain payload directly still works.
  let nodes: unknown[];
  if (Array.isArray(payload)) {
    nodes = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as { root?: unknown; connected?: unknown };
    const connected: unknown[] = Array.isArray(obj.connected) ? obj.connected : [];
    nodes = [obj.root, ...connected];
  } else {
    return result;
  }
  const fill = async (n: unknown): Promise<void> => {
    if (!n || typeof n !== "object") return;
    const node = n as Record<string, unknown>;
    if (typeof node.id !== "string" || node.local_path) return;
    const mirrorPath = await getMirrorPath(userId, node.id);
    if (mirrorPath) node.local_path = mirrorPath;
  };
  for (const n of nodes) await fill(n);
  const text = JSON.stringify(payload, null, 2);
  return {
    ...result,
    content: result.content.map((c) => (c === first ? { ...c, text } : c)),
  };
}

export async function callLocalTool(
  client: CentralClient,
  userId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const handler = HANDLERS[name];
  if (!handler) throw new Error(`not a local tool: ${name}`);
  try {
    const result = await handler(client, userId, args);
    // No pretty-print indent: portuni_status on a large node can serialize
    // to hundreds of KB, and the indentation alone is a large fraction of
    // that. The other DEVICE_LOCAL_TOOLS payloads are small enough that this is
    // just a minor win, not a behavior change either way.
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (e) {
    if (e instanceof MirrorCreateError || e instanceof CentralHttpError) {
      return {
        content: [{ type: "text", text: `Error: ${e.message}` }],
        isError: true,
      };
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Proxied disk mutations (GH #78)
// ---------------------------------------------------------------------------
//
// portuni_delete_file(s) / portuni_move_file / portuni_rename_folder are NOT
// local tools -- their record/remote step must run on central. But central's
// engine-mutations local disk step no-ops there (getMirrorPath is null on the
// server), so the device that owns the mirror must apply it itself: snapshot
// the affected record(s) BEFORE the proxy (afterwards the record is gone),
// and after a successful confirmed result apply the rm/rename + file_state
// cleanup here. Best-effort by design: the record mutation already succeeded
// on central, and a failed local step degrades to the tombstone path (GH #79)
// instead of corrupting state.

const PROXIED_DISK_MUTATIONS = new Set([
  "portuni_delete_file",
  "portuni_delete_files",
  "portuni_move_file",
  "portuni_rename_folder",
]);

export function isProxiedDiskMutation(name: string): boolean {
  return PROXIED_DISK_MUTATIONS.has(name);
}

export interface DiskMutationSnapshot {
  tool: string;
  args: Record<string, unknown>;
  nodeId: string;
  mirrorRoot: string;
  nodeRoot: string;
  // delete/move: the affected record's remote path at snapshot time.
  fileId: string | null;
  oldRemotePath: string | null;
}

function nodeRootFor(si: NodeSyncInfo): string {
  return buildNodeRoot({
    orgSyncKey: si.node.org_sync_key,
    nodeType: si.node.type,
    nodeSyncKey: si.node.sync_key,
  });
}

// Resolve the record + mirror context the local disk step will need. Returns
// null when the call is a preview (unconfirmed), the record is unknown, or
// this device has no mirror for the node -- in all three cases there is
// nothing to do locally.
export async function snapshotForDiskMutation(
  client: CentralClient,
  userId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<DiskMutationSnapshot | null> {
  if (!isProxiedDiskMutation(name)) return null;
  // A preview call mutates nothing -- skip the snapshot. delete/move confirm
  // via confirmed:true; rename_folder applies via dry_run:false (its schema
  // has no confirmed param and defaults to a dry run).
  const applies =
    name === "portuni_rename_folder" ? args.dry_run === false : args.confirmed === true;
  if (!applies) return null;

  if (name === "portuni_rename_folder" || name === "portuni_delete_files") {
    const nodeId = args.node_id as string | undefined;
    if (!nodeId) return null;
    const mirrorRoot = await getMirrorPath(userId, nodeId);
    if (!mirrorRoot) return null;
    const si = await client.syncInfo(nodeId);
    return {
      tool: name,
      args,
      nodeId,
      mirrorRoot,
      nodeRoot: nodeRootFor(si),
      fileId: null,
      oldRemotePath: null,
    };
  }

  const fileId = args.file_id as string | undefined;
  if (!fileId) return null;
  const found = await findEntryByFileId(client, userId, fileId);
  if (!found?.entry.remote_path) return null;
  const mirrorRoot = await getMirrorPath(userId, found.nodeId);
  if (!mirrorRoot) return null;
  const si = await client.syncInfo(found.nodeId);
  return {
    tool: name,
    args,
    nodeId: found.nodeId,
    mirrorRoot,
    nodeRoot: nodeRootFor(si),
    fileId,
    oldRemotePath: found.entry.remote_path,
  };
}

export function deriveOrNull(a: {
  mirrorRoot: string;
  nodeRoot: string;
  remotePath: string;
}): string | null {
  try {
    return deriveLocalPath(a);
  } catch {
    return null;
  }
}

// true when the local copy was moved; false when there was none (ENOENT).
// Anything else is thrown for the caller to log.
async function renameLocalBestEffort(oldPath: string, newPath: string): Promise<boolean> {
  const { mkdir: fsMkdir, rename: fsRename } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  try {
    await fsMkdir(dirname(newPath), { recursive: true });
    await fsRename(oldPath, newPath);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return false;
  }
}

// Delete mode central applied. Central echoes it in the result; the call's
// own argument (default complete, as in deleteFile) is the fallback. Anything
// else counts as not complete, so the local copy is kept.
function proxiedDeleteMode(parsed: Record<string, unknown>, args: Record<string, unknown>): string {
  if (typeof parsed.mode === "string") return parsed.mode;
  return typeof args.mode === "string" ? args.mode : "complete";
}

// Apply the disk step after central confirmed the mutation. resultText is the
// proxied tool result's JSON payload; anything that does not parse into a
// success shape (preview, repair_needed, error text) is a no-op.
//
// Returns the result text to hand back to the agent, or null to pass the
// central text through unchanged. For a move the central payload's
// `detail.local_done` / `new_local_path` describe the SERVER's disk (always
// false / null -- it has no mirror); they are rewritten here with what
// happened on this device so the agent is not told the local step failed.
export async function applyLocalAfterProxiedMutation(
  client: CentralClient,
  userId: string,
  snapshot: DiskMutationSnapshot,
  resultText: string,
): Promise<string | null> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(resultText) as Record<string, unknown>;
  } catch {
    return null;
  }
  const { removeLocalCopyAndState } = await import("../domain/sync/local-cleanup.js");
  const { localHashFor } = await import("../domain/sync/engine.js");

  if (snapshot.tool === "portuni_delete_file") {
    if (parsed.status !== "ok" || !parsed.deleted_at) return null;
    if (!snapshot.fileId || !snapshot.oldRemotePath) return null;
    const localPath = deriveOrNull({
      mirrorRoot: snapshot.mirrorRoot,
      nodeRoot: snapshot.nodeRoot,
      remotePath: snapshot.oldRemotePath,
    });
    // file_state is only cleared once the local copy is actually confirmed
    // gone (#275) -- central already wrote the tombstone for this delete,
    // so a leftover copy from a failed rm here is still cleaned up by the
    // next sync's tombstone cleanup instead of being silently re-adopted.
    // unregister_only removes the record only: like the domain deleteFile,
    // the local copy stays and just file_state goes.
    const removeLocal = proxiedDeleteMode(parsed, snapshot.args) === "complete";
    await removeLocalCopyAndState(removeLocal ? localPath : null, snapshot.fileId);
    client.invalidateSyncInfo(snapshot.nodeId);
    return null;
  }

  if (snapshot.tool === "portuni_move_file") {
    if (parsed.status !== "ok" || !parsed.moved_at) return null;
    if (!snapshot.fileId || !snapshot.oldRemotePath) return null;
    const newRemotePath = parsed.new_remote_path as string | undefined;
    if (!newRemotePath) return null;
    const oldLocal = deriveOrNull({
      mirrorRoot: snapshot.mirrorRoot,
      nodeRoot: snapshot.nodeRoot,
      remotePath: snapshot.oldRemotePath,
    });
    // Cross-node move: the new path lives under the TARGET node's mirror.
    const targetNodeId = (snapshot.args.new_node_id as string | undefined) ?? snapshot.nodeId;
    let targetMirror = snapshot.mirrorRoot;
    let targetNodeRoot = snapshot.nodeRoot;
    if (targetNodeId !== snapshot.nodeId) {
      const m = await getMirrorPath(userId, targetNodeId);
      if (!m) return null; // target node not mirrored here -- nothing to place
      targetMirror = m;
      targetNodeRoot = nodeRootFor(await client.syncInfo(targetNodeId));
    }
    const newLocal = deriveOrNull({
      mirrorRoot: targetMirror,
      nodeRoot: targetNodeRoot,
      remotePath: newRemotePath,
    });
    const detail =
      parsed.detail && typeof parsed.detail === "object"
        ? (parsed.detail as Record<string, unknown>)
        : {};
    // #279 finding 13: central already committed the record + remote move
    // (the `parsed.status !== "ok"` gate above already returned). A local
    // rename failure here (permission error, destination collision -- ENOENT
    // is handled inside renameLocalBestEffort as "nothing to do") must not
    // be swallowed into central's unmodified "ok" by the caller's outer
    // catch -- that told the agent the move fully succeeded while the
    // device's own mirror copy was actually stranded at the old path. Caught
    // here and rewritten into the same repair_needed shape the REST move
    // handler (agent-router.ts) already reports for this exact scenario.
    let localDone = false;
    let localError: string | null = null;
    if (oldLocal && newLocal && oldLocal !== newLocal) {
      try {
        localDone = await renameLocalBestEffort(oldLocal, newLocal);
        if (localDone) await localHashFor(newLocal, snapshot.fileId, null).catch(() => null);
      } catch (e) {
        localError = e instanceof Error ? e.message : String(e);
      }
    }
    client.invalidateSyncInfo(snapshot.nodeId);
    if (targetNodeId !== snapshot.nodeId) client.invalidateSyncInfo(targetNodeId);
    if (localError !== null) {
      return JSON.stringify({
        ...parsed,
        status: "repair_needed",
        new_local_path: null,
        detail: { ...detail, local_done: false, local_error: localError },
        repair_hint:
          "Remote already moved; the local copy could not be relocated. Move or copy it manually, or run portuni_pull to re-download.",
      });
    }
    return JSON.stringify({
      ...parsed,
      new_local_path: newLocal,
      detail: { ...detail, local_done: localDone },
    });
  }

  if (snapshot.tool === "portuni_delete_files") {
    if (parsed.type !== "applied" || !Array.isArray(parsed.files)) return null;
    // Per file, like the single delete above: only an entry central reports
    // as deleted loses its local copy; a repair_needed one keeps it, and
    // unregister_only never touches the disk (file_state only).
    const removeLocal = proxiedDeleteMode(parsed, snapshot.args) === "complete";
    const files = parsed.files as Array<Record<string, unknown>>;
    let anyLocalError = false;
    for (const f of files) {
      if (f.status !== "ok" || typeof f.file_id !== "string") continue;
      const localPath =
        removeLocal && typeof f.remote_path === "string"
          ? deriveOrNull({
              mirrorRoot: snapshot.mirrorRoot,
              nodeRoot: snapshot.nodeRoot,
              remotePath: f.remote_path,
            })
          : null;
      const { localRemoved } = await removeLocalCopyAndState(localPath, f.file_id);
      if (!localRemoved) {
        // Record and remote are gone, the copy on this device is not: report
        // it instead of central's "ok". file_state stays, so the next sync's
        // tombstone cleanup still removes the leftover.
        f.status = "repair_needed";
        f.error = `Local copy could not be removed: ${localPath}`;
        f.repair_hint =
          "Remote and record are already deleted. Delete the local file manually, or the next sync removes it.";
        anyLocalError = true;
      }
    }
    client.invalidateSyncInfo(snapshot.nodeId);
    if (!anyLocalError) return null;
    const deleted = files.filter((f) => f.status === "ok").length;
    return JSON.stringify({ ...parsed, deleted, failed: files.length - deleted });
  }

  if (snapshot.tool === "portuni_rename_folder") {
    if (parsed.type !== "applied" || !Array.isArray(parsed.files)) return null;
    let anyLocalError = false;
    for (const f of parsed.files as Array<Record<string, unknown>>) {
      if (f.status !== "ok") continue;
      const oldLocal = deriveOrNull({
        mirrorRoot: snapshot.mirrorRoot,
        nodeRoot: snapshot.nodeRoot,
        remotePath: f.old_remote_path as string,
      });
      const newLocal = deriveOrNull({
        mirrorRoot: snapshot.mirrorRoot,
        nodeRoot: snapshot.nodeRoot,
        remotePath: f.new_remote_path as string,
      });
      if (oldLocal && newLocal && oldLocal !== newLocal) {
        // Per-file, like the move branch above: central already committed
        // this file's remote rename, so a local failure here downgrades
        // just this entry to repair_needed instead of throwing and losing
        // the whole batch's outcome to the caller's outer swallow-to-null.
        try {
          await renameLocalBestEffort(oldLocal, newLocal);
        } catch (e) {
          f.status = "repair_needed";
          f.error = e instanceof Error ? e.message : String(e);
          anyLocalError = true;
        }
      }
    }
    client.invalidateSyncInfo(snapshot.nodeId);
    if (!anyLocalError) return null;
    const renamed = (parsed.files as Array<Record<string, unknown>>).filter(
      (f) => f.status === "ok",
    ).length;
    const failed = (parsed.files as Array<Record<string, unknown>>).length - renamed;
    return JSON.stringify({ ...parsed, renamed, failed });
  }
  return null;
}

// ---------------------------------------------------------------------------
// Proxied snapshot
// ---------------------------------------------------------------------------
//
// portuni_snapshot proxies to central, which exports the doc and creates the
// file remote-direct (it has no device mirrors). The new file therefore is
// not on this device's disk yet; if the node is mirrored here, pull it in so
// the agent can read it at a real path, and report that path. Without a
// mirror the payload passes through with local_path: null. Best-effort:
// the record + remote object already exist on central, so a failed pull
// leaves a plain `pull` candidate for the next sync run.
export async function applyLocalAfterSnapshot(
  client: CentralClient,
  userId: string,
  args: Record<string, unknown>,
  resultText: string,
): Promise<string | null> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(resultText) as Record<string, unknown>;
  } catch {
    return null;
  }
  const fileId = parsed.file_id;
  const nodeId = args.node_id;
  if (typeof fileId !== "string" || typeof nodeId !== "string") return null;
  // Central just inserted the record; drop the sync-info micro-cache entry
  // so the lookup below sees it.
  client.invalidateSyncInfo(nodeId);
  const mirrorRoot = await getMirrorPath(userId, nodeId);
  if (!mirrorRoot) return JSON.stringify({ ...parsed, local_path: null });
  const found = await findEntryByFileId(client, userId, fileId);
  if (!found) return JSON.stringify({ ...parsed, local_path: null });
  try {
    const pulled = await pullFileCentral(client, {
      userId,
      nodeId: found.nodeId,
      entry: found.entry,
    });
    return JSON.stringify({ ...parsed, local_path: pulled.local_path });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[portuni:agent] pull after portuni_snapshot failed:`, e);
    return JSON.stringify({ ...parsed, local_path: null, local_error: message });
  }
}
