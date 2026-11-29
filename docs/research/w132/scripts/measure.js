// W132 (copy of W126 / W121 / W117's measure.js, plus crops): the bench's Measure (K-frame mean vs the path tracer, 8-bit
// display, MAD over RGB and luma) at a pose, one row per configuration, over the named regions and the whole frame.
// prelude: CONFIGS = [[name, {key: value}, [methods]], ...], WANT = [regions], POSE = 'w50', SPP = 32,
// CROPS = [[name, x, y, w, h, scale]] (px at this size): saves `<config>-<method>-<crop>.png` and `pt-<crop>.png`.
const configs = typeof CONFIGS !== 'undefined' ? CONFIGS : [['default', {}, ['ours-rt']]];
const want = typeof WANT !== 'undefined' ? WANT : null;
const pose = typeof POSE !== 'undefined' ? POSE : 'w50';
const spp = typeof SPP !== 'undefined' ? SPP : 32;
const crops = typeof CROPS !== 'undefined' ? CROPS : [];
const out = [];
function crop(name, get, W, x0, y0, w, h, s) {
  const c = document.createElement('canvas'); c.width = w * s; c.height = h * s;
  const g = c.getContext('2d'); const img = g.createImageData(w * s, h * s);
  for (let y = 0; y < h * s; y++) for (let x = 0; x < w * s; x++) {
    const i = (y0 + Math.floor(y / s)) * W + x0 + Math.floor(x / s), o = (y * w * s + x) * 4;
    const [r, gg, b] = get(i); img.data[o] = r; img.data[o + 1] = gg; img.data[o + 2] = b; img.data[o + 3] = 255;
  }
  g.putImageData(img, 0, 0); save(name, c.toDataURL('image/png'));
}
P.setPose(pose);
let savedRef = false;
for (const [name, set, methods] of configs) {
  for (const [k, v] of Object.entries(set)) P.setSetting(k, v);
  if (P.pending().methods.length) await P.rebuild();
  P.setPose(pose);
  const m = await P.measure({ samples: spp, warmup: 48, frames: 8, methods });
  const rows = Object.fromEntries(m.rows.filter((r) => !want || want.includes(r.region)).map((r) => [r.region, { px: r.px, pt: +r.refLuma.toFixed(1), ...Object.fromEntries(Object.entries(r.methods).map(([id, v]) => [id, [+v.luma.toFixed(1), +v.mad.toFixed(1)]])) }]));
  out.push({ name, spp: m.referenceSamples, rows });
  log({ name, rows });
  const im = P.lastImages();
  if (im && crops.length) {
    for (const [cn, x, y, w, h, s] of crops) {
      if (!savedRef) crop(`pt-${cn}.png`, (i) => [im.ref[i * 4], im.ref[i * 4 + 1], im.ref[i * 4 + 2]], im.width, x, y, w, h, s);
      for (const [id, mean] of im.means) crop(`${name}-${id}-${cn}.png`, (i) => [mean[i * 3], mean[i * 3 + 1], mean[i * 3 + 2]], im.width, x, y, w, h, s);
    }
    savedRef = true;
  }
  for (const k of Object.keys(set)) P.setSetting(k, null);
  if (P.pending().methods.length) await P.rebuild();
}
return { out, errors: P.gpuErrors().slice(0, 3) };
