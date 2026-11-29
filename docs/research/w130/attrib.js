(async () => {
  const P = window.__p;
  const [W, H] = P.info().size; const N = W * H;
  const method = P.info().sides[0];
  const decode = async (url) => { const img = new Image(); img.src = url; await img.decode(); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, W, H).data; };
  const CONFIGS = window.__ATTRIB_CONFIGS ?? [
    { label: 'defaults', set: { 'h.missEnvRoughness': null, 'h.missEnvTraced': null } },
    { label: 'tracedBg', set: { 'h.missEnvRoughness': 0.447, 'h.missEnvTraced': 1 } },
  ];
  const apply = async (set) => { for (const [k, v] of Object.entries(set)) P.setSetting(k, v); const pend = P.pending(); if (pend.methods.length) await P.rebuild(); else { P.setSetting('h.missEnvTraced', P.getSetting('h.missEnvTraced') === null ? null : Number(P.getSetting('h.missEnvTraced'))); await P.rebuild(); } await P.step(2); };
  // source classes over K frames (rtSource view)
  await apply(CONFIGS[0].set);
  P.setSetting('view', 'rtSource');
  await P.step(30);
  const K = 16, miss = new Uint8Array(N), hit = new Uint8Array(N), other = new Uint8Array(N);
  for (let k = 0; k < K; k++) {
    const d = await decode(await P.shot());
    for (let i = 0; i < N; i++) {
      const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
      if (r > g + 50 && b > g + 50) miss[i]++;
      else if (b > r + 50 && b >= g - 10) hit[i]++;
      else if (g > r + 50 && g > b + 50) other[i]++; // screen-space hit
    }
  }
  P.setSetting('view', null);
  const mk = (f) => { const m = new Uint8Array(N); let n = 0; for (let i = 0; i < N; i++) if (f(i)) { m[i] = 1; n++; } return [m, n]; };
  const classes = {
    alwaysMiss: mk((i) => miss[i] === K),
    mixedHitMiss: mk((i) => miss[i] > 0 && miss[i] < K && hit[i] > 0),
    missSometimes: mk((i) => miss[i] > 0),
    tracedHitOnly: mk((i) => hit[i] > 0 && miss[i] === 0),
    ssrOnly: mk((i) => other[i] === K),
  };
  const regions = Object.fromEntries(Object.entries(classes).map(([k, [m]]) => [k, m]));
  const out = { method, px: Object.fromEntries(Object.entries(classes).map(([k, [, n]]) => [k, n])), configs: {} };
  for (const c of CONFIGS) {
    await apply(c.set);
    const o = await P.metrics.orbitFlicker({ method, regions });
    const s = await P.metrics.speckle({ method, regions });
    out.configs[c.label] = Object.fromEntries(Object.keys(regions).map((k) => [k, { std: +o.regions[k].std.toFixed(4), d2: +o.regions[k].d2.toFixed(4), mean: +o.regions[k].mean.toFixed(2), speckle: +s.regions[k].pct.toFixed(4) }]));
  }
  return out;
})()
