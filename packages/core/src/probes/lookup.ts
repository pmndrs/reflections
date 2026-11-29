// The probe lookup, in WGSL: influence weights, priority, blending, box projection and the
// roughness-to-mip mapping of three.js #35046 (Ben Houston), over any ProbeLayout and the volume
// table of ./table.ts. Engine-free. Two ways to bind it:
//
//   probeLookupWgsl(options)      a module snippet with its own bindings in @group(options.group):
//                                 0 the atlas (layout.textureType), 1 a filtering sampler, 2 the table
//                                 (storage, read). Defines probeRadiance(), probeRadianceWithEnvironment()
//                                 and friends. For raw WebGPU, babylon, pixi: see ProbeSet (./set.ts).
//   probeLookupFunctionWgsl(...)  one function that takes the atlas, sampler and table as parameters
//                                 (`ptr<storage, array<vec4f>, read>`, WGSL's unrestricted pointer
//                                 parameters), for engines that own the bindings: three's adapter calls
//                                 it through `wgslFn`.
//
// Both are the same body (`lookupBody` below); only how a table row is read differs.
//
// Method (#35046, as ported in packages/three before phase 2; D58): volumes are walked in table order.
// Only those the table's volume grid lists in P's cell are visited (W63, D4950; ./table.ts): a volume
// outside the cell has no weight at P, so the result is the full walk's.
// Each takes `clamp(distance inside its influence box / fade) * remaining` of the weight and leaves
// the rest to the next; inside its projection box the direction is box-projected (Lagarde's BPCEM,
// the guarded form of #35046) and sampled from the capture point. An oriented volume (T23, W108: flags
// bit 1, its rotation in row +5) does the box test, the fade and the projection in its own frame (P
// and the direction turned by the inverse rotation; the corrected direction is built back in world
// space, as the captures are); an axis-aligned one runs the code it always did, bit for bit. What is left over goes to the
// environment slot (or, for the coverage form, the radiance is normalized by the weight it got).
// lod: three r187's PMREM mapping `maxLod * r * (2 - r)` (D3), r perceptual roughness, except
// between the sharp mips (both below r = 0.3), where the default 'alpha' mapping blends linearly in
// r^2 (D101, decided 2026-11-11); `lodMapping: 'r187'` keeps r187's mapping everywhere.
//
// Options, each off by default (the re-fit: on when the module gets a frame irradiance provider, D803):
//   dominantDirection  Lagarde 2014's specular dominant direction, mix(N, R, s * (sqrt(s) + a)),
//                      s = 1 - a, a = perceptual^2 (Frostbite's `roughness`), D57. Needs N. The probe
//                      volumes and the environment slot sample the same bent direction (F2).
//   refit              idTech 8 / Lazarov 2013 normalization: each probe's radiance times
//                      clamp(frameIrradiance(P, N) / probeIrradiance(N), 0, refitClamp), with
//                      probeIrradiance the probe's L1 SH (table rows, ./irradiance.ts), D60.
//   distanceRoughness  Lagarde 2014's distance-based roughness (Listing 25), per box-projected volume:
//                      r' = mix(clamp(t / |hit - origin| * r, 0, r), r, r), t the distance from P to
//                      where the ray leaves the projection box, r perceptual (Frostbite's
//                      `linearRoughness`), so the lookup is sharp near contact and the volume's own
//                      roughness from the capture point's distance on (D53).
//   roughnessLerp      Lagarde 2014 Appendix F: the box-projected direction lerped back toward the
//                      unprojected one by r, mix(normalize(corrected), normalize(dir), r) (Frostbite
//                      lerps the unnormalized corrected vector, D2700).
//   probeSpecularOcclusion(NdotV, ao, roughness) is always defined: Lagarde 2014's
//                      saturate(pow(NdotV + ao, exp2(-16 a - 1)) - 1 + ao), a = perceptual^2, D66.
//
// Direction convention: R and N are world directions. `captureTransform.axes` (./capture.ts) maps them
// into the captures' texture space before the layout lookup: `mirrorX` (three's x-mirrored
// CubeCamera) is its alias for ['-x', 'y', 'z'].

import { PROBE_GRID_LANE_BITS, PROBE_HEADER_ROWS, PROBE_IRRADIANCE_ROWS, PROBE_MAX_ATLASES, PROBE_ROWS_PER_VOLUME } from './table';
import { dedupeChunks, markedChunkWgsl } from './layouts';
import { captureAxesWgsl, resolveCaptureTransform, type ProbeCaptureTransform } from './capture';
import type { ProbeLayout, ProbeWgslChunk } from './layouts/types';

/**
 * How roughness maps to the atlas mip. 'r187': three r187's `maxLod * r * (2 - r)` (D3), so a
 * lookup between two mips blends them linearly in lod. 'alpha' (the default, D101 / D806): the
 * same mips (each exact at the roughness it was prefiltered for), but between neighbouring mips that
 * are both below r = 0.3 the blend is linear in alpha = r^2, the lobe width, instead of in lod
 * (W7: p99 against the GGX reference at r .05 44.5 -> 19.7 / 255 at 128 px); above, r187's.
 */
export type ProbeLodMapping = 'r187' | 'alpha';

