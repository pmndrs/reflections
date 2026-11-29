// W133: per-stage GPU ms (examples/ssr or the showcase, `?gpuTime&timing`, loop stopped; W128's `__p.stageTimes`) for
// configurations switched inside one page, alternated ABBA (odd rounds reversed) so drift cancels. Prelude (optional):
// CONFIGS = [{ name, settings?: {...} (P.setSettings), trace?: {...} (P.setTraceSettings), js?: 'statements' }],
// ROUNDS (4), N (30 frames per stageTimes), WARM (30 frames after load), SETTLE (6 frames after each switch), POSE.
// Returns per config and key the per-round medians, and per key the paired difference of each config vs the first.
const n = typeof N !== 'undefined' ? N : 30, warm = typeof WARM !== 'undefined' ? WARM : 30;
const settle = typeof SETTLE !== 'undefined' ? SETTLE : 6, rounds = typeof ROUNDS !== 'undefined' ? ROUNDS : 4;
const configs = typeof CONFIGS !== 'undefined' ? CONFIGS : [{ name: 'page' }];
P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
await P.step(warm);
const per = Object.fromEntries(configs.map((c) => [c.name, {}]));
const apply = async (c) => {
  if (c.settings) P.setSettings(c.settings);
  if (c.trace) P.setTraceSettings(c.trace);
  if (c.js) await (0, eval)(`(async (P) => { ${c.js} })`)(P);
  // after a rebuild the GPU times stay inflated (up to 2x) for a few seconds: wait, then settle
  await P.step(settle); await new Promise((ok) => setTimeout(ok, typeof SETTLE_MS !== 'undefined' ? SETTLE_MS : 3000)); await P.step(30);
};
for (let r = 0; r < rounds; r++) {
  for (const c of r % 2 ? [...configs].reverse() : configs) {
    await apply(c);
    const t = await P.stageTimes(n);
    for (const [k, v] of Object.entries(t?.ms ?? {})) (per[c.name][k] ??= []).push(v.med);
  }
}
const med = (a) => { const s = [...a].filter(Number.isFinite).sort((x, y) => x - y); return s.length ? +s[s.length >> 1].toFixed(4) : null; };
const base = configs[0].name;
const diff = {};
for (const c of configs.slice(1)) {
  diff[c.name] = {};
  for (const [k, a] of Object.entries(per[c.name])) {
    const b = per[base][k]; if (!b) continue;
    const d = a.map((x, i) => x - b[i]).filter(Number.isFinite);
    diff[c.name][k] = { med: med(d), min: +Math.min(...d).toFixed(4), max: +Math.max(...d).toFixed(4) };
  }
}
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { per, diff, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
