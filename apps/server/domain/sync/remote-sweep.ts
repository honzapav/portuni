// Remote sweep: reconcile the node's `files` rows against what the remote
// actually holds. Runs only inside a deliberate sync run (server side, where
// the remote credentials live).
//   - a pushed record whose object is gone from the remote -> record deleted
//     + sync_delete_remote tombstone (devices clean up byte-identical copies;
//     edited copies come back as new_local and get pushed again)
//   - a remote file under wip/outputs/resources that no record tracks ->
//     adopted (devices pull it in the same run)
import { publishNodeChange } from "../../infra/change-feed.js";
import type { DbClient } from "../../infra/db.js";
import { ulid } from "ulid";
import { getAdapter } from "./adapter-cache.js";
import { resolveRemote } from "./routing.js";
import { resolveNodeInfo } from "./node-info.js";
import { buildNodeRoot } from "./remote-path.js";
import { adoptFiles } from "./engine-mutations.js";
import { sha256Buffer } from "./hash.js";
import { mapWithConcurrency } from "./concurrency.js";
import type { FileAdapter, FileRef } from "./types.js";
import { assertRemoteCapable } from "./types.js";
import { retryPendingFileOps, type RetryResult } from "./pending-ops.js";

// Bounded fan-out for the per-file remote calls a sweep still has to make:
// the confirmation stats for candidates the listing did not return, and the
// content fetches that backfill a hash for backends whose stat reports none.
// Same shape and default as statusScan's own limit -- enough to hide network
// latency, low enough not to trip a provider's rate limit.
const SWEEP_STAT_CONCURRENCY = Math.max(
  1,
  Number(process.env.PORTUNI_SWEEP_CONCURRENCY ?? 8),
);

export interface RemoteSweepArgs { userId: string; nodeId: string }
export interface RemoteSweepFile { file_id: string; filename: string; remote_path: string }
export interface RemoteSweepResult {
  adopted: RemoteSweepFile[];
  deleted_on_remote: RemoteSweepFile[];
  errors: Array<{ remote_path: string; error: string }>;
  repaired: RetryResult["repaired"];
  pending_repairs: RetryResult["pending_repairs"];
}

const SECTION_NAMES = ["wip", "outputs", "resources"] as const;
const SECTIONS = new Set<string>(SECTION_NAMES);

// Files at any depth under <nodeRoot>/<section>/ qualify for adoption; a
// path segment starting with "." is skipped.
// An organization's root spans its children's subtrees; those paths have a
// type-plural segment (projects/...) where the section would be and are
// skipped here -- the child node's own sweep handles them.
export function adoptableSection(nodeRoot: string, remotePath: string): "wip" | "outputs" | "resources" | null {
  const rel = remotePath.startsWith(`${nodeRoot}/`) ? remotePath.slice(nodeRoot.length + 1) : null;
  if (!rel) return null;
  const [section, ...rest] = rel.split("/");
  if (!SECTIONS.has(section) || rest.length === 0) return null;
  if (rest.some((seg) => seg.startsWith("."))) return null;
  return section as "wip" | "outputs" | "resources";
}

// --- The three per-file operations, extracted so the remote watcher
// (domain/sync/remote-watcher.ts) applies EXACTLY what a full sweep would
// (spec rule 4: "no second classification path"). remoteSweep below calls
// the same three functions over whole-node candidate sets; the watcher
// calls them over the one path a change touched.

// One `files` row as the steps below need it.
export interface RemoteRecordRow {
  id: string;
  filename: string;
  remote_path: string;
  current_remote_hash: string | null;
  is_native_format: number;
  // The backend's own object id, when one was ever observed (#418). NULL for
  // a backend without stable ids, and for a row registered before the
  // column existed -- every path that proves the object's identity backfills
  // it, so it fills in on its own.
  remote_file_id?: string | null;
}

// The row a change/listing entry refers to, if this node tracks it. Both
// spellings of the path are asked for: remote_path is stored exactly as the
// backend reported it at registration time, which need not be the NFC form
// a later listing/change reports (see the NFC normalization the listing map
// below does for the same reason).
export async function findRemoteRecord(
  db: DbClient,
  a: { nodeId: string; remoteName: string; remotePath: string },
): Promise<RemoteRecordRow | null> {
  const r = await db.execute({
    sql: `SELECT id, filename, remote_path, current_remote_hash, is_native_format, remote_file_id
          FROM files
          WHERE node_id = ? AND remote_name = ? AND remote_path IN (?, ?)`,
    args: [a.nodeId, a.remoteName, a.remotePath, a.remotePath.normalize("NFC")],
  });
  if (r.rows.length === 0) return null;
  return toRemoteRecordRow(r.rows[0]);
}

