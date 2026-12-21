// REST handlers for file content + lifecycle within a node mirror.
//   GET    /nodes/:nodeId/file?path=<rel>        -> read content (a .showtime
//                                                   bundle reads as its bundled preview.html;
//                                                   &as=preview-asset reads a stylesheet,
//                                                   font or image as base64;
//                                                   &encoding=raw streams the bytes
//                                                   to the sync agent)
//   PUT    /nodes/:nodeId/file?path=<rel>        -> save (local-only, conflict-checked)
//   POST   /nodes/:nodeId/files                  -> create (registers + pushes)
//   POST   /nodes/:nodeId/files/:fileId/rename   -> rename (tracked)
//   DELETE /nodes/:nodeId/files/:fileId          -> delete (two-phase via deleteFile)

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { getDb, type DbClient } from "../infra/db.js";
import {
  ApiError,
  parseJsonBody,
  respondApiError,
  respondJson,
  respondError,
  type RequestIdentity,
} from "../http/middleware.js";
import {
  readFileContent,
  readFileVersion,
  writeFileContent,
  createFile,
  FileContentError,
  type FileContentErrorCode,
} from "../domain/sync/file-content.js";
import {
  readFileContentRemote,
  writeFileContentRemote,
  readFileBytesRemote,
  readFileStreamRemote,
  writeFileBytesRemote,
  createFileRemote,
  renameFileRemote,
  deleteFileRemote,
} from "../domain/sync/file-content-remote.js";
import {
  getNodeSyncInfo,
  getNodeSyncInfos,
  registerFileRecordRemote,
  registerFileRecordsRemote,
} from "../domain/sync/sync-remote-api.js";
import { isShowtimePath, readShowtimePreview } from "../domain/sync/showtime-preview.js";
import { readPreviewAssetLocal, requirePreviewAssetMime } from "../domain/sync/preview-asset.js";

// JSON file-content bodies carry whole files (base64-inflated for binary),
// so the generic 5 MB JSON cap would hard-413 any push over ~3.7 MB raw.
// Dedicated ceiling for the JSON variant only: the sync agent sends its
// bytes as a streamed application/octet-stream body (#662), bounded by
// PORTUNI_MAX_FILE_BYTES instead (domain/sync/file-size-limit.ts).
const FILE_BODY_MAX_BYTES = Number(
  process.env.PORTUNI_MAX_FILE_BODY_BYTES ?? 160 * 1024 * 1024,
);
import { getMirrorPath } from "../domain/sync/mirror-registry.js";
import { RAW_FILE_HEADERS } from "../domain/sync/raw-file-headers.js";
import { FileTooLargeError, maxFileBytes } from "../domain/sync/file-size-limit.js";
import { NodeNotFoundError } from "../domain/sync/node-info.js";
import { renameFile, deleteFile, moveFile } from "../domain/sync/engine-mutations.js";
import { filterVisibleNodeIds } from "../auth/node-access.js";
import { nodeVisibleTo } from "../auth/node-access.js";
import { guardFileWrite } from "./write-gate.js";
import type { FileContentResponse,
  FileVersionResponse, PreviewAssetResponse } from "../shared/api-types.js";
import {
  fileCreateSchema,
  fileMoveSchema,
  fileRenameSchema,
  openVisibleNode,
  openWritableNode,
  respondNodeNotFound,
} from "./node-route-helpers.js";

const CODE_STATUS: Record<FileContentErrorCode, number> = {
  NO_MIRROR: 409,
  NO_REMOTE: 409,
  NOT_FOUND: 404,
  NOT_EDITABLE: 415,
  CONFLICT: 409,
  EXISTS: 409,
  INVALID_PATH: 400,
  NO_PREVIEW: 422,
};

function handleFileContentError(res: ServerResponse, err: unknown): boolean {
  if (err instanceof FileContentError) {
    const status = CODE_STATUS[err.code];
    const extra =
      (err.code === "CONFLICT" || err.code === "EXISTS") && err.currentVersion
        ? { currentVersion: err.currentVersion }
        : undefined;
    respondApiError(res, status, err.code, err.message, err.params, extra);
    return true;
  }
  return false;
}

