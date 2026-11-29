// Screen-space reflections on a bare GPUDevice: a WGSL port of the stochastic screen-space
// reflection tracer in the AMD FidelityFX SDK v1.1.4 (Copyright (C) 2024 Advanced Micro Devices,
// Inc., MIT; see NOTICE and shaders.ts). Pass order follows sssrDispatch() in
// sdk/src/components/sssr/ffx_sssr.cpp:
//
//   depth downsample   depth -> min (max if inverted) depth pyramid, r32float, <= 7 mips
//   classify tiles     roughness -> ray list, denoiser tile list, ray counter, extracted roughness;
//                      rough pixels take the radiance fallback right here
//   blue noise         128x128 rg noise for this frame
//   indirect args      ray counter -> dispatchWorkgroupsIndirect args (intersect, denoiser)
//   intersect          Hi-Z march per listed ray -> radiance (rgb + ray length) and hit distance;
//                      optional miss list (hybrid sample) + its own indirect args
//
// The denoiser is not here (it lives in the denoiser repo); the outputs are what its seam takes.
import { blueNoiseBytes } from './blueNoiseData';
import { createDepthPyramidBuilder, createDepthPyramidTexture, depthPyramidMipCount } from './depthPyramid';
import { mat4Invert, mat4Mul, type Mat4Like } from './math';
import {
  BLUE_NOISE_WGSL, classifyWgsl, CONSTANT_FALLBACK_WGSL, ENVIRONMENT_FALLBACK_WGSL,
  INDIRECT_ARGS_WGSL, intersectWgsl, missArgsWgsl, PARAMS_SIZE, rayReuseResolveWgsl, type Variant,
} from './shaders';
import { PassTimer } from './timer';
import type { FrameInputs } from '../frame/contract';
import { DEFAULT_HIT_LOBE_FILTER, DEFAULT_HIT_MATERIAL_WGSL, DEFAULT_HIT_SPECULAR_WGSL, HIT_WGSL, type HitShading } from '../trace/provider';
import { shadeLobeWgslFor } from '../trace/hitShading';
import { checkStageLimits } from '../limits';
import { dedupeWgslChunks } from '../probes/layouts';
import { downsamplerFor, warmDownsampler } from '../downsample';

export type ScreenSpaceVariant = Variant;

/**
 * The hybrid-reflections sample's thickness (FFX SDK v1.1.4): 0.2 + 10 alpha + 0.01 x ray length.
 * The default (DIVERGES D42, D1001): on mirrorWall it fills reflections of curved objects that
 * the constant leaves partly rejected, for a small rise in hits accepted behind objects.
 */
export const THICKNESS_HYBRID = Object.freeze({ depthBufferThickness: 0.2, thicknessRoughnessFactor: 10, thicknessLengthFactor: 0.01 });
/** FFX SSSR's constant 0.015 thickness (view-space units), no roughness or length terms. */
export const THICKNESS_CONSTANT = Object.freeze({ depthBufferThickness: 0.015, thicknessRoughnessFactor: 0, thicknessLengthFactor: 0 });

/** Default `roughnessThreshold`, perceptual: sqrt of FFX's 0.2 alpha, rounded. */
export const DEFAULT_ROUGHNESS_THRESHOLD = 0.447;

/**
 * The radiance-fallback seam (docs/HANDOFF.md): WGSL defining
 * `fn sampleRadianceFallback(P: vec3f, dir: vec3f, roughness: f32) -> vec3f`
 * (world-space position and direction, perceptual roughness), with its bindings in `@group(1)`.
 * It is called for rays that miss (lerped by hit confidence; by default at the pixel's own roughness
 * along its mirror direction, or at roughness 0 as in FFX with `settings.fallbackRoughness: 'mirror'`) and for
 * reflective pixels rougher than the threshold (mirror direction, sqrt of the extracted roughness).
 * The snippet may read the tracer's uniform block `P` (e.g. `P.iblFactor`, `P.fallbackColor`).
 */
export interface RadianceFallback {
  wgsl: string;
  /** Layout of `@group(1)`; omit when the snippet has no bindings. */
  layout?: GPUBindGroupLayout;
  /** Storage buffers in `layout`, counted against the device's per-stage limit by passes that check it. Default 0. */
  storageBufferCount?: number;
  /** Storage textures in `layout`, likewise. Default 0. */
  storageTextureCount?: number;
  /** Sampled textures in `layout` (a probe set: one atlas per size), likewise (D4900). Default 0. */
  sampledTextureCount?: number;
}

/** Default fallback: `settings.fallbackColor * settings.iblFactor`, no bindings. */
export function constantRadianceFallback(): RadianceFallback {
  return { wgsl: CONSTANT_FALLBACK_WGSL };
}

/** One `texture_cube<f32>` environment at `@group(1)`, sampled at mip `roughness * log2(width)`, times `iblFactor`. */
export function environmentRadianceFallback(device: GPUDevice): RadianceFallback & {
  createBindGroup(cube: GPUTextureView, sampler?: GPUSampler): GPUBindGroup;
} {
  const layout = device.createBindGroupLayout({
    label: 'ssr fallback environment',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: 'cube' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
    ],
  });
  let defaultSampler: GPUSampler | undefined;
  return {
    wgsl: ENVIRONMENT_FALLBACK_WGSL,
    layout,
    sampledTextureCount: 1,
    createBindGroup(cube, sampler) {
      sampler ??= defaultSampler ??= device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
      return device.createBindGroup({ layout, entries: [{ binding: 0, resource: cube }, { binding: 1, resource: sampler }] });
    },
  };
}

export interface ScreenSpaceReflectionsOptions {
  width: number;
  height: number;
  /** Reverse-Z depth (1 = near). Picks max instead of min for the pyramid and flips the far plane. Default false. */
  depthInverted?: boolean;
  /** 'auto' (default) uses 'subgroups' when the device has the feature, else 'workgroup'. */
  variant?: 'auto' | ScreenSpaceVariant;
  /** Radiance for misses and rough pixels. Default: constantRadianceFallback(). */
  radianceFallback?: RadianceFallback;
  /** Allocate the miss list (pixels for a ray-traced pass, see docs/SPEC.md "Work lists"). Default false. */
  missList?: boolean;
  /** Per-pass GPU timestamps (needs 'timestamp-query'). Default false. */
  timestamps?: boolean;
  /**
   * Where `hitShading: 'reshade'` looks up the radiance along a hit's reflected ray (W44, D3540): a
   * hit shading module (core `probeHitShading` / `environmentHitShading`, the one a traced pass
   * shades its hits with; its bindings in `@group(3)`, bound per frame by
   * `inputs.hitShadingBindGroup`). Default: the radiance fallback (`sampleRadianceFallback`).
   */
  hitSpecularShading?: HitShading;
  /**
   * Bind `inputs.hitSource` (last frame's per-pixel hit source) in intersect, for
   * `settings.hitLobeFilterMixed` (W52, D3641). One more sampled texture in the intersect stage, so
   * off unless asked for. Default false.
   */
  hitSource?: boolean;
  /**
   * W78 (X3 phase B, D5140): write `outputs.sampleDirection`, each pixel's sample for a denoiser that
   * weights samples by BRDF / pdf (denoiser-core `SpecularInputs.direction`; FFX `brdfWeights`):
   * rgba32float, the ray's world direction in .xyz and the pdf it was drawn with in .w (0 where no
   * ray reached the pixel this frame, and on mirrors). The quad copies carry their ray's sample; a
   * ray-traced pass over the miss list traces the same directions, so its pixels keep theirs. One
   * more storage texture in intersect (4 of the default 4) and a clear per frame, so off unless asked
   * for. Not meaningful with `rayReuse: 'ratio'` (its resolve already mixed the samples). Default false.
   */
  sampleDirection?: boolean;
  /**
   * W124 (T15, D6000): bind `inputs.hitDistanceHistory` (last frame's hit distance) in intersect, for
   * `settings.hitRecursion`. One more sampled texture in the intersect stage, so off unless asked for.
   * Default false.
   */
  hitRecursion?: boolean;
  /**
   * W121 (T11, D5940): bind `inputs.backDepth` (the scene's back-face depth) in intersect (binding 24), for
   * `settings.backFaceDepth`. One more sampled texture in the intersect stage, so off unless asked for.
   * Default false.
   */
  backFaceDepth?: boolean;
  /**
   * W128 (T46, D606): write into these textures instead of allocating the outputs, e.g. an engine's own textures, so an
   * adapter samples them without a copy per frame. Each is optional (the rest are allocated as before), must be
   * `width` x `height` with one mip, in the output's format (`radiance` rgba16float, `hitDistance` / `confidence`
   * r32float), with STORAGE_BINDING | TEXTURE_BINDING usage. They stay the caller's: `destroy()` leaves them alone. Don't
   * also bind one as an input of the same dispatch (`inputs.hitDistanceHistory` must not be `outputs.hitDistance`).
   */
  outputs?: ScreenSpaceReflectionsOutputTargets;
}

/** W128 (T46): caller-allocated output textures (`ScreenSpaceReflectionsOptions.outputs`). */
export interface ScreenSpaceReflectionsOutputTargets {
  radiance?: GPUTexture;
  hitDistance?: GPUTexture;
  confidence?: GPUTexture;
}

/**
 * W128 (T46): throws unless `t` can stand in for the output `name`: size, one mip, one sample, format, usage. `who` starts
 * the message ('ssr', 'rt').
 */
export function checkOutputTarget(who: string, name: string, t: GPUTexture, width: number, height: number, format: GPUTextureFormat, usage: number): void {
  const bad = t.width !== width || t.height !== height ? `is ${t.width}x${t.height}, the pass is ${width}x${height}`
    : t.format !== format ? `is ${t.format}, the output is ${format}`
      : t.mipLevelCount !== 1 || t.sampleCount !== 1 || t.depthOrArrayLayers !== 1 || t.dimension !== '2d' ? 'must be a single 2-D image (one mip, one sample, one layer)'
        : (t.usage & usage) !== usage ? `lacks usage ${usageNames(usage & ~t.usage)} (needs ${usageNames(usage)})`
          : '';
  if (bad) throw new Error(`${who}: options.${name} ${bad}`);
}

const USAGE_NAMES: readonly [number, string][] = [[0x01, 'COPY_SRC'], [0x02, 'COPY_DST'], [0x04, 'TEXTURE_BINDING'], [0x08, 'STORAGE_BINDING'], [0x10, 'RENDER_ATTACHMENT']];
function usageNames(u: number): string {
  return USAGE_NAMES.filter(([b]) => u & b).map(([, n]) => n).join(' | ');
}

/**
 * W76 review: the cone's intersect variants, per device and per pipeline (WGSL + group 0 layout), shared by
 * every tracer on the device. A tracer is rebuilt on a resize, a full / half switch, an environment or probe
 * change, a `hitLobeFilterMixed` flip or the first 'ratio' frame; with this cache a rebuilt tracer runs the cone
 * from its first frame once the variant was built once (before, its frames ran 'off' until its own async
 * compile resolved: a visible pop with the history kept). Bind groups from a new tracer's group-equivalent
 * layouts (same descriptors) are compatible with the cached pipeline (WebGPU group equivalence).
 */
type CachedConePipe = { bgl: GPUBindGroupLayout; pipe: GPUComputePipeline };
const conePipeCache = new WeakMap<GPUDevice, Map<string, { promise: Promise<CachedConePipe>; value?: CachedConePipe }>>();

/** The largest `mirrorBias` `mirrorBiasCompensate` uses (W72): the sample keeps alpha x 0.1. */
export const MAX_COMPENSATED_BIAS = 0.99;

/** Levels of the hit-colour pyramid (W72): mip 0 (a converting copy) plus seven reductions, so cones up to 128 px wide (6 levels capped the r 0.35 sphere at 32 px: raw fireflies 1.72 % vs 1.22 % at 8, line spread unchanged). */
export const HIT_COLOR_PYRAMID_LEVELS = 8;
/** W114 (T76, D5801): the hit-colour pyramid's odd-size policy when `hitColorPyramidOddSizes` is unset: area-weighted. */
export const DEFAULT_HIT_COLOR_PYRAMID_ODD_SIZES = 'box' as const;

