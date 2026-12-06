#!/usr/bin/env bash
# Release of the Portuni server on its droplet (docs/deploy.md).
#
#   deploy/release.sh                     deploy the tip of main (timer)
#   deploy/release.sh <sha>               deploy a commit of main by hand (the same
#                                         checks; also retries a failed target)
#   deploy/release.sh bootstrap <sha>     first deployment into an empty DEPLOY_ROOT;
#                                         no deployed SHA to compare the range with
#
# Run as the service user (portuni), never as root. The timer
# (deploy/systemd/portuni-deploy.timer) runs the copy of this script in the
# deployed release, so a new version of it and of verify applies from the next
# deployment. Steps:
#   1. git fetch main; target = tip of main (or <sha>); nothing to do when it is
#      deployed, or when deployed..target changes nothing the server runs
#      (SERVER_PATHS): a restart drops every live WebSocket and session
#   2. verify (deploy/verify.mjs of the DEPLOYED release): only commits merged
#      through a PR, a green push run of workflow CI on the target
#   3. build in a temporary worktree: npm ci, npm run build, bundles of verify
#      and of the backup; the release (dist/, production node_modules, the
#      deploy scripts, REVISION, revision.env) goes to releases/<sha>
#   4. backup of the Turso database (the server migrates it at boot), checked
#      by restoring it in memory; without a good backup nothing is deployed
#   5. switch `current`, restart portuni.service (the one sudo rule),
#      /health must answer with the target SHA; when it does not, back to the
#      previous release (code only: migrations the new release ran stay, the
#      backup of step 4 is the way back for the data)
#
# Exit: 0 deployed or nothing to do, 10 stopped and waiting (a human, a new
# commit, or CI still running), 1 failed, 2 error (network, API, usage). A stop
# or failure is reported once per target SHA to Inspector and ntfy.
#
# Configuration: environment. systemd loads both files for the timer; a run by
# hand reads them here.
#   SERVER_ENV             /etc/portuni/portuni.env, the server's EnvironmentFile.
#                          Only TURSO_URL, TURSO_AUTH_TOKEN and PORTUNI_DATABASE_URL
#                          are read from it, line by line, when not already set: it
#                          is systemd syntax (a JSON value is not a shell word), so it
#                          is never sourced
#   DEPLOY_ENV             /etc/portuni/deploy.env, plain KEY=value lines, sourced
#   DEPLOY_ROOT            /opt/portuni (repo/, releases/, current, state/, backups/)
#   GITHUB_TOKEN           optional read-only token for verify; VERIFY_REPO owner/name
#   BACKUP_MIN_BYTES       smallest acceptable dump, default 100000
#   BACKUP_KEEP_DAYS       pre-deploy backups older than this are deleted, default 30
#   DEPLOY_UNIT            unit restarted after the switch, default portuni.service
#   SYSTEMCTL              default "sudo -n systemctl"
#   HEALTH_URL             default http://127.0.0.1:4011/health
#   HEALTH_TRIES, HEALTH_INTERVAL  default 150 tries 2 s apart: the server runs
#                          its migrations at boot and listens only after them, so
#                          the wait covers a long migration (a restart cut short
#                          would kill it)
#   STOP_RECHECK_SECONDS   a target verify stopped is checked again after this,
#                          default 1800 (keeps unauthenticated API use low)
#   NTFY_URL, NTFY_TOKEN, INSPECTOR_INGEST_URL, INSPECTOR_INGEST_KEY  reports
#   KEEP_RELEASES          default 5
#   VERIFY_CMD             command of the check; default node current/deploy/verify.mjs
#   NODE, NPM, GIT, CURL   binaries
set -uo pipefail

