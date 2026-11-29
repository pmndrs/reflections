// W116: the denoiser's energy loss (metrics.energy: raw signal vs denoised, linear, reflection regions) per denoise-seam
// signal scale, on the bench page as loaded (left = the method). Prelude: SCALES, FRAMES, METHOD, KEYS (extra settings).
const scales = typeof SCALES !== 'undefined' ? SCALES : [1, 0.25, 0.0625];
const method = typeof METHOD !== 'undefined' ? METHOD : 'ours-denoised';
const out = [];
for (const k of Object.entries(typeof KEYS !== 'undefined' ? KEYS : {})) P.setSetting(k[0], k[1]);
if (P.pending().methods.length) await P.rebuild();
for (const s of scales) {
  P.setSetting('h.denoiserScale', s);
  if (P.pending().methods.length) await P.rebuild();
  const e = await P.metrics.energy({ method, frames: typeof FRAMES !== 'undefined' ? FRAMES : 32 });
  const row = { scale: s, regions: e?.regions ?? null };
  out.push(row); log(row);
}
return { out, errors: P.gpuErrors().slice(0, 3) };
