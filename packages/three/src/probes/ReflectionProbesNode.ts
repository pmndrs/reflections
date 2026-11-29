// Environment radiance from a baked ReflectionProbes set: a thin TSL wrapper over the core probe
// lookup (packages/core/src/probes/lookup.ts, SPEC phase 2). The lookup itself (influence weights,
// priority, blending, box projection, roughness-to-mip mapping, environment fallback, and the
// optional dominant direction and re-fit) is core WGSL, called through `wgslFn`; this node only
// gathers its inputs from three (the material's fragment, reflection vector and roughness, or
// explicit ones), packs the volume table from the ReflectionProbe objects, and binds three's textures.
//
// Port of ReflectionProbesNode.js from three.js PR #35046 (Ben Houston), same weights, priority,
// projection and capture behaviour as before phase 2. The atlas is a CubeArrayTexture (core layout
// `cube-hw`, bound through `cubeTexture()`, W20) when `probes.bakedLayout` is 'cube-array', else
// three's 2D array of 6 x N layers (stock r187 can't bind cube arrays, D1), layout `cube2d-warp` or
// `cube2d-none` after `probes.bakedSeamFix`; three's cube captures are x-mirrored, so the lookup
// mirrors x (`mirrorX`).
//
// Two ways in, two outputs, one lookup:
//   reflectionProbes( probes )                     scene.environmentNode: every physical material
//                                                  samples at its own fragment, reflection vector and
//                                                  roughness (#35046 as of 2026-10-16 to 10-22).
//   sampleReflectionProbes( probes, P, dir, rough ) any world position, direction and roughness, in
//                                                  any shader: a traced ray's miss, a full-screen
//                                                  composite, a hit point (not in #35046).
//   reflectionProbesLocal( probes ) and            the same lookups with the coverage output of
//   sampleReflectionProbesLocal( ... )             #35046 head (77bbaaaa05): vec4( conditional probe
//                                                  radiance, coverage ), no environment fallback.
// Extra lookup options (each off by default, see ProbeLookupOptions): the shading `normal` (Lagarde's
// dominant direction), `ao` (Lagarde's specular occlusion), `frameIrradiance` (the re-fit); and two
// that default to the set's own setting, so a material and the composite agree: `distanceRoughness`
// (on by default) and `roughnessLerp` (off) (Lagarde's SSR-to-probe seam techniques, D53). With
// distance roughness on, the lookup is no longer #35046's (D2700).
//
// Probes of several resolutions (D4700) live in one atlas each (`probes.textures`); the node binds
// them all and compiles each volume's sample against its own atlas (its atlas is fixed per bake, so
// the unrolled lookup names it: no branch). A set at one resolution compiles the lookup it always did.
//
// The volume table is a storage buffer (one per probe set, shared by its nodes) written with
// queue.writeBuffer before every render (updateBefore), not a uniform in a per-object group: r186/r187 re-upload per-object uniforms
// only for render objects they see change, so probe moves and `boxProjection` would never reach
// static meshes (D500). A bake that replaces the texture bumps the node (see ReflectionProbes.bake),
// and the texture id is in the cache key, so every render object rebinds (D501).

import * as THREE from 'three/webgpu';
import { bool, cameraPosition, code, cubeTexture, float, mat4, materialEnvRotation, nodeObject, normalWorld, positionWorld, reflectVector, roughness as materialRoughness, sampler, storage, texture, vec3, vec4, wgslFn } from 'three/tsl';
import {
  PROBE_HEADER_ROWS, PROBE_ROWS_PER_VOLUME, createProbeLayout, packProbeTable, probeLookupFunctionWgsl, probeLookupIncludeChunks, probeLookupPairFunctionWgsl, probeProxyShareFunctionWgsl,
  probeIrradianceRow, probeTableRows, type ProbeLayout, type ProbeLodMapping, type ProbeLookupOptions as CoreLookupOptions, type ProbeVolume,
} from '@pmndrs/reflections-core';
import { PROBE_LOOKUP_EXPERIMENT } from '@pmndrs/reflections-core/probes/lookup';
import { probeOrigin, probeWorldOffset, probeWorldRotation, probeWorldScale, registerBounceLookup, type ReflectionProbes } from './ReflectionProbes';
import { watchTextureLimits } from './stageLimits';
import { cubeArraySupported } from '../compat/cubeArray';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any; // TSL's node typings are too strict for hand-written shader maths

const _p = new THREE.Vector3(), _o = new THREE.Vector3(), _s = new THREE.Vector3(), _q = new THREE.Quaternion(), _qi = new THREE.Quaternion();

/** Explicit lookup inputs (see {@link sampleReflectionProbes}); absent, the material provides them. */
export interface ProbeLookupInputs { position: N; direction: N; roughness: N }

/**
 * Options of {@link ReflectionProbesNode}: #35046's `{ position, direction, roughness }` (each
 * optional; a missing one comes from the material) plus `coverage` and the phase 2 lookup options.
 */
