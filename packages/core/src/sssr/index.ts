// Screen-space reflections (a WGSL port of the FidelityFX SDK's stochastic screen-space reflection
// tracer; attribution in NOTICE and shaders.ts). Public names carry no product marks.
export {
  createScreenSpaceReflections, screenSpaceInputsFromFrame, screenSpaceHitShadingWgsl, mirrorBiasSplit, lobeFilterShare, DEFAULT_HIT_LOBE_FILTER_SHARE, DEFAULT_VNDF_EDGE_CLAMP, VNDF_U1_MAX, resolveScreenSpaceSettings, DEFAULT_HIT_COLOR_FILTER, DEFAULT_MIRROR_BIAS_COMPENSATE, DEFAULT_COMPENSATED_MIRROR_BIAS, DEFAULT_HIT_COLOR_CONE_GRAZING, RT_THICKNESS_DEPTH_FACTOR, HIT_COLOR_PYRAMID_LEVELS, DEFAULT_HIT_COLOR_PYRAMID_ODD_SIZES, MAX_COMPENSATED_BIAS, DEFAULT_ROUGHNESS_THRESHOLD, DEFAULT_TRACED_HALF_RATE_MIN_ROUGHNESS, THICKNESS_HYBRID, THICKNESS_CONSTANT, constantRadianceFallback, environmentRadianceFallback,
  DEFAULT_HIT_SOURCE_REPROJECTION, HIT_SOURCE_HISTORY_FORMAT, type HitSourceReprojection, // W115 (T13, D5820)
  type ScreenSpaceReflections, type ScreenSpaceReflectionsOptions, type ScreenSpaceReflectionsSettings,
  type ScreenSpaceReflectionsInputs, type ScreenSpaceReflectionsOutputs, type ScreenSpaceReflectionsOutputTargets, type ScreenSpaceCamera, // W128 (T46): caller-allocated outputs
  type ScreenSpaceVariant, type RadianceFallback, type ScreenSpaceHitShading,
} from './sssr';
export {
  createDepthPyramidBuilder, createDepthPyramidTexture, depthPyramidMipCount,
  type DepthPyramidBuilder, type DepthPyramidOptions,
} from './depthPyramid';
// Per-pass GPU timestamps (W75: the half-res passes in the adapters time themselves with it).
export { PassTimer } from './timer';
