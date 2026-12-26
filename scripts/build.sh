#!/usr/bin/env bash
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$ROOT"

BUN_CMD="${BUN_CMD:-bun}"
BUN_CMD_WAS_COPIED=0
BUILD_STAMP="$ROOT/browse/dist/.build-complete"
BUILD_STAMP_TMP="$BUILD_STAMP.tmp.$$"

# Setup trusts this stamp as proof that the selected multi-binary build completed.
# Invalidate before touching output so an interrupted build cannot hide staleness.
rm -f "$BUILD_STAMP" "$BUILD_STAMP_TMP"

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*|Windows_NT)
    bun_path="$(command -v "$BUN_CMD" 2>/dev/null || true)"
    case "$bun_path" in
      *[![:ascii:]]*)
        bun_copy_dir="$ROOT/.tmp-bun-bin"
        mkdir -p "$bun_copy_dir"
        cp -f "$bun_path" "$bun_copy_dir/bun.exe"
        BUN_CMD="$bun_copy_dir/bun.exe"
        BUN_CMD_WAS_COPIED=1
        ;;
    esac
    ;;
esac

# A project's .env or bunfig.toml must never reach the shipped binaries: they run
# inside untrusted repos, and dotenv could set security switches such as
# GSTACK_CHROMIUM_NO_SANDBOX while a bunfig preload runs arbitrary code (D0).
"$BUN_CMD" run vendor:xterm
# Inside an install, render only the hosts setup installed from this checkout
# (#1694): every host's render under ~/.claude/skills/gstack is scanned by
# Claude Code and Cursor. bin/gstack-host-renders.sh owns the record.
. "$ROOT/bin/gstack-host-renders.sh"
gstack_render_hosts_select "$ROOT"
if [ "$GSTACK_RENDER_HOST_LIST" = all ]; then
  echo "Rendering skills for every host: $GSTACK_RENDER_HOST_REASON"
  "$BUN_CMD" run gen:skill-docs --host all
else
  echo "Rendering skills for: $GSTACK_RENDER_HOST_LIST ($GSTACK_RENDER_HOST_REASON)"
  for render_host in $GSTACK_RENDER_HOST_LIST; do
    "$BUN_CMD" run gen:skill-docs --host "$render_host"
  done
fi
# Windows will not let Bun replace an .exe that is running (the design daemon
# stays up for a day) or that another program, such as an antivirus, has open:
# the compile fails with EPERM. Such a file can usually still be renamed, which
# is how `bun upgrade` replaces its own running bun.exe. So compile again with
# the old file moved aside, and put it back if that fails too.
recompile_with_old_exe_aside() {
  # Not beside the new one: setup copies dist/ and bin/ to other hosts.
  local exe="$2.exe" old=".gstack/${2##*/}.exe.old.$$"
  [ -f "$exe" ] || return 1
  mkdir -p .gstack
  # An antivirus scan refuses the rename too, but only for a few seconds.
  for _ in 1 2 3 4; do mv "$exe" "$old" 2>/dev/null && break; sleep 1; done
  if [ -f "$exe" ] && ! mv "$exe" "$old"; then
    echo "error: cannot replace $ROOT/$exe; another program probably has it open. Wait a minute or close that program, then run ./setup again (docs/troubleshooting.md#windows-exe-in-use)." >&2
    return 1
  fi
  echo "Compiling again with the old $exe moved aside" >&2
  "$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig "$1" --outfile "$2" && return 0
  mv "$old" "$exe"
  return 1
}
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig browse/src/cli.ts --outfile browse/dist/browse || recompile_with_old_exe_aside browse/src/cli.ts browse/dist/browse
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig browse/src/find-browse.ts --outfile browse/dist/find-browse || recompile_with_old_exe_aside browse/src/find-browse.ts browse/dist/find-browse
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig design/src/cli.ts --outfile design/dist/design || recompile_with_old_exe_aside design/src/cli.ts design/dist/design
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig make-pdf/src/cli.ts --outfile make-pdf/dist/pdf || recompile_with_old_exe_aside make-pdf/src/cli.ts make-pdf/dist/pdf
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig bin/gstack-global-discover.ts --outfile bin/gstack-global-discover || recompile_with_old_exe_aside bin/gstack-global-discover.ts bin/gstack-global-discover
bash browse/scripts/build-node-server.sh
bash scripts/write-version-files.sh browse/dist/.version design/dist/.version make-pdf/dist/.version
chmod +x browse/dist/browse browse/dist/find-browse design/dist/design make-pdf/dist/pdf bin/gstack-global-discover
rm -f .*.bun-build
# Delete the old .exe files moved aside above or by an earlier build. One that
# still runs cannot be opened for writing: leave it for a later build, because
# Git Bash's rm would only move it to the Recycle Bin, over 100 MB each time.
for old in .gstack/*.exe.old.*; do
  if [ -f "$old" ] && { true >> "$old"; } 2>/dev/null; then rm -f "$old"; fi
done
if [ "$BUN_CMD_WAS_COPIED" -eq 1 ]; then
  rm -rf "$ROOT/.tmp-bun-bin"
fi

# Publish last and on the same filesystem. A failure or interruption before the
# rename leaves the canonical stamp absent, which makes setup rebuild everything.
printf 'complete\n' > "$BUILD_STAMP_TMP"
mv -f "$BUILD_STAMP_TMP" "$BUILD_STAMP"
