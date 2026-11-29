// W126 (T6): raw-signal fireflies per configuration, after W106's speckle.js (W72), plus a split of every firefly
// sample by what the tracer stored there (hit / blend / miss) and the same temporal metrics on the denoised output.
// Prelude (globals set before this body): PAGE = 'ssr' | 'showcase' | 'arcade'; ALPHA = [lo, hi] (alpha roughness
// range of the mask, read from the tracer's extractedRoughness); optional SCENE (ssr / showcase), POSE (ssr: a view
// name; showcase: [pos, target]), CONFIGS = [[name, settings, { denoised?: bool }], ...], FRAMES (default 32),
// opt.rect (per config: [x0, y0, x1, y1] render px), MASKFN (optional: (i, rough, conf) => bool extra filter on the alpha mask, e.g. a screen rectangle).
// Per mask px over N frames (frame index advancing): temporal mean m_p and std s_p of luminance. Reported:
//   mean      = mean of m_p,  relStd = mean(s_p) / mean(m_p),
//   fireflies = share of samples with L > m_p + 2 x mean (W106's absolute outlier),
//   p999      = 99.9th percentile of (L - m_p) / mean,
//   split     = of the firefly samples, the share whose confidence was >= 0.999 (hit), <= 0.001 (miss), between (blend),
//               and the rate of fireflies within each class (fireflies of the class / samples of the class),
//   speckle / darkSpeckle = T1's spatial speckle (% of mask samples), bright / dark,
//   denoised  = the same mean / relStd / fireflies / p999 on the denoiser's output (three: hybrid.denoised; pixi: the
//               repacked reflection), when the config asks for it.
const arcade = PAGE === 'arcade';
const dev = arcade ? P.view.ssr.core.device : P.ssr.device;
const tracer = () => (arcade ? P.view.ssr.core : P.ssr.tracer);
const settings = () => (arcade ? P.view.ssr.settings : P.ssr.settings);
const N = typeof FRAMES !== 'undefined' ? FRAMES : 32;
const h2f = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023; return e === 0 ? s * f * 5.960464477539063e-8 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15); };
async function readRaw(tex) {
  const bpp = { rgba16float: 8, rgba32float: 16, r32float: 4, r16float: 2 }[tex.format];
  if (!bpp) throw new Error('format ' + tex.format);
  const bpr = Math.ceil(tex.width * bpp / 256) * 256;
  const buf = dev.createBuffer({ size: bpr * tex.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = dev.createCommandEncoder(); enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr }, [tex.width, tex.height]); dev.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buf.getMappedRange()); const out = new Uint8Array(tex.width * tex.height * bpp);
  for (let y = 0; y < tex.height; y++) out.set(src.subarray(y * bpr, y * bpr + tex.width * bpp), y * tex.width * bpp);
  buf.unmap(); buf.destroy();
  return { fmt: tex.format, w: tex.width, h: tex.height, data: out };
}
// luminance of pixel i (rgba) or the scalar (r)
function view(t) {
  if (t.fmt === 'rgba16float') { const u = new Uint16Array(t.data.buffer); return (i) => 0.2126 * h2f(u[i * 4]) + 0.7152 * h2f(u[i * 4 + 1]) + 0.0722 * h2f(u[i * 4 + 2]); }
  if (t.fmt === 'rgba32float') { const f = new Float32Array(t.data.buffer); return (i) => 0.2126 * f[i * 4] + 0.7152 * f[i * 4 + 1] + 0.0722 * f[i * 4 + 2]; }
  if (t.fmt === 'r32float') { const f = new Float32Array(t.data.buffer); return (i) => f[i]; }
  const u = new Uint16Array(t.data.buffer); return (i) => h2f(u[i]);
}
// opt.rect = [x0, y0, x1, y1] in render px: restrict the mask to a screen rectangle
const inRect = (i, W, r) => { const x = i % W, y = (i / W) | 0; return x >= r[0] && x < r[2] && y >= r[1] && y < r[3]; };
function denoisedTexture() {
  if (arcade) return P.renderer.texture.getGpuSource(P.view.ssr.reflection.source);
  const r = P.renderer, b = r.backend; return b.get(P.hybrid.denoised).texture;
}
function setDenoise(on) {
  if (arcade) return P.setDenoise(on);
  if (PAGE === 'ssr') return P.setDenoise(on);
  return P.setSources({ denoise: on });
}
// T1's spatial speckle (examples/shared/metrics/stats.ts speckleFlags, linear floor 1e-3): px more than 3 sd above the
// mean of their 24 neighbours in a 5x5 window (and 5 % and 1e-3 above it); darkSpeckle = the same below. Counts in the mask.
function spatialSpeckle(lum, W, H, inMask) {
  const l = new Float32Array(W * H); for (let i = 0; i < W * H; i++) l[i] = lum(i);
  let a = 0, b = 0;
  for (let y = 2; y < H - 2; y++) for (let x = 2; x < W - 2; x++) {
    const i = y * W + x; if (!inMask[i]) continue;
    let s = 0, q = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { if (!dx && !dy) continue; const v = l[i + dy * W + dx]; s += v; q += v * v; }
    const m = s / 24, sd = Math.sqrt(Math.max(0, q / 24 - m * m)), e = l[i] - m;
    if (e > 3 * sd && e > 1e-3 && e > 0.05 * Math.abs(m)) a++;
    if (-e > 3 * sd && -e > 1e-3 && -e > 0.05 * Math.abs(m)) b++;
  }
  return [a, b];
}
function stats(L, M, n) {
  const m = new Float32Array(M), sd = new Float32Array(M);
  for (let j = 0; j < M; j++) { let a = 0, b = 0; for (let f = 0; f < n; f++) { const v = L[f * M + j]; a += v; b += v * v; } m[j] = a / n; sd[j] = Math.sqrt(Math.max(0, b / n - m[j] * m[j])); }
  const mean = m.reduce((a, b) => a + b, 0) / M, msd = sd.reduce((a, b) => a + b, 0) / M;
  const d = new Float32Array(M * n); const ff = new Uint8Array(M * n); let nff = 0, ndk = 0;
  for (let f = 0; f < n; f++) for (let j = 0; j < M; j++) { const k = f * M + j; d[k] = L[k] - m[j]; if (d[k] > 2 * mean) { ff[k] = 1; nff++; } if (m[j] > 0.25 * mean && L[k] < 0.5 * m[j]) { ff[k] |= 2; ndk++; } }
  const s = Float32Array.from(d).sort();
  return { mean, relStd: msd / mean, fireflies: nff / (M * n), dark: ndk / (M * n), p999: s[Math.floor(s.length * 0.999)] / mean, ff, m };
}
if (PAGE === 'ssr' && typeof SCENE !== 'undefined') await P.load(SCENE);
if (PAGE === 'ssr' && typeof POSE !== 'undefined') P.setPose(POSE);
if (PAGE === 'showcase' && typeof POSE !== 'undefined') P.setCamera(...POSE);
P.stop?.();
// warm up: the cone's pipelines build async on the first frames (a first config measured during that is pre-W76)
for (let k = 0; k < 6; k++) { await P.step(10); await new Promise((r) => setTimeout(r, 200)); }
const KEYS = new Set();
const res = {};
const base = { ...settings() };
for (const [name, s, opt = {}] of CONFIGS) {
  for (const k of KEYS) { if (k in base) settings()[k] = base[k]; else delete settings()[k]; }
  for (const k of Object.keys(s)) KEYS.add(k);
  Object.assign(settings(), s);
  setDenoise(false);
  await P.step(1); await P.step(8);
  const t = tracer();
  const rough = view(await readRaw(t.outputs.extractedRoughness));
  const conf0 = view(await readRaw(t.outputs.confidence));
  const W = t.outputs.extractedRoughness.width, H = t.outputs.extractedRoughness.height;
  const mask = [];
  for (let i = 0; i < W * H; i++) { const a = rough(i); if (a >= ALPHA[0] && a <= ALPHA[1] && (typeof MASKFN === 'undefined' || MASKFN(i, W, H, a)) && (!opt.rect || inRect(i, W, opt.rect))) mask.push(i); }
  const M = mask.length;
  if (!M) { res[name] = { px: 0 }; log({ name, px: 0 }); continue; }
  const L = new Float32Array(M * N), C = new Float32Array(M * N);
  const inMask = new Uint8Array(W * H); for (const i of mask) inMask[i] = 1;
  let spk = 0, dspk = 0;
  for (let f = 0; f < N; f++) {
    await P.step(1);
    const tr = tracer();
    const r = view(await readRaw(tr.outputs.radiance)), c = view(await readRaw(tr.outputs.confidence));
    for (let j = 0; j < M; j++) { L[f * M + j] = r(mask[j]); C[f * M + j] = c(mask[j]); }
    const [a, b] = spatialSpeckle(r, W, H, inMask); spk += a; dspk += b;
  }
  const S = stats(L, M, N);
  const cls = { hit: [0, 0, 0], blend: [0, 0, 0], miss: [0, 0, 0] };
  for (let k = 0; k < M * N; k++) { const c = C[k]; const key = c >= 0.999 ? 'hit' : c <= 0.001 ? 'miss' : 'blend'; cls[key][1]++; if (S.ff[k] & 1) cls[key][0]++; if (S.ff[k] & 2) cls[key][2]++; }
  const nff = cls.hit[0] + cls.blend[0] + cls.miss[0], ndk = cls.hit[2] + cls.blend[2] + cls.miss[2];
  const split = Object.fromEntries(Object.entries(cls).map(([k, [a, b, c]]) => [k, { samples: +(b / (M * N)).toFixed(3), ffShare: +(a / Math.max(nff, 1)).toFixed(3), ffRate: +(a / Math.max(b, 1)).toFixed(4), darkShare: +(c / Math.max(ndk, 1)).toFixed(3) }]));
  const out = { px: M, speckle: +(100 * spk / (M * N)).toFixed(3), darkSpeckle: +(100 * dspk / (M * N)).toFixed(3), mean: +S.mean.toFixed(4), relStd: +S.relStd.toFixed(3), fireflies: +S.fireflies.toFixed(4), dark: +S.dark.toFixed(4), p999: +S.p999.toFixed(2), split };
  if (opt.denoised) {
    setDenoise(true);
    await P.step(1); await P.step(40);
    const D = new Float32Array(M * N); let dsp = 0;
    for (let f = 0; f < N; f++) {
      await P.step(1);
      const dt = await readRaw(denoisedTexture());
      if (dt.w !== W || dt.h !== H) throw new Error(`denoised ${dt.w}x${dt.h} vs tracer ${W}x${H}`);
      const d = view(dt);
      for (let j = 0; j < M; j++) D[f * M + j] = d(mask[j]);
      const [a] = spatialSpeckle(d, W, H, inMask); dsp += a;
    }
    const SD = stats(D, M, N);
    out.denoised = { speckle: +(100 * dsp / (M * N)).toFixed(4), mean: +SD.mean.toFixed(4), relStd: +SD.relStd.toFixed(3), fireflies: +SD.fireflies.toFixed(5), dark: +SD.dark.toFixed(5), p999: +SD.p999.toFixed(3) };
    setDenoise(false);
  }
  res[name] = out;
  log({ name, ...out });
}
for (const k of KEYS) { if (k in base) settings()[k] = base[k]; else delete settings()[k]; }
return { res, errors: (typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors)?.length ?? null };
