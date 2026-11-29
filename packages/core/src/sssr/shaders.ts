// WGSL port of the stochastic screen-space reflection tracer from the AMD FidelityFX SDK v1.1.4:
//   sdk/include/FidelityFX/gpu/sssr/ffx_sssr_common.h
//   sdk/include/FidelityFX/gpu/sssr/ffx_sssr_depth_downsample.h      (+ gpu/spd/ffx_spd.h, LDS path)
//   sdk/include/FidelityFX/gpu/sssr/ffx_sssr_classify_tiles.h
//   sdk/include/FidelityFX/gpu/sssr/ffx_sssr_prepare_blue_noise_texture.h
//   sdk/include/FidelityFX/gpu/sssr/ffx_sssr_prepare_indirect_args.h
//   sdk/include/FidelityFX/gpu/sssr/ffx_sssr_intersect.h
//   sdk/include/FidelityFX/gpu/sssr/ffx_sssr_callbacks_hlsl.h         (resource access)
//   sdk/src/backends/dx12/shaders/sssr/ffx_sssr_*_pass.hlsl           (entry points, group sizes)
// The miss list follows samples/hybridreflections/shaders/Intersect.hlsl and
// prepare_indirect_args_hw.hlsl of the same SDK.
//
// This file is part of the FidelityFX SDK.
//
// Copyright (C) 2024 Advanced Micro Devices, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files(the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and /or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions :
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
//
// Port notes. Every knowing difference is in docs/DIVERGES.md (D300-D399); in short:
// - fp32 paths only (no FFX_HALF).
// - Two variants of classify and intersect: 'subgroups' (WGSL `subgroups`: ballot, exclusive add,
//   broadcast-first, elect) and 'workgroup' (workgroup-memory prefix sums and counters). Quad copy
//   flags go through workgroup memory in both, because WGSL does not tie subgroup lanes to
//   local_invocation_index in compute, so a lane ^ 1 read is not a pixel ^ 1 read.
// - The depth pyramid is built in two dispatches of an SPD-style 64x64-tile kernel (mips 0-3, then
//   4-6), since core WebGPU allows only 4 storage textures per stage. SSSR's SPD runs without
//   FFX_WAVE, so this is SPD's LDS path; min/max is exact, so the result is the same texel for texel.
// - Out-of-bounds texture loads return 0 explicitly (FFX relies on D3D's robust loads returning 0;
//   WebGPU implementations clamp instead).
// - Extracted roughness and hit distance are r32float (r8unorm / r16float are not core storage
//   formats). Radiance keeps FFX's layout: rgb + world ray length in w.
// - The hit-to-surface distance is measured at the mip the march ended on, not at mip 1 (D1000).
// - The environment-map lookup is the radiance-fallback seam `sampleRadianceFallback(P, dir,
//   perceptualRoughness)`, a WGSL snippet with its own @group(1) bindings.
// - A miss blends to the fallback at the pixel's own roughness along its mirror direction (the
//   rough-pixel lookup, per pixel, quad copies included); FFX's roughness-0 lookup along the sampled
//   direction is `fallbackRoughness: 'mirror'` (D1806).

import { SCREEN_VISIBILITY_WGSL } from '../trace/hitShading';
import { PROBE_LOOKUP_ORIGIN_WGSL } from '../probes/lookupOrigin';

/** Byte size of the uniform block (struct Params below): 160 words, 141-159 shared out by stream (W72: 145-149). */
export const PARAMS_SIZE = 672;

export const PARAMS_WGSL = /* wgsl */ `
struct Params {
  invViewProjection: mat4x4f,
  projection: mat4x4f,
  invProjection: mat4x4f,
  viewMatrix: mat4x4f,
  invView: mat4x4f,
  prevViewProjection: mat4x4f,
  renderSize: vec2u,
  inverseRenderSize: vec2f,
  normalsUnpackMul: f32,
  normalsUnpackAdd: f32,
  roughnessChannel: u32,
  isRoughnessPerceptual: u32,
  iblFactor: f32,
  temporalStabilityFactor: f32,
  depthBufferThickness: f32,
  roughnessThreshold: f32,
  varianceThreshold: f32,
  frameIndex: u32,
  maxTraversalIntersections: u32,
  minTraversalOccupancy: u32,
  mostDetailedMip: u32,
  samplesPerQuad: u32,
  temporalVarianceGuidedTracingEnabled: u32,
  maxMip: u32,
  fallbackColor: vec4f,
  missListCapacity: u32,
  missConfidenceThreshold: f32,
  missRoughnessThreshold: f32,
  thicknessRoughnessFactor: f32,
  thicknessLengthFactor: f32,
  hitColorFromHistory: u32,
  fallbackRoughnessSurface: u32,
  mirrorBias: f32,
  motionVectorScale: vec2f,
  roughnessUnpackMul: f32,
  roughnessUnpackAdd: f32,
  hitShadingMode: u32,
  metalnessChannel: u32,
  hasHitMaterial: u32,
  hasClearcoat: u32,
  hitLobeFilter: f32,
  hitLobeFilterMixed: f32,
  hitShadeOcclusion: u32,
  hasHitSource: u32,
  quadCopySameSurface: u32,
  // W71 (X1, words 141-144; D5000-D5003)
  quadBaseRotation: u32,
  thicknessDepthFactor: f32,
  hitColorConeGrazing: f32, // 143: W76 (was W71's hitLobeFilterGrazing, D5002)
  x1Flags: u32, // bit 1 thicknessDepthMode 'relative'; bit 0 was historyEdgeConfidence (removed by W76, D5003), always 0
  // W72 (X2 #5 / #6, words 145-149; D5020-D5022)
  hitColorFilterCone: u32,
  hitColorConeScale: f32,
  mirrorBiasCompensate: u32,
  sampleAlphaScale: f32,
  filterAlphaScale: f32,
  // W73 (X3, words 150-153; D5040): ratio-estimator ray reuse. Flags bit 0 = 'ratio', bit 1 = misses are
  // traced after this dispatch, bit 2 = mix hits and misses, bit 3 = tap pattern fixed per pixel; taps;
  // radius in px (before the roughness scale); the record stamp of this dispatch.
  rayReuseFlags: u32,
  rayReuseTaps: u32,
  rayReuseRadius: f32,
  rayReuseStamp: u32,
  tracedHalfRate: u32,            // 154 (W74, X4): glossy misses of every other quad go to the fill list
  tracedHalfRateMinAlpha: f32,    // 155: ... from this alpha up (mirrors and near-mirrors stay full rate)
  missFillCapacity: u32,          // 156: fill entries at most (they follow the miss list's missListCapacity entries)
  backFace: u32,                  // 157 (W121, T11, D5940): 1 = the back-face depth layer (binding 24) is bound and used; was W75's minRoughnessAlpha (removed by W76, D5084)
  maxCandidates: u32,             // 158 (W80, D5180): hits tried per ray (1 = FFX)
  hitSourceReproject: u32,        // 159 (W115, D5820): bit 0 reproject the hit source through motion, bit 1 its g = camera distance
  hitRecursion: f32,              // 160 (W124, T15, D6000): the weight of last frame's specular at re-shaded hits (0 = off)
  hasHitRecursion: u32,           // 161: the history and the hit-distance history are bound
  lobeFilterAlphaScale: f32,     // 162 (W126, T6, D6040): the lobe filter's share of the pixel's alpha (hitLobeFilterShare)
  vndfU1Max: f32,                // 163 (W126, T6, D6041): the VNDF sample's U1 at most this (vndfEdgeClamp: 254.5 / 255; off: 1)
  prevCameraPosition: vec4f,      // 164-167: last frame's camera position (world; the recursion's virtual points)
};
@group(0) @binding(0) var<uniform> P: Params;
`;

/** Shared helpers (ffx_sssr_common.h). `inverted` = FFX_SSSR_OPTION_INVERTED_DEPTH. */
const commonWgsl = (inverted: boolean) => /* wgsl */ `
${PROBE_LOOKUP_ORIGIN_WGSL}
fn viewDistanceOf(P_world: vec3f) -> f32 { return length((P.viewMatrix * vec4f(P_world, 1.0)).xyz); }
const INVERTED_DEPTH: bool = ${inverted};
const FAR_PLANE: f32 = ${inverted ? '0.0' : '1.0'};

fn projectPosition(origin: vec3f, m: mat4x4f) -> vec3f {
  let projected = m * vec4f(origin, 1.0);
  var p = projected.xyz / projected.w;
  p = vec3f(0.5 * p.xy + 0.5, p.z);
  p.y = 1.0 - p.y;
  return p;
}
fn invProjectPosition(coord_in: vec3f, m: mat4x4f) -> vec3f {
  var coord = coord_in;
  coord.y = 1.0 - coord.y;
  coord = vec3f(2.0 * coord.xy - 1.0, coord.z);
  let projected = m * vec4f(coord, 1.0);
  return projected.xyz / projected.w;
}
fn projectDirection(origin: vec3f, direction: vec3f, screen_space_origin: vec3f, m: mat4x4f) -> vec3f {
  return projectPosition(origin + direction, m) - screen_space_origin;
}
fn isGlossyReflection(roughness: f32) -> bool { return roughness < P.roughnessThreshold; }
fn isMirrorReflection(roughness: f32) -> bool { return roughness < 0.0001; }
// Hybrid sample (Common.hlsl FFX_DNSR_Reflections_IsBackground): far plane within 1e-6.
fn isBackground(depth: f32) -> bool { return ${inverted ? 'depth < 1.e-6' : 'depth >= (1.0 - 1.e-6)'}; }
fn screenSpaceToViewSpace(c: vec3f) -> vec3f { return invProjectPosition(c, P.invProjection); }
fn screenSpaceToWorldSpace(c: vec3f) -> vec3f { return invProjectPosition(c, P.invViewProjection); }

fn unpackRayCoords(packed: u32) -> vec2u { return vec2u(packed & 32767u, (packed >> 15u) & 16383u); }
fn packRayCoords(c: vec2u, h: bool, v: bool, d: bool) -> u32 {
  return (select(0u, 1u, d) << 31u) | (select(0u, 1u, v) << 30u) | (select(0u, 1u, h) << 29u)
       | ((c.y & 16383u) << 15u) | (c.x & 32767u);
}
`;

/** The radiance-fallback seam's default: a constant colour from the uniform block. */
export const CONSTANT_FALLBACK_WGSL = /* wgsl */ `
fn sampleRadianceFallback(P_world: vec3f, dir: vec3f, roughness: f32) -> vec3f {
  return P.fallbackColor.rgb * P.iblFactor;
}
`;

/** One cube environment in @group(1), sampled like FFX_SSSR_SampleEnvironmentMap. */
export const ENVIRONMENT_FALLBACK_WGSL = /* wgsl */ `
@group(1) @binding(0) var fallbackEnvironment: texture_cube<f32>;
@group(1) @binding(1) var fallbackSampler: sampler;
fn sampleRadianceFallback(P_world: vec3f, dir: vec3f, roughness: f32) -> vec3f {
  let width = f32(textureDimensions(fallbackEnvironment).x);
  let maxMip = floor(log2(max(width, 1.0)));
  let mip = clamp(roughness * maxMip, 0.0, maxMip);
  return textureSampleLevel(fallbackEnvironment, fallbackSampler, dir, mip).xyz * P.iblFactor;
}
`;

// Hierarchical depth: see depthPyramid.ts.

// ---------------------------------------------------------------------------------------------
// Tile classification (ffx_sssr_classify_tiles.h + ffx_sssr_classify_tiles_pass.hlsl).

export type Variant = 'subgroups' | 'workgroup';

