# Deploying the server (api.portuni.com)

The central server runs on the `utilities` droplet and deploys itself by
**pull**: a systemd timer on the droplet runs `deploy/release.sh` as the
unprivileged service user `portuni` every 5 minutes. GitHub has no access to
the server: no SSH key, no deploy secret, no workflow that reaches it. This is
the Tempo standard for services with their own database and migrations (the
model of `tempo-finance`'s `deploy/release.sh`), adopted after the server
moved off root logins and public SSH.

Why the care: the server migrates its database at boot, and migration 017 once
emptied `nodes` on production (`docs/lessons-learned.md` §7). Every deployment
is therefore a schema change until proven otherwise, and nothing is deployed
without a checked backup taken right before.

## What a run does

`deploy/release.sh` (its header is the reference):

1. **Target.** `git fetch` in `/opt/portuni/repo`; the target is the tip of
   `main`. Nothing to do when it is deployed, or when the commits since the
   deployed one touch nothing the server runs (`apps/server/`, `deploy/`,
   `scripts/backup-turso.ts`, `package.json`, `package-lock.json`,
   `tsconfig.json`): a restart drops every live WebSocket and session.
2. **Verify** (`deploy/verify.ts`, run from the deployed release as
   `current/deploy/verify.mjs`): the target is in `main`; every commit since
   the deployed one on the main line (first parents) is the merge commit of a
   PR merged into `main` (no direct pushes; the branch commits of a PR merged
   with a merge commit came in through that PR); the newest run of workflow `CI` for the **push** to `main` on the
   target concluded `success` (a green PR run is not enough). The repository
   is public, so the GitHub API needs no token; `GITHUB_TOKEN` (read-only)
   only raises the rate limit. CI still running = wait for the next run; a
   stop is reported and checked again after 30 minutes.
3. **Build** in a temporary git worktree as `portuni`: `npm ci`,
   `npm run build`, bundles of `deploy/verify.ts` and
   `scripts/backup-turso.ts`; the release (`dist/`, production
   `node_modules`, the deploy scripts, `REVISION`, `revision.env`) goes to
   `/opt/portuni/releases/<sha>`.
4. **Backup** of the Turso database (`scripts/backup-turso.ts`) into
   `/opt/portuni/backups` (0700, files 0600), checked before it is kept:
   size, the dump frame, a restore into an in-memory database with the same
   rows per table, rows in `nodes`. No good backup, no deployment. When
   `PORTUNI_DATABASE_URL` points at Postgres
   (`docs/runbooks/postgres-cutover.md`) the Turso backup would protect
   nothing, so the run stops until the deploy learns that database.
5. **Switch** `/opt/portuni/current` to the release, `sudo systemctl restart
   portuni.service` (the only sudo rule), then `/health` must answer with
   `revision` = the target SHA. When it does not, `current` goes back to the
   previous release and that is restarted. That returns the **code** only:
   migrations the new release ran stay, and the backup of step 4 is the way
   back for the data.

Exit codes: 0 deployed or nothing to do, 10 waiting (a human, a new commit,
CI), 1 failed, 2 error (network, API, usage). Stops and failures go to ntfy
and Inspector (when configured), once per target SHA and message.

## Layout on the droplet

```
/etc/portuni/portuni.env        server environment (root:portuni 0640), EnvironmentFile
/etc/portuni/deploy.env         deploy environment (root:portuni 0640), optional
/etc/sudoers.d/portuni          deploy/sudoers.d/portuni
/etc/systemd/system/portuni.service, portuni-deploy.service, portuni-deploy.timer
/opt/portuni/                   DEPLOY_ROOT, owned by portuni
  repo/                         git clone of honzapav/portuni (HTTPS)
  releases/<sha>/               built releases, the newest 5 besides current
  current -> releases/<sha>     what portuni.service runs
  data/                         server state (PORTUNI_DATA_DIR, HOME, cwd)
  backups/                      pre-deployment backups, 30 days
  state/                        lock, reported, failed, stopped
```

`deploy.env` (plain `KEY=value` lines, all optional): `NTFY_URL`,
`NTFY_TOKEN`, `INSPECTOR_INGEST_URL`, `INSPECTOR_INGEST_KEY`, `GITHUB_TOKEN`
(read-only), and any of the tunables in the header of `release.sh`.

## Operating it

- **Deploy now** (instead of waiting for the timer):
  `sudo systemctl start portuni-deploy.service`, then
  `journalctl -u portuni-deploy -n 100`.
- **Deploy a specific commit of main**, or retry a target whose health check
  failed (the timer does not retry it):
  `sudo -u portuni -H /opt/portuni/current/deploy/release.sh <sha>`.
- **What runs:** `curl -fsS http://127.0.0.1:4011/health` (`revision`),
  `readlink /opt/portuni/current`.
- **Pause deployments:** `sudo systemctl stop portuni-deploy.timer`
  (`start` to resume).
- **Back to an older release by hand:** as `portuni`,
  `ln -sfn /opt/portuni/releases/<sha> /opt/portuni/current.new && mv -Tf
  /opt/portuni/current.new /opt/portuni/current`, then
  `sudo systemctl restart portuni.service`. Pause the timer first, or it
  deploys the tip of main again.
- **Restore data** from a backup: the dump is plain SQL
  (`/opt/portuni/backups/portuni-backup-*.sql`), restorable with
  `turso db shell <target> < file.sql` into a new database; point
  `TURSO_URL` at it and restart.

The daily offsite backup (`portuni-backup.timer`, GCS) is separate and keeps
running; this deploy backup is the one taken right before each deployment.

## Installation (once, by a human on the droplet)

Run as a sudo user (root login is gone). It moves the server from the earlier
layout (rsync of `dist/` into `/opt/portuni`, `/opt/portuni/portuni.env`) to
the one above. The server is down only for the restart in step 7.

1. **Prerequisites.** `node -v` is 24 or newer at `/usr/bin/node` (the unit
   runs `node` from the system PATH), `npm`, `git`, `curl`, `flock`
   (`util-linux`) are installed. `id portuni` exists (system user, home
   `/opt/portuni`). Save the current state:
   `sudo systemctl cat portuni > ~/portuni.service.pre-pull` and
   `sudo tar czf ~/opt-portuni-pre-pull.tgz --exclude=node_modules -C /opt portuni`.
2. **Environment.**
   ```
   sudo install -d -m 0750 -o root -g portuni /etc/portuni
   sudo install -m 0640 -o root -g portuni /opt/portuni/portuni.env /etc/portuni/portuni.env
   sudo install -m 0640 -o root -g portuni /dev/null /etc/portuni/deploy.env
   sudoedit /etc/portuni/deploy.env   # NTFY_URL, NTFY_TOKEN, INSPECTOR_INGEST_URL, INSPECTOR_INGEST_KEY; GITHUB_TOKEN optional
   ```
   `HOST`/`PORT` in `portuni.env` no longer matter (the unit pins
   127.0.0.1:4011).
3. **Root-owned files out of `/opt/portuni`.** The directory becomes writable
   by `portuni`, which could then replace anything in it. Move the daily
   backup's files and point its unit at the new paths:
   ```
   sudo grep -rn '/opt/portuni' /etc/systemd/system/portuni-backup.* /opt/portuni/backup-turso.sh
   sudo install -d -m 0700 /etc/portuni-backup
   sudo mv /opt/portuni/backup-turso.sh /opt/portuni/gcs-backup-sa.json /etc/portuni-backup/
   # edit the paths grep printed: the script, the key, and portuni.env -> /etc/portuni/portuni.env
   sudo systemctl daemon-reload && sudo systemctl start portuni-backup.service
   systemctl status portuni-backup.service   # Result=success
   ```
   Any other server state in `/opt/portuni` (anything but `dist/`,
   `node_modules/`, `package*.json`, `portuni.env`), and whatever the old
   unit's working directory holds, goes to `/opt/portuni/data` in step 4.
4. **Layout and clone.**
   ```
   sudo chown portuni:portuni /opt/portuni
   sudo install -d -m 0755 -o portuni -g portuni /opt/portuni/releases /opt/portuni/state /opt/portuni/data
   sudo install -d -m 0700 -o portuni -g portuni /opt/portuni/backups
   sudo -u portuni -H git clone https://github.com/honzapav/portuni.git /opt/portuni/repo
   ```
5. **Sudo rule.**
   ```
   sudo visudo -cf /opt/portuni/repo/deploy/sudoers.d/portuni
   sudo install -m 0440 -o root -g root /opt/portuni/repo/deploy/sudoers.d/portuni /etc/sudoers.d/portuni
   sudo -u portuni sudo -n -l   # lists only: /usr/bin/systemctl restart portuni.service
   ```
6. **Units** (installed, the new server unit not started yet):
   ```
   sudo install -m 0644 /opt/portuni/repo/deploy/systemd/portuni.service \
     /opt/portuni/repo/deploy/systemd/portuni-deploy.service \
     /opt/portuni/repo/deploy/systemd/portuni-deploy.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```
7. **First deployment.** Builds the tip of main, takes and checks the backup,
   switches `current` and restarts `portuni.service`, now the new unit:
   ```
   sudo -u portuni -H /opt/portuni/repo/deploy/release.sh bootstrap "$(sudo -u portuni git -C /opt/portuni/repo rev-parse origin/main)"
   curl -fsS http://127.0.0.1:4011/health    # {"status":"ok","revision":"<sha>"}
   curl -fsS https://api.portuni.com/health
   ```
   If health fails, there is no previous release to go back to: restore the
   old unit (`~/portuni.service.pre-pull` into
   `/etc/systemd/system/portuni.service`), `daemon-reload`, restart, and read
   `journalctl -u portuni -n 100`.
8. **Timer.**
   ```
   sudo systemctl enable --now portuni-deploy.timer
   systemctl list-timers portuni-deploy.timer
   sudo systemctl start portuni-deploy.service && journalctl -u portuni-deploy -n 30   # "... is deployed; nothing to do"
   ```
9. **Clean up.** `sudo rm -rf /opt/portuni/dist /opt/portuni/node_modules
   /opt/portuni/package.json /opt/portuni/package-lock.json
   /opt/portuni/portuni.env`. In GitHub, delete the secrets the old workflow
   used: `gh secret delete VPS_SSH_KEY -R honzapav/portuni` (and `VPS_HOST`,
   `TURSO_URL`, `TURSO_AUTH_TOKEN`), and remove the public half of the deploy
   key from the droplet's `authorized_keys`.