SERVER_ENV=${SERVER_ENV:-/etc/portuni/portuni.env}
DEPLOY_ENV=${DEPLOY_ENV:-/etc/portuni/deploy.env}
if [[ -r $DEPLOY_ENV ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$DEPLOY_ENV"
  set +a
fi
# env_value <file> <key>: the value of the last KEY=value line, one pair of
# surrounding quotes removed (systemd EnvironmentFile syntax, no expansion).
env_value() {
  local line
  line=$(grep -E "^[[:space:]]*(export[[:space:]]+)?$2=" "$1" 2> /dev/null | tail -n 1) || return 1
  line=${line#*=}
  if [[ $line =~ ^\"(.*)\"$ || $line =~ ^\'(.*)\'$ ]]; then
    line=${BASH_REMATCH[1]}
  fi
  printf '%s' "$line"
}
for key in TURSO_URL TURSO_AUTH_TOKEN PORTUNI_DATABASE_URL; do
  if [[ -z ${!key:-} && -r $SERVER_ENV ]] && value=$(env_value "$SERVER_ENV" "$key"); then
    printf -v "$key" '%s' "$value"
  fi
  # shellcheck disable=SC2163
  [[ -n ${!key:-} ]] && export "$key"
done

DEPLOY_ROOT=${DEPLOY_ROOT:-/opt/portuni}
REPO=$DEPLOY_ROOT/repo
RELEASES=$DEPLOY_ROOT/releases
CURRENT=$DEPLOY_ROOT/current
STATE=$DEPLOY_ROOT/state
BACKUPS=${BACKUP_DIR:-$DEPLOY_ROOT/backups}
BACKUP_MIN_BYTES=${BACKUP_MIN_BYTES:-100000}
BACKUP_KEEP_DAYS=${BACKUP_KEEP_DAYS:-30}
DEPLOY_UNIT=${DEPLOY_UNIT:-portuni.service}
SYSTEMCTL=${SYSTEMCTL:-sudo -n systemctl}
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:4011/health}
HEALTH_TRIES=${HEALTH_TRIES:-150}
HEALTH_INTERVAL=${HEALTH_INTERVAL:-2}
STOP_RECHECK_SECONDS=${STOP_RECHECK_SECONDS:-1800}
KEEP_RELEASES=${KEEP_RELEASES:-5}
NODE=${NODE:-node}
NPM=${NPM:-npm}
GIT=${GIT:-git}
CURL=${CURL:-curl}

# What the server runs: a range of commits touching none of these is not
# deployed (the old deploy-server.yml rule, plus the deploy itself).
SERVER_PATHS='^(apps/server/|deploy/|scripts/backup-turso\.ts$|package\.json$|package-lock\.json$|tsconfig\.json$)'

EXIT_OK=0
EXIT_FAILED=1
EXIT_ERROR=2
EXIT_WAIT=10

say() { printf '%s release: %s\n' "$(date -u +%FT%TZ)" "$*"; }

TARGET=""
# Reports a stop or a failure to Inspector and ntfy, once per target SHA and message.
report() {
  local kind=$1 msg=$2 key
  say "$kind: $msg"
  [[ -n $TARGET ]] || return 0
  mkdir -p "$STATE/reported"
  key="$STATE/reported/$TARGET"
  if [[ -f $key ]] && grep -qxF "$kind: $msg" "$key"; then
    return 0
  fi
  printf '%s\n' "$kind: $msg" >> "$key"
  if [[ -n ${NTFY_URL:-} ]]; then
    "$CURL" -fsS -m 10 ${NTFY_TOKEN:+-H "Authorization: Bearer $NTFY_TOKEN"} \
      -H "Title: portuni deploy ${TARGET:0:12}: $kind" -H "Priority: high" \
      -d "$msg" "$NTFY_URL" > /dev/null || say "ntfy report failed"
  fi
  if [[ -n ${INSPECTOR_INGEST_URL:-} && -n ${INSPECTOR_INGEST_KEY:-} ]]; then
    local now body
    now=$(date -u +%FT%TZ)
    # Inspector groups failures by the normalized message and does not
    # normalize commit SHAs: the message for Inspector has them as <sha>, one
    # group per reason. The SHA stays in runId and context; ntfy and the log get
    # the message as it is.
    body=$("$NODE" -e '
      const [project, job, status, at, sha, full] = process.argv.slice(1);
      const message = full.replace(/\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g, "<sha>");
      process.stdout.write(JSON.stringify({ project, job, runId: `${sha}-${at}`,
        startedAt: at, finishedAt: at, status, error: { message, context: { sha, message: full } } }));
    ' portuni deploy failure "$now" "$TARGET" "$kind: $msg")
    "$CURL" -fsS -m 10 -H "Authorization: Bearer $INSPECTOR_INGEST_KEY" \
      -H 'Content-Type: application/json' -d "$body" "$INSPECTOR_INGEST_URL" > /dev/null \
      || say "Inspector report failed"
  fi
}

stop_wait() { report stop "$1"; exit $EXIT_WAIT; }
fail() { report failure "$1"; exit $EXIT_FAILED; }

usage() {
  sed -n '3,8p' "$0" >&2
  exit $EXIT_ERROR
}

# ---- arguments

MODE=timer
case ${1:-} in
  "") ;;
  bootstrap)
    MODE=bootstrap
    TARGET=${2:-}
    [[ -n $TARGET && -z ${3:-} ]] || usage
    ;;
  -*) usage ;;
  *)
    MODE=manual
    TARGET=$1
    [[ -z ${2:-} ]] || usage
    ;;
esac

if [[ $(id -u) -eq 0 ]]; then
  say "run as the service user, not root: sudo -u portuni $0 $*"
  exit $EXIT_ERROR
fi
[[ -e $REPO/.git ]] || { say "$REPO is not a git clone of the repository"; exit $EXIT_ERROR; }
mkdir -p "$RELEASES" "$STATE" "$BACKUPS"
chmod 700 "$BACKUPS"

# One run at a time (the timer and a human).
exec 9> "$STATE/lock"
if ! flock -n 9; then
  say "another release run holds $STATE/lock"
  exit $EXIT_OK
fi
# Leftovers of a run that was killed (timeout, reboot) mid-build.
rm -rf "$DEPLOY_ROOT"/build.*
"$GIT" -C "$REPO" worktree prune

# ---- 1. target

if ! "$GIT" -C "$REPO" fetch --quiet origin main; then
  say "git fetch failed"
  exit $EXIT_ERROR
fi
if [[ -z $TARGET ]]; then
  TARGET=$("$GIT" -C "$REPO" rev-parse origin/main)
elif ! TARGET=$("$GIT" -C "$REPO" rev-parse --verify --quiet "$TARGET^{commit}"); then
  say "${1:-} is not a commit"
  TARGET=""
  exit $EXIT_ERROR
fi
if ! "$GIT" -C "$REPO" merge-base --is-ancestor "$TARGET" origin/main; then
  stop_wait "target $TARGET is not in main"
fi

DEPLOYED=""
if [[ -f $CURRENT/REVISION ]]; then
  DEPLOYED=$(cat "$CURRENT/REVISION")
fi
case $MODE in
  bootstrap)
    if [[ -n $DEPLOYED ]]; then
      say "a release is deployed ($DEPLOYED); bootstrap is only for the first deployment"
      exit $EXIT_ERROR
    fi
    ;;
  *)
    if [[ -z $DEPLOYED ]]; then
      say "no release is deployed ($CURRENT/REVISION); the first deployment is: release.sh bootstrap <sha>"
      exit $EXIT_ERROR
    fi
    if [[ $DEPLOYED == "$TARGET" ]]; then
      say "$TARGET is deployed; nothing to do"
      exit $EXIT_OK
    fi
    if ! "$GIT" -C "$REPO" merge-base --is-ancestor "$DEPLOYED" "$TARGET"; then
      stop_wait "deployed $DEPLOYED is not an ancestor of target $TARGET; a human decides (docs/deploy.md)"
    fi
    if [[ $MODE == timer ]]; then
      if ! "$GIT" -C "$REPO" diff --name-only "$DEPLOYED" "$TARGET" | grep -Eq "$SERVER_PATHS"; then
        say "$DEPLOYED..$TARGET changes nothing the server runs; nothing to do"
        exit $EXIT_OK
      fi
      if [[ -f $STATE/failed/$TARGET ]]; then
        say "target $TARGET failed before ($(head -n 1 "$STATE/failed/$TARGET")); waiting for a new commit in main or a human: release.sh $TARGET"
        exit $EXIT_WAIT
      fi
    fi
    ;;