export interface ProbeLookupOptions {
  position?: N;
  direction?: N;
  roughness?: N;
  /**
   * Output `vec4( conditional probe radiance, coverage )` with no environment fallback, like
   * #35046 head, instead of `vec3` radiance with the environment for the uncovered rest. Default false.
   */
  coverage?: boolean;
  /**
   * World shading normal. Given, the lookup bends the direction to Lagarde's specular dominant
   * direction, `mix( N, R, s * ( sqrt( s ) + a ) )`, s = 1 - a, a = roughness² (D57). Leave it out on
   * the material path: three already bends its reflection vector toward the normal by roughness⁴.
   */
  normal?: N;
  /**
   * Ambient occlusion in [0, 1]: scales the result (rgb only for the coverage form) by Lagarde's
   * specular occlusion `saturate( pow( NdotV + ao, exp2( -16 a - 1 ) ) - 1 + ao )` (D66). Needs `view`
   * on explicit lookups (the material path uses the camera). Default none.
   */
  ao?: N;
  /** World direction from the surface to the eye, for `ao` on explicit lookups. Default: from the camera. */
  view?: N;
  /**
   * The frame's irradiance at the surface (a vec3 node, e.g. from three's LightProbeGrid): re-fits
   * each probe's radiance by `clamp( frameIrradiance / probeIrradiance( N ), 0, probes.refitClamp )`,
   * with probeIrradiance the probe's L1 SH from its own capture (SPEC "Probe re-fit"). Needs the
   * probes baked with `irradiance: true` (the default). Uses `normal`, or the material's normal.
   * Passing it turns the re-fit on (D803); `refit: false` keeps it off.
   */
  frameIrradiance?: N;
  /**
   * Re-fit by `frameIrradiance` (D803). Default: on when `frameIrradiance` is given, else off (there
   * is nothing to re-fit by). `false` keeps the lookup plain while still passing a frame irradiance.
   */
  refit?: boolean;
  /**
   * Lagarde 2014's distance-based roughness on box-projected probes (D53): sharp near the projection
   * box, the set's roughness from the capture point's distance on. Default: the set's
   * {@link ReflectionProbes.distanceRoughness}. Override it on a material only together with the
   * composite's lookup, or lit and composite disagree.
   */
  distanceRoughness?: boolean;
  /**
   * Lagarde 2014's lerp of the box-projected direction back toward the unprojected one by roughness
   * (D53). Default: the set's {@link ReflectionProbes.roughnessLerp}.
   */
  roughnessLerp?: boolean;
  /**
   * Roughness to mip ('alpha' or three r187's 'r187', D101). Default: the set's
   * {@link ReflectionProbes.lodMapping} ('alpha').
   */
  lodMapping?: ProbeLodMapping;
}

// One wgslFn per lookup variant and one code node per include chunk, shared by every node and
// material: three emits a CodeNode once per shader only when it is the same node instance. The
// chunks (the layout's own code, keyed by its prefix, and core's shared helpers) don't collide, so
// a material can sample probe sets of different layouts, e.g. a cube array and a 2D array (D805).
const _chunks = new Map<string, N>();
const _lookups = new Map<string, { fn: N; includes: N[] }>();
function includesFor(layout: ProbeLayout): N[] {
  return probeLookupIncludeChunks({ layout }).map((c) => {
    // keyed by the code itself: the key names it, the code tells layouts of different maxLod apart
    let node = _chunks.get(c.wgsl);
    if (!node) _chunks.set(c.wgsl, (node = code(c.wgsl) as N));
    return node;
  });
}
function lookupFor(options: CoreLookupOptions, pair = false): { fn: N; includes: N[] } {
  const includes = includesFor(options.layout);
  const layoutKey = `${options.layout.id}:${options.layout.mipLevelCount}`;
  const atlasKey = (options.atlases ?? 1) > 1 ? `:${options.atlases}:${options.volumeAtlases?.join(',') ?? '-'}` : '';
  // the one-walk pair (W109, T41) or the single lookup
  const wgsl = pair ? probeLookupPairFunctionWgsl : probeLookupFunctionWgsl;
  // keyed by the generated code too (W63): what the options compile to is what the variant is
  const key = `${layoutKey}:${options.lodMapping}:${options.dominantDirection === true}:${options.refit === true}:${options.distanceRoughness === true}:${options.roughnessLerp === true}:${options.count ?? -1}${atlasKey}:${wgsl({ ...options, mirrorX: true }, 'k')}`;
  let entry = _lookups.get(key);
  if (!entry) {
    // a name per variant: a shader holding two variants (two sets, or two lookups of one) would
    // otherwise see three rename one with a warning
    entry = { fn: wgslFn(wgsl({ ...options, mirrorX: true }, `probesLookup${pair ? 'Pair' : ''}${_lookups.size}`), includes) as N, includes };
    _lookups.set(key, entry);
  }
  return entry;
}

/**
 * Which of EnvironmentNode's lookups a material-path setup is (W109, T41). r187's EnvironmentNode looks
 * the environment node up in a radiance context (`getUV`: the bent reflection vector, `getTextureLevel`:
 * the material's `roughness`) and an irradiance context (`getUV`: `normalWorld`, level 1), each in its
 * own isolate; clear coat and retro-reflection add more radiance-like contexts.
 */
function contextRole(direction: N, level: N): 'radiance' | 'irradiance' | null {
  if (level === materialRoughness) return 'radiance';
  if (direction === normalWorld && level?.isConstNode === true && level.value === 1) return 'irradiance';
  return null;
}