/**
 * W72 (X2 #6, D5021, D5022): how a glossy pixel's lobe (alpha) is split between the ray's sample
 * and the filters that stand in for the rest of it (the cone at screen-space hits, `hitLobeFilter`
 * at re-shaded and traced hits). Blur adds in squares, alpha^2 = alpha_sample^2 + alpha_filter^2:
 * with `mirrorBiasCompensate` (and the cone filter on, and f > 0) the sample takes alpha x sqrt(1 - f)
 * and the filters alpha x sqrt(f), f = mirrorBias, and the bias truncates nothing. Otherwise the sample
 * is the full lobe truncated by `mirrorBias` (D49) and the filters keep their full widths (1): f 0 is
 * uncompensated (a zero filter share would zero `hitLobeFilter` and the cone, W76 review).
 */
export function mirrorBiasSplit(s0: Pick<ScreenSpaceReflectionsSettings, 'mirrorBias' | 'mirrorBiasCompensate' | 'hitColorFilter'>): { sample: number; filter: number; compensated: boolean } {
  const s = resolveScreenSpaceSettings(s0);
  // compensated, f stops at MAX_COMPENSATED_BIAS: at f 1 the sample's alpha is 0, and a blue-noise U1 of
  // 1.0 (unorm8) puts the VNDF's normal in the tangent plane, normalize(vec3f(0)) = NaN (W72 review)
  const f = Math.min(s.mirrorBiasCompensate ? MAX_COMPENSATED_BIAS : 1, Math.max(0, s.mirrorBias ?? 0));
  const compensated = !!s.mirrorBiasCompensate && s.hitColorFilter === 'cone' && f > 0;
  return compensated ? { sample: Math.sqrt(1 - f), filter: Math.sqrt(f), compensated } : { sample: 1, filter: 1, compensated };
}

/**
 * W126 (T6, D6041): `vndfEdgeClamp` when unset: on. offscreen's r 0.02 floor raw relStd 0.055 -> 0.041, p999 2.13 ->
 * 1.61 x the mean, denoised p999 0.66 -> 0.16; T1 flicker: contact / mirrorWall / offscreen rest drift -6 / -10 / -2 %,
 * orbit std -2..-5 %, carConcept w50 orbit -3 %; the other bench scenes within 0.3 % (a different 0.2 % of samples);
 * error vs the PT unchanged (carConcept w50 within 0.2). false = FFX's sampler, bit for bit.
 */
export const DEFAULT_VNDF_EDGE_CLAMP = true;
/** W126 (D6041): the largest VNDF U1 with `vndfEdgeClamp`: 254.5 / 255, between the blue noise's last two unorm8 values. */
export const VNDF_U1_MAX = 254.5 / 255;
/** W126 (T6, D6040): `hitLobeFilterShare` when unset. */
export const DEFAULT_HIT_LOBE_FILTER_SHARE: 'split' | 'full' = 'split';
/**
 * W126 (D6040): the share of the pixel's alpha the lobe filter (`hitLobeFilter`) widens a re-shaded or traced
 * hit's specular by: {@link mirrorBiasSplit}'s filter share with `hitLobeFilterShare` 'split', 1 with 'full'.
 */
export function lobeFilterShare(s: Pick<ScreenSpaceReflectionsSettings, 'mirrorBias' | 'mirrorBiasCompensate' | 'hitColorFilter' | 'hitLobeFilterShare'>): number {
  return (s.hitLobeFilterShare ?? DEFAULT_HIT_LOBE_FILTER_SHARE) === 'full' ? 1 : mirrorBiasSplit(s).filter;
}

/**
 * W76 (the maintainer's call on X2, 2026-11-13): `hitColorFilter` when unset. 'cone' + compensation at
 * `mirrorBias` 0.5 was the only setting that kept a thin r 0.15 reflection the defaults lost (line
 * spread x1.00 of the path tracer's width). **The old path is one switch away: `hitColorFilter: 'off'`**
 * (compensation then has no filter to hand the bias to, and `mirrorBias` falls back to 0: FFX's full
 * lobe, bit for bit what the tracer did before W76).
 */
export const DEFAULT_HIT_COLOR_FILTER: 'off' | 'cone' = 'cone';
/**
 * W76: `hitColorConeGrazing` when unset: off. The shrink sharpens the grazing floor (X0 grazing, r 0.15,
 * cone + compensation 0.5: denoised gradient vs the PT at 5 / 15 deg x0.53 / x0.53 -> x0.67 / x0.63 at 1,
 * x0.59 / x0.58 at 0.5; pre-W76 x0.79 / x0.75), but it narrows the line-spread gate's r 0.15 reflection
 * (seen at 15 deg) past the +-10 % the cone default was chosen for: x1.01 -> x0.84 at 1, x0.91 at 0.5
 * (AA on; AA off x0.96 -> x0.93 / x0.86). So it stays an option of the cone, off by default.
 */
export const DEFAULT_HIT_COLOR_CONE_GRAZING = 0;
/**
 * W76: `mirrorBiasCompensate` when unset **and `mirrorBias` is unset too** (it acts only with
 * `hitColorFilter: 'cone'`). An app that sets `mirrorBias` keeps D49's meaning (truncation) unless it
 * also sets `mirrorBiasCompensate: true` (W76 review: an explicit 0.5 / 0.7 must not silently change
 * from truncation to compensation, and an explicit 0 must not zero the filters).
 */
export const DEFAULT_MIRROR_BIAS_COMPENSATE = true;
/** W76: `mirrorBias` when unset and compensation is on (cone + `mirrorBiasCompensate`); 0 otherwise (D49's truncation stays opt-in). */
export const DEFAULT_COMPENSATED_MIRROR_BIAS = 0.5;
/**
 * W76 (the maintainer's call on X1 #2): with a ray-traced pass over the miss list (`missesTraced`), an
 * unset thickness becomes Diligent's relative test, `thicknessDepthMode: 'relative'` at this
 * `thicknessDepthFactor` (thickness = 0.02 x the hit's view depth): it fixes thin geometry turning into
 * a slab (lineSpreadThin x4.25 -> x1.45..x2.2 of the PT's width), and the rays it rejects go to the RT
 * pass. Without RT those rays would take the probe, so the default stays 'add' / 0 there.
 */
export const RT_THICKNESS_DEPTH_FACTOR = 0.02;

/**
 * The settings a dispatch runs with: every W76 default resolved (W76, `docs/SETTINGS.md` "What
 * changes when ray tracing is on"). An explicit value always wins.
 * - `hitColorFilter` {@link DEFAULT_HIT_COLOR_FILTER}.
 * - `mirrorBias` and `mirrorBiasCompensate` as a pair: both unset -> compensation on at
 *   {@link DEFAULT_COMPENSATED_MIRROR_BIAS} (with the cone; else bias 0). `mirrorBias` set alone ->
 *   compensation off (D49's truncation, its pre-W76 meaning). `mirrorBiasCompensate` set alone -> that,
 *   with the bias at 0.5 when compensating, else 0. A bias of 0 is never compensated (`mirrorBiasSplit`).
 * - With `missesTraced` (ray tracing on), the thickness fields as a pair: both unset -> 'relative' at
 *   {@link RT_THICKNESS_DEPTH_FACTOR}; `thicknessDepthFactor` set alone -> 'add' (its pre-W76 meaning);
 *   `thicknessDepthMode: 'relative'` alone -> that at 0.02; `thicknessDepthMode: 'add'` alone -> factor 0.
 *   So `thicknessDepthMode: 'add'` or `thicknessDepthFactor: 0` alone gives the pre-W76 thickness.
 * Idempotent; the dispatch calls it, and `outputs.settings` holds what the frame actually ran.
 */
export function resolveScreenSpaceSettings<T extends Partial<ScreenSpaceReflectionsSettings>>(s: T): T {
  const hitColorFilter = s.hitColorFilter ?? DEFAULT_HIT_COLOR_FILTER;
  const mirrorBiasCompensate = s.mirrorBiasCompensate ?? (s.mirrorBias === undefined ? DEFAULT_MIRROR_BIAS_COMPENSATE : false);
  const compensated = mirrorBiasCompensate && hitColorFilter === 'cone';
  const out: T = { ...s, hitColorFilter, mirrorBiasCompensate, mirrorBias: s.mirrorBias ?? (compensated ? DEFAULT_COMPENSATED_MIRROR_BIAS : 0), hitLobeFilterShare: s.hitLobeFilterShare ?? DEFAULT_HIT_LOBE_FILTER_SHARE };
  if (s.missesTraced) {
    // review: 'relative' only when the factor is unset too; an explicit factor keeps 'add' (its pre-W76 meaning)
    const mode = s.thicknessDepthMode ?? (s.thicknessDepthFactor === undefined ? 'relative' : 'add');
    out.thicknessDepthMode = mode;
    out.thicknessDepthFactor = s.thicknessDepthFactor ?? (mode === 'relative' ? RT_THICKNESS_DEPTH_FACTOR : 0);
  }
  return out;
}

/**
 * What a screen-space hit returns (W44, D3540; `ScreenSpaceReflectionsSettings.hitShading`):
 * - 'reshade' (default): the hit's view-independent part (this frame's scene colour without
 *   specular) plus its specular lobe and clear coat evaluated along the reflected ray, from the
 *   G-buffer's F0 / roughness / clear coat and the radiance along R (`hitSpecularShading`). Needs
 *   `inputs.albedo` (else F0 0.04); `hitColor` no longer applies to these hits.
 * - 'off': the screen colour as is (FFX SSSR), `hitColor` picks which.
 * (A third mode, glossy hits sent to the ray-traced pass, was measured and dropped: D3543.)
 */
export type ScreenSpaceHitShading = 'reshade' | 'off';

/** The intersect pass's view of a hit shading: the module (or the fallback lobe) plus stubs for what only a traced pass has. */
export function screenSpaceHitShadingWgsl(shading?: HitShading): string {
  const own = shading?.wgsl ?? '';
  return /* wgsl */ `
${HIT_WGSL}
${DEFAULT_HIT_MATERIAL_WGSL}
${DEFAULT_HIT_SPECULAR_WGSL}
// No BVH in a screen-space pass: every light is visible; a lobe is unless the intersect pass's
// depth-buffer march says otherwise (hitShadeOcclusion 'screen', W52, D3642).
fn traceLightVisible(P_world: vec3f, N: vec3f, L: vec3f, tMax: f32) -> bool { return screenSpaceLobeVisible(P_world, N, L); }
fn traceLightShadowVisible(P_world: vec3f, N: vec3f, L: vec3f, tMax: f32) -> bool { return screenSpaceLobeVisible(P_world, N, L); }
fn rtHitSpecularOn() -> bool { return true; }
${own}
${shadeLobeWgslFor(own)}`;
}

