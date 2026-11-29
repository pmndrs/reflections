// W118 (T19): what makes contact's probe capture resolution-dependent. Re-bakes with one thing changed at a time and
// reads the probe slot's mip 0 mean (the capture). prelude: VARIANTS = [[name, js to run before the bake, js after], ...]
P.stop();
const device = P.ssr.device;
const halfToFloat = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff; if (e === 0) return s * 2 ** -14 * (f / 1024); if (e === 31) return f ? NaN : s * Infinity; return s * 2 ** (e - 15) * (1 + f / 1024); };
async function faceMeans(tex, mip, slot) {
  const out = [];
  for (let f = 0; f < 6; f++) {
    const w = Math.max(1, tex.width >> mip), h = w;
    const bpr = Math.ceil((w * 8) / 256) * 256;
    const buf = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: tex, mipLevel: mip, origin: { x: 0, y: 0, z: slot * 6 + f } }, { buffer: buf, bytesPerRow: bpr }, [w, h, 1]);
    device.queue.submit([enc.finish()]); await buf.mapAsync(GPUMapMode.READ);
    const dv = new DataView(buf.getMappedRange()); let s = 0, mx = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * bpr + x * 8; const l = 0.2126 * halfToFloat(dv.getUint16(o, true)) + 0.7152 * halfToFloat(dv.getUint16(o + 2, true)) + 0.0722 * halfToFloat(dv.getUint16(o + 4, true)); s += l; mx = Math.max(mx, l); }
    buf.unmap(); buf.destroy();
    out.push([+(s / (w * h)).toFixed(4), +mx.toFixed(2)]);
  }
  return out;
}
const res = {};
const variants = typeof VARIANTS !== 'undefined' ? VARIANTS : [['as is', '', '']];
for (const [name, before, after] of variants) {
  if (before) await eval(`(async () => { ${before} })()`);
  await P.rebake();
  const g = P.renderer.backend.get(P.probes.textures?.[0] ?? P.probes.texture).texture;
  const faces = await faceMeans(g, 0, 0);
  res[name] = { mean: +(faces.reduce((a, f) => a + f[0], 0) / 6).toFixed(4), faces };
  if (after) await eval(`(async () => { ${after} })()`);
}
return { probeRes: new URLSearchParams(location.search).get('probeRes'), res };
