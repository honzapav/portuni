// Mirror-less, Drive-direct file content + lifecycle for central mode.
//
// The local readFileContent/writeFileContent (file-content.ts) and the
// engine-mutations lifecycle (createFile/renameFile/deleteFile) resolve a
// mirror folder on disk. A central-mode teammate -- and the VPS that brokers
// for them -- has no mirror, so this module talks to the routed remote
// adapter directly: resolve node -> remote + remote path -> adapter
// get/put/rename/delete.
//
// Optimistic concurrency is kept identical to the local path: `version` is the
// sha256 of the bytes, and a stale `baseVersion` raises FileContentError
// CONFLICT with `currentVersion`. The conflict check compares against the
// CURRENT REMOTE bytes (there is no per-device sync.db here). After a write
// the Turso file record's canonical hash is refreshed so the graph plane stays
// consistent with the bytes on the remote.
//
// Lifecycle (B3) mirrors the local contracts adapter-direct: create registers
// + uploads, rename swaps the basename on the remote + DB, delete is
// confirm-first and removes the remote object then the DB row (repair_needed
// on a remote-delete failure, never a silent desync).
//
// Native formats (gdoc/gsheet/gslide) are not plain-text round-trippable:
// PUT is rejected with NOT_EDITABLE and reads are short-circuited the same way.

import { publishNodeChange } from "../../infra/change-feed.js";
import type { DbClient } from "../../infra/db.js";
import { ulid } from "ulid";
import { createHash } from "node:crypto";
import { assertFileSize, maxFileBytes } from "./file-size-limit.js";
import { getAdapter } from "./adapter-cache.js";
import { resolveRemote } from "./routing.js";
import { resolveNodeInfo } from "./node-info.js";
import { md5Buffer, sha256Buffer } from "./hash.js";
import { mimeFor } from "./engine.js";
import {
  assertSafeRelativePath,
  buildRemotePath,
  RemotePathError,
  type Section,
} from "./remote-path.js";
import {
  editableTextContent,
  FileContentError,
  fileNotFoundError,
  isEditableMime,
  notEditableTextError,
} from "./file-content.js";
import type { FileAdapter, FileRef } from "./types.js";
import { enqueuePendingOp, completePendingOp, failPendingOp } from "./pending-ops.js";
import { withPathLock } from "./path-lock.js";
import { relocateRemoteObject, writeRelocatedRecord } from "./file-relocation.js";
import { persistRemoteFileId } from "./remote-sweep.js";

const SECTIONS = ["wip", "outputs", "resources"] as const;

export interface ParsedRelPath {
  section: Section;
  subpath: string | null;
  filename: string;
}

// buildRemotePath with RemotePathError mapped to the FileContentError the
// HTTP layer knows how to render. Exported for sync-remote-api.ts.
export function buildRemotePathOrThrow(
  info: { orgSyncKey: string | null; nodeType: string; nodeSyncKey: string },
  section: Section,
  subpath: string | null,
  filename: string,
): string {
  try {
    return buildRemotePath({ ...info, section, subpath, filename });
  } catch (e) {
    if (e instanceof RemotePathError) {
      throw new FileContentError(`invalid path: ${section}/${filename}`, "INVALID_PATH", undefined, {
        path: `${section}/${filename}`,
      });
    }
    throw e;
  }
}

// A mirror-relative path is "<section>/<...subpath>/<filename>". Validate it
// the same way the remote-path builder does, then split it into the pieces
// buildRemotePath needs. Exported for sync-remote-api.ts (agent-facing
// registration shares the exact same path contract).
export function parseRelPath(relPath: string): ParsedRelPath {
  try {
    assertSafeRelativePath(relPath, "file-content-remote.relPath");
  } catch (e) {
    if (e instanceof RemotePathError) {
      throw new FileContentError(`invalid path: ${relPath}`, "INVALID_PATH", undefined, { path: relPath });
    }
    throw e;
  }
  const segments = relPath.split("/");
  const section = segments[0] as Section;
  if (!SECTIONS.includes(section)) {
    throw new FileContentError(`invalid section in path: ${relPath}`, "INVALID_PATH", undefined, { path: relPath });
  }
  if (segments.length < 2) {
    throw new FileContentError(`path has no filename: ${relPath}`, "INVALID_PATH", undefined, { path: relPath });
  }
  const filename = segments[segments.length - 1];
  const middle = segments.slice(1, -1);
  return { section, subpath: middle.length === 0 ? null : middle.join("/"), filename };
}

interface RemoteTarget {
  remoteName: string;
  remotePath: string;
  filename: string;
}

async function resolveRemoteTarget(
  db: DbClient,
  nodeId: string,
  relPath: string,
): Promise<RemoteTarget> {
  const info = await resolveNodeInfo(db, nodeId);
  const remoteName = await resolveRemote(db, info.nodeType, info.orgSyncKey);
  if (!remoteName) {
    throw new FileContentError(
      `no remote routed for node ${nodeId} (type=${info.nodeType}, org=${info.orgSyncKey ?? "null"})`,
      "NO_REMOTE",
    );
  }
  const { section, subpath, filename } = parseRelPath(relPath);
  let remotePath: string;
  try {
    remotePath = buildRemotePath({ ...info, section, subpath, filename });
  } catch (e) {
    if (e instanceof RemotePathError) {
      throw new FileContentError(`invalid path: ${relPath}`, "INVALID_PATH", undefined, { path: relPath });
    }
    throw e;
  }
  return { remoteName, remotePath, filename };
}

