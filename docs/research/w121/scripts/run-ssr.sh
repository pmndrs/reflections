#!/bin/sh
# W121: examples/ssr readbacks off / on (smoke.js) per scene; logs to $OUT/<scene>.txt. Server on $REFLECTIONS_PORT (5445).
PORT=${REFLECTIONS_PORT:-5445}
OUT=${OUT:-out/w121}
mkdir -p "$OUT"
run() { # name scene pose
  node docs/research/w121/scripts/drive.mjs "http://127.0.0.1:$PORT/ssr/?manual&scene=$2&w=960&h=540&aa=off&denoise=0" "$OUT" docs/research/w121/scripts/smoke.js "const POSE='$3';" > "$OUT/$1.txt" 2>&1
}
run mirrorWall mirrorWall default
run lowSphere mirrorWall lowSphere
run thinPost thinPost default
run facingMirrors facingMirrors default
echo finished
