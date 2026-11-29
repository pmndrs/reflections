// W127 (T54): examples/ssr's procedural kit scenes on the tuning bench (examples/showcase/bench.html `?scene=kit-<id>`), so
// every method, Measure and the path-traced reference work on them. The scene is the kit's own (examples/shared/scenes.ts:
// the same geometry, materials, probe volumes, sky and camera views, pose names = the kit's view names), with two changes
// every method sees alike (D6060):
//
// - the kit's hemisphere fill light (studioLights' 0.5) is removed: the path tracer takes directional lights (the sun),
//   point lights (as small emissive spheres) and the environment, not hemisphere / ambient lights. Without this the
//   raster methods carry a diffuse fill the reference lacks, on every surface and in every reflection of one.
// - an animated kit (moving) is posed once at `KIT_POSE_TIME` and stays there (the bench's scenes are stills; the path
//   tracer has no motion).
//
// The kits' sky (`skyEnvironment`) is a float equirect DataTexture with flipY off (row 0 = straight down); the PT scene
// conversion (examples/showcase/src/compare/ptScene.ts) reads it in three's orientation.
import * as THREE from 'three/webgpu';
import { SCENES, TEST_SCENES } from '..';
import type { KitScene, SceneFactory } from '../kit';
import type { ShowcaseEntry, ShowcaseFloor, ShowcaseScene } from '../../showcase/src/scenes';

/** The time `moving` is frozen at: the knot over the floor's right half, the ball in mid-bounce on the left. */
export const KIT_POSE_TIME = 1;

/** The kit scenes T54 measures (examples/ssr's scene list, plus thinPost). */
export const KIT_IDS = ['contact', 'mirrorWall', 'moving', 'facingMirrors', 'offscreen', 'roughnessRamp', 'thinPost', 'boxRoom'] as const;

/** The floor plane `floor()` adds: a horizontal PlaneGeometry mesh at y = 0, the largest one. */
function findFloor(scene: THREE.Scene): THREE.Mesh | null {
  let best: THREE.Mesh | null = null, area = 0;
  scene.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !(m.geometry instanceof THREE.PlaneGeometry) || Math.abs(m.rotation.x + Math.PI / 2) > 1e-3 || Math.abs(m.position.y) > 1e-3) return;
    const { width, height } = m.geometry.parameters;
    if (width * height > area) { area = width * height; best = m; }
  });
  return best;
}

async function kitShowcase(factory: SceneFactory, aspect: number): Promise<ShowcaseScene> {
  const kit: KitScene = await factory({ aspect });
  kit.update?.(KIT_POSE_TIME);
  const drop: THREE.Object3D[] = [];
  kit.scene.traverse((o) => { if ((o as THREE.HemisphereLight).isHemisphereLight || (o as THREE.AmbientLight).isAmbientLight) drop.push(o); });
  for (const o of drop) o.removeFromParent();
  kit.scene.updateMatrixWorld(true);
  const floorMesh = findFloor(kit.scene);
  const mat = floorMesh?.material as THREE.MeshStandardMaterial | undefined;
  const floor: ShowcaseFloor = {
    kinds: null, roughness: mat?.roughness ?? 0, polishable: false,
    setRoughness(v) { if (mat) { mat.roughness = v; this.roughness = v; } },
  };
  return {
    id: `kit-${kit.id}`, title: `${kit.title} (examples/ssr kit)`, credit: 'procedural (examples/shared/scenes.ts; W127 on the bench)',
    scene: kit.scene, camera: kit.camera, views: kit.views, probes: kit.probes, floor, exposure: 1,
    bake: { near: 0.05, far: 60 }, // examples/ssr's bake
  };
}

/** The bench entries (`kit-<id>`): procedural, no asset or HDRI file. */
export const KIT_SCENES: ShowcaseEntry[] = KIT_IDS.map((id) => {
  const factory = SCENES[id] ?? TEST_SCENES[id];
  return { id: `kit-${id}`, title: `${id} (examples/ssr kit)`, asset: '', hdri: '', build: (a: number) => kitShowcase(factory, a) };
});
