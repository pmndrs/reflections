// Screen-space reflections for a three.js WebGPURenderer: the frame-contract G-buffer
// (../frame/FrameGBuffer.ts) followed by core's tracer (@pmndrs/reflections-core, sssr/), on the
// renderer's own GPUDevice. The adapter does no tracing maths of its own: it maps the frame onto
// the core inputs (`screenSpaceInputsFromFrame`) and dispatches; core writes its outputs straight into
// three-owned textures (W128, D606: created with them as its `outputs`), so TSL samples them without a copy.
//
//   const ssr = new ScreenSpaceReflectionsPass(renderer);
//   ssr.render(scene, camera);             // once per frame: G-buffer + trace
//   texture(ssr.radiance), texture(ssr.confidence), texture(ssr.hitDistance)  // in any TSL graph
//
// See ./composite.ts for the hybrid composite (SSR -> probes by coverage -> environment).
//
// Ray-traced fallback (SPEC section 4; off unless `trace` is given, D51): core's
// `createTracedReflections` runs right after the tracer in the same encoder, over its miss list,
// through a TraceProvider (../trace/RaytracerTraceProvider.ts: core's @pmndrs/raytracer provider). Traced hits
// overwrite radiance / hit distance / confidence (1) in the same textures, so the composite and the
// denoise seam see one signal; `source` says which pixels the traced pass touched.
import * as THREE from 'three/webgpu';
import { uniform } from 'three/tsl';
import {
  createClearcoatFrame, createHalfResolutionFrame, createScreenSpaceReflections, createTracedReflections, raytracerHitShading, halfResolutionSize, isReflectionsPresetName, PassTimer, REFLECTION_PRESET_NAMES, reflectionsPreset, screenSpaceInputsFromFrame,
  type ClearcoatFrame, type FrameInputs, type ReflectionResolution, type ReflectionsPresetName, type HalfResolutionFrame, type HitLights, type ScreenSpaceReflections as CoreTracer,
  type ScreenSpaceReflectionsSettings, type RaytracerHitShading, type ScreenSpaceVariant, type TraceProvider, type TracedReflections,
  type TracedReflectionsSettings, type TracedReflectionsStats,
} from '@pmndrs/reflections-core';
import { FrameGBuffer, getDevice, getGPUTexture, type FrameGBufferOptions } from '../frame/FrameGBuffer';
import type { ReflectionProbes } from '../probes/ReflectionProbes';
import { reflectionProbesTableBuffer } from '../probes/ReflectionProbesNode';
import { ThreeHitShading, sceneLightingProbes } from '../trace/hitShading';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;

/**
 * The pass's settings: core's tracer settings plus where the reflections run (W75, plan X5).
 */
export interface ScreenSpaceReflectionsPassSettings extends ScreenSpaceReflectionsSettings {
  /**
   * W75 (plan X5, D5080): the resolution the tracer, the ray-traced pass and (through
   * `HybridReflections`) the denoiser run at. 'full' (default): the G-buffer's size. 'half':
   * ceil(w / 2) x ceil(h / 2), from a half-size frame point-sampled at one pixel per 2x2 quad (core
   * `createHalfResolutionFrame`); `HybridReflections` denoises there and upsamples the residual
   * (`denoised - probeEnv`) with a joint bilateral filter (core `createReflectionUpsample`). The
   * pass's `radiance` / `hitDistance` / `confidence` / `source` are then half size. Composites are
   * built for one mode: after a change, rebuild them (`hybrid.rebuild()` and your `composite()` calls).
   */
  reflectionResolution?: ReflectionResolution;
  // W75's `halfResMinRoughness` (X5 step 2: a full-res mirror path under half res) was removed by W76:
  // it restored mirror sharpness but doubled orbit flicker at full res's cost (D5084).
  /**
   * W78 (X3 phase B, D5140): the tracer also writes each pixel's sample direction and pdf (core
   * `options.sampleDirection`, `tracer.outputs.sampleDirection`), for a denoiser that weights
   * samples by BRDF / pdf (`HybridReflections.denoiserSampleDirection`, FFX `brdfWeights`). Taken at
   * the tracer's creation: a flip rebuilds the tracer (history drops). Full resolution only (the
   * half-res path doesn't hand it on). Default false.
   */
  sampleDirection?: boolean;
  /**
   * W121 (T11, D5940): the back-face depth layer. The G-buffer also renders the scene's back faces' depth (one
   * more depth-only draw of the scene, `FrameGBuffer.backFaceDepth`) and the march uses it (core
   * `backFaceDepth`): a ray inside an object is a hit, a ray behind it marches on, where today's thickness test
   * takes a guess. Unset: {@link DEFAULT_BACK_FACE_DEPTH} without ray tracing, off with it (the traced pass
   * answers those rays). Taken at the tracer's creation: a flip rebuilds the tracer (history drops).
   */
  backFaceDepth?: boolean;
}

/**
 * W121 (T11, D5940): `settings.backFaceDepth` when unset and ray tracing is off (with ray tracing: off). False: the
 * layer sharpens silhouettes and contacts without RT (a sphere's fringe in a mirror 102 -> 24 px, carConcept's floor
 * reflection MAD 32.0 -> 29.9 vs a path tracer) but raises orbit flicker where its hits come and go (plateFloor
 * under the plate +93 %, carConcept's wheel +19 %), and costs a depth-only scene draw (+0.4-0.8 ms at 1080p) plus
 * +0.2-0.4 ms of march.
 */
export const DEFAULT_BACK_FACE_DEPTH = false;

