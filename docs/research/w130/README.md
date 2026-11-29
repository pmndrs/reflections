# W130 (T82): what flickers when traced misses take the environment

W127 found `h.missEnvRoughness` 0.447 with RT the largest accuracy lever against the path tracer on the ssr kits, but
with orbit flicker up on kit-offscreen (+15-17 %) and Sponza (+7 %). This run finds why and ships the fix as an option
(off) for the maintainer's audit (D6120, D6121).

## The bench link

    /showcase/bench.html?scene=kit-mirrorWall&pose=default&left=ours-rt&right=pathtraced&mode=side&h.missEnvRoughness=0.447&s.traceBackgroundMisses=1
    ... &h.missEnvEdge=4      the edge fade (offscreen's added flicker halved)
    ... &h.missEnvTraced=0    W122 / W127's behaviour: every miss takes the environment
    ... scene=kit-offscreen   where it still costs flicker; scene=sponza&pose=hero where W127's version flickered

## Cause, per scene

| scene | what flickered | how found |
|---|---|---|
| Sponza hero | misses no ray answered: px with confidence 0 that the tracer never saw (the curtains' gold embroidery, the rod tops, the plants, the floor's glossy rim) took the bright sky. Only 48 of 8.7k traced rays miss there. | env on traced misses only: +7.1 % -> +0.2 %, raw speckle 0.75 -> 0.18 %; env on traced misses + untraced confidence-0 px: +7.1 % again. `sponza-signal-diff-untraced.png` (raw-signal change, red). |
| kit-mirrorWall | (the gain, not a cost) the floor beside the wall reflects the sky on screen: those rays end on the background, which FFX never sends to the tracer, so "traced misses only" lost the gain (21.04 -> 20.00 instead of 5.93). | `traceBackgroundMisses` (D6121) sends them; the BVH confirms them as misses. |
| kit-offscreen | the reflected wall-top / sky edge and the ring: the floor probe's lid at the ring's height painted the wall into the sky; the environment draws the edge sharp, where the PT has it. The miss px get steadier (orbit std 0.156 -> 0.154); the traced hits beside them flicker more (0.231 -> 0.256). | `stdmap.js` per-pixel orbit std, `attrib.js` by source class; `offscreen-orbit-std-diff-edge4.png` (red = more, with the 4 px fade). |

Ruled out: the tracer's length cap (kits are inside 100 m, Sponza has 48 traced misses), the sky's sharpness at 1 spp
(the skies are smooth gradients; offscreen's floor is r 0.02), the roughness cut-off (share 1 on that floor).

## Runs

| file | what |
|---|---|
| flicker-w130-a | defaults / every miss (W127) / traced misses only: offscreen, Sponza, mirrorWall |
| flicker-w130-b | + untraced confidence-0 px (the experiment's mode 2) |
| flicker-w130-c | traceBackgroundMisses alone (identical to defaults), traced + background |
| flicker-w130-d, -e | the edge fade at 2, 4, 6, 8 px |
| flicker-w130-wide, -wide2 | 13 bench views, defaults / traced + background / + edge 4 (wide timed out after 8 views of edge 4; wide2 has the rest) |
| flicker-w130-final | the shipped code with the final keys: offscreen, Sponza, mirrorWall, edgesFloor |
| kit-pt-w130-sky | 13 sky-lit kit views vs the PT (64 spp + OIDN), ours-rt, glossy / band / frame MAD |
| kit-pt-w130-sun | the same sun-lit (13 views): defaults, traced + background, + edge 4, every miss |

`fltab.py` / `kitsum.py` print the tables; `cost.js` the timings (bench `size=1920x1080`, loop stopped).

## Numbers

vs the PT, ours-rt glossy MAD, sky-lit, mean delta over 13 views (better / worse): every miss (W127) -4.92 (12 / 1,
offscreen mirror +0.57); traced only -1.08 (11 / 0); traced + background -5.00 (12 / 0); + edge 4 px -4.93 (12 / 0).
Sun-lit (13 views): traced + background -3.93 (12 / 0), + edge 4 px -3.90 (12 / 0), every miss -3.90 (12 / 1, offscreen mirror +0.45).

Orbit std (reflection region, mean of 2 runs), traced + background vs defaults: cubeFloor -20.9 %, edgesFloor -40.2 %,
plateFloor -12.6 %, carConcept w50 -0.4 %, Sponza hero +0.2 %, kit-offscreen default +5.8 %, mirror -0.1 %, mirrorWall
-19.5 %, moving -13.7 %, facingMirrors -0.8 %, contact low -2.5 %, roughnessRamp strips +0.5 %, thinPost -13.1 %.
Edge 4 px: offscreen +2.8 %, the rest within 1 % of without.

Cost (1080p, shared GPU): mirrorWall rays 66.7k -> 274.9k, rt trace ~0.20 -> 0.29-0.37 ms; Sponza hero unchanged. W133 (quiet machine, examples/ssr, paired in one page): mirrorWall rt trace 0.134 -> 0.205 ms (+0.07), Sponza courtyard +0.00.

Verdict: off by default (kit-offscreen still rises). The maintainer's call: traced + background as the RT default,
with or without the 4 px edge fade.