// The `path` query param every single-file route takes; answers 400 and
// returns null when it is missing or empty.
function requirePathParam(res: ServerResponse, url: URL): string | null {
  const relPath = url.searchParams.get("path");
  if (!relPath) {
    respondApiError(res, 400, "INVALID_REQUEST", "path query param required");
    return null;
  }
  return relPath;
}

// Mirror present -> the local operation. No mirror (central / VPS) -> the
// remote-direct one against the routed remote.
async function byMirror<L, R>(
  identity: RequestIdentity,
  nodeId: string,
  local: () => Promise<L>,
  remote: () => Promise<R>,
): Promise<L | R> {
  return (await getMirrorPath(identity.userId, nodeId)) ? local() : remote();
}

export async function handleGetFileContent(
  _req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
  url: URL,
): Promise<void> {
  const relPath = requirePathParam(res, url);
  if (!relPath) return;
  try {
    // Same node-access enforcement as graph routes: a hidden node looks
    // not-found so its file content never leaks.
    const db = await openVisibleNode(res, identity, nodeId);
    if (!db) return;
    // A stylesheet, font or image the web HTML preview inlines into its
    // document (apps/web/src/lib/html-preview-assets.ts). Binary-safe, and
    // only for the preview's allowlist of types; mirror first like the text
    // read, the remote without one.
    if (url.searchParams.get("as") === "preview-asset") {
      const mime = requirePreviewAssetMime(relPath);
      const r = await byMirror(
        identity,
        nodeId,
        () => readPreviewAssetLocal({ userId: identity.userId, nodeId, relPath }),
        () => readFileBytesRemote(db, { nodeId, relPath }),
      );
      const payload: PreviewAssetResponse = {
        content_base64: r.bytes.toString("base64"),
        version: r.version,
        mime_type: mime,
      };
      respondJson(res, 200, payload);
      return;
    }
    // Binary-safe byte read for the central-mode sync agent. Remote-only:
    // the central server has no mirrors, and the agent never talks to a
    // mirror-holding server.
    if (url.searchParams.get("encoding") === "base64") {
      const r = await readFileBytesRemote(db, { nodeId, relPath });
      respondJson(res, 200, {
        content_base64: r.bytes.toString("base64"),
        version: r.version,
        canonical_hash: r.canonical_hash,
        filename: r.filename,
        mime_type: r.mime_type,
      });
      return;
    }
    // The sync agent's download: the bytes as the body, passed through from
    // the remote as they arrive, so a file up to PORTUNI_MAX_FILE_BYTES never
    // sits whole in this process (nor as a base64 string, which V8 cannot
    // build past about 512 MB). Remote-only, like the base64 read.
    if (url.searchParams.get("encoding") === "raw") {
      await sendRawFile(res, db, nodeId, relPath);
      return;
    }
    const readArgs = { userId: identity.userId, nodeId, relPath };
    // The open-file poll asks for the version only (client traffic
    // contract, rule 5): the hash, no content on the wire.
    if (url.searchParams.get("version_only") === "1") {
      const version = await byMirror(
        identity,
        nodeId,
        () => readFileVersion(readArgs),
        async () => (await readFileContentRemote(db, readArgs)).version,
      );
      respondJson(res, 200, { version } satisfies FileVersionResponse);
      return;
    }
    // A Showtime deck is a zip the editor cannot show; what it reads as is
    // the rendered preview.html Showtime packs into it (mirror or remote,
    // the reader picks). Read-only: PUT refuses the path below.
    if (isShowtimePath(relPath)) {
      const p = await readShowtimePreview(db, { userId: identity.userId, nodeId, relPath });
      const payload: FileContentResponse = {
        content: p.content,
        version: p.version,
        filename: p.filename,
        mime_type: p.mime_type,
        local_path: p.local_path,
      };
      respondJson(res, 200, payload);
      return;
    }
    // Mirror present -> local read (unchanged). No mirror (central / VPS)
    // -> Drive-direct read against the routed remote.
    const r = await byMirror(
      identity,
      nodeId,
      () => readFileContent(db, readArgs),
      () => readFileContentRemote(db, readArgs),
    );
    const payload: FileContentResponse = {
      content: r.content,
      version: r.version,
      filename: r.filename,
      mime_type: r.mime_type,
      local_path: r.local_path,
    };
    respondJson(res, 200, payload);
  } catch (err) {
    if (handleFileContentError(res, err)) return;
    respondError(res, `GET /nodes/${nodeId}/file`, err);
  }
}

