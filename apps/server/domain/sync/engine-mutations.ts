// File-level mutations: moveFile, renameFolder, adoptFiles, deleteFile,
// deleteFiles.
//
// All four are confirm-first or dry-run-first because they touch
// remote + local + DB and the failure modes are subtle. They return
// "repair_needed" results rather than throwing when partial state is left
// behind, so callers can surface useful guidance.
//
// Split off from engine.ts so the read paths (storeFile, pullFile,
// statusScan) stay in one focused file and the destructive operations
// live in another.

import { publishNodeChange } from "../../infra/change-feed.js";
import { mkdir, rename as fsRename } from "node:fs/promises";
import { dirname } from "node:path";
import type { DbClient, InStatement, InValue } from "../../infra/db.js";
import type { FileRef } from "./types.js";
import { assertRemoteCapable } from "./types.js";
import { isLocalWorkspace } from "../../infra/server-config.js";
import { ulid } from "ulid";
import { getAdapter } from "./adapter-cache.js";
import { resolveRemote } from "./routing.js";
import { removeLocalCopyAndState } from "./local-cleanup.js";
import { getMirrorPath } from "./mirror-registry.js";
import {
  enqueuePendingOp,
  completePendingOp,
  failPendingOp,
  markPendingMoveSourceCopied,
} from "./pending-ops.js";
import { relocateRemoteObject, writeRelocatedRecord } from "./file-relocation.js";
import {
  buildNodeRoot,
  buildRemotePath,
  deriveLocalPath,
  assertSafeRelativePath,
  pathPrefixCondition,
  RemotePathError,
  type Section,
} from "./remote-path.js";
import { resolveNodeInfo } from "./node-info.js";

export type OpStatus = "ok" | "repair_needed";
export interface OpResult {
  status: OpStatus;
  detail: Record<string, unknown>;
  repair_hint?: string;
}

// --- moveFile ---

export interface MoveFileArgs {
  userId: string;
  fileId: string;
  newSubpath?: string | null;
  newSection?: Section;
  newNodeId?: string;
  // Rename as part of the move (one adapter.rename covers both). Used by the
  // watcher's on-disk mv detection, where the new path may carry a new name.
  newFilename?: string;
  confirmed?: boolean;
}

export interface MoveFilePreview {
  requires_confirmation: true;
  preview: {
    file_id: string;
    filename: string;
    // null on a local workspace, which has no remote (#310).
    old_remote_name: string | null;
    old_remote_path: string;
    new_remote_name: string | null;
    new_remote_path: string;
    old_local_path: string | null;
    new_local_path: string | null;
    cross_node: boolean;
    cross_remote: boolean;
  };
  next_call: string;
}

export interface MoveFileSuccess extends OpResult {
  file_id: string;
  new_remote_name: string | null;
  new_remote_path: string;
  new_local_path: string | null;
  moved_at: string;
}

// Section is the FIRST path segment after the node root
// (org/<type-plural>/<node-key>/<section>/... or org/<section>/... for
// organizations). A substring match would misread wip/sub/outputs/x as
// "outputs". Segment 1 is checked first: for non-org nodes it is the type
// plural (never a section name), so the check falls through to segment 3
// unambiguously.
function inferSectionFromPath(p: string): Section {
  const parts = p.split("/");
  for (const idx of [1, 3]) {
    const seg = parts[idx];
    if (seg === "outputs" || seg === "resources" || seg === "wip") {
      return seg;
    }
  }
  return "wip";
}

