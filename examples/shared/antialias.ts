// Anti-aliasing (and optional upscaling) for the example pages (W36): @pmndrs/upscaler's temporal
// path by default, at ratio 1 (`QualityMode.NativeAA`, temporal AA at display resolution), or at a
// quality preset's ratio, in which case the G-buffer and the reflections run at the render size and the
// upscaler rebuilds the display size. The hand-written resolve of W40 (./taa.ts, D3500) stays selectable.
// The upscaler is an examples-only dev dependency (npm 0.6.0 since W131); library code never imports it.
//
//   const aa = new DisplayAA(renderer, ssr.gbuffer, { mode, ratio, displayWidth, displayHeight, tone });
//   await aa.init();
//   // per frame:
//   const j = aa.begin(camera);                     // this mode's jitter (or none), on the camera
//   ssr.render(scene, camera, j);                   // FrameGBuffer: jittered raster, unjittered motion (D405)
//   aa.end(camera);
//   hybrid.update();
//   renderer.setRenderTarget(aa.target); pipeline.render(); renderer.setRenderTarget(null);
//   aa.resolve(dt);                                 // upscale / resolve / stretch -> canvas
//
// One jitter owner per mode: the upscaler's Halton sequence (8 ratio^2 phases) in 'upscaler', TemporalAA's
// own in 'taa', none in 'off'. It reaches the scene only through `FrameGBuffer.render(.., { jitter,
// projection })`: the contract's projection and motion stay unjittered, so the tracer and the denoiser see
// no jitter, and the upscaler is fed the same unjittered motion (converted to NDC) and the G-buffer depth.
//
// Colour: the upscaler wants linear, pre-tone-mapping input (its contract). When the page shows a
// tone-mapped view (`toneView = true`), `linear` reads 1 and the page's display graph outputs the linear
// colour; `resolve()` then tone-maps the upscaled image with the page's `tone`. Debug views (and the
// TemporalAA mode, as before) feed the display-referred image.
//
// Reactive mask (the upscaler favours the current frame there): `setReactive(node)` renders a page node
// (red in [0, 1]) at the render size each frame; the pages mark the reflection's share of the final colour,
// gated by the pixel's motion (D4202).
//
// Reflection motion (W131, T7, D6140): a reflection moves with its virtual image, the point at the hit distance
// behind the surface along the view ray, not with the surface. `setReflectionMotion(c, o)` projects that point with
// last frame's view-projection (FFX's hit reprojection, as the denoiser's reproject pass does) and hands it to the
// upscaler: 'velocity' blends it into the motion vectors by the reflection's share of the pixel; 'reactive' marks
// where the two motions disagree (instead of D4202's surface motion alone).
import * as THREE from 'three/webgpu';
import { float, getViewPosition, max, mix, smoothstep, texture, uniform, uv, vec2, vec3, vec4 } from 'three/tsl';
import { QualityMode, Upscaler, getQualityModeRatio, getRenderResolution } from '@pmndrs/upscaler';
import { TemporalAA } from './taa';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;

export type AAMode = 'upscaler' | 'taa' | 'off';
export const AA_MODES: Record<AAMode, string> = { upscaler: 'Upscaler (@pmndrs/upscaler)', taa: 'TAA (W40)', off: 'Off' };
const PRESETS: Record<string, QualityMode> = {
  native: QualityMode.NativeAA, quality: QualityMode.Quality, balanced: QualityMode.Balanced,
  performance: QualityMode.Performance, ultra: QualityMode.UltraPerformance,
};

/**
 * The upscaler's settings on these pages (D4201), measured on facingMirrors (W36): RCAS off (its default
 * 0.8 sharpens each jitter phase's edge differently: mirror-edge px flickering > 1/255 at rest 0.16% -> 4.2%)
 * and a 128-frame history cap (its default 24 leaves the reflections' residual noise and the edges' jitter
 * at rest: 0.48% vs 0.02%; W40's TAA settled at 128 too). Neither changes the slow orbit.
 */
export const UPSCALER_DEFAULTS = { sharpness: 0, maxAccumulation: 128 };

/**
 * `?aa=upscaler|taa|off` (default `fallback`; `?taa=0` = off, `?taa=1` = the upscaler, for old links),
 * `?upscale=native|quality|balanced|performance|ultra` or a ratio >= 1 (default native, ratio 1), and the
 * upscaler's `?sharpness=` / `?accum=` (maxAccumulation) over UPSCALER_DEFAULTS.
 */
