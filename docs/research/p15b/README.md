# P1.5b: what shades the point a reflection ray hits (probes, rtShade, combined)

pmndrs/pathtracer#59 item P1.5b, after W81's finding that the probe-free hit shading reads 0.00-0.92x of the path tracer while
`rtShade` direct reads 0.997-1.000 but has no bounce light. The maintainer approved (2026-12-14): build the COMBINATION
(`rtShade` direct + a probe term that excludes emitters and sky), opt-in, probes stay the default until a bounce-only probe exists.

## What was built

- `raytracerHitShading: 'probes' | 'rtShade' | 'combined'` (three `ScreenSpaceReflectionsPass` trace option and `setRaytracerHitShading`;
  `true` = `'rtShade'`, `false` / absent = `'probes'`, unchanged default; `{ mode, samples }`). `trace.bounceProbes` names the probe set
  the combination reads (default `trace.probes`, else the scene's own).
- Core `probeHitShading(device, source, { raytracer: { samples } })`: `shadeTracedHit` = `traceHitShade` (emission + one light sample
  with its shadow ray: emissive triangles, the sun, the environment) + `albedo x probe irradiance(P, N)` + hemisphere lights + the specular
  lobe on the probe set at the hit's roughness.
- `ReflectionProbes.bake(..., { excludeEmitters: true })`: the capture sees the scene with every material's `emissiveIntensity` at 0 and
  a black background and no environment. **This is the bounce-only set.**

## What the probe term can and cannot exclude

The baked probe data cannot be split into "emitters" and "sky" afterwards: they are radiance in the same texels. So the exclusion is made at
CAPTURE time, with a second set (B) baked while the first (A, the normal bake) is installed as `scene.environmentNode`:

- B's pixels on lamps are black and its background is black, so a lamp's or the sky's own light is not in B (the shading adds it
  through rtShade's shadowed light sample instead).
- B's SURFACES are lit by A (three's lighting: directional lights, point lights, and A's probe light through the environment node), so
  lamp -> wall -> hit and sky -> wall -> hit bounces ARE in B. That is the point of the term.
- Not excluded or wrong: (1) light that reaches B's surfaces from the lamp through three's own lights is as three's lights are (a point light
  stands in for an area lamp; there is no area light in three), so a lamp's bounce is only as right as that stand-in; (2) the sky as image-based
  lighting on B's surfaces stays in (a bounce, correct); (3) unlit (`MeshBasicMaterial`) emitters are not masked; `emissiveNode` is not scaled
  by `emissiveIntensity`; (4) the lookup is a roughness-1 prefiltered lobe along N, which at a flat plane's horizon also reads the bright floor
  around the hit: +7.7 % on the lamp floor where the true bounce is 0 (a plane does not light itself); (5) one probe per room: a hit that is
  inside the probe's own geometry (the Cornell box) reads the probe from the wrong place (the box reads 1.8x on the combination, probes alone 1.4x).
