// W114: the line-spread scene's vertical profile (column mean of linear luma over the middle 60 % of the width)
// for the PT and each config's ours-raw mean, so the energy and its position can be compared row by row.
// Prelude: CONFIGS = [[name, {benchKey: value}], ...], optional ROUGH (one value), SAMPLES, SCENE, METHOD.
const method = typeof METHOD !== 'undefined' ? METHOD : 'ours-raw';
const BASE = { aa: null, 's.hitColorFilter': null, 's.hitColorConeScale': null, 's.mirrorBias': null, 's.mirrorBiasCompensate': null, 's.hitColorPyramidOddSizes': null, lobeFilter: null };
const srgb = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const prof = (d, stride, W, H, x0, x1) => {
  const out = new Float64Array(H);
  for (let y = 0; y < H; y++) for (let x = x0; x < x1; x++) {
    const i = (y * W + x) * stride;
    const v = stride === 4 ? [d[i] / 255, d[i + 1] / 255, d[i + 2] / 255].map(srgb) : [d[i], d[i + 1], d[i + 2]].map((c) => srgb(c / 255));
    out[y] += (0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]) / (x1 - x0);
  }
  return out;
};
const out = [];
for (const [name, s] of [['warm', { aa: 'off' }], ...CONFIGS]) {
  const r = await P.metrics.lineSpread({ roughness: [typeof ROUGH !== 'undefined' ? ROUGH : 0.3], methods: [method], settings: { ...BASE, ...s }, samples: typeof SAMPLES !== 'undefined' ? SAMPLES : 256, scene: typeof SCENE !== 'undefined' ? SCENE : 'lineSpread' });
  if (name === 'warm') continue;
  const img = P.lastImages();
  const W = P.width ?? img.width, H = P.height ?? img.height, x0 = Math.round(W * 0.2), x1 = Math.round(W * 0.8);
  const row = r.rows[0], win = row.window;
  const pt = prof(img.ref, 4, W, H, x0, x1), ours = prof(img.means.get(method), 3, W, H, x0, x1);
  const lo = Math.max(0, win[1] - 40), hi = Math.min(H, win[1] + 80);
  const rows = [];
  let sp = 0, so = 0;
  for (let y = win[1]; y < H; y++) { sp += pt[y]; so += ours[y]; }
  for (let y = lo; y < hi; y += 2) rows.push([y, +(pt[y] * 1e4).toFixed(1), +(ours[y] * 1e4).toFixed(1)]);
  const o = { name, W, H, win, ptPeak: row.ptPeak, peakRatio: row.methods[method]?.peakRatio, ratio: row.methods[method]?.ratio, energyRatio: +(so / sp).toFixed(3), rows };
  out.push(o);
  log({ name, W, H, win, peakRatio: o.peakRatio, energyRatio: o.energyRatio });
}
return out;
