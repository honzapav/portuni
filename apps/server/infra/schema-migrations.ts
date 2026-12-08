// Migration system: numbered, idempotent steps that bring an existing
// database up to the current schema. Fresh installs run all migrations
// (most are no-ops because the DDL already creates the target shape).
//
// Each migration has an id, an optional isApplied() probe (used for
// legacy migrations that landed before the migrations tracking table
// existed), and an up() that performs the change. runMigrations is the
// loop that iterates the array.
//
// Split off from schema.ts so the file that has to be edited every time
// we change schema is not 1400 lines long.

import type { DbClient } from "./db.js";
import { ulid } from "ulid";
import { slugifyForSyncKey } from "../domain/sync/sync-key.js";
import {
  NODE_TYPES_SQL,
  EDGE_RELATIONS_SQL,
  EVENT_TYPES_SQL,
  NODE_STATUSES_SQL,
  NODE_VISIBILITIES_SQL,
  EVENT_STATUSES_SQL,
  FILE_STATUSES_SQL,
  TRIGGER_PREVENT_MULTI_PARENT_ORG,
  TRIGGER_PREVENT_ORPHAN_ON_EDGE_DELETE,
  TRIGGER_RESPONSIBILITIES_VALID_NODE_TYPE,
  TRIGGER_DATA_SOURCES_VALID_NODE_TYPE,
  TRIGGER_TOOLS_VALID_NODE_TYPE,
  TRIGGER_NODES_OWNER_MUST_BE_REAL_PERSON,
  TRIGGER_NODES_DERIVE_STATUS_FROM_LIFECYCLE,
  TRIGGER_NODES_VALIDATE_LIFECYCLE_STATE,
  TRIGGER_NODES_SYNC_KEY_NOT_NULL_INSERT,
  TRIGGER_NODES_SYNC_KEY_NOT_NULL_UPDATE,
  DDL_ACTORS_TABLE,
  DDL_RESPONSIBILITIES_TABLE,
  DDL_RESPONSIBILITY_ASSIGNMENTS_TABLE,
  DDL_DATA_SOURCES_TABLE,
  DDL_TOOLS_TABLE,
  DDL_REMOTES_TABLE,
  DDL_REMOTE_ROUTING_TABLE,
  INDEX_REMOTE_ROUTING_PRIORITY,
  SEED_LIFECYCLE_STATE_FROM_STATUS,
  DDL_DEVICE_TOKENS,
  INDEX_DEVICE_TOKENS_USER,
  DDL_NODE_ACCESS,
  INDEX_NODE_ACCESS_NODE,
  DDL_ACCESS_REQUESTS,
  INDEX_ACCESS_REQUESTS_PENDING,
  INDEX_ACCESS_REQUESTS_STATUS,
  DDL_OAUTH_GRANTS,
  INDEX_OAUTH_GRANTS_USER,
  INDEX_OAUTH_GRANTS_ACCESS_HASH,
  INDEX_OAUTH_GRANTS_REFRESH_HASH,
  DDL_OAUTH_CODES,
  INDEX_OAUTH_CODES_HASH,
  DDL_SESSIONS,
  INDEX_SESSIONS_NODE,
  INDEX_SESSIONS_USER,
  INDEX_SESSIONS_STATE,
  INDEX_SESSIONS_TERMINAL,
  DDL_SESSION_SCOPE,
  INDEX_SESSION_SCOPE_SESSION,
  DDL_SESSION_RUNS,
  INDEX_SESSION_RUNS_SESSION,
} from "./schema-triggers.js";

// The migration that drops a thread's content from the graph db (#462).
// Named here because a personal workspace's boot holds exactly this one
// back until its one-time copy into content.db is complete.
export const SESSION_CONTENT_DROP_MIGRATION_ID = "040_sessions_drop_content";

interface Migration {
  id: string;
  // For legacy migrations: detect if already applied before the migrations
  // table existed. Return true to skip and just mark as applied.
  isApplied?: (db: DbClient) => Promise<boolean>;
  up: (db: DbClient) => Promise<void>;
}

// Migration 009 runner. Idempotent via IF NOT EXISTS clauses.
export async function runMigration009(db: DbClient): Promise<void> {
  await db.execute(DDL_REMOTES_TABLE);
  await db.execute(DDL_REMOTE_ROUTING_TABLE);
  await db.execute(INDEX_REMOTE_ROUTING_PRIORITY);
}

// Migration 013: nodes.sync_key (immutable path identity).
//
// 1. Add `sync_key TEXT` column (nullable initially — ALTER TABLE limit).
// 2. Backfill existing rows with collision-free slugs derived from name.
// 3. Install a partial UNIQUE index (`WHERE sync_key IS NOT NULL`).
// 4. Install BEFORE INSERT/UPDATE triggers that reject NULL or empty
//    string, giving the column the same enforcement as NOT NULL without
//    rebuilding the table.
//
// Idempotent and recoverable: each step checks current state before acting.
export async function runMigration013(db: DbClient): Promise<void> {
  const info = await db.execute("PRAGMA table_info(nodes)");
  const cols = new Set(info.rows.map((r) => r.name as string));

  if (!cols.has("sync_key")) {
    await db.execute("ALTER TABLE nodes ADD COLUMN sync_key TEXT");
  }

  // Backfill rows with NULL sync_key, deterministic order so re-runs match.
  const nullRows = await db.execute(
    "SELECT id, name FROM nodes WHERE sync_key IS NULL ORDER BY created_at ASC",
  );
  if (nullRows.rows.length > 0) {
    const existing = await db.execute(
      "SELECT sync_key FROM nodes WHERE sync_key IS NOT NULL",
    );
    const used = new Set<string>(existing.rows.map((r) => r.sync_key as string));
    for (const row of nullRows.rows) {
      const name = row.name as string;
      const id = row.id as string;
      const base = slugifyForSyncKey(name);
      let key = base.length > 0 ? base : `node-${ulid().toLowerCase().slice(-8)}`;
      while (used.has(key)) {
        key = `${base.length > 0 ? base : "node"}-${ulid().toLowerCase().slice(-6)}`;
      }
      used.add(key);
      await db.execute({
        sql: "UPDATE nodes SET sync_key = ? WHERE id = ?",
        args: [key, id],
      });
    }
  }

  await db.execute(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_sync_key ON nodes(sync_key) WHERE sync_key IS NOT NULL",
  );

  await db.execute(TRIGGER_NODES_SYNC_KEY_NOT_NULL_INSERT);
  await db.execute(TRIGGER_NODES_SYNC_KEY_NOT_NULL_UPDATE);
}

// Migration 011: drop the legacy Turso `local_mirrors` table. Per-device
// mirror paths now live exclusively in the local sync.db. Safe to run on
// any DB (DROP TABLE IF EXISTS is a no-op when the table is already gone).
export async function runMigration011(db: DbClient): Promise<void> {
  await db.execute("DROP TABLE IF EXISTS local_mirrors");
}

// Migration 012: drop the legacy `files.local_path` column.
//
// The path on the current device is now derived from the per-device mirror
// root + remote_path + sync_key at read time, so the persisted column is
// redundant and (worse) goes stale across devices and renames. libSQL /
// SQLite 3.35+ supports native ALTER TABLE DROP COLUMN; we gate on
// PRAGMA table_info so the migration is idempotent.
export async function runMigration012(db: DbClient): Promise<void> {
  const info = await db.execute("PRAGMA table_info(files)");
  const cols = new Set(info.rows.map((r) => r.name as string));
  if (cols.has("local_path")) {
    await db.execute("ALTER TABLE files DROP COLUMN local_path");
  }
}

// Migration 021: drop `files.description`. The per-file description was set
// once at store time and never maintained -- no update tool, no UI edit, and
// re-store leaves it untouched (COALESCE), so it drifted stale against the
// file's actual content. Removed in favour of no field at all. `description`
// is in no index or CHECK, so a native DROP COLUMN is safe; gated on
// PRAGMA table_info for idempotency (same shape as migration 012).
export async function runMigration021(db: DbClient): Promise<void> {
  const info = await db.execute("PRAGMA table_info(files)");
  const cols = new Set(info.rows.map((r) => r.name as string));
  if (cols.has("description")) {
    await db.execute("ALTER TABLE files DROP COLUMN description");
  }
}

// Migration 022: drop `nodes.summary` and `nodes.summary_updated_at`. The
// pair was scaffolded for a node-summary feature that was never wired: no
// code writes them and nothing reads them. Neither is in an index or CHECK,
// so native DROP COLUMN is safe; gated on PRAGMA table_info for idempotency.
export async function runMigration022(db: DbClient): Promise<void> {
  const info = await db.execute("PRAGMA table_info(nodes)");
  const cols = new Set(info.rows.map((r) => r.name as string));
  if (cols.has("summary_updated_at")) {
    await db.execute("ALTER TABLE nodes DROP COLUMN summary_updated_at");
  }
  if (cols.has("summary")) {
    await db.execute("ALTER TABLE nodes DROP COLUMN summary");
  }
}

// Migration 010: additively extend `files` with the columns needed to track
// the remote source-of-truth. Does NOT drop `local_path` — that happens in
// a later plan (migration 012). Each ALTER is gated by a column-existence
// check so the migration is safe to re-run.
export async function runMigration010(db: DbClient): Promise<void> {
  const info = await db.execute("PRAGMA table_info(files)");
  const existing = new Set(info.rows.map((r) => r.name as string));
  const additions: Array<[string, string]> = [
    ["remote_name", "ALTER TABLE files ADD COLUMN remote_name TEXT"],
    ["remote_path", "ALTER TABLE files ADD COLUMN remote_path TEXT"],
    ["current_remote_hash", "ALTER TABLE files ADD COLUMN current_remote_hash TEXT"],
    ["last_pushed_by", "ALTER TABLE files ADD COLUMN last_pushed_by TEXT"],
    ["last_pushed_at", "ALTER TABLE files ADD COLUMN last_pushed_at DATETIME"],
    ["is_native_format", "ALTER TABLE files ADD COLUMN is_native_format INTEGER NOT NULL DEFAULT 0"],
  ];
  for (const [col, sql] of additions) {
    if (!existing.has(col)) await db.execute(sql);
  }
}

