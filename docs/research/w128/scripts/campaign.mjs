// W128: alternate page loads (configs interleaved, ROUNDS times), each running a drive.mjs job, and summarise per key:
// the median over rounds of each round's median, and the rounds' range. node campaign.mjs <plan.json> <out.json>
// plan: { rounds, port?, job: 'stages.js', prelude?: '...', configs: [{ name, url, prelude?, job?, before?: 'shell cmd' }] }
// `before` runs before each load of that config (e.g. switching the build: `git apply` a patch; vite serves files as they are).
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [planFile, outFile] = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const here = path.dirname(new URL(import.meta.url).pathname);
const port = plan.port ?? 5452;
const rounds = plan.rounds ?? 3;
const res = {};
const scratch = plan.scratch ?? path.join(here, '..', 'data', 'shots-tmp');
for (let r = 0; r < rounds; r++) {
  // ABBA-style: odd rounds run the configs in reverse order
  const order = r % 2 ? [...plan.configs].reverse() : plan.configs;
  for (const c of order) {
    if (c.before) execSync(c.before, { stdio: 'inherit', shell: '/bin/sh' });
    const url = `http://127.0.0.1:${port}/${c.url}`;
    const job = path.join(here, c.job ?? plan.job ?? 'stages.js');
    let out = '';
    try { out = execFileSync('node', [path.join(here, 'drive.mjs'), url, scratch, job, c.prelude ?? plan.prelude ?? ''], { encoding: 'utf8', timeout: 600000 }); } catch (e) { out = String(e.stdout ?? '') + String(e.message); }
    const line = out.split('\n').find((l) => l.startsWith('result '));
    const v = line ? JSON.parse(line.slice(7)) : null;
    if (!v) { console.log(`round ${r} ${c.name}: no result\n${out.slice(-600)}`); continue; }
    (res[c.name] ??= []).push(v);
    const brief = v.ms ? Object.entries(v.ms).filter(([k]) => !k.includes(': ')).map(([k, x]) => `${k} ${x.med}`).join(', ') : JSON.stringify(v).slice(0, 200);
    console.log(`round ${r} ${c.name}: ${brief}${v.gpuErrors?.length ? ' ERRORS ' + v.gpuErrors[0] : ''}`);
    fs.writeFileSync(outFile, JSON.stringify({ plan, raw: res }, null, 1));
  }
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const summary = {};
for (const [name, runs] of Object.entries(res)) {
  const keys = new Map();
  for (const v of runs) {
    const flat = v.ms ? Object.fromEntries(Object.entries(v.ms).map(([k, x]) => [k, x.med])) : Object.fromEntries(Object.entries(v).filter(([, x]) => x && typeof x === 'object' && 'med' in x).map(([k, x]) => [k, x.med]));
    for (const [k, x] of Object.entries(flat)) { if (!keys.has(k)) keys.set(k, []); keys.get(k).push(x); }
  }
  summary[name] = Object.fromEntries([...keys].map(([k, a]) => [k, { med: +med(a).toFixed(3), min: +Math.min(...a).toFixed(3), max: +Math.max(...a).toFixed(3), n: a.length }]));
}
fs.writeFileSync(outFile, JSON.stringify({ plan, summary, raw: res }, null, 1));
console.log(JSON.stringify(summary, null, 1));
