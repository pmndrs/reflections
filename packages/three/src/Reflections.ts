// One object that wires the pieces below into a three.js RenderPipeline: the G-buffer render,
// screen-space reflections, the ray-traced fallback (optional), reflection probes (the fallback for
// what the screen cannot see), the denoiser (optional) and the hybrid composite. It is built only
// from this package's own classes (ScreenSpaceReflectionsPass, HybridReflections, ReflectionProbes,
// the trace providers); it adds no maths. Every piece stays reachable (`ssr`, `hybrid`, `probes`,
// `pipeline`) for anything the options do not cover.
//
//   const renderer = await createReflectionsRenderer({ canvas });
//   const reflections = await Reflections.create(renderer, scene, { preset: 'default' });
//   renderer.setAnimationLoop(() => reflections.render(camera));   // instead of renderer.render(scene, camera)
//
// Without a denoiser glossy reflections are one noisy sample per 2x2 quad; pass one (the options) for
// a steady image.
import * as THREE from 'three/webgpu';
import { texture, vec4 } from 'three/tsl';
import { reflectionsRequiredLimits, type ReflectionsPresetName, type SpecularInputs, type TemporalDenoiser } from '@pmndrs/reflections-core';
import { ReflectionProbe, ReflectionProbes, type BakeOptions } from './probes/ReflectionProbes';
import { reflectionProbes } from './probes/ReflectionProbesNode';
import { installCubeArraySupport } from './compat/cubeArray';
import { ScreenSpaceReflectionsPass, type ScreenSpaceReflectionsPassSettings } from './sssr/ScreenSpaceReflectionsPass';
import type { FrameGBufferOptions } from './frame/FrameGBuffer';
import { HybridReflections } from './sssr/HybridReflections';
import { createRaytracerTraceProviderFromObjects, type ThreeRaytracerTraceProvider } from './trace/RaytracerTraceProvider';
import { applySpecularAA, type SpecularAAMode, type SpecularAAOptions } from './frame/specularAA';
import { ReflectionsUpscaler, upscalerRenderSize, type ReflectionsUpscalerOptions } from './aa/ReflectionsUpscaler';

/**
 * `ReflectionsOptions.antialias`: 'upscaler' (temporal AA through @pmndrs/upscaler, an optional peer; one console
 * warning and no AA when it is not installed), 'auto' (the same, silently off without the peer), 'off', or the
 * upscaler's options (`ratio` above 1 renders below the display size and upscales).
 */
export type ReflectionsAntialias = 'auto' | 'upscaler' | 'off' | ReflectionsUpscalerOptions;

let upscalerWarned = false;
const _size = new THREE.Vector2();

/** The perceptual roughness above which a pixel skips the trace (the denoiser gates at the same value). */
export interface ReflectionsDenoiserInfo { roughnessThreshold: number }

