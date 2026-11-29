// examples/probes: @pmndrs/reflections' reflection probes on three r187 (API-compatible with three.js #35046,
// built alongside Ben Houston's PR; the scene is the PR example's two rooms).
//
// A port of three's webgpu_reflection_probes.html from that PR (same two rooms, lights, probes,
// test grid and camera), running @pmndrs/reflections/three instead of the PR's
// CubeArrayTexture build. Two rooms joined by a doorway; one probe per room plus a smaller doorway
// probe that takes priority where they overlap. Box projection onto each room's walls.
//
// Extra over the original: the probe storage ('auto' / 'cube-array': a real cube array through the
// #35053 shim, installed at start-up unless ?shim=0; 'warp' / 'none': the 2D array with that seam
// handling), and a diagnostic 'hw' mode that copies every probe into its own cube texture and samples
// those with the hardware (seamless) cube sampler, from the same bake.
// `?rotated=1` (T23, W108) turns the whole world (rooms, lights, probes) 0.5 rad about y (`&angle=` for
// another) with `oriented` probes, whose boxes turn with it; `?rotated=aabb` the same with world-axis-
// aligned boxes (before T23). The camera turns too, so the view matches the unturned page.
// `window.__p` drives the page headlessly (poses, roughness, bake and frame timing, screenshots).

import * as THREE from 'three/webgpu';
import { cubeTexture, normalWorld, positionWorld } from 'three/tsl';
import { LightProbeGrid } from 'three/addons/lighting/LightProbeGrid.js';
import { lightProbeGridIrradiance } from 'three/addons/tsl/lighting/LightProbeGridNode.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  ReflectionProbe, ReflectionProbes, ReflectionProbesHelper, cubeArraySupportStatus, installCubeArraySupport, reflectionProbes,
  reflectionsRequiredLimits, uninstallCubeArraySupport, type SeamFix,
} from '@pmndrs/reflections/three';
import { makeChecks, type Page } from './checks';
import { LegacyProbesNode } from './legacy';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any; // TSL's node typings are too strict for hand-written shader maths
const q = new URLSearchParams(location.search);
const W = Number(q.get('w') ?? 960), H = Number(q.get('h') ?? 540);

// auto: the package's default storage (a cube array when the renderer binds one, else the 2D array
// with 'warp'); cube-array: forced; warp / none: the 2D array with that seam fix (all the core WGSL
// lookup); legacy-*: the pre-phase-2 TSL lookup (./legacy.ts); hw: the legacy lookup on hardware cube textures
type Lookup = 'auto' | 'cube-array' | SeamFix | 'hw' | 'legacy-warp' | 'legacy-none';
const params = {
  lookup: (q.get('lookup') ?? 'auto') as Lookup, resolution: Number(q.get('res') ?? 256), // the package default (D23)
  showProbes: false, showGrid: q.has('grid'), gridResolution: 6, gridSize: 0.12,
  // bounces: 1 here, not the package's 2 (D4300): the #35046 parity page (`--compare`), captured live every frame
  boxProjection: true, refit: q.has('refit'), bounces: Number(q.get('bounces') ?? 1), dynamicObject: (q.get('obj') ?? 'Sphere') as 'None' | 'Sphere', pause: q.has('pause'), liveCapture: !q.has('static'), animateScene: !q.has('static'),
};

/**
 * Diagnostic: the same probes sampled through the hardware cube sampler. Each baked slot is copied
 * into its own cube texture (all mips), so face edges are filtered seamlessly, as #35046's cube
 * array does. Needs a 'none' bake (the warp moves texel centres, which a plain cube can't undo).
 */
class HardwareCubeNode extends LegacyProbesNode {
  private readonly cubes: N[];
  constructor(probes: ReflectionProbes, cubes: THREE.CubeTexture[]) {
    super(probes);
    this.cubes = cubes.map((c) => cubeTexture(c));
  }
  protected sampleProbe(slot: number, dir: N, lod: N): N {
    return this.cubes[slot].sample(dir).level(lod).rgb;
  }
}