// Migration 006: add actors, responsibilities, responsibility_assignments,
// data_sources, tools; add owner_id/lifecycle_state/goal columns to nodes;
// install validation + lifecycle-derivation triggers; seed lifecycle_state.
export async function runMigration006(db: DbClient): Promise<void> {
  // 1. actors table + indexes. Actors are global (no org_id, no description);
  // external_id is unique across the whole registry when set.
  await db.execute(DDL_ACTORS_TABLE);
  await db.execute("CREATE INDEX IF NOT EXISTS idx_actors_type ON actors(type)");
  await db.execute(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_actors_external ON actors(external_id) WHERE external_id IS NOT NULL",
  );

  // 2. responsibilities + index + node_type trigger
  await db.execute(DDL_RESPONSIBILITIES_TABLE);
  await db.execute("CREATE INDEX IF NOT EXISTS idx_responsibilities_node ON responsibilities(node_id)");
  await db.execute(TRIGGER_RESPONSIBILITIES_VALID_NODE_TYPE);

  // 3. responsibility_assignments (PK prevents duplicates)
  await db.execute(DDL_RESPONSIBILITY_ASSIGNMENTS_TABLE);

  // 4. data_sources + index + node_type trigger
  await db.execute(DDL_DATA_SOURCES_TABLE);
  await db.execute("CREATE INDEX IF NOT EXISTS idx_data_sources_node ON data_sources(node_id)");
  await db.execute(TRIGGER_DATA_SOURCES_VALID_NODE_TYPE);

  // 5. tools + index + node_type trigger
  await db.execute(DDL_TOOLS_TABLE);
  await db.execute("CREATE INDEX IF NOT EXISTS idx_tools_node ON tools(node_id)");
  await db.execute(TRIGGER_TOOLS_VALID_NODE_TYPE);

  // 6. Three new columns on nodes (additive ALTER TABLE).
  //    Must be idempotent: DDL_MIGRATION_006 runs before this migration on
  //    startup and creates the `actors` table, which in turn makes the old
  //    isApplied check return true before ALTER TABLE ran. If columns already
  //    exist (fresh install via updated DDL), skip — re-run must not crash.
  const info = await db.execute("PRAGMA table_info(nodes)");
  const existingCols = new Set(info.rows.map((r) => r.name as string));
  if (!existingCols.has("owner_id")) {
    await db.execute("ALTER TABLE nodes ADD COLUMN owner_id TEXT REFERENCES actors(id) ON DELETE SET NULL");
  }
  if (!existingCols.has("lifecycle_state")) {
    await db.execute("ALTER TABLE nodes ADD COLUMN lifecycle_state TEXT");
  }
  if (!existingCols.has("goal")) {
    await db.execute("ALTER TABLE nodes ADD COLUMN goal TEXT");
  }

  // 7. (legacy) Owner validation trigger — dropped by migration 014.
  // Owners may now be any actor; FK already enforces existence.

  // 8. Status derivation trigger (AFTER UPDATE OF lifecycle_state)
  await db.execute(TRIGGER_NODES_DERIVE_STATUS_FROM_LIFECYCLE);

  // 9. Lifecycle-state validation trigger
  await db.execute(TRIGGER_NODES_VALIDATE_LIFECYCLE_STATE);

  // 10. Seed lifecycle_state for existing rows based on current status+type
  await db.execute(SEED_LIFECYCLE_STATE_FROM_STATUS);
}

