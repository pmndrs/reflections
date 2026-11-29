#!/bin/zsh
# W121: the closing checks on port 5445, one log per section in out/w121-final-<section>.log, a summary line each.
cd "$(dirname "$0")/../../../.."
sections=($@)
[ $# -gt 0 ] || sections=(ssr sssr-core hybrid showcase bench regressions ssr-rt)
for s in $sections; do
  REFLECTIONS_PORT=5445 pnpm check -- --only $s > out/w121-final-$s.log 2>&1
  echo "$s exit $? : $(grep -c '\[PASS\]' out/w121-final-$s.log) PASS, $(grep -c '\[FAIL\]' out/w121-final-$s.log) FAIL; $(grep '^sections' out/w121-final-$s.log)"
done
