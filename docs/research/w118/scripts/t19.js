// W118 (T19): the D901 ratio (traced-hit shading / on-screen colour of the same hits, diffuse only) on contact at this
// page's ?probeRes, under the settings the ssr-rt check runs (hitColorFilter off, thicknessDepthFactor 0, ?rtCone=0.012),
// with the scene's lights on and off (off: only the probe term, albedo x lookup(P, N, roughness 1), on both sides).
P.stop();
if (typeof SCENE !== 'undefined') { await P.load(SCENE); }
// FLOOR: bake (and render) with the floor at this roughness (removes the key light's mirror highlight from the capture)
if (typeof FLOOR !== 'undefined') { P.setFloorRoughness(FLOOR); await P.rebake(); }
P.setSettings({ hitColorFilter: 'off', thicknessDepthFactor: 0 });
await P.step(4);
const pick = (r) => ({ px: r.pixels, shaded: +r.meanShaded.toFixed(4), screen: +r.meanScreen.toFixed(4), ratio: +r.ratio.toFixed(4), absRel: +r.meanAbsRel.toFixed(4) });
const out = { probeRes: new URLSearchParams(location.search).get('probeRes') ?? 'default', source: null };
const on = await P.hitShadingError({ hitSpecular: false, hitShadows: true });
out.source = on.source; out.lightsOn = pick(on);
const lights = []; P.kit.scene.traverse((o) => { if (o.isLight) lights.push([o, o.intensity]); });
for (const [l] of lights) l.intensity = 0;
await P.step(4);
out.lightsOff = pick(await P.hitShadingError({ hitSpecular: false, hitShadows: true }));
for (const [l, i] of lights) l.intensity = i;
out.lights = lights.map(([l, i]) => `${l.type} ${i}`);
return out;
