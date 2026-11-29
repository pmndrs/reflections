// W122 (T26): the probe set's environment slot vs three's PMREM of the same `scene.environment`, mip by mip
// (mean luma per mip over the six faces, and per face at the last mip = roughness 1, what three's irradiance
// context reads). Run on examples/ssr?scene=mirrorWall (the page's own bake).
P.stop();
await P.step(2);
const device = P.ssr.device, THREE = P.THREE, R = P.renderer;
const pr = P.probes;
const halfToFloat = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff; if (e === 0) return s * 2 ** -14 * (f / 1024); if (e === 31) return f ? NaN : s * Infinity; return s * 2 ** (e - 15) * (1 + f / 1024); };
async function readLayer(tex, mip, layer) {
  const w = Math.max(1, tex.width >> mip), h = Math.max(1, tex.height >> mip);
  const bpr = Math.ceil((w * 8) / 256) * 256;
  const buf = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex, mipLevel: mip, origin: { x: 0, y: 0, z: layer } }, { buffer: buf, bytesPerRow: bpr }, [w, h, 1]);
  device.queue.submit([enc.finish()]); await buf.mapAsync(GPUMapMode.READ);
  const dv = new DataView(buf.getMappedRange()); const px = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = []; for (let c = 0; c < 3; c++) v.push(halfToFloat(dv.getUint16(y * bpr + x * 8 + c * 2, true))); px.push(v); }
  buf.unmap(); buf.destroy();
  return px;
}
const lum = (v) => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
const mean = (px) => px.reduce((a, v) => a + lum(v), 0) / px.length;
async function stats(tex, base) {
  const mips = [];
  for (let m = 0; m < tex.mipLevelCount; m++) {
    let s = 0; for (let f = 0; f < 6; f++) s += mean(await readLayer(tex, m, base + f)) / 6;
    mips.push(+s.toFixed(4));
  }
  const last = [];
  for (let f = 0; f < 6; f++) last.push(+mean(await readLayer(tex, tex.mipLevelCount - 1, base + f)).toFixed(4));
  return { size: tex.width, mipCount: tex.mipLevelCount, mips, lastPerFace: last };
}
const sky = P.kit.scene.environment;
const gen = new THREE.PMREMGenerator(R);
const rt = gen.fromEquirectangular(sky);
await device.queue.onSubmittedWorkDone();
const pm = R.backend.get(rt.texture).texture;
const slotTex = R.backend.get(pr.texture).texture;
const env = await stats(slotTex, pr.bakedEnvironmentSlot * 6);
const pmrem = await stats(pm, 0);
const out = { sky: [sky.image.width, sky.image.height], envSlot: env, pmrem, ratioLast: +(env.mips.at(-1) / pmrem.mips.at(-1)).toFixed(4) };
// texel by texel at the last mip (8 px faces both): the same convention?
const diffs = [];
for (let f = 0; f < 6; f++) {
  const a = await readLayer(slotTex, slotTex.mipLevelCount - 1, pr.bakedEnvironmentSlot * 6 + f), b = await readLayer(pm, pm.mipLevelCount - 1, f);
  if (a.length !== b.length) continue;
  let d = 0, dm = 0; for (let i = 0; i < a.length; i++) { d += Math.abs(lum(a[i]) - lum(b[i])); const bx = b[(i - (i % 8)) + (7 - (i % 8))]; dm += Math.abs(lum(a[i]) - lum(bx)); }
  diffs.push({ face: f, mad: +(d / a.length).toFixed(4), madMirroredX: +(dm / a.length).toFixed(4) });
}
out.texelDiffs = diffs;
rt.dispose(); gen.dispose();
return out;