// A failure after the first byte cannot become an error answer any more:
// the connection is cut instead, which the agent sees as a short body and
// never writes into the mirror.
async function sendRawFile(res: ServerResponse, db: DbClient, nodeId: string, relPath: string): Promise<void> {
  const r = await readFileStreamRemote(db, { nodeId, relPath });
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
    [RAW_FILE_HEADERS.hashAlgo]: r.hash_algo,
  };
  if (r.canonical_hash) headers[RAW_FILE_HEADERS.canonicalHash] = r.canonical_hash;
  if (r.size !== null) headers["content-length"] = String(r.size);
  res.writeHead(200, headers);
  try {
    await pipeline(Readable.from(r.body, { objectMode: false }), res);
  } catch (err) {
    respondError(res, `GET /nodes/${nodeId}/file?encoding=raw`, err);
    res.destroy();
  }
}

const putSchema = z.object({
  content: z.string().optional(),
  // Binary-safe alternative used by the central-mode sync agent. Exactly one
  // of content / content_base64 must be present.
  content_base64: z.string().optional(),
  baseVersion: z.string().optional(),
  // Sync-agent preconditions (byte mode only): canonical-hash compare via a
  // metadata stat (no download), and create-only writes. See
  // writeFileBytesRemote.
  baseCanonicalHash: z.string().optional(),
  ifAbsent: z.boolean().optional(),
  force: z.boolean().optional(),
});

export async function handlePutFileContent(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
  url: URL,
): Promise<void> {
  const relPath = requirePathParam(res, url);
  if (!relPath) return;
  if (isOctetStream(req)) {
    await putStreamedFileContent(req, res, identity, nodeId, url, relPath);
    return;
  }
  const body = await parseJsonBody(req, res, putSchema, FILE_BODY_MAX_BYTES);
  if (!body) return;
  if ((body.content === undefined) === (body.content_base64 === undefined)) {
    respondApiError(res, 400, "INVALID_REQUEST", "exactly one of content / content_base64 required");
    return;
  }
  try {
    const db = await openWritableNode(req, res, identity, nodeId, guardFileWrite);
    if (!db) return;
    // Binary-safe byte write for the central-mode sync agent (remote-only,
    // see the GET handler). Response carries canonical_hash so the agent can
    // record its synced baseline in files.current_remote_hash terms.
    if (body.content_base64 !== undefined) {
      const r = await writeFileBytesRemote(db, {
        userId: identity.userId,
        nodeId,
        relPath,
        bytes: Buffer.from(body.content_base64, "base64"),
        baseVersion: body.baseVersion,
        baseCanonicalHash: body.baseCanonicalHash,
        ifAbsent: body.ifAbsent,
        force: body.force,
      });
      respondJson(res, 200, { version: r.version, canonical_hash: r.canonical_hash });
      return;
    }
    // The text path never writes a .showtime bundle: what the editor holds
    // for one is the bundled preview, not the file (the byte path above may).
    if (isShowtimePath(relPath)) {
      respondApiError(
        res,
        415,
        "NOT_EDITABLE",
        `a .showtime bundle is read-only here; edit it in Showtime: ${relPath}`,
        { path: relPath },
      );
      return;
    }
    // Mirror present -> local write (unchanged, push deferred to sync). No
    // mirror (central / VPS) -> Drive-direct write against the routed remote
    // with conflict-on-remote-hash; the Turso canonical hash is refreshed.
    const writeArgs = {
      userId: identity.userId,
      nodeId,
      relPath,
      content: body.content as string,
      baseVersion: body.baseVersion,
      force: body.force,
    };
    const r = await byMirror(
      identity,
      nodeId,
      () => writeFileContent(db, writeArgs),
      () => writeFileContentRemote(db, writeArgs),
    );
    respondJson(res, 200, { version: r.version });
  } catch (err) {
    if (handleFileContentError(res, err)) return;
    respondError(res, `PUT /nodes/${nodeId}/file`, err);
  }
}