const MIGRATIONS: Migration[] = [
  // Legacy migration 001: CHECK constraints on nodes.type and edges.relation.
  {
    id: "001_enforce_types",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='nodes'",
        args: [],
      });
      return String(r.rows[0]?.sql ?? "").includes("CHECK(type IN");
    },
    up: async (db) => {
      await db.execute("PRAGMA foreign_keys = OFF");
      try {
        await db.execute(`CREATE TABLE nodes_new (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL CHECK(type IN (${NODE_TYPES_SQL})),
          name TEXT NOT NULL,
          description TEXT,
          summary TEXT,
          summary_updated_at DATETIME,
          meta TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          visibility TEXT NOT NULL DEFAULT 'team',
          created_by TEXT NOT NULL,
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          updated_at DATETIME NOT NULL DEFAULT (datetime('now'))
        )`);
        await db.execute(`INSERT INTO nodes_new (
          id, type, name, description, summary, summary_updated_at, meta,
          status, visibility, created_by, created_at, updated_at
        ) SELECT
          id, type, name, description, summary, summary_updated_at, meta,
          status, visibility, created_by, created_at, updated_at
        FROM nodes`);
        await db.execute("DROP TABLE nodes");
        await db.execute("ALTER TABLE nodes_new RENAME TO nodes");

        await db.execute(`CREATE TABLE edges_new (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL REFERENCES nodes(id),
          target_id TEXT NOT NULL REFERENCES nodes(id),
          relation TEXT NOT NULL CHECK(relation IN (${EDGE_RELATIONS_SQL})),
          meta TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at DATETIME NOT NULL DEFAULT (datetime('now'))
        )`);
        await db.execute(`INSERT INTO edges_new (
          id, source_id, target_id, relation, meta, created_by, created_at
        ) SELECT
          id, source_id, target_id, relation, meta, created_by, created_at
        FROM edges`);
        await db.execute("DROP TABLE edges");
        await db.execute("ALTER TABLE edges_new RENAME TO edges");

        await db.execute(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique ON edges(source_id, target_id, relation)",
        );
        await db.execute("CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id)");
        await db.execute("CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id)");
      } finally {
        await db.execute("PRAGMA foreign_keys = ON");
      }
    },
  },

  // Legacy migration 002: org-invariant triggers.
  {
    id: "002_org_invariant",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT name FROM sqlite_master WHERE type='trigger' AND name='prevent_multi_parent_org'",
        args: [],
      });
      return r.rows.length > 0;
    },
    up: async (db) => {
      const violations = await db.execute({
        sql: `
          SELECT id, type, name, org_count FROM (
            SELECT n.id AS id, n.type AS type, n.name AS name,
                   (SELECT COUNT(*)
                      FROM edges e
                      JOIN nodes t ON t.id = e.target_id
                     WHERE e.source_id = n.id
                       AND e.relation = 'belongs_to'
                       AND t.type = 'organization') AS org_count
              FROM nodes n
             WHERE n.type != 'organization'
          ) WHERE org_count != 1
        `,
        args: [],
      });
      if (violations.rows.length > 0) {
        const details = violations.rows
          .map(
            (r) =>
              `${String(r.type)}:${String(r.name)} (${String(r.id)}) has ${String(r.org_count)} belongs_to -> organization edges`,
          )
          .join("; ");
        throw new Error(
          `Organization invariant migration aborted: ${violations.rows.length} node(s) violate "exactly one belongs_to -> organization". Fix the data first, then restart. Offenders: ${details}`,
        );
      }
      await db.execute(TRIGGER_PREVENT_MULTI_PARENT_ORG);
      await db.execute(TRIGGER_PREVENT_ORPHAN_ON_EDGE_DELETE);
    },
  },

  // Legacy migration 003: pos_x, pos_y columns on nodes.
  {
    id: "003_positions",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='nodes'",
        args: [],
      });
      return String(r.rows[0]?.sql ?? "").includes("pos_x");
    },
    up: async (db) => {
      await db.execute("ALTER TABLE nodes ADD COLUMN pos_x REAL");
      await db.execute("ALTER TABLE nodes ADD COLUMN pos_y REAL");
    },
  },

  // New migration 004: CHECK constraints on status/visibility/event-type
  // enums, ULID length, timestamp sanity, self-loop prevention, json_valid
  // on refs. Recreates nodes, edges, events, files tables.
  {
    id: "004_check_constraints",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='nodes'",
        args: [],
      });
      return String(r.rows[0]?.sql ?? "").includes("CHECK(status IN");
    },
    up: async (db) => {
      // --- pre-migration data validation ---
      const badNodeStatuses = await db.execute(
        `SELECT DISTINCT status FROM nodes WHERE status NOT IN (${NODE_STATUSES_SQL})`,
      );
      if (badNodeStatuses.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: nodes contain invalid statuses: ${badNodeStatuses.rows.map((r) => r.status).join(", ")}`,
        );
      }
      const badVisibilities = await db.execute(
        `SELECT DISTINCT visibility FROM nodes WHERE visibility NOT IN (${NODE_VISIBILITIES_SQL})`,
      );
      if (badVisibilities.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: nodes contain invalid visibilities: ${badVisibilities.rows.map((r) => r.visibility).join(", ")}`,
        );
      }
      const badEventTypes = await db.execute(
        `SELECT DISTINCT type FROM events WHERE type NOT IN (${EVENT_TYPES_SQL})`,
      );
      if (badEventTypes.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: events contain invalid types: ${badEventTypes.rows.map((r) => r.type).join(", ")}`,
        );
      }
      const badEventStatuses = await db.execute(
        `SELECT DISTINCT status FROM events WHERE status NOT IN (${EVENT_STATUSES_SQL})`,
      );
      if (badEventStatuses.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: events contain invalid statuses: ${badEventStatuses.rows.map((r) => r.status).join(", ")}`,
        );
      }
      const badFileStatuses = await db.execute(
        `SELECT DISTINCT status FROM files WHERE status NOT IN (${FILE_STATUSES_SQL})`,
      );
      if (badFileStatuses.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: files contain invalid statuses: ${badFileStatuses.rows.map((r) => r.status).join(", ")}`,
        );
      }
      const selfLoops = await db.execute(
        "SELECT id FROM edges WHERE source_id = target_id",
      );
      if (selfLoops.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: ${selfLoops.rows.length} self-loop edge(s) found. Fix data first.`,
        );
      }
      const badTimestamps = await db.execute(
        "SELECT id, name FROM nodes WHERE updated_at < created_at",
      );
      if (badTimestamps.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: ${badTimestamps.rows.length} node(s) with updated_at < created_at. Fix data first.`,
        );
      }
      const badNodeIds = await db.execute(
        "SELECT id FROM nodes WHERE length(id) != 26",
      );
      if (badNodeIds.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: ${badNodeIds.rows.length} node(s) with non-ULID id (length != 26). Fix data first: ${badNodeIds.rows.map((r) => r.id).join(", ")}`,
        );
      }
      const badEdgeIds = await db.execute(
        "SELECT id FROM edges WHERE length(id) != 26",
      );
      if (badEdgeIds.rows.length > 0) {
        throw new Error(
          `Migration 004 aborted: ${badEdgeIds.rows.length} edge(s) with non-ULID id (length != 26). Fix data first: ${badEdgeIds.rows.map((r) => r.id).join(", ")}`,
        );
      }

      // --- recreate tables ---
      await db.execute("PRAGMA foreign_keys = OFF");
      try {
        // -- nodes --
        await db.execute(`CREATE TABLE nodes_new (
          id TEXT PRIMARY KEY CHECK(length(id) = 26),
          type TEXT NOT NULL CHECK(type IN (${NODE_TYPES_SQL})),
          name TEXT NOT NULL,
          description TEXT,
          summary TEXT,
          summary_updated_at DATETIME,
          meta TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN (${NODE_STATUSES_SQL})),
          visibility TEXT NOT NULL DEFAULT 'team' CHECK(visibility IN (${NODE_VISIBILITIES_SQL})),
          pos_x REAL,
          pos_y REAL,
          created_by TEXT NOT NULL,
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          updated_at DATETIME NOT NULL DEFAULT (datetime('now')),
          CHECK(updated_at >= created_at)
        )`);
        await db.execute(`INSERT INTO nodes_new (
          id, type, name, description, summary, summary_updated_at, meta,
          status, visibility, pos_x, pos_y, created_by, created_at, updated_at
        ) SELECT
          id, type, name, description, summary, summary_updated_at, meta,
          status, visibility, pos_x, pos_y, created_by, created_at, updated_at
        FROM nodes`);
        await db.execute("DROP TABLE nodes");
        await db.execute("ALTER TABLE nodes_new RENAME TO nodes");

        // -- edges --
        await db.execute(`CREATE TABLE edges_new (
          id TEXT PRIMARY KEY CHECK(length(id) = 26),
          source_id TEXT NOT NULL REFERENCES nodes(id),
          target_id TEXT NOT NULL REFERENCES nodes(id),
          relation TEXT NOT NULL CHECK(relation IN (${EDGE_RELATIONS_SQL})),
          meta TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          CHECK(source_id != target_id)
        )`);
        await db.execute(`INSERT INTO edges_new (
          id, source_id, target_id, relation, meta, created_by, created_at
        ) SELECT
          id, source_id, target_id, relation, meta, created_by, created_at
        FROM edges`);
        await db.execute("DROP TABLE edges");
        await db.execute("ALTER TABLE edges_new RENAME TO edges");
        await db.execute(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique ON edges(source_id, target_id, relation)",
        );
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id)",
        );
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id)",
        );

        // Recreate org-invariant triggers (dropped with edges table).
        await db.execute(TRIGGER_PREVENT_MULTI_PARENT_ORG);
        await db.execute(TRIGGER_PREVENT_ORPHAN_ON_EDGE_DELETE);

        // -- events --
        await db.execute(`CREATE TABLE events_new (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL REFERENCES nodes(id),
          type TEXT NOT NULL CHECK(type IN (${EVENT_TYPES_SQL})),
          content TEXT NOT NULL,
          meta TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN (${EVENT_STATUSES_SQL})),
          refs TEXT CHECK(refs IS NULL OR json_valid(refs)),
          task_ref TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at DATETIME NOT NULL DEFAULT (datetime('now'))
        )`);
        await db.execute(`INSERT INTO events_new (
          id, node_id, type, content, meta, status, refs, task_ref, created_by, created_at
        ) SELECT
          id, node_id, type, content, meta, status, refs, task_ref, created_by, created_at
        FROM events`);
        await db.execute("DROP TABLE events");
        await db.execute("ALTER TABLE events_new RENAME TO events");
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_events_node ON events(node_id)",
        );
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_events_status ON events(status)",
        );

        // -- files --
        await db.execute(`CREATE TABLE files_new (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL REFERENCES nodes(id),
          filename TEXT NOT NULL,
          local_path TEXT,
          status TEXT NOT NULL DEFAULT 'wip' CHECK(status IN (${FILE_STATUSES_SQL})),
          description TEXT,
          mime_type TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          updated_at DATETIME NOT NULL DEFAULT (datetime('now'))
        )`);
        await db.execute(`INSERT INTO files_new (
          id, node_id, filename, local_path, status, description, mime_type,
          created_by, created_at, updated_at
        ) SELECT
          id, node_id, filename, local_path, status, description, mime_type,
          created_by, created_at, updated_at
        FROM files`);
        await db.execute("DROP TABLE files");
        await db.execute("ALTER TABLE files_new RENAME TO files");
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_files_node ON files(node_id)",
        );
      } finally {
        await db.execute("PRAGMA foreign_keys = ON");
      }
    },
  },

  // Migration 005: ON DELETE CASCADE on all node FK references.
  {
    id: "005_cascade_delete",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='edges'",
        args: [],
      });
      return String(r.rows[0]?.sql ?? "").includes("ON DELETE CASCADE");
    },
    up: async (db) => {
      await db.execute("PRAGMA foreign_keys = OFF");
      try {
        // -- edges --
        await db.execute(`CREATE TABLE edges_new (
          id TEXT PRIMARY KEY CHECK(length(id) = 26),
          source_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
          target_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
          relation TEXT NOT NULL CHECK(relation IN (${EDGE_RELATIONS_SQL})),
          meta TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          CHECK(source_id != target_id)
        )`);
        await db.execute(`INSERT INTO edges_new (
          id, source_id, target_id, relation, meta, created_by, created_at
        ) SELECT
          id, source_id, target_id, relation, meta, created_by, created_at
        FROM edges`);
        await db.execute("DROP TABLE edges");
        await db.execute("ALTER TABLE edges_new RENAME TO edges");
        await db.execute(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique ON edges(source_id, target_id, relation)",
        );
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id)",
        );
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id)",
        );
        await db.execute(TRIGGER_PREVENT_MULTI_PARENT_ORG);
        await db.execute(TRIGGER_PREVENT_ORPHAN_ON_EDGE_DELETE);

        // -- events --
        await db.execute(`CREATE TABLE events_new (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
          type TEXT NOT NULL CHECK(type IN (${EVENT_TYPES_SQL})),
          content TEXT NOT NULL,
          meta TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN (${EVENT_STATUSES_SQL})),
          refs TEXT CHECK(refs IS NULL OR json_valid(refs)),
          task_ref TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at DATETIME NOT NULL DEFAULT (datetime('now'))
        )`);
        await db.execute(`INSERT INTO events_new (
          id, node_id, type, content, meta, status, refs, task_ref, created_by, created_at
        ) SELECT
          id, node_id, type, content, meta, status, refs, task_ref, created_by, created_at
        FROM events`);
        await db.execute("DROP TABLE events");
        await db.execute("ALTER TABLE events_new RENAME TO events");
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_events_node ON events(node_id)",
        );
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_events_status ON events(status)",
        );

        // -- files --
        await db.execute(`CREATE TABLE files_new (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
          filename TEXT NOT NULL,
          local_path TEXT,
          status TEXT NOT NULL DEFAULT 'wip' CHECK(status IN (${FILE_STATUSES_SQL})),
          description TEXT,
          mime_type TEXT,
          created_by TEXT NOT NULL REFERENCES users(id),
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          updated_at DATETIME NOT NULL DEFAULT (datetime('now'))
        )`);
        await db.execute(`INSERT INTO files_new (
          id, node_id, filename, local_path, status, description, mime_type,
          created_by, created_at, updated_at
        ) SELECT
          id, node_id, filename, local_path, status, description, mime_type,
          created_by, created_at, updated_at
        FROM files`);
        await db.execute("DROP TABLE files");
        await db.execute("ALTER TABLE files_new RENAME TO files");
        await db.execute(
          "CREATE INDEX IF NOT EXISTS idx_files_node ON files(node_id)",
        );

        // -- local_mirrors --
        await db.execute(`CREATE TABLE local_mirrors_new (
          user_id TEXT NOT NULL REFERENCES users(id),
          node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
          local_path TEXT NOT NULL,
          registered_at DATETIME NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (user_id, node_id)
        )`);
        await db.execute(`INSERT INTO local_mirrors_new (
          user_id, node_id, local_path, registered_at
        ) SELECT
          user_id, node_id, local_path, registered_at
        FROM local_mirrors`);
        await db.execute("DROP TABLE local_mirrors");
        await db.execute("ALTER TABLE local_mirrors_new RENAME TO local_mirrors");
      } finally {
        await db.execute("PRAGMA foreign_keys = ON");
      }
    },
  },

  // Migration 006: people + responsibilities + data sources + tools.
  {
    id: "006_people_responsibilities",
    isApplied: async (db) => {
      // Check BOTH the new table AND the three new columns on nodes.
      // DDL_MIGRATION_006 runs before this migration during ensureSchema()
      // and unconditionally creates the `actors` table, so checking only
      // that table would spuriously report "applied" on databases where
      // the ALTER TABLE statements never ran.
      const tableCheck = await db.execute({
        sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='actors'",
        args: [],
      });
      if (tableCheck.rows.length === 0) return false;
      const info = await db.execute("PRAGMA table_info(nodes)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return cols.has("owner_id") && cols.has("lifecycle_state") && cols.has("goal");
    },
    up: async (db) => {
      await runMigration006(db);
    },
  },

  // Migration 007: make actors global (cross-organizational).
  // Drops actors.org_id, the org-matching trigger and org-scoped indexes,
  // and rewrites the owner-validation trigger to drop its same-org check.
  {
    id: "007_actors_cross_org",
    isApplied: async (db) => {
      const tableCheck = await db.execute({
        sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='actors'",
        args: [],
      });
      if (tableCheck.rows.length === 0) return false;
      const info = await db.execute("PRAGMA table_info(actors)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return !cols.has("org_id");
    },
    up: async (db) => {
      await db.execute("PRAGMA foreign_keys = OFF");
      try {
        await db.execute("DROP TRIGGER IF EXISTS actors_org_must_be_organization");
        await db.execute("DROP TRIGGER IF EXISTS nodes_owner_must_be_real_person");
        await db.execute("DROP INDEX IF EXISTS idx_actors_org");
        await db.execute("DROP INDEX IF EXISTS idx_actors_org_external");

        await db.execute(`CREATE TABLE actors_new (
          id TEXT PRIMARY KEY CHECK(length(id) = 26),
          type TEXT NOT NULL CHECK(type IN ('person','automation')),
          name TEXT NOT NULL,
          description TEXT,
          is_placeholder INTEGER NOT NULL DEFAULT 0 CHECK(is_placeholder IN (0,1)),
          user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          notes TEXT,
          external_id TEXT,
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          updated_at DATETIME NOT NULL DEFAULT (datetime('now')),
          CHECK(type = 'person' OR (is_placeholder = 0 AND user_id IS NULL))
        )`);
        await db.execute(`INSERT INTO actors_new (
          id, type, name, description, is_placeholder, user_id, notes, external_id, created_at, updated_at
        ) SELECT
          id, type, name, description, is_placeholder, user_id, notes, external_id, created_at, updated_at
        FROM actors`);
        await db.execute("DROP TABLE actors");
        await db.execute("ALTER TABLE actors_new RENAME TO actors");

        await db.execute("CREATE INDEX IF NOT EXISTS idx_actors_type ON actors(type)");
        await db.execute(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_actors_external ON actors(external_id) WHERE external_id IS NOT NULL",
        );

        await db.execute(TRIGGER_NODES_OWNER_MUST_BE_REAL_PERSON);
      } finally {
        await db.execute("PRAGMA foreign_keys = ON");
      }
    },
  },

  // Migration 008: drop actors.description.
  {
    id: "008_actors_drop_description",
    isApplied: async (db) => {
      const tableCheck = await db.execute({
        sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='actors'",
        args: [],
      });
      if (tableCheck.rows.length === 0) return false;
      const info = await db.execute("PRAGMA table_info(actors)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return !cols.has("description");
    },
    up: async (db) => {
      await db.execute("PRAGMA foreign_keys = OFF");
      try {
        await db.execute("DROP TRIGGER IF EXISTS nodes_owner_must_be_real_person");
        await db.execute("DROP INDEX IF EXISTS idx_actors_type");
        await db.execute("DROP INDEX IF EXISTS idx_actors_external");

        await db.execute(`CREATE TABLE actors_new (
          id TEXT PRIMARY KEY CHECK(length(id) = 26),
          type TEXT NOT NULL CHECK(type IN ('person','automation')),
          name TEXT NOT NULL,
          is_placeholder INTEGER NOT NULL DEFAULT 0 CHECK(is_placeholder IN (0,1)),
          user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          notes TEXT,
          external_id TEXT,
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          updated_at DATETIME NOT NULL DEFAULT (datetime('now')),
          CHECK(type = 'person' OR (is_placeholder = 0 AND user_id IS NULL))
        )`);
        await db.execute(`INSERT INTO actors_new (
          id, type, name, is_placeholder, user_id, notes, external_id, created_at, updated_at
        ) SELECT
          id, type, name, is_placeholder, user_id, notes, external_id, created_at, updated_at
        FROM actors`);
        await db.execute("DROP TABLE actors");
        await db.execute("ALTER TABLE actors_new RENAME TO actors");

        await db.execute("CREATE INDEX IF NOT EXISTS idx_actors_type ON actors(type)");
        await db.execute(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_actors_external ON actors(external_id) WHERE external_id IS NOT NULL",
        );
        await db.execute(TRIGGER_NODES_OWNER_MUST_BE_REAL_PERSON);
      } finally {
        await db.execute("PRAGMA foreign_keys = ON");
      }
    },
  },

  // Migration 009: pluggable remote backends + routing rules.
  {
    id: "009_remotes_and_routing",
    isApplied: async (db) => {
      const r = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='remotes'",
      );
      if (r.rows.length === 0) return false;
      const r2 = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='remote_routing'",
      );
      return r2.rows.length > 0;
    },
    up: runMigration009,
  },

  // Migration 010: extend `files` with the columns needed to track the
  // remote source-of-truth. Additive only.
  {
    id: "010_files_remote_columns",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(files)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return [
        "remote_name",
        "remote_path",
        "current_remote_hash",
        "last_pushed_by",
        "last_pushed_at",
        "is_native_format",
      ].every((c) => cols.has(c));
    },
    up: runMigration010,
  },

  // Migration 011: drop the legacy Turso `local_mirrors` table.
  {
    id: "011_drop_turso_local_mirrors",
    isApplied: async (db) => {
      const r = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='local_mirrors'",
      );
      return r.rows.length === 0;
    },
    up: runMigration011,
  },

  // Migration 012: drop the legacy `files.local_path` column.
  {
    id: "012_drop_files_local_path",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(files)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return !cols.has("local_path");
    },
    up: runMigration012,
  },

  // Migration 013: nodes.sync_key (immutable path identity).
  {
    id: "013_nodes_sync_key",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(nodes)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      if (!cols.has("sync_key")) return false;
      const nulls = await db.execute(
        "SELECT COUNT(*) AS c FROM nodes WHERE sync_key IS NULL",
      );
      if (Number(nulls.rows[0].c) > 0) return false;
      const idx = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_nodes_sync_key'",
      );
      if (idx.rows.length === 0) return false;
      const trg = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name='nodes_sync_key_not_null_insert'",
      );
      return trg.rows.length > 0;
    },
    up: runMigration013,
  },

  // Migration 014: drop the "owner must be a real registered person" trigger.
  // Owners may now be any actor; FK on owner_id already guarantees existence.
  {
    id: "014_drop_owner_real_person_trigger",
    isApplied: async (db) => {
      const r = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name='nodes_owner_must_be_real_person'",
      );
      return r.rows.length === 0;
    },
    up: async (db) => {
      await db.execute("DROP TRIGGER IF EXISTS nodes_owner_must_be_real_person");
    },
  },

  // Migration 015: one files row per remote object. Dedupe first (keep the
  // most recently updated row per (node_id, remote_name, remote_path), ULID
  // tie-break = newest), then add the partial unique index that prevents the
  // SELECT-then-INSERT race from recreating duplicates.
  {
    id: "015_files_unique_remote",
    isApplied: async (db) => {
      const idx = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_files_unique_remote'",
      );
      return idx.rows.length > 0;
    },
    up: async (db) => {
      await db.execute(`
        DELETE FROM files WHERE remote_path IS NOT NULL AND id NOT IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY node_id, remote_name, remote_path
              ORDER BY updated_at DESC, id DESC
            ) AS rn
            FROM files WHERE remote_path IS NOT NULL
          ) WHERE rn = 1
        )`);
      await db.execute(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_files_unique_remote
           ON files(node_id, remote_name, remote_path) WHERE remote_path IS NOT NULL`,
      );
    },
  },

  // Migration 016: per-user identity (Google) columns on users +
  // device_tokens table for agent/MCP auth. Spec:
  // docs/archive/specs/2026-06-09-google-groups-auth-design.md §4.
  {
    id: "016_users_identity",
    up: async (db) => {
      const cols = await db.execute("PRAGMA table_info(users)");
      const names = new Set(cols.rows.map((r) => String(r.name)));
      if (!names.has("google_sub")) {
        await db.execute("ALTER TABLE users ADD COLUMN google_sub TEXT");
        await db.execute(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL",
        );
      }
      if (!names.has("avatar_url")) {
        await db.execute("ALTER TABLE users ADD COLUMN avatar_url TEXT");
      }
      if (!names.has("last_login_at")) {
        await db.execute("ALTER TABLE users ADD COLUMN last_login_at DATETIME");
      }
      await db.execute(DDL_DEVICE_TOKENS);
      await db.execute(INDEX_DEVICE_TOKENS_USER);
    },
  },

  // Migration 017: extend nodes.visibility CHECK with 'group'.
  // SQLite cannot ALTER a CHECK constraint; rebuild the nodes table following
  // the migration-004 recreate sequence with the current full column set.
  // After the rebuild, recreate the sync_key index and the two sync_key
  // NOT-NULL enforcement triggers (they fire ON nodes and are dropped with
  // the table), plus the lifecycle-derivation/validation triggers.
  {
    id: "017_nodes_visibility_group",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='nodes'",
        args: [],
      });
      return String(r.rows[0]?.sql ?? "").includes("'group'");
    },
    up: async (db) => {
      // The whole rebuild runs as ONE script over ONE connection via
      // executeMultiple. Per-statement db.execute() calls are unsafe for
      // this on Turso/libsql over HTTP: each statement may hit a different
      // connection, so `PRAGMA foreign_keys = OFF` does not stick and the
      // DROP TABLE fires FK cascades into the edges triggers mid-rebuild
      // (incident 2026-06-10: nodes emptied on production, recovered from
      // nodes_new). executeMultiple keeps the PRAGMA scoped to the script.
      await db.executeMultiple(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE nodes_new (
          id TEXT PRIMARY KEY CHECK(length(id) = 26),
          type TEXT NOT NULL CHECK(type IN (${NODE_TYPES_SQL})),
          name TEXT NOT NULL,
          description TEXT,
          summary TEXT,
          summary_updated_at DATETIME,
          meta TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN (${NODE_STATUSES_SQL})),
          visibility TEXT NOT NULL DEFAULT 'team' CHECK(visibility IN (${NODE_VISIBILITIES_SQL})),
          pos_x REAL,
          pos_y REAL,
          owner_id TEXT,
          lifecycle_state TEXT,
          goal TEXT,
          sync_key TEXT NOT NULL,
          created_by TEXT NOT NULL,
          created_at DATETIME NOT NULL DEFAULT (datetime('now')),
          updated_at DATETIME NOT NULL DEFAULT (datetime('now')),
          CHECK(updated_at >= created_at)
        );
        INSERT INTO nodes_new (
          id, type, name, description, summary, summary_updated_at, meta,
          status, visibility, pos_x, pos_y, owner_id, lifecycle_state, goal,
          sync_key, created_by, created_at, updated_at
        ) SELECT
          id, type, name, description, summary, summary_updated_at, meta,
          status, visibility, pos_x, pos_y, owner_id, lifecycle_state, goal,
          sync_key, created_by, created_at, updated_at
        FROM nodes;
        DROP TABLE nodes;
        ALTER TABLE nodes_new RENAME TO nodes;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_sync_key ON nodes(sync_key) WHERE sync_key IS NOT NULL;
        ${TRIGGER_NODES_SYNC_KEY_NOT_NULL_INSERT};
        ${TRIGGER_NODES_SYNC_KEY_NOT_NULL_UPDATE};
        ${TRIGGER_NODES_DERIVE_STATUS_FROM_LIFECYCLE};
        ${TRIGGER_NODES_VALIDATE_LIFECYCLE_STATE};
        PRAGMA foreign_keys = ON;
      `);
    },
  },

  // Migration 018: add events.logged_at — the immutable technical timestamp
  // (when the row was actually written), distinct from created_at which is now
  // the editable/backdatable event date. Additive ALTER gated on table_info so
  // it is safe to re-run. SQLite forbids a non-constant default on ADD COLUMN,
  // so the column is added nullable and backfilled to created_at; new inserts
  // always set it explicitly and the DDL carries the NOT NULL default for fresh
  // installs.
  {
    id: "018_events_logged_at",
    up: async (db) => {
      const info = await db.execute("PRAGMA table_info(events)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      if (!cols.has("logged_at")) {
        await db.execute("ALTER TABLE events ADD COLUMN logged_at DATETIME");
      }
      await db.execute(
        "UPDATE events SET logged_at = created_at WHERE logged_at IS NULL",
      );
    },
  },

  // Migration 019: node_access ACL table. Creates the table (fresh installs
  // already have it via DDL, so this is idempotent there), then backfills
  // every node's meta.access_group into a kind='group' row and strips the
  // key from meta -- the ACL table becomes the source of truth for group
  // sharing going forward.
  {
    id: "019_node_access",
    up: async (db) => {
      await db.execute(DDL_NODE_ACCESS);
      await db.execute(INDEX_NODE_ACCESS_NODE);

      // json_valid(meta) guards against a node with a corrupt/non-JSON meta
      // column: without it, json_extract() throws on that one row and
      // SQLite aborts the WHOLE query -- no node gets backfilled, not just
      // the offender. With the guard, invalid-JSON rows are simply excluded
      // from the backfill (they can't have had a valid access_group anyway)
      // and every other node still gets processed.
      const rows = await db.execute(
        `SELECT id, meta FROM nodes
          WHERE meta IS NOT NULL AND json_valid(meta)
            AND json_extract(meta, '$.access_group') IS NOT NULL`,
      );
      for (const r of rows.rows) {
        const meta: unknown = JSON.parse(String(r.meta));
        const group =
          meta !== null && typeof meta === "object" && "access_group" in meta
            ? meta.access_group
            : undefined;
        const email = String(group ?? "").toLowerCase();
        if (!email) continue;
        await db.execute({
          sql: `INSERT OR IGNORE INTO node_access (node_id, kind, principal, display_email, added_by)
                VALUES (?, 'group', ?, ?, 'migration')`,
          args: [String(r.id), email, email],
        });
        await db.execute({
          sql: `UPDATE nodes SET meta = json_remove(meta, '$.access_group') WHERE id = ?`,
          args: [String(r.id)],
        });
      }
    },
  },

  // Migration 020: nodes.access_mode (spec: "Rezim omezeni" in
  // 2026-07-04-node-sharing-design.md). Fresh installs already have the
  // column with the CHECK constraint via DDL, so this is idempotent there;
  // existing installs get it added with the same constant default and
  // CHECK -- SQLite accepts CHECK + a constant DEFAULT on ADD COLUMN as
  // long as the default itself satisfies the constraint (verified: 'private'
  // does), so no separate nullable-then-backfill dance is needed here
  // (unlike migration 018's logged_at, whose default was not constant).
  {
    id: "020_nodes_access_mode",
    up: async (db) => {
      const info = await db.execute("PRAGMA table_info(nodes)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      if (!cols.has("access_mode")) {
        await db.execute(
          "ALTER TABLE nodes ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'private' CHECK(access_mode IN ('private','request'))",
        );
      }
    },
  },

  // Migration 021: drop the unmaintained `files.description` column.
  {
    id: "021_drop_files_description",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(files)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return !cols.has("description");
    },
    up: runMigration021,
  },

  // Migration 022: drop the never-wired `nodes.summary(_updated_at)` columns.
  {
    id: "022_drop_nodes_summary",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(nodes)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return !cols.has("summary") && !cols.has("summary_updated_at");
    },
    up: runMigration022,
  },

  // Migration 023: pending_file_ops table (Task 6, deterministic file
  // reconciliation). Fresh installs already get it via DDL; existing
  // installs need it added explicitly.
  {
    id: "023_pending_file_ops",
    isApplied: async (db) => {
      const r = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='pending_file_ops'",
      );
      return r.rows.length > 0;
    },
    up: async (db) => {
      await db.execute(`CREATE TABLE IF NOT EXISTS pending_file_ops (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, node_id TEXT NOT NULL, file_id TEXT NOT NULL,
        payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
        created_at DATETIME NOT NULL DEFAULT (datetime('now')),
        updated_at DATETIME NOT NULL DEFAULT (datetime('now')))`);
      await db.execute(
        "CREATE INDEX IF NOT EXISTS idx_pending_file_ops_node ON pending_file_ops(node_id)",
      );
    },
  },

  // Migration 024: access_requests table (in-app "request access" flow for
  // access_mode='request' nodes). Fresh installs already get it via DDL;
  // existing installs need it added explicitly. Same DDL constants as the
  // fresh path so the two can never drift.
  {
    id: "024_access_requests",
    isApplied: async (db) => {
      const r = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='access_requests'",
      );
      return r.rows.length > 0;
    },
    up: runMigration024,
  },

  // Migration 025: oauth_grants + oauth_codes for the OAuth 2.1 connector
  // facade (docs/superpowers/specs/2026-08-31-oauth-connectors-design.md).
  // Fresh installs already get both tables via DDL; existing installs need
  // them added explicitly. Same DDL constants as the fresh path so the two
  // can never drift.
  {
    id: "025_oauth_grants_and_codes",
    isApplied: async (db) => {
      const r = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='oauth_grants'",
      );
      if (r.rows.length === 0) return false;
      const r2 = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='oauth_codes'",
      );
      return r2.rows.length > 0;
    },
    up: runMigration025,
  },

  // Migration 026: device_tokens.headless -- an admin-granted credential for
  // unattended/RALPH-style sessions (docs/superpowers/specs/
  // 2026-08-31-scope-sessions-redesign-design.md, phase 1). Session type
  // `headless` is derived from this flag; a headless-flagged token connecting
  // without ?home_node_id is refused at seed time (apps/server/mcp/
  // transport.ts). Constant DEFAULT 0 + CHECK is accepted directly on ADD
  // COLUMN (same shape as migration 020's access_mode), so no nullable-then-
  // backfill dance is needed.
  {
    id: "026_device_tokens_headless",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(device_tokens)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return cols.has("headless");
    },
    up: async (db) => {
      await db.execute(
        "ALTER TABLE device_tokens ADD COLUMN headless INTEGER NOT NULL DEFAULT 0 CHECK(headless IN (0,1))",
      );
    },
  },

  // Migration 027: sessions + session_scope (phase 2 of docs/superpowers/
  // specs/2026-08-31-scope-sessions-redesign-design.md, "Persistent
  // sessions"). Fresh installs already get both tables via DDL; existing
  // installs need them added explicitly. Same DDL constants as the fresh
  // path so the two can never drift.
  {
    id: "027_sessions",
    isApplied: async (db) => {
      const r = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'",
      );
      if (r.rows.length === 0) return false;
      const r2 = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='session_scope'",
      );
      return r2.rows.length > 0;
    },
    up: runMigration027,
  },

  // Migration 028: sessions.name + name_is_custom (phase 2 of docs/superpowers/
  // specs/2026-08-31-scope-sessions-redesign-design.md, "Naming & UI"). name
  // is NOT NULL -- every session always has a display name -- so existing
  // rows need a backfill matching domain/sessions.ts's
  // computeDefaultSessionName as it looked at the time (node name + ' · ' +
  // created_at's date part; 'Chat' for the anchor-less interactive_chat
  // rows). computeDefaultSessionName itself later grew a time-of-day
  // component (#272, "two sessions on the same node/day look identical") --
  // this backfill is intentionally left alone rather than reformatted to
  // match, since it only ever runs once against rows that already existed
  // before the name column did; a row created after #272 gets a time
  // component from computeDefaultSessionName directly, an old backfilled row
  // does not, and both are valid default-shaped names for their era.
  // name_is_custom
  // tracks whether a human has renamed the session: 0 means suspend-time
  // handoff-title enrichment (session-handoff.ts) is still allowed to
  // overwrite name; a REST rename (domain/sessions.ts's renameSession) sets
  // it to 1 so that enrichment never clobbers a deliberate choice.
  {
    id: "028_sessions_name",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(sessions)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return cols.has("name") && cols.has("name_is_custom");
    },
    up: runMigration028,
  },

  // Migration 029: nodes.health (phase 4 of docs/superpowers/specs/
  // 2026-08-31-scope-sessions-redesign-design.md, "Project health").
  // Meaningful for project nodes only, orthogonal to lifecycle_state.
  // Same shape as migration 020's access_mode: constant DEFAULT + CHECK on
  // ADD COLUMN, no nullable-then-backfill dance needed.
  {
    id: "029_nodes_health",
    up: async (db) => {
      const info = await db.execute("PRAGMA table_info(nodes)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      if (!cols.has("health")) {
        await db.execute(
          "ALTER TABLE nodes ADD COLUMN health TEXT NOT NULL DEFAULT 'on_track' CHECK(health IN ('on_track','at_risk','off_track'))",
        );
      }
    },
  },

  // Migration 030: sessions.node_id ON DELETE CASCADE -> SET NULL (#208).
  // CASCADE deleted the durable session record (and, transitively via its
  // own FK, session_scope's audit rows for OTHER nodes too, since they hang
  // off sessions.id) the moment its anchor node was deleted -- contradicting
  // the spec's "durable core outlives every CLI's transcript retention by
  // design". SQLite has no ALTER TABLE for an FK's ON DELETE clause, so this
  // is a table rebuild (same shape as migrations 007/008's actors rebuild).
  {
    id: "030_sessions_node_set_null",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'",
        args: [],
      });
      return String(r.rows[0]?.sql ?? "").includes("ON DELETE SET NULL");
    },
    up: runMigration030,
  },

  // Migration 031: idx_files_unique_remote drops remote_name from its key
  // (#201). registerLocalFile/registerFileRecordRemote no longer require a
  // resolvable remote -- a local-only workspace registers with remote_name
  // NULL -- but the old (node_id, remote_name, remote_path) index treats
  // every NULL remote_name as distinct (standard SQL NULL semantics), so it
  // could never dedupe re-registrations of the same file, and a later
  // storeFile resolving the remote would insert a second row instead of
  // backfilling the first. remote_path alone already identifies "the same
  // file" (derived purely from node identity, never from the remote), so
  // (node_id, remote_path) is both sufficient and NULL-safe.
  {
    id: "031_files_unique_remote_drop_remote_name",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_files_unique_remote'",
        args: [],
      });
      const sql = String(r.rows[0]?.sql ?? "");
      return sql.length > 0 && !sql.includes("remote_name");
    },
    up: async (db) => {
      // Dedupe on the NEW key first: two rows that previously differed only
      // by remote_name (e.g. a stale NULL-remote row alongside a since-
      // resolved one for the same path -- possible pre-fix, if a race ever
      // slipped past the old index) would now collide. Prefer keeping
      // whichever row has a resolved remote_name (more complete data) over
      // a NULL one, then the most recently updated.
      await db.execute(`
        DELETE FROM files WHERE remote_path IS NOT NULL AND id NOT IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY node_id, remote_path
              ORDER BY (remote_name IS NULL) ASC, updated_at DESC, id DESC
            ) AS rn
            FROM files WHERE remote_path IS NOT NULL
          ) WHERE rn = 1
        )`);
      await db.execute("DROP INDEX IF EXISTS idx_files_unique_remote");
      await db.execute(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_files_unique_remote
           ON files(node_id, remote_path) WHERE remote_path IS NOT NULL`,
      );
    },
  },

  // Migration 032: sessions.terminal_id (#218, phase 0 of docs/superpowers/
  // specs/2026-09-01-desktop-multi-window-design.md). Correlates a durable
  // session row with the PTY that spawned its CLI -- see DDL_SESSIONS'
  // comment. Same shape as migration 029's ADD COLUMN (no CHECK needed,
  // nullable, no backfill).
  {
    id: "032_sessions_terminal_id",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(sessions)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return cols.has("terminal_id");
    },
    up: async (db) => {
      await db.execute("ALTER TABLE sessions ADD COLUMN terminal_id TEXT");
      await db.execute(
        "CREATE INDEX IF NOT EXISTS idx_sessions_terminal ON sessions(terminal_id)",
      );
    },
  },
  // Index the node id that every file-tombstone lookup filters on. It lives
  // inside the JSON `detail` blob, so it needs a generated column to be
  // indexable at all. VIRTUAL: no stored bytes, computed on read, and the
  // index is what makes the lookup a seek instead of a scan of every file
  // tombstone ever written.
  {
    id: "033_audit_node_id_index",
    // Every file-tombstone lookup filters on the node id buried in
    // audit_log's JSON `detail`, and no index can cover a json_extract() in
    // a WHERE clause. `audit_node_id` is a VIRTUAL generated column (no
    // stored bytes) over that value, with a partial index on
    // (audit_node_id, timestamp DESC) WHERE target_type = 'file'.
    //
    // Keyed on the INDEX, not the column: a fresh install already carries
    // the column from the DDL CREATE TABLE, and the index is the only part
    // still missing there. The index cannot live in DDL at all — on an
    // existing database CREATE TABLE IF NOT EXISTS is a no-op, so the column
    // is absent until the ALTER below runs and the DDL loop would die on
    // "no such column: audit_node_id" before ever reaching this migration.
    isApplied: async (db) => {
      const res = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_audit_file_node_ts'",
      );
      return res.rows.length > 0;
    },
    up: async (db) => {
      // table_xinfo, not table_info: PRAGMA table_info omits generated
      // columns entirely, so on a fresh install this would report the column
      // missing and the ALTER would fail with "duplicate column name".
      const info = await db.execute("PRAGMA table_xinfo(audit_log)");
      if (!info.rows.some((r) => r.name === "audit_node_id")) {
        await db.execute(
          `ALTER TABLE audit_log ADD COLUMN audit_node_id TEXT
             GENERATED ALWAYS AS (json_extract(detail, '$.node_id')) VIRTUAL`,
        );
      }
      await db.execute(
        `CREATE INDEX IF NOT EXISTS idx_audit_file_node_ts
           ON audit_log(audit_node_id, timestamp DESC) WHERE target_type = 'file'`,
      );
    },
  },
  // Runner batch (docs/superpowers/specs/2026-09-12-runner-and-session-design.md):
  // the session becomes a task record (brief/runner/host_id/waiting_since),
  // profile_id is renamed to instance_id (same column, new meaning -- a
  // provider instance rather than a desktop spawn-env profile), and runs +
  // events get their own tables. session_runs/session_events are brand new
  // tables, so on both a fresh install and an upgrade the DDL replay in
  // ensureSchemaOn already creates them (CREATE TABLE IF NOT EXISTS) before
  // this migration runs -- only the ALTERs against the pre-existing sessions
  // table need to happen here. Batch B (the Postgres baseline, plan
  // docs/superpowers/plans/2026-09-12-infra-batch.md B2) must carry
  // session_runs and session_events, and these sessions columns, in its
  // baseline schema.
  {
    id: "034_sessions_runner_columns",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(sessions)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      return cols.has("instance_id");
    },
    up: async (db) => {
      const info = await db.execute("PRAGMA table_info(sessions)");
      const cols = new Set(info.rows.map((r) => r.name as string));
      if (!cols.has("brief")) await db.execute("ALTER TABLE sessions ADD COLUMN brief TEXT");
      if (!cols.has("runner")) await db.execute("ALTER TABLE sessions ADD COLUMN runner TEXT");
      if (!cols.has("host_id")) await db.execute("ALTER TABLE sessions ADD COLUMN host_id TEXT");
      if (!cols.has("waiting_since")) await db.execute("ALTER TABLE sessions ADD COLUMN waiting_since TEXT");
      if (cols.has("profile_id") && !cols.has("instance_id")) {
        await db.execute("ALTER TABLE sessions RENAME COLUMN profile_id TO instance_id");
      }
      await db.execute(DDL_SESSION_RUNS);
      await db.execute(INDEX_SESSION_RUNS_SESSION);
      // session_events used to be created here too; migration 040 (#462)
      // drops it, so the history no longer creates it on the way there.
    },
  },
  // #329: a server-generated handoff for a session with no local mirror on
  // this device has nowhere to write a file, so it is stored inline.
  {
    id: "035_sessions_handoff_inline",
    isApplied: async (db) => {
      const info = await db.execute("PRAGMA table_info(sessions)");
      return info.rows.some((r) => r.name === "handoff_inline");
    },
    up: async (db) => {
      await db.execute("ALTER TABLE sessions ADD COLUMN handoff_inline TEXT");
    },
  },
  // #374 ("the task canvas, threads in the left column, and the draft
  // state"): a thread is a session row from the moment it opens, before it
  // has a brief or a run -- 'draft' joins the state CHECK. SQLite cannot
  // ALTER a CHECK constraint, so this is a table rebuild (same shape as
  // migration 030's). #375 (model/effort columns) landed in the same batch,
  // so it extends this same migration rather than adding a 037.
  {
    id: "036_sessions_draft_state",
    isApplied: async (db) => {
      const r = await db.execute({
        sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'",
        args: [],
      });
      return String(r.rows[0]?.sql ?? "").includes("'draft'");
    },
    up: runMigration036,
  },
  // #338 (remote watcher on central): two new tables, no rebuild and no
  // index on an added column -- see docs/lessons-learned.md section 7.
  // remote_cursors holds the change-feed page token per remote,
  // remote_folder_cache the persistent folder id -> path ancestor cache
  // (read/written by domain/sync/drive-folder-cache.ts, #419).
  // The same two tables are in PG_BASELINE_DDL (schema.pg.ts); the Postgres
  // cutover has not run, so there is no pg-002.
  {
    id: "037_remote_watcher_tables",
    isApplied: async (db) => {
      const r = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('remote_cursors','remote_folder_cache')",
      );
      return r.rows.length === 2;
    },
    up: runMigration037,
  },
  // #418 (correlate Drive changes by file id): the backend's own stable
  // object id on every record, so a rename/move/hard delete reported by the
  // change feed finds the record whose path no longer matches. One ADD
  // COLUMN, no rebuild; the index on it lives in DDL_AFTER_MIGRATIONS
  // (schema-triggers.ts), never in the DDL replay that runs BEFORE this
  // migration -- docs/lessons-learned.md section 7. The same column is in
  // PG_BASELINE_DDL (schema.pg.ts); the Postgres cutover has not run, so
  // there is no pg-002.
  {
    id: "038_files_remote_file_id",
    isApplied: async (db) => {
      const r = await db.execute("PRAGMA table_info(files)");
      return r.rows.some((row) => String(row.name) === "remote_file_id");
    },
    up: runMigration038,
  },
  // v2 task surface (docs/superpowers/specs/2026-09-21-task-surface-v2-design.md,
  // "The context ring"): two nullable counters, two ADD COLUMNs, no
  // rebuild, no index -- docs/lessons-learned.md section 7. The same
  // columns are in DDL_SESSIONS, the 030/036 rebuild shapes and
  // PG_BASELINE_DDL; the Postgres cutover has not run, so no pg-002.
  {
    id: "039_sessions_context_counters",
    isApplied: async (db) => {
      const r = await db.execute("PRAGMA table_info(sessions)");
      return r.rows.some((row) => String(row.name) === "context_max_tokens");
    },
    up: runMigration039,
  },
  // #462, the central migration of docs/superpowers/specs/
  // 2026-09-22-local-sessions-design.md: a thread's content -- the first
  // message (`brief`), the inline handoff summary (`handoff_inline`) and
  // the transcript (`session_events`) -- lives on the device that ran it
  // (content.db, infra/device-content-db.ts) since #456, and every device
  // has copied its share there. The record keeps everything else.
  //
  // In a personal workspace this runs after the one-time copy out of the
  // graph db (boot/content-import.ts, keyed on content.db's
  // device_schema.version); the boot holds it back while that copy is
  // incomplete (ensureSchemaOn's holdSessionContentDrop), so no content is
  // dropped before it is on the device.
  //
  // isApplied is false while a `sessions_new` is lying around
  // (docs/lessons-learned.md section 7, point 4): a rebuild that died
  // between its DROP and its RENAME leaves the rows there, and a DDL replay
  // then recreates an empty `sessions` of the new shape that would
  // otherwise read as migrated. The up() then fails loudly on the existing
  // `sessions_new` instead of recording itself. The same shape is in
  // PG_BASELINE_DDL (schema.pg.ts); the Postgres cutover has not run, so
  // there is no pg-002.
  {
    id: SESSION_CONTENT_DROP_MIGRATION_ID,
    isApplied: async (db) => {
      const cols = await db.execute("PRAGMA table_info(sessions)");
      if (cols.rows.some((r) => r.name === "brief" || r.name === "handoff_inline")) return false;
      const tables = await db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_events','sessions_new')",
      );
      return tables.rows.length === 0;
    },
    up: runMigration040,
  },
  // #538 (docs/superpowers/specs/2026-09-25-localization-design.md, "Data
  // model and routes"): the user's UI language, "en" | "cs" | NULL (no
  // choice yet, the window keeps what it resolved). One ADD COLUMN with its
  // CHECK, no rebuild, no index -- docs/lessons-learned.md section 7. The
  // fresh DDL keeps the pre-016 users shape like google_sub does, so a fresh
  // install takes this migration too; the same column is in PG_BASELINE_DDL
  // and the Postgres cutover has not run, so there is no pg-002.
  {
    id: "041_users_locale",
    isApplied: async (db) => {
      const r = await db.execute("PRAGMA table_info(users)");
      return r.rows.some((row) => String(row.name) === "locale");
    },
    up: runMigration041,
  },
];

export async function runMigration041(db: DbClient): Promise<void> {
  await db.execute("ALTER TABLE users ADD COLUMN locale TEXT CHECK(locale IN ('en','cs'))");
}

// Table rebuild: sessions without brief and handoff_inline, and the
// graph db's session_events dropped (#462). ONE executeMultiple, like 030
// and 036: on Turso over HTTP a per-statement PRAGMA foreign_keys = OFF does
// not stick, and DROP TABLE sessions would cascade into session_scope and
// session_runs. session_events goes first -- it references sessions, and
// nothing references it. The source list names only columns the current
// shape has; the two content columns are simply not copied. A database
// that never had them (a fresh DDL install whose marker was cleared) takes
// the same rebuild, which is a plain copy then.
export async function runMigration040(db: DbClient): Promise<void> {
  await db.executeMultiple(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE IF EXISTS session_events;
    DROP INDEX IF EXISTS idx_sessions_node;
    DROP INDEX IF EXISTS idx_sessions_user;
    DROP INDEX IF EXISTS idx_sessions_state;
    DROP INDEX IF EXISTS idx_sessions_terminal;
    CREATE TABLE sessions_new (
      id TEXT PRIMARY KEY CHECK(length(id) = 26),
      node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      session_type TEXT NOT NULL CHECK(session_type IN ('interactive_task','interactive_chat','headless','env')),
      cli TEXT,
      instance_id TEXT,
      agent_session_id TEXT,
      terminal_id TEXT,
      runner TEXT,
      host_id TEXT,
      waiting_since TEXT,
      state TEXT NOT NULL DEFAULT 'running' CHECK(state IN ('running','suspended','closed','archived','draft')),
      handoff_path TEXT,
      handoff_hash TEXT,
      name TEXT NOT NULL DEFAULT '',
      name_is_custom INTEGER NOT NULL DEFAULT 0 CHECK(name_is_custom IN (0,1)),
      model TEXT,
      effort TEXT CHECK(effort IS NULL OR effort IN ('low','medium','high','xhigh','max')),
      context_used_tokens INTEGER,
      context_max_tokens INTEGER,
      created_at DATETIME NOT NULL DEFAULT (datetime('now')),
      last_active_at DATETIME NOT NULL DEFAULT (datetime('now')),
      closed_at DATETIME
    );
    INSERT INTO sessions_new (
      id, node_id, user_id, session_type, cli, instance_id, agent_session_id, terminal_id, runner,
      host_id, waiting_since, state, handoff_path, handoff_hash, name, name_is_custom, model, effort,
      context_used_tokens, context_max_tokens, created_at, last_active_at, closed_at
    ) SELECT
      id, node_id, user_id, session_type, cli, instance_id, agent_session_id, terminal_id, runner,
      host_id, waiting_since, state, handoff_path, handoff_hash, name, name_is_custom, model, effort,
      context_used_tokens, context_max_tokens, created_at, last_active_at, closed_at
    FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_new RENAME TO sessions;
    ${INDEX_SESSIONS_NODE};
    ${INDEX_SESSIONS_USER};
    ${INDEX_SESSIONS_STATE};
    ${INDEX_SESSIONS_TERMINAL};
    PRAGMA foreign_keys = ON;
  `);
}

