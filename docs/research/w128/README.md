# W128: the performance and tooling rows (T44, T45, T46, T56)

Apple M5 Pro, Chrome headless over CDP, port 5452, shared with other agents. Every timing: render loop stopped, page
loads interleaved over 3 rounds (odd rounds in reverse order), the median of each round's median, and the rounds'
range. Builds A/B were switched between loads by copying files (vite serves them as they are).

## Per pass at 1080p (T46; `data/t46-stages.json`, `data/t44-stages.json`)

`__p.stageTimes(n)` (examples/ssr and the showcase, `?gpuTime[&timing]`) splits a frame into stages and resolves three's
render-pass timestamps after each; core, the denoiser and the upscaler time themselves. ms, median [range of rounds]:

| stage | ssr mirrorWall | ssr rooms | ssr moving RT | showcase carConcept | showcase Sponza |
|---|---|---|---|---|---|
| G-buffer + shadow maps (three) | 0.49 [0.34-0.52] | 0.72 [0.62-0.83] | 0.37 [0.37-0.42] | 1.08 [1.03-1.08] | 1.93 [1.89-2.02] |
| SSSR passes (core: depth, classify, pyramid, intersect) | 1.84 | 0.86 | 1.46 | 1.11 | 1.00 |
| RT trace (core) | | | 0.80 | | |
| output copies (gone, timed alone) | 0.08 | 0.08 | 0.08 + 0.03 | 0.08 | 0.08 |
| signal pass (three), before -> after T44 | 0.27 -> 0.24 | 0.29 -> 0.33 | 0.20 -> 0.24 | 0.21 -> 0.25 | 0.53 -> 0.52 |
| FFX denoiser (4 passes) | 1.6 | 1.3 | 1.3 | 2.1 | 1.6 |
| denoised copy (timed alone, stays) | 0.03 | 0.03 | 0.03 | 0.03 | 0.03 |
| composite + display (three), before -> after T44 | 0.84 -> 0.67 | 0.91 -> 0.82 | 0.71 -> 0.65 | 1.07 -> 0.82 | 2.82 -> 1.13 |
| upscaler (6 passes) | 1.4 | 1.2 | 1.1 | 1.2 | 1.3 |

The clear coat target (the 8th attachment, D3541; `?coat=0` drops it): mirrorWall G-buffer 0.49 [0.34-0.52] vs 0.40
[0.32-0.46] without, carConcept 1.08 vs 1.11: not measurable.

## T46: caller-allocated outputs

Core's tracer takes `outputs: { radiance, hitDistance, confidence }` and the traced pass `source`; three passes the
GPUTextures behind its StorageTextures. Copies are not passes, so `copyTimes` times them alone between two one-thread
passes that read the sources / the copies (empty passes around blits read 0 on Metal): 33.2 MB 0.077-0.081 ms, the
RT source 8.3 MB 0.031-0.034 ms. Saved per 1080p frame: 41.5 MB / ~0.11 ms with RT, 33.2 MB / ~0.08 ms without (fast:
Apple's lossless texture compression on mostly-zero targets). Left: the denoised copy (16.6 MB, ~0.03 ms; the denoiser
owns and ping-pongs its output) and, under `hitRecursion`, the hit distance (intersect reads last frame's).

RT storage buffers per stage (`scripts/headroom.js`): pass 3 + provider 4 (packed) + hit shading 1 = 8, WebGPU's
default; split packing 9 and needs `reflectionsRequiredLimits` (the ssr page asks for 10), `rtShade` 7. Unchanged: any new
storage buffer in the trace pass needs packing or a raised limit (the guard and D5451's fallback handle it).

## T44: one probe lookup per denoised frame

The signal pass writes `probeSpecular` to a second target (rgba32float); a composite with `denoise` 1 computes
`lit + weight x (denoised - probeSpecular)` from the two textures in a uniform branch. Net signal + composite: -0.20
(mirrorWall), -0.06 (rooms), -0.02 (moving RT), -0.21 (carConcept), -1.70 ms (Sponza, seven probes). rgba16float
moved carConcept up to 5 / 255 (1440 px), hence f32.

## Parity (`scripts/parity.sh`, `diff.py`; 960x540, ?manual)

T46: 0 px on every shot that is deterministic run to run. T44: 0 px on ssr mirrorWall / contact / rooms /
facingMirrors RT / no denoiser; carConcept 19 px (max 2), carConcept RT 52 px (max 2). Main's own run-to-run noise:
rooms, Sponza, moving RT and the recursion shot flip between two states. With T44, carConcept and the half-res
contact shot flip too even after a 3 s settle (half-res: equal to A in 3 of 4 settled runs, the 4th 15k px, max 7);
the half-res composites don't read the new texture, so this is load timing, not the formula.

## T45: any-hit order (`data/t45.json`, knob in `data/t45-anyHitOrder.diff`, not kept)

'rt trace' with minus without the any-hit rays (hit shadows + 2 lobe occlusion rays), frame index pinned, AA off:
Sponza far 1.20 [1.19-1.25], near 1.57 [1.47-1.80], larger 1.22 [1.12-1.23] ms (identical radiance hash); moving 0.37 /
0.41 / 0.40 (noise). The raytracer's default 'far' stays.

## T56

D4803: `examples/showcase/src/view.ts` (AgX, roughness from normal variance on materials and traced hits) used by both
pages. The dts heap: fixed in W84; `pnpm build` peaks at 569 MB RSS (`/usr/bin/time -l`), 9.8 s.
