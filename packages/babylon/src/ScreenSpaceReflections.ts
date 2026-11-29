// Screen-space reflections on a Babylon.js WebGPUEngine: the frame contract from a Babylon G-buffer
// (./frame.ts) and the core tracer (@pmndrs/reflections-core, sssr/) on Babylon's own GPUDevice.
// The adapter does no tracing maths: it maps Babylon's conventions onto the contract
// (./conventions.ts), dispatches core, and hands core's outputs back to Babylon as InternalTextures
// that share core's allocations (no copies).
//
// The radiance fallback is core's seam: `probeRadianceFallback(probes.set)` over a BabylonProbeSet
// (local probes + the environment slot, captured from Babylon) or, without probes, the constant
// `settings.fallbackColor`. So `radiance` is FFX SSSR's lerp(fallback, hit, confidence) for every
// reflective pixel, rough ones included (classify writes the fallback at their roughness), and a
// composite only multiplies it by the split-sum weight (./composite.ts). Glossy misses take the
// fallback at the pixel's roughness too (core's `fallbackRoughness`, default 'surface', D3100;
// 'mirror' is FFX's roughness-0 lookup).
//
//   const ssr = new ScreenSpaceReflections({ engine, probes });
//   ssr.configure(width, height);              // allocates; rebuild the frame graph after
//   ssr.dispatch(gbuffer, camera);             // per frame, after the G-buffer render
//   ssr.radiance / ssr.confidence / ssr.hitDistance   // InternalTextures for post processes
//
// Denoising (SPEC "Denoise seam"; rule 9: it lives in the denoiser repo): pass any denoiser-core-shaped
// `TemporalDenoiser<SpecularInputs>` (e.g. `FfxReflectionDenoiser` from denoiser/ffx, created on
// `getDevice(engine)`, gated at the tracer's threshold: `roughnessThreshold: 0.447 ** 2`) as `denoiser`.
// core's seam feeds it the frame contract (roughness through `roughnessUnpack`, normals unpacked, the
// motion as an NDC delta of the flipped projection, D1801), and `radiance` then holds the denoised
// signal: a texture of the adapter's own that each dispatch fills (the denoiser's output, or the raw
// radiance while not denoising), so a frame graph built once keeps reading the right one.
import type { Camera } from '@babylonjs/core/Cameras/camera.js';
import type { AbstractEngine } from '@babylonjs/core/Engines/abstractEngine.js';
import type { InternalTexture } from '@babylonjs/core/Materials/Textures/internalTexture.js';
import {
  constantRadianceFallback, createScreenSpaceReflections, probeRadianceFallback, screenSpaceInputsFromFrame,
  createReflectionDenoiseSeam,
  type FrameInputs, type RadianceFallback, type ReflectionDenoiseSeam, type ScreenSpaceReflections as CoreTracer,
  type ScreenSpaceReflectionsSettings, type ScreenSpaceVariant, type SpecularInputs, type TemporalDenoiser,
} from '@pmndrs/reflections-core';
import { BabylonFrame, type BabylonFrameOptions, type BabylonGBuffer } from './frame';
import { asWebGPUEngine, getDevice, wrapGPUTexture } from './internal/babylonWebGPU';
import type { BabylonProbeSet } from './probes';

export interface ScreenSpaceReflectionsOptions {
  /** An initialized WebGPUEngine (after `await engine.initAsync()`). */
  engine: AbstractEngine;
  /**
   * Probes (and the environment slot) for misses and rough pixels, through core's probe radiance
   * fallback. Fixed at construction: the fallback is part of the tracer's pipelines. Default: none,
   * the constant `settings.fallbackColor`.
   */
  probes?: BabylonProbeSet | null;
  /** 'auto' (default): 'subgroups' when the device has the feature (WebGPUEngine `enableAllFeatures`). */
  variant?: 'auto' | ScreenSpaceVariant;
  /** Tracer settings, read every dispatch (perceptual `roughnessThreshold`, default 0.447). */
  settings?: ScreenSpaceReflectionsSettings;
  /** Frame options (./frame.ts). */
  frame?: BabylonFrameOptions;
  /** Per-pass GPU timestamps (`readTimings()`); needs 'timestamp-query'. Default false. */
  timestamps?: boolean;
  /**
   * A denoiser-core `TemporalDenoiser<SpecularInputs>` on Babylon's device (`getDevice(engine)`; an
   * optional peer, never a dependency). Gate it at the tracer's threshold (FFX compares alpha:
   * `roughnessThreshold: 0.447 ** 2`). With one, `radiance` is the denoised signal and the blue-noise
   * pattern advances every frame (`settings.frameIndex` unset). Default: none, the raw signal.
   */
  denoiser?: TemporalDenoiser<SpecularInputs> | null;
}

