// W132 (copy of W128's stages.js): per-stage GPU ms on the showcase (`?gpuTime&timing`, loop stopped), alternating the
// composite's clearcoatReflection modes on one page. Prelude: MODES = [0, 2], ROUNDS = 3, N = 30, WARM = 30, POSE.
const n = typeof N !== 'undefined' ? N : 30, warm = typeof WARM !== 'undefined' ? WARM : 30;
const modes = typeof MODES !== 'undefined' ? MODES : [0, 2];
const rounds = typeof ROUNDS !== 'undefined' ? ROUNDS : 3;
P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
await P.step(warm);
const out = {};
for (let r = 0; r < rounds; r++) {
  for (const m of modes) {
    P.hybrid.clearcoatReflection.value = m;
    await P.step(4);
    const t = await P.stageTimes(n);
    const row = Object.fromEntries(Object.entries(t?.ms ?? {}).filter(([k]) => ['gbuffer', 'signal', 'composite'].includes(k)).map(([k, v]) => [k, v.med]));
    (out[m] ??= []).push(row);
    log({ round: r, mode: m, row });
  }
}
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { out, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
