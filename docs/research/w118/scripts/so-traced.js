// W118 (T32): W39's soStudy (docs/research/w39/measure/inpage.js) with the specular-occlusion fade as configs.
// Reference: every pixel traced (roughnessThreshold 1, SSR then RT, raw, mean of REF frames). Tests: the page's
// defaults (threshold 0.447, RT off, denoiser on, AA from the URL), mean of 16 frames after 90, per config.
// Masks: GTAO bands (the 'ao' view) x G-buffer roughness, as W39; plus each mask's share of confidence-0 px (the
// tracer's own confidence, RT off) to show whether a hit-distance / confidence weight could act there.
// prelude: POSE (optional), FLOOR (optional floor roughness), FADES (list), REF (default 256)
const fades = typeof FADES !== 'undefined' ? FADES : [0.447];
const refFrames = typeof REF !== 'undefined' ? REF : 256;
P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
if (typeof FLOOR !== 'undefined') P.setFloorRoughness(FLOOR);
let W = 0, H = 0;
const decode = async (url) => { const img = new Image(); img.src = url; await img.decode(); W = img.width; H = img.height; const c = new OffscreenCanvas(W, H); const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0); return g.getImageData(0, 0, W, H).data; };
const grab = async () => { const d = await decode(await P.shot()); const l = new Float32Array(W * H); for (let i = 0; i < W * H; i++) l[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]; return l; };
const halfToFloat = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff; if (e === 0) return s * 2 ** -14 * (f / 1024); if (e === 31) return f ? NaN : s * Infinity; return s * 2 ** (e - 15) * (1 + f / 1024); };
async function readTex(tex) {
  const device = P.ssr.device; const bytes = tex.format === 'rgba16float' ? 8 : 4; const bpr = Math.ceil((tex.width * bytes) / 256) * 256;
  const buf = device.createBuffer({ size: bpr * tex.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex, aspect: tex.format.startsWith('depth') ? 'depth-only' : 'all' }, { buffer: buf, bytesPerRow: bpr }, [tex.width, tex.height]);
  device.queue.submit([enc.finish()]); await buf.mapAsync(GPUMapMode.READ);
  const dv = new DataView(buf.getMappedRange()); const ch = tex.format === 'rgba16float' ? 4 : 1; const out = new Float32Array(tex.width * tex.height * ch);
  for (let y = 0; y < tex.height; y++) for (let x = 0; x < tex.width; x++) for (let c = 0; c < ch; c++) { const o = y * bpr + x * bytes; out[(y * tex.width + x) * ch + c] = ch === 4 ? halfToFloat(dv.getUint16(o + c * 2, true)) : dv.getFloat32(o, true); }
  buf.unmap(); buf.destroy(); return out;
}
const resetAll = () => { P.ssr.resetHistory(); P.hybrid.resetHistory(); P.aa.reset(); };
const meanOf = async (cnt) => { let acc = null; for (let f = 0; f < cnt; f++) { const x = await grab(); if (!acc) acc = new Float64Array(x.length); for (let i = 0; i < x.length; i++) acc[i] += x[i]; } for (let i = 0; i < acc.length; i++) acc[i] /= cnt; return acc; };
// masks
const keepThr = P.ssr.settings.roughnessThreshold;
P.setSpecOcc(true); P.setView('ao'); for (let i = 0; i < 3; i++) await P.step(1);
const aoL = await grab();
P.setView('final'); P.setRT(false); resetAll(); for (let i = 0; i < 8; i++) await P.step(1);
const t = P.ssr.gbuffer.gpuTextures();
const dep = await readTex(t.depth); const nrm = await readTex(t.normal); const conf = await readTex(P.ssr.tracer.outputs.confidence);
const inv = P.ssr.gbuffer.conventions.depthInverted; const n = W * H;
const geo = new Uint8Array(n); for (let i = 0; i < n; i++) geo[i] = (inv ? dep[i] > 0 : dep[i] < 1) ? 1 : 0;
const rough = (i) => nrm[i * 4 + 3];
const band = (th) => geo.map((g, i) => (g && aoL[i] < th * 255 ? 1 : 0));
const b8 = band(0.8);
const M = {
  geometry: geo, 'ao<0.8': b8,
  'ao<0.8 r<0.1': b8.map((v, i) => (v && rough(i) < 0.1 ? 1 : 0)),
  'ao<0.8 r.1-.447': b8.map((v, i) => (v && rough(i) >= 0.1 && rough(i) < 0.447 ? 1 : 0)),
  'ao<0.8 r>=.447': b8.map((v, i) => (v && rough(i) >= 0.447 ? 1 : 0)),
};
const px = {}, conf0 = {}, confMean = {};
for (const [k, m] of Object.entries(M)) { let c = 0, z = 0, sm = 0; for (let i = 0; i < n; i++) if (m[i]) { c++; sm += conf[i]; if (!(conf[i] > 0.01)) z++; } px[k] = c; conf0[k] = +(100 * z / Math.max(1, c)).toFixed(1); confMean[k] = +(sm / Math.max(1, c)).toFixed(3); }
// reference
P.setSpecOcc(false); P.setSettings({ roughnessThreshold: 1 }); P.setRT(true); P.setDenoise(false); resetAll();
for (let i = 0; i < 4; i++) await P.step(1);
const ref = await meanOf(refFrames);
if (keepThr === undefined) delete P.ssr.settings.roughnessThreshold; else P.setSettings({ roughnessThreshold: keepThr });
P.setRT(false); P.setDenoise(true);
const tests = {};
const confs = typeof CONFS !== 'undefined' ? CONFS : [];
const configs = [['off', false, 0, 0], ['on', true, 0, 0], ...fades.map((f) => [`on fade ${f}`, true, f, 0]), ...confs.map((c) => [`on conf ${c}`, true, 0, c])];
for (const [name, so, fade, cw] of configs) {
  P.setSpecOcc(so); P.setSpecOccFade(fade); if (P.hybrid.soConfidenceExperiment) P.hybrid.soConfidenceExperiment.value = cw; resetAll();
  for (let i = 0; i < 90; i++) await P.step(1);
  const m = await meanOf(16);
  tests[name] = Object.fromEntries(Object.entries(M).map(([k, mask]) => {
    let c = 0, a = 0, s = 0;
    for (let i = 0; i < n; i++) if (mask[i]) { const d = m[i] - ref[i]; c++; a += Math.abs(d); s += d; }
    return [k, [+(a / Math.max(1, c)).toFixed(2), +(s / Math.max(1, c)).toFixed(2)]];
  }));
  log({ name, ...tests[name] });
}
P.setSpecOcc(false); P.setSpecOccFade(0); if (P.hybrid.soConfidenceExperiment) P.hybrid.soConfidenceExperiment.value = 0; resetAll();
return { size: [W, H], px, conf0Pct: conf0, confMean, tests, units: '[MAD, signed] 8-bit luma vs the traced reference', errors: P.gpuErrors };
