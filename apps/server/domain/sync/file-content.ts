// Path-based read/write of file content inside a node's local mirror.
// Serves both tracked and untracked files (it only resolves a mirror-relative
// path to disk; registration is a separate concern).
// writeFileContent is local-only: it writes the mirror file and never pushes
// -- the sync run / statusScan picks up the change as a push candidate.
// createFile registers + pushes immediately via storeFile when a remote is
// routed (a new tracked file needs a remote binding to push). A local-only
// workspace (no remote configured at all, #201/#280) has nowhere to push to
// -- createFile falls back to registerLocalFile there instead of failing
// after the bytes are already on disk; the deliberate push stays available
// later via portuni_store/a sync run, same as any other registered-only
// file. Conflict detection on writeFileContent compares the on-disk sha256
// against the caller's baseVersion so a concurrent terminal-agent edit is
// never silently clobbered.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { DbClient } from "../../infra/db.js";
import { getMirrorPath } from "./mirror-registry.js";
import { mimeFor, storeFile, registerLocalFile } from "./engine.js";
import { resolveNodeInfo } from "./node-info.js";
import { resolveRemote } from "./routing.js";
import { sha256Buffer } from "./hash.js";
import { safeMirrorJoin, type Section } from "./remote-path.js";
import { withPathLock } from "./path-lock.js";
import type { ErrorParams } from "../../shared/error-codes.js";

// These values go over the wire unchanged from the central server to a
// team-workspace sync agent, and agents of older versions branch on them
// (engine-central.ts on EXISTS/CONFLICT, agent-transport.ts on NOT_FOUND,
// INVALID_PATH, NO_REMOTE, NOT_EDITABLE; the web on CONFLICT/NO_PREVIEW):
// never rename one. Each is a member of shared/error-codes.ts.
export type FileContentErrorCode =
  | "NO_MIRROR"
  | "NO_REMOTE"
  | "NOT_FOUND"
  | "NOT_EDITABLE"
  | "CONFLICT"
  | "EXISTS"
  | "INVALID_PATH"
  // A .showtime bundle that is not a zip or carries no preview.html.
  | "NO_PREVIEW";

export class FileContentError extends Error {
  constructor(
    message: string,
    readonly code: FileContentErrorCode,
    readonly currentVersion?: string,
    readonly params?: ErrorParams,
  ) {
    super(message);
    this.name = "FileContentError";
  }
}

// Editable = text-ish. Unknown extension (null mime) is treated as text so
// .mdx/.yaml/.toml open; known binary types are rejected. A NUL byte in the
// bytes is a hard binary signal even if the extension lied. Shared with
// file-content-remote.ts.
export function isEditableMime(mime: string | null): boolean {
  if (mime === null) return true;
  if (mime.startsWith("text/")) return true;
  if (mime === "application/json") return true;
  return false;
}

export function fileNotFoundError(relPath: string): FileContentError {
  return new FileContentError(`file not found: ${relPath}`, "NOT_FOUND", undefined, { path: relPath });
}

export function notEditableTextError(relPath: string): FileContentError {
  return new FileContentError(`file is not editable text: ${relPath}`, "NOT_EDITABLE", undefined, { path: relPath });
}

// The editor-facing answer for bytes just read, from the mirror
// (readFileContent) or the remote (readFileContentRemote).
export function editableTextContent<L extends string | null>(
  buf: Buffer,
  relPath: string,
  filename: string,
  mime: string | null,
  localPath: L,
): { content: string; version: string; filename: string; mime_type: string | null; local_path: L } {
  if (!isEditableMime(mime) || buf.includes(0)) throw notEditableTextError(relPath);
  return {
    content: buf.toString("utf8"),
    version: sha256Buffer(buf),
    filename,
    mime_type: mime,
    local_path: localPath,
  };
}

export function resolveMirrorAbs(mirrorRoot: string, relPath: string): string {
  const segments = relPath.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new FileContentError("empty path", "INVALID_PATH");
  }
  try {
    return safeMirrorJoin(mirrorRoot, ...segments);
  } catch {
    throw new FileContentError(`invalid path: ${relPath}`, "INVALID_PATH", undefined, { path: relPath });
  }
}

export async function readFileContent(
  _db: DbClient | null,
  a: { userId: string; nodeId: string; relPath: string },
): Promise<{
  content: string;
  version: string;
  filename: string;
  mime_type: string | null;
  local_path: string;
}> {
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);
  if (!mirrorRoot) throw new FileContentError("node has no local mirror", "NO_MIRROR");
  const abs = resolveMirrorAbs(mirrorRoot, a.relPath);
  const filename = basename(abs);
  const mime = mimeFor(filename);

  let buf: Buffer;
  try {
    buf = await readFile(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw fileNotFoundError(a.relPath);
    throw e;
  }
  return editableTextContent(buf, a.relPath, filename, mime, abs);
}

