// W123 (T72): temporal anti-aliasing (and optional upscaling) after the composite, for `Reflections`, through
// @pmndrs/upscaler (an optional peer, imported on demand; its types stay out of this package's). The wiring is the
// examples' `DisplayAA` (examples/shared/antialias.ts, W36) in its 'upscaler' mode, without the pages' debug paths:
//
//   begin(camera)   the upscaler's sub-pixel jitter on the camera; returns `{ jitter, projection }` for `ssr.render`
//                   (the G-buffer rasterises jittered, its motion and the contract's projection stay unjittered, D405)
//   end(camera)     the camera back to its own projection
//   target          where the composite renders (linear, render size)
//   resolve(..)     G-buffer motion -> the upscaler's NDC velocity, dispatch, then present: tone mapping and the output
//                   colour space are the renderer's (a RenderPipeline with its output colour transform)
//
// Settings: D4201's (RCAS off, 128-frame history), the pages' measured defaults.
import * as THREE from 'three/webgpu';
import { texture, vec2, vec4 } from 'three/tsl';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;

type JitterableCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;

/** The parts of @pmndrs/upscaler's `Upscaler` used here. */
interface UpscalerLike {
  readonly settings: { sharpness: number; maxAccumulation: number };
  readonly unjitteredProjectionMatrix: THREE.Matrix4;
  readonly jitter: { x: number; y: number };
  readonly jitterPhaseCount: number;
  readonly outputTexture: THREE.Texture;
  readonly gpuTimings: ReadonlyMap<string, number>;
  init(): Promise<void>;
  configure(config: { displayWidth: number; displayHeight: number; renderWidth: number; renderHeight: number; path: 'temporal' }): void;
  beginFrame(camera: JitterableCamera): void;
  endFrame(camera: JitterableCamera): void;
  dispatch(inputs: { color: THREE.Texture; depth: THREE.Texture; velocity: THREE.Texture; deltaTime: number; reset: boolean }, camera: JitterableCamera): void;
  dispose(): void;
}
export interface UpscalerModule {
  Upscaler: (new (options: { renderer: THREE.WebGPURenderer; gpuTiming?: boolean }) => UpscalerLike) & { isSupported?(device: GPUDevice): boolean };
}

/** `Reflections`' `antialias` option in object form. */
export interface ReflectionsUpscalerOptions {
  /**
   * Display size / render size per axis. 1 (default): temporal anti-aliasing at the display size. Above 1 the G-buffer,
   * the trace and the denoiser run at the smaller render size and the upscaler rebuilds the display size (1.5: 44 % of
   * the pixels).
   */
  ratio?: number;
  /** The upscaler's RCAS sharpening, 0..1. Default 0 (off): sharpening each jitter phase's edge differently flickers at rest (D4201). */
  sharpness?: number;
  /** Frames of history the upscaler accumulates at most. Default 128 (its own 24 leaves the reflections' residual noise, D4201). */
  maxAccumulation?: number;
}

/** The upscaler's settings in `Reflections` (examples' `UPSCALER_DEFAULTS`, D4201). */
export const REFLECTIONS_UPSCALER_DEFAULTS = { ratio: 1, sharpness: 0, maxAccumulation: 128 } as const;

let loaded: Promise<UpscalerModule | null> | null = null;
/** Import @pmndrs/upscaler once; null when it is not installed (or a bundler stood an empty module in for it). */
export function loadUpscaler(): Promise<UpscalerModule | null> {
  // its own try / catch, like core's raytracer import: webpack reports a missing optional peer as a warning, not an error
  loaded ??= (async () => {
    try {
      const m = (await import('@pmndrs/upscaler')) as unknown as UpscalerModule;
      return typeof m?.Upscaler === 'function' ? m : null;
    } catch { return null; }
  })();
  return loaded;
}

/** The render size for a display size at `ratio` (floored, at least 1; the upscaler's own rounding). */
export function upscalerRenderSize(displayWidth: number, displayHeight: number, ratio: number) {
  return { width: Math.max(1, Math.floor(displayWidth / ratio)), height: Math.max(1, Math.floor(displayHeight / ratio)) };
}

/** G-buffer pieces the upscaler reads: uv-space motion (current - previous, y down) and the depth texture. */
interface GBufferLike { textures: { motion?: THREE.Texture; depth: THREE.DepthTexture }; setSize(width: number, height: number): void; readonly width: number; readonly height: number }

export class ReflectionsUpscaler {
  readonly upscaler: UpscalerLike;
  readonly ratio: number;
  displayWidth = 0;
  displayHeight = 0;
  renderWidth = 0;
  renderHeight = 0;
  /** The composite renders here (linear, render size). */
  readonly target: THREE.RenderTarget;
  private readonly velocity: THREE.RenderTarget;
  private readonly velocityQuad: THREE.QuadMesh;
  private readonly present: THREE.RenderPipeline;
  private readonly presentNode: N;
  private pendingReset = true;
  private last = 0;

