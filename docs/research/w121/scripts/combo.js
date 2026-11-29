// W121 x W124: backFaceDepth and hitRecursion together (examples/ssr ?hit=final, loop stopped): every combination
// compiles and runs without validation errors; misses, mirror-panel confidence and the radiance hash per combination.
P.stop && P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
const out = [];
for (const [bf, rec] of [[false, 0], [true, 0], [false, 1], [true, 1]]) {
  P.setSettings({ backFaceDepth: bf, hitRecursion: rec, frameIndex: 7 });
  P.hybrid.resetHistory && P.hybrid.resetHistory();
  await P.step(10);
  const s = await P.stats();
  out.push({ backFaceDepth: bf, hitRecursion: rec, misses: s.misses, panelConf: +s.facingPanelConfidence.toFixed(4), nonFinite: s.nonFinite, hash: await P.radianceHash(7), errors: P.gpuErrors.length });
}
log(out);
return { errors: P.gpuErrors.slice(0, 3) };
