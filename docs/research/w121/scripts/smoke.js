// W121 smoke: blendStats (W22 classes) + stats (wall / streak) with the back-face layer off / on (examples/ssr, loop stopped); prelude may set POSE
P.stop && P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
const out = [];
const pick = (b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, typeof v === 'object' ? { px: v.px, zero: +v.zero.toFixed(4), confident: +v.confident.toFixed(4), meanWeight: +v.meanWeight.toFixed(4) } : +v.toFixed(4)]));
for (const v of [false, true]) {
  P.setSettings({ backFaceDepth: v, frameIndex: 7 });
  P.hybrid.resetHistory && P.hybrid.resetHistory();
  await P.step(6);
  const s = await P.stats();
  out.push({ v, blend: pick(await P.blendStats()), misses: s.misses, rays: s.rays, wall: s.wall, floorConf: s.mirrorFloorConfidence, panelConf: s.facingPanelConfidence, hash: await P.radianceHash(7) });
}
log(out);
return { errors: P.gpuErrors.slice(0, 3) };
