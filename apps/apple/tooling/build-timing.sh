#!/usr/bin/env bash
# Stream the original build log and keep only aggregate Xcode metrics in the
# Actions summary. A failed build must still fail the step.
set -euo pipefail
phase="$1"
shift
if [[ -z "${GITHUB_STEP_SUMMARY:-}" ]]; then
  exec "$@"
fi

SECONDS=0
status=0
"$@" 2>&1 | awk -v phase="$phase" -v summary="$GITHUB_STEP_SUMMARY" '
  { print }
  /^note: [0-9]+ hits? \/ [0-9]+ cacheable tasks?/ { hits += $2; total += $5 }
  /^SwiftCompile \([0-9]+ tasks?\) \| [0-9.]+ seconds/ { swift += $5 }
  END {
    printf "### %s\n\n", phase >> summary
    if (total) printf "- Compiler cache: %d hits, %d misses (%.1f%% hit rate)\n", hits, total-hits, hits*100/total >> summary
    if (swift) printf "- Swift compile tasks: %.1f s combined, including parallel work\n", swift >> summary
  }
' || status=$?
printf -- '- Elapsed: %dm %02ds (exit %d)\n\n' "$((SECONDS / 60))" "$((SECONDS % 60))" "$status" >> "$GITHUB_STEP_SUMMARY"
exit "$status"
