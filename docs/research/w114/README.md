# W114: T76, the cone hit colour losing a thin light

Branch `worktree-agent-af40ed1b45b325a1b`, from main `b8e9cf8`. Port 5437. Loop stopped for every number; configs alternate within one page or one check run, all in this worktree.

**Result: not the screen-space form. The cone read a pyramid that lost thin features.** The hit-colour pyramid was built with @pmndrs/downsampler's default odd-size policy, `'exact'` (render-pass parity: one bilinear tap per output texel). At an odd step that tap pair drifts across the source and skips whole rows: at 960x540 the height goes 540, 270, 135, **67** (level 3), at 1080p 1080, 540, 270, 135, **67** (level 4). A 3 px bright line kept 39 % of its energy at level 3, 14 % at 4, 4.5 % at 5; an 8 px band on rows 256-263 kept 0 % from level 4 on. The cone's mip for a thin light over a floor at r 0.3 is about 5, so it read nearly black. Building the pyramid with `oddSizes: 'box'` (area-weighted, the downsampler's nvpro_pyramid weights) keeps every level's energy. That is the new default (`hitColorPyramidOddSizes: 'box'`, D5800); `'exact'` is the switch back.

The two experiments T76 listed (a miss near geometry reads the pyramid at its end point; a smaller cone scale) were aimed at a dilution that turned out not to be the cause. Neither was built: with the pyramid fixed the cone keeps the line at scale 1, and the free-floating strip (the case experiment 1 targets) is kept too (section 3).

## 1. Finding the cause

`scripts/profile.js` (bench `lineSpread`, r 0.3, e15, raw, AA off, 256 spp; per-row column means of the PT and ours) and `data/profile-scale.txt`:

| cone scale (exact pyramid) | 0.125 | 0.25 | 0.5 | 0.75 | 1 (default) | 1, no compensation |
|---|---|---|---|---|---|---|
| display peak, % of the PT's | 113 | 68 | 16 | 5 | 2 | 1 |

That is much steeper than a 1/k dilution, and the theory (each ray reads the cone's average around its own hit; the wall behind the strip puts the neighbouring rays' hits next to it) says the energy should be kept. The debug views (`data/views/`) show where it goes: with the cone, the floor's rays hit the wall (confidence ~1 under the strip's reflection) yet read black (`cone-hitRadiance.png` vs `off-hitRadiance.png`). So the pyramid around the strip was black at the cone's mip.