// Look up the tracked file record (graph plane) for a remote object, if any.
// Read works without a record (any remote object can be fetched), but the
// record carries the native-format flag and is what a write refreshes.
async function getFileRecord(
  db: DbClient,
  nodeId: string,
  remotePath: string,
): Promise<{ id: string; isNative: boolean; currentRemoteHash: string | null } | null> {
  // remote_name is not part of the lookup (#201): remote_path alone already
  // identifies "the same file" regardless of routing, so this also finds a
  // row registered locally (remote_name NULL) before this remote existed --
  // callers backfill remote_name onto it instead of missing it and risking
  // a second, colliding row.
  const r = await db.execute({
    sql: `SELECT id, is_native_format, current_remote_hash FROM files
          WHERE node_id = ? AND remote_path = ?`,
    args: [nodeId, remotePath],
  });
  if (r.rows.length === 0) return null;
  return {
    id: r.rows[0].id as string,
    isNative: Number(r.rows[0].is_native_format) === 1,
    currentRemoteHash: (r.rows[0].current_remote_hash as string | null) ?? null,
  };
}

// #273: files.current_remote_hash is the ONLY source of remote truth
// central-mode classification reads (engine-central.ts's classifyRecord:
// remoteExists = remoteHash !== null) -- a record whose hash is NULL reads
// as remote_missing forever, even when the object plainly exists, unless
// something writes the hash back. A successful `put` already does this
// (below); this helper covers the read/stat-only paths that PROVE the
// remote object's identity without ever reaching a `put` -- the ifAbsent
// EXISTS short-circuit, the baseCanonicalHash CONFLICT check, and a plain
// byte read -- all of which used to compute the current hash and then
// discard it. No-op when there is no record to update, the hash is
// unknown, or it already matches (avoids a write on every read).
async function backfillRemoteHash(
  db: DbClient,
  record: { id: string; currentRemoteHash: string | null } | null,
  observedHash: string | null,
  observedFileId?: string | null,
): Promise<void> {
  if (!record) return;
  // The same observation that proves the hash proves WHICH backend object
  // this is (#418); persist it even when the hash needs no write.
  await persistRemoteFileId(db, record.id, observedFileId);
  if (observedHash === null || record.currentRemoteHash === observedHash) return;
  await db.execute({
    sql: "UPDATE files SET current_remote_hash = ? WHERE id = ?",
    args: [observedHash, record.id],
  });
}

function nativeTextError(relPath: string): FileContentError {
  return new FileContentError(`file is a native format, not editable text: ${relPath}`, "NOT_EDITABLE", undefined, { path: relPath });
}

function nativeBytesError(relPath: string): FileContentError {
  return new FileContentError(`file is a native format, no byte round-trip: ${relPath}`, "NOT_EDITABLE", undefined, { path: relPath });
}

// The text read/write's shared front half: resolve the remote object, refuse
// a native or non-text file before touching the remote, open the adapter.
async function resolveTextTarget(db: DbClient, a: { nodeId: string; relPath: string }) {
  const { remoteName, remotePath, filename } = await resolveRemoteTarget(db, a.nodeId, a.relPath);
  const mime = mimeFor(filename);

  const record = await getFileRecord(db, a.nodeId, remotePath);
  if (record?.isNative) throw nativeTextError(a.relPath);
  if (!isEditableMime(mime)) throw notEditableTextError(a.relPath);

  const adapter = await getAdapter(db, remoteName);
  return { remoteName, remotePath, filename, mime, record, adapter };
}

// The byte read/write's shared front half: resolve the remote object, refuse
// a native file (no byte round-trip), open the adapter.
async function resolveBytesTarget(db: DbClient, a: { nodeId: string; relPath: string }) {
  const { remoteName, remotePath, filename } = await resolveRemoteTarget(db, a.nodeId, a.relPath);
  const record = await getFileRecord(db, a.nodeId, remotePath);
  if (record?.isNative) throw nativeBytesError(a.relPath);
  const adapter = await getAdapter(db, remoteName);
  return { remoteName, remotePath, filename, record, adapter };
}

// stat first: distinguishes "file absent" (NOT_FOUND) from adapter errors
// and short-circuits a native object even when no DB record exists.
async function statReadable(
  adapter: FileAdapter,
  remotePath: string,
  relPath: string,
  nativeError: (relPath: string) => FileContentError,
): Promise<FileRef> {
  const stat = await adapter.stat(remotePath);
  if (!stat) throw fileNotFoundError(relPath);
  if (stat.is_native_format) throw nativeError(relPath);
  return stat;
}

