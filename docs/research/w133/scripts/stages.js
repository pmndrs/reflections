// W133 (copy of W128's stages.js): per-stage GPU ms of one page load (examples/ssr or the showcase, `?gpuTime&timing`,
// loop stopped): warm up, then `__p.stageTimes(N)`. Prelude (optional): N, WARM, POSE, SETTINGS (P.setSettings),
// TRACE (P.setTraceSettings), JS ('statements', P in scope).
const n = typeof N !== 'undefined' ? N : 30, warm = typeof WARM !== 'undefined' ? WARM : 30;
P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
if (typeof SETTINGS !== 'undefined') P.setSettings(SETTINGS);
if (typeof TRACE !== 'undefined') P.setTraceSettings(TRACE);
if (typeof JS !== 'undefined') await (0, eval)(`(async (P) => { ${JS} })`)(P);
await P.step(warm);
const r = await P.stageTimes(n);
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { ...r, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
