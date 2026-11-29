// three → core's @pmndrs/raytracer trace provider (docs/SPEC.md "Trace seam", P1.5; the only provider since W89). The provider lives in core
// (`createRaytracerTraceProvider`); this file turns three objects into its engine-free inputs (the same ones
// `bvhTraceSceneFromObjects` builds: positions, indices, vertex normals, world matrices, material ids) and three's
// lights into the provider's own (for `raytracerHitShading`):
//
// - the brightest DirectionalLight is the sun (`colour x intensity` = irradiance, travelling from the light to its
//   target); @pmndrs/raytracer holds one sun, the others are dropped (D5201);
// - the environment is what `options.environment` says (constant radiance or an equirect map with CPU data);
//   three's own `scene.environment` is not read (a GPU texture, no CPU copy);
// - emissive meshes are lights by their material (@pmndrs/raytracer's scene copy builds the triangle lights).
import * as THREE from 'three/webgpu';
import {
  createRaytracerTraceProvider, type RaytracerTraceScene as BvhTraceScene, type RaytracerEnvironment, type RaytracerSun, type RaytracerTraceProvider,
  type RaytracerTraceProviderOptions,
} from '@pmndrs/reflections-core';
import { bvhTraceSceneFromObjects, type TraceSceneFromObjectsOptions, type ThreeBvhTraceScene } from './traceSceneFromObjects';
import { deformedVertices, type DeformBuffers } from './deform';

export interface RaytracerFromObjectsOptions extends RaytracerTraceProviderOptions, TraceSceneFromObjectsOptions {
  /** The environment `traceHitShade` samples. Default none (black). */
  environment?: RaytracerEnvironment | null;
  /** The sun. Default: the brightest visible DirectionalLight under `objects` (null: none). */
  sun?: RaytracerSun | null;
  /**
   * W120 (T20, D5921): `refit()` re-poses the deforming meshes (skinned / morphed, `deforming`) on every `poseEvery`-th call.
   * Default 1 (every call). Each pose costs a CPU pass over the mesh's vertices and triangles plus an upload of its tree.
   */
  poseEvery?: number;
}

/** The brightest visible DirectionalLight under `objects` as a sun (direction it travels, irradiance), or null. */
export function sunFromObjects(objects: THREE.Object3D | THREE.Object3D[]): RaytracerSun | null {
  let best: RaytracerSun | null = null, bestLum = 0;
  const p = new THREE.Vector3(), t = new THREE.Vector3();
  for (const root of ([] as THREE.Object3D[]).concat(objects)) {
    root.traverseVisible((o) => {
      const light = o as THREE.DirectionalLight;
      if (!light.isDirectionalLight) return;
      const c = light.color, k = light.intensity;
      const lum = (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) * k;
      if (lum <= bestLum) return;
      light.getWorldPosition(p);
      light.target.getWorldPosition(t);
      const d = t.sub(p).normalize();
      bestLum = lum;
      best = { direction: [d.x, d.y, d.z], irradiance: [c.r * k, c.g * k, c.b * k] };
    });
  }
  return best;
}

/** A core @pmndrs/raytracer provider plus the three objects behind it, so it can follow them. */
export interface ThreeRaytracerTraceProvider extends ThreeBvhTraceScene {
  provider: RaytracerTraceProvider;
  scene: BvhTraceScene;
  /**
   * Objects moved (same meshes, current world matrices): new top level and scene copy, mesh trees untouched. W120: the
   * deforming meshes (skinned / morphed) are posed too (their trees refit, see `poseEvery`), and the scene copy is
   * rebuilt only when a world matrix changed since the last call. Call it after `scene.updateMatrixWorld()`.
   */
  refit(): void;
  /** W120: what the last `refit()` did: CPU ms, meshes posed, whether matrices moved. */
  readonly lastRefit: { ms: number; posed: number; moved: boolean; poseMs: number; copy: 'patched' | 'rebuilt' | null } | null;
}

/**
 * Build core's @pmndrs/raytracer trace provider over three objects:
 *
 *   const { provider, refit } = await createRaytracerTraceProviderFromObjects(device, scene);
 *   ssr.setTraceProvider(provider);
 *   // per frame for moving objects: scene.updateMatrixWorld(); refit();
 */
