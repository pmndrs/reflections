// W126: where do the misses of a mostly-hit region come from? For RECT (render px) and alpha ALPHA, over FRAMES
// frames: per miss sample (confidence <= 0.001) the world ray length the tracer stored (radiance.w), as a histogram,
// and the share of the region's px that missed in k of the frames. Prelude: PAGE ('ssr'), ALPHA, RECT, FRAMES, SETTINGS.
const arcade = typeof PAGE !== 'undefined' && PAGE === 'arcade';
const dev = arcade ? P.view.ssr.core.device : P.ssr.device;
const tracer = () => (arcade ? P.view.ssr.core : P.ssr.tracer);
const N = typeof FRAMES !== 'undefined' ? FRAMES : 16;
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
P.stop?.();
if (typeof SETTINGS !== 'undefined') Object.assign(arcade ? P.view.ssr.settings : P.ssr.settings, SETTINGS);
await P.step(10);
const t = tracer(), W = t.outputs.radiance.width;
const rough = new Float32Array((await read(t.outputs.extractedRoughness, 4)).buffer);
const mask = []; for (let i = 0; i < rough.length; i++) { const x = i % W, y = (i / W) | 0; if (rough[i] >= ALPHA[0] && rough[i] <= ALPHA[1] && x >= RECT[0] && x < RECT[2] && y >= RECT[1] && y < RECT[3]) mask.push(i); }
const hist = {}; const missCount = new Uint16Array(mask.length); let misses = 0, samples = 0;
const bins = [0.001, 0.01, 0.05, 0.1, 0.3, 1, 3, 10, 1e9];
for (let f = 0; f < N; f++) {
  await P.step(1);
  const r = new Uint16Array((await read(tracer().outputs.radiance, 8)).buffer);
  const c = new Float32Array((await read(tracer().outputs.confidence, 4)).buffer);
  for (let j = 0; j < mask.length; j++) {
    const i = mask[j]; samples++;
    if (c[i] > 0.001) continue;
    misses++; missCount[j]++;
    const len = h2f(r[i * 4 + 3]);
    const b = bins.find((x) => len < x); hist['<' + b] = (hist['<' + b] ?? 0) + 1;
  }
}
const byK = {}; for (const k of missCount) byK[k] = (byK[k] ?? 0) + 1;
return { px: mask.length, missRate: +(misses / samples).toFixed(4), lengthHist: hist, pxByMissFrames: byK };