export function classifyWgsl(variant: Variant, inverted: boolean, fallbackWgsl: string): string {
  const sg = variant === 'subgroups';
  return /* wgsl */ `
${sg ? 'enable subgroups;' : ''}
${PARAMS_WGSL}
${commonWgsl(inverted)}
@group(0) @binding(1) var t_depth_hierarchy: texture_2d<f32>;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var t_material: texture_2d<f32>;
@group(0) @binding(4) var t_variance: texture_2d<f32>;
@group(0) @binding(5) var<storage, read_write> rayList: array<u32>;
@group(0) @binding(6) var<storage, read_write> tileList: array<u32>;
@group(0) @binding(7) var<storage, read_write> rayCounter: array<atomic<u32>, 4>;
@group(0) @binding(8) var<storage, read_write> tileFlags: array<u32>;
@group(0) @binding(9) var o_radiance: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var o_hit: texture_storage_2d<r32float, write>;
@group(0) @binding(11) var o_roughness: texture_storage_2d<r32float, write>;
@group(0) @binding(12) var o_confidence: texture_storage_2d<r32float, write>;
${fallbackWgsl}

var<workgroup> g_TileCount: atomic<u32>;
var<workgroup> g_DenoiseCount: atomic<u32>;
var<workgroup> g_RequireCopy: array<u32, 64>;
${sg ? '' : 'var<workgroup> g_Scan: array<u32, 64>;\nvar<workgroup> g_Base: u32;'}

fn bitfieldExtract(src: u32, off: u32, bits: u32) -> u32 { return (src >> off) & ((1u << bits) - 1u); }
fn bitfieldInsertMask(src: u32, ins: u32, bits: u32) -> u32 { let m = (1u << bits) - 1u; return (ins & m) | (src & ~m); }
// ffxRemapForWaveReduction: lane 4k..4k+3 hold one 2x2 quad, so lane ^ 1 / ^ 2 / ^ 3 is the x / y / diagonal neighbour.
fn remapForWaveReduction(a: u32) -> vec2u {
  return vec2u(bitfieldInsertMask(bitfieldExtract(a, 2u, 3u), a, 1u),
               bitfieldInsertMask(bitfieldExtract(a, 3u, 3u), bitfieldExtract(a, 1u, 2u), 2u));
}
// W71 (X1 #1, D5000), quadBaseRotation: which corner of a 2x2 quad traces. 0 'fixed' (FFX): the
// top-left (spq 1; spq 2 the even-parity diagonal). 1 'frame': the corner cycles with the frame index,
// diagonal first. 2 'pattern': a 4x4 Latin square over quads (Diligent's half-res pick is a fixed
// position pattern, SSSR 2015 re-picks per frame), offset by the frame index. A corner past an odd
// render size's last column or row falls back to the top-left, which is always on screen.
fn quadCorner(k: u32) -> vec2u {
  switch (k & 3u) {
    case 0u: { return vec2u(0u, 0u); }
    case 1u: { return vec2u(1u, 1u); }
    case 2u: { return vec2u(1u, 0u); }
    default: { return vec2u(0u, 1u); }
  }
}
fn quadBaseCorner(id: vec2u) -> vec2u {
  if (P.quadBaseRotation == 0u) { return vec2u(0u); }
  var k = P.frameIndex;
  if (P.quadBaseRotation == 2u) {
    let q = (id >> vec2u(1u)) & vec2u(3u);
    k += q.x + 2u * q.y + (q.y >> 1u); // rows 0123 / 2301 / 1230 / 3012: each corner once per row and column
  }
  let o = quadCorner(k);
  if (any((id & vec2u(~1u)) + o >= P.renderSize)) { return vec2u(0u); }
  return o;
}
fn isBaseRay(id_in: vec2u, samples_per_quad: u32) -> bool {
  let id = id_in ^ quadBaseCorner(id_in);
  switch (samples_per_quad) {
    case 1u: { return ((id.x & 1u) | (id.y & 1u)) == 0u; }
    case 2u: { return (id.x & 1u) == (id.y & 1u); }
    default: { return true; }
  }
}
fn loadRoughness(p: vec2i) -> f32 {
  var r = textureLoad(t_material, p, 0)[min(P.roughnessChannel, 3u)] * P.roughnessUnpackMul + P.roughnessUnpackAdd;
  if (P.isRoughnessPerceptual != 0u) { r *= r; }
  return r;
}
fn loadWorldSpaceNormal(p: vec2i) -> vec3f {
  return normalize(P.normalsUnpackMul * textureLoad(t_normal, p, 0).xyz + P.normalsUnpackAdd);
}
// The pixel whose ray a non-base quad pixel copies (FFX's copy: x neighbour for spq 2, the quad's
// even-even pixel for spq 1; with quadBaseRotation the quad's chosen corner).
fn quadBase(id: vec2u, samples_per_quad: u32) -> vec2i {
  if (samples_per_quad == 2u) { return vec2i(id ^ vec2u(1u, 0u)); }
  return vec2i((id & vec2u(~1u)) | quadBaseCorner(id));
}
// Same surface for the quad copy (D3740): view depth within 5 % and normals within ~25 degrees.
fn sameSurfaceAsBase(p: vec2i, b_in: vec2i) -> bool {
  let b = min(b_in, vec2i(P.renderSize) - 1);
  let zp = textureLoad(t_depth_hierarchy, p, 0).x;
  let zb = textureLoad(t_depth_hierarchy, b, 0).x;
  let vp = screenSpaceToViewSpace(vec3f((vec2f(p) + 0.5) * P.inverseRenderSize, zp)).z;
  let vb = screenSpaceToViewSpace(vec3f((vec2f(b) + 0.5) * P.inverseRenderSize, zb)).z;
  let near = abs(vp - vb) <= 0.05 * max(abs(vp), abs(vb));
  return near && dot(loadWorldSpaceNormal(p), loadWorldSpaceNormal(b)) > 0.9;
}
fn isReflectiveSurface(p: vec2i) -> bool {
  let z = textureLoad(t_depth_hierarchy, p, 0).x;
  return ${inverted ? 'z > FAR_PLANE' : 'z < FAR_PLANE'};
}

@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lid: u32, @builtin(workgroup_id) wg: vec3u,
        @builtin(num_workgroups) nwg: vec3u) {
  let group_thread_id = remapForWaveReduction(lid);
  let dispatch_thread_id = wg.xy * 8u + group_thread_id;
  let on_screen = all(dispatch_thread_id < P.renderSize);
  let px = vec2i(min(dispatch_thread_id, P.renderSize - 1u));
  let roughness = loadRoughness(px);

  var needs_ray = on_screen;
  let is_reflective_surface = on_screen && isReflectiveSurface(px);
  let is_glossy_reflection = isGlossyReflection(roughness);
  needs_ray = needs_ray && is_glossy_reflection && is_reflective_surface;
  let needs_denoiser = needs_ray && !isMirrorReflection(roughness);
  let is_base_ray = isBaseRay(dispatch_thread_id, P.samplesPerQuad);
  // W58 (D3740), quadCopy 'sameSurface': a quad pixel on another surface than the ray that would be
  // copied to it (a silhouette inside the quad) traces its own ray. FFX copies regardless and leaves
  // the edge to its denoiser; without it (or across a hit-source split) the copy shows as 2x2 steps.
  var own_ray = false;
  if (P.quadCopySameSurface != 0u && needs_denoiser && !is_base_ray) {
    own_ray = !sameSurfaceAsBase(px, quadBase(dispatch_thread_id, P.samplesPerQuad));
  }
  needs_ray = needs_ray && (!needs_denoiser || is_base_ray || own_ray);
  if (P.temporalVarianceGuidedTracingEnabled != 0u && needs_denoiser && !needs_ray) {
    let has_temporal_variance = textureLoad(t_variance, px, 0).x > P.varianceThreshold;
    needs_ray = needs_ray || has_temporal_variance;
  }

  if (is_glossy_reflection && is_reflective_surface) { atomicAdd(&g_TileCount, 1u); }
  if (needs_denoiser) { atomicAdd(&g_DenoiseCount, 1u); }

  let require_copy = !needs_ray && needs_denoiser;
  g_RequireCopy[lid] = select(0u, 1u, require_copy);
  workgroupBarrier();
  let copy_horizontal = g_RequireCopy[lid ^ 1u] != 0u && (P.samplesPerQuad != 4u) && is_base_ray;
  let copy_vertical   = g_RequireCopy[lid ^ 2u] != 0u && (P.samplesPerQuad == 1u) && is_base_ray;
  let copy_diagonal   = g_RequireCopy[lid ^ 3u] != 0u && (P.samplesPerQuad == 1u) && is_base_ray;

  // Compact the rays and append them to the ray list, one atomic per ${sg ? 'subgroup' : 'workgroup'}.
  let ray_bit = select(0u, 1u, needs_ray);
${sg ? `
  let ballot = subgroupBallot(needs_ray);
  let wave_ray_count = countOneBits(ballot.x) + countOneBits(ballot.y) + countOneBits(ballot.z) + countOneBits(ballot.w);
  let local_ray_index = subgroupExclusiveAdd(ray_bit);
  var base_ray_index = 0u;
  if (subgroupElect()) { base_ray_index = atomicAdd(&rayCounter[0], wave_ray_count); }
  base_ray_index = subgroupBroadcastFirst(base_ray_index);` : `
  g_Scan[lid] = ray_bit;
  workgroupBarrier();
  for (var off = 1u; off < 64u; off <<= 1u) {
    var v = 0u;
    if (lid >= off) { v = g_Scan[lid - off]; }
    workgroupBarrier();
    g_Scan[lid] += v;
    workgroupBarrier();
  }
  let local_ray_index = g_Scan[lid] - ray_bit;
  if (lid == 63u) { g_Base = atomicAdd(&rayCounter[0], g_Scan[63]); }
  let base_ray_index = workgroupUniformLoad(&g_Base);`}
  if (needs_ray) {
    rayList[base_ray_index + local_ray_index] = packRayCoords(dispatch_thread_id, copy_horizontal, copy_vertical, copy_diagonal);
  }

  var intersection_output = vec4f(0.0);
  if (is_reflective_surface && !is_glossy_reflection) {
    // Fall back to the environment (here: the radiance-fallback seam) without preparing a ray.
    let uv = (vec2f(dispatch_thread_id) + 0.5) * P.inverseRenderSize;
    let world_space_normal = loadWorldSpaceNormal(px);
    let z = textureLoad(t_depth_hierarchy, px, 0).x;
    let screen_uv_space_ray_origin = vec3f(uv, z);
    let view_space_ray = screenSpaceToViewSpace(screen_uv_space_ray_origin);
    let view_space_ray_direction = normalize(view_space_ray);
    let view_space_surface_normal = (P.viewMatrix * vec4f(world_space_normal, 0.0)).xyz;
    let view_space_reflected_direction = reflect(view_space_ray_direction, view_space_surface_normal);
    let world_space_reflected_direction = (P.invView * vec4f(view_space_reflected_direction, 0.0)).xyz;
    let world_space_origin = (P.invView * vec4f(view_space_ray, 1.0)).xyz;
    intersection_output = vec4f(sampleRadianceFallback(probeLookupOrigin(world_space_origin, world_space_normal, length(view_space_ray)), world_space_reflected_direction, sqrt(roughness)), 0.0);
  }
  if (on_screen) {
    textureStore(o_radiance, dispatch_thread_id, intersection_output);
    textureStore(o_hit, dispatch_thread_id, vec4f(0.0));
    textureStore(o_confidence, dispatch_thread_id, vec4f(0.0)); // port addition: intersect overwrites traced pixels
    // Extract only the roughness channel so later passes load one value.
    textureStore(o_roughness, dispatch_thread_id, vec4f(roughness));
  }

  workgroupBarrier();
  if (lid == 0u) {
    let tile_count = atomicLoad(&g_TileCount);
    let denoise_count = atomicLoad(&g_DenoiseCount);
    if (tile_count > 0u) {
      let tile_offset = atomicAdd(&rayCounter[2], 1u);
      tileList[tile_offset] = ((dispatch_thread_id.y & 0xffffu) << 16u) | (dispatch_thread_id.x & 0xffffu);
    }
    // Port addition: bit 0 = listed for the denoiser, bit 1 = has a non-mirror glossy pixel.
    // Listed without bit 1 means every glossy pixel in the tile is a mirror, so a denoiser may skip it.
    tileFlags[wg.y * nwg.x + wg.x] = select(0u, 1u, tile_count > 0u) | select(0u, 2u, denoise_count > 0u);
  }
}
`;
}

// ---------------------------------------------------------------------------------------------
// Blue noise (ffx_sssr_prepare_blue_noise_texture.h). The Sobol x scrambling lookups for sample 0,
// dimensions 0 and 1, are pre-folded into a 128x128x2 byte table (blueNoiseData.ts).