/**
 * One volume walk for a material's radiance and irradiance lookups (W109, T41): the radiance context's
 * setup builds the pair (core `probeLookupPairFunctionWgsl`, both lookups' inputs) once per shader and
 * returns column 0; the irradiance context's returns column 1 of the same value. The value is a global
 * var node, so the isolate that builds second reads the first one's variable instead of rebuilding it.
 * `irradiance` set first (an irradiance context before any radiance one): that one looked up on its
 * own, so the radiance doesn't pair either.
 */
interface LookupPair { value: N | null; irradiance: boolean }

/**
 * One volume table per probe set, shared by every node that samples it (a material, a composite with
 * several lookups): one storage binding per set, one upload per render.
 */
interface SetTable { attribute: THREE.StorageBufferAttribute; node: N; rows: number; renderId: number; irradianceVersion: number; version: number; buffer: GPUBuffer | null; packed: Float32Array<ArrayBuffer> }

/**
 * Bench only (W109, T43; not exported from the package index): how often the nodes' tables were checked
 * (once per render per set), packed and uploaded, and the bytes uploaded. `always` packs and uploads on
 * every check, as before T43.
 */
export const probeTableStats = { checks: 0, packs: 0, bytes: 0, always: false };
const _tables = new WeakMap<ReflectionProbes, SetTable>();
function tableFor(probes: ReflectionProbes): SetTable {
  const count = probes.bakedProbes.length;
  const rows = probeTableRows(count, count + 1);
  let t = _tables.get(probes);
  if (t === undefined || t.rows !== rows) {
    const attribute = new THREE.StorageBufferAttribute(new Float32Array(rows * 4), 4);
    t = { attribute, node: storage(attribute, 'vec4', rows).toReadOnly(), rows, renderId: -1, irradianceVersion: -1, version: -1, buffer: null, packed: new Float32Array((PROBE_HEADER_ROWS + count * PROBE_ROWS_PER_VOLUME) * 4) };
    _tables.set(probes, t);
  }
  return t;
}

/**
 * The volumes of the last bake, in lookup order (smallest first, slot = index), as core's table
 * wants them: world centre, half size, projection box and offset, capture origin, the set's
 * `boxProjection`, and for an `oriented` probe its world rotation (T23: sizes and the projection
 * offset in the probe's frame). For engines or passes that bind the probe atlas themselves (the trace
 * hit shading, D2900); see {@link packReflectionProbesTable} for the whole table.
 */
export function reflectionProbeVolumes(probes: ReflectionProbes): ProbeVolume[] {
  return probes.bakedProbes.map((probe, i) => {
    probe.getWorldPosition(_p);
    probeOrigin(probe, _o);
    probeWorldScale(probe, _s);
    const half = probe.influenceSize.clone().multiply(_s).multiplyScalar(0.5);
    const projection = (probe.projectionSize ?? probe.influenceSize).clone().multiply(_s);
    // oriented (T23): the offset through the world matrix, back into the box's frame (a mirrored axis keeps its side)
    const oriented = probe.oriented === true;
    if (oriented) probeWorldRotation(probe, _q);
    const offset = oriented ? probeWorldOffset(probe, probe.projectionOffset, new THREE.Vector3()).applyQuaternion(_qi.copy(_q).invert()) : probe.projectionOffset.clone().multiply(_s);
    // its atlas and the slot within it (D4700; one atlas: slot = index)
    return {
      slot: probes.bakedSlots[i] ?? i, atlas: probes.bakedAtlases[i] ?? 0,
      center: [_p.x, _p.y, _p.z], halfSize: [half.x, half.y, half.z], fade: probe.blendDistance,
      projectionSize: [projection.x, projection.y, projection.z], projectionOffset: [offset.x, offset.y, offset.z],
      origin: [_o.x, _o.y, _o.z], boxProjection: probes.boxProjection,
      ...(oriented ? { rotation: [_q.x, _q.y, _q.z, _q.w] as const } : {}),
    };
  });
}

/** Whether any probe of the last bake is `oriented` (T23): the lookups compile the oriented-box path only then. @internal also the RT hit shading's */
export function orientedSignature(probes: ReflectionProbes): boolean {
  return probes.bakedProbes.some((p) => p.oriented === true);
}

/** Options of {@link packReflectionProbesTable}. */
export interface PackReflectionProbesTableOptions {
  /**
   * Which atlases the pass binds (D4700). 'primary' (default): only `probes.texture`, for a lookup
   * compiled for one atlas: volumes that live in another atlas (probes of another resolution) are
   * packed with zero weight, so they fall through to the next volume or the environment. 'all': every
   * one of `probes.textures`, for a lookup compiled with `atlases: probes.textures.length` (header
   * rows 2 / 3 and each volume's atlas filled). Both are the same table for a one-atlas set.
   */
  atlases?: 'primary' | 'all';
}

/**
 * The set's volume table as the probe node packs it (core `packProbeTable`: header, then
 * {@link reflectionProbeVolumes}), for a pass that owns its own table buffer. `enabled` is off while
 * the set is capturing, so captures see only the environment, as the node's lookups do. The
 * irradiance rows (the re-fit's L1 SH, `probes.irradiance`) are not included: copy them to
 * `probeIrradianceRow(count) * 16` bytes if the lookup re-fits. Reuses `target` when it is large enough.
 * A set with probes of several resolutions has several atlases: see {@link PackReflectionProbesTableOptions.atlases}.
 */
