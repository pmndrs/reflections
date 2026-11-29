// W132 (T31, D6161): the clear coat as a frame of its own, for a second screen-space / ray-traced pass along the coat's
// lobe. The tracer reads a pixel's normal and roughness from the frame; this writes one rgba16float texture whose xyz
// is the coat's world normal (the contract's `clearcoat.ba`, octahedral) and w its perceptual roughness where the
// pixel has a coat (factor > 0) at most `maxRoughness`, else the frame's own normal and roughness 1 (above any
// tracer threshold: classify gives those pixels no ray). Everything else is the frame's, so a tracer created for it
// runs unchanged; its hits read the hit pixel's roughness from this texture too (1 off the coat), so it is meant to
// run with `hitShading: 'off'` (the hit colour as the frame shows it, D6161).
import type { FrameInputs } from './contract';

export interface ClearcoatFrame {
  /**
   * Record the coat frame's normal / roughness texture into `cmd` and return `frame` with it as `normal` and
   * `roughness` (channel 3, perceptual; unpack conventions identity). Null when `frame` has no `clearcoat`.
   */
  build(cmd: GPUCommandEncoder, frame: FrameInputs, options?: ClearcoatFrameBuildOptions): FrameInputs | null;
  /** The texture the last `build()` wrote (null before the first). */
  readonly texture: GPUTexture | null;
  destroy(): void;
}

export interface ClearcoatFrameBuildOptions {
  /** Coats rougher than this (perceptual) get no ray. Default 1 (every coat). */
  maxRoughness?: number;
  /**
   * The `clearcoat` texture holds the coat's world normal, octahedral, in ba (three's FrameGBuffer since W132). False:
   * the coat takes the frame's normal. Default true.
   */
  coatNormal?: boolean;
}

export interface ClearcoatFrameOptions {
  /** Pass timestamp writes for the build (one compute pass). */
  timestampWrites?: () => GPUComputePassTimestampWrites | undefined;
}

const WGSL = /* wgsl */ `
struct Params { unpackMul: vec3f, maxRoughness: f32, unpackAdd: vec3f, coatNormal: u32, perceptual: u32, _p0: u32, _p1: u32, _p2: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var t_clearcoat: texture_2d<f32>;
@group(0) @binding(4) var o_coat: texture_storage_2d<rgba16float, write>;
fn octDecode(e: vec2f) -> vec3f {
  let z = 1.0 - abs(e.x) - abs(e.y);
  let t = max(-z, 0.0);
  return normalize(vec3f(e.x + select(t, -t, e.x >= 0.0), e.y + select(t, -t, e.y >= 0.0), z));
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(o_coat))) { return; }
  let p = vec2i(id.xy);
  let cc = textureLoad(t_clearcoat, p, 0);
  let base = normalize(P.unpackMul * textureLoad(t_normal, p, 0).xyz + P.unpackAdd);
  var n = base;
  var r = 1.0;
  if (cc.x > 0.0 && cc.y <= P.maxRoughness) {
    if (P.coatNormal != 0u) { n = octDecode(cc.zw); }
    // the tracer reads the frame's convention: perceptual, or alpha = perceptual^2
    r = select(cc.y * cc.y, cc.y, P.perceptual != 0u);
  }
  textureStore(o_coat, p, vec4f(n, r));
}
`;

export function createClearcoatFrame(device: GPUDevice, options: ClearcoatFrameOptions = {}): ClearcoatFrame {
  const C = GPUShaderStage.COMPUTE;
  const layout = device.createBindGroupLayout({
    label: 'clear coat frame',
    entries: [
      { binding: 0, visibility: C, buffer: { type: 'uniform' } },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  });
  const pipeline = device.createComputePipeline({
    label: 'clear coat frame',
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    compute: { module: device.createShaderModule({ label: 'clear coat frame', code: WGSL }), entryPoint: 'main' },
  });
  const params = device.createBuffer({ label: 'clear coat frame params', size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  let texture: GPUTexture | null = null;
  return {
    get texture() { return texture; },
    build(cmd, frame, opts = {}) {
      const t = frame.textures;
      if (!t.clearcoat) return null;
      if (!texture || texture.width !== frame.width || texture.height !== frame.height) {
        texture?.destroy();
        texture = device.createTexture({
          label: 'clear coat frame normal / roughness', size: [frame.width, frame.height], format: 'rgba16float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        });
      }
      const c = frame.conventions;
      const u = new ArrayBuffer(48);
      const f = new Float32Array(u), w = new Uint32Array(u);
      const mul = c.normalUnpackMul, add = c.normalUnpackAdd;
      f[0] = mul; f[1] = mul; f[2] = mul; f[3] = opts.maxRoughness ?? 1;
      f[4] = add; f[5] = add; f[6] = add; w[7] = (opts.coatNormal ?? true) ? 1 : 0;
      w[8] = c.roughnessIsPerceptual ? 1 : 0;
      device.queue.writeBuffer(params, 0, u);
      const pass = cmd.beginComputePass({ label: 'clear coat frame', timestampWrites: options.timestampWrites?.() });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: params } },
          { binding: 1, resource: t.normal.createView() },
          { binding: 3, resource: t.clearcoat.createView() },
          { binding: 4, resource: texture.createView() },
        ],
      }));
      pass.dispatchWorkgroups(Math.ceil(frame.width / 8), Math.ceil(frame.height / 8));
      pass.end();
      return {
        ...frame,
        textures: { ...t, normal: texture, roughness: { texture, channel: 3 } },
        conventions: { ...c, normalUnpackMul: 1, normalUnpackAdd: 0 },
      };
    },
    destroy() { texture?.destroy(); texture = null; params.destroy(); },
  };
}