function isOctetStream(req: IncomingMessage): boolean {
  const ct = req.headers["content-type"];
  return typeof ct === "string" && ct.split(";")[0].trim().toLowerCase() === "application/octet-stream";
}

// PUT /nodes/:id/file?path=&baseCanonicalHash=&ifAbsent=1&force=1 with an
// application/octet-stream body: the sync agent's byte push (#662). The
// body is the file itself, no base64 and no JSON envelope; it goes to the
// adapter as it arrives (a Drive resumable upload in chunks), so the server
// holds about a chunk of it at a time. Content-Length is required: the
// limit is checked before a byte is read, and a resumable session needs the
// total up front. Preconditions are the JSON variant's, in the query.
async function putStreamedFileContent(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
  url: URL,
  relPath: string,
): Promise<void> {
  const rawLength = req.headers["content-length"];
  const size = typeof rawLength === "string" && /^\d+$/.test(rawLength) ? Number(rawLength) : NaN;
  if (!Number.isSafeInteger(size)) {
    respondApiError(res, 411, "INVALID_REQUEST", "a streamed file body needs a Content-Length");
    return;
  }
  const q = url.searchParams;
  const flag = (name: string): boolean => q.get(name) === "1" || q.get(name) === "true";
  try {
    const db = await openWritableNode(req, res, identity, nodeId, guardFileWrite);
    if (!db) return;
    const limit = maxFileBytes();
    if (size > limit) throw new FileTooLargeError(size, limit, relPath);
    const r = await writeFileBytesRemote(db, {
      userId: identity.userId,
      nodeId,
      relPath,
      stream: { source: req, size },
      baseVersion: q.get("baseVersion") ?? undefined,
      baseCanonicalHash: q.get("baseCanonicalHash") ?? undefined,
      ifAbsent: flag("ifAbsent"),
      force: flag("force"),
    });
    respondJson(res, 200, { version: r.version, canonical_hash: r.canonical_hash });
  } catch (err) {
    if (handleFileContentError(res, err)) return;
    respondError(res, `PUT /nodes/${nodeId}/file (stream)`, err);
  }
}

// GET /nodes/:id/sync-info -- node identity + routed remote + file records,
// the one-round-trip graph-plane snapshot the central-mode sync agent builds
// its status scan on.
export async function handleGetSyncInfo(
  _req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
): Promise<void> {
  try {
    const db = await openVisibleNode(res, identity, nodeId);
    if (!db) return;
    const info = await getNodeSyncInfo(db, nodeId);
    respondJson(res, 200, info);
  } catch (err) {
    if (err instanceof NodeNotFoundError) {
      respondNodeNotFound(res, nodeId);
      return;
    }
    respondError(res, `GET /nodes/${nodeId}/sync-info`, err);
  }
}

const registerSchema = z.object({ relPath: z.string().min(1) });
const registerBatchSchema = z.object({
  relPaths: z.array(z.string().min(1)).min(1).max(1000),
});
const infoBatchSchema = z.object({
  node_ids: z.array(z.string().min(1)).min(1).max(500),
});

// The shared shape of the two record-only registration routes: parse the
// body, gate the node (visible + headless write), run the registration and
// answer 201 with its payload.
async function handleRegisterRoute<T>(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
  schema: z.ZodType<T>,
  route: string,
  register: (db: DbClient, body: T) => Promise<unknown>,
): Promise<void> {
  const body = await parseJsonBody(req, res, schema);
  if (!body) return;
  try {
    const db = await openWritableNode(req, res, identity, nodeId, guardFileWrite);
    if (!db) return;
    respondJson(res, 201, await register(db, body));
  } catch (err) {
    if (handleFileContentError(res, err)) return;
    if (err instanceof NodeNotFoundError) {
      respondNodeNotFound(res, nodeId);
      return;
    }
    respondError(res, route, err);
  }
}

