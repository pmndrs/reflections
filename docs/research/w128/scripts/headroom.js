// W128 (T46): the RT trace pipeline's storage buffers per compute stage (core's own 3 + radiance fallback (0: the
// adapter's constant one) + provider + hit shading; core's checkTraceStageLimits) against the device limit.
P.stop();
await P.step(4);
const ssr = P.ssr, o = ssr.traceOptions, rt = ssr.rt;
const provider = o?.provider, shading = ssr.rtShade ?? ssr.hitShading?.shading;
const total = 3 + (provider?.storageBufferCount ?? 0) + (shading?.storageBufferCount ?? 0);
return { device: P.renderer.backend.device.limits.maxStorageBuffersPerShaderStage, total, pass: 3, provider: provider?.storageBufferCount, packing: provider?.info?.packing, hitShading: shading?.storageBufferCount ?? 0, rtShade: !!ssr.rtShade, traced: !!rt, traceError: ssr.traceError };