export interface ScreenSpaceReflectionsPassOptions {
  /** Share an existing G-buffer (it must be rendered by this pass's `render()`, or by you before `trace()`). Default: a new one. */
  gbuffer?: FrameGBuffer;
  /** Options for the G-buffer this pass creates. `lit` defaults to 'auto' (the composite needs it). */
  gbufferOptions?: FrameGBufferOptions;
  /**
   * Use the subgroup variant when the device has the `subgroups` feature (three requests every
   * feature the adapter offers unless the app passes its own device). `false` forces the
   * workgroup-memory variant. Default true.
   */
  subgroups?: boolean;
  /** Allocate core's miss list (for a ray-traced pass or the miss debug view). Default false; `trace` implies it. */
  missList?: boolean;
  /** Per-pass GPU timestamps (`readTimings()`); needs 'timestamp-query'. Default false. */
  timestamps?: boolean;
  /** Tracer settings (perceptual `roughnessThreshold`, default 0.447). `fallbackColor` is forced to black, see `radiance`. */
  settings?: ScreenSpaceReflectionsPassSettings;
  /**
   * W77: start from a named preset's tracer settings (core `REFLECTION_PRESETS`; 'performance' =
   * `reflectionResolution: 'half'`); `settings` win key by key. Pass the same preset to
   * `HybridReflections` for its denoiser part. At runtime: `applyReflectionsPreset()`. An unknown name
   * warns once and is ignored.
   */
  preset?: ReflectionsPresetName;
  /** Trace rays for the screen-space misses. Off unless given (D51). */
  trace?: ScreenSpaceTraceOptions;
}

export interface ScreenSpaceTraceOptions {
  /** The BVH walk, e.g. `(await createRaytracerTraceProviderFromObjects(pass.device, meshes)).provider`. */
  provider: TraceProvider;
  /**
   * Environment the hit shading lights hits with (an equirect 2-D texture or a CubeTexture).
   * Default: the scene's `environment` at `render()`; black if none.
   */
  environment?: THREE.Texture | null;
  /** Default: the scene's `environmentIntensity` at `render()` (1 if `trace()` is called directly). */
  environmentIntensity?: number;
  /**
   * Reflection probes the hit shading lights hits with (the lookup at the hit along N at roughness
   * 1, the environment slot for the rest; D901), instead of the environment's hemisphere mean.
   * Default: the scene's, when `scene.environmentNode` is `reflectionProbes(probes)` at `render()`
   * (what three lights the same surfaces with on screen). null: always the environment.
   */
  probes?: ReflectionProbes | null;
  /**
   * Light traced hits with the scene's visible directional and hemisphere lights too (Lambert; up
   * to 4 + 2), gathered at `render()`. Directional lights are shadowed by one ray each through the
   * provider (`settings.hitShadows`, default on; every traced mesh casts, `castShadow` is not read);
   * hemisphere lights and the environment are not. Default true.
   */
  lights?: boolean;
  /** Ray budget, length cap, origin offset, on-screen reuse, hit shadows. */
  settings?: TracedReflectionsSettings;
  /**
   * W82 (T70, D5201): shade traced hits with `@pmndrs/raytracer`'s one bounce (`rtShade`: emission + light samples with
   * a shadow ray each, through its diffuse + GGX BSDF) instead of the probe / environment lookup. Opt-in: the default
   * stays the probes. Needs the provider from `createRaytracerTraceProviderFromObjects` (`capabilities.hitShade`; it binds
   * 7 storage buffers with the packed scene copy, D5450, so WebGPU's default 8 suffice); with another provider it warns once
   * and the probes shade. Stochastic (one light sample per hit per frame): meant for a denoised frame. `true` = 1 sample;
   * `{ samples }` = more. The on-screen re-shade (`settings.hitShading`) keeps the probes either way.
   */
  raytracerHitShading?: boolean | { samples?: number };
}

const make = (name: string, w: number, h: number, type: THREE.TextureDataType, format: THREE.AnyPixelFormat) => {
  const t = new THREE.StorageTexture(w, h);
  t.name = name;
  t.type = type;
  t.format = format;
  t.minFilter = t.magFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  return t;
};

/**
 * Screen-space reflections on any three scene. Each `render()` renders the G-buffer and traces on the
 * renderer's device (plus rays for the misses with `trace`) into {@link radiance}, {@link hitDistance}
 * and {@link confidence} (core's outputs are these textures, W128).
 */