export interface ScreenSpaceReflectionsSettings {
  /**
   * Perceptual roughness below which a pixel traces; squared to alpha at the pass boundary (FFX
   * compares alpha, DIVERGES D43). Default 0.447 (alpha 0.1998, FFX's 0.2).
   */
  roughnessThreshold?: number;
  /** Minimum rays per 2x2 quad for glossy (non-mirror) pixels: 1, 2 or 4. Default 1. */
  samplesPerQuad?: 1 | 2 | 4;
  /** Default 128. */
  maxTraversalIntersections?: number;
  /**
   * Glossy rays stop once this few invocations of their subgroup (workgroup in the fallback) still march (FFX's
   * early exit, FFX's value 4). Mirrors ignore it. Default 0 (W101, D5560): every glossy ray marches to its end. Which
   * rays share a subgroup follows the ray list's atomic append order, which changes every dispatch, so with the exit
   * a still frame traces differently each time (rest flicker); 0 costs intersect +0.05-0.14 ms at 1080p.
   */
  minTraversalOccupancy?: number;
  /**
   * Hit acceptance thickness (view-space units, = world units when the view matrix has no scale).
   * The full thickness is
   * `depthBufferThickness + thicknessRoughnessFactor * alpha + thicknessLengthFactor * worldRayLength`.
   * Defaults: {@link THICKNESS_HYBRID} (0.2, 10, 0.01); {@link THICKNESS_CONSTANT} is FFX SSSR's 0.015.
   */
  depthBufferThickness?: number;
  /** Thickness added per unit of alpha (linear roughness) of the reflecting pixel. Default 10. */
  thicknessRoughnessFactor?: number;
  /** Thickness added per world unit of ray length. Default 0.01. */
  thicknessLengthFactor?: number;
  /** Pyramid mip glossy rays start on (mirrors always use 0). Default 0. */
  mostDetailedMip?: number;
  /** Trace extra quad pixels where last frame's variance > varianceThreshold. Needs `inputs.variance`. Default true. */
  temporalVarianceGuidedTracing?: boolean;
  /** Default 0. */
  varianceThreshold?: number;
  /** Scales the radiance fallback. Default 1. */
  iblFactor?: number;
  /** Carried in the uniform block for the denoiser seam; unused by these passes. Default 0.7. */
  temporalStabilityFactor?: number;
  /** Colour of the constant fallback. Default [0, 0, 0]. */
  fallbackColor?: readonly [number, number, number];
  /** Miss list: a ray goes there when its confidence is below this. Default 0.9 (hybrid sample). */
  missConfidenceThreshold?: number;
  /** Miss list: only rays with perceptual roughness <= this (squared like `roughnessThreshold`). Default 1 (all traced rays). The hybrid sample's 0.22 alpha is 0.469. */
  missRoughnessThreshold?: number;
  /**
   * W130 (T82, D6120): miss list: also send rays that marched into the background (the sky on screen). FFX leaves them
   * out (an escape: its fallback is the environment); a screen-space march can reach the background behind geometry
   * the screen does not hold (a column's far side, an off-screen roof), so with the ray-traced pass these get checked
   * against the scene: a true escape becomes a traced miss, the rest a traced hit. Costs a ray per such quad. Default false (FFX).
   */
  traceBackgroundMisses?: boolean;
  /**
   * Where a screen-space hit takes its colour: 'current' (default) = `inputs.color`, this frame's
   * scene colour without specular (FFX); 'history' = `inputs.history`, last frame's lit colour
   * reprojected through `inputs.motion` (FFX's hybrid sample, PICA, SSSR 2015; D69).
   */
  hitColor?: 'current' | 'history';
  /**
   * Roughness a screen-space miss takes its fallback at (the `(1 - confidence)` part of radiance).
   * 'surface' (default, D1806): the lookup pixels above `roughnessThreshold` get, along the pixel's
   * mirror direction at its own perceptual roughness, per pixel (quad copies included), so radiance
   * shown as is (or denoised) carries the probe's blur. 'mirror' (FFX SSSR): the ray's sampled
   * direction at roughness 0, sharp, left for the denoiser to blur. Mirror pixels (alpha < 1e-4),
   * confidence-1 pixels and a constant fallback are the same either way.
   */
  fallbackRoughness?: 'mirror' | 'surface';
  /**
   * Bias of the glossy ray sample toward the mirror direction, 0..1 (SSSR 2015, PICA; D49). The
   * VNDF's radial random number is scaled by `1 - mirrorBias`, which truncates the lobe: less noise,
   * a sharper (biased) reflection. 1 = mirror. With `mirrorBiasCompensate` (and the cone) it narrows
   * the lobe instead, and the filters put the width back (D5022). Default (W76): 0.5 when compensation
   * is on (the default), else 0 (FFX SSSR's full lobe, bit for bit).
   */
  mirrorBias?: number;
  /** Override the frame index (blue-noise rotation). Default: increments per dispatch. */
  frameIndex?: number;
  /**
   * How a hit's colour accounts for the view direction (W44, D3540): 'reshade' (default) keeps the
   * hit's diffuse from the screen and evaluates its specular along the reflected ray; 'off' reuses
   * the screen colour (FFX). See {@link ScreenSpaceHitShading}.
   */
  hitShading?: ScreenSpaceHitShading;
  /**
   * Filtered importance sampling at re-shaded hits (W45, D3550; Colbert & Krivanek 2007). One ray
   * sampled from a glossy pixel's lobe stands for the lobe's whole cone, so the hit's specular lobe
   * looks its radiance up wider: alpha^2 + (hitLobeFilter x the pixel's alpha)^2. The mean stays,
   * the variance goes: a softbox seen sharply through a mirror floor by one ray in fifty no longer
   * reaches the denoiser as a firefly it clips (carConcept's skirt lost 39-46 % of its reflection
   * that way). Default {@link DEFAULT_HIT_LOBE_FILTER}; 0 = the hit's own roughness (W44).
   */
  hitLobeFilter?: number;
  /**
   * W126 (T6, D6040): the share of the pixel's lobe `hitLobeFilter` widens by under `mirrorBiasCompensate`.
   * 'split' (W72's double-blur budget, D5021): alpha x sqrt(mirrorBias), the same share as the cone, so
   * sample and filters add up to the lobe. 'full': the whole alpha, as without compensation; the cone keeps
   * its share. The specular part of a re-shaded or traced hit is then over-filtered (sqrt(1 - f + 1) alpha,
   * x1.22 at f 0.5) and its raw outliers drop: a softbox seen through a mirror floor from car paint
   * (carConcept door, top 0.1 % of raw samples 28 -> 13-16 x the mean). No effect without compensation (both
   * shares are then 1). Default {@link DEFAULT_HIT_LOBE_FILTER_SHARE}.
   */
  hitLobeFilterShare?: 'split' | 'full';
  /**
   * The lobe filter where hits mix (W52, D3641): a re-shaded hit whose neighbourhood held
   * ray-traced hits last frame (`inputs.hitSource`, RT_SOURCE 1 or 4, among 3x3 samples 3 px apart)
   * looks up with hitLobeFilter x mix(1, this, min(1, 2 x traced share)). The FFX denoiser spreads
   * such hits over their traced neighbours (D3610: carConcept's skirt lip), and the filter's wider
   * lookup is what made them bright. Needs the option `hitSource` and the input. Default 1 (no
   * change); 0 = no lobe filter where hits mix.
   */
  hitLobeFilterMixed?: number;
  /**
   * W115 (T13, D5820): how `hitLobeFilterMixed` reads last frame's hit source in motion, each of
   * its 3x3 samples at that sample's previous position. 'surface': through `inputs.motion` (where
   * the reflecting surface was). 'reflection': where the reflection was, the virtual point behind
   * the surface at last frame's hit distance, through the camera's previous view-projection
   * (needs the traced pass's `sourceHistory` as `inputs.hitSource`; else 'surface'). 'off': the
   * same pixel (W52). Where the history is invalid (off screen last frame; with the source history,
   * a reflecting surface whose camera distance is more than 10 % off, a disocclusion) the same
   * pixel's, as 'off'. At rest all three agree. Default {@link DEFAULT_HIT_SOURCE_REPROJECTION};
   * no effect without `inputs.motion` or while `hitLobeFilterMixed` is 1.
   */
  hitLobeFilterMixedReproject?: HitSourceReprojection;
  /**
   * Re-shade occlusion without a BVH (W52, D3642): 'screen' = a re-shaded hit's lobe marches 8
   * depth-buffer samples along R from the hit (out to 0.3 x its camera distance); blocked, its
   * specular goes dark as a blocked traced lobe (D3513: x smoothstep(0.3, 1, roughness)). A rim's
   * lobe into the wheel well, a sill's into the car's underside. Only blockers the camera sees
   * count. Default 'off' (D3540: no visibility).
   */
  hitShadeOcclusion?: 'off' | 'screen';
  /**
   * W124 (T15, D6000): mirror-in-mirror recursion at re-shaded hits, 0..1 (0 = off, the default). A
   * re-shaded hit's specular comes from the probe / environment along its reflected ray R, so a mirror
   * seen in a mirror shows the probe, not the other mirror's reflection (D3544). With this above 0 the
   * hit also looks for what the camera saw along R in the same mirror last frame: the projection of
   * the reflection's virtual image (the ray continued through the mirror by last frame's reflection
   * distance there, `inputs.hitDistanceHistory`) in last frame's final image (`inputs.history`), and
   * where that pixel lies on the hit's plane with its normal and roughness, its specular
   * ((history - scene colour) / the camera's DFG) is blended over the probe lookup with this weight.
   * One bounce deeper per frame, each bounce weighed by the mirror's reflectance (and this weight), so
   * it converges. Needs the option `hitRecursion`, `hitShading: 'reshade'` and both inputs (the
   * history must be last frame's final image with the reflections in it; three: `historySource`).
   */
  hitRecursion?: number;
  /**
   * W58 (D3740): which quad pixels take the ray of their quad's base pixel when `samplesPerQuad` < 4.
   * 'always' (default, FFX): every glossy pixel of the quad, so a silhouette inside a 2x2 quad shows
   * the base pixel's reflection on both sides (a 2x2 stair step and, on a mirror floor next to a car,
   * the car's reflection copied onto the floor) until the denoiser blurs it. 'sameSurface': a pixel
   * whose view depth differs from the base's by more than 5 % or whose normal by more than ~25 degrees
   * traces its own ray (and goes to the miss list on its own). Costs a few more rays along edges.
   */
  quadCopy?: 'always' | 'sameSurface';
  /**
   * W72 (X2 #5, D5020): how a screen-space hit's screen colour is filtered. 'off' (default, FFX): the
   * hit's texel. 'cone': SSSR 2015's pre-filtered colour, the hit-colour pyramid (this frame's scene
   * colour without specular; last frame's with `hitColor: 'history'` and `hitShading: 'off'`) read at
   * log2 of the lobe cone's width in px where the ray hits (alpha-based cone x ray length, projected at
   * the hit's depth), so long rays blur and contacts stay sharp. With `hitShading: 'reshade'` it is the
   * hit's diffuse part. The first 'cone' frame builds its intersect variant with
   * createComputePipelineAsync (and warms the downsampler's kernels); until then, or where the device's
   * per-stage limits leave no room for the pyramid's sampled texture (warned once), frames run as 'off'.
   * The pyramid is freed on the next 'off' frame. The cone stands for the lobe's spread the sample leaves out: the whole lobe (a double
   * blur, as `hitLobeFilter` 1), or sqrt(mirrorBias) of it with `mirrorBiasCompensate`.
   * Default (W76) {@link DEFAULT_HIT_COLOR_FILTER} ('cone', with compensation at mirrorBias 0.5);
   * **'off' is the one switch back to the pre-W76 tracer** (FFX's hit texel, the full lobe).
   */
  hitColorFilter?: 'off' | 'cone';
  /** W72 (D5020): scales the cone's width (1 = the reflected lobe's full width at half maximum). Default 1. */
  hitColorConeScale?: number;
  /**
   * W114 (T76, D5801): how the hit-colour pyramid reduces a level of odd size (with `hitColorFilter: 'cone'`).
   * 'box' (default): area-weighted (each texel in proportion to its overlap), so every level keeps the
   * image's energy and a thin bright line keeps its share at any mip. 'exact' (before W114): the
   * downsampler's render-pass parity, one bilinear tap per texel, which skips whole rows or columns at
   * odd steps (at 960x540 from the height's 135 -> 67, level 3: a 3 px line keeps 39 % there, 14 % at
   * level 4, 4.5 % at 5; at 1080p from level 4), so the cone lost a thin light's reflection.
   */
  hitColorPyramidOddSizes?: 'box' | 'exact';
  /**
   * W72 (X2 #6, D5022; needs `hitColorFilter: 'cone'` and f > 0, ignored without): `mirrorBias` f narrows the
   * sampled lobe to alpha x sqrt(1 - f) instead of truncating it, and the cone and `hitLobeFilter`
   * supply alpha x sqrt(f), so the blur the bias removes comes back as filtering (less noise, the same
   * total lobe width; SSSR 2015 shipped f 0.7 with its cone). See {@link mirrorBiasSplit}. Default
   * (W76) true when `mirrorBias` is unset too, false when the app sets `mirrorBias` (it keeps D49's
   * truncation); false keeps the cone with D49's truncation (and `mirrorBias` 0 unless set).
   */
  mirrorBiasCompensate?: boolean;
  /**
   * W73 (X3 phase A, D5040): what the glossy pixels without their own ray get when `samplesPerQuad` < 4.
   * 'copy' (default, FFX): the quad's one ray, copied (see `quadCopy`). 'ratio': a resolve after
   * intersect reuses the pixel's own ray, its quad's ray and `rayReuseTaps` traced neighbours within
   * `rayReuseRadius`, each weighted by this pixel's GGX BRDF x cos along the direction from this
   * pixel to the neighbour's hit over the pdf the neighbour sampled it with, normalised (the ratio
   * estimator of SSSR 2015 and DiligentFX). Radiance, confidence and hit distance are all resolved
   * with the same weights; neighbours on another surface (normal, plane distance) are skipped, and
   * a pixel with nothing usable keeps the copy. Also smooths the pixels that have their own ray. The
   * first 'ratio' frame allocates a 16 B/px record buffer and builds two pipelines.
   */
  rayReuse?: 'copy' | 'ratio';
  /** Neighbour taps of the 'ratio' resolve besides the pixel's own quad: 4 or 8. Default 8. */
  rayReuseTaps?: 4 | 8;
  /**
   * Radius of the 'ratio' taps in px at perceptual roughness >= 0.2, scaled by sat(5 r) below
   * (DiligentFX's 4 sat(5 r)): near-mirrors reuse only their quad. Default 4.
   */
  rayReuseRadius?: number;
  /**
   * A ray-traced pass overwrites the miss list's pixels (and their quad copies) after this dispatch
   * (the three adapter sets it while its traced pass runs). The 'ratio' resolve then leaves those
   * pixels to it and doesn't reuse their screen-space rays elsewhere, so screen and traced hits
   * don't mix (D3660). W76: it also switches the ray-tracing defaults on (an unset thickness becomes
   * 'relative' at {@link RT_THICKNESS_DEPTH_FACTOR}; see {@link resolveScreenSpaceSettings}). Default false.
   */
  missesTraced?: boolean;
  /**
   * The 'ratio' resolve reuses only rays of the pixel's own hit source (screen-space hit vs miss: its
   * own ray's, else its quad's; D3660) unless this is true. Mixed, a pixel's confidence becomes the
   * share of hits around it, which the three composite's depth-aware blend (D2400) reads as one ray's
   * thickness confidence and hands the hits the whole weight (carConcept's door, SSR only: raw signal
   * 1.04 -> 1.38): mix only with `depthAware` 0 or a composite that is linear in confidence. Default false.
   */
  rayReuseMixSources?: boolean;
  /**
   * The 'ratio' taps' rotation: 'frame' (default) re-rotates them per pixel and frame, so the
   * resolve's error moves every frame; 'pixel' fixes them per pixel, so the error stays put for the
   * denoiser's temporal pass to treat as bias (W73 phase 2, D5046).
   */
  rayReusePattern?: 'frame' | 'pixel';
  /**
   * W71 (X1 #1, D5000): which pixel of a 2x2 quad traces when `samplesPerQuad` < 4 (the others take
   * its ray). 'fixed' (default, FFX): the top-left, every frame, so the copy's 2x2 grid stays put under
   * TAA / an upscaler. 'frame': the corner cycles with the frame index (diagonal first). 'pattern': a
   * 4x4 Latin square over quads, offset by the frame index, so neighbouring quads trace different
   * corners. Composes with `quadCopy: 'sameSurface'` (the same-surface test is against the chosen base).
   */
  quadBaseRotation?: 'fixed' | 'frame' | 'pattern';
  /**
   * W71 (X1 #2, D5001): thickness that scales with depth. With `thicknessDepthMode` 'add' (default)
   * the hit acceptance thickness gains `thicknessDepthFactor x |view z of the hit|`; with 'relative'
   * it is that term alone (Diligent's `distance / viewZ < 0.025`: this at 0.025), so one value serves
   * every scene scale. 0 is off in both modes: 'relative' takes effect only once the factor is above 0
   * (a zero thickness would make the hit test undefined). Default 0; W76: with `missesTraced` (ray
   * tracing on) and the mode 'relative' (or unset), {@link RT_THICKNESS_DEPTH_FACTOR}. 0 restores the
   * pre-W76 test; a factor set without a mode keeps 'add'.
   */
  thicknessDepthFactor?: number;
  /** See {@link thicknessDepthFactor}. Default 'add'; W76: 'relative' with `missesTraced` when the factor is unset too. 'relative' with a factor of 0 is the same as 'add' (off). */
  thicknessDepthMode?: 'add' | 'relative';
  /**
   * W76 (X1 #3 folded into X2's cone, D5002 / D5100): SSSR 2015 slide 85's grazing shrink of the
   * cone, `coneTan *= mix(1, mix(saturate(2 NdotV), 1, sqrt(perceptual roughness)), this)`: a floor
   * seen at a grazing angle takes a narrower cone (a finer pyramid mip), so the cone's blur at low
   * elevations drops. Only with `hitColorFilter: 'cone'`. 0..1 (1 = the slide's), default
   * {@link DEFAULT_HIT_COLOR_CONE_GRAZING} (0, off: at 1 the line-spread gate's r 0.15 line comes out x0.84). (W71's
   * `hitLobeFilterGrazing`, the same shrink on `hitLobeFilter`, measured as a no-op and was removed.)
   */
  hitColorConeGrazing?: number;
  /**
   * W74 (plan X4, D5060): which glossy misses go to the ray-traced pass. 'full' (default): every
   * miss (FFX's hybrid sample). 'half': of the glossy misses at perceptual roughness >=
   * `tracedHalfRateMinRoughness`, only those of every other 2x2 quad (a checkerboard of quads that
   * flips each frame) are traced; the others go to the fill list (`missFillCapacity` entries after
   * the miss list's own), and the traced pass's bilateral fill (`TracedReflectionsSettings.
   * tracedMissRate: 'half'`) gives them their traced neighbours' result. Pass the same to both.
   * Needs `missList`; without the traced pass the fill entries keep this pass's fallback.
   */
  tracedMissRate?: 'full' | 'half';
  /**
   * Perceptual roughness from which `tracedMissRate: 'half'` applies; below it (mirrors and
   * near-mirrors) every miss is traced. Default {@link DEFAULT_TRACED_HALF_RATE_MIN_ROUGHNESS}.
   */
  tracedHalfRateMinRoughness?: number;
  /**
   * W80 (D5180): hits the march may try per ray, 1..8 (default 1 = FFX: the first place the ray goes
   * behind the depth buffer is validated once, and a rejected one is a miss). With N > 1 a candidate
   * that fails validation (thickness, back face, too near the origin) while on screen and not
   * background restarts the march just past that leaf cell, so a ray that crosses a thin foreground
   * object while behind it can still reach a surface the camera sees. Shares the
   * `maxTraversalIntersections` budget; every leaf cell behind an object is another candidate, so it
   * only gets through overlaps a few pixels wide. Cannot find surfaces hidden from the camera.
   */
  maxCandidates?: number;
  /**
   * W126 (T6, D6041): keep the GGX VNDF sample's radial number U1 below 1 ({@link VNDF_U1_MAX}). The blue
   * noise is unorm8, so U1 is exactly 1.0 for 0.2 % of rays; U1 = 1 is the sampling disk's rim, a microfacet
   * normal in the tangent plane at any roughness, and the ray runs along or into the surface: on a near-mirror
   * floor (offscreen, r 0.02) it stops on the floor itself, a miss (the probe: a dark speck where the probe
   * lacks the reflected object) or, just past validateHit's 2 px window, a false hit on the floor (a bright
   * speck), copied over its 2x2 quad. FFX has the same unorm8 noise (false = FFX, bit for bit). Default
   * {@link DEFAULT_VNDF_EDGE_CLAMP}.
   */
  vndfEdgeClamp?: boolean;
  /**
   * W121 (T11, D5940): use `inputs.backDepth`, the depth of the scene's back faces at or behind the front
   * depth (nearest first), in the march (needs the option `backFaceDepth`). Where the back face lies
   * measurably behind the front, the pixel's object spans [front, back]: a ray that reaches into it there is
   * a hit (confidence 1, whatever the thickness), and a ray behind all of it passed behind the object and
   * marches on (the leaf cell's exit, same mip, one step of the `maxTraversalIntersections` budget) instead
   * of being a miss or, within the thickness, a false hit on the object's colour. Elsewhere (no back face, or
   * one the camera sees: a floor plane, a double-sided sheet) the thickness test stands. Default false.
   */
  backFaceDepth?: boolean;
}