export const BLUE_NOISE_WGSL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(1) var<storage, read> table: array<u32>;
@group(0) @binding(2) var o_blue_noise: texture_storage_2d<rgba8unorm, write>;
const GOLDEN_RATIO: f32 = 1.61803398875;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = (id.y & 127u) * 128u + (id.x & 127u);
  let pair = (table[i >> 1u] >> ((i & 1u) * 16u)) & 0xffffu;
  let shift = f32(P.frameIndex & 0xffu) * GOLDEN_RATIO;
  let u = vec2f((f32(pair & 0xffu) + 0.5) / 256.0 + shift, (f32(pair >> 8u) + 0.5) / 256.0 + shift) % vec2f(1.0);
  textureStore(o_blue_noise, id.xy, vec4f(u, 0.0, 0.0)); // unorm8, like FFX's R8G8_UNORM
}
`;

// ---------------------------------------------------------------------------------------------
// Indirect arguments (ffx_sssr_prepare_indirect_args.h). One thread.
// args[0..2]: intersect (64 rays per group); args[3..5]: denoiser (one group per tile).
// Port change: 2-D groups, x = min(n, 65535), y = ceil(n / x); a consumer indexes its group as
// wg.y * nwg.x + wg.x and bounds-checks against the count. FFX's 1-D form exceeds WebGPU's
// 65535-per-dimension limit at 4K (more than 4.19M rays or 65535 tiles), and an indirect dispatch
// over the limit is silently skipped, not a validation error (DIVERGES D601).
const ARGS_2D_WGSL = /* wgsl */ `
fn groups2d(n: u32) -> vec3u {
  if (n == 0u) { return vec3u(0u, 1u, 1u); }
  let x = min(n, 65535u);
  return vec3u(x, (n + x - 1u) / x, 1u);
}
`;

export const INDIRECT_ARGS_WGSL = /* wgsl */ `${ARGS_2D_WGSL}
@group(0) @binding(0) var<storage, read_write> rayCounter: array<u32, 4>;
@group(0) @binding(1) var<storage, read_write> args: array<u32, 6>;
@compute @workgroup_size(1)
fn main() {
  let ray_count = rayCounter[0];
  let a = groups2d((ray_count + 63u) / 64u);
  args[0] = a.x; args[1] = a.y; args[2] = 1u;
  rayCounter[0] = 0u; rayCounter[1] = ray_count;
  let tile_count = rayCounter[2];
  let t = groups2d(tile_count);
  args[3] = t.x; args[4] = t.y; args[5] = 1u;
  rayCounter[2] = 0u; rayCounter[3] = tile_count;
}
`;

/** Miss-list indirect args (hybrid sample's prepare_indirect_args_hw.hlsl), run after intersect.
 *  missCounter: [0] append counter, [1] this frame's count, [2] overflow append counter, [3] dropped this frame;
 *  W74 (X4) fill list: [4] append counter, [5] this frame's fill entries (at most fillCapacity), [6] unused, [7] fill
 *  entries past fillCapacity this frame (intersect sent those to the miss list instead).
 *  args: ceil(count / 64) groups of 64 in 2-D (see groups2d) for the ray-traced pass; [3..5] the fill: 4 threads per entry. */
export const missArgsWgsl = (capacity: number, fillCapacity = 0) => /* wgsl */ `${ARGS_2D_WGSL}
const P_capacity: u32 = ${capacity}u;
const P_fill_capacity: u32 = ${fillCapacity}u;
@group(0) @binding(0) var<storage, read_write> missCounter: array<u32, 8>;
@group(0) @binding(1) var<storage, read_write> args: array<u32, 6>;
@compute @workgroup_size(1)
fn main() {
  let count = missCounter[0];
  missCounter[0] = 0u;
  missCounter[1] = min(count, P_capacity);
  missCounter[3] = missCounter[2];
  missCounter[2] = 0u;
  let a = groups2d((missCounter[1] + 63u) / 64u);
  args[0] = a.x; args[1] = a.y; args[2] = 1u;
  let fills = missCounter[4];
  missCounter[4] = 0u;
  missCounter[5] = min(fills, P_fill_capacity);
  missCounter[7] = fills - missCounter[5];
  let f = groups2d((missCounter[5] * 4u + 63u) / 64u); // one thread per (entry, quad pixel)
  args[3] = f.x; args[4] = f.y; args[5] = 1u;
}
`;

// W121 (T11, D5940): the back-face depth layer (McGuire and Mara 2014's two-layer idea, one extra layer). The
// adapter renders the scene's back faces into a second depth target, keeping only fragments at or behind the
// front depth (so a culled near wall does not shadow the rest), nearest first: the far side of the object the
// camera sees at each pixel. Where it lies measurably behind the front (a closed object seen from outside), the
// pixel's object spans [front, back]: a ray whose depth range over the leaf cell reaches into it is a hit, and
// a ray behind all of it passed behind the object and marches on. Where the two are one surface (a back face the
// camera sees: double-sided or BackSide materials) or there is none (a floor plane, the background), the
// thickness test stands. Device depth throughout; the margin is relative view distance.
const BACK_FACE_MARGIN = 1e-3;
function backFaceWgsl(inverted: boolean): string {
  return /* wgsl */ `
fn backDepthAt(p: vec2i) -> f32 {
  if (any(p < vec2i(0)) || any(p >= vec2i(textureDimensions(t_back_depth)))) { return FAR_PLANE; }
  return textureLoad(t_back_depth, p, 0).x;
}
fn viewDistanceAtDepth(p: vec2i, z: f32) -> f32 {
  return -screenSpaceToViewSpace(vec3f((vec2f(p) + 0.5) * P.inverseRenderSize, z)).z;
}
// The back depth at p when it bounds a slab behind front_z there, else FAR_PLANE (no slab: the thickness test).
fn backFaceAt(p: vec2i, front_z: f32) -> f32 {
  let back_z = backDepthAt(p);
  if (back_z == FAR_PLANE || ${inverted ? 'back_z >= front_z' : 'back_z <= front_z'}) { return FAR_PLANE; }
  let front_d = viewDistanceAtDepth(p, front_z);
  if (viewDistanceAtDepth(p, back_z) - front_d <= ${BACK_FACE_MARGIN} * abs(front_d)) { return FAR_PLANE; }
  return back_z;
}
fn backFaceSlab(p: vec2i, front_z: f32) -> bool { return backFaceAt(p, front_z) != FAR_PLANE; }
// The ray (stopped behind front_z in leaf cell p, entering at position, leaving at t_exit) stays behind the back
// face there: that back depth, else FAR_PLANE.
fn passBehindDepth(m: ptr<function, March>, p: vec2i, front_z: f32, t_exit: f32) -> f32 {
  let back_z = backFaceAt(p, front_z);
  if (back_z == FAR_PLANE) { return FAR_PLANE; }
  let z_exit = (*m).origin.z + max(t_exit, (*m).current_t) * (*m).direction.z;
  let z_near = ${inverted ? 'max' : 'min'}((*m).position.z, z_exit);
  return select(FAR_PLANE, back_z, ${inverted ? 'z_near < back_z' : 'z_near > back_z'});
}
`;
}

// ---------------------------------------------------------------------------------------------
// W124 (T15, D6000): mirror-in-mirror recursion at re-shaded hits. A re-shaded hit X (normal N, reached
// along d) shades its specular from the probe / environment along R = reflect(d, N): a mirror seen in a
// mirror shows the probe, not the other mirror's reflection (D3544). Last frame's final image holds what
// the camera saw in that mirror. For a planar reflector the content along R from X, at distance t, is
// the point Y = X + R t, and the camera sees it in the same mirror at the projection of its virtual
// image Y' = X + d t (the ray continued through the mirror). So: project Y' through last frame's
// view-projection, read last frame's reflection distance tq there, intersect last frame's camera ray
// through that pixel with the hit's plane (distance s) and take t from the virtual point the pixel
// shows, C + v (s + tq); 4 rounds (t = 0, a miss, is a point at infinity along d). Weighted by: the
// angle between d and that shown point (parallax, wider with the lobe), the current projection of Y'
// lying on the hit's plane with its normal and roughness (this frame's G-buffer), and the camera's DFG
// there (>= 0.1, it is divided by). The radiance is last frame's specular there, (history - scene
// colour) / the camera's DFG; hitRecursion x the weights blends it over the probe lookup in
// hitShadeLobe. Each frame adds one bounce, weighed by the mirror's own reflectance (< 1) and the
// weight, so the recursion converges and cannot run away.
const HIT_RECURSION_WGSL = /* wgsl */ `
fn recursionUv(m: mat4x4f, Y: vec4f) -> vec2f {
  let clip = m * Y;
  if (clip.w <= 1e-6) { return vec2f(-1.0); }
  return vec2f(0.5 + 0.5 * clip.x / clip.w, 0.5 - 0.5 * clip.y / clip.w);
}
fn recursionPoint(X: vec3f, d: vec3f, t: f32) -> vec4f { return select(vec4f(d, 0.0), vec4f(X + d * t, 1.0), t > 0.0); }
fn recursionOnScreen(uv: vec2f) -> bool { return all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0)); }
fn hitRecursionSample(p: vec2i, X: vec3f, N: vec3f, d: vec3f, s: HitSpecular) -> vec4f {
  if (P.hasHitRecursion == 0u || P.hitRecursion <= 0.0) { return vec4f(0.0); }
  let size = vec2f(P.renderSize);
  let C = P.prevCameraPosition.xyz;
  var t = textureLoad(t_hit_distance_history, p, 0).x;
  var t_used = t;
  var uv = vec2f(-1.0);
  var Zdir = d;
  for (var k = 0u; k < 4u; k++) {
    t_used = t;
    uv = recursionUv(P.prevViewProjection, recursionPoint(X, d, t_used));
    if (!recursionOnScreen(uv)) { return vec4f(0.0); }
    let tq = textureLoad(t_hit_distance_history, vec2i(uv * size), 0).x;
    // last frame's camera ray through uv meets the hit's plane at distance sp and its reflection's
    // content lies tq further: the virtual point the pixel shows, Z' = C + v (sp + tq)
    let v = select(d, normalize(X + d * t_used - C), t_used > 0.0);
    let sp = dot(X - C, N) / min(dot(v, N), -1e-4);
    if (sp <= 0.0) { return vec4f(0.0); }
    if (tq > 0.0) {
      let Zv = C + v * (sp + tq) - X;
      Zdir = normalize(Zv);
      t = max(dot(Zv, d), 1e-3);
    } else {
      Zdir = v;
      t = 0.0;
    }
  }
  let uc = recursionUv(P.projection * P.viewMatrix, recursionPoint(X, d, t_used));
  if (!recursionOnScreen(uc)) { return vec4f(0.0); }
  let q = vec2i(uc * size);
  let zq = loadDepth(q, 0);
  if (isBackground(zq)) { return vec4f(0.0); }
  let cam = P.invView[3].xyz;
  let Xq = screenSpaceToWorldSpace(vec3f((vec2f(q) + 0.5) * P.inverseRenderSize, zq));
  let dq = max(length(Xq - cam), 1e-4);
  let Nq = loadWorldSpaceNormal(q);
  let sq = hitMaterialSpecular(q);
  // what the pixel shows is off our virtual ray d by this angle (sine), seen from X; the lobe's width
  // (alpha) widens the tolerance
  let a = s.roughness * s.roughness;
  let wc = 1.0 - smoothstep(0.01 + a, 0.04 + 2.0 * a, length(cross(d, Zdir)));
  let wp = 1.0 - smoothstep(0.003, 0.012, abs(dot(Xq - X, N)) / dq);
  let wn = smoothstep(0.97, 0.995, dot(Nq, N));
  let wr = 1.0 - smoothstep(0.03, 0.1, abs(sq.roughness - s.roughness));
  let e = hitLayered(sq, vec3f(0.0), vec3f(1.0), vec3f(1.0), clamp(dot(Nq, (cam - Xq) / dq), 1e-4, 1.0));
  let we = smoothstep(0.05, 0.1, max(e.x, max(e.y, e.z)));
  let w = min(P.hitRecursion, 1.0) * wc * wp * wn * wr * we;
  if (w <= 0.0) { return vec4f(0.0); }
  let hist = textureLoad(t_history, vec2i(uv * vec2f(textureDimensions(t_history))), 0).rgb;
  let spec = max(hist - loadInputColor(q), vec3f(0.0));
  return vec4f(min(spec / max(e, vec3f(1e-3)), vec3f(1e3)), w);
}
`;

// ---------------------------------------------------------------------------------------------
// Intersection (ffx_sssr_intersect.h + ffx_sssr_intersect_pass.hlsl).

/**
 * `hitShadingWgsl`: the hit-shading module (and stubs) that defines `hitShadeLobe` for the
 * re-shade (W44, D3540); see `screenSpaceHitShadingWgsl` in ./sssr.ts. `hitSource`: bind last
 * frame's per-pixel hit source at binding 18 (W52, D3641).
 */
export function intersectWgsl(variant: Variant, inverted: boolean, fallbackWgsl: string, missList: boolean, hitShadingWgsl: string, hitSource = false, rayReuse = false, hitColorPyramid = false, sampleDirection = false, hitRecursion = false, backFace = false): string {
  const sg = variant === 'subgroups';
  // W124 (T15, D6000): the variant that binds last frame's hit distance (binding 23) for the mirror-in-mirror
  // recursion. With hitRecursion false the generated WGSL is today's, character for character.
  const recursionDecl = hitRecursion ? `\n@group(0) @binding(23) var t_hit_distance_history: texture_2d<f32>;` : '';
  const recursionSet = hitRecursion ? '\n  hitRadianceHistory = hitRecursionSample(p, world_hit, N, ray_direction, s);' : '';
  // W121 (T11, D5940): the variant that also reads the scene's back-face depth (binding 24). With backFace false
  // the generated WGSL is today's, character for character; with it and P.backFace 0 the results are.
  const bf = backFace;
  // W78 (X3 phase B, D5140): the variant that also writes each pixel's sample direction and pdf for the
  // denoiser (binding 22). With sampleDirection false the generated WGSL is today's, character for character.
  const sampleDecl = sampleDirection ? `\n@group(0) @binding(22) var o_sample: texture_storage_2d<rgba32float, write>;\n${SAMPLE_DIRECTION_WGSL}` : '';
  const sampleStore = sampleDirection ? '\n  textureStore(o_sample, c, g_sample);' : '';
  // W78 review fix: a miss tracedMissRate 'half' sends to the fill list gets its traced neighbours' radiance and
  // distance, not its own ray's, so it carries no sample (pdf 0). The same predicate as main's fill decision; an
  // entry past the fill list's capacity, traced after all, also stays at 0 (the denoiser then skips it).
  const sampleFill = missList ? `
  if (P.tracedHalfRate != 0u && confidence < P.missConfidenceThreshold && traceableMiss(hit.z) && (*r).roughness <= P.missRoughnessThreshold && halfRateFill(r)) { g_sample = vec4f(0.0); }` : '';
  const sampleSet = sampleDirection ? `\n  g_sample = sampleDirectionPdf(r, world_space_reflected_direction);${sampleFill}` : '';
  const pyr = hitColorPyramid; // W72 (D5020): bindings 20-21
  // W73 (rayReuse 'ratio', D5040): the variant that also stores each ray's record for the resolve. With
  // rayReuse false the generated WGSL is today's, character for character.
  const reuseDecl = rayReuse ? `\n@group(0) @binding(19) var<storage, read_write> rayRecords: array<vec4u>;\n${RAY_RECORD_STORE_WGSL}` : '';
  const reuseMirror = rayReuse ? '\n    reuse_value = mix(environment_lookup, hit_radiance, confidence);' : '';
  const reuseInit = rayReuse ? '\n  var reuse_value = hit_radiance * confidence;' : '';
  const finishTail = rayReuse ? `let miss = confidence < P.missConfidenceThreshold && traceableMiss(hit.z) && (*r).roughness <= P.missRoughnessThreshold;
  storeRayRecord((*r).coords, reuse_value, confidence, normalize(world_space_reflected_direction), world_ray_length, ${missList ? 'miss' : 'false'});
  return miss;` : 'return confidence < P.missConfidenceThreshold && traceableMiss(hit.z) && (*r).roughness <= P.missRoughnessThreshold;';
  return /* wgsl */ `
