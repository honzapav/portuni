// Central-mode sync engine (teammate mirrors). Same responsibilities as the
// local engine -- status classification, push/pull, registration, reconcile,
// mirror creation -- but the graph plane comes from the central server (via
// CentralClient) and bytes move through the server's file endpoints. All
// disk work, the per-device sync.db (file_state, local_mirrors) and the
// watcher stay local and are shared with the local engine unchanged.
//
// Deliberate v1 scope cuts (documented in the plan):
//   - remote truth is files.current_remote_hash from sync-info ("hash is
//     identity"; Turso is canonical) -- no per-file adapter.stat. Where that
//     column is NULL, classification falls back to a hash THIS device
//     observed first-hand on an earlier push/pull (remote_stat_cache, via
//     rememberRemoteHash); that is a recorded observation, not a new remote
//     round trip, and central's own value always wins when it has one.
//   - no new_remote discovery and no move detection (owner-side features).
//   - no remote folder scaffold on mirror create; folders materialize when
//     the first file is pushed (adapter.put resolves parents server-side).

import { mkdir, readFile, stat as fsStat, readdir, copyFile, rename, rm, chmod } from "node:fs/promises";
import { dirname, join, basename } from "node:path";
import { homedir } from "node:os";
import type { CentralClient } from "./client.js";
import { CentralHttpError } from "./client.js";
import {
  diskModifiedAt,
  localFileFacts,
  localHashFor,
  cleanupDeletedRemote,
  indexEntriesByLocalPath,
  matchTombstoneEntry,
  PullDirtyLocalError,
  ROUTING_GUIDANCE,
} from "../engine.js";
import type {
  StatusResult,
  StatusFileEntry,
  NewLocalEntry,
  RegisterLocalFileResult,
  DeletedRemoteEntry,
} from "../engine.js";
import {
  getFileState,
  upsertFileState,
  deleteFileState,
  findFileStateByInode,
  getRemoteStat,
  upsertRemoteStat,
} from "../local-db.js";
import {
  hashOf,
  knowledgeFromRecordAndObservation,
  treatAsExisting,
} from "../remote-knowledge.js";
import { getMirrorPath, listUserMirrors, registerMirror } from "../mirror-registry.js";
import {
  buildNodeRoot,
  deriveLocalPath,
  subpathFromMirror,
  safeMirrorJoin,
  type NodeInfo,
  type Section,
} from "../remote-path.js";
import { loadMirrorIgnore, type MirrorIgnore } from "../mirror-ignore.js";
import { withPathLock } from "../path-lock.js";
import {
  downloadTempPath,
  releaseDownloadTempPath,
  sweepMirrorDownloadTempsOnce,
  sweepStaleDownloadTemps,
} from "./download-temp.js";
import { mapWithConcurrency } from "../concurrency.js";
import { md5Buffer, md5File, sha256Buffer, sha256File, statForCache } from "../hash.js";
import type { NodeSyncInfo, SyncInfoFile } from "../sync-remote-api.js";
import type { RemoteSweepResult } from "../remote-sweep.js";
import type {
  SyncPendingNode,
  SyncPendingResponse,
  SyncRunResponse,
} from "../../../shared/api-types.js";
import { MirrorCreateError, type CreateMirrorResult } from "../mirror-create.js";
import { ensureUnderRoot, PathTraversalError } from "../../../shared/safe-path.js";
import { resolvePortuniRoot, resolveGuardScriptPath } from "../../write-scope.js";
import { materializeScopeConfig } from "../../scope-materialize.js";
import { assertFileSize, effectiveMaxFileBytes, FileTooLargeError, markTooLarge, noteRemoteFileLimit } from "../file-size-limit.js";
import { aggregatePending, pendingNodeFromScan } from "../pending.js";

const TYPE_PLURAL: Record<string, string> = {
  project: "projects",
  process: "processes",
  area: "areas",
  principle: "principles",
};

function toNodeInfo(si: NodeSyncInfo): NodeInfo {
  return {
    orgSyncKey: si.node.org_sync_key,
    nodeType: si.node.type,
    nodeSyncKey: si.node.sync_key,
  };
}

export interface NodeContext {
  si: NodeSyncInfo;
  info: NodeInfo;
  nodeRoot: string;
  mirrorRoot: string | null;
}

// Exported for agent-router.ts's move handler (#278): a cross-node move
// needs the TARGET node's own root/mirror, not the node the request URL
// addresses, to derive where the local copy should land.
export async function loadNodeContext(
  client: CentralClient,
  userId: string,
  nodeId: string,
  // Preloaded sync-info (batch fetch, or a caller that already has it).
  // Threading this through kills the duplicated round-trips the perf
  // review flagged in the pending aggregate and the sync run.
  preloaded?: NodeSyncInfo,
): Promise<NodeContext> {
  const si = preloaded ?? (await client.syncInfo(nodeId));
  const info = toNodeInfo(si);
  return {
    si,
    info,
    nodeRoot: buildNodeRoot(info),
    mirrorRoot: await getMirrorPath(userId, nodeId),
  };
}

// Sync-info for many nodes in as few requests as POST /sync/info-batch
// allows (500 ids per call), keyed by node id. A node central omits (hidden
// or unknown) is simply absent; the caller falls back to the single-node
// GET for it, which reports the real reason. The agent's boot backfill uses
// this so a start costs one request instead of one per mirror (#633).
export const SYNC_INFO_BATCH_MAX = 500;
export async function syncInfoByNode(
  client: CentralClient,
  nodeIds: readonly string[],
): Promise<Map<string, NodeSyncInfo>> {
  const out = new Map<string, NodeSyncInfo>();
  const unique = [...new Set(nodeIds)];
  for (let i = 0; i < unique.length; i += SYNC_INFO_BATCH_MAX) {
    const infos = await client.syncInfoBatch(unique.slice(i, i + SYNC_INFO_BATCH_MAX));
    for (const info of infos) out.set(info.node.id, info);
  }
  return out;
}

const SYNC_RUN_CONCURRENCY = Math.max(
  1,
  Number(process.env.PORTUNI_SYNC_RUN_CONCURRENCY ?? 5),
);

// Mirror-relative "<section>[/<subpath>]/<filename>" for a local path inside
// the mirror. NFC-normalized (matches the engine's identity rules).
function relPathFor(mirrorRoot: string, absPath: string): string | null {
  const sub = subpathFromMirror(mirrorRoot, absPath);
  if (!sub) return null;
  const subpath = sub.subpath?.normalize("NFC") ?? null;
  const filename = sub.filename.normalize("NFC");
  return subpath ? `${sub.section}/${subpath}/${filename}` : `${sub.section}/${filename}`;
}

// ---------------------------------------------------------------------------
// Status scan
// ---------------------------------------------------------------------------

export interface StatusCentralArgs {
  userId: string;
  nodeId: string;
  includeDiscovery?: boolean;
  // Discovery sub-flag: skip content-hashing the untracked files the walk
  // finds. Its own knob rather than a facet of a global "how much truth do
  // you want" flag -- the cross-mirror aggregate only counts them, while
  // portuni_status reports each one's hash (#253). Tombstone matching
  // rehashes on demand either way.
  hashUntracked?: boolean;
  // Preloaded sync-info -- avoids a redundant fetch when the caller already
  // holds the document (batch pending pass, sync run).
  preloadedInfo?: NodeSyncInfo;
}

// A push whose remote precondition failed is not an error the caller should
// print -- it is a file that needs a human to pick a side. The sync run
// reports it under `conflicts` (where the UI's resolve actions live) instead
// of `errors`.
export class RemoteConflictError extends Error {
  constructor(
    message: string,
    readonly fileId: string,
    readonly filename: string,
  ) {
    super(message);
    this.name = "RemoteConflictError";
  }
}

// Persist a remote canonical hash this device just observed first-hand (a
// put that landed, a download, or a precondition that reported the current
// hash back). files.current_remote_hash is central's column and this device
// cannot write it; remote_stat_cache is the device's own equivalent, and it
// is what keeps classification honest when central's copy is missing --
// see the fallback in classifyRecord.
async function rememberRemoteHash(fileId: string, hash: string | null): Promise<void> {
  if (!hash) return;
  await upsertRemoteStat({ file_id: fileId, remote_hash: hash, remote_modified_at: null });
}