export class ScreenSpaceReflections {
  readonly engine: AbstractEngine;
  readonly device: GPUDevice;
  readonly frame: BabylonFrame;
  readonly probes: BabylonProbeSet | null;
  /**
   * Tracer settings, read every dispatch. `iblFactor` scales the fallback (Babylon: scene.environmentIntensity). `frameIndex`
   * (default: the frame's) fixes the noise pattern: there is no denoiser here, so a fixed one keeps a still view still.
   * With a denoiser, leave `frameIndex` unset: the denoiser accumulates over the changing pattern.
   * `minTraversalOccupancy` is pinned to 0 here (core's default since W101, D5560; FFX's early exit is 4): glossy rays
   * march to the end instead of stopping when few rays of their subgroup still march. Which rays share a subgroup
   * follows the ray list's atomic append order, which changes every dispatch, so with the early exit the same frame
   * traced twice differs in ~13k confidence texels at 1280x720; nothing denoises that here, so it stays 0 even if
   * core's default changes (D5521).
   */
  settings: ScreenSpaceReflectionsSettings;
  /**
   * Trace screen-space rays. Off: every reflective pixel takes the radiance fallback at its own
   * roughness (core classify with a zero roughness threshold), i.e. probes / environment only.
   */
  enabled = true;
  /** Denoise the traced signal when a denoiser was given (and SSR is on). */
  denoise = true;
  /** The denoise seam (null without a denoiser). */
  readonly seam: ReflectionDenoiseSeam | null;
  /** The last frame's inputs, as handed to core (debug, the denoise seam). */
  lastFrame: FrameInputs | null = null;
  private readonly variantOption: 'auto' | ScreenSpaceVariant;
  private readonly fallback: RadianceFallback;
  private readonly timestamps: boolean;
  private tracer: CoreTracer | null = null;
  private wrapped: { radiance: InternalTexture; rawRadiance: InternalTexture; confidence: InternalTexture; hitDistance: InternalTexture } | null = null;
  /** With a denoiser: the stable rgba16float behind `radiance` (denoised, or the raw radiance copied while not denoising). */
  private output: GPUTexture | null = null;
  /** The denoiser ran last frame (its history is current). */
  private ran = false;

  constructor(options: ScreenSpaceReflectionsOptions) {
    asWebGPUEngine(options.engine);
    this.engine = options.engine;
    this.device = getDevice(options.engine);
    this.frame = new BabylonFrame(options.engine, options.frame);
    this.probes = options.probes ?? null;
    this.settings = { minTraversalOccupancy: 0, ...options.settings };
    this.variantOption = options.variant ?? 'auto';
    this.timestamps = options.timestamps ?? false;
    this.fallback = this.probes ? probeRadianceFallback(this.probes.set) : constantRadianceFallback();
    this.seam = options.denoiser ? createReflectionDenoiseSeam(this.device, { denoiser: options.denoiser }) : null;
  }

  /** True when the next dispatch denoises (a denoiser was given, `denoise` and SSR are on). */
  get denoising() { return !!this.seam && this.denoise && this.enabled; }
  /** Forget the camera's and the denoiser's history (camera cut, scene switch). */
  resetHistory() { this.frame.resetHistory(); this.seam?.resetHistory(); }

  get width() { return this.tracer?.width ?? 0; }
  get height() { return this.tracer?.height ?? 0; }
  get variant(): ScreenSpaceVariant | null { return this.tracer?.variant ?? null; }
  /** The core tracer (its raw outputs, lists and counters). Null before `configure()`. */
  get core(): CoreTracer | null { return this.tracer; }

  /**
   * (Re)allocates the tracer for a render size. Call before building the frame graph and on resize,
   * then re-read the output textures (they are new allocations).
   */
  configure(width: number, height: number) {
    if (this.tracer && this.tracer.width === width && this.tracer.height === height) return;
    this.disposeTracer();
    this.tracer = createScreenSpaceReflections(this.device, {
      width, height, depthInverted: this.frame.conventions.depthInverted, variant: this.variantOption,
      radianceFallback: this.fallback, timestamps: this.timestamps,
    });
    const o = this.tracer.outputs;
    if (this.seam) {
      this.output = this.device.createTexture({
        label: 'babylon ssr: radiance (denoised)', size: [width, height], format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
      });
      this.ran = false;
    }
    const raw = wrapGPUTexture(this.engine, o.radiance);
    this.wrapped = {
      radiance: this.output ? wrapGPUTexture(this.engine, this.output) : raw,
      rawRadiance: raw,
      confidence: wrapGPUTexture(this.engine, o.confidence),
      hitDistance: wrapGPUTexture(this.engine, o.hitDistance),
    };
  }

