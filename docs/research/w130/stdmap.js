(async () => {
  const P = window.__p;
  const [W, H] = P.info().size; const N = W * H;
  const decode = async (url) => { const img = new Image(); img.src = url; await img.decode(); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, W, H).data; };
  const apply = async (set) => { for (const [k, v] of Object.entries(set)) P.setSetting(k, v); const v = P.getSetting('h.missEnvTraced'); P.setSetting('h.missEnvTraced', v === null ? null : Number(v)); await P.rebuild(); await P.step(2); };
  const A = window.__A ?? {}, B = window.__B ?? { 'h.missEnvRoughness': 0.447, 'h.missEnvTraced': 1 };
  const view = window.__VIEW ?? null;
  const [pos0, tgt] = P.view();
  const yaw = (deg) => { const a = deg * Math.PI / 180; const dx = pos0[0] - tgt[0], dz = pos0[2] - tgt[2]; P.setView([tgt[0] + dx * Math.cos(a) - dz * Math.sin(a), pos0[1], tgt[2] + dx * Math.sin(a) + dz * Math.cos(a)], tgt); };
  const lum = (d) => { const l = new Float32Array(N); for (let i = 0; i < N; i++) l[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]; return l; };
  async function orbit() {
    yaw(0); P.reset(); await P.step(60);
    const s = new Float64Array(N), s2 = new Float64Array(N); let n = 0;
    const seq = []; for (let k = 1; k <= 5; k++) seq.push(k); for (let k = 4; k >= -5; k--) seq.push(k); for (let k = -4; k <= 0; k++) seq.push(k);
    for (let pass = 0; pass < 12; pass++) {
      for (const k of seq) {
        yaw(k * 0.1);
        if (k === 0) { const l = lum(await decode(await P.shot())); for (let i = 0; i < N; i++) { s[i] += l[i]; s2[i] += l[i] * l[i]; } n++; }
        else await P.step(1);
      }
    }
    yaw(0);
    const std = new Float32Array(N); for (let i = 0; i < N; i++) { const m = s[i] / n; std[i] = Math.sqrt(Math.max(0, s2[i] / n - m * m)); }
    return std;
  }
  if (view) P.setSetting('view', view);
  await apply(A); const sa = await orbit();
  await apply(B); const sb = await orbit();
  P.setSetting('view', 'rtSource'); await P.step(3); const src = await decode(await P.shot()); P.setSetting('view', null);
  const png = (f) => { const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); const id = g.createImageData(W, H); for (let i = 0; i < N; i++) { const [r, gg, b] = f(i); id.data[i * 4] = r; id.data[i * 4 + 1] = gg; id.data[i * 4 + 2] = b; id.data[i * 4 + 3] = 255; } g.putImageData(id, 0, 0); return c.toDataURL('image/png'); };
  let ta = 0, tb = 0, up = 0, dn = 0;
  for (let i = 0; i < N; i++) { ta += sa[i]; tb += sb[i]; const d = sb[i] - sa[i]; if (d > 0) up += d; else dn -= d; }
  return {
    meanA: ta / N, meanB: tb / N, up: up / N, down: dn / N,
    heatA: png((i) => [Math.min(255, sa[i] * 40), Math.min(255, sa[i] * 40), Math.min(255, sa[i] * 40)]),
    heatDiff: png((i) => { const d = sb[i] - sa[i]; const g = src[i * 4 + 1] * 0.25; return [d > 0 ? Math.min(255, d * 60) : 0, g, d < 0 ? Math.min(255, -d * 60) : 0]; }),
  };
})()
