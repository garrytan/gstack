#!/usr/bin/env bash
# gstack-telemetry-default.sh — usage counts are on by default for a new
# install, and nobody else is ever switched on (docs/privacy.md).
#
# Sourced by ./setup (bash 3.2, set -e). Two calls:
#   gstack_teldef_look <checkout>    before setup writes anything: is this
#                                    provably somebody's first gstack?
#   gstack_teldef_finish <checkout>  the last thing a successful setup does:
#                                    show the notice and switch counts on, or
#                                    (European or unknown time zone) ask
# Every doubt ends in "leave it": the setting stays unsaved, which is off.
#
# GSTACK_MACHINE_ROOT prefixes /proc, /sys, /etc and /run, for tests.

# European zones. Everything else needs an Area/City name on a known area
# below; UTC and no zone say nothing about where somebody is, so they ask too.
_gstack_teldef_zone_asks() {
  case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
    europe/*|arctic/*|africa/ceuta|asia/nicosia|asia/famagusta|asia/istanbul) return 0 ;;
    # Parts of the EU elsewhere.
    america/guadeloupe|america/martinique|america/cayenne|america/marigot|indian/reunion|indian/mayotte) return 0 ;;
    atlantic/reykjavik|atlantic/canary|atlantic/madeira|atlantic/azores|atlantic/faroe|atlantic/faeroe|atlantic/jan_mayen) return 0 ;;
    africa/?*|america/?*|antarctica/?*|asia/?*|atlantic/?*|australia/?*|brazil/?*|canada/?*|chile/?*|indian/?*|mexico/?*|pacific/?*|us/?*) return 1 ;;
  esac
  return 0
}

# True when any time zone this machine names is European, or none is usable.
_gstack_teldef_asks() {
  local root="${GSTACK_MACHINE_ROOT:-}" zone="" seen=0
  if [ -n "${TZ+set}" ]; then
    zone="${TZ#:}"; seen=1
    _gstack_teldef_zone_asks "${zone##*/zoneinfo/}" && return 0
  fi
  case "$(uname -s 2>/dev/null)" in
    MINGW*|MSYS*|CYGWIN*)
      local GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac
      zone="$(env -u TZ bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" -e 'console.log(Intl.DateTimeFormat().resolvedOptions().timeZone)' 2>/dev/null | tr -d '\r')" || zone=""
      _gstack_teldef_zone_asks "$zone"
      return ;;
  esac
  zone="$(readlink "$root/etc/localtime" 2>/dev/null)" || zone=""
  case "$zone" in
    */zoneinfo/*|*/zoneinfo.default/*) zone="${zone##*/zoneinfo/}"; zone="${zone##*/zoneinfo.default/}"; seen=1; _gstack_teldef_zone_asks "$zone" && return 0 ;;
  esac
  if [ -r "$root/etc/timezone" ]; then
    zone=""; IFS= read -r zone < "$root/etc/timezone" || true
    seen=1; _gstack_teldef_zone_asks "$zone" && return 0
  fi
  [ "$seen" -eq 0 ]
}

