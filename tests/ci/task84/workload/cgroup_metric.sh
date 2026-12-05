#!/bin/sh
set -eu

key="${1:-}"
case "$key" in
  usage_usec|nr_periods|nr_throttled|throttled_usec)
    value="$(awk -v wanted="$key" '$1 == wanted { print $2; found=1 } END { exit found ? 0 : 1 }' /sys/fs/cgroup/cpu.stat)"
    [ -n "$value" ] || exit 1
    printf '%s\n' "$value"
    ;;
  *)
    exit 2
    ;;
esac
