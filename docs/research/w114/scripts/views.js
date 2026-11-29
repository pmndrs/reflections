// W114: debug views of ours-raw on the line-spread scene (one frame each, after warm-up), saved as PNGs.
// Prelude: CONFIGS = [[name, {benchKey: value}], ...], VIEWS = ['confidence', ...], optional ROUGH, SCENE, FRAMES.
const BASE = { aa: null, 's.hitColorFilter': null, 's.hitColorConeScale': null, 's.mirrorBias': null, 's.mirrorBiasCompensate': null };
await P.load(typeof SCENE !== 'undefined' ? SCENE : 'lineSpread');
await P.setSides('ours-raw', 'ours-raw');
for (const [name, s] of CONFIGS) {
  for (const [k, v] of Object.entries({ ...BASE, tone: 'neutral', floorRoughness: typeof ROUGH !== 'undefined' ? ROUGH : 0.3, ...s })) if ((P.getSetting(k) ?? null) !== (v === null ? null : String(v))) P.setSetting(k, v);
  await P.rebuild();
  P.setPose('e15');
  for (const view of VIEWS) {
    P.setSetting('view', view); await P.rebuild();
    await P.step(typeof FRAMES !== 'undefined' ? FRAMES : 40);
    save(`${name}-${view}.png`, await P.shot());
  }
  P.setSetting('view', null);
}
return P.gpuErrors().slice(0, 3);