export interface ProbeLookupOptions {
  layout: ProbeLayout;
  /** The atlas holds x-mirrored captures (three's CubeCamera): an alias of `captureTransform: CAPTURE_MIRROR_X`. Default false. */
  mirrorX?: boolean;
  /**
   * How the atlas's captures relate to WebGPU's cube convention (./capture.ts, D1805). The lookup
   * applies its `axes` to every world direction (its `faces` act at capture time only). Default:
   * none. Not together with `mirrorX`.
   */
  captureTransform?: ProbeCaptureTransform;
  /** Lagarde's dominant direction (D57). Default false. */
  dominantDirection?: boolean;
  /**
   * Re-fit by frame irradiance (SPEC "Probe re-fit", D60, D803). Default: on when the lookup has a
   * frame irradiance provider ({@link ProbeLookupModuleOptions.frameIrradianceWgsl}), else off; the
   * function form ({@link probeLookupFunctionWgsl}) has no provider option, so there the default is
   * off and the caller decides (a negative `frameIrr` also switches it off at run time). An explicit
   * value wins.
   */
  refit?: boolean;
  /**
   * Lagarde 2014's distance-based roughness on box-projected volumes (Listing 25, D53): the
   * roughness shrinks toward contact with the projection box, by the ratio of P's and the capture
   * point's distances to the box hit. Default false.
   */
  distanceRoughness?: boolean;
  /**
   * Lagarde 2014's roughness lerp of the box-projected direction back toward the unprojected one
   * (Appendix F, D53, D2700). Default false.
   */
  roughnessLerp?: boolean;
  /** Roughness to mip. Default 'alpha' (D101); 'r187' is three r187's PMREM mapping everywhere. */
  lodMapping?: ProbeLodMapping;
  /**
   * The table's volume count, known at compile time (an engine that recompiles when the probe count
   * changes: three). Up to PROBE_UNROLL_MAX_VOLUMES the walk is unrolled for exactly this many
   * volumes (the table's count is then ignored; the runtime loop measured ~1.5x the lookup cost at
   * a few volumes, W7 / W63); above, the lookup walks the table's volume grid as without it (W63,
   * D4950: unrolled, the cost grows faster than the count). Default: the grid walk.
   */
  count?: number;
  /**
   * Atlases the set's captures live in, one per resolution class (D4700), all of `layout`'s kind
   * (each its own size and mip count: the table's row 2 holds each one's maxLod, a volume's row +4.w
   * its atlas). Atlas 0 holds the environment slot. Default 1: the one-atlas lookup, unchanged.
   * At most 4 (PROBE_MAX_ATLASES).
   */
  atlases?: number;
  /**
   * Compile the oriented-box path (T23, W108): a volume whose flags carry PROBE_FLAG_ORIENTED is tested
   * and projected in its own frame (one more table row and two quaternion rotations per covering volume,
   * behind a branch on the flag; axis-aligned volumes take the old code). Default true. An engine that
   * knows the set has no oriented volume at compile time (three, which recompiles per bake) passes
   * false and gets the lookup it always had; oriented volumes then read as their unrotated boxes.
   */
  orientedVolumes?: boolean;
  /**
   * With `count` and several `atlases`: the atlas of each unrolled volume, fixed at compile time
   * (an engine that recompiles per bake, three), so each volume samples its own texture with no
   * branch. Absent, or past PROBE_UNROLL_MAX_VOLUMES (the grid walk), each volume's atlas is read
   * from the table and picked by a branch.
   */
  volumeAtlases?: readonly number[];
}

/** The default {@link ProbeLodMapping} (D101, decided 2026-11-11). */
export const DEFAULT_PROBE_LOD_MAPPING: ProbeLodMapping = 'alpha';

/** WGSL roughness -> lod for a mapping (`r` perceptual, clamped), in terms of `r` and `maxLod`. */
export function lodWgsl(mapping: ProbeLodMapping = DEFAULT_PROBE_LOD_MAPPING) {
  switch (mapping) {
    case 'r187': return 'maxLod * r * (2.0 - r)';
    case 'alpha': return 'pr_lodAlpha(r, maxLod)';
  }
}

/**
 * Helpers every flavour shares (no bindings, no options). Names are prefixed `pr_`. Lookups of any
 * layout and options (lod mapping, dominant direction, re-fit, distance roughness, roughness lerp,
 * count, mirrorX) share this one chunk in a shader module; the layout's own WGSL comes in its own
 * chunks (D805).
 */