async function classifyRecord(
  ctx: NodeContext,
  rec: SyncInfoFile,
): Promise<{ bucket: keyof StatusResult; entry: StatusFileEntry }> {
  const localPath =
    ctx.mirrorRoot && rec.remote_path
      ? (() => {
          try {
            return deriveLocalPath({
              mirrorRoot: ctx.mirrorRoot,
              nodeRoot: ctx.nodeRoot,
              remotePath: rec.remote_path,
            });
          } catch {
            return null;
          }
        })()
      : null;

  const base: StatusFileEntry = {
    file_id: rec.id,
    node_id: ctx.si.node.id,
    filename: rec.filename,
    local_path: localPath,
    remote_name: ctx.si.remote_name,
    remote_path: rec.remote_path,
    local_hash: null,
    remote_hash: null,
    last_synced_hash: null,
    class: "clean",
  };

  if (rec.is_native_format) {
    return {
      bucket: "native",
      entry: { ...base, class: "native", local_modified_at: await diskModifiedAt(localPath) },
    };
  }
  if (!ctx.si.remote_name || !rec.remote_path) {
    return {
      bucket: "remote_error",
      entry: { ...base, class: "remote_error", local_modified_at: await diskModifiedAt(localPath) },
    };
  }

  const state = await getFileState(rec.id);
  base.last_synced_hash = state?.last_synced_hash ?? null;
  // current_remote_hash is central's own record of the remote object. When it
  // is missing, "the remote does not exist" is an ASSUMPTION, not knowledge --
  // and a wrong one strands the record in a bucket with no way out (`push`
  // whose every attempt aborts on the remote it did not expect, or
  // `remote_missing` which the sync run skips outright). Local mode can stat
  // the remote live; central mode has no stat endpoint to call, so it uses
  // the next best
  // thing -- a hash this device observed first-hand on an earlier push or
  // pull (rememberRemoteHash). Central's own value always wins when it has
  // one; this only fills a hole. Deliberately not TTL-bounded, unlike local
  // mode's cache: there is no live stat to fall back to here, so expiring
  // the observation would only put the record back in the dead end. A stale
  // observation can at worst show a conflict the user resolves explicitly
  // (both resolve actions re-verify against the remote); a missing one
  // hides the file from every action there is.
  const knowledge = knowledgeFromRecordAndObservation(
    rec.current_remote_hash,
    (await getRemoteStat(rec.id))?.remote_hash ?? null,
  );
  const remoteHash = hashOf(knowledge);
  // One read. The local hash is always stat-guarded (localHashFor rehashes
  // only when mtime/size moved), so there is no cheap-vs-correct choice to
  // make here -- see the note on the removal of the `fast` parameter.
  const facts = localPath ? await localFileFacts(localPath, rec.id, remoteHash) : null;
  const localHash = facts?.hash ?? null;
  base.local_hash = localHash;
  base.local_modified_at = facts?.modifiedAt ?? null;
  base.remote_hash = remoteHash;

  const remoteExists = treatAsExisting(knowledge);
  if (!remoteExists) {
    // Registered but never pushed: pending upload reads as push; a file
    // whose remote vanished after a sync, or with no local content, is
    // remote_missing.
    if (localHash !== null && base.last_synced_hash === null) {
      return { bucket: "push_candidates", entry: { ...base, class: "push" } };
    }
    return { bucket: "remote_missing", entry: { ...base, class: "remote_missing" } };
  }

  if (localHash === null) {
    if (base.last_synced_hash) {
      return { bucket: "deleted_local", entry: { ...base, class: "deleted_local" } };
    }
    // Remote content exists but this device never synced it -> fetchable.
    return { bucket: "pull_candidates", entry: { ...base, class: "pull" } };
  }

  const last = base.last_synced_hash;

  // No baseline on this device: never guess. Identical content is provably
  // clean; anything else needs a human decision.
  if (last === null) {
    if (remoteHash !== null && remoteHash === localHash) {
      return { bucket: "clean", entry: { ...base, class: "clean" } };
    }
    return { bucket: "conflicts", entry: { ...base, class: "conflict" } };
  }

  const remoteMatchesLast = remoteHash === last;
  const localMatchesLast = localHash === last;

  if (localMatchesLast && remoteMatchesLast) return { bucket: "clean", entry: { ...base, class: "clean" } };
  if (!localMatchesLast && remoteMatchesLast)
    return { bucket: "push_candidates", entry: { ...base, class: "push" } };
  if (localMatchesLast && !remoteMatchesLast)
    return { bucket: "pull_candidates", entry: { ...base, class: "pull" } };
  return { bucket: "conflicts", entry: { ...base, class: "conflict" } };
}

export async function statusScanCentral(
  client: CentralClient,
  a: StatusCentralArgs,
): Promise<StatusResult> {
  const ctx = await loadNodeContext(client, a.userId, a.nodeId, a.preloadedInfo);
  return statusScanForContext(ctx, a);
}

async function statusScanForContext(
  ctx: NodeContext,
  a: Pick<StatusCentralArgs, "includeDiscovery" | "hashUntracked">,
): Promise<StatusResult> {
  const out: StatusResult = {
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
  // Bounded fan-out; order of buckets stays deterministic via mapWithConcurrency.
  const classified = await mapWithConcurrency(ctx.si.files, 8, (rec) => classifyRecord(ctx, rec));
  for (const r of classified) {
    (out[r.bucket] as StatusFileEntry[]).push(r.entry);
  }
  if (a.includeDiscovery !== false) {
    const m = await matchTombstonesForContext(
      ctx,
      await untrackedForContext(ctx, { hash: a.hashUntracked !== false }),
    );
    out.new_local = m.remaining;
    out.deleted_remote = m.deleted_remote;
  }
  // A file too large to push says so in the scan (#662): the limit is the
  // lower of this device's and the one central last answered with.
  await markTooLarge(out.push_candidates);
  await markTooLarge(out.new_local);
  return out;
}

// Tombstone reconciliation, central flavour (GH #79): sync-info already
// carries the node's delete tombstones, so the match runs against ctx.si
// instead of a local audit query. Same triple-match contract as the local
// engine's matchDeleteTombstones -- path derived from the tombstone,
// file_state row present on this device, disk hash equal to the last synced
// hash -- so cleanup stays lossless by construction.
async function matchTombstonesForContext(
  ctx: NodeContext,
  entries: NewLocalEntry[],
): Promise<{ deleted_remote: DeletedRemoteEntry[]; remaining: NewLocalEntry[] }> {
  const tombstones = ctx.si.deleted ?? [];
  if (!ctx.mirrorRoot || entries.length === 0 || tombstones.length === 0) {
    return { deleted_remote: [], remaining: entries };
  }
  const deleted: DeletedRemoteEntry[] = [];
  const matchedPaths = new Set<string>();
  const entriesByLocalPath = indexEntriesByLocalPath(entries);
  // Same reason as the entry index: `ctx.si.files.find` per tombstone made
  // the record-alive check O(T*F) on top.
  const remotePathByFileId = new Map(ctx.si.files.map((f) => [f.id, f.remote_path]));
  for (const t of tombstones) {
    const match = await matchTombstoneEntry(entriesByLocalPath, matchedPaths, {
      mirrorRoot: ctx.mirrorRoot,
      nodeRoot: ctx.nodeRoot,
      remotePath: t.remote_path,
      fileId: t.file_id,
    });
    if (!match) continue;
    const { entry, hash } = match;
    if (t.record_alive && remotePathByFileId.get(t.file_id) === t.remote_path) {
      // The file's record moved right back to this exact path (the move
      // was undone) -- skip so a live file doesn't lose its file_state.
      continue;
    }
    matchedPaths.add(entry.local_path);
    deleted.push({
      file_id: t.file_id,
      node_id: ctx.si.node.id,
      filename: entry.filename,
      local_path: entry.local_path,
      remote_path: t.remote_path,
      hash,
      record_alive: t.record_alive,
    });
  }
  return { deleted_remote: deleted, remaining: entries.filter((e) => !matchedPaths.has(e.local_path)) };
}

// ---------------------------------------------------------------------------
// Local discovery (untracked files in the mirror)
// ---------------------------------------------------------------------------

// `hash: true` computes each untracked file's sha256 (slow scans /
// portuni_status, where the entry's hash is part of the reported state);
// `hash: false` leaves "" so hashUntracked: false or a path-only listing does not
// read every loose file in the mirror.
async function untrackedForContext(
  ctx: NodeContext,
  opts: { hash: boolean },
): Promise<NewLocalEntry[]> {
  if (!ctx.mirrorRoot) return [];
  const known = new Set<string>();
  for (const rec of ctx.si.files) {
    if (!rec.remote_path) continue;
    try {
      known.add(
        deriveLocalPath({
          mirrorRoot: ctx.mirrorRoot,
          nodeRoot: ctx.nodeRoot,
          remotePath: rec.remote_path,
        }).normalize("NFC"),
      );
    } catch {
      /* unmappable record -- ignore */
    }
  }
  const out: NewLocalEntry[] = [];
  const isIgnored = await loadMirrorIgnore(ctx.mirrorRoot);
  for (const section of ["wip", "outputs", "resources"] as Section[]) {
    await walkUntracked(join(ctx.mirrorRoot, section), ctx, known, isIgnored, out, opts.hash);
  }
  return out;
}

async function walkUntracked(
  dir: string,
  ctx: NodeContext,
  known: Set<string>,
  isIgnored: MirrorIgnore,
  out: NewLocalEntry[],
  withHash: boolean,
): Promise<void> {
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const p = join(dir, ent.name);
    if (isIgnored(p)) continue;
    if (ent.isDirectory()) {
      await walkUntracked(p, ctx, known, isIgnored, out, withHash);
    } else if (ent.isFile()) {
      if (known.has(p.normalize("NFC"))) continue;
      const sub = subpathFromMirror(ctx.mirrorRoot as string, p);
      if (!sub) continue;
      // Real hash on a slow scan (#253): status output should be truthful,
      // and a real hash also makes a hash-based fallback pairing possible
      // for a moved-but-unpaired file surfaced here as "new". Matches the
      // local engine's walkMirror. hashUntracked: false keeps the "" placeholder
      // instead of reading every loose file on each UI poll.
      try {
        const hash = withHash ? await sha256File(p) : "";
        const st = await statForCache(p);
        out.push({
          node_id: ctx.si.node.id,
          local_path: p,
          section: sub.section,
          subpath: sub.subpath,
          filename: sub.filename,
          hash,
          local_modified_at: new Date(st.mtime).toISOString(),
        });
      } catch {
        /* unreadable -- skip, matching walkMirror's behavior */
      }
    }
  }
}

