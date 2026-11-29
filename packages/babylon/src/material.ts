// Scene colour without specular image-based lighting, for the frame contract's `sceneColor`
// (sceneColorSpecular 'direct'): a material plugin that drops Babylon PBR's environment radiance
// term (`finalRadianceScaled`, the split-sum IBL specular) right before the final colour is composed.
// Everything else stays: emissive, direct diffuse and specular from lights, environment irradiance.
// The reflections composite (./composite.ts) then adds the specular term back from SSR, probes and
// the environment, so nothing is subtracted and nothing is counted twice (unlike the three
// composite's swap, D603).
//
// Babylon scales the term it drops by more than the split-sum weight (@babylonjs/core 9.35.0,
// ShadersWGSL/ShadersInclude/pbrBlockReflectance.js and pbrBlockFinalLitComponents.js): specular AO
// (`seo`, from the ambient texture), horizon occlusion (`eho`, with a bump map), bent-normal
// occlusion, the clear coat's and sheen's attenuation of the base layer, and the multi-scatter
// energy factor. The plugin hands the composite those per pixel in the G-buffer's linear velocity
// target, whose z Babylon leaves at 0 (D1804), as two scalars and a flag (D3000, W125):
//
//   specular factor  the product of every term above: what Babylon puts on its environment term,
//                    so the composite puts it on the probe / environment part of the reflection
//   hit factor       the coat's and sheen's attenuation of the base layer only (no seo / eho /
//                    bent-normal occlusion): what a screen-space hit gets. Occlusion maps stand for
//                    geometry the environment can't see; a hit already sees it (Lagarde 2014, D66)
//   energy flag      multi-scatter energy compensation on (MS_BRDF_ENERGY_CONSERVATION); the
//                    composite rebuilds the (colour) factor from F0 and its own BRDF lookup
//
// packed into one half float (`packSpecularFactors`, below): the sign holds the flag, and the 15
// bits of exponent and mantissa a 9-bit specular factor and a 60-level hit factor. A material
// without the plugin writes 0: factors 1, no energy compensation, i.e. the bare split-sum weight.
// Not carried: the clear coat's tint absorption (colour) and its F0 remap (by luminance only,
// D3002), and the clear coat's and sheen's own environment lobes, which stay in the lit colour as
// Babylon computed them.
//
// W129 (T48): the plugin also writes the lit colour without any specular, the frame contract's
// sceneColorSpecular 'none' (three's scene colour), into PREPASS_IRRADIANCE when a geometry render asks
// for that target: Babylon's final colour minus its direct (punctual-light) specular, sheen and clear
// coat terms. Babylon would write its diffuse irradiance there (diffuse light only, no emissive); the
// reflections hand this to the tracer as the hits' view-independent colour, so core's re-shade adds a
// hit's specular along the ray onto a colour that holds no camera-view highlight (D6100). The clear
// coat's and sheen's environment lobes stay in it, as in the lit colour.
import type { Material } from '@babylonjs/core/Materials/material.js';
import type { MaterialDefines } from '@babylonjs/core/Materials/materialDefines.js';
import { MaterialPluginBase } from '@babylonjs/core/Materials/materialPluginBase.js';
import type { ShaderLanguage } from '@babylonjs/core/Materials/shaderLanguage.js';

const WGSL = 1; // ShaderLanguage.WGSL
const GLSL = 0;

/**
 * The scalar factors Babylon applies to its base-layer specular IBL, under Babylon's own defines
 * (pbrBlockReflectance, pbrBlockFinalLitComponents), split into occlusion (seo, eho, bent normal)
 * and attenuation (coat, sheen), and the energy-compensation flag, packed for velocity.z (see the
 * file header and SPECULAR_FACTOR_PACKING). `f32` / `float`, casts and the zero vector differ per
 * language.
 */
