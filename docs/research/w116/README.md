# W116: T81, bright reflections read dim

Branch `worktree-agent-af1fb9e7d0a798559`, from main `0fedbee`. Port 5440. Loop stopped for every number; configs alternate within one page or one check run, all in this worktree.

**Result: the clamp is real, and it is not ours.** SSSR's raw signal is exactly linear in the emitter's brightness. The FFX reflection denoiser (the `denoiser` package) filters a bright, sharp reflection toward its dark neighbourhood because its constants are in absolute radiance; the examples' upscaler (@pmndrs/upscaler, display AA) loses a second, smaller share. W114's "x1.6 for x16" mixed this with the bench readout (Neutral's toe is ~6.25 x^2), but the loss under it is real: at floor roughness 0.05 the denoised reflection of a 16x brighter strip is 1.2x brighter, 5-7 % of the path tracer's.

A linear scale of the signal into the denoiser (and back out) fixes it without bias, but the same highlights that it keeps are the ones that flicker, so it is built as an option (`signalScale` on the core seam, `HybridReflections.denoiserSignalScale`) with the default 1 (no change, no extra pass). D5840.

## 1. The measurement

The bench reads 8-bit display images after the tone map, so a ratio of display values is not a ratio of radiance. Two new bench keys make it one:

- `emissiveScale=<k>` scales every emissive material, every method alike (the path tracer converts after it).
- `tone=linear` (three's `LinearToneMapping`: exposure x radiance, clipped at 1).

`scripts/scale.js` runs the bench's Measure on lineSpread e15 for k = 1 / 4 / 16 with `exposure = 1 / k`, so the display decoded from sRGB is radiance / k: if the pipeline is linear every k reads the same. Over the line-spread window (just under the strip to the bottom, middle 60 % of the columns): window-mean radiance (`sum`) and the column-mean profile's peak, as a share of the PT's (256 spp). `python3 -I scripts/scale-table.py data/<file>.jsonl`. The PT's window mean grows x4.00 / x16.00 exactly. The strip at k 16 is not clipped in any reading (`clip` 0).

## 2. Where it is lost (`data/scale-aaoff.jsonl`, `data/scale-aa.jsonl`)

Window mean as % of the PT's at k = 1 / 4 / 16 (growth from k 1; linear = x16):

| method | AA | r 0.05 | r 0.15 | r 0.3 |
|---|---|---|---|---|
| ours-raw | off | 96 / 96 / 96 % (x16.00) | 67 / 67 / 67 % (x16.00) | 56 / 56 / 56 % (x16.00) |
| ours-denoised | off | **93 / 46 / 7 % (x1.22)** | 85 / 80 / 71 % (x13.3) | 66 / 66 / 64 % (x15.4) |
| ours-rt | off | 94 / 46 / 7 % (x1.21) | 86 / 81 / 72 % (x13.5) | 71 / 71 / 68 % (x15.5) |
| ours-raw | on (default) | 75 / 61 / 48 % (x10.2) | 74 / 66 / 56 % (x12.2) | 61 / 58 / 52 % (x13.6) |
| ours-denoised | on (default) | **72 / 34 / 5 % (x1.19)** | 84 / 74 / 63 % (x12.0) | 65 / 64 / 62 % (x15.2) |
| ours-rt | on (default) | 72 / 33 / 5 % (x1.17) | 90 / 84 / 72 % (x12.9) | 75 / 75 / 72 % (x15.3) |

- **SSSR, the hit-colour pyramid, the probes and the composite are linear** (raw, AA off: x16.00 at every roughness). There is no firefly or luminance clamp in our pipeline (three's `clampSample` is exported but used nowhere). The scene colour and the pyramid are rgba16float.
- **The denoiser is the clamp.** FFX's reflection denoiser has absolute constants: the temporal variance `|h - l| / max(h, l, 0.5)` (absolute below 0.5, relative above), the prefilter's radiance weight `exp(-(0.6 + 0.1 var) |avg - radiance|)` and the 8x8 average's `exp(-0.3 luminance)` weights. At k 1 the strip's reflection (~0.2-0.5) stays in the absolute regime, its variance is small and the prefilter barely engages; at k 16 the variance is relative, the prefilter engages, and a line pixel several units brighter than its tile's dark average gets weight ~0.01-0.2 against the dark neighbours' ~1, so it is replaced by them. Worst on the sharpest reflection (r 0.05), where the line is brightest per pixel.
- **The upscaler loses a second share** (raw, AA on: x10.2 at r 0.05, x12.2 at r 0.15): @pmndrs/upscaler's accumulation. With `aa.autoExposure` off, x11.9 / x14.2 (`data/scale-aa-s0.0625-noautoexp.jsonl`): part of it is the auto pre-exposure.

## 3. Fixes tried at the seam (AA off; `data/scale-aaoff-{c,s}*.jsonl`)

| transform into the denoiser | r 0.05 | r 0.15 | r 0.3 |
|---|---|---|---|
| none (base) | 93 / 46 / 7 % (x1.22) | 85 / 80 / 71 % (x13.3) | 66 / 66 / 64 % |
| compression c / (1 + max c) | 76 / 42 / 15 % (x3.2) | 82 / 72 / 58 % | 66 / 64 / 57 % |
| compression c / (1 + 0.25 max c) | 87 / 51 / 14 % (x2.5) | 84 / 77 / 69 % | 66 / 66 / 62 % |
| scale 0.25 | 110 / 93 / 46 % (x6.7) | 86 / 85 / 80 % (x14.8) | 66 / 67 / 66 % |
| **scale 1/16** | **112 / 110 / 93 % (x13.2)** | **85 / 86 / 85 % (x15.9)** | 64 / 66 / 67 % |

Compression (Karis-style, inverted after) moves every value under 1 but a compressed bright line still sits near 1, where FFX already drops it, and the inverse of an average of compressed values loses energy (k 1 at r 0.05: 93 -> 76 %). It was removed again. A linear scale is exact (no bias) and puts the k 16 strip where k 1 was. With the AA on and scale 1/16, denoised r 0.05 k 16 is 61 % (was 5 %), what remains is the upscaler's (`data/scale-aa-s0.0625.jsonl`).

Denoiser energy loss (`scripts/energy.js`, `metrics.energy`: raw signal vs denoised, linear, 32 frames):

| scene | scale 1 | 0.25 | 1/16 |
|---|---|---|---|
| lineSpread k 16, r 0.05, AA off, reflection | 93 % | 58 % | 22 % |
| carConcept w50, reflection | 4.1 % | 1.9 % | 1.4 % |
| carConcept w50, wheel | 13 % | 8.5 % | 6.2 % |

## 4. Flicker (`pnpm check -- --only flicker`; `data/flicker-w116-ab1.json`)

One run, configs alternating (s1, s1/16, s0.25, s1, s1/16), the 7 T1 scenes; `sh scripts/flicker-ab.sh <label> <out> 1 0.0625 ...`, table with `python3 -I ../w114/scripts/flicker-table.py`. Reflection region; the bench scenes repeat to 4 digits.

| scene | metric | s 1 | s 0.25 | s 1/16 |
|---|---|---|---|---|
| carConcept w50 | drift / pct8 | 0.3997 / 0.13 | 0.4520 / 0.33 (+13 %) | 0.4608 / 0.38 (+15 %) |
| | orbit std / d2 | 0.3825 / 0.325 | 0.4124 / 0.332 (+8 %) | 0.4339 / 0.339 (+13 %) |
| edgesFloor | drift / pct8 | 0.280 / 0.42 | 0.295 / 0.48 (+5 %) | 0.316 / 0.67 (+13 %) |
| cubeFloor | drift | 0.0451 | 0.0484 (+7 %) | 0.0505 (+12 %) |
| plateFloor | drift | 0.1152 | 0.1168 | 0.1187 (+3 %) |
| Sponza hero | drift | 0.2928 | 0.2974 | 0.3013 (+3 %) |
| ssr contact | orbit std | 0.4426 / 0.4463 | 0.471 | 0.4694 / 0.4777 (+7 %) |
| ssr mirrorWall | drift | 0.3053 / 0.3053 | 0.3149 | 0.3187 / 0.3214 (+5 %) |

Every scene's flicker rises with the scale: what the scale keeps from the denoiser is the bright, sparse highlights, and they move.

## 5. Cost (`scripts/timing.js`, `data/timing-1080p.txt`)

ssr mirrorWall 1920x1080, loop stopped, wall ms of step(1) + onSubmittedWorkDone, configs alternating per round, medians of 640-1280 frames: 3.5 ms at scale 1, 3.6 at 0.25 and 1/16 (the clock's 0.1 ms step). Two full-screen rgba16float passes only when the scale is not 1; at 1 the seam returns the denoiser's own output as before (bit for bit).

## Recommendation

**Default unchanged (`signalScale` 1).** The maintainer's rule (no default may raise flicker) decides it: s 0.25 is +8 % orbit and +13 % drift on carConcept. `denoiserSignalScale: 0.25` (or 1/16 for neon-strip scenes) is the switch for bright emissive reflections. The lasting fix belongs in the `denoiser` repo (CLAUDE.md rule 9): FFX's radiance weight and variance in relative terms (or a pre-exposure input), measured there on flicker; and the upscaler's share in @pmndrs/upscaler. TRIAGE T81 is rewritten to that.
