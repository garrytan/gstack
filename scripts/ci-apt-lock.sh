#!/usr/bin/env bash
# Wait for apt/dpkg locks on Ubuntu CI runners, and on retry reclaim an
# orphaned apt-get process left holding /var/lib/apt/lists/lock after a
# timed-out first attempt (run 47257776808: DPkg::Lock::Timeout only covers
# dpkg locks, never /var/lib/apt/lists/lock).

set -euo pipefail

mode="${1:-wait}"
case "$mode" in
  wait|reclaim-retry) ;;
  *) echo "Usage: $0 [wait|reclaim-retry]" >&2; exit 2 ;;
esac

if ! command -v fuser >/dev/null 2>&1; then
  exit 0
fi

DEFAULT_LOCKS="/var/lib/apt/lists/lock:/var/lib/dpkg/lock-frontend:/var/lib/dpkg/lock:/var/cache/apt/archives/lock"
LOCK_FILES="${GSTACK_APT_LOCK_FILES:-$DEFAULT_LOCKS}"
LISTS_LOCK="${GSTACK_APT_LISTS_LOCK:-/var/lib/apt/lists/lock}"
WAIT_SECS="${GSTACK_APT_LOCK_WAIT_SECS:-240}"
POLL_SECS="${GSTACK_APT_LOCK_POLL_SECS:-1}"
RECLAIM_SECS="${GSTACK_APT_LOCK_RECLAIM_SECS:-10}"

if [[ "${GSTACK_APT_LOCK_SUDO+set}" = set ]]; then
  SUDO_CMD="$GSTACK_APT_LOCK_SUDO"
elif [[ "$(id -u)" -eq 0 ]]; then
  SUDO_CMD=""
else
  SUDO_CMD="sudo"
fi

run_priv() {
  if [[ -n "$SUDO_CMD" ]]; then
    "$SUDO_CMD" "$@"
  else
    "$@"
  fi
}

lock_holders() {
  local file="$1"
  [[ -e "$file" ]] || return 0
  run_priv fuser "$file" 2>/dev/null | tr -cs '0-9' ' ' | sed 's/^ *//; s/ *$//' || true
}

proc_comm() {
  local pid="$1"
  tr -d '\n' < "/proc/$pid/comm" 2>/dev/null || true
}

reclaim_lists_lock() {
  local pids pid comm sig deadline
  for sig in TERM KILL; do
    pids="$(lock_holders "$LISTS_LOCK")"
    [[ -n "$pids" ]] || return 0

    local targets=()
    for pid in $pids; do
      comm="$(proc_comm "$pid")"
      if [[ "$comm" = "apt-get" || "$comm" = "apt" ]]; then
        targets+=("$pid")
      fi
    done
    [[ ${#targets[@]} -gt 0 ]] || return 0

    echo "ci-apt-lock: sending SIG$sig to stale apt holder(s) of $LISTS_LOCK: ${targets[*]}" >&2
    run_priv kill "-$sig" "${targets[@]}" 2>/dev/null || true

    deadline=$((SECONDS + RECLAIM_SECS))
    while (( SECONDS < deadline )); do
      pids="$(lock_holders "$LISTS_LOCK")"
      local still_apt=0
      for pid in $pids; do
        comm="$(proc_comm "$pid")"
        if [[ "$comm" = "apt-get" || "$comm" = "apt" ]]; then
          still_apt=1
          break
        fi
      done
      if (( still_apt == 0 )); then
        return 0
      fi
      sleep "$POLL_SECS"
    done
  done
}

wait_for_locks() {
  local deadline=$((SECONDS + WAIT_SECS))
  local waited=0
  local lock pids busy
  local -a locks=()
  IFS=':' read -r -a locks <<< "$LOCK_FILES"

  while true; do
    busy=""
    for lock in "${locks[@]}"; do
      [[ -n "$lock" ]] || continue
      pids="$(lock_holders "$lock")"
      if [[ -n "$pids" ]]; then
        busy="$lock (pids: $pids)"
        break
      fi
    done
    if [[ -z "$busy" ]]; then
      if (( waited == 1 )); then
        echo "ci-apt-lock: apt/dpkg locks released" >&2
      fi
      return 0
    fi
    if (( waited == 0 )); then
      echo "ci-apt-lock: waiting for $busy" >&2
      waited=1
    fi
    if (( SECONDS >= deadline )); then
      echo "ci-apt-lock: timed out after ${WAIT_SECS}s waiting for $busy" >&2
      return 1
    fi
    sleep "$POLL_SECS"
  done
}

if [[ "$mode" = "reclaim-retry" ]]; then
  reclaim_lists_lock
fi
wait_for_locks
