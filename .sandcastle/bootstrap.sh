#!/usr/bin/env bash
# Copy to <repo>/.sandcastle/bootstrap.sh, commit it, and drive the loop with
# one command from a clean clone:
#   ssh -t <host> 'cd <repo> && ./.sandcastle/bootstrap.sh start'
# It installs the pinned harness when .sandcastle/node_modules is missing and
# hands over to sandcastle-loop, which builds the Docker image itself.
#
# Exit 75: another start of this repo holds the update lock and did not let
# go in time. Nothing was changed; run the same command again.
#
# The Dispatcher's commands (`run --theme`, and `themes`, `status`, `stop`,
# `cleanup` with `--json`) print one JSON object on stdout and nothing else
# there, also when this script refuses or fails before the launcher:
# `{"schema":1,"error":{"reason":…,"message":…,"retryable":…}}` with reason
# `update-in-progress` (exit 75), `update-lock-failed`, `node-missing`,
# `install-failed` or `harness-too-old` (exit 1), `launcher-crashed` (exit
# 75: a reading command's launcher ended without an answer), and
# `bootstrap-failed` (exit 1) for anything else that ends this script.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The command (the first argument that is no flag and no flag's value) and
# whether stdout is one JSON object, as the launcher decides it
# (commands/run.mts, invocation): `run` with arguments always, `themes`,
# `status`, `stop` and `cleanup` with `--json`. A bare `run` is the session of
# an older launcher's loop.
BOOT_COMMAND=""
BOOT_JSON=""
BOOT_ANSWERED=""
boot_args() {
  local arg value="" json="" count=0
  for arg in "$@"; do
    count=$((count + 1))
    if [[ -n "$value" ]]; then
      value=""
    elif [[ "$arg" == --run-id || "$arg" == --run || "$arg" == --theme || "$arg" == --account ]]; then
      value=1
    elif [[ "$arg" == --json ]]; then
      json=1
    elif [[ "$arg" != --* && -z "$BOOT_COMMAND" ]]; then
      BOOT_COMMAND="$arg"
    fi
  done
  case "$BOOT_COMMAND" in
    run) if ((count > 1)); then BOOT_JSON=1; fi ;;
    themes | status | stop | cleanup) BOOT_JSON="$json" ;;
  esac
}

# Ends the script: the message on stderr and, for a JSON command, the error
# object on stdout. $1 reason, $2 message, $3 retryable (true/false), $4 exit code.
boot_fail() {
  echo "$2" >&2
  boot_reply "$1" "$2" "$3"
  exit "$4"
}

# The error object of a JSON command, once: control characters are left out
# of the message, backslashes and quotes escaped.
boot_reply() {
  local message
  if [[ -z "$BOOT_JSON" || -n "$BOOT_ANSWERED" ]]; then return 0; fi
  BOOT_ANSWERED=1
  message="$(printf '%s' "$2" | tr '\n\t\r' '   ' | LC_ALL=C tr -d '\000-\037\177' | sed 's/\\/\\\\/g; s/"/\\"/g')" || message="$1"
  printf '{"schema":1,"error":{"reason":"%s","message":"%s","retryable":%s}}\n' \
    "$1" "$message" "$3"
}

# On any exit of this script that has not answered: a JSON command still gets
# its one object. First in every EXIT trap, while $? is the exit status.
boot_on_exit() {
  local code=$?
  if ((code != 0)); then
    boot_reply bootstrap-failed "bootstrap.sh ended with exit $code before the launcher answered; see stderr." false
  fi
}
trap boot_on_exit EXIT

boot_args "$@"

# nvm is not on PATH in non-interactive shells (ssh, tmux): pick the newest
# installed node, otherwise npm is not found.
if ! command -v node >/dev/null 2>&1; then
  # Without nvm the ls fails: under `set -e -o pipefail` both the assignment
  # and a bare `[[ ... ]] && export` would end the script with no message.
  NVM_NODE="$(ls -d "$HOME/.nvm/versions/node"/*/bin 2>/dev/null | sort -V | tail -1)" || NVM_NODE=""
  if [[ -n "$NVM_NODE" ]]; then export PATH="$NVM_NODE:$PATH"; fi
fi
# ssh sessions get a minimal PATH: Homebrew (tmux, docker CLI) and the Docker
# CLI shipped inside Docker.app are missing.
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin"

if ! command -v npm >/dev/null 2>&1; then
  boot_fail node-missing "No node/npm found (PATH and ~/.nvm/versions/node/*/bin); install node 22+ on this machine." false 1
