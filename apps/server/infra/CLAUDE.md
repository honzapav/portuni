# Server infra

Mechanism and reasoning: `docs/architecture/database-and-dialects.md`.

## Rules

- A migration is written in both dialects: a `MIGRATIONS` entry (libsql) and
  an extension of `PG_BASELINE_DDL`; no `pg-002` until the cutover. Read
  `docs/lessons-learned.md` §7 first. A table rebuild is one
  `executeMultiple`; an index on a column a migration adds never goes into
  the DDL replay.
- Call sites use `infra/sql.ts` (`nowExpr`, `jsonField`,
  `jsonArrayElementsText`, `insertIgnore`, `isUniqueViolation`,
  `constraintViolation`, `tableExistsSql`); no `PRAGMA`,
  `datetime('now')`, `INSERT OR IGNORE`, `json_extract`, `COLLATE NOCASE`,
  lenient `GROUP BY` or SQL-side relative dates in runtime code.
- Timestamps read back as `YYYY-MM-DD HH:MM:SS` UTC text on every driver.
- Tests open their db with `openTestDb()`; only migration and libsql-DDL
  tests pin `"libsql"`. `npm test` runs in the gate; `npm run test:pglite`
  runs in CI on every PR and by hand before a schema or query change is
  claimed green on both drivers. No fixed sleeps, wait for a signal or an
  injected clock.
- The `sessions` rebuilds in migrations 030, 036 and 040, `DDL_SESSIONS`
  and `PG_BASELINE_DDL` each carry the full current shape; a new `sessions`
  column goes into all of them. `content.db` has its own DDL and version
  row (`infra/device-content-db.ts`) and never a `MIGRATIONS` entry; a
  personal workspace copies its old content into it before `ensureSchema`
  and holds 040 back until that copy is complete.