export interface ReflectionsOptions {
  /** A named preset (core `REFLECTION_PRESETS`, docs/SETTINGS.md "Presets"): 'default' or 'performance'. Default 'default'. */
  preset?: ReflectionsPresetName;
  /**
   * What fills the reflection where the screen has no hit. `true` (default): one probe sized to the
   * scene's bounds, baked once at `create()` (call `bake()` after the scene or its environment changes);
   * a {@link ReflectionProbes} set you built and baked yourself is used as is; `false`: the scene's
   * environment alone. A real project usually places a probe per room, `true` is the quick start.
   */
  probes?: boolean | ReflectionProbes;
  /** Cube face size of the automatic probe. Default 256 (128 with the 'performance' preset). */
  probeResolution?: number;
  /**
   * Ray-traced fallback for rays the screen cannot answer, through `@pmndrs/raytracer` and `@pmndrs/bvh` (optional peers: install both).
   * `true`: every visible mesh of the scene, a BVH built once at `create()` from the meshes there then; moving, skinned
   * and morphed ones are followed each frame (`autoRefit`); meshes added later need a new `Reflections`.
   * An array: only these objects. Default false.
   * Ray tracing degrades, with one console warning, to screen space + probes when it can't run: the package isn't
   * installed, or the device has too few storage buffers per shader stage for the traced pass (W89, D5451).
   */
  rayTracing?: boolean | THREE.Object3D[];
  /**
   * W123 (T72): with `rayTracing`, keep the BVH where the meshes are: each `render()` updates the scene's world matrices and
   * calls `trace.refit()`, which rebuilds the top level only when a world matrix changed and re-poses a skinned / morphed
   * mesh only when its bones or morph influences moved (W120's refit; a still scene costs one matrix compare per mesh).
   * `false`: the BVH keeps the pose it was built in until you call `reflections.trace.refit()` yourself. Default true.
   * Also a field (`reflections.autoRefit`) to switch at run time.
   */
  autoRefit?: boolean;
  /**
   * A temporal reflection denoiser, e.g. `(device, { roughnessThreshold }) => new FfxReflectionDenoiser(device,
   * { roughnessThreshold: roughnessThreshold ** 2 })` from `denoiser/ffx` (FFX compares alpha, perceptual
   * roughness squared). Or an instance made on this renderer's device. Default none.
   */
  denoiser?: TemporalDenoiser<SpecularInputs> | ((device: GPUDevice, info: ReflectionsDenoiserInfo) => TemporalDenoiser<SpecularInputs> | null) | null;
  /** Overrides over the preset's tracer settings (core `ScreenSpaceReflectionsSettings`, docs/SETTINGS.md). */
  settings?: ScreenSpaceReflectionsPassSettings;
  /** Install the cube-array shim for the probes on three r187 (default true; harmless where three has cube arrays). */
  cubeArrays?: boolean;
  /**
   * Options for the G-buffer (`FrameGBufferOptions`): e.g. `{ width, height }` to render below the canvas size for an
   * upscaler after the composite. Default: the renderer's drawing-buffer size, `lit: 'auto'`.
   */
  gbufferOptions?: FrameGBufferOptions;
  /** Per-pass GPU timestamps, read with `reflections.ssr.readTimings()`; needs the 'timestamp-query' feature. Default false. */
  timestamps?: boolean;
  /**
   * Geometric specular anti-aliasing on the scene's standard / physical materials (`applySpecularAA`):
   * 'off' (default) leaves three's own geometry roughness; 'variance' replaces it with the variance form
   * (Tokuyoshi & Kaplanyan), in three's lit term and the G-buffer alike. Applied at `create()` to the
   * meshes present then; call `reflections.setSpecularAA()` again after adding meshes.
   */
  specularAA?: SpecularAAMode | SpecularAAOptions;
  /**
   * W123 (T72): temporal anti-aliasing after the composite, through `@pmndrs/upscaler` (optional peer, `>=0.5.0 <0.7.0`, loaded
   * on demand): the camera is jittered by a sub-pixel each frame (the G-buffer's motion and the tracer stay unjittered)
   * and the upscaler accumulates the frames, which also settles the reflections' last shimmer. `'upscaler'` warns once and
   * runs without it when the package is missing; `'auto'` is silent; `{ ratio: 1.5 }` also renders below the display
   * size (the G-buffer, trace and denoiser at 1 / ratio per axis). Tone mapping moves after the upscaler (still the
   * renderer's). Default `'off'`.
   */
  antialias?: ReflectionsAntialias;
  /**
   * W123 (T72): re-capture the probes live when the scene changes, spread over frames (opt-in). `true` watches the scene
   * (world matrices, visibility, morph weights, light colour and intensity, the environment's version) each `render()`
   * and, after a change, captures the probes again one by one within `budgetMs` of CPU time a frame, without resetting
   * any history. The automatic probe also follows the scene's bounds. `reflections.requestBake()` asks for a cycle by
   * hand (a material edit the watch can't see). Default false: probes are baked once (`bake()` again after a change).
   */
  rebake?: boolean | ReflectionsRebakeOptions;
  /**
   * W123 (T72): what a screen-space hit reads as the reflected colour. `'current'` (default, FFX): this frame's scene colour
   * without reflections, so a mirror seen in a mirror is black. `'final'`: last frame's final image (the composite, linear),
   * reprojected (D69, D1002): reflections in reflections, one bounce deeper each frame, one frame late, can ghost; what
   * the example pages use. `'lit'`: last frame's G-buffer lit image (three's lighting with its specular IBL, no SSR). Also a
   * property (`reflections.hitColor`).
   */
  hitColor?: ReflectionsHitColor;
}

/** {@link ReflectionsOptions.hitColor}. */
export type ReflectionsHitColor = 'current' | 'final' | 'lit';