${sg ? 'enable subgroups;\ndiagnostic(off, subgroup_uniformity);' : ''}
${PARAMS_WGSL}
${commonWgsl(inverted)}
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var t_depth_hierarchy: texture_2d<f32>;
@group(0) @binding(4) var t_roughness: texture_2d<f32>;
@group(0) @binding(5) var t_blue_noise: texture_2d<f32>;
@group(0) @binding(6) var<storage, read> rayList: array<u32>;
@group(0) @binding(7) var<storage, read> rayCounter: array<u32, 4>;
@group(0) @binding(8) var o_radiance: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var o_hit: texture_storage_2d<r32float, write>;
@group(0) @binding(10) var o_confidence: texture_storage_2d<r32float, write>;
${missList ? `@group(0) @binding(11) var<storage, read_write> missList: array<vec2u>;
@group(0) @binding(12) var<storage, read_write> missCounter: array<atomic<u32>, 8>;` : ''}
@group(0) @binding(13) var t_history: texture_2d<f32>;
@group(0) @binding(14) var t_motion: texture_2d<f32>;
@group(0) @binding(15) var t_albedo: texture_2d<f32>;
@group(0) @binding(16) var t_metalness: texture_2d<f32>;
@group(0) @binding(17) var t_clearcoat: texture_2d<f32>;
${hitSource ? '@group(0) @binding(18) var t_hit_source: texture_2d<f32>;' : ''}${reuseDecl}${sampleDecl}${recursionDecl}${bf ? `\n@group(0) @binding(24) var t_back_depth: texture_2d<f32>;\n${backFaceWgsl(inverted)}` : ''}
${pyr ? '@group(0) @binding(20) var t_hit_color_pyramid: texture_2d<f32>;\n@group(0) @binding(21) var s_hit_color: sampler;' : ''}
${fallbackWgsl}
${hitShadingWgsl}

const M_PI: f32 = 3.14159265358979;
const FLOAT_MAX: f32 = 3.402823466e+38;

${sg ? '' : `var<workgroup> wgActive: atomic<u32>;
var<workgroup> wgActivePlain: u32;
${missList ? 'var<workgroup> g_Scan: array<u32, 64>;\nvar<workgroup> g_Base: u32;' : ''}`}

// D3D-style loads: out of bounds (texel or mip) returns 0.
fn loadDepth(p: vec2i, mip: i32) -> f32 {
  if (mip < 0 || mip > i32(textureNumLevels(t_depth_hierarchy)) - 1) { return 0.0; }
  let dims = vec2i(textureDimensions(t_depth_hierarchy, mip));
  if (any(p < vec2i(0)) || any(p >= dims)) { return 0.0; }
  return textureLoad(t_depth_hierarchy, p, mip).x;
}
fn loadWorldSpaceNormal(p: vec2i) -> vec3f {
  var n = vec3f(0.0);
  if (all(p >= vec2i(0)) && all(p < vec2i(P.renderSize))) { n = textureLoad(t_normal, p, 0).xyz; }
  return normalize(P.normalsUnpackMul * n + P.normalsUnpackAdd);
}
fn loadInputColor(p: vec2i) -> vec3f {
  if (any(p < vec2i(0)) || any(p >= vec2i(textureDimensions(t_color)))) { return vec3f(0.0); }
  return textureLoad(t_color, p, 0).xyz;
}
// Hit colour from last frame (D69, the hybrid sample's g_lit_scene_history): reproject the hit
// through this frame's motion (uv-space current - previous, times motionVectorScale) and load the
// previous frame's colour there (nearest texel; D1002). Off screen last frame: this frame's colour.
fn loadHitColor(hit_uv: vec2f, cone_mip: f32) -> vec3f {
  let size = vec2f(P.renderSize);
  let p = vec2i(size * hit_uv);
  if (P.hitColorFromHistory == 0u) {${pyr ? `
    if (cone_mip > 0.0) { return sampleHitColorCone(hit_uv, cone_mip); }` : ''}
    return loadInputColor(p);
  }
  let pc = clamp(p, vec2i(0), vec2i(P.renderSize) - 1);
  let prev_uv = hit_uv - textureLoad(t_motion, pc, 0).xy * P.motionVectorScale;
  if (any(prev_uv < vec2f(0.0)) || any(prev_uv >= vec2f(1.0))) { return loadInputColor(p); }${pyr ? `
  if (cone_mip > 0.0) { return sampleHitColorCone(prev_uv, cone_mip); } // the pyramid is of last frame's colour here` : ''}
  return textureLoad(t_history, vec2i(prev_uv * vec2f(textureDimensions(t_history))), 0).xyz;
}
// W72 (X2 #5, D5020): cone-footprint hit colour (SSSR 2015's pre-filtered colour pyramid; Colbert &
// Krivanek 2007's filtered importance sampling). The part of the reflecting pixel's lobe the ray's
// sample does not cover (alpha x filterAlphaScale: all of it, or sqrt(mirrorBias) of it with
// mirrorBiasCompensate) is taken as a cone from the ray's origin; its width where the ray hits,
// projected at the hit's depth, picks the pyramid mip. The cone's full angle is the reflected GGX
// lobe's full width at half maximum, 2 x 2 x 0.6436 alpha (half-vector half width at half maximum
// tan = 0.6436 alpha for small alpha, doubled by the reflection), scaled by hitColorConeScale.
// Short rays (contacts) and mirrors land below mip 0 and load the texel as before.
fn hitColorConeMip(world_hit: vec3f, ray_length: f32, alpha: f32) -> f32 {
  let a = alpha * P.filterAlphaScale * P.hitColorConeScale;
  let width_world = 2.0 * ray_length * tan(min(1.287 * a, 1.4));
  let clip_w = (P.projection * (P.viewMatrix * vec4f(world_hit, 1.0))).w;
  let px = width_world * 0.5 * f32(P.renderSize.y) * P.projection[1][1] / max(clip_w, 1e-6);
  return log2(max(px, 1e-8));
}
${pyr ? `fn sampleHitColorCone(uv: vec2f, mip: f32) -> vec3f {
  let m = min(mip, f32(textureNumLevels(t_hit_color_pyramid) - 1u));
  return textureSampleLevel(t_hit_color_pyramid, s_hit_color, uv, m).rgb;
}` : ''}
// The view-independent colour a hit returns (the re-shade's diffuse): the screen texel, or with the
// cone filter (W72) the pyramid at the cone's mip.
fn hitScreenColor(p: vec2i, hit_uv: vec2f, cone_mip: f32) -> vec3f {${pyr ? `
  if (cone_mip > 0.0) { return sampleHitColorCone(hit_uv, cone_mip); }` : ''}
  return loadInputColor(p);
}
// View-dependent re-shade of a screen-space hit (W44, D3540; FFX reuses the screen colour as is).
// The screen holds what leaves the hit toward the camera; the ray wants what leaves it toward the
// ray's origin. The view-independent part (the scene colour without specular, this frame) is kept,
// and the specular lobe is evaluated along the reflected ray: the hit's F0 = mix(0.04, albedo,
// metalness) and roughness from the G-buffer, three's split sum on the radiance along R (the hit
// shading's probes / environment, or the radiance fallback), as traced hits are shaded (D3510).
// No visibility ray here (no BVH in this pass).
const HIT_SHADING_RESHADE: u32 = 1u;
fn hitMaterialSpecular(p: vec2i) -> HitSpecular {
  let roughness = sqrt(max(textureLoad(t_roughness, p, 0).x, 0.0));
  var f0 = vec3f(0.04);
  if (P.hasHitMaterial != 0u) {
    let albedo = textureLoad(t_albedo, p, 0).rgb;
    let metal = textureLoad(t_metalness, p, 0)[min(P.metalnessChannel, 3u)];
    f0 = mix(vec3f(0.04), albedo, clamp(metal, 0.0, 1.0));
  }
  var cc = vec2f(0.0);
  if (P.hasClearcoat != 0u) { cc = textureLoad(t_clearcoat, p, 0).xy; }
  return HitSpecular(f0, roughness, clamp(cc.x, 0.0, 1.0), clamp(cc.y, 0.0, 1.0));
}
// Re-shade occlusion without a BVH (W52, D3642; SCREEN_VISIBILITY_WGSL): the hit shading's
// visibility query, a depth-buffer march along R with hitShadeOcclusion 'screen', else visible.
fn screenSpaceLobeVisible(hitP: vec3f, N: vec3f, R: vec3f) -> bool {
  if (P.hitShadeOcclusion == 0u) { return true; }
  return hitScreenVisible(hitP, N, R);
}
fn hsoProject(p: vec3f) -> vec3f {
  let clip = P.projection * (P.viewMatrix * vec4f(p, 1.0));
  let ndc = clip.xy / clip.w;
  return vec3f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, clip.w);
}
fn hsoSceneDistance(c: vec2i) -> f32 {
  let p = clamp(c, vec2i(0), vec2i(P.renderSize) - 1);
  let z = loadDepth(p, 0);
  if (isBackground(z)) { return FLOAT_MAX; }
  return length(screenSpaceToWorldSpace(vec3f((vec2f(p) + 0.5) * P.inverseRenderSize, z)) - P.invView[3].xyz);
}
fn hsoCamera() -> vec3f { return P.invView[3].xyz; }
fn hsoSize() -> vec2u { return P.renderSize; }
${SCREEN_VISIBILITY_WGSL}

// Lobe filter where hits mix (W52, D3641): the denoiser spreads a re-shaded screen-space hit over
// its ray-traced neighbours (D3610), so where last frame's hit source has a traced hit (RT_SOURCE 1
// or 4) among 3x3 samples 5 px apart around the reflecting pixel (11x11 px, about the FFX
// denoiser's reach), hitLobeFilter is scaled by hitLobeFilterMixed. (A share-weighted scale over a
// 7x7 footprint left the skirt lip at 73 vs 63 for this, PT 48: the denoiser reaches further.)
${hitSource ? `// W115 (T13, D5820): each sample reads last frame's code where it was last frame: bit 0 of
// hitSourceReproject. Bit 2 ('reflection'): where the reflection was, the virtual point at last
// frame's hit distance (b of the history, read where the surface was) behind the surface along the
// view ray, through last frame's view-projection; else ('surface') where the surface was (motion).
// Off screen then, or (bit 1, the history's g = camera distance) a reflecting surface more than
// 10 % nearer or farther (a disocclusion): the same pixel's, as without. At rest the same pixel.
fn hsPrevUv(X: vec3f, v: vec3f, t: f32) -> vec2f {
  var clip = P.prevViewProjection * vec4f(v, 0.0); // a miss: the reflection at infinity
  if (t > 0.0 && t < 1e4) { clip = P.prevViewProjection * vec4f(X + v * t, 1.0); }
  if (clip.w <= 0.0) { return vec2f(-1.0); }
  return vec2f(0.5 + 0.5 * clip.x / clip.w, 0.5 - 0.5 * clip.y / clip.w);
}
fn hitSourceCode(p: vec2i) -> u32 {
  if ((P.hitSourceReproject & 1u) != 0u) {
    let z = loadDepth(p, 0);
    let uv = (vec2f(p) + 0.5) * P.inverseRenderSize;
    var prev = uv - textureLoad(t_motion, p, 0).xy * P.motionVectorScale;
    let dims = vec2f(textureDimensions(t_hit_source));
    if (!isBackground(z) && all(prev >= vec2f(0.0)) && all(prev < vec2f(1.0))) {
      let X = screenSpaceToWorldSpace(vec3f(uv, z));
      let d = length(X - P.invView[3].xyz);
      if ((P.hitSourceReproject & 4u) != 0u) {
        let t = textureLoad(t_hit_source, vec2i(prev * dims), 0).z;
        prev = hsPrevUv(X, (X - P.invView[3].xyz) / d, t);
      }
      if (all(prev >= vec2f(0.0)) && all(prev < vec2f(1.0))) {
        let h = textureLoad(t_hit_source, vec2i(prev * dims), 0);
        if ((P.hitSourceReproject & 2u) == 0u || abs(h.y - d) <= 0.1 * d) { return u32(h.x + 0.5); }
      }
    }
  }
  return u32(textureLoad(t_hit_source, p, 0).x + 0.5);
}
` : ''}fn lobeFilterMixScale(c: vec2u) -> f32 {
${hitSource ? `  if (P.hasHitSource == 0u || P.hitLobeFilterMixed >= 1.0) { return 1.0; }
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let p = clamp(vec2i(c) + vec2i(i, j) * 5, vec2i(0), vec2i(P.renderSize) - 1);
      let code = hitSourceCode(p);
      if (code == 1u || code == 4u) { return P.hitLobeFilterMixed; } // traced hit, on-screen traced hit
    }
  }
  return 1.0;` : '  return 1.0;'}
}

