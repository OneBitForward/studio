#!/usr/bin/env bash
# Fail if any `uses:` in .github/workflows is not pinned to a 40-char commit SHA.
# Local actions (./path) are allowed.
set -euo pipefail
cd "$(dirname "$0")/../.."
bad=0
while IFS= read -r hit; do
  ref=${hit#*uses:}
  ref=${ref#"${ref%%[![:space:]]*}"}
  ref=${ref%%[[:space:]]*}
  ref=${ref//\"/}
  ref=${ref//\'/}
  case $ref in ./*) continue ;; esac
  if [[ ! $ref =~ @[0-9a-f]{40}$ ]]; then
    echo "not pinned to a full SHA: $hit"
    bad=1
  fi
done < <(grep -rnE '^[[:space:]-]*uses:' .github/workflows || true)
exit "$bad"