esac
say "mode $MODE, deployed ${DEPLOYED:-none}, target $TARGET"

# ---- 2. verify, from the deployed release

stopped=$STATE/stopped/$TARGET
# run_verify <command...>: 0 = may deploy; exits on pending, stop or error.
run_verify() {
  local out rc
  out=$("$@" 2>&1)
  rc=$?
  printf '%s\n' "$out"
  case $rc in
    0)
      # Fail closed: exit 0 alone is not an answer (a verify that never ran
      # its checks exits 0 too).
      if [[ $(tail -n 1 <<< "$out") != "verify: ok" ]]; then
        say "verify exited 0 without \"verify: ok\"; nothing deployed, next run"
        exit $EXIT_ERROR
      fi
      rm -f "$stopped"
      ;;
    10)
      if [[ $(tail -n 1 <<< "$out") == "verify: pending" ]]; then
        say "CI of $TARGET is not finished; next run"
        exit $EXIT_WAIT
      fi
      mkdir -p "$STATE/stopped"
      tail -n 1 <<< "$out" > "$stopped"
      stop_wait "verify stopped: $(grep -E '^  STOP  |^verify: ' <<< "$out" | paste -sd'|' -)"
      ;;
    *)
      say "verify failed (exit $rc); next run"
      exit $EXIT_ERROR
      ;;
  esac
}
verify_cmd=()
if [[ -n ${VERIFY_CMD:-} ]]; then
  read -r -a verify_cmd <<< "$VERIFY_CMD"
