// P1.5b (pmndrs/pathtracer#59): what shades the point a reflection ray hits. Measures the three hit shadings of the raytracer trace
// provider per material against @pmndrs/pathtracer on a camera looking straight at the scene (no reflection, the first hit only):
//   probes         the default (D901): the scene's reflection probes, lit by what three rendered into them
//   rtshade        core `raytracerHitShading`: emission + one light sample with a shadow ray (sun, lamps, environment); no bounce light
//   combined       `raytracerHitShading: 'combined'`: rtShade direct + a BOUNCE-ONLY probe set (baked with `excludeEmitters`: no emissive
//                  pixels, black background) lit by the main set, so a lamp or the sky is counted once
//   combined-naive the same combination over the scene's own probes (emitters and sky inside): the double count, kept as a control
// Every number is the mean linear luminance over the pixels of one material divided by the path tracer's at the same pixels, with
// maxDepth 1 (direct only), 2 (one bounce) and 8 (the full solution). Correctness only: no timing.
import * as THREE from 'three/webgpu';
import { ReflectionProbe, ReflectionProbes, installCubeArraySupport, reflectionProbes, reflectionsRequiredLimits, createRaytracerTraceProviderFromObjects } from '@pmndrs/reflections/three';
import { HIT_WGSL, raytracerHitShading } from '@pmndrs/reflections/core';
import { buildCaps, buildSceneCopy, createMaterial, sceneFormatOf, uploadSceneCopy } from '@pmndrs/raytracer';
import { assembleTraceScene, createMeshLayoutBuilder, uploadTraceScene } from '@pmndrs/bvh';
import { PtMegakernel, ptCameraBasis, ptMaterialFeatures } from '@pmndrs/pathtracer';
import { ThreeHitShading } from '../../../packages/three/src/trace/hitShading';
import { ptSceneFromThree } from '../../showcase/src/compare/ptScene';

/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;
const status = document.getElementById('status')!;
const say = (s: string) => { status.textContent += '\n' + s; console.log(s); };
const win = window as unknown as { __p: Record<string, unknown> };

const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

// ---- scenes ------------------------------------------------------------------------------------------------------------------

interface Built { scene: THREE.Scene; camera: THREE.PerspectiveCamera; probeSpecs: { position: [number, number, number]; size: [number, number, number]; projection: [number, number, number] }[]; label: Record<string, string>; sunLights: boolean }

const std = (color: number | THREE.Color, o: THREE.MeshStandardMaterialParameters = {}) => new THREE.MeshStandardMaterial({ color, roughness: 1, metalness: 0, ...o });
function plane(w: number, h: number, material: THREE.Material, pos: [number, number, number], rot: [number, number, number], name: string) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), material);
  m.position.set(...pos); m.rotation.set(...rot); m.name = name; m.updateMatrixWorld(true);
  return m;
}
function lamp(scene: THREE.Scene, x: number, y: number, z: number, size: number, L: number, name: string, label: Record<string, string>) {
  // an emissive quad facing down (the path tracer and the traced hit read the quad) + a point light at its centre of the SAME intensity
  // at nadir (L x area, in candela) for three's own lighting, which has no area lights; the point light is hidden from the traced scenes
  const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: L, roughness: 1 }));
  m.rotation.x = Math.PI / 2; m.position.set(x, y, z); m.name = name; m.updateMatrixWorld(true);
  label[name] = 'lamp';
  const light = new THREE.PointLight(0xffffff, L * size * size, 0, 2);
  light.position.set(x, y - 0.02, z); light.name = name + '-light'; light.userData.bakeOnly = true;
  scene.add(m, light);
}

/** A 64x32 equirect sky (rows from the bottom, `flipY` off): a blue-white gradient, brighter near the horizon, grey-brown below. */
function skyTexture(flat = false): THREE.DataTexture {
  const w = 64, h = 32, data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const t = (y + 0.5) / h; // 0 = down, 1 = up
    const up = Math.max(0, 2 * t - 1);
    const rgb = flat ? [0.7, 0.8, 0.95] : t < 0.5 ? [0.18, 0.16, 0.14] : [0.9 - 0.55 * up, 1.0 - 0.45 * up, 1.1 - 0.15 * up];
    data.set([rgb[0] * 1.2, rgb[1] * 1.2, rgb[2] * 1.2, 1], (y * w + x) * 4);
  }
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.FloatType);
  t.mapping = THREE.EquirectangularReflectionMapping; t.flipY = false; t.colorSpace = THREE.LinearSRGBColorSpace;
  t.magFilter = t.minFilter = THREE.LinearFilter; t.needsUpdate = true;
  return t;
}