export async function runMigration039(db: DbClient): Promise<void> {
  await db.execute("ALTER TABLE sessions ADD COLUMN context_used_tokens INTEGER");
  await db.execute("ALTER TABLE sessions ADD COLUMN context_max_tokens INTEGER");
}

export async function runMigration038(db: DbClient): Promise<void> {
  await db.execute("ALTER TABLE files ADD COLUMN remote_file_id TEXT");
}

export async function runMigration037(db: DbClient): Promise<void> {
  await db.execute(`CREATE TABLE IF NOT EXISTS remote_cursors (
    remote_name TEXT PRIMARY KEY,
    cursor TEXT NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT (datetime('now'))
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS remote_folder_cache (
    remote_name TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    path TEXT NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (remote_name, folder_id)
  )`);
}

export async function runMigration024(db: DbClient): Promise<void> {
  await db.execute(DDL_ACCESS_REQUESTS);
  await db.execute(INDEX_ACCESS_REQUESTS_PENDING);
  await db.execute(INDEX_ACCESS_REQUESTS_STATUS);
}

export async function runMigration025(db: DbClient): Promise<void> {
  await db.execute(DDL_OAUTH_GRANTS);
  await db.execute(INDEX_OAUTH_GRANTS_USER);
  await db.execute(INDEX_OAUTH_GRANTS_ACCESS_HASH);
  await db.execute(INDEX_OAUTH_GRANTS_REFRESH_HASH);
  await db.execute(DDL_OAUTH_CODES);
  await db.execute(INDEX_OAUTH_CODES_HASH);
}