// The baseVersion conflict contract of both writes: baseVersion is the
// sha256 of the remote bytes the writer last saw. Stat-gated so a genuine
// adapter.get() failure is never silently treated as "no current bytes".
async function assertBaseVersion(
  adapter: FileAdapter,
  remotePath: string,
  a: { relPath: string; baseVersion?: string; force?: boolean },
  nativeError: (relPath: string) => FileContentError,
): Promise<void> {
  if (!a.baseVersion || a.force) return;
  const stat = await adapter.stat(remotePath);
  if (!stat) return;
  if (stat.is_native_format) throw nativeError(a.relPath);
  const current = await adapter.get(remotePath);
  const currentVersion = sha256Buffer(current);
  if (currentVersion !== a.baseVersion) {
    throw new FileContentError(
      "file changed on the remote since it was opened",
      "CONFLICT",
      currentVersion,
    );
  }
}

// Refresh the file record after a put so the graph plane matches the bytes
// now on the remote. remote_name is also (re)written here (#201):
// getFileRecord's lookup does not filter on it, so the record may be a row
// registered locally before this remote existed (remote_name NULL) -- this
// backfills it, same as storeFile's upsert.
async function recordRemotePush(
  db: DbClient,
  recordId: string,
  remoteName: string,
  canonicalHash: string,
  userId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await db.execute({
    sql: `UPDATE files
          SET remote_name = ?, current_remote_hash = ?, last_pushed_by = ?, last_pushed_at = ?, updated_at = ?
          WHERE id = ?`,
    args: [remoteName, canonicalHash, userId, now, now, recordId],
  });
}

export async function readFileContentRemote(
  db: DbClient,
  a: { userId: string; nodeId: string; relPath: string },
): Promise<{
  content: string;
  version: string;
  filename: string;
  mime_type: string | null;
  local_path: string | null;
}> {
  const { remotePath, filename, mime, adapter } = await resolveTextTarget(db, a);
  await statReadable(adapter, remotePath, a.relPath, nativeTextError);
  const buf = await adapter.get(remotePath);
  return editableTextContent<string | null>(buf, a.relPath, filename, mime, null);
}

export async function writeFileContentRemote(
  db: DbClient,
  a: {
    userId: string;
    nodeId: string;
    relPath: string;
    content: string;
    baseVersion?: string;
    force?: boolean;
  },
): Promise<{ version: string }> {
  const { remoteName, remotePath, mime, record, adapter } = await resolveTextTarget(db, a);

  // Serialized per remote path (#277 finding 3's coordinator, mirror-less
  // half): this is only an in-process lock, not a real storage-level
  // precondition -- it closes the race between two writes going through
  // THIS server, not a genuinely concurrent write to the same Drive object
  // from another process/device. A real fix needs adapter-level conditional
  // writes (Drive ETag/If-Match); tracked as a known gap.
  return withPathLock(`${remoteName}:${remotePath}`, async () => {
    // Conflict check against the current REMOTE bytes.
    await assertBaseVersion(adapter, remotePath, a, nativeTextError);

    const bytes = Buffer.from(a.content, "utf8");
    const ref = await adapter.put(remotePath, bytes, mime ? { mimeType: mime } : undefined);

    // Use whatever the backend reports as its canonical hash (Drive: md5,
    // fs: sha256), falling back to sha256 of the bytes -- the same selection
    // storeFile makes.
    if (record) {
      const canonicalHash = ref.hash ? ref.hash.toLowerCase() : sha256Buffer(bytes);
      await recordRemotePush(db, record.id, remoteName, canonicalHash, a.userId);
    }

    return { version: sha256Buffer(bytes) };
  });
}

// ---------------------------------------------------------------------------
// Byte-plane transfer for the central-mode sync agent (teammate mirrors).
//
// The text read/write above are editor-facing: utf8 only, NUL-guarded. A sync
// agent moves arbitrary mirror files (images, PDFs, archives), so these
// variants skip the text-editability checks and speak Buffers. Native
// formats stay NOT_EDITABLE -- they have no byte-level round-trip. Alongside
// `version` (sha256 of the bytes, the optimistic-concurrency token) they
// return `canonical_hash` -- whatever the backend reports as its identity
// hash (Drive: md5, fs: sha256). The agent stores canonical_hash as its
// synced baseline so fast statusScan (which compares against
// files.current_remote_hash) sees the file as clean.
// ---------------------------------------------------------------------------

