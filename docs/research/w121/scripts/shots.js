// W121 shots: views off / on (examples/ssr, loop stopped); prelude: POSE?, TAG, VIEWS
P.stop && P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
for (const v of [false, true]) {
  P.setSettings({ backFaceDepth: v, frameIndex: 7 });
  P.hybrid.resetHistory && P.hybrid.resetHistory();
  await P.step(6);
  for (const view of VIEWS) { P.setView(view); await P.step(1); save(`${TAG}-${view}-${v ? 'on' : 'off'}.png`, await P.shot()); }
}
return { errors: P.gpuErrors.slice(0, 3) };