export async function runMigration027(db: DbClient): Promise<void> {
  await db.execute(DDL_SESSIONS);
  await db.execute(INDEX_SESSIONS_NODE);
  await db.execute(INDEX_SESSIONS_USER);
  await db.execute(INDEX_SESSIONS_STATE);
  await db.execute(DDL_SESSION_SCOPE);
  await db.execute(INDEX_SESSION_SCOPE_SESSION);
}

export async function runMigration028(db: DbClient): Promise<void> {
  // Guarded (unlike the other ADD COLUMN steps here) because, unlike a
  // fresh install where isApplied() already prevents a second call, this
  // one is also called directly by tests exercising the up() function in
  // isolation -- ALTER TABLE ADD COLUMN itself has no "IF NOT EXISTS" form.
  const info = await db.execute("PRAGMA table_info(sessions)");
  const cols = new Set(info.rows.map((r) => r.name as string));
  if (cols.has("name") && cols.has("name_is_custom")) return;

  await db.execute(
    "ALTER TABLE sessions ADD COLUMN name TEXT NOT NULL DEFAULT ''",
  );
  await db.execute(
    "ALTER TABLE sessions ADD COLUMN name_is_custom INTEGER NOT NULL DEFAULT 0 CHECK(name_is_custom IN (0,1))",
  );
  // Backfill: same format as computeDefaultSessionName (apps/server/domain/
  // sessions.ts) -- '<node name> · <created_at date>', or 'Chat · <date>'
  // for the anchor-less interactive_chat rows.
  await db.execute(
    "UPDATE sessions SET name = 'Chat · ' || substr(created_at,1,10) WHERE node_id IS NULL",
  );
  await db.execute(
    `UPDATE sessions SET name = (SELECT n.name FROM nodes n WHERE n.id = sessions.node_id) || ' · ' || substr(sessions.created_at,1,10)
     WHERE node_id IS NOT NULL`,
  );
}

