# W126: T6, raw-signal fireflies with the denoiser off

Branch `worktree-agent-a0d59b39e814a9889`, from main `e5f545a`. Port 5450. Loop stopped for every number.

## Tools (`scripts/`)

All run in headless Chrome through `drive.mjs` (W50's driver): `node scripts/drive.mjs '<url>' <outDir> scripts/<x>.js "<prelude>"`.

- `firefly.js`: per configuration, over a mask (alpha range of the tracer's `extractedRoughness`, optionally a screen rectangle), N frames of the tracer's radiance (frame index advancing). Reports W106's temporal metrics (mean, relStd, **fireflies** = samples above the px mean + 2 x the region mean, **p999** = 99.9th percentile of (L - m_p) / mean), **dark** = samples below half their px mean (on px above a quarter of the region mean), T1's spatial speckle, the split of fireflies and dark samples by what the tracer stored (hit c >= 0.999 / blend / miss c <= 0.001), and the same on the denoised output (`denoised: true`). Warms up 60 frames first: the cone's pipelines build async, and a first config measured during that reads as pre-W76 (sphere relStd 0.83 instead of 0.46).
- `outliers.js`: frame index pinned per frame (the same rays in every config), the top 0.1 % of samples of the first config, their mean under each config (so a term can be switched off on the same rays), class, hit distance and a heat map.
- `missprobe.js`: for a rectangle, the ray length of every miss and how many frames each px missed in.
- `measure.js`: the bench's Measure vs the path tracer per config (W121's).

T1's spatial speckle (`metrics.speckle`) reads near 0 on these signals: a speck is the 2x2 quad copy of one ray, so three of its 24 neighbours share its value and the 3 sigma test misses it. The temporal metrics are what moves.

## Cases and causes

### 1. offscreen's r 0.02 floor at 512 px probes: the GGX sample at U1 = 1.0

Raw, the floor shows single dark specks in the reflections of the cylinder and the box, and light specks in the dark sky of the wall mirror's reflection, different every frame.

- 1.5 % of the rays from the floor in the cylinder's reflection miss, and 82 % of those misses have a ray length under 5 cm (`missprobe`): the march stopped right at its origin. 200 px of the 5600 missed in exactly one of 16 frames.
- The brightest floor px (`dots`) are confident hits (c 0.95) 4 cm from the origin whose re-shade returns the floor's own mirror colour (sky blue, 0.26 vs 0.035 around).
- Debug output of those stops: the march ended after 1 step on a texel of the floor (normal (0, 1, 0)), and the **sampled reflected direction points down** (world y -0.17 .. -0.37; for some exactly the view ray's y). With alpha 0.0004 the VNDF can't do that, except at its rim: the blue noise is stored rgba8unorm, so u.x is exactly 1.0 for u >= 254.5 / 255 (0.2 % of rays). U1 = 1 is r = 1 in Heitz's sampling disk, the hemisphere point's z is 0, the microfacet normal lies in the tangent plane **at any alpha**, and reflecting the view about it sends the ray along / into the surface. The march stops on the floor at once: within validateHit's 2 px window it's a miss (the probe; the cylinder isn't in it, so a dark speck), just past it a confident false hit on the floor (its re-shade: a bright speck). The quad copy spreads each over 2x2 px.
- FFX has the same noise format (R8G8_UNORM) and the same sampler; mirrorBias truncation (D49, u.x x (1 - f)) hid it before W76, compensation (bias in the sample 0) shows it again.
- A self-intersection restart (march again past the cell, or from a point lifted off the plane) was built first and dropped: these rays point below the plane, so every restart stops on the floor again.

**Fix: `vndfEdgeClamp`** (core setting, Params word 163, D6041): U1 = min(u.x, 254.5 / 255). The next value down is the lobe's real tail (tan theta = 22.5 alpha).

| offscreen floor (r 0.02, 297k px) | relStd | fireflies | dark | p999 | denoised p999 |
|---|---|---|---|---|---|
| default | 0.055 | 0.11 % | 0.55 % | 2.13 | 0.663 |
| clamp | 0.041 | 0.09 % | 0.45 % | 1.61 | 0.156 |

Cylinder reflection: px missing in one of 16 frames 190 -> 8; the misses left are static (contact rows, D1000's 2 px window). Mirror reflection: relStd 0.060 -> 0.052, p999 4.64 -> 3.77; its remaining outliers are the edges of the lamp bar seen through the wall mirror's 512 px probe (100 x the floor mean; `hitShading: 'off'` takes them to 0, a wider lobe filter does nothing at alpha 0.0004): a sharp, very bright edge under 1 spp jitter.

### 2. carConcept paint: the re-shade's specular at floor hits, the lobe filter at its compensated share

Raw door: 2x2 bright and dark specks. The top 0.1 % of samples (pinned rays) are 28 x the region mean; the same rays with `hitShading: 'off'` read 0.55 x: **all of it is the re-shade's specular** at hits on the floor 0.5-1.9 m out, which sees the softbox through the near-mirror floor (D3550's case). The lobe filter that's there for it widens by hitLobeFilter x alpha x sqrt(f) under compensation (W72's budget, D5021); without compensation it was the full alpha (W106: p999 16.5 -> 22.6 when compensation came).

**Setting: `hitLobeFilterShare: 'split' | 'full'`** (core, Params word 162 + RT word 76, D6040). 'full' = the lobe filter takes the whole alpha; the cone keeps its share.

| carConcept paint (alpha 0.105-0.18, 211k px, hero, RT off) | mean | relStd | fireflies | p999 | top 0.1 % (pinned) | denoised relStd | denoised mean |
|---|---|---|---|---|---|---|---|
| default | 0.288 | 1.38 | 6.0 % | 22.5 | 28 x / 26 x | 0.037 | 0.909 |
| full | 0.294 | 1.20 | 6.6 % | 16.1 | 16 x | 0.039 / 0.030 | 0.946 / 0.932 |
| lobe filter 2 (for scale) | 0.288 | 1.04 | 6.5 % | 12.1 | 13 x | 0.034 | 0.962 |

`fireflies` (samples > px mean + 2 x region mean) rises a little: the extremes come down to the level where every hit on the floor already counted. What is left on the paint is 1-spp lobe noise: 22 % of the rays hit (the floor, the sill), 65 % miss and take the probe at the pixel's roughness, and hits and misses differ (a pixel flips between them). `rayReuse: 'ratio'` (W73) alone doesn't change it (it reuses only rays of the same source, D5047), with 'full' relStd 0.92, p999 12.9.

### 3. The r 0.35 sphere (examples/ssr mirrorWall)

T3's cone (W76's default) already took it from fireflies 2.2 % / p999 23 to 1.1 % / 3.4 (W106). The remaining top 0.5 % (4 x the mean) sit on the top of the sphere: hits on the wall's light bar (re-shade off 2.4 x, lobe 1.41 3.2 x). Neither setting moves it (clamp 1.05 %, full 1.03 %): a small bright emitter under a r 0.35 lobe at 1 spp.

### 4. pixi arcade

The floor (r 0.06): fireflies 1.2 %, dark 6 %, 95 % of the dark samples are hits. Hits jitter over the high-contrast emissive text and graphics of the signs (cone off: relStd 0.27 -> 0.42; clamp, quad copy, bias 0: no change). The signs (r 0.3): hits (neon floor, other signs) against misses (dark probe), and the cone's coarse mips for long rays. pixi-3d has no re-shade, so the lobe share does nothing there. Both are 1-spp lobe noise; the denoiser takes them (denoised fireflies 0).

## Flicker (T1, `pnpm check -- --only flicker`, FLICKER_REPEAT 2)

`data/flicker-ab1.json` (examples/ssr scenes; its bench rows ran before the bench knew the new keys and are the defaults), `data/flicker-bench.json` (bench scenes, defaults twice: bit-identical, so every difference below is the setting's, but a different 0.2 % of samples moves a metric by up to ~0.5 % on its own; contact's own repeat spread is 0.4 %). Reflection region, 8-bit luma; drift = second repeat.

| scene | config | drift | rest | orbit std | d2 | raw speckle % |
|---|---|---|---|---|---|---|
| ssr contact | defaults | 0.366 | 0.0126 | 0.447 | 0.570 | 0.0152 |
| | clamp | 0.343 | 0.0065 | 0.433 | 0.568 | 0.0127 |
| | full | 0.367 | 0.0066 | 0.447 | 0.569 | 0.0149 |
| ssr mirrorWall | defaults | 0.303 | 0.0094 | 0.457 | 0.750 | 0.0129 |
| | clamp | 0.272 | 0.0094 | 0.452 | 0.747 | 0.0100 |
| | full | 0.305 | 0.0095 | **0.462** | 0.749 | 0.0136 |
| ssr offscreen | defaults | 0.192 | 0.0036 | 0.181 | 0.359 | 0.0025 |
| | clamp | 0.188 | 0.0038 | 0.171 | 0.358 | 0.0012 |
| | full | **0.195** | 0.0039 | **0.184** | 0.360 | 0.0020 |
| bench cubeFloor | defaults | 0.0352 | 0.0012 | 0.0715 | 0.152 | 0 |
| | clamp | 0.0348 | 0.0012 | 0.0709 | 0.152 | 0 |
| | full | 0.0352 | 0.0012 | 0.0715 | 0.152 | 0 |
| bench edgesFloor | defaults | 0.1998 | 0.0037 | 0.207 | 0.3655 | 0 |
| | clamp | 0.2004 | 0.0037 | 0.2053 | 0.3657 | 0 |
| | full | 0.1998 | 0.0037 | 0.2071 | 0.3655 | 0 |
| bench plateFloor | defaults | 0.0105 | 0.0008 | 0.0559 | 0.132 | 0.0001 |
| | clamp | 0.0101 | 0.0008 | 0.0558 | 0.132 | 0.0001 |
| | full | 0.0105 | 0.0008 | 0.0559 | 0.132 | 0.0001 |
| bench carConcept w50 | defaults | 0.265 | 0.0079 | 0.383 | 0.325 | 0.0563 |
| | clamp | 0.262 | 0.0078 | 0.371 | 0.324 | 0.0563 |
| | full | 0.258 | 0.0074 | 0.380 | 0.324 | 0.0535 |
| bench Sponza hero | defaults | 0.288 | 0.0101 | 0.5386 | 4.734 | 0.375 |
| | clamp | 0.288 | 0.0102 | 0.5387 | 4.734 | 0.366 |
| | full | 0.288 | 0.0101 | 0.5389 | 4.734 | 0.376 |

(The first drift of each bench page reads high, e.g. plateFloor 0.115 vs 0.0105: the page's warm-up; the repeat is used. Sponza ran on a fresh page per config, so W122's first-instance bake note applies to all three alike.)

- **clamp**: drift and orbit down on every examples/ssr scene (mirrorWall drift -10 %, contact -6 %, offscreen orbit -5 %) and on carConcept (orbit -3 %); elsewhere the largest rise is edgesFloor drift +0.3 % and Sponza rest +0.0001, inside what a different 0.2 % of samples does. Default.
- **full**: carConcept down (drift -3 %, orbit -1 %), but orbit std up on mirrorWall (+1.2 %) and offscreen (+1.3 %, drift +1.1 %). A trade: setting, off.

## Error vs the path tracer (bench Measure, carConcept w50, 960x540, 32 spp + OIDN)

`data/pt-carConcept-w50.txt` (luma, MAD per region; a warm-up config first).

| region (PT luma) | default raw / denoised / RT | clamp | full |
|---|---|---|---|
| frame (149.8) | 13.7 / 14.4 / 8.9 | 13.7 / 14.4 / 8.9 | 13.8 / 14.5 / 8.9 |
| lip (89.3) | 40.3 / 46.7 / 33.7 | 40.3 / 46.7 / 33.3 | 41.0 / 45.7 / 31.9 |
| door (127.1) | 18.6 / 19.4 / 19.0 | 18.7 / 19.6 / 18.9 | 18.6 / 19.4 / 18.9 |
| car (106.4) | 31.7 / 34.4 / 14.9 | 31.7 / 34.4 / 14.8 | 31.7 / 34.4 / 14.9 |

Neither moves the error beyond 0.2 except 'full' on the lip (denoised -1.0, RT -1.8).

## Defaults

- `vndfEdgeClamp` **on** (D6041): it removes a sampler defect at its source, lowers raw and denoised outliers and no flicker metric rises beyond sample noise.
- `hitLobeFilterShare` **'split'** (D6040): 'full' lowers car paint's raw outliers by ~40 % but raises orbit std ~1.2-1.3 % on two near-mirror scenes.
- pixi: the clamp reaches the arcade through core (no measurable change there); the share has no effect without a re-shade.
