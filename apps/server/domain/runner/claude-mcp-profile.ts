// The thread's MCP panel switches a server on or off for the running
// thread only, but the Claude CLI writes every switch into the profile's
// global config (see claude-mcp.ts `snapshotProfileMcpServer`), which
// every later run there reads. This ledger takes that back:
//
// - Before a run's switch of a server, `hold` snapshots in which folder
//   entries each candidate profile file has it off. The snapshot is per
//   file and server and shared by every run of this process: a second run
//   that switches the same server joins it instead of snapshotting what
//   the first run's CLI wrote.
// - `settle` (after the switch) watches the file for a short while and
//   writes the snapshot back as soon as the CLI's write lands: the running
//   process keeps its switch in memory, and other runs starting meanwhile
//   see the profile as it was. The CLI writes about a second after the
//   switch resolves and merges later writes into a fresh read, so the
//   switch does not come back.
// - `release` (the run ended) drops the run's holds and writes back a
//   snapshot no run holds any more: the backstop for a write that landed
//   after the watch.
// - The snapshots are kept in a ledger file in the runner data dir, so a
//   process that quits or dies leaves them, and `recover` (when the
//   adapter is created, and before the first hold) writes them back.
//
// Every operation runs in one queue, in call order. A profile file that
// cannot be read or parsed refuses the switch: what the CLI would write
// could not be undone. Writes go to the file a symlink points at, under
// the CLI's own lock (the directory `<file>.lock`, taken around its
// temp-file-and-rename write; a lock older than 10 s is stale), beside
// it, renamed over it. Not covered: a change of the same server made in a
// terminal while a thread holds it is undone with the snapshot, and two
// Portuni processes on one profile file keep a ledger each (the watch
// keeps their overlap to the moment before the CLI's write lands).

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readlink, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { restoreProfileMcpServer, snapshotProfileMcpServer } from "./claude-mcp.js";

interface LedgerEntry {
  configPath: string;
  name: string;
  disabledIn: string[];
  // The file's folder did not exist at the snapshot.
  folderMissing?: boolean;
}

export interface McpProfileLedger {
  hold(runId: string, configPaths: readonly string[], name: string): Promise<void>;
  settle(configPaths: readonly string[], name: string): Promise<void>;
  release(runId: string): Promise<void>;
  recover(): Promise<void>;
}

export interface McpProfileLedgerOptions {
  // The ledger file; null keeps the snapshots in memory only. Resolved on
  // first use (the data dir may be the process's cwd, which can be gone).
  path: () => string | null;
  // How settle waits between looks at the profile, and for how long.
  wait?: (ms: number) => Promise<void>;
  settleIntervalMs?: number;
  settleWindowMs?: number;
}

class McpProfileUnreadableError extends Error {}

type ProfileRead = { kind: "absent" } | { kind: "config"; config: object } | { kind: "unreadable" };

async function readProfile(path: string): Promise<ProfileRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { kind: "config", config: parsed }
      : { kind: "unreadable" };
  } catch {
    return { kind: "unreadable" };
  }
}

async function realFolder(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    const parent = dirname(path);
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) return path;
    return join(await realFolder(parent), basename(path));
  }
}

// The file the CLI writes for this config path. Holds are keyed by it and
// the CLI may create the file between a hold and its settle, so it must
// not depend on whether the file exists. The CLI follows one link, with
// `..` in its target taken as text, and renames its new file over what
// that names, a second link included: a full realpath would name another
// file.
async function resolved(path: string): Promise<string> {
  const folder = await realFolder(dirname(path));
  const file = join(folder, basename(path));
  const target = await readlink(file).catch(() => null);
  if (target === null) return file;
  const written = resolvePath(folder, target);
  return join(await realFolder(dirname(written)), basename(written));
}

function isMissing(path: string): Promise<boolean> {
  return stat(path).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === "ENOENT",
  );
}

async function writeBeside(path: string, text: string, mode: number): Promise<void> {
  const tmp = join(dirname(path), `.${randomUUID()}.portuni.tmp`);
  await writeFile(tmp, text, { mode });
  await rename(tmp, path);
}

const LOCK_RETRY_MS = 50;
const LOCK_TRIES = 40;
const LOCK_STALE_MS = 10_000;

// Runs `op` holding the CLI's lock on the file; null when the lock was
// not to be had in time (the caller tries again later).
async function withProfileLock<T>(
  target: string,
  wait: (ms: number) => Promise<void>,
  op: () => Promise<T>,
): Promise<T | null> {
  const lock = `${target}.lock`;
  for (let i = 0; i < LOCK_TRIES; i++) {
    try {
      await mkdir(lock);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
      const since = await stat(lock).then(
        (st) => Date.now() - st.mtimeMs,
        () => 0,
      );
      if (since > LOCK_STALE_MS) await rmdir(lock).catch(() => undefined);
      else await wait(LOCK_RETRY_MS);
      continue;
    }
    try {
      return await op();
    } finally {
      await rmdir(lock).catch(() => undefined);
    }
  }
  return null;
}

// Writes one snapshot back. True when the profile is as the snapshot says
// (or has no file); false when it could not be read, locked or written.
async function restoreEntry(entry: LedgerEntry, wait: (ms: number) => Promise<void>): Promise<boolean> {
  const target = await resolved(entry.configPath);
  // The CLI writes nothing into a missing folder, so there is nothing to
  // take back; kept, the snapshot would undo the user's own setting in a
  // file put there later. A folder that was there may be an unmounted
  // volume: its snapshot stays until it is back.
  if (entry.folderMissing === true && (await isMissing(dirname(target)))) return true;
  const done = await withProfileLock(target, wait, async () => {
    const read = await readProfile(target);
    if (read.kind === "absent") return true;
    if (read.kind === "unreadable") return false;
    if (!restoreProfileMcpServer(read.config, entry.name, entry.disabledIn)) return true;
    await writeBeside(target, `${JSON.stringify(read.config, null, 2)}\n`, (await stat(target)).mode & 0o777);
    return true;
  }).catch(() => false);
  return done === true;
}