const HELPERS_WGSL = /* wgsl */ `
const PR_HEADER_ROWS: u32 = ${PROBE_HEADER_ROWS}u;
const PR_ROWS_PER_VOLUME: u32 = ${PROBE_ROWS_PER_VOLUME}u;
const PR_IRRADIANCE_ROWS: u32 = ${PROBE_IRRADIANCE_ROWS}u;
const PR_IDENTITY = mat4x4f(1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0);
// Mip l holds roughness 1 - sqrt(1 - l / maxLod); between mips l and l + 1 below r = 0.3, blend
// linearly in r^2 (the lobe width) instead of in lod.
fn pr_lodAlpha(r: f32, maxLod: f32) -> f32 {
  let l = min(floor(maxLod * r * (2.0 - r)), max(maxLod - 1.0, 0.0));
  let rl = 1.0 - sqrt(1.0 - l / maxLod);
  let rh = 1.0 - sqrt(max(1.0 - (l + 1.0) / maxLod, 0.0));
  // only between sharp mips (both below r = 0.3): above, lod-linear measured better (W7, D101)
  if (rh > 0.3) { return maxLod * r * (2.0 - r); }
  return l + clamp((r * r - rl * rl) / max(rh * rh - rl * rl, 1e-6), 0.0, 1.0);
}
// roughness -> lod, one function per ProbeLodMapping (the lookup body picks one)
fn pr_lod_r187(roughness: f32, maxLod: f32) -> f32 {
  let r = clamp(roughness, 0.0, 1.0);
  return ${lodWgsl('r187')};
}
fn pr_lod_alpha(roughness: f32, maxLod: f32) -> f32 {
  let r = clamp(roughness, 0.0, 1.0);
  return ${lodWgsl('alpha')};
}
// Box-projected direction (BPCEM, #35046's guarded form): where the ray from P along dir leaves the
// box (size boxSize, centre boxPos), as a direction from the capture point origin.
fn pr_parallax(P: vec3f, dir: vec3f, boxSize: vec3f, boxPos: vec3f, origin: vec3f) -> vec3f {
  let d = normalize(dir);
  let side = step(vec3f(0.0), d) * 2.0 - 1.0;
  let safe = side * max(abs(d), vec3f(1e-6));
  let dist = (side * (boxSize * 0.5) + boxPos - P) / safe;
  return P + d * min(dist.x, min(dist.y, dist.z)) - origin;
}
// Distance from P along dir to where the ray leaves the box (pr_parallax's intersection).
fn pr_parallaxDistance(P: vec3f, dir: vec3f, boxSize: vec3f, boxPos: vec3f) -> f32 {
  let d = normalize(dir);
  let side = step(vec3f(0.0), d) * 2.0 - 1.0;
  let safe = side * max(abs(d), vec3f(1e-6));
  let dist = (side * (boxSize * 0.5) + boxPos - P) / safe;
  return min(dist.x, min(dist.y, dist.z));
}
// v in an oriented volume's frame (T23): the inverse of the unit quaternion q (local to world), i.e.
// its conjugate, as v + w t + cross(u, t), t = 2 cross(u, v), u = -q.xyz.
fn pr_toLocal(q: vec4f, v: vec3f) -> vec3f {
  let u = -q.xyz;
  let t = 2.0 * cross(u, v);
  return v + q.w * t + cross(u, t);
}
// Lagarde 2014 (Frostbite), computeDistanceBaseRoughness (Listing 25), in perceptual roughness r
// (Frostbite's linearRoughness): dHit from the shading point, dCentre from the capture point, both
// to the projection-box hit.
fn pr_distanceRoughness(dHit: f32, dCentre: f32, r: f32) -> f32 {
  let n = clamp(dHit / max(dCentre, 1e-4) * r, 0.0, r);
  return mix(n, r, r);
}
// Lagarde 2014 (Frostbite), getSpecularDominantDir: a = perceptual^2.
fn pr_dominantDirection(N: vec3f, R: vec3f, roughness: f32) -> vec3f {
  let a = roughness * roughness;
  let s = clamp(1.0 - a, 0.0, 1.0);
  return mix(N, R, s * (sqrt(s) + a));
}
// Lagarde 2014 (Frostbite), computeSpecOcclusion: a = perceptual^2.
fn probeSpecularOcclusion(NdotV: f32, ao: f32, roughness: f32) -> f32 {
  let a = roughness * roughness;
  return clamp(pow(max(NdotV + ao, 0.0), exp2(-16.0 * a - 1.0)) - 1.0 + ao, 0.0, 1.0);
}
// L1 SH irradiance (Ramamoorthi & Hanrahan 2001: A0 = pi, A1 = 2 pi / 3) at normal N from 3 rows:
// (L00.rgb, L1-1.r), (L1-1.gb, L10.rg), (L10.b, L11.rgb); Y00 = 0.282095, Y1m = 0.488603 (y, z, x).
fn pr_shIrradiance(a: vec4f, b: vec4f, c: vec4f, N: vec3f) -> vec3f {
  let L00 = a.xyz; let L1m1 = vec3f(a.w, b.x, b.y); let L10 = vec3f(b.z, b.w, c.x); let L11 = c.yzw;
  let e = 0.886227 * L00 + 1.023327 * (L1m1 * N.y + L10 * N.z + L11 * N.x);
  return max(e, vec3f(0.0));
}
`;

/**
 * The lookup body. `row(i)` is a WGSL expression for table row `i` (a u32 expression), `tex` and
 * `samp` the atlas and sampler expressions. In scope: P, N, R, roughness, envRotation (mat4x4f: the
 * environment slot is sampled along envRotation * dir, dir being R or its dominant direction),
 * frameIrr (vec3f; negative: no re-fit), withEnv (bool). Returns vec4f: with `withEnv`, (radiance with the environment
 * fallback, 1); without, (probe radiance normalized by its coverage, coverage).
 */
/** WGSL name of atlas `k` given atlas 0's name (`atlas`, `atlas_1`, ...). */
const atlasName = (tex: string, k: number) => (k === 0 ? tex : `${tex}_${k}`);

/** The number of atlases a lookup binds (1 unless `atlases` asks for more), checked. */
function atlasCount(o: Pick<ProbeLookupOptions, 'atlases' | 'volumeAtlases' | 'count'>): number {
  const n = Math.floor(o.atlases ?? 1);
  if (n < 1 || n > PROBE_MAX_ATLASES) throw new Error(`probe lookup: atlases ${o.atlases}, 1 to ${PROBE_MAX_ATLASES}`);
  if (o.volumeAtlases !== undefined) {
    if (o.count === undefined || o.volumeAtlases.length !== o.count) throw new Error('probe lookup: volumeAtlases needs `count` and one atlas per volume');
    if (o.volumeAtlases.some((a) => !(a >= 0 && a < n))) throw new Error(`probe lookup: volumeAtlases ${o.volumeAtlases.join(',')} outside 0..${n - 1}`);
  }
  return n;
}

/**
 * Volume counts the lookup unrolls when it knows the count at compile time (`count`, an engine that
 * recompiles per bake: three); above, and without `count`, it walks the volume grid (W63, D4950).
 * Unrolled, every volume costs a box test per px; three's materials hold several lookups each, and
 * past ~8 unrolled volumes the shader's cost grows faster than the count. W133 (quiet machine, Apple
 * M5 Pro, 1080p, every lookup of the frame: lit materials + composite): unrolled beats the grid walk by
 * 0.17-0.28 ms at 5-6 volumes on rooms, offscreen and Sponza, ties at 7 (-0.12..+0.01), loses at 8
 * (+0.21..+0.32); 32 volumes 15.8-16.6 ms unrolled, 1.2-1.4 on the grid. W63 had 4 (shared GPU).
 */
export const PROBE_UNROLL_MAX_VOLUMES = 6;

/**
 * Bench only (W63; not exported from the package index): compile-time variants of the volume walk
 * for `--only probe-lookup-cost` / `probe-lookup-ab`, comma-separated: 'legacy' (unroll whenever
 * `count` is given, the walk before W63), 'loop' (a runtime loop over every volume), 'skip' (with
 * those two: stop once the weight is spent), 'grid' (the grid walk at any count), 'noskip' (the grid
 * walk without the early-out), 'nosample' / 'boxonly' (profiling: no atlas sample / box test only),
 * 'orient' / 'noorient' (W108: the oriented-box branch compiled in / out whatever `orientedVolumes` says).
 * '' is the shipped walk.
 */
export const PROBE_LOOKUP_EXPERIMENT: { mode: string } = { mode: '' };

/**
 * The walk over the volume grid (./table.ts, W63): the lanes of P's cell, each set bit a volume in
 * table order, `body` once per listed volume (`i` its index). Without a grid (row 1.z = 0) every
 * volume is listed; P outside the grid lists none. `earlyOut` stops once the weight is spent.
 */
