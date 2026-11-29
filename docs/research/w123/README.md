# W123: T72, the drop-in `Reflections` follow-ups

Machine: the shared M-series GPU (other worktrees running), headless Chrome over CDP, port 5447, loop stopped for
every number. Flicker: `pnpm check -- --only flicker` with the new `quick:<query>` scene kind (examples/quickstart,
`window.__p.metrics` wired to the X0 metrics); reflection region = glossy G-buffer px (perceptual roughness < 0.447).

## 1. `antialias` (@pmndrs/upscaler after the composite)

`flicker-aa.md` (FLICKER_REPEAT 2; 'aa off' run before and after 'aa upscaler'):

| quickstart | drift | rest | orbit std | d2 | quad | pan d2 | speckle % |
|---|---|---|---|---|---|---|---|
| base, off | 0.075 / 0.084 | 0.0338 | 0.168 | 0.820 | 0.394 | 1.287 | 0.046 |
| base, upscaler | 0.363 | **0.0064** | 0.429 | **0.460** | **0.238** | 1.222 | 0.040 |
| rt=1, off | 0.146 / 0.152 | 0.0459 | 0.221 | 0.878 | 0.542 | 1.209 | 0.040 |
| rt=1, upscaler | 0.444 | **0.0076** | 0.447 | **0.470** | **0.346** | 1.144 | 0.035 |

The per-frame flicker falls: rest (the frame-to-frame change at rest) / 5, d2 (pops in motion) / 1.8, the 2x2 grid
-40 %, edge pops -5 %. Two readings rise, and both are the temporal accumulation, not shimmer:

- **orbit std** x2.5: the whole frame rises the same way (whole 0.100 -> 0.379, reflection 0.169 -> 0.426), so it is
  TAA's lag in motion (the start pose is sampled moving in alternate directions), on every edge, reflective or not.
- **drift** (frame 120 vs 240 after a reset) x4.8: the 128-frame history has not capped at frame 120. With
  `maxAccumulation` 32 drift is 0.134 (rest 0.026, orbit std 0.358, d2 0.464); autoExposure / lockThinFeatures /
  detectShadingChanges off move nothing (0.32-0.37).

Rest flicker in the quickstart check (% px with mean change > 1/255 over 6 frames): off 0.269 %, upscaler 0.012 %,
ratio 1.5 0.014 %.

**Cost** (1920 x 1080, median of 60 GPU-waited frames, five rounds, ABAB page loads, shared GPU): off 6.7-6.8 ms,
upscaler 7.1-7.4 ms: about +0.5 ms.

**Default: `'off'`.** Under the rule (no default raises a flicker metric) two metrics rise, even though both are lag /
settling. `'upscaler'` / `'auto'` / `{ ratio }` are one option away; the maintainer's call whether `'auto'` (on when the
peer is installed) should be the default.