export function aaFromQuery(q: URLSearchParams, fallback: AAMode = 'upscaler'): { mode: AAMode; ratio: number; settings: { sharpness: number; maxAccumulation: number } } {
  let mode: AAMode = fallback;
  if (q.has('taa')) mode = q.get('taa') === '0' ? 'off' : 'upscaler';
  const a = q.get('aa');
  if (a && a in AA_MODES) mode = a as AAMode;
  const u = q.get('upscale') ?? 'native';
  const ratio = u in PRESETS ? getQualityModeRatio(PRESETS[u]) : Math.max(1, Number(u) || 1);
  const settings = { ...UPSCALER_DEFAULTS };
  if (q.has('sharpness')) settings.sharpness = Number(q.get('sharpness'));
  if (q.has('accum')) settings.maxAccumulation = Number(q.get('accum'));
  return { mode, ratio, settings };
}

/** The render (G-buffer) size for a display size at `ratio` (the upscaler's rounding: floored). */
export const renderSize = (displayWidth: number, displayHeight: number, ratio: number) => getRenderResolution(displayWidth, displayHeight, ratio);

/**
 * The pages' reactive mask (D4202): `scale` x the reflection's share of the final colour (luma of
 * weight x specular over the final's) x how far the pixel moved (saturating at 1 px / frame). A
 * reflection does not move with its surface, so where the surface moves the upscaler's reprojection
 * puts the reflected image's history in the wrong place; at rest the gate is 0 and the reflections keep
 * their full history (their residual noise is what the accumulation is there to settle).
 */
export function reflectionReactive(c: { weight: N; specular: N; final: N; geometry: N }, motion: THREE.Texture, scale: number): N {
  const luma = (x: N) => x.dot(vec3(0.2126, 0.7152, 0.0722));
  const share: N = luma(c.weight.mul(c.specular)).div(luma(c.final.rgb).max(1e-4)).clamp(0, 1);
  const m: N = texture(motion);
  const px: N = m.xy.mul(vec2(m.size())).length();
  return c.geometry.select(share.mul(px.clamp(0, 1)).mul(scale), 0);
}

/** W131 (T7): what the upscaler is told about reflections in motion. */
export type ReflectionMotionMode = 'off' | 'velocity' | 'reactive';
export const REFLECTION_MOTION_MODES: Record<ReflectionMotionMode, string> = {
  off: 'Off (surface motion)', velocity: 'Motion vectors (virtual image)', reactive: 'Reactive (motions disagree)',
};
export interface ReflectionMotionOptions {
  mode: ReflectionMotionMode;
  /** 'reactive': the mask's scale (reactivity at a 1 px / frame disagreement on a pure reflection). Default 1. */
  reactive?: number;
  /** Perceptual roughness where the reflection's motion starts to fade (default 0.15) and where it is gone (0.4). */
  roughness?: readonly [number, number];
  /**
   * Where no ray hit (the probe / environment term): 'surface' (default) keeps the surface's motion there (a probe's
   * content is at the probe's proxy, not at a known distance); 'infinity' moves it as a point at infinity (right for a
   * distant environment only).
   */
  misses?: 'surface' | 'infinity';
}
/** W131: the pages' default, measured in docs/research/w131 (see D6140). */
export const DEFAULT_REFLECTION_MOTION: ReflectionMotionOptions = { mode: 'off', reactive: 1, roughness: [0.15, 0.4], misses: 'surface' };

/** `?reflMotion=off|velocity|reactive`, `?reflMotionK=` (the reactive scale), `?reflMotionRough=lo,hi`. */
export function reflectionMotionFromQuery(q: URLSearchParams): ReflectionMotionOptions {
  const o: ReflectionMotionOptions = { ...DEFAULT_REFLECTION_MOTION };
  const m = q.get('reflMotion');
  if (m && m in REFLECTION_MOTION_MODES) o.mode = m as ReflectionMotionMode;
  if (q.has('reflMotionK')) o.reactive = Number(q.get('reflMotionK'));
  const r = q.get('reflMotionRough')?.split(',').map(Number);
  if (r && r.length === 2 && r.every(Number.isFinite)) o.roughness = [r[0], r[1]];
  if (q.get('reflMotionMiss') === 'infinity') o.misses = 'infinity';
  return o;
}

/** The composite nodes the reflection motion reads (HybridReflections' `composite()`). */
export interface ReflectionMotionComposite { weight: N; lit: N; denoised: N; confidence: N; geometry: N; hitDistance: N; roughness: N }