const gridWalk = (body: string, row: (i: string) => string, earlyOut: boolean) => /* wgsl */ `  let pr_g = u32(${row('1u')}.z);
  var pr_lanes = (count + ${PROBE_GRID_LANE_BITS - 1}u) / ${PROBE_GRID_LANE_BITS}u;
  var pr_cell = 0u;
  if (pr_g != 0u) {
    let g0 = ${row('pr_g')};
    let g1 = ${row('pr_g + 1u')};
    let pr_c = floor((P - g0.xyz) * g0.w);
    if (any(pr_c < vec3f(0.0)) || any(pr_c >= g1.xyz)) { pr_lanes = 0u; }
    else { pr_cell = pr_g + 2u + (u32(pr_c.x) + u32(g1.x) * (u32(pr_c.y) + u32(g1.y) * u32(pr_c.z))) * u32(g1.w); }
  }
  for (var pr_l = 0u; pr_l < pr_lanes; pr_l++) {
    let pr_left = count - pr_l * ${PROBE_GRID_LANE_BITS}u;
    var pr_m = select(${(1 << PROBE_GRID_LANE_BITS) - 1}u, (1u << min(pr_left, 31u)) - 1u, pr_left < ${PROBE_GRID_LANE_BITS}u);
    if (pr_g != 0u) { pr_m = u32(${row('pr_cell + pr_l / 4u')}[pr_l % 4u]); }
    loop {
      if (pr_m == 0u${earlyOut ? ' || remaining <= 0.0' : ''}) { break; }
      let i = pr_l * ${PROBE_GRID_LANE_BITS}u + countTrailingZeros(pr_m);
      pr_m &= pr_m - 1u;
${body}    }
  }
`;

/**
 * The volume walk around `volume(k)` (the body for volume `i`; `k` its index when unrolled): unrolled
 * up to PROBE_UNROLL_MAX_VOLUMES known volumes, else the grid walk with the early-out (exact: once
 * `remaining` is 0 every later weight is 0). In scope: count, remaining.
 */
function walkWgsl(count: number | undefined, volume: (k: number | undefined) => string, row: (i: string) => string): string {
  const X = PROBE_LOOKUP_EXPERIMENT.mode.split(',');
  const skip = X.includes('skip') ? '    if (remaining <= 0.0) { break; }\n' : '';
  const unrolled = (n: number) => Array.from({ length: n }, (_, k) => `  ${skip ? 'if (remaining > 0.0) ' : ''}{\n    let i = ${k}u;\n${volume(k)}  }\n`).join('');
  if (X.includes('loop') || (X.includes('legacy') && count === undefined)) return `  for (var i = 0u; i < count; i++) {\n${skip}${volume(undefined)}  }\n`;
  if (X.includes('legacy')) return unrolled(count!);
  if (count !== undefined && count <= PROBE_UNROLL_MAX_VOLUMES && !X.includes('grid')) return unrolled(count);
  return gridWalk(volume(undefined), row, !X.includes('noskip'));
}

/**
 * The names one lookup of a body uses (W109, T41): the first keeps the plain names, so a one-lookup
 * body is the text it always was; lookup k > 0 of a shared walk suffixes its inputs (`R_k`, `N_k`,
 * `roughness_k`) and its running values (`dir_k`, `rough_k`, `lod_k`, `radiance_k`).
 */
const lookupNames = (k: number) => {
  const s = k === 0 ? '' : `_${k}`;
  return { N: `N${s}`, R: `R${s}`, roughness: `roughness${s}`, dir: `dir${s}`, rough: `rough${s}`, lod: `lod${s}`, radiance: `radiance${s}` };
};

/**
 * The lookup body for `lookups` lookups at one P (W109, T41: three's lit materials look the set up
 * along R at their roughness and along N at roughness 1 at the same point). The volume walk (the grid
 * cell, each listed volume's rows, box test and weight) runs once; each lookup does its own box
 * projection, sample and re-fit with that shared weight, and its own environment sample, in the same
 * arithmetic a lookup of its own does. One lookup: the body as it always was, returning vec4f; more:
 * mat4x4f, column k lookup k's vec4f.
 */
