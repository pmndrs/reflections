// W118 (T19): the probe atlas's roughness-1 mip (the last one, 8 px faces) and mip 0, mean radiance per slot, at this
// page's ?probeRes: what the hits' lookup(P, N, 1) reads. Also the atlas shape (mips, layers) and the bake options.
P.stop();
await P.step(2);
const device = P.ssr.device;
const pr = P.probes;
const halfToFloat = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff; if (e === 0) return s * 2 ** -14 * (f / 1024); if (e === 31) return f ? NaN : s * Infinity; return s * 2 ** (e - 15) * (1 + f / 1024); };
async function readLayer(tex, mip, layer) {
  const w = Math.max(1, tex.width >> mip), h = Math.max(1, tex.height >> mip);
  const bpr = Math.ceil((w * 8) / 256) * 256;
  const buf = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex, mipLevel: mip, origin: { x: 0, y: 0, z: layer } }, { buffer: buf, bytesPerRow: bpr }, [w, h, 1]);
  device.queue.submit([enc.finish()]); await buf.mapAsync(GPUMapMode.READ);
  const dv = new DataView(buf.getMappedRange()); let s = [0, 0, 0];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) s[c] += halfToFloat(dv.getUint16(y * bpr + x * 8 + c * 2, true));
  buf.unmap(); buf.destroy();
  return s.map((v) => v / (w * h));
}
const textures = pr.textures?.length ? pr.textures : [pr.texture];
const out = { probeRes: new URLSearchParams(location.search).get('probeRes') ?? 'default', atlases: [] };
for (const t of textures) {
  const g = P.renderer.backend.get(t).texture;
  const info = { size: g.width, mips: g.mipLevelCount, layers: g.depthOrArrayLayers, format: g.format, slots: [] };
  if (g.format !== 'rgba16float') { out.atlases.push(info); continue; }
  for (let slot = 0; slot < g.depthOrArrayLayers / 6; slot++) {
    const last = [0, 0, 0], first = [0, 0, 0];
    for (let f = 0; f < 6; f++) {
      const a = await readLayer(g, g.mipLevelCount - 1, slot * 6 + f), b = await readLayer(g, 0, slot * 6 + f);
      for (let c = 0; c < 3; c++) { last[c] += a[c] / 6; first[c] += b[c] / 6; }
    }
    const lum = (v) => +(0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]).toFixed(4);
    info.slots.push({ slot, mip0: lum(first), rough1: lum(last) });
  }
  out.atlases.push(info);
}
out.baked = pr.bakedProbes?.length;
return out;