// POST /nodes/:id/files/register -- record-only registration (no upload) for
// a file the agent found in a local mirror. See sync-remote-api.ts.
export async function handleRegisterFile(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
): Promise<void> {
  await handleRegisterRoute(
    req,
    res,
    identity,
    nodeId,
    registerSchema,
    `POST /nodes/${nodeId}/files/register`,
    (db, body) =>
      registerFileRecordRemote(db, {
        userId: identity.userId,
        nodeId,
        relPath: body.relPath,
      }),
  );
}

// POST /nodes/:id/files/register-batch -- bulk record-only registration
// (agent boot backfill / adopt after bulk imports into a mirror).
export async function handleRegisterFilesBatch(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
): Promise<void> {
  await handleRegisterRoute(
    req,
    res,
    identity,
    nodeId,
    registerBatchSchema,
    `POST /nodes/${nodeId}/files/register-batch`,
    async (db, body) => ({
      files: await registerFileRecordsRemote(db, {
        userId: identity.userId,
        nodeId,
        relPaths: body.relPaths,
      }),
    }),
  );
}

// POST /sync/info-batch -- sync-info for many nodes in one request (the
// agent's cross-mirror pending aggregate: 1 request instead of one per
// mirror). Hidden or missing nodes are silently omitted, matching the
// single-node endpoint's 404 semantics without failing the whole batch.
export async function handleSyncInfoBatch(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
): Promise<void> {
  const body = await parseJsonBody(req, res, infoBatchSchema);
  if (!body) return;
  try {
    const db = getDb();
    // One chain query resolves visibility for the whole set, then one bulk
    // projection covers every remaining node. This used to be a serial loop
    // of five queries per node: 185 round trips for 37 mirrors, and the
    // schema allows 500. A node that is hidden, or that vanished between the
    // visibility resolution and the read, is simply absent from the map --
    // the same silent-omission contract the loop had.
    const visible = await filterVisibleNodeIds(db, identity, body.node_ids);
    const infoByNode = await getNodeSyncInfos(
      db,
      body.node_ids.filter((id) => visible.has(id)),
    );
    const infos = body.node_ids
      .map((id) => infoByNode.get(id))
      .filter((info) => info !== undefined);
    respondJson(res, 200, { infos });
  } catch (err) {
    respondError(res, "POST /sync/info-batch", err);
  }
}

export async function handleCreateFile(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
): Promise<void> {
  const body = await parseJsonBody(req, res, fileCreateSchema);
  if (!body) return;
  try {
    const db = await openWritableNode(req, res, identity, nodeId, guardFileWrite);
    if (!db) return;
    // Mirror present -> local create (registers + pushes). No mirror
    // (central / VPS) -> adapter-direct create against the routed remote.
    const createArgs = {
      userId: identity.userId,
      nodeId,
      filename: body.filename,
      section: body.section,
      subpath: body.subpath ?? null,
      content: body.content,
    };
    const f = await byMirror(
      identity,
      nodeId,
      () => createFile(db, createArgs),
      () => createFileRemote(db, createArgs),
    );
    respondJson(res, 201, f);
  } catch (err) {
    if (handleFileContentError(res, err)) return;
    respondError(res, `POST /nodes/${nodeId}/files`, err);
  }
}

// Record+remote move. On the central server getMirrorPath is null, so
// moveFile's local disk step no-ops by design -- the device that owns the
// mirror applies its own disk step (agent front door / watcher pairing).
function fileNotFound(fileId: string): ApiError {
  return new ApiError(404, "FILE_NOT_FOUND", "file not found", { fileId });
}

