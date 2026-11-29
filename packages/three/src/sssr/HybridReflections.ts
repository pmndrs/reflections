// Hybrid resolve (docs/SPEC.md section 5) for three: SSR -> ray-traced hits (optional) -> local
// probes (by coverage) -> environment, by confidence and coverage, with the noisy part denoised
// through the denoise seam (core `createReflectionDenoiseSeam`, any denoiser-core-shaped
// `TemporalDenoiser<SpecularInputs>`, e.g. `FfxReflectionDenoiser` from `denoiser/ffx`).
//
//   const ssr = new ScreenSpaceReflectionsPass(renderer);
//   const hybrid = new HybridReflections(ssr, { probes, environment, environmentIntensity,
//     denoiser: new FfxReflectionDenoiser(ssr.device, { roughnessThreshold: 0.447 ** 2 }) });
//   pipeline.outputNode = renderOutput(hybrid.composite().final);
//   // per frame:
//   ssr.render(scene, camera); hybrid.update(); pipeline.render();
//
// Per frame `update()` renders the composite's raw specular signal (hit x w + (1 - w) x SO x
// probe/env, w the composite's `ssrWeight`: the confidence, depth-aware by default, D2400) into an
// rgba16float target, runs the seam on it with the tracer's hit distance and the
// frame's guides, and copies the denoiser's output into `denoised`. Composites built by
// `composite()` read it where `denoise` is on. Without a denoiser the composite is the raw signal
// (SPEC: "with no denoiser, the resolve falls back to the probe term for rough pixels and to the raw
// trace for mirrors", which is what the raw signal already is).
import * as THREE from 'three/webgpu';
import { float, mrt, uniform, uv, vec3, vec4 } from 'three/tsl';
import {
  createReflectionDenoiseSeam, createReflectionUpsample, DEFAULT_DENOISE_SIGNAL_SCALE, denoiserHitSourceModeOf, denoiserHitSourceOptions, isReflectionsPresetName, mirrorBiasSplit, PassTimer, REFLECTION_PRESET_NAMES, REFLECTION_PRESETS,
  type DenoiserHitSourceMode, type FrameInputs, type ReflectionsPresetName, type ReflectionDenoiseSeam, type ReflectionUpsample, type ReflectionUpsampleSettings, type SpecularInputs, type TemporalDenoiser,
} from '@pmndrs/reflections-core';
import { getGPUTexture } from '../frame/FrameGBuffer';
import { screenSpaceComposite, type ScreenSpaceComposite, type ScreenSpaceCompositeOptions } from './composite';
import type { ScreenSpaceReflectionsPass } from './ScreenSpaceReflectionsPass';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;

export interface HybridReflectionsOptions extends Omit<ScreenSpaceCompositeOptions, 'uv' | 'denoised' | 'denoise' | 'depthAware' | 'specularOcclusionFade' | 'hitMaterialScale' | 'missEnvironmentRoughness' | 'missEnvironmentTracedOnly' | 'missEnvironmentEdge' | 'clearcoatReflection'> {
  /** W132 (T31, D6160): initial `HybridReflections.clearcoatReflection.value` (0 three's coat term, 1 'delta', 2 'base'). Default {@link DEFAULT_CLEARCOAT_REFLECTION}. */
  clearcoatReflection?: number;
  /** W118 (T32, D5880): initial `HybridReflections.specularOcclusionFade.value`. Default 0 (off). */
  specularOcclusionFade?: number;
  /** W122 (T25, D5961): initial `HybridReflections.missEnvironmentRoughness.value`. Default 0 (off). */
  missEnvironmentRoughness?: number;
  /** W130 (T82, D6120): initial `HybridReflections.missEnvironmentTracedOnly.value` (true = 1). Default true. */
  missEnvironmentTracedOnly?: boolean;
  /** W130 (T82, D6120): initial `HybridReflections.missEnvironmentEdge`. Default 0. */
  missEnvironmentEdge?: number;
  /**
   * A denoiser-core `TemporalDenoiser<SpecularInputs>` on the pass's device. Its roughness gate
   * should match the tracer's (FFX: `roughnessThreshold` in alpha, 0.447^2 for our default). Null:
   * no denoising.
   */
  denoiser?: TemporalDenoiser<SpecularInputs> | null;
  /** Motion convention the denoiser reads: 'ndc' (default, denoiser-core / FFX) or 'uv'. */
  denoiserMotion?: 'ndc' | 'uv';
  /** Roughness space the denoiser reads in `guides.roughness`: 'perceptual' (default, FFX's default) or 'alpha'. */
  denoiserRoughness?: 'perceptual' | 'alpha';
  /** Initial value of `HybridReflections.denoiserHitSource`. Default false (or the preset's). */
  denoiserHitSource?: boolean;
  /** Initial value of `HybridReflections.denoiserSampleDirection`. Default false. */
  denoiserSampleDirection?: boolean;
  /**
   * W78 (D5145): `HybridReflections.denoiserKeepHistoryOnBlack`. Default true, applied to a denoiser that has the
   * option when it is attached; false keeps the denoiser's own (FFX's) black handling.
   */
  denoiserKeepHistoryOnBlack?: boolean;
  /** W116 (T81, D5840): initial `HybridReflections.denoiserSignalScale` (core seam `signalScale`). Default 1. */
  denoiserSignalScale?: number;
  /**
   * W77: the denoiser part of a named preset (core `REFLECTION_PRESETS`; none of today's presets has
   * one: 'performance' is half resolution only). Applied with {@link HybridReflections.setDenoiserHitSource}
   * unless the app configured the hit source itself: `denoiserHitSource` given here, or hit-source
   * options already on the denoiser (FFX's constructor), which win. Pass the same preset to the pass.
   * An unknown name warns once and is ignored.
   */
  preset?: ReflectionsPresetName;
}

