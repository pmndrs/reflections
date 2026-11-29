// W116: cost of the denoise seam's signal scale (two full-screen rgba16float scale passes around the denoiser), render
// loop stopped: per frame step(1) then the device's onSubmittedWorkDone, wall ms, configs alternating per round,
// medians. Also the denoiser's own GPU timings (FFX gpuTimings). Page: ssr/?manual&w=1920&h=1080&scene=<s>.
// Prelude: optional R, N, SCALES.
const S = await (async () => { for (let i = 0; i < 600 && !window.__p.ssr; i++) await new Promise((r) => setTimeout(r, 500)); return window.__p; })();
S.stop?.();
const dev = S.ssr.device;
const rounds = typeof R !== 'undefined' ? R : 10, frames = typeof N !== 'undefined' ? N : 30;
const scales = typeof SCALES !== 'undefined' ? SCALES : [1, 0.0625];
const per = Object.fromEntries(scales.map((s) => [s, { frame: [], dn: [] }]));
for (let k = 0; k < rounds; k++) {
  for (const s of (k % 2 ? [...scales].reverse() : scales)) {
    S.hybrid.denoiserSignalScale = s;
    await S.step(8); await dev.queue.onSubmittedWorkDone();
    for (let i = 0; i < frames; i++) {
      const t0 = performance.now();
      await S.step(1); await dev.queue.onSubmittedWorkDone();
      per[s].frame.push(performance.now() - t0);
      const g = S.hybrid.denoiser?.gpuTimings; if (g) { let t = 0; for (const v of g.values()) t += v; per[s].dn.push(t); }
    }
  }
}
S.hybrid.denoiserSignalScale = 1;
const med = (a) => { const x = [...a].sort((p, q) => p - q); return x.length ? x[x.length >> 1] : null; };
return Object.fromEntries(scales.map((s) => [s, { frameMs: med(per[s].frame), denoiserGpuMs: med(per[s].dn), n: per[s].frame.length }]));
