#!/bin/zsh
# W117 (T14): lobe occlusion off vs the new default (2 rays), both orders.
cd "$(dirname "$0")"
OFF='{"label":"off","q":"t.hitLobeOcclusionRays=0","url":"rt=1&lobeOcc=0"}'
DEF='{"label":"default","url":"rt=1"}'
./flick.sh w117-ab "[$OFF,$DEF]"
./flick.sh w117-ba "[$DEF,$OFF]"