export class ScreenSpaceReflectionsPass {
  readonly renderer: THREE.WebGPURenderer;
  readonly gbuffer: FrameGBuffer;
  /** Tracer settings, read every frame. */
  settings: ScreenSpaceReflectionsPassSettings;
  /**
   * W77: the settings the app passed at construction (without the preset): `applyReflectionsPreset`
   * returns every key a preset names to these, then to the package defaults, before applying one.
   */
  readonly presetBase: Readonly<ScreenSpaceReflectionsPassSettings>;
  /**
   * rgba16float. rgb: confidence x hit radiance (the tracer's fallback is black, so a miss is 0 and
   * the composite adds its own probe / environment term for `1 - confidence`); w: world ray length.
   * Rough pixels (above the threshold) and the background are 0. Traced hits: the shaded hit.
   */
  readonly radiance: THREE.StorageTexture;
  /** r32float: world hit distance, 0 where nothing was hit (the denoiser seam's convention). */
  readonly hitDistance: THREE.StorageTexture;
  /** r32float: hit confidence in [0, 1]; 0 for misses, rough pixels and the background; 1 where a traced ray hit. */
  readonly confidence: THREE.StorageTexture;
  /**
   * r32float: what the ray-traced pass did per pixel (core `RT_SOURCE`): 0 untouched, 1 traced
   * hit, 2 traced miss, 3 capped (kept the screen-space result), 4 traced hit shaded from the
   * on-screen colour. All 0 without `trace` or with `rayTracing` off.
   */
  readonly source: THREE.StorageTexture;
  /** Trace rays for the misses (only does something with `options.trace`). */
  rayTracing: boolean;
  /**
   * W132 (T31, D6161): trace the clear coat's own lobe too: a second screen-space tracer (and, with `rayTracing`, a second
   * ray-traced pass over its misses) on a frame whose normal / roughness are the coat's (core `createClearcoatFrame`),
   * coats up to {@link clearcoatMaxRoughness} only, hits coloured as the frame shows them (`hitShading: 'off'`). Writes
   * {@link coatRadiance} / {@link coatConfidence}; the composite reads them with `clearcoatReflection` 3 ('trace').
   * Needs the G-buffer's `clearcoat` target; full resolution only. Default false.
   */
  clearcoatTrace = false;
  /** W132: the coat trace's perceptual roughness cut-off (rougher coats get no coat ray). Default 0.2. */
  clearcoatMaxRoughness = 0.2;
  /** W132: the coat trace's radiance (rgba16float, confidence x hit, w ray length); 0 where no coat ray ran. */
  readonly coatRadiance: THREE.StorageTexture;
  /** W132: the coat trace's confidence (r32float). */
  readonly coatConfidence: THREE.StorageTexture;
  /** W132: the coat trace's hit distance (r32float, 0 = none). */
  readonly coatHitDistance: THREE.StorageTexture;
  /**
   * Ray-traced pass settings, read every frame (core `TracedReflectionsSettings`; its defaults apply, e.g. lobe
   * occlusion at traced hits, `hitLobeOcclusionRays` 2, on since W117: set 0 to turn it off).
   */
  traceSettings: TracedReflectionsSettings;
  /** Camera of the last `render()`, for composites that rebuild world positions from depth. */
  readonly uniforms = {
    projectionInverse: uniform(new THREE.Matrix4()),
    cameraWorld: uniform(new THREE.Matrix4()),
    cameraPosition: uniform(new THREE.Vector3()),
    /** projection x view of the traced frame (the composite projects hits for the screen-edge fade, W22). */
    viewProjection: uniform(new THREE.Matrix4()),
  };
  /**
   * With `settings.hitColor = 'history'`: the texture holding last frame's image (rgba16float,
   * render size), e.g. a render target the app draws the composite's `final` into after each frame,
   * so a mirror seen in a mirror shows its own reflection (one bounce deeper per frame). Null
   * (default): the G-buffer's `lit` target of the previous frame (three's lighting with its
   * specular IBL, without our SSR). The first 'history' frame, the frame after `resetHistory()` and
   * the frame after a change of `hitColor` or of this texture use this frame's scene colour instead.
   */
  historySource: THREE.Texture | null = null;
  /**
   * W85 (T36): last frame's reflection variance (r32float, the denoiser's `variance`), for variance-guided tracing
   * (`settings.temporalVarianceGuidedTracing` / `varianceThreshold`). `HybridReflections.denoiserVariance` sets it
   * after each denoise; an app with its own denoiser can set it directly. Null: no variance, no extra rays.
   */
  variance: GPUTexture | null = null;
  private history: GPUTexture | null = null;
  private historyValid = false;
  /** What last frame's history came from (null: hitColor 'current'); a change invalidates it. */
  private historyKey: THREE.Texture | 'lit' | null = null;
  private readonly ownsGBuffer: boolean;
  private readonly options: ScreenSpaceReflectionsPassOptions;
  private core: CoreTracer | null = null;
  private rt: TracedReflections | null = null;
  private hitShading: ThreeHitShading | null = null;
  /** W82: the raytracer's hit shading for the traced pass, while `trace.raytracerHitShading` is on (and the provider can). */
  private rtShade: RaytracerHitShading | null = null;
  private rtShadeKey = '';
  private rtShadeWarned = false;
  /** W89 (D5451): the traced pass could not be built for this provider / hit shading (device limits): no retry each frame. */
  private traceFailed: { provider: TraceProvider; shading: unknown; rtShade: string } | null = null;
  private traceWarned = false;
  private _traceError: string | null = null;
  private sceneEnvironment: THREE.Texture | null = null;
  private sceneProbes: ReflectionProbes | null = null;
  private sceneEnvironmentIntensity = 1;
  private sceneLights: HitLights = {};
  private blackEnvironment: THREE.DataTexture | null = null;
  private sourceDirty = false;
  /** The core tracer binds last frame's hit source (W52, D3641): only while `settings.hitLobeFilterMixed` < 1 with `trace`. */
  private coreHitSource = false;
  /** W124 (T15): the tracer binds last frame's hit distance for `settings.hitRecursion`. */
  private coreRecursion = false;
  private coreSample = false;
  private coreBackFace = false;
  private traceOptions: ScreenSpaceTraceOptions | null;
  /** W75: the half-res frame (made on the first 'half' frame) and the frame the last trace ran on. */
  private half: HalfResolutionFrame | null = null;
  private halfTimer: PassTimer | null = null;
  private halfTimerDone: (() => void) | undefined;
  private lastTraceFrame: FrameInputs | null = null;
  private latchedMode: 'full' | 'half' = 'full';
  /** W132: the coat trace's frame builder, tracer and traced pass (made on the first coat frame). */
  private coatFrame: ClearcoatFrame | null = null;
  private coatCore: CoreTracer | null = null;
  private coatRt: TracedReflections | null = null;
  private coatRan = false;
  private coatShading: unknown = null;

