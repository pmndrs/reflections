// Quick start: reflections on an existing three.js WebGPURenderer scene.
//
// The scene (./scene.ts) is plain three. What this file adds is `Reflections`: it renders your
// scene through a G-buffer, traces screen-space reflections, fills what the screen cannot see from
// a baked probe (and, optionally, from rays against a BVH), denoises the result and composites it
// into the final image. You call `reflections.render(camera)` where you called `renderer.render()`.
//
// Needs: three >= 0.187 and a browser with WebGPU. `?rt=1` adds the ray-traced fallback (`@pmndrs/raytracer`),
// `?denoise=0` turns the denoiser off, `?preset=performance`. W123 (T72), one URL key per drop-in option:
// `?aa=upscaler|auto|off` the temporal anti-aliasing (`antialias`, @pmndrs/upscaler) and `&ratio=1.5` to render below the display size;
// `?move=1` animates the knot and the gold ball (with `?rt=1` the BVH follows them: `autoRefit`, `&refit=0` turns it off;
// `&t0=<s>` starts the animation at that time); `?rebake=1` re-captures the probe live when the scene changes (`rebake`;
// `&budget=<ms>` CPU per frame, `&settle=<frames>` wait for the scene to rest first); `&exclude=0` (checks) keeps the moving
// meshes in a once-baked probe; `?hit=final|lit|current` what a screen-space hit shows (`hitColor`: 'final' is last frame's image,
// reflections in reflections).
// Checks only (W89, D5451; W91, D5480): `?limits=default` builds a plain `new WebGPURenderer()` instead of `createReflectionsRenderer`,
// with WebGPU's default limits (8 storage buffers per stage, 32 colour attachment bytes per sample: the G-buffer renders three's lit
// image in a second pass, with one warning); `&rtPacking=split` attaches a provider that binds one storage buffer more than 8 with
// probe hit shading, so ray tracing turns itself off with one warning.
import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Reflections, createRaytracerTraceProviderFromObjects, createReflectionsRenderer, type ReflectionsAntialias, type ReflectionsHitColor } from '@pmndrs/reflections/three';
// The denoiser is a separate library (`denoiser/ffx`: AMD's reflection denoiser in WGSL). It is
// optional, but glossy reflections are noisy and shimmer without it. In your project:
//   import { FfxReflectionDenoiser } from 'denoiser/ffx';
import { FfxReflectionDenoiser } from 'denoiser/ffx';
import { createScene } from './scene';
import { mountShell } from '../../shell'; // the examples' nav and info panel (not part of the quick start)
import { canvasReader, createMetrics } from '../../shared/metrics/run'; // the flicker metrics (checks only)
import { gbufferGlossyMask, hybridReaders } from '../../shared/metrics/three';

mountShell('start/hello', { placement: 'inline' });
const q = new URLSearchParams(location.search);
const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
const status = document.querySelector<HTMLElement>('#status')!;

