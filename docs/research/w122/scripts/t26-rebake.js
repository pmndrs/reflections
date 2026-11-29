// W122 (T26): D3201's "re-baking with the probe node installed gives mirrorWall probes ~8 luma darker than the page's
// first bake". Mean luma of each probe slot (mip 0 and the last mip) after the page's bake, after re-bakes with the
// node installed (bounces 1 and 2), and after a re-bake with the node removed (as the page's first bake).
P.stop();
await P.step(2);
const device = P.ssr.device, R = P.renderer, scene = P.kit.scene;
const halfToFloat = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff; if (e === 0) return s * 2 ** -14 * (f / 1024); if (e === 31) return f ? NaN : s * Infinity; return s * 2 ** (e - 15) * (1 + f / 1024); };
async function meanLayer(tex, mip, layer) {
  const w = Math.max(1, tex.width >> mip), h = Math.max(1, tex.height >> mip);
  const bpr = Math.ceil((w * 8) / 256) * 256;
  const buf = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex, mipLevel: mip, origin: { x: 0, y: 0, z: layer } }, { buffer: buf, bytesPerRow: bpr }, [w, h, 1]);
  device.queue.submit([enc.finish()]); await buf.mapAsync(GPUMapMode.READ);
  const dv = new DataView(buf.getMappedRange()); let s = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = [0, 1, 2].map((c) => halfToFloat(dv.getUint16(y * bpr + x * 8 + c * 2, true))); s += 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; }
  buf.unmap(); buf.destroy();
  return s / (w * h);
}
async function slots() {
  const pr = P.probes, t = R.backend.get(pr.texture).texture, n = t.depthOrArrayLayers / 6, out = [];
  for (let s = 0; s < n; s++) {
    let a = 0, b = 0;
    for (let f = 0; f < 6; f++) { a += (await meanLayer(t, 0, s * 6 + f)) / 6; b += (await meanLayer(t, t.mipLevelCount - 1, s * 6 + f)) / 6; }
    out.push(`${s === pr.bakedEnvironmentSlot ? 'env' : 's' + s} ${a.toFixed(4)}/${b.toFixed(4)}`);
  }
  return out.join(', ');
}
const res = {};
res.page = await slots();
res.rebake1 = (await P.rebake({ bounces: 1 }), await slots());
res.rebake1again = (await P.rebake({ bounces: 1 }), await slots());
res.rebake2 = (await P.rebake({ bounces: 2 }), await slots());
const keep = scene.environmentNode;
scene.environmentNode = null;
res.noNode1 = (await P.rebake({ bounces: 1 }), await slots());
scene.environmentNode = keep;
return res;
