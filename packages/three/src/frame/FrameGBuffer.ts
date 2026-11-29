// The frame contract (packages/core/src/frame/contract.ts) filled from a three.js scene.
//
// One render of the scene with WebGPURenderer MRT, the pattern the denoiser repo's three-temporal
// pages use (`setMRT(mrt({ output, diffuseColor, normal, velocity }))`), but into our own render
// target instead of a PassNode so it works with or without a RenderPipeline. The GPUTextures come
// from the renderer's backend (`backend.get(texture).texture`), as in ./probes and denoiser/three.
//
// Targets (WebGPU's default `maxColorAttachmentBytesPerSample` is 32; the default set uses 28):
//
//   name             format        contents
//   output           rgba16float   scene colour WITHOUT specular (emissive + direct + indirect diffuse), a = alpha
//   normalRoughness  rgba16float   world normal (raw, unit) in xyz, perceptual roughness in w
//   albedoMetalness  rgba8unorm    linear base colour in rgb, metalness in a
//   velocity         rg16float     uv-space motion, current - previous (or three's NDC velocity, option);
//                                  `textures.motion`. The MRT slot must be named 'velocity': three only
//                                  moves `positionPrevious` by last frame's instance / bone / batch
//                                  matrices when `builder.needsPreviousData()`, i.e. `mrt.has('velocity')`.
//   lit (optional)   rgba16float   three's full lit output (+8 bytes: 36 in all, see `lit`);
//                                  attachment 0 when written, since three's transmission refracts
//                                  attachment 0 (D3520). The rest follow in the order listed. On a
//                                  device with WebGPU's default 32 bytes it is rendered in a second
//                                  pass of the scene into its own target instead (W91, D5480).
//   specular (opt.)  rgba16float   three's environment-specular weights (with `lit`, +8 bytes, D603):
//                                  rgb = single scattering (specularColorBlended x DFG.x + specularF90 x DFG.y)
//                                        x the clear coat's base scale (1 - cc Fcc, D3512),
//                                  a = specular occlusion x material env intensity (./nodes.ts `gbufferSpecular`)
//   shadingRoughness r16float      three's shading roughness (geometry-adjusted, >= 0.045; with `specular`, +2 bytes, D403)
//   clearcoat (opt.) rgba16float   clear coat factor, clear coat perceptual roughness, clear coat world normal
//                                  (octahedral, ba) (with `specular`: +8 bytes, the 8th attachment, and
//                                  `shadingRoughness` becomes rg16float, g = the coat's AO x env intensity: +10 in all;
//                                  the screen-space hits' re-shade, W44 / D3541, and the composite's coat swap, W132 / D6160)
//   depth            depth32float  hardware depth (reverse-Z if the renderer uses it)
//   backDepth (opt.) depth32float  W121 (T11, D5940): the scene's back faces' depth, the nearest at or behind `depth`
//                                  (a second, depth-only render with an override material; `backFaceDepth`)
import * as THREE from 'three/webgpu';
import { Discard, Fn, If, diffuseColor, float, mrt, nodeObject, normalWorld, output, screenUV, texture, uniform, vec2, vec4 } from 'three/tsl';
import {
  FrameCameraHistory, type FrameCamera, type FrameConventions, type FrameInputs, type FrameTextures,
} from '@pmndrs/reflections-core';
import { gbufferClearcoat, gbufferMetalness, gbufferRoughness, gbufferShadingRoughness, gbufferShadingRoughnessCoat, gbufferSpecular, sceneColorNoSpecular } from './nodes';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;

interface BackendLike { device?: GPUDevice; isWebGPUBackend?: boolean; get(o: object): { texture?: GPUTexture } | undefined }
const backendOf = (r: THREE.WebGPURenderer) => (r as unknown as { backend: BackendLike }).backend;

/** The GPUDevice behind an initialized WebGPURenderer. */
export function getDevice(renderer: THREE.WebGPURenderer): GPUDevice {
  const device = backendOf(renderer)?.device;
  if (!device || backendOf(renderer).isWebGPUBackend !== true) throw new Error('reflections/three: renderer is not initialized or not on the WebGPU backend');
  return device;
}

/** The GPUTexture behind a three texture; it must already be allocated (rendered to or initialized). */
export function getGPUTexture(renderer: THREE.WebGPURenderer, texture: THREE.Texture): GPUTexture {
  const gpu = backendOf(renderer).get(texture)?.texture;
  if (!gpu) throw new Error(`reflections/three: texture "${texture.name || texture.uuid}" has no GPU allocation yet`);
  return gpu;
}

