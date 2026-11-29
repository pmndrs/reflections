// W128 (T46): GPU ms per stage of one frame, render loop stopped. Each stage runs, the queue drains, and three's render-pass
// timestamps since the previous stage are resolved (the renderer must be built with `trackTimestamp: true`, the pages'
// `?gpuTime`), so the G-buffer, the hybrid's signal pass and the composite get their own numbers; a stage's own pass timers
// (core's `readTimings()`, the denoiser's, the upscaler's) are read after it. Medians (and p10 / p90) over `n` frames after
// three warm-up frames. The awaits between stages add CPU gaps, not GPU time: only use these to split a frame, not to time it.
import * as THREE from 'three/webgpu';
import { getGPUTexture, type HybridReflections, type ScreenSpaceReflectionsPass } from '@pmndrs/reflections/three';

export interface FrameStage {
  name: string;
  run(): void;
  /** The stage's own pass timers, read after its work drained (keys other than 'total' are reported as `name: key`). */
  timings?(): Promise<ReadonlyMap<string, number> | null | undefined> | ReadonlyMap<string, number> | null | undefined;
}

export interface StageTimes {
  frames: number;
  /** Per key: median, p10, p90 (ms). `<stage>` = three's render passes in that stage; `<stage>: <pass>` = its own timers. */
  ms: Record<string, { med: number; p10: number; p90: number }>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;

export async function stageTimes(renderer: THREE.WebGPURenderer, device: GPUDevice, stages: readonly FrameStage[], n = 30): Promise<StageTimes | null> {
  const backend = (renderer as N).backend;
  if (!backend.trackTimestamp) return null;
  const pool = () => backend.timestampQueryPool?.render;
  const per: Record<string, number[]> = {};
  const push = (k: string, v: unknown) => { if (typeof v === 'number' && Number.isFinite(v)) (per[k] ??= []).push(v); };
  await device.queue.onSubmittedWorkDone();
  await renderer.resolveTimestampsAsync(THREE.TimestampQuery.RENDER);
  for (let i = 0; i < n + 3; i++) {
    for (const s of stages) {
      s.run();
      await device.queue.onSubmittedWorkDone();
      // three returns its last value when nothing was recorded since the last resolve: a stage without a three pass is 0
      const recorded = (pool()?.currentQueryIndex ?? 0) > 0;
      const ms = recorded ? await renderer.resolveTimestampsAsync(THREE.TimestampQuery.RENDER) : 0;
      const own = await s.timings?.();
      if (i < 3) continue;
      if (recorded) push(s.name, ms);
      if (own) for (const [k, v] of own) if (k !== 'total') push(`${s.name}: ${k}`, v);
    }
  }
  return { frames: n, ms: Object.fromEntries(Object.entries(per).map(([k, v]) => [k, spread(v)])) };
}

const quantile = (a: number[], f: number) => { const s = [...a].sort((x, y) => x - y); return Number(s[Math.min(s.length - 1, Math.floor(s.length * f))].toFixed(4)); };
const spread = (v: number[]) => ({ med: quantile(v, 0.5), p10: quantile(v, 0.1), p90: quantile(v, 0.9) });

/**
 * W128 (T46): GPU ms of `copyTextureToTexture` from each of `sources` into a scratch texture of its size and format, the
 * copies the three adapter made per frame before core took its output textures. Copies are not passes, so they have no
 * timestamps: a one-thread compute pass that reads every source ends first (it waits for their last writer), then the
 * copies, then one that reads every copy (it waits for them); the span between the two passes' end timestamps is the
 * copies' time. (Empty passes around the copies read 0 on Metal: nothing orders them after the blits.) Median of `n`.
 */
export async function copyTimes(device: GPUDevice, sources: readonly GPUTexture[], n = 30): Promise<{ med: number; p10: number; p90: number; bytes: number } | null> {
  if (!device.features.has('timestamp-query') || !sources.length) return null;
  const module = device.createShaderModule({
    label: 'w128 copy probe',
    code: `@group(0) @binding(0) var<storage, read_write> sink: array<f32>;\n${sources.map((_, i) => `@group(0) @binding(${i + 1}) var t${i}: texture_2d<f32>;`).join('\n')}
@compute @workgroup_size(1) fn main() { var s = 0.0; ${sources.map((_, i) => `s += textureLoad(t${i}, vec2i(0), 0).x;`).join(' ')} sink[0] = s; }`,
  });
  const pipe = device.createComputePipeline({ label: 'w128 copy probe', layout: 'auto', compute: { module, entryPoint: 'main' } });
  const sink = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
  const dests = sources.map((s) => device.createTexture({ label: 'w128 copy scratch', size: [s.width, s.height], format: s.format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING }));
  const group = (ts: readonly GPUTexture[]) => device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: sink } }, ...ts.map((t, i) => ({ binding: i + 1, resource: t.createView() }))] });
  const before = group(sources), after = group(dests);
  const qs = device.createQuerySet({ type: 'timestamp', count: 2 });
  const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const v: number[] = [];
  try {
    for (let i = 0; i < n + 3; i++) {
      const cmd = device.createCommandEncoder({ label: 'w128 copy timing' });
      const probe = (g: GPUBindGroup, index: number) => {
        const p = cmd.beginComputePass({ timestampWrites: { querySet: qs, endOfPassWriteIndex: index } });
        p.setPipeline(pipe); p.setBindGroup(0, g); p.dispatchWorkgroups(1); p.end();
      };
      probe(before, 0);
      sources.forEach((s, j) => cmd.copyTextureToTexture({ texture: s }, { texture: dests[j] }, [s.width, s.height]));
      probe(after, 1);
      cmd.resolveQuerySet(qs, 0, 2, resolve, 0);
      cmd.copyBufferToBuffer(resolve, 0, read, 0, 16);
      device.queue.submit([cmd.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const t = new BigInt64Array(read.getMappedRange());
      const ms = Number(t[1] - t[0]) / 1e6;
      read.unmap();
      if (i >= 3) v.push(ms);
    }
  } finally {
    for (const t of dests) t.destroy();
    for (const b of [sink, resolve, read]) b.destroy();
    qs.destroy();
  }
  const bpp = (f: GPUTextureFormat) => (f.startsWith('rgba32') ? 16 : f.startsWith('rgba16') || f.startsWith('rg32') ? 8 : f.startsWith('rgba8') || f.startsWith('r32') || f.startsWith('rg16') ? 4 : f.startsWith('r16') ? 2 : 1);
  return { ...spread(v), bytes: sources.reduce((a, s) => a + s.width * s.height * bpp(s.format), 0) };
}

/**
 * W128 (T46): the three adapter's per-frame copies as they were before core wrote into three's textures, timed alone
 * (`copyTimes`): the tracer's radiance, hit distance and confidence ('outputs'), the traced pass's source ('source', with
 * ray tracing), and the denoiser's output ('denoised', a copy of the same size and format).
 */
export async function adapterCopyTimes(renderer: THREE.WebGPURenderer, ssr: ScreenSpaceReflectionsPass, hybrid: HybridReflections, n = 30) {
  const device = ssr.device, o = ssr.tracer?.outputs;
  if (!o) return null;
  return {
    outputs: await copyTimes(device, [o.radiance, o.hitDistance, o.confidence], n),
    source: ssr.rayTracing && ssr.traced ? await copyTimes(device, [ssr.traced.source], n) : null,
    denoised: hybrid.denoise && hybrid.denoiser ? await copyTimes(device, [getGPUTexture(renderer, hybrid.denoised)], n) : null,
  };
}
