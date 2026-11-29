// W121: shots per config (examples/ssr ?rt=1 so RT can be toggled, loop stopped); prelude: POSE?, TAG, VIEWS, CONFIGS = [{ name, rt, bf, s? }]
P.stop && P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
for (const c of CONFIGS) {
  P.setRT(!!c.rt);
  P.setSettings({ backFaceDepth: c.bf, frameIndex: 7, ...(c.s ?? {}) });
  P.hybrid.resetHistory && P.hybrid.resetHistory();
  await P.step(8);
  for (const view of VIEWS) { P.setView(view); await P.step(1); save(`${TAG}-${view}-${c.name}.png`, await P.shot()); }
  if (typeof STATS !== 'undefined') { const s = await P.stats(); log({ name: c.name, misses: s.misses, rays: s.rays, wall: s.wall, panelConf: s.facingPanelConfidence, floorConf: s.mirrorFloorConfidence }); }
}
return { errors: P.gpuErrors.slice(0, 3) };