export type FrameTargetName = 'output' | 'normalRoughness' | 'albedoMetalness' | 'motion' | 'lit' | 'specular' | 'shadingRoughness' | 'clearcoat' | 'backDepth';

/** The fragment's own device depth (WGSL `@builtin(position).z`); three's `depth` node recomputes it from view z. */
class FragmentDepthNode extends (THREE as N).Node {
  constructor() { super('float'); }
  generate(builder: N) { return `${builder.getBuiltin('position', 'fragCoord', 'vec4<f32>')}.z`; }
}

export interface FrameGBufferOptions {
  /** Render size in pixels. Default: the renderer's drawing-buffer size, followed on each render(). */
  width?: number;
  height?: number;
  /**
   * Three's full lit image, which the hybrid composite starts from. `true`: one more target in the
   * G-buffer's render (8 more bytes per sample, 36 in all: needs `maxColorAttachmentBytesPerSample >= 36`,
   * which `createReflectionsRenderer` / `reflectionsRequiredLimits(adapter)` request; throws without it).
   * `'pass'`: a second render of the scene into its own target (any device; one more scene draw per
   * frame). `'auto'` (default): `true` when the device allows 36 bytes, else `'pass'` with one console
   * warning (W91, D5480: WebGPU's default is 32, what a plain `new WebGPURenderer()` gets). `false`: none.
   */
  lit?: boolean | 'auto' | 'pass';
  /**
   * Also write three's own environment-specular weights (`specular`, rgba16float) and shading
   * roughness (`shadingRoughness`, r16float): 10 more bytes per sample on top of `lit` (46 in all).
   * The hybrid composite then removes exactly the term three added (specularIntensity / Color, ior,
   * AO-map occlusion, envMapIntensity, geometry roughness) instead of estimating it (D603).
   * `'auto'` (default): on when `lit` is on and the device allows 46 bytes. Needs `lit`.
   */
  specular?: boolean | 'auto';
  /**
   * Also write each pixel's clear coat (`clearcoat`, rgba16float: factor, perceptual roughness, world normal
   * octahedral; `shadingRoughness` then rg16float with the coat's AO x env intensity in g), so a screen-space hit
   * on a coated surface re-shades its coat along the ray (W44, D3541) and the composite swaps the coat's own
   * environment term (W132, D6160): 10 more bytes (56 in all) and the 8th colour attachment. `'auto'` (default):
   * on when `specular` is on and the device allows both. Needs `specular`.
   */
  clearcoat?: boolean | 'auto';
  /** 'uv' (default): uv-space motion, scale [1, 1]. 'ndc': three's velocity as is, scale [0.5, -0.5] (what denoiser/three expects). */
  motion?: 'uv' | 'ndc';
}

const BYTES = { base: 8 + 8 + 8 + 4, lit: 8, specular: 8 + 2, clearcoat: 8 + 2 }; // clearcoat: its rgba16float + shadingRoughness r16 -> rg16 (W132)

let litPassWarned = false;
/** One console warning per page when `lit: 'auto'` falls back to the second pass (D5480). */
function warnLitPassOnce(limit: number, needed: number) {
  if (litPassWarned) return;
  litPassWarned = true;
  console.warn(`Reflections: maxColorAttachmentBytesPerSample is ${limit} (WebGPU's default is 32, all a plain new WebGPURenderer() asks for); the G-buffer with three's lit image needs ${needed}. `
    + `Build the renderer with createReflectionsRenderer() (or new WebGPURenderer({ requiredLimits: reflectionsRequiredLimits(adapter) })) to render once. `
    + `Until then the lit image is rendered in a second pass of the scene (one more scene draw per frame) and three's exact specular weights are estimated.`);
}

/**
 * three's VelocityNode with the camera half of its history taken from our FrameCamera instead of
 * three's per-animation-frame camera record, so motion and `FrameInputs.camera` advance together,
 * once per `FrameGBuffer.render()`, however many renders an animation frame holds. The object
 * half (previous model, instance and batch matrices) stays three's: it advances per draw in a
 * velocity MRT pass, which is once per render() here. Skinned meshes' previous bones advance per
 * animation frame in three (r187 Skinning.js), not per draw.
 */
