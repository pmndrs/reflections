// W128: parity shots, loop stopped. Prelude: NAME (file prefix), STEPS (frames before each shot), VIEWS (page views, default ['final']),
// SETTLE (ms to wait after one frame, default 3000: pipelines compiled asynchronously, e.g. the cone's, are ready before the
// counted frames, so which frame first uses them doesn't depend on load timing).
const steps = typeof STEPS !== 'undefined' ? STEPS : 24;
const views = typeof VIEWS !== 'undefined' ? VIEWS : ['final'];
const settle = typeof SETTLE !== 'undefined' ? SETTLE : 3000;
P.stop();
await P.step(typeof SETTLE_FRAMES !== "undefined" ? SETTLE_FRAMES : 1);
await new Promise((r) => setTimeout(r, settle));
for (const v of views) {
  if (views.length > 1 || v !== 'final') P.setView(v);
  await P.step(steps);
  save(`${NAME}-${v}.png`, await P.shot());
}
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { views, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
