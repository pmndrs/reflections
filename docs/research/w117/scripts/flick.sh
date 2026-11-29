#!/bin/zsh
# W117: one flicker run (scripts/flicker.mjs) in this worktree on port 5441, copied to docs/research/w117/data.
# flick.sh <label> '<configs JSON>' [scenes]   (W107's flick.sh and its 8 scenes: RT on everywhere)
cd "$(dirname "$0")/../../../.."
export REFLECTIONS_PORT=5441 FLICKER_LABEL=$1 FLICKER_REPEAT=2 FLICKER_CONFIGS=$2
export FLICKER_SCENES=${3:-'ssr:contact,ssr:mirrorWall,bench:cubeFloor/ours-rt,bench:edgesFloor/ours-rt,bench:plateFloor/ours-rt,bench:carConcept@w50/ours-rt,bench:carConcept@hero/ours-rt,bench:sponza@hero/ours-rt'}
CHECK_SECTION_BUDGET_MS=7200000 pnpm check -- --only flicker 2>&1 | tail -4
cp out/flicker-$1.json docs/research/w117/data/
