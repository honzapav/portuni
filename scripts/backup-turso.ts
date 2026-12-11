// Backup the Turso database to a local SQL file. Reads TURSO_URL +
// TURSO_AUTH_TOKEN from process.env (typically supplied via varlock run --).
// The dump itself lives in apps/server/infra/backup.ts and runs inside a
// single read transaction so concurrent writes cannot tear the snapshot.
//
// Run from project root: npm run backup
//
//   --out-dir <dir>    where the backup goes (default ~/backups)
//   --min-bytes <n>    smallest acceptable dump (default 100000)
//
// Every backup is checked before it is kept (checkDumpSql: size, frame,
// restore into an in-memory database, rows per table, rows in nodes); a
// dump that fails the check is deleted and the script exits 1. The last
// line of a successful run is `backup ok: <path>`. deploy/release.sh runs
// the bundled copy of this script (deploy/backup-turso.mjs in the release)
// and deploys nothing unless it succeeds.
//
// The backup holds the whole database in plaintext: the file and a directory
// it creates are owner-only (0600/0700).

import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { checkDumpSql, dumpDatabaseSql } from "../apps/server/infra/backup.js";
import { isMainModule } from "../deploy/main-module.js";

// getDb() falls back to `file:./portuni.db` when TURSO_URL is unset, which is
// right for a local dev server and catastrophic for a backup: the run then
// dumps whatever stale SQLite happens to sit in the working directory and
// reports "Backup written" exactly as if it had reached the real database.
// That is how the safety net recorded after incident 2026-06-10 ("before
// every deploy with a migration: npm run backup") came to protect nothing --
// a deploy went out against a 4.4 MB production database backed by a 15 KB
// dump of a July scratch file. A backup must name its target or refuse.
function requireRemoteTarget(): string {
  const url = process.env.TURSO_URL?.trim();
  if (!url) {
    throw new Error(
      "TURSO_URL is not set -- refusing to back up the local fallback database " +
        "(file:./portuni.db). Point TURSO_URL/TURSO_AUTH_TOKEN at the database " +
        "you actually mean to back up.",
    );
  }
  return url;
}

export function parseBackupArgs(argv: string[]): { outDir: string; minBytes: number } {
  let outDir = join(homedir(), "backups");
  let minBytes = 100_000;
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (k === "--out-dir" && v) outDir = v;
    else if (k === "--min-bytes" && v && /^\d+$/.test(v)) minBytes = Number(v);
    else throw new Error("usage: backup-turso [--out-dir <dir>] [--min-bytes <n>]");
  }
  return { outDir, minBytes };
}

async function main(): Promise<void> {
  const { outDir: dir, minBytes } = parseBackupArgs(process.argv.slice(2));
  const target = requireRemoteTarget();
  // Host only -- the token never reaches the log.
  console.log(`Target: ${target.replace(/^(\w+:\/\/[^/?#]+).*$/, "$1")}`);
  // backup.ts is the one Turso-only tool left on the raw libsql Client (it
  // needs a read transaction, which DbClient does not expose), so build one
  // directly instead of going through getDb().
  const db = createClient({ url: target, authToken: process.env.TURSO_AUTH_TOKEN });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const path = join(dir, `portuni-backup-${stamp}.sql`);
  const partial = `${path}.partial`;

  console.log("Backing up...");
  const expected: Record<string, number> = {};
  const sql = await dumpDatabaseSql(db, ({ table, rows }) => {
    expected[table] = rows;
    console.log(`  ${table.padEnd(28)} ${rows} row${rows === 1 ? "" : "s"}`);
  });
  db.close();

  await writeFile(partial, sql, { mode: 0o600 });
  await chmod(partial, 0o600);
  const size = (Buffer.byteLength(sql) / 1024).toFixed(1);
  console.log(`\nChecking the dump (${size} KB): restore into memory, rows per table...`);
  const check = await checkDumpSql(sql, { minBytes, expected });
  if (!check.ok) {
    await rm(partial, { force: true });
    throw new Error(`the dump is not a usable backup, deleted: ${check.problems.join("; ")}`);
  }
  await rename(partial, path);
  console.log(`backup ok: ${path}`);
}

// Through symlinks too (release.sh, `npm run backup`): see isMainModule.
if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((e) => {
    console.error("Backup failed:", e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