/** W123: {@link ReflectionsOptions.rebake} in object form. */
export interface ReflectionsRebakeOptions {
  /** Watch the scene for changes each frame. Default true; false: only `requestBake()` starts a cycle. */
  watch?: boolean;
  /**
   * CPU milliseconds a frame for captures; at least one probe is captured each frame of a cycle (one probe, its six faces
   * and its bounce passes, is the smallest slice). Default 4.
   */
  budgetMs?: number;
  /**
   * Frames the scene must stay unchanged before a cycle starts. Default 0: start at once and follow a moving scene; a few
   * frames wait for an animation to stop, so a continuously moving object doesn't keep the probes capturing.
   */
  settleFrames?: number;
  /**
   * Bake options for the captures (`exclude`, `bounces`, `near` / `far`, ...). Default: the set's own resolution, the far
   * plane `bake()` uses, and `bounces: 1`, which is what `bake()` holds (D5981); 2 adds the interreflection pass.
   */
  bake?: BakeOptions;
}

/**
 * A `WebGPURenderer` with the device limits the reflection passes need (`reflectionsRequiredLimits`),
 * initialised. `parameters` are `WebGPURenderer`'s (a `canvas`, ...); R3F's `renderer` prop can call this.
 * A plain `new WebGPURenderer()` works too, at WebGPU's default limits: the G-buffer then renders three's
 * lit image in a second pass (one more scene draw per frame, one console warning, D5480) and ray tracing
 * turns itself off where the device has too few storage buffers (D5451).
 */
export async function createReflectionsRenderer(parameters: { canvas?: HTMLCanvasElement | OffscreenCanvas; antialias?: boolean; [option: string]: unknown } = {}): Promise<THREE.WebGPURenderer> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('createReflectionsRenderer: WebGPU is not available in this browser');
  const requiredLimits = { ...reflectionsRequiredLimits(adapter), ...((parameters as { requiredLimits?: object }).requiredLimits ?? {}) };
  const renderer = new THREE.WebGPURenderer({ ...parameters, requiredLimits } as never);
  await renderer.init();
  return renderer;
}

/**
 * G-buffer + screen-space reflections + (ray-traced fallback) + probes + (denoiser) + hybrid composite
 * on a three scene, drawn through its own `RenderPipeline` in place of `renderer.render(scene, camera)`.
 * Tone mapping and the output colour space are the renderer's (`renderer.toneMapping` as usual).
 */
export class Reflections {
  readonly renderer: THREE.WebGPURenderer;
  readonly scene: THREE.Scene;
  readonly ssr: ScreenSpaceReflectionsPass;
  readonly hybrid: HybridReflections;
  readonly pipeline: THREE.RenderPipeline;
  /** The probe set in use (null with `probes: false`). */
  readonly probes: ReflectionProbes | null;
  /** The ray-traced fallback's provider, `refit()` and what the last refit did (null without `rayTracing`). */
  readonly trace: { provider: { destroy(): void }; refit(): void; readonly lastRefit: ThreeRaytracerTraceProvider['lastRefit'] } | null;
  /** W123: the temporal anti-aliasing after the composite (null with `antialias: 'off'` or without @pmndrs/upscaler). */
  readonly antialias: ReflectionsUpscaler | null;
  /** W123: refit the BVH to the meshes' current matrices and poses in each `render()` (option `autoRefit`, default true). */
  autoRefit = true;
  private readonly ownsProbes: boolean;
  private readonly probeResolution: number;
  private readonly bounds: THREE.Box3 | null;

  private constructor(
    renderer: THREE.WebGPURenderer, scene: THREE.Scene, ssr: ScreenSpaceReflectionsPass, hybrid: HybridReflections,
    pipeline: THREE.RenderPipeline, probes: ReflectionProbes | null, ownsProbes: boolean, probeResolution: number,
    bounds: THREE.Box3 | null, trace: Reflections['trace'], antialias: ReflectionsUpscaler | null,
  ) {
    this.renderer = renderer; this.scene = scene; this.ssr = ssr; this.hybrid = hybrid; this.pipeline = pipeline;
    this.probes = probes; this.ownsProbes = ownsProbes; this.probeResolution = probeResolution; this.bounds = bounds; this.trace = trace;
    this.antialias = antialias;
  }