const DEFAULT_SETTLE_INTERVAL_MS = 200;
const DEFAULT_SETTLE_WINDOW_MS = 5_000;

export function createMcpProfileLedger(opts: McpProfileLedgerOptions): McpProfileLedger {
  const wait = opts.wait ?? ((ms: number) => sleep(ms));
  const settleIntervalMs = opts.settleIntervalMs ?? DEFAULT_SETTLE_INTERVAL_MS;
  const settleWindowMs = opts.settleWindowMs ?? DEFAULT_SETTLE_WINDOW_MS;
  const entries = new Map<string, { entry: LedgerEntry; holders: Set<string> }>();
  let recovered = false;
  let ledgerPath: string | null | undefined;
  function path(): string | null {
    if (ledgerPath === undefined) {
      try {
        ledgerPath = opts.path();
      } catch {
        ledgerPath = null;
      }
    }
    return ledgerPath;
  }
  // One operation at a time, in call order: two restores must not
  // interleave their read and write of a profile or of the ledger file,
  // and a release queued behind a hold sees that hold.
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(op: () => Promise<T>): Promise<T> {
    const next = chain.then(op, op);
    chain = next.catch(() => undefined);
    return next;
  }

  const keyOf = (configPath: string, name: string) => JSON.stringify([configPath, name]);

  async function persist(): Promise<void> {
    const file = path();
    if (file === null) return;
    const list = [...entries.values()].map((e) => e.entry);
    if (list.length === 0) {
      await unlink(file).catch(() => undefined);
      return;
    }
    await writeBeside(file, `${JSON.stringify({ entries: list }, null, 2)}\n`, 0o600);
  }

  async function readLedger(): Promise<LedgerEntry[]> {
    const file = path();
    if (file === null) return [];
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as { entries?: unknown };
      if (!Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter(
        (e): e is LedgerEntry =>
          !!e &&
          typeof e === "object" &&
          typeof (e as LedgerEntry).configPath === "string" &&
          typeof (e as LedgerEntry).name === "string" &&
          Array.isArray((e as LedgerEntry).disabledIn) &&
          (e as LedgerEntry).disabledIn.every((k) => typeof k === "string"),
      );
    } catch {
      return [];
    }
  }

  // Snapshots no run holds (left by an earlier process, or a write back
  // that failed) are tried again; what still fails stays for later.
  async function retryOrphans(): Promise<boolean> {
    let changed = false;
    for (const [key, held] of entries) {
      if (held.holders.size > 0) continue;
      if (await restoreEntry(held.entry, wait)) {
        entries.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  async function recoverOnce(): Promise<void> {
    if (recovered) return;
    recovered = true;
    const left = await readLedger();
    for (const entry of left) {
      const key = keyOf(entry.configPath, entry.name);
      if (!entries.has(key)) entries.set(key, { entry, holders: new Set() });
    }
    if (left.length > 0) {
      await retryOrphans();
      await persist().catch(() => undefined);
    }
  }

  return {
    recover() {
      return serial(recoverOnce).catch(() => undefined);
    },
    hold(runId, configPaths, name) {
      return serial(async () => {
        await recoverOnce().catch(() => undefined);
        const reads: Array<[string, ProfileRead]> = [];
        for (const given of configPaths) {
          const configPath = await resolved(given);
          if (entries.has(keyOf(configPath, name))) {
            reads.push([configPath, { kind: "absent" }]);
            continue;
          }
          const read = await readProfile(configPath);
          if (read.kind === "unreadable") {
            throw new McpProfileUnreadableError(`the runner profile ${given} cannot be read`);
          }
          reads.push([configPath, read]);
        }
        let created = false;
        for (const [configPath, read] of reads) {
          const key = keyOf(configPath, name);
          const held = entries.get(key);
          if (held) {
            held.holders.add(runId);
            continue;
          }
          const disabledIn = read.kind === "config" ? snapshotProfileMcpServer(read.config, name) : [];
          const entry: LedgerEntry = { configPath, name, disabledIn };
          if (await isMissing(dirname(configPath))) entry.folderMissing = true;
          entries.set(key, { entry, holders: new Set([runId]) });
          created = true;
        }
        // Without the ledger file a normal end still restores; only a
        // crash would not.
        if (created) await persist().catch(() => undefined);
      });
    },
    async settle(configPaths, name) {
      const keys = await Promise.all(configPaths.map(async (p) => keyOf(await resolved(p), name)));
      // The CLI may have written before the switch resolved: look at once,
      // then every interval until the window ends.
      for (let waited = 0; waited <= settleWindowMs; waited += settleIntervalMs) {
        if (waited > 0) await wait(settleIntervalMs);
        const landed = await serial(async () => {
          let wrote = false;
          for (const key of keys) {
            const held = entries.get(key);
            if (!held) continue;
            const read = await readProfile(held.entry.configPath);
            if (read.kind !== "config") continue;
            if (!restoreProfileMcpServer(read.config, name, held.entry.disabledIn)) continue;
            wrote = (await restoreEntry(held.entry, wait)) || wrote;
          }
          return wrote;
        }).catch(() => false);
        if (landed) return;
      }
    },
    release(runId) {
      return serial(async () => {
        let dropped = false;
        for (const held of entries.values()) {
          if (held.holders.delete(runId)) dropped = true;
        }
        if (dropped && (await retryOrphans())) await persist();
      }).catch(() => undefined);
    },
  };
}