  private constructor(private readonly renderer: THREE.WebGPURenderer, private readonly gbuffer: GBufferLike, module: UpscalerModule, options: ReflectionsUpscalerOptions) {
    this.ratio = Math.max(1, options.ratio ?? REFLECTIONS_UPSCALER_DEFAULTS.ratio);
    const rt = (format: THREE.PixelFormat, filter: THREE.MagnificationTextureFilter, name: string) => {
      const t = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, format, depthBuffer: false });
      t.texture.minFilter = t.texture.magFilter = filter;
      t.texture.generateMipmaps = false;
      t.texture.name = name;
      return t;
    };
    this.target = rt(THREE.RGBAFormat, THREE.LinearFilter, 'Reflections antialias input');
    this.velocity = rt(THREE.RGFormat, THREE.NearestFilter, 'Reflections antialias velocity (ndc)');
    // ndc = uv x (2, -2) (D401: the G-buffer's motion is uv-space, y down)
    const vm = new THREE.NodeMaterial();
    vm.fragmentNode = vec4((texture(gbuffer.textures.motion!) as N).xy.mul(vec2(2, -2)), 0, 1);
    this.velocityQuad = new THREE.QuadMesh(vm);
    this.upscaler = new module.Upscaler({ renderer, gpuTiming: false });
    Object.assign(this.upscaler.settings, {
      sharpness: options.sharpness ?? REFLECTIONS_UPSCALER_DEFAULTS.sharpness,
      maxAccumulation: options.maxAccumulation ?? REFLECTIONS_UPSCALER_DEFAULTS.maxAccumulation,
    });
    // the upscaled image -> the current target, with the renderer's tone mapping and output colour space
    this.present = new THREE.RenderPipeline(renderer);
    this.presentNode = texture(new THREE.Texture());
    this.present.outputNode = vec4((this.presentNode as N).rgb, 1);
  }

  /**
   * The upscaler module when it can run on this renderer: null (no warning here) when the peer is not installed or the
   * device lacks what it needs. Call before building the G-buffer: above ratio 1 the G-buffer takes a fixed size.
   */
  static async available(renderer: THREE.WebGPURenderer): Promise<UpscalerModule | null> {
    const module = await loadUpscaler();
    if (!module) return null;
    const device = (renderer.backend as unknown as { device?: GPUDevice }).device;
    if (device && module.Upscaler.isSupported && !module.Upscaler.isSupported(device)) return null;
    return module;
  }

  static async create(renderer: THREE.WebGPURenderer, gbuffer: GBufferLike, module: UpscalerModule, options: ReflectionsUpscalerOptions = {}): Promise<ReflectionsUpscaler> {
    const aa = new ReflectionsUpscaler(renderer, gbuffer, module, options);
    await aa.upscaler.init();
    aa.fit();
    return aa;
  }

  /**
   * Follow the drawing buffer's size: the targets, the upscaler and (above ratio 1) the G-buffer. Returns true when
   * it changed (the caller resets the reflections' history).
   */
  fit(): boolean {
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    if (size.x === this.displayWidth && size.y === this.displayHeight) return false;
    this.displayWidth = size.x; this.displayHeight = size.y;
    const r = upscalerRenderSize(size.x, size.y, this.ratio);
    this.renderWidth = r.width; this.renderHeight = r.height;
    this.target.setSize(r.width, r.height);
    this.renderer.initRenderTarget(this.target); // a GPU texture now: hitColor 'final' copies it before the next composite
    this.velocity.setSize(r.width, r.height);
    if (this.ratio > 1) this.gbuffer.setSize(r.width, r.height);
    this.upscaler.configure({ displayWidth: size.x, displayHeight: size.y, renderWidth: r.width, renderHeight: r.height, path: 'temporal' });
    this.pendingReset = true;
    return true;
  }

  /** Drop the accumulated history (camera cut, scene change). */
  reset() { this.pendingReset = true; }

  /** Jitter `camera` for this frame; returns what `ssr.render` takes. */
  begin(camera: THREE.Camera): { jitter: readonly [number, number]; projection: ArrayLike<number> } {
    this.upscaler.beginFrame(camera as JitterableCamera);
    const j = this.upscaler.jitter;
    return { jitter: [j.x, j.y], projection: this.upscaler.unjitteredProjectionMatrix.elements.slice() };
  }

  end(camera: THREE.Camera) { this.upscaler.endFrame(camera as JitterableCamera); }

  /** After the composite rendered into `target`: upscale and present to `output` (null: the canvas). */
  resolve(camera: THREE.Camera, output: THREE.RenderTarget | null) {
    const r = this.renderer;
    const now = performance.now();
    const deltaTime = this.last ? Math.min((now - this.last) / 1000, 0.1) : 1 / 60;
    this.last = now;
    r.setRenderTarget(this.velocity);
    this.velocityQuad.render(r);
    this.upscaler.dispatch({
      color: this.target.texture, depth: this.gbuffer.textures.depth, velocity: this.velocity.texture, deltaTime, reset: this.pendingReset,
    }, camera as JitterableCamera);
    this.pendingReset = false;
    this.presentNode.value = this.upscaler.outputTexture; // reallocated by configure()
    r.setRenderTarget(output);
    this.present.render();
  }

  /** The upscaler's jitter period in frames (8 at ratio 1). */
  get jitterPhases() { return this.upscaler.jitterPhaseCount; }

  dispose() {
    this.target.dispose();
    this.velocity.dispose();
    (this.velocityQuad.material as THREE.Material).dispose();
    this.present.dispose();
    this.upscaler.dispose();
  }
}
