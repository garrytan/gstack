#!/usr/bin/env bash
# Bootstrap a fresh ubuntu-noble Ubicloud VM to run the free suite exactly as
# the required CI lane does (.github/workflows/free-tests.yml, free-suite job).
# Runs as user `ubi` (passwordless sudo) from the synced checkout.
set -euo pipefail

BUN_VERSION=1.4.4
NODE_VERSION=22.23.4
NODE_SHA256=1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce

export DEBIAN_FRONTEND=noninteractive
sudo -E apt-get update -qq
sudo -E apt-get install -y -qq --no-install-recommends \
  git curl unzip zip xz-utils ca-certificates build-essential python3-venv jq \
  xvfb x11-utils poppler-utils fonts-noto-color-emoji zsh >/dev/null

# Ubuntu 24.04 blocks unprivileged user namespaces, which Chromium's sandbox
# needs; GitHub-hosted runners ship with this relaxed.
sudo sysctl -qw kernel.apparmor_restrict_unprivileged_userns=0

# The same verified release archive as .github/docker/Dockerfile.ci.
if ! command -v node >/dev/null; then
  node_tmp=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" -o "$node_tmp/node.tar.xz"
  echo "$NODE_SHA256  $node_tmp/node.tar.xz" | sha256sum -c - >/dev/null
  sudo tar -xJ -C /usr/local --strip-components=1 -f "$node_tmp/node.tar.xz"
  rm -rf "$node_tmp"
fi

# The exact release archive, verified by SHA-256 before it is unpacked, as in
# .github/docker/Dockerfile.ci (test/ci-image-cli-pin.test.ts keeps them equal).
if [ ! -x "$HOME/.bun/bin/bun" ]; then
  bun_tmp=$(mktemp -d)
  curl --retry 5 --retry-delay 5 --retry-connrefused -fsSL \
    "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip" -o "$bun_tmp/bun.zip"
  echo "bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c  $bun_tmp/bun.zip" | sha256sum -c - >/dev/null
  unzip -q "$bun_tmp/bun.zip" -d "$bun_tmp"
  install -D -m 0755 "$bun_tmp/bun-linux-x64/bun" "$HOME/.bun/bin/bun"
  ln -sf bun "$HOME/.bun/bin/bunx"
  rm -rf "$bun_tmp"
fi
grep -q '.bun/bin' "$HOME/.profile" || echo 'export PATH="$HOME/.bun/bin:$PATH"' >>"$HOME/.profile"
export PATH="$HOME/.bun/bin:$PATH"
test "$(bun --version)" = "$BUN_VERSION"

git config --global user.email "free-tests@gstack.test"
git config --global user.name "Free Tests"
git config --global init.defaultBranch main
git config --global --add safe.directory '*'

bun install --frozen-lockfile
bunx playwright install --with-deps chromium

chrome=$(bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null -e 'import { chromium } from "playwright"; import { realpathSync } from "node:fs"; console.log(realpathSync(chromium.executablePath()))')
sudo install -T -o root -g root -m 4755 "${chrome%/*}/chrome_sandbox" "${chrome%/*}/chrome-sandbox"

# The recorder (scripts/free-reads.ts) makes these itself, to see what they read.
[ "${FREE_SUITE_GENERATED:-yes}" = no ] && exit 0
{
  bun run gen:skill-docs --host all
  bun run vendor:xterm
  bash browse/scripts/build-node-server.sh
  bun run build:gates
} >/dev/null