const lookupBody = (o: ProbeLookupOptions, row: (i: string) => string, tex: string, samp: string, lookups = 1) => {
  const X = PROBE_LOOKUP_EXPERIMENT.mode.split(',');
  const atlases = atlasCount(o);
  const multi = atlases > 1;
  const sample = o.layout.sampleFunction;
  // world direction to the layout's texture space (the capture transform's axes)
  const transform = resolveCaptureTransform(o);
  const texDir = (d: string) => captureAxesWgsl(transform, d);
  const lodFn = `pr_lod_${o.lodMapping ?? DEFAULT_PROBE_LOD_MAPPING}`;
  // box projection; with Lagarde's seam options (D53) pr_parallax with its distance t kept (App. F)
  const seam = o.distanceRoughness === true || o.roughnessLerp === true;
  // T23: oriented volumes test and project in their own frame (lp is local there, r2 the local offset)
  const orient = orientedPath(o);
  const ks = Array.from({ length: lookups }, (_, k) => k);
  const projection = (k: number) => {
    const { dir, rough } = lookupNames(k);
    const localT = `pr_parallaxDistance(lp, pr_toLocal(pr_q, ${dir}), r3.xyz, r2.xyz)`;
    return !seam
      ? (orient
        ? `        if (pr_or) { corrected = P + normalize(${dir}) * ${localT} - r4.xyz; }\n        else { corrected = pr_parallax(P, ${dir}, r3.xyz, r0.xyz + r2.xyz, r4.xyz); }\n`
        : `        corrected = pr_parallax(P, ${dir}, r3.xyz, r0.xyz + r2.xyz, r4.xyz);\n`)
      : [
        orient
          ? `        var t: f32;\n        if (pr_or) { t = ${localT}; } else { t = pr_parallaxDistance(P, ${dir}, r3.xyz, r0.xyz + r2.xyz); }`
          : `        let t = pr_parallaxDistance(P, ${dir}, r3.xyz, r0.xyz + r2.xyz);`,
        `        corrected = P + normalize(${dir}) * t - r4.xyz;`,
        ...(o.distanceRoughness === true ? [`        vlod = ${lodFn}(pr_distanceRoughness(t, length(corrected), ${rough}), ${multi ? 'vmax' : 'hdr.y'});`] : []),
        ...(o.roughnessLerp === true ? [`        corrected = mix(normalize(corrected), normalize(${dir}), ${rough});`] : []),
      ].join('\n') + '\n';
  };
  // Several atlases (D4700): each volume's maxLod and irradiance base come from header rows 2 / 3 by
  // its atlas, and its sample reads that atlas: named at compile time when `volumeAtlases` fixes
  // it, else picked by a branch on the table's atlas index. One atlas: the code as it always was.
  const comp = ['x', 'y', 'z', 'w'];
  const pick = (k: number | undefined, sampleArgs: string) => {
    if (X.includes('nosample')) return '      var c = vec3f(0.5) + 0.001 * corrected + vec3f(0.001 * vlod);\n';
    if (!multi) return `      var c = ${sample}(${tex}, ${samp}, ${sampleArgs}).rgb;\n`;
    if (k !== undefined) return `      var c = ${sample}(${atlasName(tex, k)}, ${samp}, ${sampleArgs}).rgb;\n`;
    const branches = Array.from({ length: atlases }, (_, a) => `${a === 0 ? '      ' : ' else '}${a < atlases - 1 ? `if (va == ${a}u) ` : ''}{ c = ${sample}(${atlasName(tex, a)}, ${samp}, ${sampleArgs}).rgb; }`);
    return `      var c = vec3f(0.0);\n${branches.join('')}\n`;
  };
  // one lookup's part of a covering volume: projection, sample, re-fit, accumulate (lookup k of a
  // shared walk in its own block, so its locals don't meet the other lookups')
  const sampleVolume = (k: number, atlasK: number | undefined) => {
    const { N, rough, lod, dir, radiance } = lookupNames(k);
    const text = /* wgsl */ `      var corrected = ${dir};
      var vlod = ${multi ? `${lodFn}(${rough}, vmax)` : lod};
      if ((u32(r1.w) & 1u) != 0u && insideProjection) {
${projection(k)}      }
      let slot = u32(r2.w);
${pick(atlasK, `slot, ${texDir('corrected')}, vlod`)}      if (refitOn) {
        let s = irrRow + ${multi ? '(vbase + slot)' : 'slot'} * PR_IRRADIANCE_ROWS;
        let probeIrr = pr_shIrradiance(${row('s')}, ${row('s + 1u')}, ${row('s + 2u')}, ${N});
        c *= clamp(frameIrr / max(probeIrr, vec3f(1e-4)), vec3f(0.0), vec3f(irr.y));
      }
      ${radiance} += c * weight;
`;
    return lookups === 1 ? text : `      {\n${text}      }\n`;
  };
  const volume = (k: number | undefined) => X.includes('boxonly') ? /* wgsl */ `    let b = PR_HEADER_ROWS + i * PR_ROWS_PER_VOLUME;
    let r0 = ${row('b')};
    let r1 = ${row('b + 1u')};
    let lp = P - r0.xyz;
    let d = r1.xyz - abs(lp);
    let inside = min(d.x, min(d.y, d.z));
    let weight = clamp(inside / max(r0.w, 1e-6), 0.0, 1.0) * remaining;
${ks.map((j) => `    ${lookupNames(j).radiance} += vec3f(weight);\n`).join('')}    remaining -= weight;
` : /* wgsl */ `    let b = PR_HEADER_ROWS + i * PR_ROWS_PER_VOLUME;
    let r0 = ${row('b')};
    let r1 = ${row('b + 1u')};
${localFrame(orient, row)}    let d = r1.xyz - abs(lp);
    // negative outside the box, so the clamped fade is zero there
    let inside = min(d.x, min(d.y, d.z));
    let weight = clamp(inside / max(r0.w, 1e-6), 0.0, 1.0) * remaining;
    if (weight > 0.0) {
      let r2 = ${row('b + 2u')};
      let r3 = ${row('b + 3u')};
      let r4 = ${row('b + 4u')};
${!multi ? '' : k !== undefined
    ? `      let vmax = atl.${comp[k]};
      let vbase = u32(atlBase.${comp[k]});
`
    : `      let va = u32(r4.w);
      let vmax = atl[va];
      let vbase = u32(atlBase[va]);
`}      // the projection box is centred at centre + offset; the capture point is r4
      let insideProjection = all(abs(lp - r2.xyz) <= r3.xyz * 0.5);
${ks.map((j) => sampleVolume(j, k)).join('')}    }
    remaining -= weight;
`;
  // per lookup: its roughness, lod and (possibly bent) direction; its environment sample
  const start = (k: number) => {
    const { N, R, roughness, dir, rough, lod, radiance } = lookupNames(k);
    return { head: `  let ${rough} = clamp(${roughness}, 0.0, 1.0);\n  let ${lod} = ${lodFn}(${rough}, hdr.y);\n`, dir: `  var ${dir} = ${R};\n  if (${o.dominantDirection === true}) { ${dir} = pr_dominantDirection(${N}, ${R}, ${roughness}); }\n  var ${radiance} = vec3f(0.0);\n` };
  };
  const environment = (k: number) => {
    const { N, dir, lod, radiance } = lookupNames(k);
    const text = `    // the same (possibly bent) direction as the volumes, into the environment's frame
    let envDir = (envRotation * vec4f(${dir}, 0.0)).xyz;
    var c = ${sample}(${tex}, ${samp}, slot, ${texDir('envDir')}, ${lod}).rgb;
    if (refitOn) {
      let s = irrRow + slot * PR_IRRADIANCE_ROWS;
      let probeIrr = pr_shIrradiance(${row('s')}, ${row('s + 1u')}, ${row('s + 2u')}, ${N});
      c *= clamp(frameIrr / max(probeIrr, vec3f(1e-4)), vec3f(0.0), vec3f(irr.y));
    }
    ${radiance} += c * (remaining + (1.0 - enabled));
`;
    return lookups === 1 ? text : `    {\n${text}    }\n`;
  };
  const result = (form: (radiance: string) => string) => lookups === 1
    ? form('radiance')
    : `mat4x4f(${[...ks.map((k) => form(lookupNames(k).radiance)), ...Array.from({ length: 4 - lookups }, () => 'vec4f(0.0)')].join(', ')})`;
  return /* wgsl */ `
  let hdr = ${row('0u')};
  let count = u32(hdr.x);
${ks.map((k) => start(k).head).join('')}  let enabled = hdr.z;
  let envSlot = hdr.w;
  let irr = ${row('1u')};
  let irrRow = u32(irr.x);${multi ? `
  var atl = ${row('2u')};
  var atlBase = ${row('3u')};` : ''}
  // a negative frameIrr switches the re-fit off (no provider)
  let refitOn = ${o.refit === true} && all(frameIrr >= vec3f(0.0));
${ks.map((k) => start(k).dir).join('')}  var remaining = enabled;
${walkWgsl(o.count, (k) => volume(k === undefined ? undefined : o.volumeAtlases?.[k]), row)}  let coverage = enabled - remaining;
  if (!withEnv) { return ${result((r) => `vec4f(${r} / max(coverage, 1e-6), coverage)`)}; }
  if (envSlot >= 0.0) {
    let slot = u32(envSlot);
${ks.map(environment).join('')}  }
  return ${result((r) => `vec4f(${r}, 1.0)`)};
`;
};