export interface DisplayAAOptions {
  mode: AAMode;
  /** display / render per axis (1 = native). */
  ratio: number;
  /** Upscaler runtime settings over its defaults (UPSCALER_DEFAULTS on the pages). */
  settings?: { sharpness?: number; maxAccumulation?: number };
  displayWidth: number;
  displayHeight: number;
  /** The upscaler's own GPU timer (default true). W51: off on the bench / compare methods, where several renderers' timers
   *  on one GPU ran Metal out of query sample buffers and the upscaler then stopped presenting new frames. */
  gpuTiming?: boolean;
  /** The page's tone mapping + output encoding (applied after the upscaler for tone-mapped views). */
  tone: (c: N) => N;
}

/**
 * The G-buffer pieces the upscaler reads: uv-space motion (current - previous, y down) and the depth texture; the
 * last frame's contract camera (unjittered projection, view and last frame's) for the reflection motion (W131).
 */
interface GBufferLike {
  textures: { motion?: THREE.Texture; depth: THREE.DepthTexture };
  readonly frame?: { camera: { view: ArrayLike<number>; projection: ArrayLike<number>; prevView: ArrayLike<number>; prevProjection: ArrayLike<number> } } | null;
}

export class DisplayAA {
  readonly upscaler: Upscaler;
  readonly ratio: number;
  /** 1 while the page should output linear colour (upscaler mode and a tone-mapped view). */
  readonly linear = uniform(0);
  /** Set by the page per view: true when the view is a tone-mapped image (final, raw, ...). */
  toneView = true;
  displayWidth: number;
  displayHeight: number;
  renderWidth: number;
  renderHeight: number;
  private modeValue: AAMode;
  private readonly taa: TemporalAA;
  /** The display pipeline's target in 'upscaler' / 'off' at ratio > 1 (render size). */
  private readonly input: THREE.RenderTarget;
  /** TemporalAA's resolve at ratio > 1, stretched to the canvas. */
  private readonly taaOut: THREE.RenderTarget;
  /** The G-buffer motion converted to the upscaler's convention (NDC current - previous, y up). */
  private readonly velocity: THREE.RenderTarget;
  private readonly velocityQuad: THREE.QuadMesh;
  private readonly reactiveRT: THREE.RenderTarget;
  private readonly reactiveMaterial = new THREE.NodeMaterial();
  private readonly reactiveQuad: THREE.QuadMesh;
  private hasReactive = false;
  private pageReactive: N | null = null;
  // W131 (T7): the reflection's motion (setReflectionMotion)
  private readonly velocityMaterial = new THREE.NodeMaterial();
  private readonly surfaceVelocity: N;
  private reflection: { c: ReflectionMotionComposite; o: ReflectionMotionOptions } | null = null;
  /** The contract's unjittered inverse projection and last frame's view-projection x this frame's inverse view. */
  private readonly uInverseProjection = uniform(new THREE.Matrix4());
  private readonly uPrevFromView = uniform(new THREE.Matrix4());
  private readonly m4 = [new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Matrix4()];
  /** 1: reproject the surface point instead of the virtual one (a check: the velocity then equals the camera's motion vectors). */
  readonly reflectionSurfaceOnly = uniform(0);
  /** Upscaler output -> canvas (tone-mapped when `linear`); and a plain stretch of a render-size image. */
  private readonly present: THREE.RenderPipeline;
  private readonly presentNode: N;
  private readonly stretch: THREE.RenderPipeline;
  private readonly stretchNode: N;
  private tone: (c: N) => N;
  private pendingReset = true;