function specularFactorCode(wgsl: boolean) {
  const f = wgsl ? 'f32' : 'float';
  const v3 = wgsl ? 'vec3f' : 'vec3';
  const decl = (name: string, value: string, type = f) => (wgsl ? `var ${name}: ${type} = ${value};` : `${type} ${name} = ${value};`);
  const lum = (v: string) => `dot(${v}, ${v3}(0.2126, 0.7152, 0.0722))`;
  const { fallbackLevels: P, hitLevels: A } = SPECULAR_FACTOR_PACKING;
  return `
${decl('reflectionsSpecular', '0.0')}
#if defined(REFLECTIONS_STRIP_SPECULAR_IBL) && defined(REFLECTION) && !defined(UNLIT)
{
// occlusion: the environment only (D3000); attenuation: every reflection, hits included
${decl('reflectionsOcclusion', '1.0')}
${decl('reflectionsAttenuation', '1.0')}
#if defined(ENVIRONMENTBRDF) && !defined(REFLECTIONMAP_SKYBOX)
#if defined(RADIANCEOCCLUSION) && !defined(BENTNORMAL)
reflectionsOcclusion *= seo;
#endif
#if defined(HORIZONOCCLUSION) && defined(BUMP) && defined(REFLECTIONMAP_3D)
reflectionsOcclusion *= eho;
#endif
#endif
#if defined(CLEARCOAT) && defined(ENVIRONMENTBRDF) && !defined(REFLECTIONMAP_SKYBOX)
// Under a clear coat Babylon remaps the base F0 for the coat interface (clearcoatOut.specularEnvironmentR0,
// not the F0 the G-buffer holds) and tints it: the ratio of Babylon's weight (with the coat's
// conservation and tint; seo and eho are in it, so they come back out) to the composite's, by luminance.
${decl('reflectionsBabylon', 'colorSpecularEnvironmentReflectance', v3)}
${decl('reflectionsOurs', `mix(${v3}(environmentBrdf.x), ${v3}(environmentBrdf.y), specularEnvironmentR0)`, v3)}
#ifdef MS_BRDF_ENERGY_CONSERVATION
reflectionsBabylon *= coloredEnergyConservationFactor;
reflectionsOurs *= getEnergyConservationFactor(specularEnvironmentR0, environmentBrdf);
#endif
if (reflectionsOcclusion > 1e-3) {
  reflectionsAttenuation = ${lum('reflectionsBabylon')} / max(${lum('reflectionsOurs')} * reflectionsOcclusion, 1e-6);
} else {
  reflectionsAttenuation = ${f}(clearcoatOut.conservationFactor);
}
#elif defined(CLEARCOAT)
reflectionsAttenuation *= clearcoatOut.conservationFactor;
#endif
#ifdef BENTNORMAL
reflectionsOcclusion *= mix(1.0, environmentBentNormalOcclusion(bentNormalW, reflectedDirection, normalW, NdotVUnclamped, bentAO, alphaG), bentNormalStrength);
#endif
#if defined(SHEEN) && defined(ENVIRONMENTBRDF) && defined(SHEEN_ALBEDOSCALING)
reflectionsAttenuation *= sheenOut.sheenAlbedoScaling;
#endif
// pack: code = hit level * ${P} + specular level (levels count down from 1), stored as the half float
// whose 15 exponent + mantissa bits are code + 1024 (exponents 1 ... 30: normal halves, exact in f32)
${decl('reflectionsHit', `clamp(reflectionsAttenuation, ${f}(0.0), ${f}(1.0))`)}
${decl('reflectionsFallback', `clamp(reflectionsAttenuation * reflectionsOcclusion, ${f}(0.0), ${f}(1.0))`)}
${decl('reflectionsCode', `round((1.0 - reflectionsHit) * ${(A - 1).toFixed(1)}) * ${P.toFixed(1)} + round((1.0 - reflectionsFallback) * ${(P - 1).toFixed(1)})`)}
${decl('reflectionsExponent', 'floor(reflectionsCode / 1024.0)')}
reflectionsSpecular = exp2(reflectionsExponent - 14.0) * (1.0 + (reflectionsCode - reflectionsExponent * 1024.0) / 1024.0);
#if defined(ENVIRONMENTBRDF) && defined(MS_BRDF_ENERGY_CONSERVATION)
reflectionsSpecular = -reflectionsSpecular;
#endif
}
#endif
`;
}