function room(scene: THREE.Scene, label: Record<string, string>, size = 4) {
  const h = size / 2;
  const white = std(0xd9d9d9), red = std(0xb32020), green = std(0x20a030);
  scene.add(
    plane(size, size, white, [0, 0, 0], [-Math.PI / 2, 0, 0], 'floor'),
    plane(size, size, white, [0, size, 0], [Math.PI / 2, 0, 0], 'ceiling'),
    plane(size, size, white, [0, h, -h], [0, 0, 0], 'back'),
    plane(size, size, red, [-h, h, 0], [0, Math.PI / 2, 0], 'left'),
    plane(size, size, green, [h, h, 0], [0, -Math.PI / 2, 0], 'right'),
  );
  label.floor = 'white'; label.ceiling = 'white'; label.back = 'white'; label.left = 'red wall'; label.right = 'green wall';
}

function cornell(): Built {
  const scene = new THREE.Scene(), label: Record<string, string> = {};
  scene.background = new THREE.Color(0, 0, 0);
  room(scene, label);
  lamp(scene, 0, 3.97, 0, 1.0, 12, 'lamp', label);
  const box = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.2, 1.2), std(0xd9d9d9)); box.position.set(-0.6, 0.6, -0.5); box.rotation.y = 0.4; box.name = 'box'; label.box = 'box'; scene.add(box);
  scene.updateMatrixWorld(true);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.05, 50); camera.position.set(0, 2, 5.4); camera.lookAt(0, 2, 0); camera.updateMatrixWorld(true);
  return { scene, camera, label, sunLights: false, probeSpecs: [{ position: [0, 2, 0], size: [4.2, 4.2, 4.2], projection: [4, 4, 4] }] };
}

function lampFloor(): Built {
  const scene = new THREE.Scene(), label: Record<string, string> = {};
  scene.background = new THREE.Color(0, 0, 0);
  scene.add(plane(10, 10, std(0xd9d9d9), [0, 0, 0], [-Math.PI / 2, 0, 0], 'floor')); label.floor = 'floor';
  lamp(scene, -1.2, 2.2, 0, 0.5, 40, 'lamp-a', label);
  lamp(scene, 1.4, 1.6, 0.3, 0.3, 40, 'lamp-b', label);
  scene.updateMatrixWorld(true);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 50); camera.position.set(0, 4.2, 3.6); camera.lookAt(0, 0, 0); camera.updateMatrixWorld(true);
  return { scene, camera, label, sunLights: false, probeSpecs: [{ position: [0, 1.5, 0], size: [10, 6, 10], projection: [10, 6, 10] }] };
}

function sunFloor(flat = false): Built {
  const scene = new THREE.Scene(), label: Record<string, string> = {};
  const sky = skyTexture(flat);
  scene.environment = sky; scene.background = sky; scene.environmentIntensity = 1; scene.backgroundIntensity = 1;
  const sun = new THREE.DirectionalLight(0xfff2e0, 3.0);
  sun.position.set(3, 5, 2); sun.target.position.set(0, 0, 0); scene.add(sun, sun.target);
  scene.add(plane(10, 10, std(0xc8c8c8), [0, 0, 0], [-Math.PI / 2, 0, 0], 'floor')); label.floor = 'floor';
  const gold = new THREE.Mesh(new THREE.SphereGeometry(0.6, 48, 24), new THREE.MeshStandardMaterial({ color: 0xffc860, metalness: 1, roughness: 0.25 }));
  gold.position.set(-0.9, 0.6, 0); gold.name = 'gold'; label.gold = 'gold';
  const plastic = new THREE.Mesh(new THREE.SphereGeometry(0.6, 48, 24), new THREE.MeshStandardMaterial({ color: 0xc01818, metalness: 0, roughness: 0.4 }));
  plastic.position.set(0.9, 0.6, 0.2); plastic.name = 'plastic'; label.plastic = 'red plastic';
  const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.6, 0.5), std(0xd9d9d9)); pillar.position.set(0, 0.8, -1.4); pillar.name = 'pillar'; label.pillar = 'pillar';
  scene.add(gold, plastic, pillar);
  scene.updateMatrixWorld(true);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 80); camera.position.set(0, 2.6, 5.2); camera.lookAt(0, 0.5, 0); camera.updateMatrixWorld(true);
  return { scene, camera, label, sunLights: true, probeSpecs: [{ position: [0, 1.5, 0], size: [10, 6, 10], projection: [10, 6, 10] }] };
}