  constructor(private readonly renderer: THREE.WebGPURenderer, private readonly gbuffer: GBufferLike, o: DisplayAAOptions) {
    this.modeValue = o.mode;
    this.ratio = o.ratio;
    this.tone = o.tone;
    this.displayWidth = o.displayWidth; this.displayHeight = o.displayHeight;
    const r = getRenderResolution(o.displayWidth, o.displayHeight, o.ratio);
    this.renderWidth = r.width; this.renderHeight = r.height;
    const rt = (w: number, h: number, format: THREE.PixelFormat = THREE.RGBAFormat, filter: THREE.MagnificationTextureFilter = THREE.LinearFilter) => {
      const t = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, format, depthBuffer: false });
      t.texture.minFilter = t.texture.magFilter = filter;
      t.texture.generateMipmaps = false;
      return t;
    };
    const { renderWidth: rw, renderHeight: rh } = this;
    this.input = rt(rw, rh);
    this.input.texture.name = 'aa input';
    this.taaOut = rt(rw, rh);
    this.velocity = rt(rw, rh, THREE.RGFormat, THREE.NearestFilter);
    this.velocity.texture.name = 'aa velocity (ndc)';
    this.reactiveRT = rt(rw, rh, THREE.RedFormat, THREE.NearestFilter);
    this.reactiveRT.texture.name = 'aa reactive';
    this.taa = new TemporalAA(renderer, gbuffer.textures.motion!, rw, rh);

    // ndc = uv x (2, -2) (D401: the G-buffer's motion is uv-space, y down)
    this.surfaceVelocity = (texture(gbuffer.textures.motion!) as N).xy.mul(vec2(2, -2));
    this.velocityMaterial.fragmentNode = vec4(this.surfaceVelocity, 0, 1);
    this.velocityQuad = new THREE.QuadMesh(this.velocityMaterial);
    this.reactiveQuad = new THREE.QuadMesh(this.reactiveMaterial);

    this.upscaler = new Upscaler({ renderer, gpuTiming: o.gpuTiming ?? true });
    Object.assign(this.upscaler.settings, o.settings ?? {});
    this.configure();

    this.present = new THREE.RenderPipeline(renderer);
    this.present.outputColorTransform = false;
    this.presentNode = texture(this.upscaler.outputTexture);
    this.buildPresent();
    this.stretch = new THREE.RenderPipeline(renderer);
    this.stretch.outputColorTransform = false;
    this.stretchNode = texture(this.input.texture);
    this.stretch.outputNode = vec4(this.stretchNode.rgb, 1);
  }

  private configure() {
    this.upscaler.configure({ displayWidth: this.displayWidth, displayHeight: this.displayHeight, renderWidth: this.renderWidth, renderHeight: this.renderHeight, path: 'temporal' });
    this.pendingReset = true;
  }

  private buildPresent() {
    const c: N = this.presentNode;
    this.present.outputNode = vec4((this.linear as N).equal(1).select(this.tone(c.rgb), c.rgb), 1);
    this.present.needsUpdate = true;
  }

  async init() { await this.upscaler.init(); }

  get mode() { return this.modeValue; }
  set mode(m: AAMode) {
    if (m === this.modeValue) return;
    this.modeValue = m;
    this.reset();
  }

  /** Tone mapping changed (showcase's selector): the upscaled image is tone-mapped with this. */
  setTone(tone: (c: N) => N) { this.tone = tone; this.buildPresent(); }

  /** A node (red = reactivity in [0, 1]) rendered at the render size, or null for none. */
  setReactive(node: N | null) {
    this.pageReactive = node;
    this.buildReactive();
  }

  private buildReactive() {
    const r = this.reflection?.o.mode === 'reactive' ? this.reflectionNodes(this.reflection.c, this.reflection.o).reactive : null;
    const node: N = this.pageReactive && r ? max(this.pageReactive, r) : this.pageReactive ?? r;
    this.hasReactive = !!node;
    if (node) { this.reactiveMaterial.fragmentNode = vec4(node, 0, 0, 1); this.reactiveMaterial.needsUpdate = true; }
  }

  /**
   * W131 (T7, D6140): tell the upscaler how reflections move. `c`: the page's composite (rebuilt composites call this
   * again); null or mode 'off': the surface's motion vectors only (as before W131).
   */
  setReflectionMotion(c: ReflectionMotionComposite | null, o: ReflectionMotionOptions) {
    const was = this.reflectionMotion;
    this.reflection = c && o.mode !== 'off' ? { c, o } : null;
    const v = this.reflection?.o.mode === 'velocity' ? this.reflectionNodes(c!, o).velocity : this.surfaceVelocity;
    this.velocityMaterial.fragmentNode = vec4(v, 0, 1);
    this.velocityMaterial.needsUpdate = true;
    this.buildReactive();
    if (this.reflectionMotion !== was) this.pendingReset = true;
  }

  get reflectionMotion(): ReflectionMotionMode { return this.reflection?.o.mode ?? 'off'; }

  /**
   * The virtual image's motion: the point at the hit distance behind the surface along the view ray (a miss: the
   * direction, a point at infinity) through last frame's view-projection; NDC current - previous like the upscaler's
   * velocity. Blended by the reflection's share of the pixel (from texture reads: weight x the denoised signal against
   * three's lit image), the hit's confidence and a roughness fade (rough reflections are blurred and their hit distance
   * is noise); misses keep the surface's motion unless `misses: 'infinity'`. Camera motion only: a moving reflector or
   * reflected object is not followed (FFX's hit reprojection neither). Planar-mirror geometry: on curved reflectors the
   * virtual image is not at the hit distance along the view ray.
   */
  private reflectionNodes(c: ReflectionMotionComposite, o: ReflectionMotionOptions) {
    const at: N = uv();
    const depth: N = (texture(this.gbuffer.textures.depth, at) as N).x;
    const vp: N = (getViewPosition as N)(at, depth, this.uInverseProjection).toVar();
    const d: N = vp.length().max(1e-6);
    const dir: N = vp.div(d);
    const t: N = float(c.hitDistance);
    const surfaceOnly: N = (this.reflectionSurfaceOnly as N).equal(1);
    const point: N = surfaceOnly.select(vec4(vp, 1), t.greaterThan(0).select(vec4(dir.mul(d.add(t)), 1), vec4(dir, 0)));
    const clip: N = (this.uPrevFromView as N).mul(point).toVar();
    const ndc: N = vec2(at.x.mul(2).sub(1), at.y.mul(-2).add(1));
    const reflection: N = ndc.sub(clip.xy.div(clip.w.max(1e-6)));
    const luma = (x: N) => x.dot(vec3(0.2126, 0.7152, 0.0722));
    // the reflection's share of the pixel from texture reads only (the composite's own final / specular / SSR weight
    // re-run its probe lookups: ~ the composite's cost again): the hit's specular (weight x the denoised signal) over
    // itself plus three's lit image (its diffuse and its probe / environment specular, which the hit replaces)
    const spec: N = luma(c.weight.mul(c.denoised));
    const share: N = surfaceOnly.select(1, spec.div(spec.add(luma(c.lit)).max(1e-4)).mul(2).clamp(0, 1));
    const [r0, r1] = o.roughness ?? DEFAULT_REFLECTION_MOTION.roughness!;
    const fade: N = surfaceOnly.select(1, float(1).sub(smoothstep(r0, r1, float(c.roughness))));
    // the hit's share of the reflection (the tracer's confidence); misses per `o.misses`
    const hitShare: N = surfaceOnly.select(1, t.greaterThan(0).select(float(c.confidence).clamp(0, 1), o.misses === 'infinity' ? 1 : 0));
    const w: N = c.geometry.and(clip.w.greaterThan(1e-6)).select(share.mul(fade).mul(hitShare), 0).toVar();
    const velocity: N = mix(this.surfaceVelocity, reflection, w);
    const m: N = texture(this.gbuffer.textures.motion!);
    const px: N = reflection.sub(this.surfaceVelocity).mul(vec2(m.size()).mul(0.5)).length(); // NDC -> px
    const reactive: N = w.mul(px.clamp(0, 1)).mul(o.reactive ?? 1);
    return { velocity, reactive };
  }

  /**
   * GPU ms of the upscaler's motion inputs: the velocity pass (the NDC conversion, plus the reflection motion when on)
   * and the reactive pass when there is one, the mean of `n` renders (three's render timestamps; null without
   * 'timestamp-query' / `trackTimestamp`). Each render is resolved on its own: W133 found that n renders queued back
   * to back overlap on the GPU, so the sum of their timestamp spans grows faster than n (velocity at 1080p read
   * 0.14 / 0.53 / 2.1 ms per render at n = 1 / 10 / 100: W131's +1.9-2.7 ms; the frame-level cost is +0.07 ms).
   */
  async timeMotionInputs(n = 50): Promise<number | null> {
    const r = this.renderer;
    if (this.reflection) this.updateReflectionCamera();
    await r.resolveTimestampsAsync(THREE.TimestampQuery.RENDER);
    const prev = r.getRenderTarget();
    let sum = 0, count = 0;
    for (let i = 0; i < n; i++) {
      r.setRenderTarget(this.velocity); this.velocityQuad.render(r);
      if (this.hasReactive) { r.setRenderTarget(this.reactiveRT); this.reactiveQuad.render(r); }
      await (r.backend as N).device.queue.onSubmittedWorkDone();
      const ms = await r.resolveTimestampsAsync(THREE.TimestampQuery.RENDER);
      if (typeof ms === 'number' && ms > 0) { sum += ms; count++; }
    }
    r.setRenderTarget(prev);
    return count ? sum / count : null;
  }

  /** The upscaler's motion input of the last frame (NDC, current - previous), for checks. */
  get velocityTexture(): THREE.Texture { return this.velocity.texture; }

  /** The contract camera of the frame the G-buffer rendered last -> the reflection motion's matrices. */
  private updateReflectionCamera() {
    const cam = this.gbuffer.frame?.camera;
    if (!cam) return;
    const [a, b, c] = this.m4;
    this.uInverseProjection.value.fromArray(cam.projection as number[]).invert();
    a.fromArray(cam.prevProjection as number[]); b.fromArray(cam.prevView as number[]); c.fromArray(cam.view as number[]).invert();
    this.uPrevFromView.value.multiplyMatrices(a, b).multiply(c);
  }

  /** Display size changed: returns the new render size (the G-buffer's). */
  setSize(displayWidth: number, displayHeight: number) {
    this.displayWidth = displayWidth; this.displayHeight = displayHeight;
    const r = getRenderResolution(displayWidth, displayHeight, this.ratio);
    this.renderWidth = r.width; this.renderHeight = r.height;
    for (const t of [this.input, this.taaOut, this.velocity, this.reactiveRT]) t.setSize(r.width, r.height);
    this.taa.setSize(r.width, r.height);
    this.configure();
    return r;
  }

  /** Drop the history (camera cut, scene switch, view change). */
  reset() { this.taa.reset(); this.pendingReset = true; }

  /** Where the page's display pipeline renders this frame (null: the canvas). */
  get target(): THREE.RenderTarget | null {
    if (this.modeValue === 'taa') return this.taa.input;
    return this.modeValue === 'upscaler' || this.ratio > 1 ? this.input : null;
  }

  /** Apply this mode's jitter to `camera`; returns what `FrameGBuffer.render` / `ssr.render` take (D405). */
  begin(camera: THREE.PerspectiveCamera): { jitter?: readonly [number, number]; projection?: ArrayLike<number> } {
    this.linear.value = this.modeValue === 'upscaler' && this.toneView ? 1 : 0;
    if (this.modeValue === 'taa') { this.taa.enabled = true; return this.taa.jitter(camera, this.renderWidth, this.renderHeight); }
    if (this.modeValue !== 'upscaler') return {};
    this.upscaler.beginFrame(camera);
    const j = this.upscaler.jitter;
    return { jitter: [j.x, j.y], projection: this.upscaler.unjitteredProjectionMatrix.elements.slice() };
  }

  /** Undo `begin()` (the controls and the composite's matrices see the plain camera). */
  end(camera: THREE.PerspectiveCamera) {
    if (this.modeValue === 'taa') this.taa.restore(camera);
    else if (this.modeValue === 'upscaler') this.upscaler.endFrame(camera);
  }

  /** After the display pipeline rendered into `target`: resolve / upscale and present to the canvas. */
  resolve(camera: THREE.PerspectiveCamera, deltaTime = 1 / 60) {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    if (this.modeValue === 'taa') {
      this.taa.resolve(this.ratio > 1 ? this.taaOut : null);
      if (this.ratio > 1) this.blit(this.taaOut.texture);
    } else if (this.modeValue === 'upscaler') {
      if (this.reflection) this.updateReflectionCamera();
      r.setRenderTarget(this.velocity); this.velocityQuad.render(r);
      if (this.hasReactive) { r.setRenderTarget(this.reactiveRT); this.reactiveQuad.render(r); }
      r.setRenderTarget(prev);
      this.upscaler.dispatch({
        color: this.input.texture, depth: this.gbuffer.textures.depth, velocity: this.velocity.texture,
        reactive: this.hasReactive ? this.reactiveRT.texture : undefined, deltaTime, reset: this.pendingReset,
      }, camera);
      this.pendingReset = false;
      this.presentNode.value = this.upscaler.outputTexture; // reallocated by configure()
      r.setRenderTarget(null);
      this.present.render();
    } else if (this.ratio > 1) this.blit(this.input.texture);
    r.setRenderTarget(prev);
  }

  /** A render-size display image stretched (bilinear) to the canvas: 'taa' / 'off' at ratio > 1. */
  private blit(t: THREE.Texture) {
    this.stretchNode.value = t;
    this.renderer.setRenderTarget(null);
    this.stretch.render();
  }

  /** The upscaler's per-pass GPU ms of the latest timed frame (empty without timestamp-query). */
  get timings(): ReadonlyMap<string, number> { return this.upscaler.gpuTimings; }

  dispose() {
    for (const t of [this.input, this.taaOut, this.velocity, this.reactiveRT]) t.dispose();
    this.taa.dispose();
    this.upscaler.dispose();
  }
}
