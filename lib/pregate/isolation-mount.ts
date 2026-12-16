/**
 * pregate/isolation-mount — Linux mount-namespace setup scripts, allowlisted
 * /tmp bind-path discovery, host Unix-socket discovery, and kernel self-proof
 * script for opt-in isolated test execution.
 *
 * Inside the private mount namespace (unshare -m), PID 1 marks / rprivate,
 * mounts a fresh tmpfs for /tmp with root-owned 0711 .gstack-sb and 65534-owned
 * 0700 child dirs, bind-mounts only validated allowlisted host /tmp paths
 * (never /tmp itself, never .X11-unix, never dbus-*, never sockets), moves the
 * new tmpfs over /tmp, and overmounts /run, /var/tmp, and /dev/shm with empty
 * private tmpfs before dropping privileges with setpriv.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isSafeRegenDir, isTraversableByOther, normalizePosixPath } from './isolation-scratch';

const FORBIDDEN_TMP_BIND_DIRS = [
  '/tmp/.X11-unix',
  '/tmp/.ICE-unix',
  '/tmp/.XIM-unix',
  '/tmp/.font-unix',
  '/tmp/.gstack-sb',
] as const;
const FORBIDDEN_TMP_BIND_PREFIXES = [
  '/tmp/dbus-',
  '/tmp/gstack-iso-stage-',
  '/tmp/gstack-bun-stage-',
] as const;

export const SANDBOX_ROOT_IN_NS = '/tmp/.gstack-sb';
export const PROOF_SAFE_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';

const MOUNT_PREAMBLE = [
  'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
  'ip_bin=$1; setpriv_bin=$2; env_bin=$3; mount_bin=$4; chown_bin=$5; chmod_bin=$6',
  'uid=$7; gid=$8; stage=$9; pinned_bin=${10}; rw_binds=${11}; ro_binds=${12}; target_cwd=${13}',
  'shift 13',
  '"$ip_bin" link set lo up || exit 1',
  '"$mount_bin" --make-rprivate / || exit 1',
  'nt="$stage/newtmp"',
  '"$mount_bin" -t tmpfs -o mode=1777,size=512m tmpfs "$nt" || exit 1',
  'sb="$nt/.gstack-sb"',
  'umask 022',
  'mkdir -p "$sb/home" "$sb/tmp" "$sb/xdg-config" "$sb/xdg-cache" "$sb/xdg-state" "$sb/gstack" || exit 1',
  '"$chmod_bin" 0711 "$sb" || exit 1',
  '"$chmod_bin" 0700 "$sb/home" "$sb/tmp" "$sb/xdg-config" "$sb/xdg-cache" "$sb/xdg-state" "$sb/gstack" || exit 1',
  'printf "[safe]\\n\\tdirectory = *\\n" > "$sb/home/.gitconfig" || exit 1',
  '"$chmod_bin" 0600 "$sb/home/.gitconfig" || exit 1',
  '"$chown_bin" -hR "$uid:$gid" -- "$sb/home" "$sb/tmp" "$sb/xdg-config" "$sb/xdg-cache" "$sb/xdg-state" "$sb/gstack" || exit 1',
  'if [ -n "$pinned_bin" ]; then',
  '  mkdir -p "$sb/bin" && "$chmod_bin" 0755 "$sb/bin" || exit 1',
  '  "$mount_bin" --bind "$pinned_bin" "$sb/bin" && "$mount_bin" -o remount,ro,bind "$sb/bin" || exit 1',
  'fi',
  '_bind_list() {',
  '  _ro=$1; _list=$2',
  '  [ -n "$_list" ] || return 0',
  '  set -f; _old_ifs=$IFS; _nl=$(printf "\\nx"); IFS=${_nl%x}',
  '  for _p in $_list; do',
  '    [ -n "$_p" ] || continue',
  '    _rel=${_p#/tmp/}',
  '    [ "$_rel" != "$_p" ] && [ -n "$_rel" ] || { IFS=$_old_ifs; set +f; return 1; }',
  '    _chk="/tmp"; _rem="$_rel"',
  '    while [ -n "$_rem" ]; do',
  '      _seg=${_rem%%/*}',
  '      _chk="$_chk/$_seg"',
  '      [ ! -L "$_chk" ] && [ ! -S "$_chk" ] || { IFS=$_old_ifs; set +f; return 1; }',
  '      if [ "$_seg" = "$_rem" ]; then _rem=""; else _rem=${_rem#*/}; fi',
  '    done',
  '    _dst="$nt/$_rel"',
  '    if [ -d "$_p" ] && [ ! -L "$_p" ]; then',
  '      mkdir -p "$_dst" && "$mount_bin" --bind "$_p" "$_dst" || { IFS=$_old_ifs; set +f; return 1; }',
  '      if [ "$_ro" = 1 ]; then "$mount_bin" -o remount,ro,bind "$_dst" || { IFS=$_old_ifs; set +f; return 1; }; fi',
  '    elif [ -f "$_p" ] && [ ! -L "$_p" ]; then',
  '      mkdir -p "$(dirname "$_dst")" && : > "$_dst" && "$mount_bin" --bind "$_p" "$_dst" || { IFS=$_old_ifs; set +f; return 1; }',
  '      if [ "$_ro" = 1 ]; then "$mount_bin" -o remount,ro,bind "$_dst" || { IFS=$_old_ifs; set +f; return 1; }; fi',
  '    fi',
  '  done',
  '  IFS=$_old_ifs; set +f',
  '}',
  '_bind_list 0 "$rw_binds" || exit 1',
  '_bind_list 1 "$ro_binds" || exit 1',
  '"$mount_bin" --move "$nt" /tmp || exit 1',
  'if [ -d /var/tmp ] && [ ! -L /var/tmp ]; then "$mount_bin" -n -t tmpfs -o mode=1777,size=64m tmpfs /var/tmp || exit 1; fi',
  'if [ -d /dev/shm ] && [ ! -L /dev/shm ]; then "$mount_bin" -n -t tmpfs -o mode=1777,size=64m tmpfs /dev/shm || exit 1; fi',
  'if [ -d /run ] && [ ! -L /run ]; then "$mount_bin" -n -t tmpfs -o mode=0555,size=1m tmpfs /run || exit 1; fi',
  'if [ -n "$target_cwd" ]; then cd "$target_cwd" || exit 1; fi',
];