fi

if [[ $MODE == timer && -f $stopped ]]; then
  age=$(($(date +%s) - $(stat -c %Y "$stopped" 2> /dev/null || echo 0)))
  if [[ $age -lt $STOP_RECHECK_SECONDS ]]; then
    say "verify stopped $TARGET ${age}s ago ($(head -n 1 "$stopped")); next check after ${STOP_RECHECK_SECONDS}s"
    exit $EXIT_WAIT
  fi
fi
# Bootstrap has no deployed release to run verify from: it runs the target's
# own verify after the build (step 3).
if [[ $MODE != bootstrap ]]; then
  if [[ ${#verify_cmd[@]} -eq 0 ]]; then
    verify_cmd=("$NODE" "$CURRENT/deploy/verify.mjs")
  fi
  run_verify "${verify_cmd[@]}" --deployed "$DEPLOYED" --target "$TARGET"
fi

# ---- 3. build the release

REL=$RELEASES/$TARGET
if [[ ! -f $REL/REVISION ]]; then
  BUILD=$(mktemp -d "$DEPLOY_ROOT/build.XXXXXX")
  cleanup_build() {
    "$GIT" -C "$REPO" worktree remove --force "$BUILD/src" > /dev/null 2>&1 || true
    rm -rf "$BUILD"
  }
  trap cleanup_build EXIT
  say "build $TARGET in $BUILD"
  "$GIT" -C "$REPO" worktree add --quiet --detach "$BUILD/src" "$TARGET" \
    || fail "git worktree of $TARGET failed"
  stage=$BUILD/release
  # Not part of an && or || list: set -e applies inside the subshell only then.
  (
    set -e
    export SKIP_SIMPLE_GIT_HOOKS=1
    cd "$BUILD/src"
    # A target without these could not be checked, backed up or deployed by the
    # next run.
    test -f deploy/verify.ts
    test -f deploy/release.sh
    test -f scripts/backup-turso.ts
    "$NPM" ci --no-audit --no-fund
    "$NPM" run build
    mkdir -p "$stage/deploy"
    node_modules/.bin/esbuild deploy/verify.ts --bundle --platform=node --format=esm \
      --target=node22 --outfile="$stage/deploy/verify.mjs"
    node_modules/.bin/esbuild scripts/backup-turso.ts --bundle --platform=node --format=esm \
      --target=node22 --packages=external --outfile="$stage/deploy/backup-turso.mjs"
    cp -R dist "$stage/dist"
    cp package.json package-lock.json "$stage/"
    cp deploy/release.sh "$stage/deploy/release.sh"
    chmod 755 "$stage/deploy/release.sh"
    cd "$stage"
    "$NPM" ci --omit=dev --no-audit --no-fund
  ) > "$BUILD/build.log" 2>&1
  rc=$?
  if [[ $rc -ne 0 ]]; then
    tail -n 30 "$BUILD/build.log"
    fail "npm ci or build of $TARGET failed"
  fi
  [[ -s $stage/dist/index.js ]] || fail "build of $TARGET has no dist/index.js"
  printf '%s\n' "$TARGET" > "$stage/REVISION"
  printf 'PORTUNI_REVISION=%s\n' "$TARGET" > "$stage/revision.env"
  rm -rf "$REL"
  mv "$stage" "$REL"
  cleanup_build
  trap - EXIT
  say "release $REL ready"
fi
if [[ $MODE == bootstrap ]]; then
  if [[ ${#verify_cmd[@]} -eq 0 ]]; then
    verify_cmd=("$NODE" "$REL/deploy/verify.mjs")
  fi
  run_verify "${verify_cmd[@]}" --first --target "$TARGET"
fi

# ---- 4. backup, checked

# The backup reads the libsql database the server uses. After a cutover to
# Postgres (docs/runbooks/postgres-cutover.md) it would back up the idle Turso
# database and protect nothing: stop instead.
case ${PORTUNI_DATABASE_URL:-} in
  "" | file:* | libsql:*) ;;
  *) stop_wait "PORTUNI_DATABASE_URL is not libsql; the Turso backup does not cover the live database, so nothing is deployed (docs/deploy.md)" ;;
esac
[[ -n ${TURSO_URL:-} ]] || fail "TURSO_URL is not set ($SERVER_ENV); no backup, nothing deployed"
say "backup before deploying $TARGET"
backup_out=$("$NODE" "$REL/deploy/backup-turso.mjs" --out-dir "$BACKUPS" --min-bytes "$BACKUP_MIN_BYTES" 2>&1)
rc=$?
printf '%s\n' "$backup_out"
backup=$(sed -n 's/^backup ok: //p' <<< "$backup_out" | tail -n 1)
if [[ $rc -ne 0 || -z $backup || ! -s $backup ]]; then
  fail "backup failed or did not pass its check; nothing deployed: $(tail -n 1 <<< "$backup_out")"
fi
say "backup ok: $backup"

# ---- 5. switch, restart, health

PREVIOUS=""
if [[ -L $CURRENT ]]; then
  PREVIOUS=$(readlink "$CURRENT")
fi

switch_to() {
  ln -sfn "$1" "$CURRENT.new" && mv -Tf "$CURRENT.new" "$CURRENT"
}

restart() {
  # Without the lock descriptor: a started process must not hold the lock.
  $SYSTEMCTL restart "$DEPLOY_UNIT" 9>&-
}

healthy() { # healthy <revision>
  local want=$1 i body=""
  for ((i = 1; i <= HEALTH_TRIES; i++)); do
    if body=$("$CURL" -fsS -m 5 "$HEALTH_URL" 2> /dev/null) && "$NODE" -e '
        const b = JSON.parse(process.argv[1]);
        process.exit(b.status === "ok" && b.revision === process.argv[2] ? 0 : 1);
      ' "$body" "$want" 2> /dev/null; then
      return 0
    fi
    [[ $i -lt $HEALTH_TRIES ]] && sleep "$HEALTH_INTERVAL"
  done
  say "health: last answer ${body:-none}"
  return 1
}

switch_to "$REL"
say "current -> $REL"
if restart && healthy "$TARGET"; then
  say "deployed $TARGET (health ok)"
  rm -f "$STATE/failed/$TARGET"
else
  mkdir -p "$STATE/failed"
  printf 'health check failed %s\n' "$(date -u +%FT%TZ)" > "$STATE/failed/$TARGET"
  if [[ -n $PREVIOUS ]]; then
    switch_to "$PREVIOUS"
    if restart && healthy "$(cat "$PREVIOUS/REVISION")"; then
      fail "health of $TARGET failed; back to $PREVIOUS, healthy (code only: migrations stay; backup $backup)"
    fi
    fail "health of $TARGET failed; back to $PREVIOUS, which is NOT healthy either (migrations stay; backup $backup)"
  fi
  # Nothing deployed works: no `current` either, so the timer does not take the
  # broken release for the deployed one (docs/deploy.md, Installation step 7).
  rm -f "$CURRENT"
  fail "health of $TARGET failed; no previous release to go back to, current removed (backup $backup)"
fi

# Old releases: keep the newest KEEP_RELEASES besides the current one.
current_real=$(readlink "$CURRENT")
mapfile -t old < <(ls -1dt "$RELEASES"/*/ 2> /dev/null | sed 's:/$::' | grep -vxF "$current_real" | tail -n +"$((KEEP_RELEASES + 1))")
for d in "${old[@]}"; do
  rm -rf "$d"
done
# Old backups.
find "$BACKUPS" -maxdepth 1 -name 'portuni-backup-*.sql' -type f -mtime +"$BACKUP_KEEP_DAYS" -delete
exit $EXIT_OK
