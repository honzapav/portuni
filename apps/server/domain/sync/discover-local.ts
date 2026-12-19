// Cheap, hash-free discovery of files on disk in a node mirror that are not
// registered in the `files` table. Used by the UI (sync-status `untracked`)
// and the sync run (auto-adopt). Mirrors engine.ts walkMirror but skips
// sha256 -- the hash is recomputed by storeFile at adopt time, and the UI
// only needs paths and mtimes (a stat, never a content read).

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DbClient } from "../../infra/db.js";
import { getMirrorPath } from "./mirror-registry.js";
import { resolveNodeInfo } from "./node-info.js";
import {
  buildNodeRoot,
  deriveLocalPath,
  subpathFromMirror,
  type Section,
} from "./remote-path.js";
import { loadMirrorIgnore, type MirrorIgnore } from "./mirror-ignore.js";

export interface UntrackedLocalEntry {
  node_id: string;
  local_path: string;
  section: Section;
  subpath: string | null;
  filename: string;
  // ISO mtime; null when the file vanished between readdir and stat.
  local_modified_at: string | null;
}

export async function listUntrackedLocal(
  db: DbClient,
  a: { userId: string; nodeId: string },
): Promise<UntrackedLocalEntry[]> {
  const mirrorRoot = await getMirrorPath(a.userId, a.nodeId);
  if (!mirrorRoot) return [];

  let nodeRoot: string;
  try {
    nodeRoot = buildNodeRoot(await resolveNodeInfo(db, a.nodeId));
  } catch {
    return [];
  }

  // Known local paths derived from this node's registered files.
  const filesRes = await db.execute({
    sql: "SELECT remote_path FROM files WHERE node_id = ?",
    args: [a.nodeId],
  });
  const known = new Set<string>();
  for (const r of filesRes.rows) {
    const rp = r.remote_path as string | null;
    if (!rp) continue;
    try {
      // NFC keys; the walker normalizes readdir results the same way so a
      // logical file is never re-listed under its other unicode byte form.
      known.add(deriveLocalPath({ mirrorRoot, nodeRoot, remotePath: rp }).normalize("NFC"));
    } catch {
      /* ignore */
    }
  }

  const out: UntrackedLocalEntry[] = [];
  const isIgnored = await loadMirrorIgnore(mirrorRoot);
  for (const section of ["wip", "outputs", "resources"] as Section[]) {
    await walk(join(mirrorRoot, section), mirrorRoot, a.nodeId, known, isIgnored, out);
  }
  return out;
}

async function walk(
  dir: string,
  mirrorRoot: string,
  nodeId: string,
  known: Set<string>,
  isIgnored: MirrorIgnore,
  out: UntrackedLocalEntry[],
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
      await walk(p, mirrorRoot, nodeId, known, isIgnored, out);
    } else if (ent.isFile()) {
      if (known.has(p.normalize("NFC"))) continue;
      const sub = subpathFromMirror(mirrorRoot, p);
      if (!sub) continue;
      let modifiedAt: string | null = null;
      try {
        modifiedAt = (await stat(p)).mtime.toISOString();
      } catch {
        /* gone since readdir */
      }
      out.push({
        node_id: nodeId,
        local_path: p,
        section: sub.section,
        subpath: sub.subpath,
        filename: sub.filename,
        local_modified_at: modifiedAt,
      });
    }
  }
}
