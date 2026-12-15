# Changelog

## Unreleased

- RT: `@pmndrs/raytracer` ^0.2.0 (and `@pmndrs/pathtracer` ^0.2.0 for the examples). The traced hit shading (`'rtShade'`, `'combined'`) now reads
  an environment MAP where the scene has one; 0.1.0 used its mean, so a varying sky read 0.66x the path tracer (all surfaces under a sun and a sky map,
  maxDepth 1: rtShade 0.82 -> 1.02, combined 0.86 -> 1.06). Scenes without a map are unchanged.
- three (opt-in): the clear coat's own reflection can be swapped too. Until now the composite replaced the base layer's
  environment reflection and left three's clear-coat reflection (the probes along the coat's normal) in the image:
  the thin bright line along a car's lower edges. `HybridReflections.clearcoatReflection.value` (also an option):
  `0` keeps three's (default), `2` gives the coat the base layer's reflection (its SSR / RT hits and occlusion),
  `1` adds the base layer's correction to three's coat term. On the CarConcept paint `2` comes closer to a path
  tracer, but the coat then shimmers with the base layer's noise, so it stays off. The G-buffer's `clearcoat` target is
  now rgba16float (factor, roughness, the coat's normal) and `shadingRoughness` rg16float: 56 bytes per sample with
  every target (was 50; `reflectionsRequiredLimits` already asks for 64).
- three: `Reflections`' `antialias: 'upscaler'` accepts `@pmndrs/upscaler` 0.6 (optional peer range `>=0.5.0 <0.7.0`,
  was `^0.5.0`). 0.6 changed nothing the drop-in uses; the examples now run on 0.6.0.
- Examples: the pages' upscaler can be told how reflections move (`?reflMotion=velocity` on examples/ssr and the
  showcase, `reflMotion` on the bench; `?orbit=0.5` on examples/ssr swings the camera to watch it). 'velocity' moves a
  mirror's reflection with its mirror image instead of with the floor, which takes the double image off reflected detail
  in motion; 'reactive' makes the upscaler favour the current frame where the two motions disagree. Both are off by
  default: with 'velocity' the reflection is as sharp in motion as the direct detail, and its frame-to-frame shimmer
  rises with it (docs/research/w131).
- Traced misses from the environment, only where a ray confirmed the escape (opt-in). `HybridReflections.missEnvironmentRoughness`
  (still 0 = off) now applies to traced misses only: `missEnvironmentTracedOnly` (uniform, default 1; 0 = every miss, as before).
  Misses no ray confirmed took the bright sky under Sponza's curtains (+7 % orbit flicker); now +0.2 %. The screen-space tracer's new
  `traceBackgroundMisses` setting (default false, FFX) sends rays that marched into the sky on screen to the ray tracer too, so a mirror
  floor reflecting the sky gets it from the environment. With RT and both on, 0.447: glossy error vs the path tracer -5.0 on 13 kit
  views (none worse; mirrorWall 21.0 -> 5.9) and floors 13-40 % steadier in motion, but the offscreen kit +5.8 % (its reflected
  wall-top edge, now sharp); `missEnvironmentEdge: 4` fades a miss beside hits to the probe (+2.8 %). Bench keys `h.missEnvTraced`,
  `h.missEnvEdge`, `s.traceBackgroundMisses`; examples `?missEnvAll=1`.