export const SYNC_INIT_SCRIPT = [
  ...MOUNT_PREAMBLE,
  '"$setpriv_bin" --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- "$env_bin" -i -- "$@" </dev/null &',
  'child=$!',
  'wait "$child"',
  'rc=$?',
  'kill -KILL -1 2>/dev/null || true',
  'exit "$rc"',
].join('\n');

export const PIPE_INIT_SCRIPT = [
  'exec 3<&0 </dev/null',
  ...MOUNT_PREAMBLE,
  '"$setpriv_bin" --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- "$env_bin" -i -- "$@" 3<&- </dev/null &',
  'child=$!',
  '(',
  '  trap "" TERM',
  '  while IFS= read -r cmd <&3; do',
  '    case "$cmd" in',
  '      TERM) kill -TERM -1 2>/dev/null || true ;;',
  '      KILL) kill -KILL -1 2>/dev/null || true; exit 0 ;;',
  '    esac',
  '  done',
  '  kill -KILL -1 2>/dev/null || true',
  ') &',
  'watcher=$!',
  'wait "$child"',
  'rc=$?',
  'kill -KILL "$watcher" 2>/dev/null || true',
  'kill -KILL -1 2>/dev/null || true',
  'exit "$rc"',
].join('\n');

export const PROOF_SCRIPT = [
  'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
  'ip_bin=$1',
  'find_bin=$2',
  'state_dir=$3',
  'drive_dir=$4',
  'repo_dir=$5',
  'shift 5',
  "uid_val=$(awk '/^Uid:/ {print $2\"\\t\"$3\"\\t\"$4\"\\t\"$5}' /proc/self/status)",
  "gid_val=$(awk '/^Gid:/ {print $2\"\\t\"$3\"\\t\"$4\"\\t\"$5}' /proc/self/status)",
  "grp_val=$(awk '/^Groups:/ {$1=\"\"; sub(/^\\t|^ /, \"\"); print}' /proc/self/status)",
  "cap_val=$(awk '/^CapEff:/ {print $2}' /proc/self/status)",
  "nnp_val=$(awk '/^NoNewPrivs:/ {print $2}' /proc/self/status)",
  'root_own=$(stat -c "%u:%g" /)',
  'tmp_own=$(stat -c "%u:%g" /tmp)',
  'hw=0; ( : > "$HOME/.probe" && rm -f "$HOME/.probe" ) 2>/dev/null && hw=1',
  'tw=0; ( : > "$TMPDIR/.probe" && rm -f "$TMPDIR/.probe" ) 2>/dev/null && tw=1',
  'sb=1; if [ -n "$state_dir" ] && ( ls "$state_dir" >/dev/null 2>&1 || [ -x "$state_dir" ] || [ -r "$state_dir" ] ); then sb=0; fi',
  'db=1; if [ -n "$drive_dir" ] && ( ls "$drive_dir" >/dev/null 2>&1 || [ -x "$drive_dir" ] || [ -r "$drive_dir" ] ); then db=0; fi',
  'ro=1; if [ -n "$repo_dir" ] && ! ( [ -r "$repo_dir" ] && [ -x "$repo_dir" ] ); then ro=0; fi',
  'sock_ok=1',
  'if [ -n "$("$find_bin" /tmp /run /var/tmp /dev/shm -maxdepth 4 -type s 2>/dev/null | head -n 1)" ]; then sock_ok=0; fi',
  'for _sp in "$@"; do',
  '  if [ -n "$_sp" ] && ( [ -e "$_sp" ] || [ -S "$_sp" ] ); then sock_ok=0; fi',
  'done',
  'ns_pid=$(readlink /proc/self/ns/pid 2>/dev/null || true)',
  'ns_net=$(readlink /proc/self/ns/net 2>/dev/null || true)',
  'ns_mnt=$(readlink /proc/self/ns/mnt 2>/dev/null || true)',
  'ns_ipc=$(readlink /proc/self/ns/ipc 2>/dev/null || true)',
  'printf "uid=%s\\n" "$uid_val"',
  'printf "gid=%s\\n" "$gid_val"',
  'printf "groups=%s\\n" "$grp_val"',
  'printf "capEff=%s\\n" "$cap_val"',
  'printf "noNewPrivs=%s\\n" "$nnp_val"',
  'printf "rootOwner=%s\\n" "$root_own"',
  'printf "tmpOwner=%s\\n" "$tmp_own"',
  'printf "pid=%s\\n" "$$"',
  'printf "homeWritable=%s\\n" "$hw"',
  'printf "tmpWritable=%s\\n" "$tw"',
  'printf "sentinelValue=%s\\n" "$GSTACK_ISOLATION_SENTINEL"',
  'printf "stateRootBlocked=%s\\n" "$sb"',
  'printf "driveBlocked=%s\\n" "$db"',
  'printf "socketsBlocked=%s\\n" "$sock_ok"',
  'printf "nsPid=%s\\n" "$ns_pid"',
  'printf "nsNet=%s\\n" "$ns_net"',
  'printf "nsMnt=%s\\n" "$ns_mnt"',
  'printf "nsIpc=%s\\n" "$ns_ipc"',
  'printf "repoReadable=%s\\n" "$ro"',
  'printf "netLinks="',
  '"$ip_bin" -o link show',
].join('\n');

