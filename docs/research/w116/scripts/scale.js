// W116 (T81): does a k-times brighter emitter reflect k times brighter? bench.html?manual, lineSpread e15.
// Per k (emissiveScale) and floor roughness: Measure (PT + each method's K-frame mean) with tone 'linear' and
// exposure E / k, so the 8-bit display decoded from sRGB is radiance x E / k (clipped at 1): if the pipeline is
// linear every k reads the same. Over the metric's window (just under the strip to the bottom, middle 60 % of
// the columns): `sum` = window mean of linear luma x k / E (radiance), `peak` = the column-mean profile's max
// x k / E. Prelude: KS, ROUGH, METHODS, SAMPLES, SETTINGS (extra bench keys), TONE ('linear'), E (1), SCENE.
const ks = typeof KS !== 'undefined' ? KS : [1, 4, 16];
const rough = typeof ROUGH !== 'undefined' ? ROUGH : [0.05, 0.15, 0.3];
const methods = typeof METHODS !== 'undefined' ? METHODS : ['ours-raw', 'ours-denoised', 'ours-rt'];
const E = typeof EXPO !== 'undefined' ? EXPO : 1;
const tone = typeof TONE !== 'undefined' ? TONE : 'linear';
const extra = typeof SETTINGS !== 'undefined' ? SETTINGS : {};
const s2l = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const LUT = new Float32Array(256); for (let i = 0; i < 256; i++) LUT[i] = s2l(i);
const lin = (v) => { const i = Math.floor(v), f = v - i; return i >= 255 ? LUT[255] : LUT[i] * (1 - f) + LUT[i + 1] * f; }; // means are fractional 8-bit
function stats(d, stride, W, win) {
  const [x0, y0, x1, y1] = win;
  const prof = new Float64Array(y1 - y0);
  let sum = 0, n = 0, clip = 0;
  for (let y = y0; y < y1; y++) {
    let row = 0;
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * stride;
      const l = 0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2]);
      if (d[i] >= 254.5 || d[i + 1] >= 254.5 || d[i + 2] >= 254.5) clip++;
      row += l; n++;
    }
    prof[y - y0] = row / (x1 - x0); sum += row;
  }
  let peak = 0, at = 0; prof.forEach((v, i) => { if (v > peak) { peak = v; at = i + y0; } });
  return { sum: sum / n, peak, at, clip };
}
const out = [];
for (const k of ks) {
  for (const r of rough) {
    const t0 = performance.now();
    const res = await P.metrics.lineSpread({ scene: typeof SCENE !== 'undefined' ? SCENE : 'lineSpread', roughness: [r], methods, samples: typeof SAMPLES !== 'undefined' ? SAMPLES : 256,
      settings: { tone, emissiveScale: k, exposure: E / k, ...extra } });
    const img = P.lastImages();
    const win = res.rows[0].window, W = img.width;
    const scale = k / E;
    const pt = stats(img.ref, 4, W, win);
    const row = { k, r, win, pt: { sum: pt.sum * scale, peak: pt.peak * scale, at: pt.at, clip: pt.clip }, m: {}, s: 0 };
    for (const id of methods) {
      const m = img.means.get(id); if (!m) continue;
      const s = stats(m, 3, W, win);
      row.m[id] = { sum: s.sum * scale, peak: s.peak * scale, at: s.at, clip: s.clip, sumRatio: s.sum / pt.sum, peakRatio: s.peak / pt.peak, width: res.rows[0].methods[id]?.ratio ?? null };
    }
    row.ptWidth = res.rows[0].pt;
    row.s = Math.round((performance.now() - t0) / 1000);
    out.push(row); log(row);
  }
}
return { out, errors: P.gpuErrors().slice(0, 3) };
