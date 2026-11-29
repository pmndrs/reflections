# W131 (T7): reflection-aware motion for the upscaler

**Question.** Reflected detail smears in motion: the upscaler (and the denoiser) reproject a reflection with the surface's motion vectors, while a reflection moves with its virtual image. Does handing the upscaler the reflection's own motion lower the smear without raising flicker?

**Built (examples, `examples/shared/antialias.ts`).** `DisplayAA.setReflectionMotion(composite, { mode })`. The virtual point is the point at the hit distance behind the surface along the view ray, `C + dir (|P - C| + t)`. It is projected with last frame's view-projection: FFX's hit reprojection, the same as the denoiser's `getHitPositionReprojection`. That gives an NDC motion in the upscaler's convention.

- `'velocity'` blends it into the motion vectors by the reflection's share of the pixel. The share comes from texture reads only: weight x the denoised signal against three's lit image, x 2, clamped. It is also weighted by the hit's confidence and by a roughness fade (full at perceptual 0.15, gone at 0.4).
- Misses keep the surface's motion. `misses: 'infinity'` treats them as a point at infinity instead.
- `'reactive'` instead marks the pixels where the two motions disagree: `w x min(1, |reflection - surface| px)`.
- `'off'` (the default) is the pages' motion as before W131.

Keys: `?reflMotion=off|velocity|reactive`, `?reflMotionK=`, `?reflMotionRough=lo,hi` and `?reflMotionMiss=infinity` on examples/ssr and the showcase. On the bench they are the `reflMotion` / `reflMotionK` keys. `?orbit=<deg/frame>` on examples/ssr swings the camera by +-12 deg to watch it, e.g. `/ssr/?scene=mirrorWall&orbit=0.5&reflMotion=velocity` against `reflMotion=off` (also a select, "AA: reflection motion").

**Check.** On mirrorWall the camera steps 5 cm. Reprojecting the surface point through last frame's view-projection reproduces the G-buffer's motion to 0.007 px. The blended 'velocity' motion differs from the surface's by 1.2 px on average. It was 2.4 px mean and 11 px max in the first version, which moved misses as points at infinity (`--only ssr`, and the head of `--only reflection-motion`).

**Smear metric.** `metrics.motionSmear` runs with every temporal pass on (the upscaler, the denoiser). It takes the last frame of a 24-frame orbit and compares it with the same pose rendered from a reset for the same number of frames without moving, so the jitter phase and the history length match. The figures are the mean |A - B| in 8-bit luma over the reflection region, 3 repeats, and the % of px above 8 / 255 (a ghost). At 0 deg/frame the error is 0.002-0.19, which is the floor. Most of the error at 0.5 deg/frame is the upscaler's own blur in motion, which direct detail shows as well (see `mirrorwall-smear-heat-off-vs-velocity.png`). Also measured: `metrics.motionLag` (W115: each moving frame against the same pose rendered once more), here with the AA on.

## Numbers (960x540, `reflection-motion-final.*`, `flicker-t7b.*`)

Smear at 0.5 deg/frame, reflection region, mean (% px > 8):

| scene | off | velocity | reactive | D4202 reactive 0.5 |
|---|---|---|---|---|
| ssr facingMirrors | 3.48 (12.9) | 3.42 (12.6) | 3.29 (12.2) | 3.26 (11.9) |
| ssr mirrorWall | 5.04 (15.3) | **4.72 (13.9)** | 4.48 (13.3) | 4.77 (13.8) |
| bench carConcept w50 | 3.51 (14.3) | 3.57 (14.5) | 3.39 (13.6) | 2.93 (10.9) |

At 2 deg/frame all four agree within 5 % (mirrorWall 6.78 / 6.78 / 6.59 / 6.49).

