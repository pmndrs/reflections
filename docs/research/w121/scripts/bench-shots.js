// W121: bench shots, one method full frame, per config (bench.html?manual&left=<m>&right=<m>); prelude: TAG, POSE, CONFIGS = [[name, {key: value}]]
const pose = typeof POSE !== 'undefined' ? POSE : 'w50';
P.setSplit(1);
for (const [name, set] of CONFIGS) {
  for (const [k, v] of Object.entries(set)) P.setSetting(k, v);
  if (P.pending().methods.length) await P.rebuild();
  P.setPose(pose);
  P.reset();
  await P.step(48);
  save(`${TAG}-${name}.png`, await P.shot());
  for (const k of Object.keys(set)) P.setSetting(k, null);
  if (P.pending().methods.length) await P.rebuild();
}
return { errors: P.gpuErrors().slice(0, 3) };
