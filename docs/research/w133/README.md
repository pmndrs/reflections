# W133: the quiet-machine timing pass (T47 and the queued re-times)

Apple M5 Pro, Chrome headless over CDP, port 5457, 2026-11-30. W133 was the only agent. Another project's CPU jobs
(node, ~14 of 18 cores, GPU idle) ran until ~02:05: load average 15-22 during T47's first two runs, 2-10 after,
logged per page load in every `data/*.json` (`loads`). Render loop stopped everywhere (rule 3).

## Method, and what was wrong with the old one

- **Per-stage GPU timestamps** (W128's `__p.stageTimes`): G-buffer (three's passes, the lit materials' probe lookups,
  the back-face draw), core's passes (intersect, rt trace, ...), the signal pass, the denoiser, the composite +
  display, the upscaler. Medians of 30-40 frames; within one configuration they repeat to ~0.005 ms.
- **Settle 3 s after any rebuild.** After a material / pipeline rebuild (a setting that recompiles, a probe set swap,
  a page load) every pass reads up to 2x slower for a few seconds, then drops back (pipelines still building in the
  GPU process). With 4 frames after a switch, as W63's `probe-lookup-ab` does, the probe-free frame swung 0.7-2.9 ms
  between rounds (`data/t47-lookup-ab-run1.*`); with a 3 s wait and 60 frames, 10 switches in a row read the same
  0.615-0.617 ms. All W133 jobs (`scripts/ab-stages.js`, `stages.js`, `t47.js`, `d4400.js`) wait. Much of the
  "shared GPU noise" in earlier W rows is likely this.
- **In-page A/B** (`ab-stages.js`) for live settings, ABBA over 4 rounds, the paired per-round difference;
  **page loads alternated** (`campaign.mjs`, odd rounds reversed) for compile-time switches (URL params).
- **A slow GPU state.** Now and then a whole page load runs every pass at ~2.2-2.5x (seen on 2 of 4 and 1 of 3
  showcase carConcept loads, nowhere else). Those loads are dropped (the depth downsample, 0.18 ms everywhere, flags
  them); not chased.
- **The bench page** (`bench-timing.js`, both sides `ours-rt`) swung 2x between rounds even here (carConcept rt trace
  4.4-10 ms): `data/rt-bench.*` is discarded, its rows were re-run on examples/ssr and the showcase.

## Results (1920x1080)