/** Whether a lookup compiles the oriented-box path (T23): `orientedVolumes` (default true), or the bench override. */
function orientedPath(o: Pick<ProbeLookupOptions, 'orientedVolumes'>): boolean {
  const X = PROBE_LOOKUP_EXPERIMENT.mode.split(',');
  return X.includes('orient') || (o.orientedVolumes !== false && !X.includes('noorient'));
}

/**
 * `lp`, P in the volume's frame (T23): P - centre, turned by the inverse rotation when the volume is
 * oriented (`pr_or`; `pr_q` its rotation). Without the oriented path, the line it always was.
 */
const localFrame = (orient: boolean, row: (i: string) => string) => (!orient ? '    let lp = P - r0.xyz;\n' : /* wgsl */ `    let pr_or = (u32(r1.w) & 2u) != 0u;
    var pr_q = vec4f(0.0, 0.0, 0.0, 1.0);
    var lp = P - r0.xyz;
    if (pr_or) { pr_q = ${row('b + 5u')}; lp = pr_toLocal(pr_q, lp); }
`);

const SIGNATURE = 'P: vec3f, N: vec3f, R: vec3f, roughness: f32, envRotation: mat4x4f, frameIrr: vec3f, withEnv: bool';

/**
 * The proxy-share body (W22, DIVERGES D2400): the lookup's volume weights, walked in the same order,
 * but instead of radiance each box-projected volume adds `weight x (1 - smoothstep(near, far, t))`,
 * t the distance from P along dir to its projection box (the surface its radiance is projected
 * onto). Volumes sampled without box projection and the environment are at infinity and add 0. In
 * scope: P, dir, near, far. Returns the share of the probe term whose surface lies within ~near.
 */
const proxyBody = (o: Pick<ProbeLookupOptions, 'count' | 'orientedVolumes'>, row: (i: string) => string) => {
  const orient = orientedPath(o);
  const distance = orient
    ? `        var pr_t: f32;
        if (pr_or) { pr_t = pr_parallaxDistance(lp, pr_toLocal(pr_q, dir), r3.xyz, r2.xyz); } else { pr_t = pr_parallaxDistance(P, dir, r3.xyz, r0.xyz + r2.xyz); }
        share += weight * (1.0 - smoothstep(near, far, pr_t));`
    : '        share += weight * (1.0 - smoothstep(near, far, pr_parallaxDistance(P, dir, r3.xyz, r0.xyz + r2.xyz)));';
  const volume = /* wgsl */ `    let b = PR_HEADER_ROWS + i * PR_ROWS_PER_VOLUME;
    let r0 = ${row('b')};
    let r1 = ${row('b + 1u')};
${localFrame(orient, row)}    let d = r1.xyz - abs(lp);
    let inside = min(d.x, min(d.y, d.z));
    let weight = clamp(inside / max(r0.w, 1e-6), 0.0, 1.0) * remaining;
    if (weight > 0.0) {
      let r2 = ${row('b + 2u')};
      let r3 = ${row('b + 3u')};
      let insideProjection = all(abs(lp - r2.xyz) <= r3.xyz * 0.5);
      if ((u32(r1.w) & 1u) != 0u && insideProjection) {
${distance}
      }
    }
    remaining -= weight;
`;
  return /* wgsl */ `
  let hdr = ${row('0u')};
  let count = u32(hdr.x);
  var share = 0.0;
  var remaining = hdr.z;
${walkWgsl(o.count, () => volume, row)}  return share;
`;
};

/**
 * WGSL `fn <name>(table: ptr<storage, array<vec4f>, read>, P: vec3f, dir: vec3f, near: f32, far: f32) -> f32`:
 * the share of the probe term at P along dir (volumes by weight, then the environment, as the
 * lookup blends them) whose box-projected surface lies nearer than `near` along the ray, fading to
 * 0 at `far`. The environment and volumes without box projection count as infinitely far. Pass the
 * direction the lookup samples (R, or its dominant direction if the lookup bends it). A resolve
 * uses it to tell whether the probe can be what a ray sees: a screen-space hit at distance h with
 * share(h + tolerance) = 0 means the probe's surface is behind the hit (DIVERGES D2400). Needs
 * {@link probeLookupIncludesWgsl} in the module. `count` unrolls the volume loop as in the lookup.
 */
export function probeProxyShareFunctionWgsl(options: Pick<ProbeLookupOptions, 'count' | 'orientedVolumes'> = {}, name = 'probeProxyShare'): string {
  return `fn ${name}(table: ptr<storage, array<vec4f>, read>, P: vec3f, dir: vec3f, near: f32, far: f32) -> f32 {${proxyBody(options, (i) => `(*table)[${i}]`)}}\n`;
}

