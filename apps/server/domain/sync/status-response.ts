// The GET /nodes/:id/sync-status payload pieces, built from a status scan.
// One builder for the personal workspace's router (api/nodes.ts) and the
// sync agent's (api/agent-router.ts), so the two shapes cannot drift.

import type { SyncClass, SyncStatusFile, SyncStatusResponse, UntrackedFile } from "../../shared/api-types.js";
import type { StatusFileEntry, StatusResult } from "./engine.js";
import { mimeFor } from "./engine.js";
import type { Section } from "./remote-path.js";
import { getWatcherErrors } from "./watcher-error-buffer.js";

const BUCKETS: ReadonlyArray<[keyof StatusResult, SyncClass]> = [
  ["clean", "clean"],
  ["push_candidates", "push"],
  ["pull_candidates", "pull"],
  ["conflicts", "conflict"],
  ["remote_missing", "remote_missing"],
  ["remote_error", "remote_error"],
  ["native", "native"],
  ["deleted_local", "deleted_local"],
];

function syncStatusFiles(result: StatusResult): SyncStatusFile[] {
  const out: SyncStatusFile[] = [];
  for (const [bucket, cls] of BUCKETS) {
    for (const e of result[bucket] as StatusFileEntry[]) {
      out.push({
        file_id: e.file_id,
        sync_class: cls,
        local_hash: e.local_hash,
        remote_hash: e.remote_hash,
        last_synced_hash: e.last_synced_hash,
        local_path: e.local_path,
        remote_name: e.remote_name,
        remote_path: e.remote_path,
        local_modified_at: e.local_modified_at ?? null,
      });
    }
  }
  return out;
}

function untrackedFile(u: {
  local_path: string;
  section: Section;
  subpath: string | null;
  filename: string;
  local_modified_at?: string | null;
}): UntrackedFile {
  return {
    relative_path: u.subpath ? `${u.section}/${u.subpath}/${u.filename}` : `${u.section}/${u.filename}`,
    section: u.section,
    subpath: u.subpath,
    filename: u.filename,
    local_path: u.local_path,
    mime_type: mimeFor(u.filename),
    local_modified_at: u.local_modified_at ?? null,
  };
}

// `watcher_errors` is present only when the node has ever had a watcher
// error tracked, so a node with none sees no shape change.
export function syncStatusPayload(
  nodeId: string,
  result: StatusResult,
  untracked: ReadonlyArray<Parameters<typeof untrackedFile>[0]>,
): SyncStatusResponse {
  const watcherErrors = getWatcherErrors(nodeId);
  return {
    files: syncStatusFiles(result),
    untracked: untracked.map(untrackedFile),
    ...(watcherErrors.length > 0 ? { watcher_errors: watcherErrors } : {}),
  };
}
