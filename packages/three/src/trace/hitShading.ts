// How the three adapter shades traced hits (core's HitShading, group 3 of the traced pass), and
// from what: the scene's reflection probes when the scene is lit by them, its environment otherwise.
//
// - Probes (D901, W28): core `probeHitShading` over the ReflectionProbes' own atlases (the bake's
//   textures, one per probe size, D4700 / D4702) and a volume table packed by the probe module's
//   `packReflectionProbesTable` (the node's own packing, D2900, every atlas), so a hit's diffuse
//   term is the probe lookup at the hit along N at roughness 1, what three's EnvironmentNode gives
//   the same surface on screen when `scene.environmentNode = reflectionProbes(probes)`. The table is
//   the probe nodes' own buffer when three has made it (T79, W113: `sharedTable`), else a copy of
//   ours; either is packed and uploaded only when `probes.updateVersion()` moved (D5741).
// - Environment: core `environmentHitShading` (cosine-weighted mean of `scene.environment`).
//
// Both add the scene's directional (shadowed) and hemisphere lights. The compiled shading depends
// on the source (equirect / cube / the probe atlas layout, count and atlases), so `prepare()` says when the
// traced pass must be rebuilt.
import * as THREE from 'three/webgpu';
import {
  environmentHitShading, probeHitShading, probeTableRows,
  type EnvironmentHitShading, type EnvironmentMapping, type HitLights, type HitShading, type ProbeHitShading,
} from '@pmndrs/reflections-core';
import { type ReflectionProbes } from '../probes/ReflectionProbes';
import { ReflectionProbesNode, atlasOptions, atlasSignature, orientedSignature, packReflectionProbesTable, probeLayoutFor } from '../probes/ReflectionProbesNode';

/**
 * The probes three lights `scene` with: those of a plain `reflectionProbes(probes)` environment
 * node (no explicit position / direction, not the coverage form), else null.
 */
export function sceneLightingProbes(scene: THREE.Scene): ReflectionProbes | null {
  const node = (scene as unknown as { environmentNode?: unknown }).environmentNode;
  if (!(node instanceof ReflectionProbesNode) || node.coverage || node.positionNode !== null || node.directionNode !== null) return null;
  return node.probes.texture && node.probes.bakedProbes ? node.probes : null;
}

const sameTextures = (a: readonly GPUTexture[], b: readonly GPUTexture[]) => a.length === b.length && a.every((t, i) => t === b[i]);

/**
 * Bench only (W113, T79; not exported from the package index): per {@link ThreeHitShading.bindGroup} with
 * probes, how often the probe nodes' table was bound (`shared`), and the packs and bytes of the hit
 * shading's own copy. `always`: its own copy packed and uploaded on every bind, as before T79.
 */
export const hitTableStats = { binds: 0, shared: 0, packs: 0, bytes: 0, always: false };

type Source = { kind: 'environment'; texture: THREE.Texture } | { kind: 'probes'; probes: ReflectionProbes };

export class ThreeHitShading {
  private env: EnvironmentHitShading | null = null;
  private probe: ProbeHitShading | null = null;
  private key = '';
  private group: GPUBindGroup | null = null;
  private groupFor: readonly GPUTexture[] = [];
  private table: GPUBuffer | null = null;
  private packed: Float32Array<ArrayBuffer> = new Float32Array(0);
  /** What `table` was last packed from: the set and its `updateVersion()`. */
  private packedFor: ReflectionProbes | null = null;
  private packedVersion = -1;
  /** The table buffer the bind group holds. */
  private groupTable: GPUBuffer | null = null;
  private sampler: GPUSampler | null = null;
  private source: Source | null = null;

  /**
   * `sharedTable` (T79): the probe nodes' table buffer for a set, brought up to date (the probe module's
   * `reflectionProbesTableBuffer`), or null while three hasn't made it: the hit shading then keeps its own copy.
   */
  constructor(private readonly device: GPUDevice, private readonly gpu: (t: THREE.Texture) => GPUTexture,
    private readonly sharedTable?: (probes: ReflectionProbes) => GPUBuffer | null,
    /** P1.5b (D5210): the combination, rtShade + the probes' bounce light (core `probeHitShading`'s `raytracer`). Needs probes: with none, `shading` is null. */
    private readonly combined?: { samples?: number }) {}

  /** The compiled shading (after `prepare`). */
  get shading(): HitShading { return (this.probe ?? this.env)!; }

  /** The combined probe shading (`combined` option, after `prepare` with baked probes), or null. */
  get combinedShading(): ProbeHitShading | null { return this.combined ? this.probe : null; }

  /** 'probes' or 'environment' (after `prepare`). */
  get kind(): 'probes' | 'environment' { return this.probe ? 'probes' : 'environment'; }