// The version alone (the sha256 of the mirror copy), for the open-file
// poll (client traffic contract, rule 5): no content on the wire.
export async function readFileVersion(a: { userId: string; nodeId: string; relPath: string }): Promise<string> {
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);
  if (!mirrorRoot) throw new FileContentError("node has no local mirror", "NO_MIRROR");
  const abs = resolveMirrorAbs(mirrorRoot, a.relPath);
  try {
    return sha256Buffer(await readFile(abs));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw fileNotFoundError(a.relPath);
    throw e;
  }
}

export async function writeFileContent(
  _db: DbClient | null,
  a: {
    userId: string;
    nodeId: string;
    relPath: string;
    content: string;
    baseVersion?: string;
    force?: boolean;
  },
): Promise<{ version: string }> {
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);
  if (!mirrorRoot) throw new FileContentError("node has no local mirror", "NO_MIRROR");
  const abs = resolveMirrorAbs(mirrorRoot, a.relPath);

  // Serialized per local path (#277 finding 3/4's shared coordinator): the
  // conflict check above and the write below must be atomic against any
  // other writer of this same path (a concurrent save, a pull, a push) or
  // an edit landing in the gap is either silently lost or silently
  // clobbers a change the CONFLICT check was meant to catch.
  return withPathLock(abs, async () => {
    if (a.baseVersion && !a.force) {
      let current: Buffer | null = null;
      try {
        current = await readFile(abs);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      if (current) {
        const currentVersion = sha256Buffer(current);
        if (currentVersion !== a.baseVersion) {
          throw new FileContentError(
            "file changed on disk since it was opened",
            "CONFLICT",
            currentVersion,
          );
        }
      }
    }

    await mkdir(dirname(abs), { recursive: true });
    const bytes = Buffer.from(a.content, "utf8");
    await writeFile(abs, bytes);
    return { version: sha256Buffer(bytes) };
  });
}

export async function createFile(
  db: DbClient,
  a: {
    userId: string;
    nodeId: string;
    filename: string;
    section?: Section;
    subpath?: string | null;
    content?: string;
  },
): Promise<{
  id: string;
  filename: string;
  status: string;
  description: string | null;
  local_path: string;
  relative_path: string;
  mime_type: string | null;
}> {
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);
  if (!mirrorRoot) throw new FileContentError("node has no local mirror", "NO_MIRROR");
  const section: Section = a.section ?? "wip";
  const fn = a.filename;
  if (!fn || fn.includes("/") || fn.includes("\\") || fn.includes("\0") || fn === "." || fn === "..") {
    throw new FileContentError(`invalid filename: ${a.filename}`, "INVALID_PATH", undefined, { filename: a.filename });
  }
  const subSegs = a.subpath ? a.subpath.split("/").filter((s) => s.length > 0) : [];
  let abs: string;
  try {
    abs = safeMirrorJoin(mirrorRoot, section, ...subSegs, fn);
  } catch {
    throw new FileContentError("invalid path", "INVALID_PATH");
  }

  // Refuse to clobber an existing file. The check and the write it gates are
  // serialized per path for the same reason writeFileContent's are: two
  // concurrent creates of the same filename would otherwise both observe
  // ENOENT and the second would silently overwrite the first. Deliberately
  // scoped to these two steps only -- storeFile below takes the same lock
  // for its own push, and withPathLock is not reentrant.
  await withPathLock(abs, async () => {
    try {
      await readFile(abs);
      throw new FileContentError(`file already exists: ${fn}`, "EXISTS", undefined, { filename: fn });
    } catch (e) {
      if (e instanceof FileContentError) throw e;
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }

    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, Buffer.from(a.content ?? "", "utf8"));
  });

  // Register + push when a remote is routed -- storeFile detects the file is
  // already inside the mirror (subpathFromMirror) and skips the copy,
  // uploads, and upserts the row. A local-only workspace (no remote routed
  // at all) has nothing to push to: storeFile would throw ROUTING_GUIDANCE
  // AFTER the bytes above are already on disk, so this checks first and
  // falls back to registerLocalFile (record-only, matching the watcher's own
  // auto-registration) instead of reporting a failure for a create that, on
  // disk, already succeeded (#280 finding 12).
  const info = await resolveNodeInfo(db, a.nodeId);
  const remoteName = await resolveRemote(db, info.nodeType, info.orgSyncKey);
  const stored = remoteName
    ? await storeFile(db, {
        userId: a.userId,
        nodeId: a.nodeId,
        localPath: abs,
        status: section === "outputs" ? "output" : "wip",
      })
    : await registerLocalFile(db, {
        userId: a.userId,
        nodeId: a.nodeId,
        localPath: abs,
        status: section === "outputs" ? "output" : "wip",
      });

  const relative_path = abs.startsWith(mirrorRoot + "/")
    ? abs.slice(mirrorRoot.length + 1)
    : [section, ...subSegs, fn].join("/");
  return {
    id: stored.file_id,
    filename: fn,
    status: section === "outputs" ? "output" : "wip",
    description: null,
    local_path: abs,
    relative_path,
    mime_type: mimeFor(fn),
  };
}
