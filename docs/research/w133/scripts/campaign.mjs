// W133 (after W128's campaign.mjs): alternate page loads (configs interleaved, ROUNDS times, odd rounds reversed), each
// running a drive.mjs job, and summarise. node campaign.mjs <plan.json> <out.json>
// plan: { rounds, port?, job: 'stages.js', prelude?: '...', configs: [{ name, url, prelude?, job? }] }
// Jobs return either `{ ms: { key: { med } } }` (stages.js: one value per load) or `{ per: { cfg: { key: [round meds] } } }`
// (ab-stages.js: in-page A/B; paired per-round differences vs the first in-page config are summarised too).
// The load average (uptime) is logged before every page load and kept in the output.
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [planFile, outFile] = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const here = path.dirname(new URL(import.meta.url).pathname);
const port = plan.port ?? 5457;
const rounds = plan.rounds ?? 3;
const raw = {};
const loads = [];
const scratch = plan.scratch ?? path.join(process.env.TMPDIR ?? '/tmp', 'w133-shots');
const loadAvg = () => execSync('uptime').toString().trim().replace(/.*load averages?: /, '');
for (let r = 0; r < rounds; r++) {
  const order = r % 2 ? [...plan.configs].reverse() : plan.configs;
  for (const c of order) {
    const la = loadAvg(); loads.push(la);
    const url = `http://127.0.0.1:${port}/${c.url}`;
    const job = path.join(here, c.job ?? plan.job ?? 'stages.js');
    let out = '';
    try { out = execFileSync('node', [path.join(here, 'drive.mjs'), url, scratch, job, (plan.prelude ?? '') + '\n' + (c.prelude ?? '')], { encoding: 'utf8', timeout: 900000 }); } catch (e) { out = String(e.stdout ?? '') + String(e.message); }
    const line = out.split('\n').find((l) => l.startsWith('result '));
    const v = line ? JSON.parse(line.slice(7)) : null;
    if (!v) { console.log(`round ${r} ${c.name} [load ${la}]: no result\n${out.slice(-800)}`); continue; }
    (raw[c.name] ??= []).push({ load: la, ...v });
    const brief = v.ms ? Object.entries(v.ms).filter(([k]) => !k.includes(': ')).map(([k, x]) => `${k} ${x.med}`).join(', ')
      : v.per ? Object.entries(v.per).map(([cfg, ks]) => `${cfg}: ${Object.entries(ks).filter(([k]) => !k.includes(': ') || /rt trace|intersect/.test(k)).map(([k, a]) => `${k} ${a.map((x) => x.toFixed(2)).join('/')}`).join(', ')}`).join(' | ')
        : JSON.stringify(v).slice(0, 300);
    console.log(`round ${r} ${c.name} [load ${la}]: ${brief}${v.gpuErrors?.length ? ' ERRORS ' + v.gpuErrors[0] : ''}`);
    fs.writeFileSync(outFile, JSON.stringify({ plan, loads, raw }, null, 1));
  }
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const stat = (a) => ({ med: +med(a).toFixed(3), min: +Math.min(...a).toFixed(3), max: +Math.max(...a).toFixed(3), n: a.length });
const summary = {};
const push = (bucket, k, x) => { if (!Number.isFinite(x)) return; ((summary[bucket] ??= {})[k] ??= []).push(x); };
for (const [name, runs] of Object.entries(raw)) {
  for (const v of runs) {
    if (v.ms) for (const [k, x] of Object.entries(v.ms)) push(name, k, x.med);
    if (v.per) {
      const cfgs = Object.keys(v.per), base = cfgs[0];
      for (const cfg of cfgs) for (const [k, a] of Object.entries(v.per[cfg])) {
        for (const x of a) push(`${name} / ${cfg}`, k, x);
        if (cfg !== base && v.per[base][k]) a.forEach((x, i) => push(`${name} / ${cfg} - ${base}`, k, x - v.per[base][k][i]));
      }
    }
  }
}
for (const b of Object.keys(summary)) for (const k of Object.keys(summary[b])) summary[b][k] = stat(summary[b][k]);
fs.writeFileSync(outFile, JSON.stringify({ plan, loads, summary, raw }, null, 1));
for (const [b, ks] of Object.entries(summary)) console.log(`${b}: ${Object.entries(ks).filter(([k]) => !k.includes(': ') || /rt trace|intersect|total/.test(k)).map(([k, s]) => `${k} ${s.med} [${s.min}..${s.max}]`).join(', ')}`);