/**
 * Default `tracedHalfRateMinRoughness` (W74): perceptual 0.05 (alpha 0.0025), near FFX's mirror
 * test (alpha < 1e-4, perceptual 0.01), so mirror-like floors and paint keep every traced ray.
 */
export const DEFAULT_TRACED_HALF_RATE_MIN_ROUGHNESS = 0.05;

const QUAD_BASE_ROTATION: Record<string, number> = { fixed: 0, frame: 1, pattern: 2 };

export interface ScreenSpaceCamera {
  /** Column-major view matrix (world -> view). */
  view: Mat4Like;
  /** Column-major projection, WebGPU clip space (z in [0, 1]), without jitter. */
  projection: Mat4Like;
  prevView?: Mat4Like;
  prevProjection?: Mat4Like;
}

/** This tracer's frame inputs (W4 defines the general frame contract; the lead reconciles them). */
export interface ScreenSpaceReflectionsInputs {
  /** Device depth: a depth texture, or r32float. Same size as the tracer. */
  depth: GPUTexture;
  /** World-space normal, decoded as normalize(mul * texel.xyz + add). */
  normal: GPUTexture;
  /** Default { mul: 1, add: 0 } (raw float normals, e.g. rgba16float); unorm-packed normals use { mul: 2, add: -1 }. */
  normalUnpack?: { mul: number; add: number };
  /** A material texture holding roughness in `roughnessChannel`. */
  roughness: GPUTexture;
  roughnessChannel?: number;
  /** roughness = texel[roughnessChannel] * mul + add, before squaring. Default { mul: 1, add: 0 }; glossiness is { mul: -1, add: 1 }. */
  roughnessUnpack?: { mul: number; add: number };
  /** Roughness is perceptual and gets squared (three: true). Default true. */
  roughnessIsPerceptual?: boolean;
  /** Lit scene colour without specular (the radiance a hit returns). */
  color: GPUTexture;
  /** Motion vectors (uv-space current - previous, times `motionVectorScale`): read only with `hitColor: 'history'`; carried for the denoise seam. */
  motion?: GPUTexture;
  /** Scale that turns a `motion` texel into uv-space current - previous. Default [1, 1]. */
  motionVectorScale?: readonly [number, number];
  /**
   * Last frame's lit colour (any float format, render size), for `hitColor: 'history'`: hits load it
   * at the hit reprojected through `motion`, so a mirror seen in a mirror shows its reflection
   * instead of the specular-free scene colour (D69).
   */
  history?: GPUTexture;
  /** Last frame's reflection variance (denoiser output), for variance-guided tracing. */
  variance?: GPUTexture;
  /** Base colour (linear rgb) for the re-shade's F0 = mix(0.04, albedo, metalness) (W44). Without it F0 is 0.04. */
  albedo?: GPUTexture;
  /** Metalness channel for the re-shade (W44). Without it 0. */
  metalness?: { texture: GPUTexture; channel: number };
  /** Clear coat for the re-shade (W44, D3541): r = factor, g = perceptual roughness. Without it no coat. */
  clearcoat?: GPUTexture;
  /** Bind group for `hitSpecularShading`'s `@group(3)`, if it has one. */
  hitShadingBindGroup?: GPUBindGroup;
  /**
   * Last frame's per-pixel hit source (W52, D3641): RT_SOURCE codes in r (0 = the screen-space
   * result, 1 traced hit, 2 traced miss, 3 capped, 4 traced hit shaded from the screen), render
   * size, any float format; e.g. the traced pass's `source` before this frame's dispatch clears it,
   * or its `sourceHistory` (rgba16float, g = camera distance, b = hit distance; W115: lets the
   * reprojection follow the reflection and detect disocclusions). Read with the option `hitSource`
   * for `settings.hitLobeFilterMixed`.
   */
  hitSource?: GPUTexture;
  /**
   * W124 (T15, D6000): last frame's reflection hit distance (r, world units, 0 = a miss; render size,
   * any float format), e.g. last frame's `outputs.hitDistance` copied after the traced pass. Read with
   * the option `hitRecursion` and `settings.hitRecursion` > 0, with `history`.
   */
  hitDistanceHistory?: GPUTexture;
  /**
   * W121 (T11, D5940): device depth of the scene's back faces, the nearest at or behind `depth` per pixel
   * (FAR where there is none), same size and convention as `depth` (a depth texture or r32float). Read
   * with the option and the setting `backFaceDepth`.
   */
  backDepth?: GPUTexture;
  camera: ScreenSpaceCamera;
  /** Bind group for the radiance fallback's `@group(1)`, if it has one. */
  fallbackBindGroup?: GPUBindGroup;
}