export async function createRaytracerTraceProviderFromObjects(
  device: GPUDevice,
  objects: THREE.Object3D | THREE.Object3D[],
  options: RaytracerFromObjectsOptions = {},
): Promise<ThreeRaytracerTraceProvider> {
  const built = bvhTraceSceneFromObjects(objects, options);
  const sun = options.sun === undefined ? sunFromObjects(objects) : options.sun;
  const scene: BvhTraceScene = { ...built.scene, lights: { sun, environment: options.environment ?? null } };
  const provider = await createRaytracerTraceProvider(device, scene, options);
  const m = new THREE.Matrix4(), w = new THREE.Matrix4();
  const poseEvery = Math.max(1, Math.floor(options.poseEvery ?? 1));
  const buffers = built.deforming.map((): DeformBuffers => ({}));
  // W123 (T72): each deforming mesh's pose inputs at its last pose (bone world matrices, bind matrix inverse, morph
  // influences); a mesh whose inputs did not move is not posed again, so refit() every frame costs ~nothing at rest
  const poseKeys = built.deforming.map(({ mesh }) => poseKey(mesh).key);
  // the matrices the scene copy was last built with (W120: an unchanged set skips the copy's rebuild); W123: this
  // call's are gathered into one reused array, with no allocation unless something moved
  const last = Float32Array.from(scene.instances.flatMap((i) => Array.from(i.matrixWorld)));
  const current = new Float32Array(last.length);
  let calls = 0;
  const result: ThreeRaytracerTraceProvider = {
    ...built,
    scene,
    provider,
    lastRefit: null,
    refit() {
      const t0 = performance.now();
      let posed = 0, poseMs = 0, copy: 'patched' | 'rebuilt' | null = null;
      if (built.deforming.length && calls++ % poseEvery === 0) {
        const poses = [];
        for (let i = 0; i < built.deforming.length; i++) {
          const { mesh, tree } = built.deforming[i];
          const k = poseKey(mesh, poseKeys[i]);
          if (!k.changed) continue;
          poseKeys[i] = k.key;
          poses.push({ mesh: tree, ...deformedVertices(mesh, buffers[i]) });
        }
        if (poses.length) {
          provider.setMeshPoses(poses);
          posed = poses.length;
          poseMs = provider.lastPose?.ms ?? 0;
          copy = provider.lastPose?.copy ?? null;
        }
      }
      built.sources.forEach(({ mesh, instanceId }, i) => {
        if (instanceId < 0) { current.set(mesh.matrixWorld.elements, i * 16); return; }
        (mesh as THREE.InstancedMesh).getMatrixAt(instanceId, m);
        current.set(w.multiplyMatrices(mesh.matrixWorld, m).elements, i * 16);
      });
      let moved = false;
      for (let k = 0; k < current.length; k++) if (current[k] !== last[k]) { moved = true; break; }
      if (moved) {
        const matrices = built.sources.map(({ mesh, instanceId }) => {
          if (instanceId < 0) return mesh.matrixWorld.elements;
          (mesh as THREE.InstancedMesh).getMatrixAt(instanceId, m);
          return new THREE.Matrix4().multiplyMatrices(mesh.matrixWorld, m).elements;
        });
        provider.setTransforms(matrices);
        last.set(current);
        copy = 'rebuilt';
      }
      (result as { lastRefit: ThreeRaytracerTraceProvider['lastRefit'] }).lastRefit = { ms: performance.now() - t0, posed, moved, poseMs, copy };
    },
  };
  return result;
}

/**
 * W123: what a deforming mesh's object-space pose depends on: its bones' world matrices and bind matrix inverse
 * (skinning) and its morph influences, as f32. With `previous` (same length) it is written in place; `changed` says
 * whether any value differs from it.
 */
function poseKey(mesh: THREE.Mesh, previous?: Float32Array): { key: Float32Array; changed: boolean } {
  const skinned = mesh as THREE.SkinnedMesh;
  const bones = skinned.isSkinnedMesh && skinned.skeleton ? skinned.skeleton.bones : [];
  const influences = mesh.morphTargetInfluences ?? [];
  const n = bones.length * 16 + (bones.length ? 16 : 0) + influences.length;
  const key = previous && previous.length === n ? previous : new Float32Array(n);
  let changed = key !== previous, o = 0;
  const put = (v: number) => { const f = Math.fround(v); if (key[o] !== f) { key[o] = f; changed = true; } o++; };
  for (const bone of bones) for (const e of bone.matrixWorld.elements) put(e);
  if (bones.length) for (const e of skinned.bindMatrixInverse.elements) put(e);
  for (const v of influences) put(v);
  return { key, changed };
}
