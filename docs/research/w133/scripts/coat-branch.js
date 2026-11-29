// W133: the composite's clear-coat swap built as before (nested select: its two probe lookups hoisted to the top of
// the fragment shader, run on every px) vs a real branch (TSL If inside an Fn; `globalThis.__w133CoatBranch`, a
// temporary switch in composite.ts while measuring). Per mode (0 three, 1 delta, 2 base): the final image of both
// builds (frame index pinned by `stop()`, denoise off) and its self floor, then the composite stage's GPU ms, ABBA.
const modes = typeof MODES !== 'undefined' ? MODES : [0, 1, 2];
const rounds = typeof ROUNDS !== 'undefined' ? ROUNDS : 2;
P.stop(); P.setDenoise(false);
if (typeof POSE !== 'undefined') P.setPose(POSE);
const load = (u) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = u; });
const px = async (u) => { const i = await load(u); const c = new OffscreenCanvas(i.width, i.height); const g = c.getContext('2d'); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data; };
const build = async (branch) => { globalThis.__w133CoatBranch = branch; P.setProbeParts(true, true); await P.step(8); await new Promise((ok) => setTimeout(ok, 3000)); await P.step(30); };
const cmp = (a, b) => { let n = 0, max = 0; for (let i = 0; i < a.length; i += 4) { let d = 0; for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(a[i + c] - b[i + c])); if (d) n++; if (d > max) max = d; } return { px: n, max }; };
const pix = {};
for (const m of modes) {
  P.hybrid.clearcoatReflection.value = m;
  await build(false); const a = await px(await P.shot());
  await build(true); const b = await px(await P.shot());
  await build(false); const a2 = await px(await P.shot());
  await build(true); const b2 = await px(await P.shot());
  // the floor: the same build twice, each shot the same frame count after the rebuild's history reset
  pix[m] = { vsSelect: cmp(a, b), vsSelect2: cmp(a2, b2), selectTwice: cmp(a, a2), branchTwice: cmp(b, b2) };
}
const ms = { select: {}, branch: {} };
for (let r = 0; r < rounds; r++) for (const m of modes) {
  P.hybrid.clearcoatReflection.value = m;
  for (const v of r % 2 ? ['branch', 'select'] : ['select', 'branch']) {
    await build(v === 'branch');
    const t = await P.stageTimes(30);
    (ms[v][m] ??= []).push(t.ms.composite.med);
  }
}
globalThis.__w133CoatBranch = false; P.hybrid.clearcoatReflection.value = 0;
return { pix, ms };