`scripts/pyramid.html` (copy it under `examples/` to run; it drives core's `downsamplerFor` on a 960x540 rgba16float texture with a bright row band) and `data/pyramid-energy.txt`: energy per level (sum x 4^level / lit texels; a constant image gives the floor-size baseline, 0.993 / 0.978 / 0.948 at levels 3 / 4 / 5):

| band | policy | L2 | L3 | L4 | L5 | L7 |
|---|---|---|---|---|---|---|
| rows 161-163 | exact (before) | 1.000 | 0.391 | 0.143 | 0.045 | 0.042 |
| rows 256-263 | exact (before) | 1.000 | 1.000 | **0.000** | 0.000 | 0.000 |
| rows 161-163 | **box** | 1.000 | 0.993 | 0.978 | 0.948 | 0.885 |
| rows 256-263 | **box** | 1.000 | 0.992 | 0.978 | 0.948 | 0.885 |
| rows 161-163 | spd | 1.000 | 1.000 | 1.000 | 1.000 | 0.933 |

'spd' keeps interior rows but drops the last odd row or column (and moves texels by a fraction); 'box' is the one that matches a cone footprint: every source texel weighted by its overlap.

Side finding for reading these numbers: the bench's Neutral tone map is ~6.25 x^2 below 0.08 (Khronos PBR Neutral's toe), and a dim reflection lives there, so a display peak ratio is about the square of the radiance ratio (W106's "2 %" is ~14 % in radiance).

## 2. The fix

- Core: the pyramid pass encodes with `oddSizes: settings.hitColorPyramidOddSizes ?? 'box'` (`DEFAULT_HIT_COLOR_PYRAMID_ODD_SIZES`). New setting `hitColorPyramidOddSizes: 'box' | 'exact'`.
- The cone's warm-up now goes through the Downsampler's own `warmup(pyramid, { source, reduction: 'average', oddSizes })`, so the 'box' kernels compile with createComputePipelineAsync. The hand copy of its planning (`warmDownsampler`, W72) also missed the first batch's load access, so that batch compiled synchronously on the first cone frame anyway. The pyramid is now allocated when the cone variant starts building and kept while it builds.
- Check (`pnpm check -- --only sssr-core`): `__p.hitColorPyramid(oddSizes)` reads every level of the tracer's pyramid back and compares it with a CPU area-weighted reduction of the level below. Box: worst level 3.8e-4 of the level's max, energy 1.0000 at every level. Exact: 0.54 and +16 % (the fail-before).
- Bench key `s.hitColorPyramidOddSizes` (SETTINGS.md).

## 3. Thin-light peak vs the PT (bench line spread, e15, PT 512 spp)

`data/linespread-1.jsonl` (`python3 -I scripts/ls-table.py data/linespread-1.jsonl`). Cell = width ratio vs the PT (peak as % of the PT's peak); lost = peak < 10 %. The gate is x0.9-1.1. A second box pass (`box b`) gave the same numbers.

| config | raw r 0.15 | raw r 0.3 | denoised r 0.05 | denoised r 0.15 | denoised r 0.3 | + RT r 0.15 | + RT r 0.3 |
|---|---|---|---|---|---|---|---|
| off, AA off | x1.50 (50) | x1.21 (108) | x1.24 (69) | lost (9) | lost | lost (8) | lost |
| exact (before), AA off | x1.04 (19) | **lost (2)** | x1.19 (75) | x0.98 (16) | lost | x0.97 (16) | lost |
| **box, AA off** | x1.20 (73) | **x1.46 (67)** | x1.19 (75) | x1.15 (75) | x1.17 (52) | x1.15 (77) | x1.23 (52) |
| off (AA on) | lost (0) | lost | x1.25 (51) | lost (3) | lost | lost (3) | lost |
| exact (before) | x0.75 (21) | lost (0) | x1.19 (54) | x1.03 (16) | **lost (0)** | x1.00 (17) | lost |
| **box** | x0.95 (96) | x1.08 (67) | x1.19 (54) | x1.15 (71) | **x1.15 (52)** | x1.18 (78) | x1.24 (56) |

r 0.5 stays lost in every config (PT width 26 px; W70's upscaler / denoiser clamp).

- T76's case, raw with AA off at r 0.3: **2 % -> 67 % of the PT's peak** (off 108 %).
- The default output (upscaler + denoiser) now keeps r 0.3 for the first time (x1.15, 52 %), and r 0.15 at 71 % of the PT's peak instead of 16 %, but x1.15 wide (out of the +-10 % gate it sat in at x1.00 while 84 % too dim).
- Brief's experiment 2 on top of the fix (`data/profile-box.txt`, raw AA off r 0.3, display peak): scale 0.5 123 %, 0.25 166 % (overshoots the PT); no compensation 47 %. And on the gate (`data/linespread-tune.jsonl`, denoised): **scale 0.75 puts r 0.15 (x0.97, 88 %) and r 0.3 (x1.09, 73 %) both in the gate**; scale 1 x1.20 / x1.16 in that run, compensation 0.7 x1.30 / x0.96, scale 0.5 x0.81 / x0.89. Left as a candidate (Recommendation).

Free-floating strip (`lineSpreadThin`, default thickness; `data/linespread-thin.jsonl`, 256 spp):

| config | raw r 0.3 (AA off) | denoised r 0.15 | denoised r 0.3 | + RT r 0.15 | + RT r 0.3 |
|---|---|---|---|---|---|
| off | x1.25 (6720) | x2.40 (883) | x1.40 (9199) | x0.49 (37) | lost |
| exact (before) | x0.55 (42) | x2.14 (54) | lost (9) | lost (7) | lost |
| box | x1.31 (188) | x2.26 (165) | x1.16 (185) | x0.61 (19) | lost |

Without RT the thickness accepts the hits behind the strip (the slab, W70; off 70-90x the PT's peak), and the cone now spreads them to about the PT's level (1.7-1.9x). With RT r 0.3 is lost in every config, off included, so it is not the cone (the traced rays miss a 1.5 cm strip). Experiment 1 (misses near on-screen geometry read the pyramid) had this case as its target; it is no longer the cone's problem and was not built.

## 4. Flicker (`pnpm check -- --only flicker`, FLICKER_REPEAT 2)

Two runs, configs alternating inside each: run 1 exact, box, exact, box on the 7 T1 scenes (`data/flicker-ab1.json`); run 2 box, exact, box, exact with lineSpread e15 and grazing e15 added (`data/flicker-ab2.json`). `python3 -I scripts/flicker-table.py <file>`.

- **T1 scenes: no display flicker rise.** cubeFloor, edgesFloor, plateFloor: identical to 4 digits. carConcept w50: drift 0.3998 / 0.3997, orbit 0.3824 / 0.3825. Sponza hero: drift 0.2972 -> 0.2928, orbit 0.5366 -> 0.5382 (+0.3 %), d2 equal, T1 raw spatial speckle 0.3666 -> 0.3753 % (the cone smooths the 5x5 neighbours it counts against, W106). ssr contact and mirrorWall: within the spread of the same config (mirrorWall drift exact 0.3065 / 0.3036 / 0.3025 / 0.3065, box 0.3052 / 0.2981 / 0.3052 / 0.3066).
- grazing e15 (checker wall, r 0.15 floor): orbit 0.4768 -> 0.4627 (-3 %), d2 0.5033 -> 0.4995, steady drift (second repeat) 0.398 -> 0.383; the first repeat's drift (the page still converging) 2.18 -> 2.41.
- **lineSpread e15 (the line T76 is about): absolute flicker up, flicker per unit of signal down.** Orbit std 0.064 -> 0.108, d2 0.037 -> 0.065, steady drift 0.052 -> 0.101, rest 0.0069 -> 0.0097: the line was lost before and is there now. The reflection region's mean (`scripts/energy.js`, 32 frames) goes 0.0009 -> 0.0030 linear denoised (x3.3), 0.0020 -> 0.0055 raw (x2.75), so each metric rises less than the signal (x1.4-1.9 vs x3.3). The denoiser's loss there drops 52 -> 46 %.

## 5. Error vs the PT on the usual scenes (bench Measure, 8-bit MAD / luma, `data/measure-vs-pt.txt`)

Identical within 0.1 on toyCar hero, chess hero, Sponza hero and carConcept w50 (ours-denoised and ours-rt, whole frame and glossy px). carConcept's lip region with RT 26.0 -> 25.8. These scenes have no thin bright feature read at a deep mip.

## 6. carConcept paint outliers (D5101) and the sphere

W72's `speckle.js` (raw radiance, 32 frames; `data/speckle-*.jsonl`; the first row of each run is a warm-up and is left out):

| region | config | mean | relStd | fireflies | p999 |
|---|---|---|---|---|---|
| carConcept paint, alpha 0.105-0.18 (211k px, RT off) | exact | 0.288 | 1.39 | 6.0 % | 22.6 |
| | box | 0.288 / 0.289 | 1.39 | 6.0 % | 22.6 / 22.5 |
| | off | 0.302 | 1.40 | 7.4 % | 16.6 |
| mirrorWall r 0.35 sphere (4834 px) | exact | 0.140 | 0.44 | 0.88 % | 3.2 |
| | box | 0.142 / 0.142 | 0.43 | 0.89 / 0.94 % | 3.4 / 3.3 |
| | off | 0.139 | 0.80 | 2.1 % | 23.2 |

The paint's raw outliers are unchanged by the pyramid: as W106 found, its rays read the floor's re-shaded specular, whose spread is `hitLobeFilter`'s share (alpha x sqrt(0.5) under compensation). D5101's open item stays open with that as the candidate.

## 7. Cost (loop stopped, 10 rounds x 20 frames, configs alternating; `data/timing-*.jsonl`)

| page | hit colour pyramid exact -> box | intersect | core total |
|---|---|---|---|
| ssr mirrorWall 1920x1080 + RT | 0.183 -> 0.191 ms | 0.765 -> 0.766 | 1.363 -> 1.371 |
| showcase carConcept 1920x1080 + RT | 0.252 -> 0.275 ms | 0.591 -> 0.623 | 4.41 -> 4.53 (RT trace noise) |
| ssr mirrorWall 2560x1440 + RT | 0.359 -> 0.358 ms | 2.086 -> 2.087 | 3.450 -> 3.447 |

+0.01-0.02 ms at 1080p: only the batches that read an odd level take the box kernel (three taps on that axis).

## Recommendation

**Default `hitColorPyramidOddSizes: 'box'`.** It is a correctness fix of the pyramid the default cone already reads: no display flicker rise on the T1 scenes, error vs the PT unchanged on the usual scenes, +0.01-0.02 ms. The thin light comes back in every pipeline (raw AA off r 0.3 2 -> 67 %; the default output keeps r 0.3 for the first time). Where the line comes back, its own flicker comes with it (x1.4-1.9 in absolute terms for x3.3 the signal); that is the one trade, and `'exact'` is the switch back.

Left open:
- Cone scale 0.75 on the box pyramid puts both r 0.15 and r 0.3 in the line-spread gate (denoised), but raises flicker (`data/flicker-scale.json`, s1, s0.75, s1, s0.75): grazing e15 orbit 0.4627 -> 0.5101 (+10 %), d2 +3.6 %, steady drift 0.383 -> 0.431 (+13 %); edgesFloor orbit +1.6 %, pct8 0.42 -> 0.48; lineSpread orbit +5 %, rest +11 %; Sponza, carConcept, cubeFloor, plateFloor flat. So the default stays 1 (the rule: no default may raise flicker); `hitColorConeScale: 0.75` is the sharper-lines option. A trade for the maintainer if line width matters more than grazing shimmer.
- D5101's carConcept paint outliers: `hitLobeFilter`'s own share (k = 1 for the re-shade's specular), not the pyramid.
- + RT r 0.3 on the free-floating strip is lost in every config (the traced rays, not the cone).