# True when a sign of an earlier gstack exists anywhere setup or a skill leaves
# one. $1 is the checkout being installed.
_gstack_teldef_used_before() {
  local src="$1" p="" dir="" link=""
  # Every folder gstack may have kept its state in, not only the one it uses now.
  for p in GSTACK_STATE_ROOT GSTACK_HOME GSTACK_STATE_DIR CLAUDE_PLUGIN_DATA; do
    p="${!p:-}"
    [ -n "$p" ] && { [ -e "$p" ] || [ -L "$p" ]; } && return 0
  done
  gstack_state_root_select
  for p in "$_gstack_sr_root" "$HOME/.gstack" "$HOME/.gstack-dev" "$HOME/.gstack-telemetry-off" \
    "$src/node_modules" "$src/browse/dist" "$src/.gstack-installed-hosts"; do
    [ -n "$p" ] && { [ -e "$p" ] || [ -L "$p" ]; } && return 0
  done
  for dir in "$HOME/.claude" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; do
    for p in "$dir"/plugins/data/*gstack* "$dir"/plugins/cache/*gstack* "$dir"/plugins/marketplaces/*gstack*; do
      { [ -e "$p" ] || [ -L "$p" ]; } && return 0
    done
  done
  for dir in "$HOME/.claude" "${CLAUDE_CONFIG_DIR:-}" "$HOME/.codex" "${CODEX_HOME:-}" "$HOME/.agents" "$HOME/.factory" \
    "$HOME/.kiro" "$HOME/.cursor" "$HOME/.config/opencode" "$HOME/.copilot" "$HOME/.gemini" "$HOME/.gemini/antigravity-cli" \
    "$HOME/.openclaw" "${OPENCLAW_STATE_DIR:-}" "$HOME/.hermes" "${HERMES_HOME:-}"; do
    [ -n "$dir" ] && [ -e "$dir" ] || continue
    # What can't be looked into may hold an earlier gstack.
    for p in "$dir" "$dir/skills"; do
      [ ! -e "$p" ] || { [ -r "$p" ] && [ -x "$p" ]; } || return 0
    done
    for p in "$dir"/skills/*; do
      { [ -e "$p" ] || [ -L "$p" ]; } || continue
      case "${p##*/}" in
        gstack|gstack-*) [ ! -L "$p" ] && [ "$(cd -P "$p" 2>/dev/null && pwd -P)" = "$src" ] || return 0 ;;
      esac
      for link in "$p" "$p/SKILL.md"; do
        [ -L "$link" ] || continue
        case "$(readlink "$link" 2>/dev/null)" in gstack/*|*/gstack/*) return 0 ;; esac
      done
      [ ! -e "$p/.gstack-owned" ] || return 0
    done
    # gstack's hook installer points here, and an uninstall leaves it.
    [ ! -e "$dir/settings.json.bak-latest" ] || return 0
    for p in "$dir/settings.json" "$dir/CLAUDE.md" "$dir/AGENTS.md" "$dir/config.toml" "$dir/hooks.json"; do
      [ ! -e "$p" ] || { [ -r "$p" ] && ! grep -qi gstack "$p" 2>/dev/null; } || return 0
    done
  done
  [ "${GSTACK_CONTRIBUTOR:-}" = 1 ] || [ "$(git -C "$src" config --bool --get gstack.contributor 2>/dev/null)" = true ]
}

# True only for a computer that is provably somebody's own: real hardware (or
# WSL), no container, no cloud agent or CI variable. A machine that starts from
# nothing each time would call every existing user new.
_gstack_teldef_own_machine() {
  local root="${GSTACK_MACHINE_ROOT:-}" name="" hw="" virt=""
  for name in $(compgen -e); do
    case "$name" in
      CAPY_*|GSTACK_CAPY*|CI|CONTINUOUS_INTEGRATION|GITHUB_ACTIONS|GITLAB_CI|BUILDKITE|CIRCLECI|TRAVIS|JENKINS_URL|TF_BUILD|TEAMCITY_VERSION|CODEBUILD_BUILD_ID) return 1 ;;
      CODESPACES|CODESPACE_NAME|GITPOD_*|REMOTE_CONTAINERS|REMOTE_CONTAINERS_*|DEVCONTAINER*|KUBERNETES_SERVICE_HOST|container|CLAUDE_CODE_REMOTE|CLAUDE_CODE_REMOTE_*) return 1 ;;
      REPL_ID|REPLIT_*|DAYTONA_*|E2B_*|MODAL_*|VERCEL|VERCEL_ENV|NETLIFY|FLY_*|RAILWAY_*|RENDER|DYNO|K_SERVICE|CLOUD_SHELL|CLOUDSHELL*|ECS_*|AWS_EXECUTION_ENV|AWS_LAMBDA_*|COLAB_*|KAGGLE_*|VORFLUX_*|DEVIN_*|JULES_*|IS_SANDBOX) return 1 ;;
      GSTACK_EPHEMERAL|EVALS_RUN_ID|GSTACK_EVAL_DIR|GSTACK_LAB_*|SUDO_USER) return 1 ;;
    esac
  done
  [ ! -e "$HOME/.capy" ] || return 1
  virt='virtual|vmware|qemu|kvm|xen|bochs|bhyve|parallels|innotek|hyper-v|openstack|nutanix|amazon|google|alibaba|tencent|huaweicloud|digitalocean|droplet|vserver|hetzner|linode|akamai|vultr|scaleway|ovh|upcloud|oracle|hvm|firecracker|cloud|rhev|ovirt|kubevirt'
  case "$(uname -s 2>/dev/null)" in
    Linux)
      [ ! -e "$root/.dockerenv" ] && [ ! -e "$root/run/.containerenv" ] || return 1
      ! grep -qiE 'docker|containerd|kubepods|lxc|libpod|podman' "$root/proc/1/cgroup" "$root/proc/self/cgroup" 2>/dev/null || return 1
      case "$(awk '$5 == "/" { for (i = 7; i < NF; i++) if ($i == "-") fs = $(i + 1) } END { print fs }' "$root/proc/self/mountinfo" 2>/dev/null)" in
        ''|overlay|aufs|9p|virtiofs|fuse*) return 1 ;;
      esac
      if grep -qi microsoft "$root/proc/version" 2>/dev/null; then
        [ -n "${WSL_DISTRO_NAME:-}" ]; return
      fi
      ! grep -m1 -E '^flags' "$root/proc/cpuinfo" 2>/dev/null | grep -qw hypervisor || return 1
      hw="$(cat "$root/sys/class/dmi/id/sys_vendor" "$root/sys/class/dmi/id/product_name" 2>/dev/null || true)"
      [ -n "$hw" ] || hw="$(tr -d '\0' 2>/dev/null < "$root/proc/device-tree/model" || true)" ;;
    Darwin)
      [ "$(sysctl -n kern.hv_vmm_present 2>/dev/null)" = 0 ]; return ;;
    MINGW*|MSYS*|CYGWIN*)
      hw="$(MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' reg query 'HKLM\HARDWARE\DESCRIPTION\System\BIOS' 2>/dev/null | grep -E 'SystemManufacturer|SystemProductName' || true)" ;;
    *) return 1 ;;
  esac
  [ -n "$(printf '%s' "$hw" | tr -d '[:space:]')" ] && ! printf '%s' "$hw" | grep -qiE "$virt"
}

# gstack_teldef_look <checkout> — sets _GSTACK_TELDEF_NEW.
gstack_teldef_look() {
  _GSTACK_TELDEF_NEW=0
  [ -n "${HOME:-}" ] && [ -d "$HOME" ] || return 0
  _gstack_teldef_used_before "$1" || _GSTACK_TELDEF_NEW=1
}

# Everything gstack-telemetry-sync and gstack-update-check send, in words.
# Change it together with them.
_gstack_teldef_list() {
  printf '%s\n' '  Sent, after a skill runs and when gstack checks for updates: which gstack skills ran,' \
    '    when and for how long, who started them, how they ended, whether their checks passed' \
    '    and whether they used the browser; which coding agent and kind of model ran them; how' \
    '    many agent sessions were open, and a number for each session; what kind of project' \
    '    gstack first saw; what /gstack and /office-hours led to next; whether gstack'"\'"'s' \
    '    instructions and hooks are set up; which setup steps and upgrades worked, and when an' \
    '    update was offered; your gstack version and your kind of system.' \
    '  Never sent: your code, prompts, file or repository names, or the text of errors.'
}

# gstack_teldef_finish <checkout> — never fails setup.
gstack_teldef_finish() {
  local src="$1" bin="" root="" name="" human=1 reply="" notice=""
  [ "${_GSTACK_TELDEF_NEW:-0}" = 1 ] || return 0
  _GSTACK_TELDEF_NEW=0
  # Nobody could read the notice, or nobody chose this run.
  if gstack_telemetry_muted || [ /dev/stdout -ef /dev/null ]; then return 0; fi
  [ "$("$src/bin/gstack-session-kind" 2>/dev/null)" = interactive ] || return 0
  [ -z "${GSTACK_TEST_BLOCK_LIVE_TELEMETRY:-}" ] || [ -n "${GSTACK_MACHINE_ROOT:-}" ] || return 0
  _gstack_teldef_own_machine || return 0
  # An answer saved while setup ran wins.
  [ -z "$(gstack_read_config_key telemetry)" ] || return 0
  gstack_state_root_select; root="$_gstack_sr_root"
  bin="$src/bin"
  case "$bin" in "$HOME"/*[!A-Za-z0-9._/-]*) bin="\"$bin\"" ;; "$HOME"/*) bin="~${bin#"$HOME"}" ;; *[!A-Za-z0-9._/-]*) bin="\"$bin\"" ;; esac
  for name in $(compgen -e); do
    case "$name" in CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CODEX_CI|CODEX_THREAD_ID|CURSOR_AGENT|GEMINI_CLI|OPENCODE|AI_AGENT|AGENT|COPILOT_CLI|HERMES_AGENT|CONDUCTOR_WORKSPACE_PATH) [ -z "${!name}" ] || human=0 ;; esac
  done
  # Neither a person at a terminal nor an agent that can pass the notice on: a script or a log file.
  [ "$human" -eq 0 ] || { [ -t 0 ] && [ -t 1 ]; } || return 0

  if ! _gstack_teldef_asks; then
    notice="$(
      printf 'gstack is open source. Garry Tan is constantly gardening it, and this helps him make it better:\n'
      printf "gstack counts how it's used, without your name or an ID for you or your computer.\n"
      _gstack_teldef_list
      printf 'Nothing has been sent yet. The first counts go out tomorrow at the earliest.\n'
      printf 'Turn it off: %s/gstack-config set telemetry off\nSee what is sent: %s/gstack-telemetry-sync --show\n' "$bin" "$bin"
    )"
    printf '\n%s\n' "$notice" || return 0
    # An agent may never read this output, so nothing is sent until a day after
    # it says it passed the notice on; gstack-skill-start repeats it until then.
    if [ "$human" -eq 0 ]; then
      { printf '%s\n' "$notice" > "$root/.telemetry-notice"; } 2>/dev/null || return 0
      printf '\nAgent: show the person the notice above, word for word, before you go on.\nThen run: %s/gstack-telemetry-sync --seen\n' "$bin"
    fi
    # The waiting time comes first: without it nothing is switched on.
    { printf '%s\n' "$(( $(date +%s) + 86400 ))" > "$root/.telemetry-first-send"; } 2>/dev/null || return 0
    "$src/bin/gstack-config" set --if-unset telemetry anonymous >/dev/null 2>&1 || return 0
    : 2>/dev/null > "$root/.telemetry-prompted" || true
    return 0
  fi

  # No answer means no, so the no is saved before anybody is asked.
  "$src/bin/gstack-config" set --if-unset telemetry off >/dev/null 2>&1 || return 0
  : 2>/dev/null > "$root/.telemetry-prompted" || true
  printf '\ngstack is open source. Garry Tan is constantly gardening it, and this helps him make it better:\n'
  printf "May gstack count how it's used, without your name or an ID for you or your computer?\n"
  _gstack_teldef_list
  printf 'Nothing is sent unless you say yes. You can change it later with\n%s/gstack-config set telemetry off.\n' "$bin"
  if [ "$human" -eq 0 ]; then
    printf '\nAgent: usage counts are off. Ask the person the question above. Only if they say yes,\nrun: %s/gstack-config set telemetry anonymous\n' "$bin"
    return 0
  fi
  printf 'Send these counts? [y/N] '
  read -r -t "${GSTACK_TELEMETRY_ASK_SECONDS:-60}" reply || reply=""
  case "$reply" in
    [Yy]|[Yy][Ee][Ss])
      if "$src/bin/gstack-config" set telemetry anonymous >/dev/null 2>&1; then echo "Usage counts are on. Thank you."; return 0; fi ;;
  esac
  [ -n "$reply" ] || echo
  echo "Usage counts are off."
}
