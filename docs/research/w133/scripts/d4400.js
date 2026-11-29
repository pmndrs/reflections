// W133 (T47): D4400's costs again on examples/ssr offscreen at 1920x1080 (?gpuTime, loop stopped): per probe variant a
// clean bake (`setProbeVolumes`), then the re-bake's wall ms (`rebake`, idle to idle, median of REPEAT) and three's render
// passes per frame (`renderTime`, GPU timestamps, median of N). Variants alternate ABBA over ROUNDS.
// 'one': the room probe alone; 'kit': room + floor lid + wall mirror as shipped (256 / 512 / 512 since W60);
// 'kit256': the same three at 256 (W38's lid + mirror); 'grid9': the room + a 9-cell 256 px grid over the room (W38's
// 3x3 tiles + room was 10 probes at 256; the cells here are probeLayouts' grid, not W38's floor tiles).
const rounds = typeof ROUNDS !== 'undefined' ? ROUNDS : 2, n = typeof N !== 'undefined' ? N : 30, repeat = typeof REPEAT !== 'undefined' ? REPEAT : 7;
P.stop();
const kitProbes = P.kit.probes;
const variants = {
  one: [kitProbes[0]],
  kit: kitProbes,
  kit256: kitProbes.map((x) => ({ ...x, resolution: 256 })),
  grid9: [kitProbes[0], ...P.probeGrid(9, { resolution: 256 })],
};
const names = typeof NAMES !== 'undefined' ? NAMES : Object.keys(variants);
const out = Object.fromEntries(names.map((k) => [k, { bake: [], rebake: [], render: [], probes: null, bytes: null }]));
for (let r = 0; r < rounds; r++) {
  for (const k of r % 2 ? [...names].reverse() : names) {
    const b = await P.setProbeVolumes(variants[k]);
    await P.step(8); await new Promise((ok) => setTimeout(ok, 3000)); await P.step(30); // settle after the rebuild
    const rb = await P.rebake({}, repeat);
    await P.step(8);
    const rt = await P.renderTime(n);
    Object.assign(out[k], { probes: b.probes, bytes: b.bytes });
    out[k].bake.push(+b.ms.toFixed(2)); out[k].rebake.push(+rb.ms.toFixed(2)); out[k].render.push(+rt.ms.toFixed(3));
    log({ round: r, k, probes: b.probes, rebake: rb.ms, rebakeAll: rb.all.map((x) => +x.toFixed(1)), render: rt.ms, p10: rt.p10, p90: rt.p90 });
  }
}
const gpuErrors = typeof P.gpuErrors === 'function' ? P.gpuErrors() : P.gpuErrors;
return { out, gpuErrors: (gpuErrors ?? []).slice(0, 3) };