export interface ScreenSpaceReflectionsOutputs {
  /** rgba16float: reflected radiance rgb, world ray length in w (FFX layout). */
  radiance: GPUTexture;
  /** r32float: world hit distance, 0 where the ray found no screen-space hit (the denoiser's convention). */
  hitDistance: GPUTexture;
  /**
   * r32float: hit confidence in [0, 1] (FFX's vignette x thickness falloff; 0 for rejected rays, rough
   * pixels and the background). Radiance is `mix(fallback, hit, confidence)`; a resolve that blends
   * its own fallback reads this. Port addition: FFX only uses it inside intersect.
   */
  confidence: GPUTexture;
  /** r32float: linear roughness (alpha). */
  extractedRoughness: GPUTexture;
  depthHierarchy: GPUTexture;
  blueNoise: GPUTexture;
  /** u32 per ray: x (15 bits) | y (14 bits) << 15 | copy horizontal / vertical / diagonal << 29 / 30 / 31. */
  rayList: GPUBuffer;
  /** u32 per 8x8 tile with a glossy reflective pixel: tile origin x | y << 16. */
  denoiserTileList: GPUBuffer;
  /** u32 per 8x8 tile (row-major): bit 0 listed, bit 1 has a non-mirror glossy pixel. */
  tileFlags: GPUBuffer;
  /** [0] next frame's ray counter, [1] rays this frame, [2] next frame's tile counter, [3] tiles this frame. */
  rayCounter: GPUBuffer;
  /**
   * Indirect args: intersect at byte 0, denoiser (one group per tile) at byte 12. 2-D groups
   * (x = min(n, 65535), y = ceil(n / x)): index a group as wg.y * nwg.x + wg.x and bounds-check
   * against rayCounter[1] / [3] (D601; FFX writes 1-D, which overflows at 4K).
   */
  indirectArgs: GPUBuffer;
  /** vec2u per miss: packed ray coords (as rayList), oct-encoded world direction (2 x snorm16). */
  missList?: GPUBuffer;
  /** [0] append counter (reset after intersect), [1] misses listed this frame, [2] overflow append counter (reset), [3] dropped past capacity this frame. */
  missCounter?: GPUBuffer;
  /**
   * Indirect args for a ray-traced pass over the miss list: 64 per group, 2-D groups (index (wg.y * nwg.x + wg.x) * 64 + local, bounds-check against missCounter[1]).
   * W74: bytes 12-23 hold the same for the fill list (bounds-check against missCounter[5]).
   */
  missArgs?: GPUBuffer;
  /** W74 (X4): entries of the miss list before the fill list: the k-th fill entry is `missList[missCapacity + k]`. */
  missCapacity?: number;
  /** W74 (X4): fill-list entries at most (`tracedMissRate: 'half'`); past it intersect sends the entry to the miss list. */
  missFillCapacity?: number;
  /**
   * W72 (D5020): the hit-colour pyramid this frame's 'cone' read, when it is of this frame's scene colour
   * (`inputs.color`); undefined otherwise. The ray-traced pass reads it for its on-screen hits.
   */
  hitColorPyramid?: GPUTexture;
  /** W72: this frame ran `hitColorFilter: 'cone'` (false while its pipelines build, or where it is unavailable). */
  hitColorFilterActive?: boolean;
  /**
   * W76: the settings the last dispatch ran with, every default resolved ({@link resolveScreenSpaceSettings})
   * and the cone's fallback applied (while 'cone' builds: 'off', and a compensated bias 0). The
   * ray-traced pass takes its lobe split from here unless its own settings give one; the bench shows
   * the effective thickness from it.
   */
  settings?: Readonly<ScreenSpaceReflectionsSettings>;
  /**
   * W78 (`options.sampleDirection`, D5140): rgba32float, each pixel's ray direction (world, .xyz) and
   * its pdf (.w; 0 = no sample this frame). denoiser-core's `SpecularInputs.direction`.
   */
  sampleDirection?: GPUTexture;
}

export interface ScreenSpaceReflections {
  readonly device: GPUDevice;
  readonly variant: ScreenSpaceVariant;
  readonly width: number;
  readonly height: number;
  readonly mipCount: number;
  readonly depthInverted: boolean;
  readonly outputs: ScreenSpaceReflectionsOutputs;
  /** Record every pass into `cmd`. Writes the uniform block through `device.queue` immediately, so
   *  one instance dispatches at most once per submit. */
  dispatch(cmd: GPUCommandEncoder, inputs: ScreenSpaceReflectionsInputs, settings?: ScreenSpaceReflectionsSettings): ScreenSpaceReflectionsOutputs;
  /** With `timestamps`: call after submitting the encoder; resolves to ms per pass (+ 'total'). */
  readTimings(): Promise<ReadonlyMap<string, number>>;
  destroy(): void;
}

/**
 * Map the general frame contract (`frame/contract.ts`, W4) onto this tracer's inputs. Throws for
 * what the tracer can't take: linear depth (it marches device depth), or a depth convention that
 * differs from the one the tracer was created with. Pass `frame.frameIndex` as `settings.frameIndex`.
 * The three G-buffer's targets bind as they are: depth32float depth, rgba16float raw normal
 * (unpack 1, 0) with perceptual roughness in alpha, rgba16float scene colour.
 */
export function screenSpaceInputsFromFrame(
  frame: FrameInputs, tracer: Pick<ScreenSpaceReflections, 'depthInverted'>,
  extra: Pick<ScreenSpaceReflectionsInputs, 'variance' | 'fallbackBindGroup' | 'history' | 'hitShadingBindGroup' | 'hitSource' | 'hitDistanceHistory' | 'backDepth'> = {},
): ScreenSpaceReflectionsInputs {
  const { textures: t, conventions: c } = frame;
  if (c.depthLinear) throw new Error('ssr: linear depth is not supported; pass hardware (device) depth');
  if (c.depthInverted !== tracer.depthInverted) throw new Error(`ssr: frame depthInverted=${c.depthInverted}, tracer created with ${tracer.depthInverted}`);
  return {
    depth: t.depth,
    normal: t.normal,
    normalUnpack: { mul: c.normalUnpackMul, add: c.normalUnpackAdd },
    roughness: t.roughness.texture,
    roughnessChannel: t.roughness.channel,
    roughnessUnpack: c.roughnessUnpack,
    roughnessIsPerceptual: c.roughnessIsPerceptual,
    color: t.sceneColor,
    albedo: t.albedo,
    metalness: t.metalness,
    clearcoat: t.clearcoat,
    motion: t.motion,
    motionVectorScale: c.motionVectorScale,
    camera: frame.camera,
    ...(t.backDepth ? { backDepth: t.backDepth } : {}),
    ...extra,
  };
}

/** W115 (T13, D5820): how the lobe filter where hits mix reads last frame's hit source in motion. */
export type HitSourceReprojection = 'off' | 'surface' | 'reflection';
/** W115: `hitLobeFilterMixedReproject`'s default. */
export const DEFAULT_HIT_SOURCE_REPROJECTION: HitSourceReprojection = 'off';
/** The traced pass's source history format (W115): r code, g camera distance, b hit distance. */
export const HIT_SOURCE_HISTORY_FORMAT: GPUTextureFormat = 'rgba16float';
/**
 * W115 (T13, D5820): Params word 159. Bit 0: reproject the hit source (needs the texture and motion, and the lobe
 * filter where hits mix below 1); bit 1: it is the traced pass's source history (camera and hit distance), so a
 * disocclusion falls back; bit 2: through the reflection (virtual point; needs bit 1), else the surface's motion.
 */
function hitSourceReprojectFlags(s: ScreenSpaceReflectionsSettings, hitSource: GPUTexture | undefined, motion: GPUTexture | undefined): number {
  const mode = s.hitLobeFilterMixedReproject ?? DEFAULT_HIT_SOURCE_REPROJECTION;
  if (!hitSource || !motion || (s.hitLobeFilterMixed ?? 1) >= 1 || mode === 'off') return 0;
  const history = hitSource.format === HIT_SOURCE_HISTORY_FORMAT;
  return 1 | (history ? 2 : 0) | (history && mode === 'reflection' ? 4 : 0);
}

const C = 0x4; // GPUShaderStage.COMPUTE (a literal, so importing core never touches WebGPU globals)
const uniformEntry = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: 'uniform' } });
const texEntry = (binding: number, sampleType: GPUTextureSampleType = 'unfilterable-float'): GPUBindGroupLayoutEntry =>
  ({ binding, visibility: C, texture: { sampleType } });
const storageTexEntry = (binding: number, format: GPUTextureFormat): GPUBindGroupLayoutEntry =>
  ({ binding, visibility: C, storageTexture: { access: 'write-only', format } });
const bufEntry = (binding: number, type: GPUBufferBindingType = 'storage'): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type } });