async function main() {
  const status = document.querySelector<HTMLElement>('#status')!;
  const canvas = document.querySelector<HTMLCanvasElement>('#view')!;

  const camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 100);
  camera.position.set(0, 2.5, 16);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x111111);

  // ---- Ben's two rooms, verbatim ----------------------------------------------------------
  const wallMaterial = new THREE.MeshStandardMaterial({ color: 0xcccccc, side: THREE.BackSide });
  const whiteMat = new THREE.MeshStandardMaterial({ color: 0xeeeeee });
  const add = (mesh: THREE.Mesh, cast = true, receive = true) => { mesh.castShadow = cast; mesh.receiveShadow = receive; scene.add(mesh); return mesh; };

  // room shell: x = -8 to 8, z = -4 to 4, y = 0 to 5
  add(new THREE.Mesh(new THREE.BoxGeometry(16, 5, 8), wallMaterial), false).position.set(0, 2.5, 0);
  const redWall = add(new THREE.Mesh(new THREE.PlaneGeometry(8, 5), new THREE.MeshStandardMaterial({ color: 0xdd2200 })), false, false);
  redWall.rotation.y = Math.PI / 2; redWall.position.set(-7.99, 2.5, 0);
  const blueWall = add(new THREE.Mesh(new THREE.PlaneGeometry(8, 5), new THREE.MeshStandardMaterial({ color: 0x0044ff })), false, false);
  blueWall.rotation.y = -Math.PI / 2; blueWall.position.set(7.99, 2.5, 0);

  // dividing wall at x = 0 with a doorway
  const dividerMat = new THREE.MeshStandardMaterial({ color: 0xcccccc });
  const gap = 1.25;
  add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 5, 4 - gap), dividerMat)).position.set(0, 2.5, -(gap + (4 - gap) / 2));
  add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 5, 4 - gap), dividerMat)).position.set(0, 2.5, gap + (4 - gap) / 2);
  add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 1.2, gap * 2), dividerMat)).position.set(0, 4.4, 0);

  // left room: columns, table with a golden sphere, stepped blocks by the red wall
  const columnGeom = new THREE.CylinderGeometry(0.3, 0.3, 4, 16);
  for (const x of [-6, -2, 2, 6]) for (const z of [-2.5, 2.5]) add(new THREE.Mesh(columnGeom, whiteMat)).position.set(x, 2, z);
  const tableTop = add(new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.12, 1.4), new THREE.MeshStandardMaterial({ color: 0x886644 })));
  tableTop.position.set(-4, 1.0, 0);
  const legGeom = new THREE.BoxGeometry(0.1, 1, 0.1);
  for (const x of [-5.05, -2.95]) for (const z of [-0.55, 0.55]) add(new THREE.Mesh(legGeom, tableTop.material), true, false).position.set(x, 0.5, z);
  add(new THREE.Mesh(new THREE.SphereGeometry(0.35, 32, 32), new THREE.MeshStandardMaterial({ color: 0xffd700, metalness: 0.3, roughness: 0.4 }))).position.set(-4, 1.41, 0);
  add(new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.5, 1), whiteMat)).position.set(-7, 0.25, 0);
  add(new THREE.Mesh(new THREE.BoxGeometry(1.0, 1.0, 1), whiteMat)).position.set(-7, 0.5, 0);
  add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.5, 1), whiteMat)).position.set(-7, 0.75, 0);

  // right room: pedestal with a torus knot, tall cone
  add(new THREE.Mesh(new THREE.BoxGeometry(0.8, 1.2, 0.8), whiteMat)).position.set(4, 0.6, 0);
  const knot = add(new THREE.Mesh(new THREE.TorusKnotGeometry(0.3, 0.1, 64, 16), new THREE.MeshStandardMaterial({ color: 0xff44aa, metalness: 0.2, roughness: 0.5 })));
  knot.position.set(4, 1.65, 0);
  add(new THREE.Mesh(new THREE.ConeGeometry(0.4, 2.5, 5), whiteMat)).position.set(6.5, 1.25, -1.5);

  // warm point light in the left room, cool in the right
  const roomLights: THREE.PointLight[] = [];
  for (const [color, x] of [[0xffaa44, -4], [0x88bbff, 4]]) {
    const light = new THREE.PointLight(color, 30);
    roomLights.push(light);
    light.position.set(x, 4.5, 0);
    light.castShadow = true;
    light.shadow.mapSize.setScalar(256);
    light.shadow.radius = 12;
    light.shadow.bias = -0.002;
    scene.add(light);
  }

  const adapter = await navigator.gpu?.requestAdapter();
  const renderer = new THREE.WebGPURenderer({ canvas, trackTimestamp: q.has('ts'), requiredLimits: adapter ? reflectionsRequiredLimits(adapter) : {} } as ConstructorParameters<typeof THREE.WebGPURenderer>[0]);
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, false);
  renderer.shadowMap.enabled = true;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  await renderer.init();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const device: GPUDevice = (renderer.backend as any).device;
  // cube arrays on stock r187: the #35053 shim, self-tested here; it reports false (and patches nothing) if it fails
  if (q.get('shim') !== '0') await installCubeArraySupport(renderer);

  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, 2.5, 0);
  controls.update();

  // one probe per room plus a smaller doorway probe, which takes priority where they overlap
  const probes = new ReflectionProbes();
  /** Storage and seam fix of each lookup (the legacy and hw lookups read the 2D array). */
  function configure() {
    const l = params.lookup;
    probes.layout = l === 'auto' ? 'auto' : l === 'cube-array' ? 'cube-array' : 'cube2d';
    probes.seamFix = l === 'none' || l === 'legacy-none' || l === 'hw' ? 'none' : 'warp';
  }
  configure();
  for (const s of [
    { position: [-4, 2.5, 0], influenceSize: [8.4, 5.4, 8.4], projectionSize: [8, 5, 8] },
    { position: [4, 2.5, 0], influenceSize: [8.4, 5.4, 8.4], projectionSize: [8, 5, 8] },
    { position: [0, 1.9, 0], influenceSize: [2.4, 3.8, 2.5], projectionSize: [16, 3.8, 8] },
  ]) {
    const probe = new ReflectionProbe(...(s.influenceSize as [number, number, number]));
    probe.position.set(...(s.position as [number, number, number]));
    probe.projectionSize = new THREE.Vector3(...s.projectionSize);
    probes.add(probe);
  }
  scene.add(probes);

  // each test surface evaluates the probe blend at its own world position
  const gridMaterial = new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0.08 });
  const dynamicMaterial = new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0 });
  // (the PR's default test object is the Stanford bunny; the sphere is its other option)
  const dynamicObject = new THREE.Mesh(new THREE.SphereGeometry(4.5 * params.gridSize, 32, 24), dynamicMaterial);
  dynamicObject.castShadow = dynamicObject.receiveShadow = true;
  dynamicObject.visible = params.dynamicObject !== 'None';
  const probesHelper = new ReflectionProbesHelper(probes);
  probesHelper.material.roughness = 0.08;
  probesHelper.visible = params.showProbes;
  const grid = new THREE.Group();
  scene.add(probesHelper, grid, dynamicObject);

  function updateDynamicObject(time: number) {
    // a figure eight around both room centres, crossing x = 0 at the doorway
    const phase = time * 0.35;
    dynamicObject.position.set(5.6 * Math.sin(phase), 2.5, 1.4 * Math.sin(2 * phase));
    dynamicObject.rotation.y = Math.atan2(5.6 * Math.cos(phase), 2.8 * Math.cos(2 * phase));
  }
  updateDynamicObject(0);

  function updateGrid() {
    for (const mesh of [...grid.children] as THREE.InstancedMesh[]) { grid.remove(mesh); mesh.geometry.dispose(); mesh.dispose(); }
    const n = params.gridResolution;
    const m = new THREE.Matrix4();
    for (const cx of [-3.9, 3.9]) {
      const mesh = new THREE.InstancedMesh(new THREE.SphereGeometry(params.gridSize, 16, 12), gridMaterial, n ** 3);
      let i = 0;
      for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
        m.makeTranslation(cx - 3.9 + x * 7.8 / (n - 1), 0.1 + y * 4.7 / (n - 1), -3.8 + z * 7.6 / (n - 1));
        mesh.setMatrixAt(i++, m);
      }
      mesh.instanceMatrix.needsUpdate = true;
      grid.add(mesh);
    }
    grid.visible = params.showGrid;
  }
  updateGrid();

  // ---- bake + node -------------------------------------------------------------------------
  let hwCubes: THREE.CubeRenderTarget[] = [];

  /** Copy every baked slot (6 layers, all mips) into its own cube texture, for the 'hw' lookup. */
  function copyToCubes() {
    const tex = probes.texture!;
    const size = (tex.image as { width: number }).width, mips = tex.mipmaps.length, slots = probes.bakedProbes.length + 1;
    if (hwCubes.length !== slots || hwCubes[0].width !== size) {
      for (const c of hwCubes) c.dispose();
      hwCubes = Array.from({ length: slots }, () => {
        const c = new THREE.CubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: false, depthBuffer: false, minFilter: THREE.LinearMipmapLinearFilter });
        // r187: a render target's cube texture lists every level in `mipmaps`, base included
        // (Textures.js only adds the base level for non-render-target cube textures)
        for (let lod = 0; lod < mips; lod++) c.texture.mipmaps.push({ width: size >> lod, height: size >> lod } as never);
        renderer.initRenderTarget(c);
        return c;
      });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const backend = renderer.backend as any;
    const src: GPUTexture = backend.get(tex).texture;
    const encoder = device.createCommandEncoder();
    hwCubes.forEach((c, slot) => {
      const dst: GPUTexture = backend.get(c.texture).texture;
      if (dst.mipLevelCount < mips) throw new Error(`hw cube has ${dst.mipLevelCount} mips, need ${mips}`);
      for (let lod = 0; lod < mips; lod++) {
        const s = size >> lod;
        encoder.copyTextureToTexture({ texture: src, mipLevel: lod, origin: [0, 0, slot * 6] }, { texture: dst, mipLevel: lod }, [s, s, 6]);
      }
    });
    device.queue.submit([encoder.finish()]);
  }

  function capture() {
    // keep helpers, the test grid and the moving mirror sphere out of the probes: a mirror captured
    // into the probes reflects them back, and in a live capture that loop makes the room flicker.
    // The spinning torus stays in (it is rough, so it can't feed back).
    probes.bake(renderer, scene, { resolution: params.resolution, near: 0.05, far: 30, exclude: [probesHelper, grid, dynamicObject], bounces: params.bounces });
    if (params.lookup === 'hw') copyToCubes();
  }

  // Re-fit (SPEC "Probe re-fit"): the frame's irradiance from three r187's LightProbeGrid (L2 SH, 9 x 4 x 5
  // probes over both rooms). The grid is baked but not added to the scene, so it lights nothing itself;
  // it only re-fits the probe lookup (which on the material path is also the diffuse irradiance).
  let lightGrid: LightProbeGrid | null = null;
  function frameIrradiance(): N {
    if (lightGrid === null) {
      lightGrid = new LightProbeGrid(16, 5, 8, 9, 4, 5);
      lightGrid.position.set(0, 2.5, 0);
      lightGrid.updateMatrixWorld(true);
      probesHelper.visible = false;
      lightGrid.bake(renderer, scene, { cubemapSize: 16, near: 0.05, far: 30 });
      probesHelper.visible = params.showProbes;
    }
    return lightProbeGridIrradiance(lightGrid, positionWorld, normalWorld);
  }

  let node: N = null;
  function install(rebake = true) {
    configure();
    if (rebake) capture();
    node = params.lookup === 'hw' ? new HardwareCubeNode(probes, hwCubes.map((c) => c.texture))
      : params.lookup.startsWith('legacy') ? new LegacyProbesNode(probes)
        : reflectionProbes(probes, params.refit ? { frameIrradiance: frameIrradiance() } : {});
    scene.environmentNode = node;
    showStatus();
  }
  function showStatus() {
    const s = cubeArraySupportStatus(renderer);
    const atlas = probes.bakedLayout === 'cube-array' ? 'cube array (texture_cube_array, core layout cube-hw)' : `2D array (cube2d-${probes.bakedSeamFix})`;
    status.textContent = `three r${THREE.REVISION}, ${probes.bakedProbes.length} probes at ${params.resolution} px, lookup: ${params.lookup}\n`
      + `active layout: ${atlas}\ncube arrays: ${s.mode} (${s.reason})`;
  }
  install();

  // ---- UI ----------------------------------------------------------------------------------
  const panel = document.querySelector<HTMLElement>('#controls')!;
  const row = (label: string, el: HTMLElement) => { const l = document.createElement('label'); l.textContent = `${label} `; l.append(el); panel.append(l); return el; };
  const select = (label: string, opts: string[], value: string, on: (v: string) => void) => {
    const s = document.createElement('select');
    for (const o of opts) s.append(new Option(o, o, false, o === value));
    s.onchange = () => on(s.value);
    return row(label, s);
  };
  const check = (label: string, value: boolean, on: (v: boolean) => void) => {
    const c = document.createElement('input'); c.type = 'checkbox'; c.checked = value; c.onchange = () => on(c.checked);
    return row(label, c);
  };
  const slider = (label: string, value: number, on: (v: number) => void) => {
    const r = document.createElement('input'); r.type = 'range'; r.min = '0'; r.max = '1'; r.step = '0.01'; r.value = String(value); r.oninput = () => on(Number(r.value));
    return row(label, r);
  };
  select('Lookup', ['auto', 'cube-array', 'warp', 'none', 'hw', 'legacy-warp', 'legacy-none'], params.lookup, (v) => { params.lookup = v as Lookup; install(); });
  select('Capture resolution', ['64', '128', '256', '512'], String(params.resolution), (v) => { params.resolution = Number(v); install(); });
  check('Animate scene (torus, light colour)', params.animateScene, (v) => { params.animateScene = v; if (!v) { resetScene(); if (!params.liveCapture) capture(); } });
  check('Live capture (re-bake every frame)', params.liveCapture, (v) => { params.liveCapture = v; if (!v) capture(); });
  check('Box projection', params.boxProjection, (v) => { probes.boxProjection = v; });
  check('Re-fit (LightProbeGrid)', params.refit, (v) => { params.refit = v; install(); });
  select('Bounces (capture passes)', ['1', '2', '3', '4'], String(params.bounces), (v) => { params.bounces = Number(v); capture(); });
  select('Object', ['None', 'Sphere'], params.dynamicObject, (v) => { params.dynamicObject = v as 'None' | 'Sphere'; dynamicObject.visible = v !== 'None'; });
  check('Pause', params.pause, (v) => { params.pause = v; });
  slider('Object roughness', dynamicMaterial.roughness, (v) => { dynamicMaterial.roughness = v; });
  check('Grid', params.showGrid, (v) => { params.showGrid = grid.visible = v; });
  slider('Grid roughness', gridMaterial.roughness, (v) => { gridMaterial.roughness = v; });
  check('Probes', params.showProbes, (v) => { params.showProbes = probesHelper.visible = v; });

  // Scene animation, so the live probes visibly change: the torus knot spins (its reflection moves in
  // the right room's floor and walls) and the left room's light cycles through hues (its walls, and
  // so every reflection of them, change colour). Off with ?static or the checkbox.
  const warm = roomLights[0], warmColor = warm.color.clone();
  let sceneTime = 0;
  function animateScene(dt: number) {
    sceneTime += dt;
    knot.rotation.set(sceneTime * 0.6, sceneTime * 0.9, 0);
    warm.color.setHSL((sceneTime * 0.08) % 1, 0.85, 0.6);
  }
  function resetScene() { sceneTime = 0; knot.rotation.set(0, 0, 0); warm.color.copy(warmColor); }

  // ---- loop --------------------------------------------------------------------------------
  const timer = new THREE.Timer();
  let animationTime = 0;
  function animate() {
    timer.update();
    const dt = timer.getDelta();
    if (!params.pause && params.dynamicObject !== 'None') { animationTime += dt; updateDynamicObject(animationTime); }
    if (!params.pause && params.animateScene) animateScene(dt);
    if (params.liveCapture) capture();
    renderer.render(scene, camera);
  }
  renderer.setAnimationLoop(animate);

  // ---- headless hooks (same shape as the harness for the PR build) --------------------------
  const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  const idle = () => device.queue.onSubmittedWorkDone();
  // T23 (W108): the world under a pivot turned about y, probes oriented (their boxes turn) or not
  const pivot = new THREE.Group();
  let worldAngle = 0;
  function setRotation(angle: number, oriented = true) {
    const turn = (v: THREE.Vector3, a: number) => v.applyAxisAngle(new THREE.Vector3(0, 1, 0), a);
    const target = controls.target.clone();
    // the camera follows the world, so the view stays the unturned page's
    camera.position.copy(turn(turn(camera.position.clone(), -worldAngle), angle));
    controls.target.copy(turn(turn(target, -worldAngle), angle));
    camera.lookAt(controls.target);
    controls.update();
    worldAngle = angle;
    if (angle !== 0 && pivot.parent === null) { for (const o of [...scene.children]) pivot.add(o); scene.add(pivot); }
    if (angle === 0 && pivot.parent !== null) { scene.remove(pivot); for (const o of [...pivot.children]) scene.add(o); }
    pivot.rotation.y = angle;
    scene.updateMatrixWorld(true);
    for (const probe of probes.children as ReflectionProbe[]) probe.oriented = oriented;
    probesHelper.update();
  }
  if (q.has('rotated')) { setRotation(Number(q.get('angle') ?? 0.5), q.get('rotated') !== 'aabb'); capture(); }

  // T55: the parity checks compare what they test, not the full lit frame. A lookup check renders the probe term
  // alone (the room lights at intensity 0 for the shot; the bake keeps them), so point-light highlights (D1's
  // load-dependent flake on the instanced spheres) and shadow filtering stay out of it. A bake check compares
  // the atlases' texels (every texture, layer and mip) read back byte for byte.
  const atlasSnaps = new Map<string, { format: string; bytes: Uint8Array[]; texel: number }>();
  const TEXEL_BYTES: Record<string, number> = { rgba16float: 8, rgba32float: 16, rg11b10ufloat: 4, rgb9e5ufloat: 4, rgba8unorm: 4 };
  async function readAtlases() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const backend = renderer.backend as any;
    const textures = probes.textures.length ? probes.textures : [probes.texture!];
    const out: Uint8Array[] = [];
    let format = '', texel = 0;
    for (const t of textures) {
      const g: GPUTexture = backend.get(t).texture;
      format = g.format; texel = TEXEL_BYTES[g.format] ?? 0;
      if (!texel) throw new Error(`atlas read-back: format ${g.format} not handled`);
      for (let lod = 0; lod < g.mipLevelCount; lod++) {
        const w = Math.max(1, g.width >> lod), h = Math.max(1, g.height >> lod), layers = g.depthOrArrayLayers;
        const row = Math.ceil((w * texel) / 256) * 256;
        const buf = device.createBuffer({ size: row * h * layers, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = device.createCommandEncoder();
        enc.copyTextureToBuffer({ texture: g, mipLevel: lod }, { buffer: buf, bytesPerRow: row, rowsPerImage: h }, [w, h, layers]);
        device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const src = new Uint8Array(buf.getMappedRange()), dst = new Uint8Array(w * texel * h * layers);
        for (let r = 0; r < h * layers; r++) dst.set(src.subarray(r * row, r * row + w * texel), r * w * texel);
        buf.unmap(); buf.destroy();
        out.push(dst);
      }
    }
    return { format, bytes: out, texel };
  }

  const page = {
      THREE, scene, camera, renderer, controls, probes, probesHelper, gridMaterial, dynamicMaterial, dynamicObject, grid, params, capture, setRotation,
      /**
       * T55: render the probe term alone (lights at intensity 0 for the shot; captures still see them). three
       * refreshes a light's colour uniform once per node frame (AnalyticLightNode, FRAME update), and with the
       * loop stopped the frame only moves when told: advance it on the way in and out, or the shot keeps
       * whichever intensity the frame's first render saw.
       */
      async probeShot() {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const nextFrame = () => (renderer as any)._nodes.nodeFrame.update();
        const was = roomLights.map((l) => l.intensity);
        for (const l of roomLights) l.intensity = 0;
        nextFrame();
        try { return await this.shot(); } finally { roomLights.forEach((l, i) => { l.intensity = was[i]; }); nextFrame(); }
      },
      /** T55: keep the baked atlases' texels under `name` (read back from the GPU); returns their size. */
      async snapAtlas(name: string) {
        const s = await readAtlases();
        atlasSnaps.set(name, s);
        return { format: s.format, levels: s.bytes.length, bytes: s.bytes.reduce((n, b) => n + b.length, 0), layout: probes.bakedLayout };
      },
      /** T55: texels that differ (any byte; `rgb`: colour bytes only) between two kept atlas snapshots; -1 when their shapes differ. */
      atlasDiff(a: string, b: string, rgb = false) {
        const A = atlasSnaps.get(a), B = atlasSnaps.get(b);
        if (!A || !B) throw new Error(`atlasDiff: no snapshot ${!A ? a : b}`);
        if (A.format !== B.format || A.bytes.length !== B.bytes.length || A.bytes.some((x, i) => x.length !== B.bytes[i].length)) return { texels: -1, differ: -1 };
        // rgb: the first three quarters of an rgba texel (the packed formats have no alpha to skip)
        const n = rgb && A.format.startsWith('rgba') ? (A.texel * 3) / 4 : A.texel;
        let texels = 0, differ = 0;
        A.bytes.forEach((x, i) => {
          const y = B.bytes[i];
          for (let k = 0; k < x.length; k += A.texel) {
            texels++;
            for (let c = 0; c < n; c++) if (x[k + c] !== y[k + c]) { differ++; break; }
          }
        });
        return { texels, differ };
      },
      get node() { return node; },
      // setAnimationLoop(null) leaves three's internal rAF running, which keeps advancing the node
      // frame at times that depend on load; stop it too, so a stopped page only advances when told
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      stop() { renderer.setAnimationLoop(null); (renderer as any)._animation.stop(); params.animateScene = params.liveCapture = false; resetScene(); capture(); },
      start() { renderer.setAnimationLoop(animate); },
      /** `rebake` false (T55): swap the lookup over the atlas already baked (same layout and seam fix only). */
      setLookup(v: Lookup, rebake = true) {
        const was = [probes.bakedLayout, probes.bakedSeamFix];
        params.lookup = v; install(rebake);
        if (!rebake) { configure(); if (probes.layout !== 'auto' && (probes.layout !== was[0] || probes.seamFix !== was[1])) throw new Error(`setLookup(${v}, false): needs a ${probes.layout} / ${probes.seamFix} bake, have ${was.join(' / ')}`); }
      },
      /** The cube-array shim: install (resolves to its result) or uninstall; then re-installs the lookup. */
      async setShim(on: boolean) { const ok = on ? await installCubeArraySupport(renderer) : (uninstallCubeArraySupport(renderer), false); install(); return ok; },
      installShim: () => installCubeArraySupport(renderer),
      get cubeArray() { return { ...cubeArraySupportStatus(renderer), bakedLayout: probes.bakedLayout, bakedSeamFix: probes.bakedSeamFix }; },
      setRefit(on: boolean, clamp?: number) { params.refit = on; if (clamp !== undefined) probes.refitClamp = clamp; install(); },
      setResolution(v: number) { params.resolution = v; install(); },
      /** W31 (D25): capture passes per bake (1: captures see only the environment). */
      setBounces(n: number) { params.bounces = n; capture(); },
      /** W26 (D53): the set's Lagarde seam options (the environment node rebuilds itself). */
      setSeamOptions(distanceRoughness: boolean, roughnessLerp = distanceRoughness) { probes.distanceRoughness = distanceRoughness; probes.roughnessLerp = roughnessLerp; },
      /** W31 (D101): the set's lod mapping ('alpha' default; 'r187' for parity with the pre-phase-2 node and other builds). */
      setLodMapping(v: 'alpha' | 'r187') { probes.lodMapping = v; },
      setPose(p: { pos: number[]; target: number[]; fov?: number }) {
        camera.position.fromArray(p.pos); controls.target.fromArray(p.target);
        camera.fov = p.fov ?? 50; camera.updateProjectionMatrix(); controls.update();
      },
      setObject(v: 'None' | 'Sphere', pos?: number[], roughness?: number) {
        params.dynamicObject = v; dynamicObject.visible = v !== 'None'; params.pause = true;
        if (pos) dynamicObject.position.fromArray(pos);
        if (roughness !== undefined) dynamicMaterial.roughness = roughness;
      },
      setGrid(on: boolean, roughness?: number) { params.showGrid = grid.visible = on; if (roughness !== undefined) gridMaterial.roughness = roughness; },
      /** Render once (loop stopped) and return the canvas as a PNG data URL. */
      async shot() { renderer.render(scene, camera); const url = canvas.toDataURL('image/png'); await idle(); return url; },
      /** Bake timing: `burst` bakes per submit-wait, median ms per bake over `reps` bursts. */
      async timeBake(resolution: number, burst = 5, reps = 7) {
        params.resolution = resolution;
        for (let i = 0; i < 3; i++) capture();
        await idle();
        const t: number[] = [];
        for (let r = 0; r < reps; r++) {
          const t0 = performance.now();
          for (let i = 0; i < burst; i++) capture();
          await idle();
          t.push((performance.now() - t0) / burst);
        }
        return { median: median(t), all: t };
      },
      /** Frame timing: wall ms per frame over bursts, plus GPU ms per frame with ?ts. */
      async timeFrames(burst = 30, reps = 7) {
        for (let i = 0; i < 10; i++) renderer.render(scene, camera);
        await idle();
        const wall: number[] = [];
        for (let r = 0; r < reps; r++) {
          const t0 = performance.now();
          for (let i = 0; i < burst; i++) renderer.render(scene, camera);
          await idle();
          wall.push((performance.now() - t0) / burst);
        }
        const gpu: number[] = [];
        if (q.has('ts')) {
          await renderer.resolveTimestampsAsync('render');
          for (let i = 0; i < 40; i++) { renderer.render(scene, camera); gpu.push((await renderer.resolveTimestampsAsync('render')) ?? NaN); }
        }
        return { wall: median(wall), gpu: gpu.length ? median(gpu) : null };
      },
      /** Swap the environment node (null: no IBL at all), for the lookup's marginal cost. */
      setEnvNode(on: boolean) { scene.environmentNode = on ? node : null; },
  };
  // feature checks for scripts/run-headless.mjs
  Object.assign(window, { __p: Object.assign(page, { checks: makeChecks(page as Page) }) });
}

main().catch((e) => {
  console.error(e);
  document.querySelector<HTMLElement>('#status')!.textContent = String(e?.stack ?? e);
});