export async function listUntrackedLocalCentral(
  client: CentralClient,
  a: { userId: string; nodeId: string },
  // Sync-info the caller already fetched in one batch (the agent's boot
  // backfill, #633); without it this costs one GET per mirror.
  preloaded?: NodeSyncInfo,
): Promise<NewLocalEntry[]> {
  const ctx = await loadNodeContext(client, a.userId, a.nodeId, preloaded);
  // Path-only listing (UI untracked list, sync-run adopt): hash-free, same
  // as discover-local.ts -- storeFile rehashes at adopt time anyway.
  return untrackedForContext(ctx, { hash: false });
}

// ---------------------------------------------------------------------------
// Register / push / pull
// ---------------------------------------------------------------------------

export async function registerLocalFileCentral(
  client: CentralClient,
  a: { userId: string; nodeId: string; localPath: string },
): Promise<RegisterLocalFileResult> {
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);
  if (!mirrorRoot) {
    throw new Error(`Node ${a.nodeId} has no local mirror. Register via portuni_mirror first.`);
  }
  const relPath = relPathFor(mirrorRoot, a.localPath);
  if (!relPath) {
    throw new Error(
      `Path is outside the mirror's tracked sections (wip/outputs/resources): ${a.localPath}`,
    );
  }
  const reg = await client.registerFile(a.nodeId, relPath);
  const hash = (await localHashFor(a.localPath, reg.id, null)) ?? "";
  return {
    file_id: reg.id,
    remote_name: reg.remote_name,
    remote_path: reg.remote_path,
    local_path: a.localPath,
    hash,
  };
}

// central refused a file as too large (#662): its limit, carried in the
// answer's params, becomes this device's limit for the status scan.
function rememberRemoteLimit(e: unknown): void {
  if (e instanceof CentralHttpError && e.code === "FILE_TOO_LARGE") noteRemoteFileLimit(e.params?.limit);
}

// The remote side of an EXISTS answer to a create-only push: its canonical
// hash and version. central puts the hash its stat saw in currentVersion
// (#662), which settles "same bytes?" without downloading the object -- a
// download of a large file is what a lost push answer used to cost on the
// client's retry. An older central (or a backend whose stat has no hash)
// sends none, and the object is downloaded as before.
async function remoteForExists(
  client: CentralClient,
  nodeId: string,
  relPath: string,
  e: CentralHttpError,
  localBytes: Buffer,
): Promise<{ version: string; canonicalHash: string }> {
  const reported = e.currentVersion?.toLowerCase();
  if (reported && (reported.length === 32 || reported.length === 64)) {
    return { version: sha256Buffer(localBytes), canonicalHash: reported };
  }
  const cur = await client.downloadFile(nodeId, relPath, null);
  return { version: cur.version, canonicalHash: cur.canonicalHash };
}

// A CONFLICT whose reported remote hash is these very bytes (md5 for
// Drive, sha256 otherwise): nothing to resolve, the remote is what this
// push wanted it to be. Happens when the client retries a large push after
// a timeout while central was still finishing the first attempt (#662).
function remoteHoldsThese(e: CentralHttpError, bytes: Buffer): boolean {
  const cur = e.currentVersion?.toLowerCase();
  if (!cur) return false;
  if (cur.length === 32) return md5Buffer(bytes) === cur;
  if (cur.length === 64) return sha256Buffer(bytes) === cur;
  return false;
}

// What a refused byte push (putFileRaw) means, shared by both push paths:
//   - EXISTS on a create-only push of a never-synced file: only a
//     byte-identical remote is safe to claim, checked against the hash
//     central's stat reported, else with one download. Whatever the
//     comparison decides, the answer PROVED the remote object exists and
//     what its hash is, so that is recorded before acting on it (throwing it
//     away left the record classified as if there were no remote at all).
//   - CONFLICT reporting these very bytes: a retried push that already
//     landed (#662), settled as success.
//   - any other CONFLICT: the remote moved since the scan.
// A FILE_TOO_LARGE refusal teaches the device central's limit first.
// Anything else is rethrown.
async function settlePushRefusal(
  client: CentralClient,
  e: unknown,
  a: { nodeId: string; relPath: string; fileId: string; filename: string; baseline: string | null; bytes: Buffer },
): Promise<{ version: string; canonicalHash: string }> {
  rememberRemoteLimit(e);
  if (!(e instanceof CentralHttpError)) throw e;
  if (e.code === "EXISTS" && a.baseline === null) {
    const cur = await remoteForExists(client, a.nodeId, a.relPath, e, a.bytes);
    await rememberRemoteHash(a.fileId, cur.canonicalHash);
    const localInCanonical =
      cur.canonicalHash.length === 32 ? md5Buffer(a.bytes) : sha256Buffer(a.bytes);
    if (localInCanonical !== cur.canonicalHash) {
      throw new RemoteConflictError(
        "remote already has different content for a never-synced file -- resolve manually",
        a.fileId,
        a.filename,
      );
    }
    // Identical bytes -- adopt the remote state without rewriting it.
    return { version: cur.version, canonicalHash: cur.canonicalHash };
  }
  if (e.code === "CONFLICT" && remoteHoldsThese(e, a.bytes)) {
    return { version: sha256Buffer(a.bytes), canonicalHash: e.currentVersion!.toLowerCase() };
  }
  if (e.code === "CONFLICT") {
    // The precondition reported the remote's current hash back at us.
    await rememberRemoteHash(a.fileId, e.currentVersion ?? null);
    throw new RemoteConflictError(
      `remote changed since the last scan (baseline ${a.baseline}, remote is ${e.currentVersion ?? "unknown"}) -- rescan and resolve`,
      a.fileId,
      a.filename,
    );
  }
  throw e;
}

