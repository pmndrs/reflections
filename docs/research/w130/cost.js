(async () => {
  const P = window.__p;
  const configs = window.__COST ?? [
    { label: 'defaults', set: { 's.traceBackgroundMisses': null, 'h.missEnvRoughness': null, 'h.missEnvTraced': null } },
    { label: 'tracedBg', set: { 's.traceBackgroundMisses': true, 'h.missEnvRoughness': 0.447, 'h.missEnvTraced': 1 } },
  ];
  const out = {};
  for (let rep = 0; rep < 3; rep++) {
    for (const c of configs) {
      for (const [k, v] of Object.entries(c.set)) P.setSetting(k, v);
      const v = P.getSetting('h.missEnvTraced'); P.setSetting('h.missEnvTraced', v === null ? null : Number(v));
      await P.rebuild(); await P.step(40);
      const samples = [];
      for (let i = 0; i < 20; i++) { await P.step(1); samples.push(P.timings()); }
      const st = await P.traceStats();
      const side = Object.keys(samples[0])[0];
      const keys = Object.keys(samples[0][side]);
      const med = Object.fromEntries(keys.map((k) => { const a = samples.map((s) => s[side][k]).filter((x) => x !== undefined).sort((x, y) => x - y); return [k, +a[a.length >> 1].toFixed(3)]; }));
      (out[c.label] ??= []).push({ traced: st[side]?.traced, tracedMisses: st[side]?.tracedMisses, med });
    }
  }
  return out;
})()