| item | before (where quoted) | W133 quiet | how |
|---|---|---|---|
| T47: unrolled vs grid probe walk | crossover 4-8 (W63, shared) | unrolled 0.17-0.28 ms cheaper at 5-6 volumes, tie at 7, grid ahead from 8 (+0.21-0.32): `PROBE_UNROLL_MAX_VOLUMES` 4 -> 6 | `t47.js`, rooms / offscreen / Sponza, 3 ABBA rounds, spread <= 0.02 |
| probe count guidance (SPEC) | 32 volumes ~0.8 ms (rooms) | grid: 0.93 / 0.96 / 1.16 ms at 8 / 16 / 32 (rooms), 1.06 / 1.18 / 1.39 (Sponza); unrolled 32: 15.8-16.6 | every lookup of the frame over the probe-free frame |
| D4400 (offscreen) re-bake | 1 probe 3.0-5.5, lid + mirror 16-21.5, 3x3 + room 64.6 ms | 1: 2.9, 3 at 256: 7.1, 3 shipped (256/512/512): 15.1, 10 (grid9 + room): 22.0 ms | `d4400.js`, 4 rounds, median of 7 |
| D4400 render passes | 0.72-1.06 / 1.2-1.25 / 2.2 | over 1 probe: +0.23 (3 at 256), +0.30 (shipped), +1.04 (10) | same |
| W109 T41 (one walk, two lookups) | below noise (0.03-0.15 est.) | G-buffer 1.651 -> 1.508, **-0.143 ms** (Sponza oneSize128) | page loads x5, `?lookupExp=nopair` |
| W110/W113 alpha test, Sponza | +0.45 ms | +0.58 (lobe occlusion off), **+0.97** at today's defaults (the lobe rays run the filter) | ssr Sponza low, page loads `?rtAlpha=0` |
| W117 lobe occlusion (2 rays) | +0.54-0.62 (carConcept) | +0.52 (carConcept at W50's camera), +1.17 (Sponza low; +0.78 without the alpha test) | showcase / ssr, rt trace |
| W121 back-face draw | +0.41 / +0.67 / +0.80 (mirrorWall / car / Sponza) | +0.31 / +0.51 / +0.86, facingMirrors +0.36 | ssr, in page |
| W121 back-face march (intersect) | +0.18-0.36, facingMirrors +1.06 | +0.22 / +0.17 / +0.11, facingMirrors +0.51 | same |
| W122 missEnv 0.447 (RT) | within noise | signal + composite +0.035 (mirrorWall), +0.07 (Sponza) | page loads |
| W130 traceBackgroundMisses | rt trace +0.09-0.17 (mirrorWall) | +0.071 [0.065-0.084] mirrorWall, +0.00 Sponza | in page |
| W131 reflMotion velocity | +1.9-2.7 ms at 1080p | **+0.072** (composite stage), +0.012 at 960x540 | in page; see below |
| W132 G-buffer 50 -> 56 B (coat target) | below noise | G-buffer +0.015 (mirrorWall) / +0.03 (carConcept) over `?coat=0` | page loads |
| W132 composite, mode 'three' (default) | below noise (~0.1) | **+0.27-0.29 ms** for nothing (Sponza composite 2.19 ms): fixed, now +0.02-0.03 | see below |
| W132 'base' / 'delta' | ~+0.05-0.1 | +0.07 over 'three' (after the fix) | ssr carConcept, in page |

## The per-stage table (W128's, again)

ms, median over page loads (3-4; range within ~0.02 unless noted), after W133's coat fix. W128's numbers (shared GPU,
before W132 added the coat swap) in brackets.

| stage | ssr mirrorWall | ssr rooms | ssr moving RT | showcase carConcept | showcase Sponza |
|---|---|---|---|---|---|
| G-buffer + shadow maps | 0.34 [0.49] | 0.62 [0.72] | 0.34 [0.37] | 1.01 [1.08] | 1.55 [1.93] |
| SSSR passes (depth, classify, pyramid, intersect, ...) | 1.25 [1.84] | 0.76 [0.86] | 1.31 [1.46] | 1.06 [1.11] | 0.80 [1.00] |
| RT trace | | | 0.70 [0.80] | | |
| signal pass | 0.18 [0.24] | 0.29 [0.33] | 0.21 [0.24] | 0.18 [0.25] | 0.47 [0.52] |
| FFX denoiser (4 passes) | 1.12 [1.6] | 1.11 [1.3] | 1.18 [1.3] | 1.77 [2.1] | 1.31 [1.6] |
| composite + display | 0.54 [0.67] | 0.70 [0.82] | 0.56 [0.65] | 0.66 [0.82] | 0.97 [1.13] |
| (composite before the coat fix) | (0.79) | (1.02) | (0.83) | (1.02) | (2.19) |
| upscaler (6 passes) | 0.97 [1.4] | 1.00 [1.2] | 0.97 [1.1] | 0.99 [1.2] | 1.04 [1.3] |

The hit colour pyramid is 0.19 ms on every scene (W72 / W76: 0.24-0.27 on a shared GPU).

## Two things that were badly off

**W131's reflection-motion cost.** `DisplayAA.timeMotionInputs` rendered the velocity pass n times in a row and summed
three's per-pass timestamps. Per render, velocity read 0.143 / 0.53 / 2.10 ms at n = 1 / 10 / 100 at 1080p (`off`
0.069 / 0.12 / 0.07): passes queued back to back overlap on the GPU, so their spans overlap and the sum grows faster
than n. Resolved after each render (the helper does that now): velocity 0.107 vs off 0.032 ms (+0.075) at 1080p,
0.032 vs 0.014 at 960x540, linear in pixels; the composite stage agrees (+0.072). `data/rm-time.txt`.

**The clear-coat swap ran on every pixel.** W132 nested its branch in `select`s ("with the mode at 0 not even the coat
target is read"). The composite's WGSL showed the coat target reads, both octahedral decodes and both coat probe
lookups (`probesLookup2`) at the top of `main`, unconditional: three hoisted them out of the selects. Removing the swap
in place took mirrorWall's composite 0.79 -> 0.51 ms. It is now an `If` in an `Fn` (`coatDeltaFor`): composite 0.54
(mirrorWall), 0.66 (carConcept), 0.97 (Sponza, from 2.19). Pixels: carConcept, modes 0 / 1 / 2, views final and
noSSR, the select build and the branch build in separate page loads: 0 px differ everywhere (each build against
itself: 0 px; mode 2 vs 0: 9824 px, so the swap is live). `scripts/coat-shots.js`, `coat-branch.js`.

Seen while there: the ssr page's display shader holds every debug view behind one `select`, and the coverage lookup
some views read is hoisted the same way (one more probe walk per px on the ssr page's `final`; the package's
`composite()` alone does not compile it). Backlog.

## Reproduce

```bash
REFLECTIONS_PORT=5457 pnpm examples &
cd docs/research/w133
node scripts/campaign.mjs data/plan-stages.json data/stages.json          # per-stage table (also -after, coat-after)
node scripts/drive.mjs "http://127.0.0.1:5457/ssr/?manual&aa=off&denoise=0&w=1920&h=1080&probeLayout=shipped&texLimit=adapter&scene=rooms&gpuTime&timing" /tmp/w133 scripts/t47.js "const COUNTS=[4,5,6,7,8], POSE='default';"
node scripts/drive.mjs "http://127.0.0.1:5457/ssr/?manual&scene=offscreen&w=1920&h=1080&gpuTime" /tmp/w133 scripts/d4400.js "const ROUNDS=4;"
node scripts/campaign.mjs data/plan-<pair|backface|missenv|rt-ssr|lobe-car|reflmotion|preset|sssr-settings>.json data/<name>.json
```
