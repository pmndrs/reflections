// W120 (T20, D5921): a skinned or morphed mesh's vertices in its current pose, on the CPU, for the traced copy of it
// (core's `RaytracerTraceProvider.setMeshPoses`). The same maths three's node materials run on the GPU, in the same order:
//
//   morph (MorphNode):    p = p0 + sum(influence_i x target_i)          (morphTargetsRelative; else x (target_i - p0)),
//                         normals likewise from `morphAttributes.normal`;
//   skinning (SkinningNode, `getSkinnedPosition` / `getSkinnedNormalAndTangent`):
//                         S = bindMatrixInverse x sum(w_k x boneMatrix_k) x bindMatrix,  p' = S p,  n' = mat3(S) n,
//                         boneMatrix = bone.matrixWorld x boneInverse (the skeleton's `boneMatrices`).
//
// Object space (the mesh's own, before matrixWorld), as the trace's mesh trees are; normals normalized.
import * as THREE from 'three/webgpu';

/** Whether a mesh deforms on the GPU: a SkinnedMesh with a skeleton, or morph targets with influences. */
export function isDeforming(mesh: THREE.Mesh): boolean {
  if ((mesh as THREE.InstancedMesh).isInstancedMesh) return false; // per-instance morphs (InstancedMesh.morphTexture) are not followed
  const skinned = (mesh as THREE.SkinnedMesh).isSkinnedMesh === true && !!(mesh as THREE.SkinnedMesh).skeleton && !!mesh.geometry.getAttribute('skinIndex');
  const morphed = !!mesh.geometry.morphAttributes.position?.length && !!mesh.morphTargetInfluences?.length;
  return skinned || morphed;
}

/** Reusable output arrays (grown on demand), so a pose per frame allocates nothing. */
export interface DeformBuffers { positions?: Float32Array; normals?: Float32Array | null }

type Attr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

const _m = new THREE.Matrix4();

/**
 * The mesh's vertices in its current pose: `positions` (and `normals` when the geometry has a normal attribute), `x, y, z`
 * per vertex in object space. Bone world matrices must be current (`scene.updateMatrixWorld()`); the skeleton's bone
 * matrices are recomputed here (`skeleton.update()`), as the renderer does before drawing.
 */
export function deformedVertices(mesh: THREE.Mesh, out: DeformBuffers = {}): { positions: Float32Array; normals: Float32Array | null } {
  const g = mesh.geometry;
  const position = g.getAttribute('position') as Attr;
  const normal = g.getAttribute('normal') as Attr | undefined;
  const n = position.count;
  const P = out.positions && out.positions.length === n * 3 ? out.positions : (out.positions = new Float32Array(n * 3));
  const hasNormals = !!normal && normal.count === n && normal.itemSize >= 3;
  const N = hasNormals ? (out.normals && out.normals.length === n * 3 ? out.normals : (out.normals = new Float32Array(n * 3))) : null;
  if (!hasNormals) out.normals = null;
  for (let i = 0; i < n; i++) {
    P[i * 3] = position.getX(i); P[i * 3 + 1] = position.getY(i); P[i * 3 + 2] = position.getZ(i);
    if (N) { N[i * 3] = normal!.getX(i); N[i * 3 + 1] = normal!.getY(i); N[i * 3 + 2] = normal!.getZ(i); }
  }

  // morph targets (base + weighted deltas), positions and normals
  const influences = mesh.morphTargetInfluences;
  const morphP = g.morphAttributes.position as Attr[] | undefined;
  const morphN = g.morphAttributes.normal as Attr[] | undefined;
  if (influences && morphP?.length) {
    const relative = g.morphTargetsRelative;
    const baseP = relative ? null : P.slice(), baseN = relative || !N ? null : N.slice();
    for (let t = 0; t < morphP.length; t++) {
      const w = influences[t] ?? 0;
      if (w === 0) continue;
      const a = morphP[t], b = N ? morphN?.[t] : undefined;
      for (let i = 0; i < n; i++) {
        P[i * 3] += w * (a.getX(i) - (baseP ? baseP[i * 3] : 0));
        P[i * 3 + 1] += w * (a.getY(i) - (baseP ? baseP[i * 3 + 1] : 0));
        P[i * 3 + 2] += w * (a.getZ(i) - (baseP ? baseP[i * 3 + 2] : 0));
        if (b && N) {
          N[i * 3] += w * (b.getX(i) - (baseN ? baseN[i * 3] : 0));
          N[i * 3 + 1] += w * (b.getY(i) - (baseN ? baseN[i * 3 + 1] : 0));
          N[i * 3 + 2] += w * (b.getZ(i) - (baseN ? baseN[i * 3 + 2] : 0));
        }
      }
    }
  }

  // skinning: per bone S_k = bindMatrixInverse x boneMatrix_k x bindMatrix, then per vertex sum(w_k S_k)
  const skinned = mesh as THREE.SkinnedMesh;
  const skinIndex = g.getAttribute('skinIndex') as Attr | undefined, skinWeight = g.getAttribute('skinWeight') as Attr | undefined;
  if (skinned.isSkinnedMesh && skinned.skeleton && skinIndex && skinWeight) {
    const skeleton = skinned.skeleton;
    skeleton.update();
    const bones = skeleton.bones.length;
    const S = new Float32Array(bones * 16);
    for (let k = 0; k < bones; k++) {
      _m.fromArray(skeleton.boneMatrices!, k * 16);
      _m.premultiply(skinned.bindMatrixInverse).multiply(skinned.bindMatrix);
      S.set(_m.elements, k * 16);
    }
    const M = new Float64Array(12);
    for (let i = 0; i < n; i++) {
      M.fill(0);
      for (let c = 0; c < 4; c++) {
        const w = skinWeight.getComponent(i, c);
        if (w === 0) continue;
        const o = skinIndex.getComponent(i, c) * 16;
        // column-major: rows 0-2 of the 3x4 affine part
        for (let r = 0; r < 3; r++) {
          M[r * 4] += w * S[o + r]; M[r * 4 + 1] += w * S[o + 4 + r]; M[r * 4 + 2] += w * S[o + 8 + r]; M[r * 4 + 3] += w * S[o + 12 + r];
        }
      }
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      for (let r = 0; r < 3; r++) P[i * 3 + r] = M[r * 4] * x + M[r * 4 + 1] * y + M[r * 4 + 2] * z + M[r * 4 + 3];
      if (N) {
        const nx = N[i * 3], ny = N[i * 3 + 1], nz = N[i * 3 + 2];
        for (let r = 0; r < 3; r++) N[i * 3 + r] = M[r * 4] * nx + M[r * 4 + 1] * ny + M[r * 4 + 2] * nz;
      }
    }
  }
  if (N) {
    for (let i = 0; i < n; i++) {
      const x = N[i * 3], y = N[i * 3 + 1], z = N[i * 3 + 2], l = Math.hypot(x, y, z);
      if (l > 0) { N[i * 3] = x / l; N[i * 3 + 1] = y / l; N[i * 3 + 2] = z / l; }
    }
  }
  return { positions: P, normals: N };
}