// Table rebuild: sessions.node_id ON DELETE CASCADE -> SET NULL. Same shape
// as migrations 007/008's actors rebuild (foreign_keys off, new table,
// copy, drop, rename, recreate indexes). No triggers reference `sessions`.
//
// The new table's shape always includes every column (and CHECK value) the
// CURRENT DDL_SESSIONS has (terminal_id from migration 032, #218;
// instance_id/brief/runner/host_id/waiting_since from migration 034, the
// runner batch; 'draft' and model/effort from migration 036, #374/#375) --
// a fresh install that already has them must not lose them when this
// rebuild runs (test/migration-030-sessions-node-set-null.test.ts's
// upgrade-path simulation exercises exactly this: DDL creates them, then
// only 030's marker is cleared). The source SELECT list, however, only
// names a later column when the table being rebuilt actually has it -- a
// genuine sequential upgrade of a pre-032/pre-034/pre-036 DB runs 030 (this
// function) before those columns exist at all, so unconditionally
// selecting them would fail with "no such column". Omitting one from the
// INSERT target list leaves it NULL, which the later migration's own ADD
// COLUMN would have produced anyway; profile_id/instance_id is a rename
// rather than an addition, so the source list picks whichever name is
// actually present instead of omitting it. The CHECK values ('draft', the
// effort enum) cannot be added "conditionally" the way a column can -- they
// are simply always the current full set, which is safe: a database that
// hasn't reached 036 yet has no row using them, and one that has must not
// have this rebuild reject re-inserting a row already in that state.
export async function runMigration030(db: DbClient): Promise<void> {
  // Resolve the branch BEFORE the script: the rebuild itself has to be a
  // single executeMultiple (below), so the shape check cannot sit between
  // two statements of it.
  const info = await db.execute("PRAGMA table_info(sessions)");
  const cols = new Set(info.rows.map((r) => r.name as string));
  const hasTerminalId = cols.has("terminal_id");
  const terminalIdCol = hasTerminalId ? ", terminal_id" : "";
  const profileSourceCol = cols.has("instance_id") ? "instance_id" : "profile_id";
  // #462: brief and handoff_inline are not part of the current shape
  // (migration 040), so a rebuild never carries them over.
  const runnerCols = ["runner", "host_id", "waiting_since"].filter((c) => cols.has(c));
  const runnerColList = runnerCols.length > 0 ? ", " + runnerCols.join(", ") : "";
  // #375: same "always the current full shape" rule as terminal_id
  // above -- a database that has already been through 036
  // (state allows 'draft', model/effort exist) but still needs 030's own
  // fix must not have this rebuild drop them, or lose a 'draft' row
  // outright (the CHECK below would reject re-inserting it).
  const modelEffortCols = ["model", "effort"].filter((c) => cols.has(c));
  const modelEffortColList = modelEffortCols.length > 0 ? ", " + modelEffortCols.join(", ") : "";
  // The whole rebuild runs as ONE script over ONE connection via
  // executeMultiple. Per-statement db.execute() calls are unsafe for this on
  // Turso/libsql over HTTP: each statement may hit a different connection,
  // so `PRAGMA foreign_keys = OFF` does not stick and `DROP TABLE sessions`
  // fires the FK cascade from session_scope (session_id REFERENCES
  // sessions(id) ON DELETE CASCADE), emptying it mid-rebuild. Exactly the
  // failure mode of incident 2026-06-10 (migration 017, nodes emptied on
  // production). Local file: SQLite holds the PRAGMA on its single
  // connection, which is why the per-statement version passed everywhere it
  // had run so far.
  await db.executeMultiple(`
    PRAGMA foreign_keys = OFF;
    DROP INDEX IF EXISTS idx_sessions_node;
    DROP INDEX IF EXISTS idx_sessions_user;
    DROP INDEX IF EXISTS idx_sessions_state;
    CREATE TABLE sessions_new (
      id TEXT PRIMARY KEY CHECK(length(id) = 26),
      node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      session_type TEXT NOT NULL CHECK(session_type IN ('interactive_task','interactive_chat','headless','env')),
      cli TEXT,
      instance_id TEXT,
      agent_session_id TEXT,
      terminal_id TEXT,
      runner TEXT,
      host_id TEXT,
      waiting_since TEXT,
      state TEXT NOT NULL DEFAULT 'running' CHECK(state IN ('running','suspended','closed','archived','draft')),
      handoff_path TEXT,
      handoff_hash TEXT,
      name TEXT NOT NULL DEFAULT '',
      name_is_custom INTEGER NOT NULL DEFAULT 0 CHECK(name_is_custom IN (0,1)),
      model TEXT,
      effort TEXT CHECK(effort IS NULL OR effort IN ('low','medium','high','xhigh','max')),
      context_used_tokens INTEGER,
      context_max_tokens INTEGER,
      created_at DATETIME NOT NULL DEFAULT (datetime('now')),
      last_active_at DATETIME NOT NULL DEFAULT (datetime('now')),
      closed_at DATETIME
    );
    INSERT INTO sessions_new (
      id, node_id, user_id, session_type, cli, instance_id, agent_session_id, state,
      handoff_path, handoff_hash, name, name_is_custom, created_at, last_active_at, closed_at${terminalIdCol}${runnerColList}${modelEffortColList}
    ) SELECT
      id, node_id, user_id, session_type, cli, ${profileSourceCol}, agent_session_id, state,
      handoff_path, handoff_hash, name, name_is_custom, created_at, last_active_at, closed_at${terminalIdCol}${runnerColList}${modelEffortColList}
    FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_new RENAME TO sessions;
    ${INDEX_SESSIONS_NODE};
    ${INDEX_SESSIONS_USER};
    ${INDEX_SESSIONS_STATE};
    ${INDEX_SESSIONS_TERMINAL};
    PRAGMA foreign_keys = ON;
  `);
}