class HistoryVelocityNode extends (THREE as N).VelocityNode {
  readonly prevView = new THREE.Matrix4();
  readonly prevProjection = new THREE.Matrix4();
  readonly projection = new THREE.Matrix4();
  update(frame: N) {
    super.update(frame); // previous model matrix (per object); three's camera record is overridden below
    const s = this as N;
    s.previousCameraViewMatrix.value.copy(this.prevView);
    s.previousProjectionMatrix.value.copy(this.prevProjection);
    s.currentProjectionMatrix.value.copy(this.projection);
  }
}

/**
 * Renders a scene into the frame-contract G-buffer and hands out the GPU textures.
 *
 * ```ts
 * const gbuffer = new FrameGBuffer(renderer);
 * const frame = gbuffer.render(scene, camera); // FrameInputs: GPUTextures + conventions + camera
 * ```
 *
 * Each `render()` is one frame of history: the camera struct and the motion target both take the
 * previous render as "last frame" (two renders in one animation frame are fine). Objects keep their
 * history in three, per draw in a velocity MRT pass: render an object in one such pass per frame
 * (this one), or its motion goes to zero. Skinned meshes' previous bones advance once per
 * animation frame (three). The first render and the one after `resetHistory()` write zero motion.
 * Transparent objects blend into `output` (scene colour) only; the guide targets take whatever was
 * drawn last. Not supported: `logarithmicDepthBuffer` (the constructor throws).
 */
export class FrameGBuffer {
  readonly renderer: THREE.WebGPURenderer;
  readonly renderTarget: THREE.RenderTarget;
  readonly mrt: N;
  /** The `lit` target is written (in the G-buffer's render, or in a second pass: `litPass`). */
  readonly lit: boolean;
  /** The `lit` target is a second render of the scene, not one of the G-buffer's attachments (option `lit`, D5480). */
  readonly litPass: boolean;
  /** The second pass's target (`litPass`), null when `lit` is in the G-buffer or off. */
  readonly litTarget: THREE.RenderTarget | null;
  /** The `specular` and `shadingRoughness` targets are written (see the option). */
  readonly specular: boolean;
  /** The `clearcoat` target is written (see the option). */
  readonly clearcoat: boolean;
  readonly motionMode: 'uv' | 'ndc';
  /**
   * W121 (T11, D5940): render the scene's back faces' depth after the G-buffer (`textures.backDepth`,
   * `FrameTextures.backDepth`): one more draw of the scene, depth only, with an override material that culls
   * front faces and drops fragments in front of the G-buffer's depth, so the target keeps the nearest back face
   * at or behind the surface the camera sees (the far side of a closed object). Set per frame; the screen-space
   * pass sets it from its `backFaceDepth` setting. Default false.
   */
  backFaceDepth = false;
  /** W121: the back-face pass's target, made on the first frame that renders it. */
  private backTarget: THREE.RenderTarget | null = null;
  private backMaterial: THREE.MeshBasicNodeMaterial | null = null;
  /** three textures by target name (plus `depth`), for TSL sampling (debug views, composites). */
  readonly textures: Record<FrameTargetName, THREE.Texture | undefined> & { depth: THREE.DepthTexture };
  private readonly history = new FrameCameraHistory();
  private readonly fixedSize: boolean;
  private frameIndex = 0;
  private last: FrameInputs | null = null;
  private readonly velocityNode: HistoryVelocityNode;
  /** 0 when there is no previous frame (first render, after resetHistory()), else 1. */
  private readonly historyValid = uniform(0);