One-frame lag (motionLag, AA on, 0.5 deg/frame, reflection mean): mirrorWall 0.195 / **0.075** / 0.282 / 0.278, facingMirrors 0.157 / 0.133 / 0.317 / 0.256, carConcept 0.063 / 0.062 / 0.093 / 0.161. With the virtual image's motion the reflection's history lands in place, so the next frame barely changes. A reactive mask hands the upscaler the current frame, which then changes more.

Flicker (`--only flicker`, 2 repeats; rest drift and the rest metrics unchanged in every mode, since there is no motion at rest):

| scene | orbit std off / velocity / reactive / D4202 | d2 off / velocity / reactive / D4202 |
|---|---|---|
| ssr facingMirrors | 0.592 / **0.811** / 0.778 / 0.596 | 1.21 / 1.10 / 2.99 / 2.18 |
| ssr mirrorWall | 0.430 / **0.541** / 0.616 / 0.491 | 0.73 / 0.46 / 2.46 / 1.64 |
| bench carConcept w50 | 0.362 / 0.369 / 0.368 / 0.373 | 0.317 / 0.309 / 0.359 / 0.567 |

Cost (GPU, the AA's motion inputs, loop stopped, min of 5 x 100 renders, mirrorWall): +0.03-0.07 ms at 960x540. At 1080p it read +1.9-2.7 ms against 0.06-0.24 ms for the plain conversion. That is suspiciously superlinear: the reads of the composite's texture nodes (weight, lit, denoised, confidence) account for most of it. The runs shared the GPU with other agents, and it was not profiled further (fine-tune backlog). **W133:** the 1080p figure was the helper's: 100 renders queued in a row overlap on the GPU and their summed timestamp spans grow with n. Resolved per render (the helper does that now) velocity costs +0.075 ms at 1080p, and the composite stage +0.072 ms (`docs/research/w133/data/rm-time.txt`, `reflmotion.json`).

## Reading

- **velocity** fixes what it targets. On the planar mirrors the reflected letters' double image is gone in motion (`mirrorwall-moving-off-vs-velocity.png`, top: off, bottom: velocity), ghost px fall 9 % on mirrorWall, the one-frame lag falls 62 %, and d2 falls 9-37 %. Orbit std rises 26-37 % on the mirror kits, and the std map shows why: the reflected letters now shimmer with the jitter phase exactly like the direct letters on the wall, because they are as sharp. With the surface's motion the upscaler's clipping blurs them, and blur hides the shimmer. carConcept is neutral (+2 % smear, +2 % std): car paint is curved (the virtual image is not at the hit distance along the view ray) and its environment reflections are misses.
- **reactive** (the motions' disagreement) lowers smear a little everywhere, but d2 rises x2.5-3.4 on the mirror kits and the one-frame lag rises: it trades the ghost for the raw per-frame image, as D4202 does. It is more selective than D4202 on carConcept (d2 0.36 vs 0.57).
- **misses as a point at infinity** (run 2) made every scene worse (mirrorWall 5.02 -> 5.22, carConcept 3.51 -> 4.01). Probe-lit misses show local content at the probe's proxy, not at infinity, so misses keep the surface's motion.
- **The denoiser already does this.** The FFX reflection denoiser (`denoiser/ffx`, `pickReprojection`) reprojects each pixel's history at the virtual point (`getHitPositionReprojection`, from the hit distance the seam passes) and keeps it where the normal and roughness there match better than at the surface's reprojection. No denoiser change is needed, and the seam already hands it the hit distance.

**Verdict.** Under "no default may rise", orbit std rises with velocity on the mirror kits, so `'off'` stays the default. `'velocity'` is the option to audit: it is the right motion for planar mirrors and the flicker it adds is the direct detail's own jitter shimmer, now visible in the reflection. `'reactive'` is kept as an option for the record. The drop-in `Reflections` `antialias` is unchanged.

Runs, in order: `reflection-motion-second.*` (run 2, the composite's own share: ~the composite's cost again; the moving-frame image is from it), `flicker-t7a.*` (that share), `reflection-motion-final.*` and `flicker-t7b.*` (the texture-read share above).
