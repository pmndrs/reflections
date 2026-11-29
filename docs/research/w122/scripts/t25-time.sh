#!/bin/sh
# W122 (T25): t25-time.js on examples/ssr at 1080p, alternating missEnv off / 0.1, 3 rounds. Run from docs/research/w122.
for i in 1 2 3; do
  for m in 0 0.1; do
    printf 'missEnv %s ' "$m"
    node scripts/drive.mjs "http://127.0.0.1:${PORT:-5446}/ssr/?gpuTime&aa=off&w=1920&h=1080&scene=${SCENE:-contact}&missEnv=$m" /tmp/w122-time scripts/t25-time.js 2>&1 | grep result
  done
done