/**
 * W129: the direct specular terms of Babylon's final colour (pbrBlockFinalColorComposition, under its own
 * defines): the punctual lights' base, sheen and clear coat specular. The final colour minus these is the
 * contract's sceneColorSpecular 'none' (written to PREPASS_IRRADIANCE, see the file header).
 */
function directSpecularCode(wgsl: boolean) {
  const v3 = wgsl ? 'vec3f' : 'vec3';
  return `${wgsl ? `var reflectionsDirectSpecular: vec3f = vec3f(0.0);` : `vec3 reflectionsDirectSpecular = vec3(0.0);`}
#ifndef UNLIT
#ifdef SPECULARTERM
reflectionsDirectSpecular += finalSpecularScaled;
#endif
#ifdef SHEEN
reflectionsDirectSpecular += finalSheenScaled;
#endif
#ifdef CLEARCOAT
reflectionsDirectSpecular += finalClearCoatScaled;
#endif
#endif
reflectionsDirectSpecular = max(reflectionsDirectSpecular, ${v3}(0.0));
`;
}

/**
 * How the plugin packs velocity.z (D1804, D3000): `fallbackLevels` steps for the specular factor
 * (the environment's, 9 bits), `hitLevels` for the hit factor; `fallbackLevels x hitLevels` codes
 * fit the 30 x 1024 normal half floats of one sign.
 */
export const SPECULAR_FACTOR_PACKING = Object.freeze({ fallbackLevels: 512, hitLevels: 60 });

/** Removes PBR's specular IBL from the lit colour and writes its extra factors (see the file header). */
export class StripSpecularIBLPlugin extends MaterialPluginBase {
  static readonly Name = 'ReflectionsStripSpecularIBL';
  private _active = true;

  constructor(material: Material) {
    super(material, StripSpecularIBLPlugin.Name, 300, { REFLECTIONS_STRIP_SPECULAR_IBL: true }, true, true);
  }

  /**
   * Off: the material renders Babylon's own specular IBL again and writes velocity.z = 0 (a define,
   * so the material recompiles; Babylon's `_enable(false)` does not deactivate a plugin).
   */
  get active() { return this._active; }
  set active(on: boolean) {
    if (on === this._active) return;
    this._active = on;
    this.markAllDefinesAsDirty();
  }

  override prepareDefines(defines: MaterialDefines) {
    defines['REFLECTIONS_STRIP_SPECULAR_IBL'] = this._active;
  }

  override getClassName() { return 'StripSpecularIBLPlugin'; }

  override isCompatible(shaderLanguage: ShaderLanguage) { return (shaderLanguage as number) === WGSL || (shaderLanguage as number) === GLSL; }

  override getCustomCode(shaderType: string, shaderLanguage?: ShaderLanguage) {
    if (shaderType !== 'fragment') return null;
    const wgsl = (shaderLanguage as number) === WGSL;
    const zero = wgsl ? 'vec3f(0.0)' : 'vec3(0.0)';
    return {
      CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION: `${specularFactorCode(wgsl)}
#if defined(REFLECTIONS_STRIP_SPECULAR_IBL) && defined(REFLECTION)
finalRadianceScaled = ${zero};
#endif
${directSpecularCode(wgsl)}`,
      // pbrBlockPrePass: the irradiance write -> the lit colour without specular (W129, regex point)
      ...(wgsl
        ? { '!fragData\\[PREPASS_IRRADIANCE_INDEX\\]=vec4f\\(irradiance,writeGeometryInfo\\);': 'fragData[PREPASS_IRRADIANCE_INDEX]=vec4f(max(finalColor.rgb-reflectionsDirectSpecular,vec3f(0.0)),writeGeometryInfo);' }
        : { '!WRITE_GEOMETRY_FRAGMENT_OUTPUT\\(PREPASS_IRRADIANCE_INDEX,vec4\\(irradiance,writeGeometryInfo\\)\\)': 'WRITE_GEOMETRY_FRAGMENT_OUTPUT(PREPASS_IRRADIANCE_INDEX,vec4(max(finalColor.rgb-reflectionsDirectSpecular,vec3(0.0)),writeGeometryInfo))' }),
      // pbrBlockPrePass: the linear velocity write, z = 0 -> the packed factor (regex point).
      ...(wgsl
        ? { '!fragData\\[PREPASS_VELOCITY_LINEAR_INDEX\\]=vec4f\\(velocity,0\\.0,writeGeometryInfo\\);': 'fragData[PREPASS_VELOCITY_LINEAR_INDEX]=vec4f(velocity,reflectionsSpecular,writeGeometryInfo);' }
        : { '!WRITE_GEOMETRY_FRAGMENT_OUTPUT\\(PREPASS_VELOCITY_LINEAR_INDEX,vec4\\(velocity,0\\.0,writeGeometryInfo\\)\\)': 'WRITE_GEOMETRY_FRAGMENT_OUTPUT(PREPASS_VELOCITY_LINEAR_INDEX,vec4(velocity,reflectionsSpecular,writeGeometryInfo))' }),
    };
  }
}