// W76 (X1 #3 on X2's cone, D5002 / D5100): SSSR 2015 slide 85's grazing shrink of the cone,
// coneTan *= lerp(saturate(NdotV * 2), 1, sqrt(roughness)) (roughness perceptual: sqrt(sqrt(alpha))),
// blended in by hitColorConeGrazing (0 = off, 1 = the slide's).
fn coneGrazingScale(n_dot_v: f32, alpha: f32) -> f32 {
  return mix(1.0, mix(saturate(2.0 * n_dot_v), 1.0, sqrt(sqrt(max(alpha, 0.0)))), P.hitColorConeGrazing);
}

// W71 (X1 #2): bit 1 of x1Flags. (Bit 0 was X1 #4's historyEdgeConfidence, removed by W76: D5003.)
const X1_THICKNESS_RELATIVE: u32 = 2u;
// W130 (T82, D6120): bit 2, traceBackgroundMisses: a ray that marched into the background (FFX: an escape the
// fallback answers) goes to the miss list too, so the ray-traced pass checks it against the scene.
const X1_TRACE_BACKGROUND: u32 = 4u;
fn traceableMiss(z: f32) -> bool { return !isBackground(z) || (P.x1Flags & X1_TRACE_BACKGROUND) != 0u; }

${hitRecursion ? HIT_RECURSION_WGSL : ''}fn reshadeHit(hit_uv: vec2f, world_hit: vec3f, ray_direction: vec3f, cone_mip: f32) -> vec3f {
  let p = clamp(vec2i(vec2f(P.renderSize) * hit_uv), vec2i(0), vec2i(P.renderSize) - 1);
  let N = loadWorldSpaceNormal(p);${hitRecursion ? `
  let s = hitMaterialSpecular(p);${recursionSet}
  return hitShadeLobe(s, world_hit, N, ray_direction, vec3f(0.0), hitScreenColor(p, hit_uv, cone_mip));` : `
  return hitShadeLobe(hitMaterialSpecular(p), world_hit, N, ray_direction, vec3f(0.0), hitScreenColor(p, hit_uv, cone_mip));`}
}
fn sampleRandomVector2D(p: vec2u) -> vec2f { return textureLoad(t_blue_noise, vec2i(p % 128u), 0).xy; }

fn sampleGGXVNDF(Ve: vec3f, alpha_x: f32, alpha_y: f32, U1: f32, U2: f32) -> vec3f {
  let Vh = normalize(vec3f(alpha_x * Ve.x, alpha_y * Ve.y, Ve.z));
  let lensq = Vh.x * Vh.x + Vh.y * Vh.y;
  var T1 = vec3f(1.0, 0.0, 0.0);
  if (lensq > 0.0) { T1 = vec3f(-Vh.y, Vh.x, 0.0) * inverseSqrt(lensq); }
  let T2 = cross(Vh, T1);
  let r = sqrt(U1);
  let phi = 2.0 * M_PI * U2;
  let t1 = r * cos(phi);
  var t2 = r * sin(phi);
  let s = 0.5 * (1.0 + Vh.z);
  t2 = (1.0 - s) * sqrt(1.0 - t1 * t1) + s * t2;
  let Nh = t1 * T1 + t2 * T2 + sqrt(max(0.0, 1.0 - t1 * t1 - t2 * t2)) * Vh;
  return normalize(vec3f(alpha_x * Nh.x, alpha_y * Nh.y, max(0.0, Nh.z)));
}

fn sampleReflectionVector(view_direction: vec3f, normal: vec3f, roughness: f32, did: vec2u) -> vec3f {
  var U: vec3f;
  let N = normal;
  if (abs(N.z) > 0.0) {
    let k = sqrt(N.y * N.y + N.z * N.z);
    U = vec3f(0.0, -N.z / k, N.y / k);
  } else {
    let k = sqrt(N.x * N.x + N.y * N.y);
    U = vec3f(N.y / k, -N.x / k, 0.0);
  }
  let TBN_row0 = U;
  let TBN_row1 = cross(N, U);
  let TBN_row2 = N;
  let view_direction_tbn = vec3f(dot(TBN_row0, -view_direction), dot(TBN_row1, -view_direction), dot(TBN_row2, -view_direction));
  let u = sampleRandomVector2D(did);
  // Mirror bias (SSSR 2015 slide 68, PICA p451; D49): pull the lobe's radial number toward the
  // mirror end. In Heitz's VNDF U1 sets the disk radius (r = sqrt(U1)), so the mirror end is
  // U1 = 0: U1 = lerp(u.x, 0, bias). bias 0 multiplies by exactly 1 (FFX, bit for bit).
  // W72 (X2 #6, D5022): with mirrorBiasCompensate the bias narrows the lobe instead (alpha x
  // sqrt(1 - bias), sampleAlphaScale; no truncation) and the cone filter supplies alpha x sqrt(bias).
  // Both scales are exactly 1 / the select picks mirrorBias by default (bit for bit).
  let bias = select(P.mirrorBias, 0.0, P.mirrorBiasCompensate != 0u);
  let a = roughness * P.sampleAlphaScale;
  // W126 (T6, D6041): the blue noise is unorm8, so u.x is exactly 1.0 for 0.2 % of rays (u >= 254.5 / 255). U1 = 1 is
  // the disk's rim, a microfacet normal in the tangent plane at any alpha, and the "reflected" ray runs along or into
  // the surface: on a near-mirror floor it stops on the floor at once (a miss: the probe's dark speck) or just past
  // validateHit's 2 px window (a false hit on the floor: a bright speck), times four with the quad copy. With
  // vndfEdgeClamp U1 stays at most VNDF_U1_MAX (254.5 / 255, the next value down: the lobe's real tail).
  let sampled_normal_tbn = sampleGGXVNDF(view_direction_tbn, a, a, min(u.x, P.vndfU1Max) * (1.0 - bias), u.y);
  let reflected_direction_tbn = reflect(-view_direction_tbn, sampled_normal_tbn);
  let TBN_col0 = vec3f(TBN_row0[0], TBN_row1[0], TBN_row2[0]);
  let TBN_col1 = vec3f(TBN_row0[1], TBN_row1[1], TBN_row2[1]);
  let TBN_col2 = vec3f(TBN_row0[2], TBN_row1[2], TBN_row2[2]);
  return vec3f(dot(TBN_col0, reflected_direction_tbn), dot(TBN_col1, reflected_direction_tbn), dot(TBN_col2, reflected_direction_tbn));
}

fn getMipResolution(screen_dimensions: vec2f, mip_level: i32) -> vec2f {
  return screen_dimensions * pow(0.5, f32(mip_level));
}

// FFX_SSSR_HierarchicalRaymarch, split into init + step so both variants share the math.
struct March {
  origin: vec3f,
  direction: vec3f,
  inv_direction: vec3f,
  position: vec3f,
  current_t: f32,
  current_mip: i32,
  most_detailed_mip: i32,
  current_mip_resolution: vec2f,
  current_mip_resolution_inv: vec2f,
  floor_offset: vec2f,
  uv_offset: vec2f,
  is_mirror: bool,
  exit_due_to_low_occupancy: bool,
  i: u32,${bf ? `
  pass_back_z: f32, // W121: the back depth of the last leaf cell the ray passed behind (FAR_PLANE: none since it was last in front)` : ''}
};

fn marchInit(origin: vec3f, direction: vec3f, is_mirror: bool, screen_size: vec2f, most_detailed_mip: i32) -> March {
  var m: March;
  m.origin = origin;
  m.direction = direction;
  m.inv_direction = select(vec3f(FLOAT_MAX), vec3f(1.0) / direction, direction != vec3f(0.0));
  m.current_mip = most_detailed_mip;
  m.most_detailed_mip = most_detailed_mip;
  m.current_mip_resolution = getMipResolution(screen_size, m.current_mip);
  m.current_mip_resolution_inv = 1.0 / m.current_mip_resolution;
  var uv_offset = 0.005 * exp2(f32(most_detailed_mip)) / screen_size;
  uv_offset.x = select(uv_offset.x, -uv_offset.x, direction.x < 0.0);
  uv_offset.y = select(uv_offset.y, -uv_offset.y, direction.y < 0.0);
  m.uv_offset = uv_offset;
  m.floor_offset = vec2f(select(1.0, 0.0, direction.x < 0.0), select(1.0, 0.0, direction.y < 0.0));
  m.is_mirror = is_mirror;
  m.exit_due_to_low_occupancy = false;
  m.i = 0u;${bf ? `
  m.pass_back_z = FAR_PLANE;` : ''}
  // FFX_SSSR_InitialAdvanceRay
  let current_mip_position = m.current_mip_resolution * origin.xy;
  var xy_plane = floor(current_mip_position) + m.floor_offset;
  xy_plane = xy_plane * m.current_mip_resolution_inv + m.uv_offset;
  let t = xy_plane * m.inv_direction.xy - origin.xy * m.inv_direction.xy;
  m.current_t = min(t.x, t.y);
  m.position = origin + m.current_t * direction;
  return m;
}

fn marchRunning(m: ptr<function, March>) -> bool {
  return (*m).i < P.maxTraversalIntersections && (*m).current_mip >= (*m).most_detailed_mip && !(*m).exit_due_to_low_occupancy;
}

// One iteration of the traversal loop; \`occupancy\` = active invocations (ffxWaveActiveCountBits(true)).
fn marchStep(m: ptr<function, March>, occupancy: u32) {
  let current_mip_position = (*m).current_mip_resolution * (*m).position.xy;
  // D5160: the pyramid's mips are floor-sized and the last texel of an odd level also covers the leftover
  // row / column, so on screen the strip past the last whole texel maps one texel out of range; D303's 0 there
  // is 'nearest' for forward-Z (the march steps down a mip, still correct) but 'farthest' for reverse-Z (the cell
  // reads empty and the ray skips the strip). Clamp to the last texel for positions on screen.
  var depth_texel = vec2i(current_mip_position);
  if (all((*m).position.xy >= vec2f(0.0)) && all((*m).position.xy < vec2f(1.0))) {
    depth_texel = min(depth_texel, vec2i(textureDimensions(t_depth_hierarchy, (*m).current_mip)) - vec2i(1));
  }
  let surface_z = loadDepth(depth_texel, (*m).current_mip);
  (*m).exit_due_to_low_occupancy = !(*m).is_mirror && occupancy <= P.minTraversalOccupancy;
  // FFX_SSSR_AdvanceRay
  var xy_plane = floor(current_mip_position) + (*m).floor_offset;
  xy_plane = xy_plane * (*m).current_mip_resolution_inv + (*m).uv_offset;
  let boundary_planes = vec3f(xy_plane, surface_z);
  var t = boundary_planes * (*m).inv_direction - (*m).origin * (*m).inv_direction;
  ${inverted ? 't.z = select(FLOAT_MAX, t.z, (*m).direction.z < 0.0);' : 't.z = select(FLOAT_MAX, t.z, (*m).direction.z > 0.0);'}
  let t_min = min(min(t.x, t.y), t.z);
  let above_surface = ${inverted ? 'surface_z < (*m).position.z' : 'surface_z > (*m).position.z'};${bf ? `
  // W121 (T11, D5940): at the leaf level, a ray behind the front surface but also behind the back face there
  // passed behind the object: step to the cell's exit and keep marching at this mip (no descent, no hit).
  if (P.backFace != 0u) {
    if (above_surface) { (*m).pass_back_z = FAR_PLANE; }
    else if ((*m).current_mip == 0) {
      let passed = passBehindDepth(m, depth_texel, surface_z, min(t.x, t.y));
      if (passed != FAR_PLANE) {
        (*m).pass_back_z = passed;
        (*m).current_t = max((*m).current_t, min(t.x, t.y));
        (*m).position = (*m).origin + (*m).current_t * (*m).direction;
        (*m).i += 1u;
        return;
      }
    }
  }` : ''}
  let skipped_tile = bitcast<u32>(t_min) != bitcast<u32>(t.z) && above_surface;
  (*m).current_t = select((*m).current_t, t_min, above_surface);
  (*m).position = (*m).origin + (*m).current_t * (*m).direction;
  // Don't go coarser than the pyramid we built.
  let next_mip_out_of_range = skipped_tile && ((*m).current_mip >= i32(P.maxMip));
  if (!next_mip_out_of_range) {
    (*m).current_mip += select(-1, 1, skipped_tile);
    (*m).current_mip_resolution *= select(2.0, 0.5, skipped_tile);
    (*m).current_mip_resolution_inv *= select(0.5, 2.0, skipped_tile);
  }
  (*m).i += 1u;
}