function isAllowedTmpBindPath(p: string): string | null {
  if (!p || !path.isAbsolute(p) || p.includes('..') || p.includes('\n') || p.includes('\0')) return null;
  const norm = normalizePosixPath(p);
  if (!norm.startsWith('/tmp/') || norm === '/tmp') return null;
  const tmpReal = (() => { try { return normalizePosixPath(fs.realpathSync('/tmp')); } catch { return '/tmp'; } })();
  let real: string;
  try {
    const st = fs.lstatSync(norm);
    if (st.isSymbolicLink() || st.isSocket() || (!st.isDirectory() && !st.isFile())) return null;
    real = normalizePosixPath(fs.realpathSync(norm));
  } catch {
    return null;
  }
  const expectedReal = tmpReal === '/tmp' ? norm : `${tmpReal}${norm.slice('/tmp'.length)}`;
  if (real !== expectedReal) return null;
  if (!real.startsWith(`${tmpReal}/`) || real === tmpReal) return null;
  for (const cand of [norm, real]) {
    for (const forb of FORBIDDEN_TMP_BIND_DIRS) {
      if (cand === forb || cand.startsWith(`${forb}/`)) return null;
    }
    for (const pref of FORBIDDEN_TMP_BIND_PREFIXES) {
      if (cand.startsWith(pref)) return null;
    }
  }
  if (!isTraversableByOther(path.dirname(norm))) return null;
  return norm;
}

