#!/usr/bin/env bash
# Skip the candidate even on a rerun where its SHA has already been published.
set -euo pipefail
while read -r sha; do
  image="ghcr.io/jerolan/failsafe:$sha"
  if result=$(docker manifest inspect "$image" </dev/null 2>&1); then
    echo "$image"
    exit 0
  fi
  case "$result" in
    *"manifest unknown"*|*"no such manifest"*) continue ;;
    *) echo "Cannot inspect $image: $result" >&2; exit 1 ;;
  esac
done < <(git rev-list --date-order --skip=1 "${1:-HEAD}")
echo "No published Failsafe ancestor of ${1:-HEAD}. Fetch full history and check the GHCR commit tags." >&2
exit 1