  /**
   * Build everything for `scene` (async: the cube-array check and the BVH). Call once the scene's
   * meshes and environment are in place; `bake()` again after they change.
   */
  static async create(renderer: THREE.WebGPURenderer, scene: THREE.Scene, options: ReflectionsOptions = {}): Promise<Reflections> {
    const preset = options.preset ?? 'default';
    if (options.specularAA !== undefined && options.specularAA !== 'off') applySpecularAA(scene, options.specularAA);
    if (!(renderer as { hasInitialized?(): boolean }).hasInitialized?.()) await renderer.init();
    const wantProbes = options.probes ?? true;
    if (wantProbes && options.cubeArrays !== false) await installCubeArraySupport(renderer);

    // W123 (T72): the upscaler first: above ratio 1 the G-buffer is built at the render size (a fixed size it then follows)
    const aaOption = options.antialias ?? 'off';
    const aaOptions: ReflectionsUpscalerOptions | null = aaOption === 'off' ? null : typeof aaOption === 'object' ? aaOption : {};
    const aaModule = aaOptions ? await ReflectionsUpscaler.available(renderer) : null;
    if (aaOptions && !aaModule && aaOption !== 'auto' && !upscalerWarned) {
      upscalerWarned = true;
      console.warn("Reflections: antialias is off (@pmndrs/upscaler could not be loaded or can't run on this device; install it for antialias: 'upscaler'). Reflections continue without it.");
    }
    let gbufferOptions = options.gbufferOptions;
    if (aaModule && (aaOptions!.ratio ?? 1) > 1) {
      const display = renderer.getDrawingBufferSize(new THREE.Vector2());
      gbufferOptions = { ...gbufferOptions, ...upscalerRenderSize(display.x, display.y, aaOptions!.ratio!) };
    }

    const ssr = new ScreenSpaceReflectionsPass(renderer, { preset, settings: options.settings, gbufferOptions, timestamps: options.timestamps });
    const device = ssr.device;
    const threshold = ssr.settings.roughnessThreshold ?? 0.447;
    const denoiser = typeof options.denoiser === 'function' ? options.denoiser(device, { roughnessThreshold: threshold }) : (options.denoiser ?? null);

    let probes: ReflectionProbes | null = null;
    let bounds: THREE.Box3 | null = null;
    const ownsProbes = wantProbes === true;
    const probeResolution = options.probeResolution ?? (preset === 'performance' ? 128 : 256);
    if (wantProbes instanceof ReflectionProbes) probes = wantProbes;
    else if (wantProbes) {
      // one probe over the scene's bounds, projected onto a box well past them so that the environment
      // behaves like a distant sky, not a room (a real room wants its own probe, box and walls)
      scene.updateMatrixWorld(true);
      bounds = new THREE.Box3().setFromObject(scene);
      probes = new ReflectionProbes();
      scene.add(probes);
    }

    let trace: Reflections['trace'] = null;
    if (options.rayTracing) {
      const meshes: THREE.Object3D[] = [];
      if (Array.isArray(options.rayTracing)) meshes.push(...options.rayTracing);
      else scene.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh && o.userData.noTrace !== true) meshes.push(o); });
      scene.updateMatrixWorld(true);
      try {
        const built = await createRaytracerTraceProviderFromObjects(device, meshes);
        ssr.setTraceProvider(built.provider);
        trace = built;
      } catch (e) {
        // W89 (D5451): no ray tracing (the optional peer is missing or failed to build); SSR + probes go on
        console.warn('Reflections: ray tracing is off (@pmndrs/raytracer / @pmndrs/bvh could not be loaded or built; install both for rayTracing). Screen-space reflections and probes continue.', e);
      }
    }

    const hybrid = new HybridReflections(ssr, { denoiser, preset });
    const antialias = aaModule ? await ReflectionsUpscaler.create(renderer, ssr.gbuffer, aaModule, aaOptions!) : null;
    const self = new Reflections(renderer, scene, ssr, hybrid, new THREE.RenderPipeline(renderer), probes, ownsProbes, probeResolution, bounds, trace, antialias);
    self.autoRefit = options.autoRefit ?? true;
    self.gbufferFollows = gbufferOptions?.width === undefined || gbufferOptions?.height === undefined;
    if (options.hitColor && options.hitColor !== 'current') self.hitColor = options.hitColor;
    if (options.rebake) {
      self.rebakeOptions = options.rebake === true ? {} : options.rebake;
      if (self.rebakeOptions.watch !== false) self.sceneChanged(); // the state the bake saw
    }
    if (ownsProbes) self.bake();
    else if (probes) scene.environmentNode = reflectionProbes(probes) as never;
    self.rebuild();
    return self;
  }

  /**
   * (Re)bake the automatic probe (with the scene's current meshes and environment). Needed after the
   * scene changes: the capture is a snapshot. A probe set you passed in is yours to bake.
   */
  bake() {
    if (!this.probes) return;
    this.fitOwnedProbe();
    // the captures see the scene lit by its environment alone: the probes' own node is off while they bake. W123
    // (D5981): so the set's bounce pass sees no probe either, and the capture holds one bounce; the live captures
    // (`rebake`) take one bounce too, to match
    this.scene.environmentNode = null;
    this.probes.bake(this.renderer, this.scene, { resolution: this.probeResolution, far: this.bakeFar() });
    this.scene.environmentNode = reflectionProbes(this.probes) as never;
    this.scene.traverse((o) => { const m = (o as THREE.Mesh).material; if (m) for (const x of ([] as THREE.Material[]).concat(m)) x.needsUpdate = true; });
    this.rebuild();
    this.rebakeQueue = [];
    this.rebakePending = false;
    if (this.rebakeOptions && this.rebakeOptions.watch !== false) this.sceneChanged();
  }

  /** The automatic probe over the scene's current bounds (its box, projection box and capture point). */
  private fitOwnedProbe() {
    if (!this.ownsProbes || !this.bounds || !this.probes) return;
    this.scene.updateMatrixWorld(true);
    const box = this.bounds.setFromObject(this.scene); // meshes only: the probe boxes have no geometry
    const size = box.getSize(new THREE.Vector3()).max(new THREE.Vector3(1, 1, 1));
    let probe = this.probes.children.find((c): c is ReflectionProbe => c instanceof ReflectionProbe);
    if (!probe) this.probes.add(probe = new ReflectionProbe());
    probe.influenceSize.copy(size).multiplyScalar(1.2);
    probe.projectionSize = size.clone().multiplyScalar(6);
    box.getCenter(probe.position);
    probe.updateMatrixWorld(true);
  }

  private bakeFar() { return this.bounds ? Math.max(100, this.bounds.getSize(new THREE.Vector3()).length() * 4) : 100; }

  // ---- W123 (T72): live, time-sliced re-capture of the probes ----------------------------------------------------------
  /** The `rebake` option as given (null: off; `requestBake()` still works, with the defaults). */
  private rebakeOptions: ReflectionsRebakeOptions | null = null;
  /** Probes still to capture in the running cycle. */
  private rebakeQueue: ReflectionProbe[] = [];
  /** A change was seen (or asked for) that no cycle has captured yet. */
  private rebakePending = false;
  private rebakeStill = 0;
  private watchKey = new Float32Array(0);
  private watchLength = 0;
  /** W123: the live re-capture's counters: cycles started, probes captured, the last frame's capture CPU ms. */
  readonly rebakeStats = { cycles: 0, captured: 0, lastMs: 0, watchMs: 0 };

  /**
   * Re-capture the probes over the next frames, inside `rebake.budgetMs` of CPU time per frame (at least one probe a frame),
   * without the history reset `bake()` does. For a change the watch can't see (a material edit, a new texture); with
   * `rebake` on, scene motion is caught by itself.
   */
  requestBake() { this.rebakePending = true; this.rebakeStill = Infinity; }

  /** Whether the watched scene state changed since the last call (W123): matrices, visibility, morph weights, lights, environment. */
  private sceneChanged(): boolean {
    let o = 0, changed = false;
    const put = (v: number) => {
      if (o >= this.watchKey.length) { const k = new Float32Array(Math.max(64, this.watchKey.length * 2)); k.set(this.watchKey); this.watchKey = k; }
      const f = Math.fround(v);
      if (this.watchKey[o] !== f) { this.watchKey[o] = f; changed = true; }
      o++;
    };
    const s = this.scene;
    for (const t of [s.environment, s.background as THREE.Texture | null]) { put(t?.id ?? -1); put(t?.version ?? -1); put((t as { pmremVersion?: number } | null)?.pmremVersion ?? -1); }
    put(s.environmentIntensity); put(s.backgroundIntensity);
    const visit = (obj: THREE.Object3D) => {
      if (obj === this.probes || (obj as THREE.Camera).isCamera || obj.userData.reflectionProbeExclude) return;
      put(obj.visible ? 1 : 0);
      if (!obj.visible) return;
      for (const e of obj.matrixWorld.elements) put(e);
      const influences = (obj as THREE.Mesh).morphTargetInfluences;
      if (influences) for (const v of influences) put(v);
      const light = obj as THREE.Light;
      if (light.isLight) { put(light.color.r); put(light.color.g); put(light.color.b); put(light.intensity); }
      for (const c of obj.children) visit(c);
    };
    for (const c of s.children) visit(c);
    if (o !== this.watchLength) { this.watchLength = o; changed = true; }
    return changed;
  }

  /** One frame of the live re-capture: watch, then capture probes until the budget is spent. */
  private updateProbes() {
    const probes = this.probes;
    if (!probes) return;
    const opts = this.rebakeOptions;
    if (opts && opts.watch !== false) {
      const t = performance.now();
      if (this.sceneChanged()) { this.rebakePending = true; this.rebakeStill = 0; } else this.rebakeStill++;
      this.rebakeStats.watchMs = performance.now() - t;
    }
    if (this.rebakePending && !this.rebakeQueue.length && this.rebakeStill >= (opts?.settleFrames ?? 0)) {
      this.rebakePending = false;
      this.fitOwnedProbe();
      this.rebakeQueue = probes.children.filter((c): c is ReflectionProbe => c instanceof ReflectionProbe);
      this.rebakeStats.cycles++;
    }
    if (!this.rebakeQueue.length) { this.rebakeStats.lastMs = 0; return; }
    const t0 = performance.now(), budget = opts?.budgetMs ?? 4;
    // one bounce (D5981): what `bake()` and any first bake (no probes node yet) hold, so a live capture of an unchanged
    // scene reproduces the bake instead of brightening it by a bounce
    const bake: BakeOptions = {
      resolution: this.ownsProbes ? this.probeResolution : probes.bakedResolutions[0], far: this.ownsProbes ? this.bakeFar() : undefined, bounces: 1,
      ...opts?.bake,
    };
    do {
      const probe = this.rebakeQueue.shift()!;
      // captures go through the live probes node: the set's `capturing` switches its lookups off for the first pass (D25)
      probes.bake(this.renderer, this.scene, { ...bake, probes: [probe] });
      this.rebakeStats.captured++;
    } while (this.rebakeQueue.length && performance.now() - t0 < budget);
    this.rebakeStats.lastMs = performance.now() - t0;
  }

  /**
   * Geometric specular AA on every standard / physical material under the scene ('off' restores three's
   * own term). Materials rebuild once; re-bake probes you own afterwards if the change should reach them.
   */
  setSpecularAA(options: SpecularAAMode | SpecularAAOptions) {
    return applySpecularAA(this.scene, options);
  }

  /** Rebuild the composite after changing `ssr.settings` between 'full' / 'half' resolution, the environment or the probes. */
  rebuild() {
    Object.assign(this.hybrid.options, {
      probes: this.probes, environment: this.scene.environment, environmentIntensity: this.scene.environmentIntensity,
    });
    this.hybrid.rebuild();
    this.pipeline.outputNode = this.hybrid.composite().final;
    // with the upscaler the composite stays linear (its input); the present after it tone-maps
    this.pipeline.outputColorTransform = !this.antialias && !this.finalTarget;
    this.pipeline.needsUpdate = true;
    this.resetHistory();
  }

  /** Drop every temporal history (reflections, denoiser, anti-aliasing): a camera cut, a teleport, a scene swap. */
  resetHistory() {
    this.hybrid.resetHistory();
    this.ssr.resetHistory();
    this.antialias?.reset();
  }

  /**
   * Draw one frame to the canvas (or the renderer's current target): G-buffer, trace, denoise,
   * composite (and the anti-aliasing). Replaces `renderer.render(scene, camera)`. With your own TAA
   * (`antialias: 'off'`), pass its `jitter` / `projection` (`ScreenSpaceReflectionsPass.render`);
   * with `antialias` on, the upscaler's jitter is used and these are ignored.
   */
  render(camera: THREE.Camera, options: { jitter?: readonly [number, number]; projection?: ArrayLike<number> } = {}) {
    // W123 (T72): the BVH follows moved / animated meshes (a no-op when nothing moved); the probes re-capture a changed scene
    const refit = !!this.trace && this.autoRefit;
    const probes = !!this.rebakeOptions || this.rebakePending || this.rebakeQueue.length > 0;
    if ((refit || probes) && this.scene.matrixWorldAutoUpdate) this.scene.updateMatrixWorld();
    if (refit) this.trace!.refit();
    if (probes) this.updateProbes();
    const aa = this.antialias;
    // the composite renders linear into a target when something reads it after: the upscaler, or last frame's final
    // image as the hit colour ('final'); else straight to the output with the renderer's tone mapping
    const linear = aa ? aa.target : this.finalTarget;
    if (!linear) {
      this.ssr.render(this.scene, camera, options);
      this.hybrid.update();
      this.pipeline.render();
      return;
    }
    // the canvas (or target) size moved: the upscaler's targets follow (and the G-buffer above ratio 1); the 'final'
    // target takes the size the G-buffer is about to render at (the trace copies it before the G-buffer render)
    if (aa?.fit() && aa.ratio > 1) { this.ssr.resetHistory(); this.hybrid.resetHistory(); }
    if (!aa) {
      const size = this.gbufferFollows ? this.renderer.getDrawingBufferSize(_size) : _size.set(this.ssr.gbuffer.width, this.ssr.gbuffer.height);
      if (size.x !== linear.width || size.y !== linear.height) { linear.setSize(size.x, size.y); this.renderer.initRenderTarget(linear); }
    }
    const jitter = aa ? aa.begin(camera) : options;
    try { this.ssr.render(this.scene, camera, jitter); } finally { aa?.end(camera); }
    this.hybrid.update();
    const output = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(linear);
    this.pipeline.render();
    if (aa) aa.resolve(camera, output);
    else { this.renderer.setRenderTarget(output); this.present!.render(); }
    this.renderer.setRenderTarget(output);
  }

  // ---- W123 (T72): hit colour -----------------------------------------------------------------------------------------
  /** The composite's linear image when `hitColor` is 'final' without the upscaler (last frame's, for the next trace). */
  private finalTarget: THREE.RenderTarget | null = null;
  /** `finalTarget` -> the output, with the renderer's tone mapping and output colour space. */
  private present: THREE.RenderPipeline | null = null;
  private hitColorMode: ReflectionsHitColor = 'current';
  /** The G-buffer follows the drawing buffer's size (no fixed `gbufferOptions` size). */
  private gbufferFollows = true;

  /** What a screen-space hit reads (option `hitColor`); see {@link ReflectionsHitColor}. Resets the history. */
  get hitColor(): ReflectionsHitColor { return this.hitColorMode; }
  set hitColor(mode: ReflectionsHitColor) {
    this.hitColorMode = mode;
    this.ssr.settings.hitColor = mode === 'current' ? 'current' : 'history';
    const own = mode === 'final' && !this.antialias;
    if (own && !this.finalTarget) {
      this.finalTarget = new THREE.RenderTarget(this.ssr.gbuffer.width, this.ssr.gbuffer.height, { type: THREE.HalfFloatType, depthBuffer: false });
      this.finalTarget.texture.name = 'Reflections final (hit colour)';
      this.renderer.initRenderTarget(this.finalTarget);
      this.present = new THREE.RenderPipeline(this.renderer);
      this.present.outputNode = vec4((texture(this.finalTarget.texture) as unknown as { rgb: unknown }).rgb as never, 1);
    } else if (!own && this.finalTarget) {
      this.finalTarget.dispose(); this.finalTarget = null;
      this.present!.dispose(); this.present = null;
    }
    // 'final': last frame's linear composite (the upscaler's input when it runs, else finalTarget); 'lit': the G-buffer's
    this.ssr.historySource = mode !== 'final' ? null : (this.antialias?.target ?? this.finalTarget)!.texture;
    this.pipeline.outputColorTransform = !this.antialias && !this.finalTarget;
    this.pipeline.needsUpdate = true;
    this.resetHistory();
  }

  dispose() {
    this.pipeline.dispose();
    this.hybrid.dispose();
    this.ssr.dispose();
    this.trace?.provider.destroy();
    this.antialias?.dispose();
    this.finalTarget?.dispose();
    this.present?.dispose();
    if (this.probes) {
      this.scene.environmentNode = null;
      if (this.ownsProbes) { this.scene.remove(this.probes); this.probes.dispose(); }
    }
  }
}
