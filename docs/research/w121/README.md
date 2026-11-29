# W121: a back-face depth layer for screen-space tracing (T11)

**Verdict: built, an option, off by default.** It improves the image with ray tracing off, but raises orbit flicker on
two of the seven flicker scenes. Bench `s.backFaceDepth=1`, ssr page `?backFace=1`. D5940.

## What it does

- three: `FrameGBuffer.backFaceDepth` draws the scene again after the G-buffer, depth only, with an override material:
  `side: BackSide`, `colorWrite: false`, no blending, and a fragment more than 1e-6 in front of the G-buffer's depth is
  discarded. The target keeps the nearest back face at or behind the surface the camera sees. Without the discard a
  culled near wall (a single-sided wall facing away) would sit in front of everything and hide every slab.
- Core (`backFaceDepth` option: binding 24 (23 until W124 took it for `hitDistanceHistory`) and the variant; setting: Params word 157). At the leaf mip, where the back
  depth lies more than 0.1 % of the view distance behind the front, the pixel is a slab [front, back]:
  - a ray whose depth range over the cell stays behind the back passes: the march steps to the cell's exit at the same
    mip (one step of the budget);
  - a stop inside the slab is a hit at confidence 1, even facing away from the visible side (it came in from behind:
    the visible side's colour is the only one on screen);
  - except when the budget ran out (FFX validates that position too: a ray walking behind a sphere took its colour,
    the first bug), or when the ray came straight from passing behind another object whose back is in front of this
    surface (it entered out of sight).
  - No slab (no back face: floor planes, the background; or one at the front depth: double-sided sheets, BackSide
    rooms): the thickness test, unchanged.
- three `settings.backFaceDepth` (unset: `DEFAULT_BACK_FACE_DEPTH`, false, without RT; off with RT). A flip rebuilds the
  tracer. The half-res frame point-samples the layer like depth.

## Measured (960x540, AA off, RT off; `data/`)

| where | off | on |
|---|---|---|
| facingMirrors 'left', red px outside the RT silhouette (`fringe.py`) | 102 | **24** |
| lowSphere, sphere class confident / `behind` zero | 0.909 / 0.876 | 0.999 / 0.987 |
| thinPost misses / wall confident / hidden-wall streak | 14407 / 0.946 / 0.040 | 7603 / 0.999 / 0.458 |
| mirrorWall misses / hidden-wall streak | 9184 / 0.046 | 8445 / 0.109 |
| carConcept w50 MAD vs PT raw / denoised: frame | 13.8 / 14.5 | 13.5 / 14.1 |
| car | 32.0 / 34.6 | 29.9 / 32.4 |
| wheel | 50.9 / 60.4 | 48.8 / 56.4 |
| band (the white gap under the car, PT 3.9) | 158.6 / 161.1 | 153.4 / 158.2 |
| lip | 19.2 / 24.9 | 21.2 / 24.9 |
| door | 18.8 / 19.5 | 18.8 / 19.5 |
| plateFloor underPlate | 24.6 / 24.6 | 15.3 / 17.7 |
| plateFloor plateRefl | 17.8 / 14.5 | 12.3 / 12.2 |
| edgesFloor panelRefl | 19.7 / 11.5 | 18.3 / 10.5 |

The white gap under the car does not close: the car's body panels are thin shells, so the rays toward the underbody
pass behind them (a thin slab) and still miss. Ray tracing answers that one. The streak counts (thinPost, mirrorWall)
are hidden wall points that now take the wall texel beside the occluder, as `maxCandidates` 8 does (W80).
`fringe-crescent.jpg`: facingMirrors 'left' off / on / RT, and lowSphere off / on.

**Cost** at 1920x1080 (`timing.js`, ABBA x 4, load average 90-120, so relative only): the back-face draw +0.41 ms
(mirrorWall), +0.67 (carConcept), +0.80 (Sponza); intersect +0.18 to +0.36, facingMirrors +1.06 (rays behind objects
walk leaf cells one by one).

**Flicker** (`flick.sh`: `--only flicker`, the default RT-off scenes, repeat 2, both orders; `data/flicker-compare.md`):
plateFloor underPlate orbit std +93 %, plateRefl +18 %, reflection +16 %; carConcept w50 wheel orbit std +19 % (2x2
+24 %, rest +16 %), car +15 %, reflection +6 %; contact 2x2 +4 %. Falls: plateFloor reflection 2x2 -28 %, mirrorWall
speckle -54 %. Hence off.

## Left

- Whether the flicker comes from the facing-away hits (try without), or fade slab hits by slab thickness.
- A max pyramid of the back depth, so passing behind an object skips cells hierarchically.
