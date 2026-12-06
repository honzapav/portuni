import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createClient, type Client } from "@libsql/client";
import { ulid } from "ulid";
import { ensureSchemaOn } from "../apps/server/infra/schema.js";
import { checkDumpSql, dumpDatabaseSql } from "../apps/server/infra/backup.js";
import { parseBackupArgs } from "../scripts/backup-turso.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "portuni-backup-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function seededDb(url: string): Promise<{ db: Client; orgId: string; nodeId: string }> {
  const db = createClient({ url });
  await ensureSchemaOn(db);
  const orgId = ulid();
  const nodeId = ulid();
  await db.execute({
    sql: "INSERT INTO nodes (id,type,name,sync_key,created_by) VALUES (?, 'organization', 'Org', 'org', '01SOLO0000000000000000000')",
    args: [orgId],
  });
  await db.execute({
    sql: "INSERT INTO nodes (id,type,name,sync_key,created_by) VALUES (?, 'project', 'Proj', 'proj', '01SOLO0000000000000000000')",
    args: [nodeId],
  });
  await db.execute({
    sql: "INSERT INTO edges (id,source_id,target_id,relation,created_by) VALUES (?, ?, ?, 'belongs_to', '01SOLO0000000000000000000')",
    args: [ulid(), nodeId, orgId],
  });
  return { db, orgId, nodeId };
}

describe("dumpDatabaseSql", () => {
  it("produces a dump that restores into a working database", async () => {
    const { db, nodeId } = await seededDb(":memory:");
    const sql = await dumpDatabaseSql(db);

    const restored = createClient({ url: ":memory:" });
    await restored.executeMultiple(sql);
    const node = await restored.execute({
      sql: "SELECT name FROM nodes WHERE id = ?",
      args: [nodeId],
    });
    assert.equal(node.rows[0].name, "Proj");
    const fk = await restored.execute("PRAGMA foreign_key_check");
    assert.equal(fk.rows.length, 0, "restored dump must have no FK violations");
    // Triggers survive the roundtrip (restore must reproduce schema, not
    // just data).
    const trg = await restored.execute(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='trigger'",
    );
    assert.ok(Number(trg.rows[0].c) > 0, "triggers must be part of the dump");
  });

  // Class: SELECT * returns columns an INSERT may not name. A generated
  // column (VIRTUAL or STORED) is computed by SQLite and rejects any
  // explicit value, so a dump that copies it into INSERT never restores.
  // Each row builds a database, dumps it, restores the dump, and compares
  // every table read back with the source database itself -- the expected
  // rows come from SQLite, not from the dump code.
  const columnCases: Array<[string, string[]]> = [
    [
      "VIRTUAL generated column (audit_log.audit_node_id shape)",
      [
        "CREATE TABLE t (id TEXT PRIMARY KEY, detail TEXT, nid TEXT GENERATED ALWAYS AS (json_extract(detail, '$.node_id')) VIRTUAL)",
        `INSERT INTO t (id, detail) VALUES ('a', '{"node_id":"N1"}'), ('b', NULL)`,
      ],
    ],
    [
      "STORED generated column",
      [
        "CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, doubled INTEGER GENERATED ALWAYS AS (a * 2) STORED)",
        "INSERT INTO t (a) VALUES (1), (21)",
      ],
    ],
    [
      "generated column between ordinary columns",
      [
        "CREATE TABLE t (id TEXT PRIMARY KEY, g TEXT AS (upper(name)), name TEXT, tail TEXT)",
        "INSERT INTO t (id, name, tail) VALUES ('a', 'x', 'end')",
      ],
    ],
    [
      "generated column added by ALTER TABLE (migration 033 path)",
      [
        "CREATE TABLE t (id TEXT PRIMARY KEY, detail TEXT)",
        `INSERT INTO t VALUES ('a', '{"node_id":"N2"}')`,
        "ALTER TABLE t ADD COLUMN nid TEXT GENERATED ALWAYS AS (json_extract(detail, '$.node_id')) VIRTUAL",
        "CREATE INDEX t_nid ON t(nid)",
      ],
    ],
    [
      "identifiers with a double quote",
      [
        `CREATE TABLE "we""ird" ("co""l" TEXT, plain TEXT, g TEXT AS ("co""l" || plain))`,
        `INSERT INTO "we""ird" ("co""l", plain) VALUES ('q', 'p')`,
      ],
    ],
  ];
  for (const [name, statements] of columnCases) {
    it(`restores a table with ${name}`, async () => {
      const db = createClient({ url: ":memory:" });
      for (const s of statements) await db.execute(s);
      const sql = await dumpDatabaseSql(db);

      const restored = createClient({ url: ":memory:" });
      await restored.executeMultiple(sql);
      const tables = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      );
      for (const t of tables.rows) {
        const q = `SELECT * FROM "${String(t.name).replace(/"/g, '""')}" ORDER BY 1`;
        const [want, got] = await Promise.all([db.execute(q), restored.execute(q)]);
        assert.deepEqual(got.columns, want.columns);
        const values = (rs: typeof want) => rs.rows.map((r) => rs.columns.map((_, i) => r[i]));
        assert.deepEqual(values(got), values(want));
      }
    });
  }

  it("restores audit_log rows of the real schema (generated audit_node_id)", async () => {
    const { db, nodeId } = await seededDb(":memory:");
    await db.execute({
      sql: "INSERT INTO users (id, email, name) VALUES ('01SOLO0000000000000000000', 'solo@example.com', 'Solo') ON CONFLICT DO NOTHING",
      args: [],
    });
    await db.execute({
      sql: "INSERT INTO audit_log (id, user_id, action, target_type, target_id, detail) VALUES (?, '01SOLO0000000000000000000', 'create_node', 'node', ?, ?)",
      args: [ulid(), nodeId, JSON.stringify({ node_id: nodeId })],
    });
    const expected: Record<string, number> = {};
    const sql = await dumpDatabaseSql(db, ({ table, rows }) => {
      expected[table] = rows;
    });
    const r = await checkDumpSql(sql, { minBytes: 0, expected });
    assert.deepEqual(r.problems, []);
    assert.equal(r.rows.audit_log, 1);
    const restored = createClient({ url: ":memory:" });
    await restored.executeMultiple(sql);
    const a = await restored.execute("SELECT audit_node_id FROM audit_log");
    assert.equal(a.rows[0]?.audit_node_id, nodeId);
  });

  it("is a consistent snapshot: a write landing mid-dump cannot appear in it", async () => {
    const url = `file:${join(dir, "snap.db")}`;
    const { db } = await seededDb(url);
    const writer = createClient({ url });

    const lateId = ulid();
    let writeError: unknown = null;
    let writePromise: Promise<unknown> | null = null;

    // The progress hook fires between tables (alphabetically; "actors"
    // comes long before "nodes"). The old per-query implementation read
    // each table in its own auto-commit statement, so this INSERT landed
    // inside the dump of a later table -- a snapshot that never existed.
    const sql = await dumpDatabaseSql(db, async ({ table }) => {
      if (table === "actors" && writePromise === null) {
        writePromise = writer
          .execute({
            sql: "INSERT INTO nodes (id,type,name,sync_key,created_by) VALUES (?, 'organization', 'Late', 'late', '01SOLO0000000000000000000')",
            args: [lateId],
          })
          .catch((e) => {
            // Equally acceptable: the dump's read transaction blocks the
            // writer entirely (SQLITE_BUSY). Consistency either way.
            writeError = e;
            return null;
          });
        // Give the write a real chance to land mid-dump.
        await new Promise((r) => setTimeout(r, 50));
      }
    });
    if (writePromise) await writePromise;
    writer.close();

    assert.ok(
      !sql.includes(lateId),
      `mid-dump write must not appear in the dump (writeError=${String(writeError)})`,
    );
  });
});