const SCENES: Record<string, () => Built> = { cornell, 'lamp-floor': lampFloor, 'sun-floor': () => sunFloor(), 'sun-floor-flat': () => sunFloor(true) };

// ---- the harness kernel (one camera ray per pixel, the first hit shaded by `shadeTracedHit`) --------------------------------------

const HARNESS = /* wgsl */ `
struct AbCam { origin: vec4f, right: vec4f, up: vec4f, forward: vec4f, dims: vec4u }
@group(0) @binding(0) var<uniform> abCam: AbCam;
@group(0) @binding(1) var<storage, read_write> abAccum: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> abHits: array<vec4u>;
var<private> hsoPixel: vec2u = vec2u(0u);
fn traceLightVisible(P: vec3f, N: vec3f, L: vec3f, tMax: f32) -> bool {
  return !traceAny(P + N * (3e-3 * length(P - abCam.origin.xyz)), L, tMax);
}
fn traceLightShadowVisible(P: vec3f, N: vec3f, L: vec3f, tMax: f32) -> bool { return traceLightVisible(P, N, L, tMax); }
fn rtHitSpecularOn() -> bool { return true; }
fn abHash(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
fn abRand(seed: u32, k: u32) -> f32 { return f32(abHash(seed ^ abHash(k + 0x9e3779b9u)) >> 8u) * 5.9604644775390625e-8; }

@compute @workgroup_size(8, 8)
fn abMain(@builtin(global_invocation_id) id: vec3u) {
  let dims = abCam.dims;
  if (id.x >= dims.x || id.y >= dims.y) { return; }
  let index = id.y * dims.x + id.x;
  let centre = dims.w == 1u;
  let seed = abHash(index * 2654435761u + dims.z * 0x68bc21ebu);
  let j = select(vec2f(abRand(seed, 0u), abRand(seed, 1u)), vec2f(0.5), centre);
  let ndc = vec2f(((f32(id.x) + j.x) / f32(dims.x)) * 2.0 - 1.0, 1.0 - ((f32(id.y) + j.y) / f32(dims.y)) * 2.0);
  let dir = normalize(abCam.forward.xyz + abCam.right.xyz * ndc.x + abCam.up.xyz * ndc.y);
  let origin = abCam.origin.xyz;
  let hit = traceFirstHit(origin, dir, 1e30);
  if (centre) {
    abHits[index] = vec4u(bitcast<u32>(hit.t), hit.triangle, hit.instance, hit.material);
    return;
  }
  if (hit.t < 0.0) { return; }
  let hitP = origin + dir * hit.t;
  var hitN = select(-dir, hit.normal, dot(hit.normal, hit.normal) > 0.0);
  hitN = select(hitN, -hitN, dot(hitN, dir) > 0.0);
  let sn = traceHitShadingNormal(hit);
  if (dot(sn, sn) > 1e-20) {
    let n = normalize(sn);
    hitN = select(n, -n, dot(n, hitN) < 0.0);
  }
  hsoPixel = id.xy;
  let L = shadeTracedHit(hit, hitP, hitN, dir);
  abAccum[index] = abAccum[index] + vec4f(L, 1.0);
}
`;

interface Shading { name: string; wgsl: string; layout: GPUBindGroupLayout | null; bindGroup: () => GPUBindGroup | null; setFrame: (f: number) => void; destroy: () => void }