function toRemoteRecordRow(row: Record<string, unknown>): RemoteRecordRow {
  return {
    id: row.id as string,
    filename: row.filename as string,
    remote_path: row.remote_path as string,
    current_remote_hash: row.current_remote_hash as string | null,
    is_native_format: Number(row.is_native_format),
    remote_file_id: (row.remote_file_id as string | null) ?? null,
  };
}

// The record the backend's own object id names, wherever it currently sits.
// This is what a change feed needs that a path lookup cannot give: a
// rename/move reports the same id at a new path, and a hard delete reports
// the id and nothing else (#418). Scoped to the remote, since ids are only
// unique within one backend; `node_id` comes back because the record may
// have moved between node roots.
export async function findRecordByRemoteFileId(
  db: DbClient,
  a: { remoteName: string; remoteFileId: string },
): Promise<(RemoteRecordRow & { node_id: string }) | null> {
  const r = await db.execute({
    sql: `SELECT id, node_id, filename, remote_path, current_remote_hash, is_native_format, remote_file_id
          FROM files
          WHERE remote_name = ? AND remote_file_id = ?`,
    args: [a.remoteName, a.remoteFileId],
  });
  if (r.rows.length === 0) return null;
  const row = r.rows[0];
  return { ...toRemoteRecordRow(row), node_id: row.node_id as string };
}

// Every path that PROVES a record's remote identity writes the backend's own
// object id onto it, the same way it writes the hash (#418) -- adopt, store,
// sweep hash refresh, backfillRemoteHash. No-op when the backend has no id
// to report or the row already carries this one.
export async function persistRemoteFileId(
  db: DbClient,
  fileId: string,
  remoteFileId: string | null | undefined,
): Promise<void> {
  if (!remoteFileId) return;
  await db.execute({
    sql: `UPDATE files SET remote_file_id = ?
          WHERE id = ? AND (remote_file_id IS NULL OR remote_file_id != ?)`,
    args: [remoteFileId, fileId, remoteFileId],
  });
}

// Sweep step 1.5's own rule, as a predicate: an unknown hash is always
// worth resolving, a known one only when the backend's own listing/change
// feed proves it stale. A native-format object has no bytes and no hash by
// construction.
export function needsHashRefresh(
  record: { current_remote_hash: string | null; is_native_format: number },
  listedHash: string | null,
): boolean {
  if (Number(record.is_native_format) === 1) return false;
  if (record.current_remote_hash === null) return true;
  return listedHash !== null && listedHash !== record.current_remote_hash;
}

