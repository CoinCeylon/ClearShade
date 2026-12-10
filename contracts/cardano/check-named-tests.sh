#!/usr/bin/env bash
# Every loophole test named in DESIGN §5.7 (listed in named-tests.txt) must exist exactly once in
# the Aiken sources (#23). Run from the repository root or from anywhere: paths are relative to
# this file. CI runs it in the aiken job.
set -euo pipefail
cd "$(dirname "$0")"
status=0
count=0
while read -r t; do
  [ -n "$t" ] || continue
  count=$((count + 1))
  n=$(grep -rhE "^test ${t}\(" lib validators | wc -l | tr -d ' ')
  if [ "$n" -ne 1 ]; then
    echo "named test ${t}: found ${n}, expected 1"
    status=1
  fi
done < named-tests.txt
if [ "$count" -ne 22 ]; then
  echo "named-tests.txt lists ${count} names, expected 22"
  status=1
fi
[ "$status" -eq 0 ] && echo "named tests: ${count} names, each found exactly once"
exit "$status"