- Babylon: the denoiser. `new ScreenSpaceReflections({ engine, probes, denoiser })` takes any temporal denoiser shaped
  like the `denoiser` package's (e.g. `FfxReflectionDenoiser` from `denoiser/ffx`, made on `getDevice(engine)` with
  `roughnessThreshold: 0.447 ** 2`) and runs it on the traced signal, as the three.js and pixi adapters do.
  `ssr.radiance` is then the denoised reflection (same texture every frame, so the frame graph needs no rebuild;
  `rawRadiance` is the tracer's own), `ssr.denoise` switches it, `ssr.resetHistory()` drops the camera's and the
  denoiser's history. The engine page runs it by default: the glossy floor's raw speckle is gone, and while the camera
  moves its frame-to-frame jitter drops 10-44 % (`?denoise=0` shows the raw samples). The adapter takes the instance
  and does not depend on `denoiser` (install `denoiser` `^2.0.0` yourself, as for the other adapters).
- Babylon (opt-in): screen-space hits can take a colour without Babylon's light highlights, as three's do. Add
  `PREPASS_IRRADIANCE_TEXTURE_TYPE` to the geometry task and set `FrameGraphReflectionsTask.diffuseTexture =
  geometry.geometryIrradianceTexture` (`BabylonGBuffer.diffuse` outside a frame graph); `stripSpecularIBL` writes the
  lit colour minus its direct specular there. One more colour target; a small change on the engine page, so the
  examples leave it off (`?diffuse=1`).
- three: a denoised `HybridReflections` frame looks the probes up once instead of twice. The signal pass writes the
  probe term to a second target (`signalTarget.textures[1]`, rgba32float), and composites from `hybrid.composite()`
  read it where the denoiser ran (new `screenSpaceComposite` option `denoisedProbeSpecular`). The composite pass at
  1080p on an M5 Pro: 0.06-0.25 ms faster on the example scenes, Sponza (seven probes) 2.8 -> 1.1 ms. Pixels are
  unchanged (at most a handful of pixels by 1-2 / 255 from float rounding). Without a denoiser nothing changes.
- Core: the screen-space tracer and the ray-traced pass can write into textures the caller allocates
  (`createScreenSpaceReflections(device, { outputs: { radiance, hitDistance, confidence } })`, type
  `ScreenSpaceReflectionsOutputTargets`; `createTracedReflections(device, { source })`), checked for size, format and
  usage and left alone by `destroy()`. The three adapter uses it: `ScreenSpaceReflectionsPass` no longer copies the
  tracer's outputs into its `radiance` / `hitDistance` / `confidence` / `source` textures every frame (41.5 MB of copies
  per 1080p frame with ray tracing, about 0.11 ms on an M5 Pro); core writes them in place. Pixels are unchanged.
  `ScreenSpaceReflectionsPass.tracer.outputs.radiance` (and the others) are now the same GPUTextures as the pass's
  three textures. With `hitRecursion` the hit distance is still copied (the tracer reads last frame's).
- Screen-space reflections: fewer random specks on near-mirror floors without a denoiser. The tracer's blue noise is
  8-bit, so for 0.2 % of rays the GGX sample landed on the very edge of its sampling disk, where the reflected ray runs
  along or into the surface; it then "hit" the floor it left, and showed as a dark speck (a miss, filled from the probe)
  or a bright one (the floor's own colour), 2x2 px with the quad copy, different every frame. The sample now stays just
  inside the edge (`settings.vndfEdgeClamp`, default `DEFAULT_VNDF_EDGE_CLAMP`, true; false is the previous sampler bit
  for bit). On examples/ssr's offscreen floor the raw noise drops by a quarter and the worst raw outliers by a quarter,
  the denoised worst outliers by four; flicker at rest and in motion goes down on the scenes measured.
- `hitLobeFilterShare: 'split' | 'full'` (core and three `settings`, default `DEFAULT_HIT_LOBE_FILTER_SHARE`, 'split';
  the ray-traced pass follows the tracer): with mirror bias compensation, how much of the pixel's roughness the lobe
  filter (`hitLobeFilter`) widens a re-shaded or traced hit's specular by. 'full' takes the whole roughness: the bright
  raw specks on car paint (a light seen through a mirror floor) come down by about 40 %, at slightly more flicker on
  near-mirror scenes, so it is opt-in.
- pixi: the `ReflectionsFilter` composite weights the reflection with pixi-3d's own roughness-aware Fresnel (its
  iblBit's `k_S`, and its 0.045 roughness floor), so it adds back exactly the environment term
  `REFLECTIONS_SCENE_COLOR_BIT` takes out. Before, glossy surfaces at grazing angles reflected darker than pixi-3d
  lights them: with SSR and probes off, the arcade's floor was 6.1 / 255 darker on average than pixi-3d's own render;
  now 0.03 (whole view 3.0 -> 0.06). `fresnel: 'split-sum'` (option and property) restores the old weight. The arcade
  example has `__p.iblCompare()` for the comparison.
- Babylon: specular occlusion (the ambient texture's `seo`, horizon and bent-normal occlusion) now dims only the
  probe / environment part of the reflection, as Babylon applies it to its own environment term and as the three
  composite does; screen-space hits take the clear coat's and sheen's attenuation alone. Mirror-like reflections over
  an AO-mapped surface no longer show the AO map's grooves (the example's `?scene=ibl` spheres: 2306 hit pixels
  brighter by 35 / 255 on average). `FrameGraphReflectionsCompositeTask.hitMaterialScale = 1` restores the old
  weighting; new debug view `hitFactor`. The strip plugin packs both factors into velocity.z (new encoding; decode
  with `DECODE_SPECULAR_FACTORS_WGSL`'s `decodeSpecularFactors` / `decodeSpecularHitFactor`, or `decodeSpecularFactors()`
  on the CPU). Output without SSR hits on occluded pixels is unchanged up to 3 / 255 (the specular factor is now 9-bit).
- Screen-space reflections: a back-face depth layer (opt-in). `settings.backFaceDepth` on `ScreenSpaceReflectionsPass`
  (default `DEFAULT_BACK_FACE_DEPTH`, false; off with ray tracing when unset) renders the scene's back faces into a
  second depth target (`FrameGBuffer.backFaceDepth`, `FrameTextures.backDepth`; core option and setting
  `backFaceDepth`, input `backDepth`), so the march knows each visible object's depth extent: a ray inside an object
  is a hit, a ray behind it keeps marching. Without ray tracing it removes the fringe on a sphere's reflection in a
  mirror, the hairy crescent where a sphere meets a mirror floor, and most misses behind thin posts, and brings a
  car's floor reflection closer to a path tracer. Off by default because it raises flicker while the camera moves
  on some scenes; costs one depth-only draw of the scene (about 0.4-0.8 ms at 1080p) plus 0.2-0.4 ms of march.
- `hitRecursion` (core `ScreenSpaceReflectionsSettings`, three `ssr.settings.hitRecursion`, 0..1, default 0): a
  mirror seen in a mirror can show the other mirror's reflection instead of the probe. A re-shaded screen-space hit
  looks up what the camera saw in the same mirror last frame (through the reflection's virtual image and last frame's
  hit distance) and blends it over the probe lookup; one bounce deeper per frame. Needs `historySource` (last frame's
  final image) with `hitColor: 'history'`; core needs the new option `hitRecursion` and input `hitDistanceHistory`.
  Off by default: it raises flicker where it acts (the fed-back history carries last frame's noise).
- three: `ReflectionProbes.bake()` option `bounceLookup` (default false). `bounces` (default 2) needs the scene to look
  the probes up during the extra passes, but the probe node can only be built after a bake, so a first bake (and any
  re-bake that clears `scene.environmentNode` first, as `Reflections.bake()` does) repeated its first pass: the
  second bounce did nothing. With `bounceLookup: true` the bounce passes install `reflectionProbes(probes)` while they
  run when the scene has no environment node. It narrows the SSR-to-probe step on a glossy floor about four-fold
  (examples/ssr mirrorWall, floor roughness 0.3: 27.6 to 6.9 / 255) but raises Sponza's flicker 6.7 %, so it is off.
  No change by default.
- three: `HybridReflections.missEnvironmentRoughness` (a uniform, and the constructor option; composite options
  `missEnvironmentRoughness` / `missEnvironment`). Below this perceptual roughness, reflections no ray answered take
  three's PMREM of `scene.environment` along the unprojected reflection instead of the probes, so a near-mirror floor
  shows the environment where a path tracer does (studio stages: floor error 12-29 % lower). It also replaces whatever
  the probes held there besides the environment (off-screen objects, a room), and raised flicker on two scenes, so it
  is off (0). Set it before building the composites. No change by default.
- three: the drop-in `Reflections` follows an app that moves things (W123). `autoRefit` (default on): with
  `rayTracing`, `render()` refits the BVH each frame, rebuilding the top level only when a world matrix moved and
  re-posing a skinned or morphed mesh only when its bones or morph weights moved (`refit()` now keys each pose and
  gathers matrices without allocating; a still scene costs one matrix compare per mesh). `rebake` (opt-in): a watch over
  matrices, visibility, morph weights, lights and the environment re-captures the probes after a change, one probe at
  a time within `budgetMs` of CPU a frame, with no history reset (`requestBake()` by hand, `rebakeStats`).
  `antialias` (default `'off'`): `'upscaler'` / `'auto'` / `{ ratio, sharpness, maxAccumulation }` runs
  `@pmndrs/upscaler` (new optional peer, `^0.5.0`, loaded on demand; one warning when missing) after the composite,
  with the camera jittered for the G-buffer only; the frame-to-frame change at rest falls about five times on the
  quickstart for ~0.5 ms at 1080p, but the slow-orbit reading rises with TAA's lag, so it is not the default yet.
  `hitColor` (`'current'` default, `'final'`, `'lit'`): last frame's composite as the hit colour. `resetHistory()`
  covers the anti-aliasing. Exports `ReflectionsUpscaler`, `REFLECTIONS_UPSCALER_DEFAULTS` and the option types.
  A still scene renders as before; only moving meshes with ray tracing change (their traced reflections now follow).

- three: `HybridReflections.specularOcclusionFade` (a live uniform, and the `specularOcclusionFade` option; composite
  option of the same name). With an `ao` input, Lagarde's specular occlusion fades toward 1 below this perceptual
  roughness on pixels no ray answered (ray tracing off, capped rays), lifting the dark rims where a near-mirror floor
  meets an object. Default 0, off: against a path tracer those rims are mostly right (a car's underside, a lit cube's
  contact line), and the fade gave back most of the occlusion's gain on every scene measured. No change by default.
- Ray tracing follows skinned and morphed meshes (three adapter and core). `createRaytracerTraceProviderFromObjects`
  (and `Reflections` with `rayTracing`) traces every SkinnedMesh and every mesh with morph influences in its current
  pose, and `refit()` re-poses them: the CPU poses the vertices with three's own skinning and morph maths
  (`deformedVertices`, exported with `isDeforming`), core's new `RaytracerTraceProvider.setMeshPoses` refits their
  trees in place (@pmndrs/bvh's `refitLayoutToPose`) and patches the traced normals. About 0.5 ms of CPU per `refit()`
  for a 576-triangle character, 1.3 ms for two meshes of 4320; options `deforming` (which meshes; `false` traces the
  bind pose as before) and `poseEvery` (pose every n-th call). `refit()` now rebuilds the scene copy only when a world
  matrix changed. Call `refit()` each frame after `scene.updateMatrixWorld()`, as for moving objects.
- Traced hit shadows can follow three's `castShadow` (opt-in): `createRaytracerTraceProviderFromObjects(device, objects,
  { castShadow: true })` lets hit shadow rays pass meshes with `castShadow = false` (core: `BvhTraceInstance.castShadow`,
  `TRACE_SHADOW_CASTER_MASK`; providers may define `traceAnyShadow`, capability `anyHitShadow`). Off by default because it
  changes the traced lighting a little on some scenes (floors that don't cast); costs up to ~0.01 ms at 1080p. Core's
  `rayMasks` now defaults to on only when an instance doesn't cast.
- three: re-baking a probe set after `uninstallCubeArraySupport(renderer)` (which its docs ask for) no longer logs
  invalid-WGSL pipeline errors. The re-bake's captures compiled the probe lookup for the old cube-array bake while
  three, without the shim, declared the atlas as a 2D array; until the bake swaps the layout the lookup now adds
  nothing, then recompiles for the 2D array as before.
- Core denoise seam and three: `signalScale` (core `createReflectionDenoiseSeam` option and property,
  `DEFAULT_DENOISE_SIGNAL_SCALE` = 1) and `HybridReflections.denoiserSignalScale` (and the `denoiserSignalScale` option).
  The FFX reflection denoiser weighs samples by absolute radiance, so a sharp reflection of a bright emitter (a neon
  strip in a polished floor) is filtered toward its dark surroundings: 16 times the light reflected only 1.2 times
  brighter. Below 1 (e.g. 0.25 or 1/16) the denoiser filters the scaled signal and keeps such reflections, at the cost
  of more flicker on highlights, so the default is unchanged; ~0.1 ms at 1080p when not 1.
- Core and three (SSSR + the traced pass): `settings.hitLobeFilterMixedReproject` (`'off'` default, `'reflection'`,
  `'surface'`; also in `traceSettings`). With the lobe filter where hits mix (`hitLobeFilterMixed` below 1) it reads
  last frame's hit source where each sample's reflection (or surface) was last frame instead of at the same pixel,
  falling back to the same pixel off screen and at disocclusions. Same pixels at rest. It removed no measurable lag
  and `'reflection'` adds a little orbit flicker on a car's paint, so it stays off; with it on, the traced pass keeps
  `sourceHistory` (code, camera and hit distance per pixel) and costs about 0.1-0.3 ms at 1080p. Core exports
  `HitSourceReprojection`, `DEFAULT_HIT_SOURCE_REPROJECTION`, `HIT_SOURCE_HISTORY_FORMAT`.
- Core (every adapter): the screen-space tracer's cone hit colour (`hitColorFilter: 'cone'`, the default) no longer
  loses thin bright lights. Its colour pyramid dropped whole rows at odd mip sizes (from mip 3 at 960x540, mip 4 at
  1080p), so a neon strip or a lit edge reflected in a floor at roughness ~0.3 went nearly black; it now keeps 67 % of
  the path tracer's peak raw (2 % before), and the denoised output shows it (lost before). New setting
  `hitColorPyramidOddSizes: 'box' | 'exact'` (default `'box'`, area-weighted; `'exact'` is the previous pyramid).
  About +0.01-0.02 ms at 1080p.
- Ray tracing (core provider, three): traced hits now read more of their material per hit. Alpha-tested materials
  (three's `alphaTest`, with `map` alpha and `alphaMap`) let traced reflections and hit shadow rays through where three
  cuts them out, so leaves and cards no longer block like solid planes; roughness / metalness maps are read at the hit's
  uv instead of each map's average. Emissive maps can be too (`textures: { emissive: true }`, off by default: more
  flicker). Each has a switch in the provider's `textures` option (`alphaTest`, `alphaCone`, `roughnessMetalness`,
  `emissive`); `BvhTraceMaterial` gains `alphaCutoff`, `opacity`,
  `roughnessMetalnessTexture` and `emissiveTexture`. `textures: false` now gives each material its textures' averages
  (before, the base colour factor alone).
- Ray tracing (core provider): roughness / metalness maps at traced hits are stored at up to 512 texels a side by default
  (new `textures.dataMaxSize`; base colour and emissive keep `maxSize`, 1024). Sponza's texture arrays drop from 180 to
  121 MB with the same image; `dataMaxSize: 1024` restores the old size.
- three: with ray tracing on, traced hits lit by reflection probes read the probe nodes' own volume table instead of
  packing and uploading a copy of it every frame (one ~66 KB upload and ~40 us of CPU per frame saved; pixels unchanged).
- Babylon and pixi: the probe sets now use distance-based roughness by default, as three's `ReflectionProbes` does.
  A glossy probe lookup on a box-projected volume sharpens where the reflected surface is close.
  `BabylonProbeSetOptions` / `PixiProbeSetOptions` take `distanceRoughness` (default true) and `roughnessLerp` (default
  false). Core's `ProbeSet` keeps both off by default.
- three: lit materials lit by `reflectionProbes()` walk the probe volumes once per pixel for both their reflection and
  their diffuse probe light (same pixels; core's new `probeLookupPairFunctionWgsl`), and the probe table is re-packed
  and uploaded only when a probe or the set changed (`ReflectionProbes.version` / `updateVersion()`): about 0.12 ms of
  CPU and 130 KB of uploads less per frame.
- Core and three (the traced pass; Babylon and pixi have no traced pass): lobe occlusion at traced hits,
  `traceSettings.hitLobeOcclusionRays` (default 2, on whenever ray tracing is; core `DEFAULT_HIT_LOBE_OCCLUSION_RAYS`)
  and `hitLobeOcclusionLength` (default 0.3 x the hit's camera distance): short visibility rays over a traced hit's own
  specular lobe, on a fixed pattern (no noise), darken the lobe's probe light where nearby geometry blocks it (the floor
  under a car, inside a wheel). **A default change for ray-traced frames:** the floor under carConcept's body reads
  7.3 instead of 22.3 (path tracer 3.4); about +0.5-0.7 ms at 1080p on carConcept, a few % more orbit flicker on a
  wheel's reflection (the darker contrast). Pass `hitLobeOcclusionRays: 0` for the previous frame.
- three: `HybridReflections.hitMaterialScale` (a uniform, default 0; the composite's `hitMaterialScale` option). At 1,
  screen-space and traced hits are scaled like three's own environment term: by Lagarde's specular occlusion from the
  material's AO map (`aoMap` x `aoMapIntensity`, or `aoNode`) and, for a material with its own `envMap`, by
  `envMapIntensity` (the G-buffer's `specular.a` over `scene.environmentIntensity`, at most 1). Off by default:
  output unchanged.
- Probes: oriented boxes. three: `ReflectionProbe.oriented` (default false) turns a probe's influence and projection
  boxes, its blend and both offsets with the probe's world rotation, so a probe fits a turned room or a part of a
  turned car; the captures stay world-aligned, and `ReflectionProbesHelper` draws the turned boxes. Babylon:
  `BabylonProbe.rotation` (a quaternion). Core: `ProbeVolume.rotation`; the volume table takes 6 rows per volume (was 5;
  `PROBE_ROWS_PER_VOLUME`), row 5 the rotation. Axis-aligned probes render as before, bit for bit, at the same cost.
- three: a material that samples the probes and binds more textures (or samplers) per stage than the device allows now
  gets one console warning naming it, the count, how many are probe atlases, the limit and the fix
  (`reflectionsRequiredLimits(adapter)`, or fewer probe sizes), when three builds it and before WebGPU rejects its
  pipeline. It replaces the bake's warning at three or more probe sizes, which also fired when everything fit.

## 0.1.0

First stable release (npm dist-tag `latest`), with the examples set. Changes since 0.1.0-alpha.0:

- Babylon: `probeIrradiance(material, probes)`, a PBR material plugin that lights the material's diffuse
  image-based lighting from a `BabylonProbeSet` per pixel (bounce light, as three's materials get from
  `scene.environmentNode`). `BabylonProbeSet.bake()` now captures with the set disabled. `engines/babylon` uses it.
- `minTraversalOccupancy` defaults to 0 (was 4, FFX's early exit) in core, so in three, r3f and pixi too: every glossy
  ray marches to its end. The exit made a still frame trace differently every dispatch; 0 lowers rest flicker
  (quickstart 0.31 -> 0.25 % of px, engines/three 0.0080 -> 0.0074 / 255) for intersect +0.05-0.14 ms at 1080p.
  Pass `settings: { minTraversalOccupancy: 4 }` for the old behaviour.
- Babylon: `ScreenSpaceReflections` defaults `minTraversalOccupancy` to 0, so a still view is bit-identical from frame
  to frame (the early exit made glossy rays end differently every dispatch; no denoiser hides it there).
- Ray-traced hits sample the material's base colour texture at the hit (was the texture's average colour, which
  showed as flat grey shapes where a fallback ray hit a textured surface). Read once from each readable sRGB colour
  map (at most 1024 px a side, at most 4 texture arrays; the storage-buffer count is unchanged). The new provider
  option `textures: false | { maxSize, maxBuckets, cone }` controls it; `false` restores the averages. The default
  `cone` (0.05) reads textures slightly soft, which keeps the rest flicker where it was.
- Babylon: `BabylonProbe` takes `originOffset` and `projectionOffset` (as three's `ReflectionProbe`), and
  `ScreenSpaceReflections` honours `settings.frameIndex` instead of overwriting it.
- webpack 5 and Next.js build an app that does not install the optional `@pmndrs/raytracer` / `@pmndrs/bvh`
  (a warning instead of a failed build). Tested: webpack 5 with and without them, Vite 6 and esbuild without them.
- `Reflections.create` takes `gbufferOptions` (e.g. a render size below the canvas, for an upscaler after the
  composite) and `timestamps` (per-pass GPU ms through `reflections.ssr.readTimings()`), passed to the pass.
- `applyReflectionsPreset(reflections, name)` takes a `Reflections` and rebuilds it when the preset changes the
  reflection resolution (no "rebuild your composites" warning); `{ ssr, hybrid }` works as before.
- The examples: a catalog of pages, one per feature and one per engine, each with what it shows, what to try
  and a compare switch (`examples/catalog.ts`, the gallery at `/examples/`).

## 0.1.0-alpha.0

First release (npm dist-tag `alpha`).

Reflections for WebGPU: box-projected, prefiltered reflection probes, stochastic screen-space reflections
(a WGSL port of FidelityFX SSSR) and an optional ray-traced fallback for what the screen can't see,
composed into one hybrid with a temporal denoise seam.

- `@pmndrs/reflections/three` (also `.`): the three.js `WebGPURenderer` adapter (three >= 0.187).
  `Reflections.create(renderer, scene, options)` wires the G-buffer, screen-space reflections, probes,
  ray tracing (optional), a denoiser (optional) and the composite; `createReflectionsRenderer()` builds a
  renderer with the device limits the passes want. A plain `new WebGPURenderer()` works too: with
  WebGPU's default 32 colour bytes per sample the lit image is rendered in a second pass (one warning).
- `@pmndrs/reflections/core`: the engine-agnostic WGSL passes on a bare `GPUDevice`.
- `@pmndrs/reflections/babylon` (Babylon.js `WebGPUEngine`, >= 9.35) and `@pmndrs/reflections/pixi`
  (PixiJS v8 `WebGPURenderer`, >= 8.22): experimental adapters.
- Optional peers: `three`, `@babylonjs/core`, `pixi.js` (the engine you use); `@pmndrs/raytracer` and
  `@pmndrs/bvh` ^0.1.0 for ray tracing (install both). A denoiser is not bundled: `denoiser` ^2.0.0
  (`denoiser/ffx`) plugs into the denoise seam.
- ESM only, WebGPU only.
