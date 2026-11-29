# W113: two RT cost items (T79, the data texture cap)

Both with ray tracing on.

## T79: traced hits read the probe nodes' table

Before, `ThreeHitShading` (packages/three/src/trace/hitShading.ts) packed the probe set's volume table and uploaded it to
its own 64 KB buffer every frame, while W109 (T43, D5741) had already made the probe nodes pack and upload only when
`ReflectionProbes.updateVersion()` moved.

Now `ScreenSpaceReflectionsPass` hands the hit shading `reflectionProbesTableBuffer(probes, renderer)` (probe module):
the nodes' own `writeTable` on the set's shared table (version check; pack + upload only on change; irradiance rows as
the nodes write them), returning three's buffer. The hit shading binds it and rebuilds its bind group when the buffer
changes (three remakes it when the probe count changes). While three hasn't made it (no material has bound the set, or
`trace.probes` names a set no material samples) it falls back to its own copy, which is now also packed only on a
version change. The hit shading's lookup has no re-fit, so the irradiance rows in the shared buffer are never read.

`pnpm check -- --only probe-table-cost` (examples/ssr, loop stopped, 30 frames per row):

| scene | before (own copy every frame) | after |
|---|---|---|
| rooms (3 probes, 65920 B) | 1 pack + 65920 B per frame, ~32-37 us CPU | 0 packs, 0 B, one check (~0.5 us); 1 of 1 binds shared |
| Sponza oneSize128 (11 probes, 66688 B) | 1 pack + 66688 B, ~41-50 us | 0 packs, 0 B, one check (~1.5 us); 1 of 1 binds shared |

(CPU from the page's own microbench: check 0.5 / 1.5 us, pack 13.5-26.5 us, writeBuffer 17.5-20.5 us per call.)

Pixels: `--only probe-parity` (PARITY_PAGES=ssr; rooms + Sponza, 4 layouts, RT off and on) against shots of main taken
in this worktree before the change: every rt=1 shot 0 px (8 of 8). One RT-off shot (Sponza 'many' probeSpecular) 3 px
at 1 / 255: W108's known run-to-run flake on that layout (main vs main had 29 of 29 exact on the first try). The
probe-table-cost check now also asserts that every probe-shaded bind uses the shared buffer and nothing is packed.

## The data texture cap

W110 stored the metallic-roughness maps in the base colour's arrays at up to 1024 (Sponza +80 MB). Core's provider now
takes `textures.dataMaxSize` (default 512): a linear texture above it is resampled to its bucket size under the cap
(raytracer's `bucketSize` + `resampleTexture`, the same bytes `maxSize: 512` would give). sRGB textures keep `maxSize`.

Memory (`scripts/dbg.js` on the bench, `info.textureBytes`, arrays + mips; `data/memory.txt`):

| scene | dataMax 1024 (W110) | 512 (default) | maps off |
|---|---|---|---|
| Sponza | 180.4 MB | 120.6 MB (-59.8) | 100.7 MB |
| chess | 96.5 | 65.0 (-31.5) | 54.5 |
| toyCar | 8.4 | 5.2 (-3.1) | 4.2 |
| carConcept | 5.5 | 5.5 (map already 512) | 4.5 |

Error vs the PT (`scripts/measure.js`: bench Measure, 16 spp + OIDN, mean of 8 frames after 48, 960x540, 8-bit;
`scripts/changed-mad.py`; `data/rm/`):

| scene / pose | px differing 1024 vs 512 (> 2 / 255; any) | frame MAD 1024 / 512 | W110's changed px (maps on vs off): off / 1024 / 512 |
|---|---|---|---|
| toyCar hero | 2; 383 | 8.71 / 8.71 | 43.19 / 36.56 / 36.58 |
| Sponza low | 0; 523 | 16.11 / 16.11 | 21.49 / 22.63 / 22.63 |
| Sponza courtyard | 0 | 17.45 / 17.45 | 24.55 / 23.12 / 23.12 |
| chess hero | 1; 1395 | 7.20 / 7.20 | 32.00 / 31.17 / 31.17 |
| carConcept w50 | 0 | 9.72 / 9.72 | 28.33 / 26.22 / 26.22 |

Flicker (`scripts/flick.sh`, `--only flicker`, repeat 2, two runs in opposite order; `data/flicker-compare.md`): every
metric of toyCar hero, chess hero, Sponza low / hero and carConcept w50 within 0.9 % (largest: Sponza hero rest -0.9 %,
chess quad -0.3 %, Sponza low quad +0.2 %); no rise. So 512 is the default; `dataMaxSize: 1024` (bench `rtDataMax`,
pages `?rtDataMax=1024`) gives W110's arrays.

## Not done

W110's note on a cheaper alpha material read (+0.45 ms on Sponza): not tried. The filter's `rtMaterial(id)` decodes 8
rows, but the filter uses three fields and the backend compiler drops dead loads from a read-only buffer, so the read is
unlikely to be the cost; the walk calling the filter on 34916 dense ivy triangles (uv fetch, texture sample) is. A
sub-0.2 ms change also can't be resolved on this shared GPU (W109's note). Left in the fine-tune backlog.
