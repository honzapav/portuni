// Temp files a team-workspace pull streams a download into, beside the
// target in the mirror. The pull removes its own in a `finally`, but a
// process that is killed mid-download (quit, workspace switch, restart:
// the shell kills the sidecar) never gets there, and the dot-prefixed file
// stays hidden from Finder and from every mirror scan. So before a pull
// opens a new temp file in a directory, it removes the ones nobody can
// still be writing.
//
// The name carries the writer's pid: `.portuni-dl-<pid>-<uuid>.tmp`. A
// leftover is removed when
//   - this process wrote it and no pull of this process has it open, or
//   - its pid names no live process, or
//   - it was last written longer ago than any download can take
//     (STALE_AFTER_MS), which covers a pid the OS has given to another
//     process since.
// Only names of exactly this shape are touched; a user's own file never is.

import { lstat, readdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

const NAME_RE =
  /^\.portuni-dl-([1-9][0-9]*)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

// Longer than the longest download budget (1 GiB at 256 KiB/s is about
// 68 minutes) plus the wait for the path lock afterwards.
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

// Names of the temp files a pull of this process has open right now. Keyed
// by name, not path: the uuid makes it unique, and one directory can be
// reached under two path strings (a case-insensitive file system, Unicode
// normalization, a symlinked folder).
const inFlight = new Set<string>();

export function downloadTempPath(dir: string): string {
  const name = `.portuni-dl-${process.pid}-${randomUUID()}.tmp`;
  inFlight.add(name);
  return join(dir, name);
}

export function releaseDownloadTempPath(p: string): void {
  inFlight.delete(basename(p));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// Removes the leftover download temp files in `dir` (not below it). Best
// effort: a file that cannot be read or removed is left for the next pull.
export async function sweepStaleDownloadTemps(dir: string, now: number = Date.now()): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const m = NAME_RE.exec(name);
    if (!m) continue;
    if (inFlight.has(name)) continue;
    const p = join(dir, name);
    const st = await lstat(p).catch(() => null);
    if (!st?.isFile()) continue;
    const pid = Number(m[1]);
    const stale =
      pid === process.pid || !pidAlive(pid) || now - st.mtimeMs > STALE_AFTER_MS;
    if (!stale) continue;
    try {
      await rm(p, { force: true });
      removed.push(name);
    } catch {
      /* left for the next pull */
    }
  }
  return removed;
}

// The whole mirror, once per mirror per process: a leftover whose file is
// never pulled into the same folder again (deleted or moved on the remote
// since) is not reached by the per-directory sweep of a pull. Leftovers come
// from a process that ended without its cleanup, so once after start is
// enough. `.git` is skipped (no remote record maps into it, and it can be
// large); other dot folders are walked, since a remote file under one is
// still pulled there.
const sweptMirrors = new Set<string>();

export async function sweepMirrorDownloadTempsOnce(mirrorRoot: string): Promise<string[]> {
  if (sweptMirrors.has(mirrorRoot)) return [];
  sweptMirrors.add(mirrorRoot);
  const removed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const name of await sweepStaleDownloadTemps(dir)) removed.push(join(dir, name));
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isDirectory() && e.name !== ".git") await walk(join(dir, e.name));
    }
  };
  await walk(mirrorRoot);
  return removed;
}