fi

# Several runs of one repo are started at once. The launcher replaces the
# install under its update lock (src/update-lock.mts in the harness); the
# install below, and the moment the launcher's files are read, must not fall
# into another start's `npm ci`. So this script takes the same lock, with the
# same files: holding the lock is owning the highest `<n>.json` in the lock
# directory, created with a hard link (atomic, fails when the name exists),
# and letting go is writing `<n>.released`. A holder is its pid and the time
# that process started; one that is gone or older than an hour holds nothing.
# The start time is written exactly as the launcher writes it
# (processStartedAt): on Linux the boot id and the start in clock ticks from
# /proc, where ps can be a second off between two calls; elsewhere what
# `ps -o lstart=` prints.
LOCK_DIR="$HERE/logs/update-lock"
LOCK_WAIT_SECONDS="${SANDCASTLE_LOCK_WAIT_SECONDS:-900}"
LOCK_STALE_MS=3600000
LOCK_GENERATION=""
LOCK_OS="$(uname -s)"
LOCK_PROC="/proc"
unset SANDCASTLE_UPDATE_LOCK

# Prints when process $1 started; nothing when that cannot be read.
lock_started() {
  local stat boot
  if [[ "$LOCK_OS" == Linux ]]; then
    stat="$(cat "$LOCK_PROC/$1/stat" 2>/dev/null)" || return 0
    boot="$(cat "$LOCK_PROC/sys/kernel/random/boot_id" 2>/dev/null)" || return 0
    # The command name is in parentheses and may hold spaces: the fields are
    # counted from the last `)`. The start time is field 22, the 20th after it.
    # shellcheck disable=SC2086
    set -- ${stat##*)}
    if [[ -n "$boot" && "${20:-}" =~ ^[0-9]+$ ]]; then echo "$boot:${20}"; fi
    return 0
  fi
  LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //; s/ $//' || true
}

lock_highest() {
  local max=0 file n
  for file in "$LOCK_DIR"/*.json; do
    n="${file##*/}"
    n="${n%.json}"
    if [[ "$n" =~ ^[0-9]+$ ]] && ((n > max)); then max="$n"; fi
  done
  echo "$max"
}

