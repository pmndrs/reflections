// W122 (T26): the page's first bake runs with scene.environmentNode = null (the probe node needs a baked set), so its
// default second bounce (D4300) captures through three's PMREM again: a no-op. Seam bias / step (mirrorWall floor r 0.3)
// after the page's bake, then after re-bakes with the node installed (bounces 1, 2, 3, 2).
await P.load(new URLSearchParams(location.search).get('scene') ?? 'mirrorWall');
P.stop();
if (P.kit.id === 'mirrorWall') P.setFloorRoughness(0.3);
const seam = async () => { const s = await P.seamStats({ rmin: 0.05, rmax: 0.45 }); return `step ${s.step.toFixed(2)} bias ${s.bias.toFixed(2)} (${s.blocks} blocks)`; };
const res = {};
res.pageBake = await seam();
for (const [i, b] of [1, 2, 3, 2].entries()) { await P.rebake({ bounces: b }); res[`rebake${i}_b${b}`] = await seam(); }
return res;
