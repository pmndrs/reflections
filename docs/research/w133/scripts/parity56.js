// W133 (T47): the walk PROBE_UNROLL_MAX_VOLUMES now unrolls (5-6 volumes) against the grid walk, image for image on
// examples/ssr (RT off, denoise off, AA off, loop stopped): per count an n-cell 128 px grid (`probeGrid`), views
// probeSpecular (the composite's probe term), noSSR (three's lit image, the materials' lookups, + that term) and final (+ SSR, whose frame noise sets the floor: selfPx), shipped walk vs
// `lookupExp=grid`. Counts the px that differ in any channel and the max difference.
const counts = typeof COUNTS !== 'undefined' ? COUNTS : [5, 6];
P.stop(); P.setDenoise(false); P.setRT(false);
if (typeof POSE !== 'undefined') P.setPose(POSE);
const load = (u) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = u; });
const px = async (u) => { const i = await load(u); const c = new OffscreenCanvas(i.width, i.height); const g = c.getContext('2d'); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data; };
const out = {};
for (const n of counts) {
  await P.setProbeVolumes(P.probeGrid(n), { resolution: 128 });
  for (const v of (typeof VIEWS !== 'undefined' ? VIEWS : ['probeSpecular', 'noSSR', 'final'])) {
    P.setView(v);
    const shots = {};
    for (const mode of ['', 'grid', '']) {
      P.setLookupExp(mode); P.setFrameIndex?.(0); await P.step(6);
      shots[mode || 'shipped'] = shots[mode || 'shipped'] ? [shots[mode || 'shipped'], await px(await P.shot())] : await px(await P.shot());
    }
    const [a, a2] = shots.shipped, b = shots.grid;
    let diff = 0, max = 0, self = 0;
    for (let i = 0; i < a.length; i += 4) {
      let d = 0, s = 0;
      for (let c = 0; c < 3; c++) { d = Math.max(d, Math.abs(a[i + c] - b[i + c])); s = Math.max(s, Math.abs(a[i + c] - a2[i + c])); }
      if (d) diff++; if (s) self++; if (d > max) max = d;
    }
    out[`${n} ${v}`] = { probes: P.probes?.bakedProbes?.length, diffPx: diff, max, selfPx: self };
  }
}
P.setLookupExp(''); P.setView('final');
return out;
