# W132: T31, the clear coat's own reflection

three's `PhysicalLightingModel` gives a clear-coated material two environment terms: the base layer's (which the
composite has swapped since W6 / W27, with the coat's attenuation of it since W41, D3512) and the coat's own,
`clearcoat x AO x envIntensity x EnvironmentBRDF(0.04, 1, Ncc.V, coat roughness) x env(R_cc, coat roughness)`,
which stayed in `lit`. That is W58's thin line on carConcept's skirt (D3741) and the probe image in the red paint.

## What was built

- **G-buffer** (`packages/three/src/frame/{nodes,FrameGBuffer}.ts`): `clearcoat` rgba16float = factor, roughness,
  three's `clearcoatNormalView` in world space, octahedral (`octEncode` / `octDecode`); `shadingRoughness` rg16float
  with g = `ambientOcclusion x materialEnvIntensity` on coated physical materials (three scales the coat's term by
  the raw AO, not Lagarde's). 50 -> 56 B / sample (`reflectionsRequiredLimits` asks for 64 already).
- **Composite** (`packages/three/src/sssr/composite.ts`): three's coat weight recomputed with three's `DFGLUT`, its
  radiance looked up as the base term's (probes along the roughness^4-bent coat reflection), swapped per
  `clearcoatReflection` (uniform; `HybridReflections.clearcoatReflection`, bench `h.clearcoat`):
  0 `three` (default; nested selects, so the coat target isn't read), 1 `delta`, 2 `base`. Every `final` branch
  (raw, denoised with W128's stored probe term, half-res) builds its own nodes, so the lookup runs only in the branch
  taken and only on coated px.
- **Views** (bench / showcase `view=`): `offCoat` (both of three's environment terms out), `coat` (three's coat term),
  `coatDelta` (what the swap adds). Region `paint` (carConcept w50: the red door).

## Measurements

Bench Measure, 960x540, 32 spp + OIDN, 8 frames after 48 of warm-up, MAD over RGB (luma in `data/`). The first
config of a page reads differently (pose / warm-up), so every run starts with a `warm` config that is discarded.

**The subtraction is exact:** `view=offCoat` takes carConcept's lip from 12.0 (`view=off`) to 1.9 luma, which is what
W58 measured with every clear coat at 0 (2 / 1).

carConcept w50 (`data/pt-carConcept-modes.jsonl`):

| region (PT luma) | three raw / dn / RT | delta | base |
|---|---|---|---|
| paint (159.7) | 19.5 / 19.9 / 21.0 | 19.1 / 20.2 / 22.2 | **16.3 / 18.3 / 19.2** |
| lip (89.3) | 40.3 / 46.7 / 33.3 | 39.9 / 47.1 / 34.4 | **39.2 / 44.9 / 29.9** |
| car (floor reflection, 106.4) | 31.7 / 34.4 / 14.8 | 31.7 / 34.4 / 14.8 | 31.7 / 34.4 / 14.8 |
| frame (149.8) | 13.7 / 14.4 / 8.9 | 13.6 / 14.4 / 8.9 | 13.5 / 14.4 / 8.8 |

toyCar `close` (the hero pose shows the toy too small: the coat term is 0.3 luma of the frame there):

| region (PT luma) | three | delta | base |
|---|---|---|---|
| glossy (157.6) | 11.1 / 11.7 / 10.9 | 10.9 / 11.6 / 10.7 | **10.8 / 11.5 / 10.6** |
| frame (128.4) | 8.0 / 8.3 / 8.0 | 8.0 / 8.2 / 7.9 | 8.0 / 8.2 / 7.9 |

The skirt's bright teeth in `final` are W58's quad copy (D3740): they stay in every mode. The coat's own line is small next to them; `base` takes the lip's luma from 82.9 to 87.4 (PT 89.3) with RT.

**Why a blurrier coat scores better:** the coat's sharp probe lookup (roughness ~0.05) shows the probe's r < 0.2
artefacts (rings, D101) and the car's own capture at the wrong parallax (the `coat` view: a red band on the door).
`base` replaces it with the base layer's reflection at 0.25-0.35, which carries the SSR / RT hits and their occlusion.

### Flicker (`pnpm check -- --only flicker`, FLICKER_REPEAT 2; `data/flicker-w132-coat.{json,md}`)

Reflection region, the repeat's rest drift / orbit std (the first repeat is the page's warm-up):

| scene | three | base | delta |
|---|---|---|---|
| carConcept w50 denoised | 0.2615 / 0.3712 | 0.2685 (+2.7 %) / 0.3697 | 0.2823 (+8 %) / 0.3863 (+4 %) |
| carConcept w50 RT | 0.2758 / 0.3397 | 0.3061 (+11 %) / 0.3393 | 0.3188 / 0.3546 |
| toyCar close denoised | 0.1784 / 0.2700 | 0.1837 (+3 %) / 0.2663 | 0.1933 / 0.2788 |
| toyCar close RT | 0.1974 / 0.3041 | 0.2038 (+3 %) / 0.3031 | 0.2105 / 0.3126 |

`base` raises rest drift everywhere (the coat now carries the base layer's noisy signal instead of a still probe);
orbit std is flat. `delta` is worse on both. **Verdict: default stays `three`; `base` is a trade, a setting (off).**

### Cost (showcase carConcept 1920x1080, `?gpuTime`, loop stopped; `data/stages-carConcept-1080p.txt`)

The machine was loaded (load average 31-50, other worktrees' GPU work): stage medians scattered by up to 2x between
rounds. Min over six rounds: composite `three` 1.13 ms, `base` 1.21 ms, coat target off (`?coat=0`) 1.03 ms; the paired
`base - three` within a page has a median of +0.07 ms. So: `base` about +0.05-0.1 ms (one probe lookup per coated
px), `three` and the 6 extra bytes per sample below what this machine could resolve (~0.1 ms). After the timing
the default branch was nested so that it doesn't read the coat target at all.

## Step 2: a ray for the coat (tried, dropped; commit ffbe583, D6161)

Core `createClearcoatFrame` built the frame with the coat's normal and roughness (coats up to 0.2; roughness 1
elsewhere, so classify gives those px no ray), three's pass ran a second core tracer on it plus a second RT pass over
its misses, hits coloured as the frame shows them (`hitShading: 'off'`: the re-shade would read the coat frame's
roughness at the hit px). Composite modes `trace` (misses: base) and `traceProbe` (misses: three's).

| | carConcept paint | carConcept frame RT | toyCar glossy |
|---|---|---|---|
| three | 19.5 / 19.9 / 21.0 | 8.9 | 11.1 / 11.7 / 10.9 |
| trace | 17.4 / 19.3 / 24.1 | 9.2 | 10.7 / 11.4 / 10.7 |
| traceProbe | 20.3 / 20.9 / 22.8 | 9.2 | 10.9 / 11.5 / 10.7 |
| base (step 1) | 16.3 / 18.3 / 19.2 | 8.8 | 10.8 / 11.5 / 10.6 |

It lost to `base` everywhere and to `three` with RT on carConcept, for a second full tracer: removed. The paint's main
gap to the PT (PT 159.7 luma, ours 146-150, the PT's paint pinker) is not the coat's term (the `coat` view is 6.7
luma of the frame).

## Scripts

`scripts/drive.mjs` (W58's driver), `measure.js` (W126's Measure + crops), `query.js` (poses / camera),
`stages.js` (W128's stage timing, alternating `clearcoatReflection` on one page).
