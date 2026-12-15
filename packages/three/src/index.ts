// three.js WebGPURenderer adapter.

// Reflection probes: the API of three.js #35046 (Ben Houston) on r187, plus extensions
// (sampleReflectionProbes, originOffset, oriented, bake({ environment, probes }), seamFix).
// reflectionProbesLocal / sampleReflectionProbesLocal: #35046 head's vec4 (radiance, coverage) form.
export {
  ReflectionProbe, ReflectionProbes, probeOrigin, probeWorldScale, probeWorldRotation, type BakeOptions, type SeamFix,
} from './probes/ReflectionProbes';
export {
  ReflectionProbesNode, reflectionProbes, reflectionProbesLocal, sampleReflectionProbes, sampleReflectionProbesLocal,
  ReflectionProbesProxyNode, sampleReflectionProbesProxyShare, parallaxCorrect, cubeFaceUV, reflectionProbeVolumes, packReflectionProbesTable,
  type ProbeLookupInputs, type ProbeLookupOptions, type PackReflectionProbesTableOptions,
} from './probes/ReflectionProbesNode';
export { ReflectionProbesHelper } from './probes/ReflectionProbesHelper';

// Cube arrays on stock three r187: CubeArrayTexture vendored from three.js #35053 (Ben Houston) and a
// runtime shim that ports #35053's renderer changes, self-tested at install (W20).
export { CubeArrayTexture } from './compat/CubeArrayTexture';
export {
  installCubeArraySupport, uninstallCubeArraySupport, cubeArraySupported, cubeArraySupportStatus, cubeArrayTextureClass, nativeCubeArrayTexture,
  CUBE_ARRAY_SHIM_REVISIONS, type CubeArraySupportMode, type CubeArraySupportStatus, type InstallCubeArrayOptions,
} from './compat/cubeArray';

// Shared sampling: GGX lobe sample, per-pixel seed, firefly clamp, reference accumulation.
export { AccumulateNode, clampSample, ggxLobeSample, pixelSeed } from './sampling';

// Frame contract G-buffer: one MRT render of a three scene into the core's FrameInputs.
// Device limits for six-level mip/Hi-Z dispatches: new WebGPURenderer({ requiredLimits: reflectionsRequiredLimits(adapter) }).
export { reflectionsRequiredLimits } from '@pmndrs/reflections-core';
export { FrameGBuffer, getDevice, getGPUTexture, type FrameGBufferOptions, type FrameTargetName } from './frame/FrameGBuffer';
export { sceneColorNoSpecular, gbufferRoughness, gbufferMetalness } from './frame/nodes';
// Geometric specular AA in variance form (W105): replaces three's geometry roughness on standard / physical materials, G-buffer included.
export {
  applySpecularAA, specularAAModeOf, varianceSpecularAA, specularAAUniforms, SPECULAR_AA_VARIANCE, SPECULAR_AA_THRESHOLD,
  type SpecularAAMode, type SpecularAAOptions,
} from './frame/specularAA';

// Screen-space reflections: G-buffer + core tracer on the renderer's device, outputs as three
// textures; first-cut hybrid composite (SSR -> probes by coverage -> environment) in TSL.
export { ScreenSpaceReflectionsPass, DEFAULT_BACK_FACE_DEPTH, type ScreenSpaceReflectionsPassOptions, type ScreenSpaceReflectionsPassSettings } from './sssr/ScreenSpaceReflectionsPass';
export { screenSpaceComposite, type ScreenSpaceComposite, type ScreenSpaceCompositeOptions } from './sssr/composite';

// Ray-traced fallback: core's @pmndrs/raytracer provider (optional peer, imported on demand) built from a three scene.
export { defaultHitMaterial, hitMaterialSource, textureMeanColor, type HitMaterial, type HitMaterialSource } from './trace/hitMaterial';
export type { ScreenSpaceTraceOptions, RaytracerHitShadingMode } from './sssr/ScreenSpaceReflectionsPass';
export { bvhTraceSceneFromObjects, type TraceSceneFromObjectsOptions, type ThreeBvhTraceScene } from './trace/traceSceneFromObjects';
export { deformedVertices, isDeforming, type DeformBuffers } from './trace/deform'; // W120 (T20, D5921)
export {
  createRaytracerTraceProviderFromObjects, sunFromObjects, type RaytracerFromObjectsOptions, type ThreeRaytracerTraceProvider,
} from './trace/RaytracerTraceProvider';

// Hybrid resolve (phase 5): SSR -> RT -> probes -> environment, denoised through the denoise seam
// (any denoiser-core-shaped TemporalDenoiser<SpecularInputs>, e.g. denoiser/ffx's FfxReflectionDenoiser).
export { HybridReflections, HYBRID_SOURCE, DEFAULT_CLEARCOAT_REFLECTION, type HybridReflectionsOptions } from './sssr/HybridReflections';

// One-object setup: the G-buffer, SSR, probes, optional RT fallback and denoiser, hybrid composite, in a RenderPipeline.
export {
  Reflections, createReflectionsRenderer,
  type ReflectionsOptions, type ReflectionsDenoiserInfo, type ReflectionsAntialias, type ReflectionsRebakeOptions, type ReflectionsHitColor,
} from './Reflections';
export { ReflectionsUpscaler, REFLECTIONS_UPSCALER_DEFAULTS, type ReflectionsUpscalerOptions } from './aa/ReflectionsUpscaler';
// Named presets (W77): core's bundles ('default', 'performance') applied to a running pass + resolve.
export { applyReflectionsPreset } from './sssr/presets';
export { REFLECTION_PRESETS, REFLECTION_PRESET_NAMES, REFLECTION_PRESET_KEYS, isReflectionsPresetName, reflectionsPreset, denoiserHitSourceOptions, denoiserHitSourceModeOf, type ReflectionsPreset, type ReflectionsPresetName, type DenoiserHitSourceMode } from '@pmndrs/reflections-core';