export function createScreenSpaceReflections(device: GPUDevice, options: ScreenSpaceReflectionsOptions): ScreenSpaceReflections {
  const { width: W, height: H } = options;
  if (W < 16 || H < 16 || W > 32767 || H > 16383) throw new Error(`ssr: size ${W}x${H} out of range (16..32767 x 16..16383)`);
  const hasSubgroups = device.features.has('subgroups' as GPUFeatureName);
  const variant: Variant = options.variant && options.variant !== 'auto' ? options.variant : hasSubgroups ? 'subgroups' : 'workgroup';
  if (variant === 'subgroups' && !hasSubgroups) throw new Error("ssr: variant 'subgroups' needs the device feature 'subgroups'");
  const inverted = options.depthInverted ?? false;
  const fallback = options.radianceFallback ?? constantRadianceFallback();
  const useMissList = options.missList ?? false;
  const useHitSource = options.hitSource ?? false;
  const useSample = options.sampleDirection ?? false;
  const useRecursion = options.hitRecursion ?? false;
  const useBackFace = options.backFaceDepth ?? false; // W121 (D5940): binding 24
  const timer = options.timestamps && PassTimer.supported(device) ? new PassTimer(device) : undefined;
  // FFX: min(7, ceil(log2(max(w, h)))) -- a copy at mip 0 plus six reduced mips.
  const mipCount = depthPyramidMipCount(W, H);
  const tilesX = Math.ceil(W / 8), tilesY = Math.ceil(H / 8);

  // ---- resources
  const STex = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
  const tex = (label: string, format: GPUTextureFormat, w = W, h = H, mips = 1) =>
    device.createTexture({ label: `ssr ${label}`, size: [w, h], format, mipLevelCount: mips, usage: STex });
  const buf = (label: string, size: number, extra = 0) =>
    device.createBuffer({ label: `ssr ${label}`, size: Math.max(16, Math.ceil(size / 4) * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST | extra });
  const depthHierarchy = createDepthPyramidTexture(device, W, H, 'ssr depth hierarchy');
  const pyramid = createDepthPyramidBuilder(device, { inverted });
  // W128 (T46, D606): caller-allocated outputs are checked and used as they are (and not destroyed with the tracer)
  const given = options.outputs ?? {};
  const own = (name: keyof ScreenSpaceReflectionsOutputTargets, label: string, format: GPUTextureFormat) => {
    const t = given[name];
    if (!t) return tex(label, format);
    checkOutputTarget('ssr', `outputs.${name}`, t, W, H, format, GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING);
    return t;
  };
  const radiance = own('radiance', 'radiance', 'rgba16float');
  const hitDistance = own('hitDistance', 'hit distance', 'r32float');
  const confidence = own('confidence', 'confidence', 'r32float');
  const owned = (t: GPUTexture) => !Object.values(given).includes(t);
  const extractedRoughness = tex('extracted roughness', 'r32float');
  const blueNoise = tex('blue noise', 'rgba8unorm', 128, 128);
  // W78 (D5140): cleared by a render pass each frame, so it is also a render attachment
  const sampleDirection = useSample ? device.createTexture({ label: 'ssr sample direction', size: [W, H], format: 'rgba32float', usage: STex | GPUTextureUsage.RENDER_ATTACHMENT }) : undefined;
  const rayList = buf('ray list', W * H * 4);
  const denoiserTileList = buf('denoiser tile list', tilesX * tilesY * 4);
  const tileFlags = buf('tile flags', tilesX * tilesY * 4);
  const rayCounter = buf('ray counter', 16);
  const indirectArgs = buf('indirect args', 24, GPUBufferUsage.INDIRECT);
  // Buffers must fit one storage binding (default limit 128 MiB): the ray list is W*H*4 bytes, so
  // above ~33.5 Mpx (8K) the tracer can't run; the miss list (8 B per entry) is capped instead and
  // counts what it drops (missCounter[3]). The per-tile cap (D9) will bound it further.
  const maxBinding = device.limits.maxStorageBufferBindingSize;
  if (W * H * 4 > maxBinding) throw new Error(`ssr: ${W}x${H} needs a ${W * H * 4} B ray list; the device's maxStorageBufferBindingSize is ${maxBinding}`);
  // W74 (X4): the fill list of tracedMissRate 'half' follows the miss list in the same buffer (no
  // extra binding in intersect): one entry per 2x2 quad of half the screen, plus a row of slack.
  const missFillCapacity = useMissList ? Math.ceil(Math.ceil(W / 2) * Math.ceil(H / 2) / 2) + Math.ceil(W / 2) : 0;
  const missCapacity = Math.min(W * H, Math.floor(maxBinding / 8) - missFillCapacity);
  const missList = useMissList ? buf('miss list', (missCapacity + missFillCapacity) * 8) : undefined;
  const missCounter = useMissList ? buf('miss counter', 32) : undefined;
  const missArgs = useMissList ? buf('miss args', 24, GPUBufferUsage.INDIRECT) : undefined;
  const params = device.createBuffer({ label: 'ssr params', size: PARAMS_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const noiseTable = device.createBuffer({ label: 'ssr blue-noise table', size: 128 * 128 * 2, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(noiseTable, 0, blueNoiseBytes());
  const dummyVariance = device.createTexture({ label: 'ssr no variance', size: [1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING });
  const dummyHistory = device.createTexture({ label: 'ssr no history', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING });
  const dummyMaterial = device.createTexture({ label: 'ssr no hit material', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING });
  // W121: binding 24 without a back-face layer this frame (P.backFace 0, never read)
  const dummyBackDepth = useBackFace ? device.createTexture({ label: 'ssr no back-face depth', size: [1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING }) : undefined;
  const hierarchyView = depthHierarchy.createView();
  // W72 (D5020): the hit-colour pyramid (allocated on the first 'cone' frame) and its trilinear sampler
  const hitColorLevels = Math.min(HIT_COLOR_PYRAMID_LEVELS, Math.floor(Math.log2(Math.max(W, H))) + 1);
  let hitColorPyramid: GPUTexture | null = null;
  let hitColorSampler: GPUSampler | null = null;

  // ---- pipelines
  const pipeDescriptor = (label: string, code: string, layouts: GPUBindGroupLayout[]): GPUComputePipelineDescriptor => ({
    label: `ssr ${label}`,
    layout: device.createPipelineLayout({ label: `ssr ${label}`, bindGroupLayouts: layouts }),
    compute: { module: device.createShaderModule({ label: `ssr ${label}`, code: dedupeWgslChunks(code) }), entryPoint: 'main' },
  });
  const pipe = (label: string, code: string, layouts: GPUBindGroupLayout[]) => device.createComputePipeline(pipeDescriptor(label, code, layouts));
  let destroyed = false;
  const withFallback = (bgl: GPUBindGroupLayout) => (fallback.layout ? [bgl, fallback.layout] : [bgl]);

  const classifyBgl = device.createBindGroupLayout({
    label: 'ssr classify',
    entries: [uniformEntry(0), texEntry(1), texEntry(2), texEntry(3), texEntry(4),
      bufEntry(5), bufEntry(6), bufEntry(7), bufEntry(8),
      storageTexEntry(9, 'rgba16float'), storageTexEntry(10, 'r32float'), storageTexEntry(11, 'r32float'), storageTexEntry(12, 'r32float')],
  });
  const classifyPipe = pipe(`classify (${variant})`, classifyWgsl(variant, inverted, fallback.wgsl), withFallback(classifyBgl));

  const noiseBgl = device.createBindGroupLayout({
    label: 'ssr blue noise', entries: [uniformEntry(0), bufEntry(1, 'read-only-storage'), storageTexEntry(2, 'rgba8unorm')],
  });
  const noisePipe = pipe('blue noise', BLUE_NOISE_WGSL, [noiseBgl]);
  const noiseGroup = device.createBindGroup({
    label: 'ssr blue noise', layout: noiseBgl,
    entries: [{ binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: noiseTable } }, { binding: 2, resource: blueNoise.createView() }],
  });

  const argsBgl = device.createBindGroupLayout({ label: 'ssr indirect args', entries: [bufEntry(0), bufEntry(1)] });
  const argsPipe = pipe('indirect args', INDIRECT_ARGS_WGSL, [argsBgl]);
  const argsGroup = device.createBindGroup({
    label: 'ssr indirect args', layout: argsBgl,
    entries: [{ binding: 0, resource: { buffer: rayCounter } }, { binding: 1, resource: { buffer: indirectArgs } }],
  });

  const intersectEntries: GPUBindGroupLayoutEntry[] = [uniformEntry(0), texEntry(1), texEntry(2), texEntry(3), texEntry(4), texEntry(5),
    bufEntry(6, 'read-only-storage'), bufEntry(7, 'read-only-storage'),
    storageTexEntry(8, 'rgba16float'), storageTexEntry(9, 'r32float'), storageTexEntry(10, 'r32float'),
    ...(useMissList ? [bufEntry(11), bufEntry(12)] : []), texEntry(13), texEntry(14), texEntry(15), texEntry(16), texEntry(17),
    ...(useHitSource ? [texEntry(18)] : []), ...(useSample ? [storageTexEntry(22, 'rgba32float')] : []), ...(useRecursion ? [texEntry(23)] : []), ...(useBackFace ? [texEntry(24)] : [])];
  const intersectBgl = device.createBindGroupLayout({ label: 'ssr intersect', entries: intersectEntries });
  // the re-shade's radiance (W44): the hit shading's @group(3), groups 1-2 empty where unused
  const hitShading = options.hitSpecularShading;
  const emptyBgl = device.createBindGroupLayout({ label: 'ssr empty', entries: [] });
  const emptyGroup = device.createBindGroup({ label: 'ssr empty', layout: emptyBgl, entries: [] });
  // the intersect's own group 0 (sampled 1-5, 13-17, 18 with hitSource, 20 with the cone; storage textures 8-10; buffers 6, 7, 11, 12 with the miss list, 19 with ray reuse)
  // plus the fallback's and the hit shading's groups against the device (D4900: a probe set binds one atlas per size in each)
  const fallbackCounts = { storageBuffers: fallback.storageBufferCount, storageTextures: fallback.storageTextureCount, sampledTextures: fallback.sampledTextureCount };
  const hitShadingCounts = hitShading?.layout ? { storageBuffers: hitShading.storageBufferCount, storageTextures: hitShading.storageTextureCount, sampledTextures: hitShading.sampledTextureCount } : {};
  checkStageLimits(device, 'ssr: the intersect pipeline', [
    ['pass', { storageBuffers: useMissList ? 4 : 2, storageTextures: useSample ? 4 : 3, sampledTextures: (useHitSource ? 11 : 10) + (useRecursion ? 1 : 0) + (useBackFace ? 1 : 0) }],
    ['radiance fallback', fallbackCounts],
    ['hit shading', hitShadingCounts],
  ]);
  const layoutsWith = (bgl: GPUBindGroupLayout) => (hitShading?.layout ? [bgl, fallback.layout ?? emptyBgl, emptyBgl, hitShading.layout] : withFallback(bgl));
  const intersectPipe = pipe(`intersect (${variant})`, intersectWgsl(variant, inverted, fallback.wgsl, useMissList, screenSpaceHitShadingWgsl(hitShading), useHitSource, false, false, useSample, useRecursion, useBackFace), layoutsWith(intersectBgl));

  // W73 (rayReuse 'ratio', D5040): intersect's storing variant and the resolve are built with
  // createComputePipelineAsync on the first 'ratio' frame; the tracer keeps copying until both resolve, so
  // no frame stalls on the compile (D3D12). The record buffer is allocated while 'ratio' runs and freed
  // on the next 'copy' frame. A combination that can't run (record buffer over the binding limit, stage
  // limits, a pipeline error) warns once and stays on 'copy'.
  type ReusePipes = { intersectBgl: GPUBindGroupLayout; intersectPipe: GPUComputePipeline; resolveBgl: GPUBindGroupLayout; resolvePipe: GPUComputePipeline };
  type RayReuse = ReusePipes & { records: GPUBuffer };
  let reusePipes: ReusePipes | null = null;
  let reuseState: 'idle' | 'pending' | 'failed' = 'idle';
  let reuseRecords: GPUBuffer | null = null;
  let reuseStamp = 0;
  const reuseFail = (e: unknown) => {
    reuseState = 'failed';
    console.warn("ssr: rayReuse 'ratio' is unavailable; staying on 'copy'.", e);
  };
  function startReuseBuild() {
    reuseState = 'pending';
    try {
      if (W * H * 16 > maxBinding) throw new Error(`ssr: rayReuse 'ratio' at ${W}x${H} needs a ${W * H * 16} B record buffer; the device's maxStorageBufferBindingSize is ${maxBinding}`);
      // intersect's group 0 plus the record buffer (binding 19), and the resolve's own group (D4900)
      checkStageLimits(device, "ssr: the intersect pipeline with rayReuse 'ratio'", [
        ['pass', { storageBuffers: (useMissList ? 4 : 2) + 1, storageTextures: useSample ? 4 : 3, sampledTextures: (useHitSource ? 11 : 10) + (useRecursion ? 1 : 0) + (useBackFace ? 1 : 0) }],
        ['radiance fallback', fallbackCounts],
        ['hit shading', hitShadingCounts],
      ]);
      checkStageLimits(device, 'ssr: the ray reuse resolve', [
        ['pass', { storageBuffers: 3, storageTextures: 3, sampledTextures: 3 }],
        ['radiance fallback', fallbackCounts],
      ]);
    } catch (e) { reuseFail(e); return; }
    const intersectBgl = device.createBindGroupLayout({ label: 'ssr intersect (ray reuse)', entries: [...intersectEntries, bufEntry(19)] });
    const resolveBgl = device.createBindGroupLayout({
      label: 'ssr ray reuse',
      entries: [uniformEntry(0), texEntry(1), texEntry(2), texEntry(3),
        bufEntry(4, 'read-only-storage'), bufEntry(5, 'read-only-storage'), bufEntry(6, 'read-only-storage'),
        storageTexEntry(7, 'rgba16float'), storageTexEntry(8, 'r32float'), storageTexEntry(9, 'r32float')],
    });
    Promise.all([
      device.createComputePipelineAsync(pipeDescriptor(`intersect (${variant}, ray reuse)`,
        intersectWgsl(variant, inverted, fallback.wgsl, useMissList, screenSpaceHitShadingWgsl(hitShading), useHitSource, true, false, useSample, useRecursion, useBackFace), layoutsWith(intersectBgl))),
      device.createComputePipelineAsync(pipeDescriptor('ray reuse', rayReuseResolveWgsl(inverted, fallback.wgsl), withFallback(resolveBgl))),
    ]).then(([intersectPipe, resolvePipe]) => {
      if (destroyed) return;
      reusePipes = { intersectBgl, intersectPipe, resolveBgl, resolvePipe };
      reuseState = 'idle';
    }).catch(reuseFail);
  }
  /** The 'ratio' resources for this frame, or null (not built yet, or unavailable): copy this frame. */
  function ensureReuse(): RayReuse | null {
    if (!reusePipes) {
      if (reuseState === 'idle') startReuseBuild();
      return null;
    }
    reuseRecords ??= buf('ray records', W * H * 16);
    return { ...reusePipes, records: reuseRecords };
  }

  // W72 (hitColorFilter 'cone', D5020): intersect's cone variants (plain, and with the ray-reuse records)
  // add the pyramid (binding 20) and its sampler (21). Built with createComputePipelineAsync on the first
  // 'cone' frame (the downsampler's kernels warmed the same way); frames run as 'off' until they resolve.
  // A device whose per-stage limits leave no room for the pyramid warns once and stays 'off'.
  type ConePipe = { bgl: GPUBindGroupLayout; pipe: GPUComputePipeline };
  const coneEntries: GPUBindGroupLayoutEntry[] = [texEntry(20, 'float'), { binding: 21, visibility: C, sampler: { type: 'filtering' } }];
  const conePipes: { plain: ConePipe | null; reuse: ConePipe | null } = { plain: null, reuse: null };
  const coneState: { plain: 'idle' | 'pending' | 'failed'; reuse: 'idle' | 'pending' | 'failed' } = { plain: 'idle', reuse: 'idle' };
  let coneWarned = false;
  let coneWarm: Promise<unknown> | null = null;
  const coneFail = (which: 'plain' | 'reuse', e: unknown) => {
    coneState[which] = 'failed';
    if (!coneWarned) { coneWarned = true; console.warn("ssr: hitColorFilter 'cone' is unavailable; running as 'off'.", e); }
  };
  function startConeBuild(which: 'plain' | 'reuse', source: GPUTexture, oddSizes: 'box' | 'exact') {
    const reuse = which === 'reuse';
    const code = intersectWgsl(variant, inverted, fallback.wgsl, useMissList, screenSpaceHitShadingWgsl(hitShading), useHitSource, reuse, true, useSample, useRecursion, useBackFace);
    const entries = [...intersectEntries, ...(reuse ? [bufEntry(19)] : []), ...coneEntries];
    // W76 review: one compile per device and pipeline (conePipeCache); a hit already built is used this frame
    const key = `${code}\n${JSON.stringify(entries)}\n${fallback.layout ? 'F' : '-'}${hitShading?.layout ? 'H' : '-'}`;
    let cache = conePipeCache.get(device);
    if (!cache) conePipeCache.set(device, (cache = new Map()));
    const hit = cache.get(key);
    if (hit?.value) { conePipes[which] = hit.value; coneState[which] = 'idle'; return; }
    coneState[which] = 'pending';
    if (hit) {
      hit.promise.then((p) => { if (destroyed) return; conePipes[which] = p; coneState[which] = 'idle'; }).catch((e) => coneFail(which, e));
      return;
    }
    try {
      checkStageLimits(device, `ssr: the intersect pipeline with hitColorFilter 'cone'${reuse ? " and rayReuse 'ratio'" : ''}`, [
        ['pass', { storageBuffers: (useMissList ? 4 : 2) + (reuse ? 1 : 0), storageTextures: useSample ? 4 : 3, sampledTextures: (useHitSource ? 11 : 10) + (useRecursion ? 1 : 0) + (useBackFace ? 1 : 0) + 1 }],
        ['radiance fallback', fallbackCounts],
        ['hit shading', hitShadingCounts],
      ]);
    } catch (e) { coneFail(which, e); return; }
    const bgl = device.createBindGroupLayout({ label: `ssr intersect (cone${reuse ? ', ray reuse' : ''})`, entries });
    // W114: the downsampler warms its own plan for the pyramid (kept while the variant builds) and this source
    hitColorPyramid ??= tex('hit colour pyramid', 'rgba16float', W, H, hitColorLevels);
    coneWarm ??= warmDownsampler(device, hitColorPyramid, source, oddSizes);
    const entry: { promise: Promise<CachedConePipe>; value?: CachedConePipe } = {
      promise: Promise.all([device.createComputePipelineAsync(pipeDescriptor(`intersect (${variant}, cone${reuse ? ', ray reuse' : ''})`, code, layoutsWith(bgl))), coneWarm])
        .then(([pipe]) => (entry.value = { bgl, pipe })),
    };
    cache.set(key, entry);
    entry.promise.then((p) => {
      if (destroyed) return;
      conePipes[which] = p;
      coneState[which] = 'idle';
    }).catch((e) => { cache!.delete(key); coneFail(which, e); });
  }
  /** The cone variant for this frame, or null (not built yet, or unavailable): run as 'off'. */
  function ensureCone(reuse: boolean, source: GPUTexture, oddSizes: 'box' | 'exact'): ConePipe | null {
    const which = reuse ? 'reuse' : 'plain';
    if (!conePipes[which]) {
      if (coneState[which] === 'idle') startConeBuild(which, source, oddSizes);
      if (!conePipes[which]) return null; // W76 review: a cached variant is set synchronously
    }
    hitColorPyramid ??= tex('hit colour pyramid', 'rgba16float', W, H, hitColorLevels);
    hitColorSampler ??= device.createSampler({ label: 'ssr hit colour', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    return conePipes[which];
  }

  let missArgsPipe: GPUComputePipeline | undefined, missArgsGroup: GPUBindGroup | undefined;
  if (useMissList) {
    const bgl = device.createBindGroupLayout({ label: 'ssr miss args', entries: [bufEntry(0), bufEntry(1)] });
    missArgsPipe = pipe('miss args', missArgsWgsl(missCapacity, missFillCapacity), [bgl]);
    missArgsGroup = device.createBindGroup({
      label: 'ssr miss args', layout: bgl,
      entries: [{ binding: 0, resource: { buffer: missCounter! } }, { binding: 1, resource: { buffer: missArgs! } }],
    });
  }

  const outputs: ScreenSpaceReflectionsOutputs = {
    radiance, hitDistance, confidence, extractedRoughness, depthHierarchy, blueNoise, rayList, denoiserTileList, tileFlags,
    rayCounter, indirectArgs, missList, missCounter, missArgs,
    ...(useMissList ? { missCapacity, missFillCapacity } : {}),
    ...(sampleDirection ? { sampleDirection } : {}),
  };

  let frameIndex = 0;
  let afterSubmit: (() => void) | undefined;
  const P = (b: number) => ({ binding: b, resource: { buffer: params } });

  function writeParams(inputs: ScreenSpaceReflectionsInputs, s: ScreenSpaceReflectionsSettings, useHistory: boolean, recursion: boolean) {
    const cam = inputs.camera;
    const V = cam.view, Pm = cam.projection;
    const VP = mat4Mul(Pm, V);
    const prevVP = mat4Mul(cam.prevProjection ?? Pm, cam.prevView ?? V);
    const data = new ArrayBuffer(PARAMS_SIZE);
    const f = new Float32Array(data), u = new Uint32Array(data);
    f.set(mat4Invert(VP), 0);
    f.set(Array.from(Pm), 16);
    f.set(mat4Invert(Pm), 32);
    f.set(Array.from(V), 48);
    f.set(mat4Invert(V), 64);
    f.set(prevVP, 80);
    u[96] = W; u[97] = H; f[98] = 1 / W; f[99] = 1 / H;
    f[100] = inputs.normalUnpack?.mul ?? 1; f[101] = inputs.normalUnpack?.add ?? 0;
    u[102] = inputs.roughnessChannel ?? 0;
    u[103] = inputs.roughnessIsPerceptual ?? true ? 1 : 0;
    f[104] = s.iblFactor ?? 1;
    f[105] = s.temporalStabilityFactor ?? 0.7;
    f[106] = s.depthBufferThickness ?? THICKNESS_HYBRID.depthBufferThickness;
    f[107] = (s.roughnessThreshold ?? DEFAULT_ROUGHNESS_THRESHOLD) ** 2; // perceptual -> alpha (D43)
    f[108] = s.varianceThreshold ?? 0;
    u[109] = s.frameIndex ?? frameIndex;
    u[110] = s.maxTraversalIntersections ?? 128;
    u[111] = s.minTraversalOccupancy ?? 0; // W101 (D5560): FFX's early exit (4) off by default
    u[112] = s.mostDetailedMip ?? 0;
    u[113] = s.samplesPerQuad ?? 1;
    u[114] = inputs.variance && (s.temporalVarianceGuidedTracing ?? true) ? 1 : 0;
    u[115] = mipCount - 1;
    const fc = s.fallbackColor ?? [0, 0, 0];
    f[116] = fc[0]; f[117] = fc[1]; f[118] = fc[2]; f[119] = 1;
    u[120] = missCapacity;
    f[121] = s.missConfidenceThreshold ?? 0.9;
    f[122] = (s.missRoughnessThreshold ?? 1) ** 2;
    f[123] = s.thicknessRoughnessFactor ?? THICKNESS_HYBRID.thicknessRoughnessFactor;
    f[124] = s.thicknessLengthFactor ?? THICKNESS_HYBRID.thicknessLengthFactor;
    u[125] = useHistory ? 1 : 0;
    u[126] = (s.fallbackRoughness ?? 'surface') === 'surface' ? 1 : 0;
    f[127] = Math.min(1, Math.max(0, s.mirrorBias ?? 0));
    const mvs = inputs.motionVectorScale ?? [1, 1];
    f[128] = mvs[0]; f[129] = mvs[1];
    f[130] = inputs.roughnessUnpack?.mul ?? 1; f[131] = inputs.roughnessUnpack?.add ?? 0;
    const mode = s.hitShading ?? 'reshade';
    u[132] = mode === 'reshade' ? 1 : 0;
    u[133] = inputs.metalness?.channel ?? 0;
    u[134] = inputs.albedo ? 1 : 0;
    u[135] = inputs.clearcoat ? 1 : 0;
    f[136] = Math.max(0, s.hitLobeFilter ?? DEFAULT_HIT_LOBE_FILTER);
    f[137] = Math.min(1, Math.max(0, s.hitLobeFilterMixed ?? 1));
    u[138] = (s.hitShadeOcclusion ?? 'off') === 'screen' ? 1 : 0;
    u[139] = useHitSource && inputs.hitSource ? 1 : 0;
    u[140] = (s.quadCopy ?? 'always') === 'sameSurface' ? 1 : 0;
    // words 141-149: other X streams; 150-153: W73 ray reuse (D5040)
    u[150] = (s.rayReuse === 'ratio' ? 1 : 0) | (s.missesTraced ? 2 : 0) | (s.rayReuseMixSources ? 4 : 0) | (s.rayReusePattern === 'pixel' ? 8 : 0);
    u[151] = s.rayReuseTaps === 4 ? 4 : 8;
    f[152] = Math.max(0, s.rayReuseRadius ?? 4);
    u[153] = reuseStamp;
    // W71 (X1): words 141-144
    u[141] = QUAD_BASE_ROTATION[s.quadBaseRotation ?? 'fixed'] ?? 0;
    f[142] = Math.max(0, s.thicknessDepthFactor ?? 0);
    f[143] = Math.min(1, Math.max(0, s.hitColorConeGrazing ?? DEFAULT_HIT_COLOR_CONE_GRAZING)); // W76 (was W71's hitLobeFilterGrazing)
    // bit 0 was historyEdgeConfidence (W71, X1 #4; removed by W76: no measurable effect, D5003), kept 0
    u[144] = ((s.thicknessDepthMode ?? 'add') === 'relative' ? 2 : 0) | (s.traceBackgroundMisses ? 4 : 0); // W130 (D6120): bit 2
    // 154-156: W74 (X4)
    u[154] = useMissList && s.tracedMissRate === 'half' ? 1 : 0;
    f[155] = Math.max(0, s.tracedHalfRateMinRoughness ?? DEFAULT_TRACED_HALF_RATE_MIN_ROUGHNESS) ** 2;
    u[156] = missFillCapacity;
    // 157: was W75's minRoughness (X5 step 2, the full-res mirror path; removed by W76, D5084): padding
    // W72 (X2, D5020-D5022): 145-149
    const split = mirrorBiasSplit(s);
    u[145] = (s.hitColorFilter ?? 'off') === 'cone' ? 1 : 0;
    f[146] = Math.max(0, s.hitColorConeScale ?? 1);
    u[147] = split.compensated ? 1 : 0;
    f[148] = split.sample;
    f[149] = split.filter;
    f[162] = lobeFilterShare(s); // W126 (T6, D6040): the lobe filter's share of the pixel's alpha
    f[163] = (s.vndfEdgeClamp ?? DEFAULT_VNDF_EDGE_CLAMP) ? VNDF_U1_MAX : 1; // W126 (T6, D6041)
    u[158] = Math.min(8, Math.max(1, Math.round(s.maxCandidates ?? 1))); // W80 (D5180)
    u[157] = backFaceOn(inputs, s) ? 1 : 0; // W121 (T11, D5940)
    // W115 (T13, D5820): bit 0 reproject the hit source through motion, bit 1 its g is the camera distance
    u[159] = hitSourceReprojectFlags(s, useHitSource ? inputs.hitSource : undefined, inputs.motion);
    // W124 (T15, D6000): mirror-in-mirror recursion
    f[160] = Math.min(1, Math.max(0, s.hitRecursion ?? 0));
    u[161] = recursion ? 1 : 0;
    const prevInvView = mat4Invert(cam.prevView ?? V);
    f[164] = prevInvView[12]; f[165] = prevInvView[13]; f[166] = prevInvView[14]; f[167] = 1;
    device.queue.writeBuffer(params, 0, data);
  }

  /** W121: the back-face layer runs this frame (option, setting and a texture of the tracer's size). */
  function backFaceOn(inputs: ScreenSpaceReflectionsInputs, s: ScreenSpaceReflectionsSettings): boolean {
    return useBackFace && !!s.backFaceDepth && !!inputs.backDepth;
  }

  function dispatch(cmd: GPUCommandEncoder, inputs: ScreenSpaceReflectionsInputs, settings0: ScreenSpaceReflectionsSettings = {}) {
    const settings = resolveScreenSpaceSettings(settings0); // W76: the cone / compensation / RT-thickness defaults
    for (const [k, t] of [['depth', inputs.depth], ['normal', inputs.normal], ['roughness', inputs.roughness], ['color', inputs.color]] as const) {
      if (t.width !== W || t.height !== H) throw new Error(`ssr: ${k} is ${t.width}x${t.height}, expected ${W}x${H}`);
    }
    if (fallback.layout && !inputs.fallbackBindGroup) throw new Error('ssr: the radiance fallback needs inputs.fallbackBindGroup');
    if (hitShading?.layout && !inputs.hitShadingBindGroup) throw new Error('ssr: hitSpecularShading needs inputs.hitShadingBindGroup');
    for (const [k, t] of [['albedo', inputs.albedo], ['metalness', inputs.metalness?.texture], ['clearcoat', inputs.clearcoat], ['hitSource', useHitSource ? inputs.hitSource : undefined], ['backDepth', useBackFace ? inputs.backDepth : undefined]] as const) {
      if (t && (t.width !== W || t.height !== H)) throw new Error(`ssr: ${k} is ${t.width}x${t.height}, expected ${W}x${H}`);
    }
    const useHistory = (settings.hitColor ?? 'current') === 'history';
    if (useHistory && (!inputs.history || !inputs.motion)) throw new Error("ssr: hitColor 'history' needs inputs.history and inputs.motion");
    if (inputs.history && (inputs.history.width !== W || inputs.history.height !== H)) throw new Error(`ssr: history is ${inputs.history.width}x${inputs.history.height}, expected ${W}x${H}`);
    // W124 (T15, D6000): the recursion reads the history and last frame's hit distance (re-shaded hits only)
    const recursion = useRecursion && (settings.hitRecursion ?? 0) > 0 && (settings.hitShading ?? 'reshade') === 'reshade' && !!inputs.history && !!inputs.hitDistanceHistory;
    if (recursion && (inputs.hitDistanceHistory!.width !== W || inputs.hitDistanceHistory!.height !== H)) throw new Error(`ssr: hitDistanceHistory is ${inputs.hitDistanceHistory!.width}x${inputs.hitDistanceHistory!.height}, expected ${W}x${H}`);
    if (recursion && inputs.hitDistanceHistory === hitDistance) throw new Error('ssr: inputs.hitDistanceHistory is outputs.hitDistance (this dispatch writes it); pass a copy of last frame\'s');
    const R = settings.rayReuse === 'ratio' ? ensureReuse() : null;
    // back on 'copy' (or 'ratio' not built yet): free the 16 B/px records; a later 'ratio' frame allocates a
    // fresh (zeroed) buffer, and the stamp keeps counting, so nothing stale matches
    if (!R && reuseRecords) { reuseRecords.destroy(); reuseRecords = null; }
    if (R) reuseStamp = (reuseStamp % 32767) + 1; // 15 bits, never 0 (a fresh buffer's)
    // W72 (D5020): the hit-colour source (last frame's where 'off' hits read it, else this frame's scene
    // colour, the re-shade's diffuse) and the cone variant; not ready = this frame runs as 'off'
    const coneSource = useHistory && (settings.hitShading ?? 'reshade') === 'off' ? inputs.history! : inputs.color;
    const pyramidOddSizes = settings.hitColorPyramidOddSizes ?? DEFAULT_HIT_COLOR_PYRAMID_ODD_SIZES;
    const K = settings.hitColorFilter === 'cone' ? ensureCone(!!R, coneSource, pyramidOddSizes) : null;
    const coneBuilding = settings.hitColorFilter === 'cone' && coneState[R ? 'reuse' : 'plain'] === 'pending';
    if (!K && !coneBuilding && hitColorPyramid) { downsamplerFor(device).release(hitColorPyramid); hitColorPyramid.destroy(); hitColorPyramid = null; }
    outputs.hitColorPyramid = K && coneSource === inputs.color ? hitColorPyramid! : undefined;
    outputs.hitColorFilterActive = !!K;
    // without the cone (building, or unavailable) compensation has no filter to hand the bias to: the full lobe
    // (mirrorBias 0), not D49's truncation, so a compensated setting never turns into a sharper one
    const ran: ScreenSpaceReflectionsSettings = K ? settings : { ...settings, hitColorFilter: 'off', ...(settings.mirrorBiasCompensate && settings.hitColorFilter === 'cone' ? { mirrorBias: 0 } : {}) };
    outputs.settings = ran;
    writeParams(inputs, ran, useHistory, recursion);
    const classifyGroup = device.createBindGroup({
      label: 'ssr classify', layout: classifyBgl,
      entries: [P(0),
        { binding: 1, resource: hierarchyView },
        { binding: 2, resource: inputs.normal.createView() },
        { binding: 3, resource: inputs.roughness.createView() },
        { binding: 4, resource: (inputs.variance ?? dummyVariance).createView() },
        { binding: 5, resource: { buffer: rayList } },
        { binding: 6, resource: { buffer: denoiserTileList } },
        { binding: 7, resource: { buffer: rayCounter } },
        { binding: 8, resource: { buffer: tileFlags } },
        { binding: 9, resource: radiance.createView() },
        { binding: 10, resource: hitDistance.createView() },
        { binding: 11, resource: extractedRoughness.createView() },
        { binding: 12, resource: confidence.createView() }],
    });
    const intersectGroup = device.createBindGroup({
      label: 'ssr intersect', layout: K ? K.bgl : R ? R.intersectBgl : intersectBgl,
      entries: [P(0),
        { binding: 1, resource: inputs.color.createView() },
        { binding: 2, resource: inputs.normal.createView() },
        { binding: 3, resource: hierarchyView },
        { binding: 4, resource: extractedRoughness.createView() },
        { binding: 5, resource: blueNoise.createView() },
        { binding: 6, resource: { buffer: rayList } },
        { binding: 7, resource: { buffer: rayCounter } },
        { binding: 8, resource: radiance.createView() },
        { binding: 9, resource: hitDistance.createView() },
        { binding: 10, resource: confidence.createView() },
        ...(useMissList ? [{ binding: 11, resource: { buffer: missList! } }, { binding: 12, resource: { buffer: missCounter! } }] : []),
        { binding: 13, resource: (useHistory || recursion ? inputs.history! : dummyHistory).createView() },
        // motion: hitColor 'history', and (W115) the hit source's reprojection
        { binding: 14, resource: (useHistory ? inputs.motion! : (useHitSource && hitSourceReprojectFlags(settings, inputs.hitSource, inputs.motion) ? inputs.motion! : dummyHistory)).createView() },
        { binding: 15, resource: (inputs.albedo ?? dummyMaterial).createView() },
        { binding: 16, resource: (inputs.metalness?.texture ?? dummyMaterial).createView() },
        { binding: 17, resource: (inputs.clearcoat ?? dummyMaterial).createView() },
        ...(useHitSource ? [{ binding: 18, resource: (inputs.hitSource ?? dummyVariance).createView() }] : []),
        ...(R ? [{ binding: 19, resource: { buffer: R.records } }] : []),
        ...(K ? [{ binding: 20, resource: hitColorPyramid!.createView() }, { binding: 21, resource: hitColorSampler! }] : []),
        ...(sampleDirection ? [{ binding: 22, resource: sampleDirection.createView() }] : []),
        ...(useRecursion ? [{ binding: 23, resource: (recursion ? inputs.hitDistanceHistory! : dummyVariance).createView() }] : []),
        ...(useBackFace ? [{ binding: 24, resource: backFaceOn(inputs, settings) ? inputs.backDepth!.createView() : dummyBackDepth!.createView() }] : [])],
    });
    const resolveGroup = R && device.createBindGroup({
      label: 'ssr ray reuse', layout: R.resolveBgl,
      entries: [P(0),
        { binding: 1, resource: hierarchyView },
        { binding: 2, resource: inputs.normal.createView() },
        { binding: 3, resource: extractedRoughness.createView() },
        { binding: 4, resource: { buffer: R.records } },
        { binding: 5, resource: { buffer: denoiserTileList } },
        { binding: 6, resource: { buffer: rayCounter } },
        { binding: 7, resource: radiance.createView() },
        { binding: 8, resource: hitDistance.createView() },
        { binding: 9, resource: confidence.createView() }],
    });

    timer?.begin();
    const pass = (name: string, fn: (p: GPUComputePassEncoder) => void) => {
      const p = cmd.beginComputePass({ label: `ssr ${name}`, timestampWrites: timer?.pass(name) });
      fn(p);
      p.end();
    };
    pyramid.build(cmd, inputs.depth, depthHierarchy, timer?.pass('depth downsample'));
    pass('classify', (p) => {
      p.setPipeline(classifyPipe); p.setBindGroup(0, classifyGroup);
      if (fallback.layout) p.setBindGroup(1, inputs.fallbackBindGroup!);
      p.dispatchWorkgroups(tilesX, tilesY);
    });
    pass('blue noise', (p) => { p.setPipeline(noisePipe); p.setBindGroup(0, noiseGroup); p.dispatchWorkgroups(16, 16); });
    pass('indirect args', (p) => { p.setPipeline(argsPipe); p.setBindGroup(0, argsGroup); p.dispatchWorkgroups(1); });
    if (K) {
      // W72 (D5020): the hit-colour source -> pyramid (level 0 a converting copy, then 2x2 averages; odd sizes
      // area-weighted by default, W114 D5801)
      const p = cmd.beginComputePass({ label: 'ssr hit colour pyramid', timestampWrites: timer?.pass('hit colour pyramid') });
      downsamplerFor(device).encodePass(p, hitColorPyramid!, { source: { texture: coneSource }, reduction: 'average', oddSizes: pyramidOddSizes });
      p.end();
    }
    // W78 (D5140): no sample until a ray writes one
    if (sampleDirection) cmd.beginRenderPass({ label: 'ssr sample direction clear', colorAttachments: [{ view: sampleDirection.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }).end();
    pass('intersect', (p) => {
      p.setPipeline(K ? K.pipe : R ? R.intersectPipe : intersectPipe); p.setBindGroup(0, intersectGroup);
      if (fallback.layout) p.setBindGroup(1, inputs.fallbackBindGroup!);
      if (hitShading?.layout) {
        if (!fallback.layout) p.setBindGroup(1, emptyGroup);
        p.setBindGroup(2, emptyGroup);
        p.setBindGroup(3, inputs.hitShadingBindGroup!);
      }
      p.dispatchWorkgroupsIndirect(indirectArgs, 0);
    });
    if (R) {
      // one 8x8 group per denoiser tile (indirect args at byte 12)
      pass('ray reuse', (p) => {
        p.setPipeline(R.resolvePipe); p.setBindGroup(0, resolveGroup!);
        if (fallback.layout) p.setBindGroup(1, inputs.fallbackBindGroup!);
        p.dispatchWorkgroupsIndirect(indirectArgs, 12);
      });
    }
    if (missArgsPipe) pass('miss args', (p) => { p.setPipeline(missArgsPipe!); p.setBindGroup(0, missArgsGroup!); p.dispatchWorkgroups(1); });
    afterSubmit = timer?.end(cmd);
    frameIndex++;
    return outputs;
  }

  return {
    device, variant, width: W, height: H, mipCount, depthInverted: inverted, outputs, dispatch,
    async readTimings() {
      if (!timer) return new Map();
      afterSubmit?.();
      afterSubmit = undefined;
      await timer.read();
      return timer.timings;
    },
    destroy() {
      for (const t of [depthHierarchy, radiance, hitDistance, confidence, extractedRoughness, blueNoise, dummyVariance, dummyHistory, dummyMaterial, dummyBackDepth, hitColorPyramid, sampleDirection]) if (t && owned(t)) t.destroy();
      for (const b of [rayList, denoiserTileList, tileFlags, rayCounter, indirectArgs, missList, missCounter, missArgs, params, noiseTable, reuseRecords]) b?.destroy();
      destroyed = true;
      timer?.destroy();
    },
  };
}