  /**
   * Pick this frame's source: `probes` if given (baked), else `environment`. Returns true when the
   * compiled shading changed, so the traced pass that compiled the old one must be rebuilt.
   */
  prepare(environment: THREE.Texture, probes: ReflectionProbes | null): boolean {
    let key: string;
    if (this.combined && !(probes?.texture && probes.bakedProbes)) { // the combination has no environment-only form
      const changed = this.key !== '';
      this.destroyShading(); this.key = ''; this.source = null;
      return changed;
    }
    if (probes?.texture && probes.bakedProbes) {
      const layout = probeLayoutFor(probes);
      // several atlases (D4700): their count and each volume's atlas are compiled in (D4702)
      // and whether a probe is oriented (T23): the oriented-box path is compiled in only then, as in the probe node
      key = `${this.combined ? 'combined:' : ''}probes:${layout.id}:${layout.mipLevelCount}:${probes.bakedProbes.length}:${atlasSignature(probes)}:${orientedSignature(probes) ? 'o' : ''}`;
      this.source = { kind: 'probes', probes };
    } else {
      key = (environment as THREE.CubeTexture).isCubeTexture ? 'cube' : 'equirect';
      this.source = { kind: 'environment', texture: environment };
    }
    if (key === this.key) return false;
    this.destroyShading();
    this.key = key;
    if (this.source.kind === 'probes') {
      const p = this.source.probes;
      this.probe = probeHitShading(this.device, { layout: probeLayoutFor(p), mirrorX: true, count: p.bakedProbes.length, ...atlasOptions(p), orientedVolumes: orientedSignature(p) },
        this.combined ? { raytracer: this.combined } : {});
    } else {
      this.env = environmentHitShading(this.device, key as EnvironmentMapping);
    }
    return true;
  }

  /** The group-3 bind group for this frame, with the lighting written. */
  bindGroup(intensity: number, lights: HitLights): GPUBindGroup {
    const src = this.source!;
    if (src.kind === 'probes') {
      const probes = src.probes, gpu = probes.textures.map((t) => this.gpu(t));
      hitTableStats.binds++;
      // the probe nodes' table (T79) when three has made it: one buffer, packed and uploaded once per change for both
      const shared = hitTableStats.always ? null : this.sharedTable?.(probes) ?? null;
      if (shared) hitTableStats.shared++;
      const table = shared ?? this.ownTable(probes);
      if (!this.group || table !== this.groupTable || !sameTextures(this.groupFor, gpu)) {
        this.sampler ??= this.device.createSampler({ label: 'rt hit probes', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
        const dimension = probeLayoutFor(probes).viewDimension;
        const [atlas, ...atlases] = gpu.map((t) => t.createView({ dimension }));
        this.group = this.probe!.createBindGroup({ atlas, sampler: this.sampler, table, atlases });
        this.groupFor = gpu;
        this.groupTable = table;
      }
      this.probe!.setLighting(intensity, lights);
      return this.group;
    }
    const gpu = this.gpu(src.texture);
    if (!this.group || !sameTextures(this.groupFor, [gpu])) {
      const view = this.env!.mapping === 'cube' ? gpu.createView({ dimension: 'cube' }) : gpu.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1 });
      this.group = this.env!.createBindGroup(view);
      this.groupFor = [gpu];
    }
    this.env!.setLighting(intensity, lights);
    return this.group;
  }

  /**
   * Our own copy of the set's table, for while the probe nodes' buffer doesn't exist (no lookup bound
   * the set yet, or `trace.probes` names a set no material samples): packed and uploaded only when the
   * set's `updateVersion()` moved (T79, D5741), as the nodes' table.
   */
  private ownTable(probes: ReflectionProbes): GPUBuffer {
    const count = probes.bakedProbes.length;
    const rows = probeTableRows(count, count + 1);
    let fresh = false;
    if (!this.table || this.table.size < rows * 16) {
      this.table?.destroy();
      this.table = this.device.createBuffer({ label: 'rt hit probes table', size: rows * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.group = null;
      fresh = true;
    }
    // moved probes, `boxProjection`, a bake in progress: all in the version
    const version = probes.updateVersion();
    if (fresh || hitTableStats.always || probes !== this.packedFor || version !== this.packedVersion) {
      this.packed = packReflectionProbesTable(probes, this.packed, { atlases: 'all' });
      this.device.queue.writeBuffer(this.table, 0, this.packed);
      this.packedFor = probes; this.packedVersion = version;
      hitTableStats.packs++; hitTableStats.bytes += this.packed.byteLength;
    }
    return this.table;
  }

  private destroyShading() {
    this.env?.destroy(); this.env = null;
    this.probe?.destroy(); this.probe = null;
    this.group = null; this.groupFor = []; this.groupTable = null;
  }

  destroy() {
    this.destroyShading();
    this.table?.destroy(); this.table = null;
    this.packedFor = null; this.packedVersion = -1;
    this.key = '';
  }
}
