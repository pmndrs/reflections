// W118: shots of the contact scene's views with specOcc on, RT off (where the dark rims come from).
// prelude: TAG = '<name>', POSE (optional), VIEWS (optional)
P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
P.setSpecOcc(true);
const views = typeof VIEWS !== 'undefined' ? VIEWS : ['final', 'confidence', 'hitDistance', 'specularOcclusion', 'ao'];
for (const v of views) {
  P.setView(v); P.hybrid.resetHistory(); P.ssr.resetHistory(); P.aa.reset();
  for (let i = 0; i < (v === 'final' ? 90 : 4); i++) await P.step(1);
  save(`${TAG}-${v}.png`, await P.shot());
}
return P.gpuErrors;
