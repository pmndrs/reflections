// W133 (T47): the probe lookup's cost per walk and volume count, per stage (W128's `__p.stageTimes`: three's G-buffer =
// the lit materials' lookups, signal + composite = the composite's), examples/ssr ?gpuTime&timing, loop stopped.
// Per count: an n-cell 128 px grid (`probeGrid`, as W63), then per round, ABBA: the probe-free frame (no lookups:
// `setProbeParts(false, false)`) and each walk variant (`setLookupExp`: 'legacy' = unrolled at any count, 'grid' = the grid
// walk at any count, '' = shipped). Returns per count, variant and stage the per-round medians and the paired per-round
// difference against the free frame of that round.
// Prelude (optional): COUNTS, VARIANTS, ROUNDS (4), N (30), POSE, LAYOUT (bake a W61 layout instead of grids).
const counts = typeof COUNTS !== 'undefined' ? COUNTS : [2, 4, 6, 8];
const variants = typeof VARIANTS !== 'undefined' ? VARIANTS : ['legacy', 'grid'];
const rounds = typeof ROUNDS !== 'undefined' ? ROUNDS : 4, n = typeof N !== 'undefined' ? N : 30;
P.stop(); P.setDenoise(false); P.setRT(false); P.setView('final');
if (typeof POSE !== 'undefined') P.setPose(POSE);
const med = (a) => { const s = [...a].filter(Number.isFinite).sort((x, y) => x - y); return s.length ? +s[s.length >> 1].toFixed(4) : null; };
const stages = ['gbuffer', 'signal', 'composite'];
const out = [];
for (const c of counts) {
  if (typeof c === 'string' && c.startsWith('layout:')) await P.setProbeLayout(c.slice(7));
  else { const vols = c === 'shipped' ? null : P.probeGrid(c); await P.setProbeVolumes(vols, vols ? { resolution: 128 } : {}); }
  const cfgs = ['free', ...variants];
  const per = Object.fromEntries(cfgs.map((v) => [v, Object.fromEntries(stages.map((s) => [s, []]))]));
  for (let r = 0; r < rounds; r++) {
    for (const v of r % 2 ? [...cfgs].reverse() : cfgs) {
      if (v === 'free') P.setProbeParts(false, false); else P.setLookupExp(v === 'shipped' ? '' : v);
      // W133: after a rebuild the GPU times stay inflated (up to 2x) for a few seconds (pipeline builds in the GPU
      // process); a 3 s wait and 60 frames bring them back to within ~0.01 ms of a page that never switched
      await P.step(8); await new Promise((ok) => setTimeout(ok, 3000)); await P.step(60);
      const t = await P.stageTimes(n);
      for (const s of stages) per[v][s].push(t?.ms?.[s]?.med ?? 0);
    }
  }
  P.setLookupExp('');
  const row = { n: c, probes: P.probes?.bakedProbes?.length ?? null, per, lookup: {} };
  for (const v of variants) {
    row.lookup[v] = {};
    for (const s of [...stages, 'all']) {
      const d = per[v].gbuffer.map((_, i) => (s === 'all' ? stages.reduce((a, k) => a + per[v][k][i] - per.free[k][i], 0) : per[v][s][i] - per.free[s][i]));
      row.lookup[v][s] = { med: med(d), min: +Math.min(...d).toFixed(4), max: +Math.max(...d).toFixed(4) };
    }
  }
  log({ n: c, probes: row.probes, lookup: Object.fromEntries(Object.entries(row.lookup).map(([v, x]) => [v, `all ${x.all.med} [${x.all.min}..${x.all.max}] = gbuffer ${x.gbuffer.med} + signal ${x.signal.med} + composite ${x.composite.med}`])) });
  out.push(row);
}
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { out, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