  constructor(renderer: THREE.WebGPURenderer, options: FrameGBufferOptions = {}) {
    this.renderer = renderer;
    const device = getDevice(renderer);
    if ((renderer as N).logarithmicDepthBuffer === true && renderer.reversedDepthBuffer !== true) {
      throw new Error('FrameGBuffer: logarithmicDepthBuffer is not supported (the contract has no log-depth convention; depth would not invert with the projection). Use reversedDepthBuffer for precision instead.');
    }
    const limit = device.limits.maxColorAttachmentBytesPerSample;
    const wantLit = options.lit ?? 'auto';
    const litFits = limit >= BYTES.base + BYTES.lit;
    this.lit = wantLit !== false;
    this.litPass = wantLit === 'pass' || (wantLit === 'auto' && !litFits);
    if (wantLit === true && !litFits) {
      throw new Error(`FrameGBuffer: lit needs maxColorAttachmentBytesPerSample >= ${BYTES.base + BYTES.lit}, device has ${limit} `
        + `(createReflectionsRenderer() or requiredLimits: reflectionsRequiredLimits(adapter) request it; lit: 'pass' renders it in a second pass instead)`);
    }
    if (wantLit === 'auto' && this.litPass) warnLitPassOnce(limit, BYTES.base + BYTES.lit);
    const inMRT = this.lit && !this.litPass;
    const withSpecular = BYTES.base + BYTES.lit + BYTES.specular;
    const wantSpecular = options.specular ?? 'auto';
    this.specular = wantSpecular === 'auto' ? inMRT && limit >= withSpecular : wantSpecular;
    if (this.specular && !inMRT) throw new Error('FrameGBuffer: specular needs the lit target in the G-buffer (lit: true)');
    if (this.specular && limit < withSpecular) {
      throw new Error(`FrameGBuffer: specular needs maxColorAttachmentBytesPerSample >= ${withSpecular}, device has ${limit}`);
    }
    const withClearcoat = withSpecular + BYTES.clearcoat;
    const wantClearcoat = options.clearcoat ?? 'auto';
    const attachments = device.limits.maxColorAttachments;
    this.clearcoat = wantClearcoat === 'auto' ? this.specular && limit >= withClearcoat && attachments >= 8 : wantClearcoat;
    if (this.clearcoat && !this.specular) throw new Error('FrameGBuffer: clearcoat needs the specular target');
    if (this.clearcoat && (limit < withClearcoat || attachments < 8)) {
      throw new Error(`FrameGBuffer: clearcoat needs maxColorAttachmentBytesPerSample >= ${withClearcoat} and maxColorAttachments >= 8, device has ${limit} / ${attachments}`);
    }
    this.motionMode = options.motion ?? 'uv';
    this.fixedSize = options.width !== undefined && options.height !== undefined;
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    const w = options.width ?? size.x, h = options.height ?? size.y;

    // `lit` goes first when written: three's transmission (KHR_materials_transmission, r187
    // `viewportOpaqueMipTexture`) copies the render target's attachment 0 as the refracted backdrop
    // (WebGPUBackend.copyFramebufferToTexture: `renderContext.textures[0]`). With `output` (scene
    // colour without specular) there, glass refracted every metal (gold trim, a mirror floor) as
    // black (W42, D3520). Without `lit` the backdrop stays specular-free.
    const names: FrameTargetName[] = inMRT ? ['lit', 'output'] : ['output'];
    names.push('normalRoughness', 'albedoMetalness', 'motion');
    if (this.specular) names.push('specular', 'shadingRoughness');
    if (this.clearcoat) names.push('clearcoat');
    const depth = new THREE.DepthTexture(w, h, THREE.FloatType);
    depth.name = 'depth';
    const rt = new THREE.RenderTarget(w, h, { count: names.length, type: THREE.HalfFloatType, depthTexture: depth, depthBuffer: true });
    rt.textures.forEach((t, i) => {
      t.name = names[i] === 'motion' ? 'velocity' : names[i]; // MRT outputs bind by texture name
      t.minFilter = t.magFilter = THREE.NearestFilter;
      t.generateMipmaps = false;
    });
    const albedo = rt.textures[names.indexOf('albedoMetalness')];
    albedo.type = THREE.UnsignedByteType; // rgba8unorm
    const motion = rt.textures[names.indexOf('motion')];
    motion.format = THREE.RGFormat; // rg16float
    if (this.specular) rt.textures[names.indexOf('shadingRoughness')].format = THREE.RedFormat; // r16float
    if (this.clearcoat) rt.textures[names.indexOf('shadingRoughness')].format = THREE.RGFormat; // rg16float: g = coat AO x env intensity (W132)
    this.renderTarget = rt;
    this.litTarget = null;
    const entries: [string, THREE.Texture][] = [...names.map((n, i): [string, THREE.Texture] => [n, rt.textures[i]]), ['depth', depth]];
    if (this.litPass) {
      // D5480: three's plain render of the scene into its own target, the same image as the MRT's `lit`
      const lt = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: true });
      lt.texture.name = 'lit';
      lt.texture.minFilter = lt.texture.magFilter = THREE.NearestFilter;
      lt.texture.generateMipmaps = false;
      this.litTarget = lt;
      entries.push(['lit', lt.texture]);
    }
    this.textures = Object.fromEntries(entries) as never;

    this.velocityNode = new HistoryVelocityNode();
    const velocity = (nodeObject(this.velocityNode as N) as N).mul(this.historyValid);
    const motionNode = this.motionMode === 'uv' ? velocity.mul(vec2(0.5, -0.5)) : velocity;
    const outputs: Record<string, N> = {
      output: vec4(sceneColorNoSpecular, (diffuseColor as N).a),
      normalRoughness: vec4(normalWorld, gbufferRoughness),
      albedoMetalness: vec4((diffuseColor as N).rgb, gbufferMetalness),
      velocity: motionNode, // must be 'velocity', see the header
    };
    if (inMRT) outputs.lit = output;
    if (this.specular) { outputs.specular = gbufferSpecular; outputs.shadingRoughness = this.clearcoat ? gbufferShadingRoughnessCoat : gbufferShadingRoughness; }
    if (this.clearcoat) outputs.clearcoat = gbufferClearcoat;
    this.mrt = mrt(outputs);
    // guides clear to zero (no surface); scene colour keeps the renderer's clear / background
    for (const n of ['normalRoughness', 'albedoMetalness', 'velocity', 'lit', 'specular', 'shadingRoughness', 'clearcoat']) this.mrt.setClearColor(n, 0x000000, 0);
  }

  /** The contract's convention flags for this G-buffer. */
  get conventions(): FrameConventions {
    return {
      depthInverted: this.renderer.reversedDepthBuffer === true,
      depthLinear: false,
      normalUnpackMul: 1,
      normalUnpackAdd: 0,
      roughnessIsPerceptual: true,
      motionVectorScale: this.motionMode === 'uv' ? [1, 1] : [0.5, -0.5],
      sceneColorSpecular: 'none',
    };
  }

  get width() { return this.renderTarget.width; }
  get height() { return this.renderTarget.height; }

  setSize(width: number, height: number) {
    if (width === this.renderTarget.width && height === this.renderTarget.height) return;
    this.renderTarget.setSize(width, height);
    this.litTarget?.setSize(width, height);
    this.backTarget?.setSize(width, height);
  }

  /** Drop the previous frame (camera cut, scene switch): the next render has prev = current and zero motion. */
  resetHistory() { this.history.reset(); }

  /**
   * Render `scene` from `camera` into the G-buffer and return the frame's inputs.
   * `jitter`: the sub-pixel offset (pixels) already applied to `camera` this frame, if any.
   * `projection`: the unjittered projection when `camera.projectionMatrix` carries jitter (e.g.
   * `setViewOffset`). It becomes `camera.projection` in the contract and drives motion, so motion
   * is unjittered; `camera.projectionJittered` keeps the rasterised one.
   */
  render(scene: THREE.Scene, camera: THREE.Camera, opts: { jitter?: readonly [number, number]; projection?: ArrayLike<number> } = {}): FrameInputs {
    const r = this.renderer;
    if (!this.fixedSize) {
      const size = r.getDrawingBufferSize(new THREE.Vector2());
      this.setSize(size.x, size.y);
    }
    // three moves a camera to its clip space (WebGPU z in [0, 1]) and to reversed depth inside
    // render(), then updates the projection; do it first, or the first frame of a camera three
    // hasn't rendered yet carries WebGL's projection (F2)
    const c = camera as THREE.Camera & { reversedDepth?: boolean; updateProjectionMatrix?: () => void };
    if (c.coordinateSystem !== r.coordinateSystem || (r.reversedDepthBuffer === true && c.reversedDepth !== true)) {
      const sync = (r as N)._updateCamera;
      if (typeof sync === 'function') sync.call(r, camera, false);
      else { c.coordinateSystem = r.coordinateSystem; c.updateProjectionMatrix?.(); }
    }
    camera.updateMatrixWorld();
    const p = camera.matrixWorld.elements;
    const cam = camera as THREE.PerspectiveCamera;
    const projection = opts.projection ?? camera.projectionMatrix.elements;
    this.historyValid.value = this.history.hasPrevious ? 1 : 0;
    const frameCamera: FrameCamera = this.history.update({
      view: camera.matrixWorldInverse.elements,
      projection,
      projectionJittered: camera.projectionMatrix.elements,
      near: cam.near ?? 0.1, far: cam.far ?? 1000,
      position: [p[12], p[13], p[14]],
      jitter: opts.jitter,
      reversedDepth: r.reversedDepthBuffer === true,
    });
    const v = this.velocityNode;
    v.prevView.fromArray(frameCamera.prevView as ArrayLike<number> as number[]);
    v.prevProjection.fromArray(frameCamera.prevProjection as ArrayLike<number> as number[]);
    v.projection.fromArray(projection as number[]);

    const prevTarget = r.getRenderTarget();
    const prevMRT = r.getMRT();
    r.setRenderTarget(this.renderTarget);
    r.setMRT(this.mrt);
    r.render(scene, camera);
    if (this.litTarget) {
      // the second pass (D5480): no MRT, so no velocity node (objects' motion history stays the G-buffer's);
      // cleared to zero like the MRT's `lit` attachment
      const clear = r.getClearColor(new THREE.Color()), alpha = r.getClearAlpha();
      r.setMRT(null);
      r.setRenderTarget(this.litTarget);
      r.setClearColor(0x000000, 0);
      r.render(scene, camera);
      r.setClearColor(clear, alpha);
    }
    if (this.backFaceDepth) this.renderBackFaces(scene, camera);
    r.setRenderTarget(prevTarget);
    r.setMRT(prevMRT);

    this.last = { width: this.width, height: this.height, textures: this.gpuTextures(), conventions: this.conventions, camera: frameCamera, frameIndex: this.frameIndex++ };
    return this.last;
  }

  /**
   * W121 (T11, D5940): the back-face depth pass. Back faces only (`side: BackSide` on the override; three copies
   * each material's alpha test, alpha map and position node onto it), depth only, and a fragment in front of the
   * G-buffer's depth there is discarded (by more than 1e-6 in device depth, so the back face of a double-sided
   * sheet the camera sees, at the front depth itself, stays: the tracer reads that as no slab).
   */
  private renderBackFaces(scene: THREE.Scene, camera: THREE.Camera) {
    const r = this.renderer;
    if (!this.backTarget) {
      const { width: w, height: h } = this.renderTarget;
      const depth = new THREE.DepthTexture(w, h, THREE.FloatType);
      depth.name = 'backDepth';
      const bt = new THREE.RenderTarget(w, h, { type: THREE.UnsignedByteType, format: THREE.RedFormat, depthTexture: depth, depthBuffer: true });
      bt.texture.name = 'backDepth colour (unused)';
      bt.texture.generateMipmaps = false;
      this.backTarget = bt;
      (this.textures as Record<string, THREE.Texture | undefined>).backDepth = depth;
    }
    if (!this.backMaterial) {
      const m = new THREE.MeshBasicNodeMaterial();
      m.name = 'reflections back-face depth';
      m.side = THREE.BackSide;
      m.colorWrite = false;
      m.blending = THREE.NoBlending; // three copies each material's `transparent` onto the override; r8 has no alpha to blend with
      m.fog = false;
      const inverted = r.reversedDepthBuffer === true;
      const front = texture(this.textures.depth, screenUV).r;
      const z = nodeObject(new FragmentDepthNode() as N) as N;
      m.colorNode = Fn(() => {
        If(inverted ? z.greaterThan(front.add(1e-6)) : z.lessThan(front.sub(1e-6)), () => { Discard(); });
        return vec4(float(1), 0, 0, 1);
      })();
      this.backMaterial = m;
    }
    const prevOverride = scene.overrideMaterial;
    r.setMRT(null);
    r.setRenderTarget(this.backTarget);
    scene.overrideMaterial = this.backMaterial;
    try { r.render(scene, camera); } finally { scene.overrideMaterial = prevOverride; }
  }

  /** The last render's inputs (null before the first render). */
  get frame(): FrameInputs | null { return this.last; }

  /** The GPU handles behind the targets (valid after the first render; reallocated on resize). */
  gpuTextures(): FrameTextures {
    const g = (t: THREE.Texture) => getGPUTexture(this.renderer, t);
    const nr = g(this.textures.normalRoughness!);
    const am = g(this.textures.albedoMetalness!);
    return {
      depth: g(this.textures.depth),
      normal: nr,
      roughness: { texture: nr, channel: 3 },
      metalness: { texture: am, channel: 3 },
      albedo: am,
      motion: g(this.textures.motion!),
      sceneColor: g(this.textures.output!),
      lit: this.textures.lit ? g(this.textures.lit) : undefined,
      clearcoat: this.textures.clearcoat ? g(this.textures.clearcoat) : undefined,
      ...(this.backFaceDepth && this.backTarget ? { backDepth: g(this.textures.backDepth!) } : {}),
    };
  }

  dispose() {
    this.renderTarget.dispose();
    this.litTarget?.dispose();
    this.textures.depth.dispose();
    this.backTarget?.dispose();
    this.textures.backDepth?.dispose();
    this.backMaterial?.dispose();
  }
}
