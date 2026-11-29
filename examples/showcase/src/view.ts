// W128 (T56, D4803): how the showcase shows a scene, in one place for the showcase and examples/ssr's
// `?scene=showcaseSponza` (until W128 the ssr page showed that Sponza with ACES and without roughness from normal
// variance, so its images and numbers didn't match the showcase's). The scene's own exposure comes with the scene.
import * as THREE from 'three/webgpu';
import { SPEC_AA_DEFAULT, setSpecularAA, specAAHitMaterial, specAAStrength } from './specAA';

/** The showcase's tone mapping (its `?tone=` default). */
export const SHOWCASE_TONE = 'agx' as const;
export const SHOWCASE_TONE_MAPPING = THREE.AgXToneMapping;

/**
 * Roughness from normal variance (W46, D3570) at `strength` (0 = off; default the showcase's) on every normal-mapped
 * standard material under `root`. Call before baking probes, so the captures see the same materials.
 */
export function applyShowcaseMaterials(root: THREE.Object3D, strength: number = SPEC_AA_DEFAULT) {
  if (strength > 0) specAAStrength.value = strength;
  setSpecularAA(root, strength > 0);
}

/** The traced hits' material for a scene with {@link applyShowcaseMaterials} (the adjustment once per material). */
export const showcaseHitMaterial = specAAHitMaterial;