// Push one classified push-candidate. Conflict-safe without any pre-flight
// download: the PUT carries a server-side precondition -- baseCanonicalHash
// (remote must still match this device's synced baseline) for previously
// synced files, ifAbsent (create-only) for never-synced ones. The server
// verifies via a metadata stat; a remote that moved between scan and push
// answers CONFLICT/EXISTS instead of being clobbered.
async function pushEntryCentral(
  client: CentralClient,
  a: { userId: string; nodeId: string; mirrorRoot: string; entry: StatusFileEntry },
): Promise<void> {
  const localPath = a.entry.local_path;
  if (!localPath) throw new Error("push candidate has no local path");
  const relPath = relPathFor(a.mirrorRoot, localPath);
  if (!relPath) throw new Error(`path left the mirror sections: ${localPath}`);

  // Serialized per local path (#277 finding 4/7/8's shared coordinator)
  // against any other push or pull of this same file -- a concurrent
  // storeFileCentral/pullFileCentral call, or a background push from #266's
  // create flow (tracked separately via pending-pushes.ts, awaited by
  // agent-router.ts/agent-transport.ts before their own mutations -- this
  // lock additionally covers the sync-run bulk-push path those don't reach).
  await withPathLock(localPath, async () => {
    // Stat BEFORE reading, matching storeFileCentral's own guard (#277
    // finding 7): the cached (mtime, size) must describe the bytes that
    // actually get pushed, and a rehash after the upload catches an edit
    // that landed mid-upload instead of masking it as clean.
    //
    // The baseline is re-read here rather than taken from the scan entry:
    // a push that ran while this call waited for the lock has already
    // advanced last_synced_hash, and sending the scan's older value as the
    // precondition makes the server answer CONFLICT for a file that is not
    // actually in conflict.
    const state = await getFileState(a.entry.file_id);
    const baseline = state?.last_synced_hash ?? a.entry.last_synced_hash ?? null;
    const fsInfo = await statForCache(localPath);
    // Refused before the file is read (#662): no point holding it to hear
    // central say no.
    assertFileSize(fsInfo.size, effectiveMaxFileBytes(), a.entry.filename);
    const bytes = await readFile(localPath);
    let put: { version: string; canonicalHash: string };
    try {
      put = await client.putFileRaw(
        a.nodeId,
        relPath,
        bytes,
        baseline !== null ? { baseCanonicalHash: baseline } : { ifAbsent: true },
      );
    } catch (e) {
      put = await settlePushRefusal(client, e, {
        nodeId: a.nodeId,
        relPath,
        fileId: a.entry.file_id,
        filename: a.entry.filename,
        baseline,
        bytes,
      });
    }
    await rememberRemoteHash(a.entry.file_id, put.canonicalHash);

    // Re-stat after the upload; if the identity moved, rehash instead of
    // caching the pushed hash -- otherwise a mid-push edit reads as clean
    // and is never pushed (same rationale as storeFileCentral).
    const after = await statForCache(localPath);
    const changedMidPush =
      after.mtime !== fsInfo.mtime || after.size !== fsInfo.size || after.ino !== fsInfo.ino;
    const cachedLocalHash = changedMidPush
      ? put.canonicalHash.length === 32
        ? md5Buffer(await readFile(localPath))
        : await sha256File(localPath)
      : put.canonicalHash;
    await upsertFileState({
      file_id: a.entry.file_id,
      last_synced_hash: put.canonicalHash,
      last_synced_at: new Date().toISOString(),
      cached_local_hash: cachedLocalHash,
      cached_mtime: after.mtime,
      cached_size: after.size,
      cached_ino: after.ino,
      cached_dev: after.dev,
    });
  });
}

export interface StoreFileCentralArgs {
  userId: string;
  nodeId: string;
  localPath: string;
  // Section for a source that lives OUTSIDE the mirror (copy-in routing):
  // "output" -> outputs/, anything else -> wip/. Ignored when the source is
  // already inside a tracked section (the section is read from its path).
  status?: "wip" | "output";
  // Optional sub-directory within the section for an outside source.
  subpath?: string | null;
  // Resolve-endpoint escape hatch (Task 7, "keep_local"): replace the
  // normal baseCanonicalHash/ifAbsent precondition outright instead of
  // layering on top of it, so a deliberate "keep the local version" choice
  // can never be refused by a stale-hash conflict check.
  force?: boolean;
}

// Resolve the in-mirror destination for a store, copying the source in when it
// lives outside the mirror's tracked sections. The central analog of local
// storeFile's copy-in (engine.ts): status -> section, subpath + filename route
// the file. The server derives the files.status column from the section of the
// resulting path (registerFileRecordRemote), so placing the file correctly is
// what makes `status` stick -- no central metadata write needed.
async function resolveMirrorDestination(
  mirrorRoot: string,
  a: StoreFileCentralArgs,
): Promise<string> {
  const inside = subpathFromMirror(mirrorRoot, a.localPath);
  let section: Section;
  let subpath: string | null;
  let filename: string;
  if (inside !== null) {
    section = inside.section;
    subpath = inside.subpath?.normalize("NFC") ?? null;
    filename = inside.filename.normalize("NFC");
  } else {
    section = a.status === "output" ? "outputs" : "wip";
    subpath = a.subpath?.normalize("NFC") ?? null;
    filename = basename(a.localPath).normalize("NFC");
  }
  // safeMirrorJoin validates each segment and asserts the result stays under
  // mirrorRoot (a caller subpath like "../.." cannot escape).
  const dest = safeMirrorJoin(mirrorRoot, section, ...(subpath ? [subpath] : []), filename);
  if (dest === a.localPath) return dest;

  const sourceStat = await fsStat(a.localPath);
  await mkdir(dirname(dest), { recursive: true });
  // Guard against copying a file onto itself: on APFS (normalization- and
  // case-insensitive) a byte-different path can resolve to the same inode, and
  // copyFile opens the destination with O_TRUNC -- copying onto itself would
  // zero it. Compare inode+device first.
  let samePhysicalFile = false;
  try {
    const destStat = await fsStat(dest);
    samePhysicalFile = destStat.ino === sourceStat.ino && destStat.dev === sourceStat.dev;
  } catch {
    /* destination absent -- normal copy */
  }
  if (!samePhysicalFile) await copyFile(a.localPath, dest);
  return dest;
}

export interface StoreFileCentralResult {
  file_id: string;
  remote_name: string;
  remote_path: string;
  local_path: string;
  hash: string;
}

// Deliberate push of one file -- the portuni_store equivalent for agent
// mode (there is no "upload one file" endpoint; it is built from the same
// primitives syncRunCentral's push path uses). registerLocalFileCentral's
// upsert is idempotent (ON CONFLICT DO UPDATE leaves an already-synced
// file's hash state untouched), so calling it here handles both "never
// registered" and "already registered" files through the same path; the
// baseline for the conflict-safe PUT then comes from this device's
// file_state, exactly like pushEntryCentral.
export async function storeFileCentral(
  client: CentralClient,
  a: StoreFileCentralArgs,
): Promise<StoreFileCentralResult> {
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);
  if (!mirrorRoot) {
    throw new Error(`Node ${a.nodeId} has no local mirror. Register via portuni_mirror first.`);
  }
  // Refused before anything is copied into the mirror or registered on
  // central (#662), the way storeFile does it.
  assertFileSize((await fsStat(a.localPath)).size, effectiveMaxFileBytes(), basename(a.localPath));
  // Copy an outside-the-mirror source into the correct section first, so the
  // rest of the push operates on an in-mirror path (relPath, register, read).
  const localPath = await resolveMirrorDestination(mirrorRoot, a);
  const relPath = relPathFor(mirrorRoot, localPath);
  if (!relPath) {
    throw new Error(
      `Path is outside the mirror's tracked sections (wip/outputs/resources): ${localPath}`,
    );
  }

  const reg = await registerLocalFileCentral(client, {
    userId: a.userId,
    nodeId: a.nodeId,
    localPath,
  });
  // registerLocalFileCentral (like registerLocalFile) no longer requires a
  // resolvable remote (#201) -- registration is local-only. This IS a
  // deliberate push, though, so it needs the same upfront guard storeFile
  // has: pushing with nowhere to push to is the right moment for
  // ROUTING_GUIDANCE, not a silent no-op.
  if (!reg.remote_name) {
    throw new Error(
      `No remote routing configured for node ${a.nodeId}\n${ROUTING_GUIDANCE}`,
    );
  }

  // Serialized per local path (#277 finding 4/7/8's shared coordinator)
  // against any other push or pull of this same file.
  const canonicalHash = await withPathLock(localPath, async () => {
    const state = await getFileState(reg.file_id);
    const baseline = state?.last_synced_hash ?? null;
    // Stat BEFORE reading: the cached (mtime, size) must describe the bytes
    // that actually get pushed. Stat'ing after the upload would pair the
    // pushed hash with the mtime/size of whatever the file is by then -- an
    // edit landing mid-upload (e.g. the editor saving into a file the
    // create handler is still pushing in the background) would read as
    // clean and never be pushed.
    const fsInfo = await statForCache(localPath);
    // Refused before the file is read (#662).
    assertFileSize(fsInfo.size, effectiveMaxFileBytes(), basename(localPath));
    const bytes = await readFile(localPath);

    let put: { version: string; canonicalHash: string };
    try {
      put = await client.putFileRaw(
        a.nodeId,
        relPath,
        bytes,
        a.force
          ? { force: true }
          : baseline !== null
            ? { baseCanonicalHash: baseline }
            : { ifAbsent: true },
      );
    } catch (e) {
      put = await settlePushRefusal(client, e, {
        nodeId: a.nodeId,
        relPath,
        fileId: reg.file_id,
        filename: basename(localPath),
        baseline,
        bytes,
      });
    }
    await rememberRemoteHash(reg.file_id, put.canonicalHash);

    // Fast status trusts cached_local_hash outright (no mtime check), so the
    // cache written here must describe the file as it is NOW, not as it was
    // when read: an edit that landed while the upload was in flight (the
    // editor saving into a file the create handler is still pushing in the
    // background) must surface as push, never be masked as clean by the
    // pushed hash. Re-stat after the upload; if the identity moved, rehash.
    const after = await statForCache(localPath);
    const changedMidPush =
      after.mtime !== fsInfo.mtime || after.size !== fsInfo.size || after.ino !== fsInfo.ino;
    const cachedLocalHash = changedMidPush
      ? put.canonicalHash.length === 32
        ? md5Buffer(await readFile(localPath))
        : await sha256File(localPath)
      : put.canonicalHash;
    await upsertFileState({
      file_id: reg.file_id,
      last_synced_hash: put.canonicalHash,
      last_synced_at: new Date().toISOString(),
      cached_local_hash: cachedLocalHash,
      cached_mtime: after.mtime,
      cached_size: after.size,
      cached_ino: after.ino,
      cached_dev: after.dev,
    });

    return put.canonicalHash;
  });

  return {
    file_id: reg.file_id,
    remote_name: reg.remote_name,
    remote_path: reg.remote_path,
    local_path: localPath,
    hash: canonicalHash,
  };
}

