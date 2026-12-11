// SQL dump of the whole database (schema + data + indexes + triggers).
// Used by scripts/backup-turso.ts; extracted here so the dump logic is
// testable without executing the script's filesystem side effects.
// checkDumpSql is the check deploy/release.sh relies on before it deploys.
//
// All reads happen inside ONE read transaction: SQLite gives a stable
// snapshot for its duration, so a write landing mid-dump (an agent storing
// a file, a sync run) can no longer produce a dump where an edge references
// a node that was captured in an earlier statement's view of the world.
// A backup that might not restore cleanly fails exactly when it is needed.

import { type Client, createClient, type Transaction } from "@libsql/client";

export interface DumpProgress {
  table: string;
  rows: number;
}

function quoteValue(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "bigint") return String(v);
  if (typeof v === "boolean") return v ? "1" : "0";
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(v);
    return `X'${buf.toString("hex")}'`;
  }
  return `'${String(v).replace(/'/g, "''")}'`;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

// The columns an INSERT may name, in table order. SQLite computes generated
// columns (audit_log.audit_node_id) and rejects any explicit value for them
// ("cannot INSERT into generated column"), so a dump that copied SELECT *
// into its INSERTs never restored once audit_log had a row. PRAGMA
// table_xinfo marks them: hidden 2 = generated VIRTUAL, 3 = generated
// STORED, 1 = hidden column of a virtual table; 0 = an ordinary column.
// The restored table recomputes the generated values from its own DDL.
async function storedColumns(tx: Transaction, table: string): Promise<string[]> {
  const info = await tx.execute(`PRAGMA table_xinfo(${quoteIdent(table)})`);
  return info.rows.filter((c) => Number(c.hidden) === 0).map((c) => c.name as string);
}

async function dumpWithin(
  tx: Transaction,
  onProgress?: (p: DumpProgress) => void | Promise<void>,
): Promise<string> {
  const chunks: string[] = [
    `-- Portuni Turso backup\n-- ${new Date().toISOString()}\n\nPRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n\n`,
  ];

  const tables = await tx.execute(
    "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );

  for (const t of tables.rows) {
    const tableName = t.name as string;
    const tableDdl = (t.sql as string | null) ?? "";
    if (tableDdl) chunks.push(`${tableDdl};\n\n`);
    const cols = await storedColumns(tx, tableName);
    const table = quoteIdent(tableName);
    const colList = cols.map(quoteIdent).join(",");
    const rows = await tx.execute(`SELECT ${colList} FROM ${table}`);
    for (const r of rows.rows) {
      const vals = cols.map((_, i) => quoteValue(r[i]));
      chunks.push(`INSERT INTO ${table} (${colList}) VALUES (${vals.join(",")});\n`);
    }
    if (rows.rows.length > 0) chunks.push("\n");
    if (onProgress) await onProgress({ table: tableName, rows: rows.rows.length });
  }

  // Indexes + triggers AFTER the data: restore replays inserts without
  // firing triggers, and index creation on populated tables is faster.
  const idx = await tx.execute(
    "SELECT sql FROM sqlite_master WHERE type IN ('index','trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
  );
  for (const r of idx.rows) chunks.push(`${String(r.sql)};\n`);
  chunks.push("\nCOMMIT;\nPRAGMA foreign_keys=ON;\n");

  return chunks.join("");
}

export async function dumpDatabaseSql(
  db: Client,
  onProgress?: (p: DumpProgress) => void | Promise<void>,
): Promise<string> {
  const tx = await db.transaction("read");
  try {
    return await dumpWithin(tx, onProgress);
  } finally {
    tx.close();
  }
}

interface DumpCheck {
  ok: boolean;
  /** Why the dump is not a usable backup; empty when ok. */
  problems: string[];
  /** Rows per table in the restored copy. */
  rows: Record<string, number>;
}

// Tables a production backup must hold rows of. Migration 017 once emptied
// `nodes` on production (docs/lessons-learned.md §7); a dump without nodes
// would restore an empty graph.
const REQUIRED_ROWS = ["nodes"];

/**
 * Is `sql` a backup that restores? deploy/release.sh deploys nothing unless
 * this passes (scripts/backup-turso.ts --check). Checks, in order: the size
 * (a truncated or empty dump), the frame dumpDatabaseSql writes (header,
 * closing COMMIT), then restores the dump into an in-memory database and
 * compares the rows per table with `expected` (the counts read while
 * dumping), and requires rows in REQUIRED_ROWS.
 */
export async function checkDumpSql(
  sql: string,
  opts: { minBytes: number; expected?: Record<string, number> },
): Promise<DumpCheck> {
  const problems: string[] = [];
  const rows: Record<string, number> = {};
  const bytes = Buffer.byteLength(sql);
  if (bytes < opts.minBytes) problems.push(`dump has ${bytes} bytes (< ${opts.minBytes})`);
  if (!sql.startsWith("-- Portuni Turso backup\n")) problems.push("dump has no Portuni header");
  if (!sql.endsWith("\nCOMMIT;\nPRAGMA foreign_keys=ON;\n")) {
    problems.push("dump does not end with COMMIT (truncated)");
  }
  if (problems.length > 0) return { ok: false, problems, rows };

  const restored = createClient({ url: ":memory:" });
  try {
    await restored.executeMultiple(sql);
    const tables = await restored.execute(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    for (const t of tables.rows) {
      const name = t.name as string;
      const c = await restored.execute(`SELECT COUNT(*) AS c FROM "${name}"`);
      rows[name] = Number(c.rows[0]?.c ?? 0);
    }
  } catch (e) {
    problems.push(`dump does not restore: ${e instanceof Error ? e.message : String(e)}`);
    return { ok: false, problems, rows };
  } finally {
    restored.close();
  }
  for (const [table, n] of Object.entries(opts.expected ?? {})) {
    if (rows[table] !== n) {
      problems.push(`table ${table}: ${n} rows dumped, ${rows[table] ?? "no table"} restored`);
    }
  }
  for (const table of REQUIRED_ROWS) {
    if (!rows[table]) problems.push(`table ${table} has no rows`);
  }
  return { ok: problems.length === 0, problems, rows };
}