async function readBack(device: GPUDevice, buffer: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
  const staging = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder(); enc.copyBufferToBuffer(buffer, 0, staging, 0, bytes); device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const copy = staging.getMappedRange().slice(0); staging.unmap(); staging.destroy();
  return copy;
}

class Harness {
  private constructor(private readonly device: GPUDevice, private readonly pipeline: GPUComputePipeline, private readonly layout0: GPUBindGroupLayout, private readonly providerGroup: GPUBindGroup, private readonly shading: Shading) {}
  static async create(device: GPUDevice, provider: N, shading: Shading): Promise<Harness> {
    const code = `${HIT_WGSL}\n${provider.code({ group: 2, firstBinding: 0 })}\n${shading.wgsl}\n${HARNESS}`;
    const module = device.createShaderModule({ code, label: `hit-shading ${shading.name}` });
    const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error');
    if (errors.length) throw new Error(`hit-shading ${shading.name}: ${errors.map((e) => `${e.lineNum}:${e.linePos} ${e.message} | ${code.split('\n')[e.lineNum - 1]}`).join('\n')}`);
    const C = GPUShaderStage.COMPUTE;
    const layout0 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, buffer: { type: 'uniform' } }, { binding: 1, visibility: C, buffer: { type: 'storage' } }, { binding: 2, visibility: C, buffer: { type: 'storage' } }] });
    const layout2 = device.createBindGroupLayout({ entries: provider.entries.map((e: N, binding: number) => ({ ...e, binding })) });
    const empty = device.createBindGroupLayout({ entries: [] });
    const pipeline = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [layout0, empty, layout2, shading.layout ?? empty] }), compute: { module, entryPoint: 'abMain' } });
    const providerGroup = device.createBindGroup({ layout: layout2, entries: provider.resources().map((resource: N, binding: number) => ({ binding, resource })) });
    return new Harness(device, pipeline, layout0, providerGroup, shading);
  }
  private camera(cam: PtCam, w: number, h: number, frame: number, centre: boolean): GPUBuffer {
    const b = ptCameraBasis(cam as N, w, h);
    const data = new ArrayBuffer(80);
    new Float32Array(data, 0, 16).set([...b.origin, 0, ...b.right, 0, ...b.up, 0, ...b.forward, 0]);
    new Uint32Array(data, 64, 4).set([w, h, frame, centre ? 1 : 0]);
    const buf = this.device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(buf, 0, data);
    return buf;
  }
  private dispatch(cam: GPUBuffer, accum: GPUBuffer, hits: GPUBuffer, w: number, h: number) {
    const group = this.device.createBindGroup({ layout: this.layout0, entries: [{ binding: 0, resource: { buffer: cam } }, { binding: 1, resource: { buffer: accum } }, { binding: 2, resource: { buffer: hits } }] });
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginComputePass(); pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, group); pass.setBindGroup(2, this.providerGroup);
    const g3 = this.shading.bindGroup(); if (g3) pass.setBindGroup(3, g3);
    pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8)); pass.end();
    this.device.queue.submit([enc.finish()]); // one submit per dispatch: the lighting uniform is rewritten between them
  }
  async centreHits(cam: PtCam, w: number, h: number): Promise<Uint32Array> {
    const d = this.device;
    const hits = d.createBuffer({ size: w * h * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const accum = d.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
    const c = this.camera(cam, w, h, 0, true);
    this.dispatch(c, accum, hits, w, h);
    const out = new Uint32Array(await readBack(d, hits, w * h * 16));
    hits.destroy(); accum.destroy(); c.destroy();
    return out;
  }
  async accumulate(cam: PtCam, w: number, h: number, frames: number): Promise<Float32Array> {
    const d = this.device;
    const accum = d.createBuffer({ size: w * h * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const hits = d.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
    for (let f = 1; f <= frames; f++) {
      this.shading.setFrame(f);
      const c = this.camera(cam, w, h, f, false);
      this.dispatch(c, accum, hits, w, h);
      if (f % 32 === 0) await d.queue.onSubmittedWorkDone();
      c.destroy();
    }
    await d.queue.onSubmittedWorkDone();
    const sum = new Float32Array(await readBack(d, accum, w * h * 16));
    accum.destroy(); hits.destroy();
    const out = new Float32Array(w * h * 4);
    for (let i = 0; i < w * h; i++) { out[i * 4] = sum[i * 4] / frames; out[i * 4 + 1] = sum[i * 4 + 1] / frames; out[i * 4 + 2] = sum[i * 4 + 2] / frames; out[i * 4 + 3] = sum[i * 4 + 3] / frames; }
    return out;
  }
}
interface PtCam { position: number[]; target: number[]; up: number[]; yFovDeg: number }

// ---- one scene ---------------------------------------------------------------------------------------------------------------

interface Rig { renderer: N; device: GPUDevice; caps: N }
async function createRig(): Promise<Rig> {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('no WebGPU adapter');
  const renderer = new THREE.WebGPURenderer({ canvas: document.getElementById('c') as HTMLCanvasElement, requiredLimits: reflectionsRequiredLimits(adapter) } as N);
  renderer.setPixelRatio(1); renderer.setSize(64, 64, false);
  await renderer.init();
  await installCubeArraySupport(renderer);
  const device: GPUDevice = (renderer.backend as N).device;
  const caps = buildCaps({ features: device.features as unknown as ReadonlySet<string>, limits: device.limits as unknown as Record<string, unknown> }, (navigator.gpu as N).wgslLanguageFeatures);
  return { renderer, device, caps };
}

function makeProbes(b: Built): ReflectionProbes {
  const probes = new ReflectionProbes();
  for (const s of b.probeSpecs) {
    const p = new ReflectionProbe(...s.size);
    p.position.set(...s.position); p.projectionSize = new THREE.Vector3(...s.projection);
    probes.add(p);
  }
  return probes;
}

/** `lights`: 0 all, 1 the sun only, 2 the environment only (a diagnostic for the traced hit and the path tracer; the probes keep what three rendered). */
export interface Options { size: number; frames: number; spp: number; resolution: number; samples: number; lights: number; envSampling?: string }
const DEFAULTS: Options = { size: 96, frames: 256, spp: 512, resolution: 128, samples: 1, lights: 0 };

async function runScene(rig: Rig, name: string, o: Options) {
  const { renderer, device, caps } = rig;
  const b = SCENES[name]();
  const { scene, camera } = b;
  const W = o.size, H = o.size;
  const cam: PtCam = { position: camera.position.toArray(), target: [camera.position.x + camera.getWorldDirection(new THREE.Vector3()).x, camera.position.y + camera.getWorldDirection(new THREE.Vector3()).y, camera.position.z + camera.getWorldDirection(new THREE.Vector3()).z], up: [0, 1, 0], yFovDeg: camera.fov };
  const pointLights: THREE.Light[] = [];
  scene.traverse((x) => { if ((x as N).isPointLight) pointLights.push(x as THREE.Light); });

  // ---- the probes: set A = what three renders (emitters and sky inside), set B = the bounce-only set (lit by A) ----
  const probesA = makeProbes(b); scene.add(probesA);
  probesA.bake(renderer, scene, { resolution: o.resolution, near: 0.05, far: 60, bounces: 2 } as N);
  const nodeA = reflectionProbes(probesA);
  (scene as N).environmentNode = nodeA;
  const probesB = makeProbes(b); scene.add(probesB);
  probesB.bake(renderer, scene, { resolution: o.resolution, near: 0.05, far: 60, bounces: 1, excludeEmitters: true } as N);

  // ---- the traced scene + the path tracer's scene, both without the bake-only point lights ----
  for (const l of pointLights) l.visible = false;
  scene.remove(probesA, probesB);
  const input = ptSceneFromThree(scene);
  if (o.lights === 1) input.environment = null;
  if (o.lights === 2) input.sun = null;
  const sun = input.sun ? { direction: input.sun.direction, irradiance: input.sun.irradiance } : null;
  const traced = await createRaytracerTraceProviderFromObjects(device, scene, { sun, environment: input.environment as N, minify: true, ...(o.envSampling ? { shade: { envSampling: o.envSampling } } : {}) } as N);
  const provider: N = traced.provider;
  const instanceLabel = traced.sources.map((s: N) => b.label[s.mesh.name] ?? s.mesh.name);

  const gpu = (t: THREE.Texture): GPUTexture => (renderer.backend as N).get(t).texture;
  const lights: N = sun && b.sunLights ? { directional: [{ direction: [-sun.direction[0], -sun.direction[1], -sun.direction[2]], color: sun.irradiance }] } : {};
  const envTex = scene.environment ?? new THREE.Texture();
  const probeShading = (kind: 'probes' | 'combined' | 'combined-naive'): Shading => {
    const combined = kind !== 'probes';
    const three = new ThreeHitShading(device, gpu, undefined, combined ? { samples: o.samples } : undefined);
    three.prepare(envTex, kind === 'combined' ? probesB : probesA);
    let group: GPUBindGroup | null = null;
    // the plain probe shading carries the sun in its own lights; the combination takes the sun from the provider (traceHitShade)
    const l = kind === 'probes' ? lights : {};
    return {
      name: kind, wgsl: three.shading.wgsl, layout: three.shading.layout ?? null,
      bindGroup: () => (group = three.bindGroup(1, l)),
      setFrame: (f) => { three.combinedShading?.setFrame(f); group = three.bindGroup(1, l); },
      destroy: () => three.destroy(),
    };
  };
  const rtShadeShading = (): Shading => {
    const s = raytracerHitShading(device, { samples: o.samples });
    return { name: 'rtshade', wgsl: s.wgsl, layout: s.layout ?? null, bindGroup: () => s.bindGroup, setFrame: (f) => s.setFrame(f), destroy: () => s.destroy() };
  };
  const arms: { arm: string; shading: Shading }[] = [
    { arm: 'probes', shading: probeShading('probes') },
    { arm: 'rtshade', shading: rtShadeShading() },
    { arm: 'combined', shading: probeShading('combined') },
    { arm: 'combined-naive', shading: probeShading('combined-naive') },
  ];

  // ---- masks: the instance of each pixel's centre hit ----
  const first = await Harness.create(device, provider, arms[1].shading);
  const hits = await first.centreHits(cam, W, H);
  const hitF = new Float32Array(hits.buffer);
  const labelOf = new Array<string | null>(W * H).fill(null);
  for (let i = 0; i < W * H; i++) if (hitF[i * 4] >= 0) labelOf[i] = instanceLabel[hits[i * 4 + 2]] ?? null;
  // pixels next to a lamp are left out (their jittered samples land on the lamp)
  const nearLamp = (x: number, y: number) => { for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < W && yy < H && labelOf[yy * W + xx] === 'lamp') return true; } return false; };
  const mask = new Array<string | null>(W * H).fill(null);
  for (let i = 0; i < W * H; i++) { const l = labelOf[i]; if (l && l !== 'lamp' && !nearLamp(i % W, Math.floor(i / W))) mask[i] = l; }

  // ---- the images ----
  const images: Record<string, Float32Array> = {};
  for (const a of arms) {
    const h = a.arm === 'rtshade' ? first : await Harness.create(device, provider, a.shading);
    images[a.arm] = await h.accumulate(cam, W, H, o.frames);
  }

  // ---- the path tracer, three depths (its own scene buffers) ----
  const builder = await createMeshLayoutBuilder(device, { label: 'hit-shading pt' });
  const built = await builder.buildLayouts(input.meshes.map((m) => ({ positions: m.positions, indices: m.indices, triangleMaterials: m.triangleMaterials })) as N);
  const data = assembleTraceScene(built.map((x: N) => x.layout), input.instances.map((i) => ({ meshIndex: i.meshIndex, instanceIndex: i.instanceIndex, objectToWorld: i.objectToWorld, material: i.material })) as N);
  const trace = uploadTraceScene(device, data, 'hit-shading pt');
  const copy = buildSceneCopy({ meshes: input.meshes, instances: input.instances, materials: input.materials as N, textures: input.textures as N, sun: input.sun, environment: input.environment as N, options: { surface: { positions: true } } } as N);
  const buffers = uploadSceneCopy(device, copy, { label: 'hit-shading pt copy', packing: 'packed' });
  const records = input.materials.map((m: N) => createMaterial(m.roughnessMetalTexture !== undefined && (m.metalness ?? 0) > 0 ? { ...m, metalness: 0.5 } : m));
  const envMap = !!(input.environment && 'map' in input.environment);
  const pt = await PtMegakernel.create(device, caps, {
    format: sceneFormatOf(trace as N), layout: copy.layout, textures: copy.textureLayout ?? null, scenePacking: buffers.packing,
    integrator: { envMap, envSampling: envMap ? 'importance' : 'uniform', materials: { features: ptMaterialFeatures(records), layered: { albedoBase: 'openpbr' } } }, label: 'hit-shading pt',
  } as N);
  pt.setScene(trace as N, buffers); pt.setFilm(W, H); pt.setCamera(cam as N);
  const refs: Record<number, Float32Array> = {};
  for (const depth of [1, 2, 8]) {
    pt.setLimits({ maxDepth: depth, rrStartDepth: 3 }); pt.setSeed(7 + depth);
    { const enc = device.createCommandEncoder(); pt.reset(enc); device.queue.submit([enc.finish()]); }
    for (let done = 0; done < o.spp;) {
      const n = Math.min(64, o.spp - done);
      const enc = device.createCommandEncoder(); pt.encode(enc, n); device.queue.submit([enc.finish()]);
      done += n; await device.queue.onSubmittedWorkDone();
    }
    refs[depth] = new Float32Array((await pt.readImage()).data);
  }

  // ---- ratios per material ----
  const labels = [...new Set(mask.filter((x): x is string => !!x))];
  const rows: Record<string, Record<string, number>> = {};
  const sumOf = (img: Float32Array, label: string) => { let s = 0, n = 0; for (let i = 0; i < W * H; i++) if (mask[i] === label) { s += lum(img[i * 4], img[i * 4 + 1], img[i * 4 + 2]); n++; } return { s, n }; };
  for (const label of [...labels, 'all surfaces']) {
    const sel = (img: Float32Array) => { if (label !== 'all surfaces') return sumOf(img, label); let s = 0, n = 0; for (const l of labels) { const r = sumOf(img, l); s += r.s; n += r.n; } return { s, n }; };
    const row: Record<string, number> = { px: sel(refs[1]).n };
    for (const depth of [1, 2, 8]) row[`pt${depth}`] = sel(refs[depth]).s / Math.max(1, sel(refs[depth]).n);
    for (const a of arms) for (const depth of [1, 2, 8]) row[`${a.arm}/pt${depth}`] = sel(images[a.arm]).s / Math.max(1e-9, sel(refs[depth]).s);
    rows[label] = row;
  }
  // non-finite check
  let nonFinite = 0;
  for (const a of arms) for (let i = 0; i < W * H * 4; i++) if (!Number.isFinite(images[a.arm][i])) nonFinite++;

  const wgslBytes = Object.fromEntries(arms.map((a) => [a.arm, a.shading.wgsl.length]));
  for (const a of arms) a.shading.destroy();
  pt.destroy(); provider.destroy();
  for (const l of pointLights) l.visible = true;
  scene.environmentNode = null as N;
  return { scene: name, rows, nonFinite, wgslBytes, pixels: mask.filter(Boolean).length };
}

// ---- the page ----------------------------------------------------------------------------------------------------------------

async function main() {
  const q = new URLSearchParams(location.search);
  const o: Options = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS) as (keyof Options)[]) if (q.has(k)) (o as N)[k] = Number(q.get(k));
  const rig = await createRig();
  const errors: string[] = [];
  rig.device.addEventListener('uncapturederror', (e: N) => errors.push(e.error.message));
  win.__p = {
    available: true,
    options: o,
    deviceErrors: errors,
    async run(scenes?: string[], options: Partial<Options> = {}) {
      const out = [];
      for (const s of scenes ?? Object.keys(SCENES)) { say(`scene ${s} ...`); out.push(await runScene(rig, s, { ...o, ...options })); }
      return { results: out, deviceErrors: errors };
    },
  };
  say('ready: window.__p.run()');
}
main().catch((e) => { say('FAILED: ' + (e instanceof Error ? e.stack ?? e.message : String(e))); win.__p = { available: false, error: String(e) }; });
