#!/bin/zsh
# W117: the closing checks on port 5441, one log per section in out/w117-final-<section>.log, a summary line each.
cd "$(dirname "$0")/../../../.."
for s in ssr-rt ssr showcase bench regressions hybrid; do
  REFLECTIONS_PORT=5441 pnpm check -- --only $s > out/w117-final-$s.log 2>&1
  echo "$s exit $? : $(grep -c '\[PASS\]' out/w117-final-$s.log) PASS, $(grep -c '\[FAIL\]' out/w117-final-$s.log) FAIL; $(grep '^sections' out/w117-final-$s.log)"
done