// Port change (DIVERGES D1000): FFX measures the hit's distance to the surface at mip 1, the
// min (max for reverse-Z) of a 2x2 block, so on any surface whose depth changes across two pixels
// by more than the thickness, every other column or row of hits is rejected (the striping on
// sloped and curved objects). The distance is measured at the mip the march ended on
// (hit_mip, the ray's most detailed mip: 0 for mirrors), where the hit lies on the surface by
// construction. The background test keeps FFX's mip-1 lookup.
fn validateHit(hit: vec3f, uv: vec2f, world_space_ray_direction: vec3f, screen_size: vec2f, depth_buffer_thickness: f32, hit_mip: i32${bf ? ', stopped: bool, pass_back_z: f32' : ''}) -> f32 {
  if (hit.x < 0.0 || hit.y < 0.0 || hit.x > 1.0 || hit.y > 1.0) { return 0.0; }
  let manhattan_dist = abs(hit.xy - uv);
  if (manhattan_dist.x < (2.0 / screen_size.x) && manhattan_dist.y < (2.0 / screen_size.y)) { return 0.0; }
  let texel_coords = vec2i(screen_size * hit.xy);
  if (loadDepth(texel_coords / 2, 1) == FAR_PLANE) { return 0.0; }
  let surface_z = loadDepth(vec2i(getMipResolution(screen_size, hit_mip) * hit.xy), hit_mip);
  let hit_normal = loadWorldSpaceNormal(texel_coords);${bf ? `
  // W121 (T11, D5940): where the back-face layer gives the object's extent, the march stopped inside it (a ray
  // behind it would have passed): a hit, whatever the thickness says, unless the ray came straight from passing
  // behind another object and this one starts behind that one's back face (it entered this slab out of sight,
  // e.g. a wall hidden behind a sphere: the screen has the wrong texel), or the march did not stop at all (the
  // budget ran out while passing behind: FFX validates that position too). Elsewhere the thickness test stands.
  // Inside the slab the ray may face away from the visible surface (it entered from behind, e.g. a plate's or a
  // sphere's underside seen from the floor): still a hit, with the visible side's colour, the only one the screen has.
  let in_slab = P.backFace != 0u && stopped && hit_mip == 0 && backFaceSlab(vec2i(getMipResolution(screen_size, 0) * hit.xy), surface_z)
      && (pass_back_z == FAR_PLANE || ${inverted ? 'surface_z >= pass_back_z' : 'surface_z <= pass_back_z'});
  if (dot(hit_normal, world_space_ray_direction) > 0.0 && !in_slab) { return 0.0; }` : `
  if (dot(hit_normal, world_space_ray_direction) > 0.0) { return 0.0; }`}
  let view_space_surface = screenSpaceToViewSpace(vec3f(hit.xy, surface_z));
  let view_space_hit = screenSpaceToViewSpace(hit);
  let distance = length(view_space_surface - view_space_hit);
  let fov = 0.05 * vec2f(screen_size.y / screen_size.x, 1.0);
  let border = smoothstep(vec2f(0.0), fov, hit.xy) * (1.0 - smoothstep(vec2f(1.0) - fov, vec2f(1.0), hit.xy));
  let vignette = border.x * border.y;
  var confidence = 1.0 - smoothstep(0.0, depth_buffer_thickness, distance);
  confidence *= confidence;${bf ? `
  if (in_slab) { confidence = 1.0; }` : ''}
  return vignette * confidence;
}

fn octEncode(n: vec3f) -> vec2f {
  var p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (1.0 - abs(p.yx)) * s;
  }
  return p;
}

fn storePixel(c: vec2u, value: vec4f, hit_distance: f32, confidence: f32) {
  textureStore(o_radiance, c, value);
  textureStore(o_hit, c, vec4f(hit_distance));
  textureStore(o_confidence, c, vec4f(confidence));${sampleStore}
}
fn storeRadiance(packed: u32, coords: vec2u, value: vec4f, hit_distance: f32, confidence: f32) {
  let copy_target = coords ^ vec2u(1u);
  storePixel(coords, value, hit_distance, confidence);
  if (((packed >> 29u) & 1u) != 0u) { storePixel(vec2u(copy_target.x, coords.y), value, hit_distance, confidence); }
  if (((packed >> 30u) & 1u) != 0u) { storePixel(vec2u(coords.x, copy_target.y), value, hit_distance, confidence); }
  if (((packed >> 31u) & 1u) != 0u) { storePixel(copy_target, value, hit_distance, confidence); }
}

// fallbackRoughness 'surface' (D1806): the base ray's hit part on its pixel and its quad copies, each
// blended to its own fallback: classify's rough-pixel lookup (mirror direction, the pixel's own
// perceptual roughness), so a miss shows what a rough pixel there would. Mirror pixels keep FFX's
// lookup (the ray's direction at roughness 0). One call site for the four, so the lookup is inlined once.
fn storeRadianceSurface(packed: u32, coords: vec2u, ray_origin: vec3f, ray_direction: vec3f, ray_length: f32, hit_radiance: vec3f, hit_distance: f32, confidence: f32) {
  let t = coords ^ vec2u(1u);
  for (var k = 0u; k < 4u; k++) {
    if (k > 0u && ((packed >> (28u + k)) & 1u) == 0u) { continue; }
    let c = select(select(select(t, vec2u(coords.x, t.y), k == 2u), vec2u(t.x, coords.y), k == 1u), coords, k == 0u);
    var fallback = vec3f(0.0);
    if (confidence < 1.0) {
      var origin = ray_origin;
      var dir = ray_direction;
      var roughness = 0.0;
      let alpha = textureLoad(t_roughness, vec2i(c), 0).x;
      if (!isMirrorReflection(alpha)) {
        let uv = (vec2f(c) + 0.5) * P.inverseRenderSize;
        let view_space_ray = screenSpaceToViewSpace(vec3f(uv, loadDepth(vec2i(c), 0)));
        let view_space_surface_normal = (P.viewMatrix * vec4f(loadWorldSpaceNormal(vec2i(c)), 0.0)).xyz;
        dir = (P.invView * vec4f(reflect(normalize(view_space_ray), view_space_surface_normal), 0.0)).xyz;
        origin = (P.invView * vec4f(view_space_ray, 1.0)).xyz;
        roughness = sqrt(alpha);
      }
      // W88 (D5440): the probe lookup sits off the surface (the ray origin stays)
      fallback = sampleRadianceFallback(probeLookupOrigin(origin, loadWorldSpaceNormal(vec2i(c)), viewDistanceOf(origin)), dir, roughness);
    }
    storePixel(c, vec4f(mix(fallback, hit_radiance, confidence), ray_length), hit_distance, confidence);
  }
}

struct Ray {
  packed: u32,
  coords: vec2u,
  uv: vec2f,
  roughness: f32,
  origin_ss: vec3f,
  view_space_ray: vec3f,
  view_space_reflected_direction: vec3f,
  march: March,
};

fn setupRay(ray_index: u32) -> Ray {
  var r: Ray;
  r.packed = rayList[min(ray_index, arrayLength(&rayList) - 1u)];
  r.coords = unpackRayCoords(r.packed);
  let screen_size = vec2f(P.renderSize);
  r.uv = (vec2f(r.coords) + 0.5) * P.inverseRenderSize;
  let world_space_normal = loadWorldSpaceNormal(vec2i(r.coords));
  r.roughness = textureLoad(t_roughness, vec2i(r.coords), 0).x;
  let is_mirror = isMirrorReflection(r.roughness);
  let most_detailed_mip = select(i32(P.mostDetailedMip), 0, is_mirror);
  let mip_resolution = getMipResolution(screen_size, most_detailed_mip);
  let z = loadDepth(vec2i(r.uv * mip_resolution), most_detailed_mip);
  r.origin_ss = vec3f(r.uv, z);
  r.view_space_ray = screenSpaceToViewSpace(r.origin_ss);
  let view_space_ray_direction = normalize(r.view_space_ray);
  let view_space_surface_normal = (P.viewMatrix * vec4f(world_space_normal, 0.0)).xyz;
  r.view_space_reflected_direction = sampleReflectionVector(view_space_ray_direction, view_space_surface_normal, r.roughness, r.coords);
  let screen_space_ray_direction = projectDirection(r.view_space_ray, r.view_space_reflected_direction, r.origin_ss, P.projection);
  r.march = marchInit(r.origin_ss, screen_space_ray_direction, is_mirror, screen_size, most_detailed_mip);
  return r;
}

// The hit's confidence (validateHit with the ray's thickness): shared by finishRay and the W80 candidate test.
fn rayConfidence(r: ptr<function, Ray>) -> f32 {
  let screen_size = vec2f(P.renderSize);
  let hit = (*r).march.position;
  let valid_hit = (*r).march.i <= P.maxTraversalIntersections;
  let world_space_origin = screenSpaceToWorldSpace((*r).origin_ss);
  let world_space_hit = screenSpaceToWorldSpace(hit);
  let world_space_ray = world_space_hit - world_space_origin;
  let world_ray_length = max(0.0, length(world_space_ray));
  // Thickness: a constant plus the hybrid sample's roughness and ray-length terms (D42, D1001).
  var thickness = P.depthBufferThickness + (*r).roughness * P.thicknessRoughnessFactor + world_ray_length * P.thicknessLengthFactor;
  // W71 (X1 #2, D5001): plus thicknessDepthFactor x the hit's view depth, or ('relative', Diligent's
  // distance / viewZ test) that term alone, so one number serves a toy car and a hall. k 0 is off in
  // both modes ('relative' at k 0 would be thickness 0, and smoothstep(0, 0, d) is undefined in WGSL),
  // and the relative thickness is kept above 1e-6 for the same reason.
  let depth_relative = (P.x1Flags & X1_THICKNESS_RELATIVE) != 0u;
  if (P.thicknessDepthFactor > 0.0) {
    let depth_term = P.thicknessDepthFactor * abs(screenSpaceToViewSpace(hit).z);
    thickness = select(thickness + depth_term, max(depth_term, 1e-6), depth_relative);
  }
  var confidence = 0.0;
  if (valid_hit) { confidence = validateHit(hit, (*r).uv, world_space_ray, screen_size, thickness, (*r).march.most_detailed_mip${bf ? ', (*r).march.current_mip < (*r).march.most_detailed_mip, (*r).march.pass_back_z' : ''}); }
  return confidence;
}

// W80 (D5180), maxCandidates > 1: the march ended on a hit (not the budget, not low occupancy) that
// validateHit rejects while the hit is on screen and not background (those ends stay misses). Restart the
// march just past that leaf cell: the exit plane of the cell at the most detailed mip plus uv_offset
// (AdvanceRay's step), back at the most detailed mip. The shared maxTraversalIntersections still bounds
// the total, candidates counts the hits tried. Returns true when the march was restarted.
fn tryRestart(r: ptr<function, Ray>, candidates: ptr<function, u32>) -> bool {
  if (*candidates >= P.maxCandidates) { return false; }
  let m = &(*r).march;
  if ((*m).i >= P.maxTraversalIntersections || (*m).exit_due_to_low_occupancy || (*m).current_mip >= (*m).most_detailed_mip) { return false; }
  let hit = (*m).position;
  if (hit.x < 0.0 || hit.y < 0.0 || hit.x > 1.0 || hit.y > 1.0) { return false; }
  let screen_size = vec2f(P.renderSize);
  if (loadDepth(vec2i(screen_size * hit.xy) / 2, 1) == FAR_PLANE) { return false; }
  if (rayConfidence(r) > 0.0) { return false; }
  let res = getMipResolution(screen_size, (*m).most_detailed_mip);
  var xy_plane = floor(res * hit.xy) + (*m).floor_offset;
  xy_plane = xy_plane / res + (*m).uv_offset;
  let t = xy_plane * (*m).inv_direction.xy - (*m).origin.xy * (*m).inv_direction.xy;
  (*m).current_t = max((*m).current_t, min(t.x, t.y));
  (*m).position = (*m).origin + (*m).current_t * (*m).direction;
  (*m).current_mip = (*m).most_detailed_mip;
  (*m).current_mip_resolution = res;
  (*m).current_mip_resolution_inv = 1.0 / res;
  *candidates += 1u;
  return true;
}