export async function pullFileCentral(
  client: CentralClient,
  a: {
    userId: string;
    nodeId: string;
    entry: StatusFileEntry;
    force?: boolean;
    // Preloaded node context (sync run) -- avoids a per-pull round-trip.
    ctx?: NodeContext;
  },
): Promise<{ file_id: string; local_path: string; hash: string }> {
  const ctx = a.ctx ?? (await loadNodeContext(client, a.userId, a.nodeId));
  if (!ctx.mirrorRoot) {
    throw new Error(`Node ${a.nodeId} has no local mirror on this device.`);
  }
  if (!a.entry.remote_path) throw new Error(`file ${a.entry.file_id} has no remote binding`);
  const localPath =
    a.entry.local_path ??
    deriveLocalPath({
      mirrorRoot: ctx.mirrorRoot,
      nodeRoot: ctx.nodeRoot,
      remotePath: a.entry.remote_path,
    });
  const relPath = relPathFor(ctx.mirrorRoot, localPath);
  if (!relPath) throw new Error(`derived path left the mirror sections: ${localPath}`);

  // The bytes stream into a temp file beside the target and replace it in
  // one rename, so a file up to central's limit never sits in memory and a
  // half-finished download never shows as the file. The name starts with a
  // dot, which the mirror ignore rules (and so the watcher) skip. Temp
  // files a killed process left in this directory go first.
  await mkdir(dirname(localPath), { recursive: true });
  await sweepStaleDownloadTemps(dirname(localPath));
  const tmpPath = downloadTempPath(dirname(localPath));
  try {
    const cur = await client.downloadFile(a.nodeId, relPath, tmpPath);
    // The download itself is proof the remote object exists; a record central
    // has no hash for must stop reading as remote_missing after this.
    await rememberRemoteHash(a.entry.file_id, cur.canonicalHash);

    // The dirty-local check and the overwrite it gates must be atomic against
    // any other mutation of this same local path (#277 finding 4/8's shared
    // coordinator) -- a push, a background push (#266), or another pull.
    await withPathLock(localPath, async () => {
      // Dirty-local guard (same contract as engine.pullFile): overwriting is only
      // safe when the local copy matches this device's synced baseline or already
      // equals the incoming bytes.
      const existing = await fsStat(localPath).catch(() => null);
      if (!a.force && existing) {
        const state = await getFileState(a.entry.file_id);
        const baseline = state?.last_synced_hash ?? null;
        const localCur =
          cur.canonicalHash.length === 32 ? await md5File(localPath) : await sha256File(localPath);
        const dirty =
          localCur !== cur.canonicalHash && (baseline === null || localCur !== baseline);
        if (dirty) {
          throw new PullDirtyLocalError(
            `File ${a.entry.file_id} has local changes that were never pushed from this device (${localPath}). Sync them first, or force the pull.`,
          );
        }
      }

      // The rename replaces the file, so the copy's permissions (an
      // executable bit) are carried over by hand; writing in place kept them.
      if (existing) await chmod(tmpPath, existing.mode & 0o7777);
      await mkdir(dirname(localPath), { recursive: true });
      await rename(tmpPath, localPath);
      const fsInfo = await statForCache(localPath);
      await upsertFileState({
        file_id: a.entry.file_id,
        last_synced_hash: cur.canonicalHash,
        last_synced_at: new Date().toISOString(),
        cached_local_hash: cur.canonicalHash,
        cached_mtime: fsInfo.mtime,
        cached_size: fsInfo.size,
        cached_ino: fsInfo.ino,
        cached_dev: fsInfo.dev,
      });
    });
    return { file_id: a.entry.file_id, local_path: localPath, hash: cur.canonicalHash };
  } finally {
    await rm(tmpPath, { force: true });
    releaseDownloadTempPath(tmpPath);
  }
}

// ---------------------------------------------------------------------------
// Reconcile (watcher callback)
// ---------------------------------------------------------------------------

export type ReconcileCentralResult = {
  action:
    | "ignored"
    | "noop"
    | "registered"
    | "rehashed"
    | "deleted"
    | "unregistered"
    | "moved"
    | "walked";
  file_id?: string;
};

export async function reconcilePathCentral(
  client: CentralClient,
  a: { userId: string; nodeId: string; absPath: string },
): Promise<ReconcileCentralResult> {
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);
  if (!mirrorRoot) return { action: "noop" };

  const isIgnored = await loadMirrorIgnore(mirrorRoot);
  if (isIgnored(a.absPath)) return { action: "ignored" };

  const relPath = relPathFor(mirrorRoot, a.absPath);
  if (!relPath) return { action: "ignored" };

  // A central hiccup here must NOT degrade to a silent noop: the watcher
  // event is one-shot, so swallowing it leaves the path new_local until the
  // next backfill sweep (GH #80). Propagate -- the watcher wiring logs the
  // failure and re-schedules the path.
  const ctx = await loadNodeContext(client, a.userId, a.nodeId);

  // Match the disk path to a tracked record via its derived local path.
  const target = a.absPath.normalize("NFC");
  let rec: SyncInfoFile | null = null;
  for (const f of ctx.si.files) {
    if (!f.remote_path) continue;
    try {
      const lp = deriveLocalPath({
        mirrorRoot,
        nodeRoot: ctx.nodeRoot,
        remotePath: f.remote_path,
      }).normalize("NFC");
      if (lp === target) {
        rec = f;
        break;
      }
    } catch {
      /* unmappable record */
    }
  }

  const st = await fsStat(a.absPath).then(
    (s) => ({ exists: true, isFile: s.isFile() }),
    () => ({ exists: false, isFile: false }),
  );

  if (!rec) {
    if (!st.exists) return { action: "noop" };
    // A directory event (created, or moved here) -- fs.watch fires one
    // event for the directory itself, never one per unchanged child, so a
    // directory mv is otherwise invisible at the per-file level this
    // reconcile operates on (#253). Walk it and reconcile each file inside
    // at its own current path, same as the local engine's reconcileDirectory.
    if (!st.isFile) return reconcileDirectoryCentral(client, a, mirrorRoot, isIgnored);
    // On-disk mv pairing, central flavour (same contract as the local
    // tryApplyDiskMove; candidates limited to this node's records --
    // a cross-mirror mv falls back to plain registration).
    const moved = await tryApplyDiskMoveCentral(client, ctx, a);
    if (moved) return moved;
    const r = await registerLocalFileCentral(client, {
      userId: a.userId,
      nodeId: a.nodeId,
      localPath: a.absPath,
    });
    return { action: "registered", file_id: r.file_id };
  }

  if (st.exists && st.isFile) {
    await localHashFor(a.absPath, rec.id, rec.current_remote_hash);
    return { action: "rehashed", file_id: rec.id };
  }

  const existing = await getFileState(rec.id);
  // Never pushed + deleted on disk: the record was metadata-only, remove it
  // from Portuni entirely (one user action, one outcome) -- same rule as the
  // local reconcile. The central DELETE is record-only for never-pushed.
  const neverPushed =
    rec.current_remote_hash === null && (existing?.last_synced_hash ?? null) === null;
  if (neverPushed) {
    // #280 finding 11: a bare `.catch(() => null)` swallowed both a thrown
    // failure AND a fulfilled `{status:"repair_needed"}` -- central keeping
    // the record deliberately because it could not confirm the delete --
    // and proceeded to erase file_state and report "unregistered" either
    // way. That contradicts the "one-shot watcher event must not silently
    // degrade" rule the comment above `loadNodeContext` already states, and
    // the sibling move-pairing branch (tryApplyDiskMoveCentral) already gets
    // this right: only actually-confirmed success clears local state; any
    // other outcome leaves file_state alone and reports a non-destructive
    // action so the next watcher event or backfill sweep tries again instead
    // of the record turning into a remote-missing zombie with no local
    // identity to recover it.
    const del = await client.deleteFileRecord(a.nodeId, rec.id).catch(() => null);
    if (!del || (del as { status?: unknown }).status !== "ok") {
      return { action: "noop", file_id: rec.id };
    }
    await deleteFileState(rec.id).catch(() => undefined);
    return { action: "unregistered", file_id: rec.id };
  }
  await upsertFileState({
    file_id: rec.id,
    last_synced_hash: existing?.last_synced_hash ?? null,
    last_synced_at: existing?.last_synced_at ?? null,
    cached_local_hash: null,
    cached_mtime: null,
    cached_size: null,
    // Keep the inode identity: an mv fires delete + create in arbitrary
    // order, and the create-side move pairing needs it to survive.
    cached_ino: existing?.cached_ino ?? null,
    cached_dev: existing?.cached_dev ?? null,
  });
  return { action: "deleted", file_id: rec.id };
}

