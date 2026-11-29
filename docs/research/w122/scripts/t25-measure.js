// W122 (T25): near-mirror misses from the full environment (h.missEnvRoughness) vs the probes, against the path tracer.
// The bench's Measure (K-frame mean vs the PT, 8-bit display) per config; then, from P.lastImages, over the glossy mask
// and its lower part (`floor`: glossy px below FLOOR_Y of the frame height): MAD (RGB), luma, and the gradient energy
// ratio to the PT's (mean squared neighbour difference of luma; < 1 blurrier than the PT, > 1 sharper or noisier).
// prelude: CONFIGS = [[name, {key: value}, [methods]], ...], POSE, SPP, FLOOR_Y
const configs = typeof CONFIGS !== 'undefined' ? CONFIGS : [['off', {}, ['ours-denoised']], ['missEnv 0.1', { 'h.missEnvRoughness': 0.1 }, ['ours-denoised']]];
const pose = typeof POSE !== 'undefined' ? POSE : 'hero';
const spp = typeof SPP !== 'undefined' ? SPP : 32;
const floorY = typeof FLOOR_Y !== 'undefined' ? FLOOR_Y : 0.6;
const lum = (a, i, s) => 0.2126 * a[i * s] + 0.7152 * a[i * s + 1] + 0.0722 * a[i * s + 2];
function grad(L, W, H, m) {
  let s = 0, c = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; if (!m[i]) continue;
    if (x + 1 < W && m[i + 1]) { const d = L[i + 1] - L[i]; s += d * d; c++; }
    if (y + 1 < H && m[i + W]) { const d = L[i + W] - L[i]; s += d * d; c++; }
  }
  return c ? s / c : 0;
}
const out = [];
for (const [name, set, methods] of configs) {
  for (const [k, v] of Object.entries(set)) P.setSetting(k, v);
  if (P.pending().methods.length) await P.rebuild();
  P.setPose(pose);
  const m = await P.measure({ samples: spp, warmup: 48, frames: 8, methods });
  const img = P.metrics.lastImages, [W, H] = m.size;
  const glossy = img.masks.get('glossy');
  const floor = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) floor[i] = glossy[i] && Math.floor(i / W) >= floorY * H ? 1 : 0;
  const refL = new Float32Array(W * H); for (let i = 0; i < W * H; i++) refL[i] = lum(img.ref, i, 4);
  const row = { name, spp: m.referenceSamples };
  for (const [rn, mask] of [['glossy', glossy], ['floor', floor]]) {
    const gPT = grad(refL, W, H, mask);
    let n = 0; for (let i = 0; i < W * H; i++) n += mask[i];
    const r = { px: n };
    for (const id of methods) {
      const mean = img.means.get(id); if (!mean) continue;
      const L = new Float32Array(W * H); let mad = 0, l = 0;
      for (let i = 0; i < W * H; i++) {
        L[i] = lum(mean, i, 3);
        if (!mask[i]) continue;
        mad += (Math.abs(mean[i * 3] - img.ref[i * 4]) + Math.abs(mean[i * 3 + 1] - img.ref[i * 4 + 1]) + Math.abs(mean[i * 3 + 2] - img.ref[i * 4 + 2])) / 3;
        l += L[i];
      }
      r[id] = { mad: +(mad / n).toFixed(2), luma: +(l / n).toFixed(1), gradRatio: +(grad(L, W, H, mask) / gPT).toFixed(3) };
    }
    let pl = 0; for (let i = 0; i < W * H; i++) if (mask[i]) pl += refL[i];
    r.ptLuma = +(pl / n).toFixed(1);
    row[rn] = r;
  }
  if (typeof SAVE !== 'undefined') {
    const png = (get) => { const c = new OffscreenCanvas(W, H), g = c.getContext('2d'), d = g.createImageData(W, H); for (let i = 0; i < W * H; i++) { for (let k = 0; k < 3; k++) d.data[i * 4 + k] = get(i, k); d.data[i * 4 + 3] = 255; } g.putImageData(d, 0, 0); return c.convertToBlob().then((b) => new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(b); })); };
    const tag = `${new URLSearchParams(location.search).get('scene')}-${pose}`.replace(/[^a-z0-9-]/gi, '');
    if (name === configs[0][0]) save(`${SAVE}-${tag}-pt.png`, await png((i, k) => img.ref[i * 4 + k]));
    for (const id of methods) { const mean = img.means.get(id); if (mean) save(`${SAVE}-${tag}-${name.replace(/[^a-z0-9.]/gi, '_')}-${id}.png`, await png((i, k) => mean[i * 3 + k])); }
  }
  out.push(row);
  log(row);
  for (const k of Object.keys(set)) P.setSetting(k, null);
  if (P.pending().methods.length) await P.rebuild();
}
return { out, errors: P.gpuErrors().slice(0, 3) };
