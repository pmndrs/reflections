#!/bin/zsh
# W121 (T11): back-face layer off vs on, both orders, on the default flicker scenes (RT off everywhere: the ssr page
# without ?rt and the bench's ours-denoised), port 5445. Output: out/flicker-w121-{ab,ba}.json, copied to ../data.
cd "$(dirname "$0")/../../../.."
OFF='{"label":"off","q":"s.backFaceDepth=0","ssr":{"backFaceDepth":false}}'
ON='{"label":"on","q":"s.backFaceDepth=1","ssr":{"backFaceDepth":true}}'
SCENES=${SCENES:-'ssr:contact,ssr:mirrorWall,bench:cubeFloor,bench:edgesFloor,bench:plateFloor,bench:carConcept@w50,bench:sponza@hero'}
run() {
  REFLECTIONS_PORT=5445 FLICKER_LABEL=$1 FLICKER_REPEAT=2 FLICKER_CONFIGS=$2 FLICKER_SCENES=$SCENES \
    CHECK_SECTION_BUDGET_MS=7200000 pnpm check -- --only flicker 2>&1 | tail -4
  cp out/flicker-$1.json docs/research/w121/data/
}
run w121-ab "[$OFF,$ON]"
run w121-ba "[$ON,$OFF]"
