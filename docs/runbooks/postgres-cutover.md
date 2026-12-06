# Postgres cutover runbook

Batch B of `docs/superpowers/plans/2026-09-12-infra-batch.md`: central
leaves Turso for managed Postgres, and each local workspace leaves its
SQLite for embedded PGlite. This is a one-off data migration per database
(central once; each local workspace once, whenever its owner updates), not
part of the ordinary release flow (`docs/release-process.md`).

Order matters: this cutover (B5, `scripts/db-export.ts`/`scripts/db-import.ts`)
lands and is exercised **before** B4 removes libsql from the codebase
entirely, specifically so the rollback below still works. Do not attempt
this runbook against a build that has already dropped the libsql driver.

## Central: Turso → managed Postgres

Prerequisites: a managed Postgres instance reachable from the droplet
(Tempo), its connection string, and a sudo shell on the droplet
(`docs/deploy.md`).

0. **Pause deployments.** `sudo systemctl stop portuni-deploy.timer`: the
   deploy's pre-switch backup covers Turso only, so it stops by itself once
   `PORTUNI_DATABASE_URL` points at Postgres, and a deploy must not restart
   the server mid-cutover.
1. **Stop the server.** `sudo systemctl stop portuni` — no writes
   land on Turso while the export is in flight; a write that lands after
   the export but before the cutover is live is simply lost.
2. **Back up Turso first regardless** (the existing safety net,
   `docs/lessons-learned.md` §7 / `scripts/backup-turso.ts` —
   `deploy/release.sh` already runs this before every deploy; run it by hand
   here too since this is not going through a deploy):
   ```
   TURSO_URL=... TURSO_AUTH_TOKEN=... node --import tsx scripts/backup-turso.ts
   ```
3. **Export from Turso:**
   ```
   TURSO_URL=... TURSO_AUTH_TOKEN=... \
     node --import tsx scripts/db-export.ts /path/to/export-$(date +%Y%m%d)
   ```
   Prints a per-table row count; `manifest.json` in the output directory
   records a SHA-256 checksum per table and the source's own applied
   migration ids (reference only — see `apps/server/infra/db-export.ts`'s
   header for why those are never imported).
4. **Apply the Postgres baseline to the target**, then import:
   ```
   PORTUNI_DATABASE_URL=postgres://... node --import tsx -e '
     import("./apps/server/infra/schema.js").then(({ ensureSchema }) => ensureSchema());
   '
   PORTUNI_DATABASE_URL=postgres://... \
     node --import tsx scripts/db-import.ts /path/to/export-$(date +%Y%m%d)
   ```
   `db-import.ts` refuses outright if the target already has data (beyond
   the solo user `ensureSchema()` itself seeds) — see its own header
   comment. A refusal means either the target was not actually empty (stop
   and investigate) or this cutover already ran once.
5. **Point the droplet at Postgres.** Add `PORTUNI_DATABASE_URL=postgres://...`
   to `/etc/portuni/portuni.env` (the systemd `EnvironmentFile`,
   `docs/deploy.md`); leave `TURSO_URL`/`TURSO_AUTH_TOKEN` in place for
   now — the rollback below needs them.
6. **Start and verify:** `sudo systemctl start portuni`, then
   `curl -fsS https://api.portuni.com/health`. Spot-check a handful of
   nodes/sessions/files through the app against what the pre-cutover
   Turso database had, beyond the export manifest's row counts.

7. **Delete the export directory** once the cutover is verified:
   `rm -rf /path/to/export-$(date +%Y%m%d)`. It holds the whole database
   in plaintext (audit log, e-mail addresses, session transcripts); the
   export tool writes it owner-only (`0700`/`0600`), but nothing else
   removes it. Keep the Turso backup from step 2 as the rollback copy
   instead — it lives where `scripts/backup-turso.ts` already stores
   backups.
8. **Turn on provider-side backups** for the managed Postgres instance
   (point-in-time recovery or daily snapshots, whichever the provider
   offers). `scripts/backup-turso.ts` / `apps/server/infra/backup.ts` dump
   through `sqlite_master` and have no Postgres form; from this point on
   the pre-deploy safety net `docs/lessons-learned.md` §7 describes is the
   provider's backup, not that script. `deploy/release.sh` refuses to deploy
   while `PORTUNI_DATABASE_URL` is not libsql; it has to learn the Postgres
   backup (or check the provider's) before the timer is started again.

### Rollback

Until B4 removes libsql, rolling back is one env var: remove
`PORTUNI_DATABASE_URL` from `/etc/portuni/portuni.env` (or point it back at
`file:`/`libsql:` explicitly) and restart — `getDb()`
(`apps/server/infra/db.ts`) falls back to `TURSO_URL` exactly as it did
before the cutover, and Turso itself was never written to during the
export (step 1 stopped the server first), so it is still the
authoritative, current database. No data moves backward; the cutover
simply stops being used.

## Local workspace: SQLite → PGlite

Deferred to B4 (`feat(infra,desktop): PGlite is the local database, libsql
is gone`) — the desktop app drives this one itself (detect a legacy
`portuni.db`, run the same export/import pair against it, rename the old
file aside) rather than a human running these scripts by hand. This
section will be filled in when that issue lands.
