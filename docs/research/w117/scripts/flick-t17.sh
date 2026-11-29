#!/bin/zsh
# W117 (T17): hits x material AO / env intensity (h.hitMaterialScale) off vs on, both orders, on the scenes with AO maps
# (carConcept, chess; RT on and SSR only).
cd "$(dirname "$0")"
OFF='{"label":"off"}'
ON='{"label":"hitMat","q":"h.hitMaterialScale=1"}'
SCENES='bench:carConcept@w50/ours-rt,bench:carConcept@hero/ours-rt,bench:chess/ours-rt,bench:carConcept@w50,bench:chess'
./flick.sh w117-t17-ab "[$OFF,$ON]" $SCENES
./flick.sh w117-t17-ba "[$ON,$OFF]" $SCENES