// Shade the march result; returns true when the ray goes to the miss list.
fn finishRay(r: ptr<function, Ray>) -> bool {
  let hit = (*r).march.position;
  let world_space_origin = screenSpaceToWorldSpace((*r).origin_ss);
  let world_space_hit = screenSpaceToWorldSpace(hit);
  let world_space_ray = world_space_hit - world_space_origin;
  let world_ray_length = max(0.0, length(world_space_ray));
  var confidence = rayConfidence(r);
  var hit_radiance = vec3f(0.0);
  let world_space_reflected_direction = (P.invView * vec4f((*r).view_space_reflected_direction, 0.0)).xyz;
  if (confidence > 0.0) {
    var cone_mip = 0.0;${pyr ? `
    if (P.hitColorFilterCone != 0u) {
      cone_mip = hitColorConeMip(world_space_hit, world_ray_length, (*r).roughness); // W72 (D5020)
      if (P.hitColorConeGrazing > 0.0) { // W76: SSSR 2015 slide 85's grazing shrink on the cone (D5100)
        let n_cone = (P.viewMatrix * vec4f(loadWorldSpaceNormal(vec2i((*r).coords)), 0.0)).xyz;
        cone_mip += log2(max(coneGrazingScale(dot(n_cone, -normalize((*r).view_space_ray)), (*r).roughness), 1e-4));
      }
    }` : ''}
    if (P.hitShadingMode == HIT_SHADING_RESHADE) {
      let spread = P.hitLobeFilter * lobeFilterMixScale((*r).coords) * (*r).roughness * P.lobeFilterAlphaScale; // D3550: the ray stands for its lobe; W72 (D5021): x the share the sample leaves to filters; W126 (D6040): or all of it
      hitLobeSpread = spread * spread;
      hsoPixel = (*r).coords;
      hit_radiance = reshadeHit(hit.xy, world_space_hit, normalize(world_space_reflected_direction), cone_mip);
    } else {
      hit_radiance = loadHitColor(hit.xy, cone_mip);
    }
  }
  let hit_distance = select(0.0, world_ray_length, confidence > 0.0);${reuseInit}${sampleSet}
  // fallbackRoughness 'surface' (default, D1806): each pixel's own rough-pixel lookup, quad copies
  // included. 'mirror' (FFX): the sampled direction at roughness 0, left for the denoiser to blur.
  if (P.fallbackRoughnessSurface != 0u) {
    storeRadianceSurface((*r).packed, (*r).coords, world_space_origin, world_space_reflected_direction, world_ray_length, hit_radiance, hit_distance, confidence);
  } else {
    let environment_lookup = sampleRadianceFallback(probeLookupOrigin(world_space_origin, loadWorldSpaceNormal(vec2i((*r).coords)), length((*r).view_space_ray)), world_space_reflected_direction, 0.0);${reuseMirror}
    storeRadiance((*r).packed, (*r).coords, vec4f(mix(environment_lookup, hit_radiance, confidence), world_ray_length), hit_distance, confidence);
  }
  // Hybrid sample: low confidence, not marched into the background, and not too rough to trace.
  ${finishTail}
}

fn missEntry(r: ptr<function, Ray>) -> vec2u {
  let d = normalize((P.invView * vec4f((*r).view_space_reflected_direction, 0.0)).xyz);
  return vec2u((*r).packed, pack2x16snorm(octEncode(d)));
}

// W74 (plan X4, D5060): tracedMissRate 'half'. A glossy miss (alpha >= tracedHalfRateMinAlpha, never
// a mirror) of every other 2x2 quad, a checkerboard of quads that flips each frame, goes to the fill
// list (after the miss list's own entries) instead of the miss list; the ray-traced pass's fill
// gives it its traced neighbours' result (core/bilateral). Mirrors and near-mirrors stay full rate.
fn halfRateFill(r: ptr<function, Ray>) -> bool {
  if (isMirrorReflection((*r).roughness) || (*r).roughness < P.tracedHalfRateMinAlpha) { return false; }
  let q = (*r).coords >> vec2u(1u);
  return ((q.x + q.y + P.frameIndex) & 1u) != 0u;
}

@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) gi: u32, @builtin(workgroup_id) wg: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let ray_index = (wg.y * nwg.x + wg.x) * 64u + gi; // 2-D indirect groups (D601)
${sg ? `
  if (ray_index >= rayCounter[1]) { return; }
  var r = setupRay(ray_index);
  var candidates = 1u;
  loop {
    while (marchRunning(&r.march)) {
      let ballot = subgroupBallot(true);
      let occupancy = countOneBits(ballot.x) + countOneBits(ballot.y) + countOneBits(ballot.z) + countOneBits(ballot.w);
      marchStep(&r.march, occupancy);
    }
    if (!tryRestart(&r, &candidates)) { break; }
  }
  var miss = finishRay(&r);
  ${missList ? `
  if (P.tracedHalfRate != 0u) {
    // W74 (X4): the fill list, one atomic per subgroup; past its capacity the entry is traced after all.
    let fill = miss && halfRateFill(&r);
    let fb = subgroupBallot(fill);
    let fill_count = countOneBits(fb.x) + countOneBits(fb.y) + countOneBits(fb.z) + countOneBits(fb.w);
    let fill_local = subgroupExclusiveAdd(select(0u, 1u, fill));
    var fill_base = 0u;
    if (subgroupElect() && fill_count > 0u) { fill_base = atomicAdd(&missCounter[4], fill_count); }
    fill_base = subgroupBroadcastFirst(fill_base);
    if (fill) {
      let k = fill_base + fill_local;
      if (k < P.missFillCapacity) { missList[P.missListCapacity + k] = missEntry(&r); miss = false; }
    }
  }
  // One atomic per subgroup (the hybrid sample's WaveActiveCountBits / WavePrefixCountBits append).
  let mb = subgroupBallot(miss);
  let wave_count = countOneBits(mb.x) + countOneBits(mb.y) + countOneBits(mb.z) + countOneBits(mb.w);
  let local_index = subgroupExclusiveAdd(select(0u, 1u, miss));
  var base = 0u;
  if (subgroupElect() && wave_count > 0u) { base = atomicAdd(&missCounter[0], wave_count); }
  base = subgroupBroadcastFirst(base);
  if (miss) {
    let idx = base + local_index;
    if (idx < P.missListCapacity) { missList[idx] = missEntry(&r); } else { atomicAdd(&missCounter[2], 1u); }
  }` : ''}` : `
  // Workgroup variant: the traversal loop runs in uniform control flow so the whole workgroup can
  // count its active invocations each iteration (FFX's wave occupancy, with a 64-wide "wave").
  let has_ray = ray_index < rayCounter[1];
  var r = setupRay(ray_index);
  var running = has_ray;
  var candidates = 1u;
  for (var k = 0u; k < P.maxTraversalIntersections; k++) {
    running = running && (marchRunning(&r.march) || tryRestart(&r, &candidates));
    if (gi == 0u) { atomicStore(&wgActive, 0u); }
    workgroupBarrier();
    if (running) { atomicAdd(&wgActive, 1u); }
    workgroupBarrier();
    if (gi == 0u) { wgActivePlain = atomicLoad(&wgActive); }
    let occupancy = workgroupUniformLoad(&wgActivePlain);
    if (occupancy == 0u) { break; }
    if (running) { marchStep(&r.march, occupancy); }
  }
  var miss = false;
  if (has_ray) { miss = finishRay(&r); }
  ${missList ? `
  if (P.tracedHalfRate != 0u) {
    // W74 (X4): the fill list, one atomic per workgroup; past its capacity the entry is traced after all.
    let fill = miss && halfRateFill(&r);
    let fbit = select(0u, 1u, fill);
    g_Scan[gi] = fbit;
    workgroupBarrier();
    for (var off = 1u; off < 64u; off <<= 1u) {
      var v = 0u;
      if (gi >= off) { v = g_Scan[gi - off]; }
      workgroupBarrier();
      g_Scan[gi] += v;
      workgroupBarrier();
    }
    if (gi == 63u) { g_Base = select(0u, atomicAdd(&missCounter[4], g_Scan[63]), g_Scan[63] > 0u); }
    let fill_base = workgroupUniformLoad(&g_Base);
    if (fill) {
      let k = fill_base + g_Scan[gi] - fbit;
      if (k < P.missFillCapacity) { missList[P.missListCapacity + k] = missEntry(&r); miss = false; }
    }
    workgroupBarrier(); // g_Scan / g_Base are reused below
  }
  // One atomic per workgroup: prefix sum in workgroup memory.
  let bit = select(0u, 1u, miss);
  g_Scan[gi] = bit;
  workgroupBarrier();
  for (var off = 1u; off < 64u; off <<= 1u) {
    var v = 0u;
    if (gi >= off) { v = g_Scan[gi - off]; }
    workgroupBarrier();
    g_Scan[gi] += v;
    workgroupBarrier();
  }
  if (gi == 63u) { g_Base = select(0u, atomicAdd(&missCounter[0], g_Scan[63]), g_Scan[63] > 0u); }
  let base = workgroupUniformLoad(&g_Base);
  if (miss) {
    let idx = base + g_Scan[gi] - bit;
    if (idx < P.missListCapacity) { missList[idx] = missEntry(&r); } else { atomicAdd(&missCounter[2], 1u); }
  }` : ''}`}
}
`;
}

// ---------------------------------------------------------------------------------------------
// Ratio-estimator ray reuse (W73, X3 phase A; DIVERGES D5040-D5049). Not part of FFX SSSR, which
// copies one ray's result over its 2x2 quad and leaves the rest to its denoiser. After DiligentFX's
// SSR_SpatialReconstruction.fx and Stachowiak & Uludag, "Stochastic Screen-Space Reflections"
// (SIGGRAPH 2015): each glossy pixel reuses a few traced neighbours' rays, each weighted by this
// pixel's BRDF x cos along the direction from this pixel to the neighbour's hit over the pdf the
// neighbour sampled it with, normalised by the weights' sum.
//
// Ray record (one vec4u per pixel, written by intersect's 'ratio' variant for every traced ray):
//   x, y  pack2x16float(value.rg), pack2x16float(value.b, confidence); value = confidence x hit
//         radiance with fallbackRoughness 'surface' (the resolve adds this pixel's own fallback for
//         1 - confidence), or the ray's whole radiance mix(fallback, hit, confidence) with 'mirror'
//   z     pack2x16snorm(octEncode(world direction))
//   w     f16 bits of the world ray length (a hit when confidence > 0) | stamp (15 bits) << 16 | miss-listed << 31

// W78 (X3 phase B, D5140-D5141): the denoiser's per-pixel sample (SpecularInputs.direction): the ray's
// world direction in .xyz and the pdf it was drawn with in .w (Heitz 2018's visible-normal pdf,
// G1(V) D(h) / (4 N.V), at the sample's alpha = alpha x sampleAlphaScale; D49's truncation is ignored,
// a constant factor the denoiser's normalised weights cancel). The quad copies carry their ray's. 0 for
// mirrors (a delta pdf) and every pixel no ray reaches (the texture is cleared each frame).
const SAMPLE_DIRECTION_WGSL = /* wgsl */ `
var<private> g_sample: vec4f;
fn sampleDirectionPdf(r: ptr<function, Ray>, world_dir: vec3f) -> vec4f {
  if (isMirrorReflection((*r).roughness)) { return vec4f(0.0); }
  let N = (P.viewMatrix * vec4f(loadWorldSpaceNormal(vec2i((*r).coords)), 0.0)).xyz;
  let V = -normalize((*r).view_space_ray);
  let L = normalize((*r).view_space_reflected_direction);
  let NdotV = max(dot(N, V), 1e-4);
  let a = (*r).roughness * P.sampleAlphaScale;
  let a2 = a * a;
  let NdotH = max(dot(N, normalize(V + L)), 0.0);
  let d = NdotH * NdotH * (a2 - 1.0) + 1.0;
  let D = a2 / (M_PI * d * d);
  let G1 = 2.0 * NdotV / (NdotV + sqrt(a2 + (1.0 - a2) * NdotV * NdotV));
  let pdf = G1 * D / (4.0 * NdotV);
  if (!(pdf > 0.0) || pdf > 3.0e38) { return vec4f(0.0); }
  return vec4f(normalize(world_dir), pdf);
}
`;

const RAY_RECORD_STORE_WGSL = /* wgsl */ `
fn storeRayRecord(c: vec2u, value: vec3f, confidence: f32, dir: vec3f, t: f32, miss: bool) {
  let v = clamp(value, vec3f(0.0), vec3f(65000.0));
  let i = c.y * P.renderSize.x + c.x;
  let hi = ((P.rayReuseStamp & 0x7fffu) << 16u) | select(0u, 0x80000000u, miss);
  rayRecords[i] = vec4u(pack2x16float(v.rg), pack2x16float(vec2f(v.b, clamp(confidence, 0.0, 1.0))),
    pack2x16snorm(octEncode(dir)), (pack2x16float(vec2f(min(t, 65000.0), 0.0)) & 0xffffu) | hi);
}
`;

/**
 * The resolve: one 8x8 group per denoiser tile (indirect args at byte 12), writes radiance, hit
 * distance and confidence of the glossy non-mirror pixels it can resolve; the others keep
 * intersect's quad copy. Binds the radiance fallback's @group(1) for the 'surface' fallback.
 */
export function rayReuseResolveWgsl(inverted: boolean, fallbackWgsl: string): string {
  return /* wgsl */ `