export function packReflectionProbesTable(probes: ReflectionProbes, target?: Float32Array<ArrayBuffer>, options: PackReflectionProbesTableOptions = {}): Float32Array<ArrayBuffer> {
  const count = probes.bakedProbes.length;
  const all = options.atlases === 'all' && probes.textures.length > 1;
  let volumes = reflectionProbeVolumes(probes);
  // a one-atlas lookup can't reach the other atlases: those volumes take no weight there
  if (!all && probes.textures.length > 1) volumes = volumes.map((v) => ((v.atlas ?? 0) === 0 ? v : { ...v, atlas: 0, slot: 0, halfSize: [-1, -1, -1] as const }));
  return packProbeTable({
    maxLod: probes.texture!.mipmaps.length - 1, enabled: !probes.capturing, environmentSlot: probes.bakedEnvironmentSlot,
    irradianceRow: probeIrradianceRow(count), refitClamp: probes.refitClamp, capacity: count,
    ...(all ? { atlases: probeAtlasTable(probes) } : {}),
  }, volumes, target);
}

/** Header rows 2 / 3 of a multi-atlas set: each atlas's last mip and first irradiance slot (D4700). */
function probeAtlasTable(probes: ReflectionProbes) {
  let base = 0;
  return probes.textures.map((t, a) => {
    const n = a === 0 ? probes.bakedEnvironmentSlot + 1 : probes.bakedAtlases.filter((x) => x === a).length;
    const row = { maxLod: t.mipmaps.length - 1, irradianceBase: base };
    base += n;
    return row;
  });
}

/**
 * Checks the set's table once per render (`renderId`, -1: always) and, when the set's
 * {@link ReflectionProbes.updateVersion} moved (T43: a probe or the set changed, a bake, a capture
 * starting or ending), packs it (core packProbeTable) and uploads it with queue.writeBuffer; copies the
 * bake's L1 SH into the irradiance rows when it changed. Returns three's buffer (null: not made yet).
 */
function writeTable(probes: ReflectionProbes, t: SetTable, renderer: THREE.WebGPURenderer, renderId: number): GPUBuffer | null {
  if (renderId !== -1) {
    if (t.renderId === renderId) return t.buffer;
    t.renderId = renderId;
  }
  probeTableStats.checks++;
  const count = probes.bakedProbes.length;
  const version = probes.updateVersion();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const backend = renderer.backend as any;
  const buffer: GPUBuffer | undefined = backend.get(t.attribute).buffer;
  const repack = version !== t.version || probeTableStats.always;
  if (repack) {
    // captures see only the environment, so baking doesn't feed back into itself
    t.packed = packReflectionProbesTable(probes, t.packed, { atlases: 'all' });
    t.version = version;
    probeTableStats.packs++;
  }
  if (buffer === undefined) {
    // not created yet: three uploads the array when it first binds the table
    (t.attribute.array as Float32Array).set(t.packed);
    return null;
  }
  const device: GPUDevice = backend.device;
  // a buffer three made (or remade) since the last upload holds the array: write it, and the irradiance rows, once
  const fresh = buffer !== t.buffer;
  if (fresh) { t.buffer = buffer; t.irradianceVersion = -1; }
  if (repack || fresh) { device.queue.writeBuffer(buffer, 0, t.packed); probeTableStats.bytes += t.packed.byteLength; }
  const irradiance = probes.irradiance;
  if (irradiance !== null && probes.irradianceVersion !== t.irradianceVersion) {
    const offset = probeIrradianceRow(count) * 16;
    const encoder = device.createCommandEncoder({ label: 'ReflectionProbes.table.irradiance' });
    encoder.copyBufferToBuffer(irradiance, 0, buffer, offset, Math.min(irradiance.size, buffer.size - offset));
    device.queue.submit([encoder.finish()]);
    t.irradianceVersion = probes.irradianceVersion;
  }
  return buffer;
}

/**
 * The set's volume table as the probe nodes bind it (T79, W113), checked now and packed and uploaded
 * only if the set moved, for a pass outside three's node graph that reads the same table (the RT hit
 * shading): same rows and packing (every atlas, the irradiance rows included). Null until three has
 * made the buffer (no lookup has bound the set yet); three remakes it when the probe count changes,
 * so compare it with the one bound last. @internal
 */
export function reflectionProbesTableBuffer(probes: ReflectionProbes, renderer: THREE.WebGPURenderer): GPUBuffer | null {
  return writeTable(probes, tableFor(probes), renderer, -1);
}

/** The atlas layout three's bake writes (`cube-hw` for a cube array; for a 2D array the seam fix picks the variant). */
export function probeLayoutFor(probes: ReflectionProbes): ProbeLayout {
  const tex = probes.texture!;
  const id = probes.bakedLayout === 'cube-array' ? 'cube-hw' : probes.bakedSeamFix === 'warp' ? 'cube2d-warp' : 'cube2d-none';
  return createProbeLayout(id, { maxLod: tex.mipmaps.length - 1 });
}

/**
 * Atlas texture nodes per set (and storage), shared by every lookup of the set. three binds one
 * texture node once per shader, so a shader that looks the set up more than once (the composite:
 * radiance with the environment, and coverage) costs one sampled texture per atlas, not one per
 * atlas per lookup (D4900; with its own nodes the composite bound each atlas twice, 18 textures
 * for Sponza's three-size set, past WebGPU's default 16).
 */
const sharedAtlasNodes = new WeakMap<ReflectionProbes, { storage: string; nodes: N[] }>();