# Prints the pid holding generation $1; nothing when it is free.
lock_holder() {
  local n="$1" text pid at started now
  if [[ "$n" -eq 0 || -e "$LOCK_DIR/$n.released" ]]; then return 0; fi
  text="$(cat "$LOCK_DIR/$n.json" 2>/dev/null)" || return 0
  pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' <<<"$text")"
  at="$(sed -n 's/.*"at":\([0-9][0-9]*\).*/\1/p' <<<"$text")"
  started="$(sed -n 's/.*"started":"\([^"]*\)".*/\1/p' <<<"$text")"
  if [[ -z "$pid" || -z "$at" ]]; then return 0; fi
  now="$(($(date +%s) * 1000))"
  if ((now - at > LOCK_STALE_MS)); then return 0; fi
  if ! kill -0 "$pid" 2>/dev/null; then return 0; fi
  if [[ -n "$started" ]]; then
    now="$(lock_started "$pid")"
    if [[ -n "$now" && "$now" != "$started" ]]; then return 0; fi
  fi
  echo "$pid"
}

lock_acquire() {
  local deadline n holder token temp started failure announced=""
  mkdir -p "$LOCK_DIR"
  deadline="$(($(date +%s) + LOCK_WAIT_SECONDS))"
  token="$$-$(date +%s)-$RANDOM$RANDOM"
  while :; do
    n="$(($(lock_highest) + 1))"
    holder="$(lock_holder "$((n - 1))")"
    if [[ -n "$holder" ]]; then
      if [[ -z "$announced" ]]; then
        echo "Another start (process $holder) is updating this clone; waiting for it." >&2
        announced=1
      fi
      if (($(date +%s) >= deadline)); then
        boot_fail update-in-progress "$LOCK_DIR is held by process $holder and did not come free in $LOCK_WAIT_SECONDS s. Nothing was changed; start again later (exit 75)." true 75
      fi
      sleep 0.2
      continue
    fi
    temp="$LOCK_DIR/tmp-$token"
    # A start time that cannot be read is left out: an empty one would read
    # as the start time of another process.
    started="$(lock_started "$$")"
    if [[ -n "$started" ]]; then started=",\"started\":\"$started\""; fi
    printf '{"pid":%s,"at":%s,"token":"%s"%s}' \
      "$$" "$(($(date +%s) * 1000))" "$token" "$started" >"$temp"
    if failure="$(ln "$temp" "$LOCK_DIR/$n.json" 2>&1)"; then
      rm -f "$temp"
      # A generation made from a listing that was already out of date.
      if [[ "$(lock_highest)" -eq "$n" ]]; then
        LOCK_GENERATION="$n"
        return 0
      fi
      rm -f "$LOCK_DIR/$n.json"
    else
      rm -f "$temp"
      # Another start got the generation first: look again at once. Anything
      # else (no hard links here, no permission) will not pass by itself.
      if [[ ! -e "$LOCK_DIR/$n.json" ]]; then
        if (($(date +%s) >= deadline)); then
          boot_fail update-lock-failed "The lock file $LOCK_DIR/$n.json could not be created in $LOCK_WAIT_SECONDS s: $failure" false 1
        fi
        sleep 0.2
      fi
    fi
  done
}

lock_release() {
  if [[ -n "$LOCK_GENERATION" && ! -e "$LOCK_DIR/$LOCK_GENERATION.released" ]]; then
    echo "$$" >"$LOCK_DIR/$LOCK_GENERATION.released"
  fi
  LOCK_GENERATION=""
}

# A start says that it has begun before it waits for the lock: until the
# launcher marks the run as starting under that lock, a cleanup would take a
# run that is being started again for a dead one with a folder and remove it.
# The note is `logs/starts/<run id>.pending.json`, as the launcher writes it
# (writePendingStart in the harness); this process becomes the launcher, so
# the note is the launcher's own. The note of another start of the same run
# that is still alive is neither replaced nor removed.
PENDING_FILE=""

# Prints the run id when the arguments are a `start`, or a `run` of the
# Dispatcher (which always names its run); nothing otherwise. Flags may come
# before the command; the value of a flag is never the command.
pending_run() {
  local arg run="" command="" value=""
  for arg in "$@"; do
    if [[ "$value" == run ]]; then
      run="$arg"
      value=""
    elif [[ -n "$value" ]]; then
      value=""
    elif [[ "$arg" == --run-id ]]; then
      value=run
    elif [[ "$arg" == --run-id=* ]]; then
      run="${arg#--run-id=}"
    elif [[ "$arg" == --run || "$arg" == --theme || "$arg" == --account ]]; then
      value=other
    elif [[ "$arg" != --* && -z "$command" ]]; then
      command="$arg"
    fi
  done
  if [[ "$command" == start && -z "$run" ]]; then run="r0"; fi
  if [[ "$command" != start && "$command" != run ]]; then return 0; fi
  if [[ "$run" =~ ^r(0|[1-9][0-9]*)$ ]]; then echo "$run"; fi
}

pending_mark() {
  local run file text pid started now temp
  run="$(pending_run "$@")"
  if [[ -z "$run" ]]; then return 0; fi
  file="$HERE/logs/starts/$run.pending.json"
  text="$(cat "$file" 2>/dev/null)" || text=""
  pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' <<<"$text")"
  if [[ -n "$pid" && "$pid" != "$$" ]] && kill -0 "$pid" 2>/dev/null; then
    started="$(sed -n 's/.*"started":"\([^"]*\)".*/\1/p' <<<"$text")"
    now="$(lock_started "$pid")"
    if [[ -z "$started" || -z "$now" || "$now" == "$started" ]]; then return 0; fi
  fi
  mkdir -p "$HERE/logs/starts"
  started="$(lock_started "$$")"
  if [[ -n "$started" ]]; then started=",\"started\":\"$started\""; fi
  temp="$file.$$.tmp"
  printf '{"runId":"%s","pid":%s%s,"at":"%s"}\n' \
    "$run" "$$" "$started" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$temp"
  mv "$temp" "$file"
  PENDING_FILE="$file"
}

# Only the note this process wrote, and only while it is still its own.
pending_remove() {
  if [[ "$PENDING_FILE" == "$HERE/logs/starts/"*.pending.json ]] &&
    grep -q "\"pid\":$$[,}]" "$PENDING_FILE" 2>/dev/null; then
    unlink "$PENDING_FILE"
  fi
  PENDING_FILE=""
}

LAUNCHER="$HERE/node_modules/.bin/sandcastle-loop"
HARNESS="$HERE/node_modules/@honzapav/sandcastle-harness"

# Before the hand-over: to a harness from before the Dispatcher's commands
# `run` is the supervisor's own command, and `run --theme …` would start a
# supervisor in the caller's foreground. Nothing is handed to it.
guard_dispatcher() {
  local version
  case "$BOOT_COMMAND" in run | themes | status | stop) ;; *) return 0 ;; esac
  if [[ -z "$BOOT_JSON" || -f "$HARNESS/src/commands/run.mts" ]]; then return 0; fi
  version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$HARNESS/package.json" 2>/dev/null | head -1)" || version=""
  boot_fail harness-too-old "The harness installed here (v${version:-unknown}) is from before the Dispatcher's commands (v0.34.0); nothing was started. If .sandcastle/package.json already pins a newer harness, run ./.sandcastle/bootstrap.sh check once to install it; otherwise pin one there." false 1
}

# A reading command on the installed launcher. In JSON mode its stdout is
# passed on from here: a launcher that ends without an answer (node fell over
# a half-written install) still yields one object.
run_reading() {
  local out code
  if [[ -z "$BOOT_JSON" ]]; then
    trap - EXIT
    exec "$LAUNCHER" "$@"
  fi
  set +e
  out="$("$LAUNCHER" "$@")"
  code=$?
  set -e
  if [[ -z "$out" ]]; then
    boot_fail launcher-crashed "The harness launcher ended with exit $code and no answer; repeat the call." true 75
  fi
  BOOT_ANSWERED=1
  printf '%s\n' "$out"
  exit "$code"
}

# Reading commands with a harness installed run on it as it is and never wait
# for the update lock (a `stop` must not wait for another start's `npm ci`).
# While another start holds the lock the install may be half replaced: they
# are refused at once, to be repeated.
case "$BOOT_COMMAND" in
  themes | status | stop | cleanup)
    if [[ -x "$LAUNCHER" ]]; then
      mkdir -p "$LOCK_DIR"
      holder="$(lock_holder "$(lock_highest)")"
      if [[ -n "$holder" ]]; then
        boot_fail update-in-progress "Another start (process $holder) is updating this clone. Nothing was read or changed; repeat the call (exit 75)." true 75
      fi
      guard_dispatcher
      run_reading "$@"
    fi
    ;;
esac

pending_mark "$@"
trap 'boot_on_exit; pending_remove' EXIT
lock_acquire
trap 'boot_on_exit; lock_release; pending_remove' EXIT

if [[ ! -x "$LAUNCHER" ]]; then
  # A repo that holds the harness on one version commits a lockfile and gets
  # exactly that (npm ci). Every other repo has no lockfile: package.json
  # names the newest release (#semver:*) and no lockfile is written, so the
  # clone stays clean and the next fresh install is the newest release again.
  # npm's output goes to stderr: stdout is the launcher's alone (the
  # Dispatcher's commands print one JSON object there).
  if [[ -f "$HERE/package-lock.json" ]]; then
    npm ci --prefix "$HERE" >&2 || boot_fail install-failed "npm ci in $HERE failed (exit $?); check .sandcastle/package-lock.json and the git credentials for the harness repo." false 1
  else
    npm install --prefix "$HERE" --no-package-lock >&2 || boot_fail install-failed "npm install in $HERE failed (exit $?); check .sandcastle/package.json and the git credentials for the harness repo." false 1
  fi
fi
if [[ ! -x "$LAUNCHER" ]]; then
  boot_fail install-failed "Harness install did not produce $LAUNCHER; check .sandcastle/package.json and the git credentials for the harness repo." false 1
fi
guard_dispatcher

# A reading command needs no lock once the harness is installed.
case "$BOOT_COMMAND" in
  themes | status | stop | cleanup)
    lock_release
    trap 'boot_on_exit; pending_remove' EXIT
    run_reading "$@"
    ;;
esac

# The launcher goes on under the lock taken here (this process becomes it, so
# the holder on record stays right) and lets go of it itself. A harness from
# before the lock could be handed over would wait for it instead: for that
# one it is let go here.
if grep -q adoptDirLock "$HARNESS/src/update-lock.mts" 2>/dev/null; then
  export SANDCASTLE_UPDATE_LOCK="$LOCK_GENERATION"
  trap - EXIT
else
  lock_release
  trap - EXIT
fi

# A pin bump is the launcher's business: start and check compare the tag in
# package.json with the installed version and run npm ci themselves.
exec "$LAUNCHER" "$@"