// deploy/release.sh deploys nothing unless the pre-deploy backup passes this
// check, so each row is a way a dump can look fine on disk and still not be
// a backup.
describe("checkDumpSql", () => {
  async function goodDump(): Promise<{ sql: string; expected: Record<string, number> }> {
    const { db } = await seededDb(":memory:");
    const expected: Record<string, number> = {};
    const sql = await dumpDatabaseSql(db, ({ table, rows }) => {
      expected[table] = rows;
    });
    return { sql, expected };
  }

  it("passes a dump that restores with the same rows per table", async () => {
    const { sql, expected } = await goodDump();
    const r = await checkDumpSql(sql, { minBytes: 1000, expected });
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);
    assert.equal(r.rows.nodes, 2);
    assert.equal(r.rows.edges, 1);
  });

  const rows: Array<[string, (sql: string) => string, RegExp, number?]> = [
    ["smaller than the minimum", (s) => s, /bytes \(< 100000000\)/, 100_000_000],
    ["empty file", () => "", /dump has 0 bytes \(< 1\)/, 1],
    ["truncated: no closing COMMIT", (s) => s.slice(0, Math.floor(s.length / 2)), /truncated/],
    ["not a Portuni dump", (s) => s.replace("-- Portuni Turso backup", "-- something else"), /no Portuni header/],
    [
      "does not restore (broken statement)",
      (s) => s.replace("INSERT INTO \"nodes\"", "INSERT INTO \"nodes_missing\""),
      /does not restore/,
    ],
    [
      "nodes empty (migration 017 class)",
      (s) => s.split("\n").filter((l) => !l.startsWith('INSERT INTO "nodes"') && !l.startsWith('INSERT INTO "edges"')).join("\n"),
      /table nodes: 2 rows dumped, 0 restored.*table nodes has no rows/,
    ],
    [
      "a row lost on the way",
      (s) => s.replace(/^INSERT INTO "edges".*\n/m, ""),
      /table edges: 1 rows dumped, 0 restored/,
    ],
  ];
  for (const [name, mutate, problem, minBytes] of rows) {
    it(`refuses a dump: ${name}`, async () => {
      const { sql, expected } = await goodDump();
      const r = await checkDumpSql(mutate(sql), { minBytes: minBytes ?? 0, expected });
      assert.equal(r.ok, false);
      assert.match(r.problems.join("; "), problem);
    });
  }

  it("requires rows in nodes even without expected counts", async () => {
    const db = createClient({ url: ":memory:" });
    await ensureSchemaOn(db);
    const sql = await dumpDatabaseSql(db);
    const r = await checkDumpSql(sql, { minBytes: 0 });
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, ["table nodes has no rows"]);
  });
});

describe("parseBackupArgs", () => {
  it("defaults to ~/backups and 100000 bytes", () => {
    const a = parseBackupArgs([]);
    assert.match(a.outDir, /backups$/);
    assert.equal(a.minBytes, 100_000);
  });

  it("reads --out-dir and --min-bytes", () => {
    assert.deepEqual(parseBackupArgs(["--out-dir", "/opt/portuni/backups", "--min-bytes", "5"]), {
      outDir: "/opt/portuni/backups",
      minBytes: 5,
    });
  });

  for (const argv of [["--min-bytes", "x"], ["--out-dir"], ["--other", "1"]]) {
    it(`refuses ${JSON.stringify(argv)}`, () => {
      assert.throws(() => parseBackupArgs(argv), /usage: backup-turso/);
    });
  }
});