/** The texture node a lookup binds atlas `k` with: `cubeTexture()` for a cube array (cube-array view), else `texture()`. Shared per set (D4900). */
function atlasNode(probes: ReflectionProbes, k = 0): N {
  let shared = sharedAtlasNodes.get(probes);
  if (shared === undefined || shared.storage !== probes.bakedLayout) sharedAtlasNodes.set(probes, (shared = { storage: probes.bakedLayout, nodes: [] }));
  const tex = probes.textures[k] ?? probes.texture!;
  let node: N = shared.nodes[k];
  if (node !== undefined) { node.value = tex; return node; }
  // an explicit (unused) uv: the default, reflectVector, needs a camera, which compute shaders lack
  node = probes.bakedLayout === 'cube-array' ? cubeTexture(tex as N, vec3(0, 0, 1)) : texture(tex);
  node.mergeable = false;
  shared.nodes[k] = node;
  return node;
}

/** The atlas count and, with several, each baked volume's atlas: what a lookup compiles in (D4700). @internal also the RT hit shading's key (D4702) */
export function atlasSignature(probes: ReflectionProbes): string {
  return probes.textures.length > 1 ? `${probes.textures.length}:${probes.bakedAtlases.join(',')}` : '1';
}

/** The lookup's atlas options (D4700): none for one atlas, else the count and each volume's atlas. @internal also the RT hit shading's (D4702) */
export function atlasOptions(probes: ReflectionProbes) {
  const n = probes.textures.length;
  return n > 1 ? { atlases: n, volumeAtlases: probes.bakedAtlases } : {};
}

/** Box-projected direction (Lagarde's BPCEM, the guarded form from #35046), core's `pr_parallax`. */
export const parallaxCorrect = (P: N, dir: N, boxSize: N, boxPos: N, origin: N): N => {
  const { includes } = lookupFor({ layout: createProbeLayout('cube2d-warp', { maxLod: 4 }) });
  return (wgslFn('fn probesParallax(P: vec3f, dir: vec3f, boxSize: vec3f, boxPos: vec3f, origin: vec3f) -> vec3f { return pr_parallax(P, dir, boxSize, boxPos, origin); }', includes) as N)({ P, dir, boxSize, boxPos, origin });
};

/**
 * Cube face and face uv of a direction, by WebGPU's cube face rules, in three's cube convention
 * (x mirrored, as CubeTextureNode samples): vec3( u, v, face ). Core's `pl_cubeFaceUV`.
 */
export const cubeFaceUV = (dir: N): N => {
  const { includes } = lookupFor({ layout: createProbeLayout('cube2d-warp', { maxLod: 4 }) });
  return (wgslFn('fn probesCubeFaceUV(dir: vec3f) -> vec3f { return pl_cubeFaceUV(vec3f(-dir.x, dir.y, dir.z)); }', includes) as N)({ dir });
};

/**
 * Radiance from a baked {@link ReflectionProbes} set. Without inputs it is an environment node:
 * assign it to `scene.environmentNode`. With inputs it samples at the given world position,
 * direction and roughness (see {@link sampleReflectionProbes}). With `coverage: true` it returns
 * `vec4( radiance, coverage )` without environment fallback (see {@link reflectionProbesLocal}).
 * Bake the probes before creating it.
 */
export class ReflectionProbesNode extends THREE.Node {
  static get type() { return 'ReflectionProbesNode'; }
  readonly probes: ReflectionProbes;
  protected array: N;
  /** Atlases 1.. of a set with probes of several resolutions (D4700); `array` is atlas 0. */
  protected arrays: N[] = [];
  /** {@link atlasSignature} of the compiled lookup. */
  private atlases = '1';
  /** {@link orientedSignature} of the compiled lookup (T23). */
  private oriented = false;
  /** Explicit lookup inputs; null ones come from the material (environment node). */
  readonly positionNode: N = null;
  readonly directionNode: N = null;
  readonly roughnessNode: N = null;
  readonly normalNode: N = null;
  readonly aoNode: N = null;
  readonly viewNode: N = null;
  readonly frameIrradianceNode: N = null;
  /** The explicit `refit` option; undefined: on exactly when `frameIrradianceNode` is set. */
  readonly refit: boolean | undefined;
  /** Whether the output is `vec4( radiance, coverage )` without environment fallback. */
  readonly coverage: boolean;
  /** The lookup's own `distanceRoughness` / `roughnessLerp`; undefined: the set's. */
  readonly distanceRoughness: boolean | undefined;
  readonly roughnessLerp: boolean | undefined;
  /** The lookup's own `lodMapping`; undefined: the set's. */
  readonly lodMapping: ProbeLodMapping | undefined;
  private table: SetTable | null = null;
  private renderer: THREE.WebGPURenderer | null = null;
  private volumes = 0;
  private seamFix = 'warp';
  private storage = 'cube2d';
  /** Per shader being built: its radiance / irradiance pair (W109, T41). */
  private pairs = new WeakMap<object, LookupPair>();