// Table rebuild: sessions.state CHECK gains 'draft' (#374), and sessions
// gains model/effort (#375, added to this same migration rather than a
// 037 since both issues land in the same batch -- see CLAUDE.md's #374
// entry). By the time this runs (after 032/034/035 in sequence) an
// upgrading database's sessions table already carries every OTHER column
// the current DDL_SESSIONS has, so unlike migration 030's rebuild there is
// no need to branch on those -- but model/effort are new columns THIS
// migration introduces, so (like migration 028's name/name_is_custom) the
// source SELECT list omits them; the destination simply defaults them to
// NULL, same as a later ADD COLUMN would.
export async function runMigration036(db: DbClient): Promise<void> {
  await db.executeMultiple(`
    PRAGMA foreign_keys = OFF;
    DROP INDEX IF EXISTS idx_sessions_node;
    DROP INDEX IF EXISTS idx_sessions_user;
    DROP INDEX IF EXISTS idx_sessions_state;
    DROP INDEX IF EXISTS idx_sessions_terminal;
    CREATE TABLE sessions_new (
      id TEXT PRIMARY KEY CHECK(length(id) = 26),
      node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      session_type TEXT NOT NULL CHECK(session_type IN ('interactive_task','interactive_chat','headless','env')),
      cli TEXT,
      instance_id TEXT,
      agent_session_id TEXT,
      terminal_id TEXT,
      runner TEXT,
      host_id TEXT,
      waiting_since TEXT,
      state TEXT NOT NULL DEFAULT 'running' CHECK(state IN ('running','suspended','closed','archived','draft')),
      handoff_path TEXT,
      handoff_hash TEXT,
      name TEXT NOT NULL DEFAULT '',
      name_is_custom INTEGER NOT NULL DEFAULT 0 CHECK(name_is_custom IN (0,1)),
      model TEXT,
      effort TEXT CHECK(effort IS NULL OR effort IN ('low','medium','high','xhigh','max')),
      context_used_tokens INTEGER,
      context_max_tokens INTEGER,
      created_at DATETIME NOT NULL DEFAULT (datetime('now')),
      last_active_at DATETIME NOT NULL DEFAULT (datetime('now')),
      closed_at DATETIME
    );
    INSERT INTO sessions_new (
      id, node_id, user_id, session_type, cli, instance_id, agent_session_id, terminal_id, runner,
      host_id, waiting_since, state, handoff_path, handoff_hash, name, name_is_custom,
      created_at, last_active_at, closed_at
    ) SELECT
      id, node_id, user_id, session_type, cli, instance_id, agent_session_id, terminal_id, runner,
      host_id, waiting_since, state, handoff_path, handoff_hash, name, name_is_custom,
      created_at, last_active_at, closed_at
    FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_new RENAME TO sessions;
    ${INDEX_SESSIONS_NODE};
    ${INDEX_SESSIONS_USER};
    ${INDEX_SESSIONS_STATE};
    ${INDEX_SESSIONS_TERMINAL};
    PRAGMA foreign_keys = ON;
  `);
}

