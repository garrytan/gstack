#!/usr/bin/env bash
# Wait for apt/dpkg locks on Ubuntu CI runners, and on retry reclaim only an
# apt-get/apt process started after attempt 1 cleared its initial lock wait
# that is still holding /var/lib/apt/lists/lock (run 47257776808:
# DPkg::Lock::Timeout only covers dpkg locks, never /var/lib/apt/lists/lock).

set -euo pipefail

mode="${1:-wait}"
case "$mode" in
  wait|reclaim-retry) ;;
  *) echo "Usage: $0 [wait|reclaim-retry]" >&2; exit 2 ;;
esac

if ! command -v fuser >/dev/null 2>&1; then
  echo "ci-apt-lock: warning: fuser not installed; skipping apt/dpkg lock handling" >&2
  exit 0
fi

DEFAULT_LOCKS="/var/lib/apt/lists/lock:/var/lib/dpkg/lock-frontend:/var/lib/dpkg/lock:/var/cache/apt/archives/lock"
LOCK_FILES="${GSTACK_APT_LOCK_FILES:-$DEFAULT_LOCKS}"
LISTS_LOCK="${GSTACK_APT_LISTS_LOCK:-/var/lib/apt/lists/lock}"
DPKG_LOCKS="${GSTACK_APT_DPKG_LOCKS:-/var/lib/dpkg/lock-frontend:/var/lib/dpkg/lock}"
STARTED_MARKER="${GSTACK_APT_STARTED_MARKER:-}"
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

proc_start_ticks() {
  local pid="$1" stat_line rest
  stat_line="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 0
  rest="${stat_line##*) }"
  awk '{print $20}' <<< "$rest"
}

pid_in_list() {
  local needle="$1" list="$2" item
  for item in $list; do
    if [[ "$item" = "$needle" ]]; then
      return 0
    fi
  done
  return 1
}

reclaim_lists_lock() {
  if [[ -z "$STARTED_MARKER" || ! -r "$STARTED_MARKER" ]]; then
    echo "ci-apt-lock: no attempt-1 start marker; skipping reclaim" >&2
    return 0
  fi

  local min_ticks
  min_ticks="$(tr -d '[:space:]' < "$STARTED_MARKER" 2>/dev/null || true)"
  rm -f "$STARTED_MARKER"
  if [[ -z "$min_ticks" || ! "$min_ticks" =~ ^[0-9]+$ ]]; then
    echo "ci-apt-lock: invalid attempt-1 start marker; skipping reclaim" >&2
    return 0
  fi

  local pids pid comm ticks dpkg_lock dpkg_holders=""
  pids="$(lock_holders "$LISTS_LOCK")"
  [[ -n "$pids" ]] || return 0

  local -a dlocks=()
  IFS=':' read -r -a dlocks <<< "$DPKG_LOCKS"
  for dpkg_lock in "${dlocks[@]}"; do
    [[ -n "$dpkg_lock" ]] || continue
    dpkg_holders="$dpkg_holders $(lock_holders "$dpkg_lock")"
  done

  # Snapshot verified (pid, start_ticks) targets ONCE before SIGTERM so SIGKILL
  # never signals a new or unrelated replacement process.
  local -a snap_pids=()
  local -a snap_ticks=()
  for pid in $pids; do
    comm="$(proc_comm "$pid")"
    if [[ "$comm" != "apt-get" && "$comm" != "apt" ]]; then
      continue
    fi
    ticks="$(proc_start_ticks "$pid")"
    if [[ -z "$ticks" || ! "$ticks" =~ ^[0-9]+$ ]]; then
      continue
    fi
    if (( ticks < min_ticks )); then
      continue
    fi
    if pid_in_list "$pid" "$dpkg_holders"; then
      continue
    fi
    snap_pids+=("$pid")
    snap_ticks+=("$ticks")
  done

  [[ ${#snap_pids[@]} -gt 0 ]] || return 0

  local sig i cur_ticks deadline cur_holders
  local -a active_pids=()
  for sig in TERM KILL; do
    cur_holders="$(lock_holders "$LISTS_LOCK")"
    active_pids=()
    for (( i = 0; i < ${#snap_pids[@]}; i++ )); do
      pid="${snap_pids[$i]}"
      pid_in_list "$pid" "$cur_holders" || continue
      cur_ticks="$(proc_start_ticks "$pid")"
      if [[ "$cur_ticks" = "${snap_ticks[$i]}" ]]; then
        active_pids+=("$pid")
      fi
    done
    [[ ${#active_pids[@]} -gt 0 ]] || return 0

    echo "ci-apt-lock: sending SIG$sig to stale apt holder(s) of $LISTS_LOCK: ${active_pids[*]}" >&2
    run_priv kill "-$sig" "${active_pids[@]}" 2>/dev/null || true

    deadline=$((SECONDS + RECLAIM_SECS))
    while (( SECONDS < deadline )); do
      cur_holders="$(lock_holders "$LISTS_LOCK")"
      local still_alive=0
      for (( i = 0; i < ${#snap_pids[@]}; i++ )); do
        pid="${snap_pids[$i]}"
        pid_in_list "$pid" "$cur_holders" || continue
        cur_ticks="$(proc_start_ticks "$pid")"
        if [[ "$cur_ticks" = "${snap_ticks[$i]}" ]]; then
          still_alive=1
          break
        fi
      done
      if (( still_alive == 0 )); then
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

if [[ "$mode" = "wait" && -n "$STARTED_MARKER" ]]; then
  rm -f "$STARTED_MARKER"
fi

if [[ "$mode" = "reclaim-retry" ]]; then
  reclaim_lists_lock
fi

wait_for_locks

if [[ "$mode" = "wait" && -n "$STARTED_MARKER" ]]; then
  now_ticks="$(proc_start_ticks "$$")"
  if [[ -n "$now_ticks" && "$now_ticks" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$now_ticks" > "$STARTED_MARKER"
  fi
fi