  constructor(renderer: THREE.WebGPURenderer, options: ScreenSpaceReflectionsPassOptions = {}) {
    this.renderer = renderer;
    this.options = options;
    this.traceOptions = options.trace ? { ...options.trace } : null;
    this.ownsGBuffer = !options.gbuffer;
    this.gbuffer = options.gbuffer ?? new FrameGBuffer(renderer, { lit: 'auto', ...options.gbufferOptions });
    // W77: the app's own settings are the base a runtime preset change rebuilds from (presetBase)
    this.presetBase = Object.freeze({ ...options.settings });
    let preset = options.preset;
    if (preset !== undefined && !isReflectionsPresetName(preset)) {
      console.warn(`ScreenSpaceReflectionsPass: unknown preset '${String(preset)}' (${REFLECTION_PRESET_NAMES.join(', ')}); ignored`);
      preset = undefined;
    }
    this.settings = preset ? { ...reflectionsPreset(preset, { tracer: options.settings }).tracer } : { ...options.settings };
    const { width: w, height: h } = this.gbuffer;
    this.radiance = make('ssr radiance', w, h, THREE.HalfFloatType, THREE.RGBAFormat);
    this.hitDistance = make('ssr hit distance', w, h, THREE.FloatType, THREE.RedFormat);
    this.confidence = make('ssr confidence', w, h, THREE.FloatType, THREE.RedFormat);
    this.source = make('ssr rt source', w, h, THREE.FloatType, THREE.RedFormat);
    this.coatRadiance = make('ssr coat radiance', w, h, THREE.HalfFloatType, THREE.RGBAFormat);
    this.coatConfidence = make('ssr coat confidence', w, h, THREE.FloatType, THREE.RedFormat);
    this.coatHitDistance = make('ssr coat hit distance', w, h, THREE.FloatType, THREE.RedFormat);
    this.rayTracing = !!options.trace;
    this.traceSettings = { ...options.trace?.settings };
  }

  /** The core tracer (lists, counters, pyramid, miss list); recreated on resize, null before the first frame. */
  get tracer(): CoreTracer | null { return this.core; }
  /** The core ray-traced pass (null without `trace`, or before the first frame, or when it can't run here: `traceError`). */
  get traced(): TracedReflections | null { return this.rt; }
  /**
   * W89 (D5451): why the ray-traced pass is not running although a provider is attached (e.g. the device allows fewer
   * storage buffers per shader stage than the provider + hit shading need), or null. Screen space + probes go on without
   * it; one console warning says so. Cleared by `setTraceProvider` / `setRaytracerHitShading`.
   */
  get traceError(): string | null { return this._traceError; }
  /** What traced hits are lit with this frame: the probes at the hit (D901) or the environment mean; null before the first traced frame. */
  get hitShadingSource(): 'probes' | 'environment' | null { return this.rt && this.hitShading ? this.hitShading.kind : null; }
  get device(): GPUDevice { return getDevice(this.renderer); }
  /**
   * W75: the frame the last trace ran on: the G-buffer's frame, or with `reflectionResolution: 'half'`
   * its half-size point-sampled copy (what the denoise seam must be given). Null before the first trace.
   */
  get traceFrame(): FrameInputs | null { return this.lastTraceFrame; }
  /** W75: the resolution the last trace ran at (latched by `trace()`, not read from the settings). */
  get resolution(): 'full' | 'half' { return this.latchedMode; }
  /**
   * W75: the mode the last trace ran in, latched once per `trace()`: 'full' or 'half'.
   * `HybridReflections.update()` follows it, so a setting changed between `render()` and `update()`
   * takes effect on the next frame.
   */
  get traceMode(): 'full' | 'half' { return this.latchedMode; }
  /** Per-pass GPU timestamps were asked for (`options.timestamps`). */
  get timestamps(): boolean { return this.options.timestamps ?? false; }
  /** 'subgroups' or 'workgroup' once the first frame ran. */
  get variant(): ScreenSpaceVariant | null { return this.core?.variant ?? null; }

  /** Debug counts of the last traced frame (rays traced, capped, hits, misses). Null without `trace`. */
  readTraceStats(): Promise<TracedReflectionsStats | null> { return this.rt ? this.rt.readStats() : Promise.resolve(null); }

  /** W82 (T70): turn `trace.raytracerHitShading` on / off (or change its sample count) after attaching a provider; recompiles the traced pass on the next frame. No-op without a provider. */
  setRaytracerHitShading(on: boolean | { samples?: number }): void {
    if (this.traceOptions) this.traceOptions = { ...this.traceOptions, raytracerHitShading: on };
    this.traceFailed = null; this._traceError = null;
  }

  /**
   * Attach, swap (new scene) or detach (null) the trace provider; keeps the other `trace` options.
   * Rebuilds the traced pass on the next frame. Attaching turns `rayTracing` on.
   */
  setTraceProvider(provider: TraceProvider | null) {
    this.rt?.destroy();
    this.rt = null;
    this.traceFailed = null; this._traceError = null;
    if (!provider) { this.traceOptions = null; this.rayTracing = false; return; }
    this.traceOptions = { ...this.traceOptions, provider };
    this.rayTracing = true;
    // the tracer needs its miss list: recreate it on the next frame if it was made without one
    if (this.core && !this.core.outputs.missList) { this.core.destroy(); this.core = null; }
  }

  /**
   * Render the G-buffer and trace. Returns the frame's contract inputs. With a jittered camera
   * (TAA), pass the jitter and the unjittered `projection` (FrameGBuffer.render, D405).
   */
  render(scene: THREE.Scene, camera: THREE.Camera, opts: { jitter?: readonly [number, number]; projection?: ArrayLike<number> } = {}): FrameInputs {
    this.sceneEnvironment = scene.environment;
    this.sceneEnvironmentIntensity = scene.environmentIntensity ?? 1;
    this.sceneProbes = sceneLightingProbes(scene);
    if (this.traceOptions && this.traceOptions.lights !== false) this.sceneLights = ScreenSpaceReflectionsPass.gatherLights(scene);
    this.gbuffer.backFaceDepth = this.backFaceDepthActive(); // W121 (T11, D5940): one more depth-only draw when on
    const frame = this.gbuffer.render(scene, camera, opts);
    this.trace(frame, camera);
    return frame;
  }

