#!/bin/sh
# W116: flicker A/B of the denoise seam's signal scale (pnpm check -- --only flicker), configs alternating in one run.
# usage: sh flicker-ab.sh <label> <outDir> <scale> [<scale> ...]   (each scale is one config; '1' = the base)
label=$1; out=$2; shift 2
cfgs=""
for s in "$@"; do
  c="{\"label\":\"s$s\",\"q\":\"h.denoiserScale=$s\",\"ssrEval\":\"window.__p.hybrid.denoiserSignalScale=$s\"}"
  cfgs="${cfgs:+$cfgs,}$c"
done
FLICKER_CONFIGS="[$cfgs]" FLICKER_LABEL=$label OUT=$out REFLECTIONS_PORT=${REFLECTIONS_PORT:-5440} pnpm check -- --only flicker
