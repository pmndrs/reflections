// W133 (copy of W117's / W107's timing.js, configs ABBA): GPU ms of the core passes per configuration on the bench
// (bench.html?manual&...&size=1920x1080&aa=off&timestamps=1&left=ours-rt&right=ours-rt), render loop stopped, pass
// timestamps. Per config: set (rebuild if needed), warm up, then N single steps reading every pass timer after each;
// the median per round; configurations interleaved ROUNDS times, odd rounds reversed. Returns `per` in ab-stages.js's
// shape ({ config: { key: [round medians] } }) so campaign.mjs pairs the rounds.
// prelude (optional): METHOD, CONFIGS = [[name, {key: value}], ...], ROUNDS, N, POSE
const method = typeof METHOD !== 'undefined' ? METHOD : 'ours-rt';
const configs = typeof CONFIGS !== 'undefined' ? CONFIGS : [['off', {}], ['lobe 4', { 't.hitLobeOcclusionRays': 4 }]];
const rounds = typeof ROUNDS !== 'undefined' ? ROUNDS : 4, n = typeof N !== 'undefined' ? N : 30;
const pose = typeof POSE !== 'undefined' ? POSE : 'w50';
const med = (a) => { const s = [...a].filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
await P.setSides(method, method);
const per = Object.fromEntries(configs.map(([name]) => [name, {}]));
const stats = {};
for (let r = 0; r < rounds; r++) {
  for (const [name, set] of r % 2 ? [...configs].reverse() : configs) {
    for (const [k, v] of Object.entries(set)) P.setSetting(k, v);
    if (P.pending().methods.length) await P.rebuild();
    P.setPose(pose);
    await P.step(20); await new Promise((ok) => setTimeout(ok, 3000)); await P.step(30); // W133: settle after a rebuild
    const acc = {};
    for (let i = 0; i < n; i++) {
      await P.step(1);
      await new Promise((ok) => setTimeout(ok, 30)); // the timestamp readback resolves after the frame
      const t = P.timings()[method] ?? {};
      for (const [k, v] of Object.entries(t)) (acc[k] ??= []).push(v);
    }
    for (const [k, v] of Object.entries(acc)) (per[name][k] ??= []).push(+med(v).toFixed(4));
    if (P.traceStats) { const s = await P.traceStats(); stats[name] = s?.[method] ?? s; }
    log({ round: r, name, rt: per[name]['rt trace']?.at(-1), total: per[name]['reflections total']?.at(-1) });
    for (const k of Object.keys(set)) P.setSetting(k, null);
    if (P.pending().methods.length) await P.rebuild();
  }
}
return { method, per, stats, gpuErrors: P.gpuErrors().slice(0, 3) };
