// W121: cost of the back-face layer at 1920x1080 on examples/ssr (?timing, loop stopped). Per round, off then on then
// on then off (ABBA, so drift cancels): three's render timestamps (every render pass of the frame: G-buffer, the
// back-face pass, composite; `renderTime`) and the core passes (`time`: intersect etc.). Medians over rounds.
// prelude (optional): POSE, ROUNDS, N
P.stop && P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
const rounds = typeof ROUNDS !== 'undefined' ? ROUNDS : 4, n = typeof N !== 'undefined' ? N : 20;
const med = (a) => { const s = [...a].filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
const acc = { off: {}, on: {} };
for (let r = 0; r < rounds; r++) {
  for (const v of ['off', 'on', 'on', 'off']) {
    P.setSettings({ backFaceDepth: v === 'on' });
    await P.step(4);
    const rt = await P.renderTime(n);
    (acc[v].render ??= []).push(rt?.ms);
    const t = await P.time(n);
    for (const [k, ms] of Object.entries(t.ms)) (acc[v][k] ??= []).push(ms);
  }
}
const out = {};
for (const v of ['off', 'on']) out[v] = Object.fromEntries(Object.entries(acc[v]).map(([k, a]) => [k, +med(a).toFixed(3)]));
out.diff = Object.fromEntries(Object.keys(out.on).map((k) => [k, +(out.on[k] - (out.off[k] ?? 0)).toFixed(3)]));
log(out);
return { errors: P.gpuErrors.slice(0, 3) };
