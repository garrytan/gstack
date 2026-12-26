#!/usr/bin/env bash
# Migration: v1.115.2.0 — remove about 450 MB of speech recognition packages.
#
# gstack used to install @huggingface/transformers for everyone; only the opt-in
# `gstack-voice-preview --stt-adapter local_onnx` still uses it, and it installs
# the package itself now. Bun doesn't remove packages that are already there.
# Kept for a contributor's checkout, a linked node_modules, and anyone who has
# downloaded a speech model. Idempotent and non-fatal.
set -u
INSTALL="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd -P)" || exit 0
MODULES="$INSTALL/node_modules"
[ -d "$MODULES/onnxruntime-node" ] || [ -d "$MODULES/onnxruntime-web" ] || [ -d "$MODULES/@huggingface/transformers" ] || exit 0
[ ! -L "$MODULES" ] || exit 0
[ "${GSTACK_CONTRIBUTOR:-}" != "1" ] || exit 0
[ "$(git -C "$INSTALL" config --bool --get gstack.contributor 2>/dev/null)" != "true" ] || exit 0
if grep -q '"@huggingface/transformers"' "$INSTALL/package.json"; then exit 0; fi
eval "$("$INSTALL/bin/gstack-paths" 2>/dev/null)"
[ -n "${GSTACK_STATE_ROOT:-}" ] || exit 0
[ -z "$(ls -A "$GSTACK_STATE_ROOT/voice-preview/models" 2>/dev/null)" ] || exit 0
rm -rf "$MODULES/onnxruntime-node" "$MODULES/onnxruntime-web" "$MODULES/onnxruntime-common" "$MODULES/@huggingface/transformers" ||
  echo "gstack: could not remove the unused speech packages in $MODULES; they do no harm there." >&2
exit 0
