// The Files tab's tree shape (#446).
//
// Spec: docs/superpowers/specs/2026-09-22-files-organize-design.md, section
// "Files tab -> Tree". These helpers turn the flat row list the Files tab
// assembles (registered files plus untracked disk files) into the folder
// tree it renders, order its children and aggregate a folder's sync state.
// They are pure, so they are tested from the server's node:test runner
// (test/file-tree.test.ts); DetailPane.files.tsx only renders them.

import type { TFunction } from "i18next";
import type { DetailFile, SyncStatusFile, UntrackedFile } from "../types";

// Unified leaf model: registered DetailFile or an untracked disk file.
export type TreeFile = {
  relative_path: string;
  filename: string;
  mime_type: string | null;
  fileId: string | null; // null = untracked (not in `files`)
  local_path: string | null;
  // The folder the file still sits in today when a plan moves it elsewhere
  // (applyPlan's output, #447); absent or null when nothing is planned.
  planned_from?: string | null;
  // The on-disk mtime from sync-status (ISO); null when not on this device.
  local_modified_at?: string | null;
  // Whether a sync-status scan has reported on this file, so a null
  // local_modified_at means "not on this device" rather than "not known
  // yet" (status still loading, its fetch failed, or the sync agent down).
  disk_known?: boolean;
  // From node detail: the last push to the remote and who made it. Null in
  // a personal workspace, which has no remote.
  last_pushed_at?: string | null;
  last_pushed_by_name?: string | null;
};

// The "last modified" a file row shows: the disk's mtime, else (team
// workspace only, for a file a scan reported as not on this device) the
// last push, else none.
export function fileModifiedAt(f: TreeFile, mode: "central" | "local"): string | null {
  if (f.local_modified_at) return f.local_modified_at;
  if (mode === "central" && f.disk_known && f.last_pushed_at) return f.last_pushed_at;
  return null;
}

// Merge registered + untracked into one row list. Registered wins if a path
// appears in both (a freshly-adopted file may briefly show in both).
//
// A team workspace serves node-detail without device-derived paths
// (relative_path/local_path null, because the central server has no device
// state). Recover them from the per-node sync-status entry + the device
// mirror: a file's relative_path is its path within the mirror, i.e. its
// absolute local_path minus the mirror-root prefix -- the same strip
// node-detail does server-side in a personal workspace. Without this,
// registered files fall back to a bare filename and open at the wrong path.
export function toTreeFiles(
  files: DetailFile[],
  untracked: UntrackedFile[],
  syncStatus: Map<string, SyncStatusFile>,
  mirrorPath: string | null,
): TreeFile[] {
  const byPath = new Map<string, TreeFile>();
  for (const u of untracked) {
    byPath.set(u.relative_path, {
      relative_path: u.relative_path,
      filename: u.filename,
      mime_type: u.mime_type,
      fileId: null,
      local_path: u.local_path,
      local_modified_at: u.local_modified_at ?? null,
      disk_known: true,
    });
  }
  for (const f of files) {
    const st = syncStatus.get(f.id);
    const localPath = f.local_path ?? st?.local_path ?? null;
    let rel = f.relative_path;
    if (!rel && localPath && mirrorPath && localPath.startsWith(mirrorPath + "/")) {
      rel = localPath.slice(mirrorPath.length + 1);
    }
    const relative_path = rel ?? f.filename;
    byPath.set(relative_path, {
      relative_path,
      filename: f.filename,
      mime_type: f.mime_type,
      fileId: f.id,
      local_path: localPath,
      local_modified_at: st?.local_modified_at ?? null,
      disk_known: st !== undefined,
      last_pushed_at: f.last_pushed_at ?? null,
      last_pushed_by_name: f.last_pushed_by_name ?? null,
    });
  }
  return Array.from(byPath.values());
}

export type TreeNode = {
  name: string;
  path: string;
  children?: Map<string, TreeNode>;
  file?: TreeFile;
};