// Opens the node a file mutation is authorized against: the file's own node,
// never just the one the URL names, or a caller could reach a file on a hidden
// node through a node it can see. A file on a hidden node answers exactly like
// an unknown one. allowMissing keeps a row-less file on the URL's node, so a
// retried delete still reaches its replay branch.
async function openFileOwnerNode(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  urlNodeId: string,
  fileId: string,
  opts: { allowMissing?: boolean } = {},
): Promise<{ db: DbClient; ownerNodeId: string } | null> {
  const db = await openWritableNode(req, res, identity, urlNodeId, guardFileWrite);
  if (!db) return null;
  const r = await db.execute({ sql: "SELECT node_id FROM files WHERE id = ?", args: [fileId] });
  if (r.rows.length === 0) {
    if (opts.allowMissing) return { db, ownerNodeId: urlNodeId };
    throw fileNotFound(fileId);
  }
  const ownerNodeId = String(r.rows[0].node_id);
  if (ownerNodeId !== urlNodeId) {
    if (!(await nodeVisibleTo(db, identity, ownerNodeId))) throw fileNotFound(fileId);
    if (!(await guardFileWrite(req, res, identity, ownerNodeId))) return null;
  }
  return { db, ownerNodeId };
}

export async function handleMoveFile(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
  fileId: string,
): Promise<void> {
  const body = await parseJsonBody(req, res, fileMoveSchema);
  if (!body) return;
  try {
    if (body.new_node_id && !(await openWritableNode(req, res, identity, body.new_node_id, guardFileWrite))) return;
    const owner = await openFileOwnerNode(req, res, identity, nodeId, fileId);
    if (!owner) return;
    const { db } = owner;
    const r = await moveFile(db, {
      userId: identity.userId,
      fileId,
      newSection: body.new_section,
      newSubpath: body.new_subpath ?? null,
      newFilename: body.new_filename,
      newNodeId: body.new_node_id,
      confirmed: body.confirmed,
    });
    respondJson(res, 200, r);
  } catch (err) {
    respondError(res, `POST /nodes/${nodeId}/files/${fileId}/move`, err);
  }
}

export async function handleRenameFile(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
  fileId: string,
): Promise<void> {
  const body = await parseJsonBody(req, res, fileRenameSchema);
  if (!body) return;
  try {
    const owner = await openFileOwnerNode(req, res, identity, nodeId, fileId);
    if (!owner) return;
    const { db, ownerNodeId } = owner;
    const r = await byMirror(
      identity,
      ownerNodeId,
      () =>
        renameFile(db, {
          userId: identity.userId,
          fileId,
          newFilename: body.new_filename,
        }),
      () =>
        renameFileRemote(db, {
          userId: identity.userId,
          nodeId: ownerNodeId,
          fileId,
          newFilename: body.new_filename,
        }),
    );
    respondJson(res, 200, r);
  } catch (err) {
    respondError(res, `POST /nodes/${nodeId}/files/${fileId}/rename`, err);
  }
}

export async function handleDeleteFile(
  req: IncomingMessage,
  res: ServerResponse,
  identity: RequestIdentity,
  nodeId: string,
  fileId: string,
  url: URL,
): Promise<void> {
  const confirmed = url.searchParams.get("confirmed") === "true";
  try {
    const owner = await openFileOwnerNode(req, res, identity, nodeId, fileId, { allowMissing: true });
    if (!owner) return;
    const { db, ownerNodeId } = owner;
    const r = await byMirror(
      identity,
      ownerNodeId,
      () =>
        deleteFile(db, {
          userId: identity.userId,
          fileId,
          mode: "complete",
          confirmed,
        }),
      () =>
        deleteFileRemote(db, {
          userId: identity.userId,
          nodeId: ownerNodeId,
          fileId,
          mode: "complete",
          confirmed,
        }),
    );
    respondJson(res, 200, r);
  } catch (err) {
    // The domain's unknown-file throw, past the replay branch.
    const unknownFile = err instanceof Error && err.message === `File ${fileId} not found`;
    respondError(res, `DELETE /nodes/${nodeId}/files/${fileId}`, unknownFile ? fileNotFound(fileId) : err);
  }
}
