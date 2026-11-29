// W128 (T46): per-stage GPU ms of one page load (examples/ssr or the showcase, `?gpuTime&timing`, loop stopped):
// warm up, then `__p.stageTimes(N)`. Prelude (optional): N, WARM, POSE.
const n = typeof N !== 'undefined' ? N : 30, warm = typeof WARM !== 'undefined' ? WARM : 30;
P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
await P.step(warm);
const r = await P.stageTimes(n);
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { ...r, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
