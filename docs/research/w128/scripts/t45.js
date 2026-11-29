// W128 (T45; needs data/t45-anyHitOrder.diff applied, the `&anyHitOrder=` knob was not kept): the traced pass's GPU ms with the any-hit rays (hit shadows + lobe occlusion, the defaults) and without
// them, on the same rays (SSSR frame index pinned), on a page built with `&anyHitOrder=`; and a hash of the traced
// radiance (the order must not change what any-hit rays answer). Prelude: N (frames per timing), WARM, POSE.
const n = typeof N !== 'undefined' ? N : 40, warm = typeof WARM !== 'undefined' ? WARM : 20;
P.stop();
if (typeof POSE !== 'undefined') P.setPose(POSE);
const ssr = P.ssr;
const keep = { ...ssr.traceSettings };
ssr.settings.frameIndex = 7;
await P.step(warm);
const out = {};
for (const [name, extra] of [['anyHit', {}], ['closestOnly', { hitShadows: false, hitLobeOcclusionRays: 0 }]]) {
  ssr.traceSettings = { ...keep, ...extra };
  await P.step(4);
  const t = await P.time(n);
  out[name] = { med: t.ms['rt trace'] };
}
ssr.traceSettings = keep;
const hash = await P.radianceHash(7);
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { ...out, anyHitShare: { med: +(out.anyHit.med - out.closestOnly.med).toFixed(4) }, hash, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
