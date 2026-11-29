#!/bin/zsh
# W113 (after W110's flick.sh): one flicker run (scripts/flicker.mjs, `pnpm check -- --only flicker`, repeat 2, loop stopped)
# on port 5436, copied to docs/research/w113/data. 'rm1024' = the roughness-metalness maps at up to 1024 (as W110),
# 'rm512' = the W113 default. Run from the repo root: docs/research/w113/scripts/flick.sh <label> <order: ab|ba> [scenes]
A='{"label":"rm1024","q":"rtDataMax=1024","url":"rt=1&rtDataMax=1024"}'
B='{"label":"rm512","q":"","url":"rt=1"}'
[[ $2 == ba ]] && CONFIGS="[$B,$A]" || CONFIGS="[$A,$B]"
export REFLECTIONS_PORT=5436 FLICKER_LABEL=$1 FLICKER_REPEAT=2 FLICKER_CONFIGS=$CONFIGS
export FLICKER_SCENES=${3:-'bench:toyCar@hero/ours-rt,bench:chess@hero/ours-rt,bench:sponza@low/ours-rt,bench:sponza@hero/ours-rt,bench:carConcept@w50/ours-rt'}
CHECK_SECTION_BUDGET_MS=10800000 pnpm check -- --only flicker 2>&1 | tail -4
cp out/flicker-$1.json docs/research/w113/data/