export async function readFileBytesRemote(
  db: DbClient,
  a: { nodeId: string; relPath: string },
): Promise<{ bytes: Buffer; version: string; canonical_hash: string; filename: string; mime_type: string | null }> {
  const { remotePath, filename, record, adapter } = await resolveBytesTarget(db, a);

  // Fast path for tracked records (the sync agent's pull materialization):
  // the record already carries the native flag and the canonical-hash
  // algorithm, so skip the pre-flight adapter.stat and go straight to the
  // download -- one remote round-trip instead of two. The canonical hash is
  // recomputed from the DOWNLOADED bytes (never trusted from the record,
  // which may be stale), using the algorithm the record's hash length
  // implies (32 = md5 on Drive, else sha256).
  if (record?.currentRemoteHash) {
    let buf: Buffer;
    try {
      buf = await adapter.get(remotePath);
    } catch (e) {
      // Disambiguate a genuinely missing object from a transient adapter
      // failure with a single follow-up stat (error path only).
      const stat = await adapter.stat(remotePath).catch(() => null);
      if (!stat) throw fileNotFoundError(a.relPath);
      throw e;
    }
    const canonical =
      record.currentRemoteHash.length === 32 ? md5Buffer(buf) : sha256Buffer(buf);
    return {
      bytes: buf,
      version: sha256Buffer(buf),
      canonical_hash: canonical,
      filename,
      mime_type: mimeFor(filename),
    };
  }

  const stat = await statReadable(adapter, remotePath, a.relPath, nativeBytesError);
  const buf = await adapter.get(remotePath);
  const canonicalHash = stat.hash ? stat.hash.toLowerCase() : sha256Buffer(buf);
  // This device just proved the remote object's identity by downloading
  // it -- persist that onto a tracked-but-hashless record so it stops
  // reading as remote_missing (#273). A genuinely untracked path (no
  // `record` at all) has nothing to backfill.
  await backfillRemoteHash(db, record, canonicalHash, stat.remote_file_id);
  return {
    bytes: buf,
    version: sha256Buffer(buf),
    canonical_hash: canonicalHash,
    filename,
    mime_type: mimeFor(filename),
  };
}

// The streamed counterpart of readFileBytesRemote, for the sync agent's
// download (GET /nodes/:id/file?encoding=raw): the central server passes the
// remote's bytes through as they arrive instead of holding the file. The
// canonical hash comes from the remote's stat when it has one; otherwise the
// receiver computes it with `hash_algo` from the bytes it got (a tracked
// record's stored hash may be stale, so it only names the algorithm). The
// version is always the receiver's sha256 of the bytes.
export async function readFileStreamRemote(
  db: DbClient,
  a: { nodeId: string; relPath: string },
): Promise<{
  body: AsyncIterable<Uint8Array>;
  size: number | null;
  canonical_hash: string | null;
  hash_algo: "md5" | "sha256";
  filename: string;
  mime_type: string | null;
}> {
  const { remotePath, filename, record, adapter } = await resolveBytesTarget(db, a);
  const open = async (): Promise<{ body: AsyncIterable<Uint8Array>; size: number | null }> => {
    if (adapter.getStream) return adapter.getStream(remotePath);
    const buf = await adapter.get(remotePath);
    return { body: (async function* () { yield buf; })(), size: buf.length };
  };

  if (record?.currentRemoteHash) {
    let opened: { body: AsyncIterable<Uint8Array>; size: number | null };
    try {
      opened = await open();
    } catch (e) {
      const stat = await adapter.stat(remotePath).catch(() => null);
      if (!stat) throw fileNotFoundError(a.relPath);
      throw e;
    }
    return {
      ...opened,
      canonical_hash: null,
      hash_algo: record.currentRemoteHash.length === 32 ? "md5" : "sha256",
      filename,
      mime_type: mimeFor(filename),
    };
  }

  const stat = await statReadable(adapter, remotePath, a.relPath, nativeBytesError);
  const opened = await open();
  if (stat.hash) {
    const canonicalHash = stat.hash.toLowerCase();
    await backfillRemoteHash(db, record, canonicalHash, stat.remote_file_id);
    return { ...opened, canonical_hash: canonicalHash, hash_algo: canonicalHash.length === 32 ? "md5" : "sha256", filename, mime_type: mimeFor(filename) };
  }
  // No hash from the stat: the canonical hash is the sha256 of the bytes,
  // known only once they have all gone through.
  async function* hashed(): AsyncIterable<Uint8Array> {
    const h = createHash("sha256");
    for await (const chunk of opened.body) {
      h.update(chunk);
      yield chunk;
    }
    await backfillRemoteHash(db, record, h.digest("hex"), stat.remote_file_id);
  }
  return { body: hashed(), size: opened.size, canonical_hash: null, hash_algo: "sha256", filename, mime_type: mimeFor(filename) };
}

