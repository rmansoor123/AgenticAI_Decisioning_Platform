#!/usr/bin/env bash
# Safety-lab profile (spec §6.5, amendment 2026-12-08; controller ruling R3, plan-writer ruling 4).
# For Qwen2.5-7B batch jobs ONLY, and only when the controller runs it: stops Pinot, Weaviate, ChromaDB, Letta and
# Phoenix (stop frees their memory; pause would not), unloads every Ollama model, runs the job, and ALWAYS restarts
# the five services afterwards (trap on EXIT, INT and TERM). Compatible with macOS /bin/bash 3.2.
set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOCKER="${SAFETY_PROFILE_DOCKER:-docker}"
OLLAMA="${SAFETY_PROFILE_OLLAMA:-ollama}"
PYTHON="${SAFETY_PROFILE_PYTHON:-/opt/anaconda3/bin/python}"
STATE_DIR="${SAFETY_PROFILE_STATE_DIR:-$REPO_ROOT/backend/safety-lab/models}"
WAIT_TIMEOUT="${SAFETY_PROFILE_WAIT_TIMEOUT:-300}"
KILL_GRACE="${SAFETY_PROFILE_KILL_GRACE:-20}"
MARKER="$STATE_DIR/.safety-lab-profile"
SERVICES="pinot weaviate chromadb letta phoenix"
COMPOSE_FILE="$REPO_ROOT/docker-compose.yml"
CHILD=""
STOPPING=0

usage() {
  cat <<'USAGE'
Usage (controller only):
  bash scripts/safety-lab-profile.sh run -- <command...>   stop pinot, weaviate, chromadb, letta, phoenix and every
                                                          loaded Ollama model; run <command>; always restart the five
  bash scripts/safety-lab-profile.sh resume               restart the five services and clear the marker (recovery)
  bash scripts/safety-lab-profile.sh status               marker and service state
  bash scripts/safety-lab-profile.sh --help
Exit codes (run): the job's own code; 130/143 if interrupted; 2 usage; 3 a marker exists (run `resume` first);
4 the services could not be stopped (the job did not run); 5 the services could not be restarted (marker kept).
The job runs in the background with stdin from /dev/null.
SIGKILL cannot be trapped (a session or harness time limit sends it): the script then cannot restart the services.
Run jobs detached (`nohup caffeinate -i bash scripts/safety-lab-profile.sh run -- <command> &`), never under a
supervisor time limit. After any abnormal end run `resume` (a leftover marker blocks the next run with exit 3);
`status` says whether the marker's job is still running or the marker is stale.
USAGE
}

log() { printf '[safety-lab-profile] %s\n' "$*" >&2; }
compose() { "$DOCKER" compose -f "$COMPOSE_FILE" "$@"; }
available() { "$PYTHON" -c 'import psutil; print(psutil.virtual_memory().available)' 2>/dev/null || echo unknown; }

resume() {
  log "restarting: $SERVICES"
  # Own process group (set -m), like the job: a terminal Ctrl-C goes to the foreground group only, so it cannot
  # reach `compose up` (a Go program may re-enable a SIGINT handler it inherited as ignored).
  set -m
  # shellcheck disable=SC2086 # word splitting of SERVICES is intended
  compose up -d --no-recreate --wait --wait-timeout "$WAIT_TIMEOUT" $SERVICES &
  local up_pid=$!
  set +m
  if wait "$up_pid"; then
    rm -f "$MARKER"
    log "restarted; available memory $(available) bytes"
    return 0
  fi
  log "RESTART FAILED: run 'bash scripts/safety-lab-profile.sh resume' (marker kept at $MARKER)"
  return 1
}

unload_ollama() {
  local names
  names="$("$OLLAMA" ps 2>/dev/null | awk 'NR > 1 && $1 != "" { print $1 }')" || return 0
  for name in $names; do
    log "ollama stop $name"
    "$OLLAMA" stop "$name" >/dev/null 2>&1 || log "could not unload $name (ignored)"
  done
}

finish() {
  local rc=$?
  trap '' INT TERM HUP
  if [ "$STOPPING" = 1 ]; then
    log "restart in progress; do not interrupt"
    resume || rc=5
  fi
  exit "$rc"
}

on_signal() {
  log "received SIG$1; stopping the job (process group $CHILD)"
  trap '' INT TERM HUP
  if [ -n "$CHILD" ]; then
    kill -TERM -- "-$CHILD" 2>/dev/null
    local i=0 max=$((KILL_GRACE * 4))
    while kill -0 -- "-$CHILD" 2>/dev/null && [ "$i" -lt "$max" ]; do
      sleep 0.25
      i=$((i + 1))
    done
    if kill -0 -- "-$CHILD" 2>/dev/null; then
      log "job ignored TERM for ${KILL_GRACE}s; sending KILL"
      kill -KILL -- "-$CHILD" 2>/dev/null
    fi
    wait "$CHILD" 2>/dev/null
  fi
  exit "$2"
}

run_job() {
  if [ $# -eq 0 ]; then usage >&2; exit 2; fi
  if [ -e "$MARKER" ]; then
    log "a profile job is active or was interrupted ($MARKER); run 'bash scripts/safety-lab-profile.sh resume' first"
    exit 3
  fi
  mkdir -p "$STATE_DIR"
  printf 'pid=%s\nstartedAt=%s\ncommand=%s\n' "$$" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" > "$MARKER"
  trap finish EXIT
  trap 'on_signal INT 130' INT
  trap 'on_signal TERM 143' TERM
  trap 'on_signal HUP 129' HUP
  STOPPING=1
  log "available memory before: $(available) bytes"
  # shellcheck disable=SC2086
  if ! compose stop $SERVICES; then
    log "could not stop the profile services; not running the job"
    exit 4
  fi
  unload_ollama
  log "available memory after stopping: $(available) bytes"
  log "running: $*"
  set -m # job gets its own process group so a signal reaches its grandchildren too
  "$@" < /dev/null &
  CHILD=$!
  set +m
  wait "$CHILD"
  local rc=$?
  CHILD=""
  log "job exited with $rc"
  exit "$rc"
}

case "${1:-}" in
  run)
    shift
    if [ "${1:-}" != "--" ]; then usage >&2; exit 2; fi
    shift
    run_job "$@"
    ;;
  resume) resume || exit 5 ;;
  status)
    if [ -e "$MARKER" ]; then
      log "marker present:"; cat "$MARKER" >&2
      marker_pid="$(sed -n 's/^pid=//p' "$MARKER" | head -n 1)"
      if [ -n "$marker_pid" ] && kill -0 "$marker_pid" 2>/dev/null; then
        log "job running (pid $marker_pid)"
      else
        log "stale marker (pid ${marker_pid:-unknown} not running) — run resume"
      fi
    else log "no marker"; fi
    # shellcheck disable=SC2086
    compose ps $SERVICES
    ;;
  -h|--help) usage ;;
  *) usage >&2; exit 2 ;;
esac
