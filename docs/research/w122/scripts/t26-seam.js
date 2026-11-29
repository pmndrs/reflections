// W122 (T26): W31's "re-bake ~8 luma darker" on the seam page (examples/ssr?manual&denoise=1, mirrorWall floor r 0.3).
// The seam metric's bias (probe - hit) and step after the page's bake, after a re-bake with the probe node installed
// (bounces 1), after a re-bake without the node (lit by three's PMREM, as the first bake), and after restoring the
// floor's own roughness and re-baking. setFloorRoughness does not re-bake: the page's probes hold the floor as loaded.
const THREE = P.THREE;
await P.load('mirrorWall');
P.stop();
let floor = null, area = 0;
P.kit.scene.traverse((o) => {
  if (!o.isMesh || o.geometry.type !== 'PlaneGeometry' || o.getWorldDirection(new THREE.Vector3()).y < 0.99) return;
  const g = o.geometry.parameters, s = o.getWorldScale(new THREE.Vector3()), a = g.width * g.height * s.x * s.y;
  if (a > area) { area = a; floor = o; }
});
const r0 = floor.material.roughness;
P.setFloorRoughness(0.3);
const seam = async () => { const s = await P.seamStats({ rmin: 0.05, rmax: 0.45 }); return `step ${s.step.toFixed(2)} bias ${s.bias.toFixed(2)} (${s.blocks} blocks)`; };
const res = { floorRoughnessAsLoaded: r0 };
res.pageBake = await seam();
await P.rebake({ bounces: 1 }); res.rebakeNode = await seam();
const keep = P.kit.scene.environmentNode;
P.kit.scene.environmentNode = null;
await P.rebake({ bounces: 1 });
P.kit.scene.environmentNode = keep;
res.rebakeNoNode = await seam();
floor.material.roughness = r0;
await P.rebake({ bounces: 1 });
P.setFloorRoughness(0.3);
res.rebakeFloorAsLoaded = await seam();
return res;