// Sweep step 1: a record whose remote object the caller believes is gone.
// Each candidate is confirmed with its own stat before the row is destroyed
// -- a listing can lag a fresh upload, and a change feed can report a move
// out of the watched root the same way it reports a delete.
export async function deleteRemovedRecords(
  db: DbClient,
  a: {
    userId: string;
    nodeId: string;
    remoteName: string;
    adapter: FileAdapter;
    candidates: RemoteRecordRow[];
  },
): Promise<{ deleted: RemoteSweepFile[]; errors: Array<{ remote_path: string; error: string }> }> {
  const deleted: RemoteSweepFile[] = [];
  const errors: Array<{ remote_path: string; error: string }> = [];
  const confirmations = await mapWithConcurrency(
    a.candidates,
    SWEEP_STAT_CONCURRENCY,
    async (r) => {
      try {
        return { stat: await a.adapter.stat(r.remote_path), error: null as string | null };
      } catch (e) {
        return { stat: null, error: (e as Error).message };
      }
    },
  );
  for (const [i, r] of a.candidates.entries()) {
    const { stat, error } = confirmations[i];
    if (error !== null) {
      errors.push({ remote_path: r.remote_path, error: `stat failed: ${error}` });
      continue;
    }
    if (stat !== null) continue;
    const now = new Date().toISOString();
    await db.execute({ sql: "DELETE FROM files WHERE id = ?", args: [r.id] });
    await db.execute({
      sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
            VALUES (?, ?, 'sync_delete_remote', 'file', ?, ?, ?)`,
      args: [
        ulid(),
        a.userId,
        r.id,
        JSON.stringify({
          node_id: a.nodeId,
          remote_name: a.remoteName,
          remote_path: r.remote_path,
          filename: r.filename,
          mode: "complete",
          reason: "remote_sweep",
          hash: r.current_remote_hash,
        }),
        now,
      ],
    });
    publishNodeChange(a.nodeId, "files");
    deleted.push({ file_id: r.id, filename: r.filename, remote_path: r.remote_path });
  }
  return { deleted, errors };
}

// Sweep step 1.5: current_remote_hash is the only source of remote truth
// central-mode classification reads, so a record whose hash is unknown or
// provably stale is refreshed here. `listed_hash` is whatever the backend
// reported for free (Drive: md5Checksum); null means the backend has none
// and the bytes have to be fetched and hashed.
export async function refreshRemoteHashes(
  db: DbClient,
  a: {
    adapter: FileAdapter;
    candidates: Array<{
      id: string;
      remote_path: string;
      listed_hash: string | null;
      // Whatever the listing/change entry reported as the object's own id;
      // persisted alongside the hash (#418).
      remote_file_id?: string | null;
    }>;
  },
): Promise<{ refreshed: Array<{ id: string; hash: string }>; errors: Array<{ remote_path: string; error: string }> }> {
  const refreshed: Array<{ id: string; hash: string }> = [];
  const errors: Array<{ remote_path: string; error: string }> = [];
  const results = await mapWithConcurrency(a.candidates, SWEEP_STAT_CONCURRENCY, async (c) => {
    if (c.listed_hash) return { c, hash: c.listed_hash, error: null as string | null };
    try {
      return { c, hash: sha256Buffer(await a.adapter.get(c.remote_path)), error: null };
    } catch (e) {
      return { c, hash: null, error: (e as Error).message };
    }
  });
  for (const b of results) {
    if (b.error !== null) {
      errors.push({ remote_path: b.c.remote_path, error: `hash refresh failed: ${b.error}` });
      continue;
    }
    if (b.hash === null) continue;
    await db.execute({
      sql: "UPDATE files SET current_remote_hash = ? WHERE id = ?",
      args: [b.hash, b.c.id],
    });
    await persistRemoteFileId(db, b.c.id, b.c.remote_file_id);
    refreshed.push({ id: b.c.id, hash: b.hash });
  }
  return { refreshed, errors };
}

// Sweep step 2: remote files under a tracked section that no record tracks.
// `refs` are the backend's own listing/change entries, so adoptFiles does
// not stat each path again.
export async function adoptRemoteFiles(
  db: DbClient,
  a: {
    userId: string;
    nodeId: string;
    nodeRoot: string;
    adapter: FileAdapter;
    refs: FileRef[];
  },
): Promise<{ adopted: RemoteSweepFile[]; errors: Array<{ remote_path: string; error: string }> }> {
  const adopted: RemoteSweepFile[] = [];
  const errors: Array<{ remote_path: string; error: string }> = [];
  const bySection = new Map<"wip" | "output", string[]>();
  // adoptFiles echoes back whatever path string it was given as
  // `remote_path`, so this doubles as a lookup from that path back to the
  // FileRef -- needed below to tell "this backend never reports hashes"
  // (fs/OpenDAL) from "this file structurally has no content hash" (a Drive
  // native Doc/Sheet/Slide).
  const refsByPath = new Map<string, FileRef>();
  for (const ref of a.refs) {
    const section = adoptableSection(a.nodeRoot, ref.path);
    if (!section) continue;
    const status = section === "outputs" ? "output" : "wip";
    if (!bySection.has(status)) bySection.set(status, []);
    bySection.get(status)!.push(ref.path);
    refsByPath.set(ref.path, ref);
  }
  for (const [status, paths] of bySection) {
    const res = await adoptFiles(db, {
      userId: a.userId,
      nodeId: a.nodeId,
      paths,
      status,
      refs: refsByPath,
    });
    const needsBackfill: typeof res.adopted = [];
    for (const f of res.adopted) {
      adopted.push({ file_id: f.file_id, filename: f.filename, remote_path: f.remote_path });
      // adoptFiles records whatever hash the backend's stat() reports, which
      // for backends without a content-addressable stat (e.g. the fs/OpenDAL
      // adapter) is null. Backfill it here by hashing the content directly,
      // so an adopted record carries the same kind of hash storeFile does --
      // otherwise every later statusScan comparison against it is starved.
      // Native-format remote objects (Drive Docs/Sheets/Slides) are the
      // structural exception: they have no bytes `get()` can fetch with
      // alt=media, `hash: null` is by design, and there is nothing to
      // backfill.
      const isNative = refsByPath.get(f.remote_path)?.is_native_format === true;
      await persistRemoteFileId(db, f.file_id, refsByPath.get(f.remote_path)?.remote_file_id);
      if (!f.hash && !isNative) needsBackfill.push(f);
    }
    // Downloading these one after another made a bulk adoption as slow as the
    // slowest sequence of fetches; they are independent.
    const backfilled = await mapWithConcurrency(
      needsBackfill,
      SWEEP_STAT_CONCURRENCY,
      async (f) => {
        try {
          return { f, hash: sha256Buffer(await a.adapter.get(f.remote_path)), error: null as string | null };
        } catch (e) {
          return { f, hash: null, error: (e as Error).message };
        }
      },
    );
    for (const b of backfilled) {
      if (b.error !== null) {
        errors.push({ remote_path: b.f.remote_path, error: `hash backfill failed: ${b.error}` });
        continue;
      }
      await db.execute({
        sql: "UPDATE files SET current_remote_hash = ? WHERE id = ?",
        args: [b.hash, b.f.file_id],
      });
    }
    for (const s of res.skipped) {
      if (s.reason !== "already tracked") errors.push({ remote_path: s.remote_path, error: s.reason });
    }
  }
  return { adopted, errors };
}

export async function remoteSweep(db: DbClient, a: RemoteSweepArgs): Promise<RemoteSweepResult> {
  // Nothing to sweep on a local workspace, and a leftover pending op there
  // must not be retried against a backend it can no longer reach.
  assertRemoteCapable();
  const out: RemoteSweepResult = {
    adopted: [],
    deleted_on_remote: [],
    errors: [],
    repaired: [],
    pending_repairs: [],
  };
  // Retry any leftover pending file ops (Task 6) before reconciling the
  // remote listing -- a still-half-moved/deleted file should be fixed up
  // first, otherwise the sweep below could misclassify it.
  const retry = await retryPendingFileOps(db, a);
  out.repaired.push(...retry.repaired);
  out.pending_repairs.push(...retry.pending_repairs);
  const info = await resolveNodeInfo(db, a.nodeId);
  const remoteName = await resolveRemote(db, info.nodeType, info.orgSyncKey);
  if (!remoteName) return out;
  const adapter = await getAdapter(db, remoteName);
  const nodeRoot = buildNodeRoot(info);

  // List the three tracked sections, not the node root. Every synced record
  // lives under <root>/<section>/ and only those paths are ever adopted, so
  // the root itself adds nothing -- and for an organization the root spans
  // every child project/process/area beneath it, which turns one sync into a
  // crawl of the whole org tree.
  // The three sections are independent subtrees; on Drive each list is a
  // paged HTTPS walk, so waiting for one before starting the next tripled the
  // wall clock for nothing. Failure handling is unchanged: the first failing
  // section in SECTION_NAMES order is reported and the sweep gives up, because a
  // partial listing cannot be told apart from "these files are gone".
  const sectionResults = await Promise.allSettled(
    SECTION_NAMES.map((section) => adapter.list(`${nodeRoot}/${section}`)),
  );
  const listing: FileRef[] = [];
  for (const [i, r] of sectionResults.entries()) {
    if (r.status === "rejected") {
      out.errors.push({
        remote_path: `${nodeRoot}/${SECTION_NAMES[i]}`,
        error: `list failed: ${(r.reason as Error).message}`,
      });
      return out;
    }
    listing.push(...r.value);
  }
  const present = new Map<string, FileRef>();
  for (const f of listing) present.set(f.path.normalize("NFC"), f);

  // 1. Deleted on the remote. Only rows that once had a remote object
  // (pushed or native) -- a never-pushed registration has nothing to lose.
  const rows = await db.execute({
    sql: `SELECT id, filename, remote_path, current_remote_hash, is_native_format, remote_file_id
          FROM files WHERE node_id = ? AND remote_name = ? AND remote_path IS NOT NULL`,
    args: [a.nodeId, remoteName],
  });
  const records: RemoteRecordRow[] = rows.rows.map(toRemoteRecordRow);
  const missingCandidates = records.filter((r) => {
    const hadObject = r.current_remote_hash !== null || r.is_native_format === 1;
    return hadObject && !present.has(r.remote_path.normalize("NFC"));
  });

  // Some backends (the fs/OpenDAL adapter included) swallow an unreachable
  // root into an empty listing and a null stat instead of throwing -- so an
  // empty `present` map is not by itself proof that files are gone. Before
  // trusting any missing candidate, confirm the node root itself is still
  // visible on the remote. If it isn't, we cannot tell "deleted" from
  // "can't see the remote right now" -- report an error and touch nothing.
  if (missingCandidates.length > 0) {
    let rootSeen: boolean;
    try {
      rootSeen = (await adapter.stat(nodeRoot)) !== null;
    } catch {
      rootSeen = false;
    }
    if (!rootSeen) {
      out.errors.push({ remote_path: nodeRoot, error: "node root not reachable on remote" });
      return out;
    }
  }

  const removed = await deleteRemovedRecords(db, {
    userId: a.userId,
    nodeId: a.nodeId,
    remoteName,
    adapter,
    candidates: missingCandidates,
  });
  out.deleted_on_remote.push(...removed.deleted);
  out.errors.push(...removed.errors);

  // 1.5. Hash refresh for tracked, present records whose cached hash is
  // unknown (#273) OR stale (#276). current_remote_hash is the ONLY source
  // of remote truth central-mode classification reads (classifyRecord:
  // remoteExists = remoteHash !== null, and equality against it is the
  // only push/pull/conflict signal). A record stuck with a NULL hash reads
  // as remote_missing forever even though this sweep's own listing just
  // proved the object exists right here (#273) -- the same rows the
  // hadObject filter above deliberately excludes from delete-detection (a
  // NULL hash cannot tell "never had an object" apart from "had one, lost
  // track of its hash"). A record whose hash WAS once correct but the
  // object was since edited out of band (a teammate's direct Drive edit)
  // reads as permanently clean instead, so the edit is never pulled by any
  // device (#276).
  //
  // For a backend that reports a content hash on listing (Drive:
  // md5Checksum) both cases are corrected for free -- the sweep already
  // paid for the listing call, no extra remote round trip needed. For a
  // backend that reports none (the fs/OpenDAL test adapter) a NULL hash
  // still falls back to downloading and hashing the content, same as the
  // adopt path's own backfill; an already-non-null hash on such a backend
  // is left alone -- with no free staleness signal, refreshing it would
  // mean downloading and hashing every tracked file's full content on
  // every sync run.
  const hashCandidates: Array<{
    id: string;
    remote_path: string;
    listed_hash: string | null;
    remote_file_id?: string | null;
  }> = [];
  for (const r of records) {
    const ref = present.get(r.remote_path.normalize("NFC"));
    if (!ref) continue;
    // The listing proves this object's id even when its hash needs nothing
    // done, so backfill the id on its own (#418) -- otherwise a record that
    // was registered before the column existed and never changes again
    // would never gain one.
    await persistRemoteFileId(db, r.id, ref.remote_file_id);
    if (!needsHashRefresh(r, ref.hash)) continue;
    hashCandidates.push({
      id: r.id,
      remote_path: r.remote_path,
      listed_hash: ref.hash,
      remote_file_id: ref.remote_file_id,
    });
  }
  // A hash the sweep could not resolve is not an error worth surfacing: the
  // record keeps its previous value and the next run tries again (this is
  // the historical behaviour of step 1.5, unlike the adopt path's backfill).
  await refreshRemoteHashes(db, { adapter, candidates: hashCandidates });

  // 2. New on the remote. Known = any record anywhere under this root (an
  // org mirror lists its children's files too).
  const likePrefix = nodeRoot.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const known = await db.execute({
    sql: "SELECT remote_path FROM files WHERE remote_name = ? AND remote_path LIKE ? ESCAPE '\\'",
    args: [remoteName, `${likePrefix}/%`],
  });
  const knownSet = new Set(known.rows.map((r) => (r.remote_path as string).normalize("NFC")));
  const newRefs: FileRef[] = [];
  for (const [path, ref] of present) {
    if (knownSet.has(path)) continue;
    newRefs.push(ref);
  }
  const adoptResult = await adoptRemoteFiles(db, {
    userId: a.userId,
    nodeId: a.nodeId,
    nodeRoot,
    adapter,
    refs: newRefs,
  });
  out.adopted.push(...adoptResult.adopted);
  out.errors.push(...adoptResult.errors);
  return out;
}
