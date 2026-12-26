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

# Windows can't replace a program that is open, and a design board keeps
# design.exe open for a day. It can rename one: after a failed compile, move the
# old file out of the way and compile again. A later build deletes it, once
# nothing has it open.
OLD_PROGRAMS="$ROOT/.gstack/old-programs"
replace_open() { # SOURCE OUTPUT
  local exe="$2.exe" old
  [ -f "$exe" ] || return 1
  old="$OLD_PROGRAMS/$$-${exe##*/}"
  mkdir -p "$OLD_PROGRAMS"
  for _ in 1 2 3 4 5; do
    mv "$exe" "$old" 2>/dev/null && break
    sleep 1
  done
  if [ -f "$exe" ]; then
    echo "$ROOT/$exe can't be replaced: another program has it open. Close that program, then run ./setup again." >&2
    return 1
  fi
  echo "Moved the old $exe aside, compiling again"
  "$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig "$1" --outfile "$2" && return 0
  mv "$old" "$exe"
  return 1
}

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
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig browse/src/cli.ts --outfile browse/dist/browse || replace_open browse/src/cli.ts browse/dist/browse
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig browse/src/find-browse.ts --outfile browse/dist/find-browse || replace_open browse/src/find-browse.ts browse/dist/find-browse
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig design/src/cli.ts --outfile design/dist/design || replace_open design/src/cli.ts design/dist/design
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig make-pdf/src/cli.ts --outfile make-pdf/dist/pdf || replace_open make-pdf/src/cli.ts make-pdf/dist/pdf
"$BUN_CMD" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig bin/gstack-global-discover.ts --outfile bin/gstack-global-discover || replace_open bin/gstack-global-discover.ts bin/gstack-global-discover
bash browse/scripts/build-node-server.sh
bash scripts/write-version-files.sh browse/dist/.version design/dist/.version make-pdf/dist/.version
chmod +x browse/dist/browse browse/dist/find-browse design/dist/design make-pdf/dist/pdf bin/gstack-global-discover
rm -f .*.bun-build
for old in "$OLD_PROGRAMS"/*.exe; do
  # Not rm alone: Git Bash's rm "deletes" a running program into the Recycle Bin.
  if [ -f "$old" ] && ( : >> "$old" ) 2>/dev/null; then rm -f "$old"; fi
done
if [ "$BUN_CMD_WAS_COPIED" -eq 1 ]; then
  rm -rf "$ROOT/.tmp-bun-bin"
fi

# Publish last and on the same filesystem. A failure or interruption before the
# rename leaves the canonical stamp absent, which makes setup rebuild everything.
printf 'complete\n' > "$BUILD_STAMP_TMP"
mv -f "$BUILD_STAMP_TMP" "$BUILD_STAMP"
