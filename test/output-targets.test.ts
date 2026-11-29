import { describe, expect, it } from 'vitest';
import { checkOutputTarget } from '../packages/core/src/sssr/sssr';

// W128 (T46, D606): core's tracer / traced pass take caller-allocated outputs (the three adapter passes its own textures,
// so it copies nothing per frame). The GPU side (written in place, identical pixels) is `pnpm check -- --only ssr` and the
// parity shots in docs/research/w128.
const COPY_SRC = 0x01, TEXTURE_BINDING = 0x04, STORAGE_BINDING = 0x08, RENDER_ATTACHMENT = 0x10;
const NEED = STORAGE_BINDING | TEXTURE_BINDING;
const tex = (o: Partial<GPUTexture> = {}) => ({ width: 64, height: 32, format: 'r32float', mipLevelCount: 1, sampleCount: 1, depthOrArrayLayers: 1, dimension: '2d', usage: NEED | COPY_SRC | RENDER_ATTACHMENT, ...o }) as GPUTexture;

describe('caller-allocated outputs (T46)', () => {
  it('takes a texture of the size, format and usage (three StorageTexture usage)', () => {
    expect(() => checkOutputTarget('ssr', 'outputs.confidence', tex(), 64, 32, 'r32float', NEED)).not.toThrow();
  });
  it('names what does not fit', () => {
    expect(() => checkOutputTarget('ssr', 'outputs.confidence', tex({ width: 63 }), 64, 32, 'r32float', NEED)).toThrow('ssr: options.outputs.confidence is 63x32, the pass is 64x32');
    expect(() => checkOutputTarget('ssr', 'outputs.radiance', tex(), 64, 32, 'rgba16float', NEED)).toThrow('is r32float, the output is rgba16float');
    expect(() => checkOutputTarget('ssr', 'outputs.radiance', tex({ format: 'rgba16float', mipLevelCount: 2 }), 64, 32, 'rgba16float', NEED)).toThrow('single 2-D image');
    expect(() => checkOutputTarget('rt', 'source', tex({ usage: NEED }), 64, 32, 'r32float', NEED | RENDER_ATTACHMENT | COPY_SRC)).toThrow('rt: options.source lacks usage COPY_SRC | RENDER_ATTACHMENT');
  });
});
