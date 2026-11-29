# W117: lobe occlusion on by default (T14), hits x material AO / env intensity (T17)

Two items from decision 22's first wave.

## T14: lobe occlusion at traced hits, on by default with RT

The maintainer accepted W107's lobe occlusion as a default (decision 22): 2 rays at length 0.3. "1" and "2" on the
bench were the same setting (1 runs as 2).

**What changed.** Core `DEFAULT_HIT_LOBE_OCCLUSION_RAYS = 2` (new export) is the default of
`TracedReflectionsSettings.hitLobeOcclusionRays` (was 0). The length stays 0.3. 0 still turns it off, to the pixel
(the ssr-rt check). three passes `traceSettings` through, so it follows. The bench's `t.hitLobeOcclusionRays` default is
2. The showcase keeps `?lobeOcc=` / `?lobeOccLen=`, and the ssr page gains them.

**Re-measured on main** (data in `data/`, scripts in `scripts/`, W107's copies):

| carConcept w50 1280 vs PT (16 spp) | PT | 0 rays | default (2) | W107 off -> 2 |
|---|---|---|---|---|
| band (floor under the car) | 3.4 | 22.3 / 19.1 | **7.3 / 9.6** | 22.3 -> 7.3 |
| floorWheel | 30.1 | 47.3 / 28.0 | 41.1 / 23.5 | 47.5 -> 42.1 |
| hub | 27.1 | 41.6 / 25.5 | 39.2 / 23.8 | 41.5 -> 39.6 |
| wheel | 39.7 | 46.4 / 28.4 | 42.1 / 25.4 | 46.2 -> 42.7 |
| frame (luma / MAD) | 126.2 | 125.2 / 13.3 | 123.6 / **12.4** | 13.2 -> 12.5 |

**Cost**, `rt trace` at 1920x1080, AA off, loop stopped, 6 interleaved rounds of 20 frames: 4.87 -> 5.54 ms (median).
The paired round differences run +0.49 to +0.96, median +0.62 (W107 on a quiet GPU: +0.54). The machine's load average
was 75-90 during the run (other agents), so the absolute times sit above W107's 4.25.

**Flicker**, `pnpm check -- --only flicker` on W107's 8 scenes (RT on everywhere), repeat 2, both orders; both runs
PASS. `scripts/flicker-compare.py off default` (`data/flicker-t14-compare.md`). Rises above noise:

| metric | off -> default | W107 (off -> 2) |
|---|---|---|
| carConcept w50 wheel, orbit std (spread 2.4 %) | **+5.1 %** | +5.2 % |
| carConcept hero reflection, 2x2 ratio | +17.9 % | +15.3 % |
| carConcept w50 car, 2x2 ratio | +6.0 % | +4.5 % |
| plateFloor reflection, 2x2 ratio | +6.5 % | +6.5 % |
| ssr:contact reflection, drift (spread 5.2 %) | +7.0 % | within noise |

Falls: carConcept w50 rest drift -14 to -32 % (car, reflection, wheel), w50 reflection 2x2 -13 %.

The contact drift is new against W107's reading. All four default readings sit above the four off readings, but the
largest is the page's first run (0.41; the others 0.38-0.39 vs 0.36-0.38), and within one order the mean rise is
+2.9 %. Reported, not acted on: under the maintainer's call the default stays.

**Gotcha.** The first bench load on a fresh worktree hit vite's dependency re-optimisation ("optimized dependencies
changed. reloading"), which left two three instances on the page and WGSL errors on carConcept's materials; that run's
numbers were wrong (band 30.7). Every run after it was clean. Editing served sources (packages/, examples/) during a
`--only flicker` run also crashed it (a reload mid-run).

## T17: hits x the material's specular occlusion and env intensity (option, off)

D2800: three scales its environment term by Lagarde's specular occlusion (the AO map x aoMapIntensity, or `aoNode`)
and the env intensity, which the G-buffer's `specular.a` holds. The composite scaled only the probe / environment part
by it, so a dark-AO crease or a material whose own envMap has envMapIntensity 0 still showed SSR and traced hits at
full Fresnel.

**Built:** `HybridReflections.hitMaterialScale` (a uniform, default 0), the composite's `hitMaterialScale` option. At 1
the hit part of the signal (before the denoiser; the half-res residual carries it too) is multiplied by
min(1, specular.a / environmentIntensity). It needs the G-buffer's `specular` target and an environment (probes or
`environment`); otherwise it does nothing. It only dims. Keys: bench `h.hitMaterialScale` (live), showcase `?hitMat=1`.
D5860.

**Against the PT** (16 spp, `data/measure-t17-*.txt`), off -> on:

| region | PT | ours-rt | ours (SSR only) |
|---|---|---|---|
| carConcept w50 hub | 27.1 | 39.3 / 23.8 -> **36.1 / 23.2** | 52.9 / 35.0 -> 48.6 / 32.1 |
| carConcept w50 wheelFace | 35.9 | 37.7 / 16.7 -> 35.7 / 16.8 | 56.6 / 33.5 -> 53.7 / 31.7 |
| carConcept w50 frame | 126.2 | 123.6 / 12.5 -> 123.5 / 12.5 | 135.3 / 22.5 -> 135.1 / 22.4 |
| chess hero glossy | 151.1 | 156.1 / 9.8 -> 156.0 / 9.8 | 156.5 / 10.1 -> 156.5 / 10.1 |

The other carConcept regions move 0.4 or less. Chess's AO maps are near 1 where its reflections are, so it barely
moves (the GPU check sees 0.17 % of its px darker). Where it shows, the car's hub, it moves toward the PT.

**Flicker** with it on, `pnpm check -- --only flicker` on carConcept w50 and hero and chess (RT on, and w50 / chess
SSR only), repeat 2, both orders; both runs PASS (`scripts/flick-t17.sh`, `data/flicker-t17-compare.md`). The display
metrics stay flat: orbit std within ±0.8 %, 2x2 ratio within -3.0..+2.6 %, drift within its spread. One metric rises:
the **raw speckle** share of the car's floor reflection, w50 RT 0.052 -> 0.067 % (+27 %), hero RT +18 %, w50 SSR
only +13 % (spread 0). It is read on the raw signal before the denoiser, where dimmed hits now sit beside undimmed
probe pixels; the denoised and displayed frame does not show it.

**Verdict:** an option, off, for the end-of-backlog audit. It helps where an AO map darkens a reflective cavity (the
hub), is neutral elsewhere on these scenes, and costs a multiply.