${PARAMS_WGSL}
${commonWgsl(inverted)}
@group(0) @binding(1) var t_depth_hierarchy: texture_2d<f32>;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var t_roughness: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> rayRecords: array<vec4u>;
@group(0) @binding(5) var<storage, read> tileList: array<u32>;
@group(0) @binding(6) var<storage, read> rayCounter: array<u32, 4>;
@group(0) @binding(7) var o_radiance: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var o_hit: texture_storage_2d<r32float, write>;
@group(0) @binding(9) var o_confidence: texture_storage_2d<r32float, write>;
${fallbackWgsl}

const M_PI: f32 = 3.14159265358979;
const GOLDEN_ANGLE: f32 = 2.39996323;

fn octDecode(e: vec2f) -> vec3f {
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n = vec3f(n.xy + select(vec2f(t), vec2f(-t), n.xy >= vec2f(0.0)), n.z);
  return normalize(n);
}
fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn loadWorldSpaceNormal(p: vec2i) -> vec3f {
  return normalize(P.normalsUnpackMul * textureLoad(t_normal, p, 0).xyz + P.normalsUnpackAdd);
}
fn worldPosition(p: vec2i, z: f32) -> vec3f {
  let v = screenSpaceToViewSpace(vec3f((vec2f(p) + 0.5) * P.inverseRenderSize, z));
  return (P.invView * vec4f(v, 1.0)).xyz;
}
fn isSurface(z: f32) -> bool { return ${inverted ? 'z > FAR_PLANE' : 'z < FAR_PLANE'}; }

struct RayRecord { value: vec3f, confidence: f32, dir: vec3f, t: f32, valid: bool, miss: bool };
fn loadRecord(p: vec2i) -> RayRecord {
  let e = rayRecords[u32(p.y) * P.renderSize.x + u32(p.x)];
  var r: RayRecord;
  r.valid = ((e.w >> 16u) & 0x7fffu) == (P.rayReuseStamp & 0x7fffu);
  let a = unpack2x16float(e.x);
  let b = unpack2x16float(e.y);
  r.value = vec3f(a, b.x);
  r.confidence = b.y;
  r.dir = octDecode(unpack2x16snorm(e.z));
  r.t = unpack2x16float(e.w & 0xffffu).x;
  r.miss = (e.w >> 31u) != 0u;
  return r;
}
// The pixel of q's quad that classify gives the quad's ray (isBaseRay): even-even for spq 1, the
// diagonal pair for spq 2, every pixel for spq 4.
fn tracedPixel(q: vec2i) -> vec2i {
  switch (P.samplesPerQuad) {
    case 1u: { return q & vec2i(~1); }
    case 2u: { return select(q ^ vec2i(1, 0), q, (q.x & 1) == (q.y & 1)); }
    default: { return q; }
  }
}
// GGX (alpha = linear roughness, as the tracer samples it), separable Smith.
fn ggxD(a2: f32, NdotH: f32) -> f32 { let d = NdotH * NdotH * (a2 - 1.0) + 1.0; return a2 / (M_PI * d * d); }
fn smithG1(a2: f32, NdotX: f32) -> f32 { return 2.0 * NdotX / (NdotX + sqrt(a2 + (1.0 - a2) * NdotX * NdotX)); }
// Heitz 2018's visible-normal pdf of the reflected L (FFX's sampleGGXVNDF): G1(V) D(h) / (4 N.V).
fn vndfPdf(N: vec3f, V: vec3f, L: vec3f, a: f32) -> f32 {
  let NdotV = max(dot(N, V), 1e-4);
  let h = normalize(V + L);
  let a2 = a * a;
  return smithG1(a2, NdotV) * ggxD(a2, max(dot(N, h), 0.0)) / (4.0 * NdotV);
}
// This pixel's specular BRDF x cos without Fresnel (the split sum's DFG comes after the denoiser): D G2 / (4 N.V).
fn brdfCos(N: vec3f, V: vec3f, L: vec3f, a: f32) -> f32 {
  let NdotV = max(dot(N, V), 1e-4);
  let NdotL = max(dot(N, L), 0.0);
  let h = normalize(V + L);
  let a2 = a * a;
  return ggxD(a2, max(dot(N, h), 0.0)) * smithG1(a2, NdotV) * smithG1(a2, NdotL) / (4.0 * NdotV);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wg: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let tile = wg.y * nwg.x + wg.x; // 2-D indirect groups (D601)
  if (tile >= rayCounter[3]) { return; }
  let origin = tileList[tile];
  let c = vec2u(origin & 0xffffu, origin >> 16u) + lid.xy;
  if (any(c >= P.renderSize)) { return; }
  let p = vec2i(c);
  let alpha = textureLoad(t_roughness, p, 0).x;
  // mirrors trace every pixel; rough pixels took the fallback in classify
  if (!isGlossyReflection(alpha) || isMirrorReflection(alpha)) { return; }
  let z = textureLoad(t_depth_hierarchy, p, 0).x;
  if (!isSurface(z)) { return; }
  let traced_misses = (P.rayReuseFlags & 2u) != 0u;
  let mix_sources = (P.rayReuseFlags & 4u) != 0u;
  let own = loadRecord(p);
  // clamped: at spq 2 the right column of an odd width has its partner at x = W (D5046)
  let last = vec2i(P.renderSize) - 1;
  let base_px = min(tracedPixel(p), last);
  let base = loadRecord(base_px);
  // A ray-traced pass overwrites the miss list's pixels and their quad copies: leave them to it (D5043).
  if (traced_misses) {
    if (own.valid && own.miss) { return; }
    if (!own.valid && base.valid && base.miss) { return; }
  }
  // The pixel's hit source (D3660, D5047): its own ray's, else the ray the copy would give it. Only
  // rays of the same source are reused (a hit's confidence stays one ray's thickness confidence, which
  // the three composite's depth-aware blend reads, D2400); unknown (no own or quad ray) takes any.
  let known_source = !mix_sources && (own.valid || base.valid);
  let own_hit = select(base.confidence > 0.0, own.confidence > 0.0, own.valid);
  let X = worldPosition(p, z);
  let N = loadWorldSpaceNormal(p);
  let cam = P.invView[3].xyz;
  let view_distance = length(cam - X);
  let V = (cam - X) / max(view_distance, 1e-6);
  var sum_w = 0.0;
  var sum_value = vec3f(0.0);
  var sum_confidence = 0.0;
  var sum_hit_w = 0.0;
  var sum_t = 0.0;
  var sum_length = 0.0;
  // W72 (D5023): with mirrorBiasCompensate the rays were sampled at alpha x sampleAlphaScale (sqrt(1 - f))
  // and each ray's value already carries the cone / lobe filter's alpha x sqrt(f). The target lobe is the
  // sample's too, so the resolve doesn't re-widen: its spread plus the filters' adds up to alpha. Both
  // scales are exactly 1 without compensation.
  let alpha_s = alpha * P.sampleAlphaScale;
  // The pixel's own ray: w = brdfCos / pdf = G1(L).
  if (own.valid && dot(N, own.dir) > 0.0) {
    let w = brdfCos(N, V, own.dir, alpha_s) / max(vndfPdf(N, V, own.dir, alpha_s), 1e-12);
    sum_w += w; sum_value += w * own.value; sum_confidence += w * own.confidence;
    sum_length += w * own.t;
    if (own.confidence > 0.0) { sum_hit_w += w * own.confidence; sum_t += w * own.confidence * own.t; }
  }
  // Neighbours: the quad's own ray first, then rayReuseTaps on a golden-angle disk of radius
  // rayReuseRadius x sat(5 r) (Diligent's 4 sat(5 r), r perceptual), rotated per pixel and frame,
  // each snapped to the traced pixel of its quad.
  let radius = P.rayReuseRadius * saturate(5.0 * sqrt(alpha));
  // 'frame': re-rotated every frame (the error moves); 'pixel' (flag bit 3): fixed per pixel (D5046)
  let frame_seed = select(P.frameIndex * 2654435769u, 0u, (P.rayReuseFlags & 8u) != 0u);
  let rotation = f32(pcg(c.x + c.y * 65521u + frame_seed) >> 8u) * (2.0 * M_PI / 16777216.0);
  // Below 1.5 px (perceptual r < 0.075 at radius 4) only the own quad: the taps would land on the next
  // quads and widen a near-mirror's reflection (W73 phase 2, line spread at r 0.05: x1.29 -> x1.55).
  let taps = select(0u, min(P.rayReuseTaps, 8u), radius >= 1.5);
  var seen: array<vec2i, 9>;
  var n_seen = 0u;
  for (var i = 0u; i <= taps; i++) {
    var q = base_px;
    if (i > 0u) {
      let k = f32(i - 1u);
      let r = radius * sqrt((k + 0.5) / f32(taps));
      let th = k * GOLDEN_ANGLE + rotation;
      q = min(tracedPixel(clamp(p + vec2i(round(r * vec2f(cos(th), sin(th)))), vec2i(0), last)), last);
    }
    if (all(q == p)) { continue; }
    var dup = false;
    for (var j = 0u; j < n_seen; j++) { if (all(seen[j] == q)) { dup = true; } }
    if (dup) { continue; }
    seen[n_seen] = q;
    n_seen++;
    let rec = loadRecord(q);
    if (!rec.valid || (traced_misses && rec.miss)) { continue; }
    if (known_source && (rec.confidence > 0.0) != own_hit) { continue; }
    let aq = textureLoad(t_roughness, q, 0).x;
    // mirrors (delta pdf) and rough px (no ray: a stale record after the stamp wraps) are not reused
    if (isMirrorReflection(aq) || !isGlossyReflection(aq)) { continue; }
    let zq = textureLoad(t_depth_hierarchy, q, 0).x;
    if (!isSurface(zq)) { continue; }
    // the same surface: normals within ~25 degrees, within 2 % of the view distance of this pixel's plane (D5042)
    let Nq = loadWorldSpaceNormal(q);
    if (dot(N, Nq) < 0.9) { continue; }
    let Xq = worldPosition(q, zq);
    if (abs(dot(N, Xq - X)) > 0.02 * view_distance) { continue; }
    // SSSR 2015: the direction from this pixel to the neighbour's hit (misses: the ray's direction)
    var L = rec.dir;
    var t = rec.t; // a miss: the neighbour's own ray length
    if (rec.confidence > 0.0) {
      let H = Xq + rec.dir * rec.t;
      t = length(H - X);
      L = (H - X) / max(t, 1e-6);
    }
    if (dot(N, L) <= 0.0) { continue; }
    let pdf = vndfPdf(Nq, normalize(cam - Xq), rec.dir, aq * P.sampleAlphaScale);
    if (!(pdf > 0.0)) { continue; }
    let w = brdfCos(N, V, L, alpha_s) / pdf;
    if (!(w > 0.0) || w > 3.0e38) { continue; }
    sum_w += w; sum_value += w * rec.value; sum_confidence += w * rec.confidence;
    sum_length += w * t;
    if (rec.confidence > 0.0) { sum_hit_w += w * rec.confidence; sum_t += w * rec.confidence * t; }
  }
  if (!(sum_w > 0.0)) { return; } // nothing usable: keep the quad copy
  let confidence = clamp(sum_confidence / sum_w, 0.0, 1.0);
  var radiance = sum_value / sum_w;
  if (P.fallbackRoughnessSurface != 0u && confidence < 1.0) {
    // this pixel's own rough-pixel lookup for the rest (as intersect's storeRadianceSurface)
    radiance += (1.0 - confidence) * sampleRadianceFallback(probeLookupOrigin(X, N, viewDistanceOf(X)), reflect(-V, N), sqrt(alpha));
  }
  let hit_distance = select(0.0, sum_t / sum_hit_w, sum_hit_w > 0.0);
  // w = world ray length (FFX's layout): re-derived to the hits, the rays' own length for misses (D5045)
  textureStore(o_radiance, c, vec4f(radiance, sum_length / sum_w));
  textureStore(o_hit, c, vec4f(hit_distance));
  textureStore(o_confidence, c, vec4f(confidence));
}
`;
}