  /** Trace a frame the G-buffer already rendered (when you call `gbuffer.render()` yourself). */
  trace(fullFrame: FrameInputs, camera: THREE.Camera) {
    const device = this.device;
    // W75 (X5): 'half' traces a point-sampled half-size copy of the frame
    // latched once per frame (review fix 5): the settings are read here and nowhere else this frame
    const half = (this.settings.reflectionResolution ?? 'full') === 'half';
    this.latchedMode = half ? 'half' : 'full';
    const [tw, th] = half ? halfResolutionSize(fullFrame.width, fullFrame.height) : [fullFrame.width, fullFrame.height];
    this.ensure(tw, th, fullFrame.conventions.depthInverted);
    const core = this.core!;
    const size = [tw, th];
    const cmd = device.createCommandEncoder({ label: 'ssr (three)' });
    let frame = fullFrame;
    if (half) {
      if (this.timestamps && !this.halfTimer && PassTimer.supported(device)) this.halfTimer = new PassTimer(device, 2);
      this.half ??= createHalfResolutionFrame(device, { timestampWrites: () => this.halfTimer?.pass('half-res sample') });
      this.halfTimer?.begin();
      frame = this.half.build(cmd, fullFrame);
      this.halfTimerDone = this.halfTimer?.end(cmd);
    } else if (this.half) { this.half.destroy(); this.half = null; }
    this.lastTraceFrame = frame;
    // Hit colour from last frame (D69): an app texture is copied before the trace (it still holds
    // last frame's image); the G-buffer's lit target after it (it already holds this frame's).
    const wantHistory = this.settings.hitColor === 'history';
    const appHistory = this.historySource ? this.gpu(this.historySource) : undefined;
    const source = wantHistory ? (appHistory ? (half ? this.half!.sample(cmd, appHistory) : appHistory) : frame.textures.lit) : undefined;
    if (wantHistory && !source) throw new Error("ScreenSpaceReflectionsPass: hitColor 'history' needs historySource or the G-buffer's lit target");
    const history = source ? this.historyTexture(source.format, tw, th) : undefined;
    // Valid only if the previous frame ran in the same mode from the same source and nothing reset
    // it. The app texture is valid from the frame after the first one (the app draws it after each
    // frame); the copy below never makes the frame that does it valid.
    const key = !wantHistory ? null : this.historySource ?? 'lit';
    if (key !== this.historyKey) this.historyValid = false;
    this.historyKey = key;
    const useHistory = !!history && this.historyValid;
    if (source && this.historySource) cmd.copyTextureToTexture({ texture: source }, { texture: history! }, size);
    // the re-shade's radiance along a hit's reflected ray (W44, D3540) and the traced hits' shading: one group 3
    const hitShadingBindGroup = this.hitShadingGroup();
    // W52 (D3641): last frame's hit source for the lobe filter where hits mix; the traced pass's own
    // texture still holds it (its dispatch below clears it first); W115 (T13, D5820): its source history once it
    // has one (the code with each pixel's camera distance, for the reprojection's disocclusion test)
    const hitSource = this.coreHitSource && this.rt && this.rayTracing ? this.rt.sourceHistory ?? this.rt.source : undefined;
    // W124 (T15, D6000): the mirror-in-mirror recursion reads last frame's final image (the app's historySource;
    // three's lit target has no reflections in it) and last frame's hit distance (this.hitDistance, copied below)
    const hitDistanceHistory = this.coreRecursion && useHistory && this.historySource ? this.gpu(this.hitDistance) : undefined;
    const inputs = screenSpaceInputsFromFrame(frame, core, { history: useHistory ? history : undefined, hitShadingBindGroup, hitSource, variance: this.variance ?? undefined, hitDistanceHistory });
    const hitShading = this.settings.hitShading ?? 'reshade';
    // W74 (X4, D5060): tracedMissRate 'half' needs the traced pass's fill this frame. traceSettings wins, then
    // settings (review fix 3: either place works); both passes get the same value.
    const tracing = !!this.rt && this.rayTracing;
    const wantHalf = tracing && (this.traceSettings.tracedMissRate ?? this.settings.tracedMissRate) === 'half';
    // review fix 4: 'full' until the fill's pipelines (compiled asynchronously) are ready
    if (wantHalf && !this.rt!.halfRateReady) this.rt!.prepareHalfRate().catch((e) => console.error(e));
    const halfRate = wantHalf && this.rt!.halfRateReady;
    const halfRateMin = this.traceSettings.tracedHalfRateMinRoughness ?? this.settings.tracedHalfRateMinRoughness;
    const out = core.dispatch(cmd, inputs, {
      frameIndex: frame.frameIndex, ...this.settings, hitColor: useHistory ? 'history' : 'current', fallbackColor: [0, 0, 0],
      backFaceDepth: this.coreBackFace && this.backFaceDepthActive(), // W121: needs frame.textures.backDepth too
      // W73 (D5043): rayReuse 'ratio' leaves the traced pass's pixels to it; W76: also the ray-tracing defaults (an unset thickness 'relative' 0.02)
      missesTraced: tracing,
      tracedMissRate: halfRate ? 'half' : 'full', tracedHalfRateMinRoughness: halfRateMin,
    });
    if (this.rt && tracing) {
      // traced misses take black like the tracer's fallback: the composite adds probes /
      // environment for 1 - confidence, exactly the term three's lit image already has
      if (this.rtShade) this.rtShade.setFrame(frame.frameIndex);
      this.rt.dispatch(cmd, { tracer: core, inputs, hitShadingBindGroup: this.rtShade?.bindGroup ?? hitShadingBindGroup }, { ...this.traceSettings, hitColor: useHistory ? 'history' : 'current', hitShading, hitLobeFilter: this.traceSettings.hitLobeFilter ?? this.settings.hitLobeFilter, hitShadeOcclusion: this.traceSettings.hitShadeOcclusion ?? this.settings.hitShadeOcclusion,
        hitLobeFilterMixed: this.traceSettings.hitLobeFilterMixed ?? this.settings.hitLobeFilterMixed,
        hitLobeFilterMixedReproject: this.traceSettings.hitLobeFilterMixedReproject ?? this.settings.hitLobeFilterMixedReproject, // W115 (T13, D5820)
        roughnessThreshold: this.settings.roughnessThreshold, fallbackColor: [0, 0, 0],
        tracedMissRate: halfRate ? 'half' : 'full', tracedHalfRateMinRoughness: halfRateMin });
        // W72 (D5021) / W76: the traced lobe filter follows the lobe split the tracer ran (core takes it from `outputs.settings`)
      // W128 (T46, D606): the traced pass writes `source` itself (created with it as its output)
      this.sourceDirty = true;
    } else if (this.sourceDirty) {
      cmd.beginRenderPass({ colorAttachments: [{ view: this.gpu(this.source).createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }).end();
      this.sourceDirty = false;
    }
    // W132 (T31, D6161): the clear coat's own lobe, before the history copy below (its hits read last frame's too)
    this.traceCoat(cmd, frame, half, useHistory ? history : undefined, hitShadingBindGroup, tracing);
    // after the traced pass read it: this frame's lit image becomes next frame's history
    if (source && !this.historySource) cmd.copyTextureToTexture({ texture: source }, { texture: history! }, size);
    // next frame's history: the lit copy above, or the app texture drawn after this frame
    this.historyValid = !!source;
    // W128 (T46, D606): core wrote radiance and confidence into this pass's textures (created with them as its outputs);
    // hit distance too, except under hitRecursion, whose intersect reads last frame's from this.hitDistance: copied after
    if (out.hitDistance !== this.gpu(this.hitDistance)) cmd.copyTextureToTexture({ texture: out.hitDistance }, { texture: this.gpu(this.hitDistance) }, size);
    device.queue.submit([cmd.finish()]);

    const cam = camera as THREE.PerspectiveCamera;
    this.uniforms.projectionInverse.value.copy(cam.projectionMatrixInverse);
    this.uniforms.cameraWorld.value.copy(cam.matrixWorld);
    this.uniforms.cameraPosition.value.setFromMatrixPosition(cam.matrixWorld);
    this.uniforms.viewProjection.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  }

  /**
   * W132 (T31, D6161): a second tracer on the coat's frame (core `createClearcoatFrame`): coat normal, coat roughness
   * where the coat is at most `clearcoatMaxRoughness`, roughness 1 elsewhere (no ray). The hits take the frame's colour
   * as it is (`hitShading: 'off'`: the re-shade would read the coat frame's roughness at the hit). The other settings
   * are the main tracer's, minus what needs per-tracer history (hit source, recursion, variance, sample direction,
   * back faces).
   */
  private traceCoat(cmd: GPUCommandEncoder, frame: FrameInputs, half: boolean, history: GPUTexture | undefined, hitShadingBindGroup: GPUBindGroup, tracing: boolean) {
    const want = this.clearcoatTrace && !half && !!frame.textures.clearcoat;
    if (!want) {
      if (this.coatRan) {
        for (const t of [this.coatRadiance, this.coatConfidence, this.coatHitDistance]) cmd.beginRenderPass({ colorAttachments: [{ view: this.gpu(t).createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }).end();
        this.coatRan = false;
      }
      return;
    }
    const device = this.device;
    const { width: w, height: h } = frame;
    const c = this.coatCore;
    const same = c && c.width === w && c.height === h && c.depthInverted === frame.conventions.depthInverted
      && c.outputs.radiance === this.gpu(this.coatRadiance) && c.outputs.confidence === this.gpu(this.coatConfidence) && c.outputs.hitDistance === this.gpu(this.coatHitDistance)
      && (c.outputs.missList !== undefined) === !!this.rt && this.coatShading === this.hitShading!.shading;
    if (!same) {
      c?.destroy(); this.coatRt?.destroy(); this.coatRt = null;
      for (const t of [this.coatRadiance, this.coatConfidence, this.coatHitDistance]) (t as unknown as { setSize(w: number, h: number): void }).setSize(w, h);
      const sub = (this.options.subgroups ?? true) && device.features.has('subgroups' as GPUFeatureName);
      this.coatCore = createScreenSpaceReflections(device, {
        width: w, height: h, depthInverted: frame.conventions.depthInverted, variant: sub ? 'subgroups' : 'workgroup',
        missList: !!this.rt, timestamps: false, hitSpecularShading: this.hitShading!.shading,
        outputs: { radiance: this.gpu(this.coatRadiance), confidence: this.gpu(this.coatConfidence), hitDistance: this.gpu(this.coatHitDistance) },
      });
      if (this.rt && this.traceOptions) {
        try {
          this.coatRt = createTracedReflections(device, { width: w, height: h, provider: this.traceOptions.provider, hitShading: this.rtShade ?? this.hitShading!.shading, timestamps: false });
        } catch { this.coatRt = null; }
      }
    }
    this.coatShading = this.hitShading!.shading;
    this.coatFrame ??= createClearcoatFrame(device);
    const coatFrame = this.coatFrame.build(cmd, frame, { maxRoughness: this.clearcoatMaxRoughness })!;
    const core = this.coatCore!;
    const inputs = screenSpaceInputsFromFrame(coatFrame, core, { history, hitShadingBindGroup });
    const rt = tracing && this.coatRt ? this.coatRt : null;
    core.dispatch(cmd, inputs, {
      frameIndex: frame.frameIndex, ...this.settings, hitColor: history ? 'history' : 'current', fallbackColor: [0, 0, 0],
      hitShading: 'off', hitRecursion: 0, hitLobeFilterMixed: 1, backFaceDepth: false, temporalVarianceGuidedTracing: false,
      missesTraced: !!rt, tracedMissRate: 'full',
    });
    if (rt) {
      rt.dispatch(cmd, { tracer: core, inputs, hitShadingBindGroup: this.rtShade?.bindGroup ?? hitShadingBindGroup }, {
        ...this.traceSettings, hitColor: history ? 'history' : 'current', hitShading: 'off', hitLobeFilterMixed: 1,
        roughnessThreshold: this.settings.roughnessThreshold, fallbackColor: [0, 0, 0], tracedMissRate: 'full',
      });
    }
    this.coatRan = true;
  }

  /** Forget last frame's colour (camera cut, scene switch); the next frame's hits use this frame's scene colour. */
  resetHistory() { this.historyValid = false; }

  /**
   * W121 (T11, D5940): the back-face layer runs this frame: `settings.backFaceDepth`, or unset
   * {@link DEFAULT_BACK_FACE_DEPTH} while no traced pass runs (off while one does or is about to).
   */
  backFaceDepthActive(): boolean {
    const tracing = this.rayTracing && !!this.traceOptions && this.traceFailed === null;
    return this.settings.backFaceDepth ?? (!tracing && DEFAULT_BACK_FACE_DEPTH);
  }

  private historyTexture(format: GPUTextureFormat, w: number, h: number): GPUTexture {
    const t = this.history;
    if (t && t.format === format && t.width === w && t.height === h) return t;
    t?.destroy();
    this.historyValid = false;
    return (this.history = this.device.createTexture({
      label: 'ssr hit-colour history', size: [w, h], format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    }));
  }

  /** With `timestamps`: ms per core pass for the last traced frame ('rt begin', 'rt trace' with `trace`; 'total' sums all). */
  async readTimings(): Promise<ReadonlyMap<string, number>> {
    const t = new Map(await (this.core?.readTimings() ?? Promise.resolve(new Map<string, number>())));
    if (this.halfTimer && this.resolution === 'half') {
      this.halfTimerDone?.(); this.halfTimerDone = undefined;
      await this.halfTimer.read();
      const ms = this.halfTimer.timings.get('half-res sample');
      if (ms !== undefined) { t.set('half-res sample', ms); if (t.has('total')) t.set('total', t.get('total')! + ms); }
    }
    if (this.rt && this.rayTracing) {
      const r = await this.rt.readTimings();
      for (const [k, v] of r) if (k !== 'total') t.set(k, v);
      if (t.has('total') && r.has('total')) t.set('total', t.get('total')! + r.get('total')!);
    }
    return t;
  }

  private gpu(t: THREE.Texture): GPUTexture {
    // allocated lazily (and again after a resize disposed it)
    if (!(this.renderer as N).backend.get(t)?.texture) this.renderer.initTexture(t);
    return getGPUTexture(this.renderer, t);
  }

  private environmentTexture(): THREE.Texture {
    const env = this.traceOptions?.environment !== undefined ? this.traceOptions.environment : this.sceneEnvironment;
    if (env) return env;
    if (!this.blackEnvironment) {
      this.blackEnvironment = new THREE.DataTexture(new Float32Array(4), 1, 1, THREE.RGBAFormat, THREE.FloatType);
      this.blackEnvironment.needsUpdate = true;
    }
    return this.blackEnvironment;
  }

  /** Visible directional and hemisphere lights as the hit shading takes them (colour x intensity, world directions). */
  static gatherLights(scene: THREE.Scene): HitLights {
    const lights: Required<HitLights> = { directional: [], hemisphere: [] };
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    const rgb = (c: THREE.Color, k: number) => [c.r * k, c.g * k, c.b * k] as [number, number, number];
    scene.traverseVisible((o) => {
      const l = o as THREE.DirectionalLight & THREE.HemisphereLight;
      if (l.isDirectionalLight) {
        l.updateMatrixWorld();
        l.target.updateMatrixWorld();
        a.setFromMatrixPosition(l.matrixWorld).sub(b.setFromMatrixPosition(l.target.matrixWorld)).normalize();
        lights.directional.push({ direction: [a.x, a.y, a.z], color: rgb(l.color, l.intensity) });
      } else if (l.isHemisphereLight) {
        l.updateMatrixWorld();
        a.setFromMatrixPosition(l.matrixWorld).normalize();
        lights.hemisphere.push({ up: [a.x, a.y, a.z], sky: rgb(l.color, l.intensity), ground: rgb(l.groundColor, l.intensity) });
      }
    });
    return lights;
  }

  private hitShadingGroup(): GPUBindGroup {
    return this.hitShading!.bindGroup(this.traceOptions?.environmentIntensity ?? this.sceneEnvironmentIntensity, this.traceOptions && this.traceOptions.lights !== false ? this.sceneLights : {});
  }

  private rtShadeWanted(): string {
    const w = this.traceOptions?.raytracerHitShading;
    return w ? String(typeof w === 'object' ? w.samples ?? 1 : 1) : '';
  }

  private createTraced(w: number, h: number) {
    const trace = this.traceOptions!;
    // W89 (D5451): this provider + hit shading failed to build already (limits don't change): stay on screen space + probes
    const f = this.traceFailed;
    if (f && f.provider === trace.provider && f.shading === this.hitShading!.shading && f.rtShade === this.rtShadeWanted()) return;
    this.rtShade?.destroy(); this.rtShade = null;
    const want = trace.raytracerHitShading;
    if (want) {
      if (trace.provider.capabilities.hitShade) this.rtShade = raytracerHitShading(this.device, { samples: typeof want === 'object' ? want.samples : 1 });
      else if (!this.rtShadeWarned) { this.rtShadeWarned = true; console.warn(`raytracerHitShading needs a provider with traceHitShade (createRaytracerTraceProviderFromObjects); ${trace.provider.name} has none: the probes shade traced hits`); }
    }
    this.rtShadeKey = this.rtShadeWanted();
    try {
      this.rt = createTracedReflections(this.device, {
        width: w, height: h, provider: trace.provider, hitShading: this.rtShade ?? this.hitShading!.shading, timestamps: this.options.timestamps ?? false,
        source: this.gpu(this.source), // W128 (T46, D606): written in place, no copy per frame
      });
      this._traceError = null;
    } catch (e) {
      // W89 (D5451): e.g. a device with WebGPU's default 8 storage buffers per stage and a configuration that binds more.
      // The tracer's misses then keep its own fallback (no `missesTraced`), the composite adds the probes: no black frame.
      this.rtShade?.destroy(); this.rtShade = null;
      this.rt = null;
      this.traceFailed = { provider: trace.provider, shading: this.hitShading!.shading, rtShade: this.rtShadeKey };
      this._traceError = String((e as Error)?.message ?? e);
      if (!this.traceWarned) {
        this.traceWarned = true;
        console.warn(`ScreenSpaceReflectionsPass: ray tracing is off on this device; screen-space reflections and probes continue. ${this._traceError}`);
      }
    }
  }

  private ensure(w: number, h: number, inverted: boolean) {
    const trace = this.traceOptions;
    // the hit shading is compiled into the trace pipeline and the tracer's intersect (the re-shade,
    // W44): a new source (cube / equirect / probe layout or count) rebuilds both
    // T79: traced hits read the probe nodes' table buffer (one pack + upload per change for both)
    this.hitShading ??= new ThreeHitShading(this.device, (t) => this.gpu(t), (p) => reflectionProbesTableBuffer(p, this.renderer));
    const probes = trace?.probes !== undefined ? trace.probes : this.sceneProbes;
    if (this.hitShading.prepare(this.environmentTexture(), probes)) {
      this.rt?.destroy(); this.rt = null;
      this.core?.destroy(); this.core = null;
    }
    // W52 (D3641): the lobe filter where hits mix binds one more texture in intersect: rebuild on a flip
    const wantHitSource = !!trace && (this.settings.hitLobeFilterMixed ?? 1) < 1;
    if (this.core && wantHitSource !== this.coreHitSource) { this.rt?.destroy(); this.rt = null; this.core.destroy(); this.core = null; }
    // W78 (D5140): the sample-direction output is one more storage texture in intersect: rebuild on a flip
    const wantSample = !!this.settings.sampleDirection;
    if (this.core && wantSample !== this.coreSample) { this.rt?.destroy(); this.rt = null; this.core.destroy(); this.core = null; }
    // W124 (T15, D6000): the mirror-in-mirror recursion binds one more texture in intersect: rebuild on a flip
    const wantRecursion = (this.settings.hitRecursion ?? 0) > 0;
    if (this.core && wantRecursion !== this.coreRecursion) { this.rt?.destroy(); this.rt = null; this.core.destroy(); this.core = null; }
    // W121 (D5940): the back-face layer is one more sampled texture in intersect: rebuild on a flip
    const wantBackFace = this.backFaceDepthActive();
    if (this.core && wantBackFace !== this.coreBackFace) { this.rt?.destroy(); this.rt = null; this.core.destroy(); this.core = null; }
    // W82: toggling raytracerHitShading (or its sample count) recompiles the traced pass only
    if (this.rt && this.rtShadeKey !== this.rtShadeWanted()) { this.rt.destroy(); this.rt = null; }
    const c = this.core;
    // W128 (T46, D606): core writes into this pass's three textures; should three have reallocated one (a dispose), rebuild
    const same = c && c.outputs.radiance === this.gpu(this.radiance) && c.outputs.confidence === this.gpu(this.confidence)
      && (wantRecursion || c.outputs.hitDistance === this.gpu(this.hitDistance)) && (!this.rt || this.rt.source === this.gpu(this.source));
    if (c && same && c.width === w && c.height === h && c.depthInverted === inverted) {
      if (trace && !this.rt) this.createTraced(w, h);
      return;
    }
    c?.destroy();
    this.rt?.destroy(); this.rt = null;
    const device = this.device;
    // sized before core takes them as its outputs (a resize disposes them; gpu() allocates the new size)
    for (const t of [this.radiance, this.hitDistance, this.confidence, this.source]) (t as unknown as { setSize(w: number, h: number): void }).setSize(w, h);
    const sub = (this.options.subgroups ?? true) && device.features.has('subgroups' as GPUFeatureName);
    this.core = createScreenSpaceReflections(device, {
      width: w, height: h, depthInverted: inverted, variant: sub ? 'subgroups' : 'workgroup',
      missList: (this.options.missList ?? false) || !!this.options.trace || !!trace, timestamps: this.options.timestamps ?? false,
      hitSpecularShading: this.hitShading.shading, hitSource: wantHitSource, sampleDirection: wantSample, hitRecursion: wantRecursion, backFaceDepth: wantBackFace,
      // W128 (T46, D606): straight into the textures composites sample (33 MB of copies a 1080p frame before); under
      // hitRecursion core keeps its own hit distance (intersect reads last frame's from this.hitDistance)
      outputs: { radiance: this.gpu(this.radiance), confidence: this.gpu(this.confidence), ...(wantRecursion ? {} : { hitDistance: this.gpu(this.hitDistance) }) },
    });
    this.coreRecursion = wantRecursion;
    this.coreHitSource = wantHitSource;
    this.coreSample = wantSample;
    this.coreBackFace = wantBackFace;
    if (trace) this.createTraced(w, h);
  }

  dispose() {
    this.core?.destroy();
    this.core = null;
    this.history?.destroy();
    this.history = null;
    this.rt?.destroy();
    this.rt = null;
    this.hitShading?.destroy();
    this.rtShade?.destroy();
    this.half?.destroy();
    this.halfTimer?.destroy();
    this.blackEnvironment?.dispose();
    this.coatCore?.destroy(); this.coatRt?.destroy(); this.coatFrame?.destroy();
    for (const t of [this.radiance, this.hitDistance, this.confidence, this.source, this.coatRadiance, this.coatConfidence, this.coatHitDistance]) t.dispose();
    if (this.ownsGBuffer) this.gbuffer.dispose();
  }
}
