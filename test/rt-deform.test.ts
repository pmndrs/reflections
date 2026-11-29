import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { deformedVertices, isDeforming } from '../packages/three/src/trace/deform';

// W120 (T20, D5921): the CPU pose of a skinned / morphed mesh the traced copy refits to, against three's own CPU path
// (`Mesh.getVertexPosition`: morph targets, then `SkinnedMesh.applyBoneTransform`). The GPU side (the refit trees and the
// patched scene copy against THREE.Raycaster) is `pnpm check -- --only rt-deform`.
function skinnedColumn() {
  const geometry = new THREE.CylinderGeometry(0.2, 0.3, 2, 12, 8);
  geometry.translate(0, 1, 0);
  const pos = geometry.getAttribute('position');
  const index: number[] = [], weight: number[] = [];
  for (let i = 0; i < pos.count; i++) { const y = pos.getY(i) / 2; index.push(0, 1, 0, 0); weight.push(1 - y, y, 0, 0); }
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(index, 4));
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weight, 4));
  // one morph target (absolute): wider at the top
  const target = pos.clone();
  for (let i = 0; i < target.count; i++) target.setX(i, target.getX(i) * (1 + target.getY(i) * 0.3));
  geometry.morphAttributes.position = [target];
  const root = new THREE.Bone(), tip = new THREE.Bone();
  tip.position.y = 1;
  root.add(tip);
  const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshStandardMaterial());
  mesh.add(root);
  mesh.position.set(1, 0, -2);
  mesh.rotation.y = 0.4;
  mesh.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton([root, tip]));
  mesh.updateMorphTargets();
  return { mesh, root, tip };
}

describe('deformed vertices (W120)', () => {
  it('flags skinned and morphed meshes, not plain or instanced ones', () => {
    const { mesh } = skinnedColumn();
    expect(isDeforming(mesh)).toBe(true);
    expect(isDeforming(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()))).toBe(false);
    const morph = new THREE.Mesh(mesh.geometry.clone().deleteAttribute('skinIndex'), new THREE.MeshBasicMaterial());
    morph.updateMorphTargets();
    expect(isDeforming(morph)).toBe(true);
    expect(isDeforming(new THREE.InstancedMesh(mesh.geometry, new THREE.MeshBasicMaterial(), 2))).toBe(false);
  });

  it('matches three\'s CPU skinning + morph (getVertexPosition) in a bent pose; normals unit', () => {
    const { mesh, tip } = skinnedColumn();
    tip.rotation.z = 0.7;
    tip.rotation.x = -0.3;
    mesh.morphTargetInfluences![0] = 0.6;
    mesh.updateMatrixWorld(true);
    const { positions, normals } = deformedVertices(mesh);
    const v = new THREE.Vector3();
    let maxErr = 0, moved = 0;
    for (let i = 0; i < positions.length / 3; i++) {
      mesh.getVertexPosition(i, v);
      maxErr = Math.max(maxErr, Math.abs(v.x - positions[i * 3]), Math.abs(v.y - positions[i * 3 + 1]), Math.abs(v.z - positions[i * 3 + 2]));
      const p = mesh.geometry.getAttribute('position');
      moved = Math.max(moved, Math.hypot(v.x - p.getX(i), v.y - p.getY(i), v.z - p.getZ(i)));
      expect(Math.hypot(normals![i * 3], normals![i * 3 + 1], normals![i * 3 + 2])).toBeCloseTo(1, 5);
    }
    expect(moved).toBeGreaterThan(0.3); // the pose is far from the bind pose
    expect(maxErr).toBeLessThan(1e-5);
  });

  it('reuses its output arrays', () => {
    const { mesh } = skinnedColumn();
    const out = {};
    const a = deformedVertices(mesh, out), b = deformedVertices(mesh, out);
    expect(b.positions).toBe(a.positions);
    expect(b.normals).toBe(a.normals);
  });
});