const HELPERS_CHUNK: ProbeWgslChunk = { key: 'pr_helpers', wgsl: HELPERS_WGSL };

/**
 * The module-scope WGSL of {@link probeLookupIncludesWgsl} as named chunks (each layout's chunks,
 * then the shared helpers), one per key. An engine that assembles shaders from pieces (three's
 * `code()` nodes) emits each key once per module; lookups of every layout and option then live
 * side by side (D805).
 */
export function probeLookupIncludeChunks(options: Pick<ProbeLookupOptions, 'layout'> | readonly Pick<ProbeLookupOptions, 'layout'>[]): ProbeWgslChunk[] {
  const list = Array.isArray(options) ? options : [options as Pick<ProbeLookupOptions, 'layout'>];
  return dedupeChunks([...list.flatMap((o) => o.layout.chunks), HELPERS_CHUNK]);
}

/**
 * Module-scope WGSL for engines that own the bindings: the layout's sampling code and the shared
 * helpers (no bindings). Include it once per shader module, then call the function of
 * {@link probeLookupFunctionWgsl}. For lookups of several layouts in one module, pass all their
 * options at once (each piece is emitted once); the result depends only on the layouts. Each chunk
 * carries its markers ({@link markedChunkWgsl}), so a module that ends up with two copies (two
 * seams' WGSL concatenated) keeps one with `dedupeWgslChunks` (D4901).
 */
export function probeLookupIncludesWgsl(options: Pick<ProbeLookupOptions, 'layout'> | readonly Pick<ProbeLookupOptions, 'layout'>[]): string {
  return probeLookupIncludeChunks(options).map(markedChunkWgsl).join('\n');
}

/**
 * One WGSL function, `name`, that takes the bindings as parameters:
 *   fn <name>(atlas: <layout.textureType>, samp: sampler, table: ptr<storage, array<vec4f>, read>,
 *             P, N, R: vec3f, roughness: f32, envRotation: mat4x4f, frameIrr: vec3f, withEnv: bool) -> vec4f
 * (`envRotation`: world to environment-slot directions, e.g. an environment rotation; identity if none)
 * Needs {@link probeLookupIncludesWgsl} in the same module (and WGSL's unrestricted pointer
 * parameters, which Chrome has shipped since 123). Returns what {@link probeLookupWgsl}'s
 * `probeLookup` returns. With `atlases: n > 1` (D4700) the function takes `atlas_1` ... `atlas_<n-1>`
 * (same type) right after `atlas`.
 */
export function probeLookupFunctionWgsl(options: ProbeLookupOptions, name = 'probeLookup'): string {
  // several atlases (D4700): atlas_1, atlas_2, ... after atlas, same type
  const extra = Array.from({ length: atlasCount(options) - 1 }, (_, k) => `${atlasName('atlas', k + 1)}: ${options.layout.textureType}, `).join('');
  return `fn ${name}(atlas: ${options.layout.textureType}, ${extra}samp: sampler, table: ptr<storage, array<vec4f>, read>, ${SIGNATURE}) -> vec4f {${lookupBody(options, (i) => `(*table)[${i}]`, 'atlas', 'samp')}}\n`;
}

/**
 * Two lookups at one position from one volume walk (W109, T41): like {@link probeLookupFunctionWgsl}, with
 * a second normal, direction and roughness after the first's:
 *   fn <name>(atlas..., samp, table, P, N, R: vec3f, roughness: f32, N_1, R_1: vec3f, roughness_1: f32,
 *             envRotation: mat4x4f, frameIrr: vec3f, withEnv: bool) -> mat4x4f
 * Column 0 is what `probeLookupFunctionWgsl` returns for (P, N, R, roughness), column 1 the same for
 * (P, N_1, R_1, roughness_1), each in the same arithmetic as a lookup of its own (columns 2 and 3 are 0).
 * The grid cell, each listed volume's rows, its box test and its weight are read and computed once:
 * three's lit materials look the environment node up twice at every pixel (radiance along R at the
 * surface's roughness, irradiance along N at roughness 1).
 */
export function probeLookupPairFunctionWgsl(options: ProbeLookupOptions, name = 'probeLookupPair'): string {
  const extra = Array.from({ length: atlasCount(options) - 1 }, (_, k) => `${atlasName('atlas', k + 1)}: ${options.layout.textureType}, `).join('');
  const signature = 'P: vec3f, N: vec3f, R: vec3f, roughness: f32, N_1: vec3f, R_1: vec3f, roughness_1: f32, envRotation: mat4x4f, frameIrr: vec3f, withEnv: bool';
  return `fn ${name}(atlas: ${options.layout.textureType}, ${extra}samp: sampler, table: ptr<storage, array<vec4f>, read>, ${signature}) -> mat4x4f {${lookupBody(options, (i) => `(*table)[${i}]`, 'atlas', 'samp', 2)}}\n`;
}

export interface ProbeLookupModuleOptions extends ProbeLookupOptions {
  /** Bind group index of the atlas, sampler and table. Default 0. */
  group?: number;
  /** First binding index (atlas; sampler +1, table +2). Default 0. */
  binding?: number;
  /**
   * With several `atlases` (D4700): the binding of atlas 1 (atlas k at `atlasBinding + k - 1`, same
   * group). Default `binding + 3`, right after the table.
   */
  atlasBinding?: number;
  /**
   * WGSL defining `fn frameIrradiance(P: vec3f, N: vec3f) -> vec3f`, the frame's irradiance from
   * the app's GI, for `refit`; given, the re-fit is on unless `refit: false` (D803). Default: none.
   * Several sets in one module share one provider: pass the same text to each (it is emitted once).
   */
  frameIrradianceWgsl?: string;
  /**
   * Appended to every name this set's module defines (its bindings `pr_atlas`..., `probeLookup`,
   * `probeRadiance`, `probeRadianceWithEnvironment`, the `N` forms, `probeFrameIrradiance`,
   * `probeProxyShare`), so several sets live in one module (D805): `suffix: 'B'` gives
   * `probeRadianceB(P, R, r)`. Shared helpers (`probeSpecularOcclusion`) keep their names. Default ''.
   */
  suffix?: string;
}