// Recursively reconcile every file under a directory that was just created
// or moved here (#253), central flavour of reconcile.ts's reconcileDirectory.
// Best-effort: an unreadable subdirectory (raced delete, permissions) is
// skipped rather than aborting the whole walk.
async function reconcileDirectoryCentral(
  client: CentralClient,
  a: { userId: string; nodeId: string; absPath: string },
  mirrorRoot: string,
  isIgnored: (p: string) => boolean,
): Promise<ReconcileCentralResult> {
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = [];
  try {
    entries = await readdir(a.absPath, { withFileTypes: true });
  } catch {
    return { action: "noop" };
  }
  for (const ent of entries) {
    const p = join(a.absPath, ent.name);
    if (isIgnored(p)) continue;
    if (ent.isDirectory()) {
      await reconcileDirectoryCentral(client, { ...a, absPath: p }, mirrorRoot, isIgnored);
    } else if (ent.isFile()) {
      await reconcilePathCentral(client, { ...a, absPath: p });
    }
  }
  return { action: "walked" };
}

// Pair a to-be-registered path with a tracked record whose cached local copy
// has the same inode identity -- an on-disk mv (same contract as the local
// engine's tryApplyDiskMove: record still exists, old path gone, content
// hash equal to the last known local hash). Applied via the central move
// endpoint for pushed files (real adapter rename on the server, Drive file
// ID preserved) or unregister+fresh-register for never-pushed ones.
async function tryApplyDiskMoveCentral(
  client: CentralClient,
  ctx: NodeContext,
  a: { userId: string; nodeId: string; absPath: string },
): Promise<ReconcileCentralResult | null> {
  if (!ctx.mirrorRoot) return null;
  let st: { ino: number; dev: number };
  try {
    st = await fsStat(a.absPath);
  } catch {
    return null;
  }
  const candidates = await findFileStateByInode(st.ino, st.dev);
  for (const c of candidates) {
    const rec = ctx.si.files.find((f) => f.id === c.file_id);
    if (!rec?.remote_path) continue;
    const refHash = c.cached_local_hash ?? c.last_synced_hash;
    if (!refHash) continue;
    let oldLocal: string;
    try {
      oldLocal = deriveLocalPath({
        mirrorRoot: ctx.mirrorRoot,
        nodeRoot: ctx.nodeRoot,
        remotePath: rec.remote_path,
      });
    } catch {
      continue;
    }
    if (oldLocal.normalize("NFC") === a.absPath.normalize("NFC")) continue;
    const oldStillThere = await fsStat(oldLocal).then(
      () => true,
      () => false,
    );
    if (oldStillThere) continue; // both paths exist: a copy, not a move
    const content = await readFile(a.absPath).catch(() => null);
    if (content === null) continue;
    const diskHash = refHash.length === 32 ? md5Buffer(content) : sha256Buffer(content);
    if (diskHash !== refHash) continue;

    const sub = subpathFromMirror(ctx.mirrorRoot, a.absPath);
    if (!sub) continue;
    if (rec.current_remote_hash === null) {
      // Record-only delete on central. A repair_needed answer (central
      // could not confirm the remote side, e.g. Drive unreachable) means it
      // deliberately KEPT the old record -- re-registering the new path
      // then would be exactly the duplicate pair #253 is about. Leave both
      // sides alone; the next watcher event or backfill sweep pairs it
      // again once the delete can complete. An already-gone record (404)
      // counts as deleted.
      const del = await client
        .deleteFileRecord(a.nodeId, c.file_id)
        .catch((e: unknown) =>
          e instanceof CentralHttpError && e.code === "NOT_FOUND" ? { status: "ok" } : null,
        );
      if (!del || (del as { status?: unknown }).status !== "ok") return { action: "noop" };
      await deleteFileState(c.file_id).catch(() => undefined);
      const r = await registerLocalFileCentral(client, {
        userId: a.userId,
        nodeId: a.nodeId,
        localPath: a.absPath,
      });
      return { action: "moved", file_id: r.file_id };
    }
    const r = await client.moveFileRecord(a.nodeId, c.file_id, {
      new_section: sub.section,
      new_subpath: sub.subpath?.normalize("NFC") ?? null,
      new_filename: sub.filename.normalize("NFC"),
      confirmed: true,
    });
    if (r.status === "ok") {
      client.invalidateSyncInfo(a.nodeId);
      await localHashFor(a.absPath, c.file_id, null);
      return { action: "moved", file_id: c.file_id };
    }
    // repair_needed on central: do not register a duplicate on top of it.
    return { action: "noop", file_id: c.file_id };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Sync run (push + pull + adopt) -- the POST /nodes/:id/sync equivalent
// ---------------------------------------------------------------------------

// Resolve every tracked record whose remote state is UNKNOWN -- central has no
// hash for it and this device has never observed one either. Without this
// step such a record is stuck for good: it classifies as `remote_missing`
// (which the run skips) or as a `push` that aborts on the object the
// classifier insisted was not there, and nothing in either path ever asks
// the question that would settle it.
//
// The question is settled by fetching the bytes: central exposes no
// hash-only stat for the sync agent, so a hash-only `downloadFile` is the cheapest truthful
// probe available. That is a real download, so the pass is bounded per run
// (UNKNOWN_RESOLVE_LIMIT) and naturally self-extinguishing -- a resolved
// record never comes back, and a healthy node has none at all. A cheap
// stat endpoint on central would make the download unnecessary; that needs a
// central deployment, this does not.
//
// A 404 is a real answer (the object is genuinely gone) and needs no cache
// entry: the record classifies as remote_missing, which is then CORRECT and
// the next remote sweep tombstones it. Anything else is reported to the
// caller rather than swallowed.
const UNKNOWN_RESOLVE_LIMIT = Math.max(
  1,
  Number(process.env.PORTUNI_UNKNOWN_RESOLVE_LIMIT ?? 25),
);

export async function resolveUnknownRemotes(
  client: CentralClient,
  ctx: NodeContext,
): Promise<Array<{ file_id: string; remote_path: string; error: string }>> {
  if (!ctx.mirrorRoot) return [];
  const unknown: SyncInfoFile[] = [];
  for (const rec of ctx.si.files) {
    if (rec.is_native_format || !rec.remote_path) continue;
    if (rec.current_remote_hash !== null) continue;
    if ((await getRemoteStat(rec.id))?.remote_hash) continue;
    unknown.push(rec);
    if (unknown.length >= UNKNOWN_RESOLVE_LIMIT) break;
  }
  if (unknown.length === 0) return [];

  const failures: Array<{ file_id: string; remote_path: string; error: string }> = [];
  await mapWithConcurrency(unknown, 4, async (rec) => {
    const localPath = deriveLocalPath({
      mirrorRoot: ctx.mirrorRoot as string,
      nodeRoot: ctx.nodeRoot,
      remotePath: rec.remote_path as string,
    });
    const relPath = relPathFor(ctx.mirrorRoot as string, localPath);
    if (!relPath) return;
    try {
      const cur = await client.downloadFile(ctx.si.node.id, relPath, null);
      await rememberRemoteHash(rec.id, cur.canonicalHash);
    } catch (e) {
      if (e instanceof CentralHttpError && e.status === 404) return; // genuinely absent
      failures.push({
        file_id: rec.id,
        remote_path: rec.remote_path as string,
        error: `could not verify remote state: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  });
  return failures;
}

export async function syncRunCentral(
  client: CentralClient,
  a: { userId: string; nodeId: string },
): Promise<SyncRunResponse> {
  // The remote credentials live on the central server, so the sweep runs
  // there (POST /nodes/:id/sync/remote-sweep) before anything else: records
  // whose remote object is confirmed gone are dropped, and files that
  // appeared on the remote out of band are adopted. loadNodeContext then
  // fetches sync-info fresh (the client invalidates its cache after the
  // sweep call), so the scan below sees the sweep's tombstones and new
  // records rather than a stale snapshot.
  //
  // The sweep is an ADDITION to a run that worked without it, so a central
  // server that refuses or does not know the route must not take the whole
  // run down: a 403 (write-scope teammate against an over-gated route) or a
  // 404 (desktop updated before the VPS) degrades to an empty sweep and is
  // reported through sweep_errors, leaving push/pull/adopt to run exactly as
  // they did before this branch. Only CentralHttpError is absorbed — a
  // TypeError or the like is our own bug and must still surface.
  const EMPTY_SWEEP: RemoteSweepResult = {
    adopted: [],
    deleted_on_remote: [],
    errors: [],
    repaired: [],
    pending_repairs: [],
  };
  let sweep: RemoteSweepResult;
  try {
    sweep = await client.remoteSweep(a.nodeId);
  } catch (e) {
    if (!(e instanceof CentralHttpError)) throw e;
    sweep = {
      ...EMPTY_SWEEP,
      errors: [
        {
          remote_path: "",
          error: `remote sweep unavailable (HTTP ${e.status}): ${e.message} -- sync ran without it`,
        },
      ],
    };
  }
  // One sync-info for the whole run: the scan reuses this context, pulls
  // reuse it too, and pushes/adopts run through a bounded worker pool
  // instead of a strictly sequential per-file chain.
  const ctx = await loadNodeContext(client, a.userId, a.nodeId);
  // Download temp files a killed pull left anywhere in the mirror.
  if (ctx.mirrorRoot) await sweepMirrorDownloadTempsOnce(ctx.mirrorRoot);
  // Reconcile before reading. This is the step that used to hide behind
  // `fast: false`: a scan is a READ of what we know, and re-deriving what we
  // do not know is a separate job with its own cost and its own failure
  // modes. Resolving the unknowns here is also the only thing that ever
  // unsticks a record central has no hash for -- classification alone can
  // never turn "unknown" into knowledge, it can only keep guessing.
  const unresolved = await resolveUnknownRemotes(client, ctx);
  const scan = await statusScanForContext(ctx, { includeDiscovery: true });
  const result: SyncRunResponse = {
    pushed: [],
    pulled: [],
    adopted: [],
    adopted_remote: sweep.adopted.map((f) => ({ file_id: f.file_id, filename: f.filename })),
    conflicts: [],
    deleted_local: [],
    deleted_remote: [],
    deleted_on_remote: sweep.deleted_on_remote.map((f) => ({ file_id: f.file_id, filename: f.filename })),
    sweep_errors: [...sweep.errors],
    // A central server older than this change (Task 6) answers without
    // these fields -- client.ts casts the JSON body to RemoteSweepResult
    // unchecked, so an old deployment hands back `undefined` here rather
    // than an empty array. Default defensively instead of throwing.
    repaired: (sweep.repaired ?? []).map((f) => ({ file_id: f.file_id, filename: f.filename })),
    pending_repairs: [...(sweep.pending_repairs ?? [])],
    errors: [],
    skipped: [],
  };
  const mirrorRoot = ctx.mirrorRoot;

  // Tombstoned copies are cleaned up, never adopted (statusScanForContext
  // already kept them OUT of new_local, so the adopt block below cannot
  // resurrect them).
  const cleanup = await cleanupDeletedRemote(scan.deleted_remote);
  for (const c of cleanup.cleaned) {
    result.deleted_remote.push({ file_id: c.file_id, filename: c.filename });
  }
  // A stale local copy the cleanup could not remove reads as untracked on
  // the next scan, i.e. local work again -- a push, never a pull (#420).
  result.errors.push(...cleanup.errors.map((e) => ({ ...e, sync_class: "push" as const })));

  await mapWithConcurrency(scan.push_candidates, SYNC_RUN_CONCURRENCY, async (e) => {
    if (!e.local_path || !mirrorRoot) {
      result.errors.push({
        file_id: e.file_id,
        filename: e.filename,
        error: "no local path -- node has no mirror on this device",
        sync_class: "push",
      });
      return;
    }
    try {
      await pushEntryCentral(client, { userId: a.userId, nodeId: a.nodeId, mirrorRoot, entry: e });
      result.pushed.push({ file_id: e.file_id, filename: e.filename });
    } catch (err) {
      // A push the remote refused because it holds different content is a
      // decision, not a failure: report it where the resolve actions are.
      if (err instanceof RemoteConflictError) {
        result.conflicts.push({ file_id: e.file_id, filename: e.filename });
        return;
      }
      result.errors.push({ file_id: e.file_id, filename: e.filename, error: String(err), sync_class: "push" });
    }
  });

  await mapWithConcurrency(scan.pull_candidates, SYNC_RUN_CONCURRENCY, async (e) => {
    try {
      await pullFileCentral(client, { userId: a.userId, nodeId: a.nodeId, entry: e, ctx });
      result.pulled.push({ file_id: e.file_id, filename: e.filename });
    } catch (err) {
      result.errors.push({ file_id: e.file_id, filename: e.filename, error: String(err), sync_class: "pull" });
    }
  });

  for (const e of scan.deleted_local) {
    result.deleted_local.push({ file_id: e.file_id, filename: e.filename });
  }
  for (const e of scan.conflicts) {
    result.conflicts.push({ file_id: e.file_id, filename: e.filename });
  }
  for (const e of [...scan.clean, ...scan.remote_missing, ...scan.remote_error, ...scan.native]) {
    result.skipped.push({ file_id: e.file_id, filename: e.filename, sync_class: e.class });
  }
  // A record we could not verify is reported, not silently skipped: before
  // this it read as remote_missing and the run said nothing at all about it.
  for (const u of unresolved) {
    result.sweep_errors.push({ remote_path: u.remote_path, error: u.error });
  }

  // Adopt untracked: one BATCH registration for all new files (one request +
  // one db.batch server-side), then push the bytes through the worker pool
  // with create-only semantics.
  if (scan.new_local.length > 0 && mirrorRoot) {
    let registered: Awaited<ReturnType<typeof client.registerFiles>> = [];
    const relPaths: string[] = [];
    const byRelPath = new Map<string, (typeof scan.new_local)[number]>();
    for (const u of scan.new_local) {
      const rel = relPathFor(mirrorRoot, u.local_path);
      if (!rel) {
        result.errors.push({
          file_id: "",
          filename: u.filename,
          error: "outside mirror sections",
          sync_class: "push",
        });
        continue;
      }
      // Over the size limit (#662, marked by the scan): the run does not
      // register it either. A push would be refused anyway, so the run only
      // reports it; the watcher may still have registered it on its own,
      // as it does every new file.
      if (u.error) {
        result.errors.push({
          file_id: "",
          filename: u.filename,
          error: new FileTooLargeError(u.error.params.size, u.error.params.limit, u.filename).message,
          sync_class: "push",
        });
        continue;
      }
      relPaths.push(rel);
      byRelPath.set(rel, u);
    }
    try {
      registered = await client.registerFiles(a.nodeId, relPaths);
    } catch (err) {
      for (const rel of relPaths) {
        const u = byRelPath.get(rel);
        result.errors.push({
          file_id: "",
          filename: u?.filename ?? rel,
          error: String(err),
          sync_class: "push",
        });
      }
      registered = [];
    }
    // registerFiles preserves input order, so pair by index.
    const pairs = registered.map((reg, i) => ({ reg, rel: relPaths[i] }));
    await mapWithConcurrency(pairs, SYNC_RUN_CONCURRENCY, async ({ reg, rel }) => {
      const u = byRelPath.get(rel);
      if (!u) return;
      try {
        // Cache the local hash under the new record before pushing.
        await localHashFor(u.local_path, reg.id, null);
        await pushEntryCentral(client, {
          userId: a.userId,
          nodeId: a.nodeId,
          mirrorRoot,
          entry: {
            file_id: reg.id,
            node_id: a.nodeId,
            filename: u.filename,
            local_path: u.local_path,
            remote_name: reg.remote_name,
            remote_path: reg.remote_path,
            local_hash: null,
            remote_hash: null,
            last_synced_hash: null,
            class: "push",
          },
        });
        result.adopted.push({ file_id: reg.id, filename: u.filename });
      } catch (err) {
        result.errors.push({ file_id: reg.id, filename: u.filename, error: String(err), sync_class: "push" });
      }
    });
  } else {
    for (const u of scan.new_local) {
      result.errors.push({
        file_id: "",
        filename: u.filename,
        error: "no local path -- node has no mirror on this device",
        sync_class: "push",
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Cross-mirror pending aggregate -- GET /sync/pending equivalent
// ---------------------------------------------------------------------------

const PENDING_SCAN_CONCURRENCY = 8;

export async function computeSyncPendingCentral(
  client: CentralClient,
  userId: string,
): Promise<SyncPendingResponse> {
  const mirrors = await listUserMirrors(userId);
  if (mirrors.length === 0) return { nodes: [], total: 0, decisions: 0 };

  // ONE batch request for every mirrored node's sync-info -- the perf
  // review's top finding was this aggregate firing 2 requests per mirror
  // (120 at 60 mirrors) on every 30s footer poll. Hidden/deleted nodes are
  // omitted by the server and simply skipped here.
  let infos: NodeSyncInfo[];
  try {
    infos = await client.syncInfoBatch(mirrors.map((m) => m.node_id));
  } catch {
    return { nodes: [], total: 0, decisions: 0 }; // central unreachable -- empty overview
  }
  const infoById = new Map(infos.map((i) => [i.node.id, i]));

  const scanOne = async (m: (typeof mirrors)[number]): Promise<SyncPendingNode | null> => {
    const si = infoById.get(m.node_id);
    if (!si) return null; // node gone or not visible -- skip
    const dirExists = await fsStat(m.local_path)
      .then((s) => s.isDirectory())
      .catch(() => false);
    // A mirror whose root directory was removed from disk is not local work
    // in progress -- its files would only ever read as deleted_local, which
    // must not count towards "unsynced" (see below).
    if (!dirExists) return null;
    const scan = await statusScanCentral(client, {
      userId,
      nodeId: m.node_id,
      includeDiscovery: true,
      // Counted, never reported per file -- no need for their content hashes.
      hashUntracked: false,
      preloadedInfo: si,
    }).catch(() => null);
    if (!scan) return null;
    return pendingNodeFromScan(
      { node_id: m.node_id, node_name: si.node.name, node_type: si.node.type },
      scan,
    );
  };

  return aggregatePending(mirrors, PENDING_SCAN_CONCURRENCY, scanOne);
}

// ---------------------------------------------------------------------------
// Mirror creation -- POST /nodes/:id/mirror equivalent
// ---------------------------------------------------------------------------

export async function createMirrorForNodeCentral(
  client: CentralClient,
  userId: string,
  args: { nodeId: string; customPath?: string },
): Promise<CreateMirrorResult> {
  let si: NodeSyncInfo;
  try {
    si = await client.syncInfo(args.nodeId);
  } catch (e) {
    if (e instanceof CentralHttpError && e.status === 404) {
      throw new MirrorCreateError(`node ${args.nodeId} not found`, "NODE_NOT_FOUND");
    }
    throw e;
  }

  const existing = await getMirrorPath(userId, args.nodeId);
  if (existing && !args.customPath) {
    return {
      node_id: args.nodeId,
      local_path: existing,
      created: false,
      subdirs: ["outputs/", "wip/", "resources/"],
      remote_scaffold: { scaffolded: [], remote_name: si.remote_name },
      scope_config: { written: [], errors: [], portuni_root: null },
    };
  }

  const root = process.env.PORTUNI_WORKSPACE_ROOT?.replace(/^~/, homedir());
  if (!root) {
    throw new MirrorCreateError(
      "PORTUNI_WORKSPACE_ROOT env variable is not set",
      "WORKSPACE_ROOT_UNSET",
    );
  }

  let localPath: string;
  if (args.customPath) {
    try {
      localPath = ensureUnderRoot(root, args.customPath);
    } catch (e) {
      if (e instanceof PathTraversalError) {
        throw new MirrorCreateError(
          `custom_path must be inside PORTUNI_WORKSPACE_ROOT (${root})`,
          "PATH_TRAVERSAL",
        );
      }
      throw e;
    }
  } else if (si.node.type === "organization") {
    localPath = join(root, si.node.sync_key);
  } else {
    const typePlural = TYPE_PLURAL[si.node.type] ?? si.node.type;
    localPath = si.node.org_sync_key
      ? join(root, si.node.org_sync_key, typePlural, si.node.sync_key)
      : join(root, typePlural, si.node.sync_key);
  }

  const mirrors = await listUserMirrors(userId);
  const taken = mirrors.find((m) => m.local_path === localPath && m.node_id !== args.nodeId);
  if (taken) {
    throw new MirrorCreateError(
      `path ${localPath} is already registered as the mirror of node ${taken.node_id}`,
      "PATH_IN_USE",
    );
  }

  for (const subdir of ["outputs", "wip", "resources"]) {
    await mkdir(join(localPath, subdir), { recursive: true });
  }
  await registerMirror(userId, args.nodeId, localPath);

  // Scope config for the new mirror + regen of siblings. Data sources come
  // from the central server (the sidecar has no graph db in agent mode).
  const scopeConfig = await materializeAndRegenCentral(client, userId, localPath, args.nodeId);

  return {
    node_id: args.nodeId,
    local_path: localPath,
    created: true,
    subdirs: ["outputs/", "wip/", "resources/"],
    // v1: no remote scaffold from the agent; folders appear on first push.
    remote_scaffold: { scaffolded: [], remote_name: si.remote_name },
    scope_config: scopeConfig,
  };
}

async function materializeAndRegenCentral(
  client: CentralClient,
  userId: string,
  newMirrorPath: string,
  newNodeId: string,
): Promise<{ written: string[]; errors: { path: string; message: string }[]; portuni_root: string | null }> {
  const allMirrors = await listUserMirrors(userId);
  const paths = allMirrors.map((m) => m.local_path);
  if (!paths.includes(newMirrorPath)) paths.push(newMirrorPath);

  const portuniRoot =
    resolvePortuniRoot({
      envValue: process.env.PORTUNI_ROOT ?? null,
      knownMirrors: paths,
    }) ?? null;
  if (!portuniRoot) return { written: [], errors: [], portuni_root: null };

  const guardScriptPath = resolveGuardScriptPath();
  const aggregated: { written: string[]; errors: { path: string; message: string }[] } = {
    written: [],
    errors: [],
  };

  const dataSourcesFor = async (nodeId: string) => {
    try {
      return await client.dataSources(nodeId);
    } catch {
      return [];
    }
  };

  // Sibling regen used to run M+1 sequential dataSources round-trips on the
  // interactive mirror-create path (O(M^2) across a full onboarding). Fan
  // out with bounded concurrency; the scope-config writes themselves are
  // local disk I/O and stay in the same worker.
  const jobs: Array<{ mirror: string; nodeId: string }> = allMirrors.map((m) => ({
    mirror: m.local_path,
    nodeId: m.node_id,
  }));
  if (!allMirrors.find((m) => m.node_id === newNodeId)) {
    jobs.push({ mirror: newMirrorPath, nodeId: newNodeId });
  }
  const results = await mapWithConcurrency(jobs, 6, async (j) => {
    const others = paths.filter((p) => p !== j.mirror);
    return materializeScopeConfig({
      currentMirror: j.mirror,
      nodeId: j.nodeId,
      otherMirrors: others,
      portuniRoot,
      guardScriptPath,
      dataSources: await dataSourcesFor(j.nodeId),
    });
  });
  for (const r of results) {
    aggregated.written.push(...r.written);
    aggregated.errors.push(...r.errors);
  }

  return { ...aggregated, portuni_root: portuniRoot };
}