async function main() {
  // 1. A WebGPURenderer with the device limits the passes need (plain three would not ask for them).
  const defaultLimits = q.get('limits') === 'default';
  const renderer = defaultLimits
    ? new THREE.WebGPURenderer({ canvas, antialias: false })
    : await createReflectionsRenderer({ canvas, antialias: false });
  if (defaultLimits) await renderer.init();
  renderer.toneMapping = THREE.ACESFilmicToneMapping; // the usual renderer settings still apply
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));

  // 2. Your scene and camera, as always.
  const { scene, camera, objects: [gold, , knot] } = createScene(renderer);
  // (?move=1) your animation: the knot slides and turns, the gold ball bounces
  const move = q.get('move') === '1';
  let time = Number(q.get('t0') ?? 0);
  const pose = (t: number) => {
    knot.position.x = 1.9 - 1.6 * (0.5 - 0.5 * Math.cos(0.6 * t));
    knot.rotation.y = 0.7 * t;
    gold.position.y = 0.7 + 0.5 * Math.abs(Math.sin(1.3 * t));
  };
  const rebake = q.get('rebake') === '1';
  if (move) pose(time);
  if (move && !rebake && q.get('exclude') !== '0') {
    // a probe baked once would hold their first pose: keep them out of it (the screen and the rays see them); with
    // ?rebake=1 the probe is captured again as they move, so they stay in
    knot.userData.reflectionProbeExclude = gold.userData.reflectionProbeExclude = true;
  }
  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, 0.6, 0.3);
  controls.enableDamping = true;

  const Ffx = q.get('denoise') !== '0' ? FfxReflectionDenoiser : null;
  const aaKey = q.get('aa');
  const antialias: ReflectionsAntialias | undefined = q.has('ratio') ? { ratio: Number(q.get('ratio')) }
    : aaKey === 'upscaler' || aaKey === 'auto' || aaKey === 'off' ? aaKey : undefined;
  const hitKey = q.get('hit');
  const hit: ReflectionsHitColor | undefined = hitKey === 'final' || hitKey === 'lit' || hitKey === 'current' ? hitKey : undefined;
  // 3. Reflections: one object. Everything but the renderer and the scene is optional.
  const reflections = await Reflections.create(renderer, scene, {
    preset: q.get('preset') === 'performance' ? 'performance' : 'default',
    rayTracing: q.get('rt') === '1', // rays for what neither the screen nor the probe has (needs @pmndrs/raytracer)
    denoiser: Ffx && ((device, { roughnessThreshold }) => new Ffx(device, { roughnessThreshold: roughnessThreshold ** 2 })),
    antialias, // temporal AA after the composite (needs @pmndrs/upscaler)
    // what a reflected ray's hit shows: 'final' = last frame's image, so mirrors show their reflections in mirrors
    hitColor: hit,
    autoRefit: q.get('refit') !== '0', // the BVH follows moving / animated meshes (default true)
    // re-capture the probe when the scene changes, a few ms a frame (default off: baked once)
    rebake: rebake && { budgetMs: Number(q.get('budget') ?? 4), settleFrames: Number(q.get('settle') ?? 0) },
  });

  // (checks only) a provider whose scene copy is bound split: 9 storage buffers with probe hit shading
  if (q.get('rt') === '1' && q.get('rtPacking') === 'split') {
    reflections.autoRefit = false; // the built-in provider is replaced below
    reflections.trace?.provider.destroy();
    const built = await createRaytracerTraceProviderFromObjects(reflections.ssr.device, scene, { packing: 'split' });
    reflections.ssr.setTraceProvider(built.provider);
  }

  // 4. The loop: reflections.render(camera) instead of renderer.render(scene, camera).
  let on = true;
  const clock = new THREE.Timer();
  let advance = move; // the loop advances the animation; the checks hold it (stop())
  const frame = () => {
    clock.update();
    if (advance) { time += Math.min(clock.getDelta(), 0.05); pose(time); }
    controls.update();
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false); // a no-op unless the size changed
    camera.aspect = canvas.clientWidth / canvas.clientHeight;
    camera.updateProjectionMatrix();
    if (on) reflections.render(camera);
    else renderer.render(scene, camera); // the baseline: three's own pass (with the probes as its environment)
  };
  renderer.setAnimationLoop(frame);

  // the one toggle
  const toggle = document.querySelector<HTMLInputElement>('#on')!;
  toggle.onchange = () => { on = toggle.checked; };
  status.textContent = `screen space${reflections.probes ? ' + probes' : ''}${reflections.trace ? ' + ray tracing' : ''}${reflections.hybrid.denoiser ? ' + denoiser' : ' (no denoiser: glossy reflections are noisy)'}`
    + `${reflections.antialias ? ` + anti-aliasing (upscaler${reflections.antialias.ratio > 1 ? `, ratio ${reflections.antialias.ratio}` : ''})` : ''}`
    + `${move && reflections.trace ? (reflections.autoRefit ? '; the BVH follows the moving meshes' : '; the BVH stays as built (refit=0)') : ''}`
    + `${rebake ? '; the probe is captured again when the scene changes' : ''}${reflections.hitColor !== 'current' ? `; hit colour ${reflections.hitColor}` : ''}; drag to orbit`;

  // (checks only) the flicker metrics (examples/shared/metrics, `pnpm check -- --only flicker` with FLICKER_SCENES=quick:...)
  const idle = () => reflections.ssr.device.queue.onSubmittedWorkDone();
  const stopLoop = () => renderer.setAnimationLoop(null);
  const display = () => renderer.getDrawingBufferSize(new THREE.Vector2());
  const metrics = createMetrics({
    get width() { return display().x; }, get height() { return display().y; },
    async step(n = 1) { stopLoop(); for (let i = 0; i < n; i++) frame(); await idle(); },
    async grab() { stopLoop(); frame(); const { x, y } = display(); const d = canvasReader(x, y)(canvas); await idle(); return d; },
    reset() { reflections.resetHistory(); reflections.ssr.gbuffer.resetHistory(); },
    async reflectionMask() { stopLoop(); frame(); await idle(); const { x, y } = display(); return gbufferGlossyMask(reflections.ssr, x, y); },
    getView: () => ({ pos: camera.position.toArray() as [number, number, number], target: controls.target.toArray() as [number, number, number] }),
    setView(pos, target) { camera.position.set(...pos); controls.target.set(...target); camera.lookAt(controls.target); camera.updateMatrixWorld(); },
    ...hybridReaders(renderer, reflections.ssr, reflections.hybrid),
    setDenoise(on) { const was = reflections.hybrid.denoise; reflections.hybrid.denoise = on && !!reflections.hybrid.denoiser; return was; },
    jitterPhases: () => reflections.antialias?.jitterPhases ?? null,
    describe: () => ({ page: 'quickstart', query: location.search, aa: reflections.antialias ? reflections.antialias.ratio : 'off', rt: !!reflections.trace, denoiser: !!reflections.hybrid.denoiser }),
  });

  // headless driver (scripts/run-headless.mjs, section `quickstart`)
  (window as unknown as { __p: unknown }).__p = {
    reflections,
    metrics,
    gpuErrors: [] as string[],
    stop() { renderer.setAnimationLoop(null); advance = false; },
    /** (?move=1) the animation at time t (the next frame refits the BVH to it). */
    setTime(t: number) { time = t; pose(t); },
    /** (checks) a BVH built from scratch at the meshes' current pose, in place of the refitted one (autoRefit off). */
    async rebuildTrace() {
      reflections.autoRefit = false;
      const meshes: THREE.Object3D[] = [];
      scene.updateMatrixWorld(true);
      scene.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh && o.userData.noTrace !== true) meshes.push(o); });
      const built = await createRaytracerTraceProviderFromObjects(reflections.ssr.device, meshes);
      reflections.ssr.setTraceProvider(built.provider);
    },
    setOn(v: boolean) { on = v; toggle.checked = v; },
    /** Render n frames (denoiser history), then the PNG data URL of the canvas. */
    async shot(n = 1) { for (let i = 0; i < n; i++) frame(); return canvas.toDataURL('image/png'); },
    /** (timing) n frames, each waited for on the GPU: the median ms of a frame (CPU + GPU, loop stopped). */
    async time(n = 60) {
      const ms: number[] = [];
      for (let i = 0; i < n; i++) { const t = performance.now(); frame(); await idle(); ms.push(performance.now() - t); }
      return ms.sort((a, b) => a - b)[n >> 1];
    },
    info: () => ({
      denoiser: !!reflections.hybrid.denoiser, probes: !!reflections.probes, rt: !!reflections.trace, baked: reflections.probes?.bakedProbes.length ?? 0,
      storageBuffersPerStage: reflections.ssr.device.limits.maxStorageBuffersPerShaderStage, traced: !!reflections.ssr.traced, traceError: reflections.ssr.traceError,
      colorBytesPerSample: reflections.ssr.device.limits.maxColorAttachmentBytesPerSample, litPass: reflections.ssr.gbuffer.litPass, exactSpecular: reflections.ssr.gbuffer.specular,
      refit: reflections.trace?.lastRefit ?? null, autoRefit: reflections.autoRefit, time, rebake: { ...reflections.rebakeStats }, hitColor: reflections.hitColor,
      aa: reflections.antialias ? { ratio: reflections.antialias.ratio, render: [reflections.antialias.renderWidth, reflections.antialias.renderHeight], display: [reflections.antialias.displayWidth, reflections.antialias.displayHeight], gbuffer: [reflections.ssr.gbuffer.width, reflections.ssr.gbuffer.height] } : null,
    }),
  };
}

main().catch((e) => { status.textContent = String(e?.stack ?? e); console.error(e); });