  constructor(probes: ReflectionProbes, options: ProbeLookupOptions | null = null) {
    super(options?.coverage === true ? 'vec4' : 'vec3');
    if (!probes.texture) throw new Error('ReflectionProbesNode: bake the probes first.');
    this.probes = probes;
    this.coverage = options?.coverage === true;
    this.distanceRoughness = options?.distanceRoughness;
    this.roughnessLerp = options?.roughnessLerp;
    this.lodMapping = options?.lodMapping;
    this.refit = options?.refit;
    if (options) {
      if (options.position != null) this.positionNode = nodeObject(options.position);
      if (options.direction != null) this.directionNode = nodeObject(options.direction);
      if (options.roughness != null) this.roughnessNode = nodeObject(options.roughness);
      if (options.normal != null) this.normalNode = nodeObject(options.normal);
      if (options.ao != null) this.aoNode = nodeObject(options.ao);
      if (options.view != null) this.viewNode = nodeObject(options.view);
      if (options.frameIrradiance != null) this.frameIrradianceNode = nodeObject(options.frameIrradiance);
    }
    this.updateBeforeType = THREE.NodeUpdateType.RENDER;
    this.array = atlasNode(probes);
    this.storage = probes.bakedLayout;
    probes.track(this);
  }

  /** Atlas nodes for atlases 1.. (D4700), rebuilt when the storage or count changed. */
  private syncAtlases() {
    const n = this.probes.textures.length;
    while (this.arrays.length > Math.max(0, n - 1)) this.arrays.pop();
    while (this.arrays.length < n - 1) this.arrays.push(atlasNode(this.probes, this.arrays.length + 1));
  }

  customCacheKey() {
    // the probe count and the seam handling are compiled into the shader; the node's own id keeps
    // separate probe sets from sharing a program (#35046 6837c32abc); the texture id makes render
    // objects rebind after a bake that replaced the texture
    const probes = this.probes;
    const { distanceRoughness, roughnessLerp, lodMapping } = this.seamOptions();
    // several atlases (D4700): their count, each volume's atlas and their textures too
    const multi = probes.textures.length > 1;
    return THREE.NodeUtils.hash(super.customCacheKey(), probes.bakedProbes.length, probes.bakedSeamFix === 'warp' ? 1 : 0, probes.bakedLayout === 'cube-array' ? 1 : 0, probes.texture?.id ?? 0,
      distanceRoughness ? 1 : 0, roughnessLerp ? 1 : 0, lodMapping === 'r187' ? 1 : 0, orientedSignature(probes) ? 1 : 0,
      ...(multi ? [THREE.NodeUtils.hashString(atlasSignature(probes)), ...probes.textures.map((t) => t.id)] : []));
  }

  /** The set-wide lookup options this lookup uses: its own, else the set's (seam options D53, lod mapping D101). */
  seamOptions() {
    return {
      distanceRoughness: this.distanceRoughness ?? this.probes.distanceRoughness, roughnessLerp: this.roughnessLerp ?? this.probes.roughnessLerp,
      lodMapping: this.lodMapping ?? this.probes.lodMapping,
    };
  }

  updateBefore(frame?: { renderId: number }): undefined {
    const probes = this.probes;
    // another storage needs another texture node (and binding type): rebuild first
    if (probes.bakedLayout !== this.storage) { this.needsUpdate = true; return; }
    // a bake that changes the layout disposes the previous texture, so switch even before a recompile
    this.array.value = probes.texture!;
    for (let k = 0; k < this.arrays.length; k++) if (probes.textures[k + 1]) this.arrays[k].value = probes.textures[k + 1];
    // (a change of the set's seam options bumps its nodes itself: ReflectionProbes.touchUsers)
    if (probes.bakedProbes.length !== this.volumes || probes.bakedSeamFix !== this.seamFix || atlasSignature(probes) !== this.atlases || orientedSignature(probes) !== this.oriented) {
      this.needsUpdate = true;
      return;
    }
    if (this.renderer !== null && this.table !== null) writeTable(probes, this.table, this.renderer, frame?.renderId ?? -1);
  }