/** W132 (T31, D6160): the default `HybridReflections.clearcoatReflection` (0 = three's coat term, 1 'delta', 2 'base'). */
export const DEFAULT_CLEARCOAT_REFLECTION = 0;

/** A three StorageTexture for the upsample's full-res outputs (W75). */
const storage = (name: string, w: number, h: number, type: THREE.TextureDataType, format: THREE.AnyPixelFormat) => {
  const t = new THREE.StorageTexture(w, h);
  t.name = name;
  t.type = type;
  t.format = format;
  t.minFilter = t.magFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  return t;
};

type Upsampled = { residual: THREE.StorageTexture; confidence: THREE.StorageTexture; hitDistance: THREE.StorageTexture; source: THREE.StorageTexture };

/** Source codes of `sourceIndex()` (debug view): what filled each pixel's reflection. */
export const HYBRID_SOURCE = {
  background: 0, ssr: 1, traced: 2, probe: 3, environment: 4, rough: 5,
} as const;

export class HybridReflections {
  readonly ssr: ScreenSpaceReflectionsPass;
  readonly options: HybridReflectionsOptions;
  /** The denoiser's output (rgba16float, render size), copied each frame `update()` denoises. */
  readonly denoised: THREE.StorageTexture;
  /**
   * The raw signal as handed to the denoiser (rgba16float render target, `texture`). W128 (T44, D1401): a second target,
   * `textures[1]` (rgba32float), holds the composite's `probeSpecular` of the same pass, which denoised composites read
   * instead of looking the probes up again.
   */
  readonly signalTarget: THREE.RenderTarget;
  /** 1 while composites use the denoised radiance (set by `update()`; read by every composite). */
  readonly denoiseActive = uniform(0);
  /**
   * Depth-aware blend (W22, D2400; the composite's `depthAware`), shared by the signal pass and every
   * composite: 1 (default) keeps the probe off hits it lies behind, 0 = FFX's confidence blend.
   */
  readonly depthAware = uniform(1);
  /**
   * W118 (T32, D5880): with an `ao`, the perceptual roughness below which Lagarde's specular occlusion fades
   * toward 1 on pixels no ray answered (the composite's `specularOcclusionFade`), shared by every composite.
   * 0 (default) = off: near-mirror misses beside an object keep the full term (dark, right under a car,
   * wrong beside a lit object). 0.447 (the tracer's threshold) lifts the dark rims.
   */
  readonly specularOcclusionFade = uniform(0);
  /**
   * W122 (T25, D5961): a perceptual roughness below which misses take three's PMREM of the full environment
   * (`missEnvironment`, default `environment`) instead of the probes (the composite's `missEnvironmentRoughness`),
   * shared by every composite. 0 (default) = off. Live between non-zero values; from 0, `rebuild()` and rebuild the composites
   * (the PMREM lookup is compiled in only when on). Needs `probes` and an environment.
   */
  readonly missEnvironmentRoughness = uniform(0);
  /**
   * W130 (T82, D6120): 1 (default) = `missEnvironmentRoughness` only on traced misses, rays the ray-traced pass
   * traced out of the scene (the composite's `missEnvironmentTracedOnly`); set the tracer's
   * `traceBackgroundMisses` too, or rays that marched into the sky on screen keep the probe. Without RT, 1 leaves
   * every miss on the probes. 0 = every miss (W122: Sponza +7 % orbit flicker, offscreen +10 %). Live.
   */
  readonly missEnvironmentTracedOnly = uniform(1);
  /**
   * W130 (T82, D6120): the composite's `missEnvironmentEdge` (px; 0 = off), read by `rebuild()`: a traced miss
   * beside hits fades to the probe. 4 halves offscreen's added orbit flicker (+5.8 -> +2.8 %).
   */
  missEnvironmentEdge = 0;
  /**
   * W117 (T17, D2800, D5860; the composite's `hitMaterialScale`), shared by the signal pass and every composite:
   * 1 scales screen-space and traced hits by the material's specular occlusion (AO map) and env intensity, as three
   * scales its environment term (at most 1); 0 (default) keeps hits at the full Fresnel weight. Live.
   */
  readonly hitMaterialScale = uniform(0);
  /**
   * W132 (T31, D6160; the composite's `clearcoatReflection`), shared by every composite: what a clear coat's own
   * environment term (three's, left in `lit` by the base swap) becomes: 0 = three's (probes / environment along the
   * coat normal), 1 = 'delta' (that plus the base layer's correction: its hits and occlusion), 2 = 'base' (the base
   * layer's composited radiance). Needs the G-buffer's `clearcoat` target. Live.
   */
  readonly clearcoatReflection = uniform(DEFAULT_CLEARCOAT_REFLECTION);
  /** The tracer's perceptual roughness threshold, for the source view. */
  readonly roughnessThreshold = uniform(0.447);
  /** Denoise when a denoiser is attached. Default true. */
  denoise = true;
  /**
   * W53 (D3660): hand the denoiser a per-pixel hit source (screen-space hit / traced hit / miss,
   * core `HIT_SOURCE`, built by the seam from the tracer's confidence and the ray-traced pass's
   * codes), so a denoiser that supports it keeps them apart (FFX: `separateHitSources: true`, set on
   * the denoiser itself). Default false: the denoiser gets what it got before.
   */
  denoiserHitSource = false;
  /**
   * W78 (X3 phase B, D5140): hand the denoiser each pixel's sample direction and pdf
   * (`SpecularInputs.direction`, the tracer's `outputs.sampleDirection`), so a denoiser that
   * supports it weights samples by BRDF / pdf (FFX: `brdfWeights`, set on the denoiser itself).
   * Needs the pass's `settings.sampleDirection`; without that output nothing is passed. Full
   * resolution only. Default false.
   */
  denoiserSampleDirection = false;
  private warnedSample: 'ratio' | 'half' | 'unsupported' | null = null;
  private keepBlack: boolean;
  private keepBlackExplicit: boolean;
  private keepBlackWarned = false;
  /**
   * W78 (D5145): let black samples keep the denoiser's history, on denoisers that have the option (FFX
   * `keepHistoryOnBlack`, set through `setOptions`). FFX's resolve otherwise writes 0 to its output and history wherever
   * a frame's filtered reflection is black, so a sparse glossy reflection over a dark environment never builds up (the
   * line-spread gate's r 0.15 strip: lost -> x0.95-1.06 of the path tracer's width). Flicker-neutral in W78's
   * measurements (orbit / rest drift within 1 % on 7 scenes). Default true; false keeps FFX's behaviour.
   *
   * Applied when a denoiser is attached and when this property changes, never per frame, so the app's own
   * `denoiser.setOptions({ keepHistoryOnBlack })` after attaching wins (as W77's presets never overwrite a denoiser's
   * own options). A denoiser without the option (Denoiser main before W78) is left alone: silently for the default,
   * with one warning when the app asked for true.
   */
  /**
   * W85 (T36): hand the denoiser's variance (FFX: `denoiser.variance`, Denoiser #25) back to the tracer, so
   * `settings.temporalVarianceGuidedTracing` / `varianceThreshold` add rays where the denoiser is unsure (FFX's
   * variance-guided tracing; the quad's other pixels trace where last frame's variance is above the threshold).
   * Off by default; needs a denoiser with a `variance` getter, else nothing happens.
   */
  denoiserVariance = false;
  get denoiserKeepHistoryOnBlack(): boolean { return this.keepBlack; }
  set denoiserKeepHistoryOnBlack(v: boolean) {
    if (v === this.keepBlack) return;
    this.keepBlack = v;
    this.keepBlackExplicit = true;
    this.applyKeepHistoryOnBlack();
  }
  /**
   * W75 (X5): the joint bilateral upsample's weights (core `ReflectionUpsampleSettings`: plane
   * tolerance, normal power, roughness tolerance, source mask, min weight sum, wide fallback), read
   * every frame with `ssr.settings.reflectionResolution: 'half'`.
   */
  upsampleSettings: ReflectionUpsampleSettings = {};
  /**
   * W75: the half-res path's full-res targets (null until a composite is built in 'half' mode): the
   * upsampled residual (rgba16float, rgb = specular - (1 - ssrWeight) x SO x probeSpecular of the
   * half-res samples, a = their ssrWeight; D5081),
   * confidence, hit distance and source (r32float), read by composites built in 'half' mode.
   */
  get upsampled(): Upsampled | null { return this.up; }
  private seam: ReflectionDenoiseSeam | null = null;
  /** W77: the hit-source mode `setDenoiserHitSource` set last (also applied to a denoiser attached later); null: the app's own. */
  private hitSourceMode: DenoiserHitSourceMode | null = null;
  /** W77: the app's own hit source (the base a preset returns to): `denoiserHitSource` as constructed, and the attached denoiser's own mode. */
  private readonly baseDenoiserHitSource: boolean;
  private denoiserBaseMode: DenoiserHitSourceMode = 'off';
  /** W77: a preset's hit source still to apply when a denoiser is attached (dropped once the app's own setting wins). */
  private presetMode: DenoiserHitSourceMode | undefined;
  /**
   * W77: set when a hit-source mode other than 'off' could not reach the denoiser (it has no
   * `setOptions`): the per-pixel source is still handed over, but the denoiser may ignore it. Warned once.
   */
  hitSourceUnsupported = false;
  private readonly quad: THREE.QuadMesh;
  private readonly signalMaterial = new THREE.NodeMaterial();
  private ran = false;
  /**
   * W75: the resolution the signal / residual materials were built for, and the one the app's last
   * `composite()` was.
   */
  private builtFamily: 'full' | 'half' = 'full';
  private get builtHalf(): boolean { return this.builtFamily === 'half'; }
  private appFamily: 'full' | 'half' | null = null;
  private warnedStale: 'full' | 'half' | null = null;
  private up: Upsampled | null = null;
  private upsample: ReflectionUpsample | null = null;
  private residualTarget: THREE.RenderTarget | null = null;
  private readonly residualMaterial = new THREE.NodeMaterial();
  private residualQuad: THREE.QuadMesh | null = null;
  /** Maps a half-res target's uv to the full-res uv of its sample pixel (2x, 2y): uv x scale - offset. */
  private readonly halfUVScale = uniform(new THREE.Vector2(1, 1));
  private readonly halfUVOffset = uniform(new THREE.Vector2(0, 0));
  private timer: PassTimer | null = null;
  private timerDone: (() => void) | undefined;