// The ids of every migration this build knows about, in declaration order.
// ensureSchemaOn compares the applied set against this to decide whether a
// database is already at the current schema version.
export const MIGRATION_IDS: readonly string[] = MIGRATIONS.map((m) => m.id);

// Applied migration ids, or null when the migrations table does not exist yet
// (a database created before it did). Null means "cannot tell" -- callers
// must take the full path.
export async function appliedMigrationIds(db: DbClient): Promise<Set<string> | null> {
  try {
    const r = await db.execute("SELECT id FROM migrations");
    return new Set(r.rows.map((row) => String(row.id)));
  } catch {
    return null;
  }
}

export interface RunMigrationsOptions {
  // Migration ids left unapplied (and unrecorded) on this pass; the next
  // pass without them runs them. Only ever the session content drop, while
  // a personal workspace's copy into content.db is incomplete.
  hold?: ReadonlySet<string>;
}

export async function runMigrations(db: DbClient, options: RunMigrationsOptions = {}): Promise<void> {
  // Ensure the migrations table exists (DDL already has it for fresh
  // installs, but this covers databases created before the table existed).
  await db.execute(
    `CREATE TABLE IF NOT EXISTS migrations (
      id TEXT PRIMARY KEY,
      applied_at DATETIME NOT NULL DEFAULT (datetime('now'))
    )`,
  );

  // One read of the applied set instead of one SELECT per migration. The
  // server has no embedded replica, so that loop was 32 sequential round
  // trips on every boot and grew by one with every migration added.
  const applied = (await appliedMigrationIds(db)) ?? new Set<string>();

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    if (options.hold?.has(migration.id)) {
      console.warn(`Migration ${migration.id} held back on this boot.`);
      continue;
    }

    if (migration.isApplied) {
      const applied = await migration.isApplied(db);
      if (applied) {
        await db.execute({
          sql: "INSERT INTO migrations (id) VALUES (?)",
          args: [migration.id],
        });
        continue;
      }
    }

    console.log(`Running migration ${migration.id}...`);
    await migration.up(db);

    // FK validation after schema-changing migrations. Non-fatal — migrations
    // that recreate tables with PRAGMA foreign_keys=OFF can produce
    // false-positive FK violations in libsql/Turso because the FK system
    // doesn't always refresh after table renames.
    const fkViolations = await db.execute("PRAGMA foreign_key_check");
    if (fkViolations.rows.length > 0) {
      console.warn(
        `FK check after migration ${migration.id}: ${fkViolations.rows.length} violation(s) detected (non-fatal). Run PRAGMA foreign_key_check manually to verify.`,
      );
    }

    await db.execute({
      sql: "INSERT INTO migrations (id) VALUES (?)",
      args: [migration.id],
    });
    console.log(`Migration ${migration.id} applied.`);
  }
}