/** Attaches (or returns) the plugin on a PBR material. */
export function stripSpecularIBL(material: Material): StripSpecularIBLPlugin {
  const existing = material.pluginManager?.getPlugin(StripSpecularIBLPlugin.Name);
  return (existing as StripSpecularIBLPlugin | null) ?? new StripSpecularIBLPlugin(material);
}

/**
 * Decodes velocity.z as the plugin writes it (WGSL, for composites).
 * `decodeSpecularFactors`: x = Babylon's scalar specular factor (specular AO, horizon / bent-normal
 * occlusion, clear coat and sheen attenuation: what Babylon puts on its environment term), y = 1 when
 * the material applies multi-scatter energy compensation, else 0.
 * `decodeSpecularHitFactor`: the clear coat and sheen attenuation alone (no occlusion), for
 * screen-space hits (D3000).
 * 0 (a material without the plugin) decodes to factors 1, no compensation.
 */
export const DECODE_SPECULAR_FACTORS_WGSL = /* wgsl */ `
fn reflectionsSpecularCode(packed: f32) -> u32 {
  let bits = bitcast<u32>(abs(packed));
  // the half float's exponent (1 ... 30) and mantissa, from the f32 it was read as (exact)
  let e = i32((bits >> 23u) & 0xffu) - 112;
  return u32(max(e - 1, 0)) * 1024u + ((bits >> 13u) & 0x3ffu);
}
fn decodeSpecularFactors(packed: f32) -> vec2f {
  if (packed == 0.0) { return vec2f(1.0, 0.0); }
  let code = reflectionsSpecularCode(packed);
  return vec2f(1.0 - f32(code % ${SPECULAR_FACTOR_PACKING.fallbackLevels}u) / ${(SPECULAR_FACTOR_PACKING.fallbackLevels - 1).toFixed(1)}, select(0.0, 1.0, packed < 0.0));
}
fn decodeSpecularHitFactor(packed: f32) -> f32 {
  if (packed == 0.0) { return 1.0; }
  return clamp(1.0 - f32(reflectionsSpecularCode(packed) / ${SPECULAR_FACTOR_PACKING.fallbackLevels}u) / ${(SPECULAR_FACTOR_PACKING.hitLevels - 1).toFixed(1)}, 0.0, 1.0);
}
`;

/**
 * velocity.z as the plugin writes it, decoded on the CPU (a readback of the velocity target, as a
 * float): `factor` and `energy` as `decodeSpecularFactors`, `hitFactor` as `decodeSpecularHitFactor`.
 */
export function decodeSpecularFactors(packed: number): { factor: number; hitFactor: number; energy: boolean } {
  if (packed === 0) return { factor: 1, hitFactor: 1, energy: false };
  const a = Math.abs(packed);
  const e = Math.floor(Math.log2(a)); // the half's unbiased exponent, -14 ... 15
  const code = (e + 14) * 1024 + Math.round((a / 2 ** e - 1) * 1024);
  const { fallbackLevels: P, hitLevels: A } = SPECULAR_FACTOR_PACKING;
  return { factor: 1 - (code % P) / (P - 1), hitFactor: Math.min(1, Math.max(0, 1 - Math.floor(code / P) / (A - 1))), energy: packed < 0 };
}
