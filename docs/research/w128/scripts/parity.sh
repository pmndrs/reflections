#!/bin/sh
# W128: parity shots of the pages the T46 / T44 changes touch, into $1 (run once per build, then diff.py dirA dirB).
# PORT (default 5452). Loop stopped, ?manual (AA off, the checks' deterministic frames).
set -e
OUT="$1"; PORT="${PORT:-5452}"
D="$(cd "$(dirname "$0")" && pwd)"
shot() { node "$D/drive.mjs" "http://127.0.0.1:$PORT/$2" "$OUT" "$D/shots.js" "const NAME = '$1'; $3" | grep -v '^saved' || true; }
shot ssr-mirrorWall "ssr/?scene=mirrorWall&manual" "const VIEWS = ['final', 'raw', 'signal', 'probeSpecular'];"
shot ssr-contact "ssr/?scene=contact&manual" "const VIEWS = ['final', 'raw'];"
shot ssr-rooms "ssr/?scene=rooms&manual"
shot ssr-moving-rt "ssr/?scene=moving&manual&rt=1" "const VIEWS = ['final', 'raw', 'source'];"
shot ssr-facing-rt "ssr/?scene=facingMirrors&manual&rt=1"
shot ssr-contact-half "ssr/?scene=contact&manual&res=half"
shot ssr-mirrorWall-nodenoise "ssr/?scene=mirrorWall&manual&denoise=0"
shot ssr-facing-recurse "ssr/?scene=facingMirrors&manual&recurse=0.5"
shot sc-carConcept "showcase/?scene=carConcept&manual&w=960&h=540"
shot sc-carConcept-rt "showcase/?scene=carConcept&manual&w=960&h=540&rt=1"
shot sc-sponza "showcase/?scene=sponza&manual&w=960&h=540"