export async function writeFileBytesRemote(
  db: DbClient,
  a: {
    userId: string;
    nodeId: string;
    relPath: string;
    // The bytes, whole (the JSON content_base64 variant), or `stream`: a
    // request body of exactly `size` bytes handed to the adapter as it
    // arrives (#662), so the central server never holds the file. Exactly
    // one of the two.
    bytes?: Buffer;
    stream?: { source: AsyncIterable<Uint8Array>; size: number };
    baseVersion?: string;
    // Canonical-hash precondition: the write proceeds only when the remote's
    // CURRENT canonical hash (adapter.stat -- metadata only, no download)
    // equals this value, or the remote object is absent. This is the sync
    // agent's conflict check: one stat instead of a full download.
    baseCanonicalHash?: string;
    // Create-only: refuse when the remote object already exists (EXISTS).
    // Lets the agent adopt/push brand-new files without a guaranteed-404
    // pre-flight GET while keeping clobber protection.
    ifAbsent?: boolean;
    force?: boolean;
  },
): Promise<{ version: string; canonical_hash: string }> {
  const { remoteName, remotePath, filename, record, adapter } = await resolveBytesTarget(db, a);

  // Serialized per remote path (#277 finding 3's coordinator, same in-process
  // caveat as writeFileContentRemote) -- every precondition check and the
  // eventual put must be atomic against another writer of this same object.
  return withPathLock(`${remoteName}:${remotePath}`, async () => {
    // Stat-only preconditions (sync agent path): no byte download needed.
    if ((a.ifAbsent || a.baseCanonicalHash) && !a.force) {
      const stat = await adapter.stat(remotePath);
      if (stat?.is_native_format) throw nativeBytesError(a.relPath);
      if (a.ifAbsent && stat) {
        // The object's presence -- and, when the backend reports one on
        // stat, its hash -- is proven right here; persist it before throwing
        // so this record does not stay stuck as remote_missing forever (#273).
        await backfillRemoteHash(db, record, stat.hash?.toLowerCase() ?? null, stat.remote_file_id);
        // The stat's hash rides along (currentVersion) so the sync agent can
        // tell a byte-identical remote from a different one without
        // downloading it (#662: a 250 MB file whose first push answer was
        // lost comes back here on the client's retry).
        throw new FileContentError(
          `file already exists on the remote: ${a.relPath}`,
          "EXISTS",
          stat.hash?.toLowerCase() ?? undefined,
          { filename },
        );
      }
      if (a.baseCanonicalHash && stat) {
        let current = stat.hash?.toLowerCase() ?? null;
        if (current === null) {
          // Backend reports no hash on stat (e.g. the fs adapter): fall back
          // to hashing the current bytes with the algorithm the base hash
          // implies. Drive reports md5 on stat, so its hot path stays
          // metadata-only.
          const bytes = await adapter.get(remotePath);
          current =
            a.baseCanonicalHash.length === 32 ? md5Buffer(bytes) : sha256Buffer(bytes);
        }
        // Persist the freshly observed hash regardless of whether it matches
        // the precondition below -- either way this device just proved what
        // the remote's canonical hash actually is right now (#273).
        await backfillRemoteHash(db, record, current, stat.remote_file_id);
        if (current !== a.baseCanonicalHash.toLowerCase()) {
          throw new FileContentError(
            "file changed on the remote since the last sync",
            "CONFLICT",
            current,
          );
        }
      }
    }

    // Same conflict contract as the text write.
    await assertBaseVersion(adapter, remotePath, a, nativeBytesError);

    const mime = mimeFor(filename);
    const { ref, version } = await putBytes(adapter, remotePath, a, mime);
    const canonicalHash = ref.hash ? ref.hash.toLowerCase() : version;

    if (record) {
      await recordRemotePush(db, record.id, remoteName, canonicalHash, a.userId);
      await persistRemoteFileId(db, record.id, ref.remote_file_id);
    }

    return { version, canonical_hash: canonicalHash };
  });
}

// The put of writeFileBytesRemote. A stream is hashed (sha256, the version)
// as it passes through to the adapter's putStream; an adapter without one
// gets it collected into a Buffer first. Either way the limit of
// PORTUNI_MAX_FILE_BYTES holds (file-size-limit.ts).
async function putBytes(
  adapter: FileAdapter,
  remotePath: string,
  a: { relPath: string; bytes?: Buffer; stream?: { source: AsyncIterable<Uint8Array>; size: number } },
  mime: string | null,
): Promise<{ ref: FileRef; version: string }> {
  if ((a.bytes === undefined) === (a.stream === undefined)) {
    throw new Error("writeFileBytesRemote: exactly one of bytes / stream");
  }
  if (a.bytes) {
    assertFileSize(a.bytes.length, maxFileBytes(), a.relPath);
    const ref = await adapter.put(remotePath, a.bytes, mime ? { mimeType: mime } : undefined);
    return { ref, version: sha256Buffer(a.bytes) };
  }
  const { source, size } = a.stream!;
  assertFileSize(size, maxFileBytes(), a.relPath);
  const hash = createHash("sha256");
  let seen = 0;
  async function* hashed(): AsyncGenerator<Uint8Array> {
    for await (const piece of source) {
      seen += piece.byteLength;
      if (seen > size) throw new Error(`body is longer than the declared ${size} bytes`);
      hash.update(piece);
      yield piece;
    }
    if (seen !== size) throw new Error(`body ended at ${seen} of the declared ${size} bytes`);
  }
  let ref: FileRef;
  if (adapter.putStream) {
    ref = await adapter.putStream(remotePath, hashed(), { size, ...(mime ? { mimeType: mime } : {}) });
  } else {
    const parts: Buffer[] = [];
    for await (const piece of hashed()) parts.push(Buffer.from(piece));
    ref = await adapter.put(remotePath, Buffer.concat(parts, size), mime ? { mimeType: mime } : undefined);
  }
  // An adapter that stopped reading early must not pass for a complete write.
  if (seen !== size) throw new Error(`body ended at ${seen} of the declared ${size} bytes`);
  return { ref, version: hash.digest("hex") };
}