  setup(builder: N) {
    const probes = this.probes;
    this.renderer = builder.renderer;
    if (probes.bakedLayout !== this.storage) { this.array = atlasNode(probes); this.arrays = []; this.storage = probes.bakedLayout; }
    this.syncAtlases();
    this.seamFix = probes.bakedSeamFix;
    this.volumes = probes.bakedProbes.length;
    this.atlases = atlasSignature(probes);
    this.oriented = orientedSignature(probes);
    const seam = this.seamOptions();
    this.table = tableFor(probes);
    this.updateBefore();
    // W119 (T56): a cube-array bake on a renderer that no longer binds cube arrays (uninstallCubeArraySupport, then the
    // re-bake its docs ask for) can't be sampled, and the re-bake's own captures compile this lookup before the bake
    // ends: three without the shim declares the atlas as a 2D array against the cube lookup (invalid WGSL). Until the
    // bake swaps the layout (which recompiles), the lookup adds nothing.
    if (probes.bakedLayout === 'cube-array' && !cubeArraySupported(builder.renderer)) return this.coverage ? vec4(0, 0, 0, 0) : vec3(0, 0, 0);
    // the material's own maps + these atlases against the device's per-stage limits, once three has the bindings (T24, D5640)
    watchTextureLimits(builder, probes);

    // missing inputs come from the material: its fragment, reflection vector and roughness
    const { context } = builder;
    const position: N = this.positionNode ?? positionWorld;
    const direction: N = this.directionNode ?? (context.getUV ? context.getUV(this, builder) : reflectVector);
    const level: N = this.roughnessNode ?? (context.getTextureLevel ? context.getTextureLevel(this) : 0);
    const roughness: N = float(level).clamp();
    // re-fit: on with a frame irradiance unless switched off (D803)
    const refit = this.frameIrradianceNode !== null && this.refit !== false;
    const dominant = this.normalNode !== null;
    const normal: N = this.normalNode ?? (refit ? normalWorld : direction);
    // the environment slot is unrotated: the material's direction gets its environment rotation,
    // an explicit direction is looked up as given; core bends the direction first (dominant
    // direction) and rotates the bent one, so volumes and environment agree
    const envRotation: N = this.directionNode === null ? materialEnvRotation : mat4(new THREE.Matrix4());
    // the oriented-box path only when a baked probe is oriented (T23): an axis-aligned set compiles the lookup it always did
    const lookupOptions: CoreLookupOptions = { layout: probeLayoutFor(probes), mirrorX: true, dominantDirection: dominant, refit, ...seam, count: this.volumes, ...atlasOptions(probes), orientedVolumes: this.oriented };
    const extraAtlases: Record<string, N> = {};
    this.arrays.forEach((a, k) => { extraAtlases[`atlas_${k + 1}`] = a; });
    const args = {
      atlas: this.array, ...extraAtlases, samp: sampler(this.array), table: this.table.node, P: vec3(position), envRotation,
      frameIrr: refit ? vec3(this.frameIrradianceNode) : vec3(-1), withEnv: bool(!this.coverage),
    };
    // W109 (T41): a lit material's radiance and irradiance lookups share one volume walk
    const paired = this.pairRole(builder, direction, level);
    let result: N;
    if (paired?.role === 'radiance') {
      // the irradiance context's inputs, as its own setup would build them: N (the normal node, else
      // normalWorld, which is also its direction), normalWorld, level 1
      const value: N = lookupFor(lookupOptions, true).fn({
        ...args, N: vec3(normal), R: vec3(direction), roughness,
        N_1: vec3(this.normalNode ?? normalWorld), R_1: vec3(normalWorld), roughness_1: float(float(1)).clamp(),
      }).toVar();
      // one variable for the shader: the other isolate reads it from the global cache
      value.global = true;
      paired.pair.value = value;
      result = value.element(0);
    } else if (paired?.role === 'irradiance') {
      result = paired.pair.value.element(1);
    } else {
      result = lookupFor(lookupOptions).fn({ ...args, N: vec3(normal), R: vec3(direction), roughness }).toVar();
    }
    if (this.aoNode === null) return this.coverage ? result : result.rgb;
    const { includes } = lookupFor({ layout: probeLayoutFor(probes), mirrorX: true, dominantDirection: dominant, refit });
    const occlusion = wgslFn('fn probesSpecularOcclusion(NdotV: f32, ao: f32, roughness: f32) -> f32 { return probeSpecularOcclusion(NdotV, ao, roughness); }', includes) as N;
    const V: N = this.viewNode ?? cameraPosition.sub(position).normalize();
    const n: N = this.normalNode ?? normalWorld;
    const so: N = occlusion({ NdotV: vec3(n).dot(vec3(V)).clamp(), ao: float(this.aoNode), roughness });
    return this.coverage ? vec4(result.rgb.mul(so), result.a) : result.rgb.mul(so);
  }

  /**
   * Whether this setup is one half of a material's radiance / irradiance pair (W109, T41): the material
   * path (no explicit position, direction or roughness) of a standard / physical material (EnvironmentNode's
   * two contexts) without retro-reflection (whose context reads like the radiance one), the radiance
   * context first, the environment form (not `coverage`). Anything else looks up on its own. `?lookupExp=nopair` (bench) turns it off.
   */
  private pairRole(builder: N, direction: N, level: N): { role: 'radiance' | 'irradiance'; pair: LookupPair } | null {
    if (this.positionNode !== null || this.directionNode !== null || this.roughnessNode !== null) return null;
    // the coverage form (reflectionProbesLocal) divides both lookups by one coverage, which the compiler may turn into one
    // reciprocal: a last-bit difference from two walks, so it keeps its own lookups (the environment form is bit for bit)
    if (this.coverage) return null;
    if (PROBE_LOOKUP_EXPERIMENT.mode.split(',').includes('nopair')) return null;
    const material = builder.material;
    // the builder holds the material as given: a MeshStandardMaterial / MeshPhysicalMaterial is built through its node twin
    const standard = material?.isMeshStandardNodeMaterial === true || material?.isMeshStandardMaterial === true;
    if (!standard || material.useRetroreflection === true || material.retroreflectivity > 0) return null;
    const role = contextRole(direction, level);
    if (role === null) return null;
    const pair = this.pairs.get(builder);
    if (role === 'radiance') {
      // a second radiance-like context, or an irradiance one went first: on its own
      if (pair !== undefined) return null;
      const created: LookupPair = { value: null, irradiance: false };
      this.pairs.set(builder, created);
      return { role, pair: created };
    }
    if (pair === undefined) { this.pairs.set(builder, { value: null, irradiance: true }); return null; }
    if (pair.value === null || pair.irradiance) return null;
    pair.irradiance = true;
    return { role, pair };
  }
}

/** TSL function: environment radiance from a baked probe set, for `scene.environmentNode`. */
export const reflectionProbes = (probes: ReflectionProbes, options: Omit<ProbeLookupOptions, 'position' | 'direction' | 'roughness' | 'coverage'> = {}) =>
  nodeObject(new ReflectionProbesNode(probes, options));
