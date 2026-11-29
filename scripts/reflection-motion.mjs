// W131 (T7, D6140): reflection-aware motion for the upscaler. Per scene x config, with every temporal pass on (the
// page's AA = the upscaler, the denoiser): metrics.motionSmear (the last frame of a continuous orbit against the same
// pose never moved; deg 0 = the floor) at RM_DEGS, and the projection check on examples/ssr (the surface point
// reprojected = the G-buffer's motion vectors).
//
//   pnpm check -- --only reflection-motion
//   RM_SCENES='ssr:facingMirrors,ssr:mirrorWall,bench:carConcept@w50'   # ssr:<kit scene> or bench:<scene>[@pose]
//   RM_CONFIGS='[{"label":"off"},{"label":"velocity","q":"reflMotion=velocity"}]'   # q: URL query added on both pages
//   RM_DEGS=0,0.5,2  RM_FRAMES=24  RM_REPEATS=2  RM_LABEL=run  RM_HEAT=1 (heat maps of |moving - still| x 16)
//   RM_THRESHOLD=8 (the % px column: |moving - still| above it, a ghost)  RM_LAG=1 (also metrics.motionLag per deg)
//
// Output: $OUT/reflection-motion-<label>.json and .md.
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_CONFIGS = [
  { label: 'off' },
  { label: 'velocity', q: 'reflMotion=velocity' },
  { label: 'reactive', q: 'reflMotion=reactive' },
  { label: 'D4202 reactive 0.5', q: 'reactive=0.5' },
];

export async function reflectionMotion(ctx, pages) {
  const { openPage, check, PORT, OUT } = ctx;
  const label = process.env.RM_LABEL ?? 'run';
  const scenes = (process.env.RM_SCENES ?? 'ssr:facingMirrors,ssr:mirrorWall,bench:carConcept@w50').split(',');
  const configs = process.env.RM_CONFIGS ? JSON.parse(process.env.RM_CONFIGS) : DEFAULT_CONFIGS;
  const degs = (process.env.RM_DEGS ?? '0,0.5,2').split(',').map(Number);
  const frames = Number(process.env.RM_FRAMES ?? 24), repeats = Number(process.env.RM_REPEATS ?? 2);
  const heat = process.env.RM_HEAT === '1';
  const threshold = Number(process.env.RM_THRESHOLD ?? 8); // a ghost: |moving - still| > 8 / 255
  const file = path.join(OUT, `reflection-motion-${label}.json`);
  fs.mkdirSync(OUT, { recursive: true });
  const out = { date: new Date().toISOString(), label, frames, repeats, results: [] };
  const errors = [];
  const t0 = Date.now();
  // the projection check (examples/ssr, mirrorWall): surface point reprojected = the G-buffer's motion
  if (process.env.RM_SKIP_CHECK !== '1') {
    const p = await openPage(`http://127.0.0.1:${PORT}/ssr/?manual&aa=upscaler&scene=mirrorWall`);
    pages.push(p);
    try {
      const r = await p.T('window.__p.reflectionMotionCheck()');
      out.projection = r;
      check('reflection-motion: the surface point through last frame\'s view-projection = the G-buffer\'s motion (< 0.05 px), the virtual point differs',
        r.surface.movingPx > 1000 && r.surface.maxPx < 0.05 && r.reflection.meanPx > 0.5, JSON.stringify(r));
    } finally { p.close(); pages.splice(pages.indexOf(p), 1); }
  }
  for (const cfg of configs) {
    for (const spec of scenes) {
      const [kind, rest] = spec.split(':');
      const before = ctx.results.logs.length;
      let url, method = 'ours-denoised';
      const extra = cfg.q ? '&' + cfg.q : '';
      if (kind === 'ssr') url = `http://127.0.0.1:${PORT}/ssr/?scene=${rest}${cfg.url ? '&' + cfg.url : ''}${extra}`;
      else {
        const m = /^([^@/]+)(?:@([^/]+))?$/.exec(rest);
        url = `http://127.0.0.1:${PORT}/showcase/bench.html?manual&scene=${m[1]}&pose=${m[2] ?? 'hero'}&left=${method}&right=${method}${extra}`;
      }
      const p = await openPage(url);
      pages.push(p);
      const row = { config: cfg.label, scene: spec, smear: {} };
      try {
        const page = kind === 'ssr';
        if (page) await p.T('window.__p.stop()');
        else if (!(await p.T('window.__p.entries()')).includes(rest.split('@')[0])) { console.log(`  (${spec}: not available, skipped)`); continue; }
        if (cfg.eval) await p.T(cfg.eval);
        const opt = (o) => JSON.stringify(page ? o : { method, ...o });
        for (const deg of degs) {
          const r = await p.T(`window.__p.metrics.motionSmear(${opt({ deg, frames, repeats, threshold, heat: heat && deg > 0 })})`);
          if (r.heat) { const name = `rm-${label}-${cfg.label.replace(/\W+/g, '_')}-${spec.replace(/\W+/g, '_')}-${deg}.png`; ctx.savePng(name, r.heat); r.heat = name; }
          row.smear[deg] = r;
        }
        // RM_LAG=1: W115's one-frame lag too (each moving frame against the same pose rendered once more)
        if (process.env.RM_LAG === '1') {
          row.lag = {};
          for (const deg of degs) row.lag[deg] = await p.T(`window.__p.metrics.motionLag(${opt({ deg, frames: 16, repeats: 2 })})`);
        }
        errors.push(...(await p.T(page ? 'window.__p.gpuErrors' : 'window.__p.gpuErrors()')), ...ctx.results.logs.slice(before).filter((l) => /invalid|validation|uncaptured|exception/i.test(l)));
      } finally { p.close(); const k = pages.indexOf(p); if (k >= 0) pages.splice(k, 1); }
      out.results.push(row);
      fs.writeFileSync(file, JSON.stringify(out, null, 1));
      const R = (deg) => row.smear[deg]?.regions?.reflection ?? row.smear[deg]?.regions?.whole;
      console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)} s] ${cfg.label} | ${spec}: reflection |moving - still| ${degs.map((d) => `${d} deg ${R(d)?.mean} (${R(d)?.pctOver} % > ${threshold})`).join(', ')}`);
      if (row.lag) console.log(`    motionLag (reflection mean / msd): ${degs.map((d) => { const x = row.lag[d].regions.reflection ?? row.lag[d].regions.whole; return `${d} deg ${x.mean} / ${x.msd}`; }).join(', ')}`);
    }
  }
  let md = `# reflection motion ${label} (${out.date})\n\nmetrics.motionSmear: mean |moving - still| (8-bit luma) after ${frames} frames of orbit, ${repeats} repeats; % px > ${threshold}.\n`;
  for (const region of ['reflection', 'whole']) {
    md += `\n## ${region}\n\n| config | scene | ${degs.map((d) => `${d} deg/frame`).join(' | ')} |\n|---|---|${degs.map(() => '---|').join('')}\n`;
    for (const x of out.results) md += `| ${x.config} | ${x.scene} | ${degs.map((d) => { const v = x.smear[d]?.regions?.[region]; return v ? `${v.mean} (${v.pctOver} %)` : '-'; }).join(' | ')} |\n`;
  }
  fs.writeFileSync(path.join(OUT, `reflection-motion-${label}.md`), md);
  check('reflection-motion: every scene x config ran, no GPU errors', out.results.length > 0 && errors.length === 0, `${((Date.now() - t0) / 60000).toFixed(1)} min; ${file}${errors.length ? '; ' + errors[0] : ''}`);
}