- The naive variant (`combined-naive`: the same combination over the scene's own probes A) counts every lamp and the sky twice: 1.3-1.7x.

## Measurement (examples/hit-shading, `pnpm check -- --only hit-shading`)

`HS_SCENES=cornell|lamp-floor|sun-floor|sun-floor-flat`; 96 x 96, camera straight at the scene (first hit only: this is the hit
shading, not a reflection), 256 jittered frames of the kernel against 512 spp of `@pmndrs/pathtracer` at maxDepth 1 / 2 / 8, one
device (the renderer's), 128 px probe faces, probes 2 bounces (A) and 1 bounce (B). Each cell is the mean luminance of the arm over
the mean luminance of the path tracer on the same pixels (pixels within 2 of a lamp are left out). Correctness only, no timing; load average 3-13 on a shared Mac
(ratios, not timings). Logs: the `*.log` files here.

Ratio to the path tracer, per material, as `maxDepth 1 / 2 / 8`:

| scene / material | probes | rtShade | combined | combined-naive |
|---|---|---|---|---|
| Cornell, all surfaces | 0.70 / 0.53 / 0.45 | 1.02 / 0.76 / 0.65 | 1.35 / 1.01 / 0.86 | 1.72 / 1.29 / 1.10 |
| Cornell white | 0.72 / 0.54 / 0.46 | 1.02 / 0.77 / 0.66 | 1.29 / 0.98 / 0.84 | 1.73 / 1.32 / 1.12 |
| Cornell red wall | 0.33 / 0.25 / 0.22 | 1.00 / 0.78 / 0.67 | 1.17 / 0.90 / 0.77 | 1.33 / 1.03 / 0.88 |
| Cornell box (in the probe) | 2.77 / 1.41 / 1.20 | 1.04 / 0.53 / 0.45 | 3.62 / 1.84 / 1.57 | 3.81 / 1.94 / 1.65 |
| lamp floor (two lamps, open: no bounce) | 1.38 (all depths) | 1.017 | 1.094 | 2.40 |
| sun floor, flat sky: all | 1.06 / 1.00 / 0.99 | 1.02 / 0.96 / 0.95 | 1.05 / 1.00 / 0.98 | 1.67 / 1.58 / 1.55 |
| sun floor, flat sky: floor | 1.07 / 1.04 / 1.03 | 1.02 / 0.99 / 0.98 | 1.04 / 1.02 / 1.01 | 1.65 / 1.62 / 1.60 |
| sun floor, flat sky: gold sphere | 0.61 / 0.43 / 0.42 | 1.00 / 0.72 / 0.69 | 1.03 / 0.74 / 0.71 | 1.60 / 1.14 / 1.11 |
| sun floor, flat sky: red plastic | 1.18 / 0.89 / 0.87 | 1.05 / 0.79 / 0.78 | 1.27 / 0.96 / 0.94 | 1.90 / 1.44 / 1.41 |
| sun floor, flat sky: pillar | 1.49 / 1.13 / 1.06 | 0.95 / 0.72 / 0.68 | 1.35 / 1.02 / 0.96 | 2.08 / 1.57 / 1.48 |
| sun floor, sky map: all | 1.04 / 0.99 / 0.97 | 0.82 / 0.78 / 0.77 (*) | 0.86 / 0.81 / 0.80 (*) | 1.45 / 1.37 / 1.35 |

(*) READ BEFORE W135: `@pmndrs/raytracer` 0.1.0's `rtShade` sampled an environment MAP as its mean radiance, so on a varying sky the sky term read 0.66x the path tracer's.
With `@pmndrs/raytracer` 0.2.0 and `scene.envMap` (W135, DIVERGES D5211) the same row reads, as `maxDepth 1 / 2 / 8`: probes 1.04 / 0.99 / 0.97 (unchanged), rtShade 1.02 / 0.97 / 0.95,
combined 1.06 / 1.00 / 0.99, combined-naive 1.64 / 1.56 / 1.53: the flat-sky numbers. Per material (floor, gold, red plastic, pillar) rtShade reads 1.02 / 0.99 / 1.04 / 1.00 at maxDepth 1 (the sun-only and sky-only splits were not rerun)
(logs: `w135-before-0.1.0-behaviour.txt`, `w135-after-envmap.txt`, same machine, load 3-5).

Reading it:
- `rtShade` equals the path tracer at maxDepth 1 (1.00-1.05 on every material that is not in a bounce scene) and falls to 0.65-0.8 against the
  full solution where there is bounce light (Cornell 0.65, the plastic and the pillar next to the floor 0.68-0.78).
- The combination lifts that to the maxDepth-2 number on walls (Cornell all surfaces 1.01) and on the sun floor (0.998), 0.86 / 0.98 against the full solution
  (the walk is not carried past A's second bounce and B's one). It is ~+30 % high at maxDepth 1 on Cornell because depth 1 has no bounce at all.
- The probes alone are 0.45-0.7x on Cornell (three's capture misses the lamp's light that rtShade gets exactly: a point light stands in for an area lamp, no shadow) and 1.38x on the lamp floor.
  On the sun floor they read well (0.99-1.04) but cannot make the gold right (0.42-0.61).
- The probe term has no per-hit occlusion, so a hit INSIDE a probe's geometry (the Cornell box) is wrong in either probe shading (1.4-3.6x).
- The naive combination reads +30-70 % (2.4x on the lamp floor, where the emitter dominates): what the bounce-only set fixes.

## Recommendation

Ship `'combined'` as opt-in beside `'rtShade'`; keep `'probes'` the default. `'combined'` is the right model (direct exact, bounce from a
bounce-only set, nothing counted twice) and within ~2 % of the path tracer's depth-2 solution on walls and a sun-lit floor. What stops it from
being the default: (a) it needs a second bake and a second probe set (memory and capture cost = the first), (b) the box-in-probe error and the lookup's
horizon leak (+7.7 % on an open lamp floor) are those of any single-probe diffuse, (c) rtShade's env-map limit above, (d) it is stochastic (needs the denoiser: one
light sample per hit) where the probes are not. The A/B that would decide the default is the quiet-pass timing + flicker row (`docs/research/p15b` has
the correctness side; timing was not taken: the Mac was loaded).