// the lookup a bake's bounce passes install when the scene has none (W122, BakeOptions.bounceLookup)
registerBounceLookup((probes) => reflectionProbes(probes) as never);

/**
 * TSL function: radiance from a baked probe set at world position `position`, along world direction
 * `direction`, prefiltered for `roughness` (0 = mirror, 1 = fully rough). Same influence, blending,
 * priority, box projection and environment fallback as {@link reflectionProbes}, for any shader
 * (a full-screen pass, a traced ray's miss, a hit point). Not in #35046.
 */
export const sampleReflectionProbes = (probes: ReflectionProbes, position: N, direction: N, roughness: N, options: Omit<ProbeLookupOptions, 'position' | 'direction' | 'roughness' | 'coverage'> = {}): N =>
  nodeObject(new ReflectionProbesNode(probes, { ...options, position, direction, roughness }));

/**
 * TSL function: local probe radiance and coverage, without environment fallback (what
 * `reflectionProbes()` returns in #35046 head, 77bbaaaa05). rgb is the probes' radiance normalized
 * by their total weight, a is that weight (0 outside every influence volume and during a bake, 1
 * well inside one). Compose a fallback with the uncovered fraction, e.g.
 * `mix( environment, local.rgb, local.a )`; `scene.environmentNode = local.rgb.mul( local.a )` is
 * #35046's example. Material inputs, like {@link reflectionProbes}.
 */
export const reflectionProbesLocal = (probes: ReflectionProbes, options: Omit<ProbeLookupOptions, 'position' | 'direction' | 'roughness' | 'coverage'> = {}) =>
  nodeObject(new ReflectionProbesNode(probes, { ...options, coverage: true }));

/**
 * TSL function: {@link reflectionProbesLocal} at an explicit world position, direction and roughness,
 * like {@link sampleReflectionProbes}: `vec4( radiance, coverage )`, no environment fallback.
 */
export const sampleReflectionProbesLocal = (probes: ReflectionProbes, position: N, direction: N, roughness: N, options: Omit<ProbeLookupOptions, 'position' | 'direction' | 'roughness' | 'coverage'> = {}): N =>
  nodeObject(new ReflectionProbesNode(probes, { ...options, position, direction, roughness, coverage: true }));

const _proxyFns = new Map<string, N>();
/**
 * The share of a probe set's term at a world position along a direction (volumes by weight, then the
 * environment, as {@link sampleReflectionProbes} blends them) whose box-projected surface lies
 * nearer than `near`, fading to 0 at `far` (core's `probeProxyShareFunctionWgsl`, W22 / D2400). The
 * environment and volumes without box projection are infinitely far. A float node; 0 during a bake.
 */
export class ReflectionProbesProxyNode extends THREE.Node {
  static get type() { return 'ReflectionProbesProxyNode'; }
  readonly probes: ReflectionProbes;
  readonly positionNode: N;
  readonly directionNode: N;
  readonly nearNode: N;
  readonly farNode: N;
  private table: SetTable | null = null;
  private renderer: THREE.WebGPURenderer | null = null;
  private volumes = 0;
  private oriented = false;

  constructor(probes: ReflectionProbes, position: N, direction: N, near: N, far: N) {
    super('float');
    if (!probes.texture) throw new Error('ReflectionProbesProxyNode: bake the probes first.');
    this.probes = probes;
    this.positionNode = nodeObject(position);
    this.directionNode = nodeObject(direction);
    this.nearNode = nodeObject(near);
    this.farNode = nodeObject(far);
    this.updateBeforeType = THREE.NodeUpdateType.RENDER;
    probes.track(this);
  }

  customCacheKey() {
    return THREE.NodeUtils.hash(super.customCacheKey(), this.probes.bakedProbes.length, orientedSignature(this.probes) ? 1 : 0);
  }

  updateBefore(frame?: { renderId: number }): undefined {
    if (this.probes.bakedProbes.length !== this.volumes || orientedSignature(this.probes) !== this.oriented) { this.needsUpdate = true; return; }
    if (this.renderer !== null && this.table !== null) writeTable(this.probes, this.table, this.renderer, frame?.renderId ?? -1);
  }

  setup(builder: N) {
    const probes = this.probes;
    this.renderer = builder.renderer;
    this.volumes = probes.bakedProbes.length;
    this.oriented = orientedSignature(probes);
    this.table = tableFor(probes);
    this.updateBefore();
    const { includes } = lookupFor({ layout: probeLayoutFor(probes) });
    // keyed by the generated code (W63), one name per variant
    const options = { count: this.volumes, orientedVolumes: this.oriented };
    const key = probeProxyShareFunctionWgsl(options, 'k');
    let fn = _proxyFns.get(key);
    if (!fn) _proxyFns.set(key, (fn = wgslFn(probeProxyShareFunctionWgsl(options, `probesProxyShare${_proxyFns.size || ''}`), includes) as N));
    return fn({ table: this.table.node, P: vec3(this.positionNode), dir: vec3(this.directionNode), near: float(this.nearNode), far: float(this.farNode) });
  }
}

/** TSL function: {@link ReflectionProbesProxyNode}. */
export const sampleReflectionProbesProxyShare = (probes: ReflectionProbes, position: N, direction: N, near: N, far: N): N =>
  nodeObject(new ReflectionProbesProxyNode(probes, position, direction, near, far));