  constructor(ssr: ScreenSpaceReflectionsPass, options: HybridReflectionsOptions = {}) {
    this.ssr = ssr;
    this.options = options;
    const { width: w, height: h } = ssr.gbuffer;
    this.denoised = new THREE.StorageTexture(w, h);
    this.denoised.name = 'hybrid denoised specular';
    this.denoised.type = THREE.HalfFloatType;
    this.denoised.minFilter = this.denoised.magFilter = THREE.NearestFilter;
    this.denoised.generateMipmaps = false;
    // W128 (T44): MRT, the signal and the probe term (MRT outputs bind by texture name)
    this.signalTarget = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, count: 2 });
    this.signalTarget.textures[0].name = 'output';
    this.signalTarget.textures[1].name = 'probeSpecular';
    this.signalTarget.textures[1].type = THREE.FloatType; // rgba32float: the composite reads the term as it computed it (f16 moved carConcept up to 5 / 255)
    for (const t of this.signalTarget.textures) { t.minFilter = t.magFilter = THREE.NearestFilter; t.generateMipmaps = false; }
    this.quad = new THREE.QuadMesh(this.signalMaterial);
    this.denoiserHitSource = this.baseDenoiserHitSource = options.denoiserHitSource ?? false;
    // W77: the preset's denoiser part, unless the app set denoiserHitSource (checked again against the denoiser's own options in setDenoiser)
    if (options.preset !== undefined && !isReflectionsPresetName(options.preset)) {
      console.warn(`HybridReflections: unknown preset '${String(options.preset)}' (${REFLECTION_PRESET_NAMES.join(', ')}); ignored`);
    } else if (options.preset && options.denoiserHitSource === undefined) this.presetMode = REFLECTION_PRESETS[options.preset].denoiser.hitSource;
    this.denoiserSampleDirection = options.denoiserSampleDirection ?? false;
    this.specularOcclusionFade.value = options.specularOcclusionFade ?? 0;
    this.missEnvironmentRoughness.value = options.missEnvironmentRoughness ?? 0;
    this.clearcoatReflection.value = options.clearcoatReflection ?? DEFAULT_CLEARCOAT_REFLECTION;
    this.missEnvironmentTracedOnly.value = options.missEnvironmentTracedOnly === false ? 0 : 1;
    this.missEnvironmentEdge = options.missEnvironmentEdge ?? 0;
    this.keepBlack = options.denoiserKeepHistoryOnBlack ?? true;
    this.keepBlackExplicit = options.denoiserKeepHistoryOnBlack !== undefined;
    this.setDenoiser(options.denoiser ?? null);
  }

  /**
   * W77 (W53, D3660): what the denoiser gets as a per-pixel hit source and how it uses it: 'off',
   * 'hits' (screen-space vs traced hits kept apart; misses blend with either) or 'all'. Sets
   * `denoiserHitSource` and the denoiser's own options (core `denoiserHitSourceOptions`, FFX's names)
   * through its `setOptions` when it has one; warns once when a mode other than 'off' can't reach the
   * denoiser. Drops the denoiser's history. Kept for a denoiser attached later.
   */
  setDenoiserHitSource(mode: DenoiserHitSourceMode) {
    this.hitSourceMode = mode;
    this.presetMode = undefined;
    this.denoiserHitSource = mode !== 'off';
    this.applyHitSourceMode();
    this.resetHistory();
  }

  /**
   * W77: back to the app's own hit source: `denoiserHitSource` as constructed, and the attached denoiser's
   * own options as it was built with (what `applyReflectionsPreset` does for a preset without one).
   */
  restoreDenoiserHitSource() {
    if (this.hitSourceMode === null) return;
    this.hitSourceMode = null;
    this.presetMode = undefined;
    this.denoiserHitSource = this.baseDenoiserHitSource;
    const d = this.seam?.denoiser as { setOptions?: (o: object) => void } | undefined;
    if (d && typeof d.setOptions === 'function') d.setOptions(denoiserHitSourceOptions(this.denoiserBaseMode));
    this.resetHistory();
  }

  /** The mode `setDenoiserHitSource` (or a preset) set, or null for the app's own. */
  get denoiserHitSourceMode(): DenoiserHitSourceMode | null { return this.hitSourceMode; }

  private applyHitSourceMode() {
    const mode = this.hitSourceMode, d = this.seam?.denoiser as { setOptions?: (o: object) => void } | undefined;
    if (mode === null || !d) return;
    this.denoiserHitSource = mode !== 'off';
    if (typeof d.setOptions === 'function') d.setOptions(denoiserHitSourceOptions(mode));
    else if (mode !== 'off') {
      if (!this.hitSourceUnsupported) console.warn(`HybridReflections: hit source '${mode}' needs a denoiser that takes it (FFX: setOptions, or pass denoiserHitSourceOptions('${mode}') to its constructor); this one has no setOptions`);
      this.hitSourceUnsupported = true;
    }
  }

  private signalScale: number | undefined;
  /**
   * W116 (T81, D5840): the denoise seam's signal scale: the denoiser filters the radiance times this and
   * the seam divides its output by it (FFX's weights are tuned in absolute radiance). Below 1 bright
   * reflections survive the denoiser (a neon strip in a polished floor: 7 % of its energy left at 1, 78 %
   * at 1/16) but so do flickering highlights (carConcept orbit +8 % at 0.25), so the default is 1 (no
   * extra pass). Setting it resets the denoiser's history.
   */
  get denoiserSignalScale(): number { return this.seam?.signalScale ?? this.signalScale ?? DEFAULT_DENOISE_SIGNAL_SCALE; }
  set denoiserSignalScale(s: number) {
    this.signalScale = s;
    if (this.seam) this.seam.signalScale = s;
  }

  /** The attached denoiser (null: none). */
  get denoiser(): TemporalDenoiser<SpecularInputs> | null { return this.seam?.denoiser ?? null; }
  /** The seam (guides of the last frame, for debug). */
  get denoiseSeam(): ReflectionDenoiseSeam | null { return this.seam; }

  /** Attach or swap the denoiser (null detaches). The old one is not disposed. */
  setDenoiser(denoiser: TemporalDenoiser<SpecularInputs> | null) {
    this.seam?.destroy();
    this.seam = denoiser ? createReflectionDenoiseSeam(this.ssr.device, {
      denoiser, motion: this.options.denoiserMotion, roughness: this.options.denoiserRoughness,
      signalScale: this.signalScale ?? this.options.denoiserSignalScale,
    }) : null;
    // W77: the denoiser's own hit-source options (FFX's public `options`) are the app's base; options the
    // app built it with win over a preset's
    this.denoiserBaseMode = denoiserHitSourceModeOf((denoiser as { options?: { separateHitSources?: boolean; missesMatchAnySource?: boolean } } | null)?.options);
    if (this.presetMode !== undefined && denoiser) {
      if (this.denoiserBaseMode === 'off') this.hitSourceMode = this.presetMode;
      this.presetMode = undefined;
    }
    this.applyHitSourceMode();
    this.applyKeepHistoryOnBlack();
    this.rebuild();
  }

  /**
   * Rebuild the signal pass after changing `options` (probes, environment, ao: e.g. on a scene
   * switch); composites built before keep their old sources, so rebuild those too. Drops history.
   */
  rebuild() {
    this.builtFamily = this.frameFamily ?? (this.wantHalf ? 'half' : 'full');
    if (this.builtHalf) {
      // W75 (X5): at half res, each texel composites its sample pixel (2x, 2y) of the full-res G-buffer
      const at = uv().mul(this.halfUVScale).sub(this.halfUVOffset);
      const s = this.compositeAt({ uv: at, signalOnly: true });
      this.signalMaterial.fragmentNode = mrt({ output: vec4(s.signal, 1), probeSpecular: vec4(s.probeSpecular, 1) });
      const c = this.compositeAt({ uv: at });
      // the hit part of the half-res specular and its weight (D5081): the probe part is redone per full-res pixel
      this.residualMaterial.fragmentNode = vec4(c.specular.sub(c.ssrWeight.oneMinus().mul(c.specularOcclusion).mul(c.probeSpecular)), c.ssrWeight);
      this.residualMaterial.needsUpdate = true;
    } else {
      // the signal as rendered: full screen, no denoised input; W128 (T44, D1401): and its probe term, for the composites
      const s = this.composite({ signalOnly: true });
      this.signalMaterial.fragmentNode = mrt({ output: vec4(s.signal, 1), probeSpecular: vec4(s.probeSpecular, 1) });
    }
    this.signalMaterial.needsUpdate = true;
    this.ran = false;
  }

  /** W75: the tracer's settings ask for half-res reflections. */
  private get wantHalf(): boolean { return (this.ssr.settings.reflectionResolution ?? 'full') === 'half'; }
  /** W75: the resolution the pass traced the last frame at (latched there; null before the first trace). */
  private get frameFamily(): 'full' | 'half' | null { return this.ssr.traceFrame ? this.ssr.resolution : null; }

  /**
   * Build a composite (TSL nodes) that uses the denoised radiance while the denoiser runs. Pass a
   * `uv` to composite at another screen uv (e.g. a debug grid cell).
   */
  composite(opts: { uv?: N; signalOnly?: boolean } = {}): ScreenSpaceComposite {
    // W75: with reflectionResolution 'half' at call time, composites read the upsampled residual.
    // Between 'full' and 'half' the app rebuilds its composites (update() warns once when they are stale).
    if (!opts.signalOnly) this.appFamily = this.wantHalf ? 'half' : 'full';
    if (this.wantHalf && !opts.signalOnly) return this.compositeAt({ uv: opts.uv ?? uv(), upsampled: this.ensureUpsampled() });
    return this.compositeAt(opts);
  }

  private compositeAt(opts: { uv?: N; signalOnly?: boolean; upsampled?: ScreenSpaceCompositeOptions['upsampled'] }): ScreenSpaceComposite {
    const { denoiser: _d, denoiserMotion: _m, denoiserRoughness: _r, denoiserHitSource: _h, denoiserSampleDirection: _s, denoiserKeepHistoryOnBlack: _k, preset: _p, specularOcclusionFade: _f, missEnvironmentRoughness: _me, missEnvironmentTracedOnly: _mt, missEnvironmentEdge: _mx, clearcoatReflection: _cr, ...rest } = this.options;
    return screenSpaceComposite(this.ssr, {
      ...rest, uv: opts.uv ?? uv(),
      denoised: opts.signalOnly ? null : this.denoised, denoise: this.denoiseActive, depthAware: this.depthAware,
      // W128 (T44, D1401): denoised (denoiseActive 1: the signal pass ran this frame), `final` reads its probe term
      denoisedProbeSpecular: opts.signalOnly || opts.upsampled ? null : this.signalTarget.textures[1],
      specularOcclusionFade: this.specularOcclusionFade, hitMaterialScale: this.hitMaterialScale, missEnvironmentRoughness: this.missEnvironmentRoughness, missEnvironmentTracedOnly: this.missEnvironmentTracedOnly, missEnvironmentEdge: this.missEnvironmentEdge, clearcoatReflection: this.clearcoatReflection,
      ...(opts.upsampled ? { upsampled: opts.upsampled } : {}),
    });
  }

  /** W75: the upsample's full-res three targets, sized to the G-buffer. */
  private ensureUpsampled(): Upsampled {
    const { width: w, height: h } = this.ssr.gbuffer;
    this.up ??= {
      residual: storage('hybrid upsampled residual', w, h, THREE.HalfFloatType, THREE.RGBAFormat),
      confidence: storage('hybrid upsampled confidence', w, h, THREE.FloatType, THREE.RedFormat),
      hitDistance: storage('hybrid upsampled hit distance', w, h, THREE.FloatType, THREE.RedFormat),
      source: storage('hybrid upsampled source', w, h, THREE.FloatType, THREE.RedFormat),
    };
    return this.up;
  }

  /** With the pass's `timestamps`: GPU ms of the last half-res frame's upsample ('upsample'); empty in 'full' mode. */
  async readTimings(): Promise<ReadonlyMap<string, number>> {
    if (!this.timer || !this.builtHalf) return new Map();
    this.timerDone?.(); this.timerDone = undefined;
    await this.timer.read();
    return new Map(this.timer.timings);
  }

  /** Per frame, after `ssr.render()` (or `ssr.trace()`): render the signal and denoise it. */
  update() {
    const frame = this.ssr.gbuffer.frame;
    const tracer = this.ssr.tracer;
    this.roughnessThreshold.value = this.ssr.settings.roughnessThreshold ?? 0.447;
    // W75: follow the resolution the pass latched for this frame (review fix 5), not the settings: a
    // change rebuilds the signal / residual materials; composites the app built keep theirs
    const family = this.frameFamily;
    if (family && family !== this.builtFamily) this.rebuild();
    if (family && this.appFamily && family !== this.appFamily && this.warnedStale !== family) {
      this.warnedStale = family;
      console.warn(`HybridReflections: the pass now traces at ${family} resolution but the last composite() was built for ${this.appFamily}; rebuild the composites, or reflections are wrong`);
    }
    if (family === 'full') this.releaseHalf();
    if (family === 'half' && frame && tracer) { this.updateHalf(frame); return; }
    if (!this.seam || !this.denoise || !frame || !tracer) { this.denoiseActive.value = 0; this.ran = false; return; }
    const { renderer } = this.ssr;
    const { width: w, height: h } = frame;
    if (this.signalTarget.width !== w || this.signalTarget.height !== h) {
      this.signalTarget.setSize(w, h);
      (this.denoised as unknown as { setSize(w: number, h: number): void }).setSize(w, h);
    }
    if (!this.ran) this.seam.resetHistory(); // re-enabled after a pause: stale history
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.signalTarget);
    this.quad.render(renderer);
    renderer.setRenderTarget(prev);
    const direction = this.sampleDirectionFor(tracer.outputs.sampleDirection);
    const out = this.seam.dispatch(frame, {
      radiance: getGPUTexture(renderer, this.signalTarget.texture),
      hitDistance: tracer.outputs.hitDistance,
      ...(direction ? { direction } : {}),
    }, this.denoiserHitSource ? {
      confidence: tracer.outputs.confidence,
      traceSource: this.ssr.rayTracing ? getGPUTexture(renderer, this.ssr.source) : null,
    } : null);
    if (!(renderer as N).backend.get(this.denoised)?.texture) renderer.initTexture(this.denoised);
    const device = this.ssr.device;
    const enc = device.createCommandEncoder({ label: 'hybrid denoised copy' });
    enc.copyTextureToTexture({ texture: out }, { texture: getGPUTexture(renderer, this.denoised) }, [w, h]);
    device.queue.submit([enc.finish()]);
    this.denoiseActive.value = 1;
    this.ran = true;
    // W85 (T36): this frame's variance guides the next frame's extra rays (the tracer runs before the denoiser)
    this.ssr.variance = this.denoiserVariance ? ((this.seam.denoiser as { variance?: GPUTexture }).variance ?? null) : null;
  }

  /** W78 (D5145): `denoiserKeepHistoryOnBlack` onto the attached denoiser, when it has the option. */
  private applyKeepHistoryOnBlack() {
    const d = this.seam?.denoiser as { options?: Record<string, unknown>; setOptions?: (o: Record<string, unknown>) => void } | undefined;
    if (!d) return;
    if (!d.setOptions || !d.options || !('keepHistoryOnBlack' in d.options)) {
      if (this.keepBlack && this.keepBlackExplicit && !this.keepBlackWarned) {
        this.keepBlackWarned = true;
        console.warn('HybridReflections: denoiserKeepHistoryOnBlack needs a denoiser with that option (FFX from the Denoiser repo after W78); ignored');
      }
      return;
    }
    if (d.options.keepHistoryOnBlack !== this.keepBlack) d.setOptions({ keepHistoryOnBlack: this.keepBlack });
  }

  /**
   * W78 (D5140, review fixes): the sample direction to hand the denoiser this frame, or undefined. Not with
   * `rayReuse: 'ratio'` (its resolve already mixed the rays, so a pixel's value is no longer its own ray's; warns
   * once). With it, the denoiser's target lobe follows the alpha the tracer actually sampled this frame
   * (`brdfAlphaScale`, the sample share of `mirrorBiasSplit` of `outputs.settings`, the resolved settings the
   * tracer ran: compensation counts only while the cone filter really ran; while its pipelines build, or where
   * it is unavailable, the tracer samples the full lobe). Set on denoisers with a `setOptions` (FFX), so apps don't repeat that gating.
   */
  private sampleDirectionFor(t: GPUTexture | undefined): GPUTexture | undefined {
    if (!this.denoiserSampleDirection || !t) return undefined;
    const s = this.ssr.settings;
    if (s.rayReuse === 'ratio') {
      if (this.warnedSample !== 'ratio') { this.warnedSample = 'ratio'; console.warn("HybridReflections: denoiserSampleDirection is skipped with rayReuse 'ratio' (its resolve already mixed the samples)"); }
      return undefined;
    }
    // W76: from the settings the tracer resolved and ran this frame (its defaults, and 'off' while the cone builds)
    const ran = this.ssr.tracer?.outputs.settings;
    const scale = ran ? mirrorBiasSplit(ran).sample : 1;
    const d = this.seam?.denoiser as { options?: Record<string, unknown>; setOptions?: (o: Record<string, unknown>) => void } | undefined;
    // a denoiser without BRDF weights (Denoiser main before W78) gets nothing: one warning, no options written into it
    if (!d?.setOptions || !d.options || !('brdfAlphaScale' in d.options)) {
      if (this.warnedSample !== 'unsupported') { this.warnedSample = 'unsupported'; console.warn('HybridReflections: denoiserSampleDirection needs a denoiser with BRDF weights (FFX brdfWeights, Denoiser repo after W78); not handed on'); }
      return undefined;
    }
    d.setOptions({ brdfAlphaScale: scale });
    return t;
  }

  /**
   * W75 (X5) 'half': the signal at half res (each texel at its sample pixel), the seam on the half
   * frame, the hit part `specular - (1 - ssrWeight) SO probeSpecular` and ssrWeight at half res (D5081), then core's joint bilateral upsample
   * of the residual, confidence, hit distance and source into the full-res targets composites read.
   */
  private updateHalf(frame: FrameInputs) {
    if (this.denoiserSampleDirection && this.warnedSample !== 'half') {
      this.warnedSample = 'half';
      console.warn("HybridReflections: denoiserSampleDirection isn't handed on at reflectionResolution 'half' (the denoiser runs without it)");
    }
    const { renderer } = this.ssr;
    const device = this.ssr.device;
    const half = this.ssr.traceFrame!;
    const { width: hw, height: hh } = half;
    const { width: w, height: h } = frame;
    this.halfUVScale.value.set(2 * hw / w, 2 * hh / h);
    this.halfUVOffset.value.set(0.5 / w, 0.5 / h);
    const sizeTo = (t: { width: number; height: number }, x: number, y: number) => {
      if (t.width !== x || t.height !== y) (t as unknown as { setSize(w: number, h: number): void }).setSize(x, y);
    };
    const init = (t: THREE.Texture) => { if (!(renderer as N).backend.get(t)?.texture) renderer.initTexture(t); };
    sizeTo(this.signalTarget, hw, hh);
    sizeTo(this.denoised, hw, hh);
    this.residualTarget ??= new THREE.RenderTarget(hw, hh, { type: THREE.HalfFloatType, depthBuffer: false });
    this.residualTarget.texture.name = 'hybrid half-res residual';
    sizeTo(this.residualTarget, hw, hh);
    const up = this.ensureUpsampled();
    for (const t of Object.values(up)) sizeTo(t, w, h);
    const prev = renderer.getRenderTarget();
    const denoising = !!this.seam && this.denoise;
    if (denoising) {
      if (!this.ran) this.seam!.resetHistory();
      renderer.setRenderTarget(this.signalTarget);
      this.quad.render(renderer);
      const out = this.seam!.dispatch(half, {
        radiance: getGPUTexture(renderer, this.signalTarget.texture),
        hitDistance: this.ssr.tracer!.outputs.hitDistance,
      }, this.denoiserHitSource ? {
        confidence: this.ssr.tracer!.outputs.confidence,
        traceSource: this.ssr.rayTracing ? getGPUTexture(renderer, this.ssr.source) : null,
      } : null);
      init(this.denoised);
      const enc = device.createCommandEncoder({ label: 'hybrid denoised copy (half)' });
      enc.copyTextureToTexture({ texture: out }, { texture: getGPUTexture(renderer, this.denoised) }, [hw, hh]);
      device.queue.submit([enc.finish()]);
    } else init(this.denoised);
    this.denoiseActive.value = denoising ? 1 : 0;
    this.ran = denoising;
    // the residual of the half-res samples (denoised, or the raw signal without the denoiser)
    this.residualQuad ??= new THREE.QuadMesh(this.residualMaterial);
    renderer.setRenderTarget(this.residualTarget);
    this.residualQuad.render(renderer);
    renderer.setRenderTarget(prev);
    if (!this.upsample || this.upsample.width !== w || this.upsample.height !== h) {
      this.upsample?.destroy();
      this.upsample = createReflectionUpsample(device, { width: w, height: h });
    }
    for (const t of Object.values(up)) init(t);
    if (this.ssr.timestamps && !this.timer && PassTimer.supported(device)) this.timer = new PassTimer(device, 2);
    const enc = device.createCommandEncoder({ label: 'hybrid upsample' });
    this.timer?.begin();
    this.upsample.dispatch(enc, {
      frame,
      radiance: getGPUTexture(renderer, this.residualTarget.texture),
      hitDistance: getGPUTexture(renderer, this.ssr.hitDistance),
      confidence: getGPUTexture(renderer, this.ssr.confidence),
      weightInAlpha: true, // the residual's alpha is ssrWeight (D5081): a plain weighted mean, not a ray length
      source: this.ssr.rayTracing && this.ssr.traced ? getGPUTexture(renderer, this.ssr.source) : null,
      targets: {
        radiance: getGPUTexture(renderer, up.residual), confidence: getGPUTexture(renderer, up.confidence),
        hitDistance: getGPUTexture(renderer, up.hitDistance), source: getGPUTexture(renderer, up.source),
      },
    }, this.upsampleSettings, this.timer?.pass('upsample'));
    this.timerDone = this.timer?.end(enc);
    device.queue.submit([enc.finish()]);
  }

  /**
   * W75 (review fix 4): frames at full res free the half-res path's internal targets, and shrink the
   * upsampled targets to 1x1 unless the app's composites still read them (built for half res).
   */
  private releaseHalf() {
    this.upsample?.destroy(); this.upsample = null;
    this.residualTarget?.dispose(); this.residualTarget = null;
    if (this.up && this.appFamily !== 'half') {
      for (const t of Object.values(this.up)) if (t.width !== 1 || t.height !== 1) (t as unknown as { setSize(w: number, h: number): void }).setSize(1, 1);
    }
  }

  /** Drop the denoiser's history (camera cut, scene switch). */
  resetHistory() { this.seam?.resetHistory(); }

  /**
   * Debug: which source filled each pixel (HYBRID_SOURCE): background, SSR hit (the composite's
   * `ssrWeight` >= 0.5; FFX's confidence with the depth-aware blend off),
   * traced hit, rough (above the threshold, probe/env only), else the miss's fallback (probe where
   * local coverage >= 0.5, environment otherwise).
   */
  static sourceIndex(c: ScreenSpaceComposite, roughnessThreshold: N): N {
    const src = c.source.add(0.5).floor();
    const traced = src.equal(1).or(src.equal(4));
    const fallback = c.coverage.greaterThanEqual(0.5).select(float(HYBRID_SOURCE.probe), float(HYBRID_SOURCE.environment));
    const rough = c.roughness.greaterThanEqual(roughnessThreshold);
    return c.geometry.not().select(float(HYBRID_SOURCE.background),
      traced.select(float(HYBRID_SOURCE.traced),
        c.ssrWeight.greaterThanEqual(0.5).select(float(HYBRID_SOURCE.ssr),
          rough.select(float(HYBRID_SOURCE.rough), fallback))));
  }

  /** Debug colours for `sourceIndex`: SSR green, traced blue, probe orange, environment magenta, rough grey. */
  static sourceColor(c: ScreenSpaceComposite, roughnessThreshold: N): N {
    const s = HybridReflections.sourceIndex(c, roughnessThreshold);
    return s.equal(HYBRID_SOURCE.ssr).select(vec3(0.15, 0.85, 0.25),
      s.equal(HYBRID_SOURCE.traced).select(vec3(0.2, 0.45, 1),
        s.equal(HYBRID_SOURCE.probe).select(vec3(1, 0.55, 0.1),
          s.equal(HYBRID_SOURCE.environment).select(vec3(0.85, 0.2, 0.85),
            s.equal(HYBRID_SOURCE.rough).select(vec3(0.35), vec3(0.02, 0.03, 0.08))))));
  }

  dispose() {
    this.seam?.destroy();
    this.seam = null;
    this.upsample?.destroy();
    this.residualTarget?.dispose();
    this.residualMaterial.dispose();
    if (this.up) for (const t of Object.values(this.up)) t.dispose();
    this.timer?.destroy();
    this.denoised.dispose();
    this.signalTarget.dispose();
    this.signalMaterial.dispose();
  }
}
