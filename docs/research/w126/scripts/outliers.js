// W126: what makes the worst raw outliers. Frame index pinned per frame f (same rays in every config), the tracer's
// radiance under each of CONFIGS (first = the reference, usually {} = defaults). Per mask px: m_p = the reference's
// temporal mean. The top TOP share of reference samples by (L - m_p) / mean are the outliers; for them reported: the
// mean of L / mean under each config, their confidence class, their hit distance, and a heat map PNG of where they are.
// Prelude: PAGE ('ssr' | 'showcase' | 'arcade'), ALPHA, CONFIGS = [[name, settings], ...], FRAMES, TOP (default 0.001),
// optional SCENE / POSE (ssr), TAG (heat map name).
const arcade = PAGE === 'arcade';
const dev = arcade ? P.view.ssr.core.device : P.ssr.device;
const tracer = () => (arcade ? P.view.ssr.core : P.ssr.tracer);
const settings = () => (arcade ? P.view.ssr.settings : P.ssr.settings);
const N = typeof FRAMES !== 'undefined' ? FRAMES : 16;
const TOPQ = typeof TOP !== 'undefined' ? TOP : 0.001;
const h2f = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023; return e === 0 ? s * f * 5.960464477539063e-8 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15); };
async function read(tex, bpp) {
  const bpr = Math.ceil(tex.width * bpp / 256) * 256;
  const buf = dev.createBuffer({ size: bpr * tex.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = dev.createCommandEncoder(); enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr }, [tex.width, tex.height]); dev.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buf.getMappedRange()); const out = new Uint8Array(tex.width * tex.height * bpp);
  for (let y = 0; y < tex.height; y++) out.set(src.subarray(y * bpr, y * bpr + tex.width * bpp), y * tex.width * bpp);
  buf.unmap(); buf.destroy(); return out;
}
if (PAGE === 'ssr' && typeof SCENE !== 'undefined') await P.load(SCENE);
if (PAGE === 'ssr' && typeof POSE !== 'undefined') P.setPose(POSE);
P.stop?.();
const base = { ...settings() };
const apply = (s) => { for (const k of Object.keys(settings())) if (!(k in base)) delete settings()[k]; Object.assign(settings(), base, s); };
for (const [, s] of CONFIGS) { apply(s); await P.step(3); } // build every variant once
apply({}); await P.step(4);
const t0 = tracer(), W = t0.outputs.radiance.width, H = t0.outputs.radiance.height;
const rough = new Float32Array((await read(t0.outputs.extractedRoughness, 4)).buffer);
const mask = []; for (let i = 0; i < W * H; i++) if (rough[i] >= ALPHA[0] && rough[i] <= ALPHA[1]) mask.push(i);
const M = mask.length, K = CONFIGS.length;
const L = CONFIGS.map(() => new Float32Array(M * N)), C = new Float32Array(M * N), T = new Float32Array(M * N);
for (let f = 0; f < N; f++) {
  for (let c = 0; c < K; c++) {
    apply({ ...CONFIGS[c][1], frameIndex: 1000 + f });
    await P.step(1);
    const r = new Uint16Array((await read(tracer().outputs.radiance, 8)).buffer);
    for (let j = 0; j < M; j++) { const i = mask[j] * 4; L[c][f * M + j] = 0.2126 * h2f(r[i]) + 0.7152 * h2f(r[i + 1]) + 0.0722 * h2f(r[i + 2]); }
    if (c === 0) {
      const cf = new Float32Array((await read(tracer().outputs.confidence, 4)).buffer);
      const hd = new Float32Array((await read(tracer().outputs.hitDistance, 4)).buffer);
      for (let j = 0; j < M; j++) { C[f * M + j] = cf[mask[j]]; T[f * M + j] = hd[mask[j]]; }
    }
  }
}
apply({});
const m = new Float32Array(M); for (let j = 0; j < M; j++) { let a = 0; for (let f = 0; f < N; f++) a += L[0][f * M + j]; m[j] = a / N; }
const mean = m.reduce((a, b) => a + b, 0) / M;
const idx = Array.from({ length: M * N }, (_, k) => k).sort((a, b) => (L[0][b] - m[b % M]) - (L[0][a] - m[a % M]));
const top = idx.slice(0, Math.max(1, Math.floor(M * N * TOPQ)));
const out = { px: M, mean: +mean.toFixed(4), outliers: top.length, configs: {} };
for (let c = 0; c < K; c++) out.configs[CONFIGS[c][0]] = { L: +(top.reduce((a, k) => a + L[c][k], 0) / top.length / mean).toFixed(2), regionMean: +(L[c].reduce((a, b) => a + b, 0) / (M * N) / mean).toFixed(3) };
out.pxMean = +(top.reduce((a, k) => a + m[k % M], 0) / top.length / mean).toFixed(2);
out.cls = { hit: 0, blend: 0, miss: 0 }; for (const k of top) out.cls[C[k] >= 0.999 ? 'hit' : C[k] <= 0.001 ? 'miss' : 'blend']++;
const ts = top.map((k) => T[k]).sort((a, b) => a - b); out.hitDistance = { p10: +ts[Math.floor(ts.length * 0.1)].toFixed(3), p50: +ts[ts.length >> 1].toFixed(3), p90: +ts[Math.floor(ts.length * 0.9)].toFixed(3) };
// heat map: outliers per px (white), the mask (dark grey)
const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d'), im = g.createImageData(W, H);
for (const i of mask) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = 40; im.data[i * 4 + 3] = 255; }
for (let i = 0; i < W * H; i++) im.data[i * 4 + 3] = 255;
for (const k of top) { const i = mask[k % M] * 4; im.data[i] = 255; im.data[i + 1] = Math.max(0, im.data[i + 1] - 0) && 255; im.data[i + 2] = 64; }
g.putImageData(im, 0, 0);
const blob = await cv.convertToBlob({ type: 'image/png' });
const bytes = new Uint8Array(await blob.arrayBuffer()); let bin = '';
for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
const b64 = btoa(bin);
save('w126-outliers-' + (typeof TAG !== 'undefined' ? TAG : 'x') + '.png', 'data:image/png;base64,' + b64);
out.size = [W, H];
return out;
