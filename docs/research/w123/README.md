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

## 2. `autoRefit` (the BVH follows moving and animated meshes)

`Reflections.render()` calls `scene.updateMatrixWorld()` and `trace.refit()` each frame (default on; `autoRefit: false`
or the `reflections.autoRefit` field turns it off). W120's refit already skipped the top-level rebuild when no world
matrix moved; W123 gathers the matrices into one reused array (no allocation per call) and gives each skinned / morphed
mesh a pose key (bone world matrices, bind matrix inverse, morph influences): a mesh whose key did not move is not
posed again.

- quickstart `?rt=1&move=1` (the knot slides 1.6 m, the gold ball bounces): after a move, `lastRefit` = moved, top
  level rebuilt, 0.8-1.2 ms CPU; the next frame nothing (`posed 0`, `copy null`). Still scene: < 0.1 ms (below
  `performance.now()`'s resolution) over 200 calls.
- Image at T = 5.236 (the knot's far point), 60 frames, floor region: refitted vs the same page with its BVH built from
  scratch at T 0.114 / 255 (0.03 % px over 12); never refitted (`refit=0`) vs that 4.26 / 255 (8.4 % px over 12; the
  knot's traced reflection stays at t = 0, picture `out/examples-quickstart-refit-off.png`).
- examples/ssr `deforming`: a second refit at the same pose poses 0 meshes (was 2, 1.3-1.9 ms); rt-deform's posed checks
  (100 % of rays agree with THREE.Raycaster, both builders, Fox) unchanged.
- Flicker (`flicker-refit.md`, quick:rt=1, still camera and scene): default vs `refit=0` drift 0.152 / 0.153, rest
  0.0454 / 0.0456, orbit std 0.223 / 0.218 (run-to-run 0.217-0.223 in item 1), d2 0.878 / 0.878, quad 0.542 / 0.542:
  the same output. A still scene's image does not change; a moving one is now right.

**Default: on.** It changes the output only where meshes moved with ray tracing on, and there it is the fix.