// `folders` are the plan's virtual folders (#447, rule 4): node-relative
// paths that hold no real file yet but are rows in the tree all the same.
// They are created first, so a real file arriving in one only fills it in.
export function buildFileTree(files: TreeFile[], folders: readonly string[] = []): TreeNode {
  const root: TreeNode = { name: "", path: "", children: new Map() };
  for (const path of folders) {
    const parts = path.split("/").filter((p) => p.length > 0);
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      const childPath = parts.slice(0, i + 1).join("/");
      let child = cur.children!.get(seg);
      if (!child?.children) {
        child = { name: seg, path: childPath, children: new Map() };
        cur.children!.set(seg, child);
      }
      cur = child;
    }
  }
  for (const f of files) {
    const rel = f.relative_path;
    const parts = rel.split("/").filter((p) => p.length > 0);
    if (parts.length === 0) continue;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const childPath = parts.slice(0, i + 1).join("/");
      let child = cur.children!.get(seg);
      if (!child) {
        child = { name: seg, path: childPath, children: new Map() };
        cur.children!.set(seg, child);
      }
      cur = child;
    }
    const leafName = parts[parts.length - 1];
    cur.children!.set(leafName, { name: leafName, path: rel, file: f });
  }
  return root;
}

// What a folder's dot says about the files inside it, worst first.
export type FolderSyncState = "conflict" | "pending" | "remote_missing" | "clean";

const FOLDER_SYNC_TITLE: Record<FolderSyncState, (t: TFunction<"files">) => string> = {
  conflict: (t) => t(($) => $.tree.folder_sync.conflict, { ns: "files" }),
  pending: (t) => t(($) => $.tree.folder_sync.pending, { ns: "files" }),
  remote_missing: (t) => t(($) => $.tree.folder_sync.remote_missing, { ns: "files" }),
  clean: (t) => t(($) => $.tree.folder_sync.clean, { ns: "files" }),
};

export function folderSyncTitle(state: FolderSyncState, t: TFunction<"files">): string {
  return FOLDER_SYNC_TITLE[state](t);
}

// Walk a folder subtree and aggregate sync classes of all files inside.
// Returns the worst color, mirroring the per-tab dot logic, and the state
// its title renders from (folderSyncTitle). Returns null if no file inside
// is mapped yet (so the folder shows no dot during initial load instead of
// misleading green).
export function aggregateFolderSync(
  node: TreeNode,
  map: Map<string, SyncStatusFile>,
): { color: string; state: FolderSyncState } | null {
  let hasConflict = false;
  let hasPending = false;
  let hasRemoteMissing = false;
  let hasClean = false;
  let any = false;
  const stack: TreeNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.file) {
      const sync = cur.file.fileId ? map.get(cur.file.fileId) : undefined;
      if (!sync) continue;
      any = true;
      if (sync.sync_class === "conflict") hasConflict = true;
      else if (
        sync.sync_class === "push" ||
        sync.sync_class === "pull" ||
        sync.sync_class === "deleted_local"
      ) {
        hasPending = true;
      } else if (sync.sync_class === "remote_missing") hasRemoteMissing = true;
      else if (sync.sync_class === "clean") hasClean = true;
    } else if (cur.children) {
      for (const c of cur.children.values()) stack.push(c);
    }
  }
  if (!any) return null;
  if (hasConflict) return { color: "var(--color-danger)", state: "conflict" };
  if (hasPending) return { color: "var(--color-node-process)", state: "pending" };
  if (hasRemoteMissing) return { color: "var(--color-status-archived)", state: "remote_missing" };
  if (hasClean) return { color: "var(--color-status-active)", state: "clean" };
  return null;
}

// Order folder children: directories first (alphabetical), then files
// (alphabetical). Top-level wrapper enforces section order wip / outputs
// / resources / others to match how authors think about the workspace.
export const SECTION_ORDER = ["wip", "outputs", "resources"];

export function sortChildren(node: TreeNode, isRoot: boolean): TreeNode[] {
  const arr = Array.from(node.children!.values());
  if (isRoot) {
    return arr.sort((a, b) => {
      const ai = SECTION_ORDER.indexOf(a.name);
      const bi = SECTION_ORDER.indexOf(b.name);
      const aw = ai === -1 ? SECTION_ORDER.length : ai;
      const bw = bi === -1 ? SECTION_ORDER.length : bi;
      if (aw !== bw) return aw - bw;
      return a.name.localeCompare(b.name);
    });
  }
  return arr.sort((a, b) => {
    const aDir = !!a.children;
    const bDir = !!b.children;
    if (aDir !== bDir) return aDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

// A section root is a top-level folder named wip / outputs / resources. It
// renders as a group heading, not a folder row: no drag, no rename, no
// hover actions (spec, "Tree").
export function isSectionRoot(node: TreeNode, depth: number): boolean {
  return depth === 0 && !node.file && SECTION_ORDER.includes(node.name);
}