  private out(): NonNullable<ScreenSpaceReflections['wrapped']> {
    if (!this.wrapped) throw new Error('ScreenSpaceReflections: call configure(width, height) first');
    return this.wrapped;
  }
  /**
   * rgba16float: lerp(fallback, hit, confidence) in rgb, world ray length in w; denoised with a denoiser
   * (then w is the denoiser's). Babylon render-target orientation.
   */
  get radiance(): InternalTexture { return this.out().radiance; }
  /** The tracer's raw radiance (the same texture as `radiance` without a denoiser). */
  get rawRadiance(): InternalTexture { return this.out().rawRadiance; }
  /** r32float: hit confidence in [0, 1]; 0 for misses, rough pixels and the background. */
  get confidence(): InternalTexture { return this.out().confidence; }
  /** r32float: world hit distance, 0 where nothing was hit. */
  get hitDistance(): InternalTexture { return this.out().hitDistance; }

  /**
   * Encodes and submits the frame conversion and the tracer. Flushes Babylon first, so the submit
   * lands after the G-buffer render on the queue and before whatever Babylon records next.
   */
  dispatch(gbuffer: BabylonGBuffer, camera: Camera) {
    const tracer = this.tracer;
    if (!tracer) throw new Error('ScreenSpaceReflections: call configure(width, height) first');
    asWebGPUEngine(this.engine).flushFramebuffer();
    const encoder = this.device.createCommandEncoder({ label: 'babylon ssr' });
    const frame = this.frame.build(encoder, gbuffer, camera);
    this.lastFrame = frame;
    const inputs = screenSpaceInputsFromFrame(frame, tracer, { fallbackBindGroup: this.probes?.set.bindGroup });
    // `settings.frameIndex` fixes the blue-noise rotation (core's override; without a denoiser, a still image then stays still)
    const settings: ScreenSpaceReflectionsSettings = { ...this.settings, frameIndex: this.settings.frameIndex ?? frame.frameIndex };
    // disabled: nothing traced, and no hit-colour pyramid built for it (W76: the cone is the default)
    if (!this.enabled) { settings.roughnessThreshold = 0; settings.hitColorFilter = 'off'; }
    tracer.dispatch(encoder, inputs, settings);
    const output = this.output;
    if (!this.seam || !output) { this.device.queue.submit([encoder.finish()]); return; }
    const o = tracer.outputs;
    if (!this.denoising) {
      // not denoising this frame: the raw radiance into the stable output; the history is stale after this
      encoder.copyTextureToTexture({ texture: o.radiance }, { texture: output }, [tracer.width, tracer.height]);
      this.device.queue.submit([encoder.finish()]);
      this.ran = false;
      return;
    }
    // the seam submits its own work (guides pass, then the denoiser's), so the tracer's goes first
    this.device.queue.submit([encoder.finish()]);
    if (!this.ran) this.seam.resetHistory();
    const denoised = this.seam.dispatch(frame, { radiance: o.radiance, hitDistance: o.hitDistance });
    const copy = this.device.createCommandEncoder({ label: 'babylon ssr: denoised copy' });
    copy.copyTextureToTexture({ texture: denoised }, { texture: output }, [tracer.width, tracer.height]);
    this.device.queue.submit([copy.finish()]);
    this.ran = true;
  }

  /** With `timestamps`: ms per core pass (+ 'total') of the last dispatch. */
  readTimings(): Promise<ReadonlyMap<string, number>> {
    return this.tracer?.readTimings() ?? Promise.resolve(new Map());
  }

  private disposeTracer() {
    if (this.wrapped) for (const t of new Set(Object.values(this.wrapped))) t.dispose();
    this.wrapped = null;
    this.output?.destroy();
    this.output = null;
    this.tracer?.destroy();
    this.tracer = null;
  }

  dispose() {
    this.disposeTracer();
    this.seam?.destroy();
    this.frame.dispose();
  }
}