/** One set's bindings and entry points, without the includes. */
function moduleWgsl(moduleOptions: ProbeLookupModuleOptions): { frame: string; body: string } {
  // the re-fit defaults on with a frame irradiance provider, off without (D803); explicit wins
  const options = { ...moduleOptions, refit: moduleOptions.refit ?? moduleOptions.frameIrradianceWgsl !== undefined };
  const g = options.group ?? 0, b = options.binding ?? 0, x = options.suffix ?? '';
  const frame = options.refit ? (options.frameIrradianceWgsl ?? '') : '';
  // without a provider, a negative frame irradiance switches the re-fit off
  const frameCall = options.refit && options.frameIrradianceWgsl ? 'frameIrradiance(P, N)' : 'vec3f(-1.0)';
  const atlas = `pr_atlas${x}`, samp = `pr_sampler${x}`, table = `pr_table${x}`;
  const ab = options.atlasBinding ?? b + 3;
  const extra = Array.from({ length: atlasCount(options) - 1 }, (_, k) => `@group(${g}) @binding(${ab + k}) var ${atlasName(atlas, k + 1)}: ${options.layout.textureType};\n`).join('');
  return {
    frame,
    body: `
@group(${g}) @binding(${b}) var ${atlas}: ${options.layout.textureType};
@group(${g}) @binding(${b + 1}) var ${samp}: sampler;
@group(${g}) @binding(${b + 2}) var<storage, read> ${table}: array<vec4f>;
${extra}fn probeLookup${x}(${SIGNATURE}) -> vec4f {${lookupBody(options, (i) => `${table}[${i}]`, atlas, samp)}}
fn probeFrameIrradiance${x}(P: vec3f, N: vec3f) -> vec3f { return ${frameCall}; }
fn probeRadianceN${x}(P: vec3f, N: vec3f, R: vec3f, roughness: f32) -> vec4f {
  return probeLookup${x}(P, N, R, roughness, PR_IDENTITY, probeFrameIrradiance${x}(P, N), false);
}
fn probeRadianceWithEnvironmentN${x}(P: vec3f, N: vec3f, R: vec3f, roughness: f32) -> vec3f {
  return probeLookup${x}(P, N, R, roughness, PR_IDENTITY, probeFrameIrradiance${x}(P, N), true).rgb;
}
fn probeRadiance${x}(P: vec3f, R: vec3f, roughness: f32) -> vec4f { return probeRadianceN${x}(P, normalize(R), R, roughness); }
fn probeRadianceWithEnvironment${x}(P: vec3f, R: vec3f, roughness: f32) -> vec3f { return probeRadianceWithEnvironmentN${x}(P, normalize(R), R, roughness); }
fn probeProxyShare${x}(P: vec3f, dir: vec3f, near: f32, far: f32) -> f32 {${proxyBody(options, (i) => `${table}[${i}]`)}}
`,
  };
}

/**
 * The lookup as a self-contained module snippet with its bindings in @group(group): binding+0 the
 * atlas, +1 a filtering sampler, +2 the table (`var<storage, read> array<vec4f>`). Defines:
 *
 *   fn probeLookup(P, N, R, roughness, envRotation, frameIrr, withEnv) -> vec4f   (the general form)
 *   fn probeRadiance(P: vec3f, R: vec3f, roughness: f32) -> vec4f
 *        (probe radiance normalized by coverage, coverage); no environment
 *   fn probeRadianceWithEnvironment(P: vec3f, R: vec3f, roughness: f32) -> vec3f
 *        probes, then the environment slot for the uncovered rest
 *   fn probeRadianceN(P, N, R, roughness) -> vec4f and probeRadianceWithEnvironmentN(...) -> vec3f
 *        the same with the shading normal (dominant direction, re-fit)
 *   fn probeSpecularOcclusion(NdotV: f32, ao: f32, roughness: f32) -> f32
 *   fn probeProxyShare(P: vec3f, dir: vec3f, near: f32, far: f32) -> f32
 *        see {@link probeProxyShareFunctionWgsl}
 *
 * `roughness` is perceptual. Without N (the first two), N = R: no dominant-direction bend, and the
 * re-fit evaluates irradiance about R.
 *
 * Several sets in one module (any layouts, D805): pass an array, each with its own `suffix` and
 * group / binding range. The includes are emitted once for all of them:
 *
 *   probeLookupWgsl([a.lookupOptions({ group: 1 }), b.lookupOptions({ group: 2, suffix: 'B' })])
 *   // probeRadiance(P, R, r) samples a, probeRadianceB(P, R, r) samples b
 */
export function probeLookupWgsl(moduleOptions: ProbeLookupModuleOptions | readonly ProbeLookupModuleOptions[]): string {
  const list: readonly ProbeLookupModuleOptions[] = Array.isArray(moduleOptions) ? moduleOptions : [moduleOptions as ProbeLookupModuleOptions];
  const suffixes = list.map((o) => o.suffix ?? '');
  if (new Set(suffixes).size !== list.length) throw new Error(`probeLookupWgsl: each set in one module needs its own suffix, got [${suffixes.map((x) => `'${x}'`).join(', ')}]`);
  const slots = list.flatMap((o) => [
    ...[0, 1, 2].map((k) => `${o.group ?? 0}:${(o.binding ?? 0) + k}`),
    ...Array.from({ length: atlasCount(o) - 1 }, (_, k) => `${o.group ?? 0}:${(o.atlasBinding ?? (o.binding ?? 0) + 3) + k}`),
  ]);
  if (new Set(slots).size !== slots.length) throw new Error('probeLookupWgsl: two sets in one module share a binding (give each its own group or binding)');
  const parts = list.map(moduleWgsl);
  // the frame irradiance provider is a marked chunk too: one per module however many seams carry it
  const frames = [...new Set(parts.map((p) => p.frame).filter((f) => f !== ''))].map((wgsl) => markedChunkWgsl({ key: 'pr_frame_irradiance', wgsl }));
  return `${probeLookupIncludesWgsl(list)}\n${frames.join('\n')}${parts.map((p) => p.body).join('')}`;
}
