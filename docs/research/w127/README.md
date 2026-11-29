# W127 (T54): path-traced ground truth for the ssr kits, D52's cut-offs against it

## Opening a kit next to its reference

The tuning bench has examples/ssr's kits as `kit-<id>` scenes (contact, mirrorWall, moving, facingMirrors, offscreen,
roughnessRamp, thinPost, boxRoom); the pose is the kit's view name.

    /showcase/bench.html?scene=kit-mirrorWall&pose=default&left=ours-rt&right=pathtraced&mode=side
    ... &keyLight=0     sky-lit: what the sweep measured (the PT misses the sun's caustic off mirror floors, D6061)
    ... &mode=diff      the heat map; Measure (panel) gives frame / glossy / reflective / band MAD

`moving` is frozen at t = 1 s. The hemisphere fill is removed for every method (D6060).

## Runs (`pnpm check -- --only kit-pt`, `--only flicker`)

960x540, PT 64 spp + OIDN once per page, each config the mean of 8 frames after 40, ours-rt and ours-denoised.
Regions: `band` = 0.2 <= roughness < 0.8 (where a roughness cut-off moves px), `glossy` < 0.447, `frame`.

| file | what |
|---|---|
| kit-pt-sweep-sky.json | 12 views sky-lit, 15 configs (D52's three cut-offs) |
| kit-pt-sweep-sun.json | 14 views sun-lit (boxRoom too), 8 configs |
| kit-pt-missenv-*.json | `h.missEnvRoughness` 0.447, RT on / off (D6063) |
| flicker-w127-roughness.* | roughnessThreshold 0.6, no RT, the usual 7 scenes + kits |
| flicker-w127-cutoffs.* | roughnessThreshold 0.6 and missRoughnessThreshold 0.2 with RT, kits' band / reflective masks |
| flicker-w127-missenv-rt.* | missEnvRoughness 0.447 with RT, 14 scenes |

## Sweep (band MAD, mean delta vs defaults over the views; better / worse views beyond 0.05)

| config | sky ours-rt | sky ours-denoised | sun ours-rt | sun ours-denoised | flicker |
|---|---|---|---|---|---|
| roughnessThreshold 0.30 | +0.027 (0/3) | +0.028 (0/3) | +0.077 (0/5) | +0.035 (1/3) | |
| 0.40 | -0.001 | 0.000 | | | |
| 0.447 (default) | 0 | 0 | 0 | 0 | |
| 0.50 | +0.002 | 0.000 | | | |
| 0.55 | +0.022 (2/1) | +0.008 (1/1) | +0.008 (3/4) | +0.002 (2/3) | |
| 0.60 | +0.094 (0/5) | +0.022 (0/2) | -0.087 (5/6) | -0.061 (6/4) | Sponza drift +7.9 %, orbit +1.8 %; kits' band drift +48-54 % |
| 0.70 | +0.161 (0/5) | +0.024 (0/3) | | | |
| missRoughnessThreshold 0.20 (RT) | -0.027 (3/1) | | +0.032 (0/4) | | steadier on most; offscreen orbit +1.0 % (band +5.7 %) |
| 0.30 | -0.005 (2/2) | | +0.036 (0/4) | | |
| 0.40 | +0.003 | | | | |
| missConfidenceThreshold 0.50 / 0.75 / 0.97 / 1.00 (RT) | -0.002 / 0.000 / +0.004 / +0.002 | | -0.002 (0.75) | | |
| defaults repeated | 0.000 | 0.000 | -0.003 | 0.000 | |

Verdict: no cut-off lowers error on every kit, and the ones that move it raise a flicker metric; defaults stay
(D6062). The kits hold few px between roughness 0.3 and 0.7, so these cut-offs move little either way.

`h.missEnvRoughness` 0.447 with RT (D6063): glossy MAD -5.18 sky (11 of 12 views), -3.62 sun (13 of 14); offscreen's
mirror view +0.5 both times; flicker -8..-36 % on mirrorWall / floors / moving, +15-17 % offscreen, +7 % Sponza. Off.