// ---------------------------------------------------------------------------
// B3 -- adapter-direct lifecycle (create / rename / delete) over the server.
// ---------------------------------------------------------------------------

function assertSafeFilename(fn: string): void {
  if (!fn || fn.includes("/") || fn.includes("\\") || fn.includes("\0") || fn === "." || fn === "..") {
    throw new FileContentError(`invalid filename: ${fn}`, "INVALID_PATH", undefined, { filename: fn });
  }
}

async function auditFile(
  db: DbClient,
  userId: string,
  action: string,
  fileId: string,
  detail: Record<string, unknown>,
  at: string,
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
          VALUES (?, ?, ?, 'file', ?, ?, ?)`,
    args: [ulid(), userId, action, fileId, JSON.stringify(detail), at],
  });
  if (typeof detail.node_id === "string") publishNodeChange(detail.node_id, "files");
}

export interface CreateFileRemoteResult {
  id: string;
  filename: string;
  status: string;
  local_path: string | null;
  relative_path: string;
  remote_path: string;
  mime_type: string | null;
}

export async function createFileRemote(
  db: DbClient,
  a: {
    userId: string;
    nodeId: string;
    filename: string;
    section?: Section;
    subpath?: string | null;
    // Text body (utf8). Mutually exclusive with `bytes`.
    content?: string;
    // Raw body for binary exports (snapshot PDF/DOCX). Mutually exclusive
    // with `content`.
    bytes?: Buffer;
    // Overrides the extension-derived MIME type (null = unknown).
    mimeType?: string | null;
  },
): Promise<CreateFileRemoteResult> {
  assertSafeFilename(a.filename);
  if (a.content !== undefined && a.bytes !== undefined) {
    throw new Error("createFileRemote: pass either content or bytes, not both");
  }
  const section: Section = a.section ?? "wip";
  if (!SECTIONS.includes(section)) {
    throw new FileContentError(`invalid section: ${section}`, "INVALID_PATH", undefined, { section: section });
  }
  const subpath = a.subpath ? a.subpath : null;

  const info = await resolveNodeInfo(db, a.nodeId);
  const remoteName = await resolveRemote(db, info.nodeType, info.orgSyncKey);
  if (!remoteName) {
    throw new FileContentError(
      `no remote routed for node ${a.nodeId} (type=${info.nodeType}, org=${info.orgSyncKey ?? "null"})`,
      "NO_REMOTE",
    );
  }
  let remotePath: string;
  try {
    remotePath = buildRemotePath({ ...info, section, subpath, filename: a.filename });
  } catch (e) {
    if (e instanceof RemotePathError) {
      throw new FileContentError(`invalid path: ${a.filename}`, "INVALID_PATH", undefined, { filename: a.filename });
    }
    throw e;
  }

  const adapter = await getAdapter(db, remoteName);
  // Refuse to clobber: an existing tracked record OR an object already on the
  // remote at this path means EXISTS (mirrors the local createFile guard).
  // remote_name is not part of the lookup (#201): remote_path alone already
  // identifies "the same file" regardless of routing, so this also catches
  // a row registered locally before any remote was configured.
  const existingRow = await db.execute({
    sql: "SELECT id FROM files WHERE node_id = ? AND remote_path = ? LIMIT 1",
    args: [a.nodeId, remotePath],
  });
  if (existingRow.rows.length > 0) {
    throw new FileContentError(`file already exists: ${a.filename}`, "EXISTS", undefined, { filename: a.filename });
  }
  if (await adapter.stat(remotePath)) {
    throw new FileContentError(`file already exists: ${a.filename}`, "EXISTS", undefined, { filename: a.filename });
  }

  const mt = a.mimeType !== undefined ? a.mimeType : mimeFor(a.filename);
  const bytes = a.bytes ?? Buffer.from(a.content ?? "", "utf8");
  const ref = await adapter.put(remotePath, bytes, mt ? { mimeType: mt } : undefined);
  const canonicalHash = ref.hash ? ref.hash.toLowerCase() : sha256Buffer(bytes);

  const id = ulid();
  const now = new Date().toISOString();
  const status = section === "outputs" ? "output" : "wip";
  // DO NOTHING + RETURNING: a concurrent create/store of the same path between
  // the pre-check and this INSERT degrades to EXISTS instead of a duplicate
  // row (idx_files_unique_remote).
  const inserted = await db.execute({
    sql: `INSERT INTO files (id, node_id, filename, status, mime_type,
                             remote_name, remote_path, remote_file_id, current_remote_hash, is_native_format,
                             last_pushed_by, last_pushed_at, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(node_id, remote_path) WHERE remote_path IS NOT NULL
          DO NOTHING
          RETURNING id`,
    args: [
      id,
      a.nodeId,
      a.filename,
      status,
      mt,
      remoteName,
      remotePath,
      ref.remote_file_id ?? null,
      canonicalHash,
      ref.is_native_format ? 1 : 0,
      a.userId,
      now,
      a.userId,
      now,
      now,
    ],
  });
  if (inserted.rows.length === 0) {
    throw new FileContentError(`file already exists: ${a.filename}`, "EXISTS", undefined, { filename: a.filename });
  }

  await auditFile(db, a.userId, "sync_create_remote", id, { remote_name: remoteName, remote_path: remotePath, hash: canonicalHash }, now);

  const relative_path = subpath ? `${section}/${subpath}/${a.filename}` : `${section}/${a.filename}`;
  return {
    id,
    filename: a.filename,
    status,
    local_path: null,
    relative_path,
    remote_path: remotePath,
    mime_type: mt,
  };
}

export interface RenameFileRemoteResult {
  file_id: string;
  new_filename: string;
  new_remote_path: string;
  new_local_path: string | null;
  renamed_at: string;
  status: "ok";
}

export async function renameFileRemote(
  db: DbClient,
  a: { userId: string; nodeId?: string; fileId: string; newFilename: string },
): Promise<RenameFileRemoteResult> {
  const fn = a.newFilename;
  if (!fn || fn.includes("/") || fn.includes("\\") || fn.includes("\0") || fn === "." || fn === "..") {
    throw new Error(`Invalid filename: ${a.newFilename}`);
  }
  const r = await db.execute({
    sql: "SELECT id, node_id, filename, remote_name, remote_path FROM files WHERE id = ?",
    args: [a.fileId],
  });
  if (r.rows.length === 0) throw new Error(`File ${a.fileId} not found`);
  const f = r.rows[0];
  const nodeId = f.node_id as string;
  const oldFilename = f.filename as string;
  const remoteName = f.remote_name as string | null;
  const oldRemotePath = f.remote_path as string | null;
  if (!remoteName || !oldRemotePath) throw new Error(`File ${a.fileId} has no remote binding`);
  if (!oldRemotePath.endsWith("/" + oldFilename) && oldRemotePath !== oldFilename) {
    throw new Error(`Remote path ${oldRemotePath} does not end with /${oldFilename}`);
  }
  const newRemotePath = oldRemotePath.slice(0, oldRemotePath.length - oldFilename.length) + fn;

  // Serialized per remote path (#277's coordinator), and durable + retry-safe
  // like renameFile/moveFile/deleteFileRemote (#279 finding 9): this path had
  // neither before -- adapter.rename ran unconditionally with no destination
  // check (an untracked object already at newRemotePath would be silently
  // duplicated or overwritten, the #278 finding-5 bug for this mirror-less
  // variant) and no pending_file_ops entry at all, so a DB/audit failure
  // after a successful remote rename left the row stuck at the old path with
  // no automatic repair.
  return withPathLock(`${remoteName}:${oldRemotePath}`, async () => {
    const pendingOpId = await enqueuePendingOp(db, {
      userId: a.userId,
      nodeId,
      fileId: a.fileId,
      payload: {
        op: "move",
        from_remote_name: remoteName,
        from_remote_path: oldRemotePath,
        to_remote_name: remoteName,
        to_remote_path: newRemotePath,
        to_node_id: nodeId,
        filename: fn,
      },
    });
    try {
      await relocateRemoteObject(db, {
        fromRemoteName: remoteName,
        fromRemotePath: oldRemotePath,
        toRemoteName: remoteName,
        toRemotePath: newRemotePath,
      });
    } catch (e) {
      await failPendingOp(db, pendingOpId, (e as Error).message);
      throw e;
    }

    const now = new Date().toISOString();
    await writeRelocatedRecord(db, {
      fileId: a.fileId,
      nodeId,
      newRemotePath,
      updateSql: "UPDATE files SET filename = ?, remote_path = ?, updated_at = ? WHERE id = ?",
      updateArgs: [fn, newRemotePath, now],
    });
    await auditFile(db, a.userId, "sync_rename_remote", a.fileId, {
      old_filename: oldFilename,
      new_filename: fn,
      old_remote_path: oldRemotePath,
      new_remote_path: newRemotePath,
    }, now);
    await completePendingOp(db, pendingOpId);

    return {
      file_id: a.fileId,
      new_filename: fn,
      new_remote_path: newRemotePath,
      new_local_path: null,
      renamed_at: now,
      status: "ok" as const,
    };
  });
}

export interface DeleteFileRemotePreview {
  requires_confirmation: true;
  preview: {
    file_id: string;
    filename: string;
    mode: "complete";
    remote_name: string | null;
    remote_path: string | null;
    local_path: null;
    will_remove_from: string[];
  };
  next_call: string;
}

export interface DeleteFileRemoteSuccess {
  file_id: string;
  mode: "complete";
  deleted_at: string;
  status: "ok";
  // True when this call found nothing to delete because a PRIOR confirmed
  // delete of this exact file_id already completed (#279 finding 10) --
  // distinct from a plain repeat delete of a file that was never removed.
  already_deleted?: true;
}

export interface DeleteFileRemoteRepairNeeded {
  file_id: string;
  mode: "complete";
  status: "repair_needed";
  detail: { phase: "remote"; remote_name: string; remote_path: string; error: string };
  repair_hint: string;
}

export async function deleteFileRemote(
  db: DbClient,
  a: { userId: string; nodeId?: string; fileId: string; mode?: "complete"; confirmed?: boolean },
): Promise<DeleteFileRemotePreview | DeleteFileRemoteSuccess | DeleteFileRemoteRepairNeeded> {
  const r = await db.execute({
    sql: "SELECT id, node_id, filename, remote_name, remote_path, current_remote_hash, is_native_format FROM files WHERE id = ?",
    args: [a.fileId],
  });
  if (r.rows.length === 0) {
    // The central client retries a mutation once on an ambiguous network
    // failure (client.ts) -- a delete whose first attempt landed but whose
    // response was lost hits this exact branch on replay. Blindly throwing
    // told the caller the delete failed even though Drive and the record
    // were both already gone (#279 finding 10): the agent then skipped its
    // local cleanup and reported failure to the user for an operation that
    // had, in fact, fully succeeded. Only a CONFIRMED delete (an actual
    // attempt, not a preview) is treated this way, and only once verified
    // against this exact file_id's own delete record -- a genuinely unknown
    // id (typo, never existed) still throws instead of reporting a fake
    // success. The record must be the caller's own: a replay comes from who
    // deleted, and anyone else must not learn a hidden file ever existed.
    if (a.confirmed) {
      const priorDelete = await db.execute({
        sql: `SELECT timestamp FROM audit_log
              WHERE target_type = 'file' AND target_id = ? AND user_id = ?
                AND action IN ('sync_delete', 'sync_delete_remote')
              ORDER BY timestamp DESC LIMIT 1`,
        args: [a.fileId, a.userId],
      });
      if (priorDelete.rows.length > 0) {
        return {
          file_id: a.fileId,
          mode: "complete",
          deleted_at: priorDelete.rows[0].timestamp as string,
          status: "ok",
          already_deleted: true,
        };
      }
    }
    throw new Error(`File ${a.fileId} not found`);
  }
  const f = r.rows[0];
  const nodeId = a.nodeId ?? (f.node_id as string);
  const filename = f.filename as string;
  const remoteName = f.remote_name as string | null;
  const remotePath = f.remote_path as string | null;
  // See deleteFile in engine-mutations.ts: the retry needs the target
  // object's identity to avoid deleting a different file that has since
  // taken this remote path.
  const expectedHash = (f.current_remote_hash as string | null) ?? null;
  const expectedRemoteObject = expectedHash !== null || Number(f.is_native_format) === 1;

  if (!a.confirmed) {
    const willRemove: string[] = [];
    if (remoteName && remotePath) willRemove.push("remote");
    willRemove.push("portuni");
    return {
      requires_confirmation: true,
      preview: {
        file_id: a.fileId,
        filename,
        mode: "complete",
        remote_name: remoteName,
        remote_path: remotePath,
        local_path: null,
        will_remove_from: willRemove,
      },
      next_call: "DELETE /nodes/:id/files/:fileId?confirmed=true",
    };
  }

  const now = new Date().toISOString();
  let pendingOpId: string | null = null;
  if (remoteName && remotePath) {
    pendingOpId = await enqueuePendingOp(db, {
      userId: a.userId,
      nodeId,
      fileId: a.fileId,
      payload: {
        op: "delete",
        remote_name: remoteName,
        remote_path: remotePath,
        filename,
        expected_hash: expectedHash,
        expected_remote_object: expectedRemoteObject,
      },
    });
    try {
      const adapter = await getAdapter(db, remoteName);
      // A registered-but-never-pushed record has a routed remote_path with
      // no object behind it -- deleting the nonexistent object would raise a
      // bogus repair_needed. stat first; skip when nothing is there.
      if ((await adapter.stat(remotePath)) !== null) {
        await adapter.delete(remotePath);
      }
    } catch (e) {
      // Remote delete failed: do NOT drop the DB row -- that would strand an
      // orphan on the remote with no Portuni record. Surface repair_needed.
      await failPendingOp(db, pendingOpId, (e as Error).message);
      await auditFile(db, a.userId, "sync_delete_remote_repair_needed", a.fileId, {
        remote_name: remoteName,
        remote_path: remotePath,
        error: (e as Error).message,
      }, now);
      return {
        file_id: a.fileId,
        mode: "complete",
        status: "repair_needed",
        detail: { phase: "remote", remote_name: remoteName, remote_path: remotePath, error: (e as Error).message },
        repair_hint:
          "Remote delete failed; the Portuni record was kept intact. Verify the remote is reachable / authorized, then retry the delete.",
      };
    }
  }

  await db.execute({ sql: "DELETE FROM files WHERE id = ?", args: [a.fileId] });
  await auditFile(db, a.userId, "sync_delete_remote", a.fileId, {
    node_id: nodeId,
    remote_name: remoteName,
    remote_path: remotePath,
    filename,
  }, now);
  if (pendingOpId) await completePendingOp(db, pendingOpId);

  return { file_id: a.fileId, mode: "complete", deleted_at: now, status: "ok" };
}
