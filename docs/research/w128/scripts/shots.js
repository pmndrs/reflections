// W128: parity shots, loop stopped. Prelude: NAME (file prefix), STEPS (frames before each shot), VIEWS (page views, default ['final']).
const steps = typeof STEPS !== 'undefined' ? STEPS : 24;
const views = typeof VIEWS !== 'undefined' ? VIEWS : ['final'];
P.stop();
for (const v of views) {
  if (views.length > 1 || v !== 'final') P.setView(v);
  await P.step(steps);
  save(`${NAME}-${v}.png`, await P.shot());
}
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { views, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
