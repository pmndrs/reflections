// W133: final-image shots per clear-coat mode for one composite build (prelude BRANCH = true | false: composite.ts's
// temporary `globalThis.__w133CoatBranch`), the same frame sequence on every load, so two loads compare pixel for pixel.
// Prelude: NAME, BRANCH, MODES, VIEWS.
const modes = typeof MODES !== 'undefined' ? MODES : [0, 1, 2];
const views = typeof VIEWS !== 'undefined' ? VIEWS : ['final'];
P.stop();
globalThis.__w133CoatBranch = !!BRANCH;
for (const m of modes) for (const v of views) {
  P.hybrid.clearcoatReflection.value = m;
  P.setView(v);
  P.setProbeParts(true, true);
  await P.step(8); await new Promise((ok) => setTimeout(ok, 3000)); await P.step(24);
  save(`${NAME}-m${m}-${v}.png`, await P.shot());
}
return { ok: true, gpuErrors: (P.gpuErrors() ?? []).slice(0, 3) };