export async function moveFile(
  db: DbClient,
  a: MoveFileArgs,
): Promise<MoveFilePreview | MoveFileSuccess> {
  const row = await db.execute({
    sql: "SELECT id, node_id, filename, remote_name, remote_path FROM files WHERE id = ?",
    args: [a.fileId],
  });
  if (row.rows.length === 0) throw new Error(`File ${a.fileId} not found`);
  const fr = row.rows[0];
  // A local workspace has no remote (#310): whatever remote_name a legacy
  // row still carries is ignored, the move is the local copy plus the row,
  // and the row comes out with remote_name cleared.
  const localOnly = isLocalWorkspace();
  const oldRemoteName = localOnly ? null : (fr.remote_name as string | null);
  const oldRemotePath = fr.remote_path as string | null;
  if (!oldRemotePath || (!localOnly && !oldRemoteName)) {
    throw new Error(`File ${a.fileId} has no remote binding`);
  }

  const targetNodeId = a.newNodeId ?? (fr.node_id as string);
  const newInfo = await resolveNodeInfo(db, targetNodeId);
  const newRemoteName = await resolveRemote(db, newInfo.nodeType, newInfo.orgSyncKey);
  if (!localOnly && !newRemoteName) throw new Error(`No remote for target node`);
  const filename = (a.newFilename ?? (fr.filename as string)).normalize("NFC");
  const newRemotePath = buildRemotePath({
    ...newInfo,
    section: a.newSection ?? inferSectionFromPath(oldRemotePath),
    subpath: a.newSubpath ?? null,
    filename,
  });

  const oldMirrorRoot = await getMirrorPath(a.userId, fr.node_id as string);
  const oldInfo = await resolveNodeInfo(db, fr.node_id as string);
  const oldLocalPath = oldMirrorRoot
    ? (() => {
        try {
          return deriveLocalPath({
            mirrorRoot: oldMirrorRoot,
            nodeRoot: buildNodeRoot(oldInfo),
            remotePath: oldRemotePath,
          });
        } catch {
          return null;
        }
      })()
    : null;
  const newMirrorRoot = await getMirrorPath(a.userId, targetNodeId);
  const newLocalPath = newMirrorRoot
    ? (() => {
        try {
          return deriveLocalPath({
            mirrorRoot: newMirrorRoot,
            nodeRoot: buildNodeRoot(newInfo),
            remotePath: newRemotePath,
          });
        } catch {
          return null;
        }
      })()
    : null;

  const crossNode = targetNodeId !== (fr.node_id as string);
  const crossRemote = newRemoteName !== oldRemoteName;

  if (!a.confirmed) {
    return {
      requires_confirmation: true,
      preview: {
        file_id: a.fileId,
        filename,
        old_remote_name: oldRemoteName,
        old_remote_path: oldRemotePath,
        new_remote_name: newRemoteName,
        new_remote_path: newRemotePath,
        old_local_path: oldLocalPath,
        new_local_path: newLocalPath,
        cross_node: crossNode,
        cross_remote: crossRemote,
      },
      next_call: "portuni_move_file with confirmed: true",
    };
  }

  // The remote object has already moved once step 1 succeeds, local outcome
  // notwithstanding -- another device (or this one, on retry) must not
  // adopt/push back the copy left at the old local path. Both the
  // local-phase-failure branch and the success branch call this with the
  // same detail shape (matchDeleteTombstones reads node_id/old_remote_path),
  // `extra` only carries the failure-branch's local_error.
  async function writeMoveTombstone(now: string, extra?: Record<string, unknown>): Promise<void> {
    await db.execute({
      sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
            VALUES (?, ?, 'sync_move', 'file', ?, ?, ?)`,
      args: [
        ulid(),
        a.userId,
        a.fileId,
        JSON.stringify({
          node_id: fr.node_id as string,
          old_remote_path: oldRemotePath,
          old: {
            remote_name: oldRemoteName,
            remote_path: oldRemotePath,
            local_path: oldLocalPath,
          },
          new: {
            remote_name: newRemoteName,
            remote_path: newRemotePath,
            local_path: newLocalPath,
          },
          cross_node: crossNode,
          cross_remote: crossRemote,
          ...extra,
        }),
        now,
      ],
    });
    publishNodeChange(fr.node_id as string, "files");
  }

  if (localOnly) return moveFileLocalOnly();

  // Record the intent before the first side effect (Task 6): if the remote
  // step below throws, the op stays pending and the next sync run's retry
  // finishes it idempotently instead of leaving a silent half-move.
  const pendingOpId = await enqueuePendingOp(db, {
    userId: a.userId,
    nodeId: fr.node_id as string,
    fileId: a.fileId,
    payload: {
      op: "move",
      from_remote_name: oldRemoteName!,
      from_remote_path: oldRemotePath,
      to_remote_name: newRemoteName!,
      to_remote_path: newRemotePath,
      to_node_id: targetNodeId,
      filename,
    },
  });

  // Best-effort ordered execution.
  // 1. Remote move. Track which sub-step failed: in the cross-remote copy
  // the destination put can succeed before the source delete fails, and
  // then "No state changed" would be a lie -- the file exists on BOTH
  // remotes and the user must clean up the source copy. Stat both sides
  // first (relocateRemoteObject) so a retry after a previous partial
  // success -- the object already sitting at newRemotePath -- is recognized
  // as done instead of failing on a source that no longer exists.
  // Object property, not a bare `let`: the mutation happens inside the
  // callback passed to relocateRemoteObject, and TS's control-flow
  // narrowing does not follow closure writes back to a plain outer `let`
  // (it would otherwise "remember" the initializer literal at the read
  // below and refuse to compile the delete_source comparison).
  const remoteProgress: { subStep: "copy" | "delete_source" } = { subStep: "copy" };
  let alreadyAtTarget = false;
  try {
    const outcome = await relocateRemoteObject(
      db,
      {
        fromRemoteName: oldRemoteName!,
        fromRemotePath: oldRemotePath,
        toRemoteName: newRemoteName!,
        toRemotePath: newRemotePath,
      },
      (phase) => {
        remoteProgress.subStep = phase;
      },
    );
    alreadyAtTarget = outcome.status === "already_at_target";
  } catch (e) {
    const copied = remoteProgress.subStep === "delete_source";
    // Record WHICH step got as far as landing before failing: the retry
    // queue otherwise sees source and destination both present and refuses
    // to guess which one is its own copy, so the op can never complete.
    if (copied) await markPendingMoveSourceCopied(db, pendingOpId);
    await failPendingOp(db, pendingOpId, (e as Error).message);
    return {
      status: "repair_needed",
      file_id: a.fileId,
      new_remote_name: newRemoteName,
      new_remote_path: newRemotePath,
      new_local_path: newLocalPath,
      moved_at: new Date().toISOString(),
      detail: {
        phase: "remote",
        sub_step: remoteProgress.subStep,
        error: (e as Error).message,
        old_remote_path: oldRemotePath,
        new_remote_path: newRemotePath,
      },
      repair_hint: copied
        ? `The file was copied to ${newRemoteName}:${newRemotePath}, but deleting the source copy at ${oldRemoteName}:${oldRemotePath} failed. The DB still tracks the source. The next sync run retries this automatically and finishes by removing the source copy; delete it manually only if that keeps failing.`
        : "Remote move failed. No state changed. Retry the tool; if it still fails, inspect the remote manually.",
    };
  }

  // 2. Local move.
  let localDone = false;
  if (oldLocalPath && newLocalPath && oldLocalPath !== newLocalPath) {
    try {
      await mkdir(dirname(newLocalPath), { recursive: true });
      await fsRename(oldLocalPath, newLocalPath);
      localDone = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        // No local copy to move -- nothing was done locally; report that
        // honestly instead of pretending the move happened.
        localDone = false;
      } else {
        const now = new Date().toISOString();
        await writeRelocatedRecord(db, {
          fileId: a.fileId,
          nodeId: targetNodeId,
          newRemotePath,
          updateSql: `UPDATE files SET remote_name = ?, remote_path = ?, node_id = ?, filename = ?, updated_at = ? WHERE id = ?`,
          updateArgs: [newRemoteName, newRemotePath, targetNodeId, filename, now],
        });
        await db.execute({
          sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
                VALUES (?, ?, 'sync_move_partial', 'file', ?, ?, ?)`,
          args: [
            ulid(),
            a.userId,
            a.fileId,
            JSON.stringify({
              remote_ok: true,
              local_error: (e as Error).message,
              old_local_path: oldLocalPath,
              new_local_path: newLocalPath,
            }),
            now,
          ],
        });
        publishNodeChange(fr.node_id as string, "files");
        publishNodeChange(targetNodeId, "files");
        // Write the regular sync_move tombstone too, alongside
        // sync_move_partial, so matchDeleteTombstones picks it up.
        await writeMoveTombstone(now, { local_error: (e as Error).message });
        // The remote object and the DB row are both already at the new
        // location -- only the local copy is stale, and that is the
        // tombstone's job to clean up, not the retry's.
        await completePendingOp(db, pendingOpId);
        return {
          status: "repair_needed",
          file_id: a.fileId,
          new_remote_name: newRemoteName,
          new_remote_path: newRemotePath,
          new_local_path: newLocalPath,
          moved_at: now,
          detail: {
            phase: "local",
            remote_already_moved: true,
            already_at_target: alreadyAtTarget,
            error: (e as Error).message,
            old_local_path: oldLocalPath,
            new_local_path: newLocalPath,
          },
          repair_hint:
            "Remote is already at new path; local file could not be moved. Move or copy the local file manually, or run portuni_pull { file_id } to re-download.",
        };
      }
    }
  }

  // 3. DB update.
  const now = new Date().toISOString();
  await writeRelocatedRecord(db, {
    fileId: a.fileId,
    nodeId: targetNodeId,
    newRemotePath,
    updateSql: `UPDATE files SET remote_name = ?, remote_path = ?, node_id = ?, filename = ?, updated_at = ? WHERE id = ?`,
    updateArgs: [newRemoteName, newRemotePath, targetNodeId, filename, now],
  });

  await writeMoveTombstone(now);
  await completePendingOp(db, pendingOpId);

  return {
    status: "ok",
    file_id: a.fileId,
    new_remote_name: newRemoteName,
    new_remote_path: newRemotePath,
    new_local_path: newLocalPath,
    moved_at: now,
    detail: { remote_done: true, local_done: localDone, already_at_target: alreadyAtTarget },
  };

  // The local-workspace move: no remote object, no pending op (the retry
  // queue only ever runs from a sync run, which a local workspace refuses).
  // A failed local rename is a plain error here -- nothing else has changed
  // yet, so there is no half-state to report as repair_needed.
  async function moveFileLocalOnly(): Promise<MoveFileSuccess> {
    let localDone = false;
    if (oldLocalPath && newLocalPath && oldLocalPath !== newLocalPath) {
      try {
        await mkdir(dirname(newLocalPath), { recursive: true });
        await fsRename(oldLocalPath, newLocalPath);
        localDone = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const now = new Date().toISOString();
    await writeRelocatedRecord(db, {
      fileId: a.fileId,
      nodeId: targetNodeId,
      newRemotePath,
      updateSql: `UPDATE files SET remote_name = NULL, remote_path = ?, node_id = ?, filename = ?, updated_at = ? WHERE id = ?`,
      updateArgs: [newRemotePath, targetNodeId, filename, now],
    });
    await writeMoveTombstone(now);
    return {
      status: "ok",
      file_id: a.fileId,
      new_remote_name: null,
      new_remote_path: newRemotePath,
      new_local_path: newLocalPath,
      moved_at: now,
      detail: { remote_done: false, local_done: localDone, already_at_target: false },
    };
  }
}

// --- renameFolder ---

export interface RenameFolderArgs {
  userId: string;
  nodeId: string;
  oldPrefix: string;
  newPrefix: string;
  dryRun?: boolean;
  // Bound how many files one apply call actually touches on the remote
  // (default DEFAULT_RENAME_FOLDER_LIMIT). Re-running the same call with
  // the same old_prefix/new_prefix picks up where it left off for free:
  // an already-renamed file's remote_path no longer matches old_prefix, so
  // the next call's SELECT simply does not see it again. Preview
  // (dry_run) is unbounded -- it is one DB query, no remote work.
  limit?: number;
}

export type RenameFolderResult =
  | {
      type: "preview";
      files: Array<{
        file_id: string;
        filename: string;
        old_remote_path: string;
        new_remote_path: string;
        old_local_path: string | null;
        new_local_path: string | null;
      }>;
    }
  | {
      type: "applied";
      renamed: number;
      failed: number;
      files: Array<{
        file_id: string;
        status: "ok" | "repair_needed";
        old_remote_path: string;
        new_remote_path: string;
        error?: string;
        already_at_target?: boolean;
      }>;
      // Files matched by old_prefix beyond this call's limit, still to be
      // renamed by a follow-up call.
      remaining: number;
      next_call?: string;
    };

const DEFAULT_RENAME_FOLDER_LIMIT = 20;

export async function renameFolder(
  db: DbClient,
  a: RenameFolderArgs,
): Promise<RenameFolderResult> {
  const info = await resolveNodeInfo(db, a.nodeId);
  const nodeRoot = buildNodeRoot(info);
  // Both prefixes are caller-supplied and end up concatenated into LIKE
  // queries plus path replacements — reject "../"/absolute segments here
  // so a malicious rename can't reach files outside this node subtree.
  assertSafeRelativePath(a.oldPrefix, "renameFolder.oldPrefix");
  assertSafeRelativePath(a.newPrefix, "renameFolder.newPrefix");
  const oldAbs = `${nodeRoot}/${a.oldPrefix}`;
  const newAbs = `${nodeRoot}/${a.newPrefix}`;
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);

  // Exact folder match: "_" (common in folder names) must not match any
  // character (wip/my_notes vs wip/myXnotes), and wip/draft must not pick up
  // a separate wip/DRAFT folder and "rename" those rows to themselves.
  const under = pathPrefixCondition("remote_path", oldAbs);
  const rows = await db.execute({
    sql: `SELECT id, filename, remote_name, remote_path FROM files WHERE node_id = ? AND ${under.sql} ORDER BY remote_path`,
    args: [a.nodeId, ...under.args],
  });
  // A local workspace renames the local copies and the rows only (#310);
  // a legacy row's remote_name is ignored, never dialled.
  const localOnly = isLocalWorkspace();
  const affected = rows.rows.map((r) => {
    const oldRemote = r.remote_path as string;
    const newRemote = `${newAbs}${oldRemote.slice(oldAbs.length)}`;
    return {
      file_id: r.id as string,
      filename: r.filename as string,
      remote_name: localOnly ? null : (r.remote_name as string | null),
      old_remote_path: oldRemote,
      new_remote_path: newRemote,
      old_local_path: mirrorRoot
        ? (() => {
            try {
              return deriveLocalPath({ mirrorRoot, nodeRoot, remotePath: oldRemote });
            } catch {
              return null;
            }
          })()
        : null,
      new_local_path: mirrorRoot
        ? (() => {
            try {
              return deriveLocalPath({ mirrorRoot, nodeRoot, remotePath: newRemote });
            } catch {
              return null;
            }
          })()
        : null,
    };
  });

  if (a.dryRun !== false) {
    return {
      type: "preview",
      files: affected.map(
        ({ file_id, filename, old_remote_path, new_remote_path, old_local_path, new_local_path }) => ({
          file_id,
          filename,
          old_remote_path,
          new_remote_path,
          old_local_path,
          new_local_path,
        }),
      ),
    };
  }

  const results: Array<{
    file_id: string;
    status: "ok" | "repair_needed";
    old_remote_path: string;
    new_remote_path: string;
    error?: string;
    already_at_target?: boolean;
  }> = [];
  const now = new Date().toISOString();
  const limit = Math.max(0, a.limit ?? DEFAULT_RENAME_FOLDER_LIMIT);
  const toProcess = affected.slice(0, limit);
  const remaining = affected.length - toProcess.length;

  // The remote object has already moved once adapter.rename succeeds, local
  // outcome notwithstanding -- another device (or this one, on a missed
  // watcher event) must not adopt/push back the copy left at the old local
  // path. One sync_rename tombstone per successfully-renamed file, matched
  // by matchDeleteTombstones same as sync_move.
  async function writeRenameTombstone(f: (typeof affected)[number]): Promise<void> {
    await db.execute({
      sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
            VALUES (?, ?, 'sync_rename', 'file', ?, ?, ?)`,
      args: [
        ulid(),
        a.userId,
        f.file_id,
        JSON.stringify({
          node_id: a.nodeId,
          old_remote_path: f.old_remote_path,
          new_remote_path: f.new_remote_path,
          via: "rename_folder",
        }),
        now,
      ],
    });
    publishNodeChange(a.nodeId, "files");
  }

  for (const f of toProcess) {
    if (f.remote_name === null && !localOnly) {
      results.push({
        file_id: f.file_id,
        status: "repair_needed",
        old_remote_path: f.old_remote_path,
        new_remote_path: f.new_remote_path,
        error: `File ${f.file_id} has no remote binding`,
      });
      continue;
    }
    const pendingOpId = localOnly
      ? null
      : await enqueuePendingOp(db, {
          userId: a.userId,
          nodeId: a.nodeId,
          fileId: f.file_id,
          payload: {
            op: "move",
            from_remote_name: f.remote_name!,
            from_remote_path: f.old_remote_path,
            to_remote_name: f.remote_name!,
            to_remote_path: f.new_remote_path,
            to_node_id: a.nodeId,
            filename: f.filename,
          },
        });
    try {
      // Stat both sides first: an object already at new_remote_path (a
      // previous call that timed out client-side but landed server-side)
      // is done, not a failure to retry.
      const outcome = localOnly
        ? { status: "moved" as const }
        : await relocateRemoteObject(db, {
            fromRemoteName: f.remote_name!,
            fromRemotePath: f.old_remote_path,
            toRemoteName: f.remote_name!,
            toRemotePath: f.new_remote_path,
          });
      const alreadyAtTarget = outcome.status === "already_at_target";
      if (f.old_local_path && f.new_local_path) {
        try {
          await mkdir(dirname(f.new_local_path), { recursive: true });
          await fsRename(f.old_local_path, f.new_local_path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            await writeRelocatedRecord(db, {
              fileId: f.file_id,
              nodeId: a.nodeId,
              newRemotePath: f.new_remote_path,
              updateSql: "UPDATE files SET remote_path = ?, updated_at = ? WHERE id = ?",
              updateArgs: [f.new_remote_path, now],
            });
            await writeRenameTombstone(f);
            if (pendingOpId) await completePendingOp(db, pendingOpId);
            results.push({
              file_id: f.file_id,
              status: "repair_needed",
              old_remote_path: f.old_remote_path,
              new_remote_path: f.new_remote_path,
              error: `local: ${(e as Error).message}`,
              already_at_target: alreadyAtTarget,
            });
            continue;
          }
        }
      }
      await writeRelocatedRecord(db, {
        fileId: f.file_id,
        nodeId: a.nodeId,
        newRemotePath: f.new_remote_path,
        updateSql: "UPDATE files SET remote_path = ?, updated_at = ? WHERE id = ?",
        updateArgs: [f.new_remote_path, now],
      });
      await writeRenameTombstone(f);
      if (pendingOpId) await completePendingOp(db, pendingOpId);
      results.push({
        file_id: f.file_id,
        status: "ok",
        old_remote_path: f.old_remote_path,
        new_remote_path: f.new_remote_path,
        already_at_target: alreadyAtTarget,
      });
    } catch (e) {
      if (pendingOpId) await failPendingOp(db, pendingOpId, (e as Error).message);
      results.push({
        file_id: f.file_id,
        status: "repair_needed",
        old_remote_path: f.old_remote_path,
        new_remote_path: f.new_remote_path,
        error: `${localOnly ? "local" : "remote"}: ${(e as Error).message}`,
      });
    }
  }

  await db.execute({
    sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
          VALUES (?, ?, 'sync_rename_folder', 'node', ?, ?, ?)`,
    args: [
      ulid(),
      a.userId,
      a.nodeId,
      JSON.stringify({ old_prefix: a.oldPrefix, new_prefix: a.newPrefix, remaining, results }),
      now,
    ],
  });
  publishNodeChange(a.nodeId, "files");

  return {
    type: "applied",
    renamed: results.filter((r) => r.status === "ok").length,
    failed: results.filter((r) => r.status === "repair_needed").length,
    files: results,
    remaining,
    ...(remaining > 0
      ? {
          next_call:
            "Call portuni_rename_folder again with the same node_id/old_prefix/new_prefix (dry_run: false): already-renamed files no longer match old_prefix and are skipped automatically.",
        }
      : {}),
  };
}

// --- adoptFiles (remote-only: register untracked remote paths) ---

export interface AdoptFilesArgs {
  userId: string;
  nodeId: string;
  paths: string[];
  status?: "wip" | "output";
  // Remote metadata the caller already has, keyed by remote path. remoteSweep
  // holds a full FileRef for every path it passes here -- it just came out of
  // the listing -- and without this adoptFiles re-fetched the same hash and
  // native flag with one adapter.stat() per file. On Drive that is an HTTPS
  // round trip each. A path absent from the map still gets stat()ed, so
  // callers with only paths (portuni_adopt_files) are unaffected.
  refs?: ReadonlyMap<string, FileRef>;
}

export interface AdoptFilesResult {
  adopted: Array<{
    file_id: string;
    remote_path: string;
    filename: string;
    hash: string | null;
  }>;
  skipped: Array<{ remote_path: string; reason: string }>;
}

export async function adoptFiles(
  db: DbClient,
  a: AdoptFilesArgs,
): Promise<AdoptFilesResult> {
  assertRemoteCapable();
  const info = await resolveNodeInfo(db, a.nodeId);
  const remoteName = await resolveRemote(db, info.nodeType, info.orgSyncKey);
  if (!remoteName) throw new Error(`No remote for node ${a.nodeId}`);
  const adapter = await getAdapter(db, remoteName);
  const nodeRoot = buildNodeRoot(info);
  const nodeRootPrefix = `${nodeRoot}/`;
  const adopted: AdoptFilesResult["adopted"] = [];
  const skipped: AdoptFilesResult["skipped"] = [];
  const auditRows: InStatement[] = [];
  for (const p of a.paths) {
    // Reject paths that would point outside the node's own subtree, or
    // that contain "../" / absolute / control segments. Without this an
    // adopted "remote_path" could later resolve to a local file outside
    // the mirror via deriveLocalPath.
    if (!p.startsWith(nodeRootPrefix)) {
      skipped.push({ remote_path: p, reason: `path is outside node root ${nodeRoot}` });
      continue;
    }
    try {
      assertSafeRelativePath(p.slice(nodeRootPrefix.length), "adoptFiles.path");
    } catch (e) {
      skipped.push({
        remote_path: p,
        reason: e instanceof RemotePathError ? e.message : "invalid path",
      });
      continue;
    }
    // No pre-check SELECT: the INSERT below is ON CONFLICT DO NOTHING
    // RETURNING, so an already-tracked path comes back with zero rows and
    // takes the same "already tracked" skip. The pre-check was one query per
    // file that could only ever agree with the insert -- and it keyed on
    // (node_id, remote_name, remote_path) while the unique index is on
    // (node_id, remote_path), so it actually missed a same-path row adopted
    // under a different remote and let the insert catch it anyway.
    const stat = a.refs?.get(p) ?? (await adapter.stat(p));
    if (!stat) {
      skipped.push({ remote_path: p, reason: "remote file not found" });
      continue;
    }
    const id = ulid();
    const now = new Date().toISOString();
    const filename = p.split("/").pop() ?? p;
    // DO NOTHING + RETURNING: a concurrent adopt/store of the same path
    // between the pre-check above and this INSERT degrades to a skip
    // instead of a duplicate row (idx_files_unique_remote).
    const inserted = await db.execute({
      sql: `INSERT INTO files (id, node_id, filename, status, remote_name, remote_path, remote_file_id, current_remote_hash, is_native_format, last_pushed_by, last_pushed_at, created_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(node_id, remote_path) WHERE remote_path IS NOT NULL
            DO NOTHING
            RETURNING id`,
      args: [
        id,
        a.nodeId,
        filename,
        a.status ?? "wip",
        remoteName,
        p,
        // The backend's own object id, when it reports one (#418) -- what
        // lets a later rename/move/hard delete find this record.
        stat.remote_file_id ?? null,
        stat.hash,
        stat.is_native_format ? 1 : 0,
        a.userId,
        now,
        a.userId,
        now,
        now,
      ],
    });
    if (inserted.rows.length === 0) {
      skipped.push({ remote_path: p, reason: "already tracked" });
      continue;
    }
    auditRows.push({
      sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
            VALUES (?, ?, 'sync_adopt', 'file', ?, ?, ?)`,
      args: [
        ulid(),
        a.userId,
        id,
        JSON.stringify({ remote_name: remoteName, remote_path: p, hash: stat.hash }),
        now,
      ],
    });
    publishNodeChange(a.nodeId, "files");
    adopted.push({ file_id: id, remote_path: p, filename, hash: stat.hash });
  }
  // One batch instead of one round trip per adopted file. Written after the
  // inserts, so an audit row can only exist for a file row that landed.
  if (auditRows.length > 0) {
    for (let i = 0; i < auditRows.length; i += 100) {
      await db.batch(auditRows.slice(i, i + 100), "write");
    }
  }
  return { adopted, skipped };
}

// --- deleteFile (confirm-first; modes: complete | unregister_only) ---

export interface DeleteFileArgs {
  userId: string;
  fileId: string;
  mode?: "complete" | "unregister_only";
  confirmed?: boolean;
}

export interface DeleteFilePreview {
  requires_confirmation: true;
  preview: {
    file_id: string;
    filename: string;
    mode: "complete" | "unregister_only";
    remote_name: string | null;
    remote_path: string | null;
    local_path: string | null;
    will_remove_from: string[];
  };
  next_call: string;
}

export interface DeleteFileSuccess {
  file_id: string;
  mode: "complete" | "unregister_only";
  deleted_at: string;
  status: "ok";
}

export interface DeleteFileRepairNeeded {
  file_id: string;
  mode: "complete";
  status: "repair_needed";
  detail: {
    phase: "remote";
    remote_name: string;
    remote_path: string;
    error: string;
  };
  repair_hint: string;
}

export async function deleteFile(
  db: DbClient,
  a: DeleteFileArgs,
): Promise<DeleteFilePreview | DeleteFileSuccess | DeleteFileRepairNeeded> {
  const r = await db.execute({
    sql: "SELECT id, node_id, filename, remote_name, remote_path, current_remote_hash, is_native_format FROM files WHERE id = ?",
    args: [a.fileId],
  });
  if (r.rows.length === 0) throw new Error(`File ${a.fileId} not found`);
  const f = r.rows[0];
  const mode = a.mode ?? "complete";
  const nodeId = f.node_id as string;
  // A local workspace has no remote (#310): a legacy row's remote_name is
  // ignored and the delete is the local copy plus the row.
  const remoteName = isLocalWorkspace() ? null : (f.remote_name as string | null);
  const remotePath = f.remote_path as string | null;
  const filename = f.filename as string;
  // Identity of the object being deleted, so a retry of a half-finished
  // delete can tell it apart from a different file that has since taken
  // the same remote path (see runDelete in pending-ops.ts).
  const expectedHash = (f.current_remote_hash as string | null) ?? null;
  const expectedRemoteObject = expectedHash !== null || Number(f.is_native_format) === 1;

  let localPath: string | null = null;
  const mirror = await getMirrorPath(a.userId, nodeId);
  if (mirror && remotePath) {
    try {
      const info = await resolveNodeInfo(db, nodeId);
      localPath = deriveLocalPath({
        mirrorRoot: mirror,
        nodeRoot: buildNodeRoot(info),
        remotePath,
      });
    } catch {
      localPath = null;
    }
  }

  if (!a.confirmed) {
    const willRemove: string[] = [];
    if (mode === "complete") {
      if (remoteName && remotePath) willRemove.push("remote");
      if (localPath) willRemove.push("local");
    }
    willRemove.push("portuni");
    return {
      requires_confirmation: true,
      preview: {
        file_id: a.fileId,
        filename,
        mode,
        remote_name: remoteName,
        remote_path: remotePath,
        local_path: localPath,
        will_remove_from: willRemove,
      },
      next_call: "portuni_delete_file with confirmed: true",
    };
  }

  const now = new Date().toISOString();

  let pendingOpId: string | null = null;
  if (mode === "complete" && remoteName && remotePath) {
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
      // Remote delete failed. Do NOT delete the DB row or the local file —
      // that would silently desync state and leave an orphan on the remote
      // with no Portuni record. Surface a repair_needed result instead.
      await failPendingOp(db, pendingOpId, (e as Error).message);
      await db.execute({
        sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
              VALUES (?, ?, 'sync_delete_repair_needed', 'file', ?, ?, ?)`,
        args: [
          ulid(),
          a.userId,
          a.fileId,
          JSON.stringify({
            mode,
            remote_name: remoteName,
            remote_path: remotePath,
            error: (e as Error).message,
          }),
          now,
        ],
      });
      publishNodeChange(nodeId, "files");
      return {
        file_id: a.fileId,
        mode,
        status: "repair_needed",
        detail: {
          phase: "remote",
          remote_name: remoteName,
          remote_path: remotePath,
          error: (e as Error).message,
        },
        repair_hint:
          "Remote delete failed; DB row and local file kept intact. Verify the remote is reachable / authorized, then retry portuni_delete_file.",
      };
    }
  }
  // Local rm runs whenever there is a mirror copy to remove, independent of
  // remoteName/remotePath (#254): a row registered while routing had not
  // resolved (remote_name NULL) never had anything to delete remotely, but
  // still has a local copy sitting in the mirror -- gating this on
  // `remoteName && remotePath` left that copy on disk, where the watcher's
  // backfill sweep re-registered it right after the DB row was removed.
  // Best-effort: the file is just a cached copy. If this fails after the
  // remote already accepted the delete above, the DB row is still removed
  // below (the source of truth is the remote, which is gone) -- but
  // file_state stays intact when the rm did not actually succeed (#275),
  // so the next sync's tombstone cleanup can still recognize and remove
  // the orphan later instead of it being silently re-adopted and pushed
  // back as new content.
  await db.execute({ sql: "DELETE FROM files WHERE id = ?", args: [a.fileId] });
  await removeLocalCopyAndState(mode === "complete" ? localPath : null, a.fileId);

  await db.execute({
    sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
          VALUES (?, ?, 'sync_delete', 'file', ?, ?, ?)`,
    args: [
      ulid(),
      a.userId,
      a.fileId,
      JSON.stringify({
        mode,
        node_id: nodeId,
        remote_name: remoteName,
        remote_path: remotePath,
        local_path: localPath,
        filename,
      }),
      now,
    ],
  });
  publishNodeChange(nodeId, "files");
  // Complete the op only after the tombstone is written -- if the audit
  // insert fails, the op must stay pending so a retry writes the tombstone
  // instead of the delete going unrecorded forever.
  if (pendingOpId) await completePendingOp(db, pendingOpId);

  return { file_id: a.fileId, mode, deleted_at: now, status: "ok" };
}

// --- deleteFiles (batch) ---

export interface DeleteFilesArgs {
  userId: string;
  nodeId: string;
  // Paths relative to the node root ("wip/navrh", "outputs/2026-x"): every
  // file under one of them is selected. A trailing slash is ignored.
  pathPrefixes?: string[];
  // Explicit file ids, unioned with the prefix selection. Ids that do not
  // belong to nodeId are reported as not_found, never deleted.
  fileIds?: string[];
  mode?: "complete" | "unregister_only";
  confirmed?: boolean;
  // Bound how many files one confirmed call deletes (default
  // DEFAULT_DELETE_FILES_LIMIT). A follow-up call with the same selection
  // continues: deleted rows no longer match. Preview is unbounded -- one DB
  // query, no remote work.
  limit?: number;
}

export interface DeleteFilesPreviewEntry {
  file_id: string;
  filename: string;
  remote_path: string | null;
  local_path: string | null;
}

export type DeleteFilesResult =
  | {
      requires_confirmation: true;
      mode: "complete" | "unregister_only";
      count: number;
      files: DeleteFilesPreviewEntry[];
      not_found: string[];
      next_call: string;
    }
  | {
      type: "applied";
      mode: "complete" | "unregister_only";
      deleted: number;
      failed: number;
      files: Array<{
        file_id: string;
        filename: string;
        remote_path: string | null;
        status: "ok" | "repair_needed";
        error?: string;
      }>;
      not_found: string[];
      // Selected files beyond this call's limit, still to be deleted by a
      // follow-up call.
      remaining: number;
      next_call?: string;
    };

const DEFAULT_DELETE_FILES_LIMIT = 50;
// Each deleteFile is a few remote round trips (stat + delete) and DB writes;
// a small pool keeps a 50-file batch well inside a tool-call timeout without
// hammering the remote's rate limit.
const DELETE_FILES_CONCURRENCY = 4;

// One preview and one confirmation for a whole cleanup (a wip/ draft folder,
// a dated outputs/ run): selects by path prefix and/or file id within one
// node, then runs the regular single-file deleteFile per row, so pending ops,
// tombstones and the remote-first ordering are exactly the same.
export async function deleteFiles(db: DbClient, a: DeleteFilesArgs): Promise<DeleteFilesResult> {
  const prefixes = (a.pathPrefixes ?? []).map((p) => p.replace(/\/+$/, ""));
  const fileIds = a.fileIds ?? [];
  if (prefixes.length === 0 && fileIds.length === 0) {
    throw new Error("deleteFiles requires path_prefixes or file_ids");
  }
  for (const p of prefixes) assertSafeRelativePath(p, "deleteFiles.pathPrefix");
  const mode = a.mode ?? "complete";
  const nodeRoot = buildNodeRoot(await resolveNodeInfo(db, a.nodeId));
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);

  const conds: string[] = [];
  const params: InValue[] = [a.nodeId];
  for (const p of prefixes) {
    const c = pathPrefixCondition("remote_path", `${nodeRoot}/${p}`);
    conds.push(c.sql);
    params.push(...c.args);
  }
  if (fileIds.length > 0) {
    conds.push(`id IN (${fileIds.map(() => "?").join(",")})`);
    params.push(...fileIds);
  }
  const rows = await db.execute({
    sql: `SELECT id, filename, remote_path FROM files WHERE node_id = ? AND (${conds.join(" OR ")}) ORDER BY remote_path`,
    args: params,
  });
  const selected: DeleteFilesPreviewEntry[] = rows.rows.map((r) => {
    const remotePath = r.remote_path as string | null;
    let localPath: string | null = null;
    if (mirrorRoot && remotePath) {
      try {
        localPath = deriveLocalPath({ mirrorRoot, nodeRoot, remotePath });
      } catch {
        localPath = null;
      }
    }
    return {
      file_id: r.id as string,
      filename: r.filename as string,
      remote_path: remotePath,
      local_path: localPath,
    };
  });
  const found = new Set(selected.map((f) => f.file_id));
  const notFound = fileIds.filter((id) => !found.has(id));

  if (!a.confirmed) {
    return {
      requires_confirmation: true,
      mode,
      count: selected.length,
      files: selected,
      not_found: notFound,
      next_call: "portuni_delete_files with the same selection and confirmed: true",
    };
  }

  const limit = Math.max(0, a.limit ?? DEFAULT_DELETE_FILES_LIMIT);
  const toProcess = selected.slice(0, limit);
  const remaining = selected.length - toProcess.length;
  const results: Extract<DeleteFilesResult, { type: "applied" }>["files"] = new Array<
    Extract<DeleteFilesResult, { type: "applied" }>["files"][number]
  >(toProcess.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < toProcess.length) {
      const i = next++;
      const f = toProcess[i];
      try {
        const r = await deleteFile(db, { userId: a.userId, fileId: f.file_id, mode, confirmed: true });
        if ("status" in r && r.status === "repair_needed") {
          results[i] = {
            file_id: f.file_id,
            filename: f.filename,
            remote_path: f.remote_path,
            status: "repair_needed",
            error: r.detail.error,
          };
        } else {
          results[i] = { file_id: f.file_id, filename: f.filename, remote_path: f.remote_path, status: "ok" };
        }
      } catch (e) {
        results[i] = {
          file_id: f.file_id,
          filename: f.filename,
          remote_path: f.remote_path,
          status: "repair_needed",
          error: (e as Error).message,
        };
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(DELETE_FILES_CONCURRENCY, toProcess.length) }, () => worker()),
  );

  const deleted = results.filter((r) => r.status === "ok").length;
  return {
    type: "applied",
    mode,
    deleted,
    failed: results.length - deleted,
    files: results,
    not_found: notFound,
    remaining,
    ...(remaining > 0
      ? {
          next_call:
            "Call portuni_delete_files again with the same selection and confirmed: true: deleted files no longer match and are skipped automatically.",
        }
      : {}),
  };
}

// --- renameFile ---

export interface RenameFileArgs {
  userId: string;
  fileId: string;
  newFilename: string;
}

export interface RenameFileResult {
  file_id: string;
  new_filename: string;
  new_remote_path: string;
  new_local_path: string | null;
  renamed_at: string;
  // "repair_needed": the remote object and the DB row are at the new path,
  // but the local mirror copy could not be renamed -- see repair_hint.
  status: "ok" | "repair_needed";
  repair_hint?: string;
}

// Rename just the filename, keeping the file in its current section/subpath
// and node. Computed by swapping the basename of remote_path so the location
// is preserved exactly (unlike moveFile, which is about relocation).
export async function renameFile(
  db: DbClient,
  a: RenameFileArgs,
): Promise<RenameFileResult> {
  const fn = a.newFilename;
  if (
    !fn ||
    fn.includes("/") ||
    fn.includes("\\") ||
    fn.includes("\0") ||
    fn === "." ||
    fn === ".."
  ) {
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
  // A local workspace renames the local copy and the row only (#310).
  const localOnly = isLocalWorkspace();
  const remoteName = localOnly ? null : (f.remote_name as string | null);
  const oldRemotePath = f.remote_path as string | null;
  if (!oldRemotePath || (!localOnly && !remoteName)) {
    throw new Error(`File ${a.fileId} has no remote binding`);
  }
  if (!oldRemotePath.endsWith("/" + oldFilename) && oldRemotePath !== oldFilename) {
    throw new Error(`Remote path ${oldRemotePath} does not end with /${oldFilename}`);
  }
  const newRemotePath = oldRemotePath.slice(0, oldRemotePath.length - oldFilename.length) + fn;

  let oldLocalPath: string | null = null;
  let newLocalPath: string | null = null;
  const mirrorRoot = await getMirrorPath(a.userId, nodeId);
  if (mirrorRoot) {
    try {
      const nodeRoot = buildNodeRoot(await resolveNodeInfo(db, nodeId));
      oldLocalPath = deriveLocalPath({ mirrorRoot, nodeRoot, remotePath: oldRemotePath });
      newLocalPath = deriveLocalPath({ mirrorRoot, nodeRoot, remotePath: newRemotePath });
    } catch {
      oldLocalPath = null;
      newLocalPath = null;
    }
  }

  const pendingOpId = localOnly
    ? null
    : await enqueuePendingOp(db, {
        userId: a.userId,
        nodeId,
        fileId: a.fileId,
        payload: {
          op: "move",
          from_remote_name: remoteName!,
          from_remote_path: oldRemotePath,
          to_remote_name: remoteName!,
          to_remote_path: newRemotePath,
          to_node_id: nodeId,
          filename: fn,
        },
      });
  // Stat both sides before renaming (#278 finding 5): the plain adapter.rename
  // that used to run here had no destination-safety check at all -- an
  // untracked object already sitting at newRemotePath (e.g. not yet adopted)
  // would be silently duplicated (Drive) or overwritten (an overwrite-style
  // backend). relocateRemoteObject refuses when both source and destination
  // exist, and recognizes a retry whose remote step already landed
  // (destination present, source gone) as already_at_target instead of
  // failing on a source that no longer exists -- the same guard moveFile got
  // in #271 and the retry queue's runMove already had.
  if (pendingOpId) {
    try {
      await relocateRemoteObject(db, {
        fromRemoteName: remoteName!,
        fromRemotePath: oldRemotePath,
        toRemoteName: remoteName!,
        toRemotePath: newRemotePath,
      });
    } catch (e) {
      await failPendingOp(db, pendingOpId, (e as Error).message);
      throw e;
    }
  }

  // From here on the remote object lives at the new path. A local failure
  // must NOT abort before the DB UPDATE below -- that would leave the row
  // pointing at the old remote path (every scan classifies it remote_missing).
  // Record the failure and report repair_needed instead, like moveFile.
  let localError: string | null = null;
  if (oldLocalPath && newLocalPath && oldLocalPath !== newLocalPath) {
    try {
      await mkdir(dirname(newLocalPath), { recursive: true });
      await fsRename(oldLocalPath, newLocalPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        localError = (e as Error).message;
      }
    }
  }

  // writeRelocatedRecord (not a raw UPDATE): the watcher or a concurrent
  // register/adopt can claim (node_id, newRemotePath) between the remote
  // rename above and this write -- idx_files_unique_remote would otherwise
  // reject the UPDATE with a raw SQLITE_CONSTRAINT error instead of merging
  // the shadow row, same fix #271 gave moveFile/renameFolder.
  const now = new Date().toISOString();
  await writeRelocatedRecord(db, {
    fileId: a.fileId,
    nodeId,
    newRemotePath,
    updateSql: `UPDATE files SET filename = ?, remote_path = ?, updated_at = ? WHERE id = ?`,
    updateArgs: [fn, newRemotePath, now],
  });
  await db.execute({
    sql: `INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail, timestamp)
          VALUES (?, ?, 'sync_rename', 'file', ?, ?, ?)`,
    args: [
      ulid(),
      a.userId,
      a.fileId,
      JSON.stringify({
        node_id: nodeId,
        old_filename: oldFilename,
        new_filename: fn,
        old_remote_path: oldRemotePath,
        new_remote_path: newRemotePath,
      }),
      now,
    ],
  });
  publishNodeChange(nodeId, "files");
  if (pendingOpId) await completePendingOp(db, pendingOpId);

  return {
    file_id: a.fileId,
    new_filename: fn,
    new_remote_path: newRemotePath,
    new_local_path: newLocalPath,
    renamed_at: now,
    status: localError === null ? "ok" : "repair_needed",
    ...(localError !== null
      ? {
          repair_hint: `Remote and DB renamed, but the local mirror copy could not be moved (${localError}). Rename ${oldLocalPath} to ${newLocalPath} manually, or delete the local copy and pull.`,
        }
      : {}),
  };
}
