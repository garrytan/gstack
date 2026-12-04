#!/usr/bin/env bash
set -euo pipefail
API="${UBICLOUD_API_URL:-https://api.ubicloud.com}"
DEFAULT_SIZE="${UBI_SIZE:-standard-16}"
GC_HOURS="${UBI_GC_HOURS:-0}"
TTL_HOURS="${UBI_TTL_HOURS:-3}"
echo "$API $DEFAULT_SIZE $GC_HOURS $TTL_HOURS"
