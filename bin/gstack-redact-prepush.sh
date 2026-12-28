#!/usr/bin/env bash
# The name that installed pre-push hooks start (bin/gstack-redact-prepush links here); it hands over to gstack-redact-prepush-run.
# Keep it to these two lines in the syntax bash and Bun's own shell share: either may read it, and Bun's has no "$@".
export LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH= GCONV_PATH= LOCPATH= DYLD_INSERT_LIBRARIES= DYLD_LIBRARY_PATH= DYLD_FRAMEWORK_PATH= DYLD_FALLBACK_LIBRARY_PATH= DYLD_FALLBACK_FRAMEWORK_PATH= DYLD_VERSIONED_LIBRARY_PATH= DYLD_VERSIONED_FRAMEWORK_PATH= BASH_ENV= ENV=
bash -p "$0-run" --clear-project-env "$1" "$2"
