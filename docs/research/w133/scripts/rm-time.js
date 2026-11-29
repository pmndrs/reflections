// W133 (W131's 1080p figure): `__p.reflectionMotionTime(mode, n)` (DisplayAA.timeMotionInputs: n velocity renders in a row,
// three's render timestamps, the mean) per mode and n, alternated, with a settle after each switch. examples/ssr ?gpuTime&aa=upscaler.
const ns = typeof NS !== 'undefined' ? NS : [1, 10, 100];
const modes = typeof MODES !== 'undefined' ? MODES : ['off', 'velocity'];
const rounds = typeof ROUNDS !== 'undefined' ? ROUNDS : 3;
P.stop(); await P.step(30);
const out = {};
for (let r = 0; r < rounds; r++) {
  for (const m of r % 2 ? [...modes].reverse() : modes) {
    P.setReflectionMotion({ mode: m }); await P.step(8); await new Promise((ok) => setTimeout(ok, 3000)); await P.step(30);
    for (const n of ns) {
      const v = []; for (let i = 0; i < 5; i++) v.push(await P.reflectionMotionTime(m, n));
      (out[`${m} n=${n}`] ??= []).push(Math.min(...v));
    }
  }
}
P.setReflectionMotion({ mode: 'off' });
return out;