function discoverWorktreeGitRoot(cwd: string): string | null {
  const myUid = process.getuid ? process.getuid() : 0;
  let cur = normalizePosixPath(cwd);
  while (cur.startsWith('/tmp/') && cur !== '/tmp') {
    if (!isAllowedTmpBindPath(cur)) return null;
    const dotGit = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isFile() && !st.isSymbolicLink() && st.uid === myUid && st.size <= 4096) {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (!m?.[1]) return null;
        const target = normalizePosixPath(path.resolve(cur, m[1].trim()));
        const marker = '/.git/worktrees/';
        const idx = target.indexOf(marker);
        if (idx <= 0) return null;
        const wtName = target.slice(idx + marker.length);
        if (!/^[A-Za-z0-9._-]+$/.test(wtName)) return null;
        const root = target.slice(0, idx);
        if (!isAllowedTmpBindPath(root) || !isAllowedTmpBindPath(target)) return null;
        const targetSt = fs.lstatSync(target);
        if (!targetSt.isDirectory() || targetSt.isSymbolicLink() || targetSt.uid !== myUid) return null;
        const backPtrPath = path.join(target, 'gitdir');
        const backSt = fs.lstatSync(backPtrPath);
        if (!backSt.isFile() || backSt.isSymbolicLink() || backSt.uid !== myUid || backSt.size > 4096) return null;
        const backTarget = normalizePosixPath(path.resolve(target, fs.readFileSync(backPtrPath, 'utf8').trim()));
        if (normalizePosixPath(fs.realpathSync(backTarget)) !== normalizePosixPath(fs.realpathSync(dotGit))) return null;
        return root;
      }
      if (st.isDirectory()) return null;
    } catch { /* keep walking */ }
    cur = path.posix.dirname(cur);
  }
  return null;
}

function dedupeAncestors(paths: string[]): string[] {
  const sorted = [...new Set(paths)].sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const p of sorted) {
    if (!kept.some(k => p === k || p.startsWith(`${k}/`))) kept.push(p);
  }
  return kept;
}

/**
 * Collect validated /tmp/... host paths that PID 1 bind-mounts into the
 * private tmpfs before moving it over /tmp (never /tmp itself, never sockets,
 * never .X11-unix or dbus-*).
 */
export function collectTmpBindPaths(opts: {
  cwd?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  extraAllowedEnv?: Record<string, string>;
  cmd?: string;
  proofReadOnlyPaths?: string[];
}): { rw: string[]; ro: string[] } {
  const rwRaw: string[] = [];
  const roRaw: string[] = [];
  const add = (dst: string[], p: string | undefined) => {
    if (!p) return;
    const ok = isAllowedTmpBindPath(p);
    if (ok) dst.push(ok);
  };
  add(rwRaw, opts.cwd);
  add(rwRaw, opts.repoRoot);
  if (opts.extraAllowedEnv?.GSTACK_REGEN_SCRATCH && isSafeRegenDir(opts.extraAllowedEnv.GSTACK_REGEN_SCRATCH)) {
    add(rwRaw, opts.extraAllowedEnv.GSTACK_REGEN_SCRATCH);
  }
  add(roRaw, opts.extraAllowedEnv?.PREGATE_FILES_FILE);
  if (opts.cwd) {
    const wtRoot = discoverWorktreeGitRoot(opts.cwd);
    if (wtRoot) add(rwRaw, wtRoot);
  }
  if (opts.cmd && path.isAbsolute(opts.cmd)) add(roRaw, opts.cmd);
  for (const p of opts.proofReadOnlyPaths ?? []) add(roRaw, p);
  const rw = dedupeAncestors(rwRaw);
  const ro = dedupeAncestors(roRaw).filter(p => !rw.some(k => p === k || p.startsWith(`${k}/`)));
  return { rw, ro };
}

/** Discover up to 8 live host Unix sockets under /tmp and /run for preflight unreachability proof. */
export function discoverHostSockets(): string[] {
  const roots = ['/tmp/.X11-unix', '/tmp', '/run/dbus', '/run/tailscale', '/run'];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const dir of roots) {
    if (found.length >= 8) break;
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (found.length >= 8) break;
      const full = path.join(dir, name);
      if (seen.has(full)) continue;
      try {
        if (fs.lstatSync(full).isSocket()) {
          seen.add(full);
          found.push(full);
        }
      } catch { /* ignore */ }
    }
  }
  return found;
}

/** Read current host namespace inode identifiers for PID, network, mount, and IPC namespaces. */
export function readHostNamespaces(): { pid: string; net: string; mnt: string; ipc: string } | undefined {
  try {
    return {
      pid: fs.readlinkSync('/proc/self/ns/pid'),
      net: fs.readlinkSync('/proc/self/ns/net'),
      mnt: fs.readlinkSync('/proc/self/ns/mnt'),
      ipc: fs.readlinkSync('/proc/self/ns/ipc'),
    };
  } catch {
    return undefined;
  }
}
