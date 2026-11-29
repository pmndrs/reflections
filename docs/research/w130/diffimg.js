(async () => {
  const P = window.__p;
  const [W, H] = P.info().size; const N = W * H;
  const decode = async (url) => { const img = new Image(); img.src = url; await img.decode(); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, W, H).data; };
  const apply = async (set) => { for (const [k, v] of Object.entries(set)) P.setSetting(k, v); const v = P.getSetting('h.missEnvTraced'); P.setSetting('h.missEnvTraced', v === null ? null : Number(v)); await P.rebuild(); await P.step(2); };
  const views = window.__VIEWS ?? ['signal'];
  const A = window.__A ?? {}, B = window.__B ?? { 'h.missEnvRoughness': 0.447, 'h.missEnvTraced': 2 };
  const out = {};
  const shots = async () => { const r = {}; for (const v of views) { P.setSetting('view', v); await P.step(1); r[v] = await P.shot(); } P.setSetting('view', null); return r; };
  await apply(A); await P.step(30); const a = await shots();
  await apply(B); await P.step(30); const b = await shots();
  for (const v of views) {
    const da = await decode(a[v]), db = await decode(b[v]);
    const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); const id = g.createImageData(W, H);
    let n = 0;
    for (let i = 0; i < N; i++) {
      const d = Math.abs(da[i * 4] - db[i * 4]) + Math.abs(da[i * 4 + 1] - db[i * 4 + 1]) + Math.abs(da[i * 4 + 2] - db[i * 4 + 2]);
      if (d > 6) n++;
      id.data[i * 4] = Math.min(255, d * 4); id.data[i * 4 + 1] = da[i * 4 + 1] * 0.3; id.data[i * 4 + 2] = da[i * 4 + 2] * 0.3; id.data[i * 4 + 3] = 255;
    }
    g.putImageData(id, 0, 0);
    out[`diff_${v}`] = c.toDataURL('image/png'); out[`n_${v}`] = n; out[`a_${v}`] = a[v]; out[`b_${v}`] = b[v];
  }
  return out;
})()
